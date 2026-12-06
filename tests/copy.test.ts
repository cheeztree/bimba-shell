// Ctrl+C / Ctrl+V in every direction, against real SFTP servers (in-process) and the local disk.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { KnownHostsStore } from '../src/main/ssh/hostKeys'
import { SshConnection } from '../src/main/ssh/SshConnection'
import { RemoteFs } from '../src/main/fs/RemoteFs'
import { LocalFs } from '../src/main/fs/LocalFs'
import { copyItems, CopyCancelledError, PART_SUFFIX, type ConflictQuestion, type ConflictReply, type Endpoint } from '../src/main/transfer/CopyEngine'
import { startTestServer, type TestServer } from './helpers/testServer'

let work: string
let rootA: string
let rootB: string
let local: string
let serverA: TestServer
let serverB: TestServer
const conns: SshConnection[] = []
let A: Endpoint // remote server A
let A2: Endpoint // second session to the same server A
let B: Endpoint // a different server
let L: Endpoint // this PC

const T_OLD = new Date('2020-01-02T03:04:05Z')

async function connect(server: TestServer, kh: string): Promise<SshConnection> {
  const c = await SshConnection.connect(
    { host: '127.0.0.1', port: server.port, username: 'tester', auth: { type: 'password', password: 'secret' } },
    { knownHosts: new KnownHostsStore(kh), prompt: async () => ({ kind: 'confirm', accept: true }) }
  )
  conns.push(c)
  return c
}
const remote = (c: SshConnection, host: string, withExec = true): Endpoint => ({
  fs: new RemoteFs(() => c.sftp()),
  host,
  exec: withExec ? (cmd) => c.exec(cmd) : undefined
})

/** Creates a tree under a local folder: { 'a.txt': 'content', 'dir/b.txt': 'x' } */
function tree(base: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const p = join(base, ...rel.split('/'))
    mkdirSync(join(p, '..'), { recursive: true })
    writeFileSync(p, content)
    utimesSync(p, T_OLD, T_OLD)
  }
}
const ra = (p: string): string => join(rootA, ...p.split('/').filter(Boolean))
const rb = (p: string): string => join(rootB, ...p.split('/').filter(Boolean))
const read = (p: string): string => readFileSync(p, 'utf8')
const noParts = (dir: string): boolean => !readdirSync(dir, { recursive: true }).some((f) => String(f).endsWith(PART_SUFFIX))

/** Conflict handler that answers from a script and records the questions. */
function answers(...replies: ConflictReply[]): { asked: ConflictQuestion[]; onConflict: (q: ConflictQuestion) => Promise<ConflictReply> } {
  const asked: ConflictQuestion[] = []
  return {
    asked,
    onConflict: async (q) => {
      asked.push(q)
      if (!replies.length) throw new Error(`unexpected conflict for ${q.name}`)
      return replies.shift()!
    }
  }
}
const noConflicts = { onConflict: async (q: ConflictQuestion): Promise<ConflictReply> => { throw new Error(`unexpected conflict for ${q.name}`) } }

beforeAll(async () => {
  work = mkdtempSync(join(tmpdir(), 'sshwb-copy-'))
  rootA = join(work, 'serverA')
  rootB = join(work, 'serverB')
  for (const r of [rootA, rootB]) mkdirSync(join(r, 'home', 'tester'), { recursive: true })
  serverA = await startTestServer({ sftp: { root: rootA } })
  serverB = await startTestServer({ sftp: { root: rootB } })
  const kh = join(work, 'kh.json')
  const a1 = await connect(serverA, kh)
  const a2 = await connect(serverA, kh)
  const b = await connect(serverB, kh)
  A = remote(a1, `tester@127.0.0.1:${serverA.port}`)
  A2 = remote(a2, `tester@127.0.0.1:${serverA.port}`)
  B = remote(b, `tester@127.0.0.1:${serverB.port}`)
  L = { fs: new LocalFs(), host: 'local' }
})

