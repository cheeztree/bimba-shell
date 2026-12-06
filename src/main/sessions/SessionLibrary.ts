import { randomUUID } from 'node:crypto'
import type { ConnectOptions, FolderOp, ImportCandidate, SavedSession, SavedSessionInput, SavedState, SecretUpdate } from '@shared/ipc'
import { readJson, writeJsonAtomic } from '../storage/jsonFile'
import type { Vault } from '../storage/Vault'
import { isValidDisplay } from '../ssh/x11'
import { isValidTmuxName, tmuxNameFor } from '@shared/tmux'

/** sessions.json: saved sessions and folders. Never contains secrets (see Vault). */
interface SessionsFile {
  version: 1
  folders: string[]
  sessions: Omit<SavedSession, 'hasSecret'>[]
}

/** "a / b//c " -> "a/b/c" */
export function normalizeFolder(folder: string): string {
  return folder
    .split('/')
    .map((p) => p.trim())
    .filter(Boolean)
    .join('/')
}

const isInside = (folder: string, root: string): boolean => folder === root || folder.startsWith(root + '/')

/** Every ancestor of a folder, itself included: "a/b" -> ["a", "a/b"]. */
function withParents(folder: string): string[] {
  const parts = folder.split('/').filter(Boolean)
  return parts.map((_, i) => parts.slice(0, i + 1).join('/'))
}

const sameEndpoint = (a: { host: string; port: number; username: string }, b: { host: string; port: number; username: string }): boolean =>
  a.host.toLowerCase() === b.host.toLowerCase() && a.port === b.port && a.username === b.username

/** Auth methods whose secret can be stored (password, or the passphrase of a key). */
const takesSecret = (auth: SavedSession['auth']): boolean => auth.type === 'password' || auth.type === 'key'

export class SessionLibrary {
  private data: SessionsFile | null = null
  private writing: Promise<void> = Promise.resolve()

  constructor(
    private readonly path: string,
    private readonly vault: Vault
  ) {}

  async list(): Promise<SavedState> {
    const d = await this.load()
    const sessions = d.sessions.map((s) => ({ ...s, hasSecret: this.vault.has(s.id) }))
    const folders = [...new Set([...d.folders, ...d.sessions.flatMap((s) => withParents(s.folder))])].sort()
    return { folders, sessions }
  }

  async get(id: string): Promise<SavedSession> {
    const s = (await this.load()).sessions.find((x) => x.id === id)
    if (!s) throw new Error('Sessione non trovata')
    return { ...s, hasSecret: this.vault.has(s.id) }
  }

  async save(input: SavedSessionInput, secret: SecretUpdate): Promise<{ state: SavedState; id: string }> {
    const d = await this.load()
    const clean = validate(input)
    const existing = input.id ? d.sessions.find((x) => x.id === input.id) : undefined
    if (input.id && !existing) throw new Error('Sessione non trovata')
    const id = existing?.id ?? randomUUID()
    // Secrets first: if the vault is locked, nothing is saved and the UI asks to unlock.
    if (!takesSecret(clean.auth)) await this.vault.delete([id])
    else if (secret.kind === 'set') await this.vault.set(id, secret.value)
    else if (secret.kind === 'clear') await this.vault.delete([id])
    const record = { ...clean, id, lastUsed: existing?.lastUsed }
    d.sessions = existing ? d.sessions.map((x) => (x.id === id ? record : x)) : [...d.sessions, record]
    this.addFolder(d, clean.folder)
    await this.persist()
    return { state: await this.list(), id }
  }

  async remove(ids: string[]): Promise<SavedState> {
    const d = await this.load()
    d.sessions = d.sessions.filter((s) => !ids.includes(s.id))
    await this.vault.delete(ids)
    await this.persist()
    return this.list()
  }

