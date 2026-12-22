import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = join(ROOT, 'scripts', 'check-release-needed.mjs')

function runGate(root, indexPath, event = 'schedule', reportPath = join(root, 'latest-market-report.json'), outputPath = '') {
  const result = spawnSync(process.execPath, [SCRIPT], {
    cwd: ROOT,
    encoding: 'utf8',
    env: {
      ...process.env,
      MARKET_ROOT: root,
      GITHUB_REPOSITORY: 'example/repo',
      GITHUB_EVENT_NAME: event,
      CHANGE_GATE_INDEX_FILE: indexPath,
      CHANGE_GATE_REPORT_FILE: reportPath,
      CHECK_RELEASE_NPM_LATEST_FILE: join(root, 'latest-npm-latest.json'),
      GITHUB_OUTPUT: outputPath,
      GITHUB_STEP_SUMMARY: '',
    },
  })
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  return JSON.parse(result.stdout.trim().split('\n').pop())
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-gate-test-'))
  await mkdir(join(root, 'catalog'), { recursive: true })
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'fixture', version: '0.1.0' }))
  await writeFile(join(root, 'catalog', 'plugins.json'), JSON.stringify({
    plugins: [{
      id: 'dsh-context',
      source: { type: 'npm', name: 'dsh-context', version: '0.92.0' },
      catalog: { title: { en: 'Context' }, description: { en: 'Context tool' }, category: 'tools', keywords: ['dsh'], labels: [], sortKeys: {}, author: 'me', homepage: 'https://example.com' },
    }],
  }))
  const indexPath = join(root, 'latest-market-index.json')
  await writeFile(indexPath, JSON.stringify({
    format: 1,
    plugins: [
      {
        name: 'dsh-context',
        title: { en: 'Context' },
        description: { en: 'Context tool' },
        author: 'me',
        homepage: 'https://example.com',
        metadata: { category: 'tools', keywords: ['dsh'], labels: [], sortKeys: {} },
        versions: [{ version: '0.92.0' }],
      },
      { name: 'dsh-offline-market', metadata: { keywords: [], labels: [], sortKeys: {} }, versions: [{ version: '0.1.0' }] },
    ],
  }))
  await writeFile(join(root, 'latest-market-report.json'), JSON.stringify({
    targets: [{ id: 'dsh-context', status: 'success' }],
  }))
  await writeFile(join(root, 'latest-npm-latest.json'), JSON.stringify({
    'dsh-context': '0.92.0',
  }))
  return { root, indexPath }
}

test('check-release-needed skips a scheduled build when catalog matches the latest index', async () => {
  const { root, indexPath } = await fixture()
  try {
    assert.equal(runGate(root, indexPath).needed, false)
    assert.equal(runGate(root, indexPath, 'push').needed, true)
    assert.equal(runGate(root, indexPath, 'workflow_dispatch').needed, true)

    const catalogPath = join(root, 'catalog', 'plugins.json')
    const catalog = JSON.parse(await readFile(catalogPath, 'utf8'))
    catalog.plugins[0].source.version = '0.92.1'
    await writeFile(catalogPath, JSON.stringify(catalog))
    assert.equal(runGate(root, indexPath).needed, true)

    assert.equal(runGate(root, join(root, 'missing-index.json')).needed, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('check-release-needed retries when the previous report left a partial or failed target', async () => {
  const { root, indexPath } = await fixture()
  try {
    const reportPath = join(root, 'latest-market-report.json')
    await writeFile(reportPath, JSON.stringify({
      targets: [{ id: 'dsh-context', status: 'success', partialFailures: [{ os: 'darwin', cpu: 'arm64', message: 'failed' }] }],
    }))
    assert.equal(runGate(root, indexPath).needed, true)
    await writeFile(reportPath, JSON.stringify({ targets: [{ id: 'dsh-context', status: 'failed' }] }))
    assert.equal(runGate(root, indexPath).needed, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('check-release-needed schedules a build when npm has a newer version of a catalog target', async () => {
  const { root, indexPath } = await fixture()
  try {
    await writeFile(join(root, 'latest-npm-latest.json'), JSON.stringify({ 'dsh-context': '0.92.1' }))
    const result = runGate(root, indexPath)
    assert.equal(result.needed, true)
    assert.deepEqual(result.updates, [{
      id: 'dsh-context', name: 'dsh-context', from: '0.92.0', to: '0.92.1',
    }])
    assert.match(result.reason, /dsh-context: npm latest 0\.92\.1 > catalog 0\.92\.0/u)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('check-release-needed ignores an npm latest that is not newer than the catalog', async () => {
  const { root, indexPath } = await fixture()
  try {
    await writeFile(join(root, 'latest-npm-latest.json'), JSON.stringify({ 'dsh-context': '0.91.0' }))
    const result = runGate(root, indexPath)
    assert.equal(result.needed, false)
    assert.deepEqual(result.updates, [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('check-release-needed writes the npm update list to GITHUB_OUTPUT', async () => {
  const { root, indexPath } = await fixture()
  try {
    await writeFile(join(root, 'latest-npm-latest.json'), JSON.stringify({ 'dsh-context': '0.92.1' }))
    const outputPath = join(root, 'github-output.txt')
    const result = runGate(root, indexPath, 'schedule', join(root, 'latest-market-report.json'), outputPath)
    assert.equal(result.needed, true)
    const output = await readFile(outputPath, 'utf8')
    assert.match(output, /^needed=true$/mu)
    assert.match(output, /^updates=\[.+\]$/mu)
    assert.match(output, /"to":"0\.92\.1"/u)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('check-release-needed scans npm updates on a manual workflow_dispatch too', async () => {
  const { root, indexPath } = await fixture()
  try {
    await writeFile(join(root, 'latest-npm-latest.json'), JSON.stringify({ 'dsh-context': '0.92.1' }))
    const result = runGate(root, indexPath, 'workflow_dispatch')
    assert.equal(result.needed, true)
    assert.equal(result.updates[0].to, '0.92.1')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
