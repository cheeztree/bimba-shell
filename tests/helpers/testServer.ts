// In-process SSH server for integration tests (no Docker/WSL needed).
// Supports password, public key and keyboard-interactive (password + OTP) auth,
// a toy shell that echoes lines, and a few exec commands.
import { timingSafeEqual } from 'node:crypto'
import { promises as fsp } from 'node:fs'
import { join, posix } from 'node:path'
import net, { type AddressInfo } from 'node:net'
import ssh2, { type Connection, type ParsedKey, type ServerChannel } from 'ssh2'
import { attachSftp, type SftpBackendOptions } from './sftpServer.ts'

const { Server, utils } = ssh2

export interface TestServerOptions {
  username?: string
  password?: string
  /** If set, keyboard-interactive asks for password AND this OTP. */
  otp?: string
  /** OpenSSH public key accepted for publickey auth. */
  authorizedKey?: string
  /** If true, only keyboard-interactive is accepted (2FA server). */
  kbdOnly?: boolean
  hostKey?: string
  /** Enables the SFTP subsystem backed by a local folder. */
  sftp?: SftpBackendOptions
  /** Fixed port (default: random free port). */
  port?: number
  /** Port forwarding (direct-tcpip and tcpip-forward); default on. */
  forwarding?: boolean
  /** Accept X11 forwarding requests; default on. Shell commands "xtest" / "xtest-bad" open an X connection back. */
  x11?: boolean
  /**
   * tmux on the server (default on): "tmux new-session -A -s NAME" runs the toy shell in a session that
   * survives disconnection and is reattached by name. Shell commands: "count" (prints a tick every 300 ms), "stop".
   */
  tmux?: boolean
  /** Simulated round trip of a far-away server: the shell handles typed keys this many ms late. */
  latencyMs?: number
}

interface ToyShell {
  cwd: string
  line: string
  /** tmux session name; its output is kept for the next attach. */
  tmux?: string
  history: string
  out: ((s: string) => void) | null
  timer?: ReturnType<typeof setInterval>
  ticks: number
}
const newToyShell = (tmux?: string): ToyShell => ({ cwd: '/home/tester', line: '', tmux, history: '', out: null, ticks: 0 })
const toyPrompt = (st: ToyShell): string => `\x1b]7;file://testhost${encodeURI(st.cwd)}\x07$ `

export interface TestServer {
  port: number
  hostKey: string
  close(): Promise<void>
  /** Drops every client connection (to test reconnection). */
  dropClients(): void
}

function safeEq(a: string, b: string): boolean {
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  return ab.length === bb.length && timingSafeEqual(ab, bb)
}

/**
 * ed25519 key pair that ssh2 can parse back. ssh2's generator occasionally (~0.5%) emits a private key its own
 * parser rejects as "Malformed OpenSSH private key", which made tests flaky: regenerate until it round-trips.
 */
export function generateKeyPair(opts?: { passphrase: string; cipher: string; rounds: number }): { private: string; public: string } {
  for (let i = 0; i < 20; i++) {
    const pair = opts ? utils.generateKeyPairSync('ed25519', opts) : utils.generateKeyPairSync('ed25519')
    if (!(utils.parseKey(pair.private, opts?.passphrase) instanceof Error)) return pair
  }
  throw new Error('could not generate a parsable ed25519 key')
}

export function generateHostKey(): string {
  return generateKeyPair().private
}