  async move(ids: string[], folder: string): Promise<SavedState> {
    const d = await this.load()
    const f = normalizeFolder(folder)
    d.sessions = d.sessions.map((s) => (ids.includes(s.id) ? { ...s, folder: f } : s))
    this.addFolder(d, f)
    await this.persist()
    return this.list()
  }

  /** Copy of a session ("name (copia)"); the secret comes along only if the vault is unlocked. */
  async duplicate(id: string): Promise<SavedState> {
    const d = await this.load()
    const src = d.sessions.find((s) => s.id === id)
    if (!src) throw new Error('Sessione non trovata')
    const names = new Set(d.sessions.map((s) => s.name))
    let name = `${src.name} (copia)`
    for (let n = 2; names.has(name); n++) name = `${src.name} (copia ${n})`
    const copy = { ...src, id: randomUUID(), name, lastUsed: undefined }
    d.sessions.push(copy)
    const secret = this.vault.get(id)
    if (secret !== undefined) await this.vault.set(copy.id, secret)
    await this.persist()
    return this.list()
  }

  async folder(op: FolderOp): Promise<SavedState> {
    const d = await this.load()
    if (op.kind === 'create') {
      const f = normalizeFolder(op.path)
      if (!f) throw new Error('Nome cartella non valido')
      this.addFolder(d, f)
    } else if (op.kind === 'rename') {
      const from = normalizeFolder(op.from)
      const to = normalizeFolder(op.to)
      if (!from || !to) throw new Error('Nome cartella non valido')
      if (isInside(to, from) && to !== from) throw new Error('Una cartella non può stare dentro se stessa')
      const re = (f: string): string => (isInside(f, from) ? to + f.slice(from.length) : f)
      d.folders = [...new Set(d.folders.map(re))]
      d.sessions = d.sessions.map((s) => ({ ...s, folder: re(s.folder) }))
      this.addFolder(d, to)
    } else {
      const f = normalizeFolder(op.path)
      const gone = d.sessions.filter((s) => isInside(s.folder, f)).map((s) => s.id)
      d.folders = d.folders.filter((x) => !isInside(x, f))
      d.sessions = d.sessions.filter((s) => !gone.includes(s.id))
      await this.vault.delete(gone)
    }
    await this.persist()
    return this.list()
  }

  /** Options for SessionManager.connect, with the stored secret if the vault is unlocked. */
  async connectOptions(id: string, tmuxName?: string): Promise<{ opts: ConnectOptions; name: string }> {
    const s = await this.get(id)
    const secret = this.vault.get(id)
    const auth: ConnectOptions['auth'] =
      s.auth.type === 'password'
        ? { type: 'password', password: secret }
        : s.auth.type === 'key'
          ? { type: 'key', privateKeyPath: s.auth.privateKeyPath, passphrase: secret }
          : s.auth
    return { opts: { host: s.host, port: s.port, username: s.username, auth, keepaliveInterval: s.keepaliveInterval, ...(s.x11 ? { x11: s.x11 } : {}), ...(s.tmux ? { tmux: isValidTmuxName(tmuxName) ? tmuxName : tmuxNameFor(id) } : {}) }, name: s.name }
  }

  async touch(id: string): Promise<void> {
    const d = await this.load()
    const s = d.sessions.find((x) => x.id === id)
    if (s) {
      s.lastUsed = Date.now()
      await this.persist()
    }
  }

  /** Folders and sessions for an export file (no secrets, no "last used"). */
  async exportData(): Promise<{ folders: string[]; sessions: Omit<SavedSession, 'hasSecret' | 'lastUsed'>[] }> {
    const st = await this.list()
    return { folders: st.folders, sessions: st.sessions.map(({ hasSecret: _h, lastUsed: _l, ...s }) => s) }
  }

