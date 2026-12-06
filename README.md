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

## Coda trasferimenti e drag & drop

- Ogni incolla o trascinamento diventa una voce della coda (barra in basso, clic per espandere). "Paralleli" decide
  quante voci girano insieme (predefinito 2); ognuna usa una propria connessione SFTP, aperta con le credenziali
  già inserite (tenute solo in memoria). Con l'autenticazione a due fattori si usano canali extra sulla connessione principale.
- Per voce: pausa, riprendi, annulla, riprova, sposta su/giù. Una pausa o una caduta di rete riprende dal punto
  in cui si era fermata (file temporaneo `.wbpart`, rinominato solo a trasferimento completo). Gli errori di rete
  vengono ritentati in automatico (3 volte, dopo 2 s, 5 s e 15 s).
- Trascina file tra i pannelli (anche tra due server) o da/verso Esplora file. Rilascia su una cartella per copiare
  lì dentro, altrove nel pannello per la cartella aperta. Tieni premuto Shift al rilascio per spostare.
  I file remoti non si possono trascinare direttamente in Esplora: usa Ctrl+C e poi Ctrl+V in Esplora.

## Dati (portable)

Tutto sta in `data\` accanto all'eseguibile (in sviluppo: nella cartella del progetto): host noti, sessioni,
impostazioni, cache e profilo Chromium. Niente in `%APPDATA%`, salvo che la cartella non sia scrivibile.
I segreti saranno cifrati con una master password (milestone 5).

Vedi `docs/research.md` per le fonti e i comportamenti da replicare.
