/**
 * A target is rebuilt only when the thing it names changed. A dependency
 * publishing a new patch release must not rebuild a package whose published
 * archive already means its catalog version, because the new install would
 * produce different bytes for a version that must stay immutable.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { allTargetsFailed, failedTargets, planTargets } from '../scripts/lib/build-plan.mjs'

const catalog = {
  plugins: [
    { id: 'alpha', source: { type: 'npm', name: 'alpha', version: '1.0.0' }, catalog: { title: { en: 'Alpha' }, category: 'tools' } },
    { id: 'beta', source: { type: 'npm', name: 'beta', version: '2.0.0' }, catalog: { title: { en: 'Beta' }, category: 'tools' } },
    { id: 'gamma', source: { type: 'git', url: 'https://github.com/o/g', commit: 'abc' }, catalog: { title: { en: 'Gamma' }, category: 'tools' } },
  ],
}

/**
 * An index entry as the assembler publishes it for one catalog target. The
 * title must match the catalog entry, because the plan treats a differing title
 * as a metadata edit that needs a rebuild.
 */
const published = (name, version, title = name, extra = {}) => ({
  name,
  title: { en: title },
  metadata: { category: 'tools', keywords: [], labels: [], sortKeys: {} },
  versions: [{ version }],
  ...extra,
})

/** A published index holding every catalog target, as a real release does. */
const fullIndex = (versions = { alpha: '1.0.0', beta: '2.0.0', gamma: '0.0.0' }) => ({
  format: 1,
  plugins: [
    published('alpha', versions.alpha, 'Alpha'),
    published('beta', versions.beta, 'Beta'),
    published('gamma', versions.gamma, 'Gamma'),
  ],
})

test('an unchanged catalog builds nothing even after dependencies moved on', () => {
  // The published archives stay valid: their bytes are what those versions mean.
  const index = fullIndex()
  const plan = planTargets(catalog, index)
  assert.deepEqual(plan.build, [])
  assert.deepEqual(plan.skip.map(item => item.id), ['alpha', 'beta', 'gamma'])
})

test('a new source version rebuilds only that target', () => {
  const index = fullIndex()
  const bumped = structuredClone(catalog)
  bumped.plugins[0].source.version = '1.0.1'
  assert.deepEqual(planTargets(bumped, index).build, ['alpha'])
})

test('a catalog metadata edit rebuilds only that target', () => {
  const index = fullIndex()
  const edited = structuredClone(catalog)
  edited.plugins[1].catalog.title = { en: 'Beta Two' }
  assert.deepEqual(planTargets(edited, index).build, ['beta'])
})

test('a first publication builds every target', () => {
  assert.deepEqual(planTargets(catalog, undefined).build, ['alpha', 'beta', 'gamma'])
})

test('a target missing from the index is rebuilt', () => {
  const index = { format: 1, plugins: [published('alpha', '1.0.0', 'Alpha')] }
  assert.deepEqual(planTargets(catalog, index).build, ['beta', 'gamma'])
})

test('a target the previous run failed is retried although its source is unchanged', () => {
  const index = fullIndex()
  assert.deepEqual(planTargets(catalog, index, { failed: ['beta'] }).build, ['beta'])
})

test('a partial failure counts as a failure worth retrying', () => {
  assert.deepEqual(failedTargets({ targets: [
    { id: 'a', status: 'success' },
    { id: 'b', status: 'failed' },
    { id: 'c', status: 'success', partialFailures: [{ message: 'one platform failed' }] },
    { id: 'd', status: 'unchanged' },
  ] }), { failed: ['b', 'c'] })
})

test('forcing a platform build is not a rebuild trigger', () => {
  // `platformSpecific` decides how a target is packaged, not what it publishes,
  // so it is not part of the published view. Turning it on for an already
  // published target would otherwise rebuild it forever, because the index
  // cannot record the flag. Bump the version to force a fresh platform build.
  const index = fullIndex()
  const forced = structuredClone(catalog)
  forced.plugins[0].catalog.platformSpecific = true
  assert.deepEqual(planTargets(forced, index).build, [])
})

test('a git source is rebuilt only when its catalog entry changes', () => {
  const index = fullIndex()
  // The version is not comparable for a Git checkout, so an unchanged entry skips.
  assert.deepEqual(planTargets(catalog, index).build, [])
  const moved = structuredClone(catalog)
  moved.plugins[2].source.commit = 'def'
  // A Git commit is not published, so a moved commit alone cannot be detected
  // from the index; the catalog must state the change some other way.
  assert.deepEqual(planTargets(moved, index).build, [])
})

test('one failing target does not fail the run', () => {
  // A partial failure is normal: the other targets publish and the assembler
  // keeps the previously published version of the one that failed.
  const results = [
    { id: 'alpha', status: 'success' },
    { id: 'beta', status: 'failed', platform: 'linux/x64' },
    { id: 'beta', status: 'failed', platform: 'win32/x64' },
  ]
  assert.equal(allTargetsFailed(results, ['alpha', 'beta']), false)
})

test('every target failing on every platform fails the run', () => {
  // Nothing can be published, so a green workflow would hide a total failure
  // behind warnings in the log.
  const results = [
    { id: 'alpha', status: 'failed', platform: 'linux/x64' },
    { id: 'alpha', status: 'failed', platform: 'win32/x64' },
    { id: 'beta', status: 'failed', platform: 'linux/x64' },
    { id: 'beta', status: 'failed', platform: 'win32/x64' },
  ]
  assert.equal(allTargetsFailed(results, ['alpha', 'beta']), true)
})

test('one target succeeding on one platform is enough to keep the run green', () => {
  // The whole point of the per-platform loop: a package that cannot be built
  // for one platform still publishes the other.
  const results = [
    { id: 'alpha', status: 'failed', platform: 'linux/x64' },
    { id: 'alpha', status: 'success' },
    { id: 'beta', status: 'failed', platform: 'linux/x64' },
  ]
  assert.equal(allTargetsFailed(results, ['alpha', 'beta']), false)
})

test('a run with nothing selected is not a failure', () => {
  // An empty selection means the build plan had no work, not that work failed.
  assert.equal(allTargetsFailed([], []), false)
})
