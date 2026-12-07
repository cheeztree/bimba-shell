import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { DEFAULT_SETTINGS, type ColumnId, type FileEntry, type FsRef } from '@shared/ipc'
import { invalidate, useDirectory } from '../../state/dirCache'
import { updateLayout, updateSettings, useSettings } from '../../state/settings'
import { crumbs, joinPath, parentPath, sepOf, validName } from '../../lib/paths'
import { formatDate, formatSize, isDirLike, permString, typeLabel } from '../../lib/format'
import { ContextMenu, type MenuItem } from '../ContextMenu'
import { ConfirmDialog, PropertiesDialog, TextPromptDialog } from './FileDialogs'
import { SearchDialog } from './SearchDialog'

const ROW_H = 24

const COLUMNS: Record<ColumnId, { label: string; width: string; align?: 'right' }> = {
  name: { label: 'Nome', width: 'minmax(120px, 1fr)' },
  size: { label: 'Dimensione', width: '90px', align: 'right' },
  type: { label: 'Tipo', width: '110px' },
  mtime: { label: 'Modificato', width: '128px' },
  perms: { label: 'Permessi', width: '96px' },
  owner: { label: 'Utente', width: '96px' },
  group: { label: 'Gruppo', width: '96px' }
}
const ALL_COLUMNS: ColumnId[] = ['name', 'size', 'type', 'mtime', 'perms', 'owner', 'group']
/** A column header being dragged to a new place. */
const COL_MIME = 'application/x-sshwb-col'

/** Remote files dragged between panels (local files go through Windows: see onRowDragStart). */
const DRAG_MIME = 'application/x-sshwb'
let internalDrag: { ref: FsRef; paths: string[] } | null = null
/**
 * Remote files are dragged by Windows as virtual files, so they can also be dropped in Explorer. That drag
 * runs in the main process: released over the app it is cancelled there and comes back as 'drag:ended'
 * with the point, and the panel under it takes the files (see the effect in FilePanel).
 */
let canRemoteDrag = false
void window.workbench.invoke('drag:canRemote').then(
  (v) => (canRemoteDrag = v),
  () => undefined
)
window.workbench.on('drag:ended', () => {
  internalDrag = null
})
const sameRef = (a: FsRef, b: FsRef): boolean =>
  a.kind === b.kind && (a.kind === 'local' || (b.kind === 'remote' && a.sessionId === b.sessionId))

type SortDir = 1 | -1
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

function compare(col: ColumnId, a: FileEntry, b: FileEntry): number {
  switch (col) {
    case 'size':
      return a.size - b.size
    case 'mtime':
      return a.mtime - b.mtime
    case 'type':
      return collator.compare(typeLabel(a), typeLabel(b))
    case 'perms':
      return (a.mode ?? 0) - (b.mode ?? 0)
    case 'owner':
      return collator.compare(a.owner ?? '', b.owner ?? '')
    case 'group':
      return collator.compare(a.group ?? '', b.group ?? '')
    default:
      return collator.compare(a.name, b.name)
  }
}

export interface FilePanelProps {
  fsRef: FsRef
  title: string
  subtitle?: string
  /** '' = home (remote) or drives list (local). */
  initialPath: string
  active: boolean
  onActivate: () => void
  /** Bookmark scope: 'local' or "user@host:port". */
  bookmarkScope: string
  /** Which saved column set this panel shows and changes: the Files view's or the SFTP sidebar's. */
  columnsKey?: 'columns' | 'dockColumns'
  /** Navigate here when it changes (terminal "follow" mode). */
  followPath?: string | null
  headerExtra?: React.ReactNode
  onPathChange?: (path: string) => void
  /** Called on keys the panel does not handle (e.g. Tab to switch panels). */
  onUnhandledKey?: (e: React.KeyboardEvent) => boolean
  /** Ctrl+V found a path of the other kind (local vs remote) on the clipboard. Returns false if nobody can open it. */
  onOpenPath?: (target: 'local' | 'remote', path: string) => boolean
  /** Navigate here when `seq` changes (requests from outside, e.g. a pasted path). */
  gotoRequest?: { path: string; seq: number } | null
  /** Commander: the other panel, target of F5 (copy) / F6 (move). Without it F5 refreshes. */
  otherPanel?: { fsRef: FsRef; path: string; title: string }
}

type Dialog =
  | { kind: 'delete'; entries: FileEntry[] }
  | { kind: 'transfer'; entries: FileEntry[]; move: boolean }
  | { kind: 'mkdir' }
  | { kind: 'props'; entries: FileEntry[] }
  | { kind: 'search' }
  | null

