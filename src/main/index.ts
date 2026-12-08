import { basename, extname, join } from 'node:path'
import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeImage, nativeTheme, safeStorage, screen, shell, type IpcMainInvokeEvent, type NativeImage } from 'electron'
import type { EventChannels, FsRef, InvokeChannels, SendChannels } from '@shared/ipc'
import { normalizeTheme, WINDOW_BACKGROUND } from '@shared/theme'
import { sanitizeRestore, type RestoreState } from '@shared/restore'
import { readJson, writeJsonAtomic } from './storage/jsonFile'
import { MonitorService } from './monitor/MonitorService'
import { openSftpFile } from './clipboard/virtualFiles'
import { redirectElectronPaths, resolveDataPaths } from './paths'
import { PromptBroker } from './PromptBroker'
import { SessionManager } from './SessionManager'
import { KnownHostsStore } from './ssh/hostKeys'
import { LocalFs } from './fs/LocalFs'
import type { FileSystem } from './fs/FileSystem'
import { SettingsStore } from './SettingsStore'
import { ClipboardService } from './clipboard/ClipboardService'
import { addonCandidates, loadNativeClipboard } from './clipboard/nativeClipboard'
import type { Endpoint } from './transfer/CopyEngine'
import { TransferQueue, type EndpointLease } from './transfer/TransferQueue'
import { RemoteFs } from './fs/RemoteFs'
import { localPath } from './fs/paths'
import { Vault } from './storage/Vault'
import { SessionLibrary } from './sessions/SessionLibrary'
import { scanPutty, scanSshConfig } from './sessions/importers'
import { EditorService } from './editor/EditorService'
import { MacroStore } from './sessions/MacroStore'
import { TunnelService } from './tunnels/TunnelService'
import { BackupService, parseBackup, type BackupFile } from './backup/BackupService'
import { SearchService } from './search/SearchService'
import { SyncService } from './sync/SyncService'
import { SshConnection, type Prompter } from './ssh/SshConnection'
import { openSplash, type Splash } from './splash'

// Portable: everything (including Chromium's profile) lives in the data folder.
const paths = resolveDataPaths()
redirectElectronPaths(paths)

if (!app.requestSingleInstanceLock()) app.quit()

let mainWindow: BrowserWindow | null = null

function emit<K extends keyof EventChannels>(channel: K, payload: EventChannels[K]): void {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload)
  if (channel === 'ssh:status') {
    const { sessionId, status } = payload as EventChannels['ssh:status']
    if (status.state === 'closed' || status.state === 'error') {
      editor.sessionClosed(sessionId)
      sync.sessionClosed(sessionId)
      monitor.sessionClosed(sessionId)
    }
  }
}

