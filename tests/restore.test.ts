import { describe, expect, it } from 'vitest'
import { sanitizeRestore, stripSecrets } from '../src/shared/restore'

describe('previous session', () => {
  it('never keeps passwords or passphrases', () => {
    expect(stripSecrets({ host: 'h', port: 22, username: 'u', auth: { type: 'password', password: 'segreta' } })).toEqual({
      host: 'h', port: 22, username: 'u', auth: { type: 'password' }
    })
    const k = stripSecrets({ host: 'h', port: 22, username: 'u', auth: { type: 'key', privateKeyPath: 'C:/k', passphrase: 'p' }, x11: 'localhost:0' })
    expect(k).toEqual({ host: 'h', port: 22, username: 'u', auth: { type: 'key', privateKeyPath: 'C:/k' }, x11: 'localhost:0' })
    expect(JSON.stringify(sanitizeRestore({ tabs: [{ kind: 'quick', title: 't', viewMode: 'files', opts: { host: 'h', port: 22, username: 'u', auth: { type: 'password', password: 'x' }, extra: 1 } }] }))).not.toMatch(/"x"|extra|password":/)
  })

  it('drops invalid entries and fixes the active index', () => {
    const r = sanitizeRestore({
      tabs: [{ kind: 'saved', savedId: 'abc', viewMode: 'weird' }, { kind: 'quick', opts: { host: '', port: 22, username: 'u', auth: { type: 'agent' } } }, null, { kind: 'other' }],
      active: 7
    })
    expect(r).toEqual({ tabs: [{ kind: 'saved', savedId: 'abc', viewMode: 'terminal' }], active: 0 })
    expect(sanitizeRestore('garbage')).toEqual({ tabs: [], active: 0 })
  })
})
