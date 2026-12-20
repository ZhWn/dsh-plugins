import { appendFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'

const report = JSON.parse(await readFile('dist/release/market-report.json', 'utf8'))
const plan = JSON.parse(await readFile('dist/publish-plan/plan.json', 'utf8'))
let markdown = `## Offline Market ${report.release}\n\n`
markdown += `Publish: **${plan.shouldPublish ? 'yes' : 'no'}** (self changed: ${plan.selfChanged}, target changed: ${plan.targetChanged}, removed: ${plan.removed.length}, new assets: ${plan.publishedFiles?.length ?? 0})\n\n`
markdown += '| Target | Result | Version | Detail |\n|---|---|---|---|\n'
for (const target of report.targets) {
  const detail = target.status === 'success'
    ? `${target.variants.length} platform variant(s)`
    : `${target.failures?.map(item => `${item.os}/${item.cpu}${item.libc === undefined ? '' : `/${item.libc}`}: ${item.message}`).join('; ') ?? ''}${target.retainedVersion ? ` — retained ${target.retainedVersion}` : ''}`
  markdown += `| ${target.id} | ${target.status}${target.partialFailures ? ' (partial)' : ''} | ${target.version ?? target.retainedVersion ?? '—'} | ${detail.replaceAll('|', '\\|').replaceAll('\n', ' ')} |\n`
}
if (report.removed.length > 0) markdown += `\nRemoved from catalog: ${report.removed.join(', ')}\n`
await appendFile(process.env.GITHUB_STEP_SUMMARY, markdown + '\n')
for (const target of report.targets) {
  if (target.status === 'failed') console.log(`::warning title=Target not updated: ${target.id}::${target.retainedVersion ? `Kept ${target.retainedVersion}. ` : ''}${target.failures?.map(item => item.message).join('; ') ?? ''}`)
}
console.log(markdown)
