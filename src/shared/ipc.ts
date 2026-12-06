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

/** Request/response channels (ipcRenderer.invoke / ipcMain.handle). */
export interface InvokeChannels {
  'ssh:connect': (opts: ConnectOptions) => { sessionId: SessionId }
  'ssh:disconnect': (sessionId: SessionId) => void
  'term:open': (sessionId: SessionId, cols: number, rows: number) => void
  'prompt:respond': (id: string, answer: PromptAnswer) => void
  'app:info': () => { dataDir: string; portable: boolean; version: string }
  'dialog:openFile': (title: string) => string | null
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

export const INVOKE_CHANNELS = ['ssh:connect', 'ssh:disconnect', 'term:open', 'prompt:respond', 'app:info', 'dialog:openFile'] as const satisfies readonly (keyof InvokeChannels)[]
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
