// In-process SSH server for integration tests (no Docker/WSL needed).
// Supports password, public key and keyboard-interactive (password + OTP) auth,
// a toy shell that echoes lines, and a few exec commands.
import { timingSafeEqual } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import ssh2, { type Connection, type ParsedKey } from 'ssh2'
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
}

export interface TestServer {
  port: number
  hostKey: string
  close(): Promise<void>
}

function safeEq(a: string, b: string): boolean {
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  return ab.length === bb.length && timingSafeEqual(ab, bb)
}

export function generateHostKey(): string {
  return utils.generateKeyPairSync('ed25519').private
}

export async function startTestServer(opts: TestServerOptions = {}): Promise<TestServer> {
  const username = opts.username ?? 'tester'
  const password = opts.password ?? 'secret'
  const hostKey = opts.hostKey ?? generateHostKey()
  const allowedKey = opts.authorizedKey ? (utils.parseKey(opts.authorizedKey) as ParsedKey) : null

  const server = new Server({ hostKeys: [hostKey] }, (client: Connection) => {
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
      client.on('session', (accept) => {
        const session = accept()
        let cols = 80
        let rows = 24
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
        session.on('shell', (acceptShell) => {
          const stream = acceptShell()
          let line = ''
          let cwd = '/home/tester'
          // OSC 7 like a configured bash prompt, so "follow terminal" can be tested
          const prompt = (): string => `\x1b]7;file://testhost${encodeURI(cwd)}\x07$ `
          stream.write('welcome àèìòù ✓\r\n' + prompt())
          stream.on('data', (d: Buffer) => {
            for (const ch of d.toString('utf8')) {
              if (ch === '\r') {
                const cmd = line
                line = ''
                if (cmd === 'exit') {
                  stream.write('\r\nbye\r\n')
                  stream.exit(0)
                  stream.end()
                  return
                }
                let out = cmd === 'size' ? `${cols}x${rows}` : `you said: ${cmd}`
                const cd = /^cd\s+(.+)$/.exec(cmd)
                if (cd) {
                  cwd = cd[1].startsWith('/') ? cd[1] : `${cwd.replace(/\/$/, '')}/${cd[1]}`
                  out = ''
                }
                stream.write(`\r\n${out ? out + '\r\n' : ''}${prompt()}`)
              } else {
                line += ch
                stream.write(ch)
              }
            }
          })
        })
        session.on('sftp', (acceptSftp, rejectSftp) => {
          if (!opts.sftp) return rejectSftp()
          attachSftp(acceptSftp(), opts.sftp)
        })
        session.on('exec', (acceptExec, _reject, info) => {
          const stream = acceptExec()
          const m = /^echo (.*)$/.exec(info.command)
          if (m) {
            stream.write(m[1] + '\n')
            stream.exit(0)
          } else {
            stream.stderr.write(`unknown command: ${info.command}\n`)
            stream.exit(127)
          }
          stream.end()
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
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  }
}
