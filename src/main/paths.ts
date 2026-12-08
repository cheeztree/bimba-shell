import { accessSync, constants, existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { app } from 'electron'

export interface DataPaths {
  /** Root of everything the app persists (portable: next to the executable). */
  dataDir: string
  portable: boolean
  knownHosts: string
  sessions: string
  vault: string
  settings: string
  macros: string
  tunnels: string
  /** Tabs open at the last close, for "riprendi la sessione precedente". */
  lastSession: string
  cache: string
}

function writable(dir: string): boolean {
  try {
    mkdirSync(dir, { recursive: true })
    accessSync(dir, constants.W_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Resolve the data folder. Order:
 *  1. SSHWB_DATA_DIR env var (tests / power users)
 *  2. packaged: <folder of the portable .exe>/data  (electron-builder sets PORTABLE_EXECUTABLE_DIR;
 *     for an unpacked build it is the folder containing the exe)
 *  3. dev: <project>/data
 * Falls back to %APPDATA% only if the portable folder is read-only, and reports portable=false.
 */
export function resolveDataPaths(): DataPaths {
  let dataDir: string
  if (process.env.SSHWB_DATA_DIR) dataDir = process.env.SSHWB_DATA_DIR
  else if (app.isPackaged) dataDir = join(process.env.PORTABLE_EXECUTABLE_DIR ?? dirname(app.getPath('exe')), 'data')
  else dataDir = join(app.getAppPath(), 'data')

  let portable = true
  if (!writable(dataDir)) {
    portable = false
    // fallback folder in %APPDATA%; one used under an earlier name of the app is kept if it already exists
    const appData = app.getPath('appData')
    const old = ['SSH Workbench', 'BimbaShell'].map((n) => join(appData, n)).find((d) => existsSync(d))
    dataDir = old ?? join(appData, 'SamShell')
    mkdirSync(dataDir, { recursive: true })
  }

  return {
    dataDir,
    portable,
    knownHosts: join(dataDir, 'known_hosts.json'),
    sessions: join(dataDir, 'sessions.json'),
    vault: join(dataDir, 'vault.json'),
    settings: join(dataDir, 'settings.json'),
    macros: join(dataDir, 'macros.json'),
    tunnels: join(dataDir, 'tunnels.json'),
    lastSession: join(dataDir, 'last-session.json'),
    cache: join(dataDir, 'cache')
  }
}

/** Must run before app 'ready' so Chromium writes its profile inside the data folder too. */
export function redirectElectronPaths(paths: DataPaths): void {
  const electronDir = join(paths.dataDir, 'electron')
  app.setPath('userData', electronDir)
  app.setPath('sessionData', electronDir)
  app.setPath('crashDumps', join(electronDir, 'crashes'))
  app.setAppLogsPath(join(electronDir, 'logs'))
}
