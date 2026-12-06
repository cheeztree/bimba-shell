// Which source does Ctrl+V use? Internal copy vs Explorer files vs a path as text, with a fake Windows clipboard.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { OperationProgress, PromptAnswer } from '@shared/ipc'
import { ClipboardService } from '../src/main/clipboard/ClipboardService'
import type { NativeClipboard } from '../src/main/clipboard/nativeClipboard'
import { LocalFs } from '../src/main/fs/LocalFs'

/** Simulates the Windows clipboard: one owner at a time, like the real one. */
class FakeWinClipboard implements NativeClipboard {
  loaded = true
  lastError: string | undefined
  denied = false
  data: { files?: string[]; move?: boolean; marker?: string; text?: string } = {}
  seq = 1
  readFiles() {
    if (this.denied) return undefined
    return this.data.files ? { files: this.data.files, move: !!this.data.move } : null
  }
  writeFiles(paths: string[], move: boolean, marker: string) {
    if (this.denied) return false
    this.data = { files: paths, move, marker }
    this.seq++
    return true
  }
  writeMarker(marker: string, text: string) {
    if (this.denied) return false
    this.data = { marker, text }
    this.seq++
    return true
  }
  readMarker() {
    return this.denied ? undefined : (this.data.marker ?? null)
  }
  sequence() {
    return this.seq
  }
  hasFiles() {
    return !!this.data.files
  }
  /** Another app (Explorer, a text editor) writes the clipboard. */
  external(d: { files?: string[]; move?: boolean; text?: string }) {
    this.data = { ...d }
    this.seq++
  }
}

const work = mkdtempSync(join(tmpdir(), 'sshwb-clipsvc-'))
let win: FakeWinClipboard
let svc: ClipboardService
let progress: OperationProgress[]
let conflicts: PromptAnswer[]
const lfs = new LocalFs()
const L = { kind: 'local' } as const

beforeEach(() => {
  rmSync(work, { recursive: true, force: true })
  mkdirSync(join(work, 'src'), { recursive: true })
  mkdirSync(join(work, 'dst'), { recursive: true })
  writeFileSync(join(work, 'src', 'a ✓.txt'), 'A')
  writeFileSync(join(work, 'src', 'b.txt'), 'B')
  win = new FakeWinClipboard()
  progress = []
  conflicts = []
  svc = new ClipboardService({
    native: win,
    readText: async () => win.data.text ?? '',
    writeText: (t) => win.external({ text: t }),
    endpoint: () => ({ fs: lfs, host: 'local' }),
    label: () => 'Questo PC',
    askConflict: async () => conflicts.shift() ?? null,
    emitProgress: (p) => progress.push(p),
    stagingDir: join(work, 'staging')
  })
})
afterAll(() => rmSync(work, { recursive: true, force: true }))

