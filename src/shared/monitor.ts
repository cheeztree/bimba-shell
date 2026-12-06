// Server monitoring bar (like MobaXterm's): every few seconds one exec on the SSH connection reads
// /proc, who and df; here the output is parsed and turned into rates. Linux only: elsewhere the
// command fails and the bar says so.

/** Run through sh so the user's login shell does not matter; no single quotes inside. */
export const MONITOR_COMMAND =
  "sh -c 'export LC_ALL=C; echo @@stat; head -n 1 /proc/stat; echo @@mem; cat /proc/meminfo; echo @@net; cat /proc/net/dev; " +
  'echo @@up; cat /proc/uptime; echo @@host; hostname; echo @@who; who; echo @@df; ' +
  "df -P -k -x tmpfs -x devtmpfs -x squashfs -x overlay 2>/dev/null || df -P -k'"

export interface MonitorSample {
  /** Jiffies: all CPU time and idle (+ iowait) time since boot. */
  cpuTotal: number
  cpuIdle: number
  memTotal: number
  memUsed: number
  /** Bytes received / sent by every interface but loopback. */
  rx: number
  tx: number
  uptime: number
  host: string
  users: { name: string; count: number }[]
  disks: { mount: string; pct: number }[]
}

export interface MonitorStats {
  host: string
  /** 0-100, null on the first sample. */
  cpu: number | null
  memTotal: number
  memUsed: number
  /** Bytes per second, null on the first sample. */
  rxRate: number | null
  txRate: number | null
  uptime: number
  users: { name: string; count: number }[]
  disks: { mount: string; pct: number }[]
}

const PSEUDO_FS = /^(tmpfs|devtmpfs|udev|overlay|squashfs|none|shm|run|cgroup|proc|sysfs)$/

function sections(text: string): Map<string, string[]> {
  const out = new Map<string, string[]>()
  let cur: string[] | null = null
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '')
    const m = /^@@(\w+)$/.exec(line.trim())
    if (m) out.set(m[1], (cur = []))
    else if (cur && line.trim()) cur.push(line)
  }
  return out
}

/** Throws when the output is not from a Linux server. */
export function parseMonitor(text: string): MonitorSample {
  const s = sections(text)
  const stat = s.get('stat')?.[0]?.trim().split(/\s+/)
  if (!stat || stat[0] !== 'cpu') throw new Error('monitoraggio disponibile solo su server Linux')
  const n = stat.slice(1).map(Number)
  const cpuTotal = n.slice(0, 8).reduce((a, b) => a + (b || 0), 0)
  const cpuIdle = (n[3] || 0) + (n[4] || 0)

  const mem: Record<string, number> = {}
  for (const l of s.get('mem') ?? []) {
    const m = /^(\w+(?:\(\w+\))?):\s+(\d+)/.exec(l)
    if (m) mem[m[1]] = Number(m[2]) * 1024
  }
  const memTotal = mem.MemTotal ?? 0
  const avail = mem.MemAvailable ?? (mem.MemFree ?? 0) + (mem.Buffers ?? 0) + (mem.Cached ?? 0)

  let rx = 0
  let tx = 0
  for (const l of s.get('net') ?? []) {
    const m = /^\s*([^:\s]+):\s*(.*)$/.exec(l)
    if (!m || m[1] === 'lo') continue
    const f = m[2].trim().split(/\s+/).map(Number)
    rx += f[0] || 0
    tx += f[8] || 0
  }

  const uptime = Math.floor(Number(s.get('up')?.[0]?.split(/\s+/)[0]) || 0)
  const host = (s.get('host')?.[0] ?? '').trim()

  const counts = new Map<string, number>()
  for (const l of s.get('who') ?? []) {
    const name = l.trim().split(/\s+/)[0]
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1)
  }

  const disks: { mount: string; pct: number }[] = []
  for (const l of (s.get('df') ?? []).slice(1)) {
    const f = l.trim().split(/\s+/)
    if (f.length < 6) continue
    const pct = Number(f[4].replace('%', ''))
    const mount = f.slice(5).join(' ')
    if (PSEUDO_FS.test(f[0]) || !Number.isFinite(pct) || Number(f[1]) === 0) continue
    if (/^\/(proc|sys|dev|run|snap)(\/|$)/.test(mount)) continue
    if (!disks.some((d) => d.mount === mount)) disks.push({ mount, pct })
  }

  return {
    cpuTotal,
    cpuIdle,
    memTotal,
    memUsed: Math.max(0, memTotal - avail),
    rx,
    tx,
    uptime,
    host,
    users: [...counts].map(([name, count]) => ({ name, count })),
    disks
  }
}

/** Rates between two samples taken `ms` apart (prev = null: first sample, no rates yet). */
export function monitorStats(prev: MonitorSample | null, cur: MonitorSample, ms: number): MonitorStats {
  const dTotal = prev ? cur.cpuTotal - prev.cpuTotal : 0
  const cpu = prev && dTotal > 0 ? Math.min(100, Math.max(0, (100 * (dTotal - (cur.cpuIdle - prev.cpuIdle))) / dTotal)) : null
  const secs = ms / 1000
  const rate = (a: number, b: number): number | null => (prev && secs > 0 && a >= b ? (a - b) / secs : null)
  return {
    host: cur.host,
    cpu,
    memTotal: cur.memTotal,
    memUsed: cur.memUsed,
    rxRate: prev ? rate(cur.rx, prev.rx) : null,
    txRate: prev ? rate(cur.tx, prev.tx) : null,
    uptime: cur.uptime,
    users: cur.users,
    disks: cur.disks
  }
}

export function formatBytes(b: number): string {
  if (b >= 1024 ** 3) return `${(b / 1024 ** 3).toFixed(2).replace('.', ',')} GB`
  if (b >= 1024 ** 2) return `${(b / 1024 ** 2).toFixed(0)} MB`
  return `${Math.round(b / 1024)} KB`
}

/** Bytes/s -> "0,09 Mb/s" (megabit, like MobaXterm). */
export function formatRate(bps: number | null): string {
  if (bps === null) return '…'
  return `${((bps * 8) / 1e6).toFixed(2).replace('.', ',')} Mb/s`
}

export function formatUptime(secs: number): string {
  const d = Math.floor(secs / 86400)
  if (d >= 1) return d === 1 ? '1 giorno' : `${d} giorni`
  const h = Math.floor(secs / 3600)
  if (h >= 1) return `${h} h`
  return `${Math.max(1, Math.floor(secs / 60))} min`
}
