/**
 * Watch Party – Sync-Raum (Handy, iPhone & Android)
 *
 * Beide schauen den Film in der eigenen App (HBO Max, Netflix, Prime, YouTube).
 * Diese Seite hält zusammen, was die Apps selbst nicht können:
 * gemeinsamer Start mit Countdown, Pause/Spulen mit Zeitstempel, Chat und
 * Mitteilungen (Web-Push), wenn gerade die Streaming-App offen ist.
 */
/* global io */
(() => {
  'use strict';

  const STORE_KEY = 'wp-sync-v1';
  const ADJECTIVES = ['Flinker', 'Müder', 'Kluger', 'Wilder', 'Stiller', 'Lustiger', 'Mutiger', 'Cooler', 'Sanfter', 'Schneller', 'Leiser', 'Fröhlicher'];
  const ANIMALS = ['Fuchs', 'Panda', 'Otter', 'Falke', 'Igel', 'Luchs', 'Koala', 'Pinguin', 'Dachs', 'Wal', 'Biber', 'Uhu'];
  const SERVICE_NAMES = { hbomax: 'HBO Max', netflix: 'Netflix', prime: 'Prime Video', youtube: 'YouTube' };
  const SERVICE_HOME = {
    hbomax: 'https://play.hbomax.com/',
    netflix: 'https://www.netflix.com/browse',
    prime: 'https://www.primevideo.com/',
    youtube: 'https://www.youtube.com/',
  };
  const CODE_REGEX = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/;
  const SEEK_STEP = 10;
  const MAX_MESSAGES = 150;
  const GO_VISIBLE_MS = 1100;

  const $ = (id) => document.getElementById(id);
  const els = {
    app: $('app'),
    start: $('start'),
    startTitle: $('start-title'),
    startSub: $('start-sub'),
    startForm: $('start-form'),
    startAvatar: $('start-avatar'),
    startName: $('start-name'),
    startShuffle: $('start-shuffle'),
    startBtn: $('start-btn'),
    joinCode: $('join-code'),
    startCode: $('start-code'),
    startJoin: $('start-join'),
    startError: $('start-error'),
    startResume: $('start-resume'),
    room: $('room'),
    connDot: $('conn-dot'),
    roomCode: $('room-code'),
    members: $('members'),
    btnInvite: $('btn-invite'),
    btnKino: $('btn-kino'),
    kinoLabel: $('kino-label'),
    pipZone: $('pip-zone'),
    pipOpen: $('pip-open'),
    pipOpenLabel: $('pip-open-label'),
    services: $('services'),
    titleLabel: $('title-label'),
    btnEditTitle: $('btn-edit-title'),
    titleForm: $('title-form'),
    titleName: $('title-name'),
    titleUrl: $('title-url'),
    openApp: $('open-app'),
    openAppLabel: $('open-app-label'),
    clockCard: $('clock-card'),
    status: $('status'),
    clock: $('clock'),
    last: $('last'),
    btnBack: $('btn-back'),
    btnPlay: $('btn-play'),
    playIcon: $('play-icon'),
    playLabel: $('play-label'),
    btnFwd: $('btn-fwd'),
    btnSetTime: $('btn-settime'),
    timeForm: $('time-form'),
    timeInput: $('time-input'),
    notifyText: $('notify-text'),
    notifyBadge: $('notify-badge'),
    btnNotify: $('btn-notify'),
    help: $('help'),
    messages: $('messages'),
    chatForm: $('chat-form'),
    chatInput: $('chat-input'),
    countdown: $('countdown'),
    countdownNum: $('countdown-num'),
    countdownSub: $('countdown-sub'),
    flash: $('flash'),
    flashTitle: $('flash-title'),
    flashSub: $('flash-sub'),
    flashOk: $('flash-ok'),
    toast: $('toast'),
  };

  /* ================================================================== */
  /* Hilfsfunktionen                                                     */
  /* ================================================================== */

  function randomId(bytes = 16) {
    const data = new Uint8Array(bytes);
    crypto.getRandomValues(data);
    return btoa(String.fromCharCode(...data)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function pick(list) {
    const data = new Uint32Array(1);
    crypto.getRandomValues(data);
    return list[data[0] % list.length];
  }

  const randomName = () => `${pick(ADJECTIVES)} ${pick(ANIMALS)}`;
  const randomAvatar = () => `s${randomId(6).replace(/[^A-Za-z0-9]/g, '').slice(0, 10) || 'x'}`;

  function loadStore() {
    try {
      const value = JSON.parse(localStorage.getItem(STORE_KEY) || '{}');
      return value && typeof value === 'object' ? value : {};
    } catch {
      return {};
    }
  }

  function saveStore() {
    try {
      localStorage.setItem(
        STORE_KEY,
        JSON.stringify({
          clientId: state.clientId,
          name: state.name,
          avatar: state.avatar,
          lastRoom: state.lastRoom,
          pushWanted: state.pushWanted,
          kino: state.kino,
        }),
      );
    } catch {
      /* privater Modus */
    }
  }

  function normalizeCode(value) {
    const code = String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    return CODE_REGEX.test(code) ? code : null;
  }

  function codeFromPath() {
    const match = location.pathname.match(/^\/s\/([A-Za-z0-9]{6})\/?$/);
    return match ? normalizeCode(match[1]) : null;
  }

  /** 1:02:03 bzw. 42:13 */
  function formatTime(seconds) {
    const total = Math.max(0, Math.floor(seconds || 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return `${h > 0 ? `${h}:${String(m).padStart(2, '0')}` : m}:${String(s).padStart(2, '0')}`;
  }

  /** "42:13" / "1:05:00" / "42" (= Minuten) -> Sekunden */
  function parseTime(value) {
    const text = String(value || '').trim().replace(/[.,]/g, ':');
    if (!text) return null;
    if (/^\d{1,3}$/.test(text)) return Number(text) * 60;
    const parts = text.split(':');
    if (parts.length < 2 || parts.length > 3 || parts.some((part) => !/^\d{1,2}$/.test(part))) return null;
    const numbers = parts.map(Number);
    if (numbers.slice(1).some((part) => part > 59)) return null;
    return numbers.reduce((sum, part) => sum * 60 + part, 0);
  }

  function avatarUrl(seed, size) {
    return `https://picsum.photos/seed/${encodeURIComponent(seed || 'watchparty')}/${size}/${size}`;
  }

  function renderAvatar(target, seed, name, size = 64) {
    target.textContent = '';
    target.title = name || '';
    const img = new Image();
    img.alt = '';
    img.decoding = 'async';
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('error', () => {
      img.remove();
      target.textContent = (name || '?').trim().charAt(0).toUpperCase() || '?';
    }, { once: true });
    img.src = avatarUrl(seed, size);
    target.append(img);
  }

  let toastTimer = null;
  function toast(text, ms = 2600) {
    clearTimeout(toastTimer);
    els.toast.textContent = text;
    els.toast.hidden = false;
    toastTimer = setTimeout(() => {
      els.toast.hidden = true;
    }, ms);
  }

  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

  /* ================================================================== */
  /* Zustand                                                             */
  /* ================================================================== */

  const stored = loadStore();
  const state = {
    clientId: typeof stored.clientId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(stored.clientId) ? stored.clientId : randomId(),
    name: typeof stored.name === 'string' ? stored.name : '',
    avatar: typeof stored.avatar === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(stored.avatar) ? stored.avatar : randomAvatar(),
    lastRoom: stored.lastRoom && normalizeCode(stored.lastRoom.code) ? stored.lastRoom : null,
    pushWanted: stored.pushWanted === true,
    // Kino-Modus: true/false = selbst gewählt, null = noch nie umgeschaltet (geht beim ersten Start von allein an)
    kino: typeof stored.kino === 'boolean' ? stored.kino : null,
    code: codeFromPath(),
    wantJoin: false,
    joined: false,
    joining: false,
    socket: null,
    room: null,
    offset: 0,
    vapidKey: null,
    pushOn: false,
    lastCount: null,
    goFor: null,
    goUntil: 0,
    audio: null,
    wakeLock: null,
    shown: { clock: '', status: '', state: '', play: '' },
  };

  /* ================================================================== */
  /* Ton & Vibration                                                     */
  /* ================================================================== */

  /** Muss in einem Tipp-Handler laufen (iPhone gibt Ton sonst nicht frei). */
  function unlockAudio() {
    try {
      if (!state.audio) {
        const Context = window.AudioContext || window.webkitAudioContext;
        if (Context) state.audio = new Context();
      }
      if (state.audio && state.audio.state === 'suspended') state.audio.resume().catch(() => {});
    } catch {
      state.audio = null;
    }
  }

  function beep(frequency = 880, ms = 120, volume = 0.18) {
    const context = state.audio;
    if (!context || context.state !== 'running') return;
    try {
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.type = 'sine';
      oscillator.frequency.value = frequency;
      const now = context.currentTime;
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(volume, now + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + ms / 1000);
      oscillator.connect(gain).connect(context.destination);
      oscillator.start(now);
      oscillator.stop(now + ms / 1000 + 0.02);
    } catch {
      /* egal */
    }
  }

  function vibrate(pattern) {
    try {
      if (navigator.vibrate) navigator.vibrate(pattern);
    } catch {
      /* iPhone kann das nicht */
    }
  }

  function alarm() {
    beep(660, 160);
    setTimeout(() => beep(520, 220), 190);
    vibrate([180, 90, 180]);
  }

  async function keepAwake() {
    if (!('wakeLock' in navigator) || document.visibilityState !== 'visible' || !state.joined) return;
    try {
      if (state.wakeLock && !state.wakeLock.released) return;
      state.wakeLock = await navigator.wakeLock.request('screen');
    } catch {
      state.wakeLock = null;
    }
  }

  /* ================================================================== */
  /* Verbindung                                                          */
  /* ================================================================== */

  function serverNow() {
    return Date.now() + state.offset;
  }

  function emitAck(event, payload = {}, timeout = 10000) {
    return new Promise((resolve) => {
      if (!state.socket || !state.socket.connected) {
        resolve({ ok: false, error: 'OFFLINE', message: 'Keine Verbindung – kurz warten …' });
        return;
      }
      state.socket.timeout(timeout).emit(event, payload, (error, response) => {
        resolve(error ? { ok: false, error: 'TIMEOUT', message: 'Server antwortet nicht – nochmal versuchen.' } : response || { ok: false });
      });
    });
  }

  /** Uhrzeit-Abgleich mit dem Server (beste von 4 Messungen). */
  async function syncClock() {
    let best = null;
    for (let i = 0; i < 4; i += 1) {
      const started = Date.now();
      const response = await emitAck('sync:time', {}, 4000);
      const ended = Date.now();
      if (!response.ok) continue;
      const rtt = ended - started;
      if (!best || rtt < best.rtt) best = { rtt, offset: response.serverTime + rtt / 2 - ended };
    }
    if (best) state.offset = best.offset;
  }

  function connect() {
    if (state.socket) return;
    const socket = io('/sync', { transports: ['websocket', 'polling'], reconnectionDelayMax: 4000 });
    state.socket = socket;
    socket.on('connect', async () => {
      els.connDot.classList.add('is-on');
      await syncClock();
      if (state.wantJoin) join();
    });
    socket.on('disconnect', () => {
      els.connDot.classList.remove('is-on');
    });
    socket.on('sync:state', ({ room, event } = {}) => {
      if (room && room.code === state.code) applyRoom(room, event || null);
    });
    socket.on('sync:chat', (message) => {
      if (state.joined) appendMessage(message, true);
    });
  }

  async function join() {
    if (state.joining) return;
    state.joining = true;
    const restore = state.lastRoom && state.lastRoom.code === state.code ? state.lastRoom : undefined;
    const response = await emitAck('sync:join', {
      code: state.code || undefined,
      clientId: state.clientId,
      name: state.name,
      avatar: state.avatar,
      visible: document.visibilityState === 'visible',
      restore,
    });
    state.joining = false;
    if (!response.ok) {
      if (!state.joined) {
        els.startError.textContent = response.message || 'Beitreten hat nicht geklappt.';
        els.startBtn.disabled = false;
        state.wantJoin = false;
      } else {
        toast(response.message || 'Verbindung zum Raum verloren.');
      }
      return;
    }
    const first = !state.joined;
    state.joined = true;
    state.code = response.code;
    state.clientId = response.clientId;
    state.vapidKey = response.vapidPublicKey || null;
    if (location.pathname !== `/s/${state.code}`) history.replaceState(null, '', `/s/${state.code}`);
    showRoom();
    renderChat(response.chat || []);
    applyRoom(response.room, null);
    restorePush();
    keepAwake();
    if (first && response.created && response.room.members.length <= 1) {
      els.help.open = true;
      toast('Raum ist bereit – jetzt „Einladen“ antippen.', 3500);
    }
  }

  /* ================================================================== */
  /* Anzeige                                                             */
  /* ================================================================== */

  function showStart() {
    els.app.dataset.screen = 'start';
    els.start.hidden = false;
    els.room.hidden = true;
    const invited = Boolean(state.code);
    els.startTitle.textContent = invited ? 'Du bist eingeladen' : 'Zusammen schauen';
    els.startSub.textContent = invited
      ? 'Ihr schaut beide in eurer eigenen App – der Raum hält Start, Pause, Zeit und Chat zusammen.'
      : 'Ihr schaut beide in eurer eigenen App – HBO Max, Netflix, Prime oder YouTube. Dieser Raum hält Start, Pause, Zeit und Chat zusammen.';
    els.startBtn.textContent = invited ? 'Beitreten' : 'Raum erstellen';
    els.joinCode.hidden = invited;
    els.startName.value = state.name || randomName();
    renderAvatar(els.startAvatar, state.avatar, els.startName.value, 128);
    const resume = !invited && state.lastRoom ? state.lastRoom.code : null;
    els.startResume.hidden = !resume;
    if (resume) els.startResume.textContent = `Zurück in Raum ${resume}`;
  }

  function showRoom() {
    els.app.dataset.screen = 'room';
    els.start.hidden = true;
    els.room.hidden = false;
    els.roomCode.textContent = state.code;
    renderNotify();
    renderKino();
  }

  /* ---------------- Kino-Modus ---------------- */

  /**
   * Alles auf einem Bildschirm: oben ein freier Platz, auf dem der Film als
   * Bild-in-Bild schwebt (HBO Max, Netflix, Prime, YouTube können das),
   * darunter eine schmale Steuerleiste und der Chat. Kein Hin- und Herwechseln.
   */
  function renderKino() {
    const on = state.kino === true;
    els.app.classList.toggle('is-kino', on);
    els.pipZone.hidden = !on;
    els.btnKino.setAttribute('aria-pressed', String(on));
    els.kinoLabel.textContent = on ? 'Mehr' : 'Kino';
    els.btnKino.setAttribute('aria-label', on ? 'Kino-Modus beenden' : 'Kino-Modus: Film oben, Chat darunter');
    if (state.room) tick();
  }

  function setKino(on) {
    if (state.kino === on) return;
    state.kino = on;
    saveStore();
    renderKino();
    els.timeForm.hidden = true;
    window.scrollTo(0, 0);
    if (on) {
      els.help.open = false;
      els.titleForm.hidden = true;
      keepAwake();
    }
  }

  function renderMembers(room) {
    els.members.textContent = '';
    for (const member of room.members) {
      const avatar = document.createElement('span');
      avatar.className = `avatar${member.online ? '' : ' is-off'}`;
      renderAvatar(avatar, member.avatar, `${member.name}${member.id === state.clientId ? ' (du)' : ''}${member.online ? '' : ' – nicht da'}`, 64);
      els.members.append(avatar);
    }
  }

  function renderTitle(room) {
    for (const button of els.services.querySelectorAll('[data-service]')) {
      button.classList.toggle('is-active', button.dataset.service === room.service);
    }
    const label = room.titleName || (room.titleUrl ? 'Film-Link gespeichert' : '');
    els.titleLabel.textContent = label || (room.service ? `${SERVICE_NAMES[room.service]} – Film eintragen (optional)` : 'Welche App? Oben antippen.');
    els.titleLabel.classList.toggle('has-title', Boolean(label));
    const href = room.titleUrl || (room.service ? SERVICE_HOME[room.service] : '');
    els.openApp.hidden = !href;
    els.pipOpen.hidden = !href;
    if (href) {
      els.openApp.href = href;
      els.pipOpen.href = href;
      els.openAppLabel.textContent = room.titleUrl ? `Film in ${SERVICE_NAMES[room.service] || 'der App'} öffnen` : `${SERVICE_NAMES[room.service]} öffnen`;
      els.pipOpenLabel.textContent = `${SERVICE_NAMES[room.service] || 'App'} öffnen`;
    }
  }

  function whoText(entry) {
    return entry.byId === state.clientId ? 'Du hast' : `${entry.by} hat`;
  }

  function renderLast(room) {
    const last = room.last;
    let text = 'Stellt beide in der App auf den Anfang, dann „Gemeinsam starten“.';
    if (last) {
      const at = formatTime(last.position);
      if (last.type === 'play') text = `${whoText(last)} bei ${at} gestartet.`;
      if (last.type === 'pause') text = `${whoText(last)} bei ${at} pausiert – in der App auch pausieren.`;
      if (last.type === 'seek') text = `${whoText(last)} auf ${at} gesprungen – in der App dorthin spulen, dann „Gemeinsam weiter“.`;
      if (last.type === 'title') text = room.playing ? 'Film gewählt.' : 'Film gewählt – beide öffnen ihn in der App, dann „Gemeinsam starten“.';
    }
    els.last.textContent = text;
  }

  function applyRoom(room, event) {
    const previous = state.room;
    state.room = room;
    state.lastRoom = {
      code: room.code,
      service: room.service,
      titleUrl: room.titleUrl,
      titleName: room.titleName,
      position: positionNow(room),
      at: Date.now(),
    };
    saveStore();
    renderMembers(room);
    renderTitle(room);
    renderLast(room);
    tick();

    // Erster gemeinsamer Start: automatisch in den Kino-Modus (außer man hat ihn selbst ausgeschaltet).
    if (event && event.type === 'play' && state.kino === null) setKino(true);

    if (!event || event.byId === state.clientId) {
      if (event && event.type === 'play') hideFlash();
      return;
    }
    const at = formatTime(event.position);
    if (event.type === 'pause') {
      showFlash(`⏸ ${event.by} hat pausiert`, `Bei ${at} – pausier auch in der App.`);
      alarm();
    } else if (event.type === 'seek') {
      showFlash(`⏩ ${event.by} springt auf ${at}`, 'Spul in der App dorthin – dann „Gemeinsam weiter“.');
      alarm();
    } else if (event.type === 'play') {
      hideFlash();
    } else if (event.type === 'title' && previous) {
      toast(`${event.by} hat den Film gewählt.`);
      beep(880, 120);
    }
  }

  function positionNow(room, now = serverNow()) {
    if (!room) return 0;
    if (!room.playing || !room.startAt || now <= room.startAt) return room.position;
    return room.position + (now - room.startAt) / 1000;
  }

  function setText(key, element, value) {
    if (state.shown[key] === value) return;
    state.shown[key] = value;
    element.textContent = value;
  }

  /** Uhr, Status, Countdown – 10× pro Sekunde. */
  function tick() {
    const room = state.room;
    if (!room || !state.joined) return;
    const now = serverNow();
    const counting = room.playing && room.startAt && now < room.startAt;
    const position = positionNow(room, now);
    const mode = counting ? 'countdown' : room.playing ? 'playing' : 'paused';

    if (state.shown.state !== mode) {
      state.shown.state = mode;
      els.clockCard.dataset.state = mode;
    }
    setText('clock', els.clock, formatTime(position));
    setText('status', els.status, mode === 'countdown' ? 'Gleich geht’s los' : mode === 'playing' ? '● Läuft' : 'Pausiert');

    const short = state.kino === true;
    const playLabel = room.playing ? 'Pause' : room.position > 0 ? (short ? 'Weiter' : 'Gemeinsam weiter') : short ? 'Start' : 'Gemeinsam starten';
    if (state.shown.play !== playLabel) {
      state.shown.play = playLabel;
      els.playLabel.textContent = playLabel;
      els.playIcon.setAttribute('href', room.playing ? '#i-pause' : '#i-play');
      els.btnPlay.classList.toggle('is-pause', room.playing);
    }

    // Countdown 3 – 2 – 1 – Los!
    if (counting) {
      const remaining = Math.ceil((room.startAt - now) / 1000);
      els.countdown.hidden = false;
      if (state.lastCount !== remaining) {
        state.lastCount = remaining;
        els.countdownNum.classList.remove('is-go');
        els.countdownNum.textContent = String(remaining);
        restartAnimation(els.countdownNum);
        els.countdownSub.textContent = `Bei „Los!“ in der App auf Play – ab ${formatTime(room.position)}`;
        beep(740, 90, 0.14);
        vibrate(40);
      }
    } else if (room.playing && room.startAt && state.goFor !== room.startAt && now - room.startAt < GO_VISIBLE_MS) {
      state.goFor = room.startAt;
      state.goUntil = Date.now() + GO_VISIBLE_MS;
      state.lastCount = null;
      els.countdown.hidden = false;
      els.countdownNum.textContent = 'Los!';
      els.countdownNum.classList.add('is-go');
      restartAnimation(els.countdownNum);
      els.countdownSub.textContent = 'Jetzt in der App auf Play';
      beep(1175, 320, 0.22);
      vibrate(250);
    } else if (!els.countdown.hidden && Date.now() > state.goUntil) {
      els.countdown.hidden = true;
      state.lastCount = null;
    }
  }

  function restartAnimation(element) {
    element.style.animation = 'none';
    void element.offsetWidth;
    element.style.animation = '';
  }

  function showFlash(title, sub) {
    els.flashTitle.textContent = title;
    els.flashSub.textContent = sub;
    els.flash.hidden = false;
  }

  function hideFlash() {
    els.flash.hidden = true;
  }

  /* ---------------- Chat ---------------- */

  function renderChat(messages) {
    els.messages.textContent = '';
    for (const message of messages) appendMessage(message, false);
    els.messages.scrollTop = els.messages.scrollHeight;
  }

  function appendMessage(message, live) {
    if (!message || typeof message.text !== 'string') return;
    const nearBottom = els.messages.scrollHeight - els.messages.scrollTop - els.messages.clientHeight < 80;
    let node;
    if (message.type === 'system') {
      node = document.createElement('div');
      node.className = 'sys';
      node.textContent = message.text;
    } else {
      const mine = message.from === state.clientId;
      node = document.createElement('div');
      node.className = `msg${mine ? ' is-me' : ''}`;
      const avatar = document.createElement('span');
      avatar.className = 'avatar';
      renderAvatar(avatar, message.avatar, message.name, 64);
      const bubble = document.createElement('div');
      bubble.className = 'bubble';
      const who = document.createElement('span');
      who.className = 'who';
      who.textContent = message.name;
      bubble.append(who, document.createTextNode(message.text));
      node.append(avatar, bubble);
      if (live && !mine) {
        beep(990, 70, 0.1);
        vibrate(30);
      }
    }
    els.messages.append(node);
    while (els.messages.childElementCount > MAX_MESSAGES) els.messages.firstElementChild.remove();
    if (nearBottom || !live || message.from === state.clientId) els.messages.scrollTop = els.messages.scrollHeight;
  }

  /* ---------------- Mitteilungen (Web-Push) ---------------- */

  function base64UrlToBytes(value) {
    const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4);
    const raw = atob(padded);
    return Uint8Array.from(raw, (char) => char.charCodeAt(0));
  }

  function sameKey(buffer, key) {
    if (!buffer || !key) return false;
    const a = new Uint8Array(buffer);
    const b = base64UrlToBytes(key);
    return a.length === b.length && a.every((value, index) => value === b[index]);
  }

  function renderNotify() {
    let text;
    let button = null;
    if (!pushSupported()) {
      text =
        isIOS && !isStandalone()
          ? 'iPhone: unten auf Teilen → „Zum Home-Bildschirm“, dann Watch Party von dort öffnen. Danach kommen Pausen & Nachrichten als Mitteilung – auch wenn HBO offen ist.'
          : 'Dieser Browser kann keine Mitteilungen. Ton und Vibration gibt es trotzdem, solange diese Seite offen ist.';
    } else if (Notification.permission === 'denied') {
      text = 'Mitteilungen sind blockiert – in den Einstellungen für diese Seite erlauben.';
    } else if (state.pushOn) {
      text = 'An: Pausen, Start und Nachrichten kommen als Mitteilung, sobald du in der App bist.';
      button = 'Ausschalten';
    } else {
      text = 'Pausen und Nachrichten als Mitteilung – auch wenn gerade HBO, Netflix oder Prime offen ist.';
      button = 'Einschalten';
    }
    els.notifyText.textContent = text;
    els.notifyBadge.hidden = !state.pushOn;
    els.btnNotify.hidden = !button;
    if (button) els.btnNotify.textContent = button;
  }

  async function subscribe() {
    const registration = await navigator.serviceWorker.register('/sync-sw.js', { scope: '/' });
    await navigator.serviceWorker.ready;
    let subscription = await registration.pushManager.getSubscription();
    if (subscription && !sameKey(subscription.options && subscription.options.applicationServerKey, state.vapidKey)) {
      await subscription.unsubscribe().catch(() => {});
      subscription = null;
    }
    if (!subscription) {
      subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64UrlToBytes(state.vapidKey) });
    }
    const response = await emitAck('sync:push', { subscription: subscription.toJSON() });
    if (!response.ok) throw new Error(response.message || 'Server hat das Abo abgelehnt.');
  }

  async function enablePush() {
    if (!pushSupported() || !state.vapidKey) return;
    try {
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') {
        renderNotify();
        return;
      }
      await subscribe();
      state.pushOn = true;
      state.pushWanted = true;
      saveStore();
      toast('Mitteilungen sind an.');
    } catch (error) {
      toast(`Mitteilungen gehen hier nicht: ${error.message || error}`, 4000);
    }
    renderNotify();
  }

  async function disablePush() {
    state.pushOn = false;
    state.pushWanted = false;
    saveStore();
    try {
      const registration = await navigator.serviceWorker.getRegistration('/');
      const subscription = registration && (await registration.pushManager.getSubscription());
      if (subscription) await subscription.unsubscribe();
    } catch {
      /* egal */
    }
    await emitAck('sync:push', { subscription: null });
    renderNotify();
  }

  /** Nach (Wieder-)Beitritt: vorhandenes Abo erneut melden (Server kann neu gestartet sein). */
  async function restorePush() {
    if (!state.pushWanted || !pushSupported() || Notification.permission !== 'granted' || !state.vapidKey) {
      renderNotify();
      return;
    }
    try {
      await subscribe();
      state.pushOn = true;
    } catch {
      state.pushOn = false;
    }
    renderNotify();
  }

  /* ================================================================== */
  /* Aktionen                                                            */
  /* ================================================================== */

  async function send(event, payload) {
    const response = await emitAck(event, payload);
    if (!response.ok && response.error !== 'RATE_LIMITED') toast(response.message || 'Hat nicht geklappt.');
    return response;
  }

  async function onPlay() {
    unlockAudio();
    const room = state.room;
    if (!room) return;
    if (room.playing) {
      const response = await send('sync:pause', {});
      if (response.ok) toast(`Pausiert bei ${formatTime(response.position)} – pausier auch in der App.`);
    } else {
      await send('sync:play', {});
    }
  }

  function seekTo(position) {
    unlockAudio();
    send('sync:seek', { position: Math.max(0, Math.round(position)) });
  }

  async function onInvite() {
    const url = `${location.origin}/s/${state.code}`;
    const data = { title: 'Watch Party', text: 'Schau mit mir zusammen 🎬', url };
    try {
      if (navigator.share) {
        await navigator.share(data);
        return;
      }
    } catch (error) {
      if (error && error.name === 'AbortError') return;
    }
    try {
      await navigator.clipboard.writeText(url);
      toast('Link kopiert – jetzt schicken.');
    } catch {
      window.prompt('Link kopieren:', url);
    }
  }

  function onService(event) {
    const button = event.target.closest('[data-service]');
    if (!button || !state.room) return;
    const service = button.dataset.service;
    const room = state.room;
    const keepUrl = room.service === service ? room.titleUrl : '';
    send('sync:title', { service, url: keepUrl, name: room.titleName });
  }

  function onEditTitle() {
    const open = els.titleForm.hidden;
    els.titleForm.hidden = !open;
    if (open && state.room) {
      els.titleName.value = state.room.titleName || '';
      els.titleUrl.value = state.room.titleUrl || '';
      els.titleName.focus();
    }
  }

  async function onTitleSubmit(event) {
    event.preventDefault();
    const room = state.room;
    if (!room) return;
    const response = await send('sync:title', { service: room.service, url: els.titleUrl.value.trim(), name: els.titleName.value.trim() });
    if (response.ok) els.titleForm.hidden = true;
  }

  function onTimeSubmit(event) {
    event.preventDefault();
    const seconds = parseTime(els.timeInput.value);
    if (seconds === null) {
      toast('Zeit z. B. so: 42:13 oder 1:05:00');
      return;
    }
    els.timeForm.hidden = true;
    els.timeInput.value = '';
    seekTo(seconds);
  }

  async function onChatSubmit(event) {
    event.preventDefault();
    const text = els.chatInput.value.trim();
    if (!text) return;
    els.chatInput.value = '';
    const response = await send('sync:chat', { text });
    if (!response.ok) els.chatInput.value = text;
  }

  function startJoin(code) {
    unlockAudio();
    els.startError.textContent = '';
    state.name = els.startName.value.trim().slice(0, 24) || randomName();
    state.code = code;
    saveStore();
    els.startBtn.disabled = true;
    state.wantJoin = true;
    connect();
    if (state.socket.connected) join();
  }

  /* ================================================================== */
  /* Ereignisse                                                          */
  /* ================================================================== */

  function bindEvents() {
    els.startForm.addEventListener('submit', (event) => {
      event.preventDefault();
      startJoin(state.code);
    });
    els.startJoin.addEventListener('click', () => {
      const code = normalizeCode(els.startCode.value);
      if (!code) {
        els.startError.textContent = 'Der Code hat 6 Zeichen.';
        return;
      }
      startJoin(code);
    });
    els.startResume.addEventListener('click', () => {
      if (state.lastRoom) startJoin(state.lastRoom.code);
    });
    const shuffle = () => {
      state.avatar = randomAvatar();
      renderAvatar(els.startAvatar, state.avatar, els.startName.value, 128);
    };
    els.startShuffle.addEventListener('click', shuffle);
    els.startAvatar.addEventListener('click', shuffle);

    els.btnInvite.addEventListener('click', onInvite);
    els.services.addEventListener('click', onService);
    els.btnEditTitle.addEventListener('click', onEditTitle);
    els.titleForm.addEventListener('submit', onTitleSubmit);
    els.btnPlay.addEventListener('click', onPlay);
    els.btnBack.addEventListener('click', () => state.room && seekTo(positionNow(state.room) - SEEK_STEP));
    els.btnFwd.addEventListener('click', () => state.room && seekTo(positionNow(state.room) + SEEK_STEP));
    const toggleTimeForm = () => {
      els.timeForm.hidden = !els.timeForm.hidden;
      if (!els.timeForm.hidden) els.timeInput.focus();
    };
    els.btnSetTime.addEventListener('click', toggleTimeForm);
    els.clock.addEventListener('click', toggleTimeForm);
    els.btnKino.addEventListener('click', () => setKino(state.kino !== true));
    els.timeForm.addEventListener('submit', onTimeSubmit);
    els.chatForm.addEventListener('submit', onChatSubmit);
    els.btnNotify.addEventListener('click', () => {
      unlockAudio();
      if (state.pushOn) disablePush();
      else enablePush();
    });
    els.flashOk.addEventListener('click', hideFlash);
    els.flash.addEventListener('click', (event) => {
      if (event.target === els.flash) hideFlash();
    });
    els.countdown.addEventListener('click', () => {
      els.countdown.hidden = true;
    });
    // Jeder Tipp schaltet den Ton frei (iPhone).
    document.addEventListener('pointerdown', unlockAudio, { passive: true });

    document.addEventListener('visibilitychange', () => {
      const visible = document.visibilityState === 'visible';
      if (state.joined && state.socket && state.socket.connected) state.socket.emit('sync:presence', { visible }, () => {});
      if (visible) {
        keepAwake();
        // Nach der Rückkehr aus der App: Uhr frisch abgleichen.
        if (state.socket && state.socket.connected) syncClock();
      }
    });
  }

  /* ================================================================== */
  /* Start                                                               */
  /* ================================================================== */

  function init() {
    bindEvents();
    setInterval(tick, 100);
    // Vom Home-Bildschirm geöffnet: direkt zurück in den letzten Raum.
    if (!state.code && isStandalone() && state.lastRoom && state.name) {
      state.code = state.lastRoom.code;
    }
    showStart();
    if (state.code && state.name && (isStandalone() || (state.lastRoom && state.lastRoom.code === state.code))) {
      // Bekannter Raum (z. B. Seite neu geladen): ohne Zwischenschritt wieder rein.
      startJoin(state.code);
    }
  }

  init();
})();
