import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { promises as fs } from 'node:fs'
import net from 'node:net'
import { StringDecoder } from 'node:string_decoder'
import { Client, utils, type AuthenticationType, type ClientChannel, type ConnectConfig, type SFTPWrapper } from 'ssh2'
import type { ConnectOptions, PromptAnswer, PromptRequest } from '@shared/ipc'
import { hostKeyFingerprint, hostKeyType, type KnownHostsStore } from './hostKeys'
import { parseDisplay, rewriteX11Setup } from './x11'
import { tmuxCommand } from '@shared/tmux'

/** Ask the user something (UI is decided by the caller). */
export type Prompter = (req: DistributiveOmit<PromptRequest, 'id'>) => Promise<PromptAnswer>
type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never

export interface ExecStream {
  stdout: import('node:stream').Readable
  /** Exit code and the first part of stderr, once the command has finished. */
  done: Promise<{ code: number | null; stderr: string }>
  close(): void
}

export interface ConnectDeps {
  knownHosts: KnownHostsStore
  prompt: Prompter
  /** For tests: override the OpenSSH agent pipe path. */
  opensshAgentPipe?: string
}

export class HostKeyRejectedError extends Error {
  constructor(
    message: string,
    readonly reason: 'changed' | 'declined'
  ) {
    super(message)
    this.name = 'HostKeyRejectedError'
  }
}

export class AuthCancelledError extends Error {
  constructor() {
    super('Authentication cancelled by user')
    this.name = 'AuthCancelledError'
  }
}

const OPENSSH_AGENT_PIPE = '\\\\.\\pipe\\openssh-ssh-agent'
const MAX_SECRET_ATTEMPTS = 3

function probePipe(path: string, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.createConnection(path)
    const done = (ok: boolean): void => {
      clearTimeout(timer)
      sock.destroy()
      resolve(ok)
    }
    const timer = setTimeout(() => done(false), timeoutMs)
    sock.once('connect', () => done(true))
    sock.once('error', () => done(false))
  })
}

/** Resolve which agent ssh2 should talk to: OpenSSH pipe, SSH_AUTH_SOCK, or Pageant. */
export async function resolveAgent(pref: 'auto' | 'openssh' | 'pageant', pipe = OPENSSH_AGENT_PIPE): Promise<string> {
  if (pref === 'pageant') return 'pageant'
  if (pref === 'openssh') return pipe
  if (process.platform === 'win32' && (await probePipe(pipe))) return pipe
  if (process.env.SSH_AUTH_SOCK) return process.env.SSH_AUTH_SOCK
  return process.platform === 'win32' ? 'pageant' : pipe
}

export interface ShellHandle {
  write(data: string): void
  resize(cols: number, rows: number): void
  close(): void
}

export interface ExecResult {
  stdout: string
  stderr: string
  code: number | null
}

/**
 * One authenticated SSH connection. It owns the shell (PTY) channel and the
 * navigation SFTP channel; transfer connections are separate instances from a pool.
 */
export class SshConnection extends EventEmitter<{ close: [reason?: string] }> {
  private sftpChannel: Promise<SFTPWrapper> | null = null
  private closed = false
  /** X11 forwarding: fake cookie given to the server, local X display, where to report problems. */
  private x11: { cookie: string; display: string; notice: (msg: string) => void; warned: boolean } | null = null

  private constructor(
    readonly client: Client,
    readonly options: ConnectOptions
  ) {
    super()
    client.on('close', () => this.markClosed())
    client.on('error', (err) => this.markClosed(err.message))
  }

  private markClosed(reason?: string): void {
    if (this.closed) return
    this.closed = true
    this.emit('close', reason)
  }

  get isClosed(): boolean {
    return this.closed
  }

  static async connect(options: ConnectOptions, deps: ConnectDeps): Promise<SshConnection> {
    const client = new Client()
    const config = await buildConnectConfig(options, deps)

    await new Promise<void>((resolve, reject) => {
      const onReady = (): void => {
        client.removeListener('error', onError)
        // ssh2 leaves Nagle's algorithm on: each keystroke would wait for the previous packet's ACK
        // (tens of ms, more with delayed ACKs). Interactive shells need every byte sent at once.
        client.setNoDelay(true)
        resolve()
      }
      const onError = (err: Error): void => {
        client.removeListener('ready', onReady)
        reject(authErrorFrom(config) ?? err)
      }
      client.once('ready', onReady)
      client.once('error', onError)
      client.connect(config)
    })
    return new SshConnection(client, options)
  }

