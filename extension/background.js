/**
 * Watch Party – Service Worker (Manifest V3)
 *
 * - Hält die EINZIGE Socket.io-Verbindung zum Backend (WebSocket-Transport).
 *   Dadurch greifen weder die CSP von Netflix/Prime noch Mixed-Content- oder
 *   Local-Network-Sperren der Webseite.
 * - Persistiert Raum & Einstellungen in chrome.storage.local, damit der Raum
 *   Neuladen, Folgenwechsel und Service-Worker-Neustarts übersteht
 *   (automatischer Rejoin mit derselben clientId).
 * - Rechnet Zeitstempel per NTP-artigem Clock-Sync zwischen lokaler Uhr und
 *   Serveruhr um, damit Drift-Berechnungen über Rechnergrenzen hinweg stimmen.
 * - Vermittelt zwischen Content-Scripts (Ports) und Popup (runtime messages).
 */
importScripts('lib/socket.io.min.js');

/* global io */

// Öffentlicher Server auf Render (render.yaml: Dienst "watchiwithbestie").
const DEFAULT_SERVER_URL = 'https://watchiwithbestie.onrender.com';
// Früherer Standard: einmalig auf den öffentlichen Server umstellen.
const LEGACY_DEFAULT_SERVER_URL = 'http://localhost:3000';
const CONTENT_PORT_NAME = 'watchparty-content';
const SUPPORTED_HOSTS = ['netflix.com', 'primevideo.com', 'amazon.de', 'youtube.com', 'hbomax.com', 'max.com'];
const CONTENT_MATCHES = [
  '*://*.netflix.com/*',
  '*://*.amazon.de/*',
  '*://*.primevideo.com/*',
  '*://*.youtube.com/*',
  '*://*.hbomax.com/*',
  '*://*.max.com/*',
];
const CHAT_HISTORY_LIMIT = 100;
const CONNECT_TIMEOUT_MS = 60000; // Render Free braucht für einen Kaltstart bis zu ~50 s
const ACK_TIMEOUT_MS = 8000;
const IDLE_DISCONNECT_MS = 5 * 60 * 1000;
const CLOCK_RESYNC_MS = 60 * 1000;
const PENDING_SYNC_MAX_AGE_MS = 30 * 1000;

/* ------------------------------------------------------------------ */
/* Zustand                                                             */
/* ------------------------------------------------------------------ */

const settings = {
  serverUrl: DEFAULT_SERVER_URL,
  nickname: '',
  clientId: '',
  muted: false,
};

const state = {
  /** Persistiert: { roomCode, isHost, tabId, joinedAt } */
  room: null,
  /** Flüchtig: { hostClientId, users, video, bufferingUsers, chatHistory } */
  roomData: null,
  socket: null,
  socketUrl: null,
  connection: 'disconnected', // disconnected | connecting | connected | reconnecting | error
  lastError: null,
  clockOffset: 0, // serverTime - localTime
  clockRtt: null,
  clockTimer: null,
  clockPromise: Promise.resolve(),
  idleTimer: null,
  pendingSync: null,
  rejoinPromise: null,
  /** @type {Map<chrome.runtime.Port, {tabId: number|undefined, frameId: number|undefined}>} */
  ports: new Map(),
};

/* ------------------------------------------------------------------ */
/* Hilfsfunktionen                                                     */
/* ------------------------------------------------------------------ */

