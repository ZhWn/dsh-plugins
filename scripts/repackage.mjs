import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { log, runOk, tmp, rmrf, ensureDir, readJson, writeJson } from './lib/util.mjs';
import { npmLatestVersion, npmPackNpm, npmPackDir, extractTgz, gitClone, gitRemoteHead, npmPublishTime } from './lib/source.mjs';
import { vendorProdDeps } from './lib/vendor.mjs';
import { rewriteManifest } from './lib/manifest.mjs';
import { auditServerImports } from './lib/import-audit.mjs';
import { verifyTgz } from './verify.mjs';

function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}
const nowSec = () => Math.floor(Date.now() / 1000);

// Resolve the latest upstream identity of a plugin. This is the "version check":
//  - npm: the published version (npm view <name> version)
//  - git: the current commit SHA of the configured ref (git ls-remote), so that
//    commits that do not bump package.json version are still detected.
function resolveLatest(cfg) {
  const s = cfg.source;
  if (s.type === 'npm') {
    const version = npmLatestVersion(s.name);
    return { kind: 'npm', version, sourceVersion: version, publishTimestamp: npmPublishTime(s.name, version) };
  }
  if (s.type === 'git') {
    const ref = s.ref || 'main';
    const commit = gitRemoteHead(s.repo, ref);
    return { kind: 'git', ref, commit, sourceVersion: `${ref}@${commit.slice(0, 12)}`, publishTimestamp: nowSec() };
  }
  throw new Error('unknown source type: ' + s.type);
}

// The pin lives inside plugins.json (cfg.lock). Unchanged when the upstream
// version/commit equals the locked one.
function lockMatches(cfg, latest) {
  const lk = cfg.lock;
  if (!lk) return false;
  if (latest.kind === 'npm') return lk.version === latest.version;
  return lk.commit === latest.commit;
}

function lockedArtifactPath(defaults, cfg) {
  const lk = cfg.lock;
  if (!lk || !lk.artifact || !lk.artifact.tgz) return null;
  return path.resolve(defaults.outDir || 'dist', cfg.id, lk.artifact.tgz);
}

