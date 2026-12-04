/**
 * Watch Party – Echtzeit-Backend
 *
 * Express (HTTP/Health) + Socket.io (Echtzeit-Sync) mit In-Memory Room-State.
 * Abgesichert durch helmet (HTTP-Header für Express UND die Socket.io-Engine)
 * und cors (Express + Socket.io-Handshake), Origin-Prüfung auch für reine
 * WebSocket-Verbindungen via `allowRequest`.
 *
 * Zusätzlich: Handy-Stream-Modus (Namespace `/stream`, siehe stream.js) mit
 * Zuschauer-Web-App unter `/w/<CODE>`, QR-Codes (`/api/qr.svg`) und
 * LAN-Adressen für den Heimnetz-Betrieb (`/api/info`).
 */
import 'dotenv/config';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import QRCode from 'qrcode';
import { Server } from 'socket.io';
import { customAlphabet, nanoid } from 'nanoid';
import { attachStreamNamespace } from './stream.js';
import { attachSyncNamespace } from './sync.js';

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(SERVER_DIR, 'public');
const require = createRequire(import.meta.url);
const SOCKET_IO_CLIENT = path.join(path.dirname(require.resolve('socket.io/package.json')), 'client-dist', 'socket.io.min.js');
const PACKAGE_VERSION = JSON.parse(fs.readFileSync(path.join(SERVER_DIR, 'package.json'), 'utf8')).version;

/* ------------------------------------------------------------------ */
/* Konfiguration                                                       */
/* ------------------------------------------------------------------ */

function intEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function parseOrigins(raw) {
  if (!raw || !raw.trim()) return ['*'];
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/** Kommagetrennte Liste; nicht gesetzt = Fallback, explizit leer = keine Einträge. */
function listEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function loadConfig(overrides = {}) {
  return {
    port: intEnv('PORT', 3000),
    host: process.env.HOST || '0.0.0.0',
    corsOrigins: parseOrigins(process.env.CORS_ORIGINS),
    maxUsersPerRoom: intEnv('MAX_USERS_PER_ROOM', 8),
    maxRooms: intEnv('MAX_ROOMS', 5000),
    emptyRoomTtlMs: intEnv('EMPTY_ROOM_TTL_MS', 10 * 60 * 1000),
    reconnectGraceMs: intEnv('RECONNECT_GRACE_MS', 45 * 1000),
    maxBufferingMs: intEnv('MAX_BUFFERING_MS', 15 * 1000),
    // Heartbeats direkt nach einem Play/Pause/Seek ignorieren (Race-Schutz).
    syncGuardMs: intEnv('SYNC_GUARD_MS', 2000),
    cleanupIntervalMs: intEnv('CLEANUP_INTERVAL_MS', 60 * 1000),
    chatHistoryLimit: intEnv('CHAT_HISTORY_LIMIT', 100),
    logLevel: process.env.LOG_LEVEL || 'info',
    // Handy-Stream
    maxViewers: intEnv('MAX_VIEWERS', 4),
    maxStreams: intEnv('MAX_STREAMS', 500),
    hostGraceMs: intEnv('HOST_GRACE_MS', 2 * 60 * 1000),
    publicUrl: (process.env.PUBLIC_URL || '').trim().replace(/\/+$/, ''),
    stunUrls: listEnv('STUN_URLS', ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478']),
    turnUrls: listEnv('TURN_URLS', []),
    turnUsername: process.env.TURN_USERNAME || '',
    turnCredential: process.env.TURN_CREDENTIAL || '',
    turnSecret: process.env.TURN_SECRET || '',
    turnTtlSeconds: intEnv('TURN_TTL_SECONDS', 6 * 60 * 60),
    // Cloudflare Realtime TURN (Key-ID + Key-Secret aus dem Dashboard)
    cfTurnKeyId: (process.env.CF_TURN_KEY_ID || '').trim(),
    cfTurnApiToken: (process.env.CF_TURN_API_TOKEN || '').trim(),
    cfTurnApiBase: (process.env.CF_TURN_API_BASE || '').trim(),
    // Geheimnis für feste Stream-Links (Render: automatisch erzeugen lassen)
    streamSecret: process.env.STREAM_SECRET || '',
    // Kurzer Link: Startseite (/) zeigt diesen Stream-Code. Leer = erster PC mit festem Link.
    homeCode: (process.env.HOME_CODE || '').trim(),
    // Sync-Raum: Web-Push (optional; ohne Angabe aus STREAM_SECRET abgeleitet)
    vapidPublicKey: (process.env.VAPID_PUBLIC_KEY || '').trim(),
    vapidPrivateKey: (process.env.VAPID_PRIVATE_KEY || '').trim(),
    vapidSubject: (process.env.VAPID_SUBJECT || '').trim(),
    ...overrides,
  };
}

/* ------------------------------------------------------------------ */
/* Konstanten & Validierung                                           */
/* ------------------------------------------------------------------ */

// Großbuchstaben + Zahlen, ohne leicht verwechselbare Zeichen (0/O, 1/I).
export const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const ROOM_CODE_LENGTH = 6;
const generateRoomCode = customAlphabet(ROOM_CODE_ALPHABET, ROOM_CODE_LENGTH);
const ROOM_CODE_REGEX = new RegExp(`^[${ROOM_CODE_ALPHABET}]{${ROOM_CODE_LENGTH}}$`);

export const ALLOWED_REACTIONS = Object.freeze([
  '❤️', '😂', '😮', '😱', '😢', '🔥', '👏', '🎉', '😍', '👍',
]);

const SYNC_ACTIONS = new Set(['play', 'pause', 'seek']);
const MAX_CHAT_LENGTH = 500;
const MAX_NICKNAME_LENGTH = 24;
const MAX_URL_LENGTH = 2048;
const MAX_MEDIA_TIME = 60 * 60 * 24; // 24h – kein Film ist länger
const ALLOWED_VIDEO_HOSTS = ['netflix.com', 'primevideo.com', 'amazon.de'];
const CONTROL_CHARS = new RegExp('[\\u0000-\\u001F\\u007F-\\u009F\\u200B-\\u200F\\u2028-\\u202E\\u2066-\\u2069]', 'g');

export function sanitizeText(value, maxLength) {
  if (typeof value !== 'string') return '';
  return value
    .normalize('NFC')
    .replace(/\r\n?|\n/g, ' ')
    .replace(CONTROL_CHARS, '')
    .trim()
    .slice(0, maxLength);
}

export function sanitizeNickname(value) {
  return sanitizeText(value, MAX_NICKNAME_LENGTH) || 'Gast';
}

export function normalizeRoomCode(value) {
  if (typeof value !== 'string') return null;
  const code = value.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return ROOM_CODE_REGEX.test(code) ? code : null;
}

function isValidClientId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(value);
}

function toMediaTime(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > MAX_MEDIA_TIME) return null;
  return Math.round(number * 1000) / 1000;
}

