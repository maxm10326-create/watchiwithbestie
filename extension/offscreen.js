/**
 * Watch Party – Stream-Host (Offscreen-Dokument)
 *
 * Nimmt den Netflix/Prime-Tab per chrome.tabCapture auf (kein Auswahldialog,
 * Vollbild bleibt erhalten) und schickt ihn per WebRTC an jedes Handy:
 *  - Bild + Ton im SELBEN MediaStream -> beim Zuschauer lippensynchron
 *  - bis 1440p, H.264 bevorzugt (Hardware-Decoding auf Handys), Opus-Stereo
 *  - pro Handy eigene Verbindung mit eigener Qualitätsstufe
 * Da tabCapture den Tab am PC stummschaltet, wird der Ton hier lokal wieder
 * ausgegeben (abschaltbar, wenn niemand am PC sitzt).
 *
 * Steuerbefehle der Handys gehen über den Service Worker an das
 * Content-Script im aufgenommenen Tab.
 */
/* global io */
(() => {
  'use strict';

  const CAPTURE = Object.freeze({ maxWidth: 2560, maxHeight: 1440, maxFrameRate: 30 });
  const PRESETS = Object.freeze({
    1440: { height: 1440, width: 2560, maxBitrate: 12_000_000 },
    1080: { height: 1080, width: 1920, maxBitrate: 7_000_000 },
    720: { height: 720, width: 1280, maxBitrate: 3_500_000 },
    480: { height: 480, width: 854, maxBitrate: 1_500_000 },
  });
  const HOST_QUALITIES = ['1440', '1080', '720'];
  const DEFAULT_QUALITY = '1080';
  const AUDIO_BITRATE = 192_000;
  const START_BITRATE_KBPS = 2500;
  // Schwacher PC: Kommt die Aufnahme/der Encoder nicht hinterher, automatisch eine Stufe
  // kleiner aufnehmen (flüssig ist wichtiger als scharf). Nie unter 720p.
  const WATCHDOG_MS = 3000;
  const WATCHDOG_STRIKES = 3;
  const MIN_SMOOTH_FPS = 20;
  const AUTO_STEPS = [1440, 1080, 720];
  // Schwache PCs (z. B. 2 Kerne / 4 Threads): gleich in 720p starten – am Handy kaum ein
  // Unterschied, aber Aufnahme + Encoder schaffen wieder volle Bildrate.
  const WEAK_PC_THREADS = 4;
  const WEAK_PC_CAP = 720;
  const VIDEO_CODEC_ORDER = ['video/H264', 'video/VP9', 'video/VP8', 'video/AV1'];
  // Render Free schläft nach 15 min ohne Anfragen; das Aufwachen dauert bis zu ~1 Minute.
  const CONNECT_TIMEOUT_MS = 90_000;
  // Solange gestreamt wird, den Server mit einer kleinen Anfrage wach halten.
  const KEEP_AWAKE_MS = 4 * 60_000;
  const MEDIA_STALE_MS = 5000;
  const BLACK_CHECK_MS = 2000;
  const BLACK_CHECKS_NEEDED = 4;
  const MAX_RETRIES = 5;

  const state = {
    status: 'idle', // idle | starting | live | reconnecting | ended | error
    error: null,
    serverUrl: null,
    code: null,
    hostKey: null,
    iceServers: [],
    maxViewers: null,
    tabId: null,
    stream: null,
    settings: { allowControl: true, allowRemote: true, quality: DEFAULT_QUALITY, localAudio: true, hostName: 'PC', avatar: '', linkBase: null },
    links: { base: null, lanBases: [], isLocal: false, publicUrl: null },
    capture: { width: 0, height: 0, fps: 0 },
    /** echte Tab-Aufnahme (nicht der Test-Stream der E2E-Tests) – nur dann Größe/Wächter anpassen */
    tabCapture: false,
    /** automatische Obergrenze (Höhe), wenn der PC nicht hinterherkommt; null = keine */
    autoCap: null,
    strikes: 0,
    /** @type {Map<string, any>} viewerId -> Peer-Eintrag */
    viewers: new Map(),
    socket: null,
    media: null,
    mediaAt: 0,
    blackScreen: false,
    chat: [],
    fixedLink: false,
    homeLink: false,
    persistTimer: null,
    audio: null,
    probe: null,
    timers: [],
    startedAt: null,
  };

  const CHAT_KEEP = 60;
  const PERSIST_DELAY_MS = 1500;

  /** Nur echte Nachrichten merken (keine "X schaut zu"-Meldungen). */
  function chatToKeep() {
    return state.chat.filter((message) => message && message.type === 'user').slice(-CHAT_KEEP);
  }

  /* ================================================================== */
  /* Hilfsfunktionen                                                     */
  /* ================================================================== */

  function randomId(bytes = 9) {
    const data = new Uint8Array(bytes);
    crypto.getRandomValues(data);
    return btoa(String.fromCharCode(...data)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function emitAck(event, payload = {}, timeoutMs = 8000) {
    const socket = state.socket;
    if (!socket || !socket.connected) return Promise.resolve({ ok: false, error: 'OFFLINE' });
    return new Promise((resolve) => {
      socket.timeout(timeoutMs).emit(event, payload, (error, response) => {
        resolve(error ? { ok: false, error: 'TIMEOUT' } : response || { ok: false });
      });
    });
  }

  /** Opus in Stereo mit hoher Bitrate (Standard wäre Mono/Sprache). */
  function enableOpusStereo(sdp) {
    const rtpmap = sdp.match(/a=rtpmap:(\d+) opus\/48000\/2/i);
    if (!rtpmap) return sdp;
    const payloadType = rtpmap[1];
    const fmtp = new RegExp(`a=fmtp:${payloadType} ([^\\r\\n]*)`);
    const wanted = ['stereo=1', 'sprop-stereo=1', `maxaveragebitrate=${AUDIO_BITRATE}`];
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

  /**
   * Chrome startet die Bandbreitenschätzung sonst bei ~300 kbit/s und braucht
   * viele Sekunden bis zur vollen Qualität. Höherer Startwert = sofort scharfes Bild;
   * bei schwachem Netz regelt die Schätzung trotzdem schnell herunter.
   */
  function raiseStartBitrate(sdp) {
    const videoCodecs = new Set();
    for (const match of sdp.matchAll(/a=rtpmap:(\d+) (H264|VP8|VP9|AV1)\/90000/gi)) videoCodecs.add(match[1]);
    if (videoCodecs.size === 0) return sdp;
    const param = `x-google-start-bitrate=${START_BITRATE_KBPS}`;
    let result = sdp.replace(/a=fmtp:(\d+) ([^\r\n]*)/g, (line, payloadType, params) => {
      if (!videoCodecs.has(payloadType) || /x-google-start-bitrate=/.test(params)) return line;
      videoCodecs.delete(payloadType);
      return `a=fmtp:${payloadType} ${params};${param}`;
    });
    // Codecs ohne fmtp-Zeile (z. B. VP8) bekommen eine eigene
    for (const payloadType of videoCodecs) {
      result = result.replace(new RegExp(`(a=rtpmap:${payloadType} [^\\r\\n]*)`), `$1\r\na=fmtp:${payloadType} ${param}`);
    }
    return result;
  }

  /** H.264 zuerst (Hardware-Decoder in praktisch jedem Handy), dann VP9/VP8/AV1. */
  function preferCodecs(transceiver) {
    if (typeof transceiver.setCodecPreferences !== 'function') return;
    const capabilities =
      (window.RTCRtpReceiver && RTCRtpReceiver.getCapabilities && RTCRtpReceiver.getCapabilities('video')) || null;
    if (!capabilities || !Array.isArray(capabilities.codecs)) return;
    const rank = (codec) => {
      const index = VIDEO_CODEC_ORDER.indexOf(codec.mimeType);
      const base = index === -1 ? VIDEO_CODEC_ORDER.length : index;
      // Innerhalb von H.264: packetization-mode=1 bevorzugen (geringere Latenz, größere Frames)
      const packetization = codec.mimeType === 'video/H264' && /packetization-mode=1/.test(codec.sdpFmtpLine || '') ? 0 : 0.5;
      return base + packetization;
    };
    const sorted = capabilities.codecs.map((codec, order) => ({ codec, order })).sort((a, b) => rank(a.codec) - rank(b.codec) || a.order - b.order);
    try {
      transceiver.setCodecPreferences(sorted.map((entry) => entry.codec));
    } catch (error) {
      console.warn('[WatchParty] Codec-Präferenz nicht gesetzt', error);
    }
  }

  /** Höchste Stufe, die der PC gerade sendet: Einstellung im Popup, ggf. automatisch gedeckelt. */
  function hostHeight() {
    const chosen = (PRESETS[state.settings.quality] || PRESETS[DEFAULT_QUALITY]).height;
    return state.autoCap ? Math.min(chosen, state.autoCap) : chosen;
  }

  function targetHeight(entry) {
    const viewerHeight = entry.quality && entry.quality !== 'auto' && PRESETS[entry.quality] ? PRESETS[entry.quality].height : Infinity;
    return Math.min(hostHeight(), viewerHeight);
  }

  function videoEncoding(entry) {
    const height = targetHeight(entry);
    const preset = PRESETS[height] || PRESETS[DEFAULT_QUALITY];
    const sourceHeight = state.capture.height || height;
    const scale = Math.max(1, sourceHeight / height);
    return {
      maxBitrate: preset.maxBitrate,
      maxFramerate: CAPTURE.maxFrameRate,
      scaleResolutionDownBy: Math.round(scale * 100) / 100,
      priority: 'high',
      networkPriority: 'high',
    };
  }

  /* ================================================================== */
  /* Zustand nach außen (Popup / Service Worker)                         */
  /* ================================================================== */

  function linkBase() {
    return state.settings.linkBase && state.links.lanBases.includes(state.settings.linkBase) ? state.settings.linkBase : state.links.base;
  }

  /** Kurzer Link (Startseite des Servers), wenn dieser PC dort der Besitzer ist – sonst /w/CODE. */
  function viewerUrl() {
    if (!state.code) return null;
    const base = linkBase();
    if (!base) return null;
    return state.homeLink ? `${base}/` : `${base}/w/${state.code}`;
  }

  function mediaFresh() {
    return Boolean(state.media) && Date.now() - state.mediaAt < MEDIA_STALE_MS;
  }

  function publicState() {
    const url = viewerUrl();
    return {
      status: state.status,
      error: state.error,
      code: state.code,
      serverUrl: state.serverUrl,
      viewerUrl: url,
      qrUrl: url && state.serverUrl ? `${state.serverUrl}/api/qr.svg?url=${encodeURIComponent(url)}` : null,
      fixedLink: state.fixedLink,
      homeLink: state.homeLink,
      links: { ...state.links, selected: url ? linkBase() : null },
      tabId: state.tabId,
      settings: { ...state.settings },
      capture: { ...state.capture },
      autoQuality: state.autoCap ? String(state.autoCap) : null,
      blackScreen: state.blackScreen,
      controllable: mediaFresh() && state.media.hasVideo !== false,
      media: state.media ? { ...state.media } : null,
      maxViewers: state.maxViewers,
      startedAt: state.startedAt,
      viewers: [...state.viewers.values()]
        .sort((a, b) => a.info.joinedAt - b.info.joinedAt)
        .map((entry) => ({
          id: entry.info.id,
          name: entry.info.name,
          avatar: entry.info.avatar,
          quality: entry.quality,
          connection: entry.connection,
          path: entry.path || null,
        })),
      chat: state.chat.slice(-30),
    };
  }

  let publishScheduled = false;
  function publish() {
    if (publishScheduled) return;
    publishScheduled = true;
    queueMicrotask(() => {
      publishScheduled = false;
      const snapshot = publicState();
      chrome.runtime.sendMessage({ target: 'popup', type: 'stream-state', state: snapshot }).catch(() => {});
      chrome.runtime
        .sendMessage({
          target: 'background',
          type: 'stream-status',
          status: snapshot.status,
          viewers: snapshot.viewers.length,
          tabId: snapshot.tabId,
        })
        .catch(() => {});
    });
  }

  /**
   * Link und Chat dauerhaft merken (das Offscreen-Dokument hat keinen Speicher-
   * Zugriff – der Service Worker legt es in chrome.storage.local ab).
   */
  function schedulePersist() {
    clearTimeout(state.persistTimer);
    state.persistTimer = setTimeout(persistNow, PERSIST_DELAY_MS);
  }

  function persistNow() {
    clearTimeout(state.persistTimer);
    state.persistTimer = null;
    if (!state.code || !state.fixedLink) return;
    const snapshot = publicState();
    chrome.runtime
      .sendMessage({
        target: 'background',
        type: 'stream-persist',
        link: { code: snapshot.code, viewerUrl: snapshot.viewerUrl, qrUrl: snapshot.qrUrl, serverUrl: snapshot.serverUrl },
        chat: chatToKeep(),
      })
      .catch(() => {});
  }

  function relayToTab(message) {
    if (typeof state.tabId !== 'number') return Promise.resolve(null);
    return chrome.runtime
      .sendMessage({ target: 'background', type: 'stream-relay-tab', tabId: state.tabId, message })
      .catch(() => null);
  }

  /* ================================================================== */
  /* Aufnahme                                                            */
  /* ================================================================== */

  /**
   * Nur so groß aufnehmen, wie gesendet wird: Eine 1440p-Aufnahme, die danach auf
   * 1080p verkleinert wird, kostet auf schwachen PCs die halbe Bildrate.
   */
  function captureSize() {
    const preset = PRESETS[hostHeight()] || PRESETS[DEFAULT_QUALITY];
    return { width: Math.min(preset.width, CAPTURE.maxWidth), height: Math.min(preset.height, CAPTURE.maxHeight) };
  }

  async function captureTab(streamId) {
    const size = captureSize();
    return navigator.mediaDevices.getUserMedia({
      audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
      video: {
        mandatory: {
          chromeMediaSource: 'tab',
          chromeMediaSourceId: streamId,
          maxWidth: size.width,
          maxHeight: size.height,
          maxFrameRate: CAPTURE.maxFrameRate,
        },
      },
    });
  }

  /** Aufnahmegröße an die aktuelle Stufe anpassen (nach Qualitätswechsel oder Wächter). */
  async function applyCaptureSize() {
    const [track] = state.tabCapture && state.stream ? state.stream.getVideoTracks() : [];
    if (track) {
      const size = captureSize();
      try {
        await track.applyConstraints({ width: { max: size.width }, height: { max: size.height }, frameRate: { max: CAPTURE.maxFrameRate } });
      } catch (error) {
        console.warn('[WatchParty] Aufnahmegröße nicht geändert', error);
      }
    }
    readCaptureSize();
    for (const entry of state.viewers.values()) applyEncoding(entry);
    publish();
  }

  /**
   * Wächter: Begrenzt der Prozessor den Encoder oder liefert die Aufnahme bei laufendem
   * Film zu wenige Bilder, wird nach 3 Messungen in Folge eine Stufe kleiner aufgenommen.
   */
  async function watchdog() {
    if (!state.tabCapture || state.status !== 'live' || state.viewers.size === 0) {
      state.strikes = 0;
      return;
    }
    const playing = mediaFresh() && state.media.paused === false && state.media.buffering !== true;
    let struggling = false;
    for (const entry of state.viewers.values()) {
      if (!entry.pc || entry.connection !== 'connected') continue;
      try {
        const report = await entry.pc.getStats(entry.videoSender ? entry.videoSender.track : null);
        report.forEach((stat) => {
          if (stat.type === 'outbound-rtp' && stat.kind === 'video' && stat.qualityLimitationReason === 'cpu') struggling = true;
          if (playing && stat.type === 'media-source' && stat.kind === 'video' && Number.isFinite(stat.framesPerSecond) && stat.framesPerSecond > 0 && stat.framesPerSecond < MIN_SMOOTH_FPS) struggling = true;
        });
      } catch {
        /* Statistik optional */
      }
    }
    state.strikes = struggling ? state.strikes + 1 : 0;
    if (state.strikes < WATCHDOG_STRIKES) return;
    state.strikes = 0;
    const current = hostHeight();
    const next = AUTO_STEPS.find((height) => height < current);
    if (!next) return;
    state.autoCap = next;
    console.info(`[WatchParty] PC kommt nicht hinterher – sende jetzt ${next}p, damit es flüssig bleibt.`);
    await applyCaptureSize();
  }

  function readCaptureSize() {
    const [track] = state.stream ? state.stream.getVideoTracks() : [];
    if (!track) return false;
    const settings = track.getSettings();
    const next = { width: settings.width || 0, height: settings.height || 0, fps: Math.round(settings.frameRate || 0) };
    const changed = next.width !== state.capture.width || next.height !== state.capture.height;
    state.capture = next;
    return changed;
  }

  function setupLocalAudio() {
    teardownLocalAudio();
    if (!state.settings.localAudio || !state.stream) return;
    const tracks = state.stream.getAudioTracks();
    if (tracks.length === 0) return;
    try {
      const context = new AudioContext({ latencyHint: 'interactive' });
      const source = context.createMediaStreamSource(new MediaStream(tracks));
      source.connect(context.destination);
      context.resume().catch(() => {});
      state.audio = { context, source };
    } catch (error) {
      console.warn('[WatchParty] Lokale Tonausgabe nicht möglich', error);
    }
  }

  function teardownLocalAudio() {
    if (!state.audio) return;
    try {
      state.audio.source.disconnect();
      state.audio.context.close();
    } catch {
      /* bereits geschlossen */
    }
    state.audio = null;
  }

  /**
   * Erkennt komplett schwarze Bilder während der Wiedergabe – typisch, wenn
   * der Anbieter die Aufnahme per Kopierschutz unterbindet. Nur ein Hinweis,
   * es wird nichts umgangen.
   */
  function setupBlackProbe() {
    teardownBlackProbe();
    const tracks = state.stream ? state.stream.getVideoTracks() : [];
    if (tracks.length === 0) return;
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.srcObject = new MediaStream(tracks);
    video.play().catch(() => {});
    const canvas = document.createElement('canvas');
    canvas.width = 32;
    canvas.height = 18;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    let darkChecks = 0;
    const timer = setInterval(() => {
      if (video.readyState < 2 || !context) return;
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
      let max = 0;
      for (let index = 0; index < data.length; index += 4) {
        const luminance = data[index] * 0.2126 + data[index + 1] * 0.7152 + data[index + 2] * 0.0722;
        if (luminance > max) max = luminance;
      }
      const playing = mediaFresh() && !state.media.paused && !state.media.buffering;
      darkChecks = playing && max < 10 ? darkChecks + 1 : 0;
      const black = darkChecks >= BLACK_CHECKS_NEEDED;
      if (black !== state.blackScreen) {
        state.blackScreen = black;
        sendMedia();
        publish();
      }
    }, BLACK_CHECK_MS);
    state.probe = { video, timer };
  }

  function teardownBlackProbe() {
    if (!state.probe) return;
    clearInterval(state.probe.timer);
    state.probe.video.srcObject = null;
    state.probe = null;
    state.blackScreen = false;
  }

  /* ================================================================== */
  /* Links (Heimnetz-IP statt localhost)                                 */
  /* ================================================================== */

  async function computeLinks(serverUrl) {
    const url = new URL(serverUrl);
    const isLocal = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(url.hostname);
    const links = { base: url.origin, lanBases: [], isLocal, publicUrl: null };
    try {
      const response = await fetch(`${serverUrl}/api/info`, { cache: 'no-store' });
      const info = await response.json();
      const port = url.port ? `:${url.port}` : '';
      links.lanBases = (info.lanAddresses || []).map((entry) => `${url.protocol}//${entry.address}${port}`);
      links.publicUrl = info.publicUrl || null;
    } catch (error) {
      console.warn('[WatchParty] /api/info nicht erreichbar', error);
    }
    // Handys können "localhost" nicht öffnen -> beste Heimnetz-Adresse dieses PCs nehmen.
    if (isLocal && links.lanBases.length > 0) links.base = links.lanBases[0];
    state.links = links;
  }

  /* ================================================================== */
  /* WebRTC pro Handy                                                    */
  /* ================================================================== */

  function closePeer(entry) {
    clearTimeout(entry.retryTimer);
    entry.retryTimer = null;
    if (entry.pc) {
      try {
        entry.pc.close();
      } catch {
        /* bereits geschlossen */
      }
    }
    entry.pc = null;
    entry.videoSender = null;
    entry.audioSender = null;
    entry.pendingCandidates = [];
  }

  async function applyEncoding(entry) {
    const sender = entry.videoSender;
    if (!sender) return;
    const params = sender.getParameters();
    if (!params.encodings || params.encodings.length === 0) return;
    Object.assign(params.encodings[0], videoEncoding(entry));
    // Filme: lieber kurz unschärfer als ruckelig – bei Engpass Auflösung senken, nicht die Bildrate.
    params.degradationPreference = 'maintain-framerate';
    try {
      await sender.setParameters(params);
    } catch {
      delete params.degradationPreference;
      try {
        await sender.setParameters(params);
      } catch (error) {
        console.warn('[WatchParty] Encoder-Parameter nicht gesetzt', error);
      }
    }
  }

  async function updatePath(entry) {
    const pc = entry.pc;
    if (!pc) return;
    try {
      const report = await pc.getStats();
      let pairId = null;
      report.forEach((stat) => {
        if (stat.type === 'transport' && stat.selectedCandidatePairId) pairId = stat.selectedCandidatePairId;
      });
      const pair = pairId ? report.get(pairId) : null;
      const local = pair ? report.get(pair.localCandidateId) : null;
      const remote = pair ? report.get(pair.remoteCandidateId) : null;
      if (!local || !remote) return;
      entry.path = classifyPath(local, remote, pair);
      publish();
    } catch {
      /* Statistik optional */
    }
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

  async function connectViewer(info, { retry = false } = {}) {
    if (!state.stream || !state.socket) return;
    const existing = state.viewers.get(info.id);
    const entry = existing || {
      info,
      quality: info.quality || 'auto',
      retries: 0,
      pc: null,
      retryTimer: null,
      pendingCandidates: [],
      chain: Promise.resolve(),
    };
    entry.info = { ...entry.info, ...info };
    if (!retry) entry.retries = 0;
    closePeer(entry);
    state.viewers.set(info.id, entry);

    const sessionId = randomId(9);
    const pc = new RTCPeerConnection({ iceServers: state.iceServers, bundlePolicy: 'max-bundle' });
    entry.pc = pc;
    entry.sessionId = sessionId;
    entry.connection = 'connecting';
    entry.path = null;
    entry.chain = Promise.resolve();

    const [videoTrack] = state.stream.getVideoTracks();
    const [audioTrack] = state.stream.getAudioTracks();
    // Beide Tracks mit demselben Stream -> der Empfänger synchronisiert Bild & Ton.
    if (videoTrack) {
      const transceiver = pc.addTransceiver(videoTrack, {
        direction: 'sendonly',
        streams: [state.stream],
        sendEncodings: [videoEncoding(entry)],
      });
      preferCodecs(transceiver);
      entry.videoSender = transceiver.sender;
    }
    if (audioTrack) {
      const transceiver = pc.addTransceiver(audioTrack, {
        direction: 'sendonly',
        streams: [state.stream],
        sendEncodings: [{ maxBitrate: AUDIO_BITRATE, priority: 'high', networkPriority: 'high' }],
      });
      entry.audioSender = transceiver.sender;
    }

    pc.addEventListener('icecandidate', (event) => {
      if (entry.pc !== pc || !state.socket) return;
      state.socket.emit(
        'signal',
        { to: info.id, sessionId, candidate: event.candidate ? event.candidate.toJSON() : null },
        () => {},
      );
    });

    pc.addEventListener('connectionstatechange', () => {
      if (entry.pc !== pc) return;
      entry.connection = pc.connectionState;
      if (pc.connectionState === 'connected') {
        entry.retries = 0;
        applyEncoding(entry);
        setTimeout(() => updatePath(entry), 1500);
      }
      if (pc.connectionState === 'failed') scheduleRetry(entry);
      if (pc.connectionState === 'disconnected') {
        clearTimeout(entry.retryTimer);
        entry.retryTimer = setTimeout(() => {
          if (entry.pc === pc && pc.connectionState !== 'connected') scheduleRetry(entry, 0);
        }, 8000);
      }
      publish();
    });

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription({ type: 'offer', sdp: enableOpusStereo(offer.sdp) });
      if (entry.pc !== pc) return;
      const response = await emitAck('signal', {
        to: info.id,
        sessionId,
        description: { type: 'offer', sdp: pc.localDescription.sdp },
      });
      if (!response.ok && response.error === 'UNKNOWN_VIEWER') removeViewer(info.id);
    } catch (error) {
      console.warn('[WatchParty] Offer fehlgeschlagen', error);
      scheduleRetry(entry);
    }
    publish();
  }

  function scheduleRetry(entry, delay = 1500) {
    clearTimeout(entry.retryTimer);
    if (entry.retries >= MAX_RETRIES) {
      entry.connection = 'failed';
      publish();
      return;
    }
    entry.retries += 1;
    entry.retryTimer = setTimeout(() => {
      if (state.viewers.get(entry.info.id) === entry) connectViewer(entry.info, { retry: true });
    }, delay);
  }

  function removeViewer(viewerId) {
    const entry = state.viewers.get(viewerId);
    if (!entry) return;
    closePeer(entry);
    state.viewers.delete(viewerId);
    publish();
  }

  function onSignal({ from, sessionId, description, candidate }) {
    const entry = state.viewers.get(from);
    if (!entry || !entry.pc || entry.sessionId !== sessionId) return;
    const pc = entry.pc;
    entry.chain = entry.chain
      .then(async () => {
        if (entry.pc !== pc) return;
        if (description && description.type === 'answer') {
          if (pc.signalingState !== 'have-local-offer') return;
          await pc.setRemoteDescription({ type: 'answer', sdp: raiseStartBitrate(String(description.sdp || '')) });
          for (const queued of entry.pendingCandidates.splice(0)) {
            await pc.addIceCandidate(queued).catch(() => {});
          }
          await applyEncoding(entry);
          return;
        }
        if (candidate !== undefined) {
          if (!pc.remoteDescription) {
            entry.pendingCandidates.push(candidate || null);
            return;
          }
          await pc.addIceCandidate(candidate || null).catch(() => {});
        }
      })
      .catch((error) => console.warn('[WatchParty] Signal-Fehler', error));
  }

  /** Nach Neuverbindung zum Server: Peers mit der Zuschauerliste abgleichen. */
  function reconcileViewers(list) {
    const ids = new Set(list.map((viewer) => viewer.id));
    for (const id of [...state.viewers.keys()]) if (!ids.has(id)) removeViewer(id);
    for (const viewer of list) {
      const entry = state.viewers.get(viewer.id);
      const alive = entry && entry.pc && ['new', 'connecting', 'connected'].includes(entry.pc.connectionState);
      if (alive && entry.info.joinedAt === viewer.joinedAt) {
        entry.info = { ...entry.info, ...viewer };
        continue;
      }
      connectViewer(viewer);
    }
  }

  /* ================================================================== */
  /* Server-Verbindung                                                   */
  /* ================================================================== */

  function sendMedia() {
    if (!state.socket || !state.socket.connected || !state.code) return;
    const media = state.media;
    state.socket.emit(
      'host:media',
      {
        currentTime: media ? media.currentTime : 0,
        duration: media ? media.duration : null,
        paused: media ? media.paused : true,
        buffering: media ? media.buffering : false,
        title: media ? media.title : '',
        blackScreen: state.blackScreen,
        controllable: mediaFresh() && media.hasVideo !== false,
        // Fernbedienung (Film aussuchen) geht, sobald im Tab unser Content-Script läuft.
        navigable: remoteAllowed() && mediaFresh(),
      },
      () => {},
    );
  }

  function remoteAllowed() {
    return state.settings.allowControl && state.settings.allowRemote !== false;
  }

  function onControl(command) {
    if (!state.settings.allowControl) return;
    relayToTab({ type: 'wp-stream-control', command });
  }

  function onRemote(command) {
    if (!remoteAllowed()) return;
    relayToTab({ type: 'wp-stream-remote', command });
  }

  function onChat(message) {
    state.chat.push(message);
    if (state.chat.length > CHAT_KEEP) state.chat.splice(0, state.chat.length - CHAT_KEEP);
    publish();
    if (message && message.type === 'user') schedulePersist();
  }

  function createPayload() {
    return {
      name: state.settings.hostName,
      avatar: state.settings.avatar,
      allowControl: state.settings.allowControl,
      // Fester Link: gleicher Schlüssel -> gleicher Code; Chat vom letzten Mal mitgeben.
      hostKey: state.hostKey || undefined,
      history: state.hostKey ? chatToKeep() : undefined,
    };
  }

  function applyCreated(response) {
    state.code = response.code;
    state.hostKey = response.hostKey || state.hostKey;
    state.fixedLink = response.fixed === true;
    state.homeLink = response.home === true;
    state.iceServers = response.iceServers || [];
    state.maxViewers = response.maxViewers;
    if (Array.isArray(response.chat)) state.chat = response.chat.slice(-CHAT_KEEP);
    // Derselbe PC hat einen noch laufenden Stream übernommen: Handys neu anbinden.
    if (response.resumed) reconcileViewers(response.viewers || []);
  }

  function connect(serverUrl) {
    return new Promise((resolve, reject) => {
      const socket = io(`${serverUrl}/stream`, {
        transports: ['websocket'],
        reconnectionDelay: 1000,
        reconnectionDelayMax: 5000,
        timeout: 20000,
      });
      state.socket = socket;
      let created = false;
      const timer = setTimeout(() => {
        if (!created) reject(new Error(`Server nicht erreichbar (${serverUrl}).`));
      }, CONNECT_TIMEOUT_MS);

      const expired = () =>
        stop('expired').then(() => {
          state.status = 'ended';
          state.error = 'Der Stream ist abgelaufen – bitte neu starten.';
          publish();
        });

      socket.on('connect', () => {
        if (!created) {
          socket.emit('host:create', createPayload(), (response) => {
            if (!response || !response.ok) {
              clearTimeout(timer);
              reject(new Error((response && response.message) || 'Stream konnte nicht erstellt werden.'));
              return;
            }
            created = true;
            clearTimeout(timer);
            applyCreated(response);
            resolve();
          });
          return;
        }
        socket.emit('host:resume', { code: state.code, hostKey: state.hostKey }, (response) => {
          if (response && response.ok) {
            state.iceServers = response.iceServers || state.iceServers;
            state.status = 'live';
            state.error = null;
            if (Array.isArray(response.chat)) state.chat = response.chat.slice(-CHAT_KEEP);
            reconcileViewers(response.viewers || []);
            sendMedia();
            publish();
            return;
          }
          if (!state.fixedLink) {
            expired();
            return;
          }
          // Server wurde neu gestartet (z. B. Render): mit festem Link einfach neu anlegen.
          // Die Handys warten auf derselben Seite und steigen automatisch wieder ein.
          socket.emit('host:create', createPayload(), (created) => {
            if (!created || !created.ok) {
              expired();
              return;
            }
            applyCreated(created);
            if (!created.resumed) reconcileViewers([]);
            state.status = 'live';
            state.error = null;
            sendMedia();
            publish();
          });
        });
      });

      socket.on('disconnect', () => {
        if (state.status === 'live') {
          state.status = 'reconnecting';
          publish();
        }
      });
      socket.on('viewer-joined', ({ viewer }) => viewer && connectViewer(viewer));
      socket.on('viewer-left', ({ viewerId }) => removeViewer(viewerId));
      socket.on('viewer-updated', ({ viewer }) => {
        const entry = viewer && state.viewers.get(viewer.id);
        if (!entry) return;
        entry.info = { ...entry.info, ...viewer };
        publish();
      });
      socket.on('viewer-quality', ({ viewerId, quality }) => {
        const entry = state.viewers.get(viewerId);
        if (!entry) return;
        entry.quality = quality;
        applyEncoding(entry);
        publish();
      });
      socket.on('viewer-restart', ({ viewerId }) => {
        const entry = state.viewers.get(viewerId);
        if (entry) connectViewer(entry.info);
      });
      socket.on('viewers', ({ viewers }) => {
        for (const viewer of viewers || []) {
          const entry = state.viewers.get(viewer.id);
          if (entry) entry.info = { ...entry.info, ...viewer };
        }
        publish();
      });
      socket.on('signal', onSignal);
      socket.on('control', onControl);
      socket.on('remote', onRemote);
      socket.on('chat', onChat);
      socket.on('replaced', () => {
        stop('replaced').then(() => {
          state.status = 'ended';
          state.error = 'Der Stream wurde an anderer Stelle übernommen.';
          publish();
        });
      });
      socket.on('ended', () => {
        stop('ended').then(() => {
          state.status = 'ended';
          publish();
        });
      });
    });
  }

  /* ================================================================== */
  /* Start / Stopp / Einstellungen                                       */
  /* ================================================================== */

  function normalizeSettings(input = {}) {
    const next = { ...state.settings };
    if (typeof input.allowControl === 'boolean') next.allowControl = input.allowControl;
    if (typeof input.allowRemote === 'boolean') next.allowRemote = input.allowRemote;
    if (HOST_QUALITIES.includes(String(input.quality))) next.quality = String(input.quality);
    if (typeof input.localAudio === 'boolean') next.localAudio = input.localAudio;
    if (typeof input.hostName === 'string' && input.hostName.trim()) next.hostName = input.hostName.trim().slice(0, 24);
    if (typeof input.avatar === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(input.avatar)) next.avatar = input.avatar;
    if (input.linkBase === null || typeof input.linkBase === 'string') next.linkBase = input.linkBase;
    return next;
  }

  async function start({ streamId, mediaStream, tabId, serverUrl, settings, hostKey, history }) {
    if (state.status !== 'idle' && state.status !== 'ended' && state.status !== 'error') await stop('restart');
    state.status = 'starting';
    state.error = null;
    state.settings = normalizeSettings(settings);
    state.serverUrl = serverUrl;
    state.tabId = typeof tabId === 'number' ? tabId : null;
    state.hostKey = typeof hostKey === 'string' && /^[A-Za-z0-9_-]{32,64}$/.test(hostKey) ? hostKey : null;
    state.fixedLink = false;
    state.homeLink = false;
    state.chat = Array.isArray(history) ? history.filter((message) => message && message.type === 'user').slice(-CHAT_KEEP) : [];
    state.media = null;
    state.tabCapture = !mediaStream;
    state.autoCap = state.tabCapture && (navigator.hardwareConcurrency || 8) <= WEAK_PC_THREADS ? WEAK_PC_CAP : null;
    state.strikes = 0;
    publish();
    try {
      state.stream = mediaStream || (await captureTab(streamId));
      const [videoTrack] = state.stream.getVideoTracks();
      const [audioTrack] = state.stream.getAudioTracks();
      if (videoTrack) videoTrack.contentHint = 'motion';
      if (audioTrack) audioTrack.contentHint = 'music';
      for (const track of state.stream.getTracks()) {
        track.addEventListener('ended', () => {
          if (state.stream && state.stream.getTracks().includes(track)) {
            stop('capture-ended').then(() => {
              state.status = 'ended';
              state.error = 'Die Aufnahme wurde beendet (Tab geschlossen oder Freigabe gestoppt).';
              publish();
            });
          }
        });
      }
      readCaptureSize();
      setupLocalAudio();
      setupBlackProbe();
      await computeLinks(serverUrl);
      await connect(serverUrl);
      state.status = 'live';
      state.startedAt = Date.now();

      state.timers.push(
        setInterval(() => {
          if (readCaptureSize()) {
            for (const entry of state.viewers.values()) applyEncoding(entry);
            publish();
          }
        }, 2000),
        setInterval(() => {
          sendMedia();
          if (!mediaFresh()) publish();
        }, 2000),
        setInterval(() => {
          watchdog();
        }, WATCHDOG_MS),
      );
      if (!state.links.isLocal) {
        state.timers.push(
          setInterval(() => {
            fetch(`${state.serverUrl}/health`, { cache: 'no-store' }).catch(() => {});
          }, KEEP_AWAKE_MS),
        );
      }
      await relayToTab({ type: 'wp-stream-status', active: true });
      sendMedia();
      publish();
      persistNow();
      return publicState();
    } catch (error) {
      await stop('error');
      state.status = 'error';
      state.error =
        error && error.name === 'NotAllowedError'
          ? 'Aufnahme nicht erlaubt. Bitte im Popup auf dem gewünschten Tab erneut starten.'
          : (error && error.message) || String(error);
      publish();
      throw new Error(state.error);
    }
  }

  async function stop(reason = 'host') {
    if (state.persistTimer) persistNow();
    for (const timer of state.timers.splice(0)) clearInterval(timer);
    for (const entry of state.viewers.values()) closePeer(entry);
    state.viewers.clear();
    const socket = state.socket;
    if (socket) {
      // Stream auf dem Server sofort beenden (außer er ist dort schon weg/übernommen).
      const serverStillHasIt = !['replaced', 'ended', 'expired'].includes(reason);
      if (serverStillHasIt && state.code && socket.connected) await emitAck('host:end', {}, 3000);
      socket.removeAllListeners();
      socket.disconnect();
    }
    state.socket = null;
    teardownBlackProbe();
    teardownLocalAudio();
    if (state.stream) for (const track of state.stream.getTracks()) track.stop();
    state.stream = null;
    if (typeof state.tabId === 'number') await relayToTab({ type: 'wp-stream-status', active: false });
    state.code = null;
    state.hostKey = null;
    state.fixedLink = false;
    state.homeLink = false;
    state.startedAt = null;
    state.status = 'idle';
    publish();
  }

  async function updateSettings(input) {
    const previous = state.settings;
    state.settings = normalizeSettings(input);
    if (previous.localAudio !== state.settings.localAudio) setupLocalAudio();
    if (previous.quality !== state.settings.quality) {
      // Bewusste Wahl im Popup gilt – der Wächter prüft danach neu.
      state.autoCap = null;
      state.strikes = 0;
      await applyCaptureSize();
    }
    if (previous.allowControl !== state.settings.allowControl) {
      await emitAck('host:settings', { allowControl: state.settings.allowControl });
      sendMedia();
    } else if (previous.allowRemote !== state.settings.allowRemote) {
      sendMedia();
    }
    publish();
    return publicState();
  }

  async function sendChat(text) {
    const response = await emitAck('chat', { text: String(text || '').slice(0, 300) });
    return response;
  }

  async function kick(viewerId) {
    return emitAck('host:kick', { viewerId });
  }

  /* ================================================================== */
  /* Nachrichten                                                         */
  /* ================================================================== */

  function respond(promise, sendResponse) {
    promise
      .then((result) => sendResponse({ ok: true, ...(result && result.status ? { state: result } : { result }) }))
      .catch((error) => sendResponse({ ok: false, message: error.message || String(error), state: publicState() }));
    return true;
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || message.target !== 'offscreen' || sender.id !== chrome.runtime.id) return false;
    const fromTab = sender.tab && typeof sender.tab.id === 'number';
    if (fromTab) {
      // Content-Script des aufgenommenen Tabs
      if (message.type === 'stream-hello') {
        sendResponse({ active: state.status !== 'idle' && state.code !== null && sender.tab.id === state.tabId });
        return false;
      }
      if (message.type === 'stream-media' && sender.tab.id === state.tabId && message.media) {
        const media = message.media;
        state.media = {
          currentTime: Number(media.currentTime) || 0,
          duration: Number.isFinite(media.duration) ? media.duration : null,
          paused: media.paused !== false,
          buffering: media.buffering === true,
          title: typeof media.title === 'string' ? media.title.slice(0, 120) : '',
          hasVideo: media.hasVideo !== false,
        };
        state.mediaAt = Date.now();
        sendMedia();
        sendResponse({ ok: true });
        return false;
      }
      return false;
    }
    switch (message.type) {
      case 'stream-start':
        return respond(start(message), sendResponse);
      case 'stream-stop':
        return respond(stop('host').then(() => publicState()), sendResponse);
      case 'stream-get-state':
        sendResponse({ ok: true, state: publicState() });
        return false;
      case 'stream-settings':
        return respond(updateSettings(message.settings || {}), sendResponse);
      case 'stream-chat':
        return respond(sendChat(message.text), sendResponse);
      case 'stream-kick':
        return respond(kick(message.viewerId), sendResponse);
      default:
        return false;
    }
  });

  // Für E2E-Tests (die Seite kann auch als normaler Tab geöffnet werden):
  // Start mit einem beliebigen MediaStream statt tabCapture.
  window.__wpStreamHost = {
    start: (options) => start(options),
    stop: () => stop('host'),
    state: () => publicState(),
    updateSettings: (settings) => updateSettings(settings),
    // Diagnose: was der Encoder pro Handy gerade macht (Hardware/Software, Begrenzung durch CPU/Netz).
    encoderStats: async () => {
      const result = [];
      for (const entry of state.viewers.values()) {
        if (!entry.pc) continue;
        const report = await entry.pc.getStats(entry.videoSender ? entry.videoSender.track : null);
        let sourceFps = null;
        report.forEach((stat) => {
          if (stat.type === 'media-source' && stat.kind === 'video') sourceFps = stat.framesPerSecond ?? null;
        });
        report.forEach((stat) => {
          if (stat.type !== 'outbound-rtp' || stat.kind !== 'video') return;
          result.push({
            sourceFps,
            autoCap: state.autoCap,
            viewer: entry.info.name,
            encoder: stat.encoderImplementation || null,
            hardware: stat.powerEfficientEncoder ?? null,
            limitedBy: stat.qualityLimitationReason || 'none',
            width: stat.frameWidth || 0,
            height: stat.frameHeight || 0,
            fps: stat.framesPerSecond || 0,
            targetBitrate: stat.targetBitrate || 0,
          });
        });
      }
      return result;
    },
  };
})();
