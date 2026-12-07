<p align="center">
  <img src="docs/images/logo.png" alt="BimbaShell" width="160">
</p>

<h1 align="center">BimbaShell</h1>

<p align="center">
  <b>Terminale SSH a schede e file manager SFTP in un'unica app portable per Windows.</b><br>
  Il meglio di MobaXterm e WinSCP, senza installazione: un solo <code>.exe</code> da portare anche su chiavetta.
</p>

<p align="center">
  <img alt="Windows" src="https://img.shields.io/badge/Windows-10%20%7C%2011-0078D6?logo=windows&logoColor=white">
  <img alt="Portable" src="https://img.shields.io/badge/portable-nessuna%20installazione-7c3aed">
  <img alt="Electron" src="https://img.shields.io/badge/Electron-React%20%2B%20TypeScript-47848F?logo=electron&logoColor=white">
  <a href="LICENSE"><img alt="Licenza GPL-3.0" src="https://img.shields.io/badge/licenza-GPL--3.0-blue"></a>
  <img alt="SSH" src="https://img.shields.io/badge/SSH%20%C2%B7%20SFTP%20%C2%B7%20Tunnel%20%C2%B7%20X11-2ea44f">
</p>

<p align="center">
  <img src="docs/images/terminale.png" alt="Terminale con pannello SFTP che segue la cartella e barra di monitoraggio" width="880">
</p>

## ✨ Cosa sa fare

| | |
| --- | --- |
| 🖥️ **Terminale a schede** | xterm con rendering GPU, copia selezionando e incolla col tasto destro (come PuTTY), ricerca, MultiExec per scrivere in tutti i terminali insieme |
| 📁 **File manager SFTP** | Modalità Explorer o Commander a due pannelli, F5/F6 copia/sposta, ricerca ricorsiva, editor esterno con caricamento automatico a ogni salvataggio |
| 🔁 **Integrato con Esplora file** | Ctrl+C / Ctrl+V e drag & drop nei due sensi: i file remoti si incollano in Esplora e arrivano via SFTP mentre Windows li copia |
| 🚚 **Coda trasferimenti** | Trasferimenti paralleli su connessioni dedicate, pausa e ripresa dal punto esatto, nuovi tentativi automatici, cartelle scaricate compresse al volo (tar.gz) |
| 📂 **Pannello che segue il terminale** | Fai `cd` nella shell e il pannello SFTP ti segue (OSC 7) |
| 📊 **Barra di monitoraggio** | CPU, memoria, rete, uptime, utenti e dischi del server, come in MobaXterm |
| 🔐 **Sessioni e master password** | Cartelle di sessioni, password cifrate (scrypt + AES-256-GCM), import da `~/.ssh/config` e PuTTY, esportazione e importazione verso un altro PC |
| 🛡️ **Sicuro di serie** | Verifica delle chiavi host (TOFU) con blocco se cambiano, interfaccia isolata (sandbox, contextIsolation), nessun segreto in chiaro su disco |
| 🌐 **Tunnel SSH** | Locali (-L), remoti (-R) e SOCKS dinamici, con riconnessione automatica |
| 🧩 **E ancora** | Macro registrabili, inoltro X11, tmux per non perdere la sessione, sincronizzazione cartelle, ripresa della sessione precedente, tema chiaro/scuro, layout trascinabile |

<p align="center">
  <img src="docs/images/file-manager.png" alt="File manager SFTP" width="880">
</p>

## 🚀 Come provarlo

