import type { RestoreState } from './restore'
import type { BackupSummary, ExportOptions, ImportOptions, ImportReport } from './backup'
import type { MonitorStats } from './monitor'
import type { Macro, MacroInput } from './macros'
import type { Tunnel, TunnelInput, TunnelState } from './tunnels'
import type { SearchQuery, SearchUpdate } from './search'
import type { SyncAction, SyncExecuteResult, SyncOptions, SyncWatch } from './sync'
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
  /** X11 forwarding to this X display on the PC (e.g. "localhost:0"); missing = off. */
  x11?: string
  /** Run the terminal inside this tmux session on the server (reattached on reconnect). */
  tmux?: string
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
  | {
      id: string
      kind: 'conflict'
      name: string
      source: ConflictSide
      target: ConflictSide
      /** Where source/target live, for the dialog ('Questo PC', 'user@host'). */
      sourceLabel: string
      targetLabel: string
    }
  | {
      id: string
      kind: 'edit-conflict'
      name: string
      remotePath: string
      host: string
      /** The remote file as it is now, and as we last read or wrote it. */
      remote: { size: number; mtime: number }
      known: { size: number; mtime: number }
    }

export interface ConflictSide {
  path: string
  size: number
  mtime: number
  dir: boolean
}

export type ConflictChoice = 'overwrite' | 'skip' | 'rename' | 'newer'

/** Answer to a prompt. `null` means the user cancelled. */
export type PromptAnswer =
  | null
  | { kind: 'confirm'; accept: boolean }
  | { kind: 'text'; value: string }
  | { kind: 'responses'; values: string[] }
  | { kind: 'conflict'; action: ConflictChoice; applyToAll: boolean }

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
  /** Columns shown in the Files view panels, in order. */
  columns: ColumnId[]
  /** Columns of the SFTP panel next to the terminal, in order. */
  dockColumns: ColumnId[]
  /** Saved-sessions sidebar. */
  sidebarVisible: boolean
  sidebarWidth: number
  /** Side of the window the sidebar sits on (drag its title to move it). */
  sidebarSide: 'left' | 'right'
  /** Sidebar folders shown collapsed. */
  collapsedFolders: string[]
  /** Sidebar content: saved sessions or macros. */
  sidebarTab: 'sessions' | 'macros' | 'tunnels'
  /** Color theme: dark or light (nothing else). */
  theme: 'dark' | 'light'
  /** Server monitoring bar under each session (CPU, RAM, network, disks). */
  monitorBar: boolean
  /** Transfer queue panel at the bottom of the window: expanded or just the summary bar. */
  queueOpen: boolean
  queueHeight: number
  /** Transfer queue at the bottom of the window or at the top, under the tabs. */
  queueSide: 'bottom' | 'top'
}

export type ColumnId = 'name' | 'size' | 'type' | 'mtime' | 'perms' | 'owner' | 'group'

export interface Bookmark {
  label: string
  path: string
  /** 'local' or a remote host id like "user@host:port". */
  scope: string
}

export interface TransferSettings {
  /** Queue items running at the same time (each on its own SFTP connection). */
  maxParallel: number
  /** Automatic retries after a network error (0 = off). */
  autoRetry: number
  /** Transfer to "<name>.wbpart" and rename at the end (WinSCP: "transfer to temporary filename"). */
  tempName: boolean
  /** Download folders compressed (tar.gz made on the server, extracted here while it arrives). */
  compress: boolean
}

export interface EditorSettings {
  /** Executable of the external editor; empty = the program Windows associates with the file type. */
  path: string
}

export interface TerminalSettings {
  /**
   * Predictive local echo (see shared/predictEcho.ts): typed keys show up before the server echoes them.
   * auto = only when the measured echo time is noticeable (far-away servers); on = always; off = never.
   */
  predictiveEcho: 'auto' | 'on' | 'off'
}

export interface Settings {
  layout: LayoutSettings
  bookmarks: Bookmark[]
  transfers: TransferSettings
  editor: EditorSettings
  terminal: TerminalSettings
}

