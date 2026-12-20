/** Host reader of configured plugin market indexes for the Discover page and the `plugin_market` tool. */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import semver from 'semver'
import { evaluatePluginCompatibility, getDshRuntimeVersion } from '@deepseek-ai/dsh-app-boot'
import { marketInstallTarget, type MarketIndex, type MarketPlugin, type MarketVersion } from '@deepseek-ai/dsh-plugin-market-index'
import { parseGitMarketIndexSource } from '@deepseek-ai/dsh-plugin-market-index/source'
import type { BundleInfo } from '@deepseek-ai/dsh-plugin-manager/types'
// Also declares the `pluginManager` service this one reads bundles from.
import { pinnedGitOrigin } from '@deepseek-ai/dsh-plugin-manager'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import {
  DetailFailure, detailImage, detailImageResponse, languageChain, NPM_FILE_SOURCES,
} from '@deepseek-ai/dsh-plugin-detail'
import type { NpmFileSource } from '@deepseek-ai/dsh-plugin-detail/types'
import { DetailReader } from './detail.ts'
import { repositoryFiles, type RepositoryFileOptions } from './detail-files.ts'
import { normalizeIndexUrl } from './index-url.ts'
import { RepositoryCache } from './repository-cache.ts'
import { parseIndexInWorker } from './parse-thread.ts'
import { MarketSearch } from './search.ts'
import { DEFAULT_RELEASE_SOURCE, releaseAssetUrl, parseReleaseArtifacts, RELEASE_SIDECARS, RELEASE_SOURCE_PATTERN } from './release-source.ts'
// Type-only: the Loader's `loader/volatile-update` event and the `connection` Fetch routes.
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {
  MarketCompatibility, MarketIndexSummary, MarketInstallation, MarketListingEntry, MarketListingVersion, MarketQuery, MarketSearchResult,
  PluginDetail,
} from './types.ts'

export type * from './types.ts'

/**
 * The exact running DSH version. @deepseek-ai/dsh-app-boot is a peer and DSH's
 * runtime resolution supplies the installation's copy, so its
 * getDshRuntimeVersion() is authoritative. Reading the installed
 * @deepseek-ai/dsh manifest is only a fallback if that call fails.
 */
export function hostRuntimeVersion(): string {
  try {
    return getDshRuntimeVersion()
  } catch (primary) {
    const candidates = [
      process.env.DSH_INSTALL_DIR,
      process.argv[1] === undefined ? undefined : dirname(dirname(process.argv[1])),
    ]
    for (const dir of candidates) {
      if (dir === undefined || dir === '') continue
      try {
        const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name?: unknown; version?: unknown }
        if (manifest.name === '@deepseek-ai/dsh' && typeof manifest.version === 'string' && manifest.version !== '') return manifest.version
      } catch {}
    }
    throw primary
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Configured plugin market index sources and their validated listings. */
    offlineMarket: PluginMarket
  }
}

/** Index sources and fetch limits. */
export interface Config {
  /** Deadline for an HTTP index or detail file request, including its body. */
  fetchTimeoutMs: number
  /** Largest accepted index body in bytes. */
  maxBytes: number
  /** Lifetime of a successfully read index document, a detail read result, and a repository's default-branch commit. */
  cacheTtlMs: number
  /** Largest detail document in bytes. */
  detailMaxBytes: number
  /** Largest image beside a detail document in bytes. */
  detailImageMaxBytes: number
  /** Largest amount in bytes one Git command adds to a partial clone; a repository whose fetch adds more is not read. */
  detailRepositoryMaxBytes: number
  /** Largest total size of the partial clones; least recently used ones are deleted beyond it. */
  detailCacheMaxBytes: number
  /** Directory of the partial clones, relative to the profile directory; absent means `.offline-market/repositories`. */
  detailCacheDir?: string
  /** Deadline for a Git index read and for each Git command used to read an index or plugin details. */
  detailGitTimeoutMs: number
  /** npm file CDNs read in order; a read's `npmFileSources` moves the CDNs it names first. */
  detailNpmFileSources: NpmFileSource[]
  /** Hosts serving the GitLab repository files API. */
  detailGitlabHosts: string[]
}

/** The exact diagnostic of a failure, including a non-Error rejection. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Causes followed below a rejection; a deeper or cyclic chain is cut there. */
const MAX_CAUSES = 4

/** A rejection with its cause chain: a Node `fetch` failure is a bare `fetch failed` whose reason is its cause. */
function causeChainOf(error: unknown, depth = 0): string {
  return error instanceof Error && error.cause !== undefined && depth < MAX_CAUSES
    ? `${error.message}: ${causeChainOf(error.cause, depth + 1)}`
    : messageOf(error)
}