export function FilePanel(props: FilePanelProps): React.JSX.Element {
  const { fsRef, active, onActivate, followPath, bookmarkScope } = props
  const columnsKey = props.columnsKey ?? 'columns'
  const sep = sepOf(fsRef)
  const settings = useSettings()
  const { showHidden } = settings.layout
  const columns = settings.layout[columnsKey]
  const setColumns = (cols: ColumnId[]): void => updateLayout({ [columnsKey]: cols })
  /** Column chooser open at this point (drawn from the current columns, so it stays right while open). */
  const [colMenu, setColMenu] = useState<{ x: number; y: number } | null>(null)
  const [dragCol, setDragCol] = useState<ColumnId | null>(null)

  const [path, setPath] = useState(props.initialPath)
  const [back, setBack] = useState<string[]>([])
  const [forward, setForward] = useState<string[]>([])
  const { listing, error, loading, refresh } = useDirectory(fsRef, path)

  const [sort, setSort] = useState<{ col: ColumnId; dir: SortDir }>({ col: 'name', dir: 1 })
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [focusName, setFocusName] = useState<string | null>(null)
  const [anchorName, setAnchorName] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  /** The list has keyboard focus: show the cursor row even where `active` is never set (SFTP sidebar). */
  const [listFocused, setListFocused] = useState(false)
  const searchTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const [renaming, setRenaming] = useState<string | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null)
  const [dialog, setDialog] = useState<Dialog>(null)
  const [opError, setOpError] = useState<string | null>(null)
  const [editingPath, setEditingPath] = useState(false)

  const scrollRef = useRef<HTMLDivElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const innerRef = useRef<HTMLDivElement>(null)
  /** Selection rectangle being drawn (content coordinates of the list). */
  const [marquee, setMarquee] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null)

  // Remote "" resolves to the home folder: adopt the canonical path without a history entry.
  useEffect(() => {
    if (listing && listing.path !== path && path === '' && fsRef.kind === 'remote') setPath(listing.path)
  }, [listing, path, fsRef.kind])

  useEffect(() => props.onPathChange?.(path), [path]) // eslint-disable-line react-hooks/exhaustive-deps

  const navigate = useCallback(
    (to: string, opts: { history?: boolean; focus?: string } = {}) => {
      if (to === path) return
      if (opts.history !== false) {
        setBack((b) => [...b.slice(-99), path])
        setForward([])
      }
      setPath(to)
      setSelected(new Set())
      setFocusName(opts.focus ?? null)
      setAnchorName(null)
      setSearch('')
      setRenaming(null)
      setOpError(null)
    },
    [path]
  )

  useEffect(() => {
    if (props.gotoRequest) navigate(props.gotoRequest.path)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.gotoRequest?.seq])

  // Follow the terminal's folder.
  useEffect(() => {
    if (followPath && followPath !== path) navigate(followPath)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [followPath])

  const rows = useMemo(() => {
    const list = (listing?.entries ?? []).filter((e) => showHidden || !e.hidden)
    const { col, dir } = sort
    list.sort((a, b) => {
      const da = isDirLike(a) ? 0 : 1
      const db = isDirLike(b) ? 0 : 1
      if (da !== db) return da - db // folders first, always
      return (compare(col, a, b) || collator.compare(a.name, b.name)) * dir
    })
    const parent = parentPath(sep, listing?.path ?? path)
    if (parent !== null) {
      list.unshift({ name: '..', path: parent, type: 'dir', size: 0, mtime: 0, hidden: false })
    }
    return list
  }, [listing, showHidden, sort, sep, path])

  const indexOf = useCallback((name: string | null) => (name === null ? -1 : rows.findIndex((r) => r.name === name)), [rows])
  const focusIndex = Math.max(0, indexOf(focusName))

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_H,
    overscan: 20
  })

  const focusRow = (i: number, extend = false, toggle = false): void => {
    const idx = Math.max(0, Math.min(rows.length - 1, i))
    const row = rows[idx]
    if (!row) return
    setFocusName(row.name)
    virtualizer.scrollToIndex(idx, { align: 'auto' })
    if (extend) {
      const a = Math.max(0, indexOf(anchorName ?? focusName))
      const [lo, hi] = a < idx ? [a, idx] : [idx, a]
      setSelected(new Set(rows.slice(lo, hi + 1).filter((r) => r.name !== '..').map((r) => r.name)))
    } else if (!toggle) {
      setAnchorName(row.name)
    }
  }

  // Focus the list when this panel becomes active.
  useEffect(() => {
    if (active && !editingPath && !dialog && !renaming) scrollRef.current?.focus({ preventScroll: true })
  }, [active, editingPath, dialog, renaming])

  const selectedEntries = (): FileEntry[] => {
    const sel = rows.filter((r) => selected.has(r.name) && r.name !== '..')
    if (sel.length) return sel
    const f = rows[focusIndex]
    return f && f.name !== '..' ? [f] : []
  }

  const open = (e: FileEntry): void => {
    if (e.name === '..') {
      const from = listing?.path ?? path
      navigate(e.path, { focus: from.slice(from.lastIndexOf(sep) + 1) || undefined })
    } else if (isDirLike(e)) navigate(e.path)
    else editFile(e)
  }

  /** F4 / double click on a file: external editor; remote files are uploaded back at every save. */
  const editFile = (e: FileEntry | undefined): void => {
    if (!e || e.name === '..' || isDirLike(e)) return
    setOpError(null)
    const p =
      fsRef.kind === 'remote'
        ? window.workbench.invoke('edit:open', fsRef.sessionId, e.path).then((f) => flash(`"${f.name}" aperto nell'editor: ogni salvataggio viene caricato sul server`))
        : window.workbench.invoke('edit:openLocal', e.path)
    void p.catch((err) => setOpError(errMsg(err)))
  }

  const goUp = (): void => {
    const parent = parentPath(sep, listing?.path ?? path)
    if (parent !== null) open({ name: '..', path: parent, type: 'dir', size: 0, mtime: 0, hidden: false })
  }

  const run = async (fn: () => Promise<unknown>, refreshPaths: string[] = [listing?.path ?? path]): Promise<boolean> => {
    setOpError(null)
    try {
      await fn()
      return true
    } catch (err) {
      setOpError((err as Error).message.replace(/^Error invoking remote method '[^']+': (\w*Error: )?/, ''))
      return false
    } finally {
      refreshPaths.forEach((p) => invalidate(fsRef, p))
    }
  }

  const doRename = async (entry: FileEntry, newName: string): Promise<void> => {
    setRenaming(null)
    const n = newName.trim()
    if (!n || n === entry.name) return
    const err = validName(sep, n)
    if (err) return setOpError(err)
    const dir = listing?.path ?? path
    if (await run(() => window.workbench.invoke('fs:rename', fsRef, entry.path, joinPath(sep, dir, n)))) setFocusName(n)
  }

  const isBookmarked = settings.bookmarks.some((b) => b.scope === bookmarkScope && b.path === (listing?.path ?? path))
  const toggleBookmark = (): void => {
    const p = listing?.path ?? path
    updateSettings((s) => ({
      ...s,
      bookmarks: isBookmarked
        ? s.bookmarks.filter((b) => !(b.scope === bookmarkScope && b.path === p))
        : [...s.bookmarks, { scope: bookmarkScope, path: p, label: p }]
    }))
  }

  const copyText = (text: string): void => void window.workbench.invoke('clip:writeText', text)
  const [notice, setNotice] = useState<string | null>(null)
  const noticeTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const flash = (msg: string): void => {
    setNotice(msg)
    clearTimeout(noticeTimer.current)
    noticeTimer.current = setTimeout(() => setNotice(null), 2500)
  }
  const errMsg = (err: unknown): string => (err as Error).message.replace(/^Error invoking remote method '[^']+': (\w*Error: )?/, '')
  const [cut, setCut] = useState<{ dir: string; names: Set<string> } | null>(null)

  /** Ctrl+C / Ctrl+X */
  const clipCopy = (move: boolean, entries = selectedEntries()): void => {
    if (!entries.length) return
    const n = entries.length === 1 ? `"${entries[0].name}"` : `${entries.length} elementi`
    void window.workbench.invoke('clip:copy', fsRef, entries.map((x) => x.path), move).then(
      () => {
        setCut(move ? { dir: listing?.path ?? path, names: new Set(entries.map((x) => x.name)) } : null)
        flash(`${n} ${move ? 'tagliat' : 'copiat'}${entries.length === 1 ? 'o' : 'i'} negli appunti`)
      },
      (err) => setOpError(errMsg(err))
    )
  }

  /** Remote files -> Explorer: download to a temp folder and offer them as files. */
  const copyForExplorer = (entries = selectedEntries()): void => {
    if (!entries.length) return
    void window.workbench
      .invoke('clip:copy', fsRef, entries.map((x) => x.path), false)
      .then(() => window.workbench.invoke('clip:prepareExplorer'))
      .then(
        () => flash('Pronti: incolla in Esplora file con Ctrl+V'),
        (err) => setOpError(errMsg(err))
      )
  }

  const pasteHere = async (): Promise<void> => {
    const dir = listing?.path ?? path
    setOpError(null)
    try {
      const r = await window.workbench.invoke('clip:paste', fsRef, dir === '' && fsRef.kind === 'local' ? '' : dir)
      if (r.kind === 'empty') flash('Niente da incollare')
      else if (r.kind === 'navigate') {
        let to = r.path
        if (r.target === fsRef.kind) {
          if (to === '~' || to.startsWith('~/')) to = (await window.workbench.invoke('fs:home', fsRef)) + to.slice(1)
          navigate(to)
        } else if (!props.onOpenPath?.(r.target, to)) {
          setOpError(`Gli appunti contengono un percorso ${r.target === 'local' ? 'locale' : 'remoto'}: ${to}`)
        }
      } else {
        setCut(null)
        flash('Aggiunto alla coda trasferimenti')
      }
    } catch (err) {
      invalidate(fsRef, dir)
      setOpError(errMsg(err))
    }
  }

  const onKeyDown = (e: React.KeyboardEvent): void => {
    if (renaming || dialog) return
    const ctrl = e.ctrlKey || e.metaKey
    const k = e.key
    const pageRows = Math.max(1, Math.floor((scrollRef.current?.clientHeight ?? 240) / ROW_H) - 1)
    let handled = true
    if (k === 'ArrowDown') focusRow(focusIndex + 1, e.shiftKey, ctrl)
    else if (k === 'ArrowUp') focusRow(focusIndex - 1, e.shiftKey, ctrl)
    else if (k === 'PageDown') focusRow(focusIndex + pageRows, e.shiftKey)
    else if (k === 'PageUp') focusRow(focusIndex - pageRows, e.shiftKey)
    else if (k === 'Home') focusRow(0, e.shiftKey)
    else if (k === 'End') focusRow(rows.length - 1, e.shiftKey)
    else if (k === 'Enter' && !e.altKey) rows[focusIndex] && open(rows[focusIndex])
    else if (k === 'Enter' && e.altKey) selectedEntries().length && setDialog({ kind: 'props', entries: selectedEntries() })
    else if (k === 'Backspace' && search) setSearch((s) => s.slice(0, -1))
    else if (k === 'Backspace' || (e.altKey && k === 'ArrowUp')) goUp()
    else if (e.altKey && k === 'ArrowLeft') goBack()
    else if (e.altKey && k === 'ArrowRight') goForward()
    else if (k === 'Insert' || (k === ' ' && !search)) {
      const r = rows[focusIndex]
      if (r && r.name !== '..') toggleSel(r.name)
      focusRow(focusIndex + 1)
    } else if (ctrl && k.toLowerCase() === 'a') setSelected(new Set(rows.filter((r) => r.name !== '..').map((r) => r.name)))
    else if (ctrl && e.altKey && k.toLowerCase() === 'h') updateLayout({ showHidden: !showHidden })
    else if (ctrl && e.shiftKey && k.toLowerCase() === 'c') copyText(selectedEntries().map((x) => x.name).join('\r\n'))
    else if (ctrl && e.altKey && k.toLowerCase() === 'c') copyText(selectedEntries().map((x) => x.path).join('\r\n'))
    else if (ctrl && !e.shiftKey && !e.altKey && k.toLowerCase() === 'c') clipCopy(false)
    else if (ctrl && !e.shiftKey && !e.altKey && k.toLowerCase() === 'x') clipCopy(true)
    else if (ctrl && !e.shiftKey && !e.altKey && k.toLowerCase() === 'v') void pasteHere()
    else if (ctrl && k.toLowerCase() === 'r') refresh()
    else if (ctrl && !e.shiftKey && !e.altKey && k.toLowerCase() === 'f') setDialog({ kind: 'search' })
    else if ((k === 'F5' || k === 'F6') && props.otherPanel && !ctrl && !e.altKey) {
      const sel = selectedEntries()
      if (sel.length) setDialog({ kind: 'transfer', entries: sel, move: k === 'F6' || e.shiftKey })
    } else if (k === 'F5') refresh()
    else if (k === 'F2') {
      const r = rows[focusIndex]
      if (r && r.name !== '..') setRenaming(r.name)
    } else if (k === 'F4' && !ctrl && !e.altKey) editFile(rows[focusIndex])
    else if (k === 'F7') setDialog({ kind: 'mkdir' })
    else if (k === 'F8' || k === 'Delete') {
      const sel = selectedEntries()
      if (sel.length) setDialog({ kind: 'delete', entries: sel })
    } else if (k === 'Escape') {
      if (search) setSearch('')
      else setSelected(new Set())
    } else if (k.length === 1 && !ctrl && !e.altKey) {
      // incremental search: jump to the first name starting with the typed letters
      const q = search + k.toLowerCase()
      const i = rows.findIndex((r) => r.name.toLowerCase().startsWith(q))
      if (i >= 0) {
        setSearch(q)
        focusRow(i)
        // select the match too, as Explorer does, so it is clearly visible
        setSelected(rows[i].name === '..' ? new Set() : new Set([rows[i].name]))
      }
      clearTimeout(searchTimer.current)
      searchTimer.current = setTimeout(() => setSearch(''), 1500)
    } else handled = props.onUnhandledKey?.(e) ?? false
    if (handled) {
      e.preventDefault()
      e.stopPropagation()
    }
  }

  const toggleSel = (name: string): void =>
    setSelected((s) => {
      const n = new Set(s)
      if (n.has(name)) n.delete(name)
      else n.add(name)
      return n
    })

  const goBack = (): void => {
    const prev = back.at(-1)
    if (prev === undefined) return
    setBack((b) => b.slice(0, -1))
    setForward((f) => [path, ...f])
    navigate(prev, { history: false })
  }
  const goForward = (): void => {
    const next = forward[0]
    if (next === undefined) return
    setForward((f) => f.slice(1))
    setBack((b) => [...b, path])
    navigate(next, { history: false })
  }

  const onRowMouseDown = (e: React.MouseEvent, i: number): void => {
    onActivate()
    const r = rows[i]
    if (e.button === 2) {
      if (!selected.has(r.name)) {
        setSelected(r.name === '..' ? new Set() : new Set([r.name]))
        setFocusName(r.name)
      }
      return
    }
    pendingSingle.current = null
    if (e.shiftKey) focusRow(i, true)
    else if (e.ctrlKey || e.metaKey) {
      if (r.name !== '..') toggleSel(r.name)
      setFocusName(r.name)
      setAnchorName(r.name)
    } else if (selected.has(r.name) && selected.size > 1) {
      // Keep the selection so it can be dragged; a plain click (no drag) narrows it on mouseup.
      pendingSingle.current = r.name
      setFocusName(r.name)
      setAnchorName(r.name)
    } else {
      setSelected(r.name === '..' ? new Set() : new Set([r.name]))
      setFocusName(r.name)
      setAnchorName(r.name)
    }
  }

  // ---- selection rectangle (like Explorer): drag from anywhere except a file name ----
  const onListPointerDown = (e: React.PointerEvent): void => {
    if (e.button !== 0 || renaming) return
    const t = e.target as HTMLElement
    if (t.closest('.fp-grab, input, button, select')) return
    const inner = innerRef.current
    const list = scrollRef.current
    if (!inner || !list) return
    const toContent = (cx: number, cy: number): { x: number; y: number } => {
      const r = inner.getBoundingClientRect()
      return { x: Math.max(0, Math.min(r.width, cx - r.left)), y: Math.max(0, Math.min(r.height, cy - r.top)) }
    }
    const additive = e.ctrlKey || e.metaKey
    const onEmpty = !t.closest('.fp-row')
    if (onEmpty && !additive) setSelected(new Set())
    const base = additive ? new Set(selected) : new Set<string>()
    const start = toContent(e.clientX, e.clientY)
    const x0 = e.clientX
    const y0 = e.clientY
    let last = { x: e.clientX, y: e.clientY }
    let drawing = false
    const update = (): void => {
      const p = toContent(last.x, last.y)
      setMarquee({ x0: start.x, y0: start.y, x1: p.x, y1: p.y })
      const top = Math.min(start.y, p.y)
      const bottom = Math.max(start.y, p.y)
      const lo = Math.max(0, Math.floor(top / ROW_H))
      const hi = Math.min(rows.length - 1, Math.floor(Math.max(top, bottom - 1) / ROW_H))
      const next = new Set(base)
      for (let i = lo; i <= hi; i++) if (rows[i] && rows[i].name !== '..') next.add(rows[i].name)
      setSelected(next)
      const edge = rows[p.y >= start.y ? hi : lo]
      if (edge) setFocusName(edge.name)
    }
    // scrolls while the pointer is above or below the list
    const timer = setInterval(() => {
      if (!drawing) return
      const r = list.getBoundingClientRect()
      const d = last.y < r.top ? last.y - r.top : last.y > r.bottom ? last.y - r.bottom : 0
      if (!d) return
      list.scrollTop += Math.max(-40, Math.min(40, d))
      update()
    }, 30)
    const move = (ev: PointerEvent): void => {
      last = { x: ev.clientX, y: ev.clientY }
      if (!drawing && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 5) return
      if (!drawing) {
        drawing = true
        pendingSingle.current = null
        window.getSelection()?.removeAllRanges()
      }
      update()
    }
    const end = (): void => {
      clearInterval(timer)
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', end)
      window.removeEventListener('pointercancel', end)
      if (drawing) setMarquee(null)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', end)
    window.addEventListener('pointercancel', end)
  }

  // ---- drag & drop ----
  const pendingSingle = useRef<string | null>(null)
  const [dropTarget, setDropTarget] = useState<{ dir: string; row: string | null } | null>(null)

  const onRowClick = (name: string): void => {
    if (pendingSingle.current === name) setSelected(new Set([name]))
    pendingSingle.current = null
  }

  const onRowDragStart = (e: React.DragEvent, r: FileEntry): void => {
    pendingSingle.current = null
    if (r.name === '..') return e.preventDefault()
    const entries = selected.has(r.name) ? selectedEntries() : [r]
    if (!selected.has(r.name)) setSelected(new Set([r.name]))
    const paths = entries.map((x) => x.path)
    if (fsRef.kind === 'local') {
      // Real OS drag: Explorer and our own panels (as 'Files') can both take it.
      e.preventDefault()
      window.workbench.send('drag:start', paths)
      return
    }
    if (canRemoteDrag) {
      e.preventDefault()
      window.workbench.send('drag:remote', fsRef, paths)
      return
    }
    internalDrag = { ref: fsRef, paths }
    e.dataTransfer.effectAllowed = 'copyMove'
    e.dataTransfer.setData(DRAG_MIME, JSON.stringify(internalDrag))
    e.dataTransfer.setData('text/plain', paths.join('\n'))
  }

  /** Folder a drop at this point would land in, or null if this drag can't be dropped here. */
  const dropAt = (e: React.DragEvent): { dir: string; row: string | null } | null => {
    const types = e.dataTransfer.types
    const internal = types.includes(DRAG_MIME)
    if (!internal && !types.includes('Files')) return null
    return targetAt(e.target as Element, internal ? internalDrag : null)
  }

  /** Drop target under element `el` (a folder row, or the open folder); null where nothing can land. */
  const targetAt = (el: Element, dragged: { ref: FsRef; paths: string[] } | null): { dir: string; row: string | null } | null => {
    const dir = listing?.path ?? path
    if (fsRef.kind === 'local' && dir === '') return null // drives list
    const rowEl = el.closest?.('.fp-row') as HTMLElement | null
    const row = rowEl ? rows.find((x) => x.name === rowEl.dataset.name) : undefined
    if (row && isDirLike(row) && !(dragged && sameRef(dragged.ref, fsRef) && dragged.paths.includes(row.path))) {
      return { dir: row.path, row: row.name }
    }
    return { dir, row: null }
  }

  const onListDragOver = (e: React.DragEvent): void => {
    const t = dropAt(e)
    if (!t) return
    e.preventDefault()
    // Files from Windows are always accepted as copy: answering "move" would make Explorer
    // delete the originals on its own while the queue is still copying. Shift-move is done by the queue.
    // (Windows drags of remote files allow only copy; Shift still makes the queue move them.)
    e.dataTransfer.dropEffect = e.dataTransfer.types.includes(DRAG_MIME) && e.shiftKey ? 'move' : 'copy'
    if (t.dir !== dropTarget?.dir || t.row !== dropTarget?.row) setDropTarget(t)
  }

  const onListDragLeave = (e: React.DragEvent): void => {
    if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) setDropTarget(null)
  }

  const onListDrop = (e: React.DragEvent): void => {
    const t = dropAt(e)
    setDropTarget(null)
    if (!t) return
    e.preventDefault()
    let source: FsRef
    let paths: string[]
    const raw = e.dataTransfer.getData(DRAG_MIME)
    const d = raw ? (JSON.parse(raw) as { ref: FsRef; paths: string[] }) : null
    if (d) {
      source = d.ref
      paths = d.paths
    } else {
      source = { kind: 'local' }
      paths = Array.from(e.dataTransfer.files)
        .map((f) => window.workbench.pathForFile(f))
        .filter(Boolean)
    }
    internalDrag = null
    dropFiles(source, paths, t.dir, e.shiftKey)
  }

  const dropFiles = (source: FsRef, paths: string[], destDir: string, move: boolean): void => {
    if (!paths.length) return
    const srcSep = sepOf(source)
    if (sameRef(source, fsRef) && paths.every((p) => parentPath(srcSep, p) === destDir)) return // dropped where it already is
    onActivate()
    setOpError(null)
    void window.workbench.invoke('queue:add', { source, paths, target: fsRef, destDir, move }).then(
      () => flash(`${move ? 'Spostamento' : 'Copia'} aggiunto alla coda trasferimenti`),
      (err) => setOpError(errMsg(err))
    )
  }

  // A Windows drag of remote files released over the app (see drag:remote in the main process)
  const remoteDrop = useRef<(ev: { at?: { x: number; y: number }; ref?: FsRef; paths?: string[]; shift?: boolean; error?: string }) => void>(undefined)
  remoteDrop.current = (ev) => {
    const list = scrollRef.current
    if (!list) return
    if (ev.error) {
      if (ev.ref && sameRef(ev.ref, fsRef) && rootRef.current?.classList.contains('active')) setOpError(ev.error)
      return
    }
    if (!ev.at || !ev.ref || !ev.paths) return
    const el = document.elementFromPoint(ev.at.x, ev.at.y)
    if (!el || !list.contains(el)) return
    const t = targetAt(el, { ref: ev.ref, paths: ev.paths })
    if (t) dropFiles(ev.ref, ev.paths, t.dir, !!ev.shift)
  }
  useEffect(() => window.workbench.on('drag:ended', (ev) => remoteDrop.current?.(ev)), [])

  const rowMenu = (e: React.MouseEvent): void => {
    e.preventDefault()
    const sel = selectedEntries()
    const one = sel.length === 1 ? sel[0] : null
    const items: MenuItem[] = [
      one && !isDirLike(one)
        ? { label: 'Modifica', shortcut: 'F4', onClick: () => editFile(one) }
        : { label: 'Apri', shortcut: 'Invio', disabled: !one, onClick: () => one && open(one) },
      { separator: true },
      { label: 'Copia', shortcut: 'Ctrl+C', disabled: !sel.length, onClick: () => clipCopy(false, sel) },
      { label: 'Taglia', shortcut: 'Ctrl+X', disabled: !sel.length, onClick: () => clipCopy(true, sel) },
      { label: 'Incolla', shortcut: 'Ctrl+V', onClick: () => void pasteHere() },
      ...(fsRef.kind === 'remote'
        ? [{ label: 'Copia per Esplora file', disabled: !sel.length, onClick: () => copyForExplorer(sel) } as MenuItem]
        : []),
      ...(props.otherPanel
        ? ([
            { separator: true },
            { label: `Copia in ${props.otherPanel.title}…`, shortcut: 'F5', disabled: !sel.length, onClick: () => setDialog({ kind: 'transfer', entries: sel, move: false }) },
            { label: `Sposta in ${props.otherPanel.title}…`, shortcut: 'F6', disabled: !sel.length, onClick: () => setDialog({ kind: 'transfer', entries: sel, move: true }) }
          ] as MenuItem[])
        : []),
      { separator: true },
      { label: 'Copia nomi come testo', shortcut: 'Ctrl+Shift+C', disabled: !sel.length, onClick: () => copyText(sel.map((x) => x.name).join('\r\n')) },
      { label: 'Copia percorsi completi', shortcut: 'Ctrl+Alt+C', disabled: !sel.length, onClick: () => copyText(sel.map((x) => x.path).join('\r\n')) },
      { separator: true },
      { label: 'Rinomina', shortcut: 'F2', disabled: !one, onClick: () => one && setRenaming(one.name) },
      { label: 'Elimina', shortcut: 'F8', disabled: !sel.length, onClick: () => setDialog({ kind: 'delete', entries: sel }) },
      { label: 'Nuova cartella', shortcut: 'F7', onClick: () => setDialog({ kind: 'mkdir' }) },
      { separator: true },
      { label: 'Aggiorna', shortcut: 'Ctrl+R', onClick: refresh },
      { label: 'Cerca file…', shortcut: 'Ctrl+F', onClick: () => setDialog({ kind: 'search' }) },
      { label: 'Proprietà e permessi', shortcut: 'Alt+Invio', disabled: !sel.length, onClick: () => setDialog({ kind: 'props', entries: sel }) }
    ]
    setMenu({ x: e.clientX, y: e.clientY, items })
  }

  const headerMenu = (e: React.MouseEvent): void => {
    e.preventDefault()
    setColMenu({ x: e.clientX, y: e.clientY })
  }
  const defaultColumns = DEFAULT_SETTINGS.layout[columnsKey]
  const columnItems = (): MenuItem[] => [
    ...ALL_COLUMNS.filter((c) => c !== 'name').map(
      (c): MenuItem => ({
        label: COLUMNS[c].label,
        checked: columns.includes(c),
        keepOpen: true,
        // a column turned on goes back to its usual place among the ones shown
        onClick: () =>
          setColumns(
            columns.includes(c)
              ? columns.filter((x) => x !== c)
              : (() => {
                  const after = ALL_COLUMNS.slice(0, ALL_COLUMNS.indexOf(c)).filter((x) => columns.includes(x)).pop()
                  const i = after ? columns.indexOf(after) + 1 : columns.length
                  return [...columns.slice(0, i), c, ...columns.slice(i)]
                })()
          )
      })
    ),
    { separator: true },
    {
      label: 'Colonne predefinite',
      disabled: columns.join() === defaultColumns.join(),
      onClick: () => setColumns(defaultColumns)
    }
  ]
  /** Header dropped on another header: the dragged column takes its place. */
  const dropColumn = (target: ColumnId): void => {
    if (!dragCol || dragCol === target) return
    const rest = columns.filter((c) => c !== dragCol)
    const from = columns.indexOf(dragCol)
    const to = columns.indexOf(target)
    const i = rest.indexOf(target) + (from < to ? 1 : 0)
    setColumns([...rest.slice(0, i), dragCol, ...rest.slice(i)])
  }

  const grid = columns.map((c) => COLUMNS[c].width).join(' ')
  const shownPath = listing?.path ?? path
  const selEntries = rows.filter((r) => selected.has(r.name))
  const selSize = selEntries.filter((r) => !isDirLike(r)).reduce((a, r) => a + r.size, 0)
  const myBookmarks = settings.bookmarks.filter((b) => b.scope === bookmarkScope)

  return (
    <div ref={rootRef} className={`file-panel ${active ? 'active' : ''} ${dropTarget && !dropTarget.row ? 'drop-target' : ''}`} onMouseDown={onActivate}>
      <div className="fp-head">
        <span className="fp-title">{props.title}</span>
        {props.subtitle && <span className="fp-sub">{props.subtitle}</span>}
        <span className="spacer" />
        {loading && listing && <span className="fp-sync" title="Aggiornamento in corso">⟳</span>}
        <button
          className="icon"
          aria-label="Colonne"
          title="Scegli le colonne (si spostano anche trascinandone il titolo)"
          onClick={(e) => {
            const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
            setColMenu({ x: r.right - 200, y: r.bottom + 2 })
          }}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
            <rect x="3" y="4" width="18" height="16" rx="2" />
            <path d="M9 4v16M15 4v16" />
          </svg>
        </button>
        {props.headerExtra}
      </div>
      <div className="fp-nav">
        <button className="icon" aria-label="Indietro (Alt+←)" title="Indietro (Alt+←)" disabled={!back.length} onClick={goBack}>
          ←
        </button>
        <button className="icon" aria-label="Avanti (Alt+→)" title="Avanti (Alt+→)" disabled={!forward.length} onClick={goForward}>
          →
        </button>
        <button className="icon" aria-label="Cartella superiore (Backspace)" title="Cartella superiore (Backspace)" onClick={goUp}>
          ↑
        </button>
        <button className="icon" aria-label="Aggiorna (Ctrl+R)" title="Aggiorna (Ctrl+R)" onClick={refresh}>
          ⟳
        </button>
        <button className="icon" aria-label="Cerca file (Ctrl+F)" title="Cerca file in questa cartella e nelle sottocartelle (Ctrl+F)" onClick={() => setDialog({ kind: 'search' })}>
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden="true">
            <circle cx="10.5" cy="10.5" r="6.5" />
            <path d="m20 20-4.8-4.8" />
          </svg>
        </button>
        {editingPath ? (
          <PathInput
            fsRef={fsRef}
            initial={shownPath}
            onSubmit={(p) => {
              setEditingPath(false)
              if (p.trim()) navigate(p.trim())
            }}
            onCancel={() => setEditingPath(false)}
          />
        ) : (
          <div className="breadcrumb" onDoubleClick={() => setEditingPath(true)} title="Doppio clic per scrivere un percorso">
            {crumbs(sep, shownPath).map((c, i, all) => (
              <span key={c.path + i} className="crumb">
                <button className={i === all.length - 1 ? 'current' : ''} onClick={() => navigate(c.path)}>
                  {c.label}
                </button>
                {i < all.length - 1 && c.label !== '/' && <span className="crumb-sep">›</span>}
              </span>
            ))}
            <button className="crumb-edit" aria-label="Modifica percorso" onClick={() => setEditingPath(true)}>
              ✎
            </button>
          </div>
        )}
        <button
          className={`icon ${isBookmarked ? 'star-on' : ''}`}
          aria-label="Preferiti"
          title={isBookmarked ? 'Rimuovi dai preferiti' : 'Preferiti'}
          onClick={(e) => {
            const items: MenuItem[] = [
              { label: isBookmarked ? 'Rimuovi questa cartella dai preferiti' : 'Aggiungi questa cartella ai preferiti', onClick: toggleBookmark },
              ...(myBookmarks.length ? [{ separator: true } as MenuItem] : []),
              ...myBookmarks.map((b) => ({ label: b.label, onClick: () => navigate(b.path) }))
            ]
            const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
            setMenu({ x: r.left, y: r.bottom + 2, items })
          }}
        >
          ★
        </button>
      </div>

      <div className="fp-cols" style={{ gridTemplateColumns: grid }} onContextMenu={headerMenu}>
        {columns.map((c) => (
          <button
            key={c}
            className={`fp-col ${COLUMNS[c].align === 'right' ? 'right' : ''} ${dragCol === c ? 'dragging' : ''}`}
            title="Clic per ordinare · trascina per spostare · clic destro per scegliere le colonne"
            draggable
            onDragStart={(e) => {
              e.dataTransfer.setData(COL_MIME, c)
              e.dataTransfer.effectAllowed = 'move'
              setDragCol(c)
            }}
            onDragEnd={() => setDragCol(null)}
            onDragOver={(e) => {
              if (!dragCol) return
              e.preventDefault()
              e.dataTransfer.dropEffect = 'move'
            }}
            onDrop={(e) => {
              e.preventDefault()
              dropColumn(c)
              setDragCol(null)
            }}
            onClick={() => setSort((s) => ({ col: c, dir: s.col === c ? ((-s.dir) as SortDir) : 1 }))}
          >
            {COLUMNS[c].label}
            {sort.col === c ? (sort.dir === 1 ? ' ▲' : ' ▼') : ''}
          </button>
        ))}
      </div>

      <div
        ref={scrollRef}
        className="fp-list"
        tabIndex={0}
        role="grid"
        aria-label={`${props.title} ${shownPath}`}
        onKeyDown={onKeyDown}
        onFocus={(e) => e.target === e.currentTarget && setListFocused(true)}
        onBlur={(e) => e.target === e.currentTarget && setListFocused(false)}
        onPointerDown={onListPointerDown}
        onContextMenu={rowMenu}
        onDragOver={onListDragOver}
        onDragLeave={onListDragLeave}
        onDrop={onListDrop}
      >
        {!listing && loading && (
          <div className="fp-empty fp-loading" role="status">
            <span className="spinner" aria-hidden />
            Caricamento…
          </div>
        )}
        {!listing && error && <div className="fp-empty error-text">{error}</div>}
        {listing && rows.length === 0 && <div className="fp-empty">Cartella vuota</div>}
        <div ref={innerRef} style={{ height: Math.max(virtualizer.getTotalSize(), 1), minHeight: '100%', position: 'relative' }}>
          {marquee && (
            <div
              className="fp-marquee"
              style={{
                left: Math.min(marquee.x0, marquee.x1),
                top: Math.min(marquee.y0, marquee.y1),
                width: Math.abs(marquee.x1 - marquee.x0),
                height: Math.abs(marquee.y1 - marquee.y0)
              }}
            />
          )}
          {virtualizer.getVirtualItems().map((v) => {
            const r = rows[v.index]
            const isSel = selected.has(r.name)
            const isFocus = v.index === focusIndex
            return (
              <div
                key={r.name}
                className={`fp-row ${isSel ? 'sel' : ''} ${isFocus && (active || listFocused) ? 'focus' : ''} ${r.hidden ? 'hidden-file' : ''} ${cut && cut.dir === shownPath && cut.names.has(r.name) ? 'cut' : ''} ${dropTarget?.row === r.name ? 'drop-row' : ''}`}
                style={{ transform: `translateY(${v.start}px)`, gridTemplateColumns: grid }}
                data-name={r.name}
                onDragStart={(e) => onRowDragStart(e, r)}
                onDragEnd={() => (internalDrag = null)}
                onClick={() => onRowClick(r.name)}
                onMouseDown={(e) => onRowMouseDown(e, v.index)}
                onDoubleClick={() => open(r)}
                title={r.linkTarget ? `→ ${r.linkTarget}` : undefined}
              >
                {columns.map((c) => (
                  <Cell key={c} col={c} entry={r} renaming={renaming === r.name} onRename={(n) => void doRename(r, n)} />
                ))}
              </div>
            )
          })}
        </div>
        {search && <div className="fp-search">Cerca: {search}</div>}
      </div>

      {(opError || (error && listing)) && (
        <div className="fp-error" role="alert">
          {opError ?? error}
          <button className="icon" aria-label="Chiudi" onClick={() => setOpError(null)}>
            ×
          </button>
        </div>
      )}
      <div className="fp-status">
        {listing ? `${rows.filter((r) => r.name !== '..').length} elementi` : ''}
        {selEntries.length > 0 && ` · ${selEntries.length} selezionati${selSize ? ` (${formatSize(selSize)})` : ''}`}
        {!showHidden && listing && listing.entries.some((x) => x.hidden) && ' · nascosti esclusi'}
        {notice && <span className="fp-notice"> · {notice}</span>}
      </div>

      {menu && <ContextMenu {...menu} onClose={() => setMenu(null)} />}
      {colMenu && <ContextMenu {...colMenu} items={columnItems()} onClose={() => setColMenu(null)} />}
      {dialog?.kind === 'delete' && (
        <ConfirmDialog
          danger
          title="Elimina"
          confirmLabel="Elimina"
          message={
            <>
              <p>
                Eliminare {dialog.entries.length === 1 ? <b>{dialog.entries[0].name}</b> : `${dialog.entries.length} elementi`}
                {dialog.entries.some(isDirLike) ? ' con tutto il contenuto' : ''}?
              </p>
              <p>
                <small>L'operazione non si può annullare.</small>
              </p>
            </>
          }
          onCancel={() => setDialog(null)}
          onConfirm={() => {
            const paths = dialog.entries.map((x) => x.path)
            setDialog(null)
            setSelected(new Set())
            void run(() => window.workbench.invoke('fs:delete', fsRef, paths))
          }}
        />
      )}
      {dialog?.kind === 'transfer' && props.otherPanel && (
        <TextPromptDialog
          title={`${dialog.move ? 'Sposta' : 'Copia'} ${dialog.entries.length === 1 ? `"${dialog.entries[0].name}"` : `${dialog.entries.length} elementi`} in ${props.otherPanel.title}`}
          label="Nella cartella"
          initial={props.otherPanel.path}
          validate={(v) => (v.trim() ? null : 'Scegli una cartella di destinazione')}
          onCancel={() => setDialog(null)}
          onSubmit={(destDir) => {
            const { entries, move } = dialog
            const target = props.otherPanel!.fsRef
            setDialog(null)
            setOpError(null)
            void window.workbench
              .invoke('queue:add', { source: fsRef, paths: entries.map((x) => x.path), target, destDir, move })
              .then(
                () => {
                  if (move) setSelected(new Set())
                  flash(`${move ? 'Spostamento' : 'Copia'} aggiunto alla coda trasferimenti`)
                },
                (err) => setOpError(errMsg(err))
              )
          }}
        />
      )}
      {dialog?.kind === 'mkdir' && (
        <TextPromptDialog
          title="Nuova cartella"
          label="Nome"
          initial="Nuova cartella"
          validate={(v) => validName(sep, v) ?? (rows.some((r) => r.name === v.trim()) ? 'Esiste già un elemento con questo nome' : null)}
          onCancel={() => setDialog(null)}
          onSubmit={(name) => {
            setDialog(null)
            void run(() => window.workbench.invoke('fs:mkdir', fsRef, joinPath(sep, shownPath, name))).then((ok) => ok && setFocusName(name))
          }}
        />
      )}
      {dialog?.kind === 'search' && (
        <SearchDialog
          fsRef={fsRef}
          root={shownPath}
          onClose={() => {
            setDialog(null)
            requestAnimationFrame(() => scrollRef.current?.focus())
          }}
          onOpenDir={(p) => navigate(p)}
          onEdit={editFile}
          onReveal={(e) => {
            const dir = parentPath(sep, e.path) ?? e.path
            if (dir === shownPath) setFocusName(e.name)
            else navigate(dir, { focus: e.name })
            setSelected(new Set([e.name]))
            setAnchorName(e.name)
          }}
        />
      )}
      {dialog?.kind === 'props' && (
        <PropertiesDialog
          fsRef={fsRef}
          entries={dialog.entries}
          onClose={() => setDialog(null)}
          onApply={(mode, recursive) => {
            const paths = dialog.entries.map((x) => x.path)
            setDialog(null)
            void run(() => window.workbench.invoke('fs:chmod', fsRef, paths, mode, recursive))
          }}
        />
      )}
    </div>
  )
}

