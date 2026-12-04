/**
 * Watch Party – Sync-Raum fürs Handy (Socket.io-Namespace `/sync`)
 *
 * Für zwei (bis sechs) Handys, die denselben Film in der eigenen App schauen
 * (HBO Max, Netflix, Prime Video, YouTube). Das Bild läuft NICHT über diesen
 * Server – jede App spielt selbst ab, der Kopierschutz bleibt unangetastet.
 * Der Raum hält nur zusammen, was beide brauchen:
 *  - gemeinsame Uhr: Position + Zustand (läuft / pausiert), Start mit Countdown
 *  - wer was gedrückt hat (Pause, Weiter, Spulen) – mit Zeitstempel
 *  - Chat und Titel-Link (öffnet den Film direkt in der App)
 *  - Web-Push: Benachrichtigung aufs Handy, auch wenn gerade die Streaming-App
 *    im Vordergrund ist (iPhone: Seite zum Home-Bildschirm hinzufügen)
 *
 * Render Free schläft nach 15 min ohne Anfragen ein und verliert dabei den
 * Speicher. Die Handys merken sich ihren Raum und stellen ihn beim nächsten
 * Verbinden mit demselben Code wieder her (`restore`).
 */
import crypto from 'node:crypto';
import * as webpush from 'web-push';
import { nanoid } from 'nanoid';

export const SYNC_SERVICES = Object.freeze(['hbomax', 'netflix', 'prime', 'youtube']);
export const SERVICE_NAMES = Object.freeze({ hbomax: 'HBO Max', netflix: 'Netflix', prime: 'Prime Video', youtube: 'YouTube' });
const SERVICE_HOSTS = Object.freeze({
  hbomax: ['hbomax.com', 'max.com'],
  netflix: ['netflix.com'],
  prime: ['primevideo.com', 'amazon.de', 'amazon.com'],
  youtube: ['youtube.com', 'youtu.be'],
});
// Push-Dienste der Browser – nur dorthin schickt der Server Anfragen (kein SSRF).
const PUSH_HOSTS = ['fcm.googleapis.com', 'android.googleapis.com', 'push.services.mozilla.com', 'push.apple.com', 'notify.windows.com'];

export const COUNTDOWN_MS = 3000;
const MAX_POSITION = 24 * 60 * 60;
const MAX_CHAT_LENGTH = 300;
const MAX_TITLE_NAME = 80;
const MAX_TITLE_URL = 1000;
const CHAT_KEEP = 80;
const MAX_MEMBERS = 6;
const ROOM_IDLE_TTL_MS = 12 * 60 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 60 * 1000;
const PUSH_TTL_SECONDS = 120;
const CLIENT_ID_REGEX = /^[A-Za-z0-9_-]{8,64}$/;
const AVATAR_REGEX = /^[A-Za-z0-9_-]{1,32}$/;
const BASE64URL_REGEX = /^[A-Za-z0-9_-]+={0,2}$/;
const DEFAULT_VAPID_SUBJECT = 'https://github.com/maxm10326-create/watchiwithbestie';

const RATE_LIMITS = {
  'sync:time': { capacity: 20, refillPerSecond: 5 },
  'sync:join': { capacity: 6, refillPerSecond: 0.3 },
  'sync:play': { capacity: 8, refillPerSecond: 1 },
  'sync:pause': { capacity: 8, refillPerSecond: 1 },
  'sync:seek': { capacity: 10, refillPerSecond: 2 },
  'sync:title': { capacity: 5, refillPerSecond: 0.5 },
  'sync:chat': { capacity: 8, refillPerSecond: 1.5 },
  'sync:presence': { capacity: 30, refillPerSecond: 3 },
  'sync:push': { capacity: 5, refillPerSecond: 0.2 },
};

/* ------------------------------------------------------------------ */
/* Prüfungen                                                          */
/* ------------------------------------------------------------------ */

/** Sekunden 0 … 24 h, auf Zehntel gerundet; sonst null. */
export function sanitizePosition(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > MAX_POSITION) return null;
  return Math.round(number * 10) / 10;
}

function hostMatches(host, domains) {
  return domains.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

/** Titel-Link nur zu den unterstützten Diensten (https, ohne Zugangsdaten). */
export function sanitizeTitleUrl(value, service) {
  if (typeof value !== 'string' || !value.trim() || value.length > MAX_TITLE_URL) return '';
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'https:' || url.username || url.password) return '';
    const host = url.hostname.toLowerCase();
    const domains = service && SERVICE_HOSTS[service] ? SERVICE_HOSTS[service] : Object.values(SERVICE_HOSTS).flat();
    if (!hostMatches(host, domains)) return '';
    return url.toString();
  } catch {
    return '';
  }
}