const prompts = new PromptBroker((req) => emit('prompt:request', req))
const knownHosts = new KnownHostsStore(paths.knownHosts)
const sessions = new SessionManager(emit, knownHosts, prompts.ask)
const settings = new SettingsStore(paths.settings)
const localFs = new LocalFs()
const fsFor = (ref: FsRef): FileSystem => (ref.kind === 'local' ? localFs : sessions.remoteFs(ref.sessionId))
const search = new SearchService({ fsFor, emit: (u) => emit('search:update', u) })
const endpointFor = (ref: FsRef): Endpoint => {
  if (ref.kind === 'local') return { fs: localFs, host: 'local' }
  const conn = sessions.get(ref.sessionId)
  if (!conn) throw new Error('La sessione è chiusa')
  return { fs: sessions.remoteFs(ref.sessionId), host: sessions.hostId(ref.sessionId), exec: (cmd) => conn.exec(cmd), execStream: (cmd) => conn.execStream(cmd) }
}
/** Endpoint for one queue item: remote side on a pooled SFTP connection, never the browsing channel. */
const leaseFor = async (ref: FsRef): Promise<EndpointLease> => {
  if (ref.kind === 'local') return { endpoint: { fs: localFs, host: 'local' }, release: () => {} }
  const conn = sessions.get(ref.sessionId)
  if (!conn) throw new Error('La sessione è chiusa')
  const lease = await sessions.leaseTransfer(ref.sessionId)
  return {
    endpoint: {
      fs: new RemoteFs(async () => lease.sftp),
      host: sessions.hostId(ref.sessionId),
      exec: (cmd) => conn.exec(cmd),
      execStream: (cmd) => conn.execStream(cmd)
    },
    release: (broken) => lease.release(broken),
    via: lease.via
  }
}
const queue = new TransferQueue({
  lease: leaseFor,
  label: (ref) => (ref.kind === 'local' ? 'Questo PC' : (sessions.get(ref.sessionId) ? sessions.hostId(ref.sessionId) : 'sessione chiusa')),
  askConflict: async (req) => {
    const a = await prompts.ask({ kind: 'conflict', ...req })
    return a && a.kind === 'conflict' ? { action: a.action, applyToAll: a.applyToAll } : null
  },
  emit: (item) => emit('queue:update', item),
  emitRemoved: (ids) => emit('queue:removed', { ids })
})
void settings.get().then((s) => queue.setLimits(s.transfers))
const sync = new SyncService({
  fsFor,
  transfer: (req, title) => void queue.add(req, { title, conflict: 'overwrite' }),
  emitWatch: (w) => emit('sync:watch', w)
})
const native = loadNativeClipboard(addonCandidates(app.isPackaged ? process.resourcesPath : undefined, app.getAppPath()))
const clip = new ClipboardService({
  native,
  readText: () => clipboard.readText(),
  writeText: (t) => void clipboard.writeText(t).catch((e) => console.warn('clipboard.writeText:', e)),
  endpoint: endpointFor,
  queue,
  stagingDir: join(paths.cache, 'clipboard'),
  // virtual files for Explorer: each file Explorer copies gets its own pooled SFTP channel
  openRemote: async (ref, path) => {
    if (ref.kind !== 'remote') throw new Error('not a remote file')
    const lease = await sessions.leaseTransfer(ref.sessionId)
    try {
      return await openSftpFile(lease.sftp, path, () => lease.release())
    } catch (e) {
      lease.release()
      throw e
    }
  }
})
void clip.cleanStaging()

// Saved sessions + master-password vault. "Ricorda su questo PC" uses DPAPI for the current Windows
// user straight from the native addon; Electron safeStorage is only a fallback (its key lives in
// Chromium's "Local State", which is written lazily and lost if the app is killed right after).
const dpapi = native.dpapi
const vault = new Vault(
  paths.vault,
  join(paths.dataDir, 'vault.local.json'),
  dpapi
    ? { available: () => true, encrypt: (d) => dpapi.protect(d), decrypt: (d) => dpapi.unprotect(d) }
    : {
        available: () => safeStorage.isEncryptionAvailable(),
        encrypt: (data) => safeStorage.encryptString(data.toString('base64')),
        decrypt: (data) => Buffer.from(safeStorage.decryptString(data), 'base64')
      }
)
const library = new SessionLibrary(paths.sessions, vault)
const macros = new MacroStore(paths.macros)
const vaultReady = app.whenReady().then(() => vault.init())

// SSH tunnels: each one has its own connection to a saved session. What the user types when it starts
// (password / passphrase not in the vault) stays in memory so it can reconnect by itself.
const tunnelSecrets = new Map<string, { password?: string; passphrase?: string }>()
const tunnels = new TunnelService({
  file: paths.tunnels,
  open: async (t, interactive) => {
    await vaultReady
    const { opts } = await library.connectOptions(t.savedId).catch(() => {
      throw new Error('La sessione salvata usata da questo tunnel non esiste più: modificalo e scegline un’altra')
    })
    const secrets = tunnelSecrets.get(t.id) ?? {}
    tunnelSecrets.set(t.id, secrets)
    if (opts.auth.type === 'password') opts.auth.password ??= secrets.password
    if (opts.auth.type === 'key') opts.auth.passphrase ??= secrets.passphrase
    const prompt: Prompter = interactive
      ? async (req) => {
          const a = await prompts.ask(req)
          if (a?.kind === 'text' && req.kind === 'password') secrets.password = a.value
          if (a?.kind === 'text' && req.kind === 'passphrase') secrets.passphrase = a.value
          return a
        }
      : async () => null
    return SshConnection.connect(opts, { knownHosts, prompt })
  },
  emit: (s) => emit('tunnel:update', s),
  forget: (id) => tunnelSecrets.delete(id)
})

