import { spawnSync } from 'node:child_process';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

export const isWin = process.platform === 'win32';

// Quote a single shell token. Tokens here are package names, versions, flags
// and filesystem paths; wrap anything with whitespace / special chars.
function q(s) {
  s = String(s);
  if (/^[A-Za-z0-9_@%+=:,.\/\\~-]+$/.test(s)) return s;
  return '"' + s.replace(/"/g, '\\"') + '"';
}

// Run a command through the system shell so that `npm.cmd` / `pnpm.cmd`
// resolve on Windows while plain binaries keep working on POSIX.
export function run(cmd, args = [], opts = {}) {
  const line = [cmd, ...args].map(q).join(' ');
  return spawnSync(line, {
    shell: true,
    encoding: 'utf8',
    maxBuffer: 1024 * 1024 * 128,
    ...opts,
  });
}

export function runOk(cmd, args = [], opts = {}) {
  const r = run(cmd, args, opts);
  if (r.error) throw r.error;
  if (r.status !== 0) {
    const e = new Error(
      `\`${cmd} ${args.join(' ')}\` exited ${r.status}\n--- stdout ---\n${r.stdout || ''}\n--- stderr ---\n${r.stderr || ''}`
    );
    e.result = r;
    throw e;
  }
  return r;
}

export function log(...a) {
  console.log('•', ...a);
}

export function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
}

export function rmrf(p) {
  fs.rmSync(p, { recursive: true, force: true });
}

export function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

export function writeJson(p, o) {
  ensureDir(path.dirname(p));
  fs.writeFileSync(p, JSON.stringify(o, null, 2) + '\n');
}