afterAll(async () => {
  for (const c of conns) c.close()
  await serverA?.close()
  await serverB?.close()
  rmSync(work, { recursive: true, force: true })
})

beforeEach(() => {
  for (const r of [rootA, rootB]) {
    rmSync(join(r, 'home', 'tester'), { recursive: true, force: true })
    mkdirSync(join(r, 'home', 'tester', 'dest'), { recursive: true })
  }
  local = join(work, 'local')
  rmSync(local, { recursive: true, force: true })
  mkdirSync(join(local, 'dest'), { recursive: true })
})

const SAMPLE = {
  'progetto àè/leggimi ✓.txt': 'ciao àè',
  'progetto àè/sub dir/l\'apostrofo $(x).txt': 'quoted',
  'progetto àè/sub dir/vuota/.keep': '',
  'singolo file.bin': 'B'.repeat(300_000)
}

describe('local -> remote (upload)', () => {
  it('copies files and folders recursively, keeping names, content and mtime', async () => {
    tree(local, SAMPLE)
    const r = await copyItems(
      { source: L, paths: [join(local, 'progetto àè'), join(local, 'singolo file.bin')], target: A, destDir: '/home/tester/dest', move: false },
      noConflicts
    )
    expect(r).toMatchObject({ copied: 2, skipped: 0, errors: [] })
    expect(r.targets.sort()).toEqual(['/home/tester/dest/progetto àè', '/home/tester/dest/singolo file.bin'])
    expect(read(ra('/home/tester/dest/progetto àè/sub dir/l\'apostrofo $(x).txt'))).toBe('quoted')
    expect(read(ra('/home/tester/dest/singolo file.bin'))).toHaveLength(300_000)
    expect(existsSync(ra('/home/tester/dest/progetto àè/sub dir/vuota/.keep'))).toBe(true)
    expect(statSync(ra('/home/tester/dest/progetto àè/leggimi ✓.txt')).mtimeMs).toBe(T_OLD.getTime())
    expect(noParts(rootA)).toBe(true)
    expect(existsSync(join(local, 'progetto àè'))).toBe(true) // copy keeps the source
  })

  it('without a temporary name writes straight to the final name (overwrite included)', async () => {
    tree(local, SAMPLE)
    writeFileSync(ra('/home/tester/dest/singolo file.bin'), 'vecchio')
    const renamed: string[] = []
    const fs = A.fs
    const spy: Endpoint = { ...A, fs: Object.assign(Object.create(Object.getPrototypeOf(fs)), fs, { rename: async (a: string, b: string) => { renamed.push(a); return fs.rename(a, b) } }) }
    const r = await copyItems(
      { source: L, paths: [join(local, 'singolo file.bin')], target: spy, destDir: '/home/tester/dest', move: false },
      { ...answers({ action: 'overwrite', applyToAll: false }), tempName: false }
    )
    expect(r).toMatchObject({ copied: 1, errors: [] })
    expect(renamed).toEqual([])
    expect(read(ra('/home/tester/dest/singolo file.bin'))).toHaveLength(300_000)
    expect(statSync(ra('/home/tester/dest/singolo file.bin')).mtimeMs).toBe(T_OLD.getTime())
    expect(noParts(rootA)).toBe(true)
  })

  it('reports progress with the total size computed first', async () => {
    tree(local, SAMPLE)
    const seen: { bytesDone: number; bytesTotal: number; filesTotal: number }[] = []
    await copyItems(
      { source: L, paths: [join(local, 'progetto àè'), join(local, 'singolo file.bin')], target: A, destDir: '/home/tester/dest', move: false },
      { ...noConflicts, onProgress: (p) => seen.push(p) }
    )
    expect(seen[0]).toMatchObject({ bytesDone: 0, filesTotal: 4 })
    expect(seen[0].bytesTotal).toBe(Buffer.byteLength('ciao àè') + Buffer.byteLength('quoted') + 300_000)
    expect(seen.at(-1)!.bytesDone).toBe(seen[0].bytesTotal)
  })

  it('cut (move) deletes the local source only after a full copy', async () => {
    tree(local, SAMPLE)
    const r = await copyItems({ source: L, paths: [join(local, 'progetto àè')], target: A, destDir: '/home/tester/dest', move: true }, noConflicts)
    expect(r.errors).toEqual([])
    expect(existsSync(join(local, 'progetto àè'))).toBe(false)
    expect(read(ra('/home/tester/dest/progetto àè/leggimi ✓.txt'))).toBe('ciao àè')
  })
})

