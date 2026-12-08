import fs from 'node:fs';
import path from 'node:path';
import { runOk, tmp, readJson, writeJson, rmrf, ensureDir, log } from './util.mjs';

function walk(dir, cb) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, cb);
    else cb(p);
  }
}

// Install the plugin's runtime `dependencies` (+ optionalDependencies) into a
// throwaway dir with a clean manifest, then copy them into the package's own
// node_modules. `--ignore-scripts` keeps native/prepare hooks from running so
// the resolved tree is pure JS artifacts (portable, no build).
export function vendorProdDeps(pkgDir) {
  const pj = readJson(path.join(pkgDir, 'package.json'));
  const deps = pj.dependencies || {};
  const opt = pj.optionalDependencies || {};
  const names = Object.keys({ ...deps, ...opt });
  if (names.length === 0) {
    log('no runtime dependencies to vendor');
    return [];
  }

  const inst = tmp('dsh-vendor-');
  writeJson(path.join(inst, 'package.json'), {
    name: '__dsh_offline_vendor__',
    version: '0.0.0',
    private: true,
    dependencies: deps,
    optionalDependencies: opt,
  });

  log('resolving runtime deps: ' + names.join(', '));
  runOk(
    'npm',
    [
      'install',
      '--omit=dev',
      '--ignore-scripts',
      '--legacy-peer-deps',
      '--no-audit',
      '--no-fund',
      '--no-package-lock',
    ],
    { cwd: inst }
  );

  const srcNm = path.join(inst, 'node_modules');
  const dstNm = path.join(pkgDir, 'node_modules');
  rmrf(dstNm);
  ensureDir(dstNm);
  fs.cpSync(srcNm, dstNm, { recursive: true, dereference: true });
  // Drop platform-specific shims and lockfile noise; these are not needed at
  // runtime and .bin shims can carry absolute paths from the build machine.
  rmrf(path.join(dstNm, '.bin'));
  rmrf(path.join(dstNm, '.package-lock.json'));
  // Source maps are dead weight for an offline install.
  walk(dstNm, (p) => {
    if (p.endsWith('.map')) {
      try {
        fs.rmSync(p);
      } catch {}
    }
  });

  const vendored = fs.readdirSync(dstNm).filter((n) => !n.startsWith('.'));
  log('vendored: ' + vendored.join(', '));
  rmrf(inst);
  return vendored;
}