/** The tag in a GitHub release download URL (`.../releases/download/<tag>/<file>`), if any. */
function releaseDownloadTag(url: string): string | undefined {
  try {
    const match = /\/releases\/download\/([^/]+)\/[^/]+$/u.exec(new URL(url).pathname)
    return match === null ? undefined : decodeURIComponent(match[1])
  } catch {
    return undefined
  }
}

/** The Fetch route serving images beside detail documents. */
const DETAIL_FILE_PATH = '/api/offline-market/detail-file'

/** Registries whose packages the public npm file CDNs serve. */
const PUBLIC_REGISTRIES = new Set(['registry.npmjs.org', 'registry.npmmirror.com'])

/** Largest page `search` returns. */
const MAX_LIMIT = 100

/** One fetched index document with its search state. */
interface IndexDocument {
  readonly index: MarketIndex
  /** Unix milliseconds. */
  readonly fetchedAt: number
  readonly search: MarketSearch
}

interface CachedIndex {
  readonly document: IndexDocument
  readonly expiresAt: number
}

/** Fetches, validates, and caches configured market indexes; annotates entries with the profile's installation facts. */
export default class PluginMarket extends TypertRemoteService {
  static inject = ['pluginManager']

  static Config = z.object({
    releaseSource: z.string().pattern(RELEASE_SOURCE_PATTERN).default(DEFAULT_RELEASE_SOURCE),
    fetchTimeoutMs: z.natural().min(1).max(MAX_TIMER_DELAY_MS).default(15000),
    maxBytes: z.natural().min(1).default(128 * 1024 * 1024),
    cacheTtlMs: z.natural().default(600000),
    detailMaxBytes: z.natural().min(1).default(1024 * 1024),
    detailImageMaxBytes: z.natural().min(1).default(5 * 1024 * 1024),
    detailRepositoryMaxBytes: z.natural().min(1).default(50 * 1024 * 1024),
    detailCacheMaxBytes: z.natural().min(1).default(500 * 1024 * 1024),
    detailCacheDir: z.string(),
    detailGitTimeoutMs: z.natural().min(1).max(MAX_TIMER_DELAY_MS).default(60000),
    detailNpmFileSources: z.array(z.union(NPM_FILE_SOURCES)).min(1).default([...NPM_FILE_SOURCES]),
    detailGitlabHosts: z.array(z.string()).default(['gitlab.com']),
  })

