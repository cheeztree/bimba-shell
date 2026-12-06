import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { encodeKeys, parseMacro, recordingToText, routeInput, shortcutOf, toAppCursor } from '../src/shared/macros'
import { MacroStore } from '../src/main/sessions/MacroStore'

const work = mkdtempSync(join(tmpdir(), 'sshwb-macro-'))
afterAll(() => rmSync(work, { recursive: true, force: true }))

describe('macro notation', () => {
  it('line breaks are Enter, tokens become keys, waits split steps', () => {
    expect(parseMacro('ls -la\n{wait 1500}cd /tmp{Tab}{Enter}')).toEqual([
      { delay: 0, data: 'ls -la\r' },
      { delay: 1500, data: 'cd /tmp\t\r' }
    ])
    expect(parseMacro('{Up}{Ctrl+C}{Esc}:wq\r\n{F5}{x1b5b41}')).toEqual([{ delay: 0, data: '\x1b[A\x03\x1b:wq\r\x1b[15~\x1b[A' }])
  })

  it('keeps unknown braces and {{ as literal text', () => {
    expect(parseMacro('echo {a,b} {{x}')).toEqual([{ delay: 0, data: 'echo {a,b} {x}' }])
    expect(parseMacro('awk "{print $1}"')).toEqual([{ delay: 0, data: 'awk "{print $1}"' }])
  })

  it('encodes typed input back to the same notation (round trip)', () => {
    const typed = 'vim x\r\x1bOA\x1b[B\x7f\t\x03{y}\x1b:q!\r\x1b[24~\x1f'
    const text = encodeKeys(typed)
    expect(text).toBe('vim x\n{Up}{Down}{Backspace}{Tab}{Ctrl+C}{{y}{Esc}:q!\n{F12}{x1f}')
    // application-mode arrows come back in normal form
    expect(parseMacro(text)[0].data).toBe(typed.replace('\x1bOA', '\x1b[A'))
  })

  it('recording keeps only deliberate pauses and drops bracketed-paste markers', () => {
    const text = recordingToText([
      { at: 0, data: 'l' },
      { at: 120, data: 's' },
      { at: 250, data: '\r' },
      { at: 3270, data: '\x1b[200~echo pasted\x1b[201~' },
      { at: 3400, data: '\r' }
    ])
    expect(text).toBe('ls\n{wait 3000}echo pasted\n')
  })

  it('switches arrows to application mode on request', () => {
    expect(toAppCursor('\x1b[A\x1b[D\x1b[15~x')).toBe('\x1bOA\x1bOD\x1b[15~x')
  })

  it('names shortcuts by physical key', () => {
    expect(shortcutOf({ ctrlKey: true, altKey: true, shiftKey: false, key: '1', code: 'Digit1' })).toBe('Ctrl+Alt+1')
    expect(shortcutOf({ ctrlKey: true, altKey: false, shiftKey: true, key: '!', code: 'Digit1' })).toBe('Ctrl+Shift+1')
    expect(shortcutOf({ ctrlKey: false, altKey: false, shiftKey: false, key: 'F9', code: 'F9' })).toBe('F9')
    expect(shortcutOf({ ctrlKey: false, altKey: false, shiftKey: false, key: 'a', code: 'KeyA' })).toBeNull()
    expect(shortcutOf({ ctrlKey: true, altKey: false, shiftKey: false, key: 'Control', code: 'ControlLeft' })).toBeNull()
  })
})

describe('MultiExec routing', () => {
  const targets = [
    { id: 'a', appCursor: false, included: true },
    { id: 'b', appCursor: true, included: true },
    { id: 'c', appCursor: false, included: false }
  ]
  it('off: input stays in its terminal', () => {
    expect(routeInput('a', 'ls\r', false, targets, false)).toEqual([{ id: 'a', data: 'ls\r' }])
  })
  it('on: goes to every terminal taking part, arrows in the mode each one expects', () => {
    expect(routeInput('a', '\x1b[A\r', false, targets, true)).toEqual([
      { id: 'a', data: '\x1b[A\r' },
      { id: 'b', data: '\x1bOA\r' }
    ])
    // typed in vim (application mode) on b: a gets normal arrows
    expect(routeInput('b', '\x1bOB', true, targets, true)).toEqual([
      { id: 'a', data: '\x1b[B' },
      { id: 'b', data: '\x1bOB' }
    ])
  })
  it('a terminal left out only gets what is typed in it', () => {
    expect(routeInput('c', 'whoami\r', false, targets, true)).toEqual([{ id: 'c', data: 'whoami\r' }])
  })
})

describe('MacroStore', () => {
  it('saves, validates names and shortcuts, reorders, deletes and persists', async () => {
    const file = join(work, 'macros.json')
    const store = new MacroStore(file)
    const a = await store.save({ name: 'Riavvia nginx', text: 'sudo systemctl restart nginx\n', shortcut: 'Ctrl+Alt+1' })
    const b = await store.save({ name: 'Log', text: 'tail -f /var/log/syslog\n' })
    await expect(store.save({ name: 'riavvia NGINX', text: 'x' })).rejects.toThrow(/Esiste già/)
    await expect(store.save({ name: 'Altro', text: 'x', shortcut: 'Ctrl+Alt+1' })).rejects.toThrow(/già usata da "Riavvia nginx"/)
    await expect(store.save({ name: '  ', text: 'x' })).rejects.toThrow(/obbligatorio/)

    await store.save({ id: a.id, name: 'Riavvia nginx', text: 'sudo systemctl reload nginx\n' }) // edit, shortcut removed
    expect((await store.move(b.id, -1)).map((m) => m.name)).toEqual(['Log', 'Riavvia nginx'])

    const reloaded = await new MacroStore(file).list()
    expect(reloaded).toEqual([
      { id: b.id, name: 'Log', text: 'tail -f /var/log/syslog\n' },
      { id: a.id, name: 'Riavvia nginx', text: 'sudo systemctl reload nginx\n' }
    ])
    expect(JSON.parse(readFileSync(file, 'utf8')).version).toBe(1)
    expect(await store.remove(b.id)).toHaveLength(1)
  })
})