// External editor. Files whose default action is to run them are never handed to the Windows
// association: a remote "deploy.ps1" must open as text, not execute.
const RUNNABLE = new Set(
  'exe com bat cmd ps1 psm1 psd1 vbs vbe js jse wsf wsh ws msi msp msc scr pif cpl hta lnk url reg inf scf jar application appref-ms appx msix ps1xml settingcontent-ms'.split(' ')
)
function startProcess(exe: string, file: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, [file], { detached: true, stdio: 'ignore', windowsHide: false })
    child.once('error', (e) => reject(new Error(`Impossibile avviare l'editor "${exe}": ${e.message}`)))
    child.once('spawn', () => {
      child.unref()
      resolve()
    })
  })
}
async function launchEditor(file: string): Promise<void> {
  const exe = (await settings.get()).editor.path.trim()
  if (exe) return startProcess(exe, file)
  const ext = extname(file).slice(1).toLowerCase()
  if (ext && !RUNNABLE.has(ext)) {
    const err = await shell.openPath(file)
    if (!err) return
  }
  return startProcess('notepad.exe', file)
}
const editor = new EditorService({
  remoteFs: (id) => sessions.remoteFs(id),
  hostLabel: (id) => sessions.hostId(id),
  launch: launchEditor,
  confirmOverwrite: async (file, remote, known) => {
    const a = await prompts.ask({ kind: 'edit-conflict', name: file.name, remotePath: file.remotePath, host: file.host, remote, known })
    return !!a && a.kind === 'confirm' && a.accept
  },
  emit: (file) => emit('edit:update', file),
  emitRemoved: (id) => emit('edit:removed', { id }),
  cacheDir: join(paths.cache, 'edit')
})
void editor.cleanCache()

let dragIcon: NativeImage | null = null
/** Icon shown under the cursor while dragging files out to Explorer (startDrag requires one). */
function getDragIcon(): NativeImage {
  if (!dragIcon) {
    const size = 32
    const buf = Buffer.alloc(size * size * 4)
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const i = (y * size + x) * 4
        const inside = x >= 6 && x < 26 && y >= 3 && y < 29
        const border = inside && (x === 6 || x === 25 || y === 3 || y === 28)
        // BGRA: light page with an accent border
        buf[i] = border ? 0xcc : 0xf0
        buf[i + 1] = border ? 0x7a : 0xf0
        buf[i + 2] = border ? 0x0e : 0xf0
        buf[i + 3] = inside ? 0xff : 0x00
      }
    }
    dragIcon = nativeImage.createFromBitmap(buf, { width: size, height: size })
  }
  return dragIcon
}

function handle<K extends keyof InvokeChannels>(
  channel: K,
  fn: (...args: Parameters<InvokeChannels[K]>) => ReturnType<InvokeChannels[K]> | Promise<ReturnType<InvokeChannels[K]>>
): void {
  ipcMain.handle(channel, (e: IpcMainInvokeEvent, ...args) => {
    if (!isTrustedSender(e.senderFrame?.url)) throw new Error('Untrusted IPC sender')
    return fn(...(args as Parameters<InvokeChannels[K]>))
  })
}

function listen<K extends keyof SendChannels>(channel: K, fn: (...args: Parameters<SendChannels[K]>) => void): void {
  ipcMain.on(channel, (e, ...args) => {
    if (!isTrustedSender(e.senderFrame?.url)) return
    fn(...(args as Parameters<SendChannels[K]>))
  })
}

function isTrustedSender(url: string | undefined): boolean {
  if (!url) return false
  if (process.env.ELECTRON_RENDERER_URL) return url.startsWith(process.env.ELECTRON_RENDERER_URL)
  return url.startsWith('file://')
}

