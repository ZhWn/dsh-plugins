import fs from 'node:fs';
import path from 'node:path';
import { log } from './lib/util.mjs';

// Surface the per-plugin failures recorded by `repackage.mjs --failures-out`.
//
// Deliberately NEVER fails the job: a single broken upstream plugin must not
// block a release round for every other plugin. The failure still becomes a
// GitHub Actions error annotation (visible on the run summary even when the job
// is green) plus a markdown block in the job summary.
//
// usage: node scripts/report-failures.mjs [_failed.json]

// Workflow-command data must escape %, CR and LF (GitHub's documented encoding).
function esc(s) {
  return String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

function oneLine(s) {
  return String(s == null ? '' : s)
    .replace(/\r?\n+/g, ' | ')
    .replace(/\s+/g, ' ')
    .trim();
}

const file = path.resolve(process.argv[2] || '_failed.json');

if (!fs.existsSync(file)) {
  log(`no failure report at ${path.basename(file)} (repackage.mjs did not reach its end)`);
  process.exit(0);
}

let failed;
try {
  failed = JSON.parse(fs.readFileSync(file, 'utf8'));
} catch (e) {
  console.log(`::error::unreadable failure report ${esc(path.basename(file))}: ${esc(oneLine(e.message))}`);
  process.exit(0);
}
if (!Array.isArray(failed)) failed = [];

if (!failed.length) {
  log('all plugins built successfully');
  process.exit(0);
}

for (const f of failed) {
  const id = f && f.id ? String(f.id) : '(unknown)';
  console.log(`::error title=DSH plugin build failed: ${esc(id)}::${esc(oneLine(f && f.error).slice(0, 900))}`);
}
log(`${failed.length} plugin(s) failed - and did not block the rest of the round`);

const rows = failed.map((f) => {
  const id = f && f.id ? String(f.id) : '(unknown)';
  const err = oneLine(f && f.error).replace(/\|/g, '\\|').slice(0, 600);
  return `| \`${id}\` | ${err} |`;
});

const md = [
  '### DSH plugin build report',
  '',
  `**${failed.length} of the plugins scanned could not be packaged in this run.**`,
  'They were skipped entirely: no pin was written, no tarball was published and',
  'no manifest entry was produced. Every other plugin was still built, pinned and',
  'published, so a broken upstream only stalls itself. The next scheduled run',
  'retries automatically.',
  '',
  '| plugin | error |',
  '| --- | --- |',
  ...rows,
  '',
].join('\n');

if (process.env.GITHUB_STEP_SUMMARY) {
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n');
} else {
  console.log(md);
}
