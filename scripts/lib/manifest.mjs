import path from 'node:path';
import { readJson, writeJson } from './util.mjs';

// Turn a normal plugin manifest into an offline, dependency-embedded one.
//  - `dependencies` is cleared because the packages are physically vendored
//    into node_modules: pnpm must not try to fetch anything from a registry.
//  - `optionalDependencies` / `devDependencies` / `scripts` are dropped:
//    nothing is built or fetched at install time ("免build").
//  - `peerDependencies` and `engines` are KEPT on purpose: the DSH plugin
//    manager reads them for compatibility checks, and the host provides them
//    at runtime (they are never installed into the profile).
export function rewriteManifest(pkgDir) {
  const p = path.join(pkgDir, 'package.json');
  const pj = readJson(p);
  pj.dependencies = {};
  delete pj.optionalDependencies;
  delete pj.devDependencies;
  delete pj.scripts;
  delete pj.packageManager;
  writeJson(p, pj);
  return pj;
}
