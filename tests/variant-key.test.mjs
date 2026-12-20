/**
 * A variant's identity includes the C library it was built against, because two
 * archives of one `linux/x64` — one against glibc, one against musl — hold
 * different native binaries. Keying them the same would let the second silently
 * replace the first in the sidecar, and a client would install binaries its
 * process cannot load.
 *
 * These tests import the real functions so a change in the rule fails here
 * instead of passing against a hand-written copy of it.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { legacyVariantKey, variantKey } from '../scripts/lib/variant-key.mjs'

test('a variant without a C library is identified by os and cpu alone', () => {
  assert.equal(variantKey({ os: 'win32', cpu: 'x64' }), 'win32/x64')
  assert.equal(variantKey({ os: 'any', cpu: 'any' }), 'any/any')
})

test('two C libraries of one os/cpu are different variants', () => {
  const glibc = variantKey({ os: 'linux', cpu: 'x64', libc: 'glibc' })
  const musl = variantKey({ os: 'linux', cpu: 'x64', libc: 'musl' })
  assert.notEqual(glibc, musl)
  assert.equal(glibc, 'linux/x64/glibc')
  assert.equal(musl, 'linux/x64/musl')
})

test('a variant published before libc was recorded still compares as the glibc one', () => {
  // The archives already published were built on a glibc host, so the first run
  // after this change must compare a new glibc variant against them. Otherwise
  // it would republish different bytes under a version that must stay immutable.
  assert.equal(legacyVariantKey({ os: 'linux', cpu: 'x64' }), 'linux/x64')
  assert.equal(legacyVariantKey({ os: 'linux', cpu: 'x64', libc: 'glibc' }), 'linux/x64')
  // A musl archive never was that file, so it gets no legacy key and is free to
  // appear beside the existing one instead of colliding with it.
  assert.equal(legacyVariantKey({ os: 'linux', cpu: 'x64', libc: 'musl' }), undefined)
  // Another platform has no C library split at all.
  assert.equal(legacyVariantKey({ os: 'win32', cpu: 'x64' }), 'win32/x64')
})
