import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = join(ROOT, 'scripts', 'assemble-release.mjs')

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function putFragment(root, target, version, payload, options = {}) {
  const bytes = Buffer.from(payload)
  const variant = { os: 'win32', cpu: 'x64', ...options.variant }
  // glibc adds no suffix, matching the packager: every earlier archive was built
  // against it and keeps the name it was published under.
  const platformTag = [variant.os, variant.cpu, variant.libc === 'glibc' ? undefined : variant.libc].filter(part => part !== undefined).join('-')
  const file = `${target.name}-${version}-${platformTag}-${digest(bytes).slice(0, 10)}.tgz`
  const detailFile = `${target.name}-${version}.json`
  // Every platform of one target version shares one detail document, so a
  // per-platform fragment states the same digest. A differing one is a
  // disagreement the assembler refuses.
  const detailPayload = options.detailPayload ?? payload
  const detailBytes = Buffer.from(JSON.stringify({ versions: { [version]: { en: detailPayload } } }))
  // A fragment lives in its own directory; the assembler reads one per directory,
  // so two builds of one target need two directories.
  const dir = join(root, 'dist', 'fragments', options.dir ?? target.id)
  await mkdir(join(dir, 'artifacts'), { recursive: true })
  await mkdir(join(dir, 'details'), { recursive: true })
  await writeFile(join(dir, 'artifacts', file), bytes)
  await writeFile(join(dir, 'details', detailFile), detailBytes)
  await writeFile(join(dir, 'fragment.json'), JSON.stringify({
    format: 'offline-market-build/1',
    os: 'win32',
    cpu: 'x64',
    ...(options.platforms === undefined ? {} : { platforms: options.platforms }),
    results: [{
      id: target.id,
      status: 'success',
      name: target.name,
      version,
      source: { type: 'npm', name: target.name, version },
      catalog: { title: target.name },
      engines: { dsh: '>=0.3.0-rc.1 <0.4.0' },
      variant: { ...variant, file, sha256: digest(bytes), size: bytes.length },
      files: 1,
      skippedSymlinks: 0,
      detail: { file: detailFile, size: detailBytes.length, sha256: digest(detailBytes) },
    }],
  }))
  return { file, detailFile }
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-assemble-test-'))
  await mkdir(join(root, 'catalog'), { recursive: true })
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'fixture', version: '0.1.0' }))
  const targets = [
    { id: 'dsh-context', name: 'dsh-context' },
    { id: 'dsh-better-edit', name: 'dsh-better-edit' },
  ]
  await writeFile(join(root, 'catalog', 'plugins.json'), JSON.stringify({ plugins: targets }))
  await writeFile(join(root, 'README.md'), '# fixture\n')
  await mkdir(join(root, 'dist'), { recursive: true })
  await writeFile(join(root, 'dist', 'dsh-offline-market-0.1.0.tgz'), 'market-1')
  await putFragment(root, targets[0], '0.92.0', 'context-1')
  await putFragment(root, targets[1], '1.6.0', 'edit-1')
  return { root, targets }
}

async function runAssemble(root, tag, options = {}) {
  const result = spawnSync(process.execPath, [SCRIPT], {
    cwd: ROOT,
    encoding: 'utf8',
    env: {
      ...process.env,
      MARKET_ROOT: root,
      RELEASE_TAG: tag,
      GITHUB_REPOSITORY: 'example/repo',
      GITHUB_SHA: options.sha ?? 'a'.repeat(40),
      VERIFY_HISTORICAL: '0',
      ...(options.remote ? { ASSEMBLE_REMOTE: '1', MARKET_META_FILE: join(root, 'dist', 'fragments', 'market-fragment.json') } : {}),
    },
  })
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  return JSON.parse(await readFile(join(root, 'dist', 'publish-plan', 'plan.json'), 'utf8'))
}

async function makePrevious(root) {
  const previous = join(root, 'dist', 'previous')
  await mkdir(previous, { recursive: true })
  await copyFile(join(root, 'dist', 'release', 'market-index.json'), join(previous, 'market-index.json'))
  await copyFile(join(root, 'dist', 'release', 'market-artifacts.json'), join(previous, 'market-artifacts.json'))
}

