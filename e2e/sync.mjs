/**
 * End-to-End-Test des Sync-Raums: zwei Handys (iPhone + Android) im Browser.
 *
 *   Handy A erstellt den Raum  ->  Handy B kommt über den Einladungslink
 *   -> App wählen -> gemeinsamer Start mit Countdown -> Pause mit Hinweis
 *   -> Chat -> Zeit eintippen (Spulen) -> Neu laden: automatisch wieder drin.
 *
 * Aufruf:  cd e2e && npm install && npm run sync
 * Browser: BROWSER_PATH=<pfad> oder BROWSER_CHANNEL=msedge|chrome (Standard: msedge)
 * SCREENSHOTS=<ordner> speichert Bilder beider Handys.
 */
import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { startServer } from '../server/server.js';

const HEADED = process.env.HEADED === '1';
const SCREENSHOT_DIR = process.env.SCREENSHOTS ? path.resolve(process.env.SCREENSHOTS) : null;

const IPHONE = {
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 2,
  isMobile: true,
  hasTouch: true,
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
};
const ANDROID = {
  viewport: { width: 412, height: 892 },
  deviceScaleFactor: 2,
  isMobile: true,
  hasTouch: true,
  userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
};

let passed = 0;
const failures = [];
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✔ ${name}`);
  } catch (error) {
    failures.push(name);
    console.log(`  ✖ ${name}\n      ${String(error && error.message ? error.message : error).split('\n')[0]}`);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function shot(page, name) {
  if (!SCREENSHOT_DIR) return;
  await page.waitForTimeout(350); // Einblenden abwarten
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${name}.png`) });
}

const text = (page, selector) => page.locator(selector).innerText();