BimbaShell non si installa: tutto (sessioni, impostazioni, password cifrate) sta nella cartella `data\` accanto all'eseguibile.

```powershell
git clone https://github.com/cheeztree/bimba-shell.git
cd bimba-shell
npm install
npm run dist        # crea release\BimbaShell-<versione>-portable.exe
```

Servono [Node.js](https://nodejs.org) 20+ e, per l'integrazione con gli appunti di Windows, i
[Visual Studio Build Tools 2022](https://visualstudio.microsoft.com/visual-cpp-build-tools/) (carico di lavoro C++).
Senza Build Tools l'app funziona lo stesso, ma copia/incolla e trascinamento restano interni all'app.

---

# 📖 Guida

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
(niente scambio di file con Esplora file) e "Ricorda su questo PC" usa safeStorage di Electron invece di DPAPI diretto.

`npm run dist` produce `release\BimbaShell-<versione>-portable.exe`: un solo file da copiare dove vuoi (anche su
chiavetta). Al primo avvio crea `data\` accanto all'exe. L'exe portable si scompatta in una cartella temporanea a ogni
avvio, quindi parte in qualche secondo; `release\win-unpacked\` è la stessa app già scompattata (avvio immediato,
copia l'intera cartella).

## Scorciatoie del file manager

| Tasto | Azione |
| --- | --- |
| F5 / F6 | Commander: copia / sposta la selezione nella cartella dell'altro pannello (con conferma della destinazione). Altrove F5 aggiorna |
| F4, Invio o doppio clic su un file | Modifica nell'editor esterno (vedi sotto) |
| Tab | Commander: cambia pannello |
| F2, F7, F8 o Canc | Rinomina, nuova cartella, elimina (mai ricorsivo su `/`) |
| Ctrl+C / Ctrl+X / Ctrl+V | Appunti di file (vedi sotto) |
| Ctrl+R | Aggiorna |
| Ctrl+F | Cerca file nella cartella e nelle sottocartelle |
| Backspace, Alt+↑ / Alt+← / Alt+→ | Cartella superiore / indietro / avanti |
| Ctrl+A, Ins o Spazio, Shift/Ctrl+clic | Selezione |
| Ctrl+Alt+H | File nascosti |
| Ctrl+T / Ctrl+W / Ctrl+Tab | Nuova connessione rapida / chiudi tab / tab successiva |
| Ctrl+Shift+E / Ctrl+Shift+B | Terminale ↔ file manager / barra sessioni |
| Ctrl+Shift+M | MultiExec (scrivi in tutti i terminali) |

Server SSH+SFTP di prova per test manuali: `node scripts/test-sshd.mts 2222` (utente `tester`, password `secret`; nella shell `cd <cartella>` aggiorna il pannello SFTP via OSC 7; `~/cinquantamila` contiene 50.000 file).

## Riprendere la sessione precedente

Se alla chiusura erano aperte delle connessioni, alla riapertura il programma chiede **Riprendere la sessione precedente?** con l'elenco delle schede. **Riprendi** le riapre nello stesso ordine, con la stessa vista (terminale o file manager) e la stessa scheda in primo piano, riconnettendole una alla volta; **No, inizia da zero** le dimentica. L'elenco sta in `data/last-session.json` e non contiene mai password o passphrase: le sessioni salvate usano quelle cifrate nel vault, le connessioni rapide le chiedono di nuovo.

Riprendendo, ogni scheda torna anche nelle sue cartelle: i pannelli del file manager e il pannello SFTP accanto al terminale si riaprono dov'erano, e il terminale fa `cd` nella cartella di prima. Per il terminale la cartella si conosce solo se la shell la comunica (OSC 7: molte distribuzioni lo fanno già, altrimenti **⋯ → Attiva aggancio cartella nel terminale**, che alla ripresa viene riattivato); se non la comunica, il terminale parte dalla home e non viene scritto nulla.

Il contenuto del terminale e i programmi in esecuzione non tornano: quando la connessione si chiude è il server a chiudere la shell. Per ritrovarli serve tmux (sotto).

## Mantieni la sessione sul server (tmux)

Nella sessione salvata, **Mantieni la sessione sul server (tmux)** fa girare il terminale dentro tmux sul server. Chiudendo la scheda, il programma o perdendo la connessione, la sessione resta viva: i comandi continuano, e alla riconnessione (anche da "Riprendi la sessione precedente" o con **Riprova**) si ritrova la stessa schermata con la stessa cartella. Ogni sessione salvata usa un suo nome tmux (`sshwb-…`; una seconda scheda della stessa sessione ne prende uno diverso). Per chiudere davvero la sessione sul server si scrive `exit`. Serve tmux installato sul server: se manca, si apre una shell normale con un avviso. Dentro tmux il pannello SFTP non riceve la cartella corrente (tmux non la inoltra).

## Tema

Il pulsante ☀ / ☾ in alto a destra, nella barra delle schede, passa dal tema scuro (predefinito) a quello chiaro e viceversa: cambiano insieme interfaccia, terminale e parti native della finestra. La scelta resta salvata nelle impostazioni.

## Terminale

Come in MobaXterm/PuTTY: selezionare del testo lo copia negli appunti. Il tasto destro (o il clic centrale) incolla: se c'è una selezione, incolla quella al prompt, quindi basta selezionare un comando e premere il tasto destro per riscriverlo. Ctrl+Shift+C / Ctrl+Shift+V copiano e incollano da tastiera, Ctrl+Shift+F cerca.

## Pannello SFTP e barra di monitoraggio

Il pannello SFTP accanto al terminale si sposta trascinandolo per la barra del titolo: compaiono le zone **A sinistra**, **A destra** e **Sotto**, si rilascia su quella voluta (Esc annulla). La posizione resta salvata; dal menu **⋯** del pannello si può anche nasconderlo.

Allo stesso modo si spostano la **barra laterale** (Sessioni / Macro / Tunnel), trascinando la maniglia ⠿ accanto alle schede verso il bordo sinistro o destro della finestra, e la **coda trasferimenti**, trascinando la sua barra del titolo in alto (sotto le schede) o in basso. Le posizioni e le dimensioni restano salvate.

Sotto ogni sessione, come in MobaXterm, la **barra di monitoraggio** mostra il nome del server, l'uso della CPU con un piccolo grafico, la memoria usata / totale, la rete in uscita e in entrata (Mb/s), da quanto è acceso, gli utenti collegati e l'occupazione dei dischi (arancione oltre il 50%, rosso oltre il 90%). I dati si leggono ogni 3 secondi con un comando sulla stessa connessione (`/proc`, `who`, `df`), solo per la scheda in primo piano. Funziona sui server Linux; altrimenti la barra dice che non è disponibile. La **×** la nasconde; si riattiva dal menu **⋯** del pannello SFTP.

## MultiExec

Il pulsante **MultiExec** nella barra delle tab (o Ctrl+Shift+M, anche dal terminale) affianca in una griglia tutti i terminali aperti: quello che scrivi in uno va a tutti, compresi incolla e macro. Ogni terminale ha l'interruttore **Riceve** per escluderlo: un terminale escluso riceve solo quello che scrivi al suo interno. Il pulsante, rosso mentre MultiExec è attivo, indica quanti terminali ricevono; cliccalo (o Ctrl+Shift+M) per tornare alle tab. Le frecce vengono inviate a ciascun terminale nella modalità che si aspetta, anche se in uno c'è vim e negli altri la shell.

## Macro

Scheda **Macro** nella barra laterale, accanto a Sessioni. **● Registra macro** cattura quello che scrivi nel terminale della tab attiva; nella barra in alto compare REC con **Stop**, che apre l'editor per dare un nome alla macro. Una macro si esegue nel terminale attivo con ▶, con doppio clic o Invio sulla lista, oppure con la sua scorciatoia mentre sei nel terminale. Le scorciatoie devono usare Alt o Ctrl+Shift, oppure un tasto funzione, così Ctrl+C, Ctrl+R e gli altri tasti restano alla shell. Tasto destro sulla macro per modificarla, duplicarla, spostarla o eliminarla.

Una macro è testo modificabile: ogni a capo è Invio, i tasti speciali si scrivono tra graffe (`{Tab}` `{Esc}` `{Up}` `{Down}` `{Left}` `{Right}` `{Home}` `{End}` `{Del}` `{Backspace}` `{F1}`…`{F12}` `{Ctrl+C}`), `{wait 1500}` fa una pausa in ms, `{x1b}` è un byte qualsiasi e `{{` è una graffa. La registrazione conserva come `{wait}` solo le pause di almeno 1 secondo, non i tempi di battitura. In vim e less le frecce vengono inviate nella modalità che il programma si aspetta.

Le macro stanno in `data/macros.json`, **in chiaro** (come in MobaXterm): non registrare password.

## X11 (programmi grafici)

Nella sessione salvata o nella connessione rapida, **Inoltro X11** fa comparire su questo PC le finestre dei programmi grafici avviati sul server (`xclock`, `gedit`, `virt-manager`…). Serve un server X già avviato su Windows, per esempio VcXsrv con «Disable access control», Xming o X410; il display predefinito è `localhost:0`. Come PuTTY, al server viene dato un cookie casuale: ogni finestra che torna indietro deve presentarlo, altrimenti la connessione viene rifiutata; poi passa al server X locale senza autorizzazione. Se nessun server X è in ascolto, il terminale lo dice una volta. Se il server non permette X11 (`X11Forwarding no` in sshd_config, oppure manca `xauth`), la shell si apre comunque con un avviso.

## Tunnel SSH

Scheda **Tunnel** nella barra laterale (come MobaSSHTunnel). Ogni tunnel usa una **sessione salvata** come server (host, utente e password del vault) e ha una sua connessione SSH, indipendente dalle tab: si avvia e si ferma con ▶/■, doppio clic o Invio. Tre tipi:

- **Locale (-L)**: una porta di questo PC raggiunge, attraverso il server, un servizio che il server vede (es. `localhost:15432` → `db-interno:5432`).
- **Remoto (-R)**: una porta sul server raggiunge un servizio di questo PC o della tua rete.
- **Dinamico (SOCKS)**: un proxy SOCKS 4/4a/5 su questo PC; i programmi configurati per usarlo escono dal server.

Per sicurezza la porta ascolta solo su questo PC (o solo sul localhost del server); **Accetta connessioni da altri computer** la apre alla rete, con un avviso. Se la porta è già occupata il tunnel si ferma subito, senza chiedere la password. Se la connessione cade, il tunnel si riconnette da solo (dopo 2, 5, 10, 30, 60 s) senza fare domande: una chiave host cambiata o una password rifiutata lo fermano con l'errore sulla riga. **Avvia all'apertura del programma** lo avvia dopo la richiesta della master password. Il numero sulla scheda indica i tunnel attivi. I tunnel stanno in `data/tunnels.json` (nessun segreto: la password resta nel vault o, se l'hai digitata, solo in memoria).

## Ricerca file

**Ctrl+F** in un pannello (o la lente accanto ad Aggiorna, o il menu col tasto destro) cerca nella cartella corrente e nelle sottocartelle, sul server o su questo PC. Nome: `*.log;*.conf` con i caratteri jolly, oppure una parte del nome (`nginx`), senza distinguere maiuscole e minuscole. Si può limitare a soli file o sole cartelle, alla data di modifica, e includere i nascosti. I risultati arrivano mentre la ricerca procede; doppio clic o Invio mostra l'elemento nel pannello, F4 apre un file nell'editor. La ricerca usa solo SFTP (funziona anche senza shell sul server), non segue i link alle cartelle (niente cicli), salta le cartelle non leggibili contandole e si ferma a 5000 risultati.

## Sincronizzazione cartelle

Nel file manager, **⇅ Sincronizza…** confronta una cartella del PC con una del server (proposte: quelle aperte nei pannelli). Direzione PC → server, server → PC o entrambe; un file viene copiato quando è più recente, oppure anche quando ha dimensione diversa, oppure solo per dimensione. Le cartelle nuove vengono copiate intere. **Escludi** toglie nomi in qualsiasi cartella (predefiniti: `.git`, `node_modules`, `*.tmp`, `~$*`, `*.swp`…). Con la copia speculare, quello che non c'è nell'origine viene eliminato nella destinazione; non c'è con "entrambe". Prima di toccare qualcosa compare l'**anteprima**: ogni operazione si può deselezionare, i conflitti (file da una parte e cartella dall'altra, stessa data ma dimensione diversa) restano da risolvere a mano. Le copie passano dalla coda trasferimenti, conservando la data di modifica, quindi una seconda sincronizzazione non trova differenze.

**⟳ Mantieni aggiornato…** segue una cartella del PC e carica sul server ogni file creato o salvato, poco dopo l'ultima modifica (le cartelle nuove intere). Volendo elimina sul server i file eliminati sul PC, e prima fa una sincronizzazione iniziale PC → server. Una barra sopra i pannelli mostra cosa sta seguendo e quanti file ha caricato; si ferma con **■ Ferma** o quando la sessione si chiude.

## Editor esterno

F4 (o doppio clic) su un file remoto lo scarica in `data/cache/edit/` e lo apre nell'editor. Ogni salvataggio viene caricato sul server, riscrivendo il file sul posto: restano proprietario, gruppo e permessi. Un salvataggio che non cambia il contenuto non viene caricato. La barra **In modifica**, sopra la coda, elenca i file seguiti con l'ora dell'ultimo caricamento. Da lì puoi riaprire l'editor, caricare subito (per riprovare dopo un errore), mostrare la copia locale o smettere di seguire il file.

- **Conflitti**: se nel frattempo qualcun altro ha cambiato il file sul server, prima di sovrascriverlo compare un avviso con date e dimensioni. Se scegli "Non caricare", il prossimo "Carica ora" carica senza chiedere di nuovo per quella versione.
- **Editor**: di default è il programma associato da Windows al tipo di file. I file senza estensione e quelli che Windows eseguirebbe (`.exe`, `.bat`, `.ps1`, `.vbs`, `.js`…) si aprono sempre nel Blocco note. Con "Cambia…" nella barra scegli un editor fisso (es. Notepad++, VS Code), salvato in `settings.json`.
- **Sessione chiusa**: i file smettono di essere seguiti, ma la copia locale resta finché non la rimuovi, quindi le modifiche non caricate non vanno perse. Le copie lasciate da esecuzioni precedenti vengono eliminate dopo 7 giorni.
- I file locali si aprono semplicemente nell'editor.

## Appunti (Ctrl+C / Ctrl+X / Ctrl+V)

- Tra pannelli locale/remoto, tra due server, nello stesso server (`cp -a` / `mv` sul server; se l'account è solo SFTP i file passano dall'app).
- Da Esplora file: copia (o taglia) i file in Esplora, poi Ctrl+V in un pannello.
- Verso Esplora file: i file locali copiati nell'app si incollano direttamente in Esplora. I file e le cartelle
  remoti copiati con Ctrl+C si incollano subito in Esplora come "file virtuali": non c'è attesa né coda, è Esplora
  a mostrare l'avanzamento e i byte arrivano via SFTP mentre copia. Solo se Windows rifiuta gli appunti (o la
  selezione supera 20.000 elementi o percorsi di 259 caratteri) si torna al vecchio modo: download in
  `data\cache\clipboard`, in automatico quando passi a un'altra finestra (fino a 100 MB) o con il menu contestuale
  "Copia per Esplora file". Ctrl+X su file remoti usa sempre il vecchio modo.
- Testo negli appunti che è un percorso (`C:\...`, `/var/www`, `file://`, `sftp://`): Ctrl+V apre quella cartella.
- Ctrl+Shift+C copia i nomi, Ctrl+Alt+C i percorsi completi, Ctrl+[ / Ctrl+] il percorso del pannello locale / remoto.

## Coda trasferimenti e drag & drop

- Ogni incolla o trascinamento diventa una voce della coda (barra in basso, clic per espandere). "Paralleli" decide
  quante voci girano insieme (predefinito 2); ognuna usa una propria connessione SFTP, aperta con le credenziali
  già inserite (tenute solo in memoria). Con l'autenticazione a due fattori si usano canali extra sulla connessione principale.
- Per voce: pausa, riprendi, annulla, riprova, sposta su/giù. Una pausa o una caduta di rete riprende dal punto
  in cui si era fermata (file temporaneo `.wbpart`, rinominato solo a trasferimento completo). Gli errori di rete
  vengono ritentati in automatico (3 volte, dopo 2 s, 5 s e 15 s; "Tentativi" nella coda). "Nome temporaneo" (attivo
  di serie) si può spegnere per i server che non permettono di rinominare: allora si scrive direttamente sul nome
  finale, senza ripresa, e un file interrotto viene eliminato.
- Trascina file tra i pannelli (anche tra due server) o da/verso Esplora file. Rilascia su una cartella per copiare
  lì dentro, altrove nel pannello per la cartella aperta. Tieni premuto Shift al rilascio per spostare.
  I file remoti trascinati in Esplora arrivano come con Ctrl+C / Ctrl+V: Esplora mostra l'avanzamento e li scarica via SFTP.

## Sessioni salvate e master password

- Barra a sinistra (Ctrl+Shift+B per mostrarla/nasconderla, larghezza trascinabile): cartelle annidate, ricerca,
  doppio clic o Invio per connettersi, F2 modifica, Canc elimina, Ins nuova sessione, menu contestuale per
  duplicare, creare/rinominare/eliminare cartelle. Trascina sessioni e cartelle per riorganizzarle.
- Pulsante "Importa / Esporta…" in fondo alla barra:
  - "Importa da ~/.ssh/config o PuTTY": legge `~/.ssh/config` (con `Include`, `Host *` e pattern come OpenSSH) e le
    sessioni SSH di PuTTY dal registro. Le sessioni già presenti (stesso utente, host e porta) vengono saltate.
  - "Esporta server e impostazioni": un file JSON con server e cartelle e, a scelta, tunnel, macro, preferiti,
    impostazioni e impronte dei server già verificati. Le password salvate ci vanno solo se lo chiedi, cifrate
    (scrypt + AES-256-GCM) con una password scelta per quel file, non con la master password.
  - "Importa da un file esportato": mostra cosa contiene e lo aggiunge a quello che c'è. Niente viene sovrascritto
    o cancellato: un server con lo stesso nome, host, porta e utente non si duplica, l'impronta di un server già
    noto resta quella che c'era, le impostazioni del file si usano solo se lo spunti. Per importare le password
    serve la password del file e una master password impostata (e sbloccata) su questo PC.
- Le password e le passphrase si salvano solo cifrate con la master password (AES-256-GCM, chiave derivata con
  scrypt) in `data\vault.json`. `data\sessions.json` non contiene segreti. Il segreto resta nel processo principale:
  l'interfaccia non lo riceve mai.
- "Ricorda su questo PC" protegge la chiave con DPAPI per l'utente Windows corrente (`data\vault.local.json`): su un
  altro PC, o con un altro utente, la master password viene chiesta di nuovo. Ogni PC che ricorda ha una sua voce.
- Master password dimenticata: "Password dimenticata?" elimina le password salvate; le sessioni restano.
- Ctrl+T resta la connessione rapida senza salvataggio.

## Dati (portable)

Tutto sta in `data\` accanto all'eseguibile (in sviluppo: nella cartella del progetto): host noti, sessioni,
password cifrate, impostazioni, cache e profilo Chromium. Niente in `%APPDATA%`, salvo che la cartella non sia scrivibile.

Vedi `docs/research.md` per le fonti e i comportamenti da replicare.

## 📜 Licenza

BimbaShell è software libero, distribuito con licenza [GNU GPL v3.0 o successiva](LICENSE): puoi usarlo, studiarlo,
modificarlo e ridistribuirlo, ma ogni versione modificata che distribuisci deve restare libera, con il codice sorgente
disponibile sotto la stessa licenza.

Copyright © 2026 cheeztree
