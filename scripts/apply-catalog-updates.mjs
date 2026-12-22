/**
 * Apply the npm version bumps found by the scheduled change gate to the local
 * catalog checkout. The gate emits a JSON array in CATALOG_UPDATES:
 *   [{ "id": "dsh-context", "name": "dsh-context", "from": "0.92.0", "to": "0.99.0" }]
 *
 * This only edits the working tree of the current job. `release` commits the
 * file back to main after the new version is actually published.
 */
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = process.env.MARKET_ROOT ? resolve(process.env.MARKET_ROOT) : resolve(dirname(fileURLToPath(import.meta.url)), '..')
const CATALOG = process.env.CATALOG_FILE ? resolve(ROOT, process.env.CATALOG_FILE) : join(ROOT, 'catalog', 'plugins.json')
const raw = process.env.CATALOG_UPDATES ?? ''
const updates = raw === '' ? [] : JSON.parse(raw)
if (!Array.isArray(updates)) throw new Error('CATALOG_UPDATES must be a JSON array')

const catalog = JSON.parse(await readFile(CATALOG, 'utf8'))
const applied = []

for (const update of updates) {
  if (update === null || typeof update !== 'object' || typeof update.id !== 'string' || typeof update.to !== 'string') {
    throw new Error(`Invalid catalog update: ${JSON.stringify(update)}`)
  }
  const target = catalog.plugins.find(item => item.id === update.id)
  if (target === undefined) throw new Error(`CATALOG_UPDATES names unknown target: ${update.id}`)
  if (target.source?.type !== 'npm') throw new Error(`CATALOG_UPDATES target is not an npm source: ${update.id}`)
  if (update.name !== undefined && target.source.name !== update.name) {
    throw new Error(`CATALOG_UPDATES name mismatch for ${update.id}: ${update.name} != ${target.source.name}`)
  }
  if (update.from !== undefined && target.source.version !== update.from) {
    throw new Error(`CATALOG_UPDATES is stale for ${update.id}: catalog ${target.source.version} != ${update.from}`)
  }
  if (target.source.version === update.to) continue
  target.source.version = update.to
  applied.push({ id: update.id, from: update.from ?? null, to: update.to })
}

if (applied.length > 0) await writeFile(CATALOG, `${JSON.stringify(catalog, null, 2)}\n`)
console.log(JSON.stringify({ applied: applied.length, updates: applied }))
