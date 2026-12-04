/**
 * Watch Party – Handy-Stream (Socket.io-Namespace `/stream`)
 *
 * Der PC (Extension) überträgt einen Tab per WebRTC direkt an bis zu
 * `maxViewers` Handys. Dieser Server ist nur die Vermittlung:
 *  - Signalisierung (SDP-Offer/Answer, ICE-Kandidaten) zwischen Host und Zuschauern
 *  - Steuerbefehle der Handys (Play/Pause/Spulen) an den PC
 *  - Wiedergabe-Status des PCs an die Handys, kleiner Chat
 *
 * Bild und Ton laufen Peer-to-Peer im SELBEN MediaStream – der Browser des
 * Zuschauers hält beide damit automatisch lippensynchron. Der Server sieht nie
 * Medieninhalte.
 *
 * Fester Link: Der PC schickt einen geheimen, dauerhaft gespeicherten
 * Schlüssel (hostKey). Der Code wird per HMAC daraus abgeleitet – derselbe PC
 * bekommt also immer denselben Link, auch nach einem Neustart von PC oder
 * Server, und niemand ohne den Schlüssel kann diesen Code belegen.
 */
import crypto from 'node:crypto';
import { nanoid } from 'nanoid';

export const STREAM_QUALITIES = Object.freeze(['auto', '1440', '1080', '720', '480']);
const CONTROL_ACTIONS = new Set(['play', 'pause', 'seek', 'seekBy']);
// Fernbedienung: Handy tippt/wischt/schreibt auf der Seite am PC (Film aussuchen).
const REMOTE_ACTIONS = new Set(['tap', 'scroll', 'type', 'key', 'back', 'open']);
const REMOTE_KEYS = new Set(['Enter', 'Backspace', 'Escape']);
const REMOTE_SITES = new Set(['prime', 'youtube', 'hbomax', 'netflix']);
const MAX_REMOTE_TEXT = 120;
const MAX_CHAT_LENGTH = 300;
const CHAT_HISTORY_LIMIT = 60;
const MAX_SDP_LENGTH = 100 * 1024;
const MAX_CANDIDATE_LENGTH = 2048;
const MAX_MEDIA_TIME = 60 * 60 * 24;
const AVATAR_REGEX = /^[A-Za-z0-9_-]{1,32}$/;
const VIEWER_ID_REGEX = /^[A-Za-z0-9_-]{8,64}$/;
const SESSION_ID_REGEX = /^[A-Za-z0-9_-]{1,40}$/;
const HOST_KEY_REGEX = /^[A-Za-z0-9_-]{32,64}$/;
const SENDER_ID_REGEX = /^[A-Za-z0-9_-]{1,64}$/;
// Nur Fallback, falls STREAM_SECRET fehlt (z. B. Server im Heimnetz).
const DEFAULT_STREAM_SECRET = 'watch-party-fixed-stream-links';

// Cloudflare Realtime TURN (https://developers.cloudflare.com/realtime/turn/)
const CLOUDFLARE_API_BASE = 'https://rtc.live.cloudflare.com';
const CLOUDFLARE_TTL_SECONDS = 24 * 60 * 60;
// Neue Verbindungen bekommen Zugangsdaten, die noch mindestens so lange gelten
// (TURN-Allokationen werden mit denselben Daten erneuert – ein Filmabend muss reinpassen).
const CLOUDFLARE_MIN_REMAINING_MS = 8 * 60 * 60 * 1000;
const CLOUDFLARE_RETRY_MS = 60 * 1000;
const CLOUDFLARE_TIMEOUT_MS = 5000;
// Wenige, sich ergänzende Wege reichen: UDP (schnell), TCP 80 und TLS 443 (durch Firewalls).
const PREFERRED_TURN_URLS = [/^turn:[^?]+:3478\?transport=udp$/i, /^turn:[^?]+:80\?transport=tcp$/i, /^turns:[^?]+:443\?transport=tcp$/i];

const RATE_LIMITS = {
  'host:create': { capacity: 4, refillPerSecond: 0.1 },
  'host:resume': { capacity: 6, refillPerSecond: 0.5 },
  'host:settings': { capacity: 10, refillPerSecond: 2 },
  'host:media': { capacity: 20, refillPerSecond: 8 },
  'host:kick': { capacity: 5, refillPerSecond: 1 },
  'host:end': { capacity: 3, refillPerSecond: 0.5 },
  'viewer:join': { capacity: 6, refillPerSecond: 0.3 },
  'viewer:wait': { capacity: 6, refillPerSecond: 0.2 },
  'viewer:update': { capacity: 4, refillPerSecond: 0.2 },
  'viewer:quality': { capacity: 6, refillPerSecond: 0.5 },
  'viewer:restart': { capacity: 4, refillPerSecond: 0.2 },
  control: { capacity: 8, refillPerSecond: 2 },
  remote: { capacity: 30, refillPerSecond: 10 },
  signal: { capacity: 300, refillPerSecond: 80 },
  chat: { capacity: 8, refillPerSecond: 1.5 },
};

