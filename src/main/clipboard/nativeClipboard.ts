// Loads native/wbclip.node (CF_HDROP file lists on the Windows clipboard) and never lets it crash the app:
// every call returns undefined when the addon is missing or Windows refuses the clipboard.
import { existsSync } from 'node:fs'
import { join } from 'node:path'

interface WbClip {
  readFiles(): { files: string[]; move: boolean } | null
  writeFiles(paths: string[], move: boolean, marker?: string): true
  writeMarker(marker: string, text: string): true
  readMarker(): string | null
  hasFiles(): boolean
  sequence(): number
  /** DPAPI (CryptProtectData) for the current Windows user; older builds of the addon lack them. */
  protect?(data: Buffer): Buffer
  unprotect?(data: Buffer): Buffer
  /** Virtual files for Explorer; older builds of the addon lack them. */
  setVirtualHandler?(fn: (r: VirtualEvent) => void): true
  offerVirtual?(id: number, marker: string, text: string, items: { name: string; size: number; mtime: number; dir: boolean }[]): true
  respond?(req: number, data: Buffer | null): boolean
  virtualStatus?(): VirtualStatus
  selfTest?(): true
  startDrag?(id: number, marker: string, text: string, items: VirtualItemInfo[]): DragResult
  respondList?(req: number, items: VirtualItemInfo[] | null): boolean
}

/**
 * How a drag of virtual files ended. effect != 0: dropped outside the app (Explorer copies the files).
 * own: released over the app itself at screen point x, y (physical pixels), handled by the app.
 * Neither: cancelled (Esc) or the button was already up.
 */
export interface DragResult {
  effect: number
  own: boolean
  shift?: boolean
  x?: number
  y?: number
}

export interface VirtualItemInfo {
  name: string
  size: number
  mtime: number
  dir: boolean
}
/** A drop target (Explorer) needs the file list of drag offer `offer`: answer with respondList. */
export interface VirtualListRequest {
  req: number
  offer: number
  list: true
}
export type VirtualEvent = VirtualRequest | VirtualListRequest | { selftest: string }

/** Explorer wants bytes of file `index` of offer `offer` (or released that stream: close). */
export interface VirtualRequest {
  req: number
  offer: number
  index: number
  offset: number
  length: number
  close: boolean
}
export interface VirtualStatus {
  /** Last offer put on the clipboard and the HRESULT of OleSetClipboard. */
  offer: number
  hr: number
  /** The clipboard still holds our virtual offer. */
  owned: boolean
}
export interface NativeVirtual {
  setHandler(fn: (r: VirtualEvent) => void): boolean
  offer(id: number, marker: string, text: string, items: { name: string; size: number; mtime: number; dir: boolean }[]): boolean
  respond(req: number, data: Buffer | null): void
  status(): VirtualStatus | undefined
  selfTest(): boolean
  /** Drag & drop of virtual files (older addons lack it). */
  /** Runs the whole drag (blocks until the button is released). Throws if Windows refuses it. */
  startDrag?(id: number, marker: string, text: string, items: VirtualItemInfo[]): DragResult
  respondList?(req: number, items: VirtualItemInfo[] | null): void
}

export interface NativeClipboard {
  /** DPAPI for "Ricorda su questo PC"; null if the addon (or this function) isn't available. Throws on failure. */
  readonly dpapi: { protect(data: Buffer): Buffer; unprotect(data: Buffer): Buffer } | null
  readonly loaded: boolean
  /** Virtual files (remote -> Explorer while downloading); null with an older addon. */
  readonly virtual: NativeVirtual | null
  /** Last error from the addon (e.g. "Cannot open the clipboard (Windows error 5)"). */
  readonly lastError: string | undefined
  readFiles(): { files: string[]; move: boolean } | null | undefined
  writeFiles(paths: string[], move: boolean, marker: string): boolean
  writeMarker(marker: string, text: string): boolean
  readMarker(): string | null | undefined
  hasFiles(): boolean
  /** Changes whenever anyone writes the clipboard; readable even when the clipboard can't be opened. */
  sequence(): number | undefined
}

/** Candidate locations: packaged (resources/native) and dev (<project>/native). */
export function addonCandidates(resourcesPath: string | undefined, appPath: string): string[] {
  const out: string[] = []
  if (resourcesPath) out.push(join(resourcesPath, 'native', 'wbclip.node'))
  out.push(join(appPath, 'native', 'wbclip.node'))
  return out
}

export function loadNativeClipboard(candidates: string[], log: (msg: string) => void = console.warn): NativeClipboard {
  let addon: WbClip | null = null
  let lastError: string | undefined
  if (process.platform === 'win32') {
    for (const file of candidates) {
      if (!existsSync(file)) continue
      try {
        const mod = { exports: {} as WbClip }
        process.dlopen(mod, file)
        addon = mod.exports
        break
      } catch (e) {
        lastError = (e as Error).message
        log(`wbclip: cannot load ${file}: ${lastError}`)
      }
    }
    if (!addon && !lastError) lastError = 'native/wbclip.node not found (run npm run build:native)'
  } else lastError = 'not Windows'

  const call = <T>(fn: (a: WbClip) => T): T | undefined => {
    if (!addon) return undefined
    try {
      const v = fn(addon)
      lastError = undefined
      return v
    } catch (e) {
      lastError = (e as Error).message
      log(`wbclip: ${lastError}`)
      return undefined
    }
  }

  return {
    get loaded() {
      return addon !== null
    },
    get lastError() {
      return lastError
    },
    get dpapi() {
      const a = addon
      return a?.protect && a.unprotect ? { protect: (d: Buffer) => a.protect!(d), unprotect: (d: Buffer) => a.unprotect!(d) } : null
    },
    get virtual(): NativeVirtual | null {
      const a = addon
      if (!a?.setVirtualHandler || !a.offerVirtual || !a.respond) return null
      return {
        setHandler: (fn) => call(() => a.setVirtualHandler!(fn)) === true,
        offer: (id, marker, text, items) => call(() => a.offerVirtual!(id, marker, text, items)) === true,
        respond: (req, data) => void call(() => a.respond!(req, data)),
        status: () => call(() => a.virtualStatus!()),
        selfTest: () => call(() => a.selfTest!()) === true,
        ...(a.startDrag && a.respondList
          ? {
              startDrag: (id: number, marker: string, text: string, items: VirtualItemInfo[]) => a.startDrag!(id, marker, text, items),
              respondList: (req: number, items: VirtualItemInfo[] | null) => void call(() => a.respondList!(req, items))
            }
          : {})
      }
    },
    readFiles: () => call((a) => a.readFiles()),
    writeFiles: (paths, move, marker) => call((a) => a.writeFiles(paths, move, marker)) === true,
    writeMarker: (marker, text) => call((a) => a.writeMarker(marker, text)) === true,
    readMarker: () => call((a) => a.readMarker()),
    hasFiles: () => call((a) => a.hasFiles()) ?? false,
    sequence: () => call((a) => a.sequence())
  }
}
