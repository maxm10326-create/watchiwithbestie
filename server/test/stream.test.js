import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { io as connectClient } from 'socket.io-client';
import { startServer, lanAddresses, sanitizeViewerUrl } from '../server.js';
import { buildIceServers } from '../stream.js';

const sockets = new Set();

function connect(port, options = {}) {
  const socket = connectClient(`http://127.0.0.1:${port}/stream`, {
    transports: ['websocket'],
    reconnection: false,
    forceNew: true,
    ...options,
  });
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

const viewerId = (name) => `v-${name}-${Math.random().toString(36).slice(2, 10)}`;

async function createStream(port, options = {}) {
  const host = await connect(port);
  const created = await host.emitWithAck('host:create', { name: 'Wohnzimmer-PC', avatar: 'pcseed', ...options });
  assert.equal(created.ok, true);
  return { host, created, code: created.code };
}

async function joinViewer(port, stream, name = 'Anna') {
  const viewer = await connect(port);
  const joinedEvent = waitFor(stream.host, 'viewer-joined');
  const joined = await viewer.emitWithAck('viewer:join', { code: stream.code, viewerId: viewerId(name), name, avatar: `seed${name}` });
  assert.equal(joined.ok, true, JSON.stringify(joined));
  const { viewer: info } = await joinedEvent;
  return { viewer, joined, info };
}

describe('Handy-Stream', () => {
  let server;
  let base;

  before(async () => {
    server = await startServer({
      port: 0,
      host: '127.0.0.1',
      logLevel: 'silent',
      maxViewers: 3,
      hostGraceMs: 600,
      turnUrls: ['turn:turn.example.com:3478'],
      turnSecret: 'test-secret',
      turnTtlSeconds: 3600,
    });
    base = `http://127.0.0.1:${server.port}`;
  });

  after(async () => {
    for (const socket of sockets) socket.disconnect();
    await server.close();
  });

  test('Zuschauer-Seite wird mit passender CSP ausgeliefert', async () => {
    const response = await fetch(`${base}/w/K7QX2M`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/html/);
    const csp = response.headers.get('content-security-policy');
    assert.match(csp, /img-src 'self' data: https:\/\/picsum\.photos https:\/\/fastly\.picsum\.photos/);
    assert.match(csp, /connect-src 'self' ws: wss:/);
    assert.doesNotMatch(csp, /upgrade-insecure-requests/, 'muss im Heimnetz per http funktionieren');
    const html = await response.text();
    assert.match(html, /viewer\.js/);

    for (const asset of ['/static/viewer.js', '/static/viewer.css', '/static/favicon.svg', '/static/vendor/socket.io.min.js']) {
      const assetResponse = await fetch(`${base}${asset}`);
      assert.equal(assetResponse.status, 200, asset);
    }
  });

  test('Startseite: Browser bekommen die Code-Eingabe, API-Clients JSON', async () => {
    const page = await fetch(`${base}/`, { headers: { Accept: 'text/html,application/xhtml+xml' } });
    assert.match(page.headers.get('content-type'), /text\/html/);
    const api = await fetch(`${base}/`, { headers: { Accept: 'application/json' } });
    assert.equal((await api.json()).status, 'ok');
  });

  test('QR-Code nur für Zuschauer-Links', async () => {
    const ok = await fetch(`${base}/api/qr.svg?url=${encodeURIComponent('http://192.168.178.20:3000/w/k7qx2m')}`);
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get('content-type'), /image\/svg\+xml/);
    assert.match(await ok.text(), /<svg/);

    for (const url of ['https://evil.example/phish', 'javascript:alert(1)', 'http://x/w/IIIIII', 'http://u:p@host/w/K7QX2M']) {
      const bad = await fetch(`${base}/api/qr.svg?url=${encodeURIComponent(url)}`);
      assert.equal(bad.status, 400, url);
    }
    assert.equal(sanitizeViewerUrl('https://watch.example.com/w/k7qx2m/?x=1#y'), 'https://watch.example.com/w/K7QX2M');
  });

  test('/api/info liefert Port und LAN-Adressen (nur lokal)', async () => {
    const info = await (await fetch(`${base}/api/info`)).json();
    assert.equal(info.port, server.port);
    assert.ok(Array.isArray(info.lanAddresses));
    assert.equal(info.turn, true);
    assert.equal(info.maxViewers, 3);
  });

  test('LAN-Adressen: WLAN/LAN vor virtuellen Adaptern', () => {
    const result = lanAddresses({
      'vEthernet (WSL)': [{ family: 'IPv4', address: '172.20.80.1', internal: false }],
      Loopback: [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
      WLAN: [
        { family: 'IPv6', address: 'fe80::1', internal: false },
        { family: 'IPv4', address: '192.168.178.20', internal: false },
      ],
      Ethernet: [{ family: 'IPv4', address: '169.254.10.2', internal: false }],
    });
    assert.deepEqual(
      result.map((entry) => entry.address),
      ['192.168.178.20', '172.20.80.1'],
    );
  });

  test('ICE-Server: STUN + zeitlich begrenzte TURN-Zugangsdaten (coturn REST)', () => {
    const config = {
      stunUrls: ['stun:stun.example.com:3478'],
      turnUrls: ['turn:turn.example.com:3478'],
      turnSecret: 'geheim',
      turnTtlSeconds: 60,
      turnUsername: '',
      turnCredential: '',
    };
    const [stun, turn] = buildIceServers(config, 'viewer-1');
    assert.deepEqual(stun, { urls: ['stun:stun.example.com:3478'] });
    const [expiry, identity] = turn.username.split(':');
    assert.equal(identity, 'viewer-1');
    assert.ok(Number(expiry) > Date.now() / 1000);
    assert.equal(turn.credential, crypto.createHmac('sha1', 'geheim').update(turn.username).digest('base64'));

    const fixed = buildIceServers({ ...config, turnSecret: '', turnUsername: 'u', turnCredential: 'p' }, 'x');
    assert.deepEqual(fixed[1], { urls: ['turn:turn.example.com:3478'], username: 'u', credential: 'p' });
    assert.deepEqual(buildIceServers({ ...config, stunUrls: [], turnUrls: [] }, 'x'), []);
  });

  test('Ablauf: beitreten, Signalisierung, Steuerung, Status, Chat', async () => {
    const stream = await createStream(server.port);
    assert.match(stream.code, /^[A-Z2-9]{6}$/);
    assert.equal(typeof stream.created.hostKey, 'string');
    assert.ok(stream.created.iceServers.some((entry) => entry.username && entry.credential), 'TURN-Credentials für den Host');

    const { viewer, joined, info } = await joinViewer(server.port, stream, 'Anna');
    assert.equal(joined.host.name, 'Wohnzimmer-PC');
    assert.equal(joined.host.online, true);
    assert.equal(joined.allowControl, true);
    assert.equal(info.name, 'Anna');
    assert.ok(joined.iceServers.length >= 1);

    // Signalisierung PC -> Handy und zurück (inkl. Session-ID)
    const offerSeen = waitFor(viewer, 'signal');
    const sent = await stream.host.emitWithAck('signal', {
      to: info.id,
      sessionId: 's1',
      description: { type: 'offer', sdp: 'v=0\r\n' },
    });
    assert.equal(sent.ok, true);
    const offer = await offerSeen;
    assert.deepEqual(offer, { sessionId: 's1', description: { type: 'offer', sdp: 'v=0\r\n' }, from: 'host' });

    const answerSeen = waitFor(stream.host, 'signal');
    await viewer.emitWithAck('signal', { sessionId: 's1', candidate: { candidate: 'candidate:1 1 udp 1 1.2.3.4 5 typ host', sdpMid: '0', sdpMLineIndex: 0 } });
    const candidate = await answerSeen;
    assert.equal(candidate.from, info.id);
    assert.equal(candidate.candidate.sdpMid, '0');

    const invalid = await viewer.emitWithAck('signal', { sessionId: 's1', description: { type: 'pranswer', sdp: 'x' } });
    assert.equal(invalid.error, 'INVALID_SIGNAL');
    const unknown = await stream.host.emitWithAck('signal', { to: 'nobody-123', sessionId: 's1', candidate: null });
    assert.equal(unknown.error, 'UNKNOWN_VIEWER');

    // Steuerung Handy -> PC
    const controlSeen = waitFor(stream.host, 'control');
    const noticeSeen = waitFor(viewer, 'control-notice');
    assert.equal((await viewer.emitWithAck('control', { action: 'seekBy', delta: -10 })).ok, true);
    const control = await controlSeen;
    assert.equal(control.action, 'seekBy');
    assert.equal(control.delta, -10);
    assert.equal(control.from.name, 'Anna');
    assert.equal((await noticeSeen).action, 'seekBy');
    assert.equal((await viewer.emitWithAck('control', { action: 'seek', time: -5 })).error, 'INVALID_TIME');
    assert.equal((await viewer.emitWithAck('control', { action: 'rm -rf' })).error, 'INVALID_ACTION');

    // Fernbedienung Handy -> PC (Film aussuchen): nur geprüfte Befehle kommen an
    const tapSeen = waitFor(stream.host, 'remote');
    assert.equal((await viewer.emitWithAck('remote', { action: 'tap', x: 0.25, y: 0.123456, evil: 'x' })).ok, true);
    assert.deepEqual(await tapSeen, {
      action: 'tap',
      x: 0.25,
      y: 0.1235,
      from: { id: info.id, name: 'Anna', avatar: info.avatar },
    });
    const typeSeen = waitFor(stream.host, 'remote');
    await viewer.emitWithAck('remote', { action: 'type', text: 'Bat\u0000man\n', replace: true });
    const typed = await typeSeen;
    assert.equal(typed.text, 'Batman');
    assert.equal(typed.replace, true);
    const openSeen = waitFor(stream.host, 'remote');
    await viewer.emitWithAck('remote', { action: 'open', site: 'youtube' });
    assert.equal((await openSeen).site, 'youtube');
    for (const bad of [
      { action: 'tap', x: 1.5, y: 0.5 },
      { action: 'scroll', x: 0.5, y: 0.5 },
      { action: 'type', text: '   ' },
      { action: 'key', key: 'F12' },
      { action: 'open', site: 'evil.example' },
      { action: 'eval' },
    ]) {
      assert.equal((await viewer.emitWithAck('remote', bad)).error, 'INVALID_ACTION', JSON.stringify(bad));
    }

    // Status PC -> Handys
    const mediaSeen = waitFor(viewer, 'media');
    await stream.host.emitWithAck('host:media', {
      currentTime: 754.2,
      duration: 3600,
      paused: false,
      title: 'Film\u0000 <b>Titel</b>',
      controllable: true,
    });
    const media = await mediaSeen;
    assert.equal(media.currentTime, 754.2);
    assert.equal(media.paused, false);
    assert.equal(media.controllable, true);
    assert.equal(media.title, 'Film <b>Titel</b>');
    assert.equal(typeof media.serverTime, 'number');

    // Steuerung sperren
    const settingsSeen = waitFor(viewer, 'settings');
    await stream.host.emitWithAck('host:settings', { allowControl: false });
    assert.deepEqual(await settingsSeen, { allowControl: false });
    const blocked = await viewer.emitWithAck('control', { action: 'pause' });
    assert.equal(blocked.error, 'CONTROL_DISABLED');
    assert.equal((await viewer.emitWithAck('remote', { action: 'back' })).error, 'CONTROL_DISABLED');
    await stream.host.emitWithAck('host:settings', { allowControl: true });

    // Chat in beide Richtungen
    const chatAtHost = waitFor(stream.host, 'chat', { filter: (message) => message.type === 'user' });
    await viewer.emitWithAck('chat', { text: '  Popcorn?  ' });
    const fromViewer = await chatAtHost;
    assert.equal(fromViewer.text, 'Popcorn?');
    assert.equal(fromViewer.from.role, 'viewer');
    const chatAtViewer = waitFor(viewer, 'chat', { filter: (message) => message.type === 'user' });
    await stream.host.emitWithAck('chat', { text: 'Klar!' });
    assert.equal((await chatAtViewer).from.role, 'host');

    // Qualitätswunsch erreicht den PC
    const qualitySeen = waitFor(stream.host, 'viewer-quality');
    await viewer.emitWithAck('viewer:quality', { quality: '720' });
    assert.deepEqual(await qualitySeen, { viewerId: info.id, quality: '720' });

    // Neustart-Wunsch des Handys
    const restartSeen = waitFor(stream.host, 'viewer-restart');
    await viewer.emitWithAck('viewer:restart', {});
    assert.equal((await restartSeen).viewerId, info.id);

    // Handy geht -> PC erfährt es
    const leftSeen = waitFor(stream.host, 'viewer-left');
    viewer.disconnect();
    assert.equal((await leftSeen).viewerId, info.id);
  });

  test('PC-Verbindungsabbruch: Handys warten, PC kann mit hostKey fortsetzen', async () => {
    const stream = await createStream(server.port);
    const { viewer } = await joinViewer(server.port, stream, 'Ben');

    const offline = waitFor(viewer, 'host-status', { filter: (status) => status.online === false });
    stream.host.disconnect();
    await offline;
    const blocked = await viewer.emitWithAck('control', { action: 'play' });
    assert.equal(blocked.error, 'HOST_OFFLINE');

    const intruder = await connect(server.port);
    const wrong = await intruder.emitWithAck('host:resume', { code: stream.code, hostKey: 'falsch' });
    assert.equal(wrong.error, 'STREAM_NOT_FOUND');

    const host2 = await connect(server.port);
    const online = waitFor(viewer, 'host-status', { filter: (status) => status.online === true });
    const resumed = await host2.emitWithAck('host:resume', { code: stream.code, hostKey: stream.created.hostKey });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.viewers.length, 1);
    assert.equal(resumed.viewers[0].name, 'Ben');
    await online;

    const ended = waitFor(viewer, 'ended');
    await host2.emitWithAck('host:end', {});
    assert.equal((await ended).reason, 'host-ended');
    const rejoin = await viewer.emitWithAck('viewer:join', { code: stream.code, viewerId: viewerId('Ben') });
    assert.equal(rejoin.error, 'STREAM_NOT_FOUND');
  });

  test('Stream endet, wenn der PC nicht zurückkommt', async () => {
    const stream = await createStream(server.port);
    const { viewer } = await joinViewer(server.port, stream, 'Cleo');
    const ended = waitFor(viewer, 'ended', { timeout: 3000 });
    stream.host.disconnect();
    assert.equal((await ended).reason, 'host-timeout');
  });

  test('Limit pro Stream und Entfernen durch den Host', async () => {
    const stream = await createStream(server.port);
    const viewers = [];
    for (const name of ['Eins', 'Zwei', 'Drei']) viewers.push(await joinViewer(server.port, stream, name));

    const extra = await connect(server.port);
    const full = await extra.emitWithAck('viewer:join', { code: stream.code, viewerId: viewerId('Vier'), name: 'Vier' });
    assert.equal(full.error, 'STREAM_FULL');

    const target = viewers[0];
    const kicked = waitFor(target.viewer, 'kicked');
    assert.equal((await stream.host.emitWithAck('host:kick', { viewerId: target.info.id })).ok, true);
    await kicked;
    const again = await target.viewer.emitWithAck('viewer:join', { code: stream.code, viewerId: target.info.id, name: 'Eins' });
    assert.equal(again.error, 'BANNED');

    // Zuschauer dürfen keine Host-Befehle schicken
    const notHost = await viewers[1].viewer.emitWithAck('host:media', { currentTime: 1 });
    assert.equal(notHost.error, 'NOT_HOST');
  });

  test('Ungültige Codes und anonyme Namen', async () => {
    const stream = await createStream(server.port);
    const viewer = await connect(server.port);
    assert.equal((await viewer.emitWithAck('viewer:join', { code: 'I0I0I0' })).error, 'INVALID_CODE');
    const joined = await viewer.emitWithAck('viewer:join', { code: stream.code.toLowerCase(), name: '   ', avatar: '../../etc' });
    assert.equal(joined.ok, true);
    assert.match(joined.name, /^Zuschauer \d+$/);
    assert.match(joined.avatar, /^[A-Za-z0-9_-]{1,32}$/);
    assert.notEqual(joined.avatar, '../../etc');
  });
});

