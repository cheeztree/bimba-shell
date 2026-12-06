import { describe, expect, it } from 'vitest'
import { formatBytes, formatRate, formatUptime, monitorStats, parseMonitor } from '../src/shared/monitor'
import { MonitorService, type MonitorUpdate } from '../src/main/monitor/MonitorService'

const sample = (cpuBusy: number, cpuIdle: number, rx: number, tx: number): string =>
  [
    '@@stat',
    `cpu  ${cpuBusy} 0 0 ${cpuIdle} 0 0 0 0 0 0`,
    '@@mem',
    'MemTotal:        8131552 kB',
    'MemAvailable:    3589120 kB',
    '@@net',
    'Inter-|   Receive',
    ' face |bytes',
    `    lo: 999 1 0 0 0 0 0 0 999 1 0 0 0 0 0 0`,
    `  eth0: ${rx} 1 0 0 0 0 0 0 ${tx} 1 0 0 0 0 0 0`,
    '@@up',
    '3542400.12 1.00',
    '@@host',
    'vmi3225144',
    '@@who',
    'root     pts/0        2026-12-06 10:00 (10.0.0.1)',
    'root     pts/1        2026-12-06 10:05 (10.0.0.1)',
    '@@df',
    'Filesystem     1024-blocks     Used Available Capacity Mounted on',
    '/dev/sda1         41152736 10288184  28747000      26% /',
    'tmpfs               1000        0      1000       0% /dev/shm',
    '/dev/sda2           999320   149898    780610      15% /boot',
    '/dev/loop0           1000     1000         0     100% /snap/core/1'
  ].join('\r\n')

describe('server monitor', () => {
  it('parses a Linux server', () => {
    const s = parseMonitor(sample(1000, 9000, 1000, 500))
    expect(s.host).toBe('vmi3225144')
    expect(s.memTotal).toBe(8131552 * 1024)
    expect(s.memUsed).toBe((8131552 - 3589120) * 1024)
    expect(s.rx).toBe(1000) // loopback left out
    expect(s.users).toEqual([{ name: 'root', count: 2 }])
    expect(s.disks).toEqual([{ mount: '/', pct: 26 }, { mount: '/boot', pct: 15 }])
    expect(Math.floor(s.uptime / 86400)).toBe(41)
  })

  it('turns two samples into CPU % and rates', () => {
    const a = parseMonitor(sample(1000, 9000, 0, 0))
    const b = parseMonitor(sample(1130, 9870, 3000, 1500)) // 130 busy of 1000
    expect(monitorStats(null, a, 0).cpu).toBeNull()
    const st = monitorStats(a, b, 2000)
    expect(st.cpu).toBeCloseTo(13)
    expect(st.rxRate).toBe(1500)
    expect(formatRate(st.txRate)).toBe('0,01 Mb/s')
    expect(formatBytes(st.memUsed)).toBe('4,33 GB')
    expect(formatBytes(st.memTotal)).toBe('7,75 GB')
    expect(formatUptime(st.uptime)).toBe('41 giorni')
  })

  it('refuses non-Linux output', () => {
    expect(() => parseMonitor('sh: /proc/stat: not found')).toThrow(/Linux/)
  })

  it('polls while watched, stops on error or when the last viewer leaves', async () => {
    const got: MonitorUpdate[] = []
    let calls = 0
    let busy = 1000
    const svc = new MonitorService({
      exec: async () => {
        calls++
        busy += 50
        return { stdout: sample(busy, 9000 + calls * 150, calls * 1000, 0), code: 0 }
      },
      emit: (u) => got.push(u),
      intervalMs: 20
    })
    svc.start('s1')
    svc.start('s1')
    await new Promise((r) => setTimeout(r, 90))
    svc.stop('s1')
    const n = calls
    expect(n).toBeGreaterThanOrEqual(3)
    expect(got.at(-1)).toMatchObject({ stats: { cpu: 25 } })
    await new Promise((r) => setTimeout(r, 60))
    expect(calls).toBeGreaterThan(n) // one viewer left
    svc.stop('s1')
    const m = calls
    await new Promise((r) => setTimeout(r, 60))
    expect(calls).toBe(m)

    const bad = new MonitorService({ exec: async () => ({ stdout: 'nope', code: 1 }), emit: (u) => got.push(u), intervalMs: 10 })
    bad.start('s2')
    await new Promise((r) => setTimeout(r, 50))
    expect(got.filter((u) => u.sessionId === 's2')).toEqual([{ sessionId: 's2', error: expect.stringMatching(/Linux/) }])
  })
})