export const DEFAULT_SETTINGS: Settings = {
  layout: {
    sftpDock: 'right',
    sftpSize: 400,
    filesLayout: 'commander',
    commanderLocalSide: 'left',
    commanderSplit: 0.5,
    showHidden: false,
    columns: ['name', 'size', 'mtime', 'perms'],
    dockColumns: ['name', 'size', 'mtime'],
    sidebarVisible: true,
    sidebarWidth: 250,
    sidebarSide: 'left',
    collapsedFolders: [],
    sidebarTab: 'sessions',
    theme: 'dark',
    monitorBar: true,
    queueOpen: false,
    queueHeight: 220,
    queueSide: 'bottom'
  },
  bookmarks: [],
  transfers: { maxParallel: 2, autoRetry: 3, tempName: true, compress: false },
  editor: { path: '' },
  terminal: { predictiveEcho: 'auto' }
}

/** Result of Ctrl+V. */
export type PasteOutcome =
  /** Files were added to the transfer queue. */
  | { kind: 'queued'; jobId: string }
  /** The clipboard held a path as text: open it. */
  | { kind: 'navigate'; target: 'local' | 'remote'; path: string }
  | { kind: 'empty' }

/** A copy/move/download: from Ctrl+V, drag & drop, or staging remote files for Explorer. */
export interface TransferRequest {
  source: FsRef
  paths: string[]
  target: FsRef
  destDir: string
  move: boolean
}

export type QueueState = 'queued' | 'running' | 'paused' | 'retrying' | 'done' | 'error' | 'cancelled'

/** One row of the transfer queue (main -> renderer). */
export interface QueueItem {
  id: string
  title: string
  /** up = upload, down = download, remote = server to server, local = on this PC. */
  direction: 'up' | 'down' | 'remote' | 'local'
  move: boolean
  sourceLabel: string
  targetLabel: string
  destDir: string
  state: QueueState
  bytesDone: number
  bytesTotal: number
  filesDone: number
  filesTotal: number
  current?: string
  /** Bytes per second, smoothed. */
  speed: number
  /** 1-based attempt number; > 1 after automatic retries. */
  attempt: number
  maxAttempts: number
  /** When state is 'retrying': ms epoch of the next attempt. */
  retryAt?: number
  error?: string
  /** Per-file problems of the last attempt. */
  errors: { path: string; message: string }[]
  skipped: number
  /** Folders to refresh in the panels when the item finishes. */
  refresh: { ref: FsRef; path: string }[]
  /** How the remote side is reached: own SSH connection, or an extra channel on the main one. */
  via?: 'connection' | 'channel'
  /** Copied by another program (Explorer reading the files pasted or dropped there): only cancel. */
  external?: boolean
}

/** A remote file open in the external editor: every save is uploaded back. */
export interface EditedFile {
  id: string
  sessionId: SessionId
  /** "user@host:port" */
  host: string
  remotePath: string
  name: string
  localPath: string
  /**
   * watching = waiting for saves; uploading; error = last upload failed (retried at the next save or
   * with "Carica ora"); closed = the session ended (the local copy is kept until the entry is removed).
   */
  state: 'opening' | 'watching' | 'uploading' | 'error' | 'closed'
  uploads: number
  lastUpload?: number
  /** Saved locally but not on the server yet. */
  pending: boolean
  error?: string
}

export type QueueAction = 'pause' | 'resume' | 'cancel' | 'retry' | 'up' | 'down' | 'remove'

/** Auth method of a saved session: never contains secrets (those live in the vault). */
export type SavedAuth =
  | { type: 'password' }
  | { type: 'key'; privateKeyPath: string }
  | { type: 'agent'; agent?: 'auto' | 'openssh' | 'pageant' }
  | { type: 'keyboard-interactive' }

