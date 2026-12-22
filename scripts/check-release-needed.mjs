/**
 * Cheap preflight for scheduled runs: compare catalog intent with the latest
 * published market-index.json, ask npm for each npm target's latest version,
 * and skip the whole build matrix when both match the catalog.
 *
 * Only `schedule` runs are gated; `push` and `workflow_dispatch` always run.
 * Any uncertainty (no published index yet, unknown source type, fetch error)
 * answers needed=true so the normal workflow proceeds.
 */
import { appendFile, readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import semver from 'semver'
import { stableStringify } from './lib/stable-json.mjs'

const ROOT = process.env.MARKET_ROOT ? resolve(process.env.MARKET_ROOT) : resolve(dirname(fileURLToPath(import.meta.url)), '..')
const REPO = process.env.GITHUB_REPOSITORY || 'ZhWn/dsh-plugins'
const EVENT = process.env.GITHUB_EVENT_NAME || 'schedule'
const INDEX_FILE = process.env.CHANGE_GATE_INDEX_FILE
const REPORT_FILE = process.env.CHANGE_GATE_REPORT_FILE
const SELF = 'dsh-offline-market'
const NPM_LATEST_FILE = process.env.CHECK_RELEASE_NPM_LATEST_FILE
const NPM_REGISTRY = (process.env.NPM_REGISTRY_URL || 'https://registry.npmjs.org').replace(/\/+$/u, '')

const catalog = JSON.parse(await readFile(join(ROOT, 'catalog', 'plugins.json'), 'utf8'))
const packageJson = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'))

function localized(value) {
  if (typeof value === 'string' && value.trim() !== '') return { en: value }
  if (value !== null && typeof value === 'object') {
    const out = Object.fromEntries(Object.entries(value).filter(([, text]) => typeof text === 'string' && text.trim() !== ''))
    if (Object.keys(out).length > 0) return out
  }
  return undefined
}

function expectedView(target) {
  const meta = target.catalog ?? {}
  return {
    name: target.source?.name ?? target.id,
    title: localized(meta.title),
    description: localized(meta.description),
    author: meta.author,
    homepage: meta.homepage,
    metadata: {
      ...(meta.category === undefined ? {} : { category: meta.category }),
      keywords: Array.isArray(meta.keywords) ? meta.keywords : [],
      labels: Array.isArray(meta.labels) ? meta.labels : [],
      sortKeys: meta.sortKeys ?? {},
    },
  }
}

function actualView(plugin) {
  return {
    name: plugin.name,
    title: plugin.title,
    description: plugin.description,
    author: plugin.author,
    homepage: plugin.homepage,
    metadata: plugin.metadata,
  }
}

function differences(index) {
  const out = []
  if (index?.format !== 1 || !Array.isArray(index.plugins)) {
    out.push('latest market-index.json is not format 1')
    return out
  }
  const plugins = new Map(index.plugins.map(plugin => [plugin.name, plugin]))
  const expectedNames = new Set(catalog.plugins.map(target => target.source?.name ?? target.id))
  expectedNames.add(SELF)
  for (const name of expectedNames) if (!plugins.has(name)) out.push(`missing from index: ${name}`)
  for (const name of plugins.keys()) if (!expectedNames.has(name)) out.push(`not in catalog: ${name}`)
  for (const target of catalog.plugins) {
    const name = target.source?.name ?? target.id
    const plugin = plugins.get(name)
    if (plugin === undefined) continue
    if (target.source?.type === 'npm') {
      const actualVersion = plugin.versions?.[0]?.version
      if (actualVersion !== target.source.version) out.push(`${name}: index ${String(actualVersion)} != catalog ${target.source.version}`)
    } else {
      out.push(`${name}: source type ${String(target.source?.type)} cannot be compared with the index`)
    }
    if (stableStringify(actualView(plugin)) !== stableStringify(expectedView(target))) out.push(`${name}: catalog metadata differs`)
  }
  const self = plugins.get(SELF)
  if (self !== undefined && self.versions?.[0]?.version !== packageJson.version) {
    out.push(`${SELF}: index ${String(self.versions?.[0]?.version)} != package ${packageJson.version}`)
  }
  return out
}

let npmLatestMap
async function npmLatest(name) {
  if (NPM_LATEST_FILE !== undefined) {
    npmLatestMap ??= JSON.parse(await readFile(NPM_LATEST_FILE, 'utf8'))
    return npmLatestMap[name]
  }
  const response = await fetch(`${NPM_REGISTRY}/${encodeURIComponent(name)}/latest`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(20_000),
  })
  if (!response.ok) throw new Error(`npm registry HTTP ${response.status} for ${name}`)
  const document = await response.json()
  return typeof document.version === 'string' ? document.version : undefined
}

