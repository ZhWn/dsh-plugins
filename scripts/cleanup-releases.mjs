/**
 * Delete expired market-* releases while protecting everything the current
 * market-artifacts.json still references. Run after a successful publish, or
 * manually with --dry-run to inspect the decision.
 */
import { appendFile, readFile } from 'node:fs/promises'
import { planReleaseCleanup, protectedTagsFromArtifacts } from './lib/release-cleanup.mjs'

const repo = process.env.GITHUB_REPOSITORY
const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN
const dryRun = process.argv.includes('--dry-run') || process.env.CLEANUP_DRY_RUN === '1'
const keepRecent = Number(process.env.CLEANUP_KEEP_RECENT ?? 5)
const minAgeDays = Number(process.env.CLEANUP_MIN_AGE_DAYS ?? 30)
const sidecarPath = process.env.CLEANUP_ARTIFACTS ?? 'dist/release/market-artifacts.json'

if (!repo) throw new Error('GITHUB_REPOSITORY is required')
if (!token) throw new Error('GH_TOKEN or GITHUB_TOKEN is required')
if (!Number.isInteger(keepRecent) || keepRecent < 0) throw new Error('CLEANUP_KEEP_RECENT must be a non-negative integer')
if (!Number.isFinite(minAgeDays) || minAgeDays < 0) throw new Error('CLEANUP_MIN_AGE_DAYS must be a non-negative number')

const headers = {
  Authorization: `Bearer ${token}`,
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
}

async function api(url, options = {}) {
  return fetch(url, { signal: AbortSignal.timeout(30_000), headers, ...options })
}

const sidecar = JSON.parse(await readFile(sidecarPath, 'utf8'))
const protectedTags = protectedTagsFromArtifacts(sidecar)
if (process.env.CURRENT_RELEASE_TAG) protectedTags.add(process.env.CURRENT_RELEASE_TAG)

let latestTag
const latestResponse = await api(`https://api.github.com/repos/${repo}/releases/latest`)
if (latestResponse.ok) latestTag = (await latestResponse.json()).tag_name
if (latestTag) protectedTags.add(latestTag)

const releases = []
for (let page = 1; page <= 100; page += 1) {
  const response = await api(`https://api.github.com/repos/${repo}/releases?per_page=100&page=${page}`)
  if (!response.ok) throw new Error(`Cannot list releases: HTTP ${response.status}`)
  const batch = await response.json()
  releases.push(...batch.map(release => ({
    id: release.id,
    tagName: release.tag_name,
    createdAt: release.created_at,
    publishedAt: release.published_at,
    isDraft: release.draft,
    isPrerelease: release.prerelease,
  })))
  if (batch.length < 100) break
}

const plan = planReleaseCleanup(releases, { protectedTags, keepRecent, minAgeDays })
const result = {
  repo,
  dryRun,
  protected: plan.keepProtected.sort(),
  keptRecent: plan.keepRecent,
  keptYoung: plan.keepYoung,
  deleted: [],
}
for (const release of plan.remove) {
  if (dryRun) {
    result.deleted.push(release.tagName)
    continue
  }
  const deleted = await api(`https://api.github.com/repos/${repo}/releases/${release.id}`, { method: 'DELETE' })
  if (!deleted.ok && deleted.status !== 404) throw new Error(`Cannot delete release ${release.tagName}: HTTP ${deleted.status}`)
  const tag = await api(`https://api.github.com/repos/${repo}/git/ref/tags/${encodeURIComponent(release.tagName)}`, { method: 'DELETE' })
  if (!tag.ok && tag.status !== 404 && tag.status !== 422) throw new Error(`Cannot delete tag ${release.tagName}: HTTP ${tag.status}`)
  result.deleted.push(release.tagName)
}

console.log(JSON.stringify(result, null, 2))
if (process.env.GITHUB_STEP_SUMMARY) {
  const lines = [
    '## Release cleanup',
    '',
    `Deleted: ${result.deleted.length ? result.deleted.join(', ') : 'none'}${dryRun ? ' (dry run)' : ''}`,
    `Protected by current index: ${result.protected.length ? result.protected.join(', ') : 'none'}`,
    `Kept as recent window: ${result.keptRecent.length ? result.keptRecent.join(', ') : 'none'}`,
    `Kept inside age grace period: ${result.keptYoung.length ? result.keptYoung.join(', ') : 'none'}`,
    '',
  ]
  await appendFile(process.env.GITHUB_STEP_SUMMARY, lines.join('\n'))
}
