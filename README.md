# 🍿 Watch Party – Netflix, Prime Video, YouTube & HBO Max gemeinsam schauen

Eigenständige Watch-Party-Lösung aus **Chrome Extension (Manifest V3)** und **Echtzeit-Backend (Node.js, Express, Socket.io)**. Zwei (oder mehr) Personen schauen über beliebige Distanz synchron Netflix, Amazon Prime Video, YouTube oder HBO Max und chatten dabei – inklusive Floating Reactions, „Schreibt gerade …“-Anzeige und automatischer Drift-Korrektur.

Drei Modi:

- **Sync-Raum (Handy + Handy, auch iPhone):** Beide schauen in der **eigenen App** (HBO Max, Netflix, Prime, YouTube) – ein Link im Browser hält Start (Countdown), Pause, Zeit und Chat zusammen, mit Mitteilungen, wenn gerade die App offen ist. Kein PC, keine Extension. Details: [Sync-Raum](#-sync-raum-zwei-handys-iphone--android).
- **Party (Sync):** Jede Person schaut auf ihrem eigenen Rechner mit eigenem Abo. Die Extension überträgt **kein Video**, sondern nur Steuerbefehle (Play/Pause/Zeit) und Chat.
- **Handy-Stream (Link & QR-Code):** Der PC spielt den Film, bis zu 4 Handys schauen per Link oder QR-Code im Browser zu – ohne App, ohne Konto, anonym – und steuern die Wiedergabe am PC. Bild und Ton kommen per WebRTC in **einem** Stream an und laufen daher am Handy lippensynchron. Details: [Abschnitt 4](#4-handy-stream-per-link--qr-code).

## ⚡ Schnellstart – fertig in 3 Schritten

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/maxm10326-create/watchiwithbestie)

1. **Server online stellen (einmalig, kostenlos):** Auf den Knopf oben klicken → bei Render mit GitHub anmelden → **Deploy Blueprint**. Nach 2–3 Minuten läuft der Server unter **https://watchiwithbestie.onrender.com**.
2. **Extension laden (nur am PC mit Abo):** Repo herunterladen (grüner Knopf **Code → Download ZIP**, entpacken) → `chrome://extensions` → **Entwicklermodus** an → **Entpackte Erweiterung laden** → Ordner `extension` wählen. Die Server-Adresse ist schon eingetragen.
3. **Schauen:** Prime Video im Tab öffnen → Extension-Symbol → **Handy-Stream** → **Stream starten**. Deine Bestie öffnet einfach **https://watchiwithbestie.onrender.com** am Handy – egal in welchem Netz, auch bevor du startest (die Seite wartet und startet automatisch).

Der Link bleibt immer derselbe. Hängt das Handy über Mobilfunk bei „Stream startet …“, fehlt noch das kostenlose TURN-Relay ([4.3](#43-handys-in-verschiedenen-netzwerken-anderes-wlan-mobilfunk)).

---

## 📱 Sync-Raum: zwei Handys (iPhone & Android)

**https://watchiwithbestie.onrender.com/sync** – nur der Server muss laufen, sonst nichts.

1. **Raum erstellen** → **Einladen** → Link schicken (WhatsApp, iMessage …). Der Link sieht so aus: `…/s/AB3CDE`.
2. Oben die App wählen (**HBO Max**, Netflix, Prime, YouTube). Optional den Film-Link eintragen (in der App: Teilen → Link kopieren) – dann öffnet **„Film in HBO Max öffnen“** bei beiden direkt den Film.
3. Beide stellen den Film in der App auf dieselbe Stelle (Anfang = 0:00) und lassen ihn als **Bild-in-Bild** laufen (in der App vom unteren Rand nach oben wischen). Der **Kino-Modus** (geht beim ersten Start von selbst an, sonst oben **Kino**) macht daraus einen Bildschirm: oben ein freier Platz für das Film-Fenster, darunter Uhr, **Pause** und Chat – kein Hin- und Herwechseln. Quer: Film links, Pause und Chat rechts. Tipp auf die Uhr = Zeit eintippen.
4. **Gemeinsam starten** → beide sehen **3 – 2 – 1 – Los!** (mit Ton und Vibration) → bei „Los!“ in der App auf Play.
5. **Pause** im Raum → der andere bekommt sofort einen Hinweis mit der genauen Zeit („Lena hat bei 42:13 pausiert“) und pausiert auch. **−10 / +10** und **Zeit eintippen** springen für beide, danach **Gemeinsam weiter**.
6. **Chat** unten – Nachrichten, Pausen und Starts kommen als **Mitteilung**, auch wenn gerade die Streaming-App offen ist (**Mitteilungen → Einschalten**).

**iPhone:** Mitteilungen gibt es bei Safari nur, wenn die Seite auf dem Home-Bildschirm liegt: im Raum **Teilen → Zum Home-Bildschirm**, dann von dort öffnen (geht direkt zurück in den Raum) und **Einschalten** tippen. Ab iOS 16.4.

Warum nicht das Bild übertragen? HBO Max, Netflix und Prime sperren Bildschirmaufnahme und Übertragung (DRM, auf dem iPhone komplett). Der Sync-Raum umgeht das nicht, sondern lässt jeden in der eigenen App schauen – dadurch scharf, ruckelfrei und ohne Datenverbrauch durch Weiterleitung. Mit einem gemeinsamen Konto zählen zwei gleichzeitige Streams; wie viele erlaubt sind, hängt von eurem Abo ab.

Technik: Socket.io-Namespace `/sync`, gemeinsame Server-Uhr (Zeitabgleich gegen die Handy-Uhr), Start immer mit 3 s Vorlauf, Pause/Spulen mit Zeitstempel. Schläft der Render-Server ein, stellt das erste Handy den Raum mit gleichem Code, Film und Zeit wieder her. Web-Push mit VAPID-Schlüsseln, die fest aus `STREAM_SECRET` abgeleitet werden (Abos bleiben über Neustarts gültig); Push geht nur an die bekannten Push-Dienste von Apple, Google, Mozilla und Microsoft.

---

## Inhalt

1. [Sync-Raum: zwei Handys](#-sync-raum-zwei-handys-iphone--android)
1. [Features](#features)
2. [Projektstruktur](#projektstruktur)
3. [Backend lokal installieren & starten](#1-backend-lokal-installieren--starten)
4. [Extension in Chrome laden](#2-extension-in-chrome-laden)
5. [Benutzung (Party)](#3-benutzung-party)
6. [Handy-Stream per Link & QR-Code](#4-handy-stream-per-link--qr-code)
7. [Deployment auf Render.com oder Railway](#5-deployment-damit-dein-freund-sich-von-überall-verbinden-kann)
8. [Tests](#6-tests)
9. [Wie die Synchronisation funktioniert](#7-wie-die-synchronisation-funktioniert)
10. [Konfiguration](#8-konfiguration-umgebungsvariablen)
11. [Fehlerbehebung](#9-fehlerbehebung)

---

## Features

| Bereich | Umsetzung |
| --- | --- |
| **Sync** | Play, Pause, Seek in beide Richtungen · Host-Heartbeat alle 5 s · Auto-Korrektur ab 1,5 s Abweichung · NTP-artiger Uhrenabgleich zwischen den Rechnern |
| **Stabilität** | Echo-Schutz (striktes `isRemoteAction`-Flag mit Timeout-Reset + Zustandsvergleich) · Buffering-Koordination („Warte auf Bob …“) · Auto-Rejoin nach Reload, Folgenwechsel, Verbindungsabbruch und Service-Worker-Neustart · Race-Schutz für Heartbeats |
| **Netflix** | Seeking über die interne Netflix-Player-API (`page-script.js` in der MAIN World via `chrome.scripting`), HTML5 als Fallback · Folgenwechsel → Partner folgt automatisch |
| **Prime Video** | amazon.de & primevideo.com · Erkennung des Haupt-Players (Trailer werden ignoriert) |
| **UI** | Schlichter, runder Dark Mode · Sidebar im **Shadow DOM** (Netflix-CSS kann nichts zerschießen) · ein-/ausklappbar · Vollbild-tauglich · Tastatur-Isolation (Leertaste im Chat pausiert nicht das Video) · Profilbilder von [picsum.photos](https://picsum.photos) (zufällig, Fallback: Initiale) |
| **Handy-Stream** | Tab-Aufnahme bis **1440p / 30 fps** · WebRTC direkt PC → Handy (H.264 bevorzugt, Opus-Stereo 192 kbit/s) · Link + QR-Code mit Heimnetz-IP · **fester Link**, Handys warten und steigen automatisch ein, Chat-Verlauf bleibt gemerkt · Cloudflare TURN für fremde Netze · Steuerung vom Handy (Play/Pause, ±10 s, Doppeltipp, Zeitleiste) · Mini-Chat im Hoch- und Querformat per Knopf ein-/ausblendbar · Qualität pro Handy wählbar · Statistik (Auflösung, Datenrate, Verzögerung, Verbindungsweg) · STUN + optional TURN |
| **Chat** | Zeitstempel, Nicknames, Nachrichten-Gruppierung, Verlauf bleibt nach Reload, Emoji-Picker (5 Kategorien + „Zuletzt verwendet“), Typing-Indikator, Ungelesen-Badge & Vorschau-Toasts |
| **Reactions** | ❤️ 😂 😮 😱 🔥 👏 fliegen animiert über das Video beider Nutzer |
| **Sound** | Sanfter Benachrichtigungston per **Web Audio API** (Oszillatoren, keine MP3), stummschaltbar |
| **Sicherheit** | `helmet` + `cors` für Express **und** die Socket.io-Engine · Origin-Prüfung auch für WebSockets · Rate-Limits pro Event · Eingabe-Sanitizing · URL-Whitelist |

---

## Projektstruktur

```
watch-party/
├── README.md
├── package.json              # Komfort-Skripte für das Monorepo
├── render.yaml               # Render-Blueprint (optional)
├── server/                   # ← wird deployt
│   ├── server.js             # Express + Socket.io + Room-State, QR-Code, /api/info
│   ├── stream.js             # Handy-Stream: Signalisierung, Steuerung, Chat (/stream)
│   ├── sync.js               # Sync-Raum: Raum-Uhr, Countdown, Chat, Web-Push (/sync)
│   ├── public/               # Seiten für Handys
│   │   ├── w.html / viewer.js / viewer.css / favicon.svg   # Zuschauer (/w/CODE)
│   │   ├── sync.html / sync.js / sync.css / sync-sw.js     # Sync-Raum (/sync, /s/CODE)
│   │   └── sync.webmanifest / icon-*.png                   # Home-Bildschirm (iPhone/Android)
│   ├── package.json
│   ├── package-lock.json
│   ├── .env.example
│   ├── railway.json          # Railway-Config (optional)
│   └── test/                 # 30 Integrationstests (Party + Stream)
├── extension/                # ← in Chrome laden
│   ├── manifest.json
│   ├── background.js         # Service Worker: Socket.io-Verbindung, Raum-State, Stream-Steuerung
│   ├── content.js            # Video-Sync, Shadow-DOM-UI, Chat, Reactions, Sound, Handy-Steuerung
│   ├── page-script.js        # Netflix-Player-API-Bridge (MAIN World)
│   ├── offscreen.html / offscreen.js  # Stream-Host: Tab-Aufnahme + WebRTC zu den Handys
│   ├── styles.css            # Styles der Sidebar (nur im Shadow DOM)
│   ├── popup.html / popup.js / popup.css
│   ├── lib/socket.io.min.js  # echter Socket.io-Client, lokal gebündelt (MV3-CSP)
│   └── icons/
├── e2e/                      # End-to-End-Tests mit echten Browsern
│   ├── run.mjs               # Party: zwei Browser mit Extension
│   ├── stream.mjs            # Handy-Stream: PC + zwei Handys (Hoch-/Querformat)
│   └── sync.mjs              # Sync-Raum: iPhone + Android
└── tools/
    ├── copy-socket-client.mjs   # kopiert lib/socket.io.min.js aus node_modules
    ├── check-extension.mjs      # statische Prüfung der Extension
    └── generate-icons.mjs       # erzeugt die PNG-Icons
```

---

## 1. Backend lokal installieren & starten

**Voraussetzungen:** [Node.js 22 oder 24](https://nodejs.org/) und Chrome 116+ (oder Edge).

```powershell
cd server
npm install
```

Optional eine `.env` anlegen (sonst gelten die Standardwerte):

```powershell
Copy-Item .env.example .env
```

(macOS/Linux: `cp .env.example .env`)

Server starten:

```powershell
npm start
```

Ausgabe: `Watch-Party Server läuft auf http://localhost:3000`. Kontrolle im Browser: <http://localhost:3000/health> → `{"status":"ok", …}`.

Für die Entwicklung mit Auto-Reload: `npm run dev`.

> Alternativ aus dem Hauptverzeichnis: `npm run install:server` und `npm start`.

---

## 2. Extension in Chrome laden

1. Chrome öffnen und `chrome://extensions` in die Adresszeile eingeben.
2. Oben rechts den **Entwicklermodus** aktivieren.
3. **„Entpackte Erweiterung laden“** klicken und den Ordner **`extension`** auswählen (den Ordner, in dem `manifest.json` liegt).
4. Über das Puzzle-Symbol in der Toolbar die Extension **anheften**.
5. Popup öffnen → **Server-Einstellungen** → Server-URL prüfen (Standard `https://watchiwithbestie.onrender.com`; für einen Server auf dem eigenen PC `http://localhost:3000` eintragen) → **Verbindung testen**.

Nach Code-Änderungen an der Extension in `chrome://extensions` auf **↻ (Neu laden)** klicken. Offene Netflix-/Prime-Tabs werden automatisch neu versorgt.

---

## 3. Benutzung (Party)

1. **Du (Host):** Netflix bzw. Prime Video öffnen, den gewünschten Titel starten.
2. Popup öffnen → Nickname eintragen → **„Neue Party erstellen“**. Der 6-stellige Code wird automatisch kopiert.
3. Code an deinen Freund schicken (oder **„Einladungstext kopieren“** – enthält auch die Server-URL).
4. **Dein Freund:** Extension installieren (siehe oben), **dieselbe Server-URL** eintragen, Netflix/Prime öffnen, Popup → Nickname → Code eingeben → **„Beitreten“**.
5. Die Sidebar erscheint rechts. Ab jetzt wird jedes Play/Pause/Spulen übertragen. Wechselt einer auf Netflix die Folge, folgt der andere nach einem 4-Sekunden-Countdown automatisch.

**Tipps**

- Schaut der Partner gerade ein anderes Video, erscheint ein Banner mit „Zur Party wechseln“ bzw. „Dieses Video für alle“.
- Die Party ist an **einen Tab** gebunden. In einem anderen Netflix-Tab erscheint „Party in diesem Tab fortsetzen“.
- Blockiert Chrome die automatische Wiedergabe, erscheint „Weiterschauen“ – ein Klick genügt.

**Extension an deinen Freund weitergeben** (ohne GitHub):

```powershell
Compress-Archive -Path extension\* -DestinationPath watch-party-extension.zip -Force
```

Er entpackt die ZIP und lädt den Ordner wie in Schritt 2 beschrieben.

---

## 4. Handy-Stream per Link & QR-Code

Der PC spielt den Film (z. B. im Vollbild), die Handys schauen zu. Auf den Handys läuft **kein eigener Player** – sie bekommen das Bild und den Ton des PC-Tabs live übertragen und steuern die Wiedergabe am PC (Play/Pause, ±10 s, Spulen) auf **Netflix, Prime Video, YouTube und HBO Max**.

**Film am Handy aussuchen (Fernbedienung):** Oben im Handy-Bild auf das **Hand-Symbol** tippen. Dann gilt: **Tippen aufs Bild = Klick am PC** an genau dieser Stelle, **Wischen = Scrollen**, unten gibt es **Zurück**, Schnellknöpfe für **Prime, YouTube, HBO Max, Netflix** und eine **Suche** (Text landet im Suchfeld am PC). **Kaufen, Leihen, Abos, Probezeiträume und Konto-Seiten bleiben gesperrt** – das geht nur direkt am PC. Abschalten im Popup: „Handys dürfen Filme aussuchen“.

Am Handy: Knopf **Vollbild** (oben rechts) → nur noch das Video, Chat weg, Android dreht ins Querformat; iPhone nutzt das Vollbild von iOS. Im Querformat macht **Bild füllen** (Knopf oder zwei Finger auseinander) die schwarzen Ränder weg.

```
 PC (Chrome/Edge + Extension)                         Handys (nur Browser)
┌────────────────────────────────┐   WebRTC (Bild+Ton) ┌──────────────────────┐
│ Prime-/Netflix-Tab  ── Aufnahme ┼────────────────────►│ /w/CODE  Video + Chat │
│ offscreen.js (Stream-Host)      │◄─ Socket.io ─ Server ◄┤ Play/Pause/±10 s     │
└────────────────────────────────┘   (Steuerung, Chat)  └──────────────────────┘
```

### 4.1 Zu Hause im WLAN (Server läuft auf dem PC)

1. Server auf dem PC starten (siehe [Abschnitt 1](#1-backend-lokal-installieren--starten)):

   ```powershell
   cd server
   npm start
   ```

2. **Windows-Firewall:** Beim ersten Start fragt Windows, ob Node.js im Netzwerk erreichbar sein darf → **„Private Netzwerke“ erlauben**. Falls du das weggeklickt hast, in einer PowerShell **als Administrator**:

   ```powershell
   New-NetFirewallRule -DisplayName "Watch Party" -Direction Inbound -Protocol TCP -LocalPort 3000 -Action Allow -Profile Private
   ```

   Das WLAN muss in Windows als **privates** Netzwerk eingestellt sein (Einstellungen → Netzwerk und Internet → WLAN → Netzwerkprofil „Privat“).
3. Im Extension-Popup unter **Server** die URL `http://localhost:3000` eintragen → **Speichern**.
4. Prime Video / Netflix im Tab öffnen und den Titel starten.
5. Auf **genau diesem Tab** das Popup öffnen → Reiter **„Handy-Stream“** → **„Stream starten“**. Der Link wird kopiert, der QR-Code erscheint.
   - Der Link enthält automatisch die **Heimnetz-IP** deines PCs (z. B. `http://192.168.178.20:3000/w/K7QX2M`) – `localhost` könnten die Handys nicht öffnen. Hat der PC mehrere Netzwerke (LAN, WLAN, VPN), wählst du im Popup unter „Netzwerk-Adresse“ die richtige.
6. Die Handys (im **selben WLAN**) scannen den QR-Code mit der Kamera oder öffnen den Link → optional Namen eingeben → **„Zuschauen“**. Kein Konto, keine App. Name und Profilbild (zufällig von picsum.photos) sind frei wählbar und werden nur im Browser des Handys gespeichert.
7. Am PC den Player auf Vollbild stellen. Der Tab muss offen bleiben (Minimieren ist okay, Schließen beendet den Stream).

**Am Handy:**

| Aktion | So geht's |
| --- | --- |
| Play / Pause | Mittlerer Knopf (Steuerleiste per Tippen aufs Bild einblenden) |
| ±10 Sekunden | Knöpfe links/rechts oder **Doppeltipp** auf die linke/rechte Bildhälfte |
| Springen | Zeitleiste unten |
| Chat ein/aus | Sprechblasen-Knopf unten rechts – im Hoch- und Querformat. Bei ausgeblendetem Chat zeigt ein Zähler neue Nachrichten. |
| Vollbild | Knopf oben rechts (dreht auf Android ins Querformat) |
| Qualität / Name / Bild | Regler-Symbol oben rechts – dort auch Auflösung, Datenrate, Verzögerung und Verbindungsweg |
| Freunde einladen | Personen-Symbol → QR-Code / Link teilen |

**Am PC (Popup):** Liste der Handys mit Verbindungsweg (WLAN / Internet / Relay) und ✕ zum Entfernen · „Handys dürfen steuern“ an/aus · „Ton auch am PC“ (die Tab-Aufnahme schaltet den Tab sonst stumm) · Qualität 1440p / 1080p / 720p · Badge **LIVE** am Extension-Symbol.

### 4.2 Bild, Ton & Verzögerung

- **Bild und Ton gleichzeitig:** Beide Spuren laufen im selben WebRTC-Stream; der Browser am Handy spielt sie lippensynchron ab.
- **Qualität:** Standard 1080p (wählbar 1440p / 1080p / 720p) bei bis zu 30 fps – aufgenommen wird nur so groß, wie gesendet wird. Datenrate pro Handy: 1440p bis 12 Mbit/s, 1080p bis 7, 720p bis 3,5, „Sparen“ (480p) bis 1,5 Mbit/s. Jedes Handy kann für sich eine niedrigere Stufe wählen, ohne die anderen zu beeinflussen.
- **Flüssig vor scharf:** Bei knappem Netz wird das Bild kurz unschärfer statt ruckelig (die Bildrate bleibt). Schwache PCs (≤ 4 Threads, z. B. Pentium/Celeron) starten automatisch in 720p; kommt der PC trotzdem nicht hinterher (Prozessor am Limit oder Aufnahme unter 20 fps), geht er von selbst eine Stufe herunter – das Popup zeigt das an. Eine bewusste Wahl im Popup hebt das wieder auf.
- **Verzögerung:** WebRTC ist auf Echtzeit ausgelegt (kein Puffern wie bei YouTube). Im WLAN liegt das Bild am Handy typischerweise nur Bruchteile einer Sekunde hinter dem PC; die Anzeige „Verzögerung“ im Handy-Menü schätzt den Netzwerk- und Pufferanteil. Ein Druck auf Pause am Handy hält den PC sofort an.
- **PC-Upload zählt:** Jedes Handy bekommt einen eigenen Stream. 2 Handys in 1440p brauchen bis zu ~24 Mbit/s – im WLAN kein Problem, über Mobilfunk (Upload deines Internetanschlusses!) besser 1080p oder 720p wählen.

### 4.3 Handys in verschiedenen Netzwerken (anderes WLAN, Mobilfunk)

Nur der PC braucht das Abo – die Handys sehen sein Live-Bild. Damit Handys von überall zuschauen können, braucht es zwei Dinge:

**1. Server öffentlich betreiben (nicht auf dem PC).** Ein Klick auf [Deploy to Render](https://render.com/deploy?repo=https://github.com/maxm10326-create/watchiwithbestie) → mit GitHub anmelden → **Deploy Blueprint**. `render.yaml` legt alles an (Name `watchiwithbestie`, Region Frankfurt, `STREAM_SECRET`). Die Extension nutzt `https://watchiwithbestie.onrender.com` schon als Standard. Hängt Render wegen eines belegten Namens etwas an (z. B. `watchiwithbestie-x1y2.onrender.com`), diese Adresse im Popup unter **Server** eintragen → **Speichern**.

**2. TURN-Relay einrichten.** Zwischen zwei fremden Netzen (vor allem Mobilfunk mit Carrier-NAT) klappt eine direkte Verbindung PC ↔ Handy oft nicht. Ein TURN-Relay leitet den Videostrom dann weiter. Empfohlen: **Cloudflare TURN** (1.000 GB pro Monat frei, danach 0,05 $/GB – ein 2-Stunden-Film in 1080p sind grob 3–5 GB pro Handy, und nur ein Teil der Verbindungen braucht überhaupt das Relay):

1. Kostenloses Konto auf <https://dash.cloudflare.com> anlegen.
2. Im Dashboard **Realtime → TURN Server → Create** (Name frei wählbar).
3. Cloudflare zeigt eine **Turn Token ID** und einen **API Token** – beide kopieren (der Token wird nur einmal angezeigt).
4. Bei Render im Service unter **Environment** eintragen und speichern (Render deployt neu):

   | Variable | Wert |
   | --- | --- |
   | `CF_TURN_KEY_ID` | die Turn Token ID |
   | `CF_TURN_API_TOKEN` | der API Token |

5. Test: `https://…onrender.com/api/info` öffnen → dort steht `"turn":true,"turnProvider":"cloudflare"`.

Der Server holt sich damit selbst kurzlebige Zugangsdaten (24 h, automatisch erneuert) und gibt sie an PC und Handys weiter – der API Token verlässt den Server nie. Fällt Cloudflare aus, läuft alles mit direkten Verbindungen weiter.

Alternativen: eigener [coturn](https://github.com/coturn/coturn)-Server mit `use-auth-secret` (`TURN_URLS` + `TURN_SECRET`) oder ein TURN-Dienst mit festen Zugangsdaten (`TURN_URLS`, `TURN_USERNAME`, `TURN_CREDENTIAL`).

**Gleichzeitig schauen:** Alle Handys bekommen dasselbe Live-Bild vom PC – es gibt nichts, was auseinanderlaufen könnte. Je nach Netz liegt ein Handy typischerweise einige Zehntel Sekunden hinter dem PC, über ein Relay etwas mehr; der Abstand wächst mit der Zeit nicht an. Bild und Ton bleiben auf jedem Handy lippensynchron.

**Upload des PCs:** Jedes Handy bekommt einen eigenen Strom (1440p bis 12 Mbit/s, 1080p bis 7, 720p bis 3,5). Für 2 Handys über das Internet also **1080p** wählen, wenn dein Anschluss weniger als ~25 Mbit/s Upload hat – WebRTC regelt bei Engpässen zwar automatisch herunter, ruckelt dann aber kurz.

### 4.4 Fester Link – alles bleibt gemerkt

- **Kurzer Link:** Die Startseite des Servers – **https://watchiwithbestie.onrender.com** – zeigt direkt deinen Stream. Sie gehört dem ersten PC, der dort mit festem Link streamt (also dir); nach einem Server-Neustart holt sich dein PC sie beim Verbinden automatisch zurück. Wer sie dauerhaft festnageln will, trägt auf dem Server `HOME_CODE` = dein 6-stelliger Code ein (steht im Popup unter dem QR-Code).
- Zusätzlich gibt es den Link mit Code (z. B. `https://…onrender.com/w/K7QX2M`). Beide sind **fest**: Die Extension merkt sich einen geheimen Schlüssel, der Server berechnet daraus immer denselben Code – auch nach PC-Neustart, Browser-Neustart oder Server-Neustart. Den Link einmal verschicken, fertig. Das Popup zeigt ihn unter **„Dein fester Link“** auch, wenn gerade kein Stream läuft.
- **Handys warten automatisch:** Wer den Link öffnet, bevor du am PC startest (oder nachdem du beendet hast), sieht „Noch nicht live …“ bzw. „Pause …“. Sobald du **„Stream starten“** klickst, geht es dort ohne Neuladen los.
- **Chat-Verlauf:** Die letzten 60 Nachrichten speichert die Extension am PC. Beim nächsten Start sehen die Handys sie unter „Vom letzten Mal“. Namen und Profilbilder merkt sich jedes Handy selbst.
- **Neuen Link erzeugen** (Popup, nur bei beendetem Stream): Der alte Link wird ungültig, der Chat-Verlauf gelöscht – praktisch, wenn der Link in falsche Hände geraten ist.
- Damit der Code auch nach einem Server-Neustart gleich bleibt, muss `STREAM_SECRET` auf dem Server gesetzt und unverändert bleiben (beim Render-Blueprint automatisch). Ohne eigenes Geheimnis nutzt der Server einen eingebauten Standardwert.

### 4.5 Grenzen – bitte lesen

- **Kopierschutz:** Netflix, Prime Video und HBO Max schützen ihre Videos (DRM); YouTube meist nicht. Je nach Browser, Betriebssystem und Grafikeinstellungen liefert die Tab-Aufnahme dann nur ein **schwarzes Bild** – Ton und Steuerung funktionieren weiter. Die Extension erkennt das und zeigt am PC und an den Handys einen Hinweis. Der Kopierschutz wird **nicht** umgangen.
- **Nutzungsbedingungen:** Das Weitergeben eines Streams kann gegen die Bedingungen deines Anbieters verstoßen. Nutze den Handy-Stream nur so, wie es dein Abo erlaubt (z. B. im eigenen Haushalt).
- Maximal 4 Handys pro Stream (`MAX_VIEWERS`). Jedes Handy belastet den Encoder des PCs zusätzlich.
- Neue Berechtigungen der Extension: `tabCapture` (Tab aufnehmen, nur nach Klick im Popup) und `offscreen` (unsichtbares Dokument, das den Stream sendet).

---

## 5. Deployment, damit dein Freund sich von überall verbinden kann

`localhost` funktioniert nur auf deinem eigenen Rechner. Damit ihr euch über das Internet verbindet, muss **`/server`** öffentlich laufen. Beide Varianten unten deployen direkt aus GitHub.

### 5.1 Projekt auf GitHub hochladen

1. Auf <https://github.com/new> ein neues (gern privates) Repository anlegen, z. B. `watch-party` – **ohne** README/.gitignore.
2. Im Hauptverzeichnis des Projekts:

```powershell
git init
```

```powershell
git add .
```

```powershell
git commit -m "Watch Party: Extension + Echtzeit-Backend"
```

```powershell
git branch -M main
```

```powershell
git remote add origin https://github.com/DEIN-GITHUB-NAME/watch-party.git
```

```powershell
git push -u origin main
```

(`node_modules` und `.env` werden durch `.gitignore` nicht hochgeladen.)

### 5.2 Variante A: Render.com (kostenloser Free-Plan)

1. Auf <https://render.com> mit GitHub anmelden.
2. **New → Web Service** → das Repository `watch-party` auswählen (ggf. Render erst Zugriff auf das Repo geben).
3. Einstellungen:

   | Feld | Wert |
   | --- | --- |
   | Name | `watchiwithbestie` (bestimmt die Adresse) |
   | Region | `Frankfurt (EU Central)` |
   | Branch | `main` |
   | **Root Directory** | **`server`** |
   | Runtime | `Node` |
   | Build Command | `npm ci --omit=dev` |
   | Start Command | `npm start` |
   | Instance Type | **Free** |

4. **Advanced** → Health Check Path: `/health`
5. **Environment Variables** (empfohlen): `CORS_ORIGINS` = `chrome-extension://*` · `STREAM_SECRET` = ein langer Zufallswert (für feste Handy-Links, danach nie mehr ändern) · für Handys in fremden Netzen zusätzlich `CF_TURN_KEY_ID` und `CF_TURN_API_TOKEN` ([4.3](#43-handys-in-verschiedenen-netzwerken-anderes-wlan-mobilfunk))
6. **Create Web Service** klicken und warten, bis „Live“ angezeigt wird.
7. Die URL steht oben, z. B. `https://watchiwithbestie.onrender.com`. Test: `…onrender.com/health` im Browser öffnen.
8. Beide tragen diese **https-URL** im Popup unter **Server-Einstellungen** ein → **Speichern**.

**Einfacher mit Blueprint:** der Knopf **Deploy to Render** im [Schnellstart](#-schnellstart--fertig-in-3-schritten) – oder Render → **New → Blueprint** → Repo wählen. Render liest die mitgelieferte `render.yaml` und richtet alles automatisch ein (inkl. `STREAM_SECRET`, Region Frankfurt).

**Wichtig beim Free-Plan:**

- Der Dienst schläft nach ~15 Minuten ohne Verbindung ein. Der erste Verbindungsaufbau danach dauert bis zu ~1 Minute – das Popup zeigt währenddessen „Server wacht gerade auf …“ und wartet automatisch.
- Solange ihr in einer Party seid, hält die WebSocket-Verbindung den Server wach.
- Räume liegen im Arbeitsspeicher. Nach einem Neustart/Redeploy ist ein Raum weg → einfach einen neuen erstellen.

### 5.3 Variante B: Railway

1. Auf <https://railway.com> mit GitHub anmelden.
2. **New Project → Deploy from GitHub repo** → `watch-party` auswählen.
3. Im erstellten Service → **Settings**:
   - **Source → Root Directory:** `/server`
   - **Config-as-code → Railway Config File:** `/server/railway.json` (optional – setzt Build-/Start-Befehl und Health-Check automatisch). Ohne Config-Datei: Start Command `npm start`.
4. **Variables:** `CORS_ORIGINS` = `chrome-extension://*`
5. **Settings → Networking → Generate Domain** → du erhältst z. B. `https://watch-party-production.up.railway.app`.
6. Nach dem Deploy `…up.railway.app/health` testen und die URL in beiden Popups eintragen.

> Railway bietet nur ein begrenztes Test-Guthaben; für Dauerbetrieb ist ein kostenpflichtiger Plan nötig. Prüfe die aktuellen Konditionen auf railway.com. Für ein dauerhaft kostenloses Setup ist Render die bessere Wahl.

### 5.4 Sicherheit in Produktion

- `CORS_ORIGINS=chrome-extension://*` lässt nur Chrome-Extensions (inkl. reiner WebSocket-Verbindungen) zu – normale Webseiten werden abgewiesen.
- Noch strenger: nur deine Extension-ID, z. B. `CORS_ORIGINS=chrome-extension://abcdefghijklmnop…`. **Achtung:** Entpackte Extensions bekommen auf jedem Rechner eine **eigene ID** – dann müssen beide IDs kommagetrennt eingetragen werden (IDs stehen in `chrome://extensions`).

---

## 6. Tests

**Server (47 Integrationstests mit echtem Socket.io-Client):**

```powershell
cd server
npm test
```

Geprüft werden u. a. helmet-/CORS-Header (auch am Socket.io-Handshake), Raum-Codes, Sync-Events, Heartbeat-Regeln, Buffering-Freeze, Reconnect, Host-Übergabe, URL-Whitelist, Rate-Limits, Origin-Sperre für WebSockets sowie dass die gebündelte `extension/lib/socket.io.min.js` per reinem WebSocket verbindet (wie im Service Worker). Für den Handy-Stream: Zuschauer-Seite samt CSP, QR-Code nur für Zuschauer-Links, Heimnetz-Adressen, TURN-Zugangsdaten, Signalisierung, Steuerung, Sperre, Chat, Qualitätswunsch, PC-Reconnect mit Schlüssel, Ablauf nach Verbindungsverlust, Limit und Entfernen von Handys, fester Link (gleicher Code auch nach Server-Neustart), Warteraum, kurzer Link (Startseite), Chat-Verlauf und Cloudflare-TURN (gegen einen lokalen Mock, inkl. Cache und Ausfall). Für den Sync-Raum: Seiten, Service Worker und Home-Bildschirm-Symbole, Beitritt per Code, Countdown-Start, Pause mit Zeit, Spulen, Titel-Links nur von HBO Max/Netflix/Prime/YouTube, Chat-Bereinigung, Mitteilungen nur an Abwesende, abgelaufene Push-Abos, Push nur an bekannte Push-Dienste, feste Push-Schlüssel, Wiederherstellen nach Server-Neustart und Rate-Limits.

**Extension (statische Prüfung):**

```powershell
node tools/check-extension.mjs
```

**End-to-End (echte Browser mit geladener Extension):**

```powershell
cd e2e
npm install
npm test
```

`npm test` führt alle drei Tests aus, einzeln: `npm run party`, `npm run stream` bzw. `npm run sync`.

- **Party (`run.mjs`, 17 Schritte):** startet das Backend und eine lokale Fake-Netflix-Seite (`www.netflix.com` wird per `--host-resolver-rules` auf `127.0.0.1` umgeleitet, kein Account nötig) und prüft Raum erstellen/beitreten, Play/Pause/Seek in beide Richtungen, Echo-Freiheit, Drift-Korrektur per Heartbeat, Chat per Enter, Tastatur-Isolation, Typing, Reactions, Emoji-Picker, Reload-Persistenz, automatischer Folgenwechsel und Host-Übergabe.
- **Handy-Stream (`stream.mjs`, 26 Schritte, inkl. Vollbild, Fernbedienung und Steuerung auf YouTube/HBO Max):** PC mit Extension plus zwei emulierte Handys (Hoch- und Querformat, Touch). Die Tab-Aufnahme selbst braucht einen echten Klick und wird durch ein bewegtes 1440p-Testbild mit Sinuston ersetzt; alles danach ist der echte Code. Geprüft: Handy öffnet den kurzen Link (Startseite) vor dem Start und steigt automatisch ein, Beitritt per Link, Bild **und** Ton im selben Stream, 1440p-Empfang, Latenz, Verbindungsweg, 720p nur für ein Handy, Play/Pause/Doppeltipp-Spulen steuern das Video am PC, Chat mit Ungelesen-Zähler bei ausgeblendetem Chat, Steuer-Sperre, Schwarzbild-Hinweis, Popup mit QR-Code, Abmelden, Stream-Ende mit wartendem Handy, gespeicherter Link + Chat, „Dein fester Link“ im Popup und Neustart mit gleichem Code und Chat-Verlauf.
- **Sync-Raum (`sync.mjs`, 15 Schritte, ohne Extension):** emuliertes iPhone und Android-Handy. Raum erstellen, Beitritt über den Einladungslink, App wählen, Film-Link, Countdown 3-2-1-Los! auf beiden mit gleicher Uhr, Kino-Modus (geht beim Start an, passt ohne Scrollen auf einen Bildschirm, quer mit Film links), Pause-Hinweis mit Zeit beim anderen, Chat in beide Richtungen, Zeit eintippen über die Uhr und ±10 s, Neu laden ohne Tippen zurück in den Raum, Weiterschauen ab der Pause und keine Konsolenfehler.

- Standard-Browser ist **Microsoft Edge** (`BROWSER_CHANNEL=msedge`). Google Chrome ab Version 137 ignoriert `--load-extension`; nutze dann Edge, Chromium oder „Chrome for Testing“ über `BROWSER_PATH`.
- Sichtbar ausführen: `$env:HEADED = "1"; npm test`
- Screenshots speichern: `$env:SCREENSHOTS = "shots"; npm test`

Alles auf einmal aus dem Hauptverzeichnis: `npm test` (Server-Tests + Extension-Check).

> Echte Netflix-/Prime-Seiten können nicht automatisiert getestet werden (Login, DRM). Teste dort manuell mit zwei Browser-Profilen oder zwei Rechnern.

---

## 7. Wie die Synchronisation funktioniert

```
        Browser A                           Server (/server)                     Browser B
┌──────────────────────────┐        ┌────────────────────────┐        ┌──────────────────────────┐
│ <video> ⇄ content.js     │        │ Express + helmet + cors│        │     content.js ⇄ <video> │
│ page-script.js (Netflix) │        │ Socket.io              │        │ page-script.js (Netflix) │
│           ⇅ Port         │        │ Room-State (Map)       │        │         ⇅ Port           │
│ background.js ───────────┼─ WS ──►│ Rate-Limits, Cleanup   │◄─ WS ──┼─────────── background.js │
└──────────────────────────┘        └────────────────────────┘        └──────────────────────────┘
```

- **Verbindung im Service Worker:** Die Socket.io-Verbindung liegt in `background.js` (nicht in der Webseite). Dadurch greifen weder Netflix' Content Security Policy noch Mixed-Content- oder Local-Network-Sperren. WebSocket-Pings halten den MV3-Service-Worker wach; stirbt er trotzdem, stellt er beim Aufwachen die Verbindung wieder her und tritt mit derselben `clientId` erneut bei (45 s Kulanz auf dem Server).
- **Uhrenabgleich:** Beim Verbinden misst der Service Worker 5× die Round-Trip-Time und berechnet den Versatz zur Serveruhr (minimale RTT gewinnt, Neuabgleich jede Minute). Alle Zeitstempel werden umgerechnet – Drift-Berechnungen stimmen auch, wenn die PC-Uhren abweichen.
- **Befehle:** Lokale `play`/`pause`/`seeked`-Events werden 350 ms gebündelt (Netflix feuert beim Spulen Kaskaden) und nur gesendet, wenn sich der Zustand **wirklich** vom Raum-Zustand unterscheidet.
- **Echo-Schutz:** Eingehende Befehle setzen das strikte `isRemoteAction`-Flag; jeder weitere Remote-Befehl verlängert das Fenster (Timeout-Reset). Zusätzlich verhindert der Zustandsvergleich, dass ein ausgeführter Remote-Befehl zurückgesendet wird.
- **Heartbeat & Drift:** Der Host sendet alle 5 s seine Position. Gäste vergleichen mit der hochgerechneten Raum-Position und korrigieren ab **1,5 s** Abweichung (danach 3,5 s Cooldown gegen Ping-Pong). Der Server ignoriert Heartbeats, die sich mit einem frischen Play/Pause/Seek kreuzen oder einen anderen Wiedergabezustand melden.
- **Buffering:** Lädt jemand länger als 0,9 s nach, friert der Server den Raum-Takt auf dessen Position ein, alle pausieren („Warte auf Bob …“) und starten gemeinsam neu. Nach spätestens 15 s wird nicht mehr gewartet.
- **Netflix-Seeking:** Ein direktes `video.currentTime = x` wird von Netflix häufig überschrieben oder führt zu Fehler **M7375**. Deshalb seekt die Extension auf Netflix standardmäßig über die interne Player-API (`page-script.js`) und prüft das Ergebnis; greift es nicht, folgt automatisch der HTML5-Fallback. Die Reihenfolge lässt sich in `content.js` über `CONFIG.NETFLIX_SEEK_STRATEGY` (`'api-first'` / `'html5-first'`) umstellen.
- **Offline-Aktionen:** Pausierst du während eines Verbindungsabbruchs, wird die letzte Aktion nach dem Reconnect nachgereicht (max. 30 s alt).

**Server-Events:** `create-room`, `join-room`, `leave-room`, `sync-event`, `heartbeat`, `buffer-state`, `video-changed`, `chat-message`, `send-reaction`, `typing`, `update-nickname`, `time-sync`.

---

## 8. Konfiguration (Umgebungsvariablen)

| Variable | Standard | Bedeutung |
| --- | --- | --- |
| `PORT` | `3000` | Port (Render/Railway setzen ihn automatisch) |
| `CORS_ORIGINS` | `*` | Erlaubte Origins, kommagetrennt; `chrome-extension://*` empfohlen |
| `MAX_USERS_PER_ROOM` | `8` | Maximale Teilnehmer pro Raum |
| `MAX_ROOMS` | `5000` | Maximale gleichzeitige Räume |
| `EMPTY_ROOM_TTL_MS` | `600000` | Wie lange ein leerer Raum erhalten bleibt (10 min) |
| `RECONNECT_GRACE_MS` | `45000` | Wie lange ein getrennter Nutzer seinen Platz behält |
| `MAX_BUFFERING_MS` | `15000` | Maximale Wartezeit auf einen buffernden Nutzer |
| `SYNC_GUARD_MS` | `2000` | Heartbeats so lange nach Play/Pause/Seek ignorieren |
| `LOG_LEVEL` | `info` | `silent`, `error`, `warn`, `info`, `debug` |
| `MAX_VIEWERS` | `4` | Handy-Stream: maximale Handys pro Stream |
| `MAX_STREAMS` | `500` | Handy-Stream: maximale gleichzeitige Streams |
| `HOST_GRACE_MS` | `120000` | Wie lange ein Stream auf den PC wartet, wenn dessen Verbindung abreißt |
| `PUBLIC_URL` | – | Öffentliche Adresse des Servers (nur Anzeige im Popup) |
| `STUN_URLS` | Google + Cloudflare | STUN-Server, kommagetrennt |
| `TURN_URLS` | – | TURN-Relay(s), kommagetrennt, z. B. `turn:turn.example.com:3478?transport=udp` |
| `TURN_USERNAME` / `TURN_CREDENTIAL` | – | Feste TURN-Zugangsdaten |
| `TURN_SECRET` | – | Alternativ: coturn `use-auth-secret` → kurzlebige Zugangsdaten pro Verbindung |
| `TURN_TTL_SECONDS` | `21600` | Gültigkeit dieser Zugangsdaten (6 h) |
| `CF_TURN_KEY_ID` / `CF_TURN_API_TOKEN` | – | Cloudflare TURN: Turn Token ID und API Token ([4.3](#43-handys-in-verschiedenen-netzwerken-anderes-wlan-mobilfunk)). Lässt sich mit `TURN_*` kombinieren. |
| `HOME_CODE` | – | Stream-Code, den die Startseite (kurzer Link) zeigt. Leer = erster PC mit festem Link seit Serverstart. |
| `STREAM_SECRET` | eingebauter Wert | Geheimnis, aus dem die festen Stream-Links (und die Push-Schlüssel des Sync-Raums) berechnet werden. Einmal setzen, nie ändern (Render-Blueprint erzeugt es automatisch). |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | aus `STREAM_SECRET` | Sync-Raum: eigene Web-Push-Schlüssel (optional) |
| `VAPID_SUBJECT` | `PUBLIC_URL` bzw. GitHub-Repo | Sync-Raum: Absender-Adresse für Web-Push (`https:` oder `mailto:`) |

Raum-Codes bestehen aus 6 Zeichen (Großbuchstaben und Ziffern, ohne die verwechselbaren `0/O` und `1/I`) und werden mit `nanoid` (`customAlphabet`) kollisionsfrei erzeugt.

---

## 9. Fehlerbehebung

| Problem | Lösung |
| --- | --- |
| „Server nicht erreichbar“ | URL prüfen (bei Render/Railway **https://**), `/health` im Browser öffnen. Bei Render Free bis zu ~1 Minute Aufwachzeit abwarten. |
| Sidebar erscheint nicht | Netflix-/Prime-Tab neu laden. Im Popup prüfen, ob die Party in diesem Tab läuft („Party in diesem Tab fortsetzen“). |
| Partner springt nicht mit | Beide müssen denselben Titel geöffnet haben – sonst erscheint ein „Anderes Video“-Banner. Status-Zeile in der Sidebar prüfen („Synchron · Abweichung …“). |
| Netflix-Fehler M7375 | Tritt auf, wenn Netflix direktes Seeking ablehnt. Die Extension nutzt bereits die Player-API; Seite neu laden. |
| „Automatische Wiedergabe blockiert“ | Einmal auf „Weiterschauen“ im Banner klicken. |
| Kein Ton bei Nachrichten | Glocke in der Sidebar prüfen; Chrome erlaubt Töne erst nach einer ersten Interaktion mit der Seite. |
| Prime Video: falsche Folge | Prime ändert die URL beim Episodenwechsel nicht immer. Beide sollten dieselbe Folge starten; Play/Pause/Zeit werden dann synchronisiert. |
| Raum „existiert nicht mehr“ | Server wurde neu gestartet (Räume liegen im RAM) oder der Raum war länger als 10 min leer. Neuen Raum erstellen. |
| Handy öffnet den Link nicht | Gleiches WLAN? Windows-Firewall für Port 3000 im **privaten** Netz erlauben ([4.1](#41-zu-hause-im-wlan-server-läuft-auf-dem-pc)). Im Popup unter „Netzwerk-Adresse“ die IP des WLAN-/LAN-Adapters wählen (nicht VPN/WSL). Manche Router trennen Gäste-WLAN-Geräte voneinander. |
| Handy hängt bei „Verbinde …“ / „Stream startet …“ | Im WLAN meist die Firewall (WebRTC nutzt UDP). In fremden Netzen/Mobilfunk: TURN-Relay einrichten ([4.3](#43-handys-in-verschiedenen-netzwerken-anderes-wlan-mobilfunk)) und unter `/api/info` prüfen, ob `"turn":true` erscheint. |
| Handy zeigt „Noch nicht live“ | Normal, solange der PC nicht streamt – die Seite offen lassen, sie startet automatisch. Stimmt die Server-URL im Popup mit der im Link überein? |
| „Dieser Link ist belegt“ | Ein anderer PC nutzt gerade denselben Code (extrem selten) → im Popup „Neuen Link erzeugen“. |
| Fester Link ändert sich nach Server-Neustart | `STREAM_SECRET` auf dem Server setzen und nicht mehr ändern ([4.4](#44-fester-link--alles-bleibt-gemerkt)). |
| Handy zeigt schwarzes Bild | Kopierschutz des Anbieters blockiert die Aufnahme – siehe [4.5](#45-grenzen--bitte-lesen). |
| Am PC kein Ton mehr | Die Tab-Aufnahme schaltet den Tab stumm → im Popup „Ton auch am PC“ einschalten. |
| Handy ohne Ton | Einmal auf „Tippen für Ton“ bzw. aufs Bild tippen – Handy-Browser starten Videos sonst stumm. |
| Ruckeln | Im Handy-Menü (Regler-Symbol) 1080p oder 720p wählen; die Statistik dort zeigt Datenrate und Verbindungsweg. |

Logs: Service Worker in `chrome://extensions` → „Service Worker“ → Konsole. Content-Script: DevTools des Netflix-Tabs (Filter `WatchParty`). Server: `LOG_LEVEL=debug`.