describe('Fester Link, Warteraum und Chat-Verlauf', () => {
  let server;
  const hostKey = 'K'.repeat(8) + crypto.randomBytes(18).toString('base64url');

  before(async () => {
    server = await startServer({ port: 0, host: '127.0.0.1', logLevel: 'silent', streamSecret: 'test-secret-1', hostGraceMs: 300 });
  });

  after(async () => {
    for (const socket of sockets) socket.disconnect();
    await server.close();
  });

  test('Gleicher PC-Schlüssel ergibt immer denselben Code – auch nach Server-Neustart', async () => {
    const host = await connect(server.port);
    const first = await host.emitWithAck('host:create', { name: 'PC', hostKey });
    assert.equal(first.ok, true);
    assert.equal(first.fixed, true);
    assert.match(first.code, /^[A-Z2-9]{6}$/);
    await host.emitWithAck('host:end', {});
    const second = await host.emitWithAck('host:create', { name: 'PC', hostKey });
    assert.equal(second.code, first.code);
    await host.emitWithAck('host:end', {});

    // Neuer Server mit demselben Geheimnis (z. B. nach Render-Neustart) -> gleicher Code
    const restarted = await startServer({ port: 0, host: '127.0.0.1', logLevel: 'silent', streamSecret: 'test-secret-1' });
    const other = await startServer({ port: 0, host: '127.0.0.1', logLevel: 'silent', streamSecret: 'anderes-geheimnis' });
    try {
      assert.equal(restarted.streamHub.deriveCode(hostKey), first.code);
      assert.notEqual(other.streamHub.deriveCode(hostKey), first.code);
    } finally {
      await restarted.close();
      await other.close();
    }

    // Ungültige Schlüssel -> zufälliger Code wie bisher
    const random = await host.emitWithAck('host:create', { name: 'PC', hostKey: 'zu-kurz' });
    assert.equal(random.fixed, false);
    await host.emitWithAck('host:end', {});
  });

  test('Handy mit offenem Link wartet und steigt automatisch ein, sobald der PC startet', async () => {
    const code = server.streamHub.deriveCode(hostKey);
    const viewer = await connect(server.port);
    const notFound = await viewer.emitWithAck('viewer:join', { code, viewerId: viewerId('Wartend'), name: 'Wartend' });
    assert.equal(notFound.error, 'STREAM_NOT_FOUND');
    const waiting = await viewer.emitWithAck('viewer:wait', { code: code.toLowerCase() });
    assert.deepEqual(waiting, { ok: true, live: false });
    assert.equal((await viewer.emitWithAck('viewer:wait', { code: 'xx' })).error, 'INVALID_CODE');

    const liveSeen = waitFor(viewer, 'stream-live');
    const host = await connect(server.port);
    await host.emitWithAck('host:create', { name: 'PC', hostKey });
    assert.deepEqual(await liveSeen, { code });

    const joined = await viewer.emitWithAck('viewer:join', { code, viewerId: viewerId('Wartend'), name: 'Wartend' });
    assert.equal(joined.ok, true);

    // Nach dem Beitritt keine Warteraum-Meldungen mehr
    await host.emitWithAck('host:end', {});
    const again = await connect(server.port);
    const other = await again.emitWithAck('host:create', { name: 'PC', hostKey });
    assert.equal(other.ok, true);
    await again.emitWithAck('host:end', {});
  });

  test('Neustart des PCs während des Streams: Stream wird übernommen, Handys bleiben drin', async () => {
    const oldHost = await connect(server.port);
    const created = await oldHost.emitWithAck('host:create', { name: 'PC', hostKey });
    const viewer = await connect(server.port);
    const joined = await viewer.emitWithAck('viewer:join', { code: created.code, viewerId: viewerId('Bleibt'), name: 'Bleibt' });
    assert.equal(joined.ok, true);

    const replaced = waitFor(oldHost, 'replaced');
    const newHost = await connect(server.port);
    const resumed = await newHost.emitWithAck('host:create', { name: 'PC neu', hostKey, allowControl: false });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.code, created.code);
    assert.deepEqual(resumed.viewers.map((entry) => entry.name), ['Bleibt']);
    assert.equal(resumed.allowControl, false);
    await replaced;

    // Fremder Schlüssel für einen belegten Code wird abgewiesen
    server.streams.get(created.code).hostKey = 'x'.repeat(40);
    const intruder = await connect(server.port);
    const taken = await intruder.emitWithAck('host:create', { name: 'Fremd', hostKey });
    assert.equal(taken.error, 'CODE_TAKEN');
    server.streams.get(created.code).hostKey = hostKey;
    await newHost.emitWithAck('host:end', {});
  });

  test('Chat vom letzten Mal wird wiederhergestellt (bereinigt)', async () => {
    const host = await connect(server.port);
    const history = [
      { type: 'user', from: { id: 'v-anna-1234', name: 'Anna', avatar: 'anna', role: 'viewer' }, text: 'Bis morgen!', ts: Date.now() - 86_400_000 },
      { type: 'user', from: { id: 'host', name: 'PC', avatar: 'pc', role: 'host' }, text: '  Gute Nacht\u0000  ', ts: Date.now() - 86_000_000 },
      { type: 'system', text: 'Anna schaut zu.', ts: Date.now() - 86_500_000 },
      { type: 'user', from: { id: '<script>', name: '<b>X</b>', avatar: '../../etc', role: 'admin' }, text: 'hallo', ts: Date.now() },
      { type: 'user', from: { id: 'v-zukunft', name: 'Zeitreise' }, text: 'aus der Zukunft', ts: Date.now() + 3_600_000 },
      { type: 'user', text: 'ohne Absender', ts: Date.now() },
      'kaputt',
    ];
    const created = await host.emitWithAck('host:create', { name: 'PC', hostKey, history });
    assert.equal(created.ok, true);
    const viewer = await connect(server.port);
    const joined = await viewer.emitWithAck('viewer:join', { code: created.code, viewerId: viewerId('Leser'), name: 'Leser' });
    const restored = joined.chat.filter((message) => message.history);
    assert.deepEqual(
      restored.map((message) => [message.from.name, message.text, message.from.role]),
      [
        ['Anna', 'Bis morgen!', 'viewer'],
        ['PC', 'Gute Nacht', 'host'],
        ['<b>X</b>', 'hallo', 'viewer'],
      ],
    );
    assert.equal(restored[2].from.id, 'gast');
    assert.equal(restored[2].from.avatar, 'gast');
    await host.emitWithAck('host:end', {});
  });
});

