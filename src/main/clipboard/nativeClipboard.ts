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
}

export interface NativeClipboard {
  /** DPAPI for "Ricorda su questo PC"; null if the addon (or this function) isn't available. Throws on failure. */
  readonly dpapi: { protect(data: Buffer): Buffer; unprotect(data: Buffer): Buffer } | null
  readonly loaded: boolean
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
    readFiles: () => call((a) => a.readFiles()),
    writeFiles: (paths, move, marker) => call((a) => a.writeFiles(paths, move, marker)) === true,
    writeMarker: (marker, text) => call((a) => a.writeMarker(marker, text)) === true,
    readMarker: () => call((a) => a.readMarker()),
    hasFiles: () => call((a) => a.hasFiles()) ?? false,
    sequence: () => call((a) => a.sequence())
  }
}
