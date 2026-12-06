import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Vault, VaultLockedError, type KeyProtector } from '../src/main/storage/Vault'
import { SessionLibrary, normalizeFolder } from '../src/main/sessions/SessionLibrary'
import { parsePuttyReg, parseSshConfig, type SshConfigEnv } from '../src/main/sessions/importers'
import type { SavedSessionInput } from '../src/shared/ipc'

const FAST = { N: 1024, r: 8, p: 1 }
/** Stand-in for DPAPI: works on "this PC" only. */
const thisPc: KeyProtector = {
  available: () => true,
  encrypt: (d) => Buffer.concat([Buffer.from('PC1:'), d]),
  decrypt: (d) => {
    if (!d.subarray(0, 4).equals(Buffer.from('PC1:'))) throw new Error('DPAPI: wrong user')
    return d.subarray(4)
  }
}
const otherPc: KeyProtector = { ...thisPc, decrypt: () => { throw new Error('DPAPI: wrong user') } }

let dir: string
const vaultAt = (p: KeyProtector = thisPc): Vault => new Vault(join(dir, 'vault.json'), join(dir, 'vault.local.json'), p, FAST)
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sshwb-vault-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('Vault', () => {
  it('stores secrets encrypted, unlocks only with the right password', async () => {
    const v = vaultAt()
    await v.init()
    expect((await v.status()).state).toBe('none')
    await v.create('correct horse', false)
    await v.set('s1', 'pässwörd-segreta')
    expect(v.get('s1')).toBe('pässwörd-segreta')

    const raw = readFileSync(join(dir, 'vault.json'), 'utf8')
    expect(raw).not.toContain('segreta')
    expect(raw).not.toContain('correct horse')
    expect(existsSync(join(dir, 'vault.local.json'))).toBe(false)

    const v2 = vaultAt()
    await v2.init()
    expect(await v2.status()).toEqual({ state: 'locked', remembered: false, secrets: 1 })
    expect(v2.has('s1')).toBe(true)
    expect(v2.get('s1')).toBeUndefined()
    await expect(v2.set('s2', 'x')).rejects.toBeInstanceOf(VaultLockedError)
    expect(await v2.unlock('wrong', false)).toBe(false)
    expect(await v2.unlock('correct horse', false)).toBe(true)
    expect(v2.get('s1')).toBe('pässwörd-segreta')
  })

  it('"remember on this PC" unlocks at startup here, not on another PC', async () => {
    const v = vaultAt()
    await v.init()
    await v.create('pw', true)
    await v.set('s1', 'abc')

    const here = vaultAt()
    await here.init()
    expect(await here.status()).toMatchObject({ state: 'unlocked', remembered: true })
    expect(here.get('s1')).toBe('abc')

    const elsewhere = vaultAt(otherPc)
    await elsewhere.init()
    expect((await elsewhere.status()).state).toBe('locked')
    expect(await elsewhere.unlock('pw', false)).toBe(true)
    expect(elsewhere.get('s1')).toBe('abc')

    // Same portable folder on a second PC that also remembers: both PCs keep their entry.
    const pc2: KeyProtector = {
      available: () => true,
      encrypt: (d) => Buffer.concat([Buffer.from('PC2:'), d]),
      decrypt: (d) => {
        if (!d.subarray(0, 4).equals(Buffer.from('PC2:'))) throw new Error('DPAPI: wrong user')
        return d.subarray(4)
      }
    }
    const second = vaultAt(pc2)
    await second.init()
    expect(await second.unlock('pw', true)).toBe(true)
    const again2 = vaultAt(pc2)
    await again2.init()
    expect((await again2.status()).state).toBe('unlocked')
    const again1 = vaultAt()
    await again1.init()
    expect((await again1.status()).state).toBe('unlocked')
    await again2.forget()
    const after1 = vaultAt()
    await after1.init()
    expect((await after1.status()).state).toBe('unlocked')
  })

  it('changing the master password re-encrypts and keeps "remember"', async () => {
    const v = vaultAt()
    await v.init()
    await v.create('old', true)
    await v.set('s1', 'abc')
    expect(await v.change('nope', 'new')).toBe(false)
    expect(await v.change('old', 'new')).toBe(true)

    const v2 = vaultAt(otherPc)
    await v2.init()
    expect(await v2.unlock('old', false)).toBe(false)
    expect(await v2.unlock('new', false)).toBe(true)
    expect(v2.get('s1')).toBe('abc')
    const v3 = vaultAt()
    await v3.init()
    expect((await v3.status()).state).toBe('unlocked')
  })

  it('deleting while locked drops the id now and the data at the next unlock; reset wipes everything', async () => {
    const v = vaultAt()
    await v.init()
    await v.create('pw', false)
    await v.set('a', '1')
    await v.set('b', '2')
    v.lock()
    await v.delete(['a'])
    expect(v.has('a')).toBe(false)
    expect(await v.unlock('pw', false)).toBe(true)
    expect(v.get('a')).toBeUndefined()
    expect(v.get('b')).toBe('2')

    await v.reset()
    expect((await v.status()).state).toBe('none')
    expect(existsSync(join(dir, 'vault.json'))).toBe(false)
  })
})

