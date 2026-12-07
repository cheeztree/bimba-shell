import { DEFAULT_SETTINGS, type ColumnId, type LayoutSettings, type Settings } from '@shared/ipc'
import { readJson, writeJsonAtomic } from './storage/jsonFile'

const COLUMN_IDS: ColumnId[] = ['name', 'size', 'type', 'mtime', 'perms', 'owner', 'group']

/** Known column ids only, no repeats, the name always there. */
function cleanColumns(v: unknown, fallback: ColumnId[]): ColumnId[] {
  if (!Array.isArray(v)) return fallback
  const cols = [...new Set(v)].filter((c): c is ColumnId => COLUMN_IDS.includes(c))
  return cols.includes('name') ? cols : ['name', ...cols]
}

export function migrateLayout(layout: LayoutSettings, raw: Partial<LayoutSettings> | undefined): LayoutSettings {
  let columns = cleanColumns(layout.columns, DEFAULT_SETTINGS.layout.columns)
  // Before 0.1.5 "owner" showed "user:group" in one column; it now shows the user, next to its own group column.
  if (raw && !('dockColumns' in raw) && columns.includes('owner') && !columns.includes('group')) {
    const i = columns.indexOf('owner')
    columns = [...columns.slice(0, i + 1), 'group', ...columns.slice(i + 1)]
  }
  return { ...layout, columns, dockColumns: cleanColumns(layout.dockColumns, DEFAULT_SETTINGS.layout.dockColumns) }
}

/** settings.json in the portable data folder; unknown/missing keys fall back to defaults. */
export class SettingsStore {
  private current: Settings | null = null
  private writing: Promise<void> = Promise.resolve()

  constructor(private readonly file: string) {}

  async get(): Promise<Settings> {
    if (!this.current) {
      const raw = await readJson<Partial<Settings>>(this.file, {})
      this.current = {
        ...DEFAULT_SETTINGS,
        ...raw,
        layout: migrateLayout({ ...DEFAULT_SETTINGS.layout, ...(raw.layout ?? {}) }, raw.layout),
        bookmarks: Array.isArray(raw.bookmarks) ? raw.bookmarks : [],
        transfers: { ...DEFAULT_SETTINGS.transfers, ...(raw.transfers ?? {}) },
        editor: { ...DEFAULT_SETTINGS.editor, ...(raw.editor ?? {}) },
        terminal: { ...DEFAULT_SETTINGS.terminal, ...(raw.terminal ?? {}) }
      }
    }
    return this.current
  }

  set(settings: Settings): Promise<void> {
    this.current = settings
    // serialize writes so an older snapshot never lands after a newer one
    this.writing = this.writing.then(() => writeJsonAtomic(this.file, settings))
    return this.writing
  }
}