function toPlaybackRate(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0.25 && number <= 4 ? number : 1;
}

/** Client-Zeitstempel (bereits auf Serverzeit umgerechnet) plausibilisieren. */
function toServerTimestamp(value, now) {
  const number = Number(value);
  if (!Number.isFinite(number)) return now;
  if (number > now + 2000 || number < now - 15000) return now;
  return Math.min(number, now);
}

export function sanitizeVideoUrl(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_URL_LENGTH) return '';
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return '';
    const host = url.hostname.toLowerCase();
    const allowed = ALLOWED_VIDEO_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`));
    if (!allowed) return '';
    url.hash = '';
    return url.toString();
  } catch {
    return '';
  }
}

/**
 * Nur Zuschauer-Links (`http(s)://host[:port]/w/CODE` oder der kurze Link
 * `http(s)://host[:port]/`) dürfen als QR-Code erzeugt werden – der Endpunkt
 * ist kein allgemeiner QR-Generator.
 */
export function sanitizeViewerUrl(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 300) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password) return null;
    if (url.pathname === '/') return `${url.origin}/`;
    const match = url.pathname.match(/^\/w\/([A-Za-z0-9]{6})\/?$/);
    const code = match ? normalizeRoomCode(match[1]) : null;
    if (!code) return null;
    return `${url.origin}/w/${code}`;
  } catch {
    return null;
  }
}

const VIRTUAL_ADAPTER = /vEthernet|virtualbox|vmware|vbox|wsl|hyper-v|docker|br-|veth|utun|tailscale|zerotier|loopback|npcap/i;

/** IPv4-Adressen dieses Rechners im lokalen Netz, beste zuerst (WLAN/LAN vor VMs/VPN). */
export function lanAddresses(interfaces = os.networkInterfaces()) {
  const score = (address, name) => {
    let value = 0;
    if (address.startsWith('192.168.')) value = 3;
    else if (address.startsWith('10.')) value = 2;
    else if (/^172\.(1[6-9]|2\d|3[01])\./.test(address)) value = 1;
    if (VIRTUAL_ADAPTER.test(name)) value -= 5;
    return value;
  };
  const result = [];
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries || []) {
      const isV4 = entry.family === 'IPv4' || entry.family === 4;
      if (!isV4 || entry.internal || entry.address.startsWith('169.254.')) continue;
      result.push({ address: entry.address, interface: name, score: score(entry.address, name) });
    }
  }
  return result.sort((a, b) => b.score - a.score).map(({ address, interface: name }) => ({ address, interface: name }));
}