  /**
   * Adds sessions from an export file. One with the same name, host, port and user as a saved one is not
   * duplicated. Returns file id -> id here (new or existing) and which of them were added.
   */
  async importBackup(folders: string[], sessions: SavedSessionInput[]): Promise<{ idMap: Map<string, string>; added: Set<string>; skipped: number }> {
    const d = await this.load()
    const idMap = new Map<string, string>()
    const added = new Set<string>()
    let skipped = 0
    for (const f of folders.map(normalizeFolder).filter(Boolean)) this.addFolder(d, f)
    for (const s of sessions) {
      let clean: ReturnType<typeof validate>
      try {
        clean = validate(s)
      } catch {
        skipped++
        continue
      }
      const same = d.sessions.find((x) => sameEndpoint(x, clean) && x.name === clean.name)
      if (same) {
        if (s.id) idMap.set(s.id, same.id)
        skipped++
        continue
      }
      const id = randomUUID()
      d.sessions.push({ ...clean, id })
      if (clean.folder) this.addFolder(d, clean.folder)
      if (s.id) idMap.set(s.id, id)
      added.add(id)
    }
    await this.persist()
    return { idMap, added, skipped }
  }

  /** Mark candidates that already exist as saved sessions. */
  async markExisting(items: Omit<ImportCandidate, 'exists'>[]): Promise<ImportCandidate[]> {
    const d = await this.load()
    return items.map((c) => ({ ...c, exists: d.sessions.some((s) => sameEndpoint(s, c)) }))
  }

  async importSessions(items: ImportCandidate[]): Promise<SavedState> {
    const d = await this.load()
    for (const c of items) {
      if (d.sessions.some((s) => sameEndpoint(s, c))) continue
      const folder = c.source === 'putty' ? 'Importate/PuTTY' : 'Importate/ssh config'
      const clean = validate({ name: c.name, folder, host: c.host, port: c.port, username: c.username, auth: c.auth })
      d.sessions.push({ ...clean, id: randomUUID() })
      this.addFolder(d, folder)
    }
    await this.persist()
    return this.list()
  }

  private addFolder(d: SessionsFile, folder: string): void {
    for (const f of withParents(folder)) if (!d.folders.includes(f)) d.folders.push(f)
  }

  private async load(): Promise<SessionsFile> {
    if (!this.data) {
      const raw = await readJson<Partial<SessionsFile>>(this.path, {})
      this.data = {
        version: 1,
        folders: Array.isArray(raw.folders) ? raw.folders.map(normalizeFolder).filter(Boolean) : [],
        sessions: Array.isArray(raw.sessions) ? raw.sessions : []
      }
    }
    return this.data
  }

  private persist(): Promise<void> {
    const snapshot = JSON.parse(JSON.stringify(this.data)) as SessionsFile
    this.writing = this.writing.then(() => writeJsonAtomic(this.path, snapshot))
    return this.writing
  }
}

function validate(input: SavedSessionInput): Omit<SavedSession, 'id' | 'hasSecret' | 'lastUsed'> {
  const host = input.host.trim()
  if (!host) throw new Error("Manca l'host")
  const port = Math.trunc(Number(input.port))
  if (!(port >= 1 && port <= 65535)) throw new Error('Porta non valida')
  const auth = input.auth
  if (auth.type === 'key' && !auth.privateKeyPath.trim()) throw new Error('Manca il file della chiave privata')
  const username = input.username.trim()
  return {
    name: input.name.trim() || (username ? `${username}@${host}` : host),
    folder: normalizeFolder(input.folder),
    host,
    port,
    username,
    auth:
      auth.type === 'key'
        ? { type: 'key', privateKeyPath: auth.privateKeyPath.trim() }
        : auth.type === 'agent'
          ? { type: 'agent', agent: auth.agent ?? 'auto' }
          : { type: auth.type },
    keepaliveInterval: input.keepaliveInterval,
    ...(input.x11?.trim() ? { x11: validDisplay(input.x11) } : {}),
    ...(input.tmux === true ? { tmux: true } : {})
  }
}

function validDisplay(d: string): string {
  if (!isValidDisplay(d)) throw new Error(`Display X11 non valido: "${d.trim()}" (esempio: localhost:0)`)
  return d.trim()
}
