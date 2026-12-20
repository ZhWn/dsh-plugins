import { execFileSync } from 'node:child_process'

function quoteForCmd(value) {
  if (value === '') return '""'
  // cmd.exe expands %VAR% even inside double quotes, and there is no escape on
  // a /c command line. Refuse the argument instead of passing a changed value.
  if (value.includes('%')) throw new Error(`Cannot pass an argument containing % through cmd.exe: ${value}`)
  if (/^[A-Za-z0-9_@+=:,./\\-]+$/u.test(value)) return value
  // CommandLineToArgvW, the rule the child parses its command line with: a
  // backslash run before a quote is doubled plus one escape backslash; a
  // backslash run at the end is doubled before the closing quote. A literal
  // quote is escaped, not doubled (that is the batch-file rule, not the CRT's).
  let quoted = '"'
  let backslashes = 0
  for (const char of value) {
    if (char === '\\') { backslashes += 1; continue }
    if (char === '"') { quoted += `${'\\'.repeat(backslashes * 2 + 1)}"`; backslashes = 0; continue }
    quoted += '\\'.repeat(backslashes) + char
    backslashes = 0
  }
  return `${quoted}${'\\'.repeat(backslashes * 2)}"`
}

/**
 * Run npm/pnpm shims on Windows through cmd.exe explicitly. Passing an args
 * array with `shell: true` is deprecated (DEP0190) and unsafe.
 */
export function runCommand(command, args, options = {}) {
  const { cwd, env = process.env, stdio = 'inherit' } = options
  if (process.platform === 'win32') {
    const line = [command, ...args].map(quoteForCmd).join(' ')
    // cmd.exe /s strips one outer quote pair: wrap the whole line so the first
    // quoted token ("npm") is still recognized as the command.
    return execFileSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], { cwd, env, stdio, windowsVerbatimArguments: true })
  }
  return execFileSync(command, args, { cwd, env, stdio })
}