describe('SessionLibrary', () => {
  const input = (over: Partial<SavedSessionInput> = {}): SavedSessionInput => ({
    name: 'web',
    folder: 'Clienti / Rossi',
    host: 'web.example.com',
    port: 22,
    username: 'deploy',
    auth: { type: 'password' },
    ...over
  })

  it('saves sessions without secrets on disk and builds connect options from the vault', async () => {
    const v = vaultAt()
    await v.init()
    await v.create('pw', false)
    const lib = new SessionLibrary(join(dir, 'sessions.json'), v)
    let st = (await lib.save(input(), { kind: 'set', value: 'hunter2' })).state
    const s = st.sessions[0]
    expect(s).toMatchObject({ name: 'web', folder: 'Clienti/Rossi', hasSecret: true })
    expect(st.folders).toEqual(['Clienti', 'Clienti/Rossi'])
    expect(readFileSync(join(dir, 'sessions.json'), 'utf8')).not.toContain('hunter2')
    expect((await lib.connectOptions(s.id)).opts.auth).toEqual({ type: 'password', password: 'hunter2' })

    // keep / clear
    st = (await lib.save({ ...input({ name: 'web2' }), id: s.id }, { kind: 'keep' })).state
    expect(st.sessions[0]).toMatchObject({ name: 'web2', hasSecret: true })
    st = (await lib.save({ ...input(), id: s.id }, { kind: 'clear' })).state
    expect(st.sessions[0].hasSecret).toBe(false)
    expect((await lib.connectOptions(s.id)).opts.auth).toEqual({ type: 'password', password: undefined })

    // switching to agent drops the secret
    await lib.save({ ...input(), id: s.id }, { kind: 'set', value: 'x' })
    st = (await lib.save({ ...input({ auth: { type: 'agent' } }), id: s.id }, { kind: 'keep' })).state
    expect(st.sessions[0].hasSecret).toBe(false)

    // locked vault: connect works without the secret (the password will be asked)
    await lib.save({ ...input(), id: s.id }, { kind: 'set', value: 'y' })
    v.lock()
    expect((await lib.connectOptions(s.id)).opts.auth).toEqual({ type: 'password', password: undefined })
    await expect(lib.save(input({ name: 'new' }), { kind: 'set', value: 'z' })).rejects.toBeInstanceOf(VaultLockedError)
    expect((await lib.list()).sessions.map((x) => x.name)).toEqual(['web'])
  })

  it('folders: create, rename (moves sessions and subfolders), delete with contents', async () => {
    const v = vaultAt()
    await v.init()
    await v.create('pw', false)
    const lib = new SessionLibrary(join(dir, 'sessions.json'), v)
    await lib.save(input({ folder: 'A/B' }), { kind: 'set', value: 's' })
    await lib.save(input({ name: 'top', folder: '' }), { kind: 'keep' })
    await lib.folder({ kind: 'create', path: 'A/Vuota' })
    let st = await lib.folder({ kind: 'rename', from: 'A', to: 'Z' })
    expect(st.folders).toEqual(['Z', 'Z/B', 'Z/Vuota'])
    expect(st.sessions.find((x) => x.name === 'web')?.folder).toBe('Z/B')
    await expect(lib.folder({ kind: 'rename', from: 'Z', to: 'Z/B/C' })).rejects.toThrow()

    const id = st.sessions.find((x) => x.name === 'web')!.id
    st = await lib.folder({ kind: 'delete', path: 'Z' })
    expect(st.folders).toEqual([])
    expect(st.sessions.map((x) => x.name)).toEqual(['top'])
    expect(v.has(id)).toBe(false)

    // reload from disk
    const again = new SessionLibrary(join(dir, 'sessions.json'), v)
    expect((await again.list()).sessions.map((x) => x.name)).toEqual(['top'])
  })

  it('duplicate copies the secret; move; validation; import skips existing', async () => {
    const v = vaultAt()
    await v.init()
    await v.create('pw', false)
    const lib = new SessionLibrary(join(dir, 'sessions.json'), v)
    let st = (await lib.save(input(), { kind: 'set', value: 's' })).state
    st = await lib.duplicate(st.sessions[0].id)
    expect(st.sessions.map((x) => x.name)).toEqual(['web', 'web (copia)'])
    expect(st.sessions[1].hasSecret).toBe(true)
    st = await lib.move([st.sessions[1].id], 'Altro')
    expect(st.sessions[1].folder).toBe('Altro')
    await expect(lib.save(input({ host: ' ' }), { kind: 'keep' })).rejects.toThrow(/host/)
    await expect(lib.save(input({ port: 70000 }), { kind: 'keep' })).rejects.toThrow(/Porta/)

    const cands = await lib.markExisting([
      { source: 'putty', name: 'dup', host: 'WEB.example.com', port: 22, username: 'deploy', auth: { type: 'password' } },
      { source: 'putty', name: 'nuovo', host: 'db.example.com', port: 2200, username: 'root', auth: { type: 'password' } }
    ])
    expect(cands.map((c) => c.exists)).toEqual([true, false])
    st = await lib.importSessions(cands)
    expect(st.sessions.find((x) => x.name === 'nuovo')).toMatchObject({ folder: 'Importate/PuTTY', port: 2200 })
    expect(st.sessions.filter((x) => x.name === 'dup')).toHaveLength(0)
  })

  it('normalizeFolder', () => {
    expect(normalizeFolder(' a / b//c ')).toBe('a/b/c')
    expect(normalizeFolder('')).toBe('')
  })
})