async function main() {
  if (SCREENSHOT_DIR) await mkdir(SCREENSHOT_DIR, { recursive: true });
  const server = await startServer({ port: 0, host: '127.0.0.1', logLevel: 'silent', streamSecret: 'e2e-sync' });
  const base = `http://127.0.0.1:${server.port}`;
  const launch = { headless: !HEADED, args: ['--autoplay-policy=no-user-gesture-required'] };
  if (process.env.BROWSER_PATH) launch.executablePath = process.env.BROWSER_PATH;
  else launch.channel = process.env.BROWSER_CHANNEL || 'msedge';
  const browser = await chromium.launch(launch);
  const errors = [];

  try {
    const ctxA = await browser.newContext({ ...IPHONE, locale: 'de-DE' });
    const ctxB = await browser.newContext({ ...ANDROID, locale: 'de-DE' });
    const a = await ctxA.newPage();
    const b = await ctxB.newPage();
    for (const [label, page] of [['A', a], ['B', b]]) {
      page.on('pageerror', (error) => errors.push(`${label}: ${error.message}`));
      page.on('console', (message) => {
        if (message.type() === 'error' && !/Failed to load resource/.test(message.text())) errors.push(`${label}: ${message.text()}`);
      });
    }

    console.log('Sync-Raum: zwei Handys');
    let code = '';

    await check('iPhone erstellt einen Raum', async () => {
      await a.goto(`${base}/sync`);
      await a.locator('#start-name').fill('Max');
      await shot(a, '1-start');
      await a.locator('#start-btn').click();
      await a.locator('#room').waitFor({ state: 'visible' });
      code = (await text(a, '#room-code')).trim();
      assert(/^[A-Z2-9]{6}$/.test(code), `Code: ${code}`);
      assert(new URL(a.url()).pathname === `/s/${code}`, `Adresse: ${a.url()}`);
    });

    await check('Android kommt über den Einladungslink rein', async () => {
      await b.goto(`${base}/s/${code}`);
      assert((await text(b, '#start-title')) === 'Du bist eingeladen', 'Einladungstitel fehlt');
      assert(await b.locator('#join-code').isHidden(), 'Code-Feld sollte versteckt sein');
      await b.locator('#start-name').fill('Lena');
      await b.locator('#start-btn').click();
      await b.locator('#room').waitFor({ state: 'visible' });
      await a.waitForFunction(() => document.querySelectorAll('#members .avatar').length === 2);
      await b.waitForFunction(() => document.querySelectorAll('#members .avatar').length === 2);
    });

    await check('App wählen: beide sehen „HBO Max öffnen“', async () => {
      await a.locator('[data-service="hbomax"]').click();
      await b.waitForFunction(() => document.querySelector('[data-service="hbomax"]').classList.contains('is-active'));
      const link = b.locator('#open-app');
      await link.waitFor({ state: 'visible' });
      assert((await link.getAttribute('href')) === 'https://play.hbomax.com/', `Link: ${await link.getAttribute('href')}`);
      assert((await text(b, '#open-app-label')) === 'HBO Max öffnen', await text(b, '#open-app-label'));
    });

    await check('Film-Link eintragen', async () => {
      await b.locator('#btn-edit-title').click();
      await b.locator('#title-name').fill('Dune: Prophecy');
      await b.locator('#title-url').fill('https://play.hbomax.com/video/watch/aaa/bbb');
      await b.locator('#title-form button[type=submit]').click();
      await a.waitForFunction(() => document.getElementById('title-label').textContent === 'Dune: Prophecy');
      assert((await a.locator('#open-app').getAttribute('href')) === 'https://play.hbomax.com/video/watch/aaa/bbb', 'Film-Link fehlt');
      assert((await text(a, '#open-app-label')) === 'Film in HBO Max öffnen', await text(a, '#open-app-label'));
      await shot(a, '2-raum-iphone');
    });

    await check('Gemeinsam starten: Countdown 3-2-1-Los! auf beiden Handys', async () => {
      await b.locator('#btn-play').click();
      await a.locator('#countdown').waitFor({ state: 'visible', timeout: 2000 });
      await b.locator('#countdown').waitFor({ state: 'visible', timeout: 2000 });
      const numA = (await text(a, '#countdown-num')).trim();
      assert(['3', '2'].includes(numA), `Countdown zeigt ${numA}`);
      await shot(a, '3-countdown-iphone');
      await a.waitForFunction(() => document.getElementById('countdown-num').textContent === 'Los!', null, { timeout: 4500 });
      await b.waitForFunction(() => document.getElementById('countdown-num').textContent === 'Los!', null, { timeout: 1500 });
      await a.waitForFunction(() => document.getElementById('status').textContent === '● Läuft');
      await a.waitForTimeout(2200);
      const clockA = (await text(a, '#clock')).trim();
      const clockB = (await text(b, '#clock')).trim();
      assert(clockA === clockB, `Uhren laufen auseinander: ${clockA} / ${clockB}`);
      assert(/^0:0[1-4]$/.test(clockA), `Uhr: ${clockA}`);
      assert((await text(a, '#play-label')) === 'Pause', 'Knopf sollte „Pause“ zeigen');
    });

    await check('Kino-Modus geht beim Start von allein an: Platz für den Film, Pause und Chat auf einem Bildschirm', async () => {
      for (const page of [a, b]) {
        await page.waitForFunction(() => document.getElementById('app').classList.contains('is-kino'));
        assert(await page.locator('#pip-zone').isVisible(), 'Platz für Bild-in-Bild fehlt');
        assert(await page.locator('.what').isHidden(), 'App-Auswahl sollte weg sein');
        assert(await page.locator('#btn-play').isVisible(), 'Pause-Knopf fehlt');
        assert(await page.locator('#chat-input').isVisible(), 'Chat fehlt');
        // alles ohne Scrollen sichtbar
        const fits = await page.evaluate(() => {
          const bottom = document.getElementById('chat-input').getBoundingClientRect().bottom;
          return bottom <= window.innerHeight + 1 && document.scrollingElement.scrollHeight <= window.innerHeight + 1;
        });
        assert(fits, 'Kino-Modus passt nicht auf einen Bildschirm');
      }
      assert((await b.locator('#pip-open').getAttribute('href')) === 'https://play.hbomax.com/video/watch/aaa/bbb', 'App-Knopf im Kino');
      await shot(b, '4-kino-laeuft-android');
    });

    await check('Lena pausiert: iPhone bekommt Hinweis mit Zeit', async () => {
      await b.locator('#btn-play').click();
      await a.locator('#flash').waitFor({ state: 'visible', timeout: 2000 });
      const title = await text(a, '#flash-title');
      assert(title.includes('Lena hat pausiert'), title);
      const sub = await text(a, '#flash-sub');
      assert(/Bei 0:0\d/.test(sub), sub);
      assert((await a.locator('#status').textContent()) === 'Pausiert', 'Status');
      assert((await text(a, '#play-label')) === 'Weiter', await text(a, '#play-label'));
      assert(await b.locator('#flash').isHidden(), 'Wer selbst pausiert, bekommt keinen Hinweis');
      await shot(a, '5-pause-hinweis-iphone');
      await a.locator('#flash-ok').click();
      await a.locator('#flash').waitFor({ state: 'hidden' });
    });

    await check('Chat in beide Richtungen', async () => {
      await a.locator('#chat-input').fill('Pizza ist da 🍕 2 min');
      await a.locator('#chat-input').press('Enter');
      await b.waitForFunction(() => document.getElementById('messages').innerText.includes('Pizza ist da 🍕 2 min'));
      await b.locator('#chat-input').fill('ok bin gleich zurück');
      await b.locator('#chat-form button[type=submit]').click();
      await a.waitForFunction(() => document.getElementById('messages').innerText.includes('ok bin gleich zurück'));
      assert((await a.locator('#chat-input').inputValue()) === '', 'Eingabe nicht geleert');
      await shot(a, '6-kino-chat-iphone');
    });

    await check('Zeit eintippen über die Uhr (42:13): beide springen, Android bekommt Hinweis', async () => {
      await a.locator('#clock').click();
      await a.locator('#time-input').waitFor({ state: 'visible' });
      await a.locator('#time-input').fill('42:13');
      await a.locator('#time-input').press('Enter');
      await b.locator('#flash').waitFor({ state: 'visible', timeout: 2000 });
      assert((await text(b, '#flash-title')).includes('springt auf 42:13'), await text(b, '#flash-title'));
      await b.waitForFunction(() => document.getElementById('clock').textContent === '42:13');
      assert((await text(a, '#clock')) === '42:13', 'iPhone-Uhr');
      assert((await text(b, '#play-label')) === 'Weiter', await text(b, '#play-label'));
      await shot(b, '7-sprung-hinweis-android');
      await b.locator('#flash-ok').click();
    });

    await check('−10 / +10 Sekunden', async () => {
      await a.locator('#btn-back').click();
      await b.waitForFunction(() => document.getElementById('clock').textContent === '42:03');
      await b.locator('#flash-ok').click();
      await a.locator('#btn-fwd').click();
      await b.waitForFunction(() => document.getElementById('clock').textContent === '42:13');
      await b.locator('#flash-ok').click();
    });

    await check('Neu laden: ohne Tippen wieder im Raum, Chat und Film noch da', async () => {
      await b.reload();
      await b.locator('#room').waitFor({ state: 'visible', timeout: 5000 });
      assert((await text(b, '#room-code')).trim() === code, 'falscher Raum');
      assert((await b.locator('#title-label').textContent()) === 'Dune: Prophecy', 'Film fehlt');
      assert((await text(b, '#messages')).includes('Pizza ist da'), 'Chat fehlt');
      assert(await b.evaluate(() => document.getElementById('app').classList.contains('is-kino')), 'Kino-Modus nach Neuladen weg');
      await a.waitForFunction(() => document.querySelectorAll('#members .avatar:not(.is-off)').length === 2);
    });

    await check('Kino-Modus aus- und wieder einschalten', async () => {
      await a.locator('#btn-kino').click();
      await a.locator('.what').waitFor({ state: 'visible' });
      assert(await a.locator('#pip-zone').isHidden(), 'Bild-in-Bild-Platz sollte weg sein');
      assert((await text(a, '#play-label')) === 'Gemeinsam weiter', await text(a, '#play-label'));
      assert((await text(a, '#kino-label')) === 'Kino', await text(a, '#kino-label'));
      await a.locator('#btn-kino').click();
      await a.locator('#pip-zone').waitFor({ state: 'visible' });
      assert((await text(a, '#kino-label')) === 'Mehr', await text(a, '#kino-label'));
    });

    await check('Handy quer: Film links, Pause und Chat rechts', async () => {
      await b.setViewportSize({ width: 892, height: 412 });
      await b.waitForTimeout(200);
      const layout = await b.evaluate(() => {
        const pip = document.getElementById('pip-zone').getBoundingClientRect();
        const chat = document.getElementById('chat-input').getBoundingClientRect();
        return { pipRight: pip.right, chatLeft: chat.left, pipHeight: pip.height, chatBottom: chat.bottom, h: window.innerHeight };
      });
      assert(layout.chatLeft >= layout.pipRight, `Chat liegt nicht neben dem Film: ${JSON.stringify(layout)}`);
      assert(layout.pipHeight > 300, `Film-Platz zu klein: ${JSON.stringify(layout)}`);
      assert(layout.chatBottom <= layout.h + 1, 'Chat-Eingabe nicht sichtbar');
      await shot(b, '8-kino-quer-android');
      await b.setViewportSize(ANDROID.viewport);
    });

    await check('Weiterschauen nach Pause: wieder Countdown', async () => {
      await a.locator('#btn-play').click();
      await b.locator('#countdown').waitFor({ state: 'visible', timeout: 2000 });
      assert((await text(b, '#countdown-sub')).includes('ab 42:13'), await text(b, '#countdown-sub'));
    });

    await check('Keine Fehler in der Konsole', async () => {
      assert(errors.length === 0, errors.join(' | '));
    });
  } finally {
    await browser.close();
    await server.close();
  }

  console.log(`\n${passed} bestanden, ${failures.length} fehlgeschlagen`);
  if (failures.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
