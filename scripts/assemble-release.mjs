/**
 * Merge successful per-platform package fragments with the previous official
 * format-1 index. Failed targets never replace a published version.
 */
import { createHash } from 'node:crypto'
import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stableStringify } from './lib/stable-json.mjs'
import { legacyVariantKey, variantKey } from './lib/variant-key.mjs'
import { iconDataUrl } from './lib/package-icon.mjs'

const ROOT = process.env.MARKET_ROOT ? resolve(process.env.MARKET_ROOT) : resolve(dirname(fileURLToPath(import.meta.url)), '..')
const RELEASE_TAG = process.env.RELEASE_TAG || `market-${new Date().toISOString().replace(/[-:.TZ]/gu, '').slice(0, 14)}`
const REPO = process.env.GITHUB_REPOSITORY || 'ZhWn/dsh-plugins'
if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(REPO)) throw new Error('GITHUB_REPOSITORY is not owner/name')
if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(RELEASE_TAG)) throw new Error('RELEASE_TAG contains unsupported characters')
const REMOTE = process.env.ASSEMBLE_REMOTE === '1'

const catalog = JSON.parse(await readFile(join(ROOT, 'catalog', 'plugins.json'), 'utf8'))
const packageJson = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'))
const out = join(ROOT, 'dist', 'release')
await rm(out, { recursive: true, force: true })
await mkdir(out, { recursive: true })
const writtenAssets = new Set()
const detailHashes = new Map()
async function writeAsset(file, bytes) {
  await writeFile(join(out, file), bytes)
  writtenAssets.add(file)
}

async function jsonIfExists(path, fallback) {
  try { return JSON.parse(await readFile(path, 'utf8')) } catch (error) { if (error.code === 'ENOENT') return fallback; throw error }
}

const previous = {
  index: await jsonIfExists(join(ROOT, 'dist', 'previous', 'market-index.json'), { format: 1, title: { en: 'Offline Market', zh: '离线市场' }, metadata: { categories: {}, labels: {}, sortKeys: {} }, plugins: [] }),
  side: await jsonIfExists(join(ROOT, 'dist', 'previous', 'market-artifacts.json'), { format: 'offline-market/1', release: 'none', artifacts: [] }),
}
if (previous.index.format !== 1 || !Array.isArray(previous.index.plugins)) throw new Error('Previous market-index.json is not format 1')
if ((previous.side.format !== 'offline-market/1' && previous.side.format !== 'github-offline-market/1') || !Array.isArray(previous.side.artifacts)) throw new Error('Previous artifact sidecar has an unsupported format')

