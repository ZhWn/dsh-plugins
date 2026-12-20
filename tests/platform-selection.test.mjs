/**
 * The platform of an archive is decided by what npm filters, not by the file
 * names a dependency happens to use, and not by which platform is being built.
 *
 * These tests import the real functions, so a change in the rule fails here
 * instead of passing against a hand-written copy of it.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { platformEvidence, platformRestrictedPackages } from '../scripts/lib/platform-specificity.mjs'

/** Build a package directory holding one lockfile, and return its path. */
function withLockfile(packages) {
  const dir = mkdtempSync(join(tmpdir(), 'lock-'))
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages }))
  return dir
}

test('a dependency that names one platform makes the package platform-specific', () => {
  // `@vscode/ripgrep` installs exactly one of these per platform, so a build on
  // one platform and a build on another contain different files.
  const restricted = [{ name: '@vscode/ripgrep-win32-x64', os: ['win32'], cpu: ['x64'] }]
  assert.equal(platformEvidence(restricted).length, 1)
  assert.match(platformEvidence(restricted)[0], /win32/u)
})

test('a Windows-only dependency is platform-specific even while building on Linux', () => {
  // This is the case a "can this platform install it?" check gets wrong: on Linux
  // the answer is "no", which would wrongly call the package portable and publish
  // a Linux-built archive without the Windows binary.
  const restricted = [{ name: '@esbuild/win32-x64', os: ['win32'], cpu: ['x64'] }]
  assert.equal(platformEvidence(restricted).length, 1)
})

test('a dependency that declares no platform forces no per-platform build', () => {
  // `tree-sitter-*` publishes six platforms inside one tarball and declares
  // nothing, so the same archive is installed on every platform.
  assert.deepEqual(platformEvidence([]), [])
})

test('a libc split is reported so the choice of C library is visible', () => {
  const restricted = [{ name: 'oxide-linux-x64-gnu', os: ['linux'], cpu: ['x64'], libc: ['glibc'] }]
  assert.match(platformEvidence(restricted)[0], /glibc/u)
})

test('the lockfile reader ignores dev dependencies', async () => {
  // `--omit=dev` never installs them, but npm still resolves them into the
  // lockfile with their platform fields. Counting them would mark a package as
  // platform-specific for a dependency it does not ship.
  const dir = withLockfile({
    '': { name: 'plugin', version: '1.0.0' },
    'node_modules/zod': { version: '4.0.0' },
    'node_modules/@tailwindcss/oxide-linux-x64-gnu': { version: '1.0.0', os: ['linux'], cpu: ['x64'], dev: true },
    'node_modules/@vscode/ripgrep-win32-x64': { version: '1.18.0', os: ['win32'], cpu: ['x64'], optional: true },
  })
  try {
    const found = await platformRestrictedPackages(dir)
    assert.deepEqual(found.map(item => item.name), ['@vscode/ripgrep-win32-x64'])
    assert.deepEqual(found[0].os, ['win32'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a package with no lockfile fails instead of guessing "portable"', async () => {
  // A package may carry its own `.npmrc` with `package-lock=false`, which stops
  // npm writing a lockfile. Reporting "no restrictions" would publish an
  // `any/any` archive built for one platform and hand it to every platform.
  const dir = mkdtempSync(join(tmpdir(), 'nolock-'))
  try {
    await assert.rejects(() => platformRestrictedPackages(dir), /cannot determine platform restrictions/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a lockfile entry naming no platform is not evidence', async () => {
  const dir = withLockfile({
    '': { name: 'plugin' },
    'node_modules/tree-sitter-javascript': { version: '0.25.0' },
  })
  try {
    assert.deepEqual(await platformRestrictedPackages(dir), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('linux is built for glibc only', async () => {
  const { readFileSync } = await import('node:fs')
  const source = readFileSync('scripts/package-targets.mjs', 'utf8')
  assert.match(source, /const DEFAULT_PLATFORMS = \[\{ os: 'linux', cpu: 'x64', libc: 'glibc' \}, \{ os: 'win32', cpu: 'x64' \}\]/u)
  // The flag reaches npm, which selects the matching optional dependencies.
  assert.match(source, /`--libc=\$\{platform\.libc\}`/u)
  assert.match(source, /`--os=\$\{platform\.os\}`, `--cpu=\$\{platform\.cpu\}`/u)
})