  /**
   * Interactive shell. With `x11` (an X display on this PC, e.g. "localhost:0") graphical programs started
   * on the server show up on the local X server; if the server refuses X11, the shell opens anyway.
   */
  async openShell(
    cols: number,
    rows: number,
    onData: (data: string) => void,
    onExit: (code: number | null) => void,
    x11?: string,
    tmux?: string
  ): Promise<ShellHandle> {
    const notice = (msg: string): void => onData(`\r\n\x1b[33m[X11] ${msg}\x1b[0m\r\n`)
    if (x11) {
      const { screen } = parseDisplay(x11)
      const cookie = randomBytes(16).toString('hex')
      this.enableX11(cookie, x11, notice)
      try {
        return await this.shellChannel(cols, rows, onData, onExit, { single: false, screen, protocol: 'MIT-MAGIC-COOKIE-1', cookie }, tmux)
      } catch (e) {
        if (!/x11/i.test((e as Error).message)) throw e
        this.x11 = null
        notice('Il server non permette l\'inoltro X11 (in sshd_config serve "X11Forwarding yes" e sul server il programma xauth).')
      }
    }
    return this.shellChannel(cols, rows, onData, onExit, undefined, tmux)
  }

  /** Accepts the X connections the server opens back, checks the cookie and joins them to the local X server. */
  private enableX11(cookie: string, display: string, notice: (msg: string) => void): void {
    const first = !this.x11
    this.x11 = { cookie, display, notice, warned: false }
    if (!first) return
    this.client.on('x11', (_info, accept) => {
      const cfg = this.x11
      const ch = accept()
      if (!cfg) return void ch.close()
      let buf = Buffer.alloc(0)
      const onSetup = (chunk: Buffer): void => {
        buf = Buffer.concat([buf, chunk])
        const r = rewriteX11Setup(buf, cfg.cookie)
        if ('need' in r) {
          if (buf.length > 65536) ch.close()
          return
        }
        ch.off('data', onSetup)
        if ('error' in r) return void ch.close()
        ch.pause()
        const { host, port } = parseDisplay(cfg.display)
        const sock = net.connect(port, host)
        sock.once('connect', () => {
          sock.write(r.out)
          sock.pipe(ch).pipe(sock)
          ch.resume()
        })
        sock.once('error', (e: NodeJS.ErrnoException) => {
          if (!cfg.warned) {
            cfg.warned = true
            cfg.notice(
              e.code === 'ECONNREFUSED'
                ? `Nessun server X in ascolto su ${cfg.display}: avvia VcXsrv, Xming o X410 e riapri il programma.`
                : `Server X ${cfg.display} non raggiungibile: ${e.message}`
            )
          }
          ch.close()
        })
        ch.on('close', () => sock.destroy())
        sock.on('close', () => ch.close())
      }
      ch.on('data', onSetup)
      ch.on('error', () => {})
    })
  }

  private shellChannel(
    cols: number,
    rows: number,
    onData: (data: string) => void,
    onExit: (code: number | null) => void,
    x11?: { single: boolean; screen: number; protocol: string; cookie: string },
    tmux?: string
  ): Promise<ShellHandle> {
    return new Promise((resolve, reject) => {
      const cb = (err: Error | undefined, stream: ClientChannel): void => {
        if (err) return reject(err)
        const out = new StringDecoder('utf8')
        const errOut = new StringDecoder('utf8')
        let exitCode: number | null = null
        stream.on('data', (chunk: Buffer) => onData(out.write(chunk)))
        stream.stderr.on('data', (chunk: Buffer) => onData(errOut.write(chunk)))
        stream.on('exit', (code: number | null) => {
          exitCode = code
        })
        stream.on('close', () => {
          const rest = out.end() + errOut.end()
          if (rest) onData(rest)
          onExit(exitCode)
        })
        resolve({
          write: (data) => {
            if (stream.writable) stream.write(data)
          },
          resize: (c, r) => stream.setWindow(r, c, 0, 0),
          close: () => stream.close()
        })
      }
      const pty = { term: 'xterm-256color', cols, rows }
      // tmux: a command with a pty instead of the login shell (see shared/tmux.ts)
      if (tmux) this.client.exec(tmuxCommand(tmux), { pty, ...(x11 ? { x11 } : {}) }, cb)
      else if (x11) this.client.shell({ term: 'xterm-256color', cols, rows }, { x11 }, cb)
      else this.client.shell({ term: 'xterm-256color', cols, rows }, cb)
    })
  }

