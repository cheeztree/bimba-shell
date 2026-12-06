import { randomUUID } from 'node:crypto'
import type { Macro, MacroInput } from '@shared/macros'
import { readJson, writeJsonAtomic } from '../storage/jsonFile'

interface MacrosFile {
  version: 1
  macros: Macro[]
}

/** macros.json in the data folder. Macros are plain keystrokes (like MobaXterm's): no secrets expected. */
export class MacroStore {
  private data: MacrosFile | null = null
  private writing: Promise<void> = Promise.resolve()

  constructor(private readonly file: string) {}

  async list(): Promise<Macro[]> {
    return structuredClone((await this.load()).macros)
  }

  async save(input: MacroInput): Promise<{ macros: Macro[]; id: string }> {
    const d = await this.load()
    const name = input.name.trim()
    if (!name) throw new Error('Il nome della macro è obbligatorio')
    if (d.macros.some((m) => m.id !== input.id && m.name.toLowerCase() === name.toLowerCase())) throw new Error(`Esiste già una macro "${name}"`)
    const shortcut = input.shortcut?.trim() || undefined
    if (shortcut) {
      const other = d.macros.find((m) => m.id !== input.id && m.shortcut === shortcut)
      if (other) throw new Error(`${shortcut} è già usata da "${other.name}"`)
    }
    const macro: Macro = { id: input.id ?? randomUUID(), name, text: input.text, ...(shortcut ? { shortcut } : {}) }
    const i = d.macros.findIndex((m) => m.id === macro.id)
    if (i >= 0) d.macros[i] = macro
    else d.macros.push(macro)
    await this.persist()
    return { macros: await this.list(), id: macro.id }
  }

  /** Adds macros from an export file; same name = already there. A shortcut already in use is dropped. */
  async importMacros(list: Macro[]): Promise<number> {
    const d = await this.load()
    let n = 0
    for (const m of list) {
      const name = typeof m?.name === 'string' ? m.name.trim() : ''
      if (!name || typeof m.text !== 'string' || d.macros.some((x) => x.name.toLowerCase() === name.toLowerCase())) continue
      const shortcut = typeof m.shortcut === 'string' && m.shortcut.trim() && !d.macros.some((x) => x.shortcut === m.shortcut) ? m.shortcut.trim() : undefined
      d.macros.push({ id: randomUUID(), name, text: m.text, ...(shortcut ? { shortcut } : {}) })
      n++
    }
    if (n) await this.persist()
    return n
  }

  async remove(id: string): Promise<Macro[]> {
    const d = await this.load()
    d.macros = d.macros.filter((m) => m.id !== id)
    await this.persist()
    return this.list()
  }

  async move(id: string, delta: number): Promise<Macro[]> {
    const d = await this.load()
    const i = d.macros.findIndex((m) => m.id === id)
    const j = i + delta
    if (i >= 0 && j >= 0 && j < d.macros.length) {
      ;[d.macros[i], d.macros[j]] = [d.macros[j], d.macros[i]]
      await this.persist()
    }
    return this.list()
  }

  private async load(): Promise<MacrosFile> {
    if (!this.data) {
      const raw = await readJson<Partial<MacrosFile>>(this.file, {})
      const macros = Array.isArray(raw.macros)
        ? raw.macros.filter((m): m is Macro => !!m && typeof m.id === 'string' && typeof m.name === 'string' && typeof m.text === 'string')
        : []
      this.data = { version: 1, macros }
    }
    return this.data
  }

  private persist(): Promise<void> {
    const snapshot = structuredClone(this.data)
    this.writing = this.writing.then(() => writeJsonAtomic(this.file, snapshot))
    return this.writing
  }
}
