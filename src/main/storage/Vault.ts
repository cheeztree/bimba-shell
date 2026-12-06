import { createCipheriv, createDecipheriv, randomBytes, scrypt as scryptCb, type ScryptOptions } from 'node:crypto'
import { promises as fs } from 'node:fs'
import type { VaultStatus } from '@shared/ipc'
import { readJson, writeJsonAtomic } from './jsonFile'

/**
 * Encrypted store for session passwords / key passphrases (MobaXterm-style master password).
 *
 * vault.json (portable, travels with the app):
 *   { version, kdf: { name: 'scrypt', N, r, p, salt }, ids: [...], data: { iv, tag, ct } }
 * `data` is AES-256-GCM over JSON { secrets: { [sessionId]: string } } with a key derived from the
 * master password. `ids` only says which sessions have a secret (so the UI can show it while locked).
 *
 * vault.local.json ("Ricorda su questo PC"): the derived key protected with DPAPI through Electron
 * safeStorage, bound to this Windows user. On another PC it can't be decrypted and the password is asked again.
 */

export interface KeyProtector {
  available(): boolean
  encrypt(data: Buffer): Buffer
  decrypt(data: Buffer): Buffer
}

export interface KdfParams {
  N: number
  r: number
  p: number
}

/** ~130 MB / ~0.3 s per derivation: slow enough for offline guessing, fine once per unlock. */
export const DEFAULT_KDF: KdfParams = { N: 2 ** 17, r: 8, p: 1 }
const AAD = Buffer.from('sshwb-vault-v1')

interface VaultFile {
  version: 1
  kdf: { name: 'scrypt'; salt: string } & KdfParams
  ids: string[]
  data: { iv: string; tag: string; ct: string }
}

/**
 * One entry per PC / Windows user that chose "remember": the folder is portable, so a USB stick
 * used on two PCs keeps both. Each entry can only be decrypted where it was written.
 */
interface RememberFile {
  version: 2
  entries: {
    /** Salt of the vault this key belongs to (a reset or password change makes it stale). */
    salt: string
    key: string
  }[]
}

export class VaultLockedError extends Error {
  constructor() {
    super('Le password salvate sono bloccate: sbloccale con la master password')
    this.name = 'VaultLockedError'
  }
}

function derive(password: string, salt: Buffer, kdf: KdfParams): Promise<Buffer> {
  const opts: ScryptOptions = { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: 256 * kdf.N * kdf.r + 1024 * 1024 }
  return new Promise((res, rej) => scryptCb(password.normalize('NFC'), salt, 32, opts, (err, key) => (err ? rej(err) : res(key))))
}

function seal(key: Buffer, secrets: Record<string, string>): VaultFile['data'] {
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', key, iv)
  c.setAAD(AAD)
  const ct = Buffer.concat([c.update(JSON.stringify({ secrets }), 'utf8'), c.final()])
  return { iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), ct: ct.toString('base64') }
}

/** Throws if the key is wrong or the data was tampered with. */
function open(key: Buffer, data: VaultFile['data']): Record<string, string> {
  const d = createDecipheriv('aes-256-gcm', key, Buffer.from(data.iv, 'base64'))
  d.setAAD(AAD)
  d.setAuthTag(Buffer.from(data.tag, 'base64'))
  const pt = Buffer.concat([d.update(Buffer.from(data.ct, 'base64')), d.final()])
  const parsed = JSON.parse(pt.toString('utf8')) as { secrets?: Record<string, string> }
  return parsed.secrets ?? {}
}

export class Vault {
  private file: VaultFile | null = null
  private key: Buffer | null = null
  private secrets: Record<string, string> | null = null
  private writing: Promise<void> = Promise.resolve()

  constructor(
    private readonly path: string,
    private readonly rememberPath: string,
    private readonly protector: KeyProtector,
    private readonly kdf: KdfParams = DEFAULT_KDF
  ) {}

  /** Load the vault and unlock it with the remembered key, if any. */
  async init(): Promise<void> {
    this.file = await readJson<VaultFile | null>(this.path, null)
    if (!this.file) return
    const key = await this.rememberedKey()
    if (!key) return
    try {
      this.unlockWith(key)
    } catch {
      // stale key: ask for the password
    }
  }

