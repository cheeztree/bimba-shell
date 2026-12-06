import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { KnownHostsStore } from '../src/main/ssh/hostKeys'
import { SshConnection } from '../src/main/ssh/SshConnection'
import { RemoteFs } from '../src/main/fs/RemoteFs'
import { LocalFs, assertLocalDeletable } from '../src/main/fs/LocalFs'
import { UnsafeDeleteError } from '../src/main/fs/FileSystem'
import { localPath, remotePath } from '../src/main/fs/paths'
import { startTestServer, type TestServer } from './helpers/testServer'

let root: string
let server: TestServer
let conn: SshConnection
let rfs: RemoteFs

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'sshwb-sftp-'))
  mkdirSync(join(root, 'home', 'tester', 'progetti àè', 'sub dir'), { recursive: true })
  mkdirSync(join(root, 'var', 'www'), { recursive: true })
  writeFileSync(join(root, 'home', 'tester', 'progetti àè', 'leggimi ✓.txt'), 'ciao')
  writeFileSync(join(root, 'home', 'tester', '.bashrc'), 'x')
  writeFileSync(join(root, 'var', 'www', 'index.html'), '<html>')
  server = await startTestServer({
    sftp: {
      root,
      links: { '/home/tester/www': '/var/www', '/home/tester/rotto': '/non/esiste', '/home/tester/index-link': '/var/www/index.html' },
      bigDirs: { '/big': 50_000 }
    }
  })
  conn = await SshConnection.connect(
    { host: '127.0.0.1', port: server.port, username: 'tester', auth: { type: 'password', password: 'secret' } },
    { knownHosts: new KnownHostsStore(join(root, 'kh.json')), prompt: async () => ({ kind: 'confirm', accept: true }) }
  )
  rfs = new RemoteFs(() => conn.sftp())
})
afterAll(async () => {
  conn?.close()
  await server?.close()
  rmSync(root, { recursive: true, force: true })
})

describe('RemoteFs', () => {
  it('resolves home and lists with hidden flag and Unicode names', async () => {
    expect(await rfs.home()).toBe('/home/tester')
    const l = await rfs.list('')
    expect(l.path).toBe('/home/tester')
    const byName = Object.fromEntries(l.entries.map((e) => [e.name, e]))
    expect(byName['.bashrc'].hidden).toBe(true)
    expect(byName['progetti àè'].type).toBe('dir')
    expect(byName['.bashrc'].owner).toBe('tester')
    expect(l.entries.some((e) => e.name === '.' || e.name === '..')).toBe(false)
  })

  it('resolves symlinks: to folder, to file, broken', async () => {
    const l = await rfs.list('/home/tester')
    const byName = Object.fromEntries(l.entries.map((e) => [e.name, e]))
    expect(byName.www).toMatchObject({ type: 'link', targetType: 'dir', linkTarget: '/var/www' })
    expect(byName['index-link']).toMatchObject({ type: 'link', targetType: 'file', size: 6 })
    expect(byName.rotto).toMatchObject({ type: 'link', targetType: 'broken' })
    const through = await rfs.list('/home/tester/www')
    expect(through.entries.map((e) => e.name)).toEqual(['index.html'])
  })

  it('lists 50,000 entries quickly', async () => {
    const t = performance.now()
    const l = await rfs.list('/big')
    const ms = performance.now() - t
    expect(l.entries).toHaveLength(50_000)
    expect(ms).toBeLessThan(5000)
  })

  it('mkdir, rename (spaces/Unicode), chmod, delete recursively', async () => {
    const base = '/home/tester/progetti àè'
    await rfs.mkdir(`${base}/nuova cartella`)
    writeFileSync(join(root, 'home', 'tester', 'progetti àè', 'nuova cartella', 'f.txt'), 'x')
    mkdirSync(join(root, 'home', 'tester', 'progetti àè', 'nuova cartella', 'deep', 'deeper'), { recursive: true })
    await rfs.rename(`${base}/nuova cartella`, `${base}/rinominata ✓`)
    await rfs.chmod([`${base}/rinominata ✓`], 0o750, false)
    expect((await rfs.stat(`${base}/rinominata ✓`)).mode).toBe(0o750)
    await rfs.delete([`${base}/rinominata ✓`])
    expect(existsSync(join(root, 'home', 'tester', 'progetti àè', 'rinominata ✓'))).toBe(false)
  })

  it('rename refuses to overwrite an existing file', async () => {
    writeFileSync(join(root, 'home', 'tester', 'a.txt'), 'a')
    writeFileSync(join(root, 'home', 'tester', 'b.txt'), 'b')
    await expect(rfs.rename('/home/tester/a.txt', '/home/tester/b.txt')).rejects.toThrow()
  })

  it('deleting a symlink removes the link, never the target', async () => {
    await rfs.delete(['/home/tester/www'])
    expect(existsSync(join(root, 'var', 'www', 'index.html'))).toBe(true)
  })

  it('never deletes the root', async () => {
    for (const p of ['/', '', '.', '//', '/./', '/..']) {
      await expect(rfs.delete([p]), p).rejects.toBeInstanceOf(UnsafeDeleteError)
    }
    expect(readdirSync(root).length).toBeGreaterThan(0)
  })

  it('completes folder paths', async () => {
    expect(await rfs.complete('/home/tester/pro')).toEqual(['/home/tester/progetti àè'])
    expect(await rfs.complete('/va')).toEqual(['/var'])
  })
})

describe('LocalFs', () => {
  const lfs = new LocalFs()
  it('lists a folder, renames without overwriting, deletes recursively', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sshwb-local-'))
    mkdirSync(join(dir, 'cartella con spazi', 'dentro'), { recursive: true })
    writeFileSync(join(dir, 'file è.txt'), 'x')
    writeFileSync(join(dir, 'altro.txt'), 'y')
    const l = await lfs.list(dir)
    expect(l.entries.map((e) => e.name).sort()).toEqual(['altro.txt', 'cartella con spazi', 'file è.txt'])
    await expect(lfs.rename(join(dir, 'file è.txt'), join(dir, 'altro.txt'))).rejects.toThrow(/already exists/)
    await lfs.delete([join(dir, 'cartella con spazi')])
    expect(existsSync(join(dir, 'cartella con spazi'))).toBe(false)
    rmSync(dir, { recursive: true, force: true })
  })
  it('lists drives at the virtual root', async () => {
    const l = await lfs.list('')
    expect(l.entries.some((e) => /^[A-Z]:$/.test(e.name))).toBe(true)
  })
  it('refuses drive and share roots (pure check, never touches the disk)', () => {
    for (const p of ['C:\\', 'C:', 'c:/', '', '\\\\server\\share\\']) {
      expect(() => assertLocalDeletable([p]), p).toThrow(UnsafeDeleteError)
    }
    expect(() => assertLocalDeletable(['C:\\Users\\x\\tmp'])).not.toThrow()
  })
})

describe('path helpers', () => {
  it('detects roots', () => {
    expect(remotePath.isRoot('/')).toBe(true)
    expect(remotePath.isRoot('/home')).toBe(false)
    expect(localPath.isRoot('D:\\')).toBe(true)
    expect(localPath.isRoot('D:\\x')).toBe(false)
  })
})