test('assemble-release only writes changed assets; unchanged plugins keep their old release', async () => {
  const { root } = await fixture()
  try {
    const first = await runAssemble(root, 'market-1-1')
    assert.equal(first.shouldPublish, true)
    assert.ok(first.publishedFiles.includes('dsh-context-0.92.0-win32-x64-' + digest(Buffer.from('context-1')).slice(0, 10) + '.tgz'), JSON.stringify(first.publishedFiles))
    const firstIndex = JSON.parse(await readFile(join(root, 'dist', 'release', 'market-index.json'), 'utf8'))
    assert.equal(firstIndex.plugins.find(plugin => plugin.name === 'dsh-context').versions[0].engines.dsh, '>=0.3.0-rc.1 <0.4.0')
    assert.equal(firstIndex.metadata.categories.tools.title.zh, '工具')
    await makePrevious(root)

    const unchanged = await runAssemble(root, 'market-2-1')
    assert.equal(unchanged.shouldPublish, false)
    assert.deepEqual(unchanged.publishedFiles, [])
    assert.deepEqual((await readdir(join(root, 'dist', 'release'))).sort(), ['SHA256SUMS', 'market-artifacts.json', 'market-index.json', 'market-report.json'])
    const side = JSON.parse(await readFile(join(root, 'dist', 'release', 'market-artifacts.json'), 'utf8'))
    assert.equal(side.format, 'offline-market/1')
    assert.ok(side.artifacts.every(item => item.variants.every(variant => variant.release === 'market-1-1')))
    assert.ok(side.artifacts.every(item => item.detail.release === 'market-1-1'))

    await putFragment(root, { id: 'dsh-context', name: 'dsh-context' }, '0.92.1', 'context-2')
    const changed = await runAssemble(root, 'market-3-1')
    assert.equal(changed.shouldPublish, true)
    const files = await readdir(join(root, 'dist', 'release'))
    assert.ok(files.includes('dsh-context-0.92.1-win32-x64-' + digest(Buffer.from('context-2')).slice(0, 10) + '.tgz'))
    assert.ok(files.includes('dsh-context-0.92.1.json'))
    assert.ok(!files.some(name => name.startsWith('dsh-better-edit-')))
    const updated = JSON.parse(await readFile(join(root, 'dist', 'release', 'market-artifacts.json'), 'utf8'))
    const current = updated.artifacts.find(item => item.name === 'dsh-context' && item.version === '0.92.1')
    assert.equal(current.variants[0].release, 'market-3-1')
    const old = updated.artifacts.find(item => item.name === 'dsh-context' && item.version === '0.92.0')
    assert.equal(old.variants[0].release, 'market-1-1')
    const untouched = updated.artifacts.find(item => item.name === 'dsh-better-edit')
    assert.equal(untouched.variants[0].release, 'market-1-1')

    await makePrevious(root)
    const afterUpgradeUnchanged = await runAssemble(root, 'market-4-1')
    assert.equal(afterUpgradeUnchanged.shouldPublish, false)
    const retained = JSON.parse(await readFile(join(root, 'dist', 'release', 'market-artifacts.json'), 'utf8'))
    assert.ok(retained.artifacts.some(item => item.name === 'dsh-context' && item.version === '0.92.0'))
    assert.ok(retained.artifacts.some(item => item.name === 'dsh-context' && item.version === '0.92.1'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('assemble-release remote mode uses fragment metadata without reading asset files', async () => {
  const { root } = await fixture()
  try {
    await runAssemble(root, 'market-1-1')
    await makePrevious(root)
    const baseline = JSON.parse(await readFile(join(root, 'dist', 'release', 'market-artifacts.json'), 'utf8'))
    const self = baseline.artifacts.find(item => item.name === 'dsh-offline-market')
    await writeFile(join(root, 'dist', 'fragments', 'market-fragment.json'), JSON.stringify(self.variants[0]))
    for (const id of ['dsh-context', 'dsh-better-edit']) {
      await rm(join(root, 'dist', 'fragments', id, 'artifacts'), { recursive: true, force: true })
      await rm(join(root, 'dist', 'fragments', id, 'details'), { recursive: true, force: true })
    }

    const unchanged = await runAssemble(root, 'market-2-1', { remote: true })
    assert.equal(unchanged.shouldPublish, false)
    assert.deepEqual(unchanged.publishedFiles, [])

    await putFragment(root, { id: 'dsh-context', name: 'dsh-context' }, '0.92.1', 'context-2')
    const changed = await runAssemble(root, 'market-3-1', { remote: true })
    assert.equal(changed.shouldPublish, true)
    assert.ok(changed.publishedFiles.includes('dsh-context-0.92.1-win32-x64-' + digest(Buffer.from('context-2')).slice(0, 10) + '.tgz'))
    const files = await readdir(join(root, 'dist', 'release'))
    assert.ok(!files.some(name => name.endsWith('.tgz')))
    assert.ok(files.includes('SHA256SUMS'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a README-only market change reuses the unchanged market tgz reference', async () => {
  const { root } = await fixture()
  try {
    await runAssemble(root, 'market-1-1')
    await makePrevious(root)
    await writeFile(join(root, 'README.md'), '# fixture changed\n')
    const changed = await runAssemble(root, 'market-2-1')
    assert.equal(changed.shouldPublish, true)
    const side = JSON.parse(await readFile(join(root, 'dist', 'release', 'market-artifacts.json'), 'utf8'))
    const self = side.artifacts.find(item => item.name === 'dsh-offline-market')
    assert.equal(self.variants[0].release, 'market-1-1')
    assert.equal(self.detail.release, 'market-2-1')
    assert.ok(!changed.publishedFiles.some(name => name.startsWith('dsh-offline-market-0.1.0-sha-')))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a changed engines value counts as a change instead of being normalised away', async () => {
  const { root } = await fixture()
  try {
    await runAssemble(root, 'market-1-1')
    await makePrevious(root)
    const path = join(root, 'dist', 'fragments', 'dsh-context', 'fragment.json')
    const fragment = JSON.parse(await readFile(path, 'utf8'))
    fragment.results[0].engines.dsh = '>=0.3.0-rc.4 <0.4.0'
    await writeFile(path, JSON.stringify(fragment))
    const changed = await runAssemble(root, 'market-2-1')
    assert.equal(changed.shouldPublish, true)
    const report = JSON.parse(await readFile(join(root, 'dist', 'release', 'market-report.json'), 'utf8'))
    assert.equal(report.targets.find(target => target.id === 'dsh-context').status, 'success')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('disagreeing fragments fail only that target instead of aborting the whole run', async () => {
  const { root } = await fixture()
  try {
    await runAssemble(root, 'market-1-1')
    await makePrevious(root)
    const dir = join(root, 'dist', 'fragments', 'dsh-context-linux')
    await mkdir(dir, { recursive: true })
    const fragment = JSON.parse(await readFile(join(root, 'dist', 'fragments', 'dsh-context', 'fragment.json'), 'utf8'))
    fragment.os = 'linux'
    fragment.cpu = 'x64'
    fragment.results[0].name = 'some-other-name'
    await writeFile(join(dir, 'fragment.json'), JSON.stringify(fragment))

    await runAssemble(root, 'market-2-1')
    const report = JSON.parse(await readFile(join(root, 'dist', 'release', 'market-report.json'), 'utf8'))
    const target = report.targets.find(item => item.id === 'dsh-context')
    assert.equal(target.status, 'failed')
    assert.equal(target.retainedVersion, '0.92.0')
    assert.notEqual(report.targets.find(item => item.id === 'dsh-better-edit').status, 'failed')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a new commit alone does not republish an unchanged market', async () => {
  const { root } = await fixture()
  try {
    await runAssemble(root, 'market-1-1')
    await makePrevious(root)
    const next = await runAssemble(root, 'market-2-1', { sha: 'b'.repeat(40) })
    assert.equal(next.shouldPublish, false)
    assert.deepEqual(next.publishedFiles, [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a fragment whose variant is not among its declared platforms fails only its own target', async () => {
  const { root } = await fixture()
  try {
    await runAssemble(root, 'market-1-1')
    await makePrevious(root)
    const dir = join(root, 'dist', 'fragments', 'dsh-context-linux')
    await mkdir(dir, { recursive: true })
    const fragment = JSON.parse(await readFile(join(root, 'dist', 'fragments', 'dsh-context', 'fragment.json'), 'utf8'))
    // The build says it produced linux/x64 only, but the variant claims win32/x64.
    fragment.platforms = ['linux-x64']
    await writeFile(join(dir, 'fragment.json'), JSON.stringify(fragment))

    await runAssemble(root, 'market-2-1')
    const report = JSON.parse(await readFile(join(root, 'dist', 'release', 'market-report.json'), 'utf8'))
    const target = report.targets.find(item => item.id === 'dsh-context')
    assert.equal(target.status, 'failed')
    assert.match(JSON.stringify(target.failures), /variant os\/cpu win32\/x64 is not among the platforms this build declares \(linux-x64\)/u)
    assert.notEqual(report.targets.find(item => item.id === 'dsh-better-edit').status, 'failed')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a fragment naming an unsafe asset file fails only its own target', async () => {
  const { root } = await fixture()
  try {
    await runAssemble(root, 'market-1-1')
    await makePrevious(root)
    const path = join(root, 'dist', 'fragments', 'dsh-context', 'fragment.json')
    const fragment = JSON.parse(await readFile(path, 'utf8'))
    fragment.results[0].variant.file = '../escape.tgz'
    await writeFile(path, JSON.stringify(fragment))

    await runAssemble(root, 'market-2-1')
    const report = JSON.parse(await readFile(join(root, 'dist', 'release', 'market-report.json'), 'utf8'))
    assert.equal(report.targets.find(item => item.id === 'dsh-context').status, 'failed')
    assert.notEqual(report.targets.find(item => item.id === 'dsh-better-edit').status, 'failed')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a platform that falls back to its published variant keeps the published detail', async () => {
  const { root } = await fixture()
  try {
    await runAssemble(root, 'market-1-1')
    await makePrevious(root)
    // Same version, different bytes: the assembler refuses to replace the
    // published variant, so nothing this run produced is accepted.
    await putFragment(root, { id: 'dsh-context', name: 'dsh-context' }, '0.92.0', 'context-2')

    await runAssemble(root, 'market-2-1')
    const side = JSON.parse(await readFile(join(root, 'dist', 'release', 'market-artifacts.json'), 'utf8'))
    const artifact = side.artifacts.find(item => item.name === 'dsh-context')
    // The variant and the detail must describe the same published release: a
    // detail from the rejected fragment would point at a file this run did not publish.
    assert.equal(artifact.variants[0].release, 'market-1-1')
    assert.equal(artifact.detail.release, 'market-1-1')
    assert.equal(artifact.detail.sha256, digest(Buffer.from(JSON.stringify({ versions: { '0.92.0': { en: 'context-1' } } }))))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('two C libraries of one os/cpu are published as two variants, not one', async () => {
  const { root, targets } = await fixture()
  try {
    // The same version and platform, built against glibc and against musl. Keying
    // a variant by os/cpu alone would let the second silently replace the first.
    await putFragment(root, targets[0], '0.92.0', 'glibc-build', { variant: { os: 'linux', cpu: 'x64', libc: 'glibc' }, platforms: ['linux-x64-glibc'], dir: 'dsh-context-glibc', detailPayload: 'context-1' })
    await putFragment(root, targets[0], '0.92.0', 'musl-build', { variant: { os: 'linux', cpu: 'x64', libc: 'musl' }, platforms: ['linux-x64-musl'], dir: 'dsh-context-musl', detailPayload: 'context-1' })

    await runAssemble(root, 'market-1-1')
    const side = JSON.parse(await readFile(join(root, 'dist', 'release', 'market-artifacts.json'), 'utf8'))
    const artifact = side.artifacts.find(item => item.name === 'dsh-context')
    const variants = artifact.variants.map(item => `${item.os}/${item.cpu}${item.libc === undefined ? '' : `/${item.libc}`}`).sort()
    // The fixture's own win32/x64 build stays; the two linux builds must both
    // survive instead of one overwriting the other.
    assert.deepEqual(variants, ['linux/x64/glibc', 'linux/x64/musl', 'win32/x64'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a libc variant is refused when its build did not declare that C library', async () => {
  const { root, targets } = await fixture()
  try {
    await runAssemble(root, 'market-1-1')
    await makePrevious(root)
    // The build states only `linux-x64`, so a musl archive cannot claim it was
    // part of this run — it would be published under a glibc build's label.
    await putFragment(root, targets[0], '0.92.0', 'musl-2', { variant: { os: 'linux', cpu: 'x64', libc: 'musl' }, platforms: ['linux-x64'] })

    await runAssemble(root, 'market-2-1')
    const report = JSON.parse(await readFile(join(root, 'dist', 'release', 'market-report.json'), 'utf8'))
    const target = report.targets.find(item => item.id === 'dsh-context')
    assert.equal(target.status, 'failed')
    assert.match(JSON.stringify(target.failures), /is not among the platforms this build declares/u)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an archive published before libc was recorded is still the glibc variant', async () => {
  const { root, targets } = await fixture()
  try {
    // The first run publishes linux/x64 with no `libc`, as every earlier release
    // did, because the C library was not recorded then.
    await putFragment(root, targets[0], '0.92.0', 'context-1', { variant: { os: 'linux', cpu: 'x64' }, platforms: ['linux-x64'], dir: 'dsh-context-linux' })
    await runAssemble(root, 'market-1-1')
    const firstSide = JSON.parse(await readFile(join(root, 'dist', 'release', 'market-artifacts.json'), 'utf8'))
    const firstLinux = firstSide.artifacts.find(item => item.name === 'dsh-context').variants.find(item => item.os === 'linux')
    assert.equal(firstLinux.libc, undefined)
    await makePrevious(root)

    // The same archive is built again, now recording the C library it was built
    // against. It is the same file, so it must not be republished as new bytes
    // under a version that must stay immutable.
    await putFragment(root, targets[0], '0.92.0', 'context-1', { variant: { os: 'linux', cpu: 'x64', libc: 'glibc' }, platforms: ['linux-x64-glibc'], dir: 'dsh-context-linux' })

    const again = await runAssemble(root, 'market-2-1')
    assert.equal(again.shouldPublish, false, JSON.stringify(again))
    const side = JSON.parse(await readFile(join(root, 'dist', 'release', 'market-artifacts.json'), 'utf8'))
    const linux = side.artifacts.find(item => item.name === 'dsh-context').variants.filter(item => item.os === 'linux')
    // One variant, not two: the recorded C library identifies the same archive.
    assert.equal(linux.length, 1)
    assert.equal(linux[0].release, 'market-1-1')
    assert.equal(linux[0].libc, undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('successive version upgrades keep every older version and its artifact record', async () => {
  const { root, targets } = await fixture()
  try {
    await runAssemble(root, 'market-1-1')
    await makePrevious(root)

    await putFragment(root, targets[0], '0.92.1', 'context-2')
    await runAssemble(root, 'market-2-1')
    await makePrevious(root)

    await putFragment(root, targets[0], '0.92.2', 'context-3')
    const third = await runAssemble(root, 'market-3-1')
    assert.equal(third.shouldPublish, true)

    const index = JSON.parse(await readFile(join(root, 'dist', 'release', 'market-index.json'), 'utf8'))
    assert.deepEqual(
      index.plugins.find(plugin => plugin.name === 'dsh-context').versions.map(item => item.version),
      ['0.92.2', '0.92.1', '0.92.0'],
    )
    const side = JSON.parse(await readFile(join(root, 'dist', 'release', 'market-artifacts.json'), 'utf8'))
    const versions = side.artifacts.filter(item => item.name === 'dsh-context').map(item => item.version)
    assert.deepEqual(versions, ['0.92.2', '0.92.1', '0.92.0'])
    assert.equal(new Set(side.artifacts.filter(item => item.name === 'dsh-context').map(item => item.variants[0].release)).size, 3)

    await makePrevious(root)
    const noop = await runAssemble(root, 'market-4-1')
    assert.equal(noop.shouldPublish, false)
    const afterNoop = JSON.parse(await readFile(join(root, 'dist', 'release', 'market-artifacts.json'), 'utf8'))
    assert.deepEqual(
      afterNoop.artifacts.filter(item => item.name === 'dsh-context').map(item => item.version),
      ['0.92.2', '0.92.1', '0.92.0'],
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
