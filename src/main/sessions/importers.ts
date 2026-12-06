import { execFile } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import type { ImportCandidate, SavedAuth } from '@shared/ipc'

export type Candidate = Omit<ImportCandidate, 'exists'>

// ---------------------------------------------------------------------------
// ~/.ssh/config
// ---------------------------------------------------------------------------

interface Block {
  patterns: string[]
  options: [string, string[]][]
}

/** Split a config line into keyword + arguments ("Key value", "Key=value", quoted args). */
function tokenize(line: string): string[] {
  const out: string[] = []
  let cur = ''
  let quoted = false
  let has = false
  for (const ch of line) {
    if (ch === '"') {
      quoted = !quoted
      has = true
    } else if (!quoted && (ch === ' ' || ch === '\t' || (ch === '=' && out.length === 0))) {
      if (has) out.push(cur)
      cur = ''
      has = false
    } else if (!quoted && ch === '#' && !has) {
      break
    } else {
      cur += ch
      has = true
    }
  }
  if (has) out.push(cur)
  return out
}

function globToRegExp(glob: string): RegExp {
  const re = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  return new RegExp(`^${re}$`, 'i')
}

/** OpenSSH Host matching: any positive pattern matches and no negated one does. */
function hostMatches(patterns: string[], alias: string): boolean {
  let ok = false
  for (const p of patterns) {
    if (p.startsWith('!')) {
      if (globToRegExp(p.slice(1)).test(alias)) return false
    } else if (globToRegExp(p).test(alias)) ok = true
  }
  return ok
}

export interface SshConfigEnv {
  home: string
  localUser: string
  /** Contents of an Include'd file (absolute path), or null if missing. */
  readFile: (path: string) => Promise<string | null>
  /** Files matching a glob in Include (only '*' / '?' in the last path segment). */
  glob: (pattern: string) => Promise<string[]>
  exists: (path: string) => boolean
}

async function parseBlocks(text: string, env: SshConfigEnv, depth: number, blocks: Block[]): Promise<void> {
  let current = blocks.at(-1)!
  for (const raw of text.split(/\r?\n/)) {
    const t = tokenize(raw.trim())
    if (!t.length) continue
    const key = t[0].toLowerCase()
    const args = t.slice(1)
    if (key === 'host') {
      current = { patterns: args, options: [] }
      blocks.push(current)
    } else if (key === 'match') {
      // Match conditions aren't evaluated: its options apply to nobody.
      current = { patterns: [], options: [] }
      blocks.push(current)
    } else if (key === 'include' && depth < 8) {
      for (const a of args) {
        const p = expandTilde(a, env.home)
        const abs = isAbsolute(p) ? p : join(env.home, '.ssh', p)
        const files = /[*?]/.test(basename(abs)) ? await env.glob(abs) : [abs]
        for (const f of files) {
          const inc = await env.readFile(f)
          if (inc !== null) await parseBlocks(inc, env, depth + 1, blocks)
        }
        current = blocks.at(-1)!
      }
    } else {
      current.options.push([key, args])
    }
  }
}

const expandTilde = (p: string, home: string): string => (p === '~' ? home : p.startsWith('~/') || p.startsWith('~\\') ? join(home, p.slice(2)) : p)

export async function parseSshConfig(text: string, env: SshConfigEnv): Promise<Candidate[]> {
  // Options before the first Host line apply to every host.
  const blocks: Block[] = [{ patterns: ['*'], options: [] }]
  await parseBlocks(text, env, 0, blocks)

  const aliases: string[] = []
  for (const b of blocks) for (const p of b.patterns) if (!/[*?!]/.test(p) && !aliases.includes(p)) aliases.push(p)

  const out: Candidate[] = []
  for (const alias of aliases) {
    // First obtained value wins (IdentityFile accumulates).
    const opts = new Map<string, string>()
    const identities: string[] = []
    for (const b of blocks) {
      if (!hostMatches(b.patterns, alias)) continue
      for (const [k, args] of b.options) {
        if (!args.length) continue
        if (k === 'identityfile') identities.push(args[0])
        else if (!opts.has(k)) opts.set(k, args[0])
      }
    }
    const hostName = (opts.get('hostname') ?? alias).replace(/%h/g, alias)
    const port = Number(opts.get('port') ?? 22) || 22
    const user = opts.get('user') ?? env.localUser
    const expand = (p: string): string =>
      expandTilde(p, env.home)
        .replace(/%d/g, env.home)
        .replace(/%u/g, env.localUser)
        .replace(/%r/g, user)
        .replace(/%h/g, hostName)
        .replace(/%%/g, '%')
    const ids = identities.map(expand).filter((p) => p.toLowerCase() !== 'none')
    let auth: SavedAuth
    const key = ids.find(env.exists) ?? ids[0] ?? defaultKeys(env).find(env.exists)
    if (key) auth = { type: 'key', privateKeyPath: key }
    else if (opts.get('identityagent') || opts.get('forwardagent') === 'yes') auth = { type: 'agent', agent: 'auto' }
    else auth = { type: 'password' }
    out.push({ source: 'ssh-config', name: alias, host: hostName, port, username: user, auth })
  }
  return out
}

