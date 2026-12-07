// File panel columns in settings.json: cleaned up on load, old "owner" column split into user and group.
import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, type LayoutSettings } from '../src/shared/ipc'
import { migrateLayout } from '../src/main/SettingsStore'

const load = (raw: Partial<LayoutSettings> | undefined): LayoutSettings =>
  migrateLayout({ ...DEFAULT_SETTINGS.layout, ...(raw ?? {}) } as LayoutSettings, raw)

describe('file panel columns', () => {
  it('new settings get the defaults for both panels', () => {
    const l = load(undefined)
    expect(l.columns).toEqual(['name', 'size', 'mtime', 'perms'])
    expect(l.dockColumns).toEqual(['name', 'size', 'mtime'])
  })

  it('an old "owner" column gets the group column next to it', () => {
    const l = load({ columns: ['name', 'owner', 'size'] })
    expect(l.columns).toEqual(['name', 'owner', 'group', 'size'])
  })

  it('settings saved by this version are left as they are', () => {
    const l = load({ columns: ['name', 'owner'], dockColumns: ['name', 'group'] })
    expect(l.columns).toEqual(['name', 'owner'])
    expect(l.dockColumns).toEqual(['name', 'group'])
  })

  it('drops unknown and repeated columns and keeps the name', () => {
    const l = load({ columns: ['size', 'bogus', 'size'] as never, dockColumns: 'x' as never })
    expect(l.columns).toEqual(['name', 'size'])
    expect(l.dockColumns).toEqual(DEFAULT_SETTINGS.layout.dockColumns)
  })
})
