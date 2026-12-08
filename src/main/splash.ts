import { BrowserWindow } from 'electron'

// Startup splash: a small frameless window with the animated logo, shown as soon as Electron is ready,
// so a double-click on the exe gets an answer at once instead of seconds of nothing.
// The page is self-contained (inline CSS, no script, no preload): it loads from a data URL in a few ms.

const WIDTH = 360
const HEIGHT = 400
/** The splash always stays at least this long, even when the app is ready sooner. */
const MIN_VISIBLE_MS = 2500
/** If the splash itself cannot appear within this time, the app is shown without it. */
const SHOW_TIMEOUT_MS = 3000
/** Fade-out length; matches the .out transition in the page. */
const FADE_MS = 220
/** If the main window never becomes ready, the splash must not stay on screen forever. */
const MAX_VISIBLE_MS = 30_000

const HTML = `<!doctype html>
<html lang="it"><head><meta charset="utf-8"><title>SamShell</title>
<style>
@property --a { syntax: '<angle>'; initial-value: 0deg; inherits: false; }
* { box-sizing: border-box; margin: 0; }
html, body { height: 100%; background: transparent; overflow: hidden; user-select: none; cursor: default; }
body { display: grid; place-items: center; font-family: 'Segoe UI Variable Display', 'Segoe UI', system-ui, sans-serif; }

.card {
  position: relative; width: 280px; height: 320px; border-radius: 60px;
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  background:
    radial-gradient(120% 95% at 28% 18%, rgba(75, 92, 255, .30), rgba(75, 92, 255, 0) 70%),
    linear-gradient(135deg, #171c40, #0a0c1c);
  /* kept well inside the transparent window (40px around the card): a shadow cut by the window edge shows as a grey box */
  box-shadow: 0 8px 20px rgba(5, 6, 20, .32), 0 1px 4px rgba(5, 6, 20, .3);
  animation: pop .55s cubic-bezier(.2, .9, .25, 1.15) both;
  transition: opacity ${FADE_MS}ms ease, transform ${FADE_MS}ms ease;
}
/* the icon's gradient rim, slowly turning */
.card::before {
  content: ''; position: absolute; inset: 0; border-radius: inherit; padding: 2.5px;
  background: conic-gradient(from var(--a), rgba(111, 227, 255, .75), rgba(138, 123, 255, .10) 25%,
    rgba(199, 125, 255, .65) 50%, rgba(138, 123, 255, .10) 75%, rgba(111, 227, 255, .75));
  -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
  -webkit-mask-composite: xor; mask-composite: exclude;
  animation: spin 3.2s linear infinite;
}
/* soft halo behind the letters, breathing */
.halo {
  position: absolute; top: 58px; width: 190px; height: 120px; border-radius: 50%;
  background: radial-gradient(closest-side, rgba(124, 139, 255, .45), rgba(124, 139, 255, 0));
  filter: blur(14px); animation: breathe 2.4s ease-in-out .5s infinite both;
}

.logo {
  position: relative; display: flex; font-weight: 700; font-size: 136px; line-height: 1;
  letter-spacing: -3px; margin-top: -14px;
  filter: drop-shadow(0 0 10px rgba(115, 140, 255, .45));
}
.s1 { color: #eef1ff; animation: from-left .6s cubic-bezier(.2, .8, .2, 1) .12s both; }
.s2 {
  background: linear-gradient(135deg, #7ef0ff, #7c8bff 35%, #c77dff 60%, #7c8bff 80%, #7ef0ff);
  background-size: 250% 250%;
  -webkit-background-clip: text; background-clip: text; color: transparent;
  animation: from-right .6s cubic-bezier(.2, .8, .2, 1) .22s both, shimmer 3.6s ease-in-out .8s infinite;
}

.name {
  margin-top: 10px; font-size: 23px; font-weight: 650; letter-spacing: .2px; color: #eef1ff;
  animation: rise .5s ease-out .42s both;
}
.name span {
  background: linear-gradient(90deg, #7ef0ff, #8a7bff 55%, #c77dff);
  -webkit-background-clip: text; background-clip: text; color: transparent;
}

/* terminal line: types itself, then the cursor blinks */
.term {
  margin-top: 14px; height: 16px; display: flex; align-items: center;
  font: 12px/16px 'Cascadia Mono', Consolas, monospace; color: #8d96c4;
  animation: rise .4s ease-out .55s both;
}
.term .p { color: #7ef0ff; margin-right: 6px; }
.typed { display: inline-block; overflow: hidden; white-space: nowrap; width: 0; animation: type .9s steps(14) .75s forwards; }
.cursor { display: inline-block; width: 7px; height: 13px; margin-left: 1px; background: #7ef0ff; animation: blink 1s steps(1) infinite; }

/* indeterminate progress, in the second S's colors */
.bar {
  position: relative; margin-top: 18px; width: 150px; height: 3px; border-radius: 3px; overflow: hidden;
  background: rgba(238, 241, 255, .08); animation: rise .4s ease-out .6s both;
}
.bar::after {
  content: ''; position: absolute; inset: 0; width: 45%; border-radius: inherit;
  background: linear-gradient(90deg, rgba(126, 240, 255, 0), #7ef0ff, #8a7bff, #c77dff, rgba(199, 125, 255, 0));
  animation: sweep 1.3s cubic-bezier(.45, 0, .55, 1) infinite;
}

body.out .card { opacity: 0; transform: scale(.94); }

@keyframes pop { from { opacity: 0; transform: scale(.82); } to { opacity: 1; transform: none; } }
@keyframes spin { to { --a: 360deg; } }
@keyframes breathe { 0%, 100% { opacity: .55; transform: scale(.92); } 50% { opacity: 1; transform: scale(1.06); } }
@keyframes from-left { from { opacity: 0; transform: translateX(-26px); filter: blur(6px); } to { opacity: 1; transform: none; filter: none; } }
@keyframes from-right { from { opacity: 0; transform: translateX(26px); filter: blur(6px); } to { opacity: 1; transform: none; filter: none; } }
@keyframes shimmer { 0%, 100% { background-position: 0% 50%; } 50% { background-position: 100% 50%; } }
@keyframes rise { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: none; } }
@keyframes type { to { width: 14ch; } }
@keyframes blink { 50% { opacity: 0; } }
@keyframes sweep { from { transform: translateX(-110%); } to { transform: translateX(240%); } }

@media (prefers-reduced-motion: reduce) {
  .card::before, .halo, .s2, .cursor { animation: none; }
  .s1, .s2, .name, .term, .bar, .card { animation-duration: .01ms; animation-delay: 0s; }
  .typed { animation: none; width: 14ch; }
  .bar::after { animation-duration: 2.6s; }
}
</style></head>
<body>
  <div class="card">
    <div class="halo"></div>
    <div class="logo"><span class="s1">S</span><span class="s2">S</span></div>
    <div class="name">Sam<span>Shell</span></div>
    <div class="term"><span class="p">&gt;</span><span class="typed">avvio in corso</span><span class="cursor"></span></div>
    <div class="bar"></div>
  </div>
</body></html>`