function isLoopbackAddress(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

/** Einfacher Token-Bucket pro Socket & Event gegen Spam/Flooding. */
function createRateLimiter(limits) {
  const buckets = new Map();
  return function allow(key) {
    const limit = limits[key];
    if (!limit) return true;
    const now = Date.now();
    const bucket = buckets.get(key) || { tokens: limit.capacity, updatedAt: now };
    const elapsed = (now - bucket.updatedAt) / 1000;
    bucket.tokens = Math.min(limit.capacity, bucket.tokens + elapsed * limit.refillPerSecond);
    bucket.updatedAt = now;
    if (bucket.tokens < 1) {
      buckets.set(key, bucket);
      return false;
    }
    bucket.tokens -= 1;
    buckets.set(key, bucket);
    return true;
  };
}

const RATE_LIMITS = {
  'create-room': { capacity: 5, refillPerSecond: 0.2 },
  'join-room': { capacity: 10, refillPerSecond: 0.5 },
  'sync-event': { capacity: 20, refillPerSecond: 5 },
  heartbeat: { capacity: 5, refillPerSecond: 1 },
  'buffer-state': { capacity: 20, refillPerSecond: 4 },
  'chat-message': { capacity: 8, refillPerSecond: 1.5 },
  'send-reaction': { capacity: 15, refillPerSecond: 4 },
  typing: { capacity: 10, refillPerSecond: 3 },
  'video-changed': { capacity: 6, refillPerSecond: 0.5 },
  'update-nickname': { capacity: 4, refillPerSecond: 0.2 },
  'time-sync': { capacity: 20, refillPerSecond: 5 },
};

/* ------------------------------------------------------------------ */
/* Logging                                                             */
/* ------------------------------------------------------------------ */

const LOG_LEVELS = { silent: 0, error: 1, warn: 2, info: 3, debug: 4 };

function createLogger(level) {
  const threshold = LOG_LEVELS[level] ?? LOG_LEVELS.info;
  const write = (name, message, meta) => {
    if ((LOG_LEVELS[name] ?? 0) > threshold) return;
    const line = `[${new Date().toISOString()}] ${name.toUpperCase().padEnd(5)} ${message}`;
    const output = name === 'error' ? console.error : console.log;
    if (meta !== undefined) output(line, meta);
    else output(line);
  };
  return {
    error: (message, meta) => write('error', message, meta),
    warn: (message, meta) => write('warn', message, meta),
    info: (message, meta) => write('info', message, meta),
    debug: (message, meta) => write('debug', message, meta),
  };
}

/* ------------------------------------------------------------------ */
/* Server                                                              */
/* ------------------------------------------------------------------ */

export async function startServer(overrides = {}) {
  const config = loadConfig(overrides);
  const log = createLogger(config.logLevel);

  /** @type {Map<string, any>} roomCode -> Room */
  const rooms = new Map();

  const isOriginAllowed = (origin) => {
    if (!origin) return true; // z. B. curl, Server-zu-Server, Health-Checks
    if (config.corsOrigins.includes('*')) return true;
    return config.corsOrigins.some((allowed) => {
      if (allowed.endsWith('*')) return origin.startsWith(allowed.slice(0, -1));
      return origin === allowed;
    });
  };

  /** Die Zuschauer-Seite wird von diesem Server ausgeliefert -> eigener Origin ist immer erlaubt. */
  const isSameOrigin = (req) => {
    const origin = req.headers.origin;
    if (!origin) return false;
    try {
      const { host } = new URL(origin);
      const hosts = [req.headers.host, req.headers['x-forwarded-host']]
        .filter(Boolean)
        .flatMap((value) => String(value).split(',').map((entry) => entry.trim().toLowerCase()));
      return hosts.includes(host.toLowerCase());
    } catch {
      return false;
    }
  };

  const corsOptions = {
    origin: (origin, callback) => callback(null, isOriginAllowed(origin)),
    methods: ['GET', 'POST', 'OPTIONS'],
    credentials: false,
    maxAge: 600,
  };

  const helmetOptions = {
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    contentSecurityPolicy: {
      useDefaults: true,
      directives: { 'default-src': ["'none'"], 'frame-ancestors': ["'none'"] },
    },
  };

  // Zuschauer-Seite: nur eigene Skripte/Styles, Avatare von picsum.photos,
  // WebSocket zum eigenen Server. KEIN upgrade-insecure-requests, damit die
  // Seite im Heimnetz auch über http://192.168.x.y:3000 funktioniert.
  const viewerHelmet = helmet({
    crossOriginResourcePolicy: { policy: 'same-origin' },
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        'default-src': ["'self'"],
        'script-src': ["'self'"],
        'style-src': ["'self'"],
        'img-src': ["'self'", 'data:', 'https://picsum.photos', 'https://fastly.picsum.photos'],
        'connect-src': ["'self'", 'ws:', 'wss:'],
        'media-src': ["'self'", 'blob:', 'mediastream:'],
        'font-src': ["'self'"],
        'manifest-src': ["'self'"],
        'object-src': ["'none'"],
        'base-uri': ["'none'"],
        'form-action': ["'self'"],
        'frame-ancestors': ["'none'"],
      },
    },
  });

  /* ---------------- Express ---------------- */
  const app = express();
  app.set('trust proxy', 1);
  app.use(helmet(helmetOptions));
  app.use(cors(corsOptions));
  app.use(express.json({ limit: '10kb' }));

  const startedAt = Date.now();
  let listeningPort = config.port;

  const sendViewerPage = (_req, res) => {
    res.set('Cache-Control', 'no-cache');
    res.sendFile(path.join(PUBLIC_DIR, 'w.html'));
  };

  app.get('/', (req, res, next) => {
    // Browser (Handy) bekommen die Code-Eingabe, API-Clients weiterhin JSON.
    if (req.accepts(['json', 'html']) === 'html') {
      viewerHelmet(req, res, (error) => (error ? next(error) : sendViewerPage(req, res)));
      return;
    }
    res.json({
      name: 'watch-party-server',
      status: 'ok',
      message: 'Watch-Party Backend läuft. Verbinde dich über die Chrome Extension.',
    });
  });

  app.get(['/w', '/w/:code'], viewerHelmet, sendViewerPage);

  // Sync-Raum: beide schauen in der eigenen App, der Raum hält Zeit, Pause & Chat zusammen.
  app.get(['/sync', '/s', '/s/:code'], viewerHelmet, (_req, res) => {
    res.set('Cache-Control', 'no-cache');
    res.sendFile(path.join(PUBLIC_DIR, 'sync.html'));
  });
  // Service Worker (Push-Benachrichtigungen) muss im Wurzelverzeichnis liegen.
  app.get('/sync-sw.js', viewerHelmet, (_req, res) => {
    res.set('Cache-Control', 'no-cache');
    res.type('application/javascript').sendFile(path.join(PUBLIC_DIR, 'sync-sw.js'));
  });

  app.get('/static/vendor/socket.io.min.js', (_req, res) => {
    res.set('Cache-Control', 'public, max-age=86400');
    res.sendFile(SOCKET_IO_CLIENT);
  });
  app.use('/static', viewerHelmet, express.static(PUBLIC_DIR, { index: false, maxAge: '10m' }));

  app.get('/api/qr.svg', async (req, res, next) => {
    const target = sanitizeViewerUrl(typeof req.query.url === 'string' ? req.query.url : '');
    if (!target) {
      res.status(400).json({ error: 'INVALID_URL' });
      return;
    }
    try {
      const svg = await QRCode.toString(target, {
        type: 'svg',
        errorCorrectionLevel: 'M',
        margin: 1,
        color: { dark: '#111114', light: '#ffffff' },
      });
      res.type('image/svg+xml').set('Cache-Control', 'public, max-age=86400').send(svg);
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/info', (req, res) => {
    // LAN-Adressen nur für Anfragen vom selben Rechner (die Extension auf dem
    // Host-PC) – ein öffentlich gehosteter Server verrät so keine Interna.
    const local = isLoopbackAddress(req.socket.remoteAddress || '');
    res.set('Cache-Control', 'no-store');
    res.json({
      name: 'watch-party-server',
      version: PACKAGE_VERSION,
      port: listeningPort,
      lanAddresses: local ? lanAddresses() : [],
      publicUrl: config.publicUrl || null,
      turn: streamHub.ice.hasTurn,
      turnProvider: streamHub.ice.provider,
      maxViewers: config.maxViewers,
    });
  });

  app.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
      rooms: rooms.size,
      streams: streamHub.streams.size,
      syncRooms: syncHub.rooms.size,
      connections: io.engine.clientsCount,
      serverTime: Date.now(),
    });
  });

  app.use((_req, res) => {
    res.status(404).json({ error: 'NOT_FOUND' });
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    log.error('Express-Fehler', err);
    res.status(err.status || 500).json({ error: 'INTERNAL_ERROR' });
  });

  /* ---------------- HTTP + Socket.io ---------------- */
  const httpServer = http.createServer(app);

  const io = new Server(httpServer, {
    serveClient: false,
    pingInterval: 20000,
    pingTimeout: 20000,
    maxHttpBufferSize: 64 * 1024,
    transports: ['websocket', 'polling'],
    // CORS greift bei reinen WebSockets nicht – Origin daher explizit prüfen.
    allowRequest: (req, callback) => callback(null, isOriginAllowed(req.headers.origin) || isSameOrigin(req)),
  });

  // helmet + cors auf alle HTTP-Requests der Socket.io-Engine anwenden
  // (Handshake, Long-Polling, Upgrade). Einzige CORS-Quelle für Socket.io.
  io.engine.use(helmet(helmetOptions));
  io.engine.use(cors(corsOptions));

  /* ---------------- Handy-Stream (/stream) ---------------- */
  const streamHub = attachStreamNamespace(io, {
    config,
    log,
    sanitizeText,
    sanitizeNickname,
    normalizeCode: normalizeRoomCode,
    generateCode: generateRoomCode,
    codeAlphabet: ROOM_CODE_ALPHABET,
    codeLength: ROOM_CODE_LENGTH,
    createRateLimiter,
  });

  /* ---------------- Sync-Raum fürs Handy (/sync) ---------------- */
  const syncHub = attachSyncNamespace(io, {
    config,
    log,
    sanitizeText,
    sanitizeNickname,
    normalizeCode: normalizeRoomCode,
    generateCode: generateRoomCode,
    createRateLimiter,
    sendPush: overrides.sendPush,
  });

  /* ---------------- Room-Helfer ---------------- */

  function createUniqueRoomCode() {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const code = generateRoomCode();
      if (!rooms.has(code)) return code;
    }
    throw new Error('Konnte keinen freien Raum-Code erzeugen');
  }

  function createRoom(hostClientId) {
    const now = Date.now();
    const room = {
      code: createUniqueRoomCode(),
      createdAt: now,
      hostClientId,
      video: {
        isPlaying: false,
        currentTime: 0,
        lastUpdated: now,
        videoUrl: '',
        playbackRate: 1,
        holdForBuffering: false,
      },
      /** @type {Map<string, any>} clientId -> User */
      users: new Map(),
      chatHistory: [],
      emptySince: null,
      lastSyncEventAt: 0,
    };
    rooms.set(room.code, room);
    return room;
  }

  /** Aktuelle Position des Raums zum Zeitpunkt `at` (Serverzeit). */
  function extrapolatedTime(video, at = Date.now()) {
    if (!video.isPlaying || video.holdForBuffering) return video.currentTime;
    const elapsed = Math.max(0, at - video.lastUpdated) / 1000;
    return Math.round((video.currentTime + elapsed * video.playbackRate) * 1000) / 1000;
  }

  function publicUser(room, user) {
    return {
      clientId: user.clientId,
      socketId: user.socketId,
      nickname: user.nickname,
      isBuffering: user.isBuffering,
      connected: user.connected,
      joinedAt: user.joinedAt,
      isHost: room.hostClientId === user.clientId,
    };
  }

  function userList(room) {
    return [...room.users.values()]
      .sort((a, b) => a.joinedAt - b.joinedAt)
      .map((user) => publicUser(room, user));
  }

  function bufferingUsers(room) {
    return [...room.users.values()]
      .filter((user) => user.connected && user.isBuffering)
      .map((user) => ({ clientId: user.clientId, nickname: user.nickname }));
  }

  function roomSnapshot(room) {
    return {
      roomCode: room.code,
      hostClientId: room.hostClientId,
      video: { ...room.video },
      users: userList(room),
      bufferingUsers: bufferingUsers(room),
      serverTime: Date.now(),
    };
  }

  function pushChat(room, message) {
    room.chatHistory.push(message);
    if (room.chatHistory.length > config.chatHistoryLimit) {
      room.chatHistory.splice(0, room.chatHistory.length - config.chatHistoryLimit);
    }
  }

  function emitSystemMessage(room, text, kind = 'info', clientId = null) {
    const message = {
      id: nanoid(12),
      type: 'system',
      kind,
      text,
      clientId,
      timestamp: Date.now(),
    };
    pushChat(room, message);
    io.to(room.code).emit('chat-message', message);
  }

  function emitUsers(room) {
    io.to(room.code).emit('users-update', {
      users: userList(room),
      hostClientId: room.hostClientId,
      bufferingUsers: bufferingUsers(room),
    });
  }

  function clearUserTimers(user) {
    clearTimeout(user.removeTimer);
    clearTimeout(user.bufferTimer);
    user.removeTimer = null;
    user.bufferTimer = null;
  }

  /**
   * Buffering-Status setzen und den Raum-Takt beim ersten/letzten Buffernden
   * einfrieren/fortsetzen. `reportedTime` = Position des buffernden Clients.
   */
  function setBuffering(room, user, isBuffering, reportedTime = null) {
    if (user.isBuffering === isBuffering) return false;
    const wasAnyBuffering = bufferingUsers(room).length > 0;
    user.isBuffering = isBuffering;
    clearTimeout(user.bufferTimer);
    user.bufferTimer = null;

    if (isBuffering) {
      // Sicherheitsnetz: niemand darf den Raum ewig blockieren.
      user.bufferTimer = setTimeout(() => {
        if (rooms.get(room.code) === room && user.isBuffering) {
          log.debug(`Buffering-Timeout für ${user.nickname} in ${room.code}`);
          setBuffering(room, user, false);
          broadcastBuffering(room);
        }
      }, config.maxBufferingMs);
    }

    const now = Date.now();
    const isAnyBuffering = bufferingUsers(room).length > 0;
    if (!wasAnyBuffering && isAnyBuffering && room.video.isPlaying && !room.video.holdForBuffering) {
      const expected = extrapolatedTime(room.video, now);
      // Auf die Position des Buffernden einfrieren (er ist hinten), sofern plausibel.
      room.video.currentTime =
        reportedTime !== null && Math.abs(reportedTime - expected) < 10 ? Math.min(reportedTime, expected) : expected;
      room.video.lastUpdated = now;
      room.video.holdForBuffering = true;
    } else if (wasAnyBuffering && !isAnyBuffering && room.video.holdForBuffering) {
      room.video.lastUpdated = now;
      room.video.holdForBuffering = false;
    }
    return true;
  }

  function broadcastBuffering(room) {
    io.to(room.code).emit('buffer-update', {
      bufferingUsers: bufferingUsers(room),
      video: { ...room.video },
      users: userList(room),
      serverTime: Date.now(),
    });
  }

  function reassignHost(room) {
    const candidates = [...room.users.values()].sort((a, b) => a.joinedAt - b.joinedAt);
    const next = candidates.find((user) => user.connected) || candidates[0];
    if (!next || next.clientId === room.hostClientId) return;
    room.hostClientId = next.clientId;
    io.to(room.code).emit('host-changed', {
      hostClientId: next.clientId,
      nickname: next.nickname,
      users: userList(room),
    });
    emitSystemMessage(room, `${next.nickname} ist jetzt Host.`, 'host', next.clientId);
  }

  function removeUser(room, clientId, reason) {
    const user = room.users.get(clientId);
    if (!user) return;
    clearUserTimers(user);
    const wasBuffering = user.isBuffering;
    if (wasBuffering) setBuffering(room, user, false);
    room.users.delete(clientId);

    const socket = io.sockets.sockets.get(user.socketId);
    if (socket && socket.data.roomCode === room.code) {
      socket.leave(room.code);
      socket.data.roomCode = null;
    }

    log.info(`${user.nickname} hat Raum ${room.code} verlassen (${reason})`);

    if (room.users.size === 0) {
      if (reason === 'left') {
        rooms.delete(room.code);
        log.info(`Raum ${room.code} gelöscht (leer)`);
        return;
      }
      room.emptySince = Date.now();
      return;
    }

    io.to(room.code).emit('user-left', {
      clientId,
      nickname: user.nickname,
      reason,
      users: userList(room),
    });
    emitSystemMessage(
      room,
      reason === 'timeout' ? `${user.nickname} hat die Verbindung verloren.` : `${user.nickname} hat den Raum verlassen.`,
      'leave',
      clientId,
    );
    if (wasBuffering) broadcastBuffering(room);
    if (room.hostClientId === clientId) reassignHost(room);
  }

  function updateEmptyState(room) {
    const anyConnected = [...room.users.values()].some((user) => user.connected);
    room.emptySince = anyConnected ? null : room.emptySince ?? Date.now();
  }

  function getContext(socket) {
    const roomCode = socket.data.roomCode;
    if (!roomCode) return null;
    const room = rooms.get(roomCode);
    if (!room) {
      socket.data.roomCode = null;
      return null;
    }
    const user = room.users.get(socket.data.clientId);
    if (!user || user.socketId !== socket.id) return null;
    return { room, user };
  }

  function leaveCurrentRoom(socket, reason) {
    const context = getContext(socket);
    if (context) removeUser(context.room, context.user.clientId, reason);
    if (socket.data.roomCode) socket.leave(socket.data.roomCode);
    socket.data.roomCode = null;
  }

  function attachUser(socket, room, { clientId, nickname }) {
    const now = Date.now();
    let user = room.users.get(clientId);
    let rejoined = false;

    if (user) {
      rejoined = true;
      clearUserTimers(user);
      if (user.socketId !== socket.id) {
        const oldSocket = io.sockets.sockets.get(user.socketId);
        if (oldSocket) {
          oldSocket.leave(room.code);
          oldSocket.data.roomCode = null;
          oldSocket.emit('session-replaced', { roomCode: room.code });
        }
      }
      user.socketId = socket.id;
      user.connected = true;
      user.nickname = nickname;
      if (user.isBuffering) setBuffering(room, user, false);
    } else {
      user = {
        clientId,
        socketId: socket.id,
        nickname,
        isBuffering: false,
        connected: true,
        joinedAt: now,
        removeTimer: null,
        bufferTimer: null,
      };
      room.users.set(clientId, user);
    }

    socket.join(room.code);
    socket.data.roomCode = room.code;
    socket.data.clientId = clientId;
    room.emptySince = null;

    // Host ist (z. B. nach Timeout) nicht mehr im Raum -> neuen bestimmen.
    if (!room.users.has(room.hostClientId)) {
      room.hostClientId = clientId;
    }

    return { user, rejoined };
  }

  /* ---------------- Socket-Events ---------------- */

  io.on('connection', (socket) => {
    const allow = createRateLimiter(RATE_LIMITS);
    socket.data.roomCode = null;
    socket.data.clientId = null;
    log.debug(`Socket verbunden: ${socket.id}`);

    /** Wrapper: Ack absichern, Rate-Limit prüfen, Fehler abfangen. */
    const on = (event, handler) => {
      socket.on(event, (...args) => {
        const maybeAck = args[args.length - 1];
        const ack = typeof maybeAck === 'function' ? maybeAck : () => {};
        const payload = typeof args[0] === 'object' && args[0] !== null ? args[0] : {};
        if (!allow(event)) {
          ack({ ok: false, error: 'RATE_LIMITED', message: 'Zu viele Anfragen – bitte kurz warten.' });
          return;
        }
        try {
          handler(payload, ack);
        } catch (error) {
          log.error(`Fehler in Event "${event}"`, error);
          ack({ ok: false, error: 'INTERNAL_ERROR', message: 'Interner Serverfehler.' });
        }
      });
    };

    on('time-sync', (_payload, ack) => {
      ack({ ok: true, serverTime: Date.now() });
    });

    on('create-room', (payload, ack) => {
      if (rooms.size >= config.maxRooms) {
        ack({ ok: false, error: 'SERVER_FULL', message: 'Der Server ist voll. Bitte später erneut versuchen.' });
        return;
      }
      const clientId = isValidClientId(payload.clientId) ? payload.clientId : nanoid(21);
      const nickname = sanitizeNickname(payload.nickname);

      leaveCurrentRoom(socket, 'left');
      const room = createRoom(clientId);

      const videoUrl = sanitizeVideoUrl(payload.videoUrl);
      if (videoUrl) room.video.videoUrl = videoUrl;
      const initialTime = toMediaTime(payload.currentTime);
      if (initialTime !== null) room.video.currentTime = initialTime;

      attachUser(socket, room, { clientId, nickname });
      emitSystemMessage(room, `${nickname} hat den Raum erstellt.`, 'join', clientId);
      log.info(`Raum ${room.code} erstellt von ${nickname}`);

      ack({
        ok: true,
        roomCode: room.code,
        clientId,
        isHost: true,
        room: roomSnapshot(room),
        chatHistory: room.chatHistory,
      });
    });

    on('join-room', (payload, ack) => {
      const roomCode = normalizeRoomCode(payload.roomCode);
      if (!roomCode) {
        ack({ ok: false, error: 'INVALID_CODE', message: 'Ungültiger Raum-Code (6 Zeichen).' });
        return;
      }
      const room = rooms.get(roomCode);
      if (!room) {
        ack({ ok: false, error: 'ROOM_NOT_FOUND', message: 'Raum nicht gefunden oder abgelaufen.' });
        return;
      }
      const clientId = isValidClientId(payload.clientId) ? payload.clientId : nanoid(21);
      const nickname = sanitizeNickname(payload.nickname);
      const known = room.users.has(clientId);
      const connectedCount = [...room.users.values()].filter((user) => user.connected).length;
      if (!known && connectedCount >= config.maxUsersPerRoom) {
        ack({ ok: false, error: 'ROOM_FULL', message: 'Der Raum ist voll.' });
        return;
      }

      if (socket.data.roomCode && socket.data.roomCode !== roomCode) leaveCurrentRoom(socket, 'left');

      const previousNickname = room.users.get(clientId)?.nickname;
      const { user, rejoined } = attachUser(socket, room, { clientId, nickname });

      ack({
        ok: true,
        roomCode: room.code,
        clientId,
        isHost: room.hostClientId === clientId,
        rejoined,
        room: roomSnapshot(room),
        chatHistory: room.chatHistory,
      });

      if (rejoined) {
        emitUsers(room);
        if (previousNickname && previousNickname !== nickname) {
          emitSystemMessage(room, `${previousNickname} heißt jetzt ${nickname}.`, 'info');
        }
        log.debug(`${nickname} erneut mit ${room.code} verbunden`);
      } else {
        socket.to(room.code).emit('user-joined', {
          user: publicUser(room, user),
          users: userList(room),
        });
        emitSystemMessage(room, `${nickname} ist beigetreten.`, 'join', clientId);
        log.info(`${nickname} ist Raum ${room.code} beigetreten`);
      }
    });

    on('leave-room', (_payload, ack) => {
      leaveCurrentRoom(socket, 'left');
      ack({ ok: true });
    });

    on('update-nickname', (payload, ack) => {
      const context = getContext(socket);
      if (!context) {
        ack({ ok: false, error: 'NOT_IN_ROOM' });
        return;
      }
      const nickname = sanitizeNickname(payload.nickname);
      const previous = context.user.nickname;
      if (previous !== nickname) {
        context.user.nickname = nickname;
        emitUsers(context.room);
        emitSystemMessage(context.room, `${previous} heißt jetzt ${nickname}.`, 'info');
      }
      ack({ ok: true, nickname });
    });

    on('sync-event', (payload, ack) => {
      const context = getContext(socket);
      if (!context) {
        ack({ ok: false, error: 'NOT_IN_ROOM' });
        return;
      }
      const { room, user } = context;
      const action = payload.action;
      const currentTime = toMediaTime(payload.currentTime);
      if (!SYNC_ACTIONS.has(action) || currentTime === null) {
        ack({ ok: false, error: 'INVALID_PAYLOAD' });
        return;
      }
      const now = Date.now();
      const video = room.video;
      room.lastSyncEventAt = now;
      video.currentTime = currentTime;
      video.lastUpdated = toServerTimestamp(payload.timestamp, now);
      video.playbackRate = toPlaybackRate(payload.playbackRate ?? video.playbackRate);
      if (action === 'play') video.isPlaying = true;
      if (action === 'pause') video.isPlaying = false;
      if (action === 'seek' && typeof payload.isPlaying === 'boolean') video.isPlaying = payload.isPlaying;

      // Ein expliziter Befehl löst eine evtl. hängende Buffer-Sperre.
      if (action !== 'seek' && video.holdForBuffering && bufferingUsers(room).length === 0) {
        video.holdForBuffering = false;
      }

      socket.to(room.code).emit('sync-event', {
        action,
        video: { ...video },
        from: { clientId: user.clientId, nickname: user.nickname },
        serverTime: now,
      });
      ack({ ok: true, video: { ...video }, serverTime: now });
    });

    on('heartbeat', (payload, ack) => {
      const context = getContext(socket);
      if (!context) {
        ack({ ok: false, error: 'NOT_IN_ROOM' });
        return;
      }
      const { room, user } = context;
      if (room.hostClientId !== user.clientId) {
        ack({ ok: false, error: 'NOT_HOST' });
        return;
      }
      const currentTime = toMediaTime(payload.currentTime);
      if (currentTime === null || typeof payload.isPlaying !== 'boolean') {
        ack({ ok: false, error: 'INVALID_PAYLOAD' });
        return;
      }
      // Während jemand buffert, ist der Takt eingefroren – Heartbeats ignorieren.
      if (room.video.holdForBuffering) {
        ack({ ok: true, ignored: 'BUFFERING' });
        return;
      }
      const now = Date.now();
      // Ein Heartbeat, der sich mit einem frischen Play/Pause/Seek kreuzt, darf
      // diesen nicht überschreiben (z. B. Gast pausiert, Host-Heartbeat noch "playing").
      if (now - room.lastSyncEventAt < config.syncGuardMs) {
        ack({ ok: true, ignored: 'RECENT_SYNC' });
        return;
      }
      // Play/Pause wird ausschließlich über sync-event gesteuert; ein Heartbeat
      // mit abweichendem Zustand korrigiert nur die Zeit, nicht den Zustand.
      if (payload.isPlaying !== room.video.isPlaying) {
        ack({ ok: true, ignored: 'STATE_MISMATCH', video: { ...room.video } });
        return;
      }
      room.video.currentTime = currentTime;
      room.video.lastUpdated = toServerTimestamp(payload.timestamp, now);
      room.video.playbackRate = toPlaybackRate(payload.playbackRate ?? room.video.playbackRate);

      socket.to(room.code).emit('heartbeat', {
        video: { ...room.video },
        hostClientId: room.hostClientId,
        serverTime: now,
      });
      ack({ ok: true, serverTime: now });
    });

    on('buffer-state', (payload, ack) => {
      const context = getContext(socket);
      if (!context) {
        ack({ ok: false, error: 'NOT_IN_ROOM' });
        return;
      }
      const changed = setBuffering(
        context.room,
        context.user,
        payload.isBuffering === true,
        toMediaTime(payload.currentTime),
      );
      if (changed) broadcastBuffering(context.room);
      ack({ ok: true, bufferingUsers: bufferingUsers(context.room) });
    });

    on('video-changed', (payload, ack) => {
      const context = getContext(socket);
      if (!context) {
        ack({ ok: false, error: 'NOT_IN_ROOM' });
        return;
      }
      const { room, user } = context;
      const videoUrl = sanitizeVideoUrl(payload.videoUrl);
      if (!videoUrl) {
        ack({ ok: false, error: 'INVALID_URL' });
        return;
      }
      if (videoUrl === room.video.videoUrl) {
        ack({ ok: true, unchanged: true, video: { ...room.video } });
        return;
      }
      const now = Date.now();
      const isFirstVideo = !room.video.videoUrl;
      room.lastSyncEventAt = now;
      room.video.videoUrl = videoUrl;
      room.video.currentTime = toMediaTime(payload.currentTime) ?? 0;
      room.video.isPlaying = payload.isPlaying === true;
      room.video.lastUpdated = toServerTimestamp(payload.timestamp, now);
      room.video.holdForBuffering = false;
      for (const member of room.users.values()) {
        if (member.isBuffering) {
          member.isBuffering = false;
          clearTimeout(member.bufferTimer);
          member.bufferTimer = null;
        }
      }

      socket.to(room.code).emit('video-changed', {
        video: { ...room.video },
        from: { clientId: user.clientId, nickname: user.nickname },
        serverTime: now,
      });
      emitSystemMessage(
        room,
        isFirstVideo ? `${user.nickname} hat das Video für die Party festgelegt.` : `${user.nickname} hat das Video gewechselt.`,
        'video',
        user.clientId,
      );
      ack({ ok: true, video: { ...room.video } });
    });

    on('chat-message', (payload, ack) => {
      const context = getContext(socket);
      if (!context) {
        ack({ ok: false, error: 'NOT_IN_ROOM' });
        return;
      }
      const text = sanitizeText(payload.text, MAX_CHAT_LENGTH);
      if (!text) {
        ack({ ok: false, error: 'EMPTY_MESSAGE' });
        return;
      }
      const { room, user } = context;
      const message = {
        id: nanoid(12),
        type: 'user',
        clientId: user.clientId,
        nickname: user.nickname,
        text,
        timestamp: Date.now(),
      };
      pushChat(room, message);
      io.to(room.code).emit('chat-message', message);
      socket.to(room.code).emit('typing', { clientId: user.clientId, nickname: user.nickname, isTyping: false });
      ack({ ok: true, message });
    });

    on('send-reaction', (payload, ack) => {
      const context = getContext(socket);
      if (!context) {
        ack({ ok: false, error: 'NOT_IN_ROOM' });
        return;
      }
      if (!ALLOWED_REACTIONS.includes(payload.emoji)) {
        ack({ ok: false, error: 'INVALID_REACTION' });
        return;
      }
      const reaction = {
        id: nanoid(10),
        emoji: payload.emoji,
        clientId: context.user.clientId,
        nickname: context.user.nickname,
        timestamp: Date.now(),
      };
      io.to(context.room.code).emit('reaction', reaction);
      ack({ ok: true, reaction });
    });

    on('typing', (payload, ack) => {
      const context = getContext(socket);
      if (!context) {
        ack({ ok: false, error: 'NOT_IN_ROOM' });
        return;
      }
      socket.to(context.room.code).emit('typing', {
        clientId: context.user.clientId,
        nickname: context.user.nickname,
        isTyping: payload.isTyping === true,
      });
      ack({ ok: true });
    });

    socket.on('disconnect', (reason) => {
      log.debug(`Socket getrennt: ${socket.id} (${reason})`);
      const context = getContext(socket);
      if (!context) return;
      const { room, user } = context;
      user.connected = false;
      if (user.isBuffering) {
        setBuffering(room, user, false);
        broadcastBuffering(room);
      }
      updateEmptyState(room);
      emitUsers(room);
      clearTimeout(user.removeTimer);
      user.removeTimer = setTimeout(() => {
        const current = rooms.get(room.code);
        const stillThere = current?.users.get(user.clientId);
        if (current === room && stillThere && !stillThere.connected) {
          removeUser(room, user.clientId, 'timeout');
        }
      }, config.reconnectGraceMs);
    });
  });

  /* ---------------- Aufräumen ---------------- */

  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [code, room] of rooms) {
      if (room.emptySince && now - room.emptySince > config.emptyRoomTtlMs) {
        for (const user of room.users.values()) clearUserTimers(user);
        rooms.delete(code);
        log.info(`Raum ${code} nach Inaktivität entfernt`);
      }
    }
  }, config.cleanupIntervalMs);
  cleanupTimer.unref();

  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(config.port, config.host, () => {
      httpServer.off('error', reject);
      resolve();
    });
  });

  const address = httpServer.address();
  const port = typeof address === 'object' && address ? address.port : config.port;
  listeningPort = port;
  log.info(`Watch-Party Server läuft auf http://localhost:${port} (CORS: ${config.corsOrigins.join(', ')})`);
  const lan = lanAddresses();
  if (lan.length > 0 && (config.host === '0.0.0.0' || config.host === '::')) {
    log.info(`Handy-Stream im Heimnetz: http://${lan[0].address}:${port}`);
  }

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    clearInterval(cleanupTimer);
    streamHub.close();
    syncHub.close();
    for (const room of rooms.values()) {
      for (const user of room.users.values()) clearUserTimers(user);
    }
    rooms.clear();
    await new Promise((resolve) => {
      io.close(() => resolve());
    });
    if (httpServer.listening) {
      await new Promise((resolve) => httpServer.close(() => resolve()));
    }
  }

  return { app, io, httpServer, rooms, streams: streamHub.streams, streamHub, syncHub, port, config, close };
}

/* ------------------------------------------------------------------ */
/* Direktstart: `node server.js`                                       */
/* ------------------------------------------------------------------ */

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  startServer()
    .then(({ close }) => {
      const shutdown = (signal) => {
        console.log(`\n${signal} empfangen – fahre Server herunter …`);
        const forceExit = setTimeout(() => process.exit(1), 8000);
        forceExit.unref();
        close().then(() => process.exit(0));
      };
      process.on('SIGINT', () => shutdown('SIGINT'));
      process.on('SIGTERM', () => shutdown('SIGTERM'));
    })
    .catch((error) => {
      console.error('Server konnte nicht gestartet werden:', error);
      process.exit(1);
    });
}