function Cell({ col, entry, renaming, onRename }: { col: ColumnId; entry: FileEntry; renaming: boolean; onRename: (n: string) => void }): React.JSX.Element {
  switch (col) {
    case 'name':
      return (
        <span className="fp-name">
          {renaming ? (
            <>
              <FileIcon entry={entry} />
              <RenameInput initial={entry.name} onDone={onRename} />
            </>
          ) : (
            // only the icon and the name start a file drag; elsewhere the mouse draws a selection rectangle
            <span className="fp-grab" draggable={entry.name !== '..'}>
              <FileIcon entry={entry} />
              <span className="fp-name-text">{entry.name}</span>
            </span>
          )}
        </span>
      )
    case 'size':
      return <span className="right dim">{isDirLike(entry) || entry.name === '..' ? '' : formatSize(entry.size)}</span>
    case 'type':
      return <span className="dim">{entry.name === '..' ? '' : typeLabel(entry)}</span>
    case 'mtime':
      return <span className="dim">{formatDate(entry.mtime)}</span>
    case 'perms':
      return <span className="dim mono">{permString(entry)}</span>
    case 'owner':
      return <span className="dim">{entry.owner ?? ''}</span>
    case 'group':
      return <span className="dim">{entry.group ?? ''}</span>
  }
}

