// tmux: names, the wrapper command, and reattaching to a session that kept running (toy tmux in the test server).
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { isValidTmuxName, TMUX_MISSING, tmuxCommand, tmuxNameFor } from '../src/shared/tmux'
import { sanitizeRestore } from '../src/shared/restore'
import { KnownHostsStore } from '../src/main/ssh/hostKeys'
import { SshConnection } from '../src/main/ssh/SshConnection'
import { startTestServer, type TestServer } from './helpers/testServer'

describe('tmux helpers', () => {
  it('names: stable per saved session, a free one for a second tab', () => {
    expect(tmuxNameFor('1a2b3c4d-5e6f')).toBe('sshwb-1a2b3c4d')
    expect(tmuxNameFor('1a2b3c4d-5e6f', ['sshwb-1a2b3c4d'])).toBe('sshwb-1a2b3c4d-2')
    expect(tmuxNameFor('1a2b3c4d-5e6f', ['sshwb-1a2b3c4d', 'sshwb-1a2b3c4d-2'])).toBe('sshwb-1a2b3c4d-3')
    expect(isValidTmuxName('a;rm -rf /')).toBe(false)
  })

  it('command: attach-or-create, falls back to a login shell, refuses odd names', () => {
    const c = tmuxCommand('sshwb-x')
    expect(c).toContain('tmux new-session -A -s sshwb-x')
    expect(c).toContain('exec "${SHELL:-/bin/sh}" -l')
    expect(c.split("'")).toHaveLength(3) // only the sh -c quotes
    expect(() => tmuxCommand("x'; reboot; '")).toThrow(/non valido/)
  })

  it('previous session keeps folders and the tmux name, drops junk', () => {
    const r = sanitizeRestore({
      tabs: [{ kind: 'saved', savedId: 'a', viewMode: 'files', tmux: 'sshwb-a', places: { term: '/srv', hook: true, local: 'C:\\x', bogus: 1, remote: 5 } }, { kind: 'saved', savedId: 'b', viewMode: 'terminal', tmux: 'bad name' }]
    })
    expect(r.tabs).toEqual([
      { kind: 'saved', savedId: 'a', viewMode: 'files', tmux: 'sshwb-a', places: { term: '/srv', hook: true, local: 'C:\\x' } },
      { kind: 'saved', savedId: 'b', viewMode: 'terminal' }
    ])
  })
})

let work: string
let server: TestServer
let noTmux: TestServer
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function until(fn: () => boolean, ms = 5000): Promise<void> {
  const t = Date.now()
  while (!fn()) {
    if (Date.now() - t > ms) throw new Error('timeout')
    await sleep(20)
  }
}
beforeAll(async () => {
  work = mkdtempSync(join(tmpdir(), 'sshwb-tmux-'))
  server = await startTestServer()
  noTmux = await startTestServer({ tmux: false })
})
afterAll(async () => {
  await server.close()
  await noTmux.close()
  rmSync(work, { recursive: true, force: true })
})
async function terminal(srv: TestServer, tmux?: string): Promise<{ conn: SshConnection; out: () => string; write: (s: string) => void }> {
  const conn = await SshConnection.connect(
    { host: '127.0.0.1', port: srv.port, username: 'tester', auth: { type: 'password', password: 'secret' } },
    { knownHosts: new KnownHostsStore(join(work, `kh-${srv.port}.json`)), prompt: async () => ({ kind: 'confirm', accept: true }) }
  )
  let text = ''
  const sh = await conn.openShell(80, 24, (d) => (text += d), () => {}, undefined, tmux)
  return { conn, out: () => text, write: (s) => sh.write(s) }
}
const lastTick = (s: string): number => Math.max(0, ...[...s.matchAll(/tick (\d+)/g)].map((m) => Number(m[1])))

describe('tmux sessions', () => {
  it('a program keeps running after the connection closes, and the screen comes back', async () => {
    const a = await terminal(server, 'sshwb-test')
    await until(() => a.out().includes('[tmux sshwb-test nuova]'))
    a.write('cd /srv/app\r')
    a.write('count\r')
    await until(() => lastTick(a.out()) >= 2)
    const before = lastTick(a.out())
    a.conn.close()
    await sleep(1000) // the program goes on meanwhile

    const b = await terminal(server, 'sshwb-test')
    await until(() => b.out().includes('[tmux sshwb-test riagganciata]'))
    expect(b.out()).toContain('cd /srv/app') // old screen replayed
    await until(() => lastTick(b.out()) >= before + 4)
    b.write('stop\r')
    await until(() => b.out().includes('file://testhost/srv/app'))
    b.write('exit\r')
    await sleep(100)
    b.conn.close()

    // after "exit" the session is gone: a new one starts
    const c = await terminal(server, 'sshwb-test')
    await until(() => c.out().includes('[tmux sshwb-test nuova]'))
    c.conn.close()
  })

  it('tmux missing on the server: notice, then a normal shell', async () => {
    const t = await terminal(noTmux, 'sshwb-x')
    await until(() => t.out().includes(TMUX_MISSING))
    t.write('echo ciao\r')
    await until(() => t.out().includes('you said: echo ciao'))
    t.conn.close()
  })
})
