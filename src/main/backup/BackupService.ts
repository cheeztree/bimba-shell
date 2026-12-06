// Export / import of saved servers and configuration as one JSON file, to move them to another PC or keep
// a copy. Passwords travel only if asked, encrypted with a password chosen for the file (not the master
// password). Import adds to what is there: nothing already saved is overwritten or deleted.
import type { Bookmark, SavedSession, SavedSessionInput, Settings } from '@shared/ipc'
import type { Macro } from '@shared/macros'
import type { Tunnel } from '@shared/tunnels'
import type { KnownHostEntry } from '../ssh/hostKeys'
import type { BackupSummary, ExportOptions, ImportOptions, ImportReport } from '@shared/backup'
import { openWithPassword, sealWithPassword, type KdfParams, type SealedSecrets } from '../storage/Vault'

export const BACKUP_FORMAT = 'ssh-workbench-backup'

export interface BackupFile {
  format: typeof BACKUP_FORMAT
  version: 1
  exportedAt: string
  folders: string[]
  sessions: Omit<SavedSession, 'hasSecret' | 'lastUsed'>[]
  tunnels?: Tunnel[]
  macros?: Macro[]
  bookmarks?: Bookmark[]
  settings?: Pick<Settings, 'layout' | 'transfers' | 'editor'>
  knownHosts?: Record<string, KnownHostEntry>
  /** Session id -> password / passphrase, encrypted with the file's password. */
  secrets?: SealedSecrets
}

export interface BackupDeps {
  library: {
    exportData(): Promise<{ folders: string[]; sessions: Omit<SavedSession, 'hasSecret' | 'lastUsed'>[] }>
    importBackup(folders: string[], sessions: SavedSessionInput[]): Promise<{ idMap: Map<string, string>; added: Set<string>; skipped: number }>
    list(): Promise<{ sessions: { host: string; port: number; username: string; name: string }[] }>
  }
  vault: {
    status(): Promise<{ state: 'none' | 'locked' | 'unlocked' }>
    secretsFor(ids: string[]): Record<string, string>
    set(id: string, secret: string): Promise<void>
  }
  tunnels: { list(): Promise<{ tunnels: Tunnel[] }>; importTunnels(list: Tunnel[], ids: Map<string, string>): Promise<number> }
  macros: { list(): Promise<Macro[]>; importMacros(list: Macro[]): Promise<number> }
  knownHosts: { all(): Promise<Record<string, KnownHostEntry>>; merge(e: Record<string, KnownHostEntry>): Promise<number> }
  settings: { get(): Promise<Settings>; set(s: Settings): Promise<void> }
  kdf?: KdfParams
}

const arr = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : [])
const sameSession = (a: { host: string; port: number; username: string; name: string }, b: { host: string; port: number; username: string; name: string }): boolean =>
  a.host.toLowerCase() === b.host.toLowerCase() && a.port === b.port && a.username === b.username && a.name === b.name

/** Reads and checks an export file; throws with a readable message if it isn't one. */
export function parseBackup(text: string): BackupFile {
  let raw: Partial<BackupFile>
  try {
    raw = JSON.parse(text.replace(/^﻿/, '')) as Partial<BackupFile>
  } catch {
    throw new Error('Il file non è un backup di SSH Workbench (JSON non valido)')
  }
  if (raw?.format !== BACKUP_FORMAT) throw new Error('Il file non è un backup di SSH Workbench')
  if (raw.version !== 1) throw new Error(`Versione del backup non supportata (${String(raw.version)}): aggiorna SSH Workbench`)
  const sessions = arr<BackupFile['sessions'][number]>(raw.sessions).filter(
    (s) => s && typeof s.host === 'string' && typeof s.username === 'string' && typeof s.port === 'number' && s.auth && typeof s.auth.type === 'string'
  )
  const s = raw.secrets
  const secrets =
    s && typeof s.iv === 'string' && typeof s.tag === 'string' && typeof s.ct === 'string' && s.kdf && typeof s.kdf.salt === 'string' ? s : undefined
  return {
    format: BACKUP_FORMAT,
    version: 1,
    exportedAt: typeof raw.exportedAt === 'string' ? raw.exportedAt : '',
    folders: arr<string>(raw.folders).filter((f) => typeof f === 'string'),
    sessions: sessions.map((x) => ({ ...x, name: typeof x.name === 'string' ? x.name : '', folder: typeof x.folder === 'string' ? x.folder : '' })),
    tunnels: arr<Tunnel>(raw.tunnels),
    macros: arr<Macro>(raw.macros),
    bookmarks: arr<Bookmark>(raw.bookmarks).filter((b) => b && typeof b.path === 'string' && typeof b.scope === 'string'),
    settings: raw.settings && typeof raw.settings === 'object' ? raw.settings : undefined,
    knownHosts: raw.knownHosts && typeof raw.knownHosts === 'object' ? raw.knownHosts : undefined,
    secrets
  }
}

