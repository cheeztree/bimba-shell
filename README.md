<p align="center">
  <img src="docs/images/logo.png" alt="BimbaShell" width="160">
</p>

<h1 align="center">BimbaShell</h1>

<p align="center">
  <b>Tabbed SSH terminal and SFTP file manager in one portable Windows app.</b><br>
  The best of MobaXterm and WinSCP with nothing to install: a single <code>.exe</code> you can even carry on a USB stick.
</p>

<p align="center">
  <a href="https://github.com/cheeztree/bimba-shell/releases/latest"><img alt="Download" src="https://img.shields.io/github/v/release/cheeztree/bimba-shell?label=download&color=7c3aed"></a>
  <img alt="Windows" src="https://img.shields.io/badge/Windows-10%20%7C%2011-0078D6?logo=windows&logoColor=white">
  <img alt="Portable" src="https://img.shields.io/badge/portable-no%20install-7c3aed">
  <img alt="Electron" src="https://img.shields.io/badge/Electron-React%20%2B%20TypeScript-47848F?logo=electron&logoColor=white">
  <a href="LICENSE"><img alt="License GPL-3.0" src="https://img.shields.io/badge/license-GPL--3.0-blue"></a>
  <img alt="SSH" src="https://img.shields.io/badge/SSH%20%C2%B7%20SFTP%20%C2%B7%20Tunnels%20%C2%B7%20X11-2ea44f">
</p>

<p align="center">
  <img src="docs/images/terminale.png" alt="Terminal with an SFTP panel that follows the current folder, and the server monitoring bar" width="880">
</p>

> The user interface is in Italian for now. Labels quoted below are shown as they appear in the app, with a translation.

## ✨ Features

| | |
| --- | --- |
| 🖥️ **Tabbed terminal** | GPU-rendered xterm, predictive local echo for far-away servers (like Mosh), copy on select and paste with right click (like PuTTY), search, MultiExec to type into every terminal at once |
| 📁 **SFTP file manager** | Explorer or two-pane Commander mode, F5/F6 copy/move, recursive search, external editor with automatic upload on every save |
| 🔁 **Windows Explorer integration** | Ctrl+C / Ctrl+V and drag & drop both ways: remote files paste straight into Explorer and stream over SFTP while Windows copies them |
| 🚚 **Transfer queue** | Parallel transfers on dedicated connections, pause and resume from the exact byte, automatic retries, folders downloaded compressed on the fly (tar.gz), a progress card that pops up while you work |
| 📂 **Panel that follows the terminal** | `cd` in the shell and the SFTP panel follows you (OSC 7) |
| 📊 **Monitoring bar** | Server CPU, memory, network, uptime, users and disks, like MobaXterm, plus the keystroke echo time to spot a slow network |
| 🔐 **Sessions and master password** | Session folders, encrypted passwords (scrypt + AES-256-GCM), import from `~/.ssh/config` and PuTTY, export/import to another PC |
| 🛡️ **Secure by default** | Host key verification (TOFU) that blocks on changes, isolated UI (sandbox, contextIsolation), no secrets in clear text on disk |
| 🌐 **SSH tunnels** | Local (-L), remote (-R) and dynamic SOCKS, with automatic reconnection |
| 🧩 **And more** | Recordable macros, X11 forwarding, tmux to keep sessions alive, folder sync, restore the previous session, light/dark theme, drag-to-dock layout |

<p align="center">
  <img src="docs/images/file-manager.png" alt="SFTP file manager" width="880">
</p>

## ⬇️ Download