  private readonly lifetime = new AbortController()
  private readonly cache = new Map<string, CachedIndex>()
  private readonly pending = new Map<string, Promise<IndexDocument>>()
  private readonly errors = new Map<string, string>()
  private releaseArtifactsCache: { readonly url: string; readonly tag: string | undefined; readonly value: Promise<import('./release-source.ts').ReleaseArtifacts>; readonly at: number } | undefined
  /** Release tag a redirect resolved the index source to, so the sidecar read uses the same tag. */
  private readonly releaseTags = new Map<string, string>()
  private readonly entryId: string | undefined
  private readonly repositories: RepositoryCache
  private readonly details: DetailReader
  /** Documents read from Release detail JSON, keyed by the id their image route receives. */
  private readonly releaseDocuments = new Map<string, { readonly url: string; readonly release: string; readonly file: string; readonly usedAt: number }>()

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'offlineMarket')
    this.entryId = ctx.fiber.entry?.options.id
    const profile = ctx.get('profileContext')
    const cacheDir = profile === undefined
      ? config.detailCacheDir
      : resolve(profile.dir, config.detailCacheDir ?? join('.offline-market', 'repositories'))
    if (cacheDir === undefined || !isAbsolute(cacheDir)) throw new Error('plugin-market: detailCacheDir must be an absolute path when the service runs without a dsh profile')
    const lifetime = this.lifetime.signal
    this.repositories = new RepositoryCache({
      dir: cacheDir, maxRepositoryBytes: config.detailRepositoryMaxBytes, maxCacheBytes: config.detailCacheMaxBytes,
      // The URL forms repositories are read from, and ssh, which `url.<base>.insteadOf` or the retry after a refused http(s) fetch uses.
      timeoutMs: config.detailGitTimeoutMs, ttlMs: config.cacheTtlMs, transports: ['https', 'http', 'ssh'], lifetime,
      // Bounds how far a fetch overshoots `detailRepositoryMaxBytes`; directory walks cost little at this rate.
      sizePollMs: 200,
    })
    this.details = new DetailReader(
      { maxDocumentBytes: config.detailMaxBytes, maxImageBytes: config.detailImageMaxBytes, ttlMs: config.cacheTtlMs },
      this.detailRepositoryOptions(),
    )
    ctx.inject(['connection'], (scope) => {
      scope.effect(() => scope.connection.fetch.register({
        path: DETAIL_FILE_PATH, methods: ['GET'], requestBody: 'buffered', fetch: request => this.serveDetailFile(request),
      }), `plugin-market: ${DETAIL_FILE_PATH}`)
    })
    ctx.on('loader/volatile-update', () => {
      const configured = new Set(this.sources().flatMap(source => source.error === undefined ? [source.url] : []))
      for (const url of [...this.cache.keys(), ...this.errors.keys()]) {
        if (!configured.has(url)) {
          this.cache.delete(url)
          this.errors.delete(url)
          this.releaseTags.delete(url)
        }
      }
      ctx.emit('offline-market/changed')
    })
    ctx.effect(() => async () => {
      this.lifetime.abort(new Error('Plugin market disposed'))
      await Promise.allSettled([...this.pending.values(), this.repositories.settled()])
    })
  }

  /**
   * List the configured index sources without fetching them.
   * @returns every source in order, with the title of its last successful read and, when the last read failed, its error.
   */
  @Remote
  listIndexes(): MarketIndexSummary[] {
    return this.sources().map(({ url, error: invalid }) => {
      const index = this.cache.get(url)?.document.index
      const error = invalid ?? this.errors.get(url)
      return {
        url,
        ...index === undefined ? {} : { title: index.title, ...index.description === undefined ? {} : { description: index.description } },
        ...error === undefined ? {} : { error },
      }
    })
  }

  /**
   * This fork has one fixed release source; the official custom-index editing is
   * disabled. Kept on the Remote surface so old clients receive a clear refusal
   * rather than writing official settings for indexes that are never read.
   */
  @Remote
  async setIndexes(_urls: string[]): Promise<void> {
    throw new RemoteError('offline-market/settings-unavailable', 'This market has a fixed release source; index sources cannot be edited', {})
  }

  /**
   * Return one page of the plugins of a configured index that match a query. Concurrent reads of a URL share one
   * fetch; a successful document is reused for `cacheTtlMs` unless `refresh` is set. Matching and ordering read only
   * the document; installation status and compatibility are computed for the returned page on every call.
   * @param url - a configured index URL.
   * @param query - text, filters, order, page, and whether to bypass the cached document.
   * @returns the index header, the page's plugins with each plugin's default version and installation status and each
   *   version's compatibility and install arguments, the number of matches, and the next page's offset.
   * @throws {RemoteError} `offline-market/invalid-query`, `offline-market/unknown-index`, `offline-market/invalid-index-url`,
   *   `offline-market/fetch-failed`, or `offline-market/invalid-index`.
   */
  @Remote
  async search(url: string, query: MarketQuery): Promise<MarketSearchResult> {
    if (!Number.isSafeInteger(query.offset) || query.offset < 0) {
      throw new RemoteError('offline-market/invalid-query', 'offset must be a non-negative integer', { field: 'offset', reason: 'range' })
    }
    if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > MAX_LIMIT) {
      throw new RemoteError('offline-market/invalid-query', `limit must be an integer from 1 to ${String(MAX_LIMIT)}`, { field: 'limit', reason: 'range' })
    }
    const document = await this.document(url, query.refresh === true, query.fetchedAt)
    const matching = await document.search.select(query)
    const artifacts = await this.releaseArtifacts(url, query.refresh === true)
    // A plugin with no variant for this platform has nothing to install here, so
    // it is not a match: pagination counts only the plugins that can be shown.
    const available = matching.filter(plugin => plugin.versions.some(version => variantOf(plugin.name, version.version, artifacts) !== undefined))
    const selected = available.slice(query.offset, query.offset + query.limit)
    const listing = await this.annotator(selected.map(plugin => plugin.name))
    const page = await Promise.all(selected.map(plugin => this.applyReleaseArtifacts(url, listing(plugin), artifacts)))
    const next = query.offset + page.length
    const { index } = document
    return {
      url,
      title: index.title,
      ...index.description === undefined ? {} : { description: index.description },
      metadata: index.metadata,
      fetchedAt: document.fetchedAt,
      entries: page,
      total: available.length,
      nextOffset: next < available.length ? next : null,
    }
  }

  /**
   * Read one plugin of a configured index, using the cached document as `search` does.
   * @param url - a configured index URL.
   * @param name - the plugin's package name.
   * @returns the plugin with its default version, installation status, and annotated versions; undefined when the
   *   index does not list it.
   * @throws {RemoteError} `offline-market/unknown-index`, `offline-market/invalid-index-url`, `offline-market/fetch-failed`,
   *   or `offline-market/invalid-index`.
   */
  async entry(url: string, name: string): Promise<MarketListingEntry | undefined> {
    const plugin = (await this.document(url, false)).index.plugins.find(candidate => candidate.name === name)
    if (plugin === undefined) return undefined
    const artifacts = await this.releaseArtifacts(url, false)
    const entry = await this.applyReleaseArtifacts(url, (await this.annotator([plugin.name]))(plugin), artifacts)
    return entry.versions.length === 0 ? undefined : entry
  }

  /**
   * Read the long description of one listed version of a plugin market entry from the detail asset its Release names:
   * a JSON document of `language` → Markdown. Nothing is read from npm or Git, so an entry without a detail asset
   * answers `none` instead of falling back to another source.
   * @param url - a configured index URL.
   * @param name - the plugin's package name.
   * @param version - one listed version.
   * @param language - the display language, such as `zh-CN`; documents fall back through its prefixes to English.
   * @param options - `refresh` reads the sidecar again instead of reusing it for `cacheTtlMs`. `npmFileSources` is
   *   accepted for wire compatibility with the official Remote surface and ignored.
   * @returns the document with its origin and image document id, or `none`.
   * @throws {RemoteError} the failures of `search`, `offline-market/unknown-plugin` for an unlisted plugin or version,
   *   `offline-market/invalid-query`, or `offline-market/detail-unavailable`.
   */
  @Remote
  async readEntryDetail(
    url: string, name: string, version: string, language: string, options?: { refresh?: boolean; npmFileSources?: NpmFileSource[] },
  ): Promise<PluginDetail> {
    const languages = this.languages(language)
    const plugin = (await this.document(url, false)).index.plugins.find(candidate => candidate.name === name)
    const listed = plugin?.versions.find(candidate => candidate.version === version)
    if (plugin === undefined || listed === undefined) {
      throw new RemoteError('offline-market/unknown-plugin', `${url} lists no ${name}@${version}`, { name, version })
    }
    const artifacts = await this.releaseArtifacts(url, options?.refresh === true)
    const artifact = artifacts.artifacts.find(candidate => candidate.name === name && candidate.version === version)
    const detail = artifact?.detail
    if (detail === undefined) return { status: 'none' }
    const bytes = await this.detailBody(releaseAssetUrl(url, detail.release, detail.file))
    if (detail.sha256 !== undefined && createHash('sha256').update(bytes).digest('hex') !== detail.sha256) {
      throw new RemoteError('offline-market/detail-unavailable', 'Detail document does not match the sha256 in market-artifacts.json', { reason: 'invalid' })
    }
    let document: { versions?: Record<string, Record<string, string>> }
    try {
      document = JSON.parse(new TextDecoder().decode(bytes)) as { versions?: Record<string, Record<string, string>> }
    } catch {
      throw new RemoteError('offline-market/detail-unavailable', 'Detail document is not valid JSON', { reason: 'invalid' })
    }
    const texts = detailTexts(document, version)
    const markdown = languages.map(tag => texts[tag] ?? texts[tag.split('-')[0] as string]).find(text => typeof text === 'string' && text.trim() !== '')
    if (markdown === undefined) return { status: 'none' }
    const documentId = `release:${detail.release}:${detail.file}`
    this.rememberReleaseDocument(documentId, { url, release: detail.release, file: detail.file, usedAt: Date.now() })
    return { status: 'found', origin: 'readme', markdown, document: documentId }
  }

  /**
   * Read one Release asset as a detail document, reporting every failure as the
   * `detail-unavailable` reason the Client maps to its own message.
   */
  private async detailBody(address: string): Promise<Uint8Array> {
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(this.config.fetchTimeoutMs)])
    let response: Response
    try {
      response = await fetch(address, { signal })
    } catch (error) {
      // A refused connection, a DNS failure, and the deadline all read as network.
      throw new RemoteError('offline-market/detail-unavailable', `Detail request failed: ${causeChainOf(error)}`, { reason: 'network' }, { cause: error })
    }
    if (!response.ok) {
      await response.body?.cancel()
      throw new RemoteError('offline-market/detail-unavailable', `Detail request failed with HTTP ${String(response.status)}`, { reason: 'network' })
    }
    return await this.readBody(response, reason => new RemoteError('offline-market/detail-unavailable', reason, { reason: 'too-large' }), this.config.detailMaxBytes)
  }

  /**
   * Record a Release document so its images resolve, forgetting the least
   * recently used ones beyond the read lifetime so the map cannot grow without
   * bound in a long-running Host.
   */
  private rememberReleaseDocument(id: string, document: { readonly url: string; readonly release: string; readonly file: string; readonly usedAt: number }): void {
    const now = Date.now()
    for (const [known, knownDocument] of this.releaseDocuments) {
      if (now - knownDocument.usedAt > this.config.cacheTtlMs) this.releaseDocuments.delete(known)
    }
    this.releaseDocuments.set(id, { ...document, usedAt: now })
  }

  private languages(language: string): string[] {
    try {
      return languageChain(language)
    } catch (error) {
      throw new RemoteError('offline-market/invalid-query', messageOf(error), { field: 'language', reason: 'format' }, { cause: error })
    }
  }

  private detailRepositoryOptions(): RepositoryFileOptions {
    const { config } = this
    return {
      timeoutMs: config.fetchTimeoutMs, lifetime: this.lifetime.signal,
      gitlabHosts: config.detailGitlabHosts.map(host => host.toLowerCase()), cache: this.repositories,
    }
  }

  /** Answer `GET ${DETAIL_FILE_PATH}?document=<id>&path=<destination>` with one image beside a read detail document. */
  private async serveDetailFile(request: Request): Promise<Response> {
    const params = new URL(request.url).searchParams
    const document = params.get('document')
    const path = params.get('path')
    // Images stay cached as long as their document's result.
    const cache = `private, max-age=${String(Math.floor(this.config.cacheTtlMs / 1000))}`
    if (document === null || path === null) return detailImageResponse('invalid', cache)
    const releaseDocument = this.releaseDocuments.get(document)
    if (releaseDocument !== undefined) {
      // Serving an image marks its document used, so a shown page keeps it alive.
      this.rememberReleaseDocument(document, releaseDocument)
      const image = detailImage(releaseDocument.file, path)
      if (image === undefined) return detailImageResponse('invalid', cache)
      try {
        const response = await fetch(releaseAssetUrl(releaseDocument.url, releaseDocument.release, image.path), {
          signal: AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(this.config.fetchTimeoutMs)]),
        })
        if (response.status === 404) { await response.body?.cancel(); return detailImageResponse(undefined, cache) }
        if (!response.ok) { await response.body?.cancel(); return detailImageResponse('network', cache) }
        const bytes = await this.readBody(response, reason => new RemoteError('offline-market/detail-unavailable', reason, { reason: 'too-large' }), this.config.detailImageMaxBytes)
        return detailImageResponse({ bytes, mediaType: image.mediaType }, cache)
      } catch {
        return detailImageResponse('network', cache)
      }
    }
    try {
      return detailImageResponse(await this.details.image(document, path), cache)
    } catch (error) {
      if (!(error instanceof DetailFailure)) throw error
      return detailImageResponse(error.reason, cache)
    }
  }

  private async releaseArtifacts(url: string, refresh: boolean): Promise<import('./release-source.ts').ReleaseArtifacts> {
    if (!refresh && this.releaseArtifactsCache !== undefined && this.releaseArtifactsCache.url === url && this.releaseArtifactsCache.tag === this.releaseTags.get(url) && Date.now() - this.releaseArtifactsCache.at < this.config.cacheTtlMs) {
      return this.releaseArtifactsCache.value
    }
    const value = (async () => {
      const tag = this.releaseTags.get(url)
      const sidecarUrl = tag === undefined ? new URL(RELEASE_SIDECARS.artifacts, url).href : releaseAssetUrl(url, tag, RELEASE_SIDECARS.artifacts)
      const response = await fetch(sidecarUrl, {
        signal: AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(this.config.fetchTimeoutMs)]), headers: { accept: 'application/json' },
      })
      if (!response.ok) throw new RemoteError('offline-market/fetch-failed', `Could not fetch ${RELEASE_SIDECARS.artifacts}: HTTP ${response.status}`, { url, reason: 'sidecar' })
      const raw = await response.arrayBuffer()
      if (raw.byteLength > this.config.maxBytes) {
        throw new RemoteError('offline-market/fetch-failed', `Could not fetch ${RELEASE_SIDECARS.artifacts}: body exceeds ${String(this.config.maxBytes)} bytes`, { url, reason: 'sidecar' })
      }
      let document: unknown
      try {
        document = JSON.parse(new TextDecoder().decode(raw))
      } catch {
        throw new RemoteError('offline-market/fetch-failed', `Could not fetch ${RELEASE_SIDECARS.artifacts}: invalid JSON`, { url, reason: 'sidecar' })
      }
      return parseReleaseArtifacts(document)
    })()
    this.releaseArtifactsCache = { url, tag: this.releaseTags.get(url), value, at: Date.now() }
    try { return await value } catch (error) {
      if (this.releaseArtifactsCache?.value === value) this.releaseArtifactsCache = undefined
      throw error
    }
  }

  private async applyReleaseArtifacts(url: string, entry: MarketListingEntry, artifacts: import('./release-source.ts').ReleaseArtifacts): Promise<MarketListingEntry> {
    const installedVersion = entry.installation.installedVersion
    const versions: MarketListingVersion[] = []
    for (const version of entry.versions) {
      const variant = variantOf(entry.name, version.version, artifacts)
      // No release artifact for this platform: leave the version out instead of
      // falling back to the index's npm or Git install source.
      if (variant === undefined) continue
      const update = installedVersion !== undefined && isNewerVersion(version.version, installedVersion)
      versions.push({ ...version, install: { spec: releaseAssetUrl(url, variant.release, variant.file) }, update })
    }
    const compatible = versions.filter(version => version.compatibility.compatible)
    const stable = versions.some(version => semver.prerelease(version.version) === null)
    const defaultVersion = compatible.find(version => !stable || semver.prerelease(version.version) === null)?.version
    const { defaultVersion: _dropped, ...rest } = entry
    const measured = defaultVersion ?? versions[0]?.version ?? ''
    return { ...rest, versions, ...defaultVersion === undefined ? {} : { defaultVersion }, installation: installationFor(entry.installation, measured) }
  }

  private async document(url: string, refresh: boolean, fetchedAt?: number): Promise<IndexDocument> {
    const source = this.sources().find(candidate => candidate.url === url)
    if (source === undefined) throw new RemoteError('offline-market/unknown-index', `Not a configured index source: ${url}`, { url })
    if (source.error !== undefined) {
      throw new RemoteError('offline-market/invalid-index-url', source.error, { url, reason: 'configured' })
    }
    const cached = this.cache.get(url)
    const usable = cached !== undefined && (cached.expiresAt > Date.now() || cached.document.fetchedAt === fetchedAt)
    return !refresh && usable ? cached.document : await this.fetchShared(url)
  }

  /** Annotate the named plugins with the profile's current bundle records and exemptions. */
  private async annotator(names: readonly string[]): Promise<(plugin: MarketPlugin) => MarketListingEntry> {
    const bundles = await this.ctx.pluginManager.listBundles({ names })
    const { exemptions } = this.ctx.pluginManager.listVersionExemptions()
    const runtimeVersion = hostRuntimeVersion()
    return plugin => listingOf(plugin, bundles, exemptions, runtimeVersion)
  }

  /**
   * The configured sources as written, each with the refusal that makes it unusable. Settings and profile files can
   * write a noncanonical address, so every use validates it. An unusable source is listed with its error
   * and never fetched, and a repeated URL counts once.
   */
  private sources(): { readonly url: string; readonly error?: string }[] {
    const url = this.config.releaseSource
    try {
      normalizeIndexUrl(url)
      return [{ url }]
    } catch (error) {
      return [{ url, error: messageOf(error) }]
    }
  }

  private configured(url: string): boolean {
    return this.sources().some(source => source.url === url && source.error === undefined)
  }

  private fetchShared(url: string): Promise<IndexDocument> {
    let pending = this.pending.get(url)
    if (pending === undefined) {
      pending = this.fetchIndex(url).then((index) => {
        // Distinct per URL even when two fetches finish within one millisecond.
        const fetchedAt = Math.max(Date.now(), (this.cache.get(url)?.document.fetchedAt ?? 0) + 1)
        const document = { index, fetchedAt, search: new MarketSearch(index) }
        if (this.configured(url)) {
          this.cache.set(url, { document, expiresAt: Date.now() + this.config.cacheTtlMs })
          this.releaseArtifactsCache = undefined
          this.errors.delete(url)
        }
        return document
      }, (error: unknown) => {
        if (this.configured(url)) this.errors.set(url, messageOf(error))
        throw error
      }).finally(() => { this.pending.delete(url) })
      this.pending.set(url, pending)
    }
    return pending
  }

  private async fetchIndex(url: string): Promise<MarketIndex> {
    const git = url.startsWith('git+')
    const timeoutMs = git ? this.config.detailGitTimeoutMs : this.config.fetchTimeoutMs
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(timeoutMs)])
    const failed = (reason: string, cause?: unknown): RemoteError =>
      new RemoteError('offline-market/fetch-failed', `Could not fetch ${url}: ${reason}`, { url, reason }, { cause })
    const fetched = git
      ? { bytes: await this.readGitIndex(url, signal, failed), tag: undefined }
      : await this.fetchIndexBody(url, signal, failed)
    const { bytes, tag } = fetched
    const result = await parseIndexInWorker(bytes, url, this.lifetime.signal).catch((error: unknown) => {
      throw failed(messageOf(error), error)
    })
    if (result.ok) {
      // Only a document that parsed names the release its sidecar lives in.
      if (tag !== undefined) this.releaseTags.set(url, tag)
      return result.index
    }
    throw new RemoteError('offline-market/invalid-index', `${url}: ${result.message}`, { url, path: result.path, reason: result.reason })
  }

  private async readGitIndex(url: string, signal: AbortSignal, failed: (reason: string) => RemoteError): Promise<Uint8Array> {
    const { repository, ref, path } = parseGitMarketIndexSource(url)
    let bytes: Uint8Array | undefined
    try {
      bytes = await this.repositories.readIndex(repository, ref, path, this.config.maxBytes, signal)
    } catch (error) {
      if (signal.aborted) throw failed(messageOf(signal.reason))
      if (error instanceof DetailFailure) {
        switch (error.reason) {
          case 'denied': throw failed('Git could not read the repository. Check Host Git authentication, repository permissions, and the branch or commit')
          case 'git-unavailable': throw failed('Git is unavailable on the Host')
          case 'network': throw failed('Git could not connect to the repository')
          case 'too-large': throw failed('The Git index file or repository exceeds its size limit')
          default: break
        }
      }
      throw failed('Git could not read the index file on the Host')
    }
    if (bytes === undefined) throw failed(`No regular index file at ${path}`)
    return Uint8Array.from(bytes)
  }

  /**
   * GET the index following GitHub Release redirects by hand: `latest/download`
   * answers 302 to a tag-pinned `releases/download/<tag>/...` URL and then to
   * the object store. Following here also captures the tag, so the sidecar is
   * read from that same release instead of re-resolving `latest`.
   */
  private async fetchIndexResponse(
    url: string, signal: AbortSignal, failed: (reason: string, cause?: unknown) => RemoteError,
  ): Promise<{ readonly response: Response; readonly tag: string | undefined }> {
    let target = url
    let tag: string | undefined
    for (let hop = 0; hop <= 5; hop += 1) {
      tag = releaseDownloadTag(target) ?? tag
      let response: Response
      try {
        response = await fetch(target, { signal, redirect: 'manual', headers: { accept: 'application/json' } })
      } catch (error) {
        throw failed(causeChainOf(error), error)
      }
      if (response.status < 300 || response.status >= 400) {
        // The tag travels with the body rather than into the cache: a redirect
        // that ends in an error or invalid JSON must not leave the sidecar
        // reading a release the index was not served from.
        return { response, tag }
      }
      const location = response.headers.get('location')
      await response.body?.cancel()
      if (location === null) throw failed(`HTTP ${String(response.status)} redirect without Location`)
      if (hop === 5) throw failed('too many redirects')
      let next: URL
      try {
        next = new URL(location, target)
      } catch {
        throw failed(`invalid redirect Location: ${location}`)
      }
      if (next.protocol !== 'https:' && next.protocol !== 'http:') throw failed(`unsupported redirect protocol ${next.protocol}`)
      target = next.href
    }
    throw failed('too many redirects')
  }

  private async fetchIndexBody(
    url: string, signal: AbortSignal, failed: (reason: string, cause?: unknown) => RemoteError,
  ): Promise<{ readonly bytes: Uint8Array; readonly tag: string | undefined }> {
    const { response, tag } = await this.fetchIndexResponse(url, signal, failed)
    if (!response.ok) {
      await response.body?.cancel()
      throw failed(`HTTP ${String(response.status)}`)
    }
    return { bytes: await this.readBody(response, failed), tag }
  }

  /** Read the whole body, refusing it as soon as it exceeds `maxBytes`. */
  private async readBody(response: Response, failed: (reason: string, cause?: unknown) => RemoteError, limit = this.config.maxBytes): Promise<Uint8Array> {
    const tooLarge = `body exceeds ${String(limit)} bytes`
    if (Number(response.headers.get('content-length') ?? 0) > limit) {
      await response.body?.cancel()
      throw failed(tooLarge)
    }
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      for await (const chunk of response.body ?? []) {
        size += chunk.byteLength
        if (size > limit) throw failed(tooLarge)
        chunks.push(chunk)
      }
    } catch (error) {
      if (error instanceof RemoteError) throw error
      throw failed(messageOf(error), error)
    }
    const body = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) {
      body.set(chunk, offset)
      offset += chunk.byteLength
    }
    return body
  }
}

