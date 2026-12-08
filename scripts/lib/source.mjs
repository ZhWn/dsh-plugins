import fs from 'node:fs';
import path from 'node:path';
import { runOk, rmrf, log } from './util.mjs';

export function npmLatestVersion(name) {
  const r = runOk('npm', ['view', name, 'version']);
  return r.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
}

// Published timestamp (Unix seconds) of one exact npm version; falls back to now.
export function npmPublishTime(name, version) {
  try {
    const r = runOk('npm', ['view', name, 'time', '--json']);
    const t = JSON.parse(r.stdout);
    const iso = t[version];
    if (typeof iso === 'string') {
      const ms = Date.parse(iso);
      if (Number.isFinite(ms)) return Math.floor(ms / 1000);
    }
  } catch {}
  return Math.floor(Date.now() / 1000);
}

export function npmPackNpm(name, version, dest) {
  fs.mkdirSync(dest, { recursive: true });
  const spec = version ? `${name}@${version}` : name;
  const r = runOk('npm', ['pack', spec, '--pack-destination', dest]);
  const fn = r.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
  return path.join(dest, fn);
}

export function npmPackDir(dir, dest) {
  fs.mkdirSync(dest, { recursive: true });
  const r = runOk('npm', ['pack', dir, '--ignore-scripts', '--pack-destination', dest]);
  const fn = r.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
  return path.join(dest, fn);
}

export function extractTgz(tgz, dest) {
  rmrf(dest);
  fs.mkdirSync(dest, { recursive: true });
  runOk('tar', ['-xzf', tgz, '-C', dest]);
  return path.join(dest, 'package');
}

export function gitClone(repo, ref, dest) {
  rmrf(dest);
  log(`git clone ${repo}${ref ? ' @ ' + ref : ''}`);
  runOk('git', ['clone', '--depth', '1', ...(ref ? ['--branch', ref] : []), repo, dest]);
  return dest;
}

// Resolve the current commit SHA of a repo ref without cloning (change detection).
export function gitRemoteHead(repo, ref) {
  const target = ref || 'HEAD';
  const r = runOk('git', ['ls-remote', repo, target]);
  const lines = r.stdout.trim().split(/\r?\n/).filter(Boolean);
  let first = '';
  for (const l of lines) {
    const [sha, name] = l.split(/\s+/);
    if (!sha) continue;
    if (name && name.endsWith('^{}')) return sha; // peeled annotated tag
    if (!first) first = sha;
  }
  if (!first) throw new Error(`git ls-remote ${repo} ${target}: no ref matched`);
  return first;
}
