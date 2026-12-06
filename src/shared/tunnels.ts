// SSH tunnels (port forwarding), MobaSSHTunnel style: each tunnel has its own SSH connection
// to a saved session and can be started / stopped on its own, independently of the tabs.

/**
 * local   (-L): a port on this PC is forwarded, through the server, to destHost:destPort as seen by the server.
 * remote  (-R): a port on the server is forwarded back to destHost:destPort as seen by this PC.
 * dynamic (-D): a SOCKS 4/5 proxy on this PC; every connection goes out from the server.
 */
export type TunnelType = 'local' | 'remote' | 'dynamic'

export interface Tunnel {
  id: string
  name: string
  type: TunnelType
  /** Saved session used as SSH server (host, user and stored password come from it). */
  savedId: string
  /** Listening address: on this PC for local/dynamic, on the server for remote. */
  bindHost: string
  bindPort: number
  /** Not used by dynamic tunnels. */
  destHost?: string
  destPort?: number
  /** Start when the app opens. */
  autoStart?: boolean
  /** Reconnect by itself when the SSH connection drops (default on). */
  reconnect?: boolean
}

export type TunnelInput = Omit<Tunnel, 'id'> & { id?: string }

export type TunnelRunState = 'stopped' | 'starting' | 'running' | 'retrying' | 'error'

export interface TunnelState {
  id: string
  state: TunnelRunState
  /** Why it stopped (state error) or why it is retrying. */
  error?: string
  /** Last failure of a single forwarded connection (the tunnel itself is still up). */
  warning?: string
  /** Connections open right now / since start. */
  active: number
  total: number
  /** When the next reconnection attempt happens (state retrying). */
  retryAt?: number
}

/** Addresses that only accept connections from the same machine. */
export const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1'])

export const defaultBindHost = (type: TunnelType): string => (type === 'remote' ? 'localhost' : '127.0.0.1')

/** "L 127.0.0.1:8080 → db:5432" */
export function describeTunnel(t: Pick<Tunnel, 'type' | 'bindHost' | 'bindPort' | 'destHost' | 'destPort'>): string {
  const bind = `${t.bindHost.includes(':') ? `[${t.bindHost}]` : t.bindHost}:${t.bindPort}`
  if (t.type === 'dynamic') return `SOCKS ${bind}`
  return `${t.type === 'local' ? 'L' : 'R'} ${bind} → ${t.destHost}:${t.destPort}`
}

const validPort = (p: unknown): p is number => Number.isInteger(p) && (p as number) >= 1 && (p as number) <= 65535

/** Normalized copy of a tunnel, or an error message in Italian. */
export function validateTunnel(input: TunnelInput): Omit<Tunnel, 'id'> {
  const name = input.name.trim()
  if (!name) throw new Error('Il nome del tunnel è obbligatorio')
  if (!['local', 'remote', 'dynamic'].includes(input.type)) throw new Error('Tipo di tunnel non valido')
  if (!input.savedId) throw new Error('Scegli la sessione SSH da usare')
  const bindHost = input.bindHost.trim() || defaultBindHost(input.type)
  if (!validPort(input.bindPort)) throw new Error('La porta in ascolto deve essere tra 1 e 65535')
  const out: Omit<Tunnel, 'id'> = { name, type: input.type, savedId: input.savedId, bindHost, bindPort: input.bindPort }
  if (input.type !== 'dynamic') {
    const destHost = input.destHost?.trim()
    if (!destHost) throw new Error('Manca la destinazione')
    if (!validPort(input.destPort)) throw new Error('La porta di destinazione deve essere tra 1 e 65535')
    out.destHost = destHost
    out.destPort = input.destPort
  }
  if (input.autoStart) out.autoStart = true
  out.reconnect = input.reconnect !== false
  return out
}
