// X11 forwarding to an X server already running on this PC (VcXsrv, Xming, X410…), like PuTTY:
// the server gets a random fake cookie; each X connection coming back must present it, and is then
// handed to the local X server with no authorization (the X server must accept local clients,
// e.g. VcXsrv "Disable access control", or Xming / X410 defaults).

export interface XDisplay {
  host: string
  port: number
  screen: number
}

/** "localhost:0", ":0", "127.0.0.1:1.0", "[::1]:0" -> TCP address of the X server (6000 + display). */
export function parseDisplay(display: string): XDisplay {
  const m = /^(\[[^\]]+\]|[^:]*):(\d+)(?:\.(\d+))?$/.exec(display.trim())
  if (!m) throw new Error(`Display X11 non valido: "${display}" (esempio: localhost:0)`)
  const rawHost = m[1].replace(/^\[|\]$/g, '')
  const host = !rawHost || rawHost === 'localhost' || rawHost === 'unix' ? '127.0.0.1' : rawHost
  const n = Number(m[2])
  if (n > 63000) throw new Error(`Display X11 non valido: "${display}"`)
  return { host, port: 6000 + n, screen: Number(m[3] ?? 0) }
}

export const isValidDisplay = (display: string): boolean => {
  try {
    parseDisplay(display)
    return true
  } catch {
    return false
  }
}

const pad4 = (n: number): number => (n + 3) & ~3

export type X11SetupResult = { need: true } | { error: string } | { out: Buffer }

/**
 * Checks the connection setup an X client sends first. It must carry MIT-MAGIC-COOKIE-1 with our fake
 * cookie; the setup is rewritten with no authorization, followed by whatever bytes came after it.
 */
export function rewriteX11Setup(buf: Buffer, cookieHex: string): X11SetupResult {
  if (buf.length < 12) return { need: true }
  const order = buf[0]
  if (order !== 0x42 && order !== 0x6c) return { error: 'richiesta X11 non valida' }
  const be = order === 0x42
  const u16 = (o: number): number => (be ? buf.readUInt16BE(o) : buf.readUInt16LE(o))
  const nameLen = u16(6)
  const dataLen = u16(8)
  const total = 12 + pad4(nameLen) + pad4(dataLen)
  if (buf.length < total) return { need: true }
  const name = buf.subarray(12, 12 + nameLen).toString('latin1')
  const data = buf.subarray(12 + pad4(nameLen), 12 + pad4(nameLen) + dataLen)
  const cookie = Buffer.from(cookieHex, 'hex')
  if (name !== 'MIT-MAGIC-COOKIE-1' || !data.equals(cookie)) return { error: 'cookie X11 errato: connessione rifiutata' }
  const head = Buffer.from(buf.subarray(0, 12))
  if (be) {
    head.writeUInt16BE(0, 6)
    head.writeUInt16BE(0, 8)
  } else {
    head.writeUInt16LE(0, 6)
    head.writeUInt16LE(0, 8)
  }
  return { out: Buffer.concat([head, buf.subarray(total)]) }
}
