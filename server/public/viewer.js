/**
 * Watch Party – Zuschauer-App (Handy)
 *
 * Empfängt den Tab-Stream des PCs per WebRTC. Bild und Ton stecken im selben
 * MediaStream und laufen in EINEM <video>-Element – der Browser hält sie damit
 * selbst lippensynchron. Steuerbefehle (Play/Pause/Spulen) gehen über den
 * Server an den PC; abgespielt wird ausschließlich dort.
 */
/* global io */
(() => {
  'use strict';

  const STORAGE_KEY = 'wp-viewer';
  const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const QUALITIES = ['auto', '1440', '1080', '720', '480'];
  const ADJECTIVES = ['Flinker', 'Müder', 'Kluger', 'Wilder', 'Stiller', 'Lustiger', 'Mutiger', 'Cooler', 'Sanfter', 'Schneller', 'Leiser', 'Fröhlicher'];
  const ANIMALS = ['Fuchs', 'Panda', 'Otter', 'Falke', 'Igel', 'Luchs', 'Koala', 'Pinguin', 'Dachs', 'Wal', 'Biber', 'Uhu'];
  const CONTROLS_HIDE_MS = 3200;
  const DOUBLE_TAP_MS = 280;
  const MAX_MESSAGES = 150;
  const RESTART_AFTER_DISCONNECT_MS = 6000;
  const START_WATCHDOG_MS = 15000;
  const SLOW_START_HINT_MS = 30000;

  const $ = (id) => document.getElementById(id);
  const els = {
    app: $('app'),
    join: $('join'),
    joinTitle: $('join-title'),
    joinSub: $('join-sub'),
    joinShuffle: $('join-shuffle'),
    joinAvatar: $('join-avatar'),
    joinForm: $('join-form'),
    joinName: $('join-name'),
    joinCodeField: $('join-code-field'),
    joinCode: $('join-code'),
    joinBtn: $('join-btn'),
    joinError: $('join-error'),
    watch: $('watch'),
    stage: $('stage'),
    video: $('video'),
    status: $('status'),
    statusSpinner: $('status-spinner'),
    statusText: $('status-text'),
    statusAction: $('status-action'),
    notice: $('notice'),
    toast: $('toast'),
    peek: $('peek'),
    flashLeft: $('flash-left'),
    flashRight: $('flash-right'),
    unmute: $('unmute'),
    controls: $('controls'),
    live: $('live'),
    liveText: $('live-text'),
    title: $('title'),
    faces: $('faces'),
    btnInvite: $('btn-invite'),
    btnSettings: $('btn-settings'),
    btnFullscreen: $('btn-fullscreen'),
    btnFit: $('btn-fit'),
    btnRemote: $('btn-remote'),
    remoteBar: $('remote-bar'),
    remoteType: $('remote-type'),
    remoteText: $('remote-text'),
    barMid: $('bar-mid'),
    btnBack: $('btn-back'),
    btnPlay: $('btn-play'),
    btnFwd: $('btn-fwd'),
    locked: $('locked'),
    timeCurrent: $('time-current'),
    timeTotal: $('time-total'),
    seek: $('seek'),
    chatToggle: $('chat-toggle'),
    chatBadge: $('chat-badge'),
    chat: $('chat'),
    messages: $('messages'),
    composer: $('composer'),
    meAvatar: $('me-avatar'),
    chatInput: $('chat-input'),
    sheetSettings: $('sheet-settings'),
    settingsShuffle: $('settings-shuffle'),
    settingsAvatar: $('settings-avatar'),
    settingsName: $('settings-name'),
    quality: $('quality'),
    statRes: $('stat-res'),
    statRate: $('stat-rate'),
    statLatency: $('stat-latency'),
    statPath: $('stat-path'),
    sheetInvite: $('sheet-invite'),
    inviteQr: $('invite-qr'),
    inviteLink: $('invite-link'),
    inviteCopy: $('invite-copy'),
    inviteShare: $('invite-share'),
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
  const randomSeed = () => randomId(6);

  function normalizeCode(value) {
    const code = String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (code.length !== 6) return null;
    return [...code].every((char) => CODE_ALPHABET.includes(char)) ? code : null;
  }

  function codeFromPath() {
    const match = location.pathname.match(/^\/w\/([A-Za-z0-9]{6})\/?$/);
    return match ? normalizeCode(match[1]) : null;
  }

  function pad(value) {
    return String(value).padStart(2, '0');
  }

  function formatTime(seconds) {
    const total = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
  }

  function clockTime(timestamp) {
    const date = new Date(timestamp);
    const time = date.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
    if (date.toDateString() === new Date().toDateString()) return time;
    return `${date.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit' })} ${time}`;
  }

  function initial(name) {
    return (String(name || '').trim().charAt(0) || '?').toUpperCase();
  }

  function avatarUrl(seed, size) {
    return `https://picsum.photos/seed/${encodeURIComponent(seed || 'watchparty')}/${size}/${size}`;
  }

  /** Profilbild von picsum.photos; ohne Internet (reines WLAN) Initiale als Fallback. */
  function renderAvatar(target, seed, name, size = 64) {
    target.textContent = '';
    target.title = name || '';
    const img = new Image();
    img.alt = '';
    img.decoding = 'async';
    img.referrerPolicy = 'no-referrer';
    img.addEventListener(
      'error',
      () => {
        img.remove();
        target.textContent = initial(name);
      },
      { once: true },
    );
    img.src = avatarUrl(seed, size);
    target.append(img);
  }

  function createAvatar(seed, name, sizeClass = 'avatar-sm', pixels = 64) {
    const span = document.createElement('span');
    span.className = `avatar ${sizeClass}`;
    renderAvatar(span, seed, name, pixels);
    return span;
  }

  function useIcon(button, id) {
    const use = button.querySelector('use');
    if (use) use.setAttribute('href', `#${id}`);
  }

  /** Opus in Stereo mit hoher Bitrate anfordern (Standard wäre Mono-Sprachqualität). */
  function enableOpusStereo(sdp) {
    const rtpmap = sdp.match(/a=rtpmap:(\d+) opus\/48000\/2/i);
    if (!rtpmap) return sdp;
    const payloadType = rtpmap[1];
    const fmtp = new RegExp(`a=fmtp:${payloadType} ([^\\r\\n]*)`);
    const wanted = ['stereo=1', 'sprop-stereo=1', 'maxaveragebitrate=256000'];
    if (fmtp.test(sdp)) {
      return sdp.replace(fmtp, (_line, params) => {
        const kept = params
          .split(';')
          .map((part) => part.trim())
          .filter((part) => part && !/^(stereo|sprop-stereo|maxaveragebitrate)=/.test(part));
        return `a=fmtp:${payloadType} ${[...kept, ...wanted].join(';')}`;
      });
    }
    return sdp.replace(rtpmap[0], `${rtpmap[0]}\r\na=fmtp:${payloadType} ${wanted.join(';')}`);
  }

  /* ================================================================== */
  /* Profil (anonym, nur lokal gespeichert)                              */
  /* ================================================================== */

  function loadProfile() {
    let stored = {};
    try {
      stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') || {};
    } catch {
      stored = {};
    }
    return {
      viewerId: /^[A-Za-z0-9_-]{8,64}$/.test(stored.viewerId || '') ? stored.viewerId : randomId(16),
      name: typeof stored.name === 'string' ? stored.name.slice(0, 24) : '',
      avatar: /^[A-Za-z0-9_-]{1,32}$/.test(stored.avatar || '') ? stored.avatar : randomSeed(),
      quality: QUALITIES.includes(stored.quality) ? stored.quality : 'auto',
      chatHidden: stored.chatHidden === true,
      fit: stored.fit === 'fill' ? 'fill' : 'fit',
    };
  }

  function saveProfile() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state.profile));
    } catch {
      /* Privater Modus – dann eben ohne Speichern */
    }
  }

  /* ================================================================== */
  /* Zustand                                                             */
  /* ================================================================== */

  const state = {
    code: codeFromPath(),
    // Kurzer Link (Startseite des Servers): Der Server nennt den Code des Besitzer-PCs.
    home: location.pathname === '/',
    profile: loadProfile(),
    socket: null,
    joined: false,
    iceServers: [],
    host: { name: 'PC', avatar: '', online: false },
    viewers: [],
    allowControl: true,
    media: null,
    serverOffset: 0,
    phase: 'idle',
    pc: null,
    sessionId: null,
    signalChain: Promise.resolve(),
    remoteStream: null,
    wantSound: false,
    unread: 0,
    controlsTimer: null,
    singleTapTimer: null,
    lastTap: { at: 0, zone: null },
    seeking: false,
    restartTimer: null,
    watchdogTimer: null,
    slowHintTimer: null,
    statsTimer: null,
    statsPrev: null,
    statsRates: null,
    toastTimer: null,
    wakeLock: null,
    connectFailures: 0,
    // Chat-Zustand vor dem Vollbild (im Vollbild ist der Chat erst einmal weg).
    chatBeforeFullscreen: null,
    pinch: null,
    // Fernbedienung (Film aussuchen)
    remote: false,
    chatBeforeRemote: null,
    remoteTouch: null,
  };

  /* ================================================================== */
  /* Beitreten                                                           */
  /* ================================================================== */

  function showJoin() {
    els.app.dataset.screen = 'join';
    els.join.hidden = false;
    els.watch.hidden = true;
    const invited = Boolean(state.code) || state.home;
    els.joinCodeField.hidden = invited;
    els.joinTitle.textContent = invited ? 'Du bist eingeladen' : 'Stream beitreten';
    els.joinSub.textContent = invited ? 'Schau mit – ohne Konto, ohne App.' : 'Gib den Code ein, den der PC anzeigt.';
    if (!state.profile.name) state.profile.name = randomName();
    els.joinName.value = state.profile.name;
    renderAvatar(els.joinAvatar, state.profile.avatar, state.profile.name, 192);
  }

  /** Muss im Klick-Handler laufen: schaltet Ton für das <video> auf iOS/Android frei. */
  function unlockMedia() {
    state.wantSound = true;
    const video = els.video;
    video.muted = false;
    const attempt = video.play();
    if (attempt && typeof attempt.catch === 'function') attempt.catch(() => {});
  }

  function onJoinSubmit(event) {
    event.preventDefault();
    els.joinError.textContent = '';
    if (!state.code && !state.home) {
      const code = normalizeCode(els.joinCode.value);
      if (!code) {
        els.joinError.textContent = 'Der Code hat 6 Zeichen (Buchstaben & Zahlen).';
        els.joinCode.focus();
        return;
      }
      state.code = code;
      history.replaceState(null, '', `/w/${code}`);
    }
    unlockMedia();
    state.profile.name = els.joinName.value.trim().slice(0, 24) || randomName();
    saveProfile();
    startWatching();
  }

  /* ================================================================== */
  /* Verbindung zum Server                                               */
  /* ================================================================== */

  function startWatching() {
    els.app.dataset.screen = 'watch';
    els.join.hidden = true;
    els.watch.hidden = false;
    setChatHidden(state.profile.chatHidden, { persist: false });
    setFit(state.profile.fit, { persist: false, announce: false });
    renderAvatar(els.meAvatar, state.profile.avatar, state.profile.name);
    setPhase('connecting');
    showControls();
    requestWakeLock();

    if (typeof io !== 'function') {
      setPhase('error', 'Verbindungsbibliothek konnte nicht geladen werden.');
      return;
    }
    const socket = io('/stream', {
      transports: ['websocket', 'polling'],
      reconnectionDelay: 800,
      reconnectionDelayMax: 4000,
      timeout: 15000,
    });
    state.socket = socket;

    socket.on('connect', () => {
      state.connectFailures = 0;
      joinStream();
    });
    socket.on('connect_error', () => {
      state.connectFailures += 1;
      if (state.phase !== 'live' && state.connectFailures >= 2) {
        setPhase('connecting', 'Server nicht erreichbar – versuche es weiter …');
      }
    });
    socket.on('disconnect', (reason) => {
      state.joined = false;
      if (state.phase === 'ended' || state.phase === 'error' || state.phase === 'offline') return;
      if (reason === 'io client disconnect') return;
      if (peerConnected()) showNotice('Server-Verbindung kurz weg – das Bild läuft weiter.');
      else setPhase('connecting', 'Verbindung unterbrochen – verbinde neu …');
    });

    socket.on('signal', queueSignal);
    socket.on('media', onMedia);
    socket.on('settings', onSettings);
    socket.on('viewers', onViewers);
    socket.on('chat', (message) => addMessage(message));
    socket.on('control-notice', onControlNotice);
    socket.on('host-status', onHostStatus);
    // Stream vorbei: Seite bleibt offen und steigt automatisch wieder ein, sobald der PC neu startet.
    socket.on('ended', ({ reason } = {}) =>
      waitForStream(reason === 'host-timeout' ? WAIT_TEXT.lost : WAIT_TEXT.ended),
    );
    socket.on('stream-live', ({ code, home } = {}) => {
      if (state.phase !== 'offline') return;
      if (!state.code && state.home && home === true && typeof code === 'string') state.code = code;
      if (code === state.code) joinStream();
    });
    socket.on('kicked', () => endSession('Der Host hat dich aus dem Stream entfernt.'));
    socket.on('replaced', () => endSession('Du schaust jetzt in einem anderen Tab zu.'));
  }

  /** Kurzer Link: erst beim Server nachfragen, welcher Stream hier läuft. */
  function resolveHome() {
    state.socket.emit('viewer:wait', { home: true }, (response) => {
      if (response && response.ok && typeof response.code === 'string') {
        state.code = response.code;
        joinStream();
        return;
      }
      waitForStream(WAIT_TEXT.notLive);
    });
  }

  function joinStream() {
    const { socket, profile } = state;
    if (!state.code) {
      resolveHome();
      return;
    }
    socket.emit(
      'viewer:join',
      { code: state.code, viewerId: profile.viewerId, name: profile.name, avatar: profile.avatar, quality: profile.quality },
      (response) => {
        if (!response || !response.ok) {
          const message = (response && response.message) || 'Beitritt fehlgeschlagen.';
          if (response && response.error === 'RATE_LIMITED') {
            setPhase('connecting', message);
            setTimeout(() => socket.connected && joinStream(), 4000);
            return;
          }
          if (response && response.error === 'STREAM_NOT_FOUND') {
            waitForStream(state.phase === 'offline' ? els.statusText.textContent : WAIT_TEXT.notLive);
            return;
          }
          endSession(message, { retry: response && response.error === 'STREAM_FULL' });
          return;
        }
        state.joined = true;
        requestWakeLock();
        state.iceServers = Array.isArray(response.iceServers) ? response.iceServers : [];
        state.serverOffset = Number(response.serverTime) - Date.now() || 0;
        state.host = response.host || state.host;
        state.allowControl = response.allowControl !== false;
        state.viewers = response.viewers || [];
        profile.viewerId = response.viewerId;
        profile.name = response.name;
        profile.avatar = response.avatar;
        saveProfile();
        renderAvatar(els.meAvatar, profile.avatar, profile.name);

        renderHistory(response.chat || []);
        renderFaces();
        if (response.media) onMedia(response.media);
        else applyControlState();

        // Neue Sitzung: Der PC baut eine frische Verbindung auf.
        closePeer();
        if (state.host.online) {
          setPhase('starting');
          armWatchdog();
        } else {
          setPhase('waiting-host');
        }
      },
    );
  }

  const WAIT_TEXT = {
    notLive: 'Noch nicht live – sobald der PC startet, geht es hier automatisch los.',
    ended: 'Pause – startet der PC wieder, geht es hier automatisch weiter.',
    lost: 'Der PC ist weg – sobald er wieder streamt, geht es hier automatisch weiter.',
  };

  /** Seite offen lassen und auf den PC warten (fester Link): Server meldet „stream-live“. */
  function waitForStream(text) {
    state.joined = false;
    clearTimers();
    closePeer();
    els.video.srcObject = null;
    state.remoteStream = null;
    showNotice('');
    setPhase('offline', text);
    releaseWakeLock();
    const { socket } = state;
    if (!socket || !socket.connected) return; // nach dem Reconnect fragt joinStream() erneut
    socket.emit('viewer:wait', state.code ? { code: state.code } : { home: true }, (response) => {
      if (!response || !response.ok) {
        if (response && response.error === 'RATE_LIMITED') {
          setTimeout(() => state.phase === 'offline' && socket.connected && joinStream(), 5000);
        }
        return;
      }
      // Kurzer Link: Inzwischen kennt der Server den Besitzer-PC -> ab jetzt auf dessen Code warten.
      if (!state.code && typeof response.code === 'string') {
        state.code = response.code;
        if (state.phase === 'offline') joinStream();
        return;
      }
      // Ist er inzwischen doch gestartet (Rennen zwischen Join und Warten), direkt rein.
      if (response.live && state.phase === 'offline') setTimeout(() => state.phase === 'offline' && joinStream(), 400);
    });
  }

  function endSession(text, { retry = true } = {}) {
    clearTimers();
    closePeer();
    els.video.srcObject = null;
    state.remoteStream = null;
    if (state.socket) {
      state.socket.io.opts.reconnection = false;
      state.socket.disconnect();
    }
    setPhase('ended', text, { retry });
    releaseWakeLock();
  }

  function clearTimers() {
    clearTimeout(state.restartTimer);
    clearTimeout(state.watchdogTimer);
    clearTimeout(state.slowHintTimer);
    state.restartTimer = null;
    state.watchdogTimer = null;
    state.slowHintTimer = null;
  }

  /* ================================================================== */
  /* Anzeige-Zustand                                                     */
  /* ================================================================== */

  const PHASE_TEXT = {
    connecting: 'Verbinde …',
    'waiting-host': 'Warte auf den PC …',
    starting: 'Stream startet …',
  };

  function setPhase(phase, text, { retry = true } = {}) {
    state.phase = phase;
    const busy = ['connecting', 'waiting-host', 'starting', 'offline'].includes(phase);
    const waiting = phase === 'waiting-host' || phase === 'offline';
    els.status.hidden = phase === 'live';
    els.status.classList.toggle('is-offline', phase === 'offline');
    els.statusSpinner.hidden = !busy;
    els.statusText.textContent = text || PHASE_TEXT[phase] || '';
    els.statusAction.hidden = busy || phase === 'live' || !retry;

    els.live.classList.toggle('is-live', phase === 'live');
    els.live.classList.toggle('is-wait', waiting);
    els.liveText.textContent =
      phase === 'live' ? 'Live' : phase === 'waiting-host' ? 'PC offline' : phase === 'offline' ? 'Offline' : phase === 'ended' ? 'Beendet' : 'Verbinde';

    if (phase === 'live') {
      clearTimeout(state.watchdogTimer);
      clearTimeout(state.slowHintTimer);
      scheduleControlsHide();
    } else {
      showControls();
    }
    applyControlState();
  }

  function armWatchdog() {
    clearTimeout(state.watchdogTimer);
    clearTimeout(state.slowHintTimer);
    state.watchdogTimer = setTimeout(() => {
      if (state.phase === 'starting') requestRestart();
    }, START_WATCHDOG_MS);
    state.slowHintTimer = setTimeout(() => {
      if (state.phase === 'starting') {
        setPhase(
          'starting',
          'Die Verbindung braucht länger als sonst … Bleibt es so, fehlt auf dem Server ein TURN-Relay für fremde Netze.',
        );
      }
    }, SLOW_START_HINT_MS);
  }

  function showNotice(text) {
    els.notice.textContent = text;
    els.notice.hidden = !text;
  }

  function toast(text) {
    els.toast.textContent = text;
    els.toast.classList.add('is-visible');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => els.toast.classList.remove('is-visible'), 2600);
  }

  /* ================================================================== */
  /* WebRTC (Empfänger)                                                  */
  /* ================================================================== */

  function peerConnected() {
    return Boolean(state.pc && state.pc.connectionState === 'connected');
  }

  function sendSignal(payload) {
    if (state.socket && state.socket.connected) state.socket.emit('signal', payload, () => {});
  }

  /** Signale strikt nacheinander verarbeiten (Offer muss vor ICE-Kandidaten gesetzt sein). */
  function queueSignal(message) {
    state.signalChain = state.signalChain
      .then(() => handleSignal(message || {}))
      .catch((error) => console.warn('[WatchParty] Signal-Fehler', error));
  }

  async function handleSignal({ sessionId, description, candidate }) {
    if (description && description.type === 'offer') {
      if (!state.pc || state.sessionId !== sessionId) {
        closePeer();
        createPeer(sessionId);
      }
      const pc = state.pc;
      await pc.setRemoteDescription(description);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription({ type: 'answer', sdp: enableOpusStereo(answer.sdp) });
      sendSignal({ sessionId, description: { type: 'answer', sdp: pc.localDescription.sdp } });
      if (state.phase !== 'live') {
        setPhase('starting');
        armWatchdog();
      }
      return;
    }
    if (candidate !== undefined && state.pc && state.sessionId === sessionId) {
      try {
        await state.pc.addIceCandidate(candidate || null);
      } catch (error) {
        console.debug('[WatchParty] ICE-Kandidat verworfen', error);
      }
    }
  }

  function createPeer(sessionId) {
    const pc = new RTCPeerConnection({ iceServers: state.iceServers, bundlePolicy: 'max-bundle' });
    state.pc = pc;
    state.sessionId = sessionId;
    state.statsPrev = null;
    state.statsRates = null;

    pc.addEventListener('icecandidate', (event) => {
      if (state.pc !== pc) return;
      sendSignal({ sessionId, candidate: event.candidate ? event.candidate.toJSON() : null });
    });

    pc.addEventListener('track', (event) => {
      if (state.pc !== pc) return;
      let stream = event.streams && event.streams[0];
      if (!stream) {
        stream = state.remoteStream || new MediaStream();
        if (!stream.getTracks().includes(event.track)) stream.addTrack(event.track);
      }
      if (state.remoteStream !== stream) {
        state.remoteStream = stream;
        els.video.srcObject = stream;
      }
      startPlayback();
    });

    pc.addEventListener('connectionstatechange', () => {
      if (state.pc !== pc) return;
      switch (pc.connectionState) {
        case 'connected':
          clearTimeout(state.restartTimer);
          state.restartTimer = null;
          showNotice('');
          updateNotice();
          if (els.video.readyState >= 2) setPhase('live');
          startPlayback();
          break;
        case 'disconnected':
          showNotice('Verbindung wackelt …');
          clearTimeout(state.restartTimer);
          state.restartTimer = setTimeout(requestRestart, RESTART_AFTER_DISCONNECT_MS);
          break;
        case 'failed':
          requestRestart();
          break;
        default:
          break;
      }
    });
  }

  function closePeer() {
    if (state.pc) {
      try {
        state.pc.close();
      } catch {
        /* bereits geschlossen */
      }
    }
    state.pc = null;
    state.sessionId = null;
    state.statsPrev = null;
    state.statsRates = null;
  }

  function requestRestart() {
    clearTimeout(state.restartTimer);
    state.restartTimer = null;
    if (!state.socket || !state.socket.connected || !state.joined) return;
    if (!state.host.online) {
      setPhase('waiting-host');
      return;
    }
    setPhase('starting', 'Verbindung wird neu aufgebaut …');
    state.socket.emit('viewer:restart', {}, (response) => {
      if (response && response.error === 'HOST_OFFLINE') setPhase('waiting-host');
    });
    armWatchdog();
  }

  async function startPlayback() {
    const video = els.video;
    if (!video.srcObject) return;
    video.muted = !state.wantSound;
    try {
      await video.play();
    } catch (error) {
      if (error && error.name === 'NotAllowedError' && !video.muted) {
        video.muted = true;
        try {
          await video.play();
        } catch {
          /* Ohne Ton geht es immer – sonst zeigt der Status-Overlay weiter "startet" */
        }
      }
    }
    els.unmute.hidden = !video.muted;
  }

  function unmute() {
    state.wantSound = true;
    els.video.muted = false;
    els.video.play().catch(() => {});
    els.unmute.hidden = true;
  }

  /* ================================================================== */
  /* Wiedergabe-Status & Steuerung                                       */
  /* ================================================================== */

  const serverNow = () => Date.now() + state.serverOffset;

  function mediaTime() {
    const media = state.media;
    if (!media) return 0;
    let time = media.currentTime;
    if (!media.paused && !media.buffering) time += Math.max(0, serverNow() - media.serverTime) / 1000;
    if (Number.isFinite(media.duration) && media.duration > 0) time = Math.min(time, media.duration);
    return time;
  }

  function canControl() {
    return Boolean(state.allowControl && state.host.online && state.media && state.media.controllable);
  }

  function onMedia(media) {
    if (!media) return;
    state.media = { ...media };
    els.title.textContent = media.title || '';
    updateNotice();
    applyControlState();
    renderProgress(true);
  }

  function updateNotice() {
    const media = state.media;
    if (!media || state.phase !== 'live') return;
    if (media.blackScreen) {
      showNotice('Bild schwarz? Der Anbieter blockiert vermutlich die Aufnahme (Kopierschutz).');
    } else if (media.buffering) {
      showNotice('PC lädt …');
    } else if (peerConnected()) {
      showNotice('');
    }
  }

  function applyControlState() {
    const allowed = canControl();
    els.barMid.hidden = !allowed;
    els.locked.hidden = allowed || state.phase !== 'live';
    els.locked.lastChild.textContent = !state.allowControl
      ? 'Nur der PC steuert'
      : state.media && !state.media.controllable
        ? 'Steuerung auf dieser Seite nicht möglich'
        : 'Steuerung gerade nicht verfügbar';
    els.seek.disabled = !allowed;
    const paused = !state.media || state.media.paused;
    useIcon(els.btnPlay, paused ? 'i-play' : 'i-pause');
    els.btnPlay.setAttribute('aria-label', paused ? 'Abspielen' : 'Pausieren');
    // Pausiert: Steuerung sichtbar lassen. Wechsel auf "läuft": Ausblende-Timer neu starten.
    if (paused) els.app.classList.remove('controls-hidden');
    else if (state.lastPaused !== false) scheduleControlsHide();
    state.lastPaused = paused;
    applyRemoteState();
  }

  /* ------------------------------------------------------------------ */
  /* Fernbedienung: Tippen aufs Bild = Klick am PC (Film aussuchen)      */
  /* ------------------------------------------------------------------ */

  function canNavigate() {
    return Boolean(state.allowControl && state.host.online && state.phase === 'live' && state.media && state.media.navigable);
  }

  function applyRemoteState() {
    const available = canNavigate();
    els.btnRemote.hidden = !available;
    if (!available && state.remote) setRemote(false);
  }

  function setRemote(on) {
    if (on === state.remote) return;
    state.remote = on;
    els.app.classList.toggle('is-remote', on);
    els.remoteBar.hidden = !on;
    els.remoteType.hidden = true;
    if (on) {
      state.chatBeforeRemote = isChatHidden();
      setChatHidden(true, { persist: false });
      toast('Tippen = Klick am PC · Wischen = Scrollen');
      return;
    }
    state.remoteTouch = null;
    els.remoteText.blur();
    if (state.chatBeforeRemote !== null) setChatHidden(state.chatBeforeRemote, { persist: false });
    state.chatBeforeRemote = null;
    showControls();
  }

  function sendRemote(command) {
    if (!canNavigate() || !state.socket) return;
    state.socket.emit('remote', command, (response) => {
      if (response && !response.ok && response.error !== 'RATE_LIMITED') toast(response.message || 'Geht gerade nicht.');
    });
  }

  /** Wo im Bild (0…1) liegt dieser Punkt? Berücksichtigt schwarze Ränder bzw. „Bild füllen“. */
  function videoPoint(clientX, clientY) {
    const video = els.video;
    const box = video.getBoundingClientRect();
    const width = video.videoWidth || box.width;
    const height = video.videoHeight || box.height;
    if (!box.width || !box.height || !width || !height) return null;
    const fill = getComputedStyle(video).objectFit === 'cover';
    const scale = fill ? Math.max(box.width / width, box.height / height) : Math.min(box.width / width, box.height / height);
    const shownWidth = width * scale;
    const shownHeight = height * scale;
    const left = box.left + (box.width - shownWidth) / 2;
    const top = box.top + (box.height - shownHeight) / 2;
    const x = (clientX - left) / shownWidth;
    const y = (clientY - top) / shownHeight;
    if (x < 0 || x > 1 || y < 0 || y > 1) return null;
    return { x, y, shownWidth, shownHeight };
  }

  function showTapMark(clientX, clientY) {
    const rect = els.stage.getBoundingClientRect();
    const mark = document.createElement('span');
    mark.className = 'tap-mark';
    mark.style.left = `${clientX - rect.left}px`;
    mark.style.top = `${clientY - rect.top}px`;
    els.stage.append(mark);
    setTimeout(() => mark.remove(), 700);
  }

  function onRemotePointerDown(event) {
    if (!state.remote || event.target.closest('.remote-bar')) return;
    if (!event.isPrimary) {
      state.remoteTouch = null;
      return;
    }
    state.remoteTouch = { x: event.clientX, y: event.clientY, at: performance.now(), id: event.pointerId };
  }

  function onRemotePointerUp(event) {
    const touch = state.remoteTouch;
    state.remoteTouch = null;
    if (!state.remote || !touch || touch.id !== event.pointerId) return;
    if (els.video.muted && state.remoteStream) unmute();
    const moveX = event.clientX - touch.x;
    const moveY = event.clientY - touch.y;
    const start = videoPoint(touch.x, touch.y);
    if (Math.hypot(moveX, moveY) < 12) {
      if (!start) return;
      showTapMark(event.clientX, event.clientY);
      sendRemote({ action: 'tap', x: start.x, y: start.y });
      return;
    }
    // Wischen: Finger nach oben = Seite nach unten (wie am Handy gewohnt), etwas verstärkt.
    const anchor = start || videoPoint(event.clientX, event.clientY) || { x: 0.5, y: 0.5, shownWidth: 1, shownHeight: 1 };
    const clamp = (value) => Math.max(-3, Math.min(3, value));
    let dx = clamp((-moveX / anchor.shownWidth) * 1.5);
    let dy = clamp((-moveY / anchor.shownHeight) * 1.5);
    if (Math.abs(dx) < 0.01) dx = 0;
    if (Math.abs(dy) < 0.01) dy = 0;
    if (dx || dy) sendRemote({ action: 'scroll', x: anchor.x, y: anchor.y, dx, dy });
  }

  function onRemoteBarClick(event) {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.dataset.site) {
      sendRemote({ action: 'open', site: button.dataset.site });
      return;
    }
    switch (button.dataset.remote) {
      case 'back':
        sendRemote({ action: 'back' });
        break;
      case 'keyboard':
        els.remoteType.hidden = !els.remoteType.hidden;
        if (!els.remoteType.hidden) els.remoteText.focus();
        break;
      case 'done':
        setRemote(false);
        break;
      default:
        break;
    }
  }

  function onRemoteTypeSubmit(event) {
    event.preventDefault();
    const text = els.remoteText.value.trim();
    if (!text) return;
    sendRemote({ action: 'type', text, replace: true });
    setTimeout(() => sendRemote({ action: 'key', key: 'Enter' }), 150);
    els.remoteText.value = '';
    els.remoteText.blur();
    els.remoteType.hidden = true;
  }

  function renderProgress(force = false) {
    if (state.seeking && !force) return;
    const media = state.media;
    const duration = media && Number.isFinite(media.duration) && media.duration > 0 ? media.duration : 0;
    const time = mediaTime();
    els.timeCurrent.textContent = formatTime(time);
    els.timeTotal.textContent = duration ? formatTime(duration) : '–:––';
    if (!state.seeking) {
      els.seek.max = String(duration || 0);
      els.seek.value = String(time);
    }
    const ratio = duration ? Math.min(1, time / duration) : 0;
    els.seek.style.setProperty('--progress', `${(ratio * 100).toFixed(2)}%`);
  }

  function sendControl(command) {
    if (!canControl() || !state.socket) return;
    state.socket.emit('control', command, (response) => {
      if (!response || !response.ok) toast((response && response.message) || 'Steuerung nicht möglich.');
    });
    // Optimistisch anzeigen; der nächste Status vom PC korrigiert.
    const media = state.media;
    const now = serverNow();
    const time = mediaTime();
    if (command.action === 'play' || command.action === 'pause') {
      state.media = { ...media, currentTime: time, serverTime: now, paused: command.action === 'pause' };
    } else if (command.action === 'seekBy') {
      state.media = { ...media, currentTime: Math.max(0, time + command.delta), serverTime: now };
    } else if (command.action === 'seek') {
      state.media = { ...media, currentTime: command.time, serverTime: now };
    }
    applyControlState();
    renderProgress(true);
    showControls();
  }

  function togglePlay() {
    if (!state.media) return;
    sendControl({ action: state.media.paused ? 'play' : 'pause' });
  }

  function seekBy(delta, zone) {
    sendControl({ action: 'seekBy', delta });
    const flash = zone === 'left' ? els.flashLeft : els.flashRight;
    if (flash) {
      flash.classList.add('is-visible');
      setTimeout(() => flash.classList.remove('is-visible'), 450);
    }
  }

  function onSettings({ allowControl }) {
    state.allowControl = allowControl !== false;
    applyControlState();
  }

  function onHostStatus({ online }) {
    state.host = { ...state.host, online: Boolean(online) };
    renderFaces();
    applyControlState();
    if (!online) {
      if (peerConnected()) showNotice('PC kurz nicht erreichbar …');
      else setPhase('waiting-host');
      return;
    }
    showNotice('');
    if (!peerConnected()) {
      setPhase('starting');
      armWatchdog();
    }
  }

  function onViewers({ viewers, host }) {
    state.viewers = Array.isArray(viewers) ? viewers : [];
    if (host) state.host = host;
    renderFaces();
  }

  function onControlNotice({ action, time, delta, from }) {
    if (!from || from.id === state.profile.viewerId) return;
    const name = from.name || 'Jemand';
    const text = {
      play: `${name}: ▶ weiter`,
      pause: `${name}: ⏸ Pause`,
      seekBy: `${name}: ${delta > 0 ? '+' : '−'}${Math.abs(Math.round(delta))} s`,
      seek: `${name} springt zu ${formatTime(time)}`,
    }[action];
    if (text) toast(text);
  }

  function renderFaces() {
    els.faces.textContent = '';
    const people = [
      { avatar: state.host.avatar, name: `${state.host.name} (PC)` },
      ...state.viewers.map((viewer) => ({ avatar: viewer.avatar, name: viewer.name })),
    ];
    people.slice(0, 5).forEach((person) => els.faces.append(createAvatar(person.avatar, person.name, 'avatar-xs', 48)));
    if (people.length > 5) {
      const more = document.createElement('span');
      more.className = 'avatar avatar-xs';
      more.textContent = `+${people.length - 5}`;
      els.faces.append(more);
    }
  }

  /* ================================================================== */
  /* Steuerleiste ein-/ausblenden, Tippen & Doppeltippen                 */
  /* ================================================================== */

  function showControls() {
    els.app.classList.remove('controls-hidden');
    scheduleControlsHide();
  }

  function hideControls() {
    if (state.phase !== 'live' || !state.media || state.media.paused || state.seeking) return;
    els.app.classList.add('controls-hidden');
  }

  function scheduleControlsHide() {
    clearTimeout(state.controlsTimer);
    state.controlsTimer = setTimeout(hideControls, CONTROLS_HIDE_MS);
  }

  function onStageClick(event) {
    // Fernbedienung: Tippen geht an den PC (siehe onRemotePointerUp), nicht an die Steuerleiste.
    if (state.remote || event.target.closest('button, input, a')) return;
    if (els.video.muted && state.remoteStream) {
      unmute();
      return;
    }
    const rect = els.stage.getBoundingClientRect();
    const x = (event.clientX - rect.left) / rect.width;
    const zone = x < 0.33 ? 'left' : x > 0.67 ? 'right' : 'center';
    const now = performance.now();
    if (zone !== 'center' && state.lastTap.zone === zone && now - state.lastTap.at < DOUBLE_TAP_MS) {
      clearTimeout(state.singleTapTimer);
      state.lastTap = { at: 0, zone: null };
      if (canControl()) seekBy(zone === 'left' ? -10 : 10, zone);
      return;
    }
    state.lastTap = { at: now, zone };
    clearTimeout(state.singleTapTimer);
    const toggle = () => {
      if (els.app.classList.contains('controls-hidden')) showControls();
      else {
        clearTimeout(state.controlsTimer);
        hideControls();
      }
    };
    if (zone === 'center') toggle();
    else state.singleTapTimer = setTimeout(toggle, DOUBLE_TAP_MS);
  }

  /* ================================================================== */
  /* Vollbild & Bildschirm wach halten                                   */
  /* ================================================================== */

  function isFullscreen() {
    return Boolean(document.fullscreenElement || document.webkitFullscreenElement);
  }

  /**
   * Komplettes Vollbild:
   * - Android/iPad/PC: die ganze Seite geht ins Vollbild (Leisten des Browsers weg),
   *   Chat wird ausgeblendet, das Handy dreht ins Querformat.
   * - iPhone: Safari erlaubt dort nur dem <video> echtes Vollbild – das nutzen wir.
   */
  function toggleFullscreen() {
    if (isFullscreen()) {
      const exit = document.exitFullscreen || document.webkitExitFullscreen;
      if (exit) Promise.resolve(exit.call(document)).catch(() => {});
      return;
    }
    const target = els.app;
    const request = target.requestFullscreen || target.webkitRequestFullscreen;
    const allowed = document.fullscreenEnabled || document.webkitFullscreenEnabled;
    if (request && allowed) {
      try {
        Promise.resolve(request.call(target, { navigationUI: 'hide' })).catch(() => videoFullscreen());
      } catch {
        videoFullscreen();
      }
      return;
    }
    videoFullscreen();
  }

  /** iPhone: nur das <video> selbst kann in den Vollbildmodus. */
  function videoFullscreen() {
    const video = els.video;
    if (typeof video.webkitEnterFullscreen !== 'function') {
      toast('Vollbild geht in diesem Browser nicht – dreh das Handy quer');
      return;
    }
    try {
      video.webkitEnterFullscreen();
    } catch {
      toast('Vollbild geht, sobald das Bild da ist');
    }
  }

  /** Querformat-Film → Handy dreht sich mit (Android; nur im Vollbild erlaubt). */
  function lockLandscape() {
    const { videoWidth, videoHeight } = els.video;
    if (videoWidth && videoHeight && videoWidth < videoHeight) return;
    if (screen.orientation && typeof screen.orientation.lock === 'function') {
      screen.orientation.lock('landscape').catch(() => {});
    }
  }

  function unlockOrientation() {
    if (!screen.orientation || typeof screen.orientation.unlock !== 'function') return;
    try {
      screen.orientation.unlock();
    } catch {
      /* nicht gesperrt */
    }
  }

  function onFullscreenChange() {
    const active = isFullscreen();
    if (active === els.app.classList.contains('is-fs')) return;
    els.app.classList.toggle('is-fs', active);
    useIcon(els.btnFullscreen, active ? 'i-shrink' : 'i-expand');
    els.btnFullscreen.setAttribute('aria-label', active ? 'Vollbild beenden' : 'Vollbild');
    if (active) {
      state.chatBeforeFullscreen = isChatHidden();
      setChatHidden(true, { persist: false });
      lockLandscape();
      showControls();
      return;
    }
    if (state.chatBeforeFullscreen !== null) setChatHidden(state.chatBeforeFullscreen);
    state.chatBeforeFullscreen = null;
    unlockOrientation();
  }

  /** iPhone: Beim Verlassen des Video-Vollbilds hält iOS das Video an – weiterlaufen lassen. */
  function onVideoFullscreenEnd() {
    if (els.video.srcObject && els.video.paused) startPlayback();
  }

  /* ------------------------------------------------------------------ */
  /* Bild füllen (Querformat): ganzes Bild ↔ randlos, wie in Film-Apps   */
  /* ------------------------------------------------------------------ */

  function setFit(fit, { persist = true, announce = true } = {}) {
    const fill = fit === 'fill';
    const changed = fill !== els.app.classList.contains('fit-fill');
    els.app.classList.toggle('fit-fill', fill);
    useIcon(els.btnFit, fill ? 'i-fit' : 'i-fill');
    els.btnFit.setAttribute('aria-label', fill ? 'Ganzes Bild zeigen' : 'Bild füllen');
    if (announce && changed) toast(fill ? 'Bild füllt den Bildschirm' : 'Ganzes Bild');
    if (persist) {
      state.profile.fit = fill ? 'fill' : 'fit';
      saveProfile();
    }
  }

  function touchDistance(touches) {
    return Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY);
  }

  /** Zwei Finger auseinander = Bild füllen, zusammen = ganzes Bild (nur Querformat). */
  function onStageTouchStart(event) {
    if (state.remote || event.touches.length !== 2) return;
    const distance = touchDistance(event.touches);
    state.pinch = { start: distance, last: distance };
  }

  function onStageTouchMove(event) {
    if (!state.pinch || event.touches.length !== 2) return;
    state.pinch.last = touchDistance(event.touches);
  }

  function onStageTouchEnd(event) {
    if (!state.pinch || event.touches.length > 1) return;
    const ratio = state.pinch.last / Math.max(1, state.pinch.start);
    state.pinch = null;
    if (!window.matchMedia('(orientation: landscape)').matches) return;
    if (ratio > 1.15) setFit('fill');
    else if (ratio < 0.87) setFit('fit');
  }

  async function requestWakeLock() {
    if (!('wakeLock' in navigator) || state.wakeLock || document.visibilityState !== 'visible') return;
    try {
      const lock = await navigator.wakeLock.request('screen');
      state.wakeLock = lock;
      lock.addEventListener('release', () => {
        if (state.wakeLock === lock) state.wakeLock = null;
      });
    } catch {
      /* z. B. http im Heimnetz: kein Wake Lock – laufendes Video hält das Display meist trotzdem an */
    }
  }

  function releaseWakeLock() {
    if (state.wakeLock) state.wakeLock.release().catch(() => {});
    state.wakeLock = null;
  }

  /* ================================================================== */
  /* Chat                                                                */
  /* ================================================================== */

  function setChatHidden(hidden, { persist = true } = {}) {
    els.app.classList.toggle('chat-hidden', hidden);
    els.chatToggle.classList.toggle('is-on', !hidden);
    useIcon(els.chatToggle, hidden ? 'i-chat' : 'i-chat-off');
    els.chatToggle.setAttribute('aria-label', hidden ? 'Chat einblenden' : 'Chat ausblenden');
    if (!hidden) {
      state.unread = 0;
      els.chatBadge.hidden = true;
      els.peek.textContent = '';
      scrollChat(true);
    }
    if (persist) {
      state.profile.chatHidden = hidden;
      saveProfile();
    }
  }

  function isChatHidden() {
    return els.app.classList.contains('chat-hidden');
  }

  function scrollChat(force) {
    const list = els.messages;
    const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
    if (force || nearBottom) list.scrollTop = list.scrollHeight;
  }

  function buildMessage(message) {
    const item = document.createElement('li');
    if (message.type === 'system') {
      item.className = 'msg msg-system';
      item.textContent = message.text;
      return item;
    }
    const from = message.from || {};
    item.className = 'msg';
    item.append(createAvatar(from.avatar, from.name));
    const body = document.createElement('div');
    body.className = 'msg-body';
    const head = document.createElement('div');
    head.className = 'msg-head';
    const name = document.createElement('b');
    name.textContent = from.id === state.profile.viewerId ? 'Du' : from.name || 'Gast';
    head.append(name);
    if (from.role === 'host') {
      const tag = document.createElement('span');
      tag.className = 'tag';
      tag.textContent = 'PC';
      head.append(tag);
    }
    const time = document.createElement('span');
    time.className = 'msg-time';
    time.textContent = clockTime(message.ts);
    head.append(time);
    const text = document.createElement('div');
    text.className = 'msg-text';
    text.textContent = message.text;
    body.append(head, text);
    item.append(body);
    return item;
  }

  function trimMessages() {
    while (els.messages.children.length > MAX_MESSAGES) els.messages.firstElementChild.remove();
  }

  function chatDivider(text) {
    const item = document.createElement('li');
    item.className = 'msg msg-system msg-divider';
    item.textContent = text;
    return item;
  }

  function renderHistory(history) {
    els.messages.textContent = '';
    let previous = null;
    history.forEach((message) => {
      // Gemerkter Verlauf vom letzten Stream (vom PC gespeichert) optisch abtrennen.
      const old = message.history === true;
      if (old && previous !== 'old') els.messages.append(chatDivider('Vom letzten Mal'));
      if (!old && previous === 'old') els.messages.append(chatDivider('Jetzt'));
      previous = old ? 'old' : 'new';
      els.messages.append(buildMessage(message));
    });
    trimMessages();
    scrollChat(true);
  }

  function addMessage(message) {
    if (!message || typeof message.text !== 'string') return;
    const own = message.from && message.from.id === state.profile.viewerId;
    els.messages.append(buildMessage(message));
    trimMessages();
    scrollChat(own);
    if (isChatHidden() && message.type === 'user' && !own) {
      state.unread += 1;
      els.chatBadge.textContent = state.unread > 9 ? '9+' : String(state.unread);
      els.chatBadge.hidden = false;
      peek(message);
    }
  }

  /** Bei ausgeblendetem Chat neue Nachrichten kurz unten links einblenden. */
  function peek(message) {
    const item = document.createElement('div');
    item.className = 'peek-item';
    item.append(createAvatar(message.from.avatar, message.from.name, 'avatar-xs', 48));
    const text = document.createElement('span');
    const name = document.createElement('b');
    name.textContent = message.from.name;
    text.append(name, document.createTextNode(message.text));
    item.append(text);
    els.peek.append(item);
    while (els.peek.children.length > 3) els.peek.firstElementChild.remove();
    setTimeout(() => item.remove(), 4600);
  }

  function onChatSubmit(event) {
    event.preventDefault();
    const text = els.chatInput.value.trim();
    if (!text || !state.socket || !state.joined) return;
    state.socket.emit('chat', { text }, (response) => {
      if (!response || !response.ok) toast((response && response.message) || 'Nachricht nicht gesendet.');
    });
    els.chatInput.value = '';
  }

  /* ================================================================== */
  /* Einstellungen, Statistik, Einladen                                  */
  /* ================================================================== */

  function openSheet(sheet) {
    sheet.hidden = false;
    showControls();
  }

  function closeSheet(sheet) {
    sheet.hidden = true;
    if (sheet === els.sheetSettings) {
      clearInterval(state.statsTimer);
      state.statsTimer = null;
      commitName();
    }
  }

  function openSettings() {
    els.settingsName.value = state.profile.name;
    renderAvatar(els.settingsAvatar, state.profile.avatar, state.profile.name, 96);
    renderQuality();
    openSheet(els.sheetSettings);
    updateStats();
    clearInterval(state.statsTimer);
    state.statsTimer = setInterval(updateStats, 1000);
  }

  function renderQuality() {
    for (const button of els.quality.querySelectorAll('button')) {
      button.classList.toggle('is-active', button.dataset.quality === state.profile.quality);
    }
  }

  function updateProfile(changes) {
    Object.assign(state.profile, changes);
    saveProfile();
    renderAvatar(els.meAvatar, state.profile.avatar, state.profile.name);
    if (state.socket && state.joined) {
      state.socket.emit('viewer:update', { name: state.profile.name, avatar: state.profile.avatar }, (response) => {
        if (response && response.ok) {
          state.profile.name = response.name;
          state.profile.avatar = response.avatar;
          saveProfile();
        }
      });
    }
  }

  function commitName() {
    const name = els.settingsName.value.trim().slice(0, 24);
    if (name && name !== state.profile.name) updateProfile({ name });
  }

  function shuffleAvatar(target, size) {
    const avatar = randomSeed();
    renderAvatar(target, avatar, state.profile.name, size);
    return avatar;
  }

  /**
   * Verbindungsweg: 'relay' (TURN), 'lan' (Heimnetz) oder 'direct' (Internet, direkt).
   * Browser verbergen die Adresse "peer-reflexiver" Gegenstellen – dann entscheidet
   * die Laufzeit (WLAN: wenige ms, Mobilfunk: deutlich mehr).
   */
  function classifyPath(local, remote, pair) {
    if (local.candidateType === 'relay' || remote.candidateType === 'relay') return 'relay';
    const address = remote.address || remote.ip;
    if (address) return isPrivateAddress(address) ? 'lan' : 'direct';
    if (remote.candidateType === 'host') return 'lan';
    if (remote.candidateType === 'srflx') return 'direct';
    const rtt = pair && Number.isFinite(pair.currentRoundTripTime) ? pair.currentRoundTripTime : null;
    return rtt !== null && rtt < 0.025 ? 'lan' : 'direct';
  }

  /** Heimnetz-Adresse? (Kandidaten im WLAN sind oft "prflx" statt "host", daher nach IP.) */
  function isPrivateAddress(address) {
    if (typeof address !== 'string' || !address) return false;
    const ip = address.toLowerCase();
    if (ip.endsWith('.local') || ip === '::1' || /^f[cd][0-9a-f]{2}:/.test(ip) || /^fe[89ab][0-9a-f]:/.test(ip)) return true;
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part))) return false;
    const [a, b] = parts;
    return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
  }

  async function collectStats() {
    const pc = state.pc;
    if (!pc) return null;
    const report = await pc.getStats();
    let video = null;
    let audio = null;
    let pairId = null;
    let pair = null;
    report.forEach((entry) => {
      if (entry.type === 'inbound-rtp' && entry.kind === 'video') video = entry;
      if (entry.type === 'inbound-rtp' && entry.kind === 'audio') audio = entry;
      if (entry.type === 'transport' && entry.selectedCandidatePairId) pairId = entry.selectedCandidatePairId;
      if (!pairId && entry.type === 'candidate-pair' && entry.nominated && entry.state === 'succeeded') pair = entry;
    });
    if (pairId) pair = report.get(pairId) || pair;
    const local = pair ? report.get(pair.localCandidateId) : null;
    const remote = pair ? report.get(pair.remoteCandidateId) : null;
    const codec = video && video.codecId ? report.get(video.codecId) : null;

    const now = performance.now();
    const bytes = (video ? video.bytesReceived : 0) + (audio ? audio.bytesReceived : 0);
    const prev = state.statsPrev;
    // Raten nur über Fenster ≥ 800 ms rechnen – kürzere Abstände liefern den letzten Wert.
    let { bitrate, jitterMs } = state.statsRates || { bitrate: null, jitterMs: null };
    if (!prev || now - prev.at >= 800) {
      if (prev) {
        bitrate = ((bytes - prev.bytes) * 8) / ((now - prev.at) / 1000);
        if (video && video.jitterBufferEmittedCount > prev.emitted) {
          jitterMs = ((video.jitterBufferDelay - prev.delay) / (video.jitterBufferEmittedCount - prev.emitted)) * 1000;
        }
        state.statsRates = { bitrate, jitterMs };
      }
      state.statsPrev = {
        at: now,
        bytes,
        delay: video ? video.jitterBufferDelay || 0 : 0,
        emitted: video ? video.jitterBufferEmittedCount || 0 : 0,
      };
    }
    const rttMs = pair && Number.isFinite(pair.currentRoundTripTime) ? pair.currentRoundTripTime * 1000 : null;
    const PATH_LABELS = { relay: 'Über Relay (TURN)', lan: 'Heimnetz · direkt', direct: 'Internet · direkt' };
    const path = local && remote ? PATH_LABELS[classifyPath(local, remote, pair)] : null;
    return {
      width: video ? video.frameWidth || 0 : 0,
      height: video ? video.frameHeight || 0 : 0,
      fps: video && Number.isFinite(video.framesPerSecond) ? video.framesPerSecond : null,
      framesDecoded: video ? video.framesDecoded || 0 : 0,
      audioBytes: audio ? audio.bytesReceived || 0 : 0,
      codec: codec && codec.mimeType ? codec.mimeType.split('/')[1] : null,
      bitrate,
      rttMs,
      latencyMs: rttMs !== null || jitterMs !== null ? Math.round((rttMs || 0) / 2 + (jitterMs || 0) + 15) : null,
      path,
    };
  }

  async function updateStats() {
    let stats = null;
    try {
      stats = await collectStats();
    } catch {
      stats = null;
    }
    if (!stats) {
      els.statRes.textContent = '–';
      els.statRate.textContent = '–';
      els.statLatency.textContent = '–';
      els.statPath.textContent = '–';
      return;
    }
    const parts = [];
    if (stats.height) parts.push(`${stats.height}p`);
    if (stats.fps) parts.push(`${Math.round(stats.fps)} fps`);
    if (stats.codec) parts.push(stats.codec);
    els.statRes.textContent = parts.join(' · ') || '–';
    els.statRate.textContent = stats.bitrate !== null ? `${(stats.bitrate / 1e6).toFixed(1)} Mbit/s` : '…';
    els.statLatency.textContent = stats.latencyMs !== null ? `≈ ${stats.latencyMs} ms` : '…';
    els.statPath.textContent = stats.path || '…';
  }

  function inviteLink() {
    return state.home ? `${location.origin}/` : `${location.origin}/w/${state.code}`;
  }

  function openInvite() {
    const link = inviteLink();
    els.inviteLink.value = link;
    els.inviteQr.src = `/api/qr.svg?url=${encodeURIComponent(link)}`;
    els.inviteShare.hidden = typeof navigator.share !== 'function';
    openSheet(els.sheetInvite);
  }

  async function copyInvite() {
    const link = inviteLink();
    let copied = false;
    if (navigator.clipboard && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(link);
        copied = true;
      } catch {
        copied = false;
      }
    }
    if (!copied) {
      // http im Heimnetz: Clipboard-API fehlt -> klassisch markieren & kopieren
      els.inviteLink.focus();
      els.inviteLink.select();
      try {
        copied = document.execCommand('copy');
      } catch {
        copied = false;
      }
    }
    toast(copied ? 'Link kopiert' : 'Bitte Link markieren & kopieren');
  }

  /* ================================================================== */
  /* Ereignisse                                                          */
  /* ================================================================== */

  function bindEvents() {
    els.joinForm.addEventListener('submit', onJoinSubmit);
    els.joinShuffle.addEventListener('click', () => {
      state.profile.avatar = shuffleAvatar(els.joinAvatar, 192);
      saveProfile();
    });
    els.joinCode.addEventListener('input', () => {
      els.joinCode.value = els.joinCode.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
    });

    els.stage.addEventListener('click', onStageClick);
    els.unmute.addEventListener('click', (event) => {
      event.stopPropagation();
      unmute();
    });
    els.btnPlay.addEventListener('click', togglePlay);
    els.btnBack.addEventListener('click', () => seekBy(-10, 'left'));
    els.btnFwd.addEventListener('click', () => seekBy(10, 'right'));
    els.btnFullscreen.addEventListener('click', toggleFullscreen);
    els.btnFit.addEventListener('click', () => setFit(els.app.classList.contains('fit-fill') ? 'fit' : 'fill'));
    els.stage.addEventListener('touchstart', onStageTouchStart, { passive: true });
    els.stage.addEventListener('touchmove', onStageTouchMove, { passive: true });
    els.stage.addEventListener('touchend', onStageTouchEnd, { passive: true });
    els.stage.addEventListener('touchcancel', () => {
      state.pinch = null;
    });
    els.video.addEventListener('webkitendfullscreen', onVideoFullscreenEnd);
    els.btnRemote.addEventListener('click', () => setRemote(!state.remote));
    els.stage.addEventListener('pointerdown', onRemotePointerDown);
    els.stage.addEventListener('pointerup', onRemotePointerUp);
    els.stage.addEventListener('pointercancel', () => {
      state.remoteTouch = null;
    });
    els.remoteBar.addEventListener('click', onRemoteBarClick);
    els.remoteType.addEventListener('submit', onRemoteTypeSubmit);
    els.btnSettings.addEventListener('click', openSettings);
    els.btnInvite.addEventListener('click', openInvite);
    els.statusAction.addEventListener('click', () => location.reload());
    els.chatToggle.addEventListener('click', () => setChatHidden(!isChatHidden()));

    els.seek.addEventListener('input', () => {
      state.seeking = true;
      els.timeCurrent.textContent = formatTime(Number(els.seek.value));
      const max = Number(els.seek.max) || 0;
      els.seek.style.setProperty('--progress', `${max ? (Number(els.seek.value) / max) * 100 : 0}%`);
      showControls();
    });
    els.seek.addEventListener('change', () => {
      state.seeking = false;
      sendControl({ action: 'seek', time: Number(els.seek.value) });
    });

    els.video.addEventListener('playing', () => {
      if (peerConnected() || state.phase === 'starting') setPhase('live');
      updateNotice();
    });
    els.video.addEventListener('loadeddata', () => {
      if (peerConnected()) setPhase('live');
    });
    els.video.addEventListener('volumechange', () => {
      els.unmute.hidden = !els.video.muted || !state.remoteStream;
    });

    els.composer.addEventListener('submit', onChatSubmit);
    els.chatInput.addEventListener('focus', () => clearTimeout(state.controlsTimer));

    for (const sheet of [els.sheetSettings, els.sheetInvite]) {
      sheet.addEventListener('click', (event) => {
        if (event.target.closest('[data-close]')) closeSheet(sheet);
      });
    }
    els.settingsName.addEventListener('change', commitName);
    els.settingsName.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        els.settingsName.blur();
      }
    });
    els.settingsShuffle.addEventListener('click', () => {
      updateProfile({ avatar: shuffleAvatar(els.settingsAvatar, 96) });
    });
    els.quality.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-quality]');
      if (!button || !QUALITIES.includes(button.dataset.quality)) return;
      state.profile.quality = button.dataset.quality;
      saveProfile();
      renderQuality();
      if (state.socket && state.joined) state.socket.emit('viewer:quality', { quality: state.profile.quality }, () => {});
    });
    els.inviteCopy.addEventListener('click', copyInvite);
    els.inviteShare.addEventListener('click', () => {
      navigator.share({ title: 'Watch Party', text: 'Schau mit!', url: inviteLink() }).catch(() => {});
    });

    document.addEventListener('fullscreenchange', onFullscreenChange);
    document.addEventListener('webkitfullscreenchange', onFullscreenChange);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      requestWakeLock();
      if (els.video.srcObject && els.video.paused) startPlayback();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        for (const sheet of [els.sheetSettings, els.sheetInvite]) if (!sheet.hidden) closeSheet(sheet);
        return;
      }
      if (els.app.dataset.screen !== 'watch' || event.target.closest('input')) return;
      if (event.key === ' ' || event.key === 'k') {
        event.preventDefault();
        togglePlay();
      } else if (event.key === 'ArrowLeft') seekBy(-10, 'left');
      else if (event.key === 'ArrowRight') seekBy(10, 'right');
      else if (event.key === 'f') toggleFullscreen();
      else if (event.key === 'c') setChatHidden(!isChatHidden());
    });

    setInterval(() => {
      if (els.app.dataset.screen === 'watch') renderProgress();
    }, 250);
  }

  // Für Diagnose/E2E-Tests: nur lesender Zugriff.
  window.__wpViewer = {
    phase: () => state.phase,
    media: () => (state.media ? { ...state.media, now: mediaTime() } : null),
    stats: () => collectStats(),
    connection: () => (state.pc ? state.pc.connectionState : 'none'),
  };

  bindEvents();
  showJoin();
})();