handle('ssh:connect', async (opts) => ({ sessionId: await sessions.connect(opts) }))
handle('ssh:disconnect', (id) => sessions.disconnect(id))
handle('term:open', (id, cols, rows) => sessions.openTerminal(id, cols, rows))
handle('prompt:respond', (id, answer) => prompts.respond(id, answer))
let restoreWriting: Promise<void> = Promise.resolve()
const monitor = new MonitorService({
  exec: (id, command) => {
    const conn = sessions.get(id)
    if (!conn) return Promise.reject(new Error('sessione chiusa'))
    return conn.exec(command)
  },
  emit: (u) => emit('monitor:update', u)
})
handle('monitor:start', (id) => monitor.start(id))
handle('monitor:stop', (id) => monitor.stop(id))
handle('restore:get', async () => sanitizeRestore(await readJson<unknown>(paths.lastSession, null)))
handle('restore:set', (state: RestoreState) => {
  const clean = sanitizeRestore(state)
  // serialized, so an older list never lands after a newer one
  restoreWriting = restoreWriting.then(() => writeJsonAtomic(paths.lastSession, clean)).catch(() => {})
  return restoreWriting
})
handle('app:info', () => ({ dataDir: paths.dataDir, portable: paths.portable, version: app.getVersion() }))
handle('dialog:openFile', async (title) => {
  const opts = { title, properties: ['openFile' as const, 'showHiddenFiles' as const] }
  const res = mainWindow ? await dialog.showOpenDialog(mainWindow, opts) : await dialog.showOpenDialog(opts)
  return res.canceled ? null : (res.filePaths[0] ?? null)
})
handle('fs:list', (ref, path) => fsFor(ref).list(path))
handle('fs:home', (ref) => fsFor(ref).home())
handle('fs:stat', (ref, path) => fsFor(ref).stat(path))
handle('fs:mkdir', (ref, path) => fsFor(ref).mkdir(path))
handle('fs:rename', (ref, from, to) => fsFor(ref).rename(from, to))
handle('fs:delete', (ref, paths) => fsFor(ref).delete(paths))
handle('fs:chmod', (ref, paths, mode, recursive) => fsFor(ref).chmod(paths, mode, recursive))
handle('fs:complete', (ref, partial) => fsFor(ref).complete(partial))
handle('settings:get', () => settings.get())
/** Native parts (scrollbars, title bar, dialogs) and the window background follow the chosen theme. */
function applyTheme(theme: unknown): void {
  const t = normalizeTheme(theme)
  nativeTheme.themeSource = t
  mainWindow?.setBackgroundColor(WINDOW_BACKGROUND[t])
}
handle('settings:set', (s) => {
  queue.setLimits(s.transfers)
  applyTheme(s.layout?.theme)
  return settings.set(s)
})
handle('ssh:hostId', (id) => sessions.hostId(id))
handle('clip:copy', (ref, paths, move) => clip.copy(ref, paths, move))
handle('clip:paste', (ref, destDir) => clip.paste(ref, destDir))
handle('clip:prepareExplorer', () => clip.prepareExplorer(false))
handle('clip:status', () => clip.status())
handle('clip:virtualSelfTest', () => clip.virtualSelfTest())