  exec(command: string): Promise<ExecResult> {
    return new Promise((resolve, reject) => {
      this.client.exec(command, (err, stream) => {
        if (err) return reject(err)
        const out: Buffer[] = []
        const errOut: Buffer[] = []
        let code: number | null = null
        stream.on('data', (c: Buffer) => out.push(c))
        stream.stderr.on('data', (c: Buffer) => errOut.push(c))
        stream.on('exit', (c: number | null) => {
          code = c
        })
        stream.on('close', () =>
          resolve({ stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(errOut).toString('utf8'), code })
        )
      })
    })
  }

  /** Runs a command and streams its standard output (compressed folder downloads). */
  execStream(command: string): Promise<ExecStream> {
    return new Promise((resolve, reject) => {
      this.client.exec(command, (err, stream) => {
        if (err) return reject(err)
        const errOut: Buffer[] = []
        stream.stderr.on('data', (c: Buffer) => {
          if (errOut.length < 200) errOut.push(c)
        })
        let code: number | null = null
        stream.on('exit', (c: number | null) => {
          code = c
        })
        const done = new Promise<{ code: number | null; stderr: string }>((res) =>
          stream.on('close', () => res({ code, stderr: Buffer.concat(errOut).toString('utf8') }))
        )
        resolve({ stdout: stream, done, close: () => stream.close() })
      })
    })
  }

  /** Lazily opened SFTP channel used for browsing (not for bulk transfers). */
  sftp(): Promise<SFTPWrapper> {
    if (!this.sftpChannel) {
      this.sftpChannel = new Promise((resolve, reject) => {
        this.client.sftp((err, sftp) => {
          if (err) {
            this.sftpChannel = null
            return reject(err)
          }
          sftp.on('close', () => {
            this.sftpChannel = null
          })
          resolve(sftp)
        })
      })
    }
    return this.sftpChannel
  }

  /** A new SFTP channel on this connection, separate from the browsing one (for transfers). */
  openSftp(): Promise<SFTPWrapper> {
    return new Promise((resolve, reject) => this.client.sftp((err, sftp) => (err ? reject(err) : resolve(sftp))))
  }

  close(): void {
    this.client.end()
  }
}

const authErrors = new WeakMap<ConnectConfig, Error>()
function authErrorFrom(config: ConnectConfig): Error | undefined {
  return authErrors.get(config)
}

