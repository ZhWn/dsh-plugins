import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { log, readJson, writeJson } from './lib/util.mjs';

// Generate bundles.json: the offline distribution manifest.
// Each entry's downloadUrl points at the release that currently holds that
// plugin's tgz:
//   * plugins rebuilt in this run -> the NEW dated release (BUNDLE_BASE_URL)
//   * unchanged plugins           -> carried from the previous manifest
//                                    (PREV_BUNDLES), i.e. their older release
// Env:
//   BUNDLE_BASE_URL  new release download base (.../releases/download/<tag>)
//   PREV_BUNDLES     path to previous bundles.json (for URL carry-over)
//   CHANGED_IDS      comma-separated ids published in the new release
//                    (undefined => treat ALL as new: single-base/local use)
const PROFILES = ['web', 'desktop'];

function parseChanged() {
  const raw = process.env.CHANGED_IDS;
  if (raw === undefined) return null; // null => all under base
  return new Set(raw.split(',').map((s) => s.trim()).filter(Boolean));
}

export function buildBundles() {
  const conf = readJson(path.resolve('plugins.json'));
  const base = (process.env.BUNDLE_BASE_URL || '').replace(/\/+$/, '');
  const changed = parseChanged();
  const prevPath = process.env.PREV_BUNDLES;
  const prev = {};
  if (prevPath && fs.existsSync(prevPath)) {
    const pj = readJson(prevPath);
    for (const p of pj.plugins || []) if (p && p.id) prev[p.id] = p;
  }

  const bundles = {
    note: 'Dependency-embedded offline tarballs. `dsh plugin` REQUIRES --profile <name> (typically web or desktop). Resolve each plugin\'s current downloadUrl here (this manifest lives in the repo and points at per-release tarballs); install e.g. `dsh plugin --profile desktop add <downloadUrl>`. Each tarball has a matching `<tgz>.sha256`.',
    profiles: PROFILES,
    plugins: conf.plugins
      .filter((cfg) => cfg.lock && cfg.lock.artifact)
      .map((cfg) => {
        const a = cfg.lock.artifact;
        const id = cfg.id;
        const hasPrev = !!(prev[id] && prev[id].downloadUrl);
        // Unchanged with no carried URL would emit a 404; fail loudly instead.
        if (changed && !changed.has(id) && !hasPrev) {
          throw new Error(
            `[${id}] unchanged but no previous downloadUrl to carry (would 404); run a full build or fix bundles.json`,
          );
        }
        const useNew = !!base && (changed === null || changed.has(id) || !hasPrev);
        const downloadUrl = useNew ? `${base}/${a.tgz}` : (hasPrev ? prev[id].downloadUrl : null);
        const target = downloadUrl || `file:${a.tgz}`;
        const entry = {
          id,
          name: cfg.lock.name || id,
          version: cfg.lock.version,
          ...(cfg.lock.commit ? { commit: cfg.lock.commit } : {}),
          tgz: a.tgz,
          sha256: a.sha256,
          sha256File: `${a.tgz}.sha256`,
          size: a.size,
          downloadUrl: downloadUrl || null,
          checksumUrl: downloadUrl ? `${downloadUrl}.sha256` : null,
          install: `dsh plugin --profile <profile> add ${target}`,
        };
        for (const p of PROFILES) {
          entry[`install${p[0].toUpperCase()}${p.slice(1)}`] = `dsh plugin --profile ${p} add ${target}`;
        }
        return entry;
      }),
  };
  writeJson(path.resolve('bundles.json'), bundles);
  log(
    `wrote bundles.json (${bundles.plugins.length} plugins; ${
      changed === null ? 'single-base' : `${changed.size} new in this release`
    })`,
  );
  return bundles;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  buildBundles();
}