export interface SavedSession {
  id: string
  name: string
  /** Folder path with '/' separators ('' = top level), e.g. "Clienti/Rossi". */
  folder: string
  host: string
  port: number
  username: string
  auth: SavedAuth
  keepaliveInterval?: number
  /** X11 forwarding to this X display on the PC (e.g. "localhost:0"); missing = off. */
  x11?: string
  /** Keep the terminal alive on the server with tmux. */
  tmux?: boolean
  /** A password / passphrase for this session is stored in the vault. */
  hasSecret: boolean
  lastUsed?: number
}

/** What the editor sends: the saved fields without the computed ones. */
export type SavedSessionInput = Omit<SavedSession, 'id' | 'hasSecret' | 'lastUsed'> & { id?: string }

/** Password (auth password) or key passphrase to store with a session. */
export type SecretUpdate = { kind: 'keep' } | { kind: 'set'; value: string } | { kind: 'clear' }

export interface SavedState {
  folders: string[]
  sessions: SavedSession[]
}

export type FolderOp =
  | { kind: 'create'; path: string }
  | { kind: 'rename'; from: string; to: string }
  /** Deletes the folder, its subfolders and every session inside. */
  | { kind: 'delete'; path: string }

export interface VaultStatus {
  /** none = no master password yet; locked = exists but not unlocked in this run. */
  state: 'none' | 'locked' | 'unlocked'
  /** The key is kept for this Windows user on this PC (unlocks at startup without asking). */
  remembered: boolean
  /** Number of sessions with a stored secret (known only when unlocked). */
  secrets: number
}

export interface ImportCandidate {
  source: 'ssh-config' | 'putty'
  name: string
  host: string
  port: number
  username: string
  auth: SavedAuth
  /** A saved session with the same user/host/port already exists. */
  exists: boolean
}

export interface ClipboardStatus {
  /** What a Ctrl+V would paste right now. */
  source: 'internal' | 'explorer' | 'none'
  count: number
  move: boolean
  /** False if the native clipboard addon could not be loaded or the clipboard can't be opened. */
  native: boolean
}