const fragmentRoot = join(ROOT, 'dist', 'fragments')
const fragments = []
for (const entry of await readdir(fragmentRoot, { withFileTypes: true }).catch(() => [])) {
  const dir = entry.isDirectory() ? join(fragmentRoot, entry.name) : fragmentRoot
  const path = entry.isDirectory() ? join(dir, 'fragment.json') : entry.isFile() && entry.name.endsWith('.json') ? join(fragmentRoot, entry.name) : null
  if (path === null) continue
  const value = await jsonIfExists(path, null)
  if (value !== null && Array.isArray(value.results)) fragments.push({ ...value, _dir: dir })
}
// A fragment that contradicts itself fails its own target only, like any other
// packaging failure, so one bad platform cannot block the other targets.
function validateResult(result, fragment) {
  // A build states the platform its bytes run on. A platform-independent build
  // states `any/any`, and a half-portable pair like `any/x64` is never valid.
  // One build may cover several platforms (npm selects each platform's optional
  // dependencies), so the variant is checked for being a real platform rather
  // than for matching the host that happened to run the build.
  const { os, cpu, libc } = result.variant ?? {}
  const portable = os === 'any' && cpu === 'any'
  const named = typeof os === 'string' && typeof cpu === 'string' && os !== 'any' && cpu !== 'any'
  if (!portable && !named) {
    return `variant os/cpu ${String(os)}/${String(cpu)} is neither any/any nor a concrete platform`
  }
  // A C library distinguishes two archives of the same os/cpu, so it is only
  // meaningful beside a concrete platform: `any/any/glibc` would claim a file
  // serves every platform while being built for one C library.
  if (libc !== undefined && (typeof libc !== 'string' || libc === '' || portable)) {
    return `variant libc ${String(libc)} is not valid for os/cpu ${String(os)}/${String(cpu)}`
  }
  // The platforms a fragment claims must include this variant, so a build cannot
  // publish an archive for a platform it did not say it built.
  const declared = Array.isArray(fragment.platforms) ? fragment.platforms : undefined
  // Match on a separator boundary: `linux-x64` must not be satisfied by a
  // declaration of `linux-x64foo`, and the libc suffix (`linux-x64-glibc`) is
  // allowed to follow. A variant that names its C library must match that
  // suffix too, so a musl archive cannot be published under a glibc build.
  const declaredHere = libc === undefined ? `${os}-${cpu}` : `${os}-${cpu}-${libc}`
  const covered = declared === undefined || declared.some(entry => entry === declaredHere || (libc === undefined && entry.startsWith(`${declaredHere}-`)))
  if (!portable && !covered) {
    return `variant os/cpu ${String(os)}/${String(cpu)}${libc === undefined ? '' : ` (${String(libc)})`} is not among the platforms this build declares (${declared.join(', ')})`
  }
  for (const file of [result.variant?.file, result.detail?.file]) {
    if (file === undefined) continue
    if (typeof file !== 'string' || file === '' || /[/\\\0]/u.test(file) || file.includes('..')) return `unsafe asset file name: ${String(file)}`
  }
  return undefined
}
const flat = []
for (const fragment of fragments) {
  for (const result of fragment.results) {
    const located = { ...result, os: fragment.os, cpu: fragment.cpu, _dir: fragment._dir }
    if (result.status === 'failed') { flat.push(located); continue }
    const problem = validateResult(result, fragment)
    flat.push(problem === undefined ? located : { ...located, _invalid: `invalid fragment result: ${problem}` })
  }
}

const failures = new Map()
const successes = []
for (const item of flat) {
  if (item.status === 'failed') {
    const list = failures.get(item.id) ?? []
    // A build covers several platforms now, so a failure names the platform it
    // happened on. Falling back to the fragment's host keeps older fragments,
    // which recorded only one platform, readable.
    const [failedOs, failedCpu, failedLibc] = typeof item.platform === 'string' && item.platform.includes('/')
      ? item.platform.split('/')
      : [item.os, item.cpu]
    list.push({ os: failedOs, cpu: failedCpu, ...(failedLibc === undefined ? {} : { libc: failedLibc }), message: item.message })
    failures.set(item.id, list)
  } else successes.push(item)
}

const byId = new Map()
for (const item of successes) {
  const list = byId.get(item.id) ?? []
  list.push(item)
  byId.set(item.id, list)
}

// Targets the build plan deliberately left out because their published form is
// current. They keep their previous entry; they are not failures.
const plannedSkip = new Set()
for (const fragment of fragments) {
  for (const id of Array.isArray(fragment.skipped) ? fragment.skipped : []) plannedSkip.add(id)
}

// Published package version -> platform -> digest must never change.
const priorDigests = new Map()
for (const artifact of previous.side.artifacts) {
  for (const variant of artifact.variants) priorDigests.set(`${artifact.name}@${artifact.version}/${variantKey(variant)}`, variant.sha256)
}

const previousPlugins = new Map(previous.index.plugins.map(plugin => [plugin.name, plugin]))
const previousArtifacts = new Map(previous.side.artifacts.map(item => [`${item.name}@${item.version}`, item]))
const plugins = []
const artifacts = []
const reportTargets = []
const activeNames = new Set()
let targetChanged = false

function localized(value) {
  if (typeof value === 'string' && value.trim() !== '') return { en: value }
  if (value !== null && typeof value === 'object') {
    const out = Object.fromEntries(Object.entries(value).filter(([, text]) => typeof text === 'string' && text.trim() !== ''))
    if (Object.keys(out).length > 0) return out
  }
  return undefined
}

