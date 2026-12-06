// Folder sync: comparison rules, scan of local + SFTP trees, execute, keep-up-to-date watcher.
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { FsRef, TransferRequest } from '../src/shared/ipc'
import { compareTrees, excludeTest, type SyncInfo, type SyncOptions, type SyncWatch } from '../src/shared/sync'
import { SyncService } from '../src/main/sync/SyncService'
import { LocalFs } from '../src/main/fs/LocalFs'
import { RemoteFs } from '../src/main/fs/RemoteFs'
import { KnownHostsStore } from '../src/main/ssh/hostKeys'
import { SshConnection } from '../src/main/ssh/SshConnection'
import { startTestServer, type TestServer } from './helpers/testServer'

const T = Date.UTC(2025, 5, 1)
const f = (size: number, mtime = T): SyncInfo => ({ isDir: false, size, mtime })
const d: SyncInfo = { isDir: true, size: 0, mtime: T }
const map = (o: Record<string, SyncInfo>): Map<string, SyncInfo> => new Map(Object.entries(o))
const kinds = (a: { rel: string; kind: string; reason: string }[]): string[] => a.map((x) => `${x.kind} ${x.rel} (${x.reason})`)

describe('compareTrees', () => {
  const local = map({ 'a.txt': f(1, T + 60_000), 'b.txt': f(5), 'same.txt': f(3, T + 1000), new: d, 'new/x.txt': f(1), 'new/sub': d, 'new/sub/y': f(1), clash: d })
  const remote = map({ 'a.txt': f(1), 'b.txt': f(9), 'same.txt': f(3), old: d, 'old/z': f(1), 'only.txt': f(2), clash: f(1) })

  it('upload by date: only newer files, new folders as a whole, nothing deleted', () => {
    expect(kinds(compareTrees(local, remote, { direction: 'upload', compare: 'mtime', deleteExtra: false }))).toEqual([
      'upload a.txt (newer)',
      'conflict clash (type)',
      'upload new (new)'
    ])
  })

  it('date and size, with mirror deletes (top-most only)', () => {
    expect(kinds(compareTrees(local, remote, { direction: 'upload', compare: 'mtime-size', deleteExtra: true }))).toEqual([
      'upload a.txt (newer)',
      'upload b.txt (different)',
      'conflict clash (type)',
      'upload new (new)',
      'delete-remote old (orphan)',
      'delete-remote only.txt (orphan)'
    ])
  })

  it('download direction mirrors the roles; a newer target is left alone', () => {
    expect(kinds(compareTrees(local, remote, { direction: 'download', compare: 'mtime', deleteExtra: false }))).toEqual([
      'conflict clash (type)',
      'download old (new)',
      'download only.txt (new)'
    ])
  })

  it('both ways: newer side wins, missing files go across, never deletes', () => {
    const r = map({ ...Object.fromEntries(remote), 'b.txt': f(9, T + 120_000) })
    expect(kinds(compareTrees(local, r, { direction: 'both', compare: 'mtime-size', deleteExtra: true }))).toEqual([
      'upload a.txt (newer)',
      'download b.txt (newer)',
      'conflict clash (type)',
      'upload new (new)',
      'download old (new)',
      'download only.txt (new)'
    ])
  })

  it('exclusions by name', () => {
    const ex = excludeTest('.git; node_modules; *.tmp; ~$*')
    expect(['.git', 'node_modules', 'a.TMP', '~$doc.docx', 'src', 'git'].map(ex)).toEqual([true, true, true, true, false, false])
    expect(excludeTest('')('x')).toBe(false)
  })
})

let work: string
let localRoot: string
let serverRoot: string
let server: TestServer
let conn: SshConnection
let svc: SyncService
let transfers: TransferRequest[]
let watches: SyncWatch[]
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function until(fn: () => boolean, ms = 5000): Promise<void> {
  const t = Date.now()
  while (!fn()) {
    if (Date.now() - t > ms) throw new Error('timeout')
    await sleep(25)
  }
}
const put = (base: string, p: string, body = 'x', mtime?: number): void => {
  mkdirSync(join(base, p, '..'), { recursive: true })
  writeFileSync(join(base, p), body)
  if (mtime) utimesSync(join(base, p), new Date(mtime), new Date(mtime))
}

beforeAll(async () => {
  work = mkdtempSync(join(tmpdir(), 'sshwb-sync-'))
  serverRoot = join(work, 'server')
  mkdirSync(join(serverRoot, 'site'), { recursive: true })
  server = await startTestServer({ sftp: { root: serverRoot } })
  conn = await SshConnection.connect(
    { host: '127.0.0.1', port: server.port, username: 'tester', auth: { type: 'password', password: 'secret' } },
    { knownHosts: new KnownHostsStore(join(work, 'kh.json')), prompt: async () => ({ kind: 'confirm', accept: true }) }
  )
})