describe('Kurzer Link (Startseite zeigt den Stream des Besitzer-PCs)', () => {
  const keyA = 'A'.repeat(8) + crypto.randomBytes(18).toString('base64url');
  const keyB = 'B'.repeat(8) + crypto.randomBytes(18).toString('base64url');
  const opened = [];

  after(async () => {
    for (const socket of sockets) socket.disconnect();
    await Promise.all(opened.map((server) => server.close()));
  });

  async function freshServer(overrides = {}) {
    const server = await startServer({ port: 0, host: '127.0.0.1', logLevel: 'silent', streamSecret: 'kurz-geheim', ...overrides });
    opened.push(server);
    return server;
  }

  test('QR-Code auch für den kurzen Link', () => {
    assert.equal(sanitizeViewerUrl('https://watchiwithbestie.onrender.com'), 'https://watchiwithbestie.onrender.com/');
    assert.equal(sanitizeViewerUrl('https://watchiwithbestie.onrender.com/?x=1#y'), 'https://watchiwithbestie.onrender.com/');
    assert.equal(sanitizeViewerUrl('https://evil.example/phish'), null);
  });

  test('Erster PC mit festem Link bekommt die Startseite, wartende Handys steigen ein', async () => {
    const server = await freshServer();
    const viewer = await connect(server.port);
    assert.deepEqual(await viewer.emitWithAck('viewer:wait', { home: true }), { ok: true, home: true, code: null, live: false });

    // Stream ohne festen Link übernimmt die Startseite nicht
    const random = await createStream(server.port);
    assert.equal(random.created.home, false);

    const liveSeen = waitFor(viewer, 'stream-live');
    const owner = await createStream(server.port, { hostKey: keyA });
    assert.equal(owner.created.home, true);
    assert.deepEqual(await liveSeen, { code: owner.code, home: true });

    const late = await connect(server.port);
    assert.deepEqual(await late.emitWithAck('viewer:wait', { home: true }), { ok: true, home: true, code: owner.code, live: true });

    // Ein zweiter PC mit festem Link bekommt sie nicht – auch nicht, wenn der Besitzer pausiert
    await owner.host.emitWithAck('host:end', {});
    const second = await createStream(server.port, { hostKey: keyB });
    assert.equal(second.created.home, false);
    assert.deepEqual(await late.emitWithAck('viewer:wait', { home: true }), { ok: true, home: true, code: owner.code, live: false });

    // Besitzer startet wieder -> Startseite meldet ihn erneut
    const relive = waitFor(late, 'stream-live');
    const back = await createStream(server.port, { hostKey: keyA });
    assert.equal(back.created.home, true);
    assert.deepEqual(await relive, { code: owner.code, home: true });
  });

  test('HOME_CODE nagelt die Startseite auf einen PC fest', async () => {
    const helper = await freshServer();
    const codeB = helper.streamHub.deriveCode(keyB);
    const server = await freshServer({ homeCode: codeB.toLowerCase() });
    const first = await createStream(server.port, { hostKey: keyA });
    assert.equal(first.created.home, false, 'erster PC darf die festgelegte Startseite nicht übernehmen');
    const owner = await createStream(server.port, { hostKey: keyB });
    assert.equal(owner.created.home, true);
    assert.equal(owner.code, codeB);
  });
});