function formatOneSource(source) {
  if (source.type === 'npm') return { type: 'npm' }
  if (source.type === 'git') return { type: 'git', url: source.url, commit: source.commit, ...(source.path === undefined ? {} : { path: source.path }) }
  if (source.type === 'local') return { type: 'git', url: `https://github.com/${REPO}`, commit: (process.env.GITHUB_SHA || '0'.repeat(40)), path: source.path }
  throw new Error(`unknown source type ${source.type}`)
}

function addOrReplacePlugin(name, plugin, artifact) {
  activeNames.add(name)
  const index = plugins.findIndex(item => item.name === name)
  if (index === -1) plugins.push(plugin)
  else plugins[index] = plugin
  upsertArtifact(artifact)
}

function upsertArtifact(artifact) {
  const aidx = artifacts.findIndex(item => item.name === artifact.name && item.version === artifact.version)
  if (aidx === -1) artifacts.push(artifact)
  else artifacts[aidx] = artifact
}

const metadataAdded = { categories: {}, labels: {}, sortKeys: {} }

for (const target of catalog.plugins) {
  const success = byId.get(target.id) ?? []
  const priorPlugin = previousPlugins.get(target.source?.name ?? target.id) ?? previousPlugins.get(target.id)
  const wantedName = success[0]?.name ?? target.source?.name ?? priorPlugin?.name
  if (wantedName !== undefined) activeNames.add(wantedName)
  const targetFailures = failures.get(target.id) ?? []
  if (success.length === 0) {
    if (priorPlugin !== undefined) {
      const oldVersion = priorPlugin.versions[0]?.version
      const oldArtifact = previousArtifacts.get(`${priorPlugin.name}@${oldVersion}`)
      if (oldArtifact === undefined) {
        // An index entry without a retained artifact cannot be served safely.
        reportTargets.push({ id: target.id, name: priorPlugin.name, status: 'failed', retainedVersion: null, failures: targetFailures, message: 'Previous index entry has no retained artifact; release must be repaired before publishing' })
        activeNames.delete(priorPlugin.name)
        continue
      }
      addOrReplacePlugin(priorPlugin.name, priorPlugin, oldArtifact)
      // A target the plan skipped was not built on purpose: its published
      // archive is what its catalog entry means, so nothing failed.
      const skippedOnPurpose = plannedSkip.has(target.id) && targetFailures.length === 0
      reportTargets.push({
        id: target.id, name: priorPlugin.name,
        status: skippedOnPurpose ? 'unchanged' : 'failed',
        retainedVersion: oldVersion,
        ...(skippedOnPurpose ? { reason: 'source version unchanged; published archive kept' } : { failures: targetFailures }),
      })
    } else {
      reportTargets.push({ id: target.id, ...(wantedName === undefined ? {} : { name: wantedName }), status: 'failed', retainedVersion: null, failures: targetFailures })
    }
    continue
  }

  const name = success[0].name
  const version = success[0].version
  const withDetail = success.filter(item => item.detail !== undefined)
  const invalid = success.find(item => item._invalid !== undefined)
  const disagreement = invalid !== undefined
    ? `${invalid._invalid} (${String(invalid.os)}/${String(invalid.cpu)})`
    : success.some(item => item.name !== name || item.version !== version)
    ? 'fragments disagree about identity'
    : withDetail.length > 0 && withDetail.length !== success.length
      ? 'fragments disagree about detail'
      : withDetail.length > 0 && new Set(withDetail.map(item => `${item.detail.file}:${item.detail.sha256}`)).size > 1
        ? 'fragments disagree about detail digest'
        : undefined
  if (disagreement !== undefined) {
    // A disagreement fails this target only: keep its published version and
    // let the other targets continue, like any other packaging failure.
    failures.set(target.id, [...(failures.get(target.id) ?? []), { os: 'any', cpu: 'any', message: disagreement }])
    if (priorPlugin !== undefined) {
      const oldArtifact = previousArtifacts.get(`${priorPlugin.name}@${priorPlugin.versions[0]?.version}`)
      if (oldArtifact !== undefined) addOrReplacePlugin(priorPlugin.name, priorPlugin, oldArtifact)
      else activeNames.delete(priorPlugin.name)
      reportTargets.push({ id: target.id, name: priorPlugin.name, status: 'failed', retainedVersion: priorPlugin.versions[0]?.version ?? null, failures: failures.get(target.id) ?? [] })
      continue
    }
    reportTargets.push({ id: target.id, name, status: 'failed', retainedVersion: null, failures: failures.get(target.id) ?? [] })
    continue
  }
  const priorVersion = priorPlugin?.versions[0]?.version
  const priorArtifact = priorVersion === undefined ? undefined : previousArtifacts.get(`${name}@${priorVersion}`)
  const priorVariantByKey = new Map((priorArtifact?.variants ?? []).map(item => [variantKey(item), item]))
  const variants = []
  const pendingAssets = []
  // Fragments whose variant this run actually keeps; the detail asset is read
  // from one of those, never from a fragment rejected for changed bytes.
  const accepted = []
  for (const item of success) {
    const key = `${name}@${version}/${variantKey(item.variant)}`
    // A variant published before the C library was recorded carries no `libc`,
    // yet the archive built on a glibc host is that glibc archive. Comparing
    // against the libc-less key keeps the immutability check working across the
    // change instead of republishing different bytes under the same version.
    const legacyKey = legacyVariantKey(item.variant)
    const old = priorDigests.get(key) ?? (legacyKey === undefined ? undefined : priorDigests.get(`${name}@${version}/${legacyKey}`))
    if (old !== undefined && old !== item.variant.sha256) {
      failures.set(target.id, [...(failures.get(target.id) ?? []), { os: item.os, cpu: item.cpu, message: `Refusing to replace ${key} with different bytes at the same version` }])
      continue
    }
    const priorVariant = priorVersion === version
      ? priorVariantByKey.get(variantKey(item.variant)) ?? (legacyKey === undefined ? undefined : priorVariantByKey.get(legacyKey))
      : undefined
    const sameVariant = priorVariant !== undefined && priorVariant.file === item.variant.file && priorVariant.sha256 === item.variant.sha256
    if (!sameVariant) {
      if (REMOTE) {
        pendingAssets.push({ file: item.variant.file, sha256: item.variant.sha256 })
      } else {
        const sourceFile = join(item._dir, 'artifacts', item.variant.file)
        const bytes = await readFile(sourceFile)
        if (createHash('sha256').update(bytes).digest('hex') !== item.variant.sha256) throw new Error(`Artifact digest changed after packaging: ${item.variant.file}`)
        pendingAssets.push({ file: item.variant.file, bytes })
      }
    }
    variants.push(sameVariant ? priorVariant : { ...item.variant, release: RELEASE_TAG })
    accepted.push(item)
  }
  // A platform that failed this run keeps its previously published variant.
  if (priorVersion === version && priorArtifact !== undefined) {
    const keys = new Set(variants.map(item => variantKey(item)))
    // One `any/any` variant replaces every per-platform one, so those are
    // dropped rather than kept beside a file that already serves them.
    const superseded = keys.has('any/any')
    for (const old of priorArtifact.variants) {
      if (keys.has(variantKey(old))) continue
      if (superseded) continue
      variants.push(old)
    }
  }
  if (variants.length === 0) {
    // All variants failed the immutability check: preserve the prior version.
    if (priorPlugin !== undefined) {
      const oldArtifact = previousArtifacts.get(`${priorPlugin.name}@${priorPlugin.versions[0]?.version}`)
      if (oldArtifact !== undefined) addOrReplacePlugin(priorPlugin.name, priorPlugin, oldArtifact)
      else activeNames.delete(priorPlugin.name)
      reportTargets.push({ id: target.id, name: priorPlugin.name, status: 'failed', retainedVersion: priorPlugin.versions[0]?.version ?? null, failures: failures.get(target.id) ?? [] })
      continue
    }
    reportTargets.push({ id: target.id, name, status: 'failed', retainedVersion: null, failures: failures.get(target.id) ?? [] })
    continue
  }

  let detail
  let detailBytes
  // No accepted fragment means every platform fell back to its published
  // variant, so the published detail stays authoritative too.
  const detailSource = accepted[0]
  if (detailSource === undefined) {
    detail = priorVersion === version ? priorArtifact?.detail : undefined
  } else if (detailSource.detail !== undefined) {
    if (REMOTE) {
      detail = { release: RELEASE_TAG, file: detailSource.detail.file, size: detailSource.detail.size }
      detailHashes.set(detail.file, detailSource.detail.sha256)
    } else {
      detailBytes = await readFile(join(detailSource._dir, 'details', detailSource.detail.file))
      detail = { release: RELEASE_TAG, file: detailSource.detail.file, size: detailBytes.length }
      detailHashes.set(detail.file, createHash('sha256').update(detailBytes).digest('hex'))
    }
    detail.sha256 = detailHashes.get(detail.file)
  }
  // Same version, same detail digest: reuse the published detail object so an
  // unchanged detail JSON is not uploaded again in the new release.
  if (detail !== undefined) {
    const priorDetail = priorArtifact?.detail
    if (priorDetail !== undefined && priorDetail.file === detail.file && priorDetail.sha256 === detail.sha256 && priorDetail.size === detail.size) {
      detail = priorDetail
    }
  }
  const meta = target.catalog ?? {}
  const icon = success.map(item => item.icon).find(value => value !== undefined)
  // A catalog entry may name its own category title; only a category without one
  // gets a default, and a title already published is never replaced by that default.
  if (typeof meta.category === 'string' && meta.category !== '' && metadataAdded.categories[meta.category] === undefined
    && previous.index.metadata?.categories?.[meta.category] === undefined) {
    metadataAdded.categories[meta.category] = {
      title: localized(meta.categoryTitle) ?? (meta.category === 'tools' ? { en: 'Tools', zh: '工具' } : { en: meta.category }),
    }
  }
  const metadata = {
    ...(meta.category === undefined ? {} : { category: meta.category }),
    keywords: Array.isArray(meta.keywords) ? meta.keywords : [],
    labels: Array.isArray(meta.labels) ? meta.labels : [],
    sortKeys: meta.sortKeys ?? {},
  }
  const title = localized(meta.title)
  const description = localized(meta.description)
  const formatVersion = {
    version,
    publishTimestamp: Math.floor(Date.now() / 1000),
    source: formatOneSource(success[0].source),
    engines: success[0].engines ?? {},
  }
  const plugin = {
    name,
    ...(title === undefined ? {} : { title }),
    ...(description === undefined ? {} : { description }),
    ...(icon === undefined ? {} : { icon }),
    ...(meta.author === undefined ? {} : { author: meta.author }),
    ...(meta.homepage === undefined ? {} : { homepage: meta.homepage }),
    metadata,
    versions: [formatVersion, ...(priorPlugin?.versions ?? []).filter(item => item.version !== version)],
  }
  const nextArtifact = { name, version, variants, ...(detail === undefined ? {} : { detail }) }
  const priorComparable = priorPlugin === undefined ? undefined : {
    ...priorPlugin,
    // Only the timestamp is volatile: a changed source or engines value must
    // make the target changed instead of being normalised away here.
    versions: priorPlugin.versions.map((item, index) => index === 0 ? { ...item, publishTimestamp: formatVersion.publishTimestamp } : item),
  }
  const priorVariantMap = Object.fromEntries((priorArtifact?.variants ?? []).map(v => [variantKey(v), v.sha256]))
  const nextVariantMap = Object.fromEntries(variants.map(v => [variantKey(v), v.sha256]))
  const unchanged = priorVersion === version && priorPlugin !== undefined && priorArtifact !== undefined &&
    stableStringify(priorComparable) === stableStringify(plugin) &&
    stableStringify(priorVariantMap) === stableStringify(nextVariantMap) &&
    (priorArtifact.detail?.size ?? null) === (detail?.size ?? null) &&
    (priorArtifact.detail?.sha256 ?? null) === (detail?.sha256 ?? null)
  if (unchanged) {
    addOrReplacePlugin(name, priorPlugin, priorArtifact)
    reportTargets.push({ id: target.id, name, version, status: 'unchanged', ...(failures.has(target.id) ? { partialFailures: failures.get(target.id) } : {}) })
    continue
  }
  for (const asset of pendingAssets) {
    if (REMOTE) writtenAssets.add(asset.file)
    else await writeAsset(asset.file, asset.bytes)
  }
  if (detail !== undefined && detail.release === RELEASE_TAG) {
    if (detailBytes !== undefined) await writeAsset(detail.file, detailBytes)
    else if (REMOTE) writtenAssets.add(detail.file)
  }
  targetChanged = true
  addOrReplacePlugin(name, plugin, nextArtifact)
  // When the version changed, retain the whole previous version as a fallback
  // for platforms whose new variant failed.
  if (priorVersion !== undefined && priorVersion !== version && priorArtifact !== undefined) {
    upsertArtifact(priorArtifact)
  }
  reportTargets.push({ id: target.id, name, version, status: 'success', variants: variants.map(({ file, sha256, os, cpu, libc }) => ({ file, sha256, os, cpu, ...(libc === undefined ? {} : { libc }) })), ...(failures.has(target.id) ? { partialFailures: failures.get(target.id) } : {}) })
}

