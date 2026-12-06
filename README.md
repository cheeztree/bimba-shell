# SSH Workbench

Client SSH/SFTP portable per Windows: terminale a tab (stile MobaXterm) e file manager SFTP (stile WinSCP).

## Sviluppo

```powershell
npm install
npm run dev         # app in modalità sviluppo
npm test            # test (server SSH di prova in-process, nessun Docker)
npm run typecheck
npm run build
npm run build:native  # addon appunti (native/wbclip.node), serve MSVC Build Tools 2022
npm run dist        # .exe portable in release/ (compila anche l'addon)
```

`npm run dev` compila l'addon se manca. Senza addon l'app funziona lo stesso, ma Ctrl+C/Ctrl+V restano interni all'app
(niente scambio di file con Esplora file).

Server SSH+SFTP di prova per test manuali: `node scripts/test-sshd.mts 2222` (utente `tester`, password `secret`; nella shell `cd <cartella>` aggiorna il pannello SFTP via OSC 7; `~/cinquantamila` contiene 50.000 file).

## Appunti (Ctrl+C / Ctrl+X / Ctrl+V)

- Tra pannelli locale/remoto, tra due server, nello stesso server (`cp -a` / `mv` sul server; se l'account è solo SFTP i file passano dall'app).
- Da Esplora file: copia (o taglia) i file in Esplora, poi Ctrl+V in un pannello.
- Verso Esplora file: i file locali copiati nell'app si incollano direttamente in Esplora. I file remoti vengono
  prima scaricati in `data\cache\clipboard`: in automatico quando passi a un'altra finestra (fino a 100 MB),
  oppure con il menu contestuale "Copia per Esplora file".
- Testo negli appunti che è un percorso (`C:\...`, `/var/www`, `file://`, `sftp://`): Ctrl+V apre quella cartella.
- Ctrl+Shift+C copia i nomi, Ctrl+Alt+C i percorsi completi, Ctrl+[ / Ctrl+] il percorso del pannello locale / remoto.

## Dati (portable)

Tutto sta in `data\` accanto all'eseguibile (in sviluppo: nella cartella del progetto): host noti, sessioni,
impostazioni, cache e profilo Chromium. Niente in `%APPDATA%`, salvo che la cartella non sia scrivibile.
I segreti saranno cifrati con una master password (milestone 5).

Vedi `docs/research.md` per le fonti e i comportamenti da replicare.