/** Request/response channels (ipcRenderer.invoke / ipcMain.handle). */
export interface InvokeChannels {
  'ssh:connect': (opts: ConnectOptions) => { sessionId: SessionId }
  'ssh:disconnect': (sessionId: SessionId) => void
  'term:open': (sessionId: SessionId, cols: number, rows: number) => void
  'prompt:respond': (id: string, answer: PromptAnswer) => void
  /** Tabs open when the app was last closed (no secrets). */
  'restore:get': () => RestoreState
  'restore:set': (state: RestoreState) => void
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
  /** Ctrl+C / Ctrl+X on files. Local files also go to the Windows clipboard (CF_HDROP). */
  'clip:copy': (ref: FsRef, paths: string[], move: boolean) => void
  /** Ctrl+V into a folder: adds a queue item (or opens a path found as text). */
  'clip:paste': (ref: FsRef, destDir: string) => PasteOutcome
  /** Remote files copied with Ctrl+C: download to a temp folder and offer them to Explorer. */
  'clip:prepareExplorer': () => void
  'clip:status': () => ClipboardStatus
  'clip:writeText': (text: string) => void
  /** Plain text on the Windows clipboard (terminal paste). */
  'clip:readText': () => string
  /** Diagnostics: reads the current virtual-file offer back through COM, like Explorer (JSON report). */
  'clip:virtualSelfTest': () => string
  /** Export servers and configuration to a file chosen by the user; null if cancelled. */
  'backup:export': (opts: ExportOptions) => string | null
  /** Pick an export file and describe it; null if cancelled. The file stays ready for backup:import. */
  'backup:open': () => (BackupSummary & { file: string }) | null
  'backup:import': (opts: ImportOptions) => ImportReport
  /** Remote files can be dragged out to Explorer (Windows addon with drag support). */
  'drag:canRemote': () => boolean
  /** Drag & drop and any other transfer: adds a queue item, returns its id. */
  'queue:add': (req: TransferRequest) => string
  'queue:list': () => QueueItem[]
  'queue:action': (id: string, action: QueueAction) => void
  'queue:pauseAll': (paused: boolean) => void
  'queue:clearFinished': () => void
  'vault:status': () => VaultStatus
  /** Set the first master password. */
  'vault:create': (password: string, remember: boolean) => VaultStatus
  /** False if the password is wrong. */
  'vault:unlock': (password: string, remember: boolean) => boolean
  'vault:lock': () => VaultStatus
  'vault:change': (oldPassword: string, newPassword: string) => boolean
  'vault:forget': () => VaultStatus
  /** Delete the vault and every stored password (forgotten master password). */
  'vault:reset': () => VaultStatus
  'saved:list': () => SavedState
  'saved:save': (session: SavedSessionInput, secret: SecretUpdate) => { state: SavedState; id: string }
  'saved:delete': (ids: string[]) => SavedState
  'saved:move': (ids: string[], folder: string) => SavedState
  'saved:duplicate': (id: string) => SavedState
  'saved:folder': (op: FolderOp) => SavedState
  /** Connect a saved session; its stored secret (if unlocked) never leaves the main process. */
  /** tmuxName: which tmux session to (re)attach, for sessions that use tmux. */
  'saved:connect': (id: string, tmuxName?: string) => { sessionId: SessionId; title: string; tmux?: string }
  'import:scan': () => ImportCandidate[]
  'import:apply': (items: ImportCandidate[]) => SavedState
  /** Download a remote file, open it in the external editor and upload it at every save. */
  'edit:open': (sessionId: SessionId, remotePath: string) => EditedFile
  /** Open a local file in the external editor. */
  'edit:openLocal': (path: string) => void
  'edit:list': () => EditedFile[]
  /** upload = upload now (retry); reopen = start the editor again; stop = stop following and delete the local copy. */
  'edit:action': (id: string, action: 'upload' | 'reopen' | 'stop' | 'reveal') => void
  'macro:list': () => Macro[]
  'macro:save': (macro: MacroInput) => { macros: Macro[]; id: string }
  'macro:delete': (id: string) => Macro[]
  'macro:move': (id: string, delta: number) => Macro[]
  'tunnel:list': () => { tunnels: Tunnel[]; states: TunnelState[] }
  'tunnel:save': (tunnel: TunnelInput) => { tunnels: Tunnel[]; id: string }
  'tunnel:delete': (id: string) => Tunnel[]
  /** Resolves when the tunnel is running; rejects with the reason it could not start. */
  'tunnel:start': (id: string) => void
  'tunnel:stop': (id: string) => void
  /** Start the tunnels marked "start when the app opens" (called once, after the vault prompt). */
  'tunnel:autostart': () => void
  /** Starts a file search; results arrive as 'search:update' events with this id. */
  'search:start': (ref: FsRef, query: SearchQuery) => string
  'search:cancel': (id: string) => void
  /** Compare a local and a remote folder (nothing changes). */
  'sync:compare': (sessionId: SessionId, opts: SyncOptions) => SyncAction[]
  /** Run the chosen actions: deletions now, copies through the transfer queue. */
  'sync:execute': (sessionId: SessionId, opts: SyncOptions, actions: SyncAction[]) => SyncExecuteResult
  'sync:watchStart': (sessionId: SessionId, opts: SyncOptions) => SyncWatch
  'sync:watchStop': (id: string) => void
  'sync:watchList': () => SyncWatch[]
  /** Server monitoring bar: poll this session while it is shown. */
  'monitor:start': (sessionId: SessionId) => void
  'monitor:stop': (sessionId: SessionId) => void
}

/** Fire-and-forget channels renderer -> main (ipcRenderer.send). */
export interface SendChannels {
  'term:write': (sessionId: SessionId, data: string) => void
  'term:resize': (sessionId: SessionId, cols: number, rows: number) => void
  /** A drag of local files started in a panel: hand it to Windows so Explorer can take them. */
  'drag:start': (paths: string[]) => void
  /** A drag of remote files started: Windows drags them as virtual files (Explorer copies via SFTP). */
  'drag:remote': (ref: FsRef, paths: string[]) => void
}