// Marketplace itself. The built tgz is already self-contained and has no
// third-party runtime dependencies outside the plugin file.
const marketArtefact = join(ROOT, 'dist', `dsh-offline-market-${packageJson.version}.tgz`)
let marketBytes
try { marketBytes = await readFile(marketArtefact) } catch { marketBytes = undefined }
let selfPublished = false
let selfChanged = false
let marketInfo
if (REMOTE) {
  const metaPath = process.env.MARKET_META_FILE || join(ROOT, 'dist', 'fragments', 'market-fragment.json')
  const meta = JSON.parse(await readFile(metaPath, 'utf8'))
  marketInfo = { digest: meta.sha256, file: meta.file, size: meta.size }
} else if (marketBytes !== undefined) {
  const digest = createHash('sha256').update(marketBytes).digest('hex')
  marketInfo = { digest, file: `dsh-offline-market-${packageJson.version}-sha-${digest.slice(0, 10)}.tgz`, size: marketBytes.length }
}
if (marketInfo !== undefined) {
  const { digest, file, size: marketSize } = marketInfo
  const readme = (await readFile(join(ROOT, 'README.md'), 'utf8')).replaceAll('\r\n', '\n').replaceAll('\r', '\n')
  const detailFile = `dsh-offline-market-${packageJson.version}.json`
  const detailBytes = Buffer.from(JSON.stringify({ versions: { [packageJson.version]: { en: readme.slice(0, 900_000), zh: readme.slice(0, 900_000) } } }))
  detailHashes.set(detailFile, createHash('sha256').update(detailBytes).digest('hex'))
  const name = 'dsh-offline-market'
  if (metadataAdded.categories.tools === undefined && previous.index.metadata?.categories?.tools === undefined) {
    metadataAdded.categories.tools = { title: { en: 'Tools', zh: '工具' } }
  }
  const formatVersion = {
    version: packageJson.version,
    publishTimestamp: Math.floor(Date.now() / 1000),
    source: formatOneSource({ type: 'git', url: `https://github.com/${REPO}`, commit: process.env.GITHUB_SHA || '0'.repeat(40) }),
    engines: { dsh: '>=0.3.0-rc.1 <0.4.0' },
  }
  const previousSelfPlugin = previousPlugins.get(name)
  const selfIcon = await iconDataUrl(ROOT, { icon: 'market/icon.svg' })
  const plugin = {
    name,
    title: { en: 'Offline Market', zh: '离线市场' },
    description: { en: 'Independent release-backed plugin market with verified offline installation.', zh: '只从 GitHub Release 读取列表并验证离线安装包的独立插件市场。' },
    ...(selfIcon === undefined ? {} : { icon: selfIcon }),
    author: 'ZhWn',
    homepage: `https://github.com/${REPO}`,
    metadata: { category: 'tools', keywords: ['dsh', 'dsh-plugin', 'offline-market', 'offline'], labels: [], sortKeys: {} },
    versions: [formatVersion, ...(previousSelfPlugin?.versions ?? []).filter(item => item.version !== packageJson.version)],
  }
  const previousSelf = previousArtifacts.get(`${name}@${packageJson.version}`)
  const priorComparable = previousSelfPlugin === undefined ? undefined : {
    ...previousSelfPlugin,
    versions: previousSelfPlugin.versions.map((item, index) => index === 0
      ? { ...item, publishTimestamp: formatVersion.publishTimestamp, source: { ...item.source, commit: formatVersion.source.commit } }
      : item),
  }
  const selfDetailHash = createHash('sha256').update(detailBytes).digest('hex')
  const sameSelfVariant = previousSelf !== undefined && previousSelf.variants.length === 1 && previousSelf.variants[0].file === file &&
    previousSelf.variants[0].sha256 === digest && previousSelf.variants[0].size === marketSize
  const unchanged = previousSelfPlugin !== undefined && previousSelf !== undefined &&
    sameSelfVariant &&
    previousSelf.detail?.file === detailFile && previousSelf.detail?.size === detailBytes.length &&
    previousSelf.detail?.sha256 === selfDetailHash &&
    stableStringify(priorComparable) === stableStringify(plugin)
  if (unchanged) {
    addOrReplacePlugin(name, previousSelfPlugin, previousSelf)
  } else {
    if (!sameSelfVariant) {
      if (REMOTE) writtenAssets.add(file)
      else await writeAsset(file, marketBytes)
    }
    await writeAsset(detailFile, detailBytes)
    addOrReplacePlugin(name, plugin, {
      name, version: packageJson.version,
      variants: [sameSelfVariant ? previousSelf.variants[0] : { os: 'any', cpu: 'any', release: RELEASE_TAG, file, sha256: digest, size: marketSize }],
      detail: { release: RELEASE_TAG, file: detailFile, size: detailBytes.length, sha256: selfDetailHash },
    })
    selfChanged = true
  }
  selfPublished = true
}

