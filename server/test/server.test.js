import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { io as connectClient } from 'socket.io-client';
import { startServer, ROOM_CODE_ALPHABET } from '../server.js';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_LIB = path.resolve(here, '../../extension/lib/socket.io.min.js');

const sockets = new Set();

function connect(port, options = {}) {
  const socket = connectClient(`http://127.0.0.1:${port}`, {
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

function expectSilence(socket, event, ms = 250) {
  return new Promise((resolve, reject) => {
    const handler = (data) => {
      clearTimeout(timer);
      reject(new Error(`Unerwartetes Event "${event}": ${JSON.stringify(data)}`));
    };
    const timer = setTimeout(() => {
      socket.off(event, handler);
      resolve();
    }, ms);
    socket.on(event, handler);
  });
}

const id = (name) => `test-${name}-${Math.random().toString(36).slice(2, 10)}`;

async function createParty(port) {
  const host = await connect(port);
  const guest = await connect(port);
  const hostId = id('host');
  const guestId = id('guest');
  const created = await host.emitWithAck('create-room', { nickname: 'Alice', clientId: hostId });
  assert.equal(created.ok, true);
  const joinedEvent = waitFor(host, 'user-joined');
  const joined = await guest.emitWithAck('join-room', { roomCode: created.roomCode, nickname: 'Bob', clientId: guestId });
  assert.equal(joined.ok, true);
  await joinedEvent;
  return { host, guest, hostId, guestId, roomCode: created.roomCode, created, joined };
}

describe('Watch-Party Server', () => {
  let server;

  before(async () => {
    server = await startServer({
      port: 0,
      host: '127.0.0.1',
      logLevel: 'silent',
      reconnectGraceMs: 400,
      maxBufferingMs: 1500,
      syncGuardMs: 100,
    });
  });

  after(async () => {
    for (const socket of sockets) socket.disconnect();
    await server.close();
  });

  test('Health-Endpoint liefert Status, helmet-Header und CORS', async () => {
    const response = await fetch(`http://127.0.0.1:${server.port}/health`, {
      headers: { Origin: 'chrome-extension://abcdefghijklmnop' },
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.status, 'ok');
    assert.equal(typeof body.serverTime, 'number');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.ok(response.headers.get('content-security-policy'));
    assert.equal(response.headers.get('access-control-allow-origin'), 'chrome-extension://abcdefghijklmnop');
  });

  test('Socket.io-Handshake trägt helmet-Header', async () => {
    const response = await fetch(`http://127.0.0.1:${server.port}/socket.io/?EIO=4&transport=polling`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  });

  test('create-room erzeugt 6-stelligen Code aus dem Alphabet', async () => {
    const socket = await connect(server.port);
    const result = await socket.emitWithAck('create-room', { nickname: '  Max  ', clientId: id('c') });
    assert.equal(result.ok, true);
    assert.equal(result.isHost, true);
    assert.equal(result.roomCode.length, 6);
    for (const char of result.roomCode) assert.ok(ROOM_CODE_ALPHABET.includes(char));
    assert.equal(result.room.users[0].nickname, 'Max');
    assert.equal(result.room.video.isPlaying, false);
    socket.disconnect();
  });

  test('join-room validiert Codes', async () => {
    const socket = await connect(server.port);
    const invalid = await socket.emitWithAck('join-room', { roomCode: 'abc', nickname: 'X', clientId: id('x') });
    assert.equal(invalid.error, 'INVALID_CODE');
    const missing = await socket.emitWithAck('join-room', { roomCode: 'ZZZZZZ', nickname: 'X', clientId: id('x') });
    assert.equal(missing.error, 'ROOM_NOT_FOUND');
    socket.disconnect();
  });

  test('time-sync liefert Serverzeit', async () => {
    const socket = await connect(server.port);
    const before = Date.now();
    const result = await socket.emitWithAck('time-sync', {});
    assert.equal(result.ok, true);
    assert.ok(result.serverTime >= before - 5 && result.serverTime <= Date.now() + 5);
    socket.disconnect();
  });

  test('sync-event geht nur an die anderen und aktualisiert den Raum', async () => {
    const { host, guest } = await createParty(server.port);
    const received = waitFor(guest, 'sync-event');
    const silence = expectSilence(host, 'sync-event');
    const ack = await host.emitWithAck('sync-event', { action: 'play', currentTime: 42.5, timestamp: Date.now() });
    assert.equal(ack.ok, true);
    const event = await received;
    await silence;
    assert.equal(event.action, 'play');
    assert.equal(event.video.isPlaying, true);
    assert.equal(event.video.currentTime, 42.5);
    assert.equal(event.from.nickname, 'Alice');

    const seek = waitFor(host, 'sync-event');
    await guest.emitWithAck('sync-event', { action: 'seek', currentTime: 100, timestamp: Date.now() });
    const seekEvent = await seek;
    assert.equal(seekEvent.action, 'seek');
    assert.equal(seekEvent.video.currentTime, 100);
    assert.equal(seekEvent.video.isPlaying, true);

    const bad = await guest.emitWithAck('sync-event', { action: 'explode', currentTime: 1 });
    assert.equal(bad.error, 'INVALID_PAYLOAD');
  });

  test('heartbeat nur vom Host, wird an Gäste verteilt', async () => {
    const { host, guest } = await createParty(server.port);
    await host.emitWithAck('sync-event', { action: 'play', currentTime: 10, timestamp: Date.now() });

    const tooEarly = await host.emitWithAck('heartbeat', { currentTime: 10.1, isPlaying: true, timestamp: Date.now() });
    assert.equal(tooEarly.ignored, 'RECENT_SYNC');
    await new Promise((resolve) => setTimeout(resolve, 150));

    const denied = await guest.emitWithAck('heartbeat', { currentTime: 10, isPlaying: true, timestamp: Date.now() });
    assert.equal(denied.error, 'NOT_HOST');

    const mismatch = await host.emitWithAck('heartbeat', { currentTime: 11, isPlaying: false, timestamp: Date.now() });
    assert.equal(mismatch.ignored, 'STATE_MISMATCH');

    const beat = waitFor(guest, 'heartbeat');
    const ok = await host.emitWithAck('heartbeat', { currentTime: 12.25, isPlaying: true, timestamp: Date.now() });
    assert.equal(ok.ok, true);
    assert.equal(ok.ignored, undefined);
    const event = await beat;
    assert.equal(event.video.currentTime, 12.25);
    assert.equal(event.video.isPlaying, true);
  });

  test('Chat, Typing und Reactions', async () => {
    const { host, guest } = await createParty(server.port);

    const typing = waitFor(host, 'typing');
    await guest.emitWithAck('typing', { isTyping: true });
    assert.deepEqual((await typing).isTyping, true);

    const hostMessage = waitFor(host, 'chat-message', { filter: (m) => m.type === 'user' });
    const guestMessage = waitFor(guest, 'chat-message', { filter: (m) => m.type === 'user' });
    const ack = await guest.emitWithAck('chat-message', { text: '  Hallo\nWelt <b>!</b>  ' });
    assert.equal(ack.ok, true);
    const [m1, m2] = await Promise.all([hostMessage, guestMessage]);
    assert.equal(m1.text, 'Hallo Welt <b>!</b>');
    assert.equal(m1.nickname, 'Bob');
    assert.equal(m1.id, m2.id);

    const empty = await guest.emitWithAck('chat-message', { text: '   ' });
    assert.equal(empty.error, 'EMPTY_MESSAGE');

    const reaction = waitFor(host, 'reaction');
    await guest.emitWithAck('send-reaction', { emoji: '😂' });
    assert.equal((await reaction).emoji, '😂');
    const invalid = await guest.emitWithAck('send-reaction', { emoji: '<script>' });
    assert.equal(invalid.error, 'INVALID_REACTION');
  });

  test('Chat-Verlauf wird beim Beitritt geliefert', async () => {
    const { host, roomCode } = await createParty(server.port);
    await host.emitWithAck('chat-message', { text: 'Popcorn bereit?' });
    const late = await connect(server.port);
    const joined = await late.emitWithAck('join-room', { roomCode, nickname: 'Carla', clientId: id('late') });
    assert.ok(joined.chatHistory.some((m) => m.text === 'Popcorn bereit?'));
    assert.equal(joined.room.users.length, 3);
  });

  test('Buffering friert den Raum-Takt ein und gibt ihn wieder frei', async () => {
    const { host, guest } = await createParty(server.port);
    await host.emitWithAck('sync-event', { action: 'play', currentTime: 50, timestamp: Date.now() });

    const frozen = waitFor(host, 'buffer-update');
    await guest.emitWithAck('buffer-state', { isBuffering: true, currentTime: 49.5 });
    const update = await frozen;
    assert.equal(update.bufferingUsers.length, 1);
    assert.equal(update.bufferingUsers[0].nickname, 'Bob');
    assert.equal(update.video.holdForBuffering, true);
    assert.equal(update.video.currentTime, 49.5, 'Takt friert auf Position des Buffernden ein');

    const ignored = await host.emitWithAck('heartbeat', { currentTime: 80, isPlaying: true, timestamp: Date.now() });
    assert.equal(ignored.ignored, 'BUFFERING');

    const released = waitFor(host, 'buffer-update');
    await guest.emitWithAck('buffer-state', { isBuffering: false });
    const after = await released;
    assert.equal(after.bufferingUsers.length, 0);
    assert.equal(after.video.holdForBuffering, false);
    assert.equal(after.video.currentTime, 49.5);
    assert.equal(after.video.isPlaying, true);
  });

  test('Buffering-Timeout verhindert Dauerblockade', async () => {
    const { host, guest } = await createParty(server.port);
    await guest.emitWithAck('buffer-state', { isBuffering: true });
    const cleared = await waitFor(host, 'buffer-update', {
      timeout: 3000,
      filter: (u) => u.bufferingUsers.length === 0,
    });
    assert.equal(cleared.bufferingUsers.length, 0);
  });

  test('Reconnect mit gleicher clientId stellt den Platz wieder her', async () => {
    const { host, guest, guestId, roomCode } = await createParty(server.port);
    guest.disconnect();
    await waitFor(host, 'users-update', { filter: (u) => u.users.some((x) => x.clientId === guestId && !x.connected) });
    const back = await connect(server.port);
    const silence = expectSilence(host, 'user-joined', 300);
    const result = await back.emitWithAck('join-room', { roomCode, nickname: 'Bob', clientId: guestId });
    assert.equal(result.ok, true);
    assert.equal(result.rejoined, true);
    await silence;
  });

  test('Timeout nach Verbindungsverlust entfernt Nutzer und überträgt Host', async () => {
    const { host, guest, guestId } = await createParty(server.port);
    const hostChanged = waitFor(guest, 'host-changed', { timeout: 3000 });
    host.disconnect();
    const event = await hostChanged;
    assert.equal(event.hostClientId, guestId);
    const beat = await guest.emitWithAck('heartbeat', { currentTime: 1, isPlaying: false, timestamp: Date.now() });
    assert.equal(beat.ok, true);
  });

  test('leave-room überträgt Host sofort', async () => {
    const { host, guest, guestId } = await createParty(server.port);
    const left = waitFor(guest, 'user-left');
    const hostChanged = waitFor(guest, 'host-changed');
    await host.emitWithAck('leave-room', {});
    assert.equal((await left).nickname, 'Alice');
    assert.equal((await hostChanged).hostClientId, guestId);
  });

  test('video-changed akzeptiert nur unterstützte Streaming-URLs', async () => {
    const { host, guest } = await createParty(server.port);
    const bad = await host.emitWithAck('video-changed', { videoUrl: 'javascript:alert(1)' });
    assert.equal(bad.error, 'INVALID_URL');
    const evil = await host.emitWithAck('video-changed', { videoUrl: 'https://netflix.com.evil.example/watch/1' });
    assert.equal(evil.error, 'INVALID_URL');

    const changed = waitFor(guest, 'video-changed');
    const ok = await host.emitWithAck('video-changed', {
      videoUrl: 'https://www.netflix.com/watch/80100172?trackId=1#x',
      currentTime: 0,
      isPlaying: true,
      timestamp: Date.now(),
    });
    assert.equal(ok.ok, true);
    const event = await changed;
    assert.equal(event.video.videoUrl, 'https://www.netflix.com/watch/80100172?trackId=1');
    assert.equal(event.from.nickname, 'Alice');
  });

  test('Rate-Limit greift bei Reaction-Spam', async () => {
    const { guest } = await createParty(server.port);
    const results = await Promise.all(
      Array.from({ length: 30 }, () => guest.emitWithAck('send-reaction', { emoji: '❤️' })),
    );
    assert.ok(results.some((r) => r.error === 'RATE_LIMITED'));
  });

  test('Mitgelieferte Extension-Lib (lib/socket.io.min.js) verbindet sich per WebSocket', { skip: !existsSync(EXTENSION_LIB) }, async () => {
    const bundled = require(EXTENSION_LIB);
    const socket = bundled.io(`http://127.0.0.1:${server.port}`, { transports: ['websocket'], reconnection: false });
    sockets.add(socket);
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('connect_error', reject);
    });
    const result = await socket.emitWithAck('time-sync', {});
    assert.equal(result.ok, true);
    socket.disconnect();
  });
});

describe('Origin-Beschränkung', () => {
  let server;

  before(async () => {
    server = await startServer({
      port: 0,
      host: '127.0.0.1',
      logLevel: 'silent',
      corsOrigins: ['chrome-extension://*'],
    });
  });

  after(async () => {
    await server.close();
  });

  test('fremde Origins werden auch für WebSockets abgewiesen', async () => {
    await assert.rejects(connect(server.port, { extraHeaders: { Origin: 'https://evil.example' } }));
    const ok = await connect(server.port, { extraHeaders: { Origin: 'chrome-extension://abcdefghijklmnop' } });
    assert.ok(ok.connected);
    ok.disconnect();
  });
});
