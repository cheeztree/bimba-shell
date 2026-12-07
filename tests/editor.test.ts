// External editor: download, upload at every save, conflicts with changes made on the server.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { EditedFile } from '../src/shared/ipc'
import { KnownHostsStore } from '../src/main/ssh/hostKeys'
import { SshConnection } from '../src/main/ssh/SshConnection'
import { RemoteFs } from '../src/main/fs/RemoteFs'
import { EditorService, safeLocalName } from '../src/main/editor/EditorService'
import { startTestServer, type TestServer } from './helpers/testServer'

let work: string
let root: string
let server: TestServer
let conn: SshConnection
let svc: EditorService
let launched: string[]
let asked: number
let answer: boolean
let updates: EditedFile[]

const remote = (p: string): string => join(root, ...p.split('/').filter(Boolean))
const T_OLD = new Date('2020-01-02T03:04:05Z')
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function until(fn: () => boolean, ms = 5000): Promise<void> {
  const t = Date.now()
  while (!fn()) {
    if (Date.now() - t > ms) throw new Error('timeout')
    await sleep(25)
  }
}
const current = (id: string): EditedFile => svc.list().find((f) => f.id === id)!

beforeAll(async () => {
  work = mkdtempSync(join(tmpdir(), 'sshwb-edit-'))
  root = join(work, 'server')
  mkdirSync(join(root, 'home', 'tester'), { recursive: true })
  server = await startTestServer({ sftp: { root } })
  conn = await SshConnection.connect(
    { host: '127.0.0.1', port: server.port, username: 'tester', auth: { type: 'password', password: 'secret' } },
    { knownHosts: new KnownHostsStore(join(work, 'kh.json')), prompt: async () => ({ kind: 'confirm', accept: true }) }
  )
})

afterAll(async () => {
  svc?.dispose()
  conn.close()
  await server.close()
  rmSync(work, { recursive: true, force: true })
})

beforeEach(() => {
  svc?.dispose()
  launched = []
  asked = 0
  answer = true
  updates = []
  svc = new EditorService({
    remoteFs: () => new RemoteFs(() => conn.sftp()),
    hostLabel: () => 'tester@127.0.0.1:' + server.port,
    launch: async (p) => void launched.push(p),
    confirmOverwrite: async () => {
      asked++
      return answer
    },
    emit: (f) => updates.push(f),
    emitRemoved: () => undefined,
    cacheDir: join(work, 'cache'),
    settleMs: 50,
    pollMs: 100
  })
})