/**
 * ICE-Server für einen Teilnehmer. Unterstützt statische TURN-Zugangsdaten
 * oder zeitlich begrenzte coturn-REST-Credentials (`use-auth-secret`).
 */
export function buildIceServers(config, identity) {
  const servers = [];
  if (config.stunUrls.length > 0) servers.push({ urls: [...config.stunUrls] });
  if (config.turnUrls.length > 0) {
    if (config.turnSecret) {
      const expiry = Math.floor(Date.now() / 1000) + config.turnTtlSeconds;
      const username = `${expiry}:${identity}`;
      const credential = crypto.createHmac('sha1', config.turnSecret).update(username).digest('base64');
      servers.push({ urls: [...config.turnUrls], username, credential });
    } else if (config.turnUsername && config.turnCredential) {
      servers.push({ urls: [...config.turnUrls], username: config.turnUsername, credential: config.turnCredential });
    }
  }
  return servers;
}

function sanitizeIceServer(value) {
  if (!value || typeof value !== 'object') return null;
  const urls = (Array.isArray(value.urls) ? value.urls : [value.urls]).filter(
    (url) => typeof url === 'string' && url.length < 256 && /^(stun|stuns|turn|turns):/i.test(url),
  );
  if (urls.length === 0) return null;
  const server = { urls };
  if (typeof value.username === 'string' && value.username.length < 512) server.username = value.username;
  if (typeof value.credential === 'string' && value.credential.length < 512) server.credential = value.credential;
  return server;
}

/** Aus der Cloudflare-Antwort nur TURN behalten, und davon die bewährten Ports. */
function pickTurnServers(list) {
  const result = [];
  for (const server of list.map(sanitizeIceServer).filter(Boolean)) {
    if (!server.username || !server.credential) continue;
    const turnUrls = server.urls.filter((url) => /^turns?:/i.test(url));
    const preferred = turnUrls.filter((url) => PREFERRED_TURN_URLS.some((pattern) => pattern.test(url)));
    const urls = preferred.length > 0 ? preferred : turnUrls;
    if (urls.length > 0) result.push({ urls, username: server.username, credential: server.credential });
  }
  return result;
}

/**
 * Liefert die ICE-Server je Verbindung: STUN + statisches/coturn-TURN aus der
 * Konfiguration und – falls eingerichtet – Cloudflare-TURN (zwischengespeichert).
 * Fällt Cloudflare aus, geht es ohne Relay weiter (im WLAN reicht das).
 */
export function createIceProvider(config, { log, fetchImpl = globalThis.fetch } = {}) {
  const cloudflare = Boolean(config.cfTurnKeyId && config.cfTurnApiToken);
  let cached = null;
  let inflight = null;
  let failedAt = 0;

  async function requestCloudflare() {
    const base = String(config.cfTurnApiBase || CLOUDFLARE_API_BASE).replace(/\/+$/, '');
    const url = `${base}/v1/turn/keys/${encodeURIComponent(config.cfTurnKeyId)}/credentials/generate-ice-servers`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CLOUDFLARE_TIMEOUT_MS);
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${config.cfTurnApiToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl: CLOUDFLARE_TTL_SECONDS }),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = await response.json();
      const list = Array.isArray(body.iceServers) ? body.iceServers : body.iceServers ? [body.iceServers] : [];
      const servers = pickTurnServers(list);
      if (servers.length === 0) throw new Error('Antwort enthält keinen TURN-Server');
      return { servers, expiresAt: Date.now() + CLOUDFLARE_TTL_SECONDS * 1000 };
    } finally {
      clearTimeout(timer);
    }
  }

  function usableCache() {
    return cached && cached.expiresAt > Date.now() ? cached.servers : [];
  }

  async function cloudflareServers() {
    const now = Date.now();
    if (cached && cached.expiresAt - now > CLOUDFLARE_MIN_REMAINING_MS) return cached.servers;
    if (now - failedAt < CLOUDFLARE_RETRY_MS) return usableCache();
    if (!inflight) {
      inflight = requestCloudflare()
        .then((result) => {
          cached = result;
          failedAt = 0;
          return result.servers;
        })
        .catch((error) => {
          failedAt = Date.now();
          if (log) log.warn(`Cloudflare-TURN nicht verfügbar (${error.message}) – Verbindungen laufen ohne Relay.`);
          return usableCache();
        })
        .finally(() => {
          inflight = null;
        });
    }
    return inflight;
  }

  const staticTurn = config.turnUrls.length > 0 && Boolean(config.turnSecret || (config.turnUsername && config.turnCredential));
  return {
    hasTurn: cloudflare || staticTurn,
    provider: cloudflare ? 'cloudflare' : staticTurn ? 'static' : null,
    async get(identity) {
      const servers = buildIceServers(config, identity);
      if (cloudflare) servers.push(...(await cloudflareServers()));
      return servers;
    },
  };
}

function finiteInRange(value, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < min || number > max) return null;
  return number;
}

function roundTime(value) {
  return Math.round(value * 1000) / 1000;
}

const roundPoint = (value) => Math.round(value * 10000) / 10000;

