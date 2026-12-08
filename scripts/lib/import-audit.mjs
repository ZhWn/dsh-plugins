import fs from 'node:fs';
import path from 'node:path';
import { builtinModules } from 'node:module';
import { readJson } from './util.mjs';

const BUILTINS = new Set(builtinModules);

function pkgRoot(spec) {
  if (spec.startsWith('@')) return spec.split('/').slice(0, 2).join('/');
  return spec.split('/')[0];
}

function looksLikeSpec(s) {
  if (!s) return false;
  if (s.startsWith('.') || s.startsWith('/')) return true;
  if (/^node:[\w./-]+$/.test(s)) return true;
  return /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*(\/[\w.-]+)*$/i.test(s) && !/\s/.test(s);
}

function specifiers(code) {
  const out = new Set();
  const res = [
    /from\s*["']([^"'\r\n]{1,200})["']/g,
    /import\s*["']([^"'\r\n]{1,200})["']/g,
    /import\s*\(\s*["']([^"'\r\n]{1,200})["']\s*\)/g,
    /require\s*\(\s*["']([^"'\r\n]{1,200})["']\s*\)/g,
  ];
  for (const re of res) {
    let m;
    while ((m = re.exec(code))) if (looksLikeSpec(m[1])) out.add(m[1]);
  }
  return [...out];
}

function resolveRel(fromDir, spec) {
  const base = path.resolve(fromDir, spec);
  const cands = [
    base,
    base + '.js',
    base + '.mjs',
    base + '.cjs',
    path.join(base, 'index.js'),
    path.join(base, 'index.mjs'),
  ];
  for (const c of cands) {
    try {
      if (fs.statSync(c).isFile()) return c;
    } catch {}
  }
  return null;
}

// Statically walk the server entry's relative import graph and confirm every
// bare specifier is either a node builtin, a host-provided package
// (peerDependencies / @deepseek-ai/* / react), or physically present in the
// package's vendored node_modules. This is a portable, boot-free proxy for
// "the plugin can be loaded without network access".
export function auditServerImports(pkgDir) {
  const pj = readJson(path.join(pkgDir, 'package.json'));
  let entry = pj.main;
  if (!entry && pj.exports) {
    const e = pj.exports;
    entry =
      typeof e === 'string'
        ? e
        : typeof e === 'object'
          ? typeof e['.'] === 'string'
            ? e['.']
            : (e['.'] && (e['.'].import || e['.'].default))
          : undefined;
  }
  if (!entry) entry = 'lib/index.js';
  entry = path.join(pkgDir, entry);

  const peers = new Set(Object.keys(pj.peerDependencies || {}));
  const isHost = (root) =>
    peers.has(root) ||
    root.startsWith('@deepseek-ai/') ||
    root === 'react' ||
    root === 'react-dom' ||
    root.startsWith('react/') ||
    root.startsWith('react-dom/');

  const seen = new Set();
  const queue = [entry];
  const missing = new Set();
  const hostSeen = new Set();
  const vendorSeen = new Set();
  const builtinSeen = new Set();
  const scanned = [];

  while (queue.length) {
    const f = queue.shift();
    if (seen.has(f)) continue;
    seen.add(f);
    let code;
    try {
      code = fs.readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    scanned.push(f);
    for (const spec of specifiers(code)) {
      if (spec.startsWith('.') || spec.startsWith('/')) {
        const r = resolveRel(path.dirname(f), spec);
        if (r && !seen.has(r)) queue.push(r);
        continue;
      }
      const root = pkgRoot(spec);
      if (spec.startsWith('node:') || BUILTINS.has(root)) {
        builtinSeen.add(spec);
        continue;
      }
      if (isHost(root)) {
        hostSeen.add(root);
        continue;
      }
      if (fs.existsSync(path.join(pkgDir, 'node_modules', root, 'package.json'))) {
        vendorSeen.add(root);
        continue;
      }
      missing.add(root);
    }
  }

  return {
    ok: missing.size === 0,
    entry: path.relative(pkgDir, entry),
    files: scanned.length,
    builtin: [...builtinSeen].sort(),
    host: [...hostSeen].sort(),
    vendored: [...vendorSeen].sort(),
    missing: [...missing].sort(),
  };
}
