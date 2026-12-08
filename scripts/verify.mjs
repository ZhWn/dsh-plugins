import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runOk, tmp, log, readJson } from './lib/util.mjs';
import { extractTgz } from './lib/source.mjs';
import { auditServerImports } from './lib/import-audit.mjs';

// Verify one offline tarball:
//  1. dependencies must be cleared in the packaged manifest
//  2. every server import must resolve (host or vendored) statically
//  3. it must install through pnpm against a DEAD registry (offline proof)
//  4. the installed copy must still pass the import audit
export function verifyTgz(tgz) {
  tgz = path.resolve(tgz);
  const work = tmp('verify-');
  const pkgDir = extractTgz(tgz, path.join(work, 'ex'));
  const pj = readJson(path.join(pkgDir, 'package.json'));
  log(`package ${pj.name}@${pj.version}`);

  const depCount = Object.keys(pj.dependencies || {}).length;
  if (depCount !== 0) throw new Error(`manifest dependencies not cleared (${depCount})`);

  const audit = auditServerImports(pkgDir);
  if (!audit.ok) throw new Error('unresolved imports in package: ' + audit.missing.join(', '));
  log(`static import audit OK (files=${audit.files}, host=[${audit.host.join(',')}], vendored=[${audit.vendored.join(',')}])`);

  const proj = path.join(work, 'proj');
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, 'pnpm-workspace.yaml'), 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n');
  fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'verify-proj', private: true }));

  log('offline pnpm add (dead registry http://127.0.0.1:9/) ...');
  runOk(
    'pnpm',
    ['add', 'file:' + tgz.replace(/\\/g, '/'), '--config.registry=http://127.0.0.1:9/', '--config.fetch-retries=0', '--config.ignore-workspace-root-check=true', '--config.auto-install-peers=false', '--config.strict-peer-dependencies=false', '--store-dir', path.join(work, 'store')],
    { cwd: proj }
  );

  const inst = path.join(proj, 'node_modules', pj.name);
  if (!fs.existsSync(inst)) throw new Error('installed package dir missing: ' + inst);
  const audit2 = auditServerImports(inst);
  if (!audit2.ok) throw new Error('installed copy unresolved imports: ' + audit2.missing.join(', '));
  log('offline install + post-install import audit OK');

  return { ok: true, name: pj.name, version: pj.version, vendored: audit.vendored, host: audit.host };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const tgz = process.argv[2];
  if (!tgz) {
    console.error('usage: node scripts/verify.mjs <path-to.tgz>');
    process.exit(2);
  }
  try {
    const r = verifyTgz(tgz);
    console.log(JSON.stringify(r, null, 2));
  } catch (e) {
    console.error('VERIFY FAILED: ' + e.message);
    process.exit(1);
  }
}
