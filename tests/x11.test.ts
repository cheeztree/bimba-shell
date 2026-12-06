// X11 forwarding: display parsing, cookie check + rewrite, end to end through the test server.
import { mkdtempSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { parseDisplay, rewriteX11Setup } from '../src/main/ssh/x11'
import { KnownHostsStore } from '../src/main/ssh/hostKeys'
import { SshConnection, type ShellHandle } from '../src/main/ssh/SshConnection'
import { startTestServer, type TestServer } from './helpers/testServer'

const COOKIE = '0123456789abcdef0123456789abcdef'
/** X connection setup as an X client sends it (little endian). */
function setup(cookieHex: string, extra = ''): Buffer {
  const name = Buffer.concat([Buffer.from('MIT-MAGIC-COOKIE-1'), Buffer.alloc(2)])
  return Buffer.concat([Buffer.from([0x6c, 0, 11, 0, 0, 0, 18, 0, 16, 0, 0, 0]), name, Buffer.from(cookieHex, 'hex'), Buffer.from(extra)])
}

describe('X11 helpers', () => {
  it('parses displays', () => {
    expect(parseDisplay('localhost:0')).toEqual({ host: '127.0.0.1', port: 6000, screen: 0 })
    expect(parseDisplay(':1.2')).toEqual({ host: '127.0.0.1', port: 6001, screen: 2 })
    expect(parseDisplay('192.168.1.5:10')).toEqual({ host: '192.168.1.5', port: 6010, screen: 0 })
    expect(parseDisplay('[::1]:0').host).toBe('::1')
    expect(() => parseDisplay('localhost')).toThrow(/non valido/)
  })

  it('accepts only our cookie and strips it, keeping the bytes that follow', () => {
    const full = setup(COOKIE, 'MORE')
    expect(rewriteX11Setup(full.subarray(0, 20), COOKIE)).toEqual({ need: true })
    const r = rewriteX11Setup(full, COOKIE)
    expect('out' in r && [...r.out]).toEqual([0x6c, 0, 11, 0, 0, 0, 0, 0, 0, 0, 0, 0, ...Buffer.from('MORE')])
    expect(rewriteX11Setup(setup('ff'.repeat(16)), COOKIE)).toEqual({ error: expect.stringMatching(/cookie/) })
    expect(rewriteX11Setup(Buffer.from('GET / HTTP/1.1\r\n'), COOKIE)).toEqual({ error: expect.any(String) })
  })
})

let work: string
let server: TestServer
let refusing: TestServer
let xserver: net.Server
let xport: number
const received: Buffer[] = []
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

beforeAll(async () => {
  work = mkdtempSync(join(tmpdir(), 'sshwb-x11-'))
  server = await startTestServer()
  refusing = await startTestServer({ x11: false })
  // fake X server on display :N -> answers "X-OK" to the (rewritten) setup
  xserver = net.createServer((s) =>
    s.once('data', (d: Buffer) => {
      received.push(d)
      s.write('X-OK')
    })
  )
  for (let n = 37; ; n++) {
    try {
      await new Promise<void>((res, rej) => {
        xserver.once('error', rej)
        xserver.listen(6000 + n, '127.0.0.1', () => res())
      })
      xport = 6000 + n
      break
    } catch {
      if (n > 90) throw new Error('no free X port')
    }
  }
})

afterAll(async () => {
  xserver.close()
  await server.close()
  await refusing.close()
  rmSync(work, { recursive: true, force: true })
})

async function shell(srv: TestServer, display: string): Promise<{ sh: ShellHandle; out: () => string; conn: SshConnection }> {
  const conn = await SshConnection.connect(
    { host: '127.0.0.1', port: srv.port, username: 'tester', auth: { type: 'password', password: 'secret' } },
    { knownHosts: new KnownHostsStore(join(work, `kh-${srv.port}.json`)), prompt: async () => ({ kind: 'confirm', accept: true }) }
  )
  let text = ''
  const sh = await conn.openShell(80, 24, (d) => (text += d), () => {}, display)
  return { sh, out: () => text, conn }
}
async function until(fn: () => boolean, ms = 4000): Promise<void> {
  const t = Date.now()
  while (!fn()) {
    if (Date.now() - t > ms) throw new Error('timeout')
    await sleep(20)
  }
}

describe('X11 forwarding', () => {
  it('a program on the server reaches the local X server, with the cookie removed', async () => {
    const { sh, out, conn } = await shell(server, `localhost:${xport - 6000}`)
    sh.write('xtest\r')
    await until(() => out().includes('X-REPLY:X-OK'))
    expect(received).toHaveLength(1)
    expect([...received[0].subarray(0, 12)]).toEqual([0x6c, 0, 11, 0, 0, 0, 0, 0, 0, 0, 0, 0])
    expect(received[0].subarray(12).toString()).toBe('EXTRA')

    // a connection with another cookie never reaches the X server
    sh.write('xtest-bad\r')
    await until(() => out().includes('X-CLOSED'))
    expect(received).toHaveLength(1)
    conn.close()
  })

  it('no X server running: the terminal says so once', async () => {
    const { sh, out, conn } = await shell(server, 'localhost:99')
    sh.write('xtest\r')
    await until(() => out().includes('Nessun server X'))
    sh.write('xtest\r')
    await sleep(300)
    expect(out().match(/Nessun server X/g)).toHaveLength(1)
    expect(out()).toContain('VcXsrv')
    conn.close()
  })

  it('server refuses X11: the shell opens anyway, with a notice', async () => {
    const { sh, out, conn } = await shell(refusing, 'localhost:0')
    expect(out()).toContain("non permette l'inoltro X11")
    sh.write('echo ciao\r')
    await until(() => out().includes('you said: echo ciao'))
    conn.close()
  })
})