Grab `BimbaShell-<version>-portable.exe` from the [latest release](https://github.com/cheeztree/bimba-shell/releases/latest)
and run it: nothing is installed. Everything (sessions, settings, encrypted passwords) lives in a `data\` folder next to the exe.

The exe is not code-signed yet, so Windows SmartScreen may warn you the first time: choose **More info → Run anyway**.

## 🛠️ Build from source

```powershell
git clone https://github.com/cheeztree/bimba-shell.git
cd bimba-shell
npm install
npm run dist        # creates release\BimbaShell-<version>-portable.exe
```

You need [Node.js](https://nodejs.org) 20+ and, for the Windows clipboard integration, the
[Visual Studio Build Tools 2022](https://visualstudio.microsoft.com/visual-cpp-build-tools/) (C++ workload).
Without the Build Tools the app still works, but copy/paste and drag & drop of files stay inside the app.

---

# 📖 Guide

## Development

```powershell
npm install
npm run dev           # app in development mode
npm test              # tests (in-process test SSH server, no Docker)
npm run typecheck
npm run build
npm run build:native  # clipboard addon (native/wbclip.node), needs MSVC Build Tools 2022
npm run dist          # portable .exe in release/ (also builds the addon)
```

`npm run dev` builds the addon if it is missing. Without the addon the app still works, but Ctrl+C/Ctrl+V stay inside
the app (no file exchange with Explorer) and "Ricorda su questo PC" (remember on this PC) uses Electron's safeStorage
instead of DPAPI directly.

`npm run dist` produces `release\BimbaShell-<version>-portable.exe`: a single file to copy anywhere (even a USB stick).
On first start it creates `data\` next to the exe. The exe is a small launcher (`build/launcher.nsi`) around the app:
the first start of each version unpacks it to `data\app\<version>` (a few seconds, with a progress window; older
versions there are removed), every later start opens it directly. If the exe's folder is read-only it unpacks to
`%LOCALAPPDATA%\BimbaShell\app` instead. `release\win-unpacked\` is the same app already unpacked.

Test SSH+SFTP server for manual testing: `node scripts/test-sshd.mts 2222` (user `tester`, password `secret`; in the
shell `cd <folder>` updates the SFTP panel via OSC 7; `~/cinquantamila` holds 50,000 files).

## File manager shortcuts

| Key | Action |
| --- | --- |
| F5 / F6 | Commander: copy / move the selection to the other pane's folder (destination is confirmed). Elsewhere F5 refreshes |
| F4, Enter or double click on a file | Edit in the external editor (see below) |
| Tab | Commander: switch pane |
| F2, F7, F8 or Del | Rename, new folder, delete (never recursive on `/`) |
| Ctrl+C / Ctrl+X / Ctrl+V | File clipboard (see below) |
| Ctrl+R | Refresh |
| Ctrl+F | Search files in the folder and its subfolders |
| Backspace, Alt+↑ / Alt+← / Alt+→ | Parent folder / back / forward |
| Ctrl+A, Ins or Space, Shift/Ctrl+click, drag a rectangle | Selection |
| Ctrl+Alt+H | Hidden files |
| Ctrl+T / Ctrl+W / Ctrl+Tab | New quick connection / close tab / next tab |
| Ctrl+Shift+E / Ctrl+Shift+B | Terminal ↔ file manager / sessions sidebar |
| Ctrl+Shift+M | MultiExec (type into every terminal) |

## Restoring the previous session

If connections were open when you closed the app, on the next start it asks **Riprendere la sessione precedente?**
(restore the previous session?) with the list of tabs. **Riprendi** (restore) reopens them in the same order, with the
same view (terminal or file manager) and the same tab in front, reconnecting them one at a time; **No, inizia da zero**
(start fresh) forgets them. The list lives in `data/last-session.json` and never contains passwords or passphrases:
saved sessions use the ones encrypted in the vault, quick connections ask again.

Each tab also goes back to its folders: the file manager panes and the SFTP panel next to the terminal reopen where
they were, and the terminal runs `cd` into its previous folder. The terminal's folder is only known if the shell
reports it (OSC 7: many distributions already do, otherwise use **⋯ → Attiva aggancio cartella nel terminale**, which is
turned on again on restore); if it doesn't, the terminal starts in the home folder and nothing is typed.

Terminal contents and running programs don't come back: when the connection closes, the server closes the shell. To
keep them, use tmux (below).

## Keep the session on the server (tmux)

In a saved session, **Mantieni la sessione sul server (tmux)** (keep the session on the server) runs the terminal inside
tmux on the server. If you close the tab or the app, or the connection drops, the session stays alive: commands keep
running, and on reconnection (also from "restore the previous session" or **Riprova** / retry) you get the same screen
in the same folder. Each saved session uses its own tmux name (`sshwb-…`; a second tab of the same session gets a
different one). To really end the session on the server, type `exit`. tmux must be installed on the server: if it is
missing, a normal shell opens with a warning. Inside tmux the SFTP panel doesn't receive the current folder (tmux
doesn't forward it).

## Theme

The ☀ / ☾ button at the top right of the tab bar switches between the dark theme (default) and the light one: the UI,
the terminal and the native parts of the window change together. The choice is saved in the settings.

## Terminal

Like MobaXterm/PuTTY: selecting text copies it to the clipboard. Right click (or middle click) pastes: with a
selection, it pastes that at the prompt, so you can select a command and right click to type it again.
Ctrl+Shift+C / Ctrl+Shift+V copy and paste from the keyboard, Ctrl+Shift+F searches.

**Predictive local echo** (far-away servers): on a distant server every key needs a full round trip before it shows
up. When the measured echo time is above 30 ms, BimbaShell draws the keys you type at the end of a shell prompt right
away and then quietly drops the server's echo of them, like Mosh. If the server answers something else (tab completion,
syntax highlighting), the guess is taken back and the server's output is shown, so the screen always ends up exactly as
the server draws it. It never predicts in full-screen programs (vim, less, top), mid-line, in pastes, or on a new line
before the server has echoed a key, so password prompts are never shown. Turn it off from the SFTP panel's **⋯** menu:
"Eco locale predittiva (server lontani)".

## SFTP panel and monitoring bar

Drag the SFTP panel next to the terminal by its title bar: drop zones appear on the left, on the right and at the
bottom; release on the one you want (Esc cancels). The position is saved; the panel's **⋯** menu can also hide it.

The same way you can move the **sidebar** (sessions / macros / tunnels), by dragging the ⠿ handle next to the tabs to
the left or right edge of the window, and the **transfer queue**, by dragging its title bar to the top (under the tabs)
or the bottom. Positions and sizes are saved.

Under each session, like in MobaXterm, the **monitoring bar** shows the server name, the keystroke echo time, CPU usage
with a small graph, used / total memory, outgoing and incoming network traffic (Mb/s), uptime, logged-in users and disk
usage (orange above 50%, red above 90%). The data is read every 3 seconds with a command on the same connection
(`/proc`, `who`, `df`), only for the tab in front. It works on Linux servers; otherwise the bar says it isn't
available. The **×** hides it; turn it back on from the SFTP panel's **⋯** menu or the 📊 button in the tab bar.

The **echo time** (keyboard icon) is the time between a key you type and its echo on screen (median of the last 20
keys). It includes the round trip to the server, so if typing feels slow and this number is high, the delay comes from
the network or the server, not from the app (which adds 1–2 ms).

## MultiExec

The **MultiExec** button in the tab bar (or Ctrl+Shift+M, also from the terminal) lays out every open terminal in a
grid: what you type in one goes to all of them, pastes and macros included. Each terminal has a **Riceve** (receive)
switch to leave it out: an excluded terminal only gets what you type inside it. The button, red while MultiExec is on,
shows how many terminals receive; click it (or Ctrl+Shift+M) to go back to tabs. Arrow keys are sent to each terminal in
the mode it expects, even if one runs vim and the others a shell.

## Macros

**Macro** tab in the sidebar, next to sessions. **● Registra macro** (record macro) captures what you type in the active
tab's terminal; REC appears at the top with **Stop**, which opens the editor to name the macro. Run a macro in the
active terminal with ▶, double click or Enter in the list, or with its shortcut while in the terminal. Shortcuts must
use Alt or Ctrl+Shift, or a function key, so Ctrl+C, Ctrl+R and the other keys stay with the shell. Right click a macro
to edit, duplicate, move or delete it.

A macro is editable text: each line break is Enter, special keys go in braces (`{Tab}` `{Esc}` `{Up}` `{Down}`
`{Left}` `{Right}` `{Home}` `{End}` `{Del}` `{Backspace}` `{F1}`…`{F12}` `{Ctrl+C}`), `{wait 1500}` pauses in ms,
`{x1b}` is any byte and `{{` is a literal brace. Recording keeps as `{wait}` only pauses of at least 1 second, not typing
speed. In vim and less, arrow keys are sent in the mode the program expects.

Macros are stored in `data/macros.json` **in clear text** (as in MobaXterm): don't record passwords.

## X11 (graphical programs)

In a saved session or a quick connection, **Inoltro X11** (X11 forwarding) shows on this PC the windows of graphical
programs started on the server (`xclock`, `gedit`, `virt-manager`…). You need an X server already running on Windows,
for example VcXsrv with "Disable access control", Xming or X410; the default display is `localhost:0`. Like PuTTY, the
server gets a random cookie: every window coming back must present it, or the connection is refused; it is then passed
to the local X server without authentication. If no X server is listening, the terminal says so once. If the server
doesn't allow X11 (`X11Forwarding no` in sshd_config, or `xauth` missing), the shell still opens with a warning.

## SSH tunnels

**Tunnel** tab in the sidebar (like MobaSSHTunnel). Each tunnel uses a **saved session** as its server (host, user and
password from the vault) and has its own SSH connection, independent of the tabs: start and stop it with ▶/■, double
click or Enter. Three types:

- **Local (-L)**: a port on this PC reaches, through the server, a service the server can see (e.g. `localhost:15432` →
  `internal-db:5432`).
- **Remote (-R)**: a port on the server reaches a service on this PC or your network.
- **Dynamic (SOCKS)**: a SOCKS 4/4a/5 proxy on this PC; programs configured to use it go out through the server.

For safety the port only listens on this PC (or only on the server's localhost); **Accetta connessioni da altri
computer** (accept connections from other computers) opens it to the network, with a warning. If the port is already in
use the tunnel stops at once, without asking for the password. If the connection drops, the tunnel reconnects by itself
(after 2, 5, 10, 30, 60 s) without asking anything: a changed host key or a rejected password stop it with the error on
its row. **Avvia all'apertura del programma** (start when the app opens) starts it after the master password prompt. The
number on the tab shows the active tunnels. Tunnels are stored in `data/tunnels.json` (no secrets: the password stays
in the vault or, if you typed it, in memory only).

## File search

**Ctrl+F** in a pane (or the magnifier next to Refresh, or the right-click menu) searches the current folder and its
subfolders, on the server or on this PC. Name: `*.log;*.conf` with wildcards, or part of the name (`nginx`), case
insensitive. You can limit it to files or folders only, by modification date, and include hidden ones. Results arrive as
the search goes; double click or Enter shows the item in the pane, F4 opens a file in the editor. Search only uses SFTP
(it works even without a shell on the server), doesn't follow links to folders (no loops), skips unreadable folders
while counting them and stops at 5,000 results.

## Folder sync

In the file manager, **⇅ Sincronizza…** (sync) compares a folder on this PC with one on the server (the ones open in
the panes are suggested). Direction PC → server, server → PC or both; a file is copied when it is newer, or also when
its size differs, or by size only. New folders are copied whole. **Escludi** (exclude) skips names in any folder
(defaults: `.git`, `node_modules`, `*.tmp`, `~$*`, `*.swp`…). With mirror copy, what is missing from the source is
deleted from the destination; not available with "both". Before touching anything a **preview** appears: every
operation can be unticked, conflicts (a file on one side and a folder on the other, same date but different size) are
left for you to resolve. Copies go through the transfer queue and keep the modification date, so a second sync finds no
differences.

**⟳ Mantieni aggiornato…** (keep up to date) watches a folder on this PC and uploads to the server every file created
or saved, shortly after the last change (new folders whole). Optionally it deletes on the server the files deleted on
the PC, and it first does an initial PC → server sync. A bar above the panes shows what it is watching and how many
files it uploaded; it stops with **■ Ferma** (stop) or when the session closes.

## External editor

F4 (or double click) on a remote file downloads it to `data/cache/edit/` and opens it in the editor. Every save is
uploaded to the server, rewriting the file in place: owner, group and permissions are kept. A save that doesn't change
the content isn't uploaded. The **In modifica** (being edited) bar above the queue lists the watched files with the time
of the last upload. From there you can reopen the editor, upload now (to retry after an error), show the local copy or
stop watching the file.

- **Conflicts**: if someone else changed the file on the server in the meantime, a warning with dates and sizes appears
  before overwriting it. If you choose not to upload, the next "upload now" uploads without asking again for that
  version.
- **Editor**: by default, the program Windows associates with the file type. Files without an extension and the ones
  Windows would run (`.exe`, `.bat`, `.ps1`, `.vbs`, `.js`…) always open in Notepad. "Cambia…" (change) in the bar
  picks a fixed editor (e.g. Notepad++, VS Code), saved in `settings.json`.
- **Session closed**: files stop being watched, but the local copy stays until you remove it, so unsaved uploads are not
  lost. Copies left by previous runs are deleted after 7 days.
- Local files simply open in the editor.

## Clipboard (Ctrl+C / Ctrl+X / Ctrl+V)

- Between local/remote panes, between two servers, within the same server (`cp -a` / `mv` on the server; with an
  SFTP-only account the files go through the app).
- From Explorer: copy (or cut) files in Explorer, then Ctrl+V in a pane.
- To Explorer: local files copied in the app paste directly into Explorer. Remote files and folders copied with Ctrl+C
  paste into Explorer at once as "virtual files": no waiting, no queue, Explorer shows the progress while the bytes
  arrive over SFTP. Only if Windows refuses the clipboard (or the selection exceeds 20,000 items or 259-character paths)
  does it fall back to the old way: download to `data\cache\clipboard`, automatically when you switch to another window
  (up to 100 MB) or with the context menu "Copia per Esplora file". Ctrl+X on remote files always uses the old way.
- Clipboard text that is a path (`C:\...`, `/var/www`, `file://`, `sftp://`): Ctrl+V opens that folder.
- Ctrl+Shift+C copies names, Ctrl+Alt+C full paths, Ctrl+[ / Ctrl+] the path of the local / remote pane.

## Transfer queue and drag & drop

- Every paste or drag becomes a queue item (bar at the bottom, click to expand). While the queue is closed, a card above
  it shows the transfers in progress and the ones just finished, then goes away by itself. "Paralleli" (parallel) sets
  how many items run together (default 2); each uses its own SFTP connection, opened with the credentials you already
  entered (kept in memory only). With two-factor authentication extra channels on the main connection are used.
- Per item: pause, resume, cancel, retry, move up/down. A pause or a network drop resumes from where it stopped
  (temporary `.wbpart` file, renamed only when the transfer completes). Network errors are retried automatically (3
  times, after 2 s, 5 s and 15 s; "Tentativi" in the queue). "Nome temporaneo" (temporary name, on by default) can be
  turned off for servers that don't allow renaming: then the final name is written directly, without resume, and an
  interrupted file is deleted.
- "Cartelle compresse" (compressed folders): when downloading a folder, the server compresses it on the fly (tar.gz) and
  it is extracted here as it arrives, much faster with many small files. Needs a Linux server with tar; otherwise the
  folder is downloaded normally.
- Drag files between panes (also between two servers) or to/from Explorer. Drop on a folder to copy into it, elsewhere in
  the pane for the open folder. Hold Shift when dropping to move. Remote files dragged into Explorer arrive like with
  Ctrl+C / Ctrl+V: Explorer shows the progress and downloads them over SFTP.

## Saved sessions and master password

- Sidebar (Ctrl+Shift+B to show/hide it, resizable): nested folders, search, double click or Enter to connect, F2 edit,
  Del delete, Ins new session, context menu to duplicate and to create/rename/delete folders. Drag sessions and folders
  to reorganize them.
- "Importa / Esporta…" (import / export) button at the bottom of the sidebar:
  - "Importa da ~/.ssh/config o PuTTY": reads `~/.ssh/config` (with `Include`, `Host *` and patterns like OpenSSH) and
    PuTTY's SSH sessions from the registry. Sessions already present (same user, host and port) are skipped.
  - "Esporta server e impostazioni" (export servers and settings): a JSON file with servers and folders and, if you want,
    tunnels, macros, bookmarks, settings and the fingerprints of already verified servers. Saved passwords are included
    only if you ask, encrypted (scrypt + AES-256-GCM) with a password chosen for that file, not with the master password.
  - "Importa da un file esportato" (import from an exported file): shows what it contains and adds it to what you have.
    Nothing is overwritten or deleted: a server with the same name, host, port and user isn't duplicated, the
    fingerprint of an already known server stays as it was, the file's settings are used only if you tick them. To
    import passwords you need the file's password and a master password set (and unlocked) on this PC.
- Passwords and passphrases are only saved encrypted with the master password (AES-256-GCM, key derived with scrypt) in
  `data\vault.json`. `data\sessions.json` contains no secrets. Secrets stay in the main process: the UI never receives
  them.
- "Ricorda su questo PC" (remember on this PC) protects the key with DPAPI for the current Windows user
  (`data\vault.local.json`): on another PC, or as another user, the master password is asked again. Each PC that
  remembers has its own entry.
- Forgotten master password: "Password dimenticata?" deletes the saved passwords; the sessions stay.
- Ctrl+T is still the quick connection without saving.

## Data (portable)

Everything lives in `data\` next to the executable (in development: in the project folder): known hosts, sessions,
encrypted passwords, settings, cache and Chromium profile. Nothing in `%APPDATA%`, unless the folder isn't writable.

See `docs/research.md` (Italian) for sources and the behaviours to replicate.

## 📜 License

BimbaShell is free software, released under the [GNU GPL v3.0 or later](LICENSE): you can use, study, modify and
redistribute it, but any modified version you distribute must stay free, with its source code available under the same
license.

Copyright © 2026 cheeztree
