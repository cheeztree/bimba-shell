# SSH Workbench — Ricerca (Fase 0)

Obiettivo: capire **quali comportamenti** replicare da WinSCP e MobaXterm. Nessun codice copiato (WinSCP è GPL).

## WinSCP — Appunti (docs/clipboard, ultima modifica 2020)
- Ctrl+C copia file/cartelle selezionati da pannello locale **o** remoto; l'incolla funziona in un altro pannello/cartella WinSCP e in altre app (Esplora file).
- Incollando in un'app esterna WinSCP chiede conferma (disattivabile).
- Se negli appunti c'è **solo testo**, Incolla apre quel percorso nel pannello corrente; se è un **URL di sessione** apre una nuova sessione.
- La pagina cita "Ctrl+P" per incollare, ma la mappa tasti Commander (2025) usa **Ctrl+V**: la pagina è datata; seguiamo Ctrl+V.
- La pagina non spiega come un file remoto arriva in Esplora: lo fa `dragext` (sotto).

## WinSCP — Tasti Commander (docs/ui_commander_key)
- Pannelli: Tab cambia pannello; Ctrl+R/F5 rilegge; Backspace/Alt+Su genitore; Ctrl+\ radice; Ctrl+H home; Alt+Sx/Dx indietro/avanti; Ctrl+B segnalibro.
- Selezione: Ins, Num+ / Num− (gruppo per maschera), Num* inverte, Ctrl+A, Shift+Ctrl+L deseleziona.
- File: F2 rinomina, F4 modifica, **F5 copia nell'altro pannello** (download/upload in base al pannello attivo), **F6 sposta**, Shift+F5 duplica sul remoto, F7 nuova cartella, F8/Canc elimina, F9/Alt+Invio proprietà.
- Testo: Shift+Ctrl+C nomi, Ctrl+Alt+C percorsi completi, **Ctrl+[ / Ctrl+]** percorso locale/remoto.
- Tab: Ctrl+T nuova, Ctrl+W chiudi, Ctrl+Tab cicla, Alt+1..9. Altro: Ctrl+Alt+H nascosti, Ctrl+F ricerca incrementale, Ctrl+Alt+F filtro, Ctrl+Fn ordinamento, Esc annulla lettura cartella.

## WinSCP — Coda trasferimenti (transfer_queue, ui_queue, ui_pref_background)
- Ogni operazione in background apre una **connessione separata** con le stesse opzioni della sessione, poi riusata (= il nostro pool SFTP).
- Limite di default **2** in parallelo; "Esegui ora" supera il limite con una connessione temporanea.
- Comandi: sospendi/riprendi (singolo e tutti), annulla, sposta su/giù (solo in attesa), limite di velocità per elemento.
- Stati: % in corso, In attesa, Sospeso, Completato, Domanda/Errore/Prompt (serve interazione: i dialog di conflitto vanno accodati, non bloccanti).
- Dopo un trasferimento in background il pannello di destinazione si **aggiorna da solo**.
- Nessun retry automatico documentato e resume solo come conferma: qui andremo oltre WinSCP (retry con backoff, resume per offset).

## WinSCP — Codice (github.com/winscp/winscp, solo struttura)
- `source/core`: separazione netta tra **Terminal** (sessione astratta), **FileSystems** pluggabili (Sftp/Scp/Ftp/WebDAV/S3), **Queue** (coda con thread/terminal propri), **CopyParam** (opzioni di trasferimento: modalità conflitti, nome temporaneo, maschere), **FileOperationProgress** (velocità/ETA), **RemoteFiles**, **SessionData**, **SecureShell**, **HierarchicalStorage** (config). Lo replichiamo come moduli TS: `SshSession`, `SftpFs`, `TransferQueue`, `CopyOptions`, `Progress`.
- `source/dragext` (DragExt.cpp/.h): **shell extension di Esplora**. Per drag/incolla verso Esplora WinSCP offre una cartella *finta* in temp; l'estensione (un copy hook) intercetta la copia, scopre la **cartella di destinazione** reale, la comunica a WinSCP e annulla la copia; WinSCP scarica **direttamente** lì. Senza estensione: scarica in temp e poi sposta. *(Meccanismo noto dalla doc `dragext`, non riletto ora.)* Per noi: il fallback "scarica in temp poi CF_HDROP" è l'MVP; la soluzione pulita senza shell extension sono i **virtual files** (CFSTR_FILEDESCRIPTORW/FILECONTENTS, rendering ritardato).

## MobaXterm (features.html)
- Sessioni (SSH, SFTP, RDP, VNC, seriale…) salvate automaticamente nella **sidebar** sinistra; terminale **a tab**.
- Al login SSH si apre un **browser SFTP grafico nella sidebar**, con drag & drop. ("Segui la cartella del terminale" non è nella pagina: lo facciamo con OSC 7.)
- MultiExec, macro registrabili e riproducibili su altri server, gestore grafico dei **tunnel**, **jump host**, X11 integrato basato su X.org, editor remoto al doppio clic, **master password** per le password salvate.

## Implicazioni per noi
1. Clipboard a due livelli: **interno** (sessione + percorsi, copre remoto↔remoto e remoto↔locale) e **di sistema** (CF_HDROP; virtual files in seguito).
2. Coda = pool di connessioni SFTP per sessione, prompt di conflitto asincroni, refresh automatico della destinazione.
3. Ambiente rilevato: Node 24, Git, **MSVC Build Tools 2022** (addon N-API fattibile), **WSL e Docker non installati**. Requisito utente: app **portable** (dati in una cartella accanto all'eseguibile), quindi safeStorage/DPAPI da solo non basta (vedi piano).
