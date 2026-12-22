import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = join(ROOT, 'scripts', 'apply-catalog-updates.mjs')

function runApply(root, updates) {
  return spawnSync(process.execPath, [SCRIPT], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, MARKET_ROOT: root, CATALOG_UPDATES: JSON.stringify(updates) },
  })
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-catalog-updates-test-'))
  await mkdir(join(root, 'catalog'), { recursive: true })
  const catalog = {
    plugins: [
      { id: 'dsh-context', source: { type: 'npm', name: 'dsh-context', version: '0.92.0' }, catalog: { title: { en: 'Context' } } },
      { id: 'dsh-better-edit', source: { type: 'npm', name: 'dsh-better-edit', version: '1.6.0' }, catalog: { title: { en: 'Edit' } } },
    ],
  }
  await writeFile(join(root, 'catalog', 'plugins.json'), `${JSON.stringify(catalog, null, 2)}\n`)
  return root
}

test('apply-catalog-updates bumps the named catalog targets and leaves the rest alone', async () => {
  const root = await fixture()
  try {
    const result = runApply(root, [{ id: 'dsh-context', name: 'dsh-context', from: '0.92.0', to: '0.99.0' }])
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
    const catalog = JSON.parse(await readFile(join(root, 'catalog', 'plugins.json'), 'utf8'))
    assert.equal(catalog.plugins[0].source.version, '0.99.0')
    assert.equal(catalog.plugins[1].source.version, '1.6.0')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('apply-catalog-updates refuses a stale update instead of overwriting a newer catalog edit', async () => {
  const root = await fixture()
  try {
    const result = runApply(root, [{ id: 'dsh-context', name: 'dsh-context', from: '0.92.0', to: '0.99.0' }])
    assert.equal(result.status, 0)
    const stale = runApply(root, [{ id: 'dsh-context', name: 'dsh-context', from: '0.92.0', to: '1.0.0' }])
    assert.notEqual(stale.status, 0)
    const catalog = JSON.parse(await readFile(join(root, 'catalog', 'plugins.json'), 'utf8'))
    assert.equal(catalog.plugins[0].source.version, '0.99.0')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the scheduled workflow propagates npm updates and commits the catalog after publishing', async () => {
  const text = await readFile(join(ROOT, '.github', 'workflows', 'market-release.yml'), 'utf8')
  assert.match(text, /needed: \$\{\{ steps\.check\.outputs\.needed \}\}\n      updates: \$\{\{ steps\.check\.outputs\.updates \}\}/u)
  assert.match(text, /updates: \$\{\{ needs\.preflight\.outputs\.updates \}\}/u)
  assert.match(text, /CATALOG_UPDATES: \$\{\{ needs\.preflight\.outputs\.updates \}\}/u)
  assert.match(text, /CATALOG_UPDATES: \$\{\{ needs\.prepare\.outputs\.updates \}\}/u)
  assert.match(text, /Commit scheduled catalog version updates/u)
  assert.match(text, /git push origin HEAD:main/u)
})
