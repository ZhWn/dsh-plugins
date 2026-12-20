import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

test('the market is built from forked official packages with an independent identity', async () => {
  const host = await readFile('packages/plugin-market/src/index.ts', 'utf8')
  const ui = await readFile('packages/ui-plugin-market/src/client/index.ts', 'utf8')
  assert.match(host, /super\(ctx, 'offlineMarket'\)/u)
  assert.match(host, /releaseSource/u)
  assert.match(host, /applyReleaseArtifacts/u)
  assert.match(host, /hostRuntimeVersion\(\)/u)
  const manifest = JSON.parse(await readFile('packages/plugin-market/package.json', 'utf8'))
  assert.equal(manifest.dependencies['@deepseek-ai/dsh-app-boot'], undefined)
  assert.ok(manifest.peerDependencies['@deepseek-ai/dsh-app-boot'])
  const build = await readFile('scripts/build-market.mjs', 'utf8')
  assert.match(build, /peerDependencies: peers/u)
  const targets = await readFile('scripts/package-targets.mjs', 'utf8')
  assert.doesNotMatch(targets, /delete copy\.peerDependencies/u)
  assert.match(targets, /auto-install-peers=false/u)
  assert.match(ui, /id: 'offline-market'/u)
  assert.match(ui, /'offlineMarket'/u)
  assert.doesNotMatch(host, /defineTool\s*\(/u)
  const bundle = await readFile('market/cordis.patch.yml', 'utf8')
  assert.match(bundle, /id: offline-market/u)
  assert.match(bundle, /name: dsh-offline-market\b/u)
  assert.doesNotMatch(bundle, /dsh-offline-market-host/u)
})
