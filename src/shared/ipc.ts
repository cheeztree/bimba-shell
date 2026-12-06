// Typed IPC contract shared by main, preload and renderer.
// Only channels listed here can cross the context bridge.

export type SessionId = string

export type AuthConfig =
  | { type: 'password'; password?: string }
  | { type: 'key'; privateKeyPath: string; passphrase?: string }
  | { type: 'agent'; agent?: 'auto' | 'openssh' | 'pageant' }
  | { type: 'keyboard-interactive' }

export interface ConnectOptions {
  host: string
  port: number
  username: string
  auth: AuthConfig
  /** Seconds between keepalive packets; 0 disables. */
  keepaliveInterval?: number
}

export type SessionStatus =
  | { state: 'connecting' }
  | { state: 'ready' }
  | { state: 'closed'; reason?: string }
  | { state: 'error'; message: string }

export interface HostKeyInfo {
  host: string
  port: number
  keyType: string
  /** OpenSSH-style "SHA256:<base64>" fingerprint. */
  fingerprint: string
}

export type PromptRequest =
  | { id: string; kind: 'hostkey-new'; key: HostKeyInfo }
  | { id: string; kind: 'hostkey-changed'; key: HostKeyInfo; knownFingerprint: string; knownKeyType: string }
  | { id: string; kind: 'password'; host: string; username: string }
  | { id: string; kind: 'passphrase'; keyPath: string }
  | {
      id: string
      kind: 'keyboard-interactive'
      host: string
      name: string
      instructions: string
      prompts: { prompt: string; echo: boolean }[]
    }

/** Answer to a prompt. `null` means the user cancelled. */
export type PromptAnswer =
  | null
  | { kind: 'confirm'; accept: boolean }
  | { kind: 'text'; value: string }
  | { kind: 'responses'; values: string[] }

/** Which file system a path belongs to. */
export type FsRef = { kind: 'local' } | { kind: 'remote'; sessionId: SessionId }

export type FileType = 'file' | 'dir' | 'link' | 'other'

export interface FileEntry {
  name: string
  /** Full path in the file system's own syntax (POSIX for remote, Windows for local). */
  path: string
  type: FileType
  size: number
  /** Modification time, ms since epoch. */
  mtime: number
  /** Permission bits (0o7777), if known. */
  mode?: number
  owner?: string
  group?: string
  /** For links: target path and what it points to. */
  linkTarget?: string
  targetType?: 'file' | 'dir' | 'broken'
  hidden: boolean
}

export interface DirListing {
  /** Canonical path of the folder. */
  path: string
  entries: FileEntry[]
  fetchedAt: number
}

export type ViewMode = 'terminal' | 'files'
export type FilesLayout = 'explorer' | 'commander'
export type DockSide = 'left' | 'right' | 'bottom' | 'hidden'

/** Layout is data, never hard-coded: every view can be moved, resized or hidden. */
export interface LayoutSettings {
  /** Where the SFTP panel sits next to the terminal. */
  sftpDock: DockSide
  /** Size of the SFTP panel (px, width or height depending on dock). */
  sftpSize: number
  filesLayout: FilesLayout
  /** Commander: which side shows the local panel. */
  commanderLocalSide: 'left' | 'right'
  /** Commander: share of the left panel (0..1). */
  commanderSplit: number
  showHidden: boolean
  /** Columns shown in file panels, in order. */
  columns: ColumnId[]
}

export type ColumnId = 'name' | 'size' | 'type' | 'mtime' | 'perms' | 'owner'

export interface Bookmark {
  label: string
  path: string
  /** 'local' or a remote host id like "user@host:port". */
  scope: string
}

export interface Settings {
  layout: LayoutSettings
  bookmarks: Bookmark[]
}

export const DEFAULT_SETTINGS: Settings = {
  layout: {
    sftpDock: 'right',
    sftpSize: 400,
    filesLayout: 'commander',
    commanderLocalSide: 'left',
    commanderSplit: 0.5,
    showHidden: false,
    columns: ['name', 'size', 'mtime', 'perms']
  },
  bookmarks: []
}

/** Request/response channels (ipcRenderer.invoke / ipcMain.handle). */
export interface InvokeChannels {
  'ssh:connect': (opts: ConnectOptions) => { sessionId: SessionId }
  'ssh:disconnect': (sessionId: SessionId) => void
  'term:open': (sessionId: SessionId, cols: number, rows: number) => void
  'prompt:respond': (id: string, answer: PromptAnswer) => void
  'app:info': () => { dataDir: string; portable: boolean; version: string }
  'dialog:openFile': (title: string) => string | null
  'fs:list': (ref: FsRef, path: string) => DirListing
  'fs:home': (ref: FsRef) => string
  'fs:stat': (ref: FsRef, path: string) => FileEntry
  'fs:mkdir': (ref: FsRef, path: string) => void
  'fs:rename': (ref: FsRef, from: string, to: string) => void
  'fs:delete': (ref: FsRef, paths: string[]) => void
  'fs:chmod': (ref: FsRef, paths: string[], mode: number, recursive: boolean) => void
  'fs:complete': (ref: FsRef, partial: string) => string[]
  'settings:get': () => Settings
  'settings:set': (settings: Settings) => void
  'ssh:hostId': (sessionId: SessionId) => string
}

/** Fire-and-forget channels renderer -> main (ipcRenderer.send). */
export interface SendChannels {
  'term:write': (sessionId: SessionId, data: string) => void
  'term:resize': (sessionId: SessionId, cols: number, rows: number) => void
}

/** Events main -> renderer (webContents.send). */
export interface EventChannels {
  'term:data': { sessionId: SessionId; data: string }
  'term:exit': { sessionId: SessionId; code: number | null }
  'ssh:status': { sessionId: SessionId; status: SessionStatus }
  'prompt:request': PromptRequest
}

export const INVOKE_CHANNELS = [
  'ssh:connect', 'ssh:disconnect', 'term:open', 'prompt:respond', 'app:info', 'dialog:openFile',
  'fs:list', 'fs:home', 'fs:stat', 'fs:mkdir', 'fs:rename', 'fs:delete', 'fs:chmod', 'fs:complete',
  'settings:get', 'settings:set', 'ssh:hostId'
] as const satisfies readonly (keyof InvokeChannels)[]
export const SEND_CHANNELS = ['term:write', 'term:resize'] as const satisfies readonly (keyof SendChannels)[]
export const EVENT_CHANNELS = ['term:data', 'term:exit', 'ssh:status', 'prompt:request'] as const satisfies readonly (keyof EventChannels)[]

export interface WorkbenchApi {
  invoke<K extends keyof InvokeChannels>(
    channel: K,
    ...args: Parameters<InvokeChannels[K]>
  ): Promise<Awaited<ReturnType<InvokeChannels[K]>>>
  send<K extends keyof SendChannels>(channel: K, ...args: Parameters<SendChannels[K]>): void
  /** Subscribe to an event; returns an unsubscribe function. */
  on<K extends keyof EventChannels>(channel: K, listener: (payload: EventChannels[K]) => void): () => void
}