function FileIcon({ entry }: { entry: FileEntry }): React.JSX.Element {
  if (entry.name === '..') return <span className="ficon up">↰</span>
  if (isDirLike(entry))
    return (
      <svg className="ficon" width="15" height="15" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z" fill="#d9a441" />
        {entry.type === 'link' && <path d="M10 15l4-4m0 0h-3m3 0v3" stroke="#1a1c1f" strokeWidth="2" fill="none" />}
      </svg>
    )
  return (
    <svg className="ficon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke={entry.targetType === 'broken' ? '#e86b6b' : '#9aa0aa'} strokeWidth="2" aria-hidden="true">
      <path d="M6 3h8l4 4v14H6z" />
      <path d="M14 3v4h4" />
    </svg>
  )
}

function RenameInput({ initial, onDone }: { initial: string; onDone: (v: string) => void }): React.JSX.Element {
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const el = ref.current!
    el.focus()
    // select the name without the extension, like Explorer
    const dot = initial.lastIndexOf('.')
    el.setSelectionRange(0, dot > 0 ? dot : initial.length)
  }, [initial])
  return (
    <input
      ref={ref}
      className="rename-input"
      defaultValue={initial}
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.key === 'Enter') onDone(e.currentTarget.value)
        if (e.key === 'Escape') onDone(initial)
      }}
      onBlur={(e) => onDone(e.currentTarget.value)}
    />
  )
}

