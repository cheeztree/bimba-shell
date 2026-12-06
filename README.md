# SSH Workbench

Client SSH/SFTP portable per Windows: terminale a tab (stile MobaXterm) e file manager SFTP (stile WinSCP).

## Sviluppo

```powershell
npm install
npm run dev         # app in modalità sviluppo
npm test            # test (server SSH di prova in-process, nessun Docker)
npm run typecheck
npm run build
npm run dist        # .exe portable in release/
```

Server SSH+SFTP di prova per test manuali: `node scripts/test-sshd.mts 2222` (utente `tester`, password `secret`; nella shell `cd <cartella>` aggiorna il pannello SFTP via OSC 7; `~/cinquantamila` contiene 50.000 file).

## Dati (portable)

Tutto sta in `data\` accanto all'eseguibile (in sviluppo: nella cartella del progetto): host noti, sessioni,
impostazioni, cache e profilo Chromium. Niente in `%APPDATA%`, salvo che la cartella non sia scrivibile.
I segreti saranno cifrati con una master password (milestone 5).

Vedi `docs/research.md` per le fonti e i comportamenti da replicare.