function listingOf(
  plugin: MarketPlugin, bundles: readonly BundleInfo[], exemptions: Readonly<Record<string, readonly string[]>>, runtimeVersion: string,
): MarketListingEntry {
  const bundle = bundles.find(candidate => candidate.name === plugin.name)
  // A Git copy updates only to another commit of the repository directory it came from.
  const origin = bundle?.update === 'git' && bundle.source !== undefined ? pinnedGitOrigin(bundle.source) : undefined
  const installedVersion = bundle?.version
  const versions = plugin.versions.map((version): MarketListingVersion => {
    const install = marketInstallTarget(plugin.name, version)
    const update = origin !== undefined && installedVersion !== undefined && isNewerVersion(version.version, installedVersion)
      && pinnedGitOrigin(install.spec) === origin
    return { ...version, install, compatibility: compatibilityOf(plugin.name, version, exemptions, runtimeVersion), update }
  })
  const compatible = versions.filter(version => version.compatibility.compatible)
  const stable = plugin.versions.some(version => semver.prerelease(version.version) === null)
  const defaultVersion = compatible.find(version => !stable || semver.prerelease(version.version) === null)?.version
  /* v8 ignore next -- parseMarketIndex guarantees a non-empty version list */
  const measured = defaultVersion ?? versions[0]?.version ?? ''
  return {
    ...plugin,
    versions,
    ...defaultVersion === undefined ? {} : { defaultVersion },
    installation: installationOf(bundle, measured),
  }
}