export interface Splash {
  /**
   * Hides the splash: calls `reveal` (show the main window) once the splash has been visible
   * long enough, then fades the splash out over it. Safe to call more than once.
   */
  dismiss(reveal?: () => void): void
  /** Removes the splash at once (the main window is gone). */
  close(): void
}

export function openSplash(): Splash {
  const win = new BrowserWindow({
    width: WIDTH,
    height: HEIGHT,
    center: true,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    focusable: false,
    show: false,
    title: 'SamShell',
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false }
  })
  let shownAt = 0
  let dismissed = false
  // resolves true once the splash is on screen, false if it cannot be shown (then the app must not wait for it)
  const shown = new Promise<boolean>((resolve) => {
    win.once('ready-to-show', () => {
      if (win.isDestroyed()) return resolve(false)
      win.showInactive()
      shownAt = Date.now()
      resolve(true)
    })
    win.webContents.once('did-fail-load', () => resolve(false))
    win.once('closed', () => resolve(false))
    setTimeout(() => resolve(false), SHOW_TIMEOUT_MS)
  })
  win.webContents.on('will-navigate', (e) => e.preventDefault())
  void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(HTML)}`)

  const close = (): void => {
    if (!win.isDestroyed()) win.destroy()
  }
  const failsafe = setTimeout(close, MAX_VISIBLE_MS)

  return {
    dismiss(reveal) {
      if (dismissed) return
      dismissed = true
      clearTimeout(failsafe)
      // even when the app is ready first, the splash still appears and stays its minimum time
      void shown.then((ok) => {
        const wait = ok ? Math.max(0, MIN_VISIBLE_MS - (Date.now() - shownAt)) : 0
        setTimeout(() => {
          reveal?.()
          if (!ok || win.isDestroyed()) return close()
          void win.webContents
            .executeJavaScript("document.body.classList.add('out')")
            .catch(() => undefined)
            .finally(() => setTimeout(close, FADE_MS + 30))
        }, wait)
      })
    },
    close() {
      dismissed = true
      clearTimeout(failsafe)
      close()
    }
  }
}
