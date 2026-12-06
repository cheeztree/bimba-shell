import { createHash } from 'node:crypto'
import { readJson, writeJsonAtomic } from '../storage/jsonFile'

/** Key type is the first SSH string inside the raw public key blob. */
export function hostKeyType(key: Buffer): string {
  if (key.length < 4) return 'unknown'
  const len = key.readUInt32BE(0)
  if (len <= 0 || 4 + len > key.length) return 'unknown'
  return key.subarray(4, 4 + len).toString('ascii')
}

/** OpenSSH-style SHA256 fingerprint: "SHA256:" + unpadded base64. */
export function hostKeyFingerprint(key: Buffer): string {
  return 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '')
}

export interface KnownHostEntry {
  keyType: string
  fingerprint: string
  addedAt: string
}

export type HostKeyCheck =
  | { status: 'match' }
  | { status: 'unknown' }
  | { status: 'changed'; known: KnownHostEntry }

export function hostId(host: string, port: number): string {
  const h = host.toLowerCase()
  const bracketed = h.includes(':') ? `[${h}]` : h
  return port === 22 ? bracketed : `${bracketed}:${port}`
}

/**
 * Trust-on-first-use store, kept as JSON in the portable data folder.
 * One entry per host:port and key type (a server may offer several key types,
 * but ssh2 negotiates a stable one, so a type switch is treated as a change).
 */
export class KnownHostsStore {
  private cache: Record<string, KnownHostEntry> | null = null

  constructor(private readonly file: string) {}

  private async load(): Promise<Record<string, KnownHostEntry>> {
    if (!this.cache) this.cache = await readJson<Record<string, KnownHostEntry>>(this.file, {})
    return this.cache
  }

  async check(host: string, port: number, keyType: string, fingerprint: string): Promise<HostKeyCheck> {
    const known = (await this.load())[hostId(host, port)]
    if (!known) return { status: 'unknown' }
    if (known.keyType === keyType && known.fingerprint === fingerprint) return { status: 'match' }
    return { status: 'changed', known }
  }

  async trust(host: string, port: number, keyType: string, fingerprint: string): Promise<void> {
    const all = await this.load()
    all[hostId(host, port)] = { keyType, fingerprint, addedAt: new Date().toISOString() }
    await writeJsonAtomic(this.file, all)
  }

  async all(): Promise<Record<string, KnownHostEntry>> {
    return structuredClone(await this.load())
  }

  /** Adds host keys from an export file. Hosts already known keep their key (never overwritten). */
  async merge(entries: Record<string, KnownHostEntry>): Promise<number> {
    const all = await this.load()
    let n = 0
    for (const [id, e] of Object.entries(entries)) {
      if (all[id] || typeof e?.keyType !== 'string' || typeof e.fingerprint !== 'string') continue
      all[id] = { keyType: e.keyType, fingerprint: e.fingerprint, addedAt: typeof e.addedAt === 'string' ? e.addedAt : new Date().toISOString() }
      n++
    }
    if (n) await writeJsonAtomic(this.file, all)
    return n
  }

  async forget(host: string, port: number): Promise<void> {
    const all = await this.load()
    delete all[hostId(host, port)]
    await writeJsonAtomic(this.file, all)
  }
}