/** Dienst zu einem Link erraten (wenn nur ein Link eingefügt wurde). */
export function serviceFromUrl(value) {
  try {
    const host = new URL(value).hostname.toLowerCase();
    return SYNC_SERVICES.find((service) => hostMatches(host, SERVICE_HOSTS[service])) || null;
  } catch {
    return null;
  }
}

/** Push-Abo des Browsers: nur echte Push-Dienste, Schlüssel in plausibler Länge. */
export function sanitizeSubscription(value) {
  if (!value || typeof value !== 'object') return null;
  const { endpoint, keys } = value;
  if (typeof endpoint !== 'string' || endpoint.length > 1000) return null;
  try {
    const url = new URL(endpoint);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    if (!hostMatches(url.hostname.toLowerCase(), PUSH_HOSTS)) return null;
  } catch {
    return null;
  }
  if (!keys || typeof keys !== 'object') return null;
  const { p256dh, auth } = keys;
  if (typeof p256dh !== 'string' || p256dh.length < 40 || p256dh.length > 140 || !BASE64URL_REGEX.test(p256dh)) return null;
  if (typeof auth !== 'string' || auth.length < 12 || auth.length > 64 || !BASE64URL_REGEX.test(auth)) return null;
  return { endpoint, keys: { p256dh, auth } };
}