  async status(): Promise<VaultStatus> {
    return {
      state: !this.file ? 'none' : this.key ? 'unlocked' : 'locked',
      remembered: !!this.file && (await this.isRemembered()),
      secrets: this.file?.ids.length ?? 0
    }
  }

  get unlocked(): boolean {
    return this.key !== null
  }

  has(id: string): boolean {
    return !!this.file?.ids.includes(id)
  }

  /** Secret of a session, or undefined if none / locked. */
  get(id: string): string | undefined {
    return this.secrets?.[id]
  }

  /** Secrets of these sessions, for an export file. Throws if the vault is locked. */
  secretsFor(ids: string[]): Record<string, string> {
    if (!this.file) return {}
    if (!this.secrets) throw new VaultLockedError()
    const out: Record<string, string> = {}
    for (const id of ids) if (this.secrets[id] !== undefined) out[id] = this.secrets[id]
    return out
  }

  async create(password: string, remember: boolean): Promise<void> {
    if (this.file) throw new Error('Esiste già una master password')
    if (!password) throw new Error('La master password non può essere vuota')
    const salt = randomBytes(16)
    const key = await derive(password, salt, this.kdf)
    this.key = key
    this.secrets = {}
    this.file = { version: 1, kdf: { name: 'scrypt', salt: salt.toString('base64'), ...this.kdf }, ids: [], data: seal(key, {}) }
    await this.persist()
    await this.setRemembered(remember)
  }

  /** False if the password is wrong. */
  async unlock(password: string, remember: boolean): Promise<boolean> {
    if (!this.file) throw new Error('Nessuna master password impostata')
    const { salt, N, r, p } = this.file.kdf
    const key = await derive(password, Buffer.from(salt, 'base64'), { N, r, p })
    try {
      this.unlockWith(key)
    } catch {
      return false
    }
    await this.setRemembered(remember)
    // Sessions deleted while locked: drop their secrets now that the data can be rewritten.
    const stale = Object.keys(this.secrets!).filter((id) => !this.file!.ids.includes(id))
    if (stale.length) {
      stale.forEach((id) => delete this.secrets![id])
      await this.persist()
    }
    return true
  }

  lock(): void {
    this.key = null
    this.secrets = null
  }

  async change(oldPassword: string, newPassword: string): Promise<boolean> {
    if (!this.file) throw new Error('Nessuna master password impostata')
    if (!newPassword) throw new Error('La master password non può essere vuota')
    const remembered = await this.isRemembered()
    if (!(await this.unlock(oldPassword, false))) return false
    const salt = randomBytes(16)
    this.key = await derive(newPassword, salt, this.kdf)
    this.file = { ...this.file, kdf: { name: 'scrypt', salt: salt.toString('base64'), ...this.kdf } }
    await this.persist()
    await this.setRemembered(remembered)
    return true
  }

  /** Stop remembering the key on this PC (the vault stays unlocked for this run). Other PCs keep theirs. */
  async forget(): Promise<void> {
    await this.writeRemembered(null)
  }

  /** Forgotten master password: delete every stored secret. */
  async reset(): Promise<void> {
    this.lock()
    this.file = null
    await this.writing
    await fs.rm(this.path, { force: true })
    await fs.rm(this.rememberPath, { force: true })
  }

  async set(id: string, secret: string): Promise<void> {
    if (!this.file) throw new Error('Imposta una master password per salvare le password')
    if (!this.secrets) throw new VaultLockedError()
    this.secrets[id] = secret
    if (!this.file.ids.includes(id)) this.file.ids.push(id)
    await this.persist()
  }

  /** Works while locked too: the ids go at once, the encrypted data is cleaned at the next unlock. */
  async delete(ids: string[]): Promise<void> {
    if (!this.file || !ids.some((id) => this.file!.ids.includes(id) || this.secrets?.[id] !== undefined)) return
    this.file.ids = this.file.ids.filter((id) => !ids.includes(id))
    if (this.secrets) ids.forEach((id) => delete this.secrets![id])
    await this.persist()
  }

  private unlockWith(key: Buffer): void {
    const secrets = open(key, this.file!.data)
    this.key = key
    this.secrets = secrets
  }

