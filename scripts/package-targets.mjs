/**
 * Package every catalog target into an installable, registry-free npm tarball.
 *
 * A failure is local to one target: it is recorded in the fragment and in the
 * report, while successful targets continue. The release assembler never
 * replaces a previously published version with a failed build.
 */
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runCommand } from './lib/run-command.mjs'
import { detailDocument } from './lib/readme-detail.mjs'
import { iconDataUrl } from './lib/package-icon.mjs'
import { allTargetsFailed } from './lib/build-plan.mjs'
import { platformEvidence, platformRestrictedPackages } from './lib/platform-specificity.mjs'
import { createTarGz } from './lib/tar.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const OS = process.platform
const CPU = process.arch
if (!['win32', 'linux', 'darwin'].includes(OS) || !['x64', 'arm64'].includes(CPU)) throw new Error(`Unsupported build platform ${OS}/${CPU}`)

function slug(name) {
  return name.replace(/^@/u, '').replace(/[^A-Za-z0-9._-]+/gu, '-')
}

function run(command, args, cwd, env = {}) {
  runCommand(command, args, {
    cwd, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, npm_config_audit: 'false', npm_config_fund: 'false', ...env },
  })
}

/** Split a build command line into an executable and its arguments. */
function splitCommand(command) {
  const args = []
  let current = ''
  let quote = null
  for (const char of command.trim()) {
    if (quote !== null) {
      if (char === quote) quote = null
      else current += char
    } else if (char === '"' || char === "'") quote = char
    else if (/\s/u.test(char)) { if (current !== '') { args.push(current); current = '' } }
    else current += char
  }
  if (current !== '') args.push(current)
  return args
}

async function walk(base, current, files, skipped) {
  for (const entry of await readdir(current, { withFileTypes: true })) {
    // A lockfile records the dev tree of the machine that built the package:
    // its contents drift with the registry, so shipping it would make two
    // builds of one version differ and be refused as changed bytes.
    // `.git` and `.npmrc` are checkout artefacts, not package contents: the
    // first carries mutable indexes and reflogs that make two builds of one
    // commit differ, the second can hold a registry auth token.
    if (entry.name === '.bin' || entry.name === '.package-lock.json' || entry.name === 'package-lock.json'
      || entry.name === '.git' || entry.name === '.npmrc') continue
    const absolute = join(current, entry.name)
    const name = relative(base, absolute).replaceAll('\\', '/')
    if (entry.isSymbolicLink()) { skipped.push(name); continue }
    if (entry.isDirectory()) await walk(base, absolute, files, skipped)
    else if (entry.isFile()) {
      const info = await stat(absolute)
      if (info.size > 64 * 1024 * 1024) throw new Error(`file exceeds 64 MiB: ${name}`)
      // Windows reports every file as 0o666, so its mode cannot be trusted; on
      // other hosts the recorded mode is the real one and must win over the
      // magic-number guess, which cannot see a `#!/bin/sh` script.
      const mode = process.platform === 'win32' ? undefined : info.mode & 0o777
      files.set(`package/${name}`, mode === undefined ? await readFile(absolute) : { bytes: await readFile(absolute), mode })
    }
  }
}

export function normalizeManifest(manifest) {
  const scripts = manifest.scripts ?? {}
  for (const hook of ['preinstall', 'install', 'postinstall']) {
    if (typeof scripts[hook] === 'string' && scripts[hook].trim() !== '') {
      throw new Error(`package needs an install hook (${hook}); it cannot be certified offline`)
    }
  }
  const copy = { ...manifest }
  delete copy.scripts
  delete copy.dependencies
  delete copy.devDependencies
  delete copy.optionalDependencies
  delete copy.bundledDependencies
  delete copy.bundleDependencies
  return copy
}

async function unpackSource(target, work) {
  const pkg = join(work, 'package')
  await mkdir(pkg, { recursive: true })
  if (target.source.type === 'npm') {
    const packed = await mkdtemp(join(work, 'pack-'))
    run('npm', ['pack', `${target.source.name}@${target.source.version}`, '--pack-destination', packed], work)
    const tgz = (await readdir(packed)).find(name => name.endsWith('.tgz'))
    if (tgz === undefined) throw new Error('npm pack produced no tarball')
    run('tar', ['-xzf', join(packed, tgz), '-C', pkg, '--strip-components=1'], work)
  } else if (target.source.type === 'git') {
    const repo = join(work, 'repo')
    run('git', ['init', repo], work)
    run('git', ['fetch', '--depth', '1', target.source.url, target.source.commit], repo)
    run('git', ['checkout', '--detach', 'FETCH_HEAD'], repo)
    const sourceDir = resolve(repo, target.source.path ?? '.')
    if (relative(repo, sourceDir).startsWith('..')) throw new Error('Git source path escapes the repository')
    // A checkout carries `.git` (mutable indexes and reflogs that make two
    // builds of one commit differ) and possibly a `.npmrc` holding a registry
    // token. Neither belongs in a published archive.
    await cp(sourceDir, pkg, {
      recursive: true,
      filter: source => !/[/\\](?:\.git|\.npmrc)(?:[/\\]|$)/u.test(source),
    })
    if (Array.isArray(target.build)) {
      for (const command of target.build) {
        const [executable, ...args] = splitCommand(command)
        if (executable !== undefined) run(executable, args, pkg)
      }
    }
  } else {
    throw new Error(`Unsupported source type ${String(target.source.type)}`)
  }
  return pkg
}

