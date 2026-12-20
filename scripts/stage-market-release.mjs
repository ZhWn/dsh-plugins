/**
 * Stage the freshly built market tgz directly in the draft Release. No
 * actions-artifact round trip: the build runner uploads, later jobs only read
 * Release metadata.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tag = process.env.TAG
const repo = process.env.GITHUB_REPOSITORY
if (!tag || !repo) throw new Error('TAG and GITHUB_REPOSITORY are required')

const version = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8')).version
const source = join(ROOT, 'dist', `dsh-offline-market-${version}.tgz`)
const bytes = await readFile(source)
const sha256 = createHash('sha256').update(bytes).digest('hex')
const file = `dsh-offline-market-${version}-sha-${sha256.slice(0, 10)}.tgz`
const stage = join(ROOT, 'dist', 'stage-market')
await mkdir(stage, { recursive: true })
await writeFile(join(stage, file), bytes)
await mkdir(join(ROOT, 'dist', 'fragments'), { recursive: true })
await writeFile(join(ROOT, 'dist', 'fragments', 'market-fragment.json'), JSON.stringify({ file, sha256, size: bytes.length }))

execFileSync('gh', ['release', 'upload', tag, join(stage, file), join(ROOT, 'dist', 'fragments', 'market-fragment.json'), '--repo', repo, '--clobber'], { stdio: 'inherit' })
console.log(JSON.stringify({ staged: file, sha256, size: bytes.length }))
