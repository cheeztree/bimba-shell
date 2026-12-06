// SSH tunnels: local (-L), remote (-R), dynamic SOCKS (-D), busy ports, reconnection.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import net, { type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Tunnel, TunnelInput, TunnelState } from '../src/shared/tunnels'
import { validateTunnel } from '../src/shared/tunnels'
import { KnownHostsStore } from '../src/main/ssh/hostKeys'
import { SshConnection } from '../src/main/ssh/SshConnection'
import { SocksNegotiator, socksFailure } from '../src/main/tunnels/socks'
import { TunnelService } from '../src/main/tunnels/TunnelService'
import { startTestServer, type TestServer } from './helpers/testServer'

let work: string
let server: TestServer
let echo: net.Server
let echoPort: number
let svc: TunnelService
let opened: boolean[]
let states: TunnelState[]

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function until(fn: () => boolean, ms = 5000): Promise<void> {
  const t = Date.now()
  while (!fn()) {
    if (Date.now() - t > ms) throw new Error('timeout')
    await sleep(20)
  }
}
async function freePort(): Promise<number> {
  const s = net.createServer()
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  const p = (s.address() as AddressInfo).port
  await new Promise((r) => s.close(r))
  return p
}
/** Connects, optionally writes raw bytes first (SOCKS), and collects everything received. */
function client(port: number): Promise<{ sock: net.Socket; got: () => Buffer }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    const sock = net.connect(port, '127.0.0.1', () => resolve({ sock, got: () => Buffer.concat(chunks) }))
    sock.on('data', (c: Buffer) => chunks.push(c))
    sock.once('error', reject)
  })
}
const last = (id: string): TunnelState | undefined => states.filter((s) => s.id === id).at(-1)

beforeAll(async () => {
  work = mkdtempSync(join(tmpdir(), 'sshwb-tun-'))
  server = await startTestServer()
  // stands for a database / web app: answers in upper case
  echo = net.createServer((s) => s.on('data', (d) => s.write(d.toString().toUpperCase())))
  await new Promise<void>((r) => echo.listen(0, '127.0.0.1', r))
  echoPort = (echo.address() as AddressInfo).port
})

afterAll(async () => {
  svc?.stopAll()
  echo.close()
  await server.close()
  rmSync(work, { recursive: true, force: true })
})

beforeEach(() => {
  svc?.stopAll()
  opened = []
  states = []
  svc = new TunnelService({
    file: join(work, `tunnels-${Math.random()}.json`),
    open: (_t: Tunnel, interactive) => {
      opened.push(interactive)
      return SshConnection.connect(
        { host: '127.0.0.1', port: server.port, username: 'tester', auth: { type: 'password', password: 'secret' } },
        { knownHosts: new KnownHostsStore(join(work, 'kh.json')), prompt: async () => ({ kind: 'confirm', accept: true }) }
      )
    },
    emit: (s) => states.push(s),
    retryDelays: [50]
  })
})

const base = (patch: Partial<TunnelInput>): TunnelInput => ({ name: 'db', type: 'local', savedId: 'web1', bindHost: '', bindPort: 1, ...patch })

describe('tunnel definitions', () => {
  it('validates, fills defaults and persists', async () => {
    expect(() => validateTunnel(base({ name: ' ' }))).toThrow(/nome/)
    expect(() => validateTunnel(base({ bindPort: 70000, destHost: 'x', destPort: 1 }))).toThrow(/porta in ascolto/)
    expect(() => validateTunnel(base({ destHost: '', destPort: 1 }))).toThrow(/destinazione/)
    expect(validateTunnel(base({ type: 'dynamic', bindPort: 1080, destHost: 'ignored', destPort: 5 }))).toEqual({
      name: 'db', type: 'dynamic', savedId: 'web1', bindHost: '127.0.0.1', bindPort: 1080, reconnect: true
    })
    expect(validateTunnel(base({ type: 'remote', bindPort: 9000, destHost: 'localhost', destPort: 3000 })).bindHost).toBe('localhost')

    const file = join(work, 'persist.json')
    const s = new TunnelService({ file, open: async () => { throw new Error('no') }, emit: () => {} })
    const { id } = await s.save(base({ bindPort: 15432, destHost: 'db.lan', destPort: 5432, autoStart: true }))
    await expect(s.save(base({ name: 'DB', bindPort: 1, destHost: 'x', destPort: 1 }))).rejects.toThrow(/Esiste già/)
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    expect(saved.tunnels).toEqual([{ id, name: 'db', type: 'local', savedId: 'web1', bindHost: '127.0.0.1', bindPort: 15432, destHost: 'db.lan', destPort: 5432, autoStart: true, reconnect: true }])
    expect((await s.remove(id)).length).toBe(0)
  })
})