describe('ClipboardService', () => {
  it('Ctrl+C on local files writes CF_HDROP for Explorer, Ctrl+V pastes them', async () => {
    svc.copy(L, [join(work, 'src', 'a ✓.txt')], false)
    expect(win.data.files).toEqual([join(work, 'src', 'a ✓.txt')])
    expect(win.data.move).toBe(false)
    expect(svc.status()).toMatchObject({ source: 'internal', count: 1, native: true })
    const r = await svc.paste(L, join(work, 'dst'))
    expect(r).toMatchObject({ kind: 'done', copied: 1 })
    expect(readFileSync(join(work, 'dst', 'a ✓.txt'), 'utf8')).toBe('A')
    expect(progress.at(-1)).toMatchObject({ state: 'done', filesDone: 1, title: 'Copia di "a ✓.txt"' })
  })

  it('Ctrl+X then Ctrl+V moves once and empties the clipboard', async () => {
    svc.copy(L, [join(work, 'src', 'b.txt')], true)
    expect(win.data.move).toBe(true) // Explorer sees a cut too
    const r = await svc.paste(L, join(work, 'dst'))
    expect(r.kind).toBe('done')
    if (r.kind === 'done') expect(r.refresh.map((x) => x.path).sort()).toEqual([join(work, 'dst'), join(work, 'src')].sort())
    expect(existsSync(join(work, 'src', 'b.txt'))).toBe(false)
    win.external({}) // nothing else on the clipboard
    expect(await svc.paste(L, join(work, 'dst'))).toEqual({ kind: 'empty' })
  })

  it('files copied in Explorer win over an older internal copy', async () => {
    svc.copy(L, [join(work, 'src', 'a ✓.txt')], false)
    win.external({ files: [join(work, 'src', 'b.txt')], move: false })
    expect(svc.status()).toMatchObject({ source: 'explorer', count: 1 })
    await svc.paste(L, join(work, 'dst'))
    expect(existsSync(join(work, 'dst', 'b.txt'))).toBe(true)
    expect(existsSync(join(work, 'dst', 'a ✓.txt'))).toBe(false)
  })

  it('Explorer cut (Preferred DropEffect = move) moves the files', async () => {
    win.external({ files: [join(work, 'src', 'b.txt')], move: true })
    await svc.paste(L, join(work, 'dst'))
    expect(existsSync(join(work, 'src', 'b.txt'))).toBe(false)
    expect(existsSync(join(work, 'dst', 'b.txt'))).toBe(true)
  })

  it('a path copied as text opens that folder', async () => {
    win.external({ text: '  "C:\\Users\\Public\\Documents"  ' })
    expect(await svc.paste(L, join(work, 'dst'))).toEqual({ kind: 'navigate', target: 'local', path: 'C:\\Users\\Public\\Documents' })
    win.external({ text: '/var/www/app' })
    expect(await svc.paste(L, join(work, 'dst'))).toEqual({ kind: 'navigate', target: 'remote', path: '/var/www/app' })
    win.external({ text: 'just some words' })
    expect(await svc.paste(L, join(work, 'dst'))).toEqual({ kind: 'empty' })
  })

  it('text copied after our Ctrl+C replaces it', async () => {
    svc.copy(L, [join(work, 'src', 'a ✓.txt')], false)
    win.external({ text: '/etc' })
    expect(await svc.paste(L, join(work, 'dst'))).toEqual({ kind: 'navigate', target: 'remote', path: '/etc' })
  })

  it('if Windows refuses the clipboard, the internal copy still works', async () => {
    win.denied = true
    svc.copy(L, [join(work, 'src', 'a ✓.txt')], false)
    expect(svc.status().source).toBe('internal')
    expect((await svc.paste(L, join(work, 'dst'))).kind).toBe('done')
    expect(existsSync(join(work, 'dst', 'a ✓.txt'))).toBe(true)
  })

  it('write refused but a later read works: the internal copy is still used', async () => {
    win.denied = true
    svc.copy(L, [join(work, 'src', 'a ✓.txt')], false)
    win.denied = false // Windows error 5 comes and goes; the clipboard still holds the old content
    expect(svc.status().source).toBe('internal')
    expect((await svc.paste(L, join(work, 'dst'))).kind).toBe('done')
    // ...but a later copy in another app still wins
    win.external({ files: [join(work, 'src', 'b.txt')], move: false })
    expect(svc.status().source).toBe('explorer')
  })

  it('conflict answers flow through the prompt; cancel reports cancelled', async () => {
    writeFileSync(join(work, 'dst', 'a ✓.txt'), 'old')
    svc.copy(L, [join(work, 'src', 'a ✓.txt')], false)
    conflicts.push({ kind: 'conflict', action: 'rename', applyToAll: false })
    await svc.paste(L, join(work, 'dst'))
    expect(readFileSync(join(work, 'dst', 'a ✓ (1).txt'), 'utf8')).toBe('A')
    // no answer queued -> dialog closed with Esc
    const r = await svc.paste(L, join(work, 'dst'))
    expect(r.kind).toBe('cancelled')
    expect(progress.at(-1)?.state).toBe('cancelled')
  })
})