// Every version still listed in the index keeps its artifact record. Without
// this an older fallback version would silently lose its sidecar entry on an
// unchanged run, and its release would stop being protected from cleanup.
for (const artifact of previous.side.artifacts) {
  if (!activeNames.has(artifact.name)) continue
  if (artifacts.some(item => item.name === artifact.name && item.version === artifact.version)) continue
  const plugin = plugins.find(item => item.name === artifact.name)
  if (plugin?.versions.some(item => item.version === artifact.version)) artifacts.push(artifact)
}

// Explicit catalog removals disappear. Failed targets were added above and are
// therefore retained.
const finalPlugins = plugins.filter(plugin => activeNames.has(plugin.name))
const finalArtifacts = artifacts.filter(item => activeNames.has(item.name))
const finalIndex = {
  format: 1,
  title: previous.index.title ?? { en: 'Offline Market' },
  ...(previous.index.description === undefined ? {} : { description: previous.index.description }),
  metadata: {
    ...previous.index.metadata,
    categories: { ...(previous.index.metadata?.categories ?? {}), ...metadataAdded.categories },
    labels: { ...(previous.index.metadata?.labels ?? {}), ...metadataAdded.labels },
    sortKeys: { ...(previous.index.metadata?.sortKeys ?? {}), ...metadataAdded.sortKeys },
  },
  plugins: finalPlugins, // previous order was retained by addOrReplacePlugin; new entries are at the end
}