/**
 * Fernbedienungs-Befehl prüfen. Positionen sind relativ zum Bild (0…1),
 * Text wird gekürzt und von Steuerzeichen befreit. Alles andere wird verworfen.
 */
export function sanitizeRemote(payload) {
  const action = payload && payload.action;
  if (!REMOTE_ACTIONS.has(action)) return null;
  const command = { action };
  if (action === 'tap' || action === 'scroll') {
    const x = finiteInRange(payload.x, 0, 1);
    const y = finiteInRange(payload.y, 0, 1);
    if (x === null || y === null) return null;
    command.x = roundPoint(x);
    command.y = roundPoint(y);
  }
  if (action === 'scroll') {
    const dx = finiteInRange(payload.dx === undefined ? 0 : payload.dx, -3, 3);
    const dy = finiteInRange(payload.dy === undefined ? 0 : payload.dy, -3, 3);
    if (dx === null || dy === null || (dx === 0 && dy === 0)) return null;
    command.dx = roundPoint(dx);
    command.dy = roundPoint(dy);
  }
  if (action === 'type') {
    if (typeof payload.text !== 'string') return null;
    // eslint-disable-next-line no-control-regex
    const text = payload.text.normalize('NFC').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, MAX_REMOTE_TEXT);
    if (!text.trim()) return null;
    command.text = text;
    command.replace = payload.replace === true;
  }
  if (action === 'key') {
    if (!REMOTE_KEYS.has(payload.key)) return null;
    command.key = payload.key;
  }
  if (action === 'open') {
    if (!REMOTE_SITES.has(payload.site)) return null;
    command.site = payload.site;
  }
  return command;
}

function sanitizeDescription(value) {
  if (!value || typeof value !== 'object') return null;
  if (value.type !== 'offer' && value.type !== 'answer') return null;
  if (typeof value.sdp !== 'string' || value.sdp.length === 0 || value.sdp.length > MAX_SDP_LENGTH) return null;
  return { type: value.type, sdp: value.sdp };
}

/** `undefined` = kein Kandidat im Payload, `null` = Ende der Kandidaten. */
function sanitizeCandidate(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'object') return undefined;
  if (typeof value.candidate !== 'string' || value.candidate.length > MAX_CANDIDATE_LENGTH) return undefined;
  const candidate = { candidate: value.candidate };
  if (typeof value.sdpMid === 'string' && value.sdpMid.length <= 32) candidate.sdpMid = value.sdpMid;
  const lineIndex = finiteInRange(value.sdpMLineIndex, 0, 64);
  if (lineIndex !== null) candidate.sdpMLineIndex = Math.trunc(lineIndex);
  if (typeof value.usernameFragment === 'string' && value.usernameFragment.length <= 256) {
    candidate.usernameFragment = value.usernameFragment;
  }
  return candidate;
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

/**
 * @param {import('socket.io').Server} io
 * @param {object} context Gemeinsame Helfer aus server.js
 */