describe('remote -> local (download)', () => {
  it('copies a folder tree to the local disk', async () => {
    tree(ra('/home/tester'), SAMPLE)
    const r = await copyItems({ source: A, paths: ['/home/tester/progetto àè'], target: L, destDir: join(local, 'dest'), move: false }, noConflicts)
    expect(r).toMatchObject({ copied: 1, errors: [] })
    expect(read(join(local, 'dest', 'progetto àè', 'sub dir', "l'apostrofo $(x).txt"))).toBe('quoted')
    expect(statSync(join(local, 'dest', 'progetto àè', 'leggimi ✓.txt')).mtimeMs).toBe(T_OLD.getTime())
    expect(noParts(local)).toBe(true)
  })

  it('handles destination paths longer than 260 characters', async () => {
    tree(ra('/home/tester'), { 'f ✓.txt': 'lungo' })
    let deep = join(local, 'dest')
    for (let i = 0; deep.length < 300; i++) deep = join(deep, `cartella con nome lungo ${i}`)
    mkdirSync(deep, { recursive: true })
    const r = await copyItems({ source: A, paths: ['/home/tester/f ✓.txt'], target: L, destDir: deep, move: false }, noConflicts)
    expect(r.errors).toEqual([])
    expect(read(join(deep, 'f ✓.txt'))).toBe('lungo')
  })
})

describe('remote -> remote', () => {
  it('same server: copy runs cp -a on the server', async () => {
    tree(ra('/home/tester'), SAMPLE)
    const calls: string[] = []
    const spy: Endpoint = { ...A, exec: (c) => (calls.push(c), A.exec!(c)) }
    const r = await copyItems({ source: spy, paths: ['/home/tester/progetto àè'], target: A2, destDir: '/home/tester/dest', move: false }, noConflicts)
    expect(r).toMatchObject({ copied: 1, errors: [] })
    expect(calls).toEqual(["cp -a -- '/home/tester/progetto àè' '/home/tester/dest/progetto àè'"])
    expect(read(ra("/home/tester/dest/progetto àè/sub dir/l'apostrofo $(x).txt"))).toBe('quoted')
    expect(existsSync(ra('/home/tester/progetto àè'))).toBe(true)
  })

  it('same server: cut runs mv', async () => {
    tree(ra('/home/tester'), SAMPLE)
    const calls: string[] = []
    const spy: Endpoint = { ...A, exec: (c) => (calls.push(c), A.exec!(c)) }
    const r = await copyItems({ source: spy, paths: ['/home/tester/singolo file.bin'], target: A, destDir: '/home/tester/dest', move: true }, noConflicts)
    expect(r.errors).toEqual([])
    expect(calls).toEqual(["mv -- '/home/tester/singolo file.bin' '/home/tester/dest/singolo file.bin'"])
    expect(existsSync(ra('/home/tester/singolo file.bin'))).toBe(false)
    expect(existsSync(ra('/home/tester/dest/singolo file.bin'))).toBe(true)
  })

  it('same server without a shell (SFTP-only): falls back to streaming', async () => {
    tree(ra('/home/tester'), SAMPLE)
    const sftpOnly: Endpoint = { ...A, exec: async () => ({ stdout: '', stderr: 'This service allows sftp connections only.', code: 127 }) }
    const r = await copyItems({ source: sftpOnly, paths: ['/home/tester/progetto àè'], target: A, destDir: '/home/tester/dest', move: false }, noConflicts)
    expect(r.errors).toEqual([])
    expect(read(ra('/home/tester/dest/progetto àè/leggimi ✓.txt'))).toBe('ciao àè')
  })

  it('different servers: streams directly server to server', async () => {
    tree(ra('/home/tester'), SAMPLE)
    const r = await copyItems(
      { source: A, paths: ['/home/tester/progetto àè', '/home/tester/singolo file.bin'], target: B, destDir: '/home/tester/dest', move: true },
      noConflicts
    )
    expect(r).toMatchObject({ copied: 2, errors: [] })
    expect(read(rb('/home/tester/dest/progetto àè/sub dir/l\'apostrofo $(x).txt'))).toBe('quoted')
    expect(read(rb('/home/tester/dest/singolo file.bin'))).toHaveLength(300_000)
    expect(existsSync(ra('/home/tester/progetto àè'))).toBe(false) // cut: source removed
    expect(noParts(rootB)).toBe(true)
  })
})