  private persist(): Promise<void> {
    const f = this.file
    if (!f) return this.writing
    if (this.key && this.secrets) f.data = seal(this.key, this.secrets)
    const snapshot = JSON.parse(JSON.stringify(f)) as VaultFile
    this.writing = this.writing.then(() => writeJsonAtomic(this.path, snapshot))
    return this.writing
  }

  private async isRemembered(): Promise<boolean> {
    return (await this.rememberedKey()) !== null
  }

  private async readRemembered(): Promise<RememberFile['entries']> {
    const r = await readJson<RememberFile | null>(this.rememberPath, null).catch(() => null)
    return r?.version === 2 && Array.isArray(r.entries) ? r.entries : []
  }

  /** Can this PC decrypt the entry? */
  private mine(e: { key: string }): Buffer | null {
    if (!this.protector.available()) return null
    try {
      return this.protector.decrypt(Buffer.from(e.key, 'base64'))
    } catch {
      return null
    }
  }

  /** The key this PC remembered for the current vault, if any. */
  private async rememberedKey(): Promise<Buffer | null> {
    if (!this.file) return null
    for (const e of await this.readRemembered()) {
      if (e.salt !== this.file.kdf.salt) continue
      const k = this.mine(e)
      if (k) return k
    }
    return null
  }

  /** Replace this PC's entry (null = remove it); drops entries of other vaults (old salt). */
  private async writeRemembered(key: Buffer | null): Promise<void> {
    const salt = this.file?.kdf.salt
    const entries = (await this.readRemembered()).filter((e) => e.salt === salt && !this.mine(e))
    if (key && salt) entries.push({ salt, key: this.protector.encrypt(key).toString('base64') })
    if (entries.length) await writeJsonAtomic(this.rememberPath, { version: 2, entries } satisfies RememberFile)
    else await fs.rm(this.rememberPath, { force: true })
  }

  private async setRemembered(remember: boolean): Promise<void> {
    if (!remember || !this.key || !this.file) return this.writeRemembered(null)
    if (!this.protector.available()) throw new Error('La protezione dati di Windows non è disponibile: impossibile ricordare la password')
    await this.writeRemembered(this.key)
  }
}

// ---- password-protected blobs for export files (independent of the master password)

const EXPORT_AAD = Buffer.from('sshwb-export-v1')

export interface SealedSecrets {
  kdf: { name: 'scrypt'; salt: string } & KdfParams
  iv: string
  tag: string
  ct: string
}

/** Encrypts secrets with a password chosen for the export file (scrypt + AES-256-GCM). */
export async function sealWithPassword(password: string, secrets: Record<string, string>, kdf: KdfParams = DEFAULT_KDF): Promise<SealedSecrets> {
  if (!password) throw new Error('La password del file non può essere vuota')
  const salt = randomBytes(16)
  const key = await derive(password, salt, kdf)
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', key, iv)
  c.setAAD(EXPORT_AAD)
  const ct = Buffer.concat([c.update(JSON.stringify({ secrets }), 'utf8'), c.final()])
  return { kdf: { name: 'scrypt', salt: salt.toString('base64'), ...kdf }, iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), ct: ct.toString('base64') }
}

/** null if the password is wrong (or the data was altered). */
export async function openWithPassword(password: string, s: SealedSecrets): Promise<Record<string, string> | null> {
  const { N, r, p } = s.kdf
  if (![N, r, p].every((x) => Number.isInteger(x) && x > 0) || N > 2 ** 20 || r > 32 || p > 16) throw new Error('Parametri di cifratura non validi nel file')
  const key = await derive(password, Buffer.from(s.kdf.salt, 'base64'), { N, r, p })
  try {
    const d = createDecipheriv('aes-256-gcm', key, Buffer.from(s.iv, 'base64'))
    d.setAAD(EXPORT_AAD)
    d.setAuthTag(Buffer.from(s.tag, 'base64'))
    const pt = Buffer.concat([d.update(Buffer.from(s.ct, 'base64')), d.final()])
    const parsed = JSON.parse(pt.toString('utf8')) as { secrets?: Record<string, unknown> }
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed.secrets ?? {})) if (typeof v === 'string') out[k] = v
    return out
  } catch {
    return null
  }
}
