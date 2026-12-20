/**
 * Upload this platform's built files straight into the draft Release, plus a
 * small metadata fragment for the final assembly. Build products are never
 * downloaded again by another job.
 */
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, readFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tag = process.env.TAG
const repo = process.env.GITHUB_REPOSITORY
if (!tag || !repo) throw new Error('TAG and GITHUB_REPOSITORY are required')

const source = join(ROOT, 'dist', 'targets', 'fragment.json')
if (!existsSync(source)) {
  console.log('::warning title=Target fragment missing::package-targets produced no fragment')
  process.exit(0)
}
const fragment = JSON.parse(await readFile(source, 'utf8'))
const files = []
// One run now builds several platforms, and every platform of a target shares
// the same detail document. Upload each detail once.
const detailFiles = new Map()
for (const result of fragment.results) {
  if (result.status !== 'success') continue
  files.push(join(ROOT, 'dist', 'targets', 'artifacts', result.variant.file))
  if (result.detail !== undefined) {
    detailFiles.set(result.detail.file, { path: join(ROOT, 'dist', 'targets', 'details', result.detail.file), sha256: result.detail.sha256 })
  }
}
const platforms = Array.isArray(fragment.platforms) ? fragment.platforms : [`${fragment.os}-${fragment.cpu}`]
const fragmentName = `targets-fragment-${fragment.os}-${fragment.cpu}.json`
const fragmentCopy = join(ROOT, 'dist', 'targets', fragmentName)
await copyFile(source, fragmentCopy)
files.push(fragmentCopy)

if (files.length > 0) execFileSync('gh', ['release', 'upload', tag, ...files, '--repo', repo, '--clobber'], { stdio: 'inherit' })
// Detail JSON is identical on every platform. Upload without --clobber so only
// one platform can create the asset; the others confirm it exists and continue.
/** The digest of an asset already in the draft, null if absent, undefined if the view failed. */
function detailAssetDigest(name) {
  try {
    const output = execFileSync('gh', ['release', 'view', tag, '--repo', repo, '--json', 'assets'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    })
    const asset = JSON.parse(output).assets.find(item => item.name === name)
    return asset === undefined ? null : (typeof asset.digest === 'string' ? asset.digest : '')
  } catch { return undefined }
}
for (const detail of detailFiles.values()) {
  try {
    execFileSync('gh', ['release', 'upload', tag, detail.path, '--repo', repo], { stdio: 'inherit' })
  } catch (error) {
    const digest = detailAssetDigest(basename(detail.path))
    if (digest === undefined || digest === null) throw new Error(`Detail upload failed: ${detail.path}`, { cause: error })
    if (detail.sha256 !== undefined && digest !== `sha256:${detail.sha256}`) {
      throw new Error(`Detail asset digest differs: ${detail.path}: ${digest} != sha256:${detail.sha256}`)
    }
    console.log(`::notice title=Detail upload shared::${detail.path}`)
  }
}
console.log(JSON.stringify({ staged: files.length + detailFiles.size, fragment: fragmentName, platforms }))