function generateClientId() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function normalizeServerUrl(value) {
  if (typeof value !== 'string') return null;
  let raw = value.trim();
  if (!raw) return null;
  if (!/^https?:\/\//i.test(raw)) raw = `${/^(localhost|127\.|\[::1\])/i.test(raw) ? 'http' : 'https'}://${raw}`;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

function sanitizeNickname(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim().slice(0, 24);
}

function isSupportedUrl(value) {
  if (typeof value !== 'string') return false;
  try {
    const host = new URL(value).hostname.toLowerCase();
    return SUPPORTED_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`));
  } catch {
    return false;
  }
}

function toServerTime(localTimestamp) {
  return Math.round(localTimestamp + state.clockOffset);
}

/** Video-State des Servers mit lokal gültigem Zeitstempel anreichern. */
function toLocalVideo(video) {
  if (!video) return null;
  return { ...video, lastUpdatedLocal: Math.round(video.lastUpdated - state.clockOffset) };
}

function connectionErrorMessage(error) {
  const message = error && error.message ? error.message : String(error || '');
  if (/websocket error|xhr poll error|timeout/i.test(message)) {
    return `Server nicht erreichbar (${settings.serverUrl}).`;
  }
  return message || 'Unbekannter Verbindungsfehler.';
}

async function persistRoom() {
  if (state.room) await chrome.storage.local.set({ room: state.room });
  else await chrome.storage.local.remove('room');
}

async function tabExists(tabId) {
  if (typeof tabId !== 'number') return false;
  try {
    await chrome.tabs.get(tabId);
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* Initialisierung                                                     */
/* ------------------------------------------------------------------ */

async function init() {
  const stored = await chrome.storage.local.get(['serverUrl', 'nickname', 'clientId', 'muted', 'room', 'serverUrlMigrated']);
  if (!stored.serverUrlMigrated) {
    // Wer noch den alten Standard (localhost) eingetragen hat, bekommt einmalig den öffentlichen Server.
    if (normalizeServerUrl(stored.serverUrl) === LEGACY_DEFAULT_SERVER_URL) delete stored.serverUrl;
    await chrome.storage.local.set({ serverUrlMigrated: true });
  }
  settings.serverUrl = normalizeServerUrl(stored.serverUrl) || DEFAULT_SERVER_URL;
  settings.nickname = sanitizeNickname(stored.nickname);
  settings.muted = stored.muted === true;
  settings.clientId = typeof stored.clientId === 'string' && stored.clientId.length >= 8 ? stored.clientId : generateClientId();
  if (stored.clientId !== settings.clientId) await chrome.storage.local.set({ clientId: settings.clientId });
  if (!stored.serverUrl) await chrome.storage.local.set({ serverUrl: settings.serverUrl });

  if (stored.room && typeof stored.room.roomCode === 'string') {
    state.room = stored.room;
    ensureSocket();
  }
  updateBadge();
  refreshStreamStatus().catch(() => {});
}

const ready = init().catch((error) => console.error('[WatchParty] Init fehlgeschlagen', error));

/* ------------------------------------------------------------------ */
/* Socket-Verwaltung                                                   */
/* ------------------------------------------------------------------ */

function setConnection(next, error = null) {
  const changed = state.connection !== next || state.lastError !== error;
  state.connection = next;
  state.lastError = error;
  if (changed) {
    updateBadge();
    broadcastState();
  }
}

function teardownSocket() {
  clearInterval(state.clockTimer);
  state.clockTimer = null;
  if (state.socket) {
    state.socket.removeAllListeners();
    state.socket.io.removeAllListeners();
    state.socket.disconnect();
  }
  state.socket = null;
  state.socketUrl = null;
}

function ensureSocket() {
  cancelIdleDisconnect();
  if (state.socket && state.socketUrl === settings.serverUrl) {
    if (!state.socket.connected && !state.socket.active) {
      setConnection('connecting');
      state.socket.connect();
    }
    return state.socket;
  }

  teardownSocket();
  const socket = io(settings.serverUrl, {
    // Service Worker haben kein XMLHttpRequest -> ausschließlich WebSocket.
    transports: ['websocket'],
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 8000,
    randomizationFactor: 0.4,
    timeout: 20000,
  });
  state.socket = socket;
  state.socketUrl = settings.serverUrl;
  setConnection('connecting');

  socket.on('connect', () => {
    handleConnect().catch((error) => console.error('[WatchParty] Fehler nach Connect', error));
  });

  socket.on('disconnect', (reason) => {
    if (reason === 'io client disconnect') setConnection('disconnected');
    else setConnection('reconnecting', 'Verbindung unterbrochen – verbinde neu …');
  });

  socket.on('connect_error', (error) => {
    setConnection(socket.active ? 'reconnecting' : 'error', connectionErrorMessage(error));
  });

  registerServerEvents(socket);
  return socket;
}

async function handleConnect() {
  setConnection('connected');
  state.clockPromise = syncClock().catch(() => {});
  await state.clockPromise;
  clearInterval(state.clockTimer);
  state.clockTimer = setInterval(() => {
    syncClock().catch(() => {});
  }, CLOCK_RESYNC_MS);
  if (state.room) await rejoinRoom();
  broadcastState();
}

function waitForConnection(timeoutMs = CONNECT_TIMEOUT_MS) {
  const socket = ensureSocket();
  if (socket.connected) return Promise.resolve(socket);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(state.lastError || `Server nicht erreichbar (${settings.serverUrl}).`));
    }, timeoutMs);
    const onConnect = () => {
      cleanup();
      resolve(socket);
    };
    function cleanup() {
      clearTimeout(timer);
      socket.off('connect', onConnect);
    }
    socket.on('connect', onConnect);
  });
}

async function emitWithAck(event, payload, timeoutMs = ACK_TIMEOUT_MS) {
  const socket = state.socket;
  if (!socket || !socket.connected) {
    return { ok: false, error: 'OFFLINE', message: 'Keine Verbindung zum Server.' };
  }
  try {
    return await socket.timeout(timeoutMs).emitWithAck(event, payload);
  } catch {
    return { ok: false, error: 'TIMEOUT', message: 'Der Server antwortet nicht.' };
  }
}

/** NTP-artiger Abgleich: Messung mit kleinster Round-Trip-Time gewinnt. */
async function syncClock(samples = 5) {
  let best = null;
  for (let i = 0; i < samples; i += 1) {
    const t0 = Date.now();
    const response = await emitWithAck('time-sync', {}, 3000);
    const t1 = Date.now();
    if (!response || !response.ok || typeof response.serverTime !== 'number') continue;
    const rtt = t1 - t0;
    const offset = response.serverTime - (t0 + t1) / 2;
    if (!best || rtt < best.rtt) best = { rtt, offset };
  }
  if (best) {
    state.clockOffset = best.offset;
    state.clockRtt = best.rtt;
  }
}

function scheduleIdleDisconnect() {
  if (state.ports.size > 0) return;
  cancelIdleDisconnect();
  state.idleTimer = setTimeout(() => {
    if (state.ports.size === 0 && state.socket) {
      console.info('[WatchParty] Kein Streaming-Tab offen – trenne Verbindung (Raum bleibt gespeichert).');
      teardownSocket();
      setConnection('disconnected');
    }
  }, IDLE_DISCONNECT_MS);
}

function cancelIdleDisconnect() {
  clearTimeout(state.idleTimer);
  state.idleTimer = null;
}

/* ------------------------------------------------------------------ */
/* Raum-Logik                                                          */
/* ------------------------------------------------------------------ */

function applyJoinResponse(response) {
  const snapshot = response.room;
  state.roomData = {
    hostClientId: snapshot.hostClientId,
    users: snapshot.users || [],
    bufferingUsers: snapshot.bufferingUsers || [],
    video: snapshot.video,
    chatHistory: Array.isArray(response.chatHistory) ? response.chatHistory.slice(-CHAT_HISTORY_LIMIT) : [],
  };
  if (response.clientId && response.clientId !== settings.clientId) {
    settings.clientId = response.clientId;
    chrome.storage.local.set({ clientId: settings.clientId });
  }
  state.room.isHost = snapshot.hostClientId === settings.clientId;
}

async function rejoinRoom() {
  if (!state.room) return;
  if (state.rejoinPromise) return state.rejoinPromise;
  state.rejoinPromise = (async () => {
    const response = await emitWithAck('join-room', {
      roomCode: state.room.roomCode,
      nickname: settings.nickname || 'Gast',
      clientId: settings.clientId,
    });
    if (response.ok) {
      applyJoinResponse(response);
      await persistRoom();
      await replayPendingSync();
      updateBadge();
      broadcastState();
      return;
    }
    if (response.error === 'ROOM_NOT_FOUND' || response.error === 'ROOM_FULL' || response.error === 'INVALID_CODE') {
      const message =
        response.error === 'ROOM_FULL'
          ? 'Der Raum ist inzwischen voll.'
          : `Raum ${state.room.roomCode} existiert nicht mehr (abgelaufen oder Server neu gestartet).`;
      broadcastToPorts({ type: 'room-closed', message });
      notifyPopup({ type: 'room-closed', message });
      await clearRoom();
      return;
    }
    console.warn('[WatchParty] Rejoin fehlgeschlagen', response);
  })().finally(() => {
    state.rejoinPromise = null;
  });
  return state.rejoinPromise;
}

async function replayPendingSync() {
  const pending = state.pendingSync;
  state.pendingSync = null;
  if (!pending || Date.now() - pending.queuedAt > PENDING_SYNC_MAX_AGE_MS) return;
  const payload = { ...pending.payload, timestamp: toServerTime(pending.payload.timestamp) };
  const response = await emitWithAck('sync-event', payload);
  if (response.ok && response.video && state.roomData) state.roomData.video = response.video;
}

async function clearRoom() {
  state.room = null;
  state.roomData = null;
  state.pendingSync = null;
  await persistRoom();
  updateBadge();
  broadcastState();
}

async function saveSettings({ nickname, serverUrl }) {
  const updates = {};
  if (typeof nickname === 'string') {
    const clean = sanitizeNickname(nickname);
    if (clean !== settings.nickname) {
      settings.nickname = clean;
      updates.nickname = clean;
      if (state.room && state.socket?.connected && clean) {
        emitWithAck('update-nickname', { nickname: clean }).catch(() => {});
      }
    }
  }
  if (typeof serverUrl === 'string') {
    const clean = normalizeServerUrl(serverUrl);
    if (!clean) throw new Error('Ungültige Server-URL. Beispiel: https://mein-server.onrender.com');
    if (clean !== settings.serverUrl) {
      if (state.room) throw new Error('Verlasse zuerst den Raum, um den Server zu wechseln.');
      settings.serverUrl = clean;
      updates.serverUrl = clean;
      teardownSocket();
      setConnection('disconnected');
    }
  }
  if (Object.keys(updates).length) await chrome.storage.local.set(updates);
  broadcastState();
}

async function createRoom({ nickname, serverUrl, tabId }) {
  await saveSettings({ nickname, serverUrl });
  if (!settings.nickname) throw new Error('Bitte gib einen Nickname ein.');
  await waitForConnection();
  await state.clockPromise;
  if (state.room) await leaveRoom({ notifyServer: true });

  const response = await emitWithAck('create-room', {
    nickname: settings.nickname,
    clientId: settings.clientId,
  });
  if (!response.ok) throw new Error(response.message || 'Raum konnte nicht erstellt werden.');

  state.room = { roomCode: response.roomCode, isHost: true, tabId: tabId ?? null, joinedAt: Date.now() };
  applyJoinResponse(response);
  await persistRoom();
  if (typeof tabId === 'number') await ensureContentScript(tabId);
  updateBadge();
  broadcastState();
  return publicState(tabId);
}

async function joinRoom({ roomCode, nickname, serverUrl, tabId }) {
  await saveSettings({ nickname, serverUrl });
  if (!settings.nickname) throw new Error('Bitte gib einen Nickname ein.');
  const code = typeof roomCode === 'string' ? roomCode.toUpperCase().replace(/[^A-Z0-9]/g, '') : '';
  if (code.length !== 6) throw new Error('Der Raum-Code hat 6 Zeichen.');
  await waitForConnection();
  await state.clockPromise;
  if (state.room && state.room.roomCode !== code) await leaveRoom({ notifyServer: true });

  const response = await emitWithAck('join-room', {
    roomCode: code,
    nickname: settings.nickname,
    clientId: settings.clientId,
  });
  if (!response.ok) throw new Error(response.message || 'Beitritt fehlgeschlagen.');

  state.room = { roomCode: response.roomCode, isHost: false, tabId: tabId ?? null, joinedAt: Date.now() };
  applyJoinResponse(response);
  await persistRoom();
  if (typeof tabId === 'number') await ensureContentScript(tabId);
  updateBadge();
  broadcastState();
  return publicState(tabId);
}

async function leaveRoom({ notifyServer = true } = {}) {
  if (notifyServer && state.socket?.connected && state.room) {
    await emitWithAck('leave-room', {}, 3000);
  }
  await clearRoom();
}

async function claimTab(tabId, { force = false } = {}) {
  if (!state.room || typeof tabId !== 'number') return false;
  if (state.room.tabId === tabId) return true;
  const currentAlive = await tabExists(state.room.tabId);
  if (!force && currentAlive) return false;
  state.room.tabId = tabId;
  await persistRoom();
  broadcastState();
  return true;
}

/* ------------------------------------------------------------------ */
/* Server-Events -> Content-Scripts                                    */
/* ------------------------------------------------------------------ */

function updateUsers({ users, hostClientId, bufferingUsers }) {
  if (!state.roomData) return;
  if (Array.isArray(users)) state.roomData.users = users;
  if (Array.isArray(bufferingUsers)) state.roomData.bufferingUsers = bufferingUsers;
  if (typeof hostClientId === 'string') state.roomData.hostClientId = hostClientId;
  if (state.room) {
    const isHost = state.roomData.hostClientId === settings.clientId;
    if (state.room.isHost !== isHost) {
      state.room.isHost = isHost;
      persistRoom();
    }
  }
  updateBadge();
}

function registerServerEvents(socket) {
  socket.on('sync-event', (data) => {
    if (!state.roomData) return;
    state.roomData.video = data.video;
    broadcastToParty({ type: 'sync-event', action: data.action, video: toLocalVideo(data.video), from: data.from });
  });

  socket.on('heartbeat', (data) => {
    if (!state.roomData) return;
    state.roomData.video = data.video;
    broadcastToParty({ type: 'heartbeat', video: toLocalVideo(data.video) });
  });

  socket.on('buffer-update', (data) => {
    if (!state.roomData) return;
    state.roomData.video = data.video;
    updateUsers({ users: data.users, bufferingUsers: data.bufferingUsers });
    broadcastToParty({
      type: 'buffer-update',
      bufferingUsers: data.bufferingUsers,
      users: data.users,
      video: toLocalVideo(data.video),
    });
  });

  socket.on('video-changed', (data) => {
    if (!state.roomData) return;
    state.roomData.video = data.video;
    broadcastToParty({ type: 'video-changed', video: toLocalVideo(data.video), from: data.from });
  });

  socket.on('chat-message', (message) => {
    if (!state.roomData) return;
    state.roomData.chatHistory.push(message);
    if (state.roomData.chatHistory.length > CHAT_HISTORY_LIMIT) state.roomData.chatHistory.shift();
    broadcastToParty({ type: 'chat-message', message });
  });

  socket.on('reaction', (reaction) => {
    broadcastToParty({ type: 'reaction', reaction });
  });

  socket.on('typing', (data) => {
    broadcastToParty({ type: 'typing', ...data });
  });

  const onUsersChanged = (event) => (data) => {
    updateUsers(data);
    broadcastToParty({
      type: 'users',
      event,
      users: state.roomData ? state.roomData.users : [],
      hostClientId: state.roomData ? state.roomData.hostClientId : null,
      bufferingUsers: state.roomData ? state.roomData.bufferingUsers : [],
      isHost: Boolean(state.room && state.room.isHost),
      user: data.user || null,
      nickname: data.nickname || null,
    });
    broadcastState();
  };
  socket.on('user-joined', onUsersChanged('user-joined'));
  socket.on('user-left', onUsersChanged('user-left'));
  socket.on('users-update', onUsersChanged('users-update'));
  socket.on('host-changed', onUsersChanged('host-changed'));

  socket.on('session-replaced', () => {
    console.warn('[WatchParty] Sitzung wurde durch eine neuere Verbindung ersetzt.');
  });
}

/* ------------------------------------------------------------------ */
/* Ports (Content-Scripts)                                             */
/* ------------------------------------------------------------------ */

function publicState(tabId) {
  const room = state.room;
  const data = state.roomData;
  return {
    connection: state.connection,
    lastError: state.lastError,
    serverUrl: settings.serverUrl,
    muted: settings.muted,
    clockRtt: state.clockRtt,
    self: { clientId: settings.clientId, nickname: settings.nickname },
    room: room
      ? {
          roomCode: room.roomCode,
          isHost: room.isHost,
          partyTabId: room.tabId ?? null,
          isPartyTab: typeof tabId === 'number' && room.tabId === tabId,
          synced: Boolean(data),
          hostClientId: data ? data.hostClientId : null,
          users: data ? data.users : [],
          bufferingUsers: data ? data.bufferingUsers : [],
          video: data ? toLocalVideo(data.video) : null,
          chatHistory: data ? data.chatHistory : [],
        }
      : null,
  };
}

function postToPort(port, message) {
  try {
    port.postMessage(message);
  } catch {
    state.ports.delete(port);
  }
}

function broadcastToPorts(message) {
  for (const port of state.ports.keys()) postToPort(port, message);
}

/** Nur an den Tab, in dem die Party aktiv ist. */
function broadcastToParty(message) {
  if (!state.room) return;
  for (const [port, info] of state.ports) {
    if (info.tabId === state.room.tabId) postToPort(port, message);
  }
}

function notifyPopup(message) {
  chrome.runtime.sendMessage(message).catch(() => {
    /* Popup ist geschlossen */
  });
}

function broadcastState() {
  for (const [port, info] of state.ports) {
    postToPort(port, { type: 'state', state: publicState(info.tabId) });
  }
  notifyPopup({ type: 'state-changed' });
}

const PARTY_EVENTS = new Set([
  'sync-event',
  'heartbeat',
  'buffer-state',
  'video-changed',
  'chat-message',
  'send-reaction',
  'typing',
]);

async function handlePortMessage(port, message) {
  await ready;
  if (!message || typeof message.type !== 'string') return;
  const info = state.ports.get(port);
  if (!info) return;
  const { type, requestId } = message;
  const payload = message.payload && typeof message.payload === 'object' ? { ...message.payload } : {};
  const respond = (response) => {
    if (requestId) postToPort(port, { type: 'response', requestId, ...response });
  };

  switch (type) {
    case 'ping':
      postToPort(port, { type: 'pong' });
      return;

    case 'get-state':
      if (state.room) ensureSocket();
      postToPort(port, { type: 'state', state: publicState(info.tabId) });
      return;

    case 'inject-page-script': {
      try {
        await chrome.scripting.executeScript({
          target: { tabId: info.tabId, frameIds: [info.frameId ?? 0] },
          world: 'MAIN',
          files: ['page-script.js'],
        });
        respond({ ok: true });
      } catch (error) {
        respond({ ok: false, error: 'INJECTION_FAILED', message: String(error && error.message) });
      }
      return;
    }

    case 'claim-tab': {
      const claimed = await claimTab(info.tabId, { force: payload.force === true });
      respond({ ok: claimed });
      return;
    }

    case 'leave-room':
      await leaveRoom({ notifyServer: true });
      respond({ ok: true });
      return;

    case 'set-muted':
      settings.muted = payload.muted === true;
      await chrome.storage.local.set({ muted: settings.muted });
      broadcastState();
      respond({ ok: true });
      return;

    default:
      break;
  }

  if (!PARTY_EVENTS.has(type)) {
    respond({ ok: false, error: 'UNKNOWN_TYPE' });
    return;
  }
  if (!state.room || state.room.tabId !== info.tabId) {
    respond({ ok: false, error: 'NOT_PARTY_TAB' });
    return;
  }

  const localTimestamp = typeof payload.timestamp === 'number' ? payload.timestamp : null;
  if (localTimestamp !== null) payload.timestamp = toServerTime(localTimestamp);

  if (!state.socket || !state.socket.connected) {
    if (type === 'sync-event') {
      // Letzte Aktion merken und nach dem Rejoin nachreichen.
      state.pendingSync = { payload: { ...payload, timestamp: localTimestamp ?? Date.now() }, queuedAt: Date.now() };
      respond({ ok: false, error: 'OFFLINE', queued: true });
    } else {
      respond({ ok: false, error: 'OFFLINE', message: 'Keine Verbindung zum Server.' });
    }
    ensureSocket();
    return;
  }

  const response = await emitWithAck(type, payload);

  if (response && response.ok && state.roomData) {
    if (response.video) state.roomData.video = response.video;
    else if (type === 'heartbeat' && !response.ignored) {
      state.roomData.video = {
        ...state.roomData.video,
        currentTime: payload.currentTime,
        isPlaying: payload.isPlaying,
        lastUpdated: payload.timestamp,
      };
    }
  }

  respond({
    ...response,
    video: response && response.video ? toLocalVideo(response.video) : undefined,
  });
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== CONTENT_PORT_NAME) return;
  const tabId = port.sender && port.sender.tab ? port.sender.tab.id : undefined;
  const frameId = port.sender ? port.sender.frameId : undefined;
  state.ports.set(port, { tabId, frameId });
  cancelIdleDisconnect();

  port.onMessage.addListener((message) => {
    handlePortMessage(port, message).catch((error) => {
      console.error('[WatchParty] Fehler bei Port-Nachricht', error);
      if (message && message.requestId) {
        postToPort(port, { type: 'response', requestId: message.requestId, ok: false, error: 'INTERNAL_ERROR' });
      }
    });
  });

  port.onDisconnect.addListener(() => {
    state.ports.delete(port);
    scheduleIdleDisconnect();
  });
});

async function ensureContentScript(tabId) {
  const hasPort = [...state.ports.values()].some((info) => info.tabId === tabId);
  if (hasPort) return;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab.url && !isSupportedUrl(tab.url)) return;
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
  } catch {
    // Tab nicht (mehr) unterstützt oder keine Berechtigung – Content-Script lädt beim nächsten Seitenaufruf.
  }
}

/* ------------------------------------------------------------------ */
/* Handy-Stream (Offscreen-Dokument)                                   */
/* ------------------------------------------------------------------ */

const OFFSCREEN_PATH = 'offscreen.html';
const stream = { status: 'idle', viewers: 0, tabId: null };
let offscreenCreating = null;

async function hasOffscreenDocument() {
  if (typeof chrome.runtime.getContexts === 'function') {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)],
    });
    return contexts.length > 0;
  }
  return false;
}

async function ensureOffscreenDocument() {
  if (await hasOffscreenDocument()) return;
  if (!offscreenCreating) {
    offscreenCreating = chrome.offscreen
      .createDocument({
        url: OFFSCREEN_PATH,
        reasons: ['USER_MEDIA', 'AUDIO_PLAYBACK'],
        justification: 'Tab per WebRTC an Handys streamen und den Ton am PC weiter ausgeben.',
      })
      .finally(() => {
        offscreenCreating = null;
      });
  }
  await offscreenCreating;
}

async function closeOffscreenDocument() {
  if (await hasOffscreenDocument()) await chrome.offscreen.closeDocument().catch(() => {});
}

function sendToOffscreen(message) {
  return chrome.runtime.sendMessage({ ...message, target: 'offscreen' });
}

const IDLE_STREAM_STATE = Object.freeze({ status: 'idle', viewers: [], error: null });

/*
 * Fester Link: Ein geheimer Schlüssel bleibt dauerhaft in chrome.storage.local.
 * Der Server leitet daraus immer denselben Code ab – PC aus, Server neu gestartet:
 * Der Link bleibt gleich. Chat und letzter Link werden ebenfalls gemerkt.
 */
const STREAM_STORE = Object.freeze({ key: 'streamHostKey', chat: 'streamChat', link: 'streamLink' });
const HOST_KEY_PATTERN = /^[A-Za-z0-9_-]{32,64}$/;
const STREAM_CHAT_KEEP = 60;

function randomKey(bytes = 24) {
  const data = new Uint8Array(bytes);
  crypto.getRandomValues(data);
  return btoa(String.fromCharCode(...data)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function getStreamIdentity() {
  const stored = await chrome.storage.local.get([STREAM_STORE.key, STREAM_STORE.chat]);
  let hostKey = stored[STREAM_STORE.key];
  if (typeof hostKey !== 'string' || !HOST_KEY_PATTERN.test(hostKey)) {
    hostKey = randomKey();
    await chrome.storage.local.set({ [STREAM_STORE.key]: hostKey });
  }
  const history = Array.isArray(stored[STREAM_STORE.chat]) ? stored[STREAM_STORE.chat].slice(-STREAM_CHAT_KEEP) : [];
  return { hostKey, history };
}

/** Vom Offscreen-Dokument: Link + Chat sichern. */
async function persistStream(message) {
  const update = {};
  const link = message.link;
  if (
    link &&
    typeof link.code === 'string' &&
    /^[A-Z2-9]{6}$/.test(link.code) &&
    typeof link.viewerUrl === 'string' &&
    /^https?:\/\//.test(link.viewerUrl)
  ) {
    update[STREAM_STORE.link] = {
      code: link.code,
      viewerUrl: link.viewerUrl.slice(0, 300),
      qrUrl: typeof link.qrUrl === 'string' && /^https?:\/\//.test(link.qrUrl) ? link.qrUrl.slice(0, 1000) : null,
      serverUrl: typeof link.serverUrl === 'string' ? link.serverUrl.slice(0, 300) : null,
      savedAt: Date.now(),
    };
  }
  if (Array.isArray(message.chat)) {
    update[STREAM_STORE.chat] = message.chat
      .filter((entry) => entry && entry.type === 'user' && typeof entry.text === 'string')
      .slice(-STREAM_CHAT_KEEP);
  }
  if (Object.keys(update).length > 0) await chrome.storage.local.set(update);
}

/** Neuen Link erzeugen (z. B. wenn der alte an die Falschen geraten ist). */
async function streamNewLink() {
  const current = await streamForward('stream-get-state');
  const status = current && current.state ? current.state.status : 'idle';
  if (!['idle', 'ended', 'error'].includes(status)) {
    return { ok: false, message: 'Bitte zuerst den Stream beenden.' };
  }
  await chrome.storage.local.set({ [STREAM_STORE.key]: randomKey() });
  await chrome.storage.local.remove([STREAM_STORE.chat, STREAM_STORE.link]);
  return { ok: true };
}

async function streamStart(message) {
  if (typeof message.streamId !== 'string' || typeof message.tabId !== 'number') {
    return { ok: false, message: 'Ungültige Anfrage.' };
  }
  const identity = await getStreamIdentity();
  await ensureOffscreenDocument();
  return sendToOffscreen({
    type: 'stream-start',
    streamId: message.streamId,
    tabId: message.tabId,
    serverUrl: settings.serverUrl,
    hostKey: identity.hostKey,
    history: identity.history,
    settings: {
      ...(message.settings || {}),
      hostName: settings.nickname || 'PC',
      // Gleicher Avatar wie in der Party: picsum-Seed = eigene clientId
      avatar: settings.clientId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32),
    },
  });
}

async function streamForward(type, payload = {}) {
  if (!(await hasOffscreenDocument())) return { ok: true, state: IDLE_STREAM_STATE };
  try {
    return await sendToOffscreen({ type, ...payload });
  } catch (error) {
    return { ok: false, message: error.message || String(error), state: IDLE_STREAM_STATE };
  }
}

async function streamStop() {
  await streamForward('stream-stop');
  await closeOffscreenDocument();
  Object.assign(stream, { status: 'idle', viewers: 0, tabId: null });
  updateBadge();
  return { ok: true, state: IDLE_STREAM_STATE };
}

/** Nachrichten des Offscreen-Dokuments (Stream-Host). */
function handleBackgroundMessage(message, sendResponse) {
  switch (message.type) {
    case 'stream-relay-tab':
      if (typeof message.tabId !== 'number' || !message.message) {
        sendResponse(null);
        return false;
      }
      chrome.tabs
        .sendMessage(message.tabId, message.message, { frameId: 0 })
        .then((response) => sendResponse(response || null))
        .catch(() => sendResponse(null));
      return true;
    case 'stream-persist':
      persistStream(message)
        .then(() => sendResponse({ ok: true }))
        .catch(() => sendResponse({ ok: false }));
      return true;
    case 'stream-status':
      Object.assign(stream, {
        status: typeof message.status === 'string' ? message.status : 'idle',
        viewers: Number(message.viewers) || 0,
        tabId: typeof message.tabId === 'number' ? message.tabId : null,
      });
      updateBadge();
      sendResponse({ ok: true });
      return false;
    default:
      return false;
  }
}

/** Nach einem Service-Worker-Neustart den Badge eines laufenden Streams wiederherstellen. */
async function refreshStreamStatus() {
  const response = await streamForward('stream-get-state');
  const current = response && response.state ? response.state : IDLE_STREAM_STATE;
  Object.assign(stream, {
    status: current.status,
    viewers: Array.isArray(current.viewers) ? current.viewers.length : 0,
    tabId: typeof current.tabId === 'number' ? current.tabId : null,
  });
  updateBadge();
}

/* ------------------------------------------------------------------ */
/* Popup-Nachrichten                                                   */
/* ------------------------------------------------------------------ */

async function testServer(serverUrl) {
  const url = normalizeServerUrl(serverUrl);
  if (!url) return { ok: false, message: 'Ungültige URL.' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CONNECT_TIMEOUT_MS);
  const started = Date.now();
  try {
    const response = await fetch(`${url}/health`, { signal: controller.signal, cache: 'no-store' });
    if (!response.ok) return { ok: false, message: `HTTP ${response.status}` };
    const body = await response.json();
    return { ok: body.status === 'ok', latency: Date.now() - started, rooms: body.rooms };
  } catch (error) {
    return {
      ok: false,
      message: error.name === 'AbortError' ? 'Zeitüberschreitung.' : 'Server nicht erreichbar.',
    };
  } finally {
    clearTimeout(timer);
  }
}

async function handlePopupMessage(message) {
  await ready;
  switch (message.type) {
    case 'popup:get-state':
      if (state.room) ensureSocket();
      return { ok: true, state: publicState(message.tabId) };
    case 'popup:save-settings':
      await saveSettings({ nickname: message.nickname, serverUrl: message.serverUrl });
      return { ok: true, state: publicState(message.tabId) };
    case 'popup:create-room':
      return { ok: true, state: await createRoom(message) };
    case 'popup:join-room':
      return { ok: true, state: await joinRoom(message) };
    case 'popup:leave-room':
      await leaveRoom({ notifyServer: true });
      return { ok: true, state: publicState(message.tabId) };
    case 'popup:claim-tab': {
      const claimed = await claimTab(message.tabId, { force: true });
      if (claimed) await ensureContentScript(message.tabId);
      return { ok: claimed, state: publicState(message.tabId) };
    }
    case 'popup:focus-party-tab': {
      if (!state.room || typeof state.room.tabId !== 'number') return { ok: false };
      const tab = await chrome.tabs.update(state.room.tabId, { active: true });
      if (tab && typeof tab.windowId === 'number') await chrome.windows.update(tab.windowId, { focused: true });
      return { ok: true };
    }
    case 'popup:test-server':
      return testServer(message.serverUrl);
    case 'popup:stream-start':
      return streamStart(message);
    case 'popup:stream-state':
      return streamForward('stream-get-state');
    case 'popup:stream-settings':
      return streamForward('stream-settings', { settings: message.settings || {} });
    case 'popup:stream-chat':
      return streamForward('stream-chat', { text: message.text });
    case 'popup:stream-kick':
      return streamForward('stream-kick', { viewerId: message.viewerId });
    case 'popup:stream-stop':
      return streamStop();
    case 'popup:stream-new-link':
      return streamNewLink();
    default:
      return { ok: false, error: 'UNKNOWN_TYPE' };
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Nur Nachrichten aus eigenen Extension-Seiten (Popup, Offscreen-Dokument), nie aus
  // Webseiten/Content-Scripts (deren sender.url ist die Webseite, nicht chrome-extension://<id>/).
  const fromExtensionPage =
    sender.id === chrome.runtime.id &&
    typeof sender.url === 'string' &&
    sender.url.startsWith(`chrome-extension://${chrome.runtime.id}/`);
  if (!fromExtensionPage || !message || typeof message.type !== 'string') return false;
  if (message.target === 'background') return handleBackgroundMessage(message, sendResponse);
  if (message.target) return false; // an Popup/Offscreen adressiert
  if (!message.type.startsWith('popup:')) return false;
  handlePopupMessage(message)
    .then(sendResponse)
    .catch((error) => sendResponse({ ok: false, message: error.message || String(error) }));
  return true;
});

/* ------------------------------------------------------------------ */
/* Tabs, Badge, Installation                                           */
/* ------------------------------------------------------------------ */

chrome.tabs.onRemoved.addListener((tabId) => {
  ready.then(async () => {
    if (state.room && state.room.tabId === tabId) {
      state.room.tabId = null;
      await persistRoom();
      broadcastState();
    }
  });
});

function updateBadge() {
  if (!state.room) {
    const streaming = stream.status === 'live' || stream.status === 'reconnecting';
    chrome.action.setBadgeBackgroundColor({ color: '#ff5a5a' });
    chrome.action.setBadgeText({ text: streaming ? 'LIVE' : '' });
    chrome.action.setTitle({
      title: streaming ? `Watch Party – Handy-Stream läuft (${stream.viewers} Zuschauer)` : 'Watch Party',
    });
    return;
  }
  const online = state.roomData ? state.roomData.users.filter((user) => user.connected).length : 0;
  const colors = {
    connected: '#8f8aff',
    connecting: '#f59e0b',
    reconnecting: '#f59e0b',
    disconnected: '#6b7280',
    error: '#ef4444',
  };
  chrome.action.setBadgeBackgroundColor({ color: colors[state.connection] || '#6b7280' });
  chrome.action.setBadgeText({ text: state.connection === 'connected' ? String(online || 1) : '!' });
  chrome.action.setTitle({ title: `Watch Party – Raum ${state.room.roomCode}` });
}

chrome.runtime.onInstalled.addListener(async () => {
  await ready;
  // Bereits offene Netflix/Prime-Tabs sofort versorgen (sonst erst nach Reload).
  try {
    const tabs = await chrome.tabs.query({ url: CONTENT_MATCHES });
    await Promise.all(
      tabs.map((tab) =>
        chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] }).catch(() => {}),
      ),
    );
  } catch (error) {
    console.warn('[WatchParty] Konnte Content-Script nicht in offene Tabs injizieren', error);
  }
});