// ---- export / import of servers and configuration
const backup = new BackupService({
  library,
  vault,
  tunnels,
  macros,
  knownHosts,
  settings: {
    get: () => settings.get(),
    set: async (s) => {
      await settings.set(s)
      queue.setLimits(s.transfers)
      applyTheme(s.layout?.theme)
    }
  }
})
let pendingBackup: BackupFile | null = null
const BACKUP_FILTERS = [{ name: 'Backup BimbaShell', extensions: ['json'] }]
handle('backup:export', async (opts) => {
  await vaultReady
  const file = await backup.build(opts) // before the dialog: a locked vault is reported at once
  const day = new Date().toISOString().slice(0, 10)
  const dOpts = { title: 'Esporta server e impostazioni', defaultPath: `bimbashell-backup-${day}.json`, filters: BACKUP_FILTERS }
  const res = mainWindow ? await dialog.showSaveDialog(mainWindow, dOpts) : await dialog.showSaveDialog(dOpts)
  if (res.canceled || !res.filePath) return null
  await writeJsonAtomic(res.filePath, file)
  return res.filePath
})
handle('backup:open', async () => {
  const dOpts = { title: 'Importa server e impostazioni', properties: ['openFile' as const], filters: BACKUP_FILTERS }
  const res = mainWindow ? await dialog.showOpenDialog(mainWindow, dOpts) : await dialog.showOpenDialog(dOpts)
  const path = res.canceled ? undefined : res.filePaths[0]
  if (!path) return null
  const st = await stat(path)
  if (st.size > 50 * 1024 * 1024) throw new Error('File troppo grande per essere un backup di BimbaShell')
  pendingBackup = parseBackup(await readFile(path, 'utf8'))
  return { ...(await backup.summary(pendingBackup)), file: basename(path) }
})
handle('backup:import', async (opts) => {
  if (!pendingBackup) throw new Error('Scegli prima il file da importare')
  await vaultReady
  const report = await backup.apply(pendingBackup, opts)
  pendingBackup = null
  return report
})
handle('drag:canRemote', () => clip.canDragOut)
handle('clip:writeText', (text) => clip.writeText(text))
handle('clip:readText', async () => (await clipboard.readText()) ?? '')
handle('queue:add', (req) => queue.add(req).id)
handle('queue:list', () => queue.list())
handle('queue:action', (id, action) => queue.action(id, action))
handle('queue:pauseAll', (paused) => queue.pauseAll(paused))
handle('queue:clearFinished', () => queue.clearFinished())
handle('vault:status', async () => {
  await vaultReady
  return vault.status()
})
handle('vault:create', async (password, remember) => {
  await vaultReady
  await vault.create(password, remember)
  return vault.status()
})
handle('vault:unlock', async (password, remember) => {
  await vaultReady
  return vault.unlock(password, remember)
})
handle('vault:lock', () => {
  vault.lock()
  return vault.status()
})
handle('vault:change', (oldPw, newPw) => vault.change(oldPw, newPw))
handle('vault:forget', async () => {
  await vault.forget()
  return vault.status()
})
handle('vault:reset', async () => {
  await vault.reset()
  return vault.status()
})
handle('saved:list', async () => {
  await vaultReady
  return library.list()
})
handle('saved:save', (s, secret) => library.save(s, secret))
handle('saved:delete', (ids) => library.remove(ids))
handle('saved:move', (ids, folder) => library.move(ids, folder))
handle('saved:duplicate', (id) => library.duplicate(id))
handle('saved:folder', (op) => library.folder(op))
handle('saved:connect', async (id, tmuxName) => {
  await vaultReady
  const { opts, name } = await library.connectOptions(id, tmuxName)
  const sessionId = await sessions.connect(opts)
  void library.touch(id)
  return { sessionId, title: name, ...(opts.tmux ? { tmux: opts.tmux } : {}) }
})
handle('import:scan', async () => library.markExisting([...(await scanSshConfig()), ...(await scanPutty())]))
handle('import:apply', (items) => library.importSessions(items))
handle('edit:open', (sessionId, remotePath) => editor.open(sessionId, remotePath))
handle('edit:openLocal', (path) => launchEditor(path))
handle('edit:list', () => editor.list())
handle('macro:list', () => macros.list())
handle('macro:save', (m) => macros.save(m))
handle('macro:delete', (id) => macros.remove(id))
handle('macro:move', (id, delta) => macros.move(id, delta))
handle('sync:compare', (id, opts) => sync.compare(id, opts))
handle('sync:execute', (id, opts, actions) => sync.execute(id, opts, actions))
handle('sync:watchStart', (id, opts) => sync.startWatch(id, opts))
handle('sync:watchStop', (id) => sync.stopWatch(id))
handle('sync:watchList', () => sync.listWatches())
handle('search:start', (ref, query) => search.start(ref, query))
handle('search:cancel', (id) => search.cancel(id))
handle('tunnel:list', () => tunnels.list())
handle('tunnel:save', (t) => tunnels.save(t))
handle('tunnel:delete', (id) => tunnels.remove(id))
handle('tunnel:start', (id) => tunnels.start(id))
handle('tunnel:stop', (id) => tunnels.stop(id))
let autoStarted = false
handle('tunnel:autostart', async () => {
  if (autoStarted) return
  autoStarted = true
  await tunnels.autoStart()
})
handle('edit:action', (id, action) => editor.action(id, action, (p) => shell.showItemInFolder(p)))
listen('term:write', (id, data) => sessions.write(id, data))
listen('term:resize', (id, cols, rows) => sessions.resize(id, cols, rows))
// Local files dragged out of a panel: Windows performs the drag, so Explorer (or any app) can take them.
listen('drag:start', (files) => {
  const ok = Array.isArray(files) && files.length > 0 && files.every((f) => typeof f === 'string' && !localPath.isRoot(f) && existsSync(f))
  if (ok && mainWindow) mainWindow.webContents.startDrag({ file: files[0], files, icon: getDragIcon() })
})

