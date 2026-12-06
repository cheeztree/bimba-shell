// Transfer queue against an in-process SFTP server: parallel limit, pause/resume with resumed partial
// files, automatic retry after a dropped connection, cancel cleanup, reordering, connection pool.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Transform, type Writable } from 'node:stream'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { FsRef, QueueItem } from '@shared/ipc'
import { KnownHostsStore } from '../src/main/ssh/hostKeys'
import { SshConnection } from '../src/main/ssh/SshConnection'
import { RemoteFs } from '../src/main/fs/RemoteFs'
import { LocalFs } from '../src/main/fs/LocalFs'
import type { FileSystem } from '../src/main/fs/FileSystem'
import { PART_SUFFIX } from '../src/main/transfer/CopyEngine'
import { TransferQueue, type EndpointLease } from '../src/main/transfer/TransferQueue'
import { SftpPool } from '../src/main/transfer/SftpPool'
import { SessionManager } from '../src/main/SessionManager'
import { startTestServer, type TestServer } from './helpers/testServer'

let work: string
let root: string
let local: string
let server: TestServer
let kh: KnownHostsStore
let conn: SshConnection
const conns: SshConnection[] = []
const R: FsRef = { kind: 'remote', sessionId: 'S' }
const L: FsRef = { kind: 'local' }
const lfs = new LocalFs()
const MB = 1024 * 1024

const remoteDir = (p: string): string => join(root, ...p.split('/').filter(Boolean))
const connect = async (port: number, extra: Partial<Parameters<typeof SshConnection.connect>[0]> = {}): Promise<SshConnection> => {
  const c = await SshConnection.connect(
    { host: '127.0.0.1', port, username: 'tester', auth: { type: 'password', password: 'secret' }, ...extra },
    { knownHosts: kh, prompt: async () => ({ kind: 'confirm', accept: true }) }
  )
  conns.push(c)
  return c
}

/** A queue whose remote side gets a fresh SFTP channel per lease; `wrapFs` lets a test break things. */
function makeQueue(opts: { wrapFs?: (fs: FileSystem, attempt: number) => FileSystem; maxParallel?: number; autoRetry?: number } = {}) {
  const items = new Map<string, QueueItem>()
  const history: QueueItem[] = []
  let leases = 0
  const q = new TransferQueue({
    lease: async (ref): Promise<EndpointLease> => {
      if (ref.kind === 'local') return { endpoint: { fs: lfs, host: 'local' }, release: () => {} }
      const sftp = await conn.openSftp()
      leases++
      const base = new RemoteFs(async () => sftp)
      return {
        endpoint: { fs: opts.wrapFs ? opts.wrapFs(base, leases) : base, host: 'tester@srv', exec: (c) => conn.exec(c) },
        release: () => sftp.end(),
        via: 'channel'
      }
    },
    label: (ref) => (ref.kind === 'local' ? 'Questo PC' : 'tester@srv'),
    askConflict: async () => ({ action: 'overwrite', applyToAll: true }),
    emit: (i) => {
      items.set(i.id, i)
      history.push(i)
    },
    emitRemoved: (ids) => ids.forEach((id) => items.delete(id)),
    retryDelays: [50, 50, 50]
  })
  q.setLimits({ maxParallel: opts.maxParallel ?? 2, autoRetry: opts.autoRetry ?? 3 })
  return { q, items, history }
}
const until = async (cond: () => boolean, ms = 10_000): Promise<void> => {
  const t = Date.now()
  while (!cond()) {
    if (Date.now() - t > ms) throw new Error('timeout')
    await new Promise((r) => setTimeout(r, 10))
  }
}

beforeAll(async () => {
  work = mkdtempSync(join(tmpdir(), 'sshwb-queue-'))
  root = join(work, 'server')
  mkdirSync(join(root, 'home', 'tester'), { recursive: true })
  server = await startTestServer({ sftp: { root } })
  kh = new KnownHostsStore(join(work, 'kh.json'))
  conn = await connect(server.port)
})
afterAll(async () => {
  for (const c of conns) c.close()
  await server?.close()
  rmSync(work, { recursive: true, force: true })
})
beforeEach(() => {
  rmSync(join(root, 'home', 'tester'), { recursive: true, force: true })
  mkdirSync(join(root, 'home', 'tester', 'dest'), { recursive: true })
  local = join(work, 'local')
  rmSync(local, { recursive: true, force: true })
  mkdirSync(local, { recursive: true })
})