// Build one plugin into an offline, dependency-embedded tgz. Returns metadata
// (also written to <outDir>/meta.json).
export function repackagePlugin(cfg, defaults, latest) {
  const work = tmp(`repack-${cfg.id.replace(/[^a-z0-9]/gi, '')}-`);
  log(`[${cfg.id}] workdir ${work}`);
  const src = cfg.source;
  let srcPkgDir;
  let gitCommit;
  let gitCommitDate;

  if (src.type === 'npm') {
    const tgz = npmPackNpm(src.name, latest.version, path.join(work, 'npm'));
    srcPkgDir = extractTgz(tgz, path.join(work, 'npmx'));
  } else if (src.type === 'git') {
    const repoDir = gitClone(src.repo, src.ref || 'main', path.join(work, 'repo'));
    gitCommit = runOk('git', ['-C', repoDir, 'rev-parse', 'HEAD']).stdout.trim();
    gitCommitDate = runOk('git', ['-C', repoDir, 'log', '-1', '--format=%cd', '--date=format:%Y%m%d']).stdout.trim();
    const sub = path.join(repoDir, src.subdir || '.');
    if (cfg.build && Array.isArray(cfg.build.commands)) {
      const cwd = src.buildCwd ? path.join(repoDir, src.buildCwd) : sub;
      for (const c of cfg.build.commands) {
        const [bin, ...rest] = c.split(' ');
        log(`[${cfg.id}] build: ${c}`);
        runOk(bin, rest, { cwd });
      }
    }
    const tgz = npmPackDir(sub, path.join(work, 'pk'));
    srcPkgDir = extractTgz(tgz, path.join(work, 'pkx'));
  } else {
    throw new Error('unknown source type: ' + src.type);
  }

  const srcPj = readJson(path.join(srcPkgDir, 'package.json'));
  const baseVersion = String(srcPj.version);
  // For VCS sources the upstream package.json version often stays fixed while
  // commits advance. Roll a deterministic, chronologically ordered prerelease
  // from the commit so every commit yields a distinct tgz/version:
  //   <base>-dev.<commitDate YYYYMMDD>.<shortSha>
  // (disable per plugin with source.rollVersion === false)
  let version = baseVersion;
  if (src.type === 'git' && src.rollVersion !== false && gitCommit) {
    version = `${baseVersion.split('+')[0]}-dev.${gitCommitDate}.${gitCommit.slice(0, 8)}`;
  }
  const engines = srcPj.engines && srcPj.engines.dsh ? { dsh: srcPj.engines.dsh } : {};

  const vendored = vendorProdDeps(srcPkgDir);
  const pj = rewriteManifest(srcPkgDir);
  if (pj.version !== version) {
    pj.version = version;
    writeJson(path.join(srcPkgDir, 'package.json'), pj);
  }

  writeJson(path.join(srcPkgDir, 'offline-repack.json'), {
    tool: 'dsh-offline-plugin-builder',
    repackagedAt: new Date().toISOString(),
    source: src,
    sourceVersion: baseVersion,
    version,
    vendoredDependencies: vendored,
    note: 'Third-party runtime dependencies are embedded under node_modules for offline install. package.json.dependencies is intentionally cleared; peerDependencies/engines are kept for host-provided packages and DSH compatibility checks.',
  });

  const audit = auditServerImports(srcPkgDir);
  if (!audit.ok) {
    throw new Error(`[${cfg.id}] unresolved server imports: ${audit.missing.join(', ')}`);
  }

  const outDir = path.resolve(defaults.outDir || 'dist', cfg.id);
  rmrf(outDir); // never let a tarball from an earlier attempt reach the release
  ensureDir(outDir);
  const outTgz = path.join(outDir, `${pj.name}-${version}.tgz`);
  rmrf(outTgz);
  const parent = path.dirname(srcPkgDir); // .../package
  runOk('tar', ['-czf', outTgz, '-C', parent, 'package']);
  const size = fs.statSync(outTgz).size;
  const sha256 = sha256File(outTgz);

  const meta = {
    id: cfg.id,
    name: pj.name,
    version,
    baseVersion,
    commit: gitCommit,
    ref: latest.ref,
    publishTimestamp: latest.publishTimestamp,
    engines,
    tgz: path.basename(outTgz),
    sha256,
    size,
    builtAt: new Date().toISOString(),
    vendored,
    host: audit.host,
  };
  writeJson(path.join(outDir, 'meta.json'), meta);
  log(`[${cfg.id}] wrote ${outTgz} (${(size / 1048576).toFixed(2)} MiB) sha256=${sha256.slice(0, 12)}…`);
  return { ...meta, ok: true, outTgz };
}

