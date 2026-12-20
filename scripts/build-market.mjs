/** Build the forked official market: official Host service + official Web UI. */
import { createHash } from 'node:crypto'
import { copyFile, cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { transform } from 'lightningcss'
import { runCommand } from './lib/run-command.mjs'
import { createTarGz } from './lib/tar.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const NAME = 'dsh-offline-market'
const VERSION = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8')).version
const SOURCE = process.env.MARKET_SOURCE_URL || `https://github.com/${process.env.GITHUB_REPOSITORY || 'ZhWn/dsh-plugins'}/releases/latest/download/market-index.json`
const out = join(ROOT, 'dist', 'market')
await rm(out, { recursive: true, force: true })
await mkdir(join(out, 'lib'), { recursive: true })

// Fork-owned fixed source is compiled into the obtained official Host source.
const releaseSource = join(ROOT, 'packages/plugin-market/src/release-source.ts')
/**
 * Replace the default source only in the bundle: rewriting the checked-in file
 * would corrupt it when a build is killed or two builds run at once.
 */
const fixedSource = {
  name: 'fixed-release-source',
  setup(b) {
    // esbuild matches this filter with Go's regexp, which has no `u` flag.
    b.onLoad({ filter: /[\\/]release-source\.ts$/ }, async (args) => {
      if (resolve(args.path) !== releaseSource) return undefined
      const text = await readFile(args.path, 'utf8')
      return {
        contents: text.replace(/export const DEFAULT_RELEASE_SOURCE = '[^']+'/u, () => `export const DEFAULT_RELEASE_SOURCE = ${JSON.stringify(SOURCE)}`),
        loader: 'ts',
      }
    })
  },
}
await build({
  entryPoints: [join(ROOT, 'packages/plugin-market/src/index.ts')],
  outfile: join(out, 'index.js'), bundle: true, format: 'esm', platform: 'node', target: 'node22',
  external: ['@deepseek-ai/*', 'semver', 'zod', 'execa', 'hosted-git-info', 'minisearch'], logLevel: 'error',
  plugins: [fixedSource],
})
await cp(join(ROOT, 'vendor/official-worker.cjs'), join(out, 'worker.cjs'))

function cssModules() {
  const stylesheets = []
  const plugin = {
    name: 'official-css-modules',
    setup(b) {
      b.onResolve({ filter: /\.module\.css$/ }, args => ({ path: relative(ROOT, resolve(args.resolveDir, args.path)).replaceAll('\\', '/'), namespace: 'css-module' }))
      b.onLoad({ filter: /.*/, namespace: 'css-module' }, async args => {
        const file = resolve(ROOT, args.path)
        const result = transform({ filename: file, code: await readFile(file), cssModules: { pattern: 'rm_[hash]_[local]' }, minify: false })
        const classes = {}
        for (const [local, value] of Object.entries(result.exports ?? {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) classes[local] = value.name
        stylesheets.push({ file: args.path, css: result.code.toString() })
        return { contents: `export default ${JSON.stringify(classes)};`, loader: 'js' }
      })
    },
  }
  return { plugin, stylesheets }
}

const css = cssModules()
let remoteText = await readFile(join(ROOT, 'vendor/official-typert/typert.remote-client.js'), 'utf8')
remoteText = remoteText.replaceAll('@deepseek-ai/dsh-plugin-market', NAME).replaceAll('pluginMarket', 'offlineMarket')
  .replaceAll('plugin-market/', 'offline-market/').replaceAll('/api/plugin-market/', '/api/offline-market/')
  .replaceAll('packages/boot/offline-market/src/index.ts', 'packages/plugin-market/src/index.ts')
await writeFile(join(ROOT, 'packages/ui-plugin-market/src/client/offline-remote.generated.js'), remoteText)
const client = await build({
  entryPoints: [join(ROOT, 'packages/ui-plugin-market/src/client/index.ts')],
  bundle: true, write: false, format: 'cjs', platform: 'browser', target: 'es2022', jsx: 'automatic',
  plugins: [css.plugin, {
    name: 'bundled-typert-remote-info',
    setup(b) { b.onResolve({ filter: /^@deepseek-ai\/dsh-typert-protocol\/remote-info$/ }, () => ({ path: join(ROOT, 'vendor/typert-remote-info.ts') })) },
  }], logLevel: 'error',
  external: ['react', 'react-dom', 'react/jsx-runtime', '@deepseek-ai/dsh-client-ui-primitives/client', '@deepseek-ai/dsh-client-store'],
})
await rm(join(ROOT, 'packages/ui-plugin-market/src/client/offline-remote.generated.js'), { force: true })
const sheets = css.stylesheets.map(s => `${JSON.stringify(s.file)}: { text: () => ${JSON.stringify(s.css)} }`).join(',')
await writeFile(join(out, 'client.js'), `window.__ModuleLoader__.load({\n  id: ${JSON.stringify(NAME)},\n  factory: (require) => {\n    var module = { exports: {} }; var exports = module.exports;\n${client.outputFiles[0].text}\n    return module.exports;\n  },\n  meta: () => ({ stylesheets: {${sheets}} }),\n});\n`)

for (const file of ['typert.host.js', 'typert.remote-client.js']) {
  let text = await readFile(join(ROOT, 'vendor/official-typert', file), 'utf8')
  text = text.replaceAll('@deepseek-ai/dsh-plugin-market', NAME).replaceAll('pluginMarket', 'offlineMarket')
    .replaceAll('plugin-market/', 'offline-market/').replaceAll('/api/plugin-market/', '/api/offline-market/')
    .replaceAll('packages/boot/offline-market/src/index.ts', 'packages/plugin-market/src/index.ts')
  await writeFile(join(out, 'lib', file), text)
}

for (const dir of ['locale']) await cp(join(ROOT, 'market', dir), join(out, dir), { recursive: true })
for (const file of ['cordis.patch.yml', 'icon.svg']) await cp(join(ROOT, 'market', file), join(out, file))
await cp(join(ROOT, 'LICENSE'), join(out, 'LICENSE'))
await cp(join(ROOT, 'README.md'), join(out, 'README.md'))

const hostManifest = JSON.parse(await readFile(join(ROOT, 'packages/plugin-market/package.json'), 'utf8'))
const uiManifest = JSON.parse(await readFile(join(ROOT, 'packages/ui-plugin-market/package.json'), 'utf8'))
const deps = Object.fromEntries(Object.entries(hostManifest.dependencies).filter(([key]) => !key.startsWith('@deepseek-ai/')))
// Host-shipped packages are peers, not dependencies: DSH's runtime resolution
// hands a bundle the installation's copy for every peer its manifest declares
// (docs/user/develop/basic/publish.zh.md). Never copy @deepseek-ai/* into the
// tgz; only third-party dependencies belong there.
const peers = {}
for (const [key, value] of Object.entries({ ...hostManifest.dependencies, ...hostManifest.peerDependencies })) {
  if (!key.startsWith('@deepseek-ai/')) continue
  // A caret-free range must cover the copy the supported DSH releases ship:
  // 0.3.0-rc.2 installs schemastery 3.20.0, cordis 4.2.0 and loader 1.2.0, so
  // a `~x.y.1` floor would declare the installation's own peer unsatisfied.
  peers[key] = value.startsWith('workspace:')
    ? (key === '@deepseek-ai/schemastery' ? '~3.20.0'
      : key === '@deepseek-ai/cordis' ? '~4.2.0'
      : key === '@deepseek-ai/cordis-plugin-loader' ? '~1.2.0'
      : '>=0.3.0-rc.1 <0.4.0')
    : value
}
const manifest = {
  name: NAME, version: VERSION, description: 'Forked official DSH plugin market with a fixed GitHub Release channel.',
  license: 'MIT', type: 'module', main: './index.js', icon: './icon.svg',
  exports: {
    '.': './index.js', './client': './client.js', './typert': './lib/typert.host.js', './remote': './lib/typert.remote-client.js',
    './cordis.patch.yml': './cordis.patch.yml', './package.json': './package.json', './locale/*.json': './locale/*.json', './icon': './icon.svg',
  },
  files: ['index.js', 'client.js', 'lib', 'cordis.patch.yml', 'locale', 'icon.svg', 'README.md', 'LICENSE'],
  engines: { dsh: '>=0.3.0-rc.1 <0.4.0' }, dependencies: deps,
  peerDependencies: peers, peerDependenciesMeta: hostManifest.peerDependenciesMeta,
  dsh: { bundle: { patch: './cordis.patch.yml' }, client: uiManifest.dsh.client },
}
await writeFile(join(out, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
if (process.argv.includes('--pack')) {
  const installManifest = { ...manifest, dependencies: deps }
  delete installManifest.peerDependencies
  delete installManifest.peerDependenciesMeta
  await writeFile(join(out, 'package.json'), JSON.stringify(installManifest, null, 2) + '\n')
  // The checked-in lock pins the closure: without it any transitive patch bump
  // would change the tgz digest and defeat the unchanged-market reuse. Peers
  // are absent from the install-time manifest: npm 7+ would fetch them from
  // the registry, while DSH's runtime resolution supplies the installation's
  // copies for the peerDependencies declared in the packed manifest.
  let locked = true
  await copyFile(join(ROOT, 'scripts', 'market-package-lock.json'), join(out, 'package-lock.json')).catch(() => { locked = false })
  runCommand('npm', locked
    ? ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund']
    : ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: out, stdio: 'inherit' })
  // npm also installs the build machine's native prebuild optional package of
  // node-addon-require-builtin (win32-x64-msvc here). That .node file makes an
  // os:any archive unusable on another platform, and the fork never calls the
  // internal-module loader that needs it. Drop such prebuilds and fail on any
  // other native addon left in the closure.
  const modulesDir = join(out, 'node_modules')
  if ((await readdir(modulesDir)).includes('@deepseek-ai')) throw new Error('@deepseek-ai/* must be peer dependencies; the tgz must not contain host packages')
  for (const entry of await readdir(modulesDir, { withFileTypes: true })) {
    if (entry.name.startsWith('node-addon-require-builtin-')) await rm(join(modulesDir, entry.name), { recursive: true, force: true })
  }
  const nativeAddons = []
  async function findNative(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) await findNative(path)
      else if (entry.name.endsWith('.node')) nativeAddons.push(relative(out, path).replaceAll('\\', '/'))
    }
  }
  await findNative(modulesDir)
  if (nativeAddons.length > 0) throw new Error(`native addon in os:any market bundle: ${nativeAddons.join(', ')}`)
  // The verified third-party closure is inside this archive. Declared
  // dependencies would make pnpm consult a registry again, so they are removed
  // only after the complete production closure has been installed above.
  // peerDependencies stay: DSH's runtime resolution reads them to supply the
  // installation's package instances.
  const packed = { ...manifest }
  delete packed.dependencies
  await writeFile(join(out, 'package.json'), JSON.stringify(packed, null, 2) + '\n')
  const files = new Map()
  async function walk(dir) {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (e.name === '.bin' || e.name === '.package-lock.json') continue
      const p = join(dir, e.name)
      if (e.isSymbolicLink()) continue
      if (e.isDirectory()) await walk(p)
      else if (e.isFile()) files.set(`package/${relative(out, p).replaceAll('\\', '/')}`, await readFile(p))
    }
  }
  await walk(out)
  const tgz = createTarGz(files)
  const file = join(ROOT, 'dist', `${NAME}-${VERSION}.tgz`)
  await writeFile(file, tgz)
  console.log(JSON.stringify({ file, bytes: tgz.length, sha256: createHash('sha256').update(tgz).digest('hex'), source: SOURCE }))
} else console.log('built', out)