// Any carried artifact must still be downloadable from its immutable release.
if (process.env.VERIFY_HISTORICAL === '1') {
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    ...(process.env.GH_TOKEN ? { Authorization: `Bearer ${process.env.GH_TOKEN}` } : {}),
  }
  const releaseCache = new Map()
  const getRelease = async (release) => {
    if (!releaseCache.has(release)) {
      releaseCache.set(release, (async () => {
        const response = await fetch(`https://api.github.com/repos/${REPO}/releases/tags/${encodeURIComponent(release)}`, {
          headers, signal: AbortSignal.timeout(20_000),
        }).catch(() => null)
        if (response === null || !response.ok) throw new Error(`Cannot read retained release ${release}`)
        return response.json()
      })())
    }
    return releaseCache.get(release)
  }
  const assertDownloadable = async (release, file) => {
    const releaseInfo = await getRelease(release)
    const asset = (releaseInfo.assets ?? []).find(candidate => candidate.name === file)
    if (asset === undefined) throw new Error(`Retained artifact is missing from release ${release}: ${file}`)
    const response = await fetch(asset.url, {
      method: 'GET', headers: { ...headers, Accept: 'application/octet-stream', Range: 'bytes=0-0' }, signal: AbortSignal.timeout(20_000),
    }).catch(() => null)
    await response?.body?.cancel()
    if (response === null || !response.ok) {
      throw new Error(`Retained artifact is missing from release ${release}: ${file}. Repair or republish that release before publishing.`)
    }
  }
  for (const artifact of finalArtifacts) {
    for (const variant of artifact.variants) {
      if (variant.release === RELEASE_TAG) continue
      await assertDownloadable(variant.release, variant.file)
    }
    if (artifact.detail !== undefined && artifact.detail.release !== RELEASE_TAG) await assertDownloadable(artifact.detail.release, artifact.detail.file)
  }
}

