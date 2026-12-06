// Server side of the SOCKS 4/4a/5 handshake (CONNECT only, no authentication), for dynamic tunnels.
// Fed with the bytes the client sends; tells what to answer and, at the end, where to connect.

export interface SocksTarget {
  version: 4 | 5
  host: string
  port: number
}

export interface SocksStep {
  /** Bytes to send back to the client now. */
  reply?: Buffer
  /** Handshake finished: connect here, then send socksReply(), then forward `rest`. */
  target?: SocksTarget
  rest?: Buffer
  /** Handshake failed: send `reply` (if any) and close. */
  error?: string
}

const MAX_HANDSHAKE = 1024

export class SocksNegotiator {
  private buf = Buffer.alloc(0)
  private stage: 'start' | 'request5' | 'done' = 'start'

  feed(chunk: Buffer): SocksStep {
    if (this.stage === 'done') return { error: 'handshake already finished' }
    this.buf = Buffer.concat([this.buf, chunk])
    if (this.buf.length > MAX_HANDSHAKE) return this.fail('handshake troppo lungo')
    const replies: Buffer[] = []
    const out = (s: SocksStep): SocksStep => {
      if (s.reply) replies.push(s.reply)
      return replies.length ? { ...s, reply: Buffer.concat(replies) } : s
    }

    if (this.stage === 'start') {
      const b = this.buf
      if (b.length < 1) return {}
      if (b[0] === 4) return out(this.socks4())
      if (b[0] !== 5) return this.fail('non è una richiesta SOCKS')
      if (b.length < 2 || b.length < 2 + b[1]) return {}
      const methods = b.subarray(2, 2 + b[1])
      if (!methods.includes(0)) return this.fail('il client richiede autenticazione SOCKS', Buffer.from([5, 0xff]))
      replies.push(Buffer.from([5, 0]))
      this.buf = b.subarray(2 + b[1])
      this.stage = 'request5'
    }
    return out(this.socks5Request())
  }

  private socks5Request(): SocksStep {
    const b = this.buf
    if (b.length < 4) return {}
    if (b[0] !== 5) return this.fail('richiesta SOCKS5 non valida')
    if (b[1] !== 1) return this.fail('solo CONNECT è supportato', socksReply(5, 7))
    let host: string
    let off: number
    if (b[3] === 1) {
      if (b.length < 10) return {}
      host = [...b.subarray(4, 8)].join('.')
      off = 8
    } else if (b[3] === 3) {
      if (b.length < 5 || b.length < 5 + b[4] + 2) return {}
      host = b.subarray(5, 5 + b[4]).toString('utf8')
      off = 5 + b[4]
    } else if (b[3] === 4) {
      if (b.length < 22) return {}
      const g: string[] = []
      for (let i = 0; i < 16; i += 2) g.push(b.readUInt16BE(4 + i).toString(16))
      host = g.join(':')
      off = 20
    } else return this.fail('tipo di indirizzo SOCKS non supportato', socksReply(5, 8))
    return this.finish({ version: 5, host, port: b.readUInt16BE(off) }, b.subarray(off + 2))
  }

  private socks4(): SocksStep {
    const b = this.buf
    if (b.length < 9) return {}
    if (b[1] !== 1) return this.fail('solo CONNECT è supportato', socksReply(4, 91))
    const port = b.readUInt16BE(2)
    const userEnd = b.indexOf(0, 8)
    if (userEnd < 0) return {}
    let host = [...b.subarray(4, 8)].join('.')
    let end = userEnd + 1
    // SOCKS4a: IP 0.0.0.x (x != 0) means "the host name follows"
    if (b[4] === 0 && b[5] === 0 && b[6] === 0 && b[7] !== 0) {
      const nameEnd = b.indexOf(0, end)
      if (nameEnd < 0) return {}
      host = b.subarray(end, nameEnd).toString('utf8')
      end = nameEnd + 1
    }
    return this.finish({ version: 4, host, port }, b.subarray(end))
  }

  private finish(target: SocksTarget, rest: Buffer): SocksStep {
    this.stage = 'done'
    this.buf = Buffer.alloc(0)
    if (!target.host || !target.port) return { error: 'destinazione SOCKS non valida', reply: socksReply(target.version, target.version === 5 ? 1 : 91) }
    return { target, rest }
  }

  private fail(error: string, reply?: Buffer): SocksStep {
    this.stage = 'done'
    return reply ? { error, reply } : { error }
  }
}

/** Answer to the CONNECT request. code: SOCKS5 status (0 = ok) or SOCKS4 status (90 = ok). */
export function socksReply(version: 4 | 5, code: number): Buffer {
  return version === 5 ? Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]) : Buffer.from([0, code, 0, 0, 0, 0, 0, 0])
}

/**
 * SOCKS status for a failed SSH channel open: message from the server and SSH reason code
 * (1 administratively prohibited, 2 connect failed, 3 unknown type, 4 resource shortage).
 */
export function socksFailure(version: 4 | 5, message: string, reason?: number): Buffer {
  if (version === 4) return socksReply(4, 91)
  if (reason === 1 || /prohibit|denied|administratively/i.test(message)) return socksReply(5, 2)
  if (/unreachable|resolve|not known|no address|getaddrinfo/i.test(message)) return socksReply(5, 4)
  if (reason === 2 || /refused/i.test(message)) return socksReply(5, 5)
  return socksReply(5, 1)
}

/** Readable text for a failed SSH channel open (servers may send an empty description). */
export function channelError(err: Error & { reason?: number | string }): string {
  const desc = err.message.replace(/^(SSH) Channel open failure:s*/, '').trim()
  if (desc) return desc
  if (err.reason === 1) return 'non permesso dal server'
  if (err.reason === 2) return 'connessione rifiutata o non raggiungibile dal server'
  return 'apertura del canale non riuscita'
}
