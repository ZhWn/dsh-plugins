/**
 * Which catalog targets a run must build. A target is rebuilt only when the
 * thing it names changed — the source version in the catalog, or the catalog
 * metadata that is published beside it. A dependency publishing a new patch
 * release is not a reason to rebuild: the already published archive stays the
 * one that version means, so its bytes never drift and never need replacing.
 */
import { readFile } from 'node:fs/promises'
import { stableStringify } from './stable-json.mjs'

/** The fields of a catalog entry that decide whether its published form is stale. */
function catalogView(target) {
  const meta = target.catalog ?? {}
  const localized = value => {
    if (typeof value === 'string' && value.trim() !== '') return { en: value }
    if (value !== null && typeof value === 'object') {
      const out = Object.fromEntries(Object.entries(value).filter(([, text]) => typeof text === 'string' && text.trim() !== ''))
      if (Object.keys(out).length > 0) return out
    }
    return undefined
  }
  return {
    title: localized(meta.title),
    description: localized(meta.description),
    author: meta.author,
    homepage: meta.homepage,
    category: meta.category,
    keywords: Array.isArray(meta.keywords) ? meta.keywords : [],
    labels: Array.isArray(meta.labels) ? meta.labels : [],
    sortKeys: meta.sortKeys ?? {},
  }
}

/**
 * The published form of one index plugin, reduced to the fields a catalog entry
 * states. Fields the index derives from the package itself are left out: only a
 * catalog edit or a new source version can change this view.
 * @param plugin - one `market-index.json` plugin entry.
 */
function publishedView(plugin) {
  return {
    title: plugin.title,
    description: plugin.description,
    author: plugin.author,
    homepage: plugin.homepage,
    category: plugin.metadata?.category,
    keywords: plugin.metadata?.keywords ?? [],
    labels: plugin.metadata?.labels ?? [],
    sortKeys: plugin.metadata?.sortKeys ?? {},
  }
}

/**
 * Decide which targets need building.
 * @param catalog - the parsed `catalog/plugins.json`.
 * @param index - the latest published `market-index.json`, or `undefined` when
 *   nothing was published yet.
 * @param previous - the target ids the previous run reported as failed, which
 *   are retried even when their source is unchanged.
 * @returns the target ids to build, with one reason per skipped target.
 */
export function planTargets(catalog, index, previous = {}) {
  const targets = Array.isArray(catalog?.plugins) ? catalog.plugins : []
  const published = new Map()
  for (const plugin of Array.isArray(index?.plugins) ? index.plugins : []) published.set(plugin.name, plugin)
  const retry = new Set(previous.failed ?? [])
  const build = []
  const skip = []
  for (const target of targets) {
    const name = target.source?.name ?? target.id
    const plugin = published.get(name)
    // Nothing published yet, or the published entry is gone: build it.
    if (plugin === undefined) {
      build.push(target.id)
      continue
    }
    if (retry.has(target.id)) {
      build.push(target.id)
      continue
    }
    // A source that cannot be compared by version alone (a Git checkout) is
    // rebuilt only when the catalog entry itself changed.
    const sourceChanged = target.source?.type === 'npm'
      ? plugin.versions?.[0]?.version !== target.source.version
      : false
    const catalogChanged = stableStringify(catalogView(target)) !== stableStringify(publishedView(plugin))
    if (sourceChanged) {
      build.push(target.id)
      continue
    }
    if (catalogChanged) {
      build.push(target.id)
      continue
    }
    // The index keeps the published version, so the archive stays valid even
    // when a dependency has since published a new patch release.
    skip.push({ id: target.id, reason: `published ${String(plugin.versions?.[0]?.version)} matches the catalog` })
  }
  return { build, skip }
}

/**
 * Whether a packaging run produced nothing at all.
 *
 * One target failing is normal and must stay a warning: its own platforms are
 * recorded as failed, the other targets publish, and the assembler keeps the
 * previously published version. A run where *every* selected target failed on
 * every platform is different — nothing can be published, the draft is deleted
 * again, and reporting success would leave the failure visible only as warnings
 * inside a green workflow. That case is a hard failure.
 * @param results - the fragment results, one per target and platform.
 * @param selected - the ids this run was asked to build.
 * @returns true only when at least one target was selected and none succeeded.
 */
export function allTargetsFailed(results, selected) {
  const ids = Array.isArray(selected) ? selected : []
  // An empty selection means the build plan had nothing to do, not that the
  // work failed; the caller must not turn a quiet run into a red one.
  if (ids.length === 0) return false
  const succeeded = new Set((Array.isArray(results) ? results : []).filter(item => item.status === 'success').map(item => item.id))
  return ids.every(id => !succeeded.has(id))
}

/**
 * Read the previous run's report to find targets that must be retried.
 * @param report - the parsed `market-report.json`, or `undefined`.
 * @returns the ids of targets whose last run failed or only partly succeeded.
 */
export function failedTargets(report) {
  const failed = []
  for (const target of Array.isArray(report?.targets) ? report.targets : []) {
    if (target.status === 'failed' || (target.partialFailures?.length ?? 0) > 0) failed.push(target.id)
  }
  return { failed }
}

if (process.argv[1] !== undefined && import.meta.url === new URL(`file://${process.argv[1].replaceAll('\\', '/')}`).href) {
  const read = async (path) => {
    if (path === undefined) return undefined
    try { return JSON.parse(await readFile(path, 'utf8')) } catch { return undefined }
  }
  const catalog = JSON.parse(await readFile(process.env.CATALOG_FILE ?? 'catalog/plugins.json', 'utf8'))
  const index = await read(process.env.PREVIOUS_INDEX_FILE)
  const report = await read(process.env.PREVIOUS_REPORT_FILE)
  const plan = planTargets(catalog, index, failedTargets(report))
  console.log(JSON.stringify(plan, null, 2))
  if (process.env.GITHUB_OUTPUT) {
    const { appendFile } = await import('node:fs/promises')
    // `ids` feeds `TARGET_IDS`, which the packager reads as a comma list.
    await appendFile(process.env.GITHUB_OUTPUT, `ids=${plan.build.join(',')}\ncount=${plan.build.length}\n`)
  }
}
