/**
 * End-to-End-Test der kompletten Kette:
 *   Fake-Streaming-Seite  <->  content.js  <->  background.js (Socket.io)  <->  server.js
 *
 * - Startet das echte Backend und eine lokale Fake-"Netflix"-Seite (www.netflix.com
 *   wird per --host-resolver-rules auf 127.0.0.1 umgebogen, daher greift das echte
 *   Content-Script der Extension – ohne Netflix-Account, ohne DRM).
 * - Startet ZWEI unabhängige Browser (Edge/Chrome/Chromium) mit geladener Extension.
 * - Prüft Raum erstellen/beitreten, Play/Pause/Seek-Sync, Drift-Korrektur per
 *   Heartbeat, Chat, Typing, Reactions, Reload-Persistenz und Folgenwechsel.
 *
 * Aufruf:  cd e2e && npm install && npm test
 * Browser: BROWSER_PATH=<pfad> oder BROWSER_CHANNEL=msedge|chrome (Standard: msedge)
 * Sichtbar: HEADED=1 npm test
 */
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { startServer } from '../server/server.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_PATH = path.resolve(here, '../extension');
const HEADED = process.env.HEADED === '1';
// SCREENSHOTS=<ordner> speichert UI-Screenshots (Sidebar, Emoji-Picker, Popup).
const SCREENSHOT_DIR = process.env.SCREENSHOTS ? path.resolve(process.env.SCREENSHOTS) : null;

/* ------------------------------------------------------------------ */
/* Fake-Streaming-Seite                                                */
/* ------------------------------------------------------------------ */

const SAMPLE_RATE = 8000;
const DURATION_SECONDS = 600;

function createWav() {
  const dataSize = SAMPLE_RATE * DURATION_SECONDS;
  const buffer = Buffer.alloc(44 + dataSize, 128); // 8-bit PCM Stille
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(1, 22); // mono
  buffer.writeUInt32LE(SAMPLE_RATE, 24);
  buffer.writeUInt32LE(SAMPLE_RATE, 28);
  buffer.writeUInt16LE(1, 32);
  buffer.writeUInt16LE(8, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);
  return buffer;
}

const WAV = createWav();

const PAGE = (id) => `<!doctype html>
<html lang="de"><head><meta charset="utf-8"><title>Fake Netflix ${id}</title>
<style>body{margin:0;background:#141414;color:#eee;font:14px sans-serif}video{width:960px;height:540px;background:#000;display:block}</style>
</head><body>
<div class="watch-video"><video id="player" src="/media/${id}.wav" preload="auto"></video></div>
<button id="next" type="button">Nächste Folge</button>
<script>
  document.getElementById('next').addEventListener('click', () => {
    history.pushState({}, '', '/watch/1002');
    const v = document.getElementById('player');
    v.src = '/media/1002.wav';
    v.play();
  });
</script>
</body></html>`;

function startMediaServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const watch = url.pathname.match(/^\/watch\/(\d+)$/);
    if (watch) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(PAGE(watch[1]));
      return;
    }
    if (/^\/media\/\d+\.wav$/.test(url.pathname)) {
      const range = req.headers.range && req.headers.range.match(/bytes=(\d*)-(\d*)/);
      if (range) {
        const start = range[1] ? Number(range[1]) : 0;
        const end = range[2] ? Math.min(Number(range[2]), WAV.length - 1) : WAV.length - 1;
        res.writeHead(206, {
          'Content-Type': 'audio/wav',
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${start}-${end}/${WAV.length}`,
          'Content-Length': end - start + 1,
        });
        res.end(WAV.subarray(start, end + 1));
      } else {
        res.writeHead(200, { 'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes', 'Content-Length': WAV.length });
        res.end(WAV);
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

/* ------------------------------------------------------------------ */
/* Helfer                                                              */
/* ------------------------------------------------------------------ */

let passed = 0;
const failures = [];

async function step(name, fn) {
  const started = Date.now();
  try {
    await fn();
    passed += 1;
    console.log(`  ✔ ${name} (${Date.now() - started} ms)`);
  } catch (error) {
    failures.push({ name, error });
    console.log(`  ✖ ${name}\n      ${error.message.split('\n').join('\n      ')}`);
  }
}

async function eventually(check, { timeout = 8000, interval = 150, message = 'Bedingung nicht erfüllt' } = {}) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeout) {
    try {
      last = await check();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error(`${message} (letzter Wert: ${last instanceof Error ? last.message : JSON.stringify(last)})`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const videoState = (page) =>
  page.evaluate(() => {
    const video = document.querySelector('video');
    return { paused: video.paused, time: video.currentTime, readyState: video.readyState, path: location.pathname };
  });

const uiMode = (page) =>
  page.evaluate(() => {
    const host = document.getElementById('watchparty-root');
    return host && host.shadowRoot ? host.shadowRoot.querySelector('.wp-root').dataset.mode : null;
  });

async function launchBrowser(name) {
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), `watchparty-e2e-${name}-`));
  const options = {
    headless: !HEADED,
    args: [
      `--disable-extensions-except=${EXTENSION_PATH}`,
      `--load-extension=${EXTENSION_PATH}`,
      '--host-resolver-rules=MAP www.netflix.com 127.0.0.1',
      '--autoplay-policy=no-user-gesture-required',
      '--no-first-run',
      '--no-default-browser-check',
    ],
    viewport: { width: 1400, height: 820 },
  };
  if (process.env.BROWSER_PATH) options.executablePath = process.env.BROWSER_PATH;
  else options.channel = process.env.BROWSER_CHANNEL || 'msedge';

  const context = await chromium.launchPersistentContext(userDataDir, options);
  let worker = context.serviceWorkers()[0];
  if (!worker) worker = await context.waitForEvent('serviceworker', { timeout: 15000 });
  const page = context.pages()[0] || (await context.newPage());
  const errors = [];
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const source = (msg.location() && msg.location().url) || '';
    if (/favicon\.ico/i.test(source) || /favicon/i.test(msg.text())) return; // Fake-Seite hat kein Favicon
    errors.push(`${msg.text()}${source ? ` [${source}]` : ''}`);
  });
  page.on('pageerror', (error) => errors.push(error.message));
  return { name, context, worker, page, errors, userDataDir };
}

async function partyTabId(browser) {
  return browser.worker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ url: '*://www.netflix.com/*' });
    return tab ? tab.id : null;
  });
}

/* ------------------------------------------------------------------ */
/* Ablauf                                                              */
/* ------------------------------------------------------------------ */

const backend = await startServer({ port: 0, host: '127.0.0.1', logLevel: 'warn', syncGuardMs: 1500 });
const media = await startMediaServer();
const mediaPort = media.address().port;
const serverUrl = `http://127.0.0.1:${backend.port}`;
const watchUrl = (id) => `http://www.netflix.com:${mediaPort}/watch/${id}`;

console.log(`Backend: ${serverUrl}  |  Fake-Netflix: ${watchUrl(1001)}`);

const alice = await launchBrowser('alice');
const bob = await launchBrowser('bob');
let roomCode = null;

try {
  console.log('\nWatch-Party E2E');

  await step('Extension lädt (Service Worker aktiv, Content-Script injiziert)', async () => {
    await alice.page.goto(watchUrl(1001));
    await bob.page.goto(watchUrl(1001));
    for (const browser of [alice, bob]) {
      await browser.page.waitForFunction(() => document.querySelector('video')?.readyState >= 1);
      const alive = await browser.worker.evaluate(() => typeof io === 'function' && typeof createRoom === 'function');
      if (!alive) throw new Error(`Service Worker von ${browser.name} hat socket.io nicht geladen`);
    }
  });

  await step('Alice erstellt einen Raum, UI erscheint im Shadow DOM', async () => {
    const tabId = await partyTabId(alice);
    const result = await alice.worker.evaluate(
      ({ url, tab }) => createRoom({ nickname: 'Alice', serverUrl: url, tabId: tab }),
      { url: serverUrl, tab: tabId },
    );
    roomCode = result.room.roomCode;
    if (!/^[A-Z2-9]{6}$/.test(roomCode)) throw new Error(`Ungültiger Code ${roomCode}`);
    await eventually(async () => (await uiMode(alice.page)) === 'party', { message: 'Sidebar nicht sichtbar' });
  });

  await step('Bob tritt mit dem Code bei', async () => {
    const tabId = await partyTabId(bob);
    await bob.worker.evaluate(
      ({ url, tab, code }) => joinRoom({ roomCode: code, nickname: 'Bob', serverUrl: url, tabId: tab }),
      { url: serverUrl, tab: tabId, code: roomCode },
    );
    await eventually(async () => (await uiMode(bob.page)) === 'party', { message: 'Sidebar bei Bob nicht sichtbar' });
    await eventually(
      () => alice.page.locator('#watchparty-root .wp-user', { hasText: 'Bob' }).count(),
      { message: 'Bob erscheint nicht in Alices Nutzerliste' },
    );
    await sleep(2000); // Initial-Sync + Settle-Phase abwarten
  });

  await step('Play bei Alice startet Bob', async () => {
    await alice.page.evaluate(() => document.querySelector('video').play());
    await eventually(async () => !(await videoState(bob.page)).paused, { message: 'Bob spielt nicht' });
    await sleep(1500);
    const [a, b] = [await videoState(alice.page), await videoState(bob.page)];
    if (Math.abs(a.time - b.time) > 1.5) throw new Error(`Abweichung ${Math.abs(a.time - b.time).toFixed(2)} s`);
  });

  await step('Pause bei Bob pausiert Alice (beide Richtungen)', async () => {
    await sleep(1500);
    await bob.page.evaluate(() => document.querySelector('video').pause());
    await eventually(async () => (await videoState(alice.page)).paused, { message: 'Alice läuft weiter' });
  });

  await step('Seek bei Alice auf 2:00 springt Bob mit', async () => {
    await sleep(1500);
    await alice.page.evaluate(() => {
      document.querySelector('video').currentTime = 120;
    });
    await eventually(async () => Math.abs((await videoState(bob.page)).time - 120) < 1, { message: 'Bob nicht bei 120 s' });
    const a = await videoState(alice.page);
    if (!a.paused) throw new Error('Alice spielt nach Seek, obwohl pausiert war');
  });

  await step('Kein Echo: Zustand bleibt nach dem Seek stabil', async () => {
    await sleep(3000);
    const [a, b] = [await videoState(alice.page), await videoState(bob.page)];
    if (!a.paused || !b.paused) throw new Error('Echo hat Wiedergabe ausgelöst');
    if (Math.abs(a.time - 120) > 1 || Math.abs(b.time - 120) > 1) throw new Error(`Zeit verschoben: ${a.time} / ${b.time}`);
  });

  await step('Drift-Korrektur: Bob läuft 3 s vor und wird per Heartbeat zurückgeholt', async () => {
    await alice.page.evaluate(() => document.querySelector('video').play());
    await eventually(async () => !(await videoState(bob.page)).paused, { message: 'Bob spielt nicht' });
    await sleep(2000);
    await bob.page.evaluate(async () => {
      const video = document.querySelector('video');
      video.playbackRate = 2;
      await new Promise((resolve) => setTimeout(resolve, 3200));
      video.playbackRate = 1;
    });
    const drifted = Math.abs((await videoState(bob.page)).time - (await videoState(alice.page)).time);
    if (drifted < 1.5) throw new Error(`Drift-Aufbau fehlgeschlagen (${drifted.toFixed(2)} s)`);
    await eventually(
      async () => {
        const [a, b] = [await videoState(alice.page), await videoState(bob.page)];
        return Math.abs(a.time - b.time) < 1.0;
      },
      { timeout: 12000, message: 'Drift wurde nicht korrigiert' },
    );
  });

  await step('Chat: Nachricht per Enter senden, beim anderen sichtbar', async () => {
    const input = alice.page.locator('#watchparty-root .wp-input');
    await input.fill('Hallo Bob! 🍿');
    await input.press('Enter');
    await eventually(
      () => bob.page.locator('#watchparty-root .wp-bubble', { hasText: 'Hallo Bob! 🍿' }).count(),
      { message: 'Nachricht kam nicht an' },
    );
    const remaining = await input.inputValue();
    if (remaining !== '') throw new Error('Eingabefeld wurde nicht geleert');
  });

  await step('Leertaste im Chat pausiert das Video NICHT (Tastatur-Isolation)', async () => {
    let pageSawKey = false;
    await alice.page.exposeFunction('__keyLeak', () => {
      pageSawKey = true;
    });
    await alice.page.evaluate(() => {
      document.addEventListener('keydown', () => window.__keyLeak(), true);
    });
    const input = alice.page.locator('#watchparty-root .wp-input');
    await input.click();
    await input.press('Space');
    await sleep(300);
    if (pageSawKey) throw new Error('Tastendruck ist zur Seite durchgesickert');
    if ((await input.inputValue()) !== ' ') throw new Error('Leerzeichen wurde nicht eingegeben');
    await input.fill('');
  });

  await step('"Schreibt gerade …"-Anzeige', async () => {
    await bob.page.locator('#watchparty-root .wp-input').pressSequentially('tipp', { delay: 40 });
    await eventually(
      async () => {
        const typing = alice.page.locator('#watchparty-root .wp-typing');
        return (await typing.isVisible()) && (await typing.textContent()).includes('Bob');
      },
      { message: 'Typing-Indikator fehlt' },
    );
    await bob.page.locator('#watchparty-root .wp-input').fill('');
  });

  await step('Floating Reaction erscheint beim anderen', async () => {
    await alice.page.locator('#watchparty-root .wp-reaction-btn').first().click();
    await eventually(() => bob.page.locator('#watchparty-root .wp-float').count(), { message: 'Keine Reaction bei Bob' });
    if (SCREENSHOT_DIR) {
      await bob.page.locator('#watchparty-root .wp-input').pressSequentially('tipp', { delay: 20 });
      await sleep(600);
      await alice.page.screenshot({ path: path.join(SCREENSHOT_DIR, 'sidebar-alice.png') });
      await bob.page.locator('#watchparty-root .wp-input').fill('');
    }
  });

  await step('Emoji-Picker fügt Emoji ein', async () => {
    await alice.page.locator('#watchparty-root .wp-emoji-toggle').click();
    if (SCREENSHOT_DIR) {
      await sleep(300);
      await alice.page.screenshot({ path: path.join(SCREENSHOT_DIR, 'emoji-picker.png') });
    }
    await alice.page.locator('#watchparty-root .wp-emoji').first().click();
    const value = await alice.page.locator('#watchparty-root .wp-input').inputValue();
    if (!value) throw new Error('Kein Emoji eingefügt');
    await alice.page.locator('#watchparty-root .wp-input').fill('');
    await alice.page.keyboard.press('Escape');
  });

  await step('Reload bei Bob: Raum bleibt erhalten und synchronisiert neu', async () => {
    await bob.page.reload();
    await eventually(async () => (await uiMode(bob.page)) === 'party', { timeout: 10000, message: 'Party nach Reload weg' });
    await eventually(
      async () => {
        const [a, b] = [await videoState(alice.page), await videoState(bob.page)];
        return !b.paused && Math.abs(a.time - b.time) < 1.5;
      },
      { timeout: 12000, message: 'Bob nach Reload nicht synchron' },
    );
    await eventually(
      () => bob.page.locator('#watchparty-root .wp-bubble', { hasText: 'Hallo Bob!' }).count(),
      { message: 'Chat-Verlauf nach Reload fehlt' },
    );
  });

  await step('Folgenwechsel (SPA) bei Alice: Bob folgt automatisch', async () => {
    await sleep(1500);
    await alice.page.click('#next');
    await eventually(async () => (await videoState(bob.page)).path === '/watch/1002', {
      timeout: 20000,
      message: 'Bob ist nicht zur neuen Folge gewechselt',
    });
    await eventually(
      async () => {
        const [a, b] = [await videoState(alice.page), await videoState(bob.page)];
        return b.readyState >= 1 && !b.paused && Math.abs(a.time - b.time) < 1.5;
      },
      { timeout: 15000, message: 'Neue Folge nicht synchron' },
    );
  });

  await step('Alice verlässt die Party: Bob wird Host', async () => {
    await alice.worker.evaluate(() => leaveRoom({ notifyServer: true }));
    await eventually(async () => (await uiMode(alice.page)) !== 'party', { message: 'Alices UI nicht entfernt' });
    await eventually(
      () => bob.page.locator('#watchparty-root .wp-system', { hasText: 'Bob ist jetzt Host' }).count(),
      { message: 'Host-Wechsel nicht angezeigt' },
    );
  });

  if (SCREENSHOT_DIR) {
    const extensionId = new URL(bob.worker.url()).host;
    const popup = await bob.context.newPage();
    await popup.setViewportSize({ width: 360, height: 640 });
    await popup.goto(`chrome-extension://${extensionId}/popup.html`);
    await sleep(800);
    await popup.screenshot({ path: path.join(SCREENSHOT_DIR, 'popup-room.png'), fullPage: true });
    await popup.close();

    const lobby = await alice.context.newPage();
    await lobby.setViewportSize({ width: 360, height: 600 });
    await lobby.goto(`chrome-extension://${new URL(alice.worker.url()).host}/popup.html`);
    await sleep(800);
    await lobby.screenshot({ path: path.join(SCREENSHOT_DIR, 'popup-lobby.png'), fullPage: true });
    await lobby.close();

    await bob.page.locator('#watchparty-root .wp-collapse').click();
    await sleep(500);
    await bob.page.screenshot({ path: path.join(SCREENSHOT_DIR, 'sidebar-collapsed.png') });
  }

  await step('Keine JavaScript-Fehler in den Seiten', async () => {
    const all = [...alice.errors.map((e) => `Alice: ${e}`), ...bob.errors.map((e) => `Bob: ${e}`)];
    if (all.length) throw new Error(all.join('\n'));
  });

  if (HEADED) await sleep(1500);
} finally {
  await Promise.allSettled([alice.context.close(), bob.context.close()]);
  await backend.close();
  await new Promise((resolve) => media.close(resolve));
  await Promise.allSettled([alice, bob].map((b) => rm(b.userDataDir, { recursive: true, force: true })));
}

console.log(`\n${passed} bestanden, ${failures.length} fehlgeschlagen`);
process.exit(failures.length ? 1 : 0);
