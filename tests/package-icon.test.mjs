import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { iconDataUrl, MAX_ICON_BYTES } from '../scripts/lib/package-icon.mjs'

test('a manifest icon path becomes an inline data URL', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'package-icon-'))
  try {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="1"/></svg>'
    await writeFile(join(dir, 'icon.svg'), svg)
    const value = await iconDataUrl(dir, { icon: './icon.svg' })
    assert.equal(value, `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a missing, escaping, oversized, or non-image icon is ignored', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'package-icon-'))
  try {
    await writeFile(join(dir, 'icon.txt'), 'not an image')
    await writeFile(join(dir, 'big.svg'), Buffer.alloc(MAX_ICON_BYTES + 1, 65))
    assert.equal(await iconDataUrl(dir, { icon: 'missing.svg' }), undefined)
    assert.equal(await iconDataUrl(dir, { icon: '../outside.svg' }), undefined)
    assert.equal(await iconDataUrl(dir, { icon: 'icon.txt' }), undefined)
    assert.equal(await iconDataUrl(dir, { icon: 'big.svg' }), undefined)
    assert.equal(await iconDataUrl(dir, {}), undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('absolute URLs and data URLs pass through unchanged', async () => {
  assert.equal(await iconDataUrl('/nonexistent', { icon: 'https://example.com/icon.png' }), 'https://example.com/icon.png')
  assert.equal(await iconDataUrl('/nonexistent', { icon: 'data:image/png;base64,AAAA' }), 'data:image/png;base64,AAAA')
})