describe('local -> local', () => {
  it('copy and move between folders', async () => {
    tree(local, SAMPLE)
    await copyItems({ source: L, paths: [join(local, 'progetto àè')], target: L, destDir: join(local, 'dest'), move: false }, noConflicts)
    expect(read(join(local, 'dest', 'progetto àè', 'leggimi ✓.txt'))).toBe('ciao àè')
    await copyItems({ source: L, paths: [join(local, 'singolo file.bin')], target: L, destDir: join(local, 'dest'), move: true }, noConflicts)
    expect(existsSync(join(local, 'singolo file.bin'))).toBe(false)
    expect(existsSync(join(local, 'dest', 'singolo file.bin'))).toBe(true)
  })

  it('Ctrl+C, Ctrl+V in the same folder makes a numbered copy; cut+paste there does nothing', async () => {
    tree(local, { 'a.txt': '1' })
    const r = await copyItems({ source: L, paths: [join(local, 'a.txt')], target: L, destDir: local, move: false }, noConflicts)
    expect(r.targets).toEqual([join(local, 'a (1).txt')])
    expect(read(join(local, 'a (1).txt'))).toBe('1')
    const m = await copyItems({ source: L, paths: [join(local, 'a.txt')], target: L, destDir: local, move: true }, noConflicts)
    expect(m).toMatchObject({ copied: 0, skipped: 1 })
    expect(existsSync(join(local, 'a.txt'))).toBe(true)
  })

  it('refuses to copy a folder into itself', async () => {
    tree(local, SAMPLE)
    await expect(
      copyItems({ source: L, paths: [join(local, 'progetto àè')], target: L, destDir: join(local, 'progetto àè', 'sub dir'), move: false }, noConflicts)
    ).rejects.toThrow(/dentro se stessa/)
  })
})

