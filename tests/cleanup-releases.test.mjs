import assert from 'node:assert/strict'
import test from 'node:test'
import { planReleaseCleanup, protectedTagsFromArtifacts } from '../scripts/lib/release-cleanup.mjs'

const NOW = Date.parse('2026-12-19T00:00:00Z')
const daysAgo = days => new Date(NOW - days * 24 * 60 * 60 * 1000).toISOString()
const release = (tagName, days, extra = {}) => ({
  id: tagName,
  tagName,
  createdAt: daysAgo(days),
  publishedAt: daysAgo(days),
  isDraft: false,
  ...extra,
})

test('cleanup protects referenced releases, a recent window, and the age grace period', () => {
  const plan = planReleaseCleanup([
    release('market-referenced', 200),
    release('market-newest', 5),
    release('market-young', 20),
    release('market-old', 90),
    release('market-older', 120),
    release('manual-release', 300),
    release('market-draft', 300, { isDraft: true }),
  ], { protectedTags: ['market-referenced'], keepRecent: 1, minAgeDays: 30, now: NOW })

  assert.deepEqual(plan.keepProtected, ['market-referenced'])
  assert.deepEqual(plan.keepRecent, ['market-newest'])
  assert.deepEqual(plan.keepYoung, ['market-young'])
  assert.deepEqual(plan.remove.map(item => item.tagName), ['market-old', 'market-older'])
})

test('artifacts sidecar release references include both variants and detail', () => {
  const tags = protectedTagsFromArtifacts({ artifacts: [{
    variants: [{ release: 'market-1-1' }, { release: 'market-2-1' }],
    detail: { release: 'market-3-1' },
  }] })
  assert.deepEqual([...tags].sort(), ['market-1-1', 'market-2-1', 'market-3-1'])
})