const defaultKeys = (env: SshConfigEnv): string[] => ['id_ed25519', 'id_ecdsa', 'id_rsa'].map((k) => join(env.home, '.ssh', k))

export function nodeSshConfigEnv(): SshConfigEnv {
  const home = homedir()
  return {
    home,
    localUser: userInfo().username,
    readFile: (p) => fs.readFile(p, 'utf8').catch(() => null),
    glob: async (pattern) => {
      const dir = dirname(pattern)
      const re = globToRegExp(basename(pattern))
      const names = await fs.readdir(dir).catch(() => [] as string[])
      return names.filter((n) => re.test(n)).sort().map((n) => join(dir, n))
    },
    exists: (p) => existsSync(p)
  }
}

export async function scanSshConfig(env = nodeSshConfigEnv()): Promise<Candidate[]> {
  const text = await env.readFile(join(env.home, '.ssh', 'config'))
  return text === null ? [] : parseSshConfig(text, env)
}

// ---------------------------------------------------------------------------
// PuTTY (HKCU\Software\SimonTatham\PuTTY\Sessions)
// ---------------------------------------------------------------------------

const PUTTY_KEY = 'HKCU\\Software\\SimonTatham\\PuTTY\\Sessions'

/** PuTTY stores session names %XX-encoded. */
function puttyName(enc: string): string {
  try {
    return decodeURIComponent(enc)
  } catch {
    return enc
  }
}

/** Parse the output of `reg query <PUTTY_KEY> /s`. */
export function parsePuttyReg(output: string): Candidate[] {
  const sessions = new Map<string, Map<string, string>>()
  let cur: Map<string, string> | null = null
  for (const line of output.split(/\r?\n/)) {
    if (/^HKEY_/i.test(line)) {
      const i = line.toLowerCase().indexOf('\\sessions\\')
      cur = i >= 0 ? new Map() : null
      if (cur) sessions.set(puttyName(line.slice(i + '\\sessions\\'.length).trim()), cur)
      continue
    }
    const m = /^\s+(\S+)\s+(REG_\w+)\s*(.*)$/.exec(line)
    if (!m || !cur) continue
    const [, name, type, value] = m
    cur.set(name.toLowerCase(), type === 'REG_DWORD' ? String(parseInt(value, 16)) : value.trim())
  }

  const out: Candidate[] = []
  for (const [name, v] of sessions) {
    if (name === 'Default Settings') continue
    const protocol = (v.get('protocol') ?? 'ssh').toLowerCase()
    if (protocol !== 'ssh') continue
    let host = v.get('hostname') ?? ''
    let user = v.get('username') ?? ''
    const at = host.lastIndexOf('@')
    if (at > 0) {
      user = user || host.slice(0, at)
      host = host.slice(at + 1)
    }
    if (!host) continue
    const port = Number(v.get('portnumber')) || 22
    const keyFile = v.get('publickeyfile') ?? ''
    const auth: SavedAuth = keyFile ? { type: 'key', privateKeyPath: keyFile } : { type: 'password' }
    out.push({ source: 'putty', name, host, port, username: user, auth })
  }
  return out
}

export function scanPutty(): Promise<Candidate[]> {
  if (process.platform !== 'win32') return Promise.resolve([])
  return new Promise((resolve) => {
    execFile('reg', ['query', PUTTY_KEY, '/s'], { windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      // exit code 1 = key not found (PuTTY never used)
      resolve(err ? [] : parsePuttyReg(stdout))
    })
  })
}