describe('SOCKS handshake', () => {
  it('SOCKS5 with a host name, split in pieces', () => {
    const n = new SocksNegotiator()
    expect(n.feed(Buffer.from([5]))).toEqual({})
    expect(n.feed(Buffer.from([2, 0, 2]))).toEqual({ reply: Buffer.from([5, 0]) })
    const req = Buffer.concat([Buffer.from([5, 1, 0, 3, 9]), Buffer.from('db.locale'), Buffer.from([0x15, 0x38]), Buffer.from('GET')])
    expect(n.feed(req.subarray(0, 7))).toEqual({})
    const step = n.feed(req.subarray(7))
    expect(step.target).toEqual({ version: 5, host: 'db.locale', port: 5432 })
    expect(step.rest?.toString()).toBe('GET')
  })

  it('SOCKS5 greeting and request in one packet, IPv4 and IPv6', () => {
    const v4 = new SocksNegotiator().feed(Buffer.from([5, 1, 0, 5, 1, 0, 1, 10, 0, 0, 7, 0, 22]))
    expect(v4).toMatchObject({ reply: Buffer.from([5, 0]), target: { version: 5, host: '10.0.0.7', port: 22 } })
    const n = new SocksNegotiator()
    n.feed(Buffer.from([5, 1, 0]))
    const ip6 = Buffer.alloc(16)
    ip6[15] = 1
    expect(n.feed(Buffer.concat([Buffer.from([5, 1, 0, 4]), ip6, Buffer.from([0, 80])])).target).toEqual({ version: 5, host: '0:0:0:0:0:0:0:1', port: 80 })
  })

  it('SOCKS4a, and refuses what it cannot do', () => {
    const s4a = new SocksNegotiator().feed(Buffer.concat([Buffer.from([4, 1, 0, 80, 0, 0, 0, 1]), Buffer.from('user\0example.org\0')]))
    expect(s4a.target).toEqual({ version: 4, host: 'example.org', port: 80 })
    expect(new SocksNegotiator().feed(Buffer.from([5, 1, 2]))).toEqual({ error: expect.stringMatching(/autenticazione/), reply: Buffer.from([5, 0xff]) })
    const bind = new SocksNegotiator().feed(Buffer.from([5, 1, 0, 5, 2, 0, 1, 1, 2, 3, 4, 0, 80]))
    expect(bind.error).toMatch(/CONNECT/)
    expect(bind.reply?.subarray(-10)[1]).toBe(7)
    expect(new SocksNegotiator().feed(Buffer.from('GET / HTTP/1.1\r\n')).error).toMatch(/non è una richiesta SOCKS/)
    expect(socksFailure(5, 'Connection refused')[1]).toBe(5)
  })
})