async function npmUpdates(catalog) {
  const out = []
  for (const target of Array.isArray(catalog?.plugins) ? catalog.plugins : []) {
    if (target.source?.type !== 'npm') continue
    const name = target.source.name
    const current = target.source.version
    const latest = await npmLatest(name)
    if (latest === undefined || latest === null) continue
    if (!semver.valid(current) || !semver.valid(latest)) {
      throw new Error(`cannot compare versions for ${name}: ${String(current)} -> ${String(latest)}`)
    }
    if (semver.gt(latest, current)) out.push({ id: target.id, name, from: current, to: latest })
  }
  return out
}

const ghHeaders = {
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  ...(process.env.GH_TOKEN || process.env.GITHUB_TOKEN
    ? { Authorization: `Bearer ${process.env.GH_TOKEN || process.env.GITHUB_TOKEN}` }
    : {}),
}
let latestRelease
async function latestAsset(name) {
  if (name === 'market-index.json' && INDEX_FILE) return readFile(INDEX_FILE, 'utf8')
  if (name === 'market-report.json' && REPORT_FILE) return readFile(REPORT_FILE, 'utf8')
  if (latestRelease === undefined) {
    const response = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
      headers: ghHeaders,
      signal: AbortSignal.timeout(20_000),
    })
    if (!response.ok) throw new Error(`latest release HTTP ${response.status}`)
    latestRelease = await response.json()
  }
  const asset = (latestRelease.assets ?? []).find(candidate => candidate.name === name)
  if (asset === undefined) throw new Error(`latest release has no ${name}`)
  const response = await fetch(asset.url, {
    headers: { ...ghHeaders, Accept: 'application/octet-stream' },
    signal: AbortSignal.timeout(30_000),
  })
  if (!response.ok) throw new Error(`${name} download HTTP ${response.status}`)
  return response.text()
}

let needed = true
let reason = ''
let updates = []

if (EVENT !== 'schedule') {
  reason = `event ${EVENT} is not a scheduled run`
  if (EVENT === 'workflow_dispatch') {
    try {
      updates = await npmUpdates(catalog)
    } catch (error) {
      reason += `; npm update check failed (${error instanceof Error ? error.message : String(error)})`
    }
  }
} else {
  try {
    const diffs = differences(JSON.parse(await latestAsset('market-index.json')))
    const report = JSON.parse(await latestAsset('market-report.json'))
    for (const target of report.targets ?? []) {
      if (target.status === 'failed' || (target.partialFailures?.length ?? 0) > 0) {
        diffs.push(`previous run left ${target.id} ${target.status}${target.partialFailures?.length ? ' (partial)' : ''}`)
      }
    }
    updates = await npmUpdates(catalog)
    for (const update of updates) {
      diffs.push(`${update.name}: npm latest ${update.to} > catalog ${update.from}`)
    }
    if (diffs.length === 0) {
      needed = false
      reason = 'catalog matches the latest market-index.json'
    } else {
      reason = `catalog differs: ${diffs.slice(0, 3).join('; ')}${diffs.length > 3 ? ` (+${diffs.length - 3} more)` : ''}`
    }
  } catch (error) {
    needed = true
    reason = `cannot verify (${error instanceof Error ? error.message : String(error)}); run the full build`
  }
}

console.log(JSON.stringify({ needed, reason, updates }))
if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `needed=${needed}\nupdates=${updates.length === 0 ? '' : JSON.stringify(updates)}\n`)
if (process.env.GITHUB_STEP_SUMMARY) {
  await appendFile(process.env.GITHUB_STEP_SUMMARY, `## Change gate\n\n- needed: ${needed}\n- reason: ${reason}\n\n`)
}
