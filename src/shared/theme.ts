// Two themes only: dark (default) and light. The CSS variables live in styles.css
// (:root and :root[data-theme='light']); here are the colors the CSS cannot reach.

export type ThemeName = 'dark' | 'light'

export const normalizeTheme = (t: unknown): ThemeName => (t === 'light' ? 'light' : 'dark')

/** Window background shown before the page paints. */
export const WINDOW_BACKGROUND: Record<ThemeName, string> = { dark: '#1e1e1e', light: '#ffffff' }

/** xterm.js colors (ITheme shape, kept structural so main does not import xterm). */
export const TERMINAL_THEME: Record<ThemeName, Record<string, string>> = {
  dark: {
    background: '#1e1e1e',
    foreground: '#d4d4d4',
    cursor: '#d4d4d4',
    cursorAccent: '#1e1e1e',
    selectionBackground: '#264f78'
  },
  light: {
    background: '#ffffff',
    foreground: '#1f2328',
    cursor: '#1f2328',
    cursorAccent: '#ffffff',
    selectionBackground: '#b4d5fe',
    black: '#24292f',
    red: '#c4302b',
    green: '#1a7f37',
    yellow: '#8a6100',
    blue: '#0a5fc0',
    magenta: '#8e3fbf',
    cyan: '#0f7c86',
    white: '#6e7781',
    brightBlack: '#57606a',
    brightRed: '#a40e26',
    brightGreen: '#116329',
    brightYellow: '#6b4b00',
    brightBlue: '#0550ae',
    brightMagenta: '#6e2b9e',
    brightCyan: '#0a5f66',
    brightWhite: '#8c959f'
  }
}
