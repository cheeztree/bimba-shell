import { describe, expect, it } from 'vitest'
import {
  decideConflict,
  isSameOrInside,
  numberedName,
  parseClipboardPath,
  remoteCopyCommand,
  shellQuote,
  uniqueName
} from '../src/shared/clipboard'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'

describe('parseClipboardPath', () => {
  it('Windows paths', () => {
    expect(parseClipboardPath('C:\\Users\\Mario Rossi\\Documenti')).toEqual({ kind: 'local', path: 'C:\\Users\\Mario Rossi\\Documenti' })
    expect(parseClipboardPath('c:/temp/a b')).toEqual({ kind: 'local', path: 'C:\\temp\\a b' })
    expect(parseClipboardPath('D:')).toEqual({ kind: 'local', path: 'D:\\' })
    expect(parseClipboardPath('\\\\nas\\condivisa\\foto àè')).toEqual({ kind: 'local', path: '\\\\nas\\condivisa\\foto àè' })
  })
  it('POSIX paths, quotes and whitespace', () => {
    expect(parseClipboardPath('  /var/www/app  ')).toEqual({ kind: 'remote', path: '/var/www/app' })
    expect(parseClipboardPath('"/home/tester/progetti àè/sub dir"')).toEqual({ kind: 'remote', path: '/home/tester/progetti àè/sub dir' })
    expect(parseClipboardPath("'C:\\Program Files'")).toEqual({ kind: 'local', path: 'C:\\Program Files' })
    expect(parseClipboardPath('~/src')).toEqual({ kind: 'remote', path: '~/src' })
  })
  it('URLs', () => {
    expect(parseClipboardPath('file:///C:/Users/a%20b/%C3%A0')).toEqual({ kind: 'local', path: 'C:\\Users\\a b\\à' })
    expect(parseClipboardPath('file://nas/share/x')).toEqual({ kind: 'local', path: '\\\\nas\\share\\x' })
    expect(parseClipboardPath('file:///etc/nginx')).toEqual({ kind: 'remote', path: '/etc/nginx' })
    expect(parseClipboardPath('sftp://root@example.com:2222/var/log/a%20b')).toEqual({
      kind: 'remote',
      path: '/var/log/a b',
      host: 'example.com',
      user: 'root',
      port: 2222
    })
    expect(parseClipboardPath('scp://[::1]/tmp')).toMatchObject({ kind: 'remote', path: '/tmp', host: '[::1]' })
  })
  it('rejects non-paths', () => {
    for (const t of ['', '   ', 'ciao', 'relative/dir', 'C:relative', 'https://example.com/x', '/a\n/b', 'file:///%E0%A4%A', '""']) {
      expect(parseClipboardPath(t), JSON.stringify(t)).toBeNull()
    }
  })
  it('long paths', () => {
    const long = 'C:\\' + Array.from({ length: 60 }, (_, i) => `cartella lunga ${i}`).join('\\')
    expect(long.length).toBeGreaterThan(260)
    expect(parseClipboardPath(long)).toEqual({ kind: 'local', path: long })
    const posixLong = '/' + Array.from({ length: 300 }, (_, i) => `d${i}`).join('/')
    expect(parseClipboardPath(posixLong)).toEqual({ kind: 'remote', path: posixLong })
  })
})

describe('rename on conflict', () => {
  it('numbers before the extension', () => {
    expect(numberedName('report.txt', 1)).toBe('report (1).txt')
    expect(numberedName('archivio.tar.gz', 2)).toBe('archivio (2).tar.gz')
    expect(numberedName('cartella', 1)).toBe('cartella (1)')
    expect(numberedName('.bashrc', 1)).toBe('.bashrc (1)')
    expect(numberedName('.config.json', 1)).toBe('.config (1).json')
    expect(numberedName('nome con spazi ✓.md', 3)).toBe('nome con spazi ✓ (3).md')
    expect(numberedName('v1.2 release notes', 1)).toBe('v1.2 release notes (1)')
  })
  it('finds the first free name', () => {
    expect(uniqueName('a.txt', ['b.txt'])).toBe('a.txt')
    expect(uniqueName('a.txt', ['a.txt', 'a (1).txt', 'a (2).txt'])).toBe('a (3).txt')
    expect(uniqueName('A.TXT', ['a.txt'], true)).toBe('A (1).TXT')
    expect(uniqueName('A.TXT', ['a.txt'], false)).toBe('A.TXT')
  })
})

