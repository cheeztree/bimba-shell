// Remote -> Explorer virtual files: the list Explorer sees and the read-ahead reader behind it.
import { describe, expect, it } from 'vitest'
import type { FileEntry } from '@shared/ipc'
import { buildVirtualItems, PrefetchReader, winName, type RemoteFile, type TreeSource } from '../src/main/clipboard/virtualFiles'

const BS = String.fromCharCode(92)

function tree(spec: Record<string, string | number | 'dir' | { link: 'dir' | 'file' }>): TreeSource {
  const entry = (p: string): FileEntry => {
    const v = spec[p]
    const name = p.split('/').pop()!
    if (v === 'dir') return { name, path: p, type: 'dir', size: 0, mtime: 1 } as FileEntry
    if (typeof v === 'object') return { name, path: p, type: 'link', targetType: v.link, size: 7, mtime: 1 } as FileEntry
    return { name, path: p, type: 'file', size: typeof v === 'number' ? v : v.length, mtime: 1 } as FileEntry
  }
  return {
    stat: async (p) => entry(p),
    list: async (d) => ({ entries: Object.keys(spec).filter((p) => p.startsWith(d + '/') && !p.slice(d.length + 1).includes('/')).map(entry) })
  }
}

describe('buildVirtualItems', () => {
  it('lists folders before their content with Windows relative names', async () => {
    const src = tree({ '/srv/app': 'dir', '/srv/app/z.txt': 'zz', '/srv/app/sub': 'dir', '/srv/app/sub/a.log': 5, '/srv/one.txt': 'x' })
    const items = await buildVirtualItems(src, ['/srv/app', '/srv/one.txt'])
    expect(items!.map((i) => [i.name, i.dir, i.size])).toEqual([
      ['app', true, 0],
      ['app' + BS + 'sub', true, 0],
      ['app' + BS + 'sub' + BS + 'a.log', false, 5],
      ['app' + BS + 'z.txt', false, 2],
      ['one.txt', false, 1]
    ])
    expect(items![2].path).toBe('/srv/app/sub/a.log')
  })

  it('skips links to folders, keeps links to files', async () => {
    const src = tree({ '/d': 'dir', '/d/loop': { link: 'dir' }, '/d/f': { link: 'file' } })
    expect((await buildVirtualItems(src, ['/d']))!.map((i) => i.name)).toEqual(['d', 'd' + BS + 'f'])
  })

  it('gives up (null) when there are too many entries or a name is too long', async () => {
    const src = tree({ '/d': 'dir', '/d/a': 'a', '/d/b': 'b', ['/' + 'x'.repeat(300)]: 'x' })
    expect(await buildVirtualItems(src, ['/d'], 2)).toBeNull()
    expect(await buildVirtualItems(src, ['/' + 'x'.repeat(300)])).toBeNull()
  })

  it('replaces characters Windows does not accept', () => {
    expect(winName('a:b?c*' + BS + 'd|e.')).toBe('a_b_c__d_e_')
    expect(winName('ok name.txt')).toBe('ok name.txt')
  })
})

describe('PrefetchReader', () => {
  const data = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251))
  const fake = () => {
    const calls: [number, number][] = []
    let closed = false
    const file: RemoteFile = {
      read: async (o, l) => {
        calls.push([o, l])
        return data.subarray(o, o + l)
      },
      close: () => void (closed = true)
    }
    return { file, calls, closed: () => closed }
  }

  it('returns the right bytes for reads that cross chunk borders, reading ahead', async () => {
    const f = fake()
    const r = new PrefetchReader(f.file, data.length, 100, 3)
    expect(await r.read(0, 150)).toEqual(data.subarray(0, 150))
    expect(f.calls.map((c) => c[0])).toEqual([0, 100, 200, 300, 400]) // 2 needed + 3 ahead
    expect(await r.read(150, 100)).toEqual(data.subarray(150, 250))
    expect(await r.read(990, 100)).toEqual(data.subarray(990, 1000)) // short at the end
    expect((await r.read(1000, 10)).length).toBe(0)
    expect(f.calls.filter((c) => c[0] === 100)).toHaveLength(1) // each chunk read once
    r.close()
    expect(f.closed()).toBe(true)
  })

  it('a failed read is reported for that chunk only', async () => {
    let fail = true
    const file: RemoteFile = {
      read: async (o, l) => {
        if (o === 0 && fail) throw new Error('boom')
        return data.subarray(o, o + l)
      },
      close: () => {}
    }
    const r = new PrefetchReader(file, data.length, 100, 2)
    await expect(r.read(0, 10)).rejects.toThrow('boom')
    fail = false
    expect(await r.read(100, 10)).toEqual(data.subarray(100, 110))
  })
})
