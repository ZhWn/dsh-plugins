import { gzipSync } from 'node:zlib'

function octal(value, length) {
  return value.toString(8).padStart(length - 1, '0') + '\0'
}

function header(name, size, mode = 0o644, type = '0', prefix = '') {
  const raw = Buffer.alloc(512)
  const path = Buffer.from(name, 'utf8')
  if (path.length > 100) throw new Error(`tar path exceeds 100 bytes: ${name}`)
  path.copy(raw, 0, 0, 100)
  const prefixBytes = Buffer.from(prefix, 'utf8')
  if (prefixBytes.length > 155) throw new Error(`tar prefix exceeds 155 bytes: ${prefix}`)
  prefixBytes.copy(raw, 345, 0, 155)
  raw.write(octal(mode, 8), 100, 8, 'ascii')
  raw.write(octal(0, 8), 108, 8, 'ascii')
  raw.write(octal(0, 8), 116, 8, 'ascii')
  raw.write(octal(size, 12), 124, 12, 'ascii')
  raw.write(octal(0, 12), 136, 12, 'ascii')
  raw.fill(0x20, 148, 156)
  raw.write(type, 156, 1, 'ascii')
  raw.write('ustar\0', 257, 6, 'ascii')
  raw.write('00', 263, 2, 'ascii')
  let sum = 0
  for (const byte of raw) sum += byte
  raw.write(octal(sum, 7), 148, 7, 'ascii')
  raw[155] = 0x20
  return raw
}

/**
 * Whether a file's bytes are a native executable or library image, which must
 * keep its executable bit. The check reads magic numbers rather than file
 * permissions because Windows reports every file as `0o666`, so the mode a
 * build host sees is not the mode the package needs on Linux or macOS.
 * WebAssembly is portable bytecode, not a platform artifact, so it stays `0o644`.
 */
function isExecutableImage(data) {
  if (data.length < 4) return false
  // ELF (Linux, BSD), PE (Windows), and Mach-O (macOS) in both byte orders.
  if (data[0] === 0x7f && data[1] === 0x45 && data[2] === 0x4c && data[3] === 0x46) return true
  if (data[0] === 0x4d && data[1] === 0x5a) return true
  return [0xfeedface, 0xfeedfacf, 0xcafebabe, 0xcefaedfe, 0xcffaedfe].includes(data.readUInt32BE(0))
}

/**
 * Deterministic ustar.gz writer.
 * @param files - a Map or object of relative path to `string` or `Buffer`.
 *   A value may be `{ bytes, mode }` to state a mode; otherwise a native image
 *   is written `0o755` and anything else `0o644`.
 */
export function createTarGz(files) {
  const entries = [...(files instanceof Map ? files : Object.entries(files))]
    .map(([name, value]) => {
      const stated = value !== null && typeof value === 'object' && !Buffer.isBuffer(value) && Buffer.isBuffer(value.bytes)
      const bytes = stated ? value.bytes : Buffer.isBuffer(value) ? value : Buffer.from(value)
      return [name.replaceAll('\\', '/'), bytes, stated ? value.mode : isExecutableImage(bytes) ? 0o755 : 0o644]
    })
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const chunks = []
  for (const [name, data, mode] of entries) {
    if (name.startsWith('/') || name.split('/').includes('..')) throw new Error(`unsafe tar path: ${name}`)
    const encoded = Buffer.from(name, 'utf8')
    let shortName = name
    let prefix = ''
    if (encoded.length > 100) {
      let search = name.length
      while (search > 0) {
        const slash = name.lastIndexOf('/', search - 1)
        if (slash <= 0) break
        const candidate = name.slice(0, slash)
        const rest = name.slice(slash + 1)
        if (Buffer.byteLength(candidate, 'utf8') <= 155 && Buffer.byteLength(rest, 'utf8') <= 100 && rest !== '') {
          prefix = candidate; shortName = rest; break
        }
        search = slash
      }
      if (prefix === '') throw new Error(`tar path cannot be split into ustar name/prefix: ${name}`)
    }
    chunks.push(header(shortName, data.length, mode, '0', prefix), data)
    const padding = (512 - (data.length % 512)) % 512
    if (padding > 0) chunks.push(Buffer.alloc(padding))
  }
  chunks.push(Buffer.alloc(1024))
  const gz = gzipSync(Buffer.concat(chunks), { level: 9 })
  // gzip records the operating system that compressed the bytes, so the same
  // input would produce different output on Linux and Windows. Pin it to 3
  // (Unix) to keep the archive byte-identical wherever it is built.
  gz[9] = 3
  return gz
}