describe('TransferQueue', () => {
  it('runs at most maxParallel items at once, in order, and reports progress', async () => {
    for (let i = 0; i < 5; i++) writeFileSync(join(local, `f${i}.bin`), Buffer.alloc(3 * MB, i))
    const { q, items, history } = makeQueue({ maxParallel: 2 })
    const ids = [0, 1, 2, 3, 4].map((i) => q.add({ source: L, paths: [join(local, `f${i}.bin`)], target: R, destDir: '/home/tester/dest', move: false }).id)
    let peak = 0
    const timer = setInterval(() => (peak = Math.max(peak, [...items.values()].filter((i) => i.state === 'running').length)), 1)
    await q.whenIdle()
    clearInterval(timer)
    expect(peak).toBeLessThanOrEqual(2)
    expect(ids.map((id) => items.get(id)!.state)).toEqual(['done', 'done', 'done', 'done', 'done'])
    const starts = history.filter((h) => h.state === 'running' && h.bytesDone === 0 && h.attempt === 1).map((h) => h.id)
    expect([...new Set(starts)]).toEqual(ids) // FIFO
    const last = items.get(ids[4])!
    expect(last).toMatchObject({ direction: 'up', bytesDone: 3 * MB, bytesTotal: 3 * MB, filesDone: 1, sourceLabel: 'Questo PC', targetLabel: 'tester@srv' })
    expect(last.refresh).toEqual([{ ref: R, path: '/home/tester/dest' }])
    expect(readFileSync(remoteDir('/home/tester/dest/f4.bin'))).toEqual(Buffer.alloc(3 * MB, 4))
  })

  it('pause keeps the partial file; resume continues from where it stopped', async () => {
    const data = Buffer.alloc(40 * MB)
    for (let i = 0; i < data.length; i += 4096) data.writeUInt32LE(i, i)
    writeFileSync(join(local, 'grande.bin'), data)
    const starts: number[] = []
    const { q, items } = makeQueue({
      wrapFs: (fs) =>
        new Proxy(fs, {
          get: (t, k) => (k === 'writeStream' ? (p: string, f: 'w' | 'r+', s?: number) => (starts.push(s ?? 0), t.writeStream(p, f, s)) : Reflect.get(t, k))
        })
    })
    const { id } = q.add({ source: L, paths: [join(local, 'grande.bin')], target: R, destDir: '/home/tester/dest', move: false })
    await until(() => (items.get(id)?.bytesDone ?? 0) > 8 * MB)
    q.action(id, 'pause')
    await until(() => items.get(id)?.state === 'paused')
    const part = remoteDir('/home/tester/dest/grande.bin' + PART_SUFFIX)
    expect(existsSync(part)).toBe(true)
    const partSize = readFileSync(part).length
    expect(partSize).toBeGreaterThan(0)
    q.action(id, 'resume')
    await q.whenIdle()
    expect(items.get(id)!.state).toBe('done')
    expect(starts[0]).toBe(0)
    expect(starts[1]).toBeGreaterThan(0) // second attempt appended to the partial file
    expect(readFileSync(remoteDir('/home/tester/dest/grande.bin')).equals(data)).toBe(true)
    expect(existsSync(part)).toBe(false)
  })

  it('retries automatically after a dropped connection and resumes the partial file', async () => {
    const data = Buffer.alloc(12 * MB, 9)
    writeFileSync(join(local, 'rete.bin'), data)
    // First lease: the connection "drops" after 3 MB written.
    const { q, items, history } = makeQueue({
      wrapFs: (fs, attempt) =>
        attempt > 1
          ? fs
          : new Proxy(fs, {
              get: (t, k) =>
                k === 'writeStream'
                  ? async (p: string, f: 'w' | 'r+', s?: number): Promise<Writable> => {
                      const w = await t.writeStream(p, f, s)
                      let n = 0
                      const tap = new Transform({
                        transform(chunk, _e, cb) {
                          n += chunk.length
                          if (n > 3 * MB) return cb(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))
                          cb(null, chunk)
                        }
                      })
                      tap.pipe(w)
                      tap.on('close', () => w.end())
                      return tap
                    }
                  : Reflect.get(t, k)
            })
    })
    const { id } = q.add({ source: L, paths: [join(local, 'rete.bin')], target: R, destDir: '/home/tester/dest', move: false })
    await q.whenIdle()
    const item = items.get(id)!
    expect(item.state).toBe('done')
    expect(item.attempt).toBe(2)
    expect(history.some((h) => h.id === id && h.state === 'retrying')).toBe(true)
    expect(readFileSync(remoteDir('/home/tester/dest/rete.bin')).equals(data)).toBe(true)
  })

  it('does not retry permanent errors (missing source)', async () => {
    const { q, items } = makeQueue()
    const { id } = q.add({ source: L, paths: [join(local, 'non-esiste.txt')], target: R, destDir: '/home/tester/dest', move: false })
    await q.whenIdle()
    expect(items.get(id)).toMatchObject({ state: 'error', attempt: 1 })
    expect(items.get(id)!.error).toMatch(/Not found|ENOENT|no such file/i)
  })

  it('cancelling a paused item deletes its partial file', async () => {
    writeFileSync(join(local, 'annulla.bin'), Buffer.alloc(40 * MB, 1))
    const { q, items } = makeQueue()
    const { id } = q.add({ source: L, paths: [join(local, 'annulla.bin')], target: R, destDir: '/home/tester/dest', move: false })
    await until(() => (items.get(id)?.bytesDone ?? 0) > 4 * MB)
    q.action(id, 'pause')
    await until(() => items.get(id)?.state === 'paused')
    expect(readdirSync(remoteDir('/home/tester/dest'))).toEqual(['annulla.bin' + PART_SUFFIX])
    q.action(id, 'cancel')
    await until(() => readdirSync(remoteDir('/home/tester/dest')).length === 0)
    expect(items.get(id)!.state).toBe('cancelled')
  })

  it('waiting items can be moved up/down; pause all holds new items; clear finished', async () => {
    for (const n of ['a', 'b', 'c']) writeFileSync(join(local, `${n}.txt`), n)
    const { q, items, history } = makeQueue({ maxParallel: 1 })
    q.pauseAll(true)
    const [a, b, c] = ['a', 'b', 'c'].map((n) => q.add({ source: L, paths: [join(local, `${n}.txt`)], target: R, destDir: '/home/tester/dest', move: false }).id)
    expect([a, b, c].map((id) => items.get(id)!.state)).toEqual(['paused', 'paused', 'paused'])
    q.action(c, 'up')
    q.action(c, 'up') // c, a, b
    expect(q.list().map((i) => i.id)).toEqual([c, a, b])
    q.pauseAll(false)
    await q.whenIdle()
    const order = [...new Set(history.filter((h) => h.state === 'running').map((h) => h.id))]
    expect(order).toEqual([c, a, b])
    q.clearFinished()
    expect(q.list()).toEqual([])
    expect(items.size).toBe(0)
  })

  it('a download with cut removes the remote source after completion', async () => {
    mkdirSync(remoteDir('/home/tester/cartella àè/sub'), { recursive: true })
    writeFileSync(remoteDir('/home/tester/cartella àè/sub/x ✓.txt'), 'x')
    const { q, items } = makeQueue()
    const { id } = q.add({ source: R, paths: ['/home/tester/cartella àè'], target: L, destDir: local, move: true })
    await q.whenIdle()
    expect(items.get(id)).toMatchObject({ state: 'done', direction: 'down' })
    expect(items.get(id)!.refresh).toEqual([
      { ref: L, path: local },
      { ref: R, path: '/home/tester' }
    ])
    expect(readFileSync(join(local, 'cartella àè', 'sub', 'x ✓.txt'), 'utf8')).toBe('x')
    expect(existsSync(remoteDir('/home/tester/cartella àè'))).toBe(false)
  })
})

