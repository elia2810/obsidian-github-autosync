# GitHub AutoSync per Obsidian

Plugin Obsidian che sincronizza il vault con un repo GitHub privato tramite le API di GitHub. Non serve git e funziona anche su Android e iOS.

*English: an Obsidian plugin that auto-syncs your vault with a private GitHub repository through the GitHub REST API. No git needed, works on desktop and mobile, three-way merge with conflict copies, guards against mass deletions.*

## Installazione

### Con BRAT (consigliato, anche su telefono)

1. Installa il plugin **BRAT** dai plugin della community e attivalo.
2. BRAT → *Add Beta plugin* → incolla `https://github.com/elia2810/obsidian-github-autosync`.
3. Attiva **GitHub AutoSync** in Impostazioni → Plugin di terze parti.

BRAT installa anche gli aggiornamenti futuri.

### A mano

1. Scarica `github-autosync.zip` dall'ultima [release](../../releases/latest).
2. Estrai la cartella `github-autosync` in `<vault>/.obsidian/plugins/`. La cartella `.obsidian` è nascosta: su Mac premi Cmd+Shift+. per vederla, su Windows attiva *Elementi nascosti*, su Android attiva "Mostra file nascosti" nel file manager.
3. Attiva il plugin in Impostazioni → Plugin di terze parti.

## Configurazione

1. Crea su GitHub un repo **privato**, per esempio `note`. Può essere vuoto.
2. Crea un token: GitHub → Settings → Developer settings → Personal access tokens → **Fine-grained tokens**.
   - Repository access: *Only select repositories* → il repo delle note
   - Permissions: **Contents → Read and write**
3. Nelle impostazioni del plugin inserisci token, utente, repo e branch (`main`), poi premi **Prova**.
4. Fai il primo sync sul dispositivo che ha già le note, poi sugli altri partendo da un vault vuoto.

Non usarlo insieme ad altri sistemi di sync sullo stesso vault (Obsidian Git, Obsidian Sync, Syncthing).

## Come funziona

- Quando smetti di scrivere per 5 secondi, il plugin carica le modifiche. Se scrivi senza sosta, carica comunque almeno una volta al minuto.
- Tra un sync e l'altro passano almeno 15 secondi, per restare nei limiti di GitHub sulle scritture.
- Ogni 30 secondi controlla se un altro dispositivo ha caricato qualcosa. Se non è cambiato nulla, il controllo usa una richiesta condizionata (risposta 304) e non consuma il limite.
- Il sync parte anche quando apri l'app e quando la chiudi o la mandi in background sul telefono.
- Ogni sync con modifiche diventa un commit, con il nome del dispositivo nel messaggio.
- I file di testo vengono inviati dentro l'albero del commit: un push normale costa 3 richieste (albero, commit, aggiornamento del branch). I binari vengono caricati come blob.

Tutti i tempi si cambiano nelle impostazioni.

## Conflitti

Se lo stesso file è stato modificato su due dispositivi prima del sync, la versione del dispositivo che sincronizza resta al suo posto. L'altra viene salvata accanto come `nome (conflitto AAAA-MM-GG HHMMSS).md`. Le confronti, unisci a mano e cancelli la copia.

Se un file viene cancellato su un dispositivo e modificato sull'altro, la modifica vince e il file torna.

## Protezioni

- Se un sync cancellerebbe più del 30% dei file (minimo 10), si blocca e mostra un avviso. Se la cancellazione era voluta, usa il comando "Sincronizza ignorando le protezioni anti-cancellazione".
- Se il vault o il repo risultano improvvisamente vuoti, il sync si blocca.
- I file cancellati dal sync finiscono nel cestino, non vengono eliminati definitivamente.
- Le cartelle che iniziano con il punto (`.obsidian`, `.trash`, `.git`) non vengono mai sincronizzate. Il token resta quindi solo sul dispositivo.
- I file oltre la dimensione massima (20 MB di default) vengono ignorati da entrambe le parti. Puoi escludere cartelle o estensioni (`*.mp4`) nelle impostazioni.

## Comandi

- Sincronizza ora (c'è anche l'icona nella barra laterale)
- Sincronizza ignorando le protezioni anti-cancellazione
- Attiva/disattiva sync automatico
- Mostra log del sync

## Sviluppo

```
npm ci
npm test         # test del merge contro un GitHub simulato in memoria
npm run build    # produce main.js
```

### Pubblicare una nuova versione

1. Aggiorna `version` in `manifest.json` e `package.json`, e aggiungi la riga in `versions.json`.
2. Fai commit, poi crea e invia il tag con lo stesso numero: `git tag 1.0.1 && git push origin 1.0.1`.
3. La GitHub Action esegue i test, compila e crea la release con `main.js`, `manifest.json` e `github-autosync.zip`.

## Informazioni richieste (disclosures)

- **Account richiesto:** serve un account GitHub e un token di accesso personale.
- **Uso della rete:** il plugin comunica solo con `api.github.com`, per leggere e scrivere i file del repository che configuri. Nessun altro server, nessuna telemetria.
- **Dati salvati:** il token resta nelle impostazioni del plugin su ogni dispositivo (`data.json` nella cartella di configurazione) e non viene mai caricato sul repo.
- **Accesso ai file:** legge e scrive solo i file dentro il vault.

## Licenza

MIT
