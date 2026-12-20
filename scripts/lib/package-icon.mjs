import { readFile } from 'node:fs/promises'
import { extname, isAbsolute, relative, resolve } from 'node:path'

/** The market index format allows at most 32 KiB of decoded inline icon bytes. */
export const MAX_ICON_BYTES = 32 * 1024

const MIME = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
}

/**
 * Read a package manifest's `icon` as a market-index icon value.
 *
 * The index format allows an absolute URL or a base64 data URL. A package
 * normally declares a path inside itself (for example `icon.svg`), which the
 * browser could not resolve from the index's release URL, so inline its bytes.
 * @param dir - the package directory the manifest path is relative to.
 * @param manifest - a package manifest (possibly normalized).
 * @returns an index-ready icon value, or undefined when there is no usable icon.
 */
export async function iconDataUrl(dir, manifest) {
  const icon = manifest?.icon
  if (typeof icon !== 'string' || icon.trim() === '') return undefined
  if (icon.startsWith('data:')) return icon
  if (/^https?:\/\//u.test(icon)) return icon
  const file = resolve(dir, icon)
  const rel = relative(resolve(dir), file)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return undefined
  const type = MIME[extname(file).toLowerCase()]
  if (type === undefined) return undefined
  let bytes
  try {
    bytes = await readFile(file)
  } catch {
    return undefined
  }
  if (bytes.length === 0 || bytes.length > MAX_ICON_BYTES) return undefined
  return `data:${type};base64,${bytes.toString('base64')}`
}