describe('decideConflict', () => {
  const old = { mtime: Date.UTC(2024, 0, 1) }
  const recent = { mtime: Date.UTC(2025, 0, 1) }
  it('maps plain actions', () => {
    expect(decideConflict('overwrite', old, recent)).toBe('overwrite')
    expect(decideConflict('skip', recent, old)).toBe('skip')
    expect(decideConflict('rename', recent, old)).toBe('rename')
  })
  it('overwrite if newer, with second-precision tolerance', () => {
    expect(decideConflict('newer', recent, old)).toBe('overwrite')
    expect(decideConflict('newer', old, recent)).toBe('skip')
    expect(decideConflict('newer', { mtime: 10_000_999 }, { mtime: 10_000_000 })).toBe('skip')
    expect(decideConflict('newer', { mtime: 10_003_000 }, { mtime: 10_000_000 })).toBe('overwrite')
  })
})

describe('shell quoting', () => {
  it('quotes only when needed', () => {
    expect(shellQuote('/var/www/app')).toBe('/var/www/app')
    expect(shellQuote('/home/a b')).toBe("'/home/a b'")
    expect(shellQuote("/tmp/l'apostrofo")).toBe(`'/tmp/l'\\''apostrofo'`)
    expect(shellQuote('/tmp/$(rm -rf ~)`x`;|&')).toBe("'/tmp/$(rm -rf ~)`x`;|&'")
    expect(shellQuote('-rf')).toBe('-rf') // safe: commands always put "--" before paths
    expect(() => shellQuote('a\0b')).toThrow()
  })
  // If a POSIX sh is around (Git for Windows), check the quoting round-trips through a real shell.
  const sh = ['C:\\Program Files\\Git\\usr\\bin\\sh.exe', '/bin/sh'].find((p) => existsSync(p))
  it.skipIf(!sh)('round-trips through a real sh', () => {
    const nasty = ["a b", "l'apostrofo", 'àèìòù ✓ 日本', '$(echo pwned)', '`x`', 'tab\there', 'new\nline', '"dq"', '\\back', '*?[]']
    for (const s of nasty) {
      const out = execFileSync(sh!, ['-c', `printf '%s' ${shellQuote(s)}`], { encoding: 'utf8' })
      expect(out).toBe(s)
    }
  })
})

describe('remoteCopyCommand', () => {
  it('builds cp/mv with -- and quoting', () => {
    expect(remoteCopyCommand('copy', '/home/t/a b', '/srv/a b', 'new')).toBe("cp -a -- '/home/t/a b' '/srv/a b'")
    expect(remoteCopyCommand('copy', '/home/t/dir', '/srv/dir', 'merge-dir')).toBe('cp -a -- /home/t/dir/. /srv/dir')
    expect(remoteCopyCommand('move', '/home/t/x', '/srv/x', 'new')).toBe('mv -- /home/t/x /srv/x')
    expect(remoteCopyCommand('move', '/home/t/x', '/srv/x', 'overwrite-file')).toBe('mv -f -- /home/t/x /srv/x')
    expect(remoteCopyCommand('move', '/home/t/d', '/srv/d', 'merge-dir')).toBe('cp -a -- /home/t/d/. /srv/d && rm -rf -- /home/t/d')
  })
  it('refuses relative paths and the root', () => {
    expect(() => remoteCopyCommand('copy', 'rel', '/x', 'new')).toThrow()
    expect(() => remoteCopyCommand('move', '/', '/x', 'new')).toThrow()
    expect(() => remoteCopyCommand('move', '//', '/x', 'merge-dir')).toThrow()
  })
})

describe('isSameOrInside', () => {
  it('posix', () => {
    expect(isSameOrInside('/a/b', '/a/b/c', '/')).toBe(true)
    expect(isSameOrInside('/a/b', '/a/b', '/')).toBe(true)
    expect(isSameOrInside('/a/b', '/a/bc', '/')).toBe(false)
  })
  it('windows is case-insensitive', () => {
    expect(isSameOrInside('C:\\Dati', 'c:\\dati\\sub', '\\')).toBe(true)
    expect(isSameOrInside('C:\\Dati', 'C:\\Dati2', '\\')).toBe(false)
  })
})