/** Events main -> renderer (webContents.send). */
export interface EventChannels {
  'term:data': { sessionId: SessionId; data: string }
  'term:exit': { sessionId: SessionId; code: number | null }
  'ssh:status': { sessionId: SessionId; status: SessionStatus }
  'prompt:request': PromptRequest
  'queue:update': QueueItem
  'queue:removed': { ids: string[] }
  'edit:update': EditedFile
  'edit:removed': { id: string }
  'tunnel:update': TunnelState
  'search:update': SearchUpdate
  'sync:watch': SyncWatch
  /** A drag of remote files out of the app ended. */
  /**
   * A drag of remote files out of a panel ended. at: released over the app (client coordinates):
   * the panel under that point takes ref/paths (Shift = move). error: the drag could not start.
   */
  'drag:ended': { dropped: boolean; at?: { x: number; y: number }; ref?: FsRef; paths?: string[]; shift?: boolean; error?: string }
  'monitor:update': { sessionId: SessionId; stats: MonitorStats } | { sessionId: SessionId; error: string }
}

export const INVOKE_CHANNELS = [
  'ssh:connect', 'ssh:disconnect', 'term:open', 'prompt:respond', 'app:info', 'dialog:openFile',
  'fs:list', 'fs:home', 'fs:stat', 'fs:mkdir', 'fs:rename', 'fs:delete', 'fs:chmod', 'fs:complete',
  'settings:get', 'settings:set', 'ssh:hostId',
  'clip:copy', 'clip:paste', 'clip:prepareExplorer', 'clip:status', 'clip:writeText', 'clip:readText', 'clip:virtualSelfTest', 'backup:export', 'backup:open', 'backup:import', 'drag:canRemote',
  'queue:add', 'queue:list', 'queue:action', 'queue:pauseAll', 'queue:clearFinished',
  'vault:status', 'vault:create', 'vault:unlock', 'vault:lock', 'vault:change', 'vault:forget', 'vault:reset',
  'saved:list', 'saved:save', 'saved:delete', 'saved:move', 'saved:duplicate', 'saved:folder', 'saved:connect',
  'import:scan', 'import:apply',
  'edit:open', 'edit:openLocal', 'edit:list', 'edit:action',
  'macro:list', 'macro:save', 'macro:delete', 'macro:move',
  'tunnel:list', 'tunnel:save', 'tunnel:delete', 'tunnel:start', 'tunnel:stop', 'tunnel:autostart',
  'search:start', 'search:cancel',
  'sync:compare', 'sync:execute', 'sync:watchStart', 'sync:watchStop', 'sync:watchList',
  'restore:get', 'restore:set', 'monitor:start', 'monitor:stop'
] as const satisfies readonly (keyof InvokeChannels)[]
export const SEND_CHANNELS = ['term:write', 'term:resize', 'drag:start', 'drag:remote'] as const satisfies readonly (keyof SendChannels)[]
export const EVENT_CHANNELS = ['term:data', 'term:exit', 'ssh:status', 'prompt:request', 'queue:update', 'queue:removed', 'edit:update', 'edit:removed', 'tunnel:update', 'search:update', 'sync:watch', 'monitor:update', 'drag:ended'] as const satisfies readonly (keyof EventChannels)[]

export interface WorkbenchApi {
  invoke<K extends keyof InvokeChannels>(
    channel: K,
    ...args: Parameters<InvokeChannels[K]>
  ): Promise<Awaited<ReturnType<InvokeChannels[K]>>>
  send<K extends keyof SendChannels>(channel: K, ...args: Parameters<SendChannels[K]>): void
  /** Subscribe to an event; returns an unsubscribe function. */
  on<K extends keyof EventChannels>(channel: K, listener: (payload: EventChannels[K]) => void): () => void
  /** Path on disk of a File from a drop event (Explorer -> app). */
  pathForFile(file: File): string
}