export function attachStreamNamespace(io, context) {
  const { config, log, sanitizeText, sanitizeNickname, normalizeCode, generateCode, createRateLimiter } = context;
  const { codeAlphabet, codeLength } = context;
  const ice = context.ice || createIceProvider(config, { log });
  const nsp = io.of('/stream');

  /** @type {Map<string, any>} code -> Stream */
  const streams = new Map();

  const allRoom = (stream) => `all:${stream.code}`;
  const viewersRoom = (stream) => `viewers:${stream.code}`;
  const waitRoom = (code) => `wait:${code}`;

  // Kurzer Link: Die Startseite des Servers (https://name.onrender.com/) zeigt den Stream
  // des Besitzer-PCs. HOME_CODE legt ihn fest, sonst gehört er dem ersten PC mit festem
  // Link seit Serverstart (der PC holt ihn sich nach jedem Neustart beim Verbinden zurück).
  const HOME_ROOM = 'wait:home';
  let homeCode = normalizeCode(config.homeCode) || null;

  function claimHome(stream) {
    if (!stream.fixed) return false;
    if (!homeCode) {
      homeCode = stream.code;
      log.info(`Startseite zeigt jetzt Stream ${homeCode}`);
    }
    return homeCode === stream.code;
  }

  /** Wartende Handys holen: per festem Link und – beim Besitzer-PC – per kurzem Link. */
  function announceLive(stream) {
    nsp.to(waitRoom(stream.code)).emit('stream-live', { code: stream.code });
    if (stream.code === homeCode) nsp.to(HOME_ROOM).emit('stream-live', { code: stream.code, home: true });
  }

  if (!config.streamSecret) {
    log.warn('STREAM_SECRET ist nicht gesetzt – feste Links funktionieren, sind aber nur mit eigenem Geheimnis wirklich fälschungssicher.');
  }

  function createUniqueCode() {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const code = generateCode();
      if (!streams.has(code)) return code;
    }
    throw new Error('Konnte keinen freien Stream-Code erzeugen');
  }

  /** Fester Code aus dem geheimen PC-Schlüssel (Alphabet hat 32 Zeichen -> gleichverteilt). */
  function deriveCode(hostKey) {
    const digest = crypto
      .createHmac('sha256', config.streamSecret || DEFAULT_STREAM_SECRET)
      .update(`stream-code:${hostKey}`)
      .digest();
    let code = '';
    for (let index = 0; index < codeLength; index += 1) code += codeAlphabet[digest[index] % codeAlphabet.length];
    return code;
  }

  /** Chat vom letzten Mal, vom PC gespeichert und beim Start mitgeschickt. */
  function sanitizeHistory(value) {
    if (!Array.isArray(value)) return [];
    const now = Date.now();
    const result = [];
    for (const entry of value.slice(-CHAT_HISTORY_LIMIT)) {
      if (!entry || typeof entry !== 'object' || entry.type !== 'user') continue;
      const from = entry.from && typeof entry.from === 'object' ? entry.from : null;
      const text = sanitizeText(entry.text, MAX_CHAT_LENGTH);
      const ts = finiteInRange(entry.ts, 0, now);
      if (!from || !text || ts === null) continue;
      result.push({
        id: nanoid(12),
        type: 'user',
        from: {
          id: typeof from.id === 'string' && SENDER_ID_REGEX.test(from.id) ? from.id : 'gast',
          name: sanitizeText(from.name, 24) || 'Gast',
          avatar: AVATAR_REGEX.test(from.avatar || '') ? from.avatar : 'gast',
          role: from.role === 'host' ? 'host' : 'viewer',
        },
        text,
        ts,
        history: true,
      });
    }
    return result;
  }

  function publicViewer(viewer) {
    return {
      id: viewer.id,
      name: viewer.name,
      avatar: viewer.avatar,
      quality: viewer.quality,
      joinedAt: viewer.joinedAt,
    };
  }

  function viewerList(stream) {
    return [...stream.viewers.values()].sort((a, b) => a.joinedAt - b.joinedAt).map(publicViewer);
  }

  function hostInfo(stream) {
    return { name: stream.hostName, avatar: stream.hostAvatar, online: stream.hostOnline };
  }

  function emitViewers(stream) {
    nsp.to(allRoom(stream)).emit('viewers', { viewers: viewerList(stream), host: hostInfo(stream) });
  }

  function emitToHost(stream, event, payload) {
    if (stream.hostSocketId) nsp.to(stream.hostSocketId).emit(event, payload);
  }

  function pushChat(stream, message) {
    stream.chat.push(message);
    if (stream.chat.length > CHAT_HISTORY_LIMIT) stream.chat.splice(0, stream.chat.length - CHAT_HISTORY_LIMIT);
    nsp.to(allRoom(stream)).emit('chat', message);
  }

  function systemChat(stream, text) {
    pushChat(stream, { id: nanoid(12), type: 'system', text, ts: Date.now() });
  }

  function getStream(socket) {
    const code = socket.data.streamCode;
    if (!code) return null;
    const stream = streams.get(code);
    if (!stream) {
      socket.data.streamCode = null;
      socket.data.role = null;
      return null;
    }
    return stream;
  }

  function hostContext(socket) {
    const stream = getStream(socket);
    if (!stream || socket.data.role !== 'host' || stream.hostSocketId !== socket.id) return null;
    return stream;
  }

  function viewerContext(socket) {
    const stream = getStream(socket);
    if (!stream || socket.data.role !== 'viewer') return null;
    const viewer = stream.viewers.get(socket.data.viewerId);
    if (!viewer || viewer.socketId !== socket.id) return null;
    return { stream, viewer };
  }

  function detachSocket(socket) {
    const code = socket.data.streamCode;
    if (code) {
      socket.leave(`all:${code}`);
      socket.leave(`viewers:${code}`);
    }
    socket.data.streamCode = null;
    socket.data.role = null;
    socket.data.viewerId = null;
  }

  function endStream(stream, reason) {
    if (streams.get(stream.code) !== stream) return;
    clearTimeout(stream.hostGoneTimer);
    stream.hostGoneTimer = null;
    nsp.to(allRoom(stream)).emit('ended', { reason });
    for (const socket of nsp.sockets.values()) {
      if (socket.data.streamCode === stream.code) detachSocket(socket);
    }
    streams.delete(stream.code);
    log.info(`Stream ${stream.code} beendet (${reason})`);
  }

  function removeViewer(stream, viewerId, reason) {
    const viewer = stream.viewers.get(viewerId);
    if (!viewer) return;
    stream.viewers.delete(viewerId);
    const socket = nsp.sockets.get(viewer.socketId);
    if (socket && socket.data.viewerId === viewerId && socket.data.streamCode === stream.code) {
      if (reason === 'kicked') socket.emit('kicked', {});
      if (reason === 'replaced') socket.emit('replaced', {});
      detachSocket(socket);
    }
    emitToHost(stream, 'viewer-left', { viewerId, reason });
    emitViewers(stream);
    if (reason === 'left' || reason === 'kicked') {
      systemChat(stream, reason === 'kicked' ? `${viewer.name} wurde entfernt.` : `${viewer.name} schaut nicht mehr zu.`);
    }
    log.debug(`Zuschauer ${viewer.name} hat Stream ${stream.code} verlassen (${reason})`);
  }

  function leaveCurrent(socket) {
    const host = hostContext(socket);
    if (host) {
      endStream(host, 'host-ended');
      return;
    }
    const viewer = viewerContext(socket);
    if (viewer) removeViewer(viewer.stream, viewer.viewer.id, 'left');
    detachSocket(socket);
  }

  /** Socket übernimmt die Host-Rolle eines bestehenden Streams (Reconnect oder Neustart des PCs). */
  function attachHost(stream, socket) {
    if (stream.hostSocketId && stream.hostSocketId !== socket.id) {
      const previous = nsp.sockets.get(stream.hostSocketId);
      if (previous) {
        previous.emit('replaced', {});
        detachSocket(previous);
      }
    }
    if (socket.data.streamCode && socket.data.streamCode !== stream.code) leaveCurrent(socket);
    clearTimeout(stream.hostGoneTimer);
    stream.hostGoneTimer = null;
    stream.hostSocketId = socket.id;
    stream.hostOnline = true;
    socket.data.streamCode = stream.code;
    socket.data.role = 'host';
    socket.join(allRoom(stream));
    nsp.to(viewersRoom(stream)).emit('host-status', { online: true });
    emitViewers(stream);
  }

  function sanitizeMedia(payload) {
    const currentTime = finiteInRange(payload.currentTime, 0, MAX_MEDIA_TIME);
    const duration = finiteInRange(payload.duration, 0, MAX_MEDIA_TIME);
    return {
      currentTime: currentTime === null ? 0 : roundTime(currentTime),
      duration: duration === null ? null : roundTime(duration),
      paused: payload.paused !== false,
      buffering: payload.buffering === true,
      blackScreen: payload.blackScreen === true,
      controllable: payload.controllable === true,
      navigable: payload.navigable === true,
      title: sanitizeText(payload.title, 120),
      serverTime: Date.now(),
    };
  }

  /* ---------------- Verbindungen ---------------- */

  nsp.on('connection', (socket) => {
    const allow = createRateLimiter(RATE_LIMITS);
    socket.data.streamCode = null;
    socket.data.role = null;
    socket.data.viewerId = null;

    const on = (event, handler) => {
      socket.on(event, (...args) => {
        const maybeAck = args[args.length - 1];
        const ack = typeof maybeAck === 'function' ? maybeAck : () => {};
        const payload = typeof args[0] === 'object' && args[0] !== null ? args[0] : {};
        if (!allow(event)) {
          ack({ ok: false, error: 'RATE_LIMITED', message: 'Zu viele Anfragen – bitte kurz warten.' });
          return;
        }
        // Handler dürfen async sein (ICE-Server von Cloudflare); Fehler landen hier.
        Promise.resolve()
          .then(() => handler(payload, ack))
          .catch((error) => {
            log.error(`Fehler in Stream-Event "${event}"`, error);
            ack({ ok: false, error: 'INTERNAL_ERROR', message: 'Interner Serverfehler.' });
          });
      });
    };

    /* ---------- Host (PC) ---------- */

    on('host:create', async (payload, ack) => {
      const hostKey = typeof payload.hostKey === 'string' && HOST_KEY_REGEX.test(payload.hostKey) ? payload.hostKey : null;
      const fixedCode = hostKey ? deriveCode(hostKey) : null;
      const iceServers = await ice.get(`host-${fixedCode || nanoid(6)}`);
      if (!socket.connected) return;

      const name = sanitizeText(payload.name, 24) || 'PC';
      const avatar = AVATAR_REGEX.test(payload.avatar || '') ? payload.avatar : nanoid(8);
      const allowControl = payload.allowControl !== false;

      const existing = fixedCode ? streams.get(fixedCode) : null;
      if (existing) {
        if (!safeEqual(existing.hostKey, hostKey)) {
          ack({ ok: false, error: 'CODE_TAKEN', message: 'Dieser Link ist belegt – bitte einen neuen Link erzeugen.' });
          return;
        }
        // Derselbe PC startet neu (Absturz, Neustart, zweites Fenster): Stream übernehmen.
        existing.hostName = name;
        existing.hostAvatar = avatar;
        if (existing.allowControl !== allowControl) {
          existing.allowControl = allowControl;
          nsp.to(viewersRoom(existing)).emit('settings', { allowControl });
        }
        attachHost(existing, socket);
        const home = claimHome(existing);
        announceLive(existing);
        log.info(`Stream ${existing.code} vom selben PC übernommen`);
        ack({
          ok: true,
          resumed: true,
          code: existing.code,
          hostKey,
          fixed: true,
          home,
          viewers: viewerList(existing),
          iceServers,
          maxViewers: config.maxViewers,
          allowControl: existing.allowControl,
          chat: existing.chat,
        });
        return;
      }

      if (streams.size >= config.maxStreams) {
        ack({ ok: false, error: 'SERVER_FULL', message: 'Der Server ist voll. Bitte später erneut versuchen.' });
        return;
      }
      leaveCurrent(socket);
      const now = Date.now();
      const stream = {
        code: fixedCode || createUniqueCode(),
        hostKey: hostKey || nanoid(32),
        fixed: Boolean(hostKey),
        hostSocketId: socket.id,
        hostOnline: true,
        hostName: name,
        hostAvatar: avatar,
        hostGoneTimer: null,
        createdAt: now,
        allowControl,
        viewers: new Map(),
        banned: new Set(),
        media: null,
        chat: hostKey ? sanitizeHistory(payload.history) : [],
        joinCounter: 0,
      };
      streams.set(stream.code, stream);
      socket.data.streamCode = stream.code;
      socket.data.role = 'host';
      socket.join(allRoom(stream));
      // Handys, die den Link schon offen haben, steigen jetzt automatisch ein.
      const home = claimHome(stream);
      announceLive(stream);
      log.info(`Stream ${stream.code} gestartet von ${stream.hostName}${stream.fixed ? ' (fester Link)' : ''}${home ? ' – Startseite' : ''}`);
      ack({
        ok: true,
        code: stream.code,
        hostKey: stream.hostKey,
        fixed: stream.fixed,
        home,
        iceServers,
        maxViewers: config.maxViewers,
        allowControl: stream.allowControl,
        chat: stream.chat,
      });
    });

    on('host:resume', async (payload, ack) => {
      const code = normalizeCode(payload.code);
      const iceServers = await ice.get(`host-${code || 'x'}`);
      if (!socket.connected) return;
      const stream = code ? streams.get(code) : null;
      if (!stream || !safeEqual(payload.hostKey, stream.hostKey)) {
        ack({ ok: false, error: 'STREAM_NOT_FOUND', message: 'Stream abgelaufen.' });
        return;
      }
      attachHost(stream, socket);
      log.info(`Host von Stream ${stream.code} wieder verbunden`);
      ack({
        ok: true,
        code: stream.code,
        home: claimHome(stream),
        viewers: viewerList(stream),
        iceServers,
        maxViewers: config.maxViewers,
        allowControl: stream.allowControl,
        chat: stream.chat,
      });
    });

    on('host:settings', (payload, ack) => {
      const stream = hostContext(socket);
      if (!stream) {
        ack({ ok: false, error: 'NOT_HOST' });
        return;
      }
      if (typeof payload.allowControl === 'boolean' && payload.allowControl !== stream.allowControl) {
        stream.allowControl = payload.allowControl;
        nsp.to(viewersRoom(stream)).emit('settings', { allowControl: stream.allowControl });
        systemChat(stream, stream.allowControl ? 'Steuerung für alle freigegeben.' : 'Steuerung nur noch am PC.');
      }
      ack({ ok: true, allowControl: stream.allowControl });
    });

    on('host:media', (payload, ack) => {
      const stream = hostContext(socket);
      if (!stream) {
        ack({ ok: false, error: 'NOT_HOST' });
        return;
      }
      stream.media = sanitizeMedia(payload);
      nsp.to(viewersRoom(stream)).volatile.emit('media', stream.media);
      ack({ ok: true });
    });

    on('host:kick', (payload, ack) => {
      const stream = hostContext(socket);
      if (!stream) {
        ack({ ok: false, error: 'NOT_HOST' });
        return;
      }
      if (typeof payload.viewerId !== 'string' || !stream.viewers.has(payload.viewerId)) {
        ack({ ok: false, error: 'UNKNOWN_VIEWER' });
        return;
      }
      stream.banned.add(payload.viewerId);
      removeViewer(stream, payload.viewerId, 'kicked');
      ack({ ok: true });
    });

    on('host:end', (_payload, ack) => {
      const stream = hostContext(socket);
      if (stream) endStream(stream, 'host-ended');
      detachSocket(socket);
      ack({ ok: true });
    });

    /* ---------- Zuschauer (Handy) ---------- */

    on('viewer:wait', (payload, ack) => {
      if (payload.home === true) {
        // Kurzer Link: Code des Besitzer-PCs nennen (falls schon bekannt) und auf ihn warten.
        for (const room of socket.rooms) if (room.startsWith('wait:')) socket.leave(room);
        socket.join(HOME_ROOM);
        ack({ ok: true, home: true, code: homeCode, live: Boolean(homeCode && streams.has(homeCode)) });
        return;
      }
      const code = normalizeCode(payload.code);
      if (!code) {
        ack({ ok: false, error: 'INVALID_CODE', message: 'Ungültiger Link.' });
        return;
      }
      for (const room of socket.rooms) if (room.startsWith('wait:')) socket.leave(room);
      socket.join(waitRoom(code));
      ack({ ok: true, live: streams.has(code) });
    });

    on('viewer:join', async (payload, ack) => {
      const code = normalizeCode(payload.code);
      if (!code) {
        ack({ ok: false, error: 'INVALID_CODE', message: 'Ungültiger Link.' });
        return;
      }
      const requestedId = VIEWER_ID_REGEX.test(payload.viewerId || '') ? payload.viewerId : null;
      const iceServers = streams.has(code) ? await ice.get(`v-${(requestedId || nanoid(12)).slice(0, 12)}`) : [];
      if (!socket.connected) return;
      const stream = streams.get(code);
      if (!stream) {
        ack({ ok: false, error: 'STREAM_NOT_FOUND', message: 'Dieser Stream läuft gerade nicht.' });
        return;
      }
      const viewerId = requestedId || nanoid(21);
      if (stream.banned.has(viewerId)) {
        ack({ ok: false, error: 'BANNED', message: 'Der Host hat dich entfernt.' });
        return;
      }
      const existing = stream.viewers.get(viewerId);
      if (!existing && stream.viewers.size >= config.maxViewers) {
        ack({ ok: false, error: 'STREAM_FULL', message: `Maximal ${config.maxViewers} Zuschauer.` });
        return;
      }

      const sameSocket = Boolean(existing && existing.socketId === socket.id);
      if (socket.data.streamCode && !sameSocket) leaveCurrent(socket);
      // Gleiche ID in neuem Tab / nach Verbindungsabbruch: alte Sitzung ersetzen.
      if (existing) removeViewer(stream, viewerId, sameSocket ? 'rejoin' : 'replaced');

      stream.joinCounter += 1;
      const rawName = sanitizeText(payload.name, 24);
      const viewer = {
        id: viewerId,
        socketId: socket.id,
        name: rawName ? sanitizeNickname(rawName) : `Zuschauer ${stream.joinCounter}`,
        avatar: AVATAR_REGEX.test(payload.avatar || '') ? payload.avatar : nanoid(8),
        quality: STREAM_QUALITIES.includes(payload.quality) ? payload.quality : 'auto',
        joinedAt: Date.now(),
      };
      stream.viewers.set(viewerId, viewer);
      socket.data.streamCode = stream.code;
      socket.data.role = 'viewer';
      socket.data.viewerId = viewerId;
      socket.join(allRoom(stream));
      socket.join(viewersRoom(stream));
      socket.leave(waitRoom(stream.code));

      ack({
        ok: true,
        code: stream.code,
        viewerId,
        name: viewer.name,
        avatar: viewer.avatar,
        quality: viewer.quality,
        iceServers,
        host: hostInfo(stream),
        allowControl: stream.allowControl,
        media: stream.media,
        viewers: viewerList(stream),
        chat: stream.chat,
        maxViewers: config.maxViewers,
        serverTime: Date.now(),
      });

      emitToHost(stream, 'viewer-joined', { viewer: publicViewer(viewer) });
      emitViewers(stream);
      if (!existing) systemChat(stream, `${viewer.name} schaut zu.`);
      log.info(`${viewer.name} schaut Stream ${stream.code}`);
    });

    on('viewer:update', (payload, ack) => {
      const context = viewerContext(socket);
      if (!context) {
        ack({ ok: false, error: 'NOT_IN_STREAM' });
        return;
      }
      const { stream, viewer } = context;
      const name = sanitizeText(payload.name, 24);
      const previous = viewer.name;
      if (name) viewer.name = sanitizeNickname(name);
      if (AVATAR_REGEX.test(payload.avatar || '')) viewer.avatar = payload.avatar;
      emitToHost(stream, 'viewer-updated', { viewer: publicViewer(viewer) });
      emitViewers(stream);
      if (previous !== viewer.name) systemChat(stream, `${previous} heißt jetzt ${viewer.name}.`);
      ack({ ok: true, name: viewer.name, avatar: viewer.avatar });
    });

    on('viewer:quality', (payload, ack) => {
      const context = viewerContext(socket);
      if (!context) {
        ack({ ok: false, error: 'NOT_IN_STREAM' });
        return;
      }
      if (!STREAM_QUALITIES.includes(payload.quality)) {
        ack({ ok: false, error: 'INVALID_QUALITY' });
        return;
      }
      context.viewer.quality = payload.quality;
      emitToHost(context.stream, 'viewer-quality', { viewerId: context.viewer.id, quality: payload.quality });
      ack({ ok: true, quality: payload.quality });
    });

    on('viewer:restart', (_payload, ack) => {
      const context = viewerContext(socket);
      if (!context) {
        ack({ ok: false, error: 'NOT_IN_STREAM' });
        return;
      }
      if (!context.stream.hostOnline) {
        ack({ ok: false, error: 'HOST_OFFLINE' });
        return;
      }
      emitToHost(context.stream, 'viewer-restart', { viewerId: context.viewer.id });
      ack({ ok: true });
    });

    on('control', (payload, ack) => {
      const context = viewerContext(socket);
      if (!context) {
        ack({ ok: false, error: 'NOT_IN_STREAM' });
        return;
      }
      const { stream, viewer } = context;
      if (!stream.allowControl) {
        ack({ ok: false, error: 'CONTROL_DISABLED', message: 'Der Host hat die Steuerung gesperrt.' });
        return;
      }
      if (!stream.hostOnline) {
        ack({ ok: false, error: 'HOST_OFFLINE', message: 'Der PC ist gerade nicht verbunden.' });
        return;
      }
      const action = payload.action;
      if (!CONTROL_ACTIONS.has(action)) {
        ack({ ok: false, error: 'INVALID_ACTION' });
        return;
      }
      const command = { action, from: { id: viewer.id, name: viewer.name, avatar: viewer.avatar } };
      if (action === 'seek') {
        const time = finiteInRange(payload.time, 0, MAX_MEDIA_TIME);
        if (time === null) {
          ack({ ok: false, error: 'INVALID_TIME' });
          return;
        }
        command.time = roundTime(time);
      }
      if (action === 'seekBy') {
        const delta = finiteInRange(payload.delta, -3600, 3600);
        if (delta === null || delta === 0) {
          ack({ ok: false, error: 'INVALID_DELTA' });
          return;
        }
        command.delta = roundTime(delta);
      }
      emitToHost(stream, 'control', command);
      nsp.to(allRoom(stream)).emit('control-notice', { ...command, ts: Date.now() });
      ack({ ok: true });
    });

    on('remote', (payload, ack) => {
      const context = viewerContext(socket);
      if (!context) {
        ack({ ok: false, error: 'NOT_IN_STREAM' });
        return;
      }
      const { stream, viewer } = context;
      if (!stream.allowControl) {
        ack({ ok: false, error: 'CONTROL_DISABLED', message: 'Der Host hat die Steuerung gesperrt.' });
        return;
      }
      if (!stream.hostOnline) {
        ack({ ok: false, error: 'HOST_OFFLINE', message: 'Der PC ist gerade nicht verbunden.' });
        return;
      }
      const command = sanitizeRemote(payload);
      if (!command) {
        ack({ ok: false, error: 'INVALID_ACTION' });
        return;
      }
      command.from = { id: viewer.id, name: viewer.name, avatar: viewer.avatar };
      emitToHost(stream, 'remote', command);
      ack({ ok: true });
    });

    /* ---------- Gemeinsam ---------- */

    on('signal', (payload, ack) => {
      const description = sanitizeDescription(payload.description);
      const candidate = sanitizeCandidate(payload.candidate);
      const sessionId = typeof payload.sessionId === 'string' && SESSION_ID_REGEX.test(payload.sessionId) ? payload.sessionId : null;
      if (!sessionId || (!description && candidate === undefined)) {
        ack({ ok: false, error: 'INVALID_SIGNAL' });
        return;
      }
      const message = { sessionId };
      if (description) message.description = description;
      if (candidate !== undefined) message.candidate = candidate;

      const host = hostContext(socket);
      if (host) {
        const viewer = typeof payload.to === 'string' ? host.viewers.get(payload.to) : null;
        if (!viewer) {
          ack({ ok: false, error: 'UNKNOWN_VIEWER' });
          return;
        }
        nsp.to(viewer.socketId).emit('signal', { ...message, from: 'host' });
        ack({ ok: true });
        return;
      }
      const context = viewerContext(socket);
      if (!context) {
        ack({ ok: false, error: 'NOT_IN_STREAM' });
        return;
      }
      if (!context.stream.hostOnline) {
        ack({ ok: false, error: 'HOST_OFFLINE' });
        return;
      }
      emitToHost(context.stream, 'signal', { ...message, from: context.viewer.id });
      ack({ ok: true });
    });

    on('chat', (payload, ack) => {
      const text = sanitizeText(payload.text, MAX_CHAT_LENGTH);
      if (!text) {
        ack({ ok: false, error: 'EMPTY_MESSAGE' });
        return;
      }
      const host = hostContext(socket);
      const context = host ? null : viewerContext(socket);
      const stream = host || (context && context.stream);
      if (!stream) {
        ack({ ok: false, error: 'NOT_IN_STREAM' });
        return;
      }
      const from = host
        ? { id: 'host', name: stream.hostName, avatar: stream.hostAvatar, role: 'host' }
        : { id: context.viewer.id, name: context.viewer.name, avatar: context.viewer.avatar, role: 'viewer' };
      const message = { id: nanoid(12), type: 'user', from, text, ts: Date.now() };
      pushChat(stream, message);
      ack({ ok: true, message });
    });

    socket.on('disconnect', () => {
      const stream = getStream(socket);
      if (!stream) return;
      if (socket.data.role === 'host' && stream.hostSocketId === socket.id) {
        stream.hostOnline = false;
        stream.hostSocketId = null;
        nsp.to(viewersRoom(stream)).emit('host-status', { online: false });
        emitViewers(stream);
        clearTimeout(stream.hostGoneTimer);
        stream.hostGoneTimer = setTimeout(() => {
          if (streams.get(stream.code) === stream && !stream.hostOnline) endStream(stream, 'host-timeout');
        }, config.hostGraceMs);
        log.info(`Host von Stream ${stream.code} getrennt – warte ${Math.round(config.hostGraceMs / 1000)} s`);
        return;
      }
      if (socket.data.role === 'viewer') {
        const viewer = stream.viewers.get(socket.data.viewerId);
        if (viewer && viewer.socketId === socket.id) removeViewer(stream, viewer.id, 'left');
      }
    });
  });

  function close() {
    for (const stream of streams.values()) clearTimeout(stream.hostGoneTimer);
    streams.clear();
  }

  return { nsp, streams, close, ice, deriveCode };
}
