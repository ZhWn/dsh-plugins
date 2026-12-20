/**
 * The detail JSON a packaged plugin ships: the Markdown of every README the
 * package has, keyed by language, with relative destinations made absolute so
 * images and links still resolve from a flat Release asset.
 */
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'

/** Languages a README can be published under, as the Host's language chain spells them. */
export const README_LANGUAGES = ['en', 'zh', 'ja', 'es', 'fr', 'de', 'ru', 'pt']

/** Largest Markdown text one language may carry. */
export const MAX_DETAIL_BYTES = 900_000

/** A README file name, whatever language and extension it names. */
const README_NAME = /^readme(?:[._-][^/]*)?(?:\.md|\.markdown)?$/iu

/**
 * The `https://github.com/<owner>/<repo>` page a package's `repository` names.
 * @param manifest - a parsed `package.json`.
 * @returns the page, or undefined for another host, a shorthand, or no repository.
 */
export function repositoryPage(manifest) {
  const declared = typeof manifest?.repository === 'string' ? manifest.repository : manifest?.repository?.url
  if (typeof declared !== 'string') return undefined
  const match = /(?:^git\+)?(https?:\/\/(?:www\.)?github\.com\/[\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/iu.exec(declared.trim())
  return match === null ? undefined : match[1]
}

/**
 * The language a README file name declares.
 * @param name - a file name such as `README.zh.md` or `README_ja.md`.
 * @returns the lower-case language, or undefined when the name declares none.
 */
export function declaredLanguage(name) {
  // The extension is not a language: `README.md` names none, `README.zh.md` names Chinese.
  const base = name.replace(/\.(?:md|markdown)$/iu, '')
  const match = /^readme[._-]([a-z]{2,3}(?:[._-][a-z]{2,4})?)$/iu.exec(base)
  return match === null ? undefined : match[1].split(/[._-]/u)[0].toLowerCase()
}

/**
 * The language of a README that declares none, from the script its text uses.
 * A README written mostly in Han or Kana is Chinese or Japanese, not the English
 * a bare `README.md` would otherwise be assumed to be.
 * @param markdown - the document text.
 * @returns `zh`, `ja`, or `en`.
 */
export function detectedLanguage(markdown) {
  const han = (markdown.match(/\p{scx=Han}/gu) ?? []).length
  const kana = (markdown.match(/\p{scx=Kana}/gu) ?? []).length
  const latin = (markdown.match(/\p{Script=Latin}/gu) ?? []).length
  const cjk = han + kana
  // An English README that links its Chinese translation carries a handful of
  // Han characters against thousands of Latin ones, while a translated README is
  // roughly half CJK, so a tenth separates them however short the document is.
  if (cjk === 0 || cjk / (cjk + latin) < 0.1) return 'en'
  return kana > han / 4 ? 'ja' : 'zh'
}

/**
 * Make the relative destinations of a README absolute, so images and links still
 * resolve once the text is served as a flat Release asset instead of from beside
 * the repository files.
 * @param markdown - the document text.
 * @param page - the repository page, or undefined to leave the text untouched.
 * @returns the text with relative destinations rewritten.
 */
export function absolutize(markdown, page) {
  if (page === undefined) return markdown
  const resolve = (destination, kind) => {
    const trimmed = destination.trim()
    // Absolute, protocol-relative, and fragment destinations already resolve.
    if (trimmed === '' || /^(?:[a-z][a-z\d+.-]*:|\/\/|#)/iu.test(trimmed)) return destination
    const path = trimmed.replace(/^\.\//u, '')
    // A path outside the repository has no page to point at.
    if (path.startsWith('/') || path.split('/').includes('..')) return destination
    // Images need the bytes, other links the page a reader expects.
    const base = kind === 'image' ? `${page}/raw/HEAD` : `${page}/blob/HEAD`
    return `${base}/${path.replace(/^\/+/u, '')}`
  }
  return markdown
    // Markdown destinations, matched after their `](` so a badge inside a link
    // (`[![build](badge)](target)`) contributes both of its own destinations.
    .replace(/\]\((<[^>]*>|[^)\s]+)(\s+"[^"]*")?\)/gu, (whole, destination, title, offset, source) => {
      const bracketed = destination.startsWith('<')
      const target = bracketed ? destination.slice(1, -1) : destination
      const replaced = resolve(target, kindBefore(source, offset))
      if (replaced === target) return whole
      return `](${bracketed ? `<${replaced}>` : replaced}${title ?? ''})`
    })
    // HTML images and links, which several plugin READMEs use for their banner.
    .replace(/\b(src|href)=("|')([^"']*)\2/giu, (whole, attribute, quote, destination) => {
      const replaced = resolve(destination, attribute.toLowerCase() === 'src' ? 'image' : 'link')
      return replaced === destination ? whole : `${attribute}=${quote}${replaced}${quote}`
    })
}

/**
 * Whether the Markdown destination at `offset` belongs to an image or a link.
 * @param source - the whole document.
 * @param offset - the index of the `]` that closes the label.
 * @returns `image` when the label's `[` follows a `!`, otherwise `link`.
 */
function kindBefore(source, offset) {
  let depth = 0
  for (let index = offset; index >= 0; index -= 1) {
    const char = source[index]
    if (char === ']') depth += 1
    else if (char === '[') {
      depth -= 1
      if (depth === 0) return source[index - 1] === '!' ? 'image' : 'link'
    }
  }
  return 'link'
}

/**
 * Read every README of a package, keyed by the language its name or its text declares.
 * @param dir - the package directory.
 * @returns the documents by language; a language named by a file name wins over one only detected.
 */
export async function readmes(dir) {
  const names = (await readdir(dir)).sort()
  const texts = new Map()
  for (const name of names) {
    if (!README_NAME.test(name)) continue
    const language = declaredLanguage(name)
    const markdown = (await readFile(join(dir, name), 'utf8')).replaceAll('\r\n', '\n').replaceAll('\r', '\n')
    if (markdown.trim() === '') continue
    const key = language ?? detectedLanguage(markdown)
    // A name that declares a language wins over one that is only detected.
    if (language !== undefined || !texts.has(key)) texts.set(key, markdown)
  }
  return texts
}

/**
 * The detail document of one packaged version.
 * @param dir - the package directory.
 * @param manifest - the package's parsed `package.json`.
 * @param slug - the file-name slug of the package name.
 * @returns the asset name and bytes, or null when no README carries text.
 */
export async function detailDocument(dir, manifest, slug) {
  const texts = await readmes(dir)
  const page = repositoryPage(manifest)
  const localized = {}
  for (const [language, markdown] of texts) {
    if (!README_LANGUAGES.includes(language)) continue
    localized[language] = absolutize(markdown, page).slice(0, MAX_DETAIL_BYTES)
  }
  if (Object.keys(localized).length === 0) return null
  const file = `${slug(manifest.name)}-${manifest.version}.json`
  const bytes = Buffer.from(JSON.stringify({ versions: { [manifest.version]: localized } }))
  return { file, bytes }
}