describe('SftpPool', () => {
  it('opens dedicated connections, reuses idle ones', async () => {
    let opened = 0
    const pool = new SftpPool(conn, async () => (opened++, connect(server.port)))
    const a = await pool.lease()
    const b = await pool.lease()
    expect([a.via, b.via]).toEqual(['connection', 'connection'])
    expect(opened).toBe(2)
    a.release()
    const c = await pool.lease()
    expect(opened).toBe(2) // reused
    c.release()
    b.release(true) // broken: closed, not reused
    expect(pool.size).toBe(1)
    pool.closeAll()
    expect(pool.size).toBe(0)
  })

  it('falls back to channels on the main connection when a silent login is impossible', async () => {
    const pool = new SftpPool(conn, async () => {
      throw new Error('Authentication cancelled by user')
    })
    const a = await pool.lease()
    const b = await pool.lease()
    expect([a.via, b.via]).toEqual(['channel', 'channel'])
    expect(pool.dedicated).toBe(false)
    pool.closeAll()
  })
})

describe('SessionManager transfer pool', () => {
  const managerFor = (answers: Record<string, string>) =>
    new SessionManager(() => {}, kh, async (req) => {
      if (req.kind === 'hostkey-new') return { kind: 'confirm', accept: true }
      if (req.kind === 'password') return { kind: 'text', value: answers.password }
      if (req.kind === 'keyboard-interactive') return { kind: 'responses', values: [answers.password, answers.otp] }
      return null
    })

  it('password typed at login is reused (in memory) to open dedicated transfer connections', async () => {
    const sm = managerFor({ password: 'secret' })
    const id = await sm.connect({ host: '127.0.0.1', port: server.port, username: 'tester', auth: { type: 'password' } })
    const lease = await sm.leaseTransfer(id)
    expect(lease.via).toBe('connection')
    lease.release()
    sm.disconnectAll()
  })

  it('2FA (keyboard-interactive with a one-time code): uses extra channels, never prompts again', async () => {
    const otpServer = await startTestServer({ kbdOnly: true, otp: '123456', sftp: { root } })
    let prompts = 0
    const sm = new SessionManager(() => {}, kh, async (req) => {
      prompts++
      if (req.kind === 'hostkey-new') return { kind: 'confirm', accept: true }
      if (req.kind === 'keyboard-interactive') return { kind: 'responses', values: ['secret', '123456'] }
      return null
    })
    const id = await sm.connect({ host: '127.0.0.1', port: otpServer.port, username: 'tester', auth: { type: 'keyboard-interactive' } })
    const before = prompts
    const lease = await sm.leaseTransfer(id)
    expect(lease.via).toBe('channel')
    expect(prompts).toBe(before)
    lease.release()
    sm.disconnectAll()
    await otpServer.close()
  })
})
