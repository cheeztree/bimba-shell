import { useCallback, useEffect, useSyncExternalStore } from 'react'
import type { DirListing, FsRef } from '@shared/ipc'
import { fsKey } from '../lib/paths'

/**
 * Stale-while-revalidate cache of folder listings.
 * Opening a folder shows the cached listing immediately (if any) and refreshes it in the
 * background; the UI never waits on the network to render.
 */
interface Entry {
  listing?: DirListing
  error?: string
  loading: boolean
  inflight?: Promise<DirListing>
  /** Incremented on every fetch; only the latest response is applied. */
  gen: number
}

const entries = new Map<string, Entry>()
const listeners = new Map<string, Set<() => void>>()
/** Canonical-path aliases: "" -> "/home/user" etc. */
const aliases = new Map<string, string>()

const keyOf = (ref: FsRef, path: string): string => `${fsKey(ref)}\u0000${path}`

function notify(key: string): void {
  listeners.get(key)?.forEach((l) => l())
}

function get(key: string): Entry {
  let e = entries.get(key)
  if (!e) {
    e = { loading: false, gen: 0 }
    entries.set(key, e)
  }
  return e
}

function cleanError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err)
  return msg.replace(/^Error invoking remote method '[^']+': (\w*Error: )?/, '')
}

export function revalidate(ref: FsRef, path: string): Promise<DirListing> {
  const key = keyOf(ref, path)
  const e = get(key)
  if (e.inflight) return e.inflight
  const gen = ++e.gen
  e.loading = true
  // replace the object so useSyncExternalStore sees a change
  entries.set(key, { ...e })
  notify(key)
  const p = window.workbench.invoke('fs:list', ref, path)
  const cur = get(key)
  cur.inflight = p
  p.then(
    (listing) => {
      const now = get(key)
      if (now.gen !== gen) return
      entries.set(key, { listing, loading: false, gen })
      // also store under the canonical path so ".." / breadcrumbs hit the cache
      if (listing.path !== path) {
        aliases.set(key, keyOf(ref, listing.path))
        const ck = keyOf(ref, listing.path)
        entries.set(ck, { listing, loading: false, gen: get(ck).gen })
        notify(ck)
      }
      notify(key)
    },
    (err) => {
      const now = get(key)
      if (now.gen !== gen) return
      entries.set(key, { listing: now.listing, error: cleanError(err), loading: false, gen })
      notify(key)
    }
  )
  return p
}

/** Mark a folder as changed (after rename/delete/transfer) and refetch it if someone shows it. */
export function invalidate(ref: FsRef, path: string): void {
  const key = keyOf(ref, path)
  if (listeners.get(key)?.size) void revalidate(ref, path).catch(() => {})
  else entries.delete(key)
}

export function peek(ref: FsRef, path: string): DirListing | undefined {
  const key = keyOf(ref, path)
  return entries.get(key)?.listing ?? entries.get(aliases.get(key) ?? '')?.listing
}

const EMPTY: Entry = { loading: true, gen: 0 }

export function useDirectory(ref: FsRef, path: string): { listing?: DirListing; error?: string; loading: boolean; refresh: () => void } {
  const key = keyOf(ref, path)
  const subscribe = useCallback(
    (cb: () => void) => {
      let set = listeners.get(key)
      if (!set) listeners.set(key, (set = new Set()))
      set.add(cb)
      return () => set!.delete(cb)
    },
    [key]
  )
  const snap = useSyncExternalStore(subscribe, () => entries.get(key) ?? EMPTY)

  useEffect(() => {
    // Seed from the canonical alias instantly, then revalidate in the background.
    const alias = aliases.get(key)
    if (!entries.get(key)?.listing && alias && entries.get(alias)?.listing) {
      entries.set(key, { listing: entries.get(alias)!.listing, loading: true, gen: 0 })
    }
    void revalidate(ref, path).catch(() => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])

  const refresh = useCallback(() => void revalidate(ref, path).catch(() => {}), [ref, path])
  return { listing: snap.listing, error: snap.error, loading: snap.loading, refresh }
}