function parseArgs(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === '--plugin') a.plugin = argv[++i];
    else if (t === '--matrix-out') a.matrixOut = argv[++i];
    else if (t === '--force') a.force = true;
    else if (t === '--check-only') a.checkOnly = true;
    else if (t === '--no-write-config') a.noWriteConfig = true;
    else if (t === '--print-json') a.printJson = true;
    else if (t === '--trust-lock') a.trustLock = true;
    else if (t === '--failures-out') a.failuresOut = argv[++i];
    else if (t === '--tolerate-failures') a.tolerateFailures = true;
    else if (t === '--verify') a.verify = true;
  }
  return a;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const confPath = path.resolve('plugins.json');
  const conf = readJson(confPath);
  const defaults = conf.defaults || {};

  const changed = [];
  const skipped = [];
  const built = [];
  const failed = [];
  let pinsUpdated = false;

  for (const cfg of conf.plugins) {
    if (args.plugin && cfg.id !== args.plugin) continue;

    let latest;
    try {
      latest = resolveLatest(cfg);
    } catch (e) {
      failed.push({ id: cfg.id, error: 'version check failed: ' + e.message });
      console.error(`[${cfg.id}] version check failed: ${e.message}`);
      continue;
    }

    const same = lockMatches(cfg, latest);
    const artifact = lockedArtifactPath(defaults, cfg);
    const haveArtifact = artifact !== null && fs.existsSync(artifact);

    // Skip when the locked version still matches upstream and (for a real build)
    // the artifact is present; --check-only trusts the recorded pin.
    if (same && !args.force && (args.checkOnly || haveArtifact || args.trustLock)) {
      log(`[${cfg.id}] unchanged (locked ${latest.kind === 'npm' ? latest.version : latest.commit.slice(0, 12)}) — skip`);
      skipped.push(cfg.id);
      continue;
    }

    changed.push(cfg.id);
    if (args.checkOnly) {
      log(`[${cfg.id}] changed → would rebuild`);
      continue;
    }

    try {
      const r = repackagePlugin(cfg, defaults, latest);
      if (args.verify) {
        log(`[${cfg.id}] verifying offline install`);
        try {
          verifyTgz(r.outTgz);
        } catch (e) {
          // A tarball that cannot be installed offline must never be published
          // nor pinned; drop it and count the plugin as failed instead.
          rmrf(path.dirname(r.outTgz));
          throw new Error('verify failed: ' + e.message);
        }
      }
      built.push({ id: cfg.id, version: r.version, tgz: r.tgz, sha256: r.sha256 });
      // Persist the pin + artifact record directly into plugins.json.
      cfg.lock = {
        version: r.version,
        baseVersion: r.baseVersion,
        ...(latest.kind === 'git' ? { ref: latest.ref, commit: r.commit } : {}),
        name: r.name,
        publishTimestamp: r.publishTimestamp,
        engines: r.engines,
        resolvedAt: new Date().toISOString(),
        artifact: { tgz: r.tgz, sha256: r.sha256, size: r.size, builtAt: r.builtAt },
      };
      pinsUpdated = true;
    } catch (e) {
      failed.push({ id: cfg.id, error: String(e.message) });
      console.error(`[${cfg.id}] FAILED: ${e.message}`);
    }
  }

  if (args.matrixOut) {
    const mp = path.resolve(args.matrixOut);
    ensureDir(path.dirname(mp));
    // ONLY successfully built plugins are announced here: the workflow uses this
    // list to pick what lands in the new release, so a failed plugin must never
    // appear (that would publish a dangling downloadUrl for a missing tarball).
    // --check-only has no build phase, so it reports the ids that WOULD be built.
    const matrix = args.checkOnly ? changed : built.map((b) => b.id);
    fs.writeFileSync(mp, JSON.stringify(matrix));
  }

  if (args.failuresOut) {
    const fp = path.resolve(args.failuresOut);
    ensureDir(path.dirname(fp));
    fs.writeFileSync(fp, JSON.stringify(failed, null, 2) + '\n');
  }

  if (pinsUpdated && !args.checkOnly && !args.noWriteConfig) {
    writeJson(confPath, conf);
    log('updated version pins in plugins.json');
  }

  const summary = { changed, skipped, built, failed, pinsUpdated };
  if (args.printJson) console.log(JSON.stringify(summary));
  else log(`changed=${JSON.stringify(changed)} skipped=${JSON.stringify(skipped)} built=${built.length} failed=${failed.length} pinsUpdated=${pinsUpdated}`);

  if (failed.length) {
    if (args.tolerateFailures) {
      // Isolation: one broken upstream plugin must not block the other plugins'
      // pins/release. The failure is still reported (and surfaced by CI).
      log(`WARNING: ${failed.length} plugin(s) failed and were skipped: ${failed.map((f) => f.id).join(', ')}`);
    } else {
      process.exitCode = 1;
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
