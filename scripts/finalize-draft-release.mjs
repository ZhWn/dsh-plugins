/**
 * Turn the staging draft Release into the final release.
 *
 * Build jobs upload candidate files directly into a draft Release. The
 * assembler marks only this run's genuine delta in SHA256SUMS. This script:
 *  - deletes the whole draft when nothing changed;
 *  - removes candidate assets that are not part of the delta;
 *  - uploads the four metadata files produced by the assembler;
 *  - verifies the uploaded asset digests through the Release API.
 * No build artifact is downloaded.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'

const [tag, dir = 'dist/release'] = process.argv.slice(2)
const repo = process.env.GITHUB_REPOSITORY
const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN
if (!tag || !repo) throw new Error('usage: node scripts/finalize-draft-release.mjs <tag> [dir]; GITHUB_REPOSITORY is required')
if (!token) throw new Error('GH_TOKEN or GITHUB_TOKEN is required')

const headers = {
  Authorization: `Bearer ${token}`,
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
}

async function api(path, options = {}) {
  const response = await fetch(`https://api.github.com/repos/${repo}${path}`, { signal: AbortSignal.timeout(30_000), headers, ...options })
  return response
}

async function getRelease() {
  // GET /releases/tags/{tag} only sees published releases and returns 404 for a
  // draft. List releases (which includes drafts for a token with write access)
  // and find the tag there instead.
  for (let page = 1; ; page += 1) {
    const response = await api(`/releases?per_page=100&page=${page}`)
    if (!response.ok) throw new Error(`Cannot list releases to find draft ${tag}: HTTP ${response.status}`)
    const releases = await response.json()
    const found = releases.find(release => release.tag_name === tag)
    if (found !== undefined) return found
    if (releases.length < 100) break
  }
  throw new Error(`Cannot find draft release ${tag}`)
}

const plan = JSON.parse(await readFile('dist/publish-plan/plan.json', 'utf8'))
let release = await getRelease()
if (release.draft !== true) throw new Error(`Expected ${tag} to be a draft`)

if (!plan.shouldPublish) {
  const deletion = await api(`/releases/${release.id}`, { method: 'DELETE' })
  if (!deletion.ok && deletion.status !== 404) throw new Error(`Cannot delete empty draft ${tag}: HTTP ${deletion.status}`)
  const ref = await api(`/git/refs/tags/${encodeURIComponent(tag)}`, { method: 'DELETE' })
  if (!ref.ok && ref.status !== 404 && ref.status !== 422) throw new Error(`Cannot delete tag ${tag}: HTTP ${ref.status}`)
  console.log(JSON.stringify({ tag, shouldPublish: false, deletedDraft: true }))
  process.exit(0)
}

const sums = new Map()
for (const line of (await readFile(join(dir, 'SHA256SUMS'), 'utf8')).split(/\r?\n/u)) {
  if (line.trim() === '') continue
  const match = /^([0-9a-f]{64})  (.+)$/u.exec(line)
  if (match === null) throw new Error(`Invalid SHA256SUMS line: ${line}`)
  sums.set(match[2], match[1])
}

const allowed = new Set([...sums.keys(), 'SHA256SUMS'])
for (const asset of release.assets) {
  if (allowed.has(asset.name)) continue
  const response = await api(`/releases/assets/${asset.id}`, { method: 'DELETE' })
  if (!response.ok && response.status !== 404) throw new Error(`Cannot delete extra draft asset ${asset.name}: HTTP ${response.status}`)
}
release = await getRelease()

// Only metadata files exist locally after ASSEMBLE_REMOTE; build assets were staged by build jobs.
const localNames = (await readdir(dir, { withFileTypes: true })).filter(entry => entry.isFile()).map(entry => entry.name)
for (const name of localNames) if (!allowed.has(name)) throw new Error(`Local file is not listed in SHA256SUMS: ${name}`)
const toUpload = localNames.filter(name => !release.assets.some(asset => asset.name === name)).map(name => join(dir, name))
if (toUpload.length > 0) {
  execFileSync('gh', ['release', 'upload', tag, ...toUpload, '--repo', repo, '--clobber'], { stdio: 'inherit' })
}
release = await getRelease()

const assets = new Map(release.assets.map(asset => [asset.name, asset]))
const missing = [...sums.keys()].filter(name => !assets.has(name))
if (missing.length > 0) throw new Error(`Missing uploaded assets: ${missing.join(', ')}`)
const extra = [...assets.keys()].filter(name => !allowed.has(name))
if (extra.length > 0) throw new Error(`Unexpected uploaded assets: ${extra.join(', ')}`)
for (const [name, hash] of sums) {
  const asset = assets.get(name)
  if (asset.state !== 'uploaded') throw new Error(`Uploaded asset is not ready: ${name} (${asset.state})`)
  if (asset.digest !== `sha256:${hash}`) throw new Error(`Uploaded asset digest differs for ${name}: ${asset.digest ?? 'missing'} != sha256:${hash}`)
}
const sumsAsset = assets.get('SHA256SUMS')
const sumsHash = createHash('sha256').update(await readFile(join(dir, 'SHA256SUMS'))).digest('hex')
if (sumsAsset === undefined || sumsAsset.digest !== `sha256:${sumsHash}`) throw new Error('Uploaded SHA256SUMS digest differs')

console.log(JSON.stringify({ tag, shouldPublish: true, assets: sums.size }))