export class BackupService {
  constructor(private readonly deps: BackupDeps) {}

  async build(opts: ExportOptions): Promise<BackupFile> {
    const { folders, sessions } = await this.deps.library.exportData()
    const file: BackupFile = { format: BACKUP_FORMAT, version: 1, exportedAt: new Date().toISOString(), folders, sessions }
    if (opts.tunnels) file.tunnels = (await this.deps.tunnels.list()).tunnels
    if (opts.macros) file.macros = await this.deps.macros.list()
    const settings = opts.bookmarks || opts.settings ? await this.deps.settings.get() : null
    if (settings && opts.bookmarks) file.bookmarks = settings.bookmarks
    if (settings && opts.settings) file.settings = { layout: settings.layout, transfers: settings.transfers, editor: settings.editor }
    if (opts.knownHosts) file.knownHosts = await this.deps.knownHosts.all()
    if (opts.password !== undefined) {
      const st = await this.deps.vault.status()
      if (st.state === 'locked') throw new Error('Sblocca le password salvate (master password) per esportarle')
      const secrets = st.state === 'unlocked' ? this.deps.vault.secretsFor(sessions.map((s) => s.id)) : {}
      file.secrets = await sealWithPassword(opts.password, secrets, this.deps.kdf)
    }
    return file
  }

  async summary(file: BackupFile): Promise<BackupSummary> {
    const here = (await this.deps.library.list()).sessions
    return {
      exportedAt: file.exportedAt,
      folders: file.folders.length,
      sessions: file.sessions.length,
      existing: file.sessions.filter((s) => here.some((h) => sameSession(h, s))).length,
      tunnels: file.tunnels?.length ?? 0,
      macros: file.macros?.length ?? 0,
      bookmarks: file.bookmarks?.length ?? 0,
      settings: !!file.settings,
      knownHosts: Object.keys(file.knownHosts ?? {}).length,
      secrets: !!file.secrets
    }
  }

  async apply(file: BackupFile, opts: ImportOptions): Promise<ImportReport> {
    // passwords first: a wrong file password or a locked vault stops the import before anything changes
    let secrets: Record<string, string> = {}
    if (file.secrets && opts.password !== undefined) {
      const st = await this.deps.vault.status()
      if (st.state === 'none') throw new Error('Per importare le password imposta prima una master password (lucchetto in basso nella barra laterale)')
      if (st.state === 'locked') throw new Error('Sblocca prima le password salvate con la master password')
      const opened = await openWithPassword(opts.password, file.secrets)
      if (!opened) throw new Error('Password del file errata')
      secrets = opened
    }
    const { idMap, added, skipped } = await this.deps.library.importBackup(
      file.folders,
      file.sessions.map((s) => ({ ...s }))
    )
    let secretCount = 0
    for (const [fileId, id] of idMap) {
      const secret = secrets[fileId]
      if (secret === undefined || !added.has(id)) continue
      await this.deps.vault.set(id, secret)
      secretCount++
    }
    const tunnels = file.tunnels?.length ? await this.deps.tunnels.importTunnels(file.tunnels, idMap) : 0
    const macros = file.macros?.length ? await this.deps.macros.importMacros(file.macros) : 0
    const knownHosts = file.knownHosts ? await this.deps.knownHosts.merge(file.knownHosts) : 0
    let bookmarks = 0
    let settingsApplied = false
    if (file.bookmarks?.length || (opts.settings && file.settings)) {
      const cur = await this.deps.settings.get()
      const next: Settings = { ...cur, bookmarks: [...cur.bookmarks] }
      for (const b of file.bookmarks ?? []) {
        if (next.bookmarks.some((x) => x.scope === b.scope && x.path === b.path)) continue
        next.bookmarks.push({ label: typeof b.label === 'string' ? b.label : b.path, path: b.path, scope: b.scope })
        bookmarks++
      }
      if (opts.settings && file.settings) {
        const s = file.settings
        if (s.layout && typeof s.layout === 'object') next.layout = { ...cur.layout, ...s.layout }
        if (s.transfers && typeof s.transfers === 'object') next.transfers = { ...cur.transfers, ...s.transfers }
        if (s.editor && typeof s.editor === 'object') next.editor = { ...cur.editor, ...s.editor }
        settingsApplied = true
      }
      await this.deps.settings.set(next)
    }
    return { sessionsAdded: added.size, sessionsSkipped: skipped, secrets: secretCount, tunnels, macros, bookmarks, knownHosts, settings: settingsApplied }
  }
}