/**
 * Install the runtime closure inside the package and strip what an offline
 * consumer must not see.
 * @param pkg - the unpacked package root.
 * @param platform - the platform to install for. npm selects platform-specific
 *   optional dependencies from these flags, so one host can build another
 *   platform's archive without running that platform.
 */
async function installAndNormalize(pkg, platform) {
  // Install the runtime closure inside the package itself. Peer dependencies are
  // deliberately not auto-installed: DSH provides its own modules.
  const manifestPath = join(pkg, 'package.json')
  const original = JSON.parse(await readFile(manifestPath, 'utf8'))
  let installManifest = original
  let hostProvided = []
  if (original.dependencies !== undefined && typeof original.dependencies === 'object') {
    hostProvided = Object.keys(original.dependencies).filter(name => name.startsWith('@deepseek-ai/'))
    if (hostProvided.length > 0) {
      installManifest = { ...original, dependencies: { ...original.dependencies } }
      for (const name of hostProvided) delete installManifest.dependencies[name]
      if (Object.keys(installManifest.dependencies).length === 0) delete installManifest.dependencies
    }
  }
  // A host package removed from dependencies must be declared as a peer: DSH's
  // runtime resolution only supplies the installation's copy to declared peers
  // (docs/user/develop/basic/publish.zh.md).
  if (hostProvided.length > 0) {
    installManifest.peerDependencies = { ...(original.peerDependencies ?? {}) }
    for (const name of hostProvided) installManifest.peerDependencies[name] ??= original.dependencies[name]
  }
  if (installManifest !== original) await writeFile(manifestPath, JSON.stringify(installManifest, null, 2) + '\n')
  run('npm', [
    'install', '--omit=dev', '--ignore-scripts', '--legacy-peer-deps', '--no-audit', '--no-fund', '--install-strategy=nested',
    // npm applies these to the optional dependencies it selects, so a Linux
    // runner can install the Windows packages a Windows archive needs.
    `--os=${platform.os}`, `--cpu=${platform.cpu}`,
    ...(platform.libc === undefined ? [] : [`--libc=${platform.libc}`]),
  ], pkg)
  // Find any DSH package that npm pulled in transitively. Shipping one would
  // duplicate Cordis or DSH state instead of using the runtime's module table.
  async function assertNoHostPackages(dir) {
    const modules = join(dir, 'node_modules')
    let entries
    try { entries = await readdir(modules, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (entry.name === '@deepseek-ai') throw new Error('a DSH host package was vendored into node_modules; it must resolve from the DSH installation')
      if (entry.isDirectory() && entry.name !== '.bin') await assertNoHostPackages(join(modules, entry.name))
    }
  }
  await assertNoHostPackages(pkg)
  // Read the lockfile before it is excluded from the archive below.
  const restricted = await platformRestrictedPackages(pkg)
  const normalized = normalizeManifest(installManifest)
  await writeFile(manifestPath, JSON.stringify(normalized, null, 2) + '\n')
  return { original, normalized, restricted }
}

/**
 * Build the archive from everything the installed package contains.
 *
 * Every file a dependency publishes is kept, including the prebuilt binaries a
 * library ships for platforms other than the one being packaged. Trimming them
 * was considered and rejected: those files arrive inside the upstream tarball
 * itself (`tree-sitter-*` publishes all six platforms in one package), so the
 * package is faithfully reproduced, and deciding which of them a given library
 * can live without would mean reasoning about that library's runtime. The cost
 * is a larger archive; the alternative is a rule that guesses wrong silently.
 * @param pkg - the package root.
 */
async function createArchive(pkg) {
  const files = new Map()
  const skipped = []
  await walk(pkg, pkg, files, skipped)
  return { archive: createTarGz(files), skipped, fileCount: files.size }
}

async function verifyOffline(tgz, work) {
  const project = join(work, 'verify')
  const store = join(work, 'empty-pnpm-store')
  await mkdir(project, { recursive: true })
  await writeFile(join(project, 'package.json'), JSON.stringify({ name: 'offline-verify', private: true }))
  run('pnpm', ['add', tgz, '--ignore-scripts', '--store-dir', store, '--config.registry=http://127.0.0.1:9', '--config.auto-install-peers=false'], project, { npm_config_registry: 'http://127.0.0.1:9' })
  for (const file of ['pnpm-lock.yaml', 'package.json']) {
    const text = await readFile(join(project, file), 'utf8')
    if (/https?:\/\/(?!127\.0\.0\.1:9)/u.test(text)) throw new Error(`${file} records an unexpected network dependency`)
  }
}

/**
 * Package one target for one platform.
 * @param target - the catalog entry.
 * @param outputDir - where artifacts and details are written.
 * @param platform - the platform to build for, as `{ os, cpu, libc? }`.
 */
async function packageOne(target, outputDir, platform) {
  const work = await mkdtemp(join(tmpdir(), 'dsh-release-pkg-'))
  try {
    const pkg = await unpackSource(target, work)
    const { original, normalized, restricted } = await installAndNormalize(pkg, platform)
    if (normalized.name !== (target.source.name ?? normalized.name) || normalized.version !== (target.source.version ?? normalized.version)) {
      throw new Error(`source identity mismatch: wanted ${target.source.name}@${target.source.version}, got ${normalized.name}@${normalized.version}`)
    }
    if (normalized.dsh === null || typeof normalized.dsh !== 'object') throw new Error(`${normalized.name} is not a DSH bundle`)
    // A dependency that npm filters by platform makes this build differ from the
    // same build on another platform, so it needs one archive per platform. A
    // catalog entry may force that too, for a package that reads the platform at
    // runtime without declaring it.
    const forced = target.catalog?.platformSpecific === true
    const evidence = forced ? ['declared platformSpecific in the catalog'] : platformEvidence(restricted)
    const portable = evidence.length === 0
    const os = portable ? 'any' : platform.os
    const cpu = portable ? 'any' : platform.cpu
    // A portable archive is one file for every platform, so it states no C
    // library either. A platform archive records the one it was built against,
    // which is what keeps a glibc and a musl build of the same linux/x64 from
    // being the same variant.
    const libc = portable ? undefined : platform.libc
    const { archive, skipped, fileCount } = await createArchive(pkg)
    const digest = createHash('sha256').update(archive).digest('hex')
    // glibc is the C library every earlier archive was built against, so it adds
    // no suffix: the file keeps the name it was published under and the
    // immutability check keeps comparing it to itself. Only a build against a
    // different C library needs the name to tell it apart.
    const libcSuffix = libc === undefined || libc === 'glibc' ? '' : `-${libc}`
    const file = `${slug(normalized.name)}-${normalized.version}-${os}-${cpu}${libcSuffix}-${digest.slice(0, 10)}.tgz`
    const artifactPath = join(outputDir, 'artifacts', file)
    await writeFile(artifactPath, archive)
    await verifyOffline(artifactPath, work)
    const detail = await detailDocument(pkg, normalized, slug)
    const icon = await iconDataUrl(pkg, normalized)
    return { detail, result: {
      id: target.id,
      name: normalized.name, version: normalized.version,
      source: target.source.type === 'npm'
        ? { type: 'npm', name: target.source.name, version: target.source.version }
        : { type: 'git', url: target.source.url, commit: target.source.commit, ...(target.source.path === undefined ? {} : { path: target.source.path }) },
      catalog: target.catalog ?? {},
      engines: normalized.engines ?? {},
      variant: { os, cpu, ...(libc === undefined ? {} : { libc }), file, sha256: digest, size: archive.length },
      ...evidence.length === 0 ? {} : { platformEvidence: evidence.slice(0, 20) },
      files: fileCount, skippedSymlinks: skipped.length, manifest: original,
      ...(icon === undefined ? {} : { icon }),
    } }
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

const catalog = JSON.parse(await readFile(join(ROOT, process.env.CATALOG_FILE || 'catalog/plugins.json'), 'utf8'))
// A follow-up platform build names only the targets that still need it, so the
// portable ones are not rebuilt once per operating system.
// An empty but *defined* `TARGET_IDS` means the plan selected nothing, which is
// different from an unset variable that asks for the whole catalog.
const filtered = process.env.TARGET_IDS !== undefined
const only = (process.env.TARGET_IDS ?? '').split(',').map(id => id.trim()).filter(id => id !== '')
const selected = filtered ? catalog.plugins.filter(target => only.includes(target.id)) : catalog.plugins
const known = new Set(catalog.plugins.map(target => target.id))
const unknown = only.filter(id => !known.has(id))
if (unknown.length > 0) throw new Error(`TARGET_IDS names unknown targets: ${unknown.join(', ')}`)
const outputDir = join(ROOT, 'dist', 'targets')
await mkdir(join(outputDir, 'artifacts'), { recursive: true })
await mkdir(join(outputDir, 'details'), { recursive: true })
await mkdir(join(outputDir, 'work'), { recursive: true })

/**
 * The platforms this run builds for.
 *
 * Each is built from this one host: npm's `--os`/`--cpu`/`--libc` flags select
 * the right optional dependencies, so a single Linux runner produces the Linux
 * and Windows archives without a runner per platform. `BUILD_PLATFORMS` narrows
 * the list; it defaults to the two platforms the market publishes.
 */
// Linux is built for glibc only. A musl build would be a separate archive, and
// the market does not publish one, so naming `glibc` here keeps npm from
// selecting musl packages and keeps the platform label honest.
const DEFAULT_PLATFORMS = [{ os: 'linux', cpu: 'x64', libc: 'glibc' }, { os: 'win32', cpu: 'x64' }]
const platforms = process.env.BUILD_PLATFORMS === undefined
  ? DEFAULT_PLATFORMS
  : process.env.BUILD_PLATFORMS.split(',').map(entry => {
      const [os, cpu, libc] = entry.trim().split('/')
      if (!['win32', 'linux', 'darwin'].includes(os) || !['x64', 'arm64'].includes(cpu)) {
        throw new Error(`BUILD_PLATFORMS names an unsupported platform: ${entry}`)
      }
      return { os, cpu, ...(libc === undefined || libc === '' ? {} : { libc }) }
    })

const results = []
for (const target of selected) {
  for (const platform of platforms) {
    try {
      const { result, detail } = await packageOne(target, outputDir, platform)
      if (detail !== null) {
        await writeFile(join(outputDir, 'details', detail.file), detail.bytes)
        result.detail = { file: detail.file, size: detail.bytes.length, sha256: createHash('sha256').update(detail.bytes).digest('hex') }
      }
      delete result.manifest
      results.push({ id: target.id, status: 'success', ...result })
      console.log(`::notice title=Packaged ${result.name}@${result.version}::${result.variant.file}`)
      // A platform-independent archive is the same file for every platform, so
      // the remaining platforms would only reproduce it byte for byte.
      if (result.variant.os === 'any') break
    } catch (error) {
      const message = error instanceof Error ? error.message.split('\n')[0].slice(0, 300) : String(error)
      // One platform failing must not hide the others: a package that cannot be
      // installed on Linux may still build correctly for Windows.
      results.push({ id: target.id, status: 'failed', platform: `${platform.os}/${platform.cpu}${platform.libc === undefined ? '' : `/${platform.libc}`}`, message })
      console.log(`::warning title=Packaging failed ${target.id} for ${platform.os}/${platform.cpu}${platform.libc === undefined ? '' : `/${platform.libc}`}::${message}`)
    }
  }
}

const built = results.filter(item => item.status === 'success')
// A target can appear once per platform, so report each id once.
const portable = [...new Set(built.filter(item => item.variant.os === 'any').map(item => item.id))]
const platform = [...new Set(built.filter(item => item.variant.os !== 'any').map(item => item.id))]
// Targets the build plan left out because their published form is current. The
// assembler keeps their previous release entry instead of failing them.
const skipped = catalog.plugins.filter(target => !selected.includes(target)).map(target => target.id)
await writeFile(join(outputDir, 'fragment.json'), JSON.stringify({
  format: 'github-offline-market-build/1', os: OS, cpu: CPU, results,
  portable, platform, skipped,
  // The platforms this run actually built, so a reader does not have to infer
  // them from the host that happened to run the build.
  platforms: platforms.map(item => `${item.os}-${item.cpu}${item.libc === undefined ? '' : `-${item.libc}`}`),
}, null, 2))
console.log(`Packaged ${built.length} archives on ${OS}/${CPU} for ${platforms.map(item => `${item.os}/${item.cpu}`).join(', ')}: ${portable.length} platform-independent, ${platform.length} platform-specific`)

// A single failing target stays a warning: the others still publish and the
// assembler keeps the previously published version of the failed one. A run
// where every selected target failed publishes nothing, so it must be red —
// otherwise the only trace of a total failure is warnings inside a green run.
if (allTargetsFailed(results, selected.map(target => target.id))) {
  const reasons = [...new Set(results.filter(item => item.status === 'failed').map(item => item.id))]
  console.log(`::error title=Every target failed::${reasons.join(', ')} — nothing could be packaged for ${platforms.map(item => `${item.os}/${item.cpu}`).join(', ')}`)
  process.exitCode = 1
}
