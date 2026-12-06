// Export on one PC, import on another (two separate data folders): servers, passwords, tunnels, macros,
// bookmarks, settings and known host keys; nothing already there is overwritten.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BackupService, parseBackup } from '../src/main/backup/BackupService'
import { SessionLibrary } from '../src/main/sessions/SessionLibrary'
import { MacroStore } from '../src/main/sessions/MacroStore'
import { TunnelService } from '../src/main/tunnels/TunnelService'
import { KnownHostsStore } from '../src/main/ssh/hostKeys'
import { SettingsStore } from '../src/main/SettingsStore'
import { Vault, type KeyProtector } from '../src/main/storage/Vault'

const FAST = { N: 1024, r: 8, p: 1 }
const protector: KeyProtector = { available: () => true, encrypt: (d) => d, decrypt: (d) => d }
const dirs: string[] = []
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })))

function pc() {
  const dir = mkdtempSync(join(tmpdir(), 'sshwb-backup-'))
  dirs.push(dir)
  const vault = new Vault(join(dir, 'vault.json'), join(dir, 'vault.local.json'), protector, FAST)
  const library = new SessionLibrary(join(dir, 'sessions.json'), vault)
  const macros = new MacroStore(join(dir, 'macros.json'))
  const tunnels = new TunnelService({ file: join(dir, 'tunnels.json'), open: async () => { throw new Error('no') }, emit: () => {} })
  const knownHosts = new KnownHostsStore(join(dir, 'known_hosts.json'))
  const settings = new SettingsStore(join(dir, 'settings.json'))
  const backup = new BackupService({ library, vault, tunnels, macros, knownHosts, settings, kdf: FAST })
  return { dir, vault, library, macros, tunnels, knownHosts, settings, backup }
}
const ALL = { tunnels: true, macros: true, bookmarks: true, settings: true, knownHosts: true }

async function sourcePc() {
  const a = pc()
  await a.vault.create('master-A', false)
  const { id: web } = await a.library.save({ name: 'Web', folder: 'Clienti/Rossi', host: 'web.example', port: 22, username: 'root', auth: { type: 'password' } }, { kind: 'set', value: 'pw-web' })
  await a.library.save({ name: 'DB', folder: 'Clienti', host: 'db.example', port: 2222, username: 'pg', auth: { type: 'agent', agent: 'auto' } }, { kind: 'keep' })
  await a.tunnels.save({ name: 'Postgres', type: 'local', savedId: web, bindHost: '127.0.0.1', bindPort: 15432, destHost: 'localhost', destPort: 5432 })
  await a.macros.save({ name: 'Aggiorna', text: 'apt update{Enter}', shortcut: 'Ctrl+Alt+1' })
  const s = await a.settings.get()
  await a.settings.set({ ...s, bookmarks: [{ label: 'www', path: '/var/www', scope: 'root@web.example:22' }], layout: { ...s.layout, theme: 'light' } })
  await a.knownHosts.trust('web.example', 22, 'ssh-ed25519', 'SHA256:aaa')
  return a
}

describe('backup export / import', () => {
  it('moves everything to another PC; passwords only with the file password', async () => {
    const a = await sourcePc()
    const file = await a.backup.build({ ...ALL, password: 'file-password' })
    const text = JSON.stringify(file)
    expect(text).not.toContain('pw-web') // passwords are encrypted
    expect(text).not.toContain('master-A')

    const b = pc()
    await b.vault.create('master-B', false)
    await b.knownHosts.trust('web.example', 22, 'ssh-ed25519', 'SHA256:mine') // already known here: kept
    const parsed = parseBackup(text)
    const sum = await b.backup.summary(parsed)
    expect(sum).toMatchObject({ sessions: 2, existing: 0, tunnels: 1, macros: 1, bookmarks: 1, settings: true, knownHosts: 1, secrets: true })

    await expect(b.backup.apply(parsed, { settings: true, password: 'wrong' })).rejects.toThrow('Password del file errata')
    expect((await b.library.list()).sessions).toHaveLength(0) // nothing imported on a wrong password

    const r = await b.backup.apply(parsed, { settings: true, password: 'file-password' })
    expect(r).toMatchObject({ sessionsAdded: 2, sessionsSkipped: 0, secrets: 1, tunnels: 1, macros: 1, bookmarks: 1, knownHosts: 0, settings: true })
    const st = await b.library.list()
    const web = st.sessions.find((s) => s.name === 'Web')!
    expect(web.folder).toBe('Clienti/Rossi')
    expect(st.folders).toEqual(expect.arrayContaining(['Clienti', 'Clienti/Rossi']))
    expect((await b.library.connectOptions(web.id)).opts.auth).toMatchObject({ type: 'password', password: 'pw-web' })
    const tun = (await b.tunnels.list()).tunnels[0]
    expect(tun.savedId).toBe(web.id) // points at the imported session
    expect((await b.macros.list())[0]).toMatchObject({ name: 'Aggiorna', shortcut: 'Ctrl+Alt+1' })
    const s = await b.settings.get()
    expect(s.bookmarks).toHaveLength(1)
    expect(s.layout.theme).toBe('light')
    expect(await b.knownHosts.check('web.example', 22, 'ssh-ed25519', 'SHA256:mine')).toEqual({ status: 'match' })

    // importing the same file again duplicates nothing
    const again = await b.backup.apply(parseBackup(text), { settings: false })
    expect(again).toMatchObject({ sessionsAdded: 0, sessionsSkipped: 2, tunnels: 0, macros: 0, bookmarks: 0 })
    expect((await b.library.list()).sessions).toHaveLength(2)
  })

  it('without passwords and without settings unless asked', async () => {
    const a = await sourcePc()
    const file = parseBackup(JSON.stringify(await a.backup.build({ tunnels: false, macros: false, bookmarks: false, settings: false, knownHosts: false })))
    expect(file.secrets).toBeUndefined()
    expect(file.tunnels).toEqual([])
    const b = pc()
    const r = await b.backup.apply(file, { settings: true })
    expect(r).toMatchObject({ sessionsAdded: 2, secrets: 0, tunnels: 0, settings: false })
    expect((await b.library.list()).sessions.every((s) => !s.hasSecret)).toBe(true)
  })

  it('passwords need a master password where they are imported, checked before importing anything', async () => {
    const a = await sourcePc()
    const file = parseBackup(JSON.stringify(await a.backup.build({ ...ALL, password: 'pw-file' })))
    const b = pc() // no master password here
    await expect(b.backup.apply(file, { settings: false, password: 'pw-file' })).rejects.toThrow('master password')
    expect((await b.library.list()).sessions).toHaveLength(0)
  })

  it('a locked vault cannot be exported with passwords', async () => {
    const a = await sourcePc()
    a.vault.lock()
    await expect(a.backup.build({ ...ALL, password: 'x' })).rejects.toThrow('Sblocca')
  })

  it('rejects files that are not exports', () => {
    expect(() => parseBackup('ciao')).toThrow('non è un backup')
    expect(() => parseBackup('{"format":"altro"}')).toThrow('non è un backup')
    expect(() => parseBackup('{"format":"ssh-workbench-backup","version":9}')).toThrow('Versione')
    const f = parseBackup('{"format":"ssh-workbench-backup","version":1,"sessions":[{"host":1},{"host":"h","port":22,"username":"u","auth":{"type":"password"}}]}')
    expect(f.sessions).toHaveLength(1) // malformed entries are dropped
  })
})
