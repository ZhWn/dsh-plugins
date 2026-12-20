/**
 * Fetch the previous published index/sidecar through the GitHub API so a
 * transient error is never mistaken for a first publication. A 404 from
 * /releases/latest is the only "no previous release" signal; anything else
 * throws and aborts the release.
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repo = process.env.GITHUB_REPOSITORY
const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN
if (!repo) throw new Error('GITHUB_REPOSITORY is required')

const headers = {
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  ...(token ? { Authorization: `Bearer ${token}` } : {}),
}
const response = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
  headers, signal: AbortSignal.timeout(30_000),
})

if (response.status === 404) {
  console.log(JSON.stringify({ status: 'none', reason: 'no published release yet' }))
  process.exit(0)
}
if (!response.ok) throw new Error(`Cannot read latest release: HTTP ${response.status}`)
const release = await response.json()
const dir = join(ROOT, 'dist', 'previous')
await mkdir(dir, { recursive: true })
// The report is optional: an older release may predate it, and the build plan
// only uses it to retry targets whose last run failed.
for (const name of ['market-index.json', 'market-artifacts.json', 'market-report.json']) {
  const asset = (release.assets ?? []).find(candidate => candidate.name === name)
  if (asset === undefined) {
    if (name === 'market-report.json') continue
    throw new Error(`Latest release ${release.tag_name} has no ${name}`)
  }
  const assetResponse = await fetch(asset.url, {
    headers: { ...headers, Accept: 'application/octet-stream' },
    signal: AbortSignal.timeout(30_000),
  })
  if (!assetResponse.ok) throw new Error(`Cannot download ${name}: HTTP ${assetResponse.status}`)
  await writeFile(join(dir, name), Buffer.from(await assetResponse.arrayBuffer()))
}
console.log(JSON.stringify({ status: 'ok', release: release.tag_name }))