function installationOf(bundle: BundleInfo | undefined, version: string): MarketInstallation {
  // An on-demand catalog entry is listed before the profile installs it.
  if (bundle === undefined || (!bundle.installed && bundle.availability !== 'installation')) return { status: 'not-installed' }
  if (!bundle.installed) return { status: 'provided', ...bundle.version === undefined ? {} : { installedVersion: bundle.version } }
  if (bundle.version === undefined) return { status: 'different-version' }
  const installedVersion = bundle.version
  if (installedVersion === version) return { status: 'installed', installedVersion }
  const newer = isNewerVersion(version, installedVersion)
  return { status: newer ? 'update-available' : 'different-version', installedVersion }
}

function isNewerVersion(version: string, installedVersion: string): boolean {
  return semver.valid(version) !== null && semver.valid(installedVersion) !== null && semver.gt(version, installedVersion)
}

/**
 * The C library this process runs against, on the only platform where two
 * archives of one os/cpu can differ by it.
 *
 * Node reports the glibc it linked against; its absence means the binary is not
 * a glibc build, which on Linux is musl. Another operating system has no such
 * split, so it states nothing and matches every variant.
 * @returns `glibc`, `musl`, or undefined when the distinction does not apply.
 */
function hostLibc(): string | undefined {
  if (process.platform !== 'linux') return undefined
  const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: unknown } } | undefined
  return typeof report?.header?.glibcVersionRuntime === 'string' ? 'glibc' : 'musl'
}