describe('EditorService', () => {
  it('downloads the file, opens the editor and uploads every save in place', async () => {
    writeFileSync(remote('/home/tester/app.conf'), 'port=80\n')
    utimesSync(remote('/home/tester/app.conf'), T_OLD, T_OLD)
    const ino = statSync(remote('/home/tester/app.conf')).ino
    const f = await svc.open('s1', '/home/tester/app.conf')
    expect(launched).toEqual([f.localPath])
    expect(readFileSync(f.localPath, 'utf8')).toBe('port=80\n')
    expect(f.state).toBe('watching')

    writeFileSync(f.localPath, 'port=8080\n')
    await until(() => current(f.id).uploads === 1)
    expect(readFileSync(remote('/home/tester/app.conf'), 'utf8')).toBe('port=8080\n')
    expect(current(f.id)).toMatchObject({ state: 'watching', pending: false })
    // same file rewritten in place (not replaced): owner and permissions on the server are kept
    expect(statSync(remote('/home/tester/app.conf')).ino).toBe(ino)

    // editors that save by writing a new file and renaming it over the old one
    writeFileSync(f.localPath + '.tmp', 'port=9090\n')
    renameSync(f.localPath + '.tmp', f.localPath)
    await until(() => current(f.id).uploads === 2)
    expect(readFileSync(remote('/home/tester/app.conf'), 'utf8')).toBe('port=9090\n')
    expect(asked).toBe(0)
  })

  it('does not upload a save that leaves the content unchanged', async () => {
    writeFileSync(remote('/home/tester/same.txt'), 'abc')
    const f = await svc.open('s1', '/home/tester/same.txt')
    await sleep(30)
    writeFileSync(f.localPath, 'abc') // new mtime, same bytes
    await sleep(500)
    expect(current(f.id).uploads).toBe(0)
  })

  it('asks before overwriting a file changed on the server meanwhile', async () => {
    writeFileSync(remote('/home/tester/shared.txt'), 'v1')
    utimesSync(remote('/home/tester/shared.txt'), T_OLD, T_OLD)
    const f = await svc.open('s1', '/home/tester/shared.txt')
    writeFileSync(remote('/home/tester/shared.txt'), 'changed by a colleague') // someone else saves on the server

    answer = false
    writeFileSync(f.localPath, 'mine')
    await until(() => asked === 1 && current(f.id).state === 'error')
    expect(readFileSync(remote('/home/tester/shared.txt'), 'utf8')).toBe('changed by a colleague')
    expect(current(f.id)).toMatchObject({ pending: true, uploads: 0 })

    // after "Non caricare", the next explicit upload goes through without asking again for that version
    await svc.action(f.id, 'upload')
    expect(asked).toBe(1)
    expect(readFileSync(remote('/home/tester/shared.txt'), 'utf8')).toBe('mine')
    expect(current(f.id)).toMatchObject({ state: 'watching', pending: false, uploads: 1 })
  })

  it('overwrites when the user confirms', async () => {
    writeFileSync(remote('/home/tester/c.txt'), 'v1')
    utimesSync(remote('/home/tester/c.txt'), T_OLD, T_OLD)
    const f = await svc.open('s1', '/home/tester/c.txt')
    writeFileSync(remote('/home/tester/c.txt'), 'v2 on server')
    writeFileSync(f.localPath, 'mine')
    await until(() => current(f.id).uploads === 1)
    expect(asked).toBe(1)
    expect(readFileSync(remote('/home/tester/c.txt'), 'utf8')).toBe('mine')
  })

  it('opening the same file again fetches what changed on the server (a growing log)', async () => {
    writeFileSync(remote('/home/tester/app.log'), 'line 1\n')
    utimesSync(remote('/home/tester/app.log'), T_OLD, T_OLD)
    const a = await svc.open('s1', '/home/tester/app.log')
    writeFileSync(remote('/home/tester/app.log'), 'line 1\nline 2\n') // the server keeps writing
    const b = await svc.open('s1', '/home/tester/app.log')
    // a fresh copy in a new place, so even an editor that already shows the old one opens the new text
    expect(b.id).not.toBe(a.id)
    expect(b.localPath).not.toBe(a.localPath)
    expect(launched).toEqual([a.localPath, b.localPath])
    expect(readFileSync(b.localPath, 'utf8')).toBe('line 1\nline 2\n')
    expect(readFileSync(a.localPath, 'utf8')).toBe('line 1\n') // left alone for the editor that shows it
    expect(svc.list().map((f) => f.id)).toEqual([b.id])
    // unchanged since: the same copy again
    const c = await svc.open('s1', '/home/tester/app.log')
    expect(c.id).toBe(b.id)
    await sleep(400)
    expect(current(b.id)).toMatchObject({ state: 'watching', pending: false, uploads: 0 })
    expect(readFileSync(remote('/home/tester/app.log'), 'utf8')).toBe('line 1\nline 2\n')
    expect(asked).toBe(0)
  })

  it('opening the same file again fetches it even when its size and date look unchanged', async () => {
    writeFileSync(remote('/home/tester/lag.log'), 'AAAA\n')
    utimesSync(remote('/home/tester/lag.log'), T_OLD, T_OLD)
    const a = await svc.open('s1', '/home/tester/lag.log')
    writeFileSync(remote('/home/tester/lag.log'), 'BBBB\n') // same size...
    utimesSync(remote('/home/tester/lag.log'), T_OLD, T_OLD) // ...and same date as before
    const b = await svc.open('s1', '/home/tester/lag.log')
    expect(readFileSync(b.localPath, 'utf8')).toBe('BBBB\n')
    expect(launched).toEqual([a.localPath, b.localPath])
  })

  it('opening the same file again keeps local changes not uploaded yet', async () => {
    writeFileSync(remote('/home/tester/again.txt'), 'x')
    utimesSync(remote('/home/tester/again.txt'), T_OLD, T_OLD)
    answer = false
    const a = await svc.open('s1', '/home/tester/again.txt')
    writeFileSync(remote('/home/tester/again.txt'), 'changed on server')
    writeFileSync(a.localPath, 'my edit') // refused upload: stays pending
    await until(() => current(a.id).state === 'error')
    await svc.open('s1', '/home/tester/again.txt')
    expect(readFileSync(a.localPath, 'utf8')).toBe('my edit')
    expect(launched).toEqual([a.localPath, a.localPath])
  })

  it('refuses folders and missing files without leaving entries', async () => {
    await expect(svc.open('s1', '/home/tester')).rejects.toThrow(/cartella/)
    await expect(svc.open('s1', '/home/tester/nope.txt')).rejects.toThrow()
    expect(svc.list()).toHaveLength(0)
  })

  it('keeps the local copy when the session closes, and stop deletes it', async () => {
    writeFileSync(remote('/home/tester/s.txt'), 'x')
    const f = await svc.open('s1', '/home/tester/s.txt')
    svc.sessionClosed('s1')
    writeFileSync(f.localPath, 'unsaved work')
    await sleep(300)
    expect(current(f.id)).toMatchObject({ state: 'closed', uploads: 0 })
    expect(readFileSync(remote('/home/tester/s.txt'), 'utf8')).toBe('x')
    expect(existsSync(f.localPath)).toBe(true)
    await svc.action(f.id, 'stop')
    expect(existsSync(f.localPath)).toBe(false)
    expect(svc.list()).toHaveLength(0)
  })

  it('makes remote names valid on Windows', () => {
    expect(safeLocalName('a:b?.txt')).toBe('a_b_.txt')
    expect(safeLocalName('con.txt')).toBe('_con.txt')
    expect(safeLocalName('name. ')).toBe('name')
    expect(safeLocalName('...')).toBe('file')
  })
})