/** Editable path with folder autocompletion. */
function PathInput({ fsRef, initial, onSubmit, onCancel }: { fsRef: FsRef; initial: string; onSubmit: (p: string) => void; onCancel: () => void }): React.JSX.Element {
  const [value, setValue] = useState(initial)
  const [options, setOptions] = useState<string[]>([])
  const [hi, setHi] = useState(-1)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => {
    ref.current?.focus()
    ref.current?.select()
  }, [])

  const update = (v: string): void => {
    setValue(v)
    setHi(-1)
    clearTimeout(timer.current)
    timer.current = setTimeout(() => {
      void window.workbench.invoke('fs:complete', fsRef, v).then((o) => setOptions(o), () => setOptions([]))
    }, 120)
  }

  return (
    <div className="path-input-wrap">
      <input
        ref={ref}
        className="path-input"
        value={value}
        spellCheck={false}
        onChange={(e) => update(e.target.value)}
        onBlur={() => setTimeout(onCancel, 150)}
        onKeyDown={(e) => {
          e.stopPropagation()
          if (e.key === 'Escape') onCancel()
          else if (e.key === 'Enter') onSubmit(hi >= 0 ? options[hi] : value)
          else if (e.key === 'ArrowDown') {
            e.preventDefault()
            setHi((h) => Math.min(options.length - 1, h + 1))
          } else if (e.key === 'ArrowUp') {
            e.preventDefault()
            setHi((h) => Math.max(-1, h - 1))
          } else if (e.key === 'Tab' && options.length) {
            e.preventDefault()
            const sep = fsRef.kind === 'local' ? '\\' : '/'
            update(options[Math.max(0, hi)] + sep)
          }
        }}
      />
      {options.length > 0 && (
        <div className="path-options" role="listbox">
          {options.map((o, i) => (
            <button key={o} role="option" aria-selected={i === hi} className={i === hi ? 'hi' : ''} onMouseDown={(e) => e.preventDefault()} onClick={() => onSubmit(o)}>
              {o}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
