/**
 * The identity of one release variant.
 *
 * A package can ship two archives for the same operating system and CPU that
 * differ only by C library — `linux/x64` built against glibc and against musl
 * hold different native binaries. Keying a variant by `os/cpu` alone would let
 * the second one silently replace the first in the sidecar, so the C library is
 * part of the identity whenever a build states one.
 */

/**
 * The key identifying a variant within one package version.
 * @param variant - a variant as the sidecar records it.
 * @returns `os/cpu`, or `os/cpu/libc` when the variant names a C library.
 */
export function variantKey(variant) {
  const base = `${variant.os}/${variant.cpu}`
  return variant.libc === undefined ? base : `${base}/${variant.libc}`
}

/**
 * The key a variant published before `libc` was recorded would carry, if one can
 * be compared at all.
 *
 * An archive built on a glibc host without naming a C library *is* the glibc
 * archive, so a new glibc variant must still be compared against it: otherwise
 * the first run after this change would republish different bytes under a
 * version that must stay immutable. A musl archive never was that file, so musl
 * gets no legacy key and is free to appear beside it.
 * @param variant - a variant as the sidecar records it.
 * @returns the libc-less key, or undefined when the variant cannot be one.
 */
export function legacyVariantKey(variant) {
  return variant.libc === undefined || variant.libc === 'glibc' ? `${variant.os}/${variant.cpu}` : undefined
}