async function buildConnectConfig(options: ConnectOptions, deps: ConnectDeps): Promise<ConnectConfig> {
  const { host, port, username, auth } = options

  // --- Host key verification (TOFU) ---------------------------------------
  const hostVerifier = (key: Buffer, cb: (ok: boolean) => void): void => {
    const keyType = hostKeyType(key)
    const fingerprint = hostKeyFingerprint(key)
    void (async () => {
      const check = await deps.knownHosts.check(host, port, keyType, fingerprint)
      if (check.status === 'match') return cb(true)
      if (check.status === 'changed') {
        // Never allow a silent override: warn and block.
        await deps.prompt({
          kind: 'hostkey-changed',
          key: { host, port, keyType, fingerprint },
          knownFingerprint: check.known.fingerprint,
          knownKeyType: check.known.keyType
        })
        authErrors.set(config, new HostKeyRejectedError(
          `Host key for ${host}:${port} has CHANGED (was ${check.known.fingerprint}, now ${fingerprint}). Connection blocked.`,
          'changed'
        ))
        return cb(false)
      }
      const answer = await deps.prompt({ kind: 'hostkey-new', key: { host, port, keyType, fingerprint } })
      if (answer?.kind === 'confirm' && answer.accept) {
        await deps.knownHosts.trust(host, port, keyType, fingerprint)
        return cb(true)
      }
      authErrors.set(config, new HostKeyRejectedError(`Host key for ${host}:${port} was not accepted.`, 'declined'))
      cb(false)
    })().catch((err: Error) => {
      authErrors.set(config, err)
      cb(false)
    })
  }

  // --- Authentication ------------------------------------------------------
  type Method = 'password' | 'publickey' | 'agent' | 'keyboard-interactive'
  const plan: Method[] = []
  if (auth.type === 'agent') plan.push('agent')
  if (auth.type === 'key') plan.push('publickey')
  if (auth.type === 'password') plan.push('password')
  // keyboard-interactive is always offered last: it covers servers that only accept
  // passwords this way and second factors (OTP) after a partial success.
  plan.push('keyboard-interactive')

  let knownPassword = auth.type === 'password' ? auth.password : undefined
  let passwordUsedInKbd = false
  const config: ConnectConfig = {
    host,
    port,
    username,
    readyTimeout: 30000,
    keepaliveInterval: (options.keepaliveInterval ?? 30) * 1000,
    hostVerifier: hostVerifier as ConnectConfig['hostVerifier']
  }

  const fail = (err: Error): false => {
    authErrors.set(config, err)
    return false
  }

  const nextMethod = async (methodsLeft: AuthenticationType[] | null): Promise<unknown> => {
    while (plan.length) {
      const m = plan.shift()!
      // ssh2 reports "agent" and "publickey" both as publickey on the wire.
      const wire = m === 'agent' ? 'publickey' : m
      if (methodsLeft && !methodsLeft.includes(wire as AuthenticationType)) continue

      if (m === 'agent') {
        const agent = await resolveAgent(auth.type === 'agent' ? (auth.agent ?? 'auto') : 'auto', deps.opensshAgentPipe)
        return { type: 'agent', username, agent }
      }
      if (m === 'publickey' && auth.type === 'key') {
        const keyData = await fs.readFile(auth.privateKeyPath)
        let passphrase = auth.passphrase
        for (let attempt = 0; ; attempt++) {
          const parsed = utils.parseKey(keyData, passphrase)
          if (!(parsed instanceof Error)) break
          const needsPass = /passphrase|encrypted|decrypt|bad decrypt/i.test(parsed.message)
          if (!needsPass) return fail(new Error(`Cannot read private key ${auth.privateKeyPath}: ${parsed.message}`))
          if (attempt >= MAX_SECRET_ATTEMPTS) return fail(new Error('Wrong passphrase for private key'))
          const ans = await deps.prompt({ kind: 'passphrase', keyPath: auth.privateKeyPath })
          if (!ans || ans.kind !== 'text') return fail(new AuthCancelledError())
          passphrase = ans.value
        }
        return { type: 'publickey', username, key: keyData, passphrase }
      }
      if (m === 'password') {
        if (knownPassword === undefined) {
          const ans = await deps.prompt({ kind: 'password', host, username })
          if (!ans || ans.kind !== 'text') return fail(new AuthCancelledError())
          knownPassword = ans.value
        }
        return { type: 'password', username, password: knownPassword }
      }
      if (m === 'keyboard-interactive') {
        return {
          type: 'keyboard-interactive',
          username,
          prompt: (
            name: string,
            instructions: string,
            _lang: string,
            prompts: { prompt: string; echo?: boolean }[],
            finish: (responses: string[]) => void
          ) => {
            if (prompts.length === 0) return finish([])
            // Auto-fill a single "Password:" prompt with the known password once.
            if (
              prompts.length === 1 &&
              knownPassword !== undefined &&
              !passwordUsedInKbd &&
              /password/i.test(prompts[0].prompt)
            ) {
              passwordUsedInKbd = true
              return finish([knownPassword])
            }
            void deps
              .prompt({
                kind: 'keyboard-interactive',
                host,
                name,
                instructions,
                prompts: prompts.map((p) => ({ prompt: p.prompt, echo: !!p.echo }))
              })
              .then((ans) => {
                if (!ans || ans.kind !== 'responses') {
                  authErrors.set(config, new AuthCancelledError())
                  // An empty answer makes the server fail this round; ssh2 then asks for the next method.
                  return finish(prompts.map(() => ''))
                }
                finish(ans.values)
              })
          }
        }
      }
    }
    return false
  }

  config.authHandler = ((methodsLeft: AuthenticationType[] | null, _partial: boolean | null, next: (m: unknown) => void) => {
    if (authErrors.get(config) instanceof AuthCancelledError) return next(false)
    nextMethod(methodsLeft).then(next, (err: Error) => next(fail(err)))
  }) as unknown as ConnectConfig['authHandler']

  return config
}