// Remote files dragged out of a panel: virtual files, so Explorer copies them over SFTP when dropped.
// The drag runs in the main process and blocks it until the drop (like webContents.startDrag does).
let remoteDragging = false
listen('drag:remote', async (ref, paths) => {
  if (ref?.kind !== 'remote' || !Array.isArray(paths) || !paths.every((p) => typeof p === 'string')) return
  if (remoteDragging) return
  remoteDragging = true
  try {
    const r = await clip.startDrag(ref, paths)
    if (r === 'too-many') {
      emit('drag:ended', { dropped: false, ref, error: 'Troppi file da trascinare: usa Ctrl+C e incolla in Esplora file, o scarica nella cartella locale' })
    } else if (r.own && r.x !== undefined && r.y !== undefined && mainWindow && !mainWindow.isDestroyed()) {
      // released over the app: the panel under the cursor takes the files (point in client coordinates)
      const dip = screen.screenToDipPoint({ x: r.x, y: r.y })
      const b = mainWindow.getContentBounds()
      const zoom = mainWindow.webContents.getZoomFactor() || 1
      emit('drag:ended', { dropped: false, at: { x: (dip.x - b.x) / zoom, y: (dip.y - b.y) / zoom }, ref, paths, shift: !!r.shift })
    } else emit('drag:ended', { dropped: r.effect !== 0 })
  } catch (e) {
    console.warn('remote drag:', e)
    emit('drag:ended', { dropped: false, ref, error: `Trascinamento non riuscito: ${(e as Error).message}` })
  } finally {
    remoteDragging = false
  }
})

function createWindow(splash?: Splash): void {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 800,
    minHeight: 500,
    show: false,
    backgroundColor: WINDOW_BACKGROUND.dark,
    title: 'BimbaShell',
    // the packaged .exe carries the icon (build/icon.ico); in development it comes from resources/
    ...(app.isPackaged ? {} : { icon: join(app.getAppPath(), 'resources', 'icon.png') }),
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false
    }
  })
  void settings.get().then((s) => applyTheme(s.layout.theme))
  // the splash fades out over the window as it appears
  mainWindow.once('ready-to-show', () => (splash ? splash.dismiss(() => mainWindow?.show()) : mainWindow?.show()))
  // Remote files copied with Ctrl+C: when the user switches to Explorer, have them ready to paste there.
  mainWindow.on('blur', () => void clip.prepareExplorer(true).catch((e) => console.warn('prepareExplorer:', e)))
  mainWindow.on('closed', () => {
    splash?.dismiss()
    prompts.cancelAll()
    mainWindow = null
  })

  // Never navigate away or open windows inside the app; external links go to the browser.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  mainWindow.webContents.on('will-navigate', (e) => e.preventDefault())

  if (process.env.ELECTRON_RENDERER_URL) void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
}

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  }
})

// The splash goes up first: loading the main window takes a moment and the user must see the app is starting.
app.whenReady().then(() => createWindow(openSplash()))
app.on('window-all-closed', () => {
  sessions.disconnectAll()
  tunnels.stopAll()
  search.cancelAll()
  sync.stopAll()
  editor.dispose()
  app.quit()
})
