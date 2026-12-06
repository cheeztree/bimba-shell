import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { utils } from 'ssh2'
import type { ConnectOptions, PromptAnswer, PromptRequest } from '@shared/ipc'
import { KnownHostsStore, hostId } from '../src/main/ssh/hostKeys'
import { AuthCancelledError, HostKeyRejectedError, SshConnection, type Prompter } from '../src/main/ssh/SshConnection'
import { startTestServer, type TestServer } from './helpers/testServer'

type Req = PromptRequest extends infer T ? (T extends unknown ? Omit<T, 'id'> : never) : never

/** Scripted prompter: answers by kind and records what was asked. */
function scripted(answers: Partial<Record<PromptRequest['kind'], PromptAnswer | PromptAnswer[]>>) {
  const asked: Req[] = []
  const prompt: Prompter = async (req) => {
    asked.push(req as Req)
    const a = answers[req.kind]
    if (Array.isArray(a)) return a.shift() ?? null
    return a ?? null
  }
  return { prompt, asked }
}

const acceptHost: PromptAnswer = { kind: 'confirm', accept: true }

let dir: string
const conns: SshConnection[] = []
const servers: TestServer[] = []

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'sshwb-test-'))
})
afterEach(async () => {
  conns.splice(0).forEach((c) => c.close())
  await Promise.all(servers.splice(0).map((s) => s.close()))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

async function server(opts: Parameters<typeof startTestServer>[0] = {}) {
  const s = await startTestServer(opts)
  servers.push(s)
  return s
}
function store(name = `kh-${Math.random()}.json`) {
  return new KnownHostsStore(join(dir, name))
}
function opts(port: number, auth: ConnectOptions['auth']): ConnectOptions {
  return { host: '127.0.0.1', port, username: 'tester', auth }
}
async function connect(o: ConnectOptions, deps: Parameters<typeof SshConnection.connect>[1]) {
  const c = await SshConnection.connect(o, deps)
  conns.push(c)
  return c
}

describe('host key TOFU', () => {
  it('asks on first connect, stores the fingerprint, then connects silently', async () => {
    const s = await server()
    const kh = store()
    const p1 = scripted({ 'hostkey-new': acceptHost })
    await connect(opts(s.port, { type: 'password', password: 'secret' }), { knownHosts: kh, prompt: p1.prompt })
    expect(p1.asked.map((r) => r.kind)).toEqual(['hostkey-new'])
    const fp = (p1.asked[0] as Extract<Req, { kind: 'hostkey-new' }>).key.fingerprint
    expect(fp).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/)

    const p2 = scripted({})
    await connect(opts(s.port, { type: 'password', password: 'secret' }), { knownHosts: kh, prompt: p2.prompt })
    expect(p2.asked).toEqual([])
  })

  it('refuses when the user declines the new key', async () => {
    const s = await server()
    const p = scripted({ 'hostkey-new': { kind: 'confirm', accept: false } })
    await expect(
      connect(opts(s.port, { type: 'password', password: 'secret' }), { knownHosts: store(), prompt: p.prompt })
    ).rejects.toBeInstanceOf(HostKeyRejectedError)
  })

  it('blocks and warns when the host key changes', async () => {
    const kh = store()
    const s1 = await server()
    const c1 = await connect(opts(s1.port, { type: 'password', password: 'secret' }), {
      knownHosts: kh,
      prompt: scripted({ 'hostkey-new': acceptHost }).prompt
    })
    const port = s1.port
    c1.close()
    await s1.close()
    servers.length = 0
    // Same port, different host key (simulates MITM / reinstall).
    await server({ port })
    const p = scripted({ 'hostkey-new': acceptHost })
    const err = await connect(opts(port, { type: 'password', password: 'secret' }), { knownHosts: kh, prompt: p.prompt }).catch(
      (e) => e
    )
    expect(err).toBeInstanceOf(HostKeyRejectedError)
    expect((err as HostKeyRejectedError).reason).toBe('changed')
    expect(p.asked.map((r) => r.kind)).toEqual(['hostkey-changed'])
  })

  it('formats host ids like known_hosts', () => {
    expect(hostId('Example.COM', 22)).toBe('example.com')
    expect(hostId('example.com', 2222)).toBe('example.com:2222')
    expect(hostId('::1', 2222)).toBe('[::1]:2222')
  })
})

describe('authentication', () => {
  it('password: prompts when missing and fails on wrong password', async () => {
    const s = await server()
    const kh = store()
    const p = scripted({ 'hostkey-new': acceptHost, password: { kind: 'text', value: 'secret' } })
    await connect(opts(s.port, { type: 'password' }), { knownHosts: kh, prompt: p.prompt })
    expect(p.asked.map((r) => r.kind)).toContain('password')

    const bad = scripted({ 'keyboard-interactive': null })
    await expect(
      connect(opts(s.port, { type: 'password', password: 'nope' }), { knownHosts: kh, prompt: bad.prompt })
    ).rejects.toThrow()
  })

  it('keyboard-interactive 2FA: shows password and OTP prompts to the user', async () => {
    const s = await server({ kbdOnly: true, otp: '123456' })
    const p = scripted({
      'hostkey-new': acceptHost,
      'keyboard-interactive': { kind: 'responses', values: ['secret', '123456'] }
    })
    await connect(opts(s.port, { type: 'keyboard-interactive' }), { knownHosts: store(), prompt: p.prompt })
    const kbd = p.asked.find((r) => r.kind === 'keyboard-interactive') as Extract<Req, { kind: 'keyboard-interactive' }>
    expect(kbd.prompts).toEqual([
      { prompt: 'Password: ', echo: false },
      { prompt: 'Verification code: ', echo: true }
    ])
  })

  it('keyboard-interactive: a known password fills a lone "Password:" prompt', async () => {
    const s = await server({ kbdOnly: true })
    const p = scripted({ 'hostkey-new': acceptHost })
    await connect(opts(s.port, { type: 'password', password: 'secret' }), { knownHosts: store(), prompt: p.prompt })
    expect(p.asked.map((r) => r.kind)).toEqual(['hostkey-new'])
  })

  it('keyboard-interactive: cancelling aborts with AuthCancelledError', async () => {
    const s = await server({ kbdOnly: true, otp: '1' })
    const p = scripted({ 'hostkey-new': acceptHost, 'keyboard-interactive': null })
    await expect(
      connect(opts(s.port, { type: 'keyboard-interactive' }), { knownHosts: store(), prompt: p.prompt })
    ).rejects.toBeInstanceOf(AuthCancelledError)
  })

  it('private key with passphrase: prompts for passphrase, retries on wrong one', async () => {
    const pair = utils.generateKeyPairSync('ed25519', { passphrase: 'pàss phrase', cipher: 'aes256-ctr', rounds: 4 })
    const keyPath = join(dir, 'id ed25519 àè')
    writeFileSync(keyPath, pair.private)
    const s = await server({ authorizedKey: pair.public })
    const p = scripted({
      'hostkey-new': acceptHost,
      passphrase: [
        { kind: 'text', value: 'wrong' },
        { kind: 'text', value: 'pàss phrase' }
      ]
    })
    await connect(opts(s.port, { type: 'key', privateKeyPath: keyPath }), { knownHosts: store(), prompt: p.prompt })
    expect(p.asked.filter((r) => r.kind === 'passphrase')).toHaveLength(2)
  })

  it('unencrypted private key connects without prompts', async () => {
    const pair = utils.generateKeyPairSync('ed25519')
    const keyPath = join(dir, 'id_plain')
    writeFileSync(keyPath, pair.private)
    const s = await server({ authorizedKey: pair.public })
    const p = scripted({ 'hostkey-new': acceptHost })
    await connect(opts(s.port, { type: 'key', privateKeyPath: keyPath }), { knownHosts: store(), prompt: p.prompt })
    expect(p.asked.map((r) => r.kind)).toEqual(['hostkey-new'])
  })
})

describe('channels', () => {
  it('shell: UTF-8 output, input round trip, resize and exit code', async () => {
    const s = await server()
    const c = await connect(opts(s.port, { type: 'password', password: 'secret' }), {
      knownHosts: store(),
      prompt: scripted({ 'hostkey-new': acceptHost }).prompt
    })
    let out = ''
    let exit: number | null | undefined
    const exited = new Promise<void>((res) => {
      void c
        .openShell(
          100,
          30,
          (d) => (out += d),
          (code) => {
            exit = code
            res()
          }
        )
        .then(async (sh) => {
          await waitFor(() => out.includes('$ '))
          sh.write('héllo\r')
          await waitFor(() => out.includes('you said: héllo'))
          sh.write('size\r')
          await waitFor(() => out.includes('100x30'))
          sh.resize(132, 43)
          await new Promise((r) => setTimeout(r, 50))
          sh.write('size\r')
          await waitFor(() => out.includes('132x43'))
          sh.write('exit\r')
        })
    })
    await exited
    expect(out).toContain('welcome àèìòù ✓')
    expect(exit).toBe(0)
  })

  it('exec: returns stdout, stderr and exit code', async () => {
    const s = await server()
    const c = await connect(opts(s.port, { type: 'password', password: 'secret' }), {
      knownHosts: store(),
      prompt: scripted({ 'hostkey-new': acceptHost }).prompt
    })
    expect(await c.exec('echo ciao')).toEqual({ stdout: 'ciao\n', stderr: '', code: 0 })
    const bad = await c.exec('frobnicate')
    expect(bad.code).toBe(127)
    expect(bad.stderr).toContain('unknown command')
  })
})

async function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timeout waiting for condition')
    await new Promise((r) => setTimeout(r, 10))
  }
}
