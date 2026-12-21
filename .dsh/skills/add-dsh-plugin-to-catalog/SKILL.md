---
name: add-dsh-plugin-to-catalog
description: "Use when the user asks to add a DeepSeek Harness plugin to this repository's offline market catalog (catalog/plugins.json). Covers npm metadata lookup, the catalog entry, local checks, commit/push, the GitHub Actions publish run, and latest-release verification. Do not update docs/INSTALL-VERIFICATION.md."
---

# Add a plugin to the offline market catalog

Use from the repository root (the directory containing `catalog/plugins.json`).
This is for this repository's release-backed catalog, not for installing a plugin into a
local DSH profile.

## Do not

- **Do not update `docs/INSTALL-VERIFICATION.md`** for plugin additions. On 2026-12-21 the
  user retired that convention for future plugin additions; there is no docs commit in
  this flow.
- Do not edit other catalog entries, `dist/`, or `work/` (the latter two are ignored).
- Do not touch `$DSH_HOME` or the user's real DSH profile; all work is in this repository.

## 1. Read the npm metadata

```powershell
node -e "const j=await (await fetch('https://registry.npmjs.org/<name>')).json(); const v=j.versions[j['dist-tags'].latest]; console.log(JSON.stringify({version:v.version,description:v.description,homepage:v.homepage,keywords:v.keywords,author:v.author,engines:v.engines,manifest:v.dsh},null,2))"
```

Use the exact `dist-tags.latest` version (not a guessed version). Confirm the manifest has a
`dsh` object (it is a DSH bundle). If the npm description is only Chinese, take the English
wording from the repository's English README; the homepage is the repo URL without
`#readme`.

## 2. Append a catalog entry to `catalog/plugins.json`

Add one object to the `plugins` array, matching the one-line style of the existing entries:

```json
{
  "id": "<name>",
  "source": { "type": "npm", "name": "<name>", "version": "<version>" },
  "catalog": {
    "title": { "en": "<Title>", "zh": "<标题>" },
    "description": { "en": "<one-line description>", "zh": "<一句话描述>" },
    "category": "tools",
    "categoryTitle": { "en": "Tools", "zh": "工具" },
    "author": "<author>",
    "keywords": ["dsh", "dsh-plugin", "..."],
    "homepage": "https://github.com/<owner>/<repo>"
  }
}
```

- `title`: the short product name from the README (for example `Compaction Weave`), and its
  Chinese title.
- `description`: one sentence; use the npm/README tagline and supply both `en` and `zh`.
- `category`: prefer the existing `tools` category. If the plugin clearly belongs to another
  category (for example `dsh-compaction-weave` uses `session`), set that id and include a
  bilingual `categoryTitle` so `assemble-release.mjs` registers a localized title.
- `author`: repository owner / author when known; optional.
- `keywords`: 3–6 terms from the package keywords, starting with `dsh`, `dsh-plugin`.
- `homepage`: the GitHub repository URL.
- Add `platformSpecific: true` only when the package reads the platform without declaring
  it in npm metadata.

For example, `dsh-compaction-weave@0.8.26` uses `category: "session"` with
`categoryTitle: { "en": "Session", "zh": "会话" }`.

## 3. Cheap local checks

```powershell
node --test tests/*.test.mjs
```

All tests should pass (71 at the time of writing). Confirm `catalog/plugins.json` still
parses, then check the build plan selects only the new target:

```powershell
node --input-type=module -e "import {readFile} from 'node:fs/promises'; import {planTargets} from './scripts/lib/build-plan.mjs'; const c=JSON.parse(await readFile('catalog/plugins.json','utf8')); const i=JSON.parse(await readFile('dist/release/market-index.json','utf8')); console.log(planTargets(c, i).build)"
```

The returned `build` should be exactly `["<name>"]` (the old targets should show in `skip`).
Optionally package just the new target locally:

```powershell
$env:TARGET_IDS='<name>'; node scripts/package-targets.mjs; Remove-Item Env:TARGET_IDS
```

It prints `Packaged 1 archives...` for a portable package: success in
`dist/targets/fragment.json`, with an `any`/`any` variant and expected file name/sha256.
`dist/` is not committed. If this fails, fix the catalog entry before pushing.

## 4. Commit and push to trigger the publish

```powershell
git add catalog/plugins.json
git commit -m "feat: add <name> to catalog"
git push origin main
```

`catalog/**` is a path filter of `.github/workflows/market-release.yml`, so the push starts
the **Build offline market** workflow. Do not edit any docs file in this flow.

## 5. Watch the workflow and verify the latest release

```powershell
gh run list --limit 5 --json databaseId,displayTitle,headSha,status,conclusion,event,url
gh run watch <databaseId> --exit-status --interval 20
```

Select the run whose `headSha` equals `git rev-parse HEAD` and `event` is `push` (a scheduled
run can also be in the list). All of `preflight`, `prepare`, `market`, `targets`, `release`
must succeed; `abort` is skipped.

Then confirm the newly published release and its files:

```powershell
gh release list --limit 3
gh release view <new-tag> --json tagName,isDraft,assets
```

The new tag is the Latest, non-draft release and contains
`<name>-<version>-<os>-<cpu>-<sha10>.tgz`, `<name>-<version>.json`, the market metadata
files, and `SHA256SUMS`. Fetch the latest index and validate it with the official parser:

```powershell
node --input-type=module -e "import {parseMarketIndex} from '@deepseek-ai/dsh-plugin-market-index'; const u='https://github.com/<owner>/<repo>/releases/latest/download/market-index.json'; const j=JSON.parse(await (await fetch(u)).text()); console.log(j.plugins.length, j.plugins.find(p=>p.name==='<name>')); parseMarketIndex(j)"
```

Check `market-artifacts.json` has the new `<name>` entry (variant `os: any`, `cpu: any` for
a portable package) and `market-report.json` reports its status `success`.

## Final report

Report the added version, the local test/package result, the catalog commit hash and run
URL, and the new release tag with its new asset names/sizes/sha256s. Do not mention a docs
update — there is none.
