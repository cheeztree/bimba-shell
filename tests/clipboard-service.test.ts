// Which source does Ctrl+V use? Internal copy vs Explorer files vs a path as text, with a fake Windows clipboard.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { PasteOutcome, QueueItem } from '@shared/ipc'
import { ClipboardService } from '../src/main/clipboard/ClipboardService'
import { TransferQueue } from '../src/main/transfer/TransferQueue'
import type { ConflictReply } from '../src/main/transfer/CopyEngine'
import type { NativeClipboard, NativeVirtual } from '../src/main/clipboard/nativeClipboard'
import { LocalFs } from '../src/main/fs/LocalFs'

/** Simulates the Windows clipboard: one owner at a time, like the real one. */
class FakeWinClipboard implements NativeClipboard {
  loaded = true
  lastError: string | undefined
  dpapi = null
  virtual: NativeVirtual | null = null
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
let items: Map<string, QueueItem>
let conflicts: ConflictReply[]
let queue: TransferQueue
const lfs = new LocalFs()
const L = { kind: 'local' } as const

/** Ctrl+V and wait for the queue item it created. */
async function paste(): Promise<{ outcome: PasteOutcome; item?: QueueItem }> {
  const outcome = await svc.paste(L, join(work, 'dst'))
  if (outcome.kind !== 'queued') return { outcome }
  await queue.whenIdle()
  return { outcome, item: items.get(outcome.jobId) }
}

beforeEach(() => {
  rmSync(work, { recursive: true, force: true })
  mkdirSync(join(work, 'src'), { recursive: true })
  mkdirSync(join(work, 'dst'), { recursive: true })
  writeFileSync(join(work, 'src', 'a ✓.txt'), 'A')
  writeFileSync(join(work, 'src', 'b.txt'), 'B')
  win = new FakeWinClipboard()
  items = new Map()
  conflicts = []
  queue = new TransferQueue({
    lease: async () => ({ endpoint: { fs: lfs, host: 'local' }, release: () => {} }),
    label: () => 'Questo PC',
    askConflict: async () => conflicts.shift() ?? null,
    emit: (i) => items.set(i.id, i),
    emitRemoved: () => {}
  })
  svc = new ClipboardService({
    native: win,
    readText: async () => win.data.text ?? '',
    writeText: (t) => win.external({ text: t }),
    endpoint: () => ({ fs: lfs, host: 'local' }),
    queue,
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
    const { outcome, item } = await paste()
    expect(outcome.kind).toBe('queued')
    expect(readFileSync(join(work, 'dst', 'a ✓.txt'), 'utf8')).toBe('A')
    expect(item).toMatchObject({ state: 'done', filesDone: 1, title: 'Copia "a ✓.txt"', direction: 'local' })
  })

  it('Ctrl+X then Ctrl+V moves once and empties the clipboard', async () => {
    svc.copy(L, [join(work, 'src', 'b.txt')], true)
    expect(win.data.move).toBe(true) // Explorer sees a cut too
    const { item } = await paste()
    expect(item?.state).toBe('done')
    expect(item!.refresh.map((x) => x.path).sort()).toEqual([join(work, 'dst'), join(work, 'src')].sort())
    expect(existsSync(join(work, 'src', 'b.txt'))).toBe(false)
    win.external({}) // nothing else on the clipboard
    expect((await paste()).outcome).toEqual({ kind: 'empty' })
  })

  it('files copied in Explorer win over an older internal copy', async () => {
    svc.copy(L, [join(work, 'src', 'a ✓.txt')], false)
    win.external({ files: [join(work, 'src', 'b.txt')], move: false })
    expect(svc.status()).toMatchObject({ source: 'explorer', count: 1 })
    await paste()
    expect(existsSync(join(work, 'dst', 'b.txt'))).toBe(true)
    expect(existsSync(join(work, 'dst', 'a ✓.txt'))).toBe(false)
  })

  it('Explorer cut (Preferred DropEffect = move) moves the files', async () => {
    win.external({ files: [join(work, 'src', 'b.txt')], move: true })
    await paste()
    expect(existsSync(join(work, 'src', 'b.txt'))).toBe(false)
    expect(existsSync(join(work, 'dst', 'b.txt'))).toBe(true)
  })

  it('a path copied as text opens that folder', async () => {
    win.external({ text: '  "C:\\Users\\Public\\Documents"  ' })
    expect((await paste()).outcome).toEqual({ kind: 'navigate', target: 'local', path: 'C:\\Users\\Public\\Documents' })
    win.external({ text: '/var/www/app' })
    expect((await paste()).outcome).toEqual({ kind: 'navigate', target: 'remote', path: '/var/www/app' })
    win.external({ text: 'just some words' })
    expect((await paste()).outcome).toEqual({ kind: 'empty' })
  })

  it('text copied after our Ctrl+C replaces it', async () => {
    svc.copy(L, [join(work, 'src', 'a ✓.txt')], false)
    win.external({ text: '/etc' })
    expect((await paste()).outcome).toEqual({ kind: 'navigate', target: 'remote', path: '/etc' })
  })

  it('if Windows refuses the clipboard, the internal copy still works', async () => {
    win.denied = true
    svc.copy(L, [join(work, 'src', 'a ✓.txt')], false)
    expect(svc.status().source).toBe('internal')
    expect((await paste()).item?.state).toBe('done')
    expect(existsSync(join(work, 'dst', 'a ✓.txt'))).toBe(true)
  })

  it('write refused but a later read works: the internal copy is still used', async () => {
    win.denied = true
    svc.copy(L, [join(work, 'src', 'a ✓.txt')], false)
    win.denied = false // Windows error 5 comes and goes; the clipboard still holds the old content
    expect(svc.status().source).toBe('internal')
    expect((await paste()).item?.state).toBe('done')
    // ...but a later copy in another app still wins
    win.external({ files: [join(work, 'src', 'b.txt')], move: false })
    expect(svc.status().source).toBe('explorer')
  })

  it('conflict answers flow through the prompt; cancel reports cancelled', async () => {
    writeFileSync(join(work, 'dst', 'a ✓.txt'), 'old')
    svc.copy(L, [join(work, 'src', 'a ✓.txt')], false)
    conflicts.push({ action: 'rename', applyToAll: false })
    await paste()
    expect(readFileSync(join(work, 'dst', 'a ✓ (1).txt'), 'utf8')).toBe('A')
    // no answer queued -> dialog closed with Esc: the queue item is cancelled
    expect((await paste()).item?.state).toBe('cancelled')
  })

  it('remote copy staged for Explorer: download as a queue item, then CF_HDROP of the staged files', async () => {
    const remoteLike = { kind: 'remote', sessionId: 's1' } as const
    svc.copy(remoteLike, [join(work, 'src', 'a ✓.txt'), join(work, 'src', 'b.txt')], false)
    expect(win.data.text).toBe([join(work, 'src', 'a ✓.txt'), join(work, 'src', 'b.txt')].join('\n'))
    await svc.prepareExplorer(false)
    const staged = win.data.files ?? []
    expect(staged).toHaveLength(2)
    expect(staged.every((f) => f.startsWith(join(work, 'staging')))).toBe(true)
    expect(readFileSync(staged.find((f) => f.endsWith('b.txt'))!, 'utf8')).toBe('B')
    expect([...items.values()].at(-1)).toMatchObject({ title: 'Preparazione per Esplora file', state: 'done', direction: 'down' })
    // our own staged copy is still recognised as ours: Ctrl+V in the app copies from the remote source
    expect(svc.status()).toMatchObject({ source: 'internal', count: 2 })
  })

  it('remote Ctrl+C is offered at once as virtual files; Explorer reads bytes on demand, no staging', async () => {
    type Handler = Parameters<NativeVirtual['setHandler']>[0]
    let handler: Handler = () => {}
    let current = { offer: 0, hr: 0, owned: false }
    const offered: { id: number; marker: string; items: { name: string; dir: boolean; size: number }[] }[] = []
    const replies = new Map<number, Buffer | null>()
    win.virtual = {
      setHandler: (fn) => ((handler = fn), true),
      offer: (id, marker, text, list) => {
        offered.push({ id, marker, items: list })
        win.data = { marker, text }
        win.seq++
        current = { offer: id, hr: 0, owned: true }
        return true
      },
      respond: (req, data) => void replies.set(req, data),
      status: () => current,
      selfTest: () => true
    }
    const opened: string[] = []
    svc = new ClipboardService({
      native: win,
      readText: async () => win.data.text ?? '',
      writeText: (t) => win.external({ text: t }),
      endpoint: () => ({ fs: lfs, host: 'local' }),
      queue,
      stagingDir: join(work, 'staging'),
      openRemote: async (_ref, path) => {
        opened.push(path)
        const buf = readFileSync(path)
        return { read: async (o, l) => buf.subarray(o, o + l), close: () => {} }
      }
    })
    mkdirSync(join(work, 'src', 'dir'))
    writeFileSync(join(work, 'src', 'dir', 'c.txt'), 'CCC')
    const remoteLike = { kind: 'remote', sessionId: 's1' } as const
    svc.copy(remoteLike, [join(work, 'src', 'b.txt'), join(work, 'src', 'dir')], false)
    await svc.prepareExplorer(false) // returns once the offer is on the clipboard: nothing downloaded
    expect(offered).toHaveLength(1)
    expect(offered[0].items.map((i) => i.name)).toEqual(['b.txt', 'dir', 'dir' + String.fromCharCode(92) + 'c.txt'])
    expect(items.size).toBe(0) // no queue item, no staging
    expect(svc.status()).toMatchObject({ source: 'internal', count: 2 })
    // Explorer pastes: reads item 2 (dir\c.txt) in two pieces, then closes it
    handler({ req: 1, offer: 1, index: 2, offset: 0, length: 2, close: false })
    handler({ req: 2, offer: 1, index: 2, offset: 2, length: 10, close: false })
    handler({ req: 3, offer: 1, index: 1, offset: 0, length: 10, close: false }) // a folder has no bytes
    await new Promise((r) => setTimeout(r, 50))
    expect(replies.get(1)?.toString()).toBe('CC')
    expect(replies.get(2)?.toString()).toBe('C')
    expect(replies.get(3)).toBeNull()
    expect(opened).toEqual([join(work, 'src', 'dir', 'c.txt')]) // opened once for both reads
    handler({ req: 4, offer: 1, index: 2, offset: 0, length: 0, close: true })
  })

  it("Explorer's copy of virtual files shows in the queue with its progress, and can be cancelled there", async () => {
    type Handler = Parameters<NativeVirtual['setHandler']>[0]
    let handler: Handler = () => {}
    const replies = new Map<number, Buffer | null>()
    let offerId = 0
    win.virtual = {
      setHandler: (fn) => ((handler = fn), true),
      offer: (id, marker, text) => {
        win.data = { marker, text }
        win.seq++
        offerId = id
        return true
      },
      respond: (req, data) => void replies.set(req, data),
      status: () => ({ offer: offerId, hr: 0, owned: true }),
      selfTest: () => true
    }
    svc = new ClipboardService({
      native: win,
      readText: async () => win.data.text ?? '',
      writeText: (t) => win.external({ text: t }),
      endpoint: () => ({ fs: lfs, host: 'local' }),
      queue,
      stagingDir: join(work, 'staging'),
      openRemote: async (_ref, path) => {
        const buf = readFileSync(path)
        return { read: async (o, l) => buf.subarray(o, o + l), close: () => {} }
      }
    })
    writeFileSync(join(work, 'src', 'big.bin'), Buffer.alloc(1000, 7))
    const R = { kind: 'remote', sessionId: 's1' } as const
    const tick = () => new Promise((r) => setTimeout(r, 30))
    svc.copy(R, [join(work, 'src', 'b.txt'), join(work, 'src', 'big.bin')], false)
    await svc.prepareExplorer(false)
    expect(items.size).toBe(0) // nothing until Explorer starts reading
    handler({ req: 1, offer: 1, index: 1, offset: 0, length: 400, close: false })
    await tick()
    let it1 = queue.list()[0]
    expect(it1).toMatchObject({ external: true, state: 'running', title: 'Copia 2 elementi in Esplora risorse', bytesTotal: 1001, bytesDone: 400, filesTotal: 2, direction: 'down' })
    handler({ req: 2, offer: 1, index: 1, offset: 400, length: 4096, close: false })
    handler({ req: 3, offer: 1, index: 0, offset: 0, length: 4096, close: false })
    await tick()
    it1 = queue.list().find((i) => i.id === it1.id)!
    expect(it1).toMatchObject({ state: 'done', bytesDone: 1001, filesDone: 2 })
    // a second paste of the same copy is a new item; cancelling it makes Explorer's next read fail
    handler({ req: 4, offer: 1, index: 1, offset: 0, length: 100, close: false })
    await tick()
    const it2 = [...items.values()].find((i) => i.id !== it1.id)!
    expect(it2.state).toBe('running')
    queue.action(it2.id, 'pause') // not possible for Explorer's copy
    expect(items.get(it2.id)!.state).toBe('running')
    queue.action(it2.id, 'cancel')
    expect(items.get(it2.id)!.state).toBe('cancelled')
    handler({ req: 5, offer: 1, index: 1, offset: 100, length: 100, close: false })
    await tick()
    expect(replies.get(5)).toBeNull()
    await queue.whenIdle()
  })
})
