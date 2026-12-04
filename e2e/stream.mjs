/**
 * End-to-End-Test des Handy-Streams:
 *   PC (Extension: offscreen.js als Stream-Host)  --WebRTC-->  2 Handys (Zuschauer-Seite /w/CODE)
 *   Handys --Socket.io--> Server --> offscreen.js --> background.js --> content.js --> <video> auf dem PC
 *
 * - Die Tab-Aufnahme (tabCapture) braucht einen echten Klick im Popup und lässt sich
 *   nicht automatisieren. Der Test öffnet offscreen.html deshalb als normalen Tab und
 *   startet den Host mit einem künstlichen Stream (animiertes Canvas + Sinuston).
 *   Alles danach (Signalisierung, WebRTC, Steuerung, Chat, Qualität) ist der echte Code.
 * - Handy 1 im Hochformat, Handy 2 im Querformat (Touch-Emulation).
 *
 * Aufruf:  cd e2e && npm run stream
 * Browser: BROWSER_PATH=<pfad> oder BROWSER_CHANNEL=msedge|chrome (Standard: msedge)
 * Screenshots: SCREENSHOTS=<ordner>
 */
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, devices } from 'playwright-core';
import { startServer } from '../server/server.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_PATH = path.resolve(here, '../extension');
const HEADED = process.env.HEADED === '1';
const SCREENSHOT_DIR = process.env.SCREENSHOTS ? path.resolve(process.env.SCREENSHOTS) : null;

/* ------------------------------------------------------------------ */
/* Fake-Streaming-Seite (nur der steuerbare <video>-Player des PCs)    */
/* ------------------------------------------------------------------ */

const SAMPLE_RATE = 8000;
const DURATION_SECONDS = 600;

function createWav() {
  const dataSize = SAMPLE_RATE * DURATION_SECONDS;
  const buffer = Buffer.alloc(44 + dataSize, 128);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(SAMPLE_RATE, 24);
  buffer.writeUInt32LE(SAMPLE_RATE, 28);
  buffer.writeUInt16LE(1, 32);
  buffer.writeUInt16LE(8, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);
  return buffer;
}

const WAV = createWav();
const PAGE = `<!doctype html>
<html lang="de"><head><meta charset="utf-8"><title>Fake Netflix</title>
<style>body{margin:0;background:#141414}video{width:960px;height:540px;background:#000}</style></head>
<body><div class="watch-video"><video id="player" src="/media/1.wav" preload="auto"></video></div>
<button id="pick" style="position:absolute;left:1000px;top:80px;width:220px;height:60px">Film A</button>
<button id="buy" style="position:absolute;left:1000px;top:180px;width:220px;height:60px">Leihen 3,99 €</button>
<form id="sf" style="position:absolute;left:1000px;top:280px"><input id="q" type="search" name="q" style="width:220px;height:40px"></form>
<div style="height:3000px"></div>
<script>
window.__clicks = [];
document.addEventListener('click', (event) => window.__clicks.push(event.target.id || event.target.tagName));
document.getElementById('sf').addEventListener('submit', (event) => {
  event.preventDefault();
  window.__submitted = document.getElementById('q').value;
});
</script></body></html>`;
// Nachbauten der Player-Seiten von YouTube und HBO Max (gleiche Struktur, kein echter Dienst).
// Beide Domains gehen nur per HTTPS (HSTS) – der Test liefert Seite und Medium per
// Request-Interception aus (ein lokaler Server wäre für die Seite "Local Network Access").
const youtubePage = (media) => `<!doctype html>
<html lang="de"><head><meta charset="utf-8"><title>Testvideo - YouTube</title>
<style>body{margin:0;background:#0f0f0f}video{width:960px;height:540px;background:#000}</style></head>
<body><div id="movie_player" class="html5-video-player"><video class="html5-main-video" src="${media}" preload="auto"></video></div>
<ytd-watch-metadata><h1>Testvideo auf YouTube</h1></ytd-watch-metadata></body></html>`;
const youtubeHome = (media) => `<!doctype html>
<html lang="de"><head><meta charset="utf-8"><title>YouTube</title></head>
<body><ytd-video-preview><video src="${media}" style="width:480px;height:270px"></video></ytd-video-preview></body></html>`;
const hbomaxPage = (media) => `<!doctype html>
<html lang="de"><head><meta charset="utf-8"><title>Testfilm | HBO Max</title>
<style>body{margin:0;background:#000}video{width:960px;height:540px}</style></head>
<body><div data-testid="player-container"><video src="${media}" preload="auto"></video></div>
<span data-testid="player-ux-asset-title">Testfilm auf HBO Max</span></body></html>`;

function startMediaServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/watch/')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(PAGE);
      return;
    }
    if (url.pathname === '/media/1.wav') {
      const range = req.headers.range && req.headers.range.match(/bytes=(\d*)-(\d*)/);
      const start = range && range[1] ? Number(range[1]) : 0;
      const end = range && range[2] ? Math.min(Number(range[2]), WAV.length - 1) : WAV.length - 1;
      res.writeHead(range ? 206 : 200, {
        'Content-Type': 'audio/wav',
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
        ...(range ? { 'Content-Range': `bytes ${start}-${end}/${WAV.length}` } : {}),
      });
      res.end(WAV.subarray(start, end + 1));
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
const notes = [];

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

async function eventually(check, { timeout = 10000, interval = 200, message = 'Bedingung nicht erfüllt' } = {}) {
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
const shot = async (page, name, options = {}) => {
  if (SCREENSHOT_DIR) await page.screenshot({ path: path.join(SCREENSHOT_DIR, name), ...options });
};

function collectErrors(page, errors, label) {
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    const source = (msg.location() && msg.location().url) || '';
    // Externe Profilbilder (picsum) sind optional – offline fällt die Seite auf Initialen zurück.
    if (/favicon|picsum\.photos/i.test(`${text} ${source}`)) return;
    if (/ERR_(NAME_NOT_RESOLVED|INTERNET_DISCONNECTED|CONNECTION_)/.test(text) && !source.includes('127.0.0.1')) return;
    errors.push(`${label}: ${text}${source ? ` [${source}]` : ''}`);
  });
  page.on('pageerror', (error) => errors.push(`${label}: ${error.message}`));
}

const pcVideo = (page) =>
  page.evaluate(() => {
    const video = document.querySelector('video');
    return { paused: video.paused, time: video.currentTime };
  });

/* ------------------------------------------------------------------ */
/* Ablauf                                                              */
/* ------------------------------------------------------------------ */

const backend = await startServer({ port: 0, host: '127.0.0.1', logLevel: 'warn' });
const media = await startMediaServer();
const serverUrl = `http://127.0.0.1:${backend.port}`;
const watchUrl = `http://www.netflix.com:${media.address().port}/watch/4711`;
console.log(`Backend: ${serverUrl}  |  Fake-Netflix: ${watchUrl}`);

const browserOptions = {};
if (process.env.BROWSER_PATH) browserOptions.executablePath = process.env.BROWSER_PATH;
else browserOptions.channel = process.env.BROWSER_CHANNEL || 'msedge';

// PC mit Extension
const pcDataDir = await mkdtemp(path.join(os.tmpdir(), 'watchparty-stream-pc-'));
const pc = await chromium.launchPersistentContext(pcDataDir, {
  ...browserOptions,
  headless: !HEADED,
  args: [
    `--disable-extensions-except=${EXTENSION_PATH}`,
    `--load-extension=${EXTENSION_PATH}`,
    '--host-resolver-rules=MAP www.netflix.com 127.0.0.1',
    '--autoplay-policy=no-user-gesture-required',
    '--no-first-run',
    '--no-default-browser-check',
  ],
  viewport: { width: 1280, height: 760 },
});
// Handys (ohne Extension, Touch-Emulation)
const phones = await chromium.launch({
  ...browserOptions,
  headless: !HEADED,
  args: ['--autoplay-policy=no-user-gesture-required'],
});

const errors = [];
let worker = pc.serviceWorkers()[0];
if (!worker) worker = await pc.waitForEvent('serviceworker', { timeout: 15000 });
const extensionId = new URL(worker.url()).host;

const player = pc.pages()[0] || (await pc.newPage());
collectErrors(player, errors, 'PC-Player');
let host;
let tabId;
const viewers = {};

// Fester Link: Die Extension merkt sich einen geheimen Schlüssel, der Server leitet daraus
// immer denselben Code ab – auch nach PC- oder Server-Neustart.
const hostKey = randomBytes(24).toString('base64url');
const code = backend.streamHub.deriveCode(hostKey);
const phaseOf = (page) => page.evaluate(() => window.__wpViewer.phase());

async function openPhone(key, device, name, pathname = `/w/${code}`) {
  const { defaultBrowserType, ...options } = device;
  const context = await phones.newContext({ ...options, locale: 'de-DE' });
  const page = await context.newPage();
  collectErrors(page, errors, `Handy-${key}`);
  await page.goto(`${serverUrl}${pathname}`);
  await page.locator('#join-name').fill(name);
  await page.locator('#join-btn').tap();
  viewers[key] = { context, page, name };
  return page;
}

