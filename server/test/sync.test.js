import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { io as connectClient } from 'socket.io-client';
import * as webpush from 'web-push';
import { startServer } from '../server.js';
import {
  COUNTDOWN_MS,
  formatPosition,
  sanitizePosition,
  sanitizeSubscription,
  sanitizeTitleUrl,
  serviceFromUrl,
  vapidKeys,
} from '../sync.js';

const sockets = new Set();

function connect(port) {
  const socket = connectClient(`http://127.0.0.1:${port}/sync`, { transports: ['websocket'], reconnection: false, forceNew: true });
  sockets.add(socket);
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
  });
}

function waitFor(socket, event, { timeout = 2000, filter = () => true } = {}) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`Timeout beim Warten auf "${event}"`));
    }, timeout);
    function handler(data) {
      if (!filter(data)) return;
      clearTimeout(timer);
      socket.off(event, handler);
      resolve(data);
    }
    socket.on(event, handler);
  });
}

const clientId = (name) => `c-${name}-${Math.random().toString(36).slice(2, 10)}`;
const fakeSubscription = (host = 'fcm.googleapis.com') => ({
  endpoint: `https://${host}/fcm/send/${crypto.randomBytes(12).toString('hex')}`,
  keys: { p256dh: crypto.createECDH('prime256v1').generateKeys().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') },
});

describe('Sync-Raum: Prüfungen', () => {
  test('Positionen, Links, Push-Abos und Zeitformat', () => {
    assert.equal(sanitizePosition(12.345), 12.3);
    assert.equal(sanitizePosition(-1), null);
    assert.equal(sanitizePosition('abc'), null);
    assert.equal(sanitizePosition(undefined), null);
    assert.equal(sanitizePosition(25 * 3600), null);

    assert.equal(sanitizeTitleUrl('https://play.hbomax.com/video/watch/abc/def', 'hbomax'), 'https://play.hbomax.com/video/watch/abc/def');
    assert.equal(sanitizeTitleUrl('https://www.netflix.com/title/80100172', 'netflix'), 'https://www.netflix.com/title/80100172');
    assert.equal(sanitizeTitleUrl('https://www.netflix.com/title/1', 'hbomax'), '', 'Link passt nicht zum Dienst');
    assert.equal(sanitizeTitleUrl('http://www.netflix.com/title/1', 'netflix'), '', 'nur https');
    assert.equal(sanitizeTitleUrl('https://evil.example/netflix.com', null), '');
    assert.equal(sanitizeTitleUrl('https://user:pw@www.netflix.com/', 'netflix'), '');
    assert.equal(sanitizeTitleUrl('javascript:alert(1)', null), '');
    assert.equal(serviceFromUrl('https://app.primevideo.com/detail?gti=x'), 'prime');
    assert.equal(serviceFromUrl('https://youtu.be/abc'), 'youtube');
    assert.equal(serviceFromUrl('https://example.com'), null);

    assert.ok(sanitizeSubscription(fakeSubscription()));
    assert.ok(sanitizeSubscription(fakeSubscription('web.push.apple.com')));
    assert.equal(sanitizeSubscription(fakeSubscription('127.0.0.1')), null, 'kein beliebiger Server (SSRF)');
    assert.equal(sanitizeSubscription(fakeSubscription('evil.example')), null);
    assert.equal(sanitizeSubscription({ endpoint: 'https://fcm.googleapis.com/x', keys: { p256dh: 'kurz', auth: 'x' } }), null);
    assert.equal(sanitizeSubscription(null), null);

    assert.equal(formatPosition(0), '0:00');
    assert.equal(formatPosition(2533), '42:13');
    assert.equal(formatPosition(3900), '1:05:00');
  });

  test('Push-Schlüssel: aus dem Server-Geheimnis immer gleich (übersteht Neustarts)', () => {
    const a = vapidKeys({ streamSecret: 'geheim-123' });
    const b = vapidKeys({ streamSecret: 'geheim-123' });
    const c = vapidKeys({ streamSecret: 'anders' });
    assert.equal(a.source, 'secret');
    assert.equal(a.publicKey, b.publicKey);
    assert.equal(a.privateKey, b.privateKey);
    assert.notEqual(a.publicKey, c.publicKey);
    assert.equal(Buffer.from(a.publicKey, 'base64url').length, 65, 'unkomprimierter P-256-Schlüssel');
    assert.equal(Buffer.from(a.privateKey, 'base64url').length, 32);
    // Schlüsselpaar passt zusammen
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.setPrivateKey(Buffer.from(a.privateKey, 'base64url'));
    assert.equal(ecdh.getPublicKey().toString('base64url'), a.publicKey);
    assert.equal(vapidKeys({ vapidPublicKey: 'P', vapidPrivateKey: 'Q' }).source, 'env');
    // Die echte Push-Bibliothek akzeptiert die Schlüssel und verschlüsselt damit
    const details = webpush.generateRequestDetails(fakeSubscription('web.push.apple.com'), JSON.stringify({ title: 'Test' }), {
      TTL: 60,
      vapidDetails: { subject: 'https://github.com/maxm10326-create/watchiwithbestie', publicKey: a.publicKey, privateKey: a.privateKey },
    });
    assert.match(details.endpoint, /^https:\/\/web\.push\.apple\.com\//);
    assert.match(details.headers.Authorization, /^vapid t=.+, k=/);
    assert.ok(details.body.length > 0);
  });
});

describe('Sync-Raum: zwei Handys', () => {
  let server;
  const pushes = [];

  before(async () => {
    server = await startServer({
      port: 0,
      host: '127.0.0.1',
      logLevel: 'silent',
      streamSecret: 'test-secret',
      sendPush: async (subscription, payload) => {
        pushes.push({ endpoint: subscription.endpoint, ...JSON.parse(payload) });
        if (subscription.endpoint.includes('gone')) {
          const error = new Error('Gone');
          error.statusCode = 410;
          throw error;
        }
      },
    });
  });

  after(async () => {
    for (const socket of sockets) socket.disconnect();
    await server.close();
  });

  test('Seiten und Service Worker werden ausgeliefert', async () => {
    const base = `http://127.0.0.1:${server.port}`;
    for (const path of ['/sync', '/s/ABC234']) {
      const response = await fetch(`${base}${path}`);
      assert.equal(response.status, 200, path);
      assert.match(await response.text(), /Zusammen schauen/);
      assert.match(response.headers.get('content-security-policy') || '', /script-src 'self'/);
    }
    const worker = await fetch(`${base}/sync-sw.js`);
    assert.equal(worker.status, 200);
    assert.match(worker.headers.get('content-type') || '', /javascript/);
    const manifest = await fetch(`${base}/static/sync.webmanifest`);
    assert.equal(manifest.status, 200);
    assert.equal((await manifest.json()).display, 'standalone');
    for (const icon of ['icon-180.png', 'icon-192.png', 'icon-512.png']) {
      assert.equal((await fetch(`${base}/static/${icon}`)).status, 200, icon);
    }
  });

  test('Raum erstellen, beitreten, Countdown-Start, Pause, Spulen, Titel, Chat, Mitteilungen', async () => {
    const port = server.port;
    const me = await connect(port);
    const friend = await connect(port);
    const meId = clientId('Max');
    const friendId = clientId('Lena');

    const created = await me.emitWithAck('sync:join', { clientId: meId, name: 'Max', avatar: 'seedmax' });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(created.created, true);
    assert.match(created.code, /^[A-Z2-9]{6}$/);
    assert.equal(Buffer.from(created.vapidPublicKey, 'base64url').length, 65);
    const code = created.code;

    // Freundin tritt per Link bei -> ich sehe sie
    const seesFriend = waitFor(me, 'sync:state', { filter: ({ room }) => room.members.length === 2 });
    const joined = await friend.emitWithAck('sync:join', { code: code.toLowerCase(), clientId: friendId, name: 'Lena', avatar: 'seedlena' });
    assert.equal(joined.ok, true);
    assert.equal(joined.created, false);
    const { room: both } = await seesFriend;
    assert.deepEqual(both.members.map((m) => [m.name, m.online]), [['Max', true], ['Lena', true]]);

    // Ich melde Mitteilungen an und gehe in die HBO-App (Seite unsichtbar)
    assert.equal((await me.emitWithAck('sync:push', { subscription: fakeSubscription() })).ok, true);
    const rejected = await me.emitWithAck('sync:push', { subscription: fakeSubscription('10.0.0.1') });
    assert.equal(rejected.error, 'INVALID_SUBSCRIPTION');
    assert.equal((await me.emitWithAck('sync:presence', { visible: false })).ok, true);

    // Titel wählen (Link aus der App)
    const titleSeen = waitFor(me, 'sync:state', { filter: ({ event }) => event && event.type === 'title' });
    const title = await friend.emitWithAck('sync:title', { url: 'https://play.hbomax.com/video/watch/aaa/bbb', name: 'Dune: Prophecy' });
    assert.equal(title.ok, true, JSON.stringify(title));
    const { room: titled } = await titleSeen;
    assert.equal(titled.service, 'hbomax', 'Dienst aus dem Link erkannt');
    assert.equal(titled.titleName, 'Dune: Prophecy');
    const badTitle = await friend.emitWithAck('sync:title', { service: 'netflix', url: 'https://evil.example/x' });
    assert.equal(badTitle.error, 'INVALID_URL');

    // Gemeinsam starten -> Countdown für beide
    const t0 = Date.now();
    const playSeen = waitFor(me, 'sync:state', { filter: ({ event }) => event && event.type === 'play' });
    const play = await friend.emitWithAck('sync:play', { position: 0 });
    assert.equal(play.ok, true);
    const { room: playing, event: playEvent } = await playSeen;
    assert.equal(playing.playing, true);
    assert.equal(playEvent.by, 'Lena');
    assert.ok(playing.startAt >= t0 + COUNTDOWN_MS - 50 && playing.startAt <= Date.now() + COUNTDOWN_MS + 50, 'Start in 3 s');

    // Ich bin in der App -> Mitteilung „Lena startet“
    const startPush = pushes.find((push) => push.title.includes('Lena startet'));
    assert.ok(startPush, JSON.stringify(pushes));
    assert.equal(startPush.url, `/s/${code}`);

    // Pause mit Position -> beide wissen wo
    const pauseSeen = waitFor(me, 'sync:state', { filter: ({ event }) => event && event.type === 'pause' });
    const pause = await friend.emitWithAck('sync:pause', { position: 754.31 });
    assert.equal(pause.ok, true);
    const { room: paused, event: pauseEvent } = await pauseSeen;
    assert.equal(paused.playing, false);
    assert.equal(paused.position, 754.3);
    assert.equal(pauseEvent.by, 'Lena');
    assert.ok(pushes.some((push) => push.title.includes('pausiert') && push.body.includes('12:34')));

    // Pause ohne Position: Server rechnet die Raum-Uhr selbst weiter
    await friend.emitWithAck('sync:play', { position: 100 });
    const autoPause = await friend.emitWithAck('sync:pause', {});
    assert.equal(autoPause.position, 100, 'noch im Countdown -> Startposition');

    // Spulen hält an
    const seekSeen = waitFor(friend, 'sync:state', { filter: ({ event }) => event && event.type === 'seek' });
    assert.equal((await me.emitWithAck('sync:seek', { position: 2533 })).ok, true);
    const { room: sought } = await seekSeen;
    assert.equal(sought.position, 2533);
    assert.equal(sought.playing, false);
    assert.equal((await me.emitWithAck('sync:seek', { position: -5 })).error, 'INVALID_POSITION');

    // Eigene Aktionen erzeugen keine Mitteilung an mich selbst
    assert.ok(!pushes.some((push) => push.title.includes('Max')), 'Max bekommt keine Mitteilung über sich selbst');

    // Chat (bereinigt) + Mitteilung, weil ich in der App bin
    const chatSeen = waitFor(me, 'sync:chat', { filter: (message) => message.type === 'user' });
    const sent = await friend.emitWithAck('sync:chat', { text: '  Pause,\nPizza\u0000 ist da 🍕 ' });
    assert.equal(sent.ok, true);
    const message = await chatSeen;
    assert.equal(message.text, 'Pause, Pizza ist da 🍕');
    assert.equal(message.name, 'Lena');
    assert.ok(pushes.some((push) => push.title === 'Lena' && push.body === 'Pause, Pizza ist da 🍕'));
    assert.equal((await friend.emitWithAck('sync:chat', { text: '   ' })).error, 'EMPTY_MESSAGE');

    // Zurück in der Seite -> keine Mitteilungen mehr (sieht es ja direkt)
    await me.emitWithAck('sync:presence', { visible: true });
    const before = pushes.length;
    await friend.emitWithAck('sync:chat', { text: 'siehst du das?' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(pushes.length, before);
  });

  test('Abgelaufenes Push-Abo wird entfernt', async () => {
    const port = server.port;
    const a = await connect(port);
    const b = await connect(port);
    const { code } = await a.emitWithAck('sync:join', { clientId: clientId('A'), name: 'A' });
    await b.emitWithAck('sync:join', { code, clientId: clientId('B'), name: 'B' });
    await a.emitWithAck('sync:push', { subscription: { ...fakeSubscription(), endpoint: 'https://fcm.googleapis.com/fcm/send/gone-1' } });
    await a.emitWithAck('sync:presence', { visible: false });
    await b.emitWithAck('sync:chat', { text: 'hallo' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const room = server.syncHub.rooms.get(code);
    const member = [...room.members.values()].find((entry) => entry.name === 'A');
    assert.equal(member.subscription, null);
  });

  test('Server eingeschlafen: Raum kommt mit gleichem Code und Film zurück', async () => {
    const port = server.port;
    const a = await connect(port);
    const id = clientId('Max');
    const restored = await a.emitWithAck('sync:join', {
      code: 'QWE234',
      clientId: id,
      name: 'Max',
      restore: { service: 'netflix', titleUrl: 'https://www.netflix.com/title/80100172', titleName: 'Dark', position: 1234.5, playing: true },
    });
    assert.equal(restored.ok, true, JSON.stringify(restored));
    assert.equal(restored.code, 'QWE234');
    assert.equal(restored.room.service, 'netflix');
    assert.equal(restored.room.titleName, 'Dark');
    assert.equal(restored.room.position, 1234.5);
    assert.equal(restored.room.playing, false, 'nach Neustart sicherheitshalber pausiert');

    const bad = await a.emitWithAck('sync:join', { code: 'XX', clientId: id, name: 'Max' });
    assert.equal(bad.error, 'INVALID_CODE');
  });

  test('Ohne Raum geht nichts, Spam wird gebremst', async () => {
    const socket = await connect(server.port);
    assert.equal((await socket.emitWithAck('sync:play', {})).error, 'NOT_IN_ROOM');
    assert.equal((await socket.emitWithAck('sync:chat', { text: 'x' })).error, 'NOT_IN_ROOM');
    await socket.emitWithAck('sync:join', { clientId: clientId('S'), name: 'Spam' });
    let limited = false;
    for (let i = 0; i < 20 && !limited; i += 1) {
      const response = await socket.emitWithAck('sync:chat', { text: `nachricht ${i}` });
      if (response.error === 'RATE_LIMITED') limited = true;
    }
    assert.equal(limited, true);
  });

  test('Uhrzeit-Abgleich', async () => {
    const socket = await connect(server.port);
    const before = Date.now();
    const response = await socket.emitWithAck('sync:time', {});
    assert.equal(response.ok, true);
    assert.ok(response.serverTime >= before - 5 && response.serverTime <= Date.now() + 5);
  });
});