export async function startTestServer(opts: TestServerOptions = {}): Promise<TestServer> {
  const username = opts.username ?? 'tester'
  const password = opts.password ?? 'secret'
  const hostKey = opts.hostKey ?? generateHostKey()
  const allowedKey = opts.authorizedKey ? (utils.parseKey(opts.authorizedKey) as ParsedKey) : null

  const clients = new Set<Connection>()
  const tmuxSessions = new Map<string, ToyShell>()
  const server = new Server({ hostKeys: [hostKey] }, (client: Connection) => {
    clients.add(client)
    const forwards = new Map<number, net.Server>()
    client.on('close', () => {
      clients.delete(client)
      for (const f of forwards.values()) f.close()
    })
    client.on('authentication', (ctx) => {
      if (!safeEq(ctx.username, username)) return ctx.reject()
      switch (ctx.method) {
        case 'password':
          if (opts.kbdOnly) return ctx.reject(['keyboard-interactive'])
          return safeEq(ctx.password, password) ? ctx.accept() : ctx.reject()
        case 'publickey': {
          if (opts.kbdOnly || !allowedKey) return ctx.reject()
          if (ctx.key.algo !== allowedKey.type || !ctx.key.data.equals(allowedKey.getPublicSSH())) return ctx.reject()
          if (!ctx.signature) return ctx.accept() // key query
          return allowedKey.verify(ctx.blob!, ctx.signature, ctx.hashAlgo) ? ctx.accept() : ctx.reject()
        }
        case 'keyboard-interactive': {
          const prompts = [{ prompt: 'Password: ', echo: false }]
          if (opts.otp) prompts.push({ prompt: 'Verification code: ', echo: true })
          return ctx.prompt(prompts, 'Login', 'Enter your credentials', (answers) => {
            const ok = safeEq(answers[0] ?? '', password) && (!opts.otp || safeEq(answers[1] ?? '', opts.otp))
            if (ok) ctx.accept()
            else ctx.reject()
          })
        }
        default:
          return ctx.reject()
      }
    })

    client.on('ready', () => {
      // -L / SOCKS: the client asks to reach host:port from here
      client.on('tcpip', (accept, reject, info) => {
        if (opts.forwarding === false) return reject()
        const sock = net.connect(info.destPort, info.destIP)
        sock.once('error', () => reject())
        sock.once('connect', () => {
          const ch = accept()
          sock.removeAllListeners('error')
          sock.on('error', () => ch.destroy())
          ch.on('error', () => sock.destroy())
          ch.on('close', () => sock.destroy())
          sock.on('close', () => ch.destroy())
          sock.pipe(ch).pipe(sock)
        })
      })
      // -R: listen here and send connections back through the client
      client.on('request', (accept, reject, name, info) => {
        if (name === 'cancel-tcpip-forward') {
          forwards.get(info.bindPort)?.close()
          forwards.delete(info.bindPort)
          return accept?.()
        }
        if (name !== 'tcpip-forward' || opts.forwarding === false) return reject?.()
        const srv = net.createServer((sock) => {
          client.forwardOut(info.bindAddr, port, sock.remoteAddress ?? '127.0.0.1', sock.remotePort ?? 0, (err, ch) => {
            if (err) return void sock.destroy()
            sock.on('error', () => ch.destroy())
            ch.on('close', () => sock.destroy())
            sock.on('close', () => ch.destroy())
            sock.pipe(ch).pipe(sock)
          })
        })
        let port = info.bindPort
        srv.once('error', () => reject?.())
        srv.listen(info.bindPort, info.bindAddr === 'localhost' ? '127.0.0.1' : info.bindAddr, () => {
          port = (srv.address() as AddressInfo).port
          forwards.set(port, srv)
          accept?.(port)
        })
      })
      client.on('session', (accept) => {
        const session = accept()
        let cols = 80
        let rows = 24
        let x11Cookie: string | null = null
        session.on('x11', (acceptX11, rejectX11, info) => {
          if (opts.x11 === false) return rejectX11?.()
          // ssh2 hands the cookie over as the raw bytes of its hex text
          const c = info.cookie as unknown as Buffer | string
          x11Cookie = Buffer.isBuffer(c) ? c.toString('latin1') : c
          acceptX11?.()
        })
        session.on('pty', (acceptPty, _reject, info) => {
          cols = info.cols
          rows = info.rows
          acceptPty?.()
        })
        session.on('window-change', (acceptWc, _reject, info) => {
          cols = info.cols
          rows = info.rows
          acceptWc?.()
        })
        /** Feeds a toy shell from a channel. With tmux the shell outlives the channel (state kept on the server). */
        const attach = (st: ToyShell, stream: ServerChannel, banner: string): void => {
          const writer = (s: string): void => void stream.write(s)
          st.out = writer
          stream.write(banner)
          const emit = (s: string): void => {
            if (st.tmux) st.history = (st.history + s).slice(-20000)
            st.out?.(s)
          }
          const prompt = (): string => `\x1b]7;file://testhost${encodeURI(st.cwd)}\x07$ `
          stream.on('close', () => {
            if (st.out === writer) st.out = null
            // without tmux the shell and its programs die with the connection
            if (!st.tmux) clearInterval(st.timer)
          })
          stream.on('data', (d: Buffer) => {
            if (opts.latencyMs) setTimeout(() => handle(d), opts.latencyMs)
            else handle(d)
          })
          const handle = (d: Buffer): void => {
            for (const ch of d.toString('utf8')) {
              if (ch !== '\r') {
                st.line += ch
                emit(ch)
                continue
              }
              const cmd = st.line.trim()
              st.line = ''
              if (cmd === 'xtest' || cmd === 'xtest-bad') {
                if (!x11Cookie) {
                  emit('\r\nno x11\r\n' + prompt())
                  continue
                }
                const cookie = Buffer.from(cmd === 'xtest' ? x11Cookie : 'ff'.repeat(16), 'hex')
                const name = Buffer.concat([Buffer.from('MIT-MAGIC-COOKIE-1', 'latin1'), Buffer.alloc(2)]) // padded to 20
                const head = Buffer.from([0x6c, 0, 11, 0, 0, 0, 18, 0, 16, 0, 0, 0])
                client.x11('127.0.0.1', 0, (err, xch) => {
                  if (err) return void emit('\r\nX-ERR\r\n')
                  xch.on('data', (xd: Buffer) => emit(`\r\nX-REPLY:${xd.toString()}\r\n`))
                  xch.on('close', () => emit('\r\nX-CLOSED\r\n'))
                  xch.write(Buffer.concat([head, name, cookie, Buffer.from('EXTRA')]))
                })
                emit('\r\n' + prompt())
                continue
              }
              if (cmd === 'exit') {
                emit('\r\nbye\r\n')
                clearInterval(st.timer)
                if (st.tmux) tmuxSessions.delete(st.tmux)
                stream.exit(0)
                stream.end()
                return
              }
              // a long-running program: prints a tick every 300 ms until "stop"
              if (cmd === 'count') {
                clearInterval(st.timer)
                st.timer = setInterval(() => emit(`tick ${++st.ticks}\r\n`), 300)
                emit('\r\n')
                continue
              }
              if (cmd === 'stop') {
                clearInterval(st.timer)
                emit('\r\n' + prompt())
                continue
              }
              let out = cmd === 'size' ? `${cols}x${rows}` : `you said: ${cmd}`
              let words: string[] = []
              try {
                words = shellWords(cmd)
              } catch {
                /* not a cd */
              }
              if (words[0] === 'cd') {
                const target = words.filter((w) => w !== '--')[1] ?? '/home/tester'
                st.cwd = target.startsWith('/') ? target : `${st.cwd.replace(/\/$/, '')}/${target}`
                out = ''
              }
              emit(`\r\n${out ? out + '\r\n' : ''}${prompt()}`)
            }
          }
        }
        session.on('shell', (acceptShell) => {
          const st = newToyShell()
          attach(st, acceptShell(), 'welcome àèìòù ✓\r\n' + toyPrompt(st))
        })
        session.on('sftp', (acceptSftp, rejectSftp) => {
          if (!opts.sftp) return rejectSftp()
          attachSftp(acceptSftp(), opts.sftp)
        })
        session.on('exec', (acceptExec, _reject, info) => {
          const tm = /tmux new-session -A -s ([A-Za-z0-9_-]+)/.exec(info.command)
          if (tm) {
            const stream = acceptExec()
            if (opts.tmux === false) {
              // what the wrapper in shared/tmux.ts prints before falling back to a login shell
              const st = newToyShell()
              // the message comes from the command itself, as the real sh would print it
              const msg = /"(tmux non trovato[^"]*)"/.exec(info.command)?.[1] ?? 'tmux?'
              return attach(st, stream, `\x1b[33m[tmux] ${msg}\x1b[0m\r\nwelcome àèìòù ✓\r\n` + toyPrompt(st))
            }
            const old = tmuxSessions.get(tm[1])
            const st = old ?? newToyShell(tm[1])
            tmuxSessions.set(tm[1], st)
            return attach(st, stream, old ? `[tmux ${tm[1]} riagganciata]\r\n${st.history}` : `[tmux ${tm[1]} nuova]\r\n` + toyPrompt(st))
          }
          const stream = acceptExec()
          void runExec(info.command, opts.sftp?.root).then(
            ({ out, err, code }) => {
              if (out) stream.write(out)
              if (err) stream.stderr.write(err)
              stream.exit(code)
              stream.end()
            },
            (e) => {
              stream.stderr.write(String((e as Error).message) + NL)
              stream.exit(1)
              stream.end()
            }
          )
        })
      })
    })
    client.on('error', () => {
      /* client went away */
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(opts.port ?? 0, '127.0.0.1', () => resolve())
  })
  const port = (server.address() as AddressInfo).port
  return {
    port,
    hostKey,
    close: () =>
      new Promise<void>((resolve) => {
        for (const c of clients) c.end()
        for (const t of tmuxSessions.values()) clearInterval(t.timer)
        server.close(() => resolve())
      }),
    dropClients: () => {
      for (const c of clients) c.end()
    }
  }
}

