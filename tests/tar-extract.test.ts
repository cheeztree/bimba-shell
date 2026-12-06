// Extraction of `tar -cz` output (compressed folder downloads): real archives made by the system tar,
// plus hand-made entries that try to escape the destination.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { gunzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { extractTar } from '../src/main/transfer/tarExtract'
import { tarCommand } from '../src/main/transfer/compressedDownload'

const dirs: string[] = []
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'sshwb-tar-'))
  dirs.push(d)
  return d
}
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })))

/** One ustar header + data for a hand-made archive. */
function entry(name: string, data: string, type = '0'): Buffer {
  const h = Buffer.alloc(512)
  h.write(name, 0, 100, 'utf8')
  h.write('0000644\0', 100)
  h.write('0000000\0', 108)
  h.write('0000000\0', 116)
  h.write(Buffer.byteLength(data).toString(8).padStart(11, '0') + '\0', 124)
  h.write('14700000000\0', 136)
  h.write('        ', 148)
  h.write(type, 156)
  h.write('ustar\0', 257)
  h.write('00', 263)
  let sum = 0
  for (const b of h) sum += b
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148)
  const body = Buffer.alloc(Math.ceil(Buffer.byteLength(data) / 512) * 512)
  body.write(data)
  return Buffer.concat([h, body])
}
const chunks = (b: Buffer, size = 700): Readable => Readable.from(Array.from({ length: Math.ceil(b.length / size) }, (_, i) => b.subarray(i * size, (i + 1) * size)))

describe('extractTar', () => {
  it('extracts an archive made by tar (folders, nested files, a big file), dropping the top folder name', async () => {
    const src = tmp()
    mkdirSync(join(src, 'progetto', 'src', 'lib'), { recursive: true })
    writeFileSync(join(src, 'progetto', 'leggimi.txt'), 'ciao\n')
    writeFileSync(join(src, 'progetto', 'src', 'lib', 'a.js'), 'x'.repeat(5000))
    const big = Buffer.alloc(3 * 1024 * 1024, 7)
    writeFileSync(join(src, 'progetto', 'grande.bin'), big)
    const tgz = spawnSync('tar', ['-C', src, '-czf', '-', 'progetto'], { maxBuffer: 64 * 1024 * 1024 })
    expect(tgz.status).toBe(0)
    const dest = join(tmp(), 'copia')
    let bytes = 0
    const r = await extractTar(chunks(gunzipSync(tgz.stdout), 4096), dest, { strip: 1, onBytes: (n) => (bytes += n) })
    expect(r).toMatchObject({ files: 3, errors: [] })
    expect(readFileSync(join(dest, 'leggimi.txt'), 'utf8')).toBe('ciao\n')
    expect(readFileSync(join(dest, 'src', 'lib', 'a.js'), 'utf8')).toHaveLength(5000)
    expect(statSync(join(dest, 'grande.bin')).size).toBe(big.length)
    expect(bytes).toBe(5 + 5000 + big.length)
    expect(existsSync(join(dest, 'grande.bin.wbpart'))).toBe(false)
  })

  it('never writes outside the destination and reports names Windows cannot hold', async () => {
    const dest = join(tmp(), 'out')
    const tar = Buffer.concat([
      entry('top/ok.txt', 'ok'),
      entry('top/../../evil.txt', 'no'),
      entry('/etc/passwd', 'no'),
      entry('top/bad:name.txt', 'no'),
      entry('top/link', '', '2'),
      Buffer.alloc(1024)
    ])
    const r = await extractTar(chunks(tar), dest, { strip: 1 })
    expect(readFileSync(join(dest, 'ok.txt'), 'utf8')).toBe('ok')
    expect(r.files).toBe(1)
    expect(r.skipped).toBe(1) // the symlink
    expect(r.errors.map((e) => e.message)).toEqual([
      "percorso non sicuro nell'archivio",
      "percorso non sicuro nell'archivio",
      'nome non valido su Windows: "bad:name.txt"'
    ])
    expect(existsSync(join(dest, '..', 'evil.txt'))).toBe(false)
  })

  it('a damaged archive is an error, not garbage files', async () => {
    await expect(extractTar(chunks(Buffer.alloc(512, 65)), join(tmp(), 'x'))).rejects.toThrow('archivio non valido')
  })

  it('builds a quoted tar command', () => {
    expect(tarCommand("/home/me/it's here/")).toBe("tar -C /home/me -czf - -- 'it'\\''s here'")
    expect(tarCommand('/data')).toBe('tar -C / -czf - -- data')
  })
})
