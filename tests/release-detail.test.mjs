/**
 * Behaviour checks for the Release channel's parsing and for the detail text a
 * packaged target ships. Unlike the static guards in review-fixes.test.mjs these
 * run the real code, so a refactor that keeps the same shape still fails here
 * when the behaviour changes.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { absolutize, declaredLanguage, detectedLanguage, detailDocument, repositoryPage } from '../scripts/lib/readme-detail.mjs'
import { RELEASE_NAME, RELEASE_SOURCE_PATTERN, parseReleaseArtifacts, releaseAssetUrl } from '../packages/plugin-market/src/release-source.ts'

const SHA = 'a'.repeat(64)

/** One sidecar with the given variant and detail overrides. */
function sidecar({ release = 'market-1-1', variant = {}, detail } = {}) {
  return {
    format: 'offline-market/1',
    release,
    artifacts: [{
      name: 'dsh-context',
      version: '0.92.0',
      variants: [{ os: 'win32', cpu: 'x64', release: 'market-1-1', file: 'dsh-context-0.92.0-win32-x64-abc.tgz', sha256: SHA, size: 12, ...variant }],
      ...detail === undefined ? {} : { detail },
    }],
  }
}

test('the release source accepts latest and pinned GitHub Release assets only', () => {
  for (const accepted of [
    'https://github.com/ZhWn/dsh-plugins/releases/latest/download/market-index.json',
    'https://github.com/ZhWn/dsh-plugins/releases/download/market-12-1/market-index.json',
    'http://127.0.0.1:9911/releases/latest/download/market-index.json',
    'http://localhost:9911/releases/download/smoke-local-3/market-index.json',
  ]) assert.ok(RELEASE_SOURCE_PATTERN.test(accepted), accepted)
  for (const refused of [
    // A query would be dropped when the sidecar address is derived from the path.
    'https://github.com/ZhWn/dsh-plugins/releases/latest/download/market-index.json?v=1',
    // A tag that leaves its path segment.
    'https://github.com/ZhWn/dsh-plugins/releases/download/../x/market-index.json',
    // Another host serves no Release assets this market can address.
    'https://gitlab.com/o/r/releases/latest/download/market-index.json',
    'http://example.com/releases/latest/download/market-index.json',
    'https://github.com/ZhWn/dsh-plugins/releases/latest/download/market-index.json/',
    'git+https://github.com/ZhWn/dsh-plugins.git',
  ]) assert.ok(!RELEASE_SOURCE_PATTERN.test(refused), refused)
})

test('a release asset address keeps the repository and pins the named tag', () => {
  assert.equal(
    releaseAssetUrl('https://github.com/ZhWn/dsh-plugins/releases/download/market-1-1/market-index.json', 'market-9-1', 'a.tgz'),
    'https://github.com/ZhWn/dsh-plugins/releases/download/market-9-1/a.tgz',
  )
  assert.equal(
    releaseAssetUrl('http://127.0.0.1:9911/releases/latest/download/market-index.json', 'market-9-1', 'a.tgz'),
    'http://127.0.0.1:9911/releases/download/market-9-1/a.tgz',
  )
})

test('the sidecar refuses a nested tag or file name that leaves its path segment', () => {
  assert.equal(parseReleaseArtifacts(sidecar()).artifacts[0].variants[0].file, 'dsh-context-0.92.0-win32-x64-abc.tgz')
  assert.equal(parseReleaseArtifacts(sidecar()).format, 'offline-market/1')
  // market-3-1 published the earlier github- prefixed id; keep reading it.
  assert.equal(parseReleaseArtifacts({ ...sidecar(), format: 'github-offline-market/1' }).format, 'offline-market/1')
  const refused = [
    ['variant release', sidecar({ variant: { release: '../bad' } })],
    ['variant file with a separator', sidecar({ variant: { file: 'x/y.tgz' } })],
    ['variant file traversal', sidecar({ variant: { file: '..' } })],
    ['variant empty file', sidecar({ variant: { file: '' } })],
    ['detail release', sidecar({ detail: { release: '..', file: 'a.json', size: 2 } })],
    ['detail file', sidecar({ detail: { release: 'market-1-1', file: 'a/b.json', size: 2 } })],
    ['top-level release', { ...sidecar(), release: '../bad' }],
  ]
  for (const [label, value] of refused) assert.throws(() => parseReleaseArtifacts(value), undefined, label)
  const accepted = parseReleaseArtifacts(sidecar({ detail: { release: 'market-1-1', file: 'dsh-context-0.92.0.json', size: 2, sha256: SHA } }))
  assert.equal(accepted.artifacts[0].detail.file, 'dsh-context-0.92.0.json')
  assert.ok(RELEASE_NAME.test('market-1-1') && !RELEASE_NAME.test('a/b'))
})

test('the sidecar carries the C library of a variant that names one', () => {
  // Without this the client cannot tell a glibc archive from a musl one, and
  // would install whichever it happened to read first.
  const glibc = parseReleaseArtifacts(sidecar({ variant: { os: 'linux', cpu: 'x64', libc: 'glibc' } }))
  assert.equal(glibc.artifacts[0].variants[0].libc, 'glibc')
  const musl = parseReleaseArtifacts(sidecar({ variant: { os: 'linux', cpu: 'x64', libc: 'musl' } }))
  assert.equal(musl.artifacts[0].variants[0].libc, 'musl')
  // An archive that states no C library stays readable, as every earlier
  // release is: the field is absent rather than guessed.
  const legacy = parseReleaseArtifacts(sidecar())
  assert.equal(legacy.artifacts[0].variants[0].libc, undefined)
  // An empty or non-string value is refused instead of being taken as "no libc".
  for (const bad of ['', 3, null]) {
    assert.throws(() => parseReleaseArtifacts(sidecar({ variant: { libc: bad } })), undefined, String(bad))
  }
})