describe('conflicts', () => {
  const setup = (): void => {
    tree(local, { 'src/uno.txt': 'nuovo 1', 'src/due.txt': 'nuovo 2', 'src/tre.txt': 'nuovo 3' })
    tree(ra('/home/tester'), { 'dest/uno.txt': 'vecchio 1', 'dest/due.txt': 'vecchio 2', 'dest/tre.txt': 'vecchio 3' })
  }
  const paths = (): string[] => ['uno.txt', 'due.txt', 'tre.txt'].map((n) => join(local, 'src', n))

  it('asks per file: overwrite, skip, rename', async () => {
    setup()
    const a = answers({ action: 'overwrite', applyToAll: false }, { action: 'skip', applyToAll: false }, { action: 'rename', applyToAll: false })
    const r = await copyItems({ source: L, paths: paths(), target: A, destDir: '/home/tester/dest', move: false }, a)
    expect(a.asked.map((q) => q.name)).toEqual(['uno.txt', 'due.txt', 'tre.txt'])
    expect(a.asked[0].target).toMatchObject({ size: 'vecchio 1'.length, dir: false })
    expect(read(ra('/home/tester/dest/uno.txt'))).toBe('nuovo 1')
    expect(read(ra('/home/tester/dest/due.txt'))).toBe('vecchio 2')
    expect(read(ra('/home/tester/dest/tre.txt'))).toBe('vecchio 3')
    expect(read(ra('/home/tester/dest/tre (1).txt'))).toBe('nuovo 3')
    expect(r).toMatchObject({ copied: 2, skipped: 1 })
  })

  it('"apply to all" asks only once', async () => {
    setup()
    const a = answers({ action: 'overwrite', applyToAll: true })
    await copyItems({ source: L, paths: paths(), target: A, destDir: '/home/tester/dest', move: false }, a)
    expect(a.asked).toHaveLength(1)
    for (const n of ['uno', 'due', 'tre']) expect(read(ra(`/home/tester/dest/${n}.txt`))).toMatch(/^nuovo/)
  })

  it('overwrite if newer compares modification times', async () => {
    setup()
    const newer = new Date('2030-01-01T00:00:00Z')
    utimesSync(join(local, 'src', 'uno.txt'), newer, newer) // newer than destination -> overwritten
    const a = answers({ action: 'newer', applyToAll: true })
    await copyItems({ source: L, paths: paths(), target: A, destDir: '/home/tester/dest', move: false }, a)
    expect(read(ra('/home/tester/dest/uno.txt'))).toBe('nuovo 1')
    // the others are older than what's on the server (written just now): kept
    expect(read(ra('/home/tester/dest/due.txt'))).toBe('vecchio 2')
  })

  it('conflicts inside a merged folder are asked per file', async () => {
    tree(local, { 'p/a.txt': 'new a', 'p/sub/b.txt': 'new b', 'p/c.txt': 'new c' })
    tree(ra('/home/tester'), { 'dest/p/a.txt': 'old a', 'dest/p/sub/b.txt': 'old b' })
    const a = answers({ action: 'skip', applyToAll: false }, { action: 'overwrite', applyToAll: false })
    await copyItems({ source: L, paths: [join(local, 'p')], target: A, destDir: '/home/tester/dest', move: false }, a)
    expect(a.asked.map((q) => q.name).sort()).toEqual(['a.txt', 'b.txt'])
    expect(read(ra('/home/tester/dest/p/c.txt'))).toBe('new c')
  })

  it('cut with a skipped file keeps the source folder', async () => {
    tree(local, { 'p/a.txt': 'new a', 'p/c.txt': 'new c' })
    tree(ra('/home/tester'), { 'dest/p/a.txt': 'old a' })
    await copyItems({ source: L, paths: [join(local, 'p')], target: A, destDir: '/home/tester/dest', move: true }, answers({ action: 'skip', applyToAll: false }))
    expect(existsSync(join(local, 'p', 'a.txt'))).toBe(true)
    expect(read(ra('/home/tester/dest/p/c.txt'))).toBe('new c')
  })

  it('cancelling the conflict dialog stops the operation', async () => {
    setup()
    await expect(copyItems({ source: L, paths: paths(), target: A, destDir: '/home/tester/dest', move: false }, answers(null))).rejects.toBeInstanceOf(
      CopyCancelledError
    )
  })
})

describe('cancel', () => {
  it('aborting mid-file leaves no partial file behind', async () => {
    writeFileSync(join(local, 'grande.bin'), Buffer.alloc(40 * 1024 * 1024, 7))
    const ac = new AbortController()
    const p = copyItems(
      { source: L, paths: [join(local, 'grande.bin')], target: A, destDir: '/home/tester/dest', move: false },
      { ...noConflicts, signal: ac.signal, onProgress: (pr) => pr.bytesDone > 1024 * 1024 && ac.abort() }
    )
    await expect(p).rejects.toBeInstanceOf(CopyCancelledError)
    await new Promise((r) => setTimeout(r, 200))
    expect(readdirSync(ra('/home/tester/dest'))).toEqual([])
  })
})
