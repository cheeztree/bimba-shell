import { DEFAULT_SETTINGS, type Settings } from '@shared/ipc'
import { readJson, writeJsonAtomic } from './storage/jsonFile'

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
        layout: { ...DEFAULT_SETTINGS.layout, ...(raw.layout ?? {}) },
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