test('a README name declares a language only after its extension', () => {
  assert.equal(declaredLanguage('README.md'), undefined)
  assert.equal(declaredLanguage('README.markdown'), undefined)
  assert.equal(declaredLanguage('README'), undefined)
  assert.equal(declaredLanguage('README.zh.md'), 'zh')
  assert.equal(declaredLanguage('README_en.md'), 'en')
  assert.equal(declaredLanguage('README_ja.md'), 'ja')
  assert.equal(declaredLanguage('README.pt-BR.md'), 'pt')
})

test('a README that declares no language is detected from its script', () => {
  assert.equal(detectedLanguage('Context management and automatic compaction.'), 'en')
  assert.equal(detectedLanguage('上下文管理与自动压缩插件'), 'zh')
  assert.equal(detectedLanguage('コンテキスト管理と自動圧縮'), 'ja')
})

test('relative README destinations become absolute and others are left alone', () => {
  const page = 'https://github.com/bowenliang123/dsh-context'
  const text = [
    '![logo](assets/logo.svg)',
    '<img src="docs/images/cards.png" alt="cards">',
    '[guide](docs/GUIDE.md)',
    // A badge inside a link carries two destinations; the outer one is a link.
    '[![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)',
    '![remote](https://cdn.example.com/x.png)',
    '[anchor](#section)',
    '[escape](../outside.md)',
    '[root](/root.md)',
  ].join('\n')
  const result = absolutize(text, page)
  assert.match(result, /!\[logo\]\(https:\/\/github\.com\/bowenliang123\/dsh-context\/raw\/HEAD\/assets\/logo\.svg\)/u)
  assert.match(result, /src="https:\/\/github\.com\/bowenliang123\/dsh-context\/raw\/HEAD\/docs\/images\/cards\.png"/u)
  assert.match(result, /\[guide\]\(https:\/\/github\.com\/bowenliang123\/dsh-context\/blob\/HEAD\/docs\/GUIDE\.md\)/u)
  assert.match(result, /\[!\[license\]\(https:\/\/img\.shields\.io\/badge\/license-MIT-blue\)\]\(https:\/\/github\.com\/bowenliang123\/dsh-context\/blob\/HEAD\/LICENSE\)/u)
  assert.match(result, /!\[remote\]\(https:\/\/cdn\.example\.com\/x\.png\)/u)
  assert.match(result, /\[anchor\]\(#section\)/u)
  assert.match(result, /\[escape\]\(\.\.\/outside\.md\)/u)
  assert.match(result, /\[root\]\(\/root\.md\)/u)
  // Without a repository page there is nothing to resolve against.
  assert.equal(absolutize('![logo](assets/logo.svg)', undefined), '![logo](assets/logo.svg)')
  assert.equal(repositoryPage({ repository: { url: 'git+https://github.com/o/r.git' } }), 'https://github.com/o/r')
  assert.equal(repositoryPage({ repository: 'git+ssh://git@github.com/o/r.git' }), undefined)
  assert.equal(repositoryPage({}), undefined)
})

test('a packaged target ships each README under the language it is written in', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-detail-test-'))
  try {
    // A Chinese README.md beside an English README_en.md: the bare name must not
    // claim `en`, which would show the Chinese text to every other language.
    await writeFile(join(dir, 'README.md'), '# 插件\n\n这是中文说明，包含上下文管理。\n\n![logo](assets/logo.svg)\n')
    await writeFile(join(dir, 'README_en.md'), '# Plugin\n\nContext management.\n')
    await writeFile(join(dir, 'README_ja.md'), '# プラグイン\n\nコンテキスト管理。\n')
    await writeFile(join(dir, 'LICENSE'), 'MIT')
    const manifest = { name: '@scope/dsh-context', version: '0.92.0', repository: { url: 'git+https://github.com/o/r.git' } }
    const detail = await detailDocument(dir, manifest, name => name.replace(/^@/u, '').replace(/[^A-Za-z0-9._-]+/gu, '-'))
    assert.equal(detail.file, 'scope-dsh-context-0.92.0.json')
    const texts = JSON.parse(detail.bytes.toString('utf8')).versions['0.92.0']
    assert.deepEqual(Object.keys(texts).sort(), ['en', 'ja', 'zh'])
    assert.match(texts.zh, /上下文管理/u)
    assert.match(texts.en, /Context management/u)
    assert.match(texts.ja, /コンテキスト管理/u)
    assert.match(texts.zh, /https:\/\/github\.com\/o\/r\/raw\/HEAD\/assets\/logo\.svg/u)

    // No README at all ships no detail asset.
    const empty = await mkdtemp(join(tmpdir(), 'dsh-detail-empty-'))
    try {
      await writeFile(join(empty, 'LICENSE'), 'MIT')
      assert.equal(await detailDocument(empty, manifest, name => name), null)
    } finally {
      await rm(empty, { recursive: true, force: true })
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
