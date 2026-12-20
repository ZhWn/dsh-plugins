/**
 * Guards for platform-independent packaging: a package without a native image
 * is built once and installed everywhere, and a native image keeps the file
 * mode that makes it runnable on Linux and macOS.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { gunzipSync } from 'node:zlib'
import { createTarGz } from '../scripts/lib/tar.mjs'

/**
 * Read the mode of every entry straight from the tar headers. `tar -tv` output
 * cannot be parsed for this: its date column is localized and its file names may
 * contain spaces, while the header layout is fixed.
 * @param files - the archive contents handed to {@link createTarGz}.
 * @returns entry path to octal mode string, such as `package/bin/rg` -> `755`.
 */
function modesOf(files) {
  const raw = gunzipSync(createTarGz(files))
  const modes = new Map()
  for (let offset = 0; offset + 512 <= raw.length;) {
    const block = raw.subarray(offset, offset + 512)
    // Two zero blocks end the archive.
    if (block.every(byte => byte === 0)) break
    const text = (from, to) => block.subarray(from, to).toString('utf8').replace(/\0.*$/su, '')
    const name = text(0, 100)
    const prefix = text(345, 500)
    const size = Number.parseInt(text(124, 136).trim() || '0', 8)
    // The header pads the octal mode with leading zeros, as ustar requires.
    modes.set(prefix === '' ? name : `${prefix}/${name}`, text(100, 108).trim().replace(/^0+/u, ''))
    offset += 512 + Math.ceil(size / 512) * 512
  }
  return modes
}

const image = (magic) => Buffer.concat([Buffer.from(magic), Buffer.alloc(60, 7)])

test('a native image keeps an executable mode while portable files stay readable', () => {
  const modes = modesOf(new Map([
    ['package/bin/rg', image([0x7f, 0x45, 0x4c, 0x46])],
    ['package/bin/tool.exe', image([0x4d, 0x5a])],
    ['package/native.node', image([0xcf, 0xfa, 0xed, 0xfe])],
    // Portable bytecode and source are read, never executed.
    ['package/hash.wasm', image([0x00, 0x61, 0x73, 0x6d])],
    ['package/index.js', Buffer.from('export const a = 1\n')],
  ]))
  assert.equal(modes.get('package/bin/rg'), '755')
  assert.equal(modes.get('package/bin/tool.exe'), '755')
  assert.equal(modes.get('package/native.node'), '755')
  assert.equal(modes.get('package/hash.wasm'), '644')
  assert.equal(modes.get('package/index.js'), '644')
})

test('a stated mode wins over the image guess', () => {
  const modes = modesOf(new Map([
    ['package/run.sh', { bytes: Buffer.from('#!/bin/sh\n'), mode: 0o755 }],
    ['package/data.bin', { bytes: image([0x7f, 0x45, 0x4c, 0x46]), mode: 0o644 }],
  ]))
  assert.equal(modes.get('package/run.sh'), '755')
  assert.equal(modes.get('package/data.bin'), '644')
})

test('packaging treats a lockfile as absent so two builds agree', async () => {
  const source = readFileSync('scripts/package-targets.mjs', 'utf8')
  // The walk skips the lockfile the install step writes into the package.
  assert.match(source, /entry\.name === 'package-lock\.json'/u)
})

test('packaging decides by platform-restricted dependencies, not by file names', async () => {
  const source = readFileSync('scripts/package-targets.mjs', 'utf8')
  // The verdict is a property of the package, so it is computed once from the
  // lockfile rather than per platform.
  assert.match(source, /const portable = evidence\.length === 0/u)
  assert.match(source, /const os = portable \? 'any' : platform\.os/u)
  assert.match(source, /const cpu = portable \? 'any' : platform\.cpu/u)
  // The rule itself lives in its own module so the tests can import it; the
  // guessing it replaced — `prebuilds/`, `.node` files, magic numbers — is gone.
  assert.match(source, /from '\.\/lib\/platform-specificity\.mjs'/u)
  assert.doesNotMatch(source, /PLATFORM_DIRECTORY|NATIVE_EXTENSION|nativeImage/u)
})

test('the assembler accepts any/any and rejects a half-portable variant', async () => {
  // `assemble-release.mjs` assembles as it is imported, so its rule is read from
  // source here; `tests/assemble-release.test.mjs` covers the behaviour end to end.
  const source = readFileSync('scripts/assemble-release.mjs', 'utf8')
  assert.match(source, /const portable = os === 'any' && cpu === 'any'/u)
  // A build may cover several platforms, so a variant is checked for being a real
  // platform rather than for matching the host that ran the build.
  assert.match(source, /const named = typeof os === 'string' && typeof cpu === 'string' && os !== 'any' && cpu !== 'any'/u)
  // A half-portable pair such as `any/x64` satisfies neither branch.
  assert.match(source, /if \(!portable && !named\)/u)
})

test('one any/any variant supersedes the per-platform variants of its version', async () => {
  const source = readFileSync('scripts/assemble-release.mjs', 'utf8')
  assert.match(source, /const superseded = keys\.has\('any\/any'\)/u)
  assert.match(source, /if \(superseded\) continue/u)
})

test('the workflow builds every platform on one Linux runner', async () => {
  const workflow = readFileSync('.github/workflows/market-release.yml', 'utf8')
  // One runner, not a matrix per platform.
  assert.match(workflow, /^  targets:\n    needs: prepare\n(?:.*\n)*?    runs-on: ubuntu-latest$/mu)
  assert.doesNotMatch(workflow, /os: \[ubuntu-latest, windows-latest, macos-latest\]/u)
  // npm selects each platform's optional dependencies, so one host builds both.
  assert.match(workflow, /BUILD_PLATFORMS: linux\/x64\/glibc,win32\/x64/u)
  // macOS is not published yet.
  assert.doesNotMatch(workflow, /macos-latest/u)
  assert.doesNotMatch(workflow, /targets-native/u)
})
