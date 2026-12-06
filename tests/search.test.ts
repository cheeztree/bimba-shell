// File search: masks, filters, walking local and remote (SFTP) trees, cancel, unreadable folders.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FileEntry, FsRef } from '../src/shared/ipc'
import { compileMask, matchesQuery, type SearchQuery, type SearchUpdate } from '../src/shared/search'
import { SearchService } from '../src/main/search/SearchService'
import { LocalFs } from '../src/main/fs/LocalFs'
import { RemoteFs } from '../src/main/fs/RemoteFs'
import type { FileSystem } from '../src/main/fs/FileSystem'
import { KnownHostsStore } from '../src/main/ssh/hostKeys'
import { SshConnection } from '../src/main/ssh/SshConnection'
import { startTestServer, type TestServer } from './helpers/testServer'

let work: string
let root: string
let server: TestServer
let conn: SshConnection
const OLD = new Date('2020-01-01T00:00:00Z')

beforeAll(async () => {
  work = mkdtempSync(join(tmpdir(), 'sshwb-search-'))
  root = join(work, 'tree')
  const f = (p: string, old = false): void => {
    mkdirSync(join(root, p, '..'), { recursive: true })
    writeFileSync(join(root, p), 'x')
    if (old) utimesSync(join(root, p), OLD, OLD)
  }
  f('etc/nginx/nginx.conf')
  f('etc/nginx/sites/default.conf', true)
  f('var/log/syslog')
  f('var/log/nginx/access.log')
  f('var/log/nginx/error.LOG')
  f('home/u/.cache/nginx-old.conf')
  f('home/u/readme.txt')
  mkdirSync(join(root, 'empty', 'nginx'), { recursive: true })
  try {
    mkdirSync(join(root, 'links'))
    symlinkSync(join(root, 'etc'), join(root, 'links', 'loop'), 'junction')
  } catch {
    /* no symlink rights: the loop test still passes */
  }
  server = await startTestServer({ sftp: { root } })
  conn = await SshConnection.connect(
    { host: '127.0.0.1', port: server.port, username: 'tester', auth: { type: 'password', password: 'secret' } },
    { knownHosts: new KnownHostsStore(join(work, 'kh.json')), prompt: async () => ({ kind: 'confirm', accept: true }) }
  )
})

afterAll(async () => {
  conn.close()
  await server.close()
  rmSync(work, { recursive: true, force: true })
})

const q = (patch: Partial<SearchQuery>): SearchQuery => ({ root: '/', mask: '', kind: 'any', modifiedDays: 0, hidden: false, ...patch })

function run(fs: FileSystem, query: SearchQuery, opts: { cancelAtOnce?: boolean } = {}): Promise<{ hits: FileEntry[]; last: SearchUpdate }> {
  return new Promise((resolve) => {
    const hits: FileEntry[] = []
    const svc: SearchService = new SearchService({
      fsFor: () => fs,
      concurrency: 2,
      flushMs: 5,
      emit: (u) => {
        hits.push(...u.hits)
        if (u.state !== 'running') resolve({ hits, last: u })
      }
    })
    const id = svc.start({ kind: 'local' } as FsRef, query)
    if (opts.cancelAtOnce) svc.cancel(id)
  })
}
const names = (h: FileEntry[]): string[] => h.map((e) => e.name).sort()

describe('masks', () => {
  it('wildcards, alternatives, plain text = contains, case-insensitive', () => {
    const m = compileMask('*.conf; *.log')
    expect(['a.conf', 'B.LOG', 'a.conf.bak', 'log'].map(m)).toEqual([true, true, false, false])
    expect(['nginx.conf', 'my-NGINX', 'apache'].map(compileMask('nginx'))).toEqual([true, true, false])
    expect(['a1.txt', 'a12.txt'].map(compileMask('a?.txt'))).toEqual([true, false])
    expect(compileMask('')('anything')).toBe(true)
    expect(compileMask('[x](y)+.txt')('[x](y)+.txt')).toBe(true)
  })

  it('type and date filters', () => {
    const e = (type: FileEntry['type'], mtime: number, targetType?: FileEntry['targetType']): FileEntry => ({ name: 'n', path: '/n', type, size: 0, mtime, hidden: false, targetType })
    const all = (): boolean => true
    const now = Date.UTC(2026, 0, 10)
    expect(matchesQuery(e('dir', now), q({ kind: 'file' }), all, now)).toBe(false)
    expect(matchesQuery(e('link', now, 'dir'), q({ kind: 'dir' }), all, now)).toBe(true)
    expect(matchesQuery(e('file', now - 3 * 86400_000), q({ modifiedDays: 7 }), all, now)).toBe(true)
    expect(matchesQuery(e('file', now - 8 * 86400_000), q({ modifiedDays: 7 }), all, now)).toBe(false)
  })
})

describe('SearchService', () => {
  it('finds by mask over SFTP, skipping hidden folders unless asked', async () => {
    const fs = new RemoteFs(() => conn.sftp())
    const { hits, last } = await run(fs, q({ root: '/etc', mask: '*.conf' }))
    expect(last.state).toBe('done')
    expect(names(hits)).toEqual(['default.conf', 'nginx.conf'])
    expect(hits.find((h) => h.name === 'default.conf')?.path).toBe('/etc/nginx/sites/default.conf')
    expect(last.dirs).toBe(3)

    expect((await run(fs, q({ root: '/home', mask: '*.conf' }))).hits).toEqual([])
    const withHidden = await run(fs, q({ root: '/home', mask: '*.conf', hidden: true }))
    expect(names(withHidden.hits)).toEqual(['nginx-old.conf'])
  })

  it('folders only, files only, recent only, from a subfolder (local)', async () => {
    const fs = new LocalFs()
    expect(names((await run(fs, q({ root: root, mask: 'nginx', kind: 'dir' }))).hits)).toEqual(['nginx', 'nginx', 'nginx'])
    expect(names((await run(fs, q({ root: join(root, 'var'), mask: '*.log', kind: 'file' }))).hits)).toEqual(['access.log', 'error.LOG'])
    const recent = await run(fs, q({ root: join(root, 'etc'), mask: '*.conf', modifiedDays: 30 }))
    expect(names(recent.hits)).toEqual(['nginx.conf'])
  })

  it('does not follow links to folders (no loops)', async () => {
    const { hits, last } = await run(new LocalFs(), q({ root: join(root, 'links'), mask: 'nginx' }))
    expect(last.state).toBe('done')
    expect(hits).toEqual([])
  })

  it('reports an unreadable starting folder, and can be cancelled', async () => {
    const missing = await run(new LocalFs(), q({ root: join(root, 'nope') }))
    expect(missing.last.state).toBe('error')
    const cancelled = await run(new LocalFs(), q({ root }), { cancelAtOnce: true })
    expect(cancelled.last.state).toBe('cancelled')
  })
})