/** 1:02:03 bzw. 42:13 – für Benachrichtigungen und Chat. */
export function formatPosition(seconds) {
  const total = Math.max(0, Math.floor(seconds || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = h > 0 ? String(m).padStart(2, '0') : String(m);
  return `${h > 0 ? `${h}:` : ''}${mm}:${String(s).padStart(2, '0')}`;
}

/* ------------------------------------------------------------------ */
/* Web-Push-Schlüssel                                                 */
/* ------------------------------------------------------------------ */

const P256_ORDER = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551');

/**
 * VAPID-Schlüssel: aus VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY, sonst fest aus dem
 * Server-Geheimnis abgeleitet – so bleiben Push-Abos über Neustarts gültig
 * (Render erzeugt STREAM_SECRET einmalig). Ohne beides: zufällig (nur lokal).
 */
export function vapidKeys(config) {
  if (config.vapidPublicKey && config.vapidPrivateKey) {
    return { publicKey: config.vapidPublicKey, privateKey: config.vapidPrivateKey, source: 'env' };
  }
  if (config.streamSecret) {
    for (let counter = 0; counter < 16; counter += 1) {
      const candidate = crypto.createHmac('sha256', config.streamSecret).update(`watch-party-vapid-v1:${counter}`).digest();
      const value = BigInt(`0x${candidate.toString('hex')}`);
      if (value === 0n || value >= P256_ORDER) continue;
      const ecdh = crypto.createECDH('prime256v1');
      ecdh.setPrivateKey(candidate);
      return {
        publicKey: ecdh.getPublicKey().toString('base64url'),
        privateKey: candidate.toString('base64url'),
        source: 'secret',
      };
    }
  }
  const generated = webpush.generateVAPIDKeys();
  return { publicKey: generated.publicKey, privateKey: generated.privateKey, source: 'random' };
}

/* ------------------------------------------------------------------ */
/* Namespace                                                          */
/* ------------------------------------------------------------------ */

export function attachSyncNamespace(io, deps) {
  const { config, log, sanitizeText, sanitizeNickname, normalizeCode, generateCode, createRateLimiter } = deps;
  const nsp = io.of('/sync');
  /** @type {Map<string, any>} code -> Raum */
  const rooms = new Map();

  const keys = vapidKeys(config);
  // Push-Dienste (v. a. Apple) verlangen https: oder mailto: als Absender.
  const vapidSubject = [config.vapidSubject, config.publicUrl].find((value) => /^(https:|mailto:)/.test(value || '')) || DEFAULT_VAPID_SUBJECT;
  const sendPush =
    deps.sendPush ||
    ((subscription, payload) =>
      webpush.sendNotification(subscription, payload, {
        TTL: PUSH_TTL_SECONDS,
        urgency: 'high',
        vapidDetails: { subject: vapidSubject, publicKey: keys.publicKey, privateKey: keys.privateKey },
      }));
  if (keys.source === 'random') log.warn('Sync-Raum: Push-Schlüssel zufällig (STREAM_SECRET fehlt) – Benachrichtigungen gelten nur bis zum Neustart.');

  function uniqueCode() {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const code = generateCode();
      if (!rooms.has(code)) return code;
    }
    throw new Error('Kein freier Raum-Code');
  }

  function createRoom(code, restore) {
    const now = Date.now();
    const room = {
      code,
      createdAt: now,
      lastActivity: now,
      service: null,
      titleUrl: '',
      titleName: '',
      playing: false,
      position: 0,
      startAt: null,
      last: null,
      /** @type {Map<string, any>} clientId -> Mitglied */
      members: new Map(),
      chat: [],
    };
    if (restore && typeof restore === 'object') {
      if (SYNC_SERVICES.includes(restore.service)) room.service = restore.service;
      room.titleUrl = sanitizeTitleUrl(restore.titleUrl, room.service);
      room.titleName = sanitizeText(restore.titleName, MAX_TITLE_NAME);
      // Nach dem Einschlafen des Servers steht der Raum auf Pause – sicher ist sicher.
      room.position = sanitizePosition(restore.position) ?? 0;
    }
    rooms.set(code, room);
    return room;
  }

  /** Position des Raums zum Zeitpunkt `now` (Serverzeit). */
  function positionAt(room, now = Date.now()) {
    if (!room.playing || room.startAt === null || now <= room.startAt) return room.position;
    return Math.min(MAX_POSITION, Math.round((room.position + (now - room.startAt) / 1000) * 10) / 10);
  }

  function publicMember(member) {
    return { id: member.clientId, name: member.name, avatar: member.avatar, online: member.online, push: Boolean(member.subscription) };
  }

  function snapshot(room) {
    return {
      code: room.code,
      service: room.service,
      serviceName: room.service ? SERVICE_NAMES[room.service] : null,
      titleUrl: room.titleUrl,
      titleName: room.titleName,
      playing: room.playing,
      position: room.position,
      startAt: room.startAt,
      last: room.last,
      members: [...room.members.values()].sort((a, b) => a.joinedAt - b.joinedAt).map(publicMember),
      serverTime: Date.now(),
    };
  }

  function broadcast(room, event = null) {
    nsp.to(room.code).emit('sync:state', { room: snapshot(room), event });
  }

  function addChat(room, message) {
    room.chat.push(message);
    if (room.chat.length > CHAT_KEEP) room.chat.splice(0, room.chat.length - CHAT_KEEP);
    nsp.to(room.code).emit('sync:chat', message);
  }

  function systemChat(room, text, kind = 'info') {
    addChat(room, { id: nanoid(10), type: 'system', kind, text, at: Date.now() });
  }

  /**
   * Benachrichtigung an alle anderen, die die Seite gerade nicht sehen (App im
   * Vordergrund, Bildschirm aus) – genau dann, wenn sie sie brauchen.
   */
  function notify(room, actorId, { title, body, tag }) {
    const payload = JSON.stringify({ title, body, tag: `${tag}-${room.code}`, url: `/s/${room.code}` });
    for (const member of room.members.values()) {
      if (member.clientId === actorId || !member.subscription) continue;
      if (member.online && member.visible) continue;
      const subscription = member.subscription;
      Promise.resolve()
        .then(() => sendPush(subscription, payload))
        .catch((error) => {
          const status = error && error.statusCode;
          if (status === 404 || status === 410) {
            if (member.subscription === subscription) member.subscription = null;
            log.debug(`Push-Abo abgelaufen (${member.name})`);
          } else {
            log.debug(`Push fehlgeschlagen (${member.name}): ${(error && error.message) || error}`);
          }
        });
    }
  }

  nsp.on('connection', (socket) => {
    const allow = createRateLimiter(RATE_LIMITS);
    socket.data.code = null;
    socket.data.clientId = null;

    const on = (event, handler) => {
      socket.on(event, (...args) => {
        const maybeAck = args[args.length - 1];
        const ack = typeof maybeAck === 'function' ? maybeAck : () => {};
        const payload = typeof args[0] === 'object' && args[0] !== null ? args[0] : {};
        if (!allow(event)) {
          ack({ ok: false, error: 'RATE_LIMITED', message: 'Kurz langsamer bitte.' });
          return;
        }
        try {
          handler(payload, ack);
        } catch (error) {
          log.error(`Sync: Fehler in "${event}"`, error);
          ack({ ok: false, error: 'INTERNAL_ERROR', message: 'Interner Fehler.' });
        }
      });
    };

    function context() {
      const room = socket.data.code ? rooms.get(socket.data.code) : null;
      const member = room ? room.members.get(socket.data.clientId) : null;
      if (!room || !member || member.socketId !== socket.id) return null;
      room.lastActivity = Date.now();
      return { room, member };
    }

    function withRoom(ack, handler) {
      const ctx = context();
      if (!ctx) {
        ack({ ok: false, error: 'NOT_IN_ROOM', message: 'Nicht im Raum – Seite neu laden.' });
        return;
      }
      handler(ctx);
    }

    function leaveCurrent() {
      const ctx = context();
      if (!ctx) return;
      ctx.member.online = false;
      socket.leave(ctx.room.code);
      broadcast(ctx.room);
      socket.data.code = null;
    }

    on('sync:time', (_payload, ack) => ack({ ok: true, serverTime: Date.now() }));

    on('sync:join', (payload, ack) => {
      const clientId = typeof payload.clientId === 'string' && CLIENT_ID_REGEX.test(payload.clientId) ? payload.clientId : nanoid(21);
      const name = sanitizeNickname(payload.name);
      const avatar = typeof payload.avatar === 'string' && AVATAR_REGEX.test(payload.avatar) ? payload.avatar : '';
      const requested = payload.code === undefined || payload.code === null || payload.code === '' ? null : normalizeCode(payload.code);
      if (payload.code && !requested) {
        ack({ ok: false, error: 'INVALID_CODE', message: 'Der Raum-Code hat 6 Zeichen.' });
        return;
      }
      let room = requested ? rooms.get(requested) : null;
      let created = false;
      if (!room) {
        room = createRoom(requested || uniqueCode(), requested ? payload.restore : null);
        created = true;
        log.info(`Sync-Raum ${room.code} ${requested ? 'wiederhergestellt' : 'erstellt'} von ${name}`);
      }
      const existing = room.members.get(clientId);
      const onlineOthers = [...room.members.values()].filter((member) => member.online && member.clientId !== clientId).length;
      if (!existing && onlineOthers >= MAX_MEMBERS) {
        ack({ ok: false, error: 'ROOM_FULL', message: 'Der Raum ist voll.' });
        return;
      }
      if (socket.data.code && socket.data.code !== room.code) leaveCurrent();

      if (existing && existing.socketId !== socket.id) {
        const old = nsp.sockets.get(existing.socketId);
        if (old) {
          old.leave(room.code);
          old.data.code = null;
        }
      }
      const member = existing || { clientId, joinedAt: Date.now(), subscription: null };
      Object.assign(member, { name, avatar, socketId: socket.id, online: true, visible: payload.visible !== false });
      room.members.set(clientId, member);
      room.lastActivity = Date.now();
      socket.join(room.code);
      socket.data.code = room.code;
      socket.data.clientId = clientId;

      ack({ ok: true, code: room.code, clientId, created, room: snapshot(room), chat: room.chat, vapidPublicKey: keys.publicKey });
      if (!existing) {
        systemChat(room, created && !requested ? `${name} hat den Raum erstellt.` : `${name} ist da.`, 'join');
        notify(room, clientId, { title: 'Watch Party', body: `${name} ist im Raum.`, tag: 'join' });
      }
      broadcast(room);
    });

    on('sync:play', (payload, ack) => {
      withRoom(ack, ({ room, member }) => {
        const now = Date.now();
        const position = sanitizePosition(payload.position) ?? positionAt(room, now);
        room.playing = true;
        room.position = position;
        room.startAt = now + COUNTDOWN_MS;
        room.last = { type: 'play', by: member.name, byId: member.clientId, at: now, position };
        broadcast(room, room.last);
        notify(room, member.clientId, { title: `▶ ${member.name} startet`, body: `In 3 Sekunden bei ${formatPosition(position)} – jetzt Play drücken!`, tag: 'control' });
        ack({ ok: true, startAt: room.startAt, position });
      });
    });

    on('sync:pause', (payload, ack) => {
      withRoom(ack, ({ room, member }) => {
        const now = Date.now();
        const position = sanitizePosition(payload.position) ?? positionAt(room, now);
        room.playing = false;
        room.position = position;
        room.startAt = null;
        room.last = { type: 'pause', by: member.name, byId: member.clientId, at: now, position };
        broadcast(room, room.last);
        notify(room, member.clientId, { title: `⏸ ${member.name} hat pausiert`, body: `Bei ${formatPosition(position)} – pausier auch.`, tag: 'control' });
        ack({ ok: true, position });
      });
    });

    on('sync:seek', (payload, ack) => {
      withRoom(ack, ({ room, member }) => {
        const position = sanitizePosition(payload.position);
        if (position === null) {
          ack({ ok: false, error: 'INVALID_POSITION', message: 'Ungültige Zeit.' });
          return;
        }
        const now = Date.now();
        // Spulen hält an: Beide springen in ihrer App auf die Stelle, dann gemeinsam weiter.
        room.playing = false;
        room.position = position;
        room.startAt = null;
        room.last = { type: 'seek', by: member.name, byId: member.clientId, at: now, position };
        broadcast(room, room.last);
        notify(room, member.clientId, { title: `⏩ ${member.name} springt auf ${formatPosition(position)}`, body: 'Spul dorthin – dann gemeinsam weiter.', tag: 'control' });
        ack({ ok: true, position });
      });
    });

    on('sync:title', (payload, ack) => {
      withRoom(ack, ({ room, member }) => {
        let service = SYNC_SERVICES.includes(payload.service) ? payload.service : null;
        const rawUrl = typeof payload.url === 'string' ? payload.url.trim() : '';
        if (!service && rawUrl) service = serviceFromUrl(rawUrl);
        const titleUrl = rawUrl ? sanitizeTitleUrl(rawUrl, service) : '';
        if (rawUrl && !titleUrl) {
          ack({ ok: false, error: 'INVALID_URL', message: 'Nur Links von HBO Max, Netflix, Prime Video oder YouTube.' });
          return;
        }
        const titleName = sanitizeText(payload.name, MAX_TITLE_NAME);
        const changed = service !== room.service || titleUrl !== room.titleUrl || titleName !== room.titleName;
        room.service = service;
        room.titleUrl = titleUrl;
        room.titleName = titleName;
        if (changed) {
          const label = [titleName, service ? SERVICE_NAMES[service] : ''].filter(Boolean).join(' · ') || 'etwas Neues';
          room.last = { type: 'title', by: member.name, byId: member.clientId, at: Date.now(), position: room.position };
          broadcast(room, room.last);
          systemChat(room, `${member.name}: Wir schauen ${label}.`, 'title');
          notify(room, member.clientId, { title: '🎬 Watch Party', body: `${member.name}: Wir schauen ${label}.`, tag: 'title' });
        }
        ack({ ok: true, room: snapshot(room) });
      });
    });

    on('sync:chat', (payload, ack) => {
      withRoom(ack, ({ room, member }) => {
        const text = sanitizeText(payload.text, MAX_CHAT_LENGTH);
        if (!text) {
          ack({ ok: false, error: 'EMPTY_MESSAGE' });
          return;
        }
        const message = { id: nanoid(10), type: 'user', from: member.clientId, name: member.name, avatar: member.avatar, text, at: Date.now() };
        addChat(room, message);
        notify(room, member.clientId, { title: member.name, body: text, tag: 'chat' });
        ack({ ok: true, message });
      });
    });

    on('sync:presence', (payload, ack) => {
      withRoom(ack, ({ member }) => {
        member.visible = payload.visible === true;
        ack({ ok: true });
      });
    });

    on('sync:push', (payload, ack) => {
      withRoom(ack, ({ room, member }) => {
        if (payload.subscription === null) {
          member.subscription = null;
          broadcast(room);
          ack({ ok: true, push: false });
          return;
        }
        const subscription = sanitizeSubscription(payload.subscription);
        if (!subscription) {
          ack({ ok: false, error: 'INVALID_SUBSCRIPTION', message: 'Benachrichtigungen werden von diesem Browser nicht unterstützt.' });
          return;
        }
        member.subscription = subscription;
        broadcast(room);
        ack({ ok: true, push: true });
      });
    });

    socket.on('disconnect', () => {
      const room = socket.data.code ? rooms.get(socket.data.code) : null;
      const member = room ? room.members.get(socket.data.clientId) : null;
      if (!room || !member || member.socketId !== socket.id) return;
      member.online = false;
      member.visible = false;
      broadcast(room);
    });
  });

  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [code, room] of rooms) {
      const anyOnline = [...room.members.values()].some((member) => member.online);
      if (!anyOnline && now - room.lastActivity > ROOM_IDLE_TTL_MS) {
        rooms.delete(code);
        log.info(`Sync-Raum ${code} nach Inaktivität entfernt`);
      }
    }
  }, CLEANUP_INTERVAL_MS);
  cleanup.unref();

  return {
    rooms,
    vapidPublicKey: keys.publicKey,
    vapidSource: keys.source,
    close() {
      clearInterval(cleanup);
      rooms.clear();
    },
  };
}