describe('importers', () => {
  const env = (files: Record<string, string> = {}, existing: string[] = []): SshConfigEnv => ({
    home: 'C:/Users/me',
    localUser: 'me',
    readFile: async (p) => files[p.replace(/\\/g, '/')] ?? null,
    glob: async (pattern) => Object.keys(files).filter((f) => f.startsWith(pattern.replace(/\\/g, '/').replace(/\*.*$/, ''))),
    exists: (p) => existing.includes(p.replace(/\\/g, '/'))
  })

  it('ssh config: first value wins, wildcards and negation, IdentityFile, Include', async () => {
    const text = [
      '# commento',
      'User globale',
      'Host web web-alias',
      '  HostName web.example.com',
      '  Port=2222',
      '  IdentityFile ~/.ssh/web_key',
      'Host db',
      '  HostName %h.internal',
      '  User "db admin"',
      'Host *.example.com !skip.example.com',
      '  Port 2200',
      'Host *',
      '  User ignorato',
      '  Port 22',
      'Include extra.conf'
    ].join('\n')
    const files = { 'C:/Users/me/.ssh/extra.conf': 'Host extra\n  HostName 10.0.0.5\n' }
    const out = await parseSshConfig(text, env(files, ['C:/Users/me/.ssh/web_key']))
    expect(out.map((c) => c.name)).toEqual(['web', 'web-alias', 'db', 'extra'])
    const web = out[0]
    expect(web).toMatchObject({ host: 'web.example.com', port: 2222, username: 'globale' })
    expect(web.auth).toMatchObject({ type: 'key' })
    expect((web.auth as { privateKeyPath: string }).privateKeyPath.replace(/\\/g, '/')).toBe('C:/Users/me/.ssh/web_key')
    expect(out[2]).toMatchObject({ host: 'db.internal', username: 'globale', port: 22, auth: { type: 'password' } })
    expect(out[3]).toMatchObject({ host: '10.0.0.5', port: 22 })
  })

  it('ssh config: default key when no IdentityFile', async () => {
    const out = await parseSshConfig('Host a\n HostName a.b\n User x\n', env({}, ['C:/Users/me/.ssh/id_rsa']))
    expect((out[0].auth as { privateKeyPath: string }).privateKeyPath.replace(/\\/g, '/')).toBe('C:/Users/me/.ssh/id_rsa')
  })

  it('PuTTY registry dump', () => {
    const out = parsePuttyReg(
      [
        '',
        'HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\Default%20Settings',
        '    HostName    REG_SZ    ',
        '',
        'HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\prod%20web',
        '    HostName    REG_SZ    deploy@web.example.com',
        '    PortNumber    REG_DWORD    0x8ae',
        '    UserName    REG_SZ    ',
        '    PublicKeyFile    REG_SZ    C:\\keys\\web.ppk',
        '    Protocol    REG_SZ    ssh',
        '',
        'HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\seriale',
        '    HostName    REG_SZ    COM1',
        '    Protocol    REG_SZ    serial',
        '',
        'HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\db',
        '    HostName    REG_SZ    10.0.0.9',
        '    PortNumber    REG_DWORD    0x16',
        '    UserName    REG_SZ    root',
        '    Protocol    REG_SZ    ssh'
      ].join('\r\n')
    )
    expect(out).toEqual([
      { source: 'putty', name: 'prod web', host: 'web.example.com', port: 2222, username: 'deploy', auth: { type: 'key', privateKeyPath: 'C:\\keys\\web.ppk' } },
      { source: 'putty', name: 'db', host: '10.0.0.9', port: 22, username: 'root', auth: { type: 'password' } }
    ])
  })
})