const NL = '\n'

/** Splits a command line written with POSIX single quotes into words; '&&' becomes its own token. */
export function shellWords(cmd: string): string[] {
  const out: string[] = []
  let cur: string | null = null
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]
    if (c === "'") {
      const end = cmd.indexOf("'", i + 1)
      if (end < 0) throw new Error('unterminated quote')
      cur = (cur ?? '') + cmd.slice(i + 1, end)
      i = end
    } else if (c === '\\') {
      cur = (cur ?? '') + cmd[++i]
    } else if (c === ' ' || c === '\t') {
      if (cur !== null) out.push(cur)
      cur = null
    } else if (c === '&' && cmd[i + 1] === '&' && cur === null) {
      out.push('&&')
      i++
    } else cur = (cur ?? '') + c
  }
  if (cur !== null) out.push(cur)
  return out
}

let monitorCalls = 0
/** What MONITOR_COMMAND prints on a small Linux box; counters grow at each call (CPU ~25%, ~1 Mb/s down). */
function fakeMonitorOutput(): string {
  const n = ++monitorCalls
  const busy = 1000 + n * 50
  const idle = 9000 + n * 150
  return [
    '@@stat',
    `cpu  ${busy} 0 0 ${idle} 0 0 0 0 0 0`,
    '@@mem',
    'MemTotal:        8131552 kB',
    'MemFree:          912340 kB',
    'MemAvailable:    3589120 kB',
    '@@net',
    'Inter-|   Receive                                                |  Transmit',
    ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
    `    lo: ${n * 999999} 10 0 0 0 0 0 0 ${n * 999999} 10 0 0 0 0 0 0`,
    `  eth0: ${100000 + n * 375000} 100 0 0 0 0 0 0 ${50000 + n * 37500} 80 0 0 0 0 0 0`,
    '@@up',
    '3542400.12 7000000.00',
    '@@host',
    'vmi-test',
    '@@who',
    'root     pts/0        2026-12-06 10:00 (10.0.0.1)',
    'root     pts/1        2026-12-06 10:05 (10.0.0.1)',
    'tester   pts/2        2026-12-06 10:06 (10.0.0.2)',
    '@@df',
    'Filesystem     1024-blocks     Used Available Capacity Mounted on',
    '/dev/sda1         41152736 10288184  28747000      26% /',
    '/dev/sda2           999320   149898    780610      15% /boot',
    '/dev/sdb1        103081248 61848748  36000000      63% /var/lib/data',
    ''
  ].join('\n')
}

