import { join } from 'node:path'
import { app, BrowserWindow, clipboard, dialog, ipcMain, shell, type IpcMainInvokeEvent } from 'electron'
import type { EventChannels, FsRef, InvokeChannels, SendChannels } from '@shared/ipc'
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

// Portable: everything (including Chromium's profile) lives in the data folder.
const paths = resolveDataPaths()
redirectElectronPaths(paths)

if (!app.requestSingleInstanceLock()) app.quit()

let mainWindow: BrowserWindow | null = null

function emit<K extends keyof EventChannels>(channel: K, payload: EventChannels[K]): void {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload)
}

const prompts = new PromptBroker((req) => emit('prompt:request', req))
const sessions = new SessionManager(emit, new KnownHostsStore(paths.knownHosts), prompts.ask)
const settings = new SettingsStore(paths.settings)
const localFs = new LocalFs()
const fsFor = (ref: FsRef): FileSystem => (ref.kind === 'local' ? localFs : sessions.remoteFs(ref.sessionId))
const endpointFor = (ref: FsRef): Endpoint => {
  if (ref.kind === 'local') return { fs: localFs, host: 'local' }
  const conn = sessions.get(ref.sessionId)
  if (!conn) throw new Error('La sessione è chiusa')
  return { fs: sessions.remoteFs(ref.sessionId), host: sessions.hostId(ref.sessionId), exec: (cmd) => conn.exec(cmd) }
}
const native = loadNativeClipboard(addonCandidates(app.isPackaged ? process.resourcesPath : undefined, app.getAppPath()))
const clip = new ClipboardService({
  native,
  readText: () => clipboard.readText(),
  writeText: (t) => void clipboard.writeText(t).catch((e) => console.warn('clipboard.writeText:', e)),
  endpoint: endpointFor,
  label: (ref) => (ref.kind === 'local' ? 'Questo PC' : sessions.hostId(ref.sessionId)),
  askConflict: (req) => prompts.ask({ kind: 'conflict', ...req }),
  emitProgress: (p) => emit('op:progress', p),
  stagingDir: join(paths.cache, 'clipboard')
})
void clip.cleanStaging()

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
handle('settings:set', (s) => settings.set(s))
handle('ssh:hostId', (id) => sessions.hostId(id))
handle('clip:copy', (ref, paths, move) => clip.copy(ref, paths, move))
handle('clip:paste', (ref, destDir) => clip.paste(ref, destDir))
handle('clip:prepareExplorer', () => clip.prepareExplorer(false))
handle('clip:status', () => clip.status())
handle('clip:writeText', (text) => clip.writeText(text))
handle('op:cancel', (opId) => clip.cancel(opId))
listen('term:write', (id, data) => sessions.write(id, data))
listen('term:resize', (id, cols, rows) => sessions.resize(id, cols, rows))

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 800,
    minHeight: 500,
    show: false,
    backgroundColor: '#1e1e1e',
    title: 'SSH Workbench',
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
  mainWindow.once('ready-to-show', () => mainWindow?.show())
  // Remote files copied with Ctrl+C: when the user switches to Explorer, have them ready to paste there.
  mainWindow.on('blur', () => void clip.prepareExplorer(true).catch((e) => console.warn('prepareExplorer:', e)))
  mainWindow.on('closed', () => {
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

app.whenReady().then(createWindow)
app.on('window-all-closed', () => {
  sessions.disconnectAll()
  app.quit()
})