describe('TunnelService', () => {
  it('local tunnel: a port on this PC reaches a service through the server', async () => {
    const port = await freePort()
    const { id } = await svc.save(base({ bindPort: port, destHost: '127.0.0.1', destPort: echoPort }))
    await svc.start(id)
    expect(svc.stateOf(id).state).toBe('running')
    const c = await client(port)
    c.sock.write('select 1')
    await until(() => c.got().toString() === 'SELECT 1')
    await until(() => svc.stateOf(id).active === 1)
    c.sock.end()
    await until(() => svc.stateOf(id).active === 0)
    expect(svc.stateOf(id).total).toBe(1)
    expect(opened).toEqual([true])

    svc.stop(id)
    expect(last(id)?.state).toBe('stopped')
    await expect(client(port)).rejects.toThrow(/ECONNREFUSED/)
  })

  it('a busy local port fails at once, without connecting', async () => {
    const busy = net.createServer()
    await new Promise<void>((r) => busy.listen(0, '127.0.0.1', r))
    const port = (busy.address() as AddressInfo).port
    const { id } = await svc.save(base({ bindPort: port, destHost: '127.0.0.1', destPort: echoPort }))
    await expect(svc.start(id)).rejects.toThrow(`La porta ${port} è già in uso`)
    expect(opened).toEqual([])
    expect(svc.stateOf(id)).toMatchObject({ state: 'error', error: expect.stringMatching(/già in uso/) })
    busy.close()
  })

  it('a refused destination is a warning, the tunnel stays up', async () => {
    const port = await freePort()
    const closed = await freePort()
    const { id } = await svc.save(base({ bindPort: port, destHost: '127.0.0.1', destPort: closed }))
    await svc.start(id)
    const c = await client(port)
    await new Promise((r) => c.sock.once('close', r))
    expect(svc.stateOf(id)).toMatchObject({ state: 'running', warning: expect.stringContaining(`127.0.0.1:${closed}`) })
  })

  it('dynamic tunnel: SOCKS5 proxy on this PC', async () => {
    const port = await freePort()
    const { id } = await svc.save(base({ type: 'dynamic', bindPort: port }))
    await svc.start(id)
    const c = await client(port)
    const host = Buffer.from('127.0.0.1')
    c.sock.write(Buffer.from([5, 1, 0]))
    c.sock.write(Buffer.concat([Buffer.from([5, 1, 0, 3, host.length]), host, Buffer.from([echoPort >> 8, echoPort & 255])]))
    await until(() => c.got().length >= 12)
    expect([...c.got().subarray(0, 4)]).toEqual([5, 0, 5, 0])
    c.sock.write('via socks')
    await until(() => c.got().subarray(12).toString() === 'VIA SOCKS')
    c.sock.destroy()

    // refused destination -> SOCKS5 "connection refused"
    const closed = await freePort()
    const d = await client(port)
    d.sock.write(Buffer.concat([Buffer.from([5, 1, 0, 5, 1, 0, 3, host.length]), host, Buffer.from([closed >> 8, closed & 255])]))
    await until(() => d.got().length >= 12)
    expect(d.got()[3]).toBe(5)
  })

  it('remote tunnel: a port on the server reaches a service on this PC', async () => {
    const port = await freePort() // the test server runs on this machine, so its "remote" port is local too
    const { id } = await svc.save(base({ type: 'remote', bindPort: port, destHost: '127.0.0.1', destPort: echoPort }))
    await svc.start(id)
    const c = await client(port)
    c.sock.write('dal server')
    await until(() => c.got().toString() === 'DAL SERVER')
    await until(() => svc.stateOf(id).active === 1)
    c.sock.destroy()
  })

  it('reconnects by itself when the SSH connection drops, without asking', async () => {
    const port = await freePort()
    const { id } = await svc.save(base({ bindPort: port, destHost: '127.0.0.1', destPort: echoPort }))
    await svc.start(id)
    server.dropClients()
    await until(() => states.some((s) => s.id === id && s.state === 'retrying'))
    await until(() => svc.stateOf(id).state === 'running')
    expect(opened).toEqual([true, false])
    const c = await client(port)
    c.sock.write('di nuovo')
    await until(() => c.got().toString() === 'DI NUOVO')
    c.sock.destroy()
  })

  it('without reconnect, a dropped connection stops the tunnel with the reason', async () => {
    const port = await freePort()
    const { id } = await svc.save(base({ bindPort: port, destHost: '127.0.0.1', destPort: echoPort, reconnect: false }))
    await svc.start(id)
    server.dropClients()
    await until(() => svc.stateOf(id).state === 'error')
    expect(svc.stateOf(id).error).toMatch(/Connessione/)
    await expect(client(port)).rejects.toThrow(/ECONNREFUSED/)
  })
})