afterAll(async () => {
  svc?.stopAll()
  conn.close()
  await server.close()
  rmSync(work, { recursive: true, force: true })
})

beforeEach(() => {
  svc?.stopAll()
  transfers = []
  watches = []
  localRoot = mkdtempSync(join(work, 'local-'))
  const remote = new RemoteFs(() => conn.sftp())
  const local = new LocalFs()
  svc = new SyncService({
    fsFor: (ref: FsRef) => (ref.kind === 'local' ? local : remote),
    transfer: (req) => transfers.push(req),
    emitWatch: (w) => watches.push(w),
    settleMs: 100
  })
})

const opts = (patch: Partial<SyncOptions> = {}): SyncOptions => ({
  localRoot,
  remoteRoot: '/site',
  direction: 'upload',
  compare: 'mtime',
  deleteExtra: false,
  exclude: '.git;*.tmp',
  hidden: false,
  ...patch
})

describe('SyncService', () => {
  it('compares a local folder with an SFTP folder and queues the copies by folder', async () => {
    put(localRoot, 'index.html', 'new', T + 3600_000)
    put(localRoot, 'css/app.css', 'c', T + 3600_000)
    put(localRoot, 'css/old.css', 'o', T)
    put(localRoot, 'img/logo.png', 'png')
    put(localRoot, '.git/HEAD', 'ref')
    put(localRoot, 'build.tmp', 'tmp')
    put(serverRoot, 'site/index.html', 'old', T)
    put(serverRoot, 'site/css/app.css', 'c', T)
    put(serverRoot, 'site/css/old.css', 'o', T)
    put(serverRoot, 'site/stale.php', 's', T)

    const actions = await svc.compare('s1', opts({ deleteExtra: true }))
    expect(kinds(actions)).toEqual(['upload css/app.css (newer)', 'upload img (new)', 'upload index.html (newer)', 'delete-remote stale.php (orphan)'])

    const res = await svc.execute('s1', opts(), actions)
    expect(res).toEqual({ transfers: 2, deleted: 1, errors: [] })
    expect(existsSync(join(serverRoot, 'site', 'stale.php'))).toBe(false)
    expect(transfers.map((t) => [t.destDir, t.paths.map((p) => p.slice(localRoot.length))])).toEqual([
      ['/site/css', ['\\css\\app.css']],
      ['/site', ['\\img', '\\index.html']]
    ])
    expect(transfers.every((t) => t.source.kind === 'local' && t.target.kind === 'remote' && !t.move)).toBe(true)
  })

  it('reports a missing folder', async () => {
    await expect(svc.compare('s1', opts({ remoteRoot: '/nope' }))).rejects.toThrow(/Cartella remota non leggibile/)
  })

  it('keeps the remote folder up to date: new files, new folders, deletions', async () => {
    rmSync(join(serverRoot, 'site'), { recursive: true, force: true })
    mkdirSync(join(serverRoot, 'site', 'gone'), { recursive: true })
    writeFileSync(join(serverRoot, 'site', 'gone', 'a.txt'), 'a')
    mkdirSync(join(localRoot, 'gone'))
    writeFileSync(join(localRoot, 'gone', 'a.txt'), 'a')
    const w = svc.startWatch('s1', { ...opts(), deleteExtra: true })
    expect(w.state).toBe('watching')
    expect(() => svc.startWatch('s1', opts())).toThrow(/già/)
    await sleep(200)

    put(localRoot, 'page.html', '<h1>')
    await until(() => transfers.length === 1)
    expect(transfers[0]).toMatchObject({ destDir: '/site', paths: [join(localRoot, 'page.html')] })

    put(localRoot, 'assets/js/app.js', 'js')
    put(localRoot, 'x.tmp', 'ignored')
    await until(() => transfers.length === 2)
    expect(transfers[1]).toMatchObject({ destDir: '/site', paths: [join(localRoot, 'assets')] })

    rmSync(join(localRoot, 'gone', 'a.txt'))
    await until(() => !existsSync(join(serverRoot, 'site', 'gone', 'a.txt')))
    await sleep(300)
    expect(transfers.length).toBe(2)
    expect(watches.at(-1)).toMatchObject({ uploads: 2, deletes: 1, lastFile: 'gone/a.txt' })

    svc.sessionClosed('s1')
    expect(watches.at(-1)).toMatchObject({ state: 'stopped', error: 'Sessione chiusa' })
    expect(svc.listWatches()).toEqual([])
  })
})