/** The release variant this platform installs for one listed version, if any. */
function variantOf(name: string, version: string, artifacts: import('./release-source.ts').ReleaseArtifacts): import('./release-source.ts').ReleaseVariant | undefined {
  const artifact = artifacts.artifacts.find(item => item.name === name && item.version === version)
  const libc = hostLibc()
  return artifact?.variants.find(item => (item.os === process.platform || item.os === 'any')
    && (item.cpu === process.arch || item.cpu === 'any')
    // A variant built for another C library holds binaries this process cannot
    // load, so it is not installable here even though os and cpu match.
    && (item.libc === undefined || libc === undefined || item.libc === libc))
}

/**
 * The localized texts of one version in a detail document, or an empty record
 * when the document lists no such version or lists a non-object there.
 */
function detailTexts(document: unknown, version: string): Record<string, string> {
  if (document === null || typeof document !== 'object') return {}
  const { versions } = document as { versions?: unknown }
  if (versions === null || typeof versions !== 'object' || Array.isArray(versions)) return {}
  const texts = (versions as Record<string, unknown>)[version]
  return texts !== null && typeof texts === 'object' && !Array.isArray(texts) ? texts as Record<string, string> : {}
}

/** Re-derive the installation status after filtering platform-less versions changed the default version. */
function installationFor(installation: MarketInstallation, version: string): MarketInstallation {
  const installedVersion = installation.installedVersion
  if (installedVersion === undefined || installation.status === 'provided') return installation
  if (installedVersion === version) return { status: 'installed', installedVersion }
  return { status: isNewerVersion(version, installedVersion) ? 'update-available' : 'different-version', installedVersion }
}

function compatibilityOf(
  name: string, version: MarketVersion, exemptions: Readonly<Record<string, readonly string[]>>, runtimeVersion: string,
): MarketCompatibility {
  const manifest = { name, version: version.version, ...version.engines.dsh === undefined ? {} : { engines: { dsh: version.engines.dsh } } }
  const issue = evaluatePluginCompatibility(manifest, exemptions, runtimeVersion)
  if (issue === undefined) return { compatible: true }
  return { compatible: false, runtimeVersion: issue.runtimeVersion, requirements: issue.requirements, exempted: issue.exempted }
}