/** Toy exec: echo, plus cp -a / mv [-f] / rm -rf on the SFTP root (for same-server copy tests). */
async function runExec(command: string, root: string | undefined): Promise<{ out: string; err: string; code: number }> {
  if (command.includes('echo @@stat')) return { out: fakeMonitorOutput(), err: '', code: 0 }
  const echo = /^echo (.*)$/.exec(command)
  if (echo) return { out: echo[1] + NL, err: '', code: 0 }
  if (!root) return { out: '', err: `unknown command: ${command}${NL}`, code: 127 }
  const local = (p: string): string => {
    if (!p.startsWith('/')) throw new Error(`relative path: ${p}`)
    return join(root, ...posix.normalize(p).split('/').filter(Boolean))
  }
  const isDirAt = (p: string): Promise<boolean> => fsp.stat(p).then((s) => s.isDirectory(), () => false)
  const cmds: string[][] = [[]]
  for (const w of shellWords(command)) {
    if (w === '&&') cmds.push([])
    else cmds[cmds.length - 1].push(w)
  }
  for (const argv of cmds) {
    const [name, ...rest] = argv
    const dd = rest.indexOf('--')
    if (dd < 0) return { out: '', err: `test server requires --${NL}`, code: 2 }
    const flags = rest.slice(0, dd).join(' ')
    const args = rest.slice(dd + 1)
    try {
      if (name === 'cp' && flags === '-a' && args.length === 2) {
        const [src, dst] = args
        if (src.endsWith('/.')) {
          await fsp.cp(local(src.slice(0, -2)), local(dst), { recursive: true, force: true, preserveTimestamps: true })
        } else {
          const into = (await isDirAt(local(dst))) && (await isDirAt(local(src)))
          await fsp.cp(local(src), into ? join(local(dst), posix.basename(src)) : local(dst), { recursive: true, force: true, preserveTimestamps: true })
        }
      } else if (name === 'mv' && args.length === 2 && (flags === '' || flags === '-f')) {
        const [src, dst] = args
        const into = await isDirAt(local(dst))
        await fsp.rename(local(src), into ? join(local(dst), posix.basename(src)) : local(dst))
      } else if (name === 'rm' && flags === '-rf' && args.length >= 1) {
        for (const a of args) {
          if (posix.normalize(a) === '/') return { out: '', err: `refusing /${NL}`, code: 1 }
          await fsp.rm(local(a), { recursive: true, force: true })
        }
      } else {
        return { out: '', err: `unknown command: ${command}${NL}`, code: 127 }
      }
    } catch (e) {
      return { out: '', err: `${name}: ${(e as Error).message}${NL}`, code: 1 }
    }
  }
  return { out: '', err: '', code: 0 }
}