/** Startet den Host im offscreen-Dokument mit Testbild statt echter Tab-Aufnahme. */
function startHost(history) {
  return host.evaluate(
    async ({ url, tab, key, history }) => {
      if (!window.__makeTestStream) {
        // Testbild: 2560x1440, bewegt, mit Uhr – ersetzt die echte Tab-Aufnahme.
        const canvas = document.createElement('canvas');
        canvas.width = 2560;
        canvas.height = 1440;
        const ctx = canvas.getContext('2d');
        window.__testBlack = false;
        const draw = () => {
          const t = performance.now() / 1000;
          if (window.__testBlack) {
            ctx.fillStyle = '#000';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            return;
          }
          const gradient = ctx.createLinearGradient(0, 0, canvas.width, canvas.height);
          gradient.addColorStop(0, '#1d2b64');
          gradient.addColorStop(1, '#8f8aff');
          ctx.fillStyle = gradient;
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.fillStyle = 'rgba(255,255,255,.9)';
          ctx.beginPath();
          ctx.arc(1280 + Math.sin(t * 1.4) * 900, 720 + Math.cos(t * 1.1) * 380, 140, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = '#fff';
          ctx.font = 'bold 150px system-ui, sans-serif';
          ctx.textAlign = 'center';
          ctx.fillText('Testbild 1440p', 1280, 300);
          ctx.font = '96px ui-monospace, monospace';
          ctx.fillText(t.toFixed(2), 1280, 1250);
        };
        draw();
        setInterval(draw, 1000 / 30);
        window.__makeTestStream = async () => {
          const stream = canvas.captureStream(30);
          const audioContext = new AudioContext();
          const oscillator = audioContext.createOscillator();
          oscillator.frequency.value = 440;
          const destination = audioContext.createMediaStreamDestination();
          oscillator.connect(destination);
          oscillator.start();
          await audioContext.resume();
          stream.addTrack(destination.stream.getAudioTracks()[0]);
          return stream;
        };
      }
      return window.__wpStreamHost.start({
        mediaStream: await window.__makeTestStream(),
        tabId: tab,
        serverUrl: url,
        settings: { localAudio: false, quality: '1440', allowControl: true, hostName: 'Wohnzimmer-PC', avatar: 'wohnzimmer' },
        hostKey: key,
        history,
      });
    },
    { url: serverUrl, tab: tabId, key: hostKey, history },
  );
}

try {
  console.log('\nHandy-Stream E2E');

  await step('PC: Streaming-Seite lädt, Extension aktiv', async () => {
    await player.goto(watchUrl);
    await player.waitForFunction(() => document.querySelector('video')?.readyState >= 1);
  });

  await step('Handy 1 öffnet den kurzen Link (Startseite), bevor der PC streamt → wartet', async () => {
    const page = await openPhone('hoch', devices['Pixel 7'], 'Lena', '/');
    const title = await page.locator('#join-title').textContent();
    if (!/eingeladen/.test(title)) throw new Error(`Startseite zeigt: ${title}`);
    await eventually(async () => (await phaseOf(page)) === 'offline', { message: 'Handy wartet nicht' });
    const text = await page.locator('#status-text').textContent();
    if (!/Noch nicht live/.test(text)) throw new Error(`Wartetext: ${text}`);
    await shot(page, 'stream-phone-waiting.png');
  });

  await step('PC: Stream-Host startet (1440p-Testbild + Ton) mit festem Link', async () => {
    tabId = await worker.evaluate(async () => {
      const [tab] = await chrome.tabs.query({ url: '*://www.netflix.com/*' });
      return tab.id;
    });
    host = await pc.newPage();
    collectErrors(host, errors, 'PC-Host');
    await host.goto(`chrome-extension://${extensionId}/offscreen.html`);
    const state = await startHost([]);
    if (state.status !== 'live') throw new Error(`Status ${state.status}: ${state.error}`);
    if (state.code !== code) throw new Error(`Code ${state.code} statt fester Code ${code}`);
    if (state.fixedLink !== true) throw new Error('Link ist nicht als fest markiert');
    if (state.homeLink !== true) throw new Error('PC hat die Startseite (kurzer Link) nicht bekommen');
    if (!state.viewerUrl || !/^https?:\/\/[^/]+\/$/.test(state.viewerUrl)) throw new Error(`Kein kurzer Link: ${state.viewerUrl}`);
    notes.push(`Kurzer Zuschauer-Link: ${state.viewerUrl} (Code ${code})`);
    await eventually(async () => (await host.evaluate(() => window.__wpStreamHost.state().controllable)), {
      message: 'Content-Script meldet keinen Player-Status an den Host',
    });
  });

  await step('Wartendes Handy 1 ist automatisch live, ohne neu zu laden', async () => {
    await eventually(async () => (await phaseOf(viewers.hoch.page)) === 'live', {
      timeout: 20000,
      message: 'Handy 1 steigt nicht automatisch ein',
    });
  });

  await step('Badge "LIVE" am Extension-Icon', async () => {
    await eventually(async () => (await worker.evaluate(() => chrome.action.getBadgeText({}))) === 'LIVE', {
      message: 'Badge fehlt',
    });
  });

  await step('Handy 2 (Querformat) öffnet den Link und tritt bei', async () => {
    const page = await openPhone('quer', devices['Pixel 7 landscape'], 'Tom');
    await eventually(async () => (await phaseOf(page)) === 'live', {
      timeout: 20000,
      message: 'Tom kommt nicht in den Live-Zustand',
    });
  });

  await step('Bild und Ton kommen auf beiden Handys an (ein gemeinsamer Stream → lippensynchron)', async () => {
    for (const viewer of Object.values(viewers)) {
      const stats = await eventually(
        async () => {
          const value = await viewer.page.evaluate(() => window.__wpViewer.stats());
          return value && value.framesDecoded > 30 && value.audioBytes > 2000 ? value : null;
        },
        { timeout: 15000, message: `${viewer.name}: keine Bilder/kein Ton` },
      );
      const tracks = await viewer.page.evaluate(() => {
        const video = document.getElementById('video');
        const stream = video.srcObject;
        return {
          video: stream ? stream.getVideoTracks().length : 0,
          audio: stream ? stream.getAudioTracks().length : 0,
          muted: video.muted,
          playing: !video.paused && video.readyState >= 2,
          width: video.videoWidth,
        };
      });
      if (tracks.video !== 1 || tracks.audio !== 1) throw new Error(`${viewer.name}: Tracks ${JSON.stringify(tracks)}`);
      if (!tracks.playing) throw new Error(`${viewer.name}: Video spielt nicht`);
      if (tracks.muted) throw new Error(`${viewer.name}: Ton stumm`);
      viewer.stats = stats;
    }
  });

  await step('Qualität: 1440p kommt an, Codec und Latenz werden gemessen', async () => {
    const viewer = viewers.hoch;
    await eventually(
      async () => {
        const value = await viewer.page.evaluate(() => window.__wpViewer.stats());
        return value && value.height >= 1440 ? value : null;
      },
      { timeout: 25000, message: 'Auflösung erreicht keine 1440p' },
    );
    // Nach dem Hochschalten einpendeln lassen, dann über 4 s messen (Median).
    await sleep(3000);
    const samples = [];
    await viewer.page.evaluate(() => window.__wpViewer.stats());
    for (let index = 0; index < 8; index += 1) {
      await sleep(500);
      samples.push(await viewer.page.evaluate(() => window.__wpViewer.stats()));
    }
    const median = (values) => {
      const list = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
      return list.length ? list[Math.floor(list.length / 2)] : null;
    };
    const last = samples[samples.length - 1];
    const latency = median(samples.map((sample) => sample.latencyMs));
    const fps = median(samples.map((sample) => sample.fps));
    const bitrate = median(samples.map((sample) => sample.bitrate));
    const encoders = await host.evaluate(() => window.__wpStreamHost.encoderStats());
    notes.push(
      `Handy 1 empfängt: ${last.width}x${last.height} @ ${fps ?? '?'} fps, ${last.codec}, ` +
        `${bitrate ? (bitrate / 1e6).toFixed(1) : '?'} Mbit/s, Latenz ≈ ${latency ?? '?'} ms (Median), Weg: ${last.path}`,
    );
    for (const encoder of encoders) {
      notes.push(
        `PC-Encoder für ${encoder.viewer}: ${encoder.encoder} (Hardware: ${encoder.hardware}), ` +
          `${encoder.width}x${encoder.height} @ ${encoder.fps} fps, Ziel ${(encoder.targetBitrate / 1e6).toFixed(1)} Mbit/s, begrenzt durch: ${encoder.limitedBy}`,
      );
    }
    if (last.path !== 'Heimnetz · direkt') throw new Error(`Verbindungsweg falsch erkannt: ${last.path}`);
    // Grobe Schwelle: hier laufen drei Browser mit Software-Codecs auf einer Maschine,
    // die Messung schwankt deshalb stark. Sie fängt aber Sekunden-Puffer ab.
    if (latency !== null && latency > 800) throw new Error(`Latenz zu hoch: ${latency} ms`);
  });

  await step('Handy 2 wählt 720p → PC skaliert nur für dieses Handy herunter', async () => {
    const viewer = viewers.quer;
    await viewer.page.locator('#btn-settings').tap();
    await viewer.page.locator('#quality [data-quality="720"]').tap();
    await eventually(
      async () => {
        const value = await viewer.page.evaluate(() => window.__wpViewer.stats());
        return value && value.height > 0 && value.height <= 720 ? value : null;
      },
      { timeout: 20000, message: 'Handy 2 bekommt weiter volle Auflösung' },
    );
    await shot(viewer.page, 'stream-phone-settings.png');
    await viewer.page.locator('#sheet-settings button[data-close]').tap();
    await viewer.page.locator('#sheet-settings').waitFor({ state: 'hidden' });
    const other = await viewers.hoch.page.evaluate(() => window.__wpViewer.stats());
    if (other.height < 1440) throw new Error(`Handy 1 wurde mit heruntergestuft (${other.height}p)`);
  });

  await step('Handy 1 drückt Play → Film startet auf dem PC', async () => {
    const page = viewers.hoch.page;
    await eventually(async () => (await page.evaluate(() => window.__wpViewer.media()))?.controllable === true, {
      message: 'Steuerung am Handy nicht freigegeben',
    });
    await page.locator('#btn-play').tap();
    await eventually(async () => !(await pcVideo(player)).paused, { message: 'PC-Video startet nicht' });
    await eventually(async () => (await page.evaluate(() => window.__wpViewer.media())).paused === false, {
      message: 'Handy sieht den Play-Status nicht',
    });
    await eventually(async () => (await viewers.quer.page.evaluate(() => window.__wpViewer.media())).paused === false, {
      message: 'Handy 2 sieht den Play-Status nicht',
    });
  });

  await step('Handy 2 springt per Doppeltipp rechts +10 s', async () => {
    await sleep(1200);
    const before = (await pcVideo(player)).time;
    const page = viewers.quer.page;
    const box = await page.locator('#stage').boundingBox();
    const x = box.x + box.width * 0.85;
    const y = box.y + box.height * 0.5;
    await page.touchscreen.tap(x, y);
    await sleep(80);
    await page.touchscreen.tap(x, y);
    await eventually(async () => (await pcVideo(player)).time >= before + 9, {
      message: `PC hat nicht gespult (vorher ${before.toFixed(1)} s)`,
    });
  });

  await step('Handy 1 drückt Pause → PC pausiert, Zeiten stimmen überein', async () => {
    await sleep(800);
    const page = viewers.hoch.page;
    // Steuerleiste ist beim Abspielen ausgeblendet -> einmal tippen
    if (await page.locator('#app.controls-hidden').count()) {
      const box = await page.locator('#stage').boundingBox();
      await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
      await page.locator('#app:not(.controls-hidden)').waitFor();
    }
    await page.locator('#btn-play').tap();
    await eventually(async () => (await pcVideo(player)).paused, { message: 'PC läuft weiter' });
    await eventually(
      async () => {
        const pcTime = (await pcVideo(player)).time;
        const remote = await page.evaluate(() => window.__wpViewer.media());
        return remote.paused && Math.abs(remote.now - pcTime) < 1 ? true : { pcTime, remote: remote.now };
      },
      { message: 'Zeit am Handy weicht ab' },
    );
    await shot(page, 'stream-phone-portrait.png');
  });

  await step('Chat: Handy 1 schreibt, Handy 2 sieht Badge bei ausgeblendetem Chat, PC bekommt es mit', async () => {
    const writer = viewers.hoch.page;
    const reader = viewers.quer.page;
    // Querformat: Chat per Knopf ausblenden
    if (!(await reader.locator('#app.chat-hidden').count())) await reader.locator('#chat-toggle').tap();
    await reader.locator('#app.chat-hidden').waitFor();
    await writer.locator('#chat-input').fill('Popcorn ist fertig 🍿');
    await writer.locator('#chat-input').press('Enter');
    await eventually(() => reader.locator('#chat-badge:not([hidden])').count(), { message: 'Kein Ungelesen-Badge' });
    await eventually(
      async () => (await host.evaluate(() => window.__wpStreamHost.state().chat)).some((m) => m.text === 'Popcorn ist fertig 🍿'),
      { message: 'Nachricht kam am PC nicht an' },
    );
    await shot(reader, 'stream-phone-landscape-chat-hidden.png');
    await reader.locator('#chat-toggle').tap();
    await reader.locator('#app:not(.chat-hidden)').waitFor();
    await eventually(() => reader.locator('#messages', { hasText: 'Popcorn ist fertig' }).count(), {
      message: 'Nachricht fehlt im Chat',
    });
    await sleep(400);
    await shot(reader, 'stream-phone-landscape.png');
  });

  await step('Komplettes Vollbild: nur noch Video, Chat weg, Bild füllen per Knopf', async () => {
    const page = viewers.quer.page;
    const reveal = async () => {
      if (!(await page.locator('#app.controls-hidden').count())) return;
      const box = await page.locator('#stage').boundingBox();
      await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height * 0.25);
      await page.locator('#app:not(.controls-hidden)').waitFor({ timeout: 3000 });
    };
    if (await viewers.hoch.page.locator('#btn-fit').isVisible()) throw new Error('Bild füllen darf im Hochformat nicht erscheinen');
    if (await page.locator('#app.chat-hidden').count()) throw new Error('Chat sollte vor dem Vollbild sichtbar sein');

    await reveal();
    await page.locator('#btn-fullscreen').tap();
    await page.locator('#app.is-fs.chat-hidden').waitFor({ timeout: 5000 });
    const layout = await page.evaluate(() => {
      const rect = document.getElementById('video').getBoundingClientRect();
      return {
        element: document.fullscreenElement && document.fullscreenElement.id,
        videoW: Math.round(rect.width),
        videoH: Math.round(rect.height),
        screenW: window.innerWidth,
        screenH: window.innerHeight,
      };
    });
    if (layout.element !== 'app') throw new Error(`Seite ist nicht im Vollbild: ${JSON.stringify(layout)}`);
    if (Math.abs(layout.videoW - layout.screenW) > 1 || Math.abs(layout.videoH - layout.screenH) > 1) {
      throw new Error(`Video füllt den Bildschirm nicht: ${JSON.stringify(layout)}`);
    }
    await shot(page, 'stream-phone-fullscreen.png');

    await reveal();
    await page.locator('#btn-fit').tap();
    await page.locator('#app.fit-fill').waitFor({ timeout: 3000 });
    const fit = await page.evaluate(() => getComputedStyle(document.getElementById('video')).objectFit);
    if (fit !== 'cover') throw new Error(`Bild füllen wirkt nicht (object-fit: ${fit})`);
    await sleep(300);
    await shot(page, 'stream-phone-fullscreen-fill.png');
    await reveal();
    await page.locator('#btn-fit').tap();
    await page.locator('#app:not(.fit-fill)').waitFor({ timeout: 3000 });

    await reveal();
    await page.locator('#btn-fullscreen').tap();
    await page.locator('#app:not(.is-fs):not(.chat-hidden)').waitFor({ timeout: 5000 });
    notes.push(`Vollbild: Video ${layout.videoW}×${layout.videoH} = ganzer Bildschirm, Chat danach wieder da`);
  });

  await step('Fernbedienung: Handy sucht am PC aus (Tippen, Suchen, Wischen), Leihen bleibt gesperrt', async () => {
    const page = viewers.quer.page;
    await player.evaluate(() => {
      window.__clicks = [];
      window.__submitted = null;
      window.scrollTo(0, 0);
    });
    await page.locator('#btn-remote:not([hidden])').waitFor({ timeout: 8000 });
    if (await page.locator('#app.controls-hidden').count()) await page.keyboard.press('Shift');
    await page.locator('#btn-remote').tap();
    await page.locator('#app.is-remote').waitFor({ timeout: 3000 });

    const viewport = await player.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));
    const centerOf = (id) =>
      player.evaluate((id) => {
        const rect = document.getElementById(id).getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      }, id);
    // PC-Position -> Stelle im Handy-Bild (gleiche Rechnung wie videoPoint(), nur umgekehrt)
    const onPhone = (pc) =>
      page.evaluate(
        ({ x, y }) => {
          const video = document.getElementById('video');
          const box = video.getBoundingClientRect();
          const scale = Math.min(box.width / video.videoWidth, box.height / video.videoHeight);
          const width = video.videoWidth * scale;
          const height = video.videoHeight * scale;
          return { x: box.left + (box.width - width) / 2 + x * width, y: box.top + (box.height - height) / 2 + y * height };
        },
        { x: pc.x / viewport.w, y: pc.y / viewport.h },
      );
    const tapPc = async (id) => {
      const point = await onPhone(await centerOf(id));
      await page.touchscreen.tap(point.x, point.y);
    };

    await tapPc('pick');
    await eventually(() => player.evaluate(() => window.__clicks.includes('pick')), { message: 'Tippen kam am PC nicht als Klick an' });

    await tapPc('buy');
    await sleep(800);
    if (await player.evaluate(() => window.__clicks.includes('buy'))) throw new Error('Leihen-Knopf wurde vom Handy geklickt');

    await tapPc('q');
    await eventually(() => player.evaluate(() => document.activeElement && document.activeElement.id === 'q'), {
      message: 'Suchfeld am PC nicht ausgewählt',
    });
    await page.locator('[data-remote="keyboard"]').tap();
    await page.locator('#remote-text').fill('Batman');
    await page.locator('#remote-text').press('Enter');
    await eventually(() => player.evaluate(() => window.__submitted === 'Batman'), { message: 'Suche kam am PC nicht an' });

    // Wischen nach oben -> Seite am PC scrollt nach unten
    const box = await page.locator('#video').boundingBox();
    const x = box.x + box.width * 0.3;
    await page.mouse.move(x, box.y + box.height * 0.7);
    await page.mouse.down();
    await page.mouse.move(x, box.y + box.height * 0.3, { steps: 6 });
    await page.mouse.up();
    await eventually(() => player.evaluate(() => window.scrollY > 100), { message: 'Wischen scrollt am PC nicht' });
    await shot(page, 'stream-phone-remote.png');

    await page.locator('[data-remote="done"]').tap();
    await page.locator('#app:not(.is-remote)').waitFor({ timeout: 3000 });
    await player.evaluate(() => window.scrollTo(0, 0));
    notes.push('Fernbedienung: Tippen = Klick, Suche, Wischen = Scrollen klappen; „Leihen“ blieb gesperrt');
  });

  await step('Host sperrt die Steuerung → Handys können nichts mehr auslösen', async () => {
    await host.evaluate(() => window.__wpStreamHost.updateSettings({ allowControl: false }));
    const page = viewers.hoch.page;
    await page.locator('#locked:not([hidden])', { hasText: 'Nur der PC steuert' }).waitFor({ timeout: 5000 });
    const ui = await page.evaluate(() => ({
      buttonsHidden: document.getElementById('bar-mid').hidden,
      seekDisabled: document.getElementById('seek').disabled,
    }));
    if (!ui.buttonsHidden || !ui.seekDisabled) throw new Error(`Steuerung noch bedienbar: ${JSON.stringify(ui)}`);
    await host.evaluate(() => window.__wpStreamHost.updateSettings({ allowControl: true }));
    await page.locator('#bar-mid:not([hidden])').waitFor({ timeout: 5000 });
  });

  await step('Schwarzbild-Erkennung (Kopierschutz) zeigt einen Hinweis', async () => {
    await player.evaluate(() => document.querySelector('video').play());
    await host.evaluate(() => {
      window.__testBlack = true;
    });
    await eventually(async () => (await viewers.hoch.page.evaluate(() => window.__wpViewer.media())).blackScreen === true, {
      timeout: 20000,
      message: 'Kein Schwarzbild-Hinweis',
    });
    const notice = await viewers.hoch.page.locator('#notice').textContent();
    if (!/Kopierschutz/.test(notice)) throw new Error(`Hinweis: ${notice}`);
    await host.evaluate(() => {
      window.__testBlack = false;
    });
    await player.evaluate(() => document.querySelector('video').pause());
  });

  await step('Popup zeigt QR-Code, Link und beide Handys', async () => {
    const popup = await pc.newPage();
    collectErrors(popup, errors, 'Popup');
    await popup.setViewportSize({ width: 380, height: 640 });
    await popup.goto(`chrome-extension://${extensionId}/popup.html`);
    await popup.locator('#tabStream').click();
    // Das Popup bekommt den Live-Zustand per Broadcast vom Host. Im Test ist der Host ein Tab statt
    // eines Offscreen-Dokuments – die erste Antwort des Service Workers lautet daher "idle" und kann
    // einen frühen Broadcast überholen. Deshalb so lange senden, bis das Popup live anzeigt.
    await eventually(
      async () => {
        await host.evaluate(() => window.__wpStreamHost.updateSettings({}));
        await sleep(150);
        return popup.locator('#streamLive:not([hidden])').count();
      },
      { message: 'Popup zeigt den Live-Zustand nicht' },
    );
    await eventually(() => popup.locator('#streamViewers li').count().then((count) => count === 2), {
      message: 'Zuschauerliste unvollständig',
    });
    await eventually(
      () => popup.evaluate(() => {
        const img = document.getElementById('streamQr');
        return img && img.complete && img.naturalWidth > 0;
      }),
      { message: 'QR-Code lädt nicht' },
    );
    const link = await popup.locator('#streamLink').inputValue();
    if (!/^https?:\/\/[^/]+\/$/.test(link)) throw new Error(`Link im Popup: ${link}`);
    await popup.locator('#streamFixedHint:not([hidden])', { hasText: 'kurzer Link' }).waitFor({ timeout: 5000 });
    await eventually(
      async () => {
        const tags = await popup.locator('#streamViewers li').allTextContents();
        return tags.every((text) => text.includes('WLAN')) ? true : tags;
      },
      { message: 'Verbindungsweg im Popup nicht als WLAN erkannt' },
    );
    await sleep(300);
    await shot(popup, 'stream-popup.png', { fullPage: true });
    await popup.close();
  });

  await step('Handy 2 schließt die Seite → PC entfernt es aus der Liste', async () => {
    await viewers.quer.context.close();
    await eventually(async () => (await host.evaluate(() => window.__wpStreamHost.state().viewers.length)) === 1, {
      message: 'Zuschauer bleibt hängen',
    });
  });

  await step('PC beendet den Stream → Handy 1 bleibt offen und wartet', async () => {
    await host.evaluate(() => window.__wpStreamHost.stop());
    await eventually(async () => (await phaseOf(viewers.hoch.page)) === 'offline', {
      message: 'Handy merkt das Ende nicht',
    });
    const text = await viewers.hoch.page.locator('#status-text').textContent();
    if (!/automatisch/.test(text)) throw new Error(`Wartetext: ${text}`);
    await eventually(async () => (await worker.evaluate(() => chrome.action.getBadgeText({}))) === '', {
      message: 'Badge bleibt stehen',
    });
  });

  let savedChat = [];
  await step('PC hat sich Link und Chat gemerkt (überlebt PC-Neustart)', async () => {
    const stored = await eventually(
      async () => {
        const value = await worker.evaluate(() => chrome.storage.local.get(['streamLink', 'streamChat']));
        return value.streamLink && Array.isArray(value.streamChat) && value.streamChat.length ? value : null;
      },
      { message: 'Nichts gespeichert' },
    );
    if (stored.streamLink.code !== code) throw new Error(`Gespeicherter Code ${stored.streamLink.code}`);
    if (!stored.streamChat.some((message) => message.text === 'Popcorn ist fertig 🍿')) {
      throw new Error(`Chat nicht gemerkt: ${JSON.stringify(stored.streamChat)}`);
    }
    savedChat = stored.streamChat;
  });

  await step('Popup zeigt den festen Link auch ohne laufenden Stream', async () => {
    const popup = await pc.newPage();
    collectErrors(popup, errors, 'Popup');
    await popup.setViewportSize({ width: 380, height: 640 });
    await popup.goto(`chrome-extension://${extensionId}/popup.html`);
    // Gleicher Server wie beim Stream eingetragen (sonst wäre der alte Link nicht gültig).
    await popup.evaluate((url) => chrome.runtime.sendMessage({ type: 'popup:save-settings', serverUrl: url }), serverUrl);
    await popup.reload();
    await popup.locator('#tabStream').click();
    try {
      await popup.locator('#streamSaved:not([hidden])').waitFor({ timeout: 5000 });
    } catch (error) {
      const debug = await popup.evaluate(async () => ({
        stored: await chrome.storage.local.get(['streamLink', 'serverUrl']),
        input: document.getElementById('serverUrl').value,
        state: await chrome.runtime.sendMessage({ type: 'popup:get-state' }).then((r) => r && r.state && r.state.serverUrl),
        stream: await chrome.runtime.sendMessage({ type: 'popup:stream-state' }).then((r) => r && r.state && r.state.status),
      }));
      throw new Error(`${error.message.split('\n')[0]}\n${JSON.stringify(debug)}`);
    }
    const link = await popup.locator('#streamSavedLink').inputValue();
    if (!/^https?:\/\/[^/]+\/$/.test(link)) throw new Error(`Gespeicherter Link im Popup: ${link}`);
    await sleep(300);
    await shot(popup, 'stream-popup-saved.png', { fullPage: true });
    await popup.close();
  });

  await step('PC startet wieder → gleicher Link, Handy 1 ist automatisch drin, Chat vom letzten Mal da', async () => {
    const state = await startHost(savedChat);
    if (state.status !== 'live') throw new Error(`Status ${state.status}: ${state.error}`);
    if (state.code !== code) throw new Error(`Neuer Code ${state.code} statt ${code}`);
    const page = viewers.hoch.page;
    await eventually(async () => (await phaseOf(page)) === 'live', {
      timeout: 20000,
      message: 'Handy 1 steigt nach dem Neustart nicht automatisch ein',
    });
    await eventually(
      async () => {
        const items = await page.locator('#messages li').allTextContents();
        const divider = items.findIndex((text) => text.includes('Vom letzten Mal'));
        const popcorn = items.findIndex((text) => text.includes('Popcorn ist fertig'));
        return divider >= 0 && popcorn > divider ? true : items;
      },
      { message: 'Chat-Verlauf fehlt nach dem Neustart' },
    );
    await eventually(
      async () => {
        const value = await page.evaluate(() => window.__wpViewer.stats());
        return value && value.framesDecoded > 30 ? value : null;
      },
      { timeout: 15000, message: 'Kein Bild nach dem Neustart' },
    );
    await sleep(500);
    await shot(page, 'stream-phone-rejoined.png');
  });

  await step('PC beendet endgültig → Handy wartet wieder', async () => {
    await host.evaluate(() => window.__wpStreamHost.stop());
    await eventually(async () => (await phaseOf(viewers.hoch.page)) === 'offline', {
      message: 'Handy merkt das Ende nicht',
    });
  });

  await step('YouTube & HBO Max: Video wird erkannt, Handy-Befehle steuern es', async () => {
    const mediaUrl = '/media/1.wav';
    await pc.route(/^https:\/\/(www\.youtube\.com|play\.hbomax\.com)\//, (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === mediaUrl) {
        const range = (route.request().headers().range || '').match(/bytes=(\d*)-(\d*)/);
        const start = range && range[1] ? Number(range[1]) : 0;
        const end = range && range[2] ? Math.min(Number(range[2]), WAV.length - 1) : WAV.length - 1;
        return route.fulfill({
          status: range ? 206 : 200,
          headers: {
            'Content-Type': 'audio/wav',
            'Accept-Ranges': 'bytes',
            ...(range ? { 'Content-Range': `bytes ${start}-${end}/${WAV.length}` } : {}),
          },
          body: WAV.subarray(start, end + 1),
        });
      }
      const body =
        url.hostname === 'play.hbomax.com'
          ? hbomaxPage(mediaUrl)
          : url.pathname === '/watch'
            ? youtubePage(mediaUrl)
            : youtubeHome(mediaUrl);
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body });
    });
    const sites = [
      { name: 'YouTube', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=5' },
      { name: 'HBO Max', url: 'https://play.hbomax.com/video/watch/abc123/def456' },
    ];
    const results = [];
    for (const site of sites) {
      const page = await pc.newPage();
      collectErrors(page, errors, `PC-${site.name}`);
      await page.goto(site.url);
      await page.waitForFunction(() => document.querySelector('video')?.readyState >= 1);
      const siteTabId = await worker.evaluate(
        async (url) => (await chrome.tabs.query({})).find((tab) => tab.url === url)?.id,
        site.url,
      );
      if (typeof siteTabId !== 'number') throw new Error(`${site.name}: Tab nicht gefunden`);
      const send = (message) => worker.evaluate(({ id, message }) => chrome.tabs.sendMessage(id, message), { id: siteTabId, message });
      const status = await eventually(
        async () => {
          const response = await send({ type: 'wp-stream-status', active: false });
          return response && response.hasVideo ? response : null;
        },
        { message: `${site.name}: Video nicht erkannt` },
      );
      if (!status.ok) throw new Error(`${site.name}: ${JSON.stringify(status)}`);
      const control = (action, extra = {}) => send({ type: 'wp-stream-control', command: { action, from: { name: 'Lena' }, ...extra } });
      if (!(await control('play')).ok) throw new Error(`${site.name}: Play abgelehnt`);
      await eventually(async () => !(await pcVideo(page)).paused, { message: `${site.name}: spielt nicht` });
      if (!(await control('seek', { time: 120 })).ok) throw new Error(`${site.name}: Spulen abgelehnt`);
      await eventually(async () => Math.abs((await pcVideo(page)).time - 120) < 3, { message: `${site.name}: Spulen wirkt nicht` });
      if (!(await control('pause')).ok) throw new Error(`${site.name}: Pause abgelehnt`);
      await eventually(async () => (await pcVideo(page)).paused, { message: `${site.name}: pausiert nicht` });
      results.push(site.name);
      await page.close();
    }
    // YouTube-Startseite: Vorschau-Videos sind kein Film – nichts steuern.
    const home = await pc.newPage();
    await home.goto('https://www.youtube.com/');
    await sleep(1500);
    const homeTabId = await worker.evaluate(
      async () => (await chrome.tabs.query({})).find((tab) => tab.url === 'https://www.youtube.com/')?.id,
    );
    const homeStatus = await worker.evaluate((id) => chrome.tabs.sendMessage(id, { type: 'wp-stream-status', active: false }), homeTabId);
    if (!homeStatus || homeStatus.hasVideo) throw new Error(`YouTube-Startseite: ${JSON.stringify(homeStatus)}`);
    await home.close();
    notes.push(`Handy-Steuerung geprüft auf: Netflix, ${results.join(', ')}`);
  });

  await step('Keine JavaScript-Fehler', async () => {
    if (errors.length) throw new Error(errors.join('\n'));
  });
} finally {
  await Promise.allSettled([pc.close(), phones.close()]);
  await backend.close();
  await new Promise((resolve) => media.close(resolve));
  await rm(pcDataDir, { recursive: true, force: true }).catch(() => {});
}

for (const note of notes) console.log(`  ℹ ${note}`);
console.log(`\n${passed} bestanden, ${failures.length} fehlgeschlagen`);
process.exit(failures.length ? 1 : 0);
