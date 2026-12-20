/**
 * The single release channel of the forked market. A deployment changes this
 * constant (or the `releaseSource` row config); there is no source list.
 */
export const DEFAULT_RELEASE_SOURCE = 'https://github.com/ZhWn/dsh-plugins/releases/latest/download/market-index.json'

/** A release tag or asset name: no separator, no traversal, no empty name. */
export const RELEASE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u

/**
 * The accepted `releaseSource` forms: a GitHub Release asset of `latest`, or of
 * one pinned tag, and the same two shapes on a loopback development server.
 * A query or fragment is refused because the sidecar address is derived from
 * the path alone.
 */
export const RELEASE_SOURCE_PATTERN = new RegExp([
  '^(?:',
  String.raw`https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+`,
  String.raw`|http:\/\/(?:127\.0\.0\.1|localhost):\d+`,
  String.raw`)\/releases\/(?:latest\/download|download\/[A-Za-z0-9][A-Za-z0-9._-]{0,127})`,
  String.raw`\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`,
].join(''), 'u')

/** Required sidecars live beside the official format-1 index in the same release. */
export const RELEASE_SIDECARS = {
  artifacts: 'market-artifacts.json',
  report: 'market-report.json',
} as const

/** Current sidecar format. The first published release used the legacy `github-` prefix. */
export const RELEASE_ARTIFACTS_FORMAT = 'offline-market/1'
export const LEGACY_RELEASE_ARTIFACTS_FORMAT = 'github-offline-market/1'

export interface ReleaseVariant {
  readonly os: string
  readonly cpu: string
  /**
   * The C library the archive was built against, on the platforms where that
   * distinguishes two otherwise identical variants: `linux/x64` built against
   * glibc and against musl hold different native binaries. Absent on a
   * portable archive and on a platform where the distinction does not apply.
   */
  readonly libc?: string
  readonly release: string
  readonly file: string
  readonly sha256: string
  readonly size: number
}

export interface ReleaseArtifact {
  readonly name: string
  readonly version: string
  readonly variants: readonly ReleaseVariant[]
  readonly detail?: { readonly release: string; readonly file: string; readonly size: number; readonly sha256?: string }
}

export interface ReleaseArtifacts {
  readonly format: typeof RELEASE_ARTIFACTS_FORMAT
  readonly release: string
  readonly artifacts: readonly ReleaseArtifact[]
}

/** Resolve a release asset beside the configured index URL. */
export function releaseAssetUrl(indexUrl: string, release: string, file: string): string {
  const url = new URL(indexUrl)
  const marker = '/releases/'
  const at = url.pathname.indexOf(marker)
  if (at === -1) throw new Error('release source must be a GitHub Release asset URL')
  const repo = url.pathname.slice(0, at)
  return `${url.origin}${repo}/releases/download/${encodeURIComponent(release)}/${encodeURIComponent(file)}`
}

export function parseReleaseArtifacts(value: unknown): ReleaseArtifacts {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('market-artifacts.json is not an object')
  const raw = value as Record<string, unknown>
  if ((raw.format !== RELEASE_ARTIFACTS_FORMAT && raw.format !== LEGACY_RELEASE_ARTIFACTS_FORMAT) || typeof raw.release !== 'string' || !Array.isArray(raw.artifacts)) {
    throw new Error('market-artifacts.json has an unsupported format')
  }
  if (!RELEASE_NAME.test(raw.release)) throw new Error('market-artifacts.json has an invalid release tag')
  const artifacts: ReleaseArtifact[] = []
  for (const item of raw.artifacts as unknown[]) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) throw new Error('artifact entry is not an object')
    const record = item as Record<string, unknown>
    if (typeof record.name !== 'string' || typeof record.version !== 'string' || !Array.isArray(record.variants)) throw new Error('artifact entry needs name, version and variants')
    const variants: ReleaseVariant[] = []
    for (const v of record.variants as unknown[]) {
      if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error('artifact variant is not an object')
      const r = v as Record<string, unknown>
      if (typeof r.os !== 'string' || typeof r.cpu !== 'string' || typeof r.release !== 'string' || typeof r.file !== 'string'
        || typeof r.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(r.sha256) || !Number.isSafeInteger(r.size) || (r.size as number) < 1) {
        throw new Error('artifact variant is invalid')
      }
      // The variant's own release and file name the download address; a tag or
      // name that leaves its path segment would address another asset.
      if (!RELEASE_NAME.test(r.release)) throw new Error(`artifact variant has an invalid release tag: ${r.release}`)
      if (!RELEASE_NAME.test(r.file)) throw new Error(`artifact variant has an invalid file name: ${r.file}`)
      if (r.libc !== undefined && (typeof r.libc !== 'string' || r.libc === '')) throw new Error('artifact variant has an invalid libc')
      variants.push({ os: r.os, cpu: r.cpu, ...(r.libc === undefined ? {} : { libc: r.libc }), release: r.release, file: r.file, sha256: r.sha256, size: r.size as number })
    }
    const detail = record.detail as Record<string, unknown> | undefined
    if (detail !== undefined && (typeof detail.release !== 'string' || typeof detail.file !== 'string' || !Number.isSafeInteger(detail.size))) {
      throw new Error('artifact detail is invalid')
    }
    if (detail !== undefined) {
      if (!RELEASE_NAME.test(detail.release as string)) throw new Error(`artifact detail has an invalid release tag: ${String(detail.release)}`)
      if (!RELEASE_NAME.test(detail.file as string)) throw new Error(`artifact detail has an invalid file name: ${String(detail.file)}`)
    }
    if (detail?.sha256 !== undefined && (typeof detail.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(detail.sha256))) {
      throw new Error('artifact detail sha256 is invalid')
    }
    artifacts.push({ name: record.name, version: record.version, variants, ...(detail === undefined ? {} : { detail: detail as { release: string; file: string; size: number; sha256?: string } }) })
  }
  return { format: RELEASE_ARTIFACTS_FORMAT, release: raw.release, artifacts }
}
