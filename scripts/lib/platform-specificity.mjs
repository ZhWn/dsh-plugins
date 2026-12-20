/**
 * Whether a package installs different files on different platforms, and so
 * needs one archive per platform.
 *
 * The question is a property of the package, not of the platform being built.
 * npm decides installability from a package's `os`, `cpu`, and `libc` fields
 * (`npm-install-checks`), and records them in the lockfile it writes. A
 * dependency that declares `os: ["win32"]` is installed only on Windows, so a
 * Linux build and a Windows build of the same target contain different files —
 * whichever of the two is being built right now.
 *
 * This is why the check must not be phrased as "can the platform I am building
 * install this?". On Linux that answer is "no" for a Windows-only dependency,
 * which would wrongly conclude the package is portable and publish a
 * Linux-built archive without the Windows binary Windows users need.
 *
 * A dependency that ships every platform inside one package — `tree-sitter-*`
 * publishes six `prebuilds/` directories in one tarball — declares nothing and
 * installs identically everywhere, so it stays portable.
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * Read the packages in an installed tree that npm filtered by platform.
 *
 * This reads the lockfile rather than the installed files, because the point is
 * to notice what npm *left out*: `@vscode/ripgrep` lists twelve platform
 * packages as optional dependencies and installs only one, while
 * `tree-sitter-*` publishes six platforms inside one package and installs them
 * all. Scanning the installed tree cannot tell those apart, and guessing from
 * directory names or `.node` files marks the second case wrong.
 *
 * The lockfile records `os`, `cpu`, and `libc` for every package it resolved,
 * including the optional ones npm skipped on this host, so one read answers the
 * question for every platform at once.
 * @param pkg - the package root, after `npm install` wrote its lockfile.
 * @returns one entry per platform-restricted package.
 */
export async function platformRestrictedPackages(pkg) {
  let lock
  try {
    lock = JSON.parse(await readFile(join(pkg, 'package-lock.json'), 'utf8'))
  } catch (error) {
    // A missing lockfile is not the same as "no platform restrictions". A
    // package may carry its own `.npmrc` with `package-lock=false`, which stops
    // npm writing one; treating that as "portable" would publish an `any/any`
    // archive built for one platform and hand it to every platform, silently
    // missing the binaries the others need. Refuse to guess instead.
    throw new Error(`cannot determine platform restrictions: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
  const found = []
  for (const [path, meta] of Object.entries(lock.packages ?? {})) {
    if (path === '') continue
    // A dev dependency is never installed into the archive (`--omit=dev`), yet
    // npm still resolves it into the lockfile with its platform fields. Counting
    // it would mark a package as platform-specific for a dependency it does not
    // ship at all.
    if (meta.dev === true) continue
    if (meta.os === undefined && meta.cpu === undefined && meta.libc === undefined) continue
    found.push({
      name: path.replace(/^.*node_modules\//u, ''),
      os: meta.os,
      cpu: meta.cpu,
      libc: meta.libc,
    })
  }
  return found
}

/**
 * Describe why a package needs an archive per platform.
 * @param restricted - the result of {@link platformRestrictedPackages}.
 * @returns one line per restricted dependency, empty when nothing is filtered.
 */
export function platformEvidence(restricted) {
  return restricted.map(item => {
    const axis = `${JSON.stringify(item.os ?? [])}/${JSON.stringify(item.cpu ?? [])}${item.libc === undefined ? '' : `/${JSON.stringify(item.libc)}`}`
    return `dependency restricted to ${axis}: ${item.name}`
  })
}