describe('Cloudflare-TURN', () => {
  let server;
  let mock;
  const requests = [];
  let failing = false;

  before(async () => {
    const http = await import('node:http');
    mock = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: JSON.parse(body || '{}') });
        if (failing) {
          res.writeHead(500);
          res.end();
          return;
        }
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            iceServers: [
              { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.cloudflare.com:443'] },
              {
                urls: [
                  'turn:turn.cloudflare.com:3478?transport=udp',
                  'turn:turn.cloudflare.com:3478?transport=tcp',
                  'turns:turn.cloudflare.com:5349?transport=tcp',
                  'turn:turn.cloudflare.com:443?transport=udp',
                  'turn:turn.cloudflare.com:80?transport=tcp',
                  'turns:turn.cloudflare.com:443?transport=tcp',
                ],
                username: 'cf-user',
                credential: 'cf-pass',
              },
            ],
          }),
        );
      });
    });
    await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
    server = await startServer({
      port: 0,
      host: '127.0.0.1',
      logLevel: 'silent',
      cfTurnKeyId: 'key-123',
      cfTurnApiToken: 'secret-token',
      cfTurnApiBase: `http://127.0.0.1:${mock.address().port}`,
    });
  });

  after(async () => {
    for (const socket of sockets) socket.disconnect();
    await server.close();
    await new Promise((resolve) => mock.close(resolve));
  });

  test('Host und Handys bekommen Cloudflare-TURN, abgefragt nur einmal', async () => {
    const host = await connect(server.port);
    const created = await host.emitWithAck('host:create', { name: 'PC' });
    const turn = created.iceServers.find((entry) => entry.username === 'cf-user');
    assert.ok(turn, JSON.stringify(created.iceServers));
    assert.equal(turn.credential, 'cf-pass');
    assert.deepEqual(turn.urls, [
      'turn:turn.cloudflare.com:3478?transport=udp',
      'turn:turn.cloudflare.com:80?transport=tcp',
      'turns:turn.cloudflare.com:443?transport=tcp',
    ]);

    for (const name of ['A', 'B']) {
      const viewer = await connect(server.port);
      const joined = await viewer.emitWithAck('viewer:join', { code: created.code, viewerId: viewerId(name), name });
      assert.ok(joined.iceServers.some((entry) => entry.username === 'cf-user'));
    }
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, 'POST');
    assert.equal(requests[0].url, '/v1/turn/keys/key-123/credentials/generate-ice-servers');
    assert.equal(requests[0].auth, 'Bearer secret-token');
    assert.equal(requests[0].body.ttl, 86400);

    const info = await (await fetch(`http://127.0.0.1:${server.port}/api/info`)).json();
    assert.equal(info.turn, true);
    assert.equal(info.turnProvider, 'cloudflare');
    await host.emitWithAck('host:end', {});
  });

  test('Fällt Cloudflare aus, läuft der Stream trotzdem (ohne Relay)', async () => {
    const { createIceProvider } = await import('../stream.js');
    failing = true;
    const provider = createIceProvider(
      { ...server.config, cfTurnApiBase: `http://127.0.0.1:${mock.address().port}` },
      { log: { warn() {} } },
    );
    const servers = await provider.get('x');
    assert.ok(servers.length >= 1, 'STUN bleibt');
    assert.ok(servers.every((entry) => !entry.username));
    failing = false;
  });
});

describe('Handy-Stream bei eingeschränkten CORS-Origins', () => {
  let server;

  before(async () => {
    server = await startServer({ port: 0, host: '127.0.0.1', logLevel: 'silent', corsOrigins: ['chrome-extension://*'] });
  });

  after(async () => {
    await server.close();
  });

  test('Zuschauer-Seite (gleicher Origin) darf verbinden, fremde Seiten nicht', async () => {
    const origin = `http://127.0.0.1:${server.port}`;
    const sameOrigin = await connect(server.port, { extraHeaders: { Origin: origin } });
    assert.equal(sameOrigin.connected, true);
    sameOrigin.disconnect();

    await assert.rejects(connect(server.port, { extraHeaders: { Origin: 'https://evil.example' } }));

    const extension = await connect(server.port, { extraHeaders: { Origin: 'chrome-extension://abcdefghijklmnop' } });
    assert.equal(extension.connected, true);
    extension.disconnect();
  });
});
