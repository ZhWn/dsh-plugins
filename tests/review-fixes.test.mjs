/**
 * Regression guards for the review fixes: each assertion names the behaviour a
 * refactor could silently undo. They are static checks, not a substitute for the
 * real DSH profile verification in docs/INSTALL-VERIFICATION.md.
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const read = path => readFile(path, 'utf8')

test('the market reads plugin details only from its Release assets', async () => {
  const host = await read('packages/plugin-market/src/index.ts')
  assert.doesNotMatch(host, /npmLocation|readDetail\(|repositoryFiles\(/u)
  assert.match(host, /releaseDocuments/u)
  assert.match(host, /variantOf\(/u)
})

test('the sidecar cache is bound to the resolved release tag', async () => {
  const host = await read('packages/plugin-market/src/index.ts')
  assert.match(host, /readonly tag: string \| undefined/u)
  assert.match(host, /this\.releaseArtifactsCache\.tag === this\.releaseTags\.get\(url\)/u)
  assert.match(host, /this\.releaseArtifactsCache = undefined/u)
})

test('pagination counts only the plugins this platform can install', async () => {
  const host = await read('packages/plugin-market/src/index.ts')
  assert.match(host, /const available = matching\.filter/u)
  assert.match(host, /total: available\.length/u)
  assert.match(host, /installation: installationFor\(entry\.installation, measured\)/u)
})

test('the market no longer carries the removed index-source settings', async () => {
  const host = await read('packages/plugin-market/src/index.ts')
  assert.doesNotMatch(host, /Volatile|config\.indexes|PluginMarketError/u)
  const locales = await read('packages/ui-plugin-market/src/client/locales.ts')
  // Every index-source key is gone from every dictionary, not just the three a
  // first pass removed: a leftover key in one language is dead copy that a
  // future refactor could mistake for a live string.
  for (const key of ['manageSources', 'sourcesTitle', 'sourceUrl', 'addFirstSource', 'sourcesDescription', 'sourcesLabel',
    'sourcePath', 'sourceRef', 'sourceDefaultRef', 'sourceInvalidGit', 'sourceRepositoryPlaceholder', 'sourcePathPlaceholder',
    'sourcePlaceholder', 'removeSourceNamed', 'sourcesTrust', 'sourceInvalid', 'sourceDuplicate', 'sourceUnavailable', 'sourceFailed']) {
    assert.ok(!locales.includes(key), key)
  }
})

test('every dictionary declares exactly the keys of the source dictionary', async () => {
  const locales = await read('packages/ui-plugin-market/src/client/locales.ts')
  const keysOf = (language) => {
    const block = new RegExp(`export const ${language} = \\{([\\s\\S]*?)\\n\\} (?:as const|satisfies)`, 'u').exec(locales)
    assert.ok(block !== null, language)
    return [...block[1].matchAll(/^\s*'?([A-Za-z0-9_]+)'?\s*:/gmu)].map(match => match[1]).sort()
  }
  const source = keysOf('zh')
  assert.equal(source.length, 73)
  for (const language of ['en', 'ja', 'es', 'fr', 'de', 'ru', 'pt']) {
    assert.deepEqual(keysOf(language), source, language)
  }
})

test('the Discover toolbar no longer carries an index-source selector', async () => {
  const ui = await read('packages/ui-plugin-market/src/client/DiscoverSection.tsx')
  assert.doesNotMatch(ui, /indexMenuItems|marketMenu|marketButton|marketName|indexMenuName/u)
  const locales = await read('packages/ui-plugin-market/src/client/locales.ts')
  assert.ok(!locales.includes('marketMenu'))
})

test('package manifest icons flow from the fragment into the market index', async () => {
  const targets = await read('scripts/package-targets.mjs')
  assert.match(targets, /iconDataUrl\(pkg, normalized\)/u)
  assert.match(targets, /\.\.\.\(icon === undefined \? \{\} : \{ icon \}\)/u)
  const assemble = await read('scripts/assemble-release.mjs')
  assert.match(assemble, /success\.map\(item => item\.icon\)/u)
  assert.match(assemble, /iconDataUrl\(ROOT, \{ icon: 'market\/icon\.svg' \}\)/u)
})

test('the client keeps its remote across an awaited comparison', async () => {
  const store = await read('packages/ui-plugin-market/src/client/market-store.ts')
  const readDetail = store.slice(store.indexOf('private async readDetail'))
  const body = readDetail.slice(0, readDetail.indexOf('\n  }'))
  const captured = body.indexOf('this.ctx.get(')
  const awaited = body.indexOf('await')
  assert.ok(captured >= 0 && captured < awaited, body)
})

test('build helpers survive unusual source URLs and clean module imports', async () => {
  const build = await read('scripts/build-market.mjs')
  assert.match(build, /JSON\.stringify\(SOURCE\)/u)
  assert.doesNotMatch(build, /await import\('node:fs\/promises'\)/u)
})

test('release scripts bound their GitHub requests and reuse the prepared tag', async () => {
  for (const path of ['scripts/finalize-draft-release.mjs', 'scripts/cleanup-releases.mjs']) {
    assert.match(await read(path), /AbortSignal\.timeout/u, path)
  }
  const workflow = await read('.github/workflows/market-release.yml')
  assert.doesNotMatch(workflow, /RELEASE_TAG: market-\$\{\{ github\.run_number \}\}/u)
  assert.match(workflow, /RELEASE_TAG: \$\{\{ needs\.prepare\.outputs\.tag \}\}/u)
  const finalize = await read('scripts/finalize-draft-release.mjs')
  assert.match(finalize, /\/releases\?per_page=100&page=\$\{page\}/u)
  assert.doesNotMatch(finalize, /\/releases\/tags\/\$\{/u)
})

test('staging verifies every uploaded detail digest', async () => {
  const stage = await read('scripts/stage-targets-release.mjs')
  assert.doesNotMatch(stage, /digest !== '' &&/u)
  assert.match(stage, /digest !== `sha256:\$\{detail\.sha256\}`/u)
})

test('target packaging reads every README and still splits build commands', async () => {
  const targets = await read('scripts/package-targets.mjs')
  // The README rules live in their own module, which release-detail.test.mjs exercises.
  assert.match(targets, /import \{ detailDocument \} from '\.\/lib\/readme-detail\.mjs'/u)
  assert.doesNotMatch(targets, /readme\\\.zh\\\.md/u)
  assert.match(targets, /splitCommand/u)
  const detail = await read('scripts/lib/readme-detail.mjs')
  assert.match(detail, /const names = \(await readdir\(dir\)\)\.sort\(\)/u)
})