const sidecar = { format: 'offline-market/1', release: RELEASE_TAG, artifacts: finalArtifacts }
const report = {
  format: 'offline-market-report/1',
  release: RELEASE_TAG,
  generatedAt: new Date().toISOString(),
  selfPublished,
  targets: reportTargets,
}

const previousNames = new Set(previous.index.plugins.map(plugin => plugin.name))
const removed = [...previousNames].filter(name => !activeNames.has(name))
const shouldPublish = selfChanged || targetChanged || removed.length > 0
report.removed = removed
report.shouldPublish = shouldPublish
await mkdir(join(ROOT, 'dist', 'publish-plan'), { recursive: true })
const publishedFiles = [...writtenAssets].sort()
await writeFile(join(ROOT, 'dist', 'publish-plan', 'plan.json'), JSON.stringify({ shouldPublish, release: RELEASE_TAG, selfChanged, targetChanged, removed, publishedFiles }, null, 2))
const indexText = JSON.stringify(finalIndex, null, 2) + '\n'
const sideText = JSON.stringify(sidecar, null, 2) + '\n'
const reportText = JSON.stringify(report, null, 2) + '\n'
await writeFile(join(out, 'market-index.json'), indexText)
await writeFile(join(out, 'market-artifacts.json'), sideText)
await writeFile(join(out, 'market-report.json'), reportText)

const hashes = []
for (const item of finalArtifacts) for (const variant of item.variants) {
  if (variant.release === RELEASE_TAG) hashes.push(`${variant.sha256}  ${variant.file}`)
}
for (const item of finalArtifacts) if (item.detail !== undefined && item.detail.release === RELEASE_TAG) {
  const hash = detailHashes.get(item.detail.file) ?? createHash('sha256').update(await readFile(join(out, item.detail.file))).digest('hex')
  hashes.push(`${hash}  ${item.detail.file}`)
}
for (const name of ['market-index.json', 'market-artifacts.json', 'market-report.json']) hashes.push(`${createHash('sha256').update(await readFile(join(out, name))).digest('hex')}  ${name}`)
await writeFile(join(out, 'SHA256SUMS'), [...new Set(hashes)].sort().join('\n') + '\n')

console.log(JSON.stringify({ release: RELEASE_TAG, plugins: finalPlugins.length, artifacts: finalArtifacts.length, report: reportTargets, shouldPublish, publishedFiles }, null, 2))
