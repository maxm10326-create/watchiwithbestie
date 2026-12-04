/**
 * Watch Party – Content Script (Netflix, Prime Video, YouTube & HBO Max)
 *
 *  1. Video-Erkennung per MutationObserver (+ SPA-URL-Überwachung)
 *  2. Sync-Engine: Play/Pause/Seek, Echo-Schutz (isRemoteAction), Drift-Korrektur
 *     über Host-Heartbeats, Buffering-Koordination, Folgen-/Videowechsel
 *  3. Netflix-Player-Bridge (page-script.js in der MAIN World) für sauberes Seeking
 *  4. Shadow-DOM-UI: Glassmorphism-Sidebar, Chat, Emoji-Picker, Floating Reactions
 *  5. Web-Audio-Benachrichtigungston (Oszillator, stummschaltbar)
 *
 * Die Socket-Verbindung liegt im Service Worker (background.js); hier läuft
 * die Kommunikation ausschließlich über einen chrome.runtime-Port.
 */
(() => {
  'use strict';

  /* ================================================================== */
  /* Instanz-Verwaltung (Re-Injection / Extension-Reload)                */
  /* ================================================================== */

  const previousInstance = window.__watchPartyInstance;
  if (previousInstance && typeof previousInstance.destroy === 'function') {
    try {
      previousInstance.destroy();
    } catch {
      /* alte Instanz war bereits verwaist */
    }
  }

  const PLATFORM = detectPlatform();
  if (!PLATFORM) return;

  const CONFIG = Object.freeze({
    DRIFT_THRESHOLD: 1.5, // Sekunden – ab hier korrigiert ein Gast seine Zeit
    HEARTBEAT_INTERVAL: 5000, // Host sendet alle 5 s seinen Takt
    REMOTE_ACTION_WINDOW: 1200, // Echo-Schutz-Fenster nach Remote-Befehlen
    LOCAL_EVENT_DEBOUNCE: 350, // Bündelt Netflix' Event-Kaskaden beim Seeken
    SEEK_REPORT_THRESHOLD: 1.0, // lokale Sprünge kleiner als das werden ignoriert
    SEEK_VERIFY_TIMEOUT: 2500,
    SEEK_LEAD: 0.3, // Vorlauf beim Seeken während Wiedergabe (Seek-Latenz)
    CORRECTION_COOLDOWN: 3500,
    INITIAL_SETTLE: 1500,
    BUFFER_REPORT_DELAY: 900,
    PORT_PING_INTERVAL: 20000,
    TYPING_IDLE: 2500,
    TYPING_EXPIRE: 6000,
    MAX_RENDERED_MESSAGES: 200,
    // Netflix: Direktes `video.currentTime = x` wird von Netflix häufig
    // überschrieben bzw. löst Fehler M7375 aus. Daher zuerst die interne
    // Player-API, HTML5 als Fallback. Alternativ: 'html5-first'.
    NETFLIX_SEEK_STRATEGY: 'api-first',
  });

  const REACTIONS = ['❤️', '😂', '😮', '😱', '🔥', '👏'];
  const EMOJI_CATEGORIES = [
    {
      id: 'smileys',
      label: 'Smileys',
      icon: '😀',
      emojis: '😀 😃 😄 😁 😆 😅 🤣 😂 🙂 😉 😊 😇 🥰 😍 🤩 😘 😋 😜 🤪 😎 🤓 🧐 🤔 🤨 😐 😑 😶 🙄 😏 😬 😮 😯 😲 😳 🥺 😢 😭 😱 😨 😤 😡 🤯 😴 🤤 🤢 🤮 🥳 🥶 🥵 😈 💀 👻 🤡'.split(' '),
    },
    {
      id: 'gestures',
      label: 'Gesten',
      icon: '👍',
      emojis: '👍 👎 👏 🙌 👐 🤲 🙏 🤝 ✌️ 🤞 🤟 🤘 👌 🤌 👈 👉 👆 👇 ☝️ ✋ 👋 🤙 💪 🫶 🫡 🤷 🤦 🙈 🙉 🙊'.split(' '),
    },
    {
      id: 'hearts',
      label: 'Herzen',
      icon: '❤️',
      emojis: '❤️ 🧡 💛 💚 💙 💜 🖤 🤍 🤎 💔 ❣️ 💕 💞 💓 💗 💖 💘 💝 💯 ✨ 💫 ⭐ 🌟 🔥 💥'.split(' '),
    },
    {
      id: 'movie',
      label: 'Film & Snacks',
      icon: '🍿',
      emojis: '🍿 🎬 🎥 📺 🎞️ 🎟️ 🎭 🎮 🎧 🎵 🎶 🎉 🎊 🥂 🍻 🍕 🍔 🌭 🍟 🌮 🍩 🍪 🍫 🍦 🧃 ☕ 🥤 🍷 🛋️ 🌙'.split(' '),
    },
    {
      id: 'nature',
      label: 'Tiere & Natur',
      icon: '🐶',
      emojis: '🐶 🐱 🐭 🐹 🐰 🦊 🐻 🐼 🐨 🐯 🦁 🐮 🐷 🐸 🐵 🐔 🐧 🦄 🐝 🦋 🌈 ☀️ 🌧️ ⛄ 🌊 🌸 🌹 🌻 🍀 🌵'.split(' '),
    },
  ];
  const SUPPORTED_HOSTS = ['netflix.com', 'primevideo.com', 'amazon.de', 'youtube.com', 'hbomax.com', 'max.com'];
  const PLATFORM_NAMES = { netflix: 'Netflix', prime: 'Prime Video', youtube: 'YouTube', hbomax: 'HBO Max' };

  /* ================================================================== */
  /* Lebenszyklus                                                        */
  /* ================================================================== */

  const disposers = [];
  let destroyed = false;

  function listen(target, type, handler, options) {
    target.addEventListener(type, handler, options);
    disposers.push(() => target.removeEventListener(type, handler, options));
  }

  function every(fn, ms) {
    const id = setInterval(() => {
      if (!destroyed) fn();
    }, ms);
    disposers.push(() => clearInterval(id));
    return id;
  }

  const instance = { destroy };
  window.__watchPartyInstance = instance;

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    for (const dispose of disposers.splice(0)) {
      try {
        dispose();
      } catch {
        /* ignorieren */
      }
    }
    detachVideo();
    clearTimeout(remoteActionTimer);
    clearTimeout(localReportTimer);
    clearTimeout(bufferReportTimer);
    clearTimeout(settleTimer);
    clearTimeout(portRetryTimer);
    cancelFollowCountdown();
    if (port) {
      try {
        port.disconnect();
      } catch {
        /* ignorieren */
      }
    }
    port = null;
    if (ui) ui.destroy();
    if (window.__watchPartyInstance === instance) window.__watchPartyInstance = null;
  }

  function isExtensionAlive() {
    try {
      return Boolean(chrome.runtime && chrome.runtime.id);
    } catch {
      return false;
    }
  }

  /* ================================================================== */
  /* Hilfsfunktionen                                                     */
  /* ================================================================== */

  function detectPlatform() {
    const host = location.hostname.toLowerCase();
    const matches = (domain) => host === domain || host.endsWith(`.${domain}`);
    if (matches('netflix.com')) return 'netflix';
    if (matches('primevideo.com') || matches('amazon.de')) return 'prime';
    if (matches('youtube.com')) return 'youtube';
    if (matches('hbomax.com') || matches('max.com')) return 'hbomax';
    return null;
  }

  /** YouTube: Video-ID aus /watch?v=…, /shorts/…, /live/… */
  function youtubeId(url) {
    const fromQuery = url.pathname === '/watch' ? url.searchParams.get('v') : null;
    const match = url.pathname.match(/^\/(?:shorts|live|embed)\/([A-Za-z0-9_-]{6,})/);
    const id = fromQuery || (match && match[1]);
    return id && /^[A-Za-z0-9_-]{6,}$/.test(id) ? id : null;
  }

  function isAllowedVideoUrl(value) {
    try {
      const url = new URL(value);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
      const host = url.hostname.toLowerCase();
      return SUPPORTED_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`));
    } catch {
      return false;
    }
  }

  /** Stabile Identität eines Titels aus einer URL (Netflix-ID bzw. Prime-ASIN). */
  function videoKeyFromUrl(value) {
    let url;
    try {
      url = new URL(value, location.href);
    } catch {
      return null;
    }
    const host = url.hostname.toLowerCase();
    if (host === 'netflix.com' || host.endsWith('.netflix.com')) {
      const match = url.pathname.match(/\/watch\/(\d+)/);
      return match ? `netflix:${match[1]}` : null;
    }
    if (/(^|\.)(primevideo\.com|amazon\.de)$/.test(host)) {
      const match = url.pathname.match(/\/(?:detail|dp)\/([A-Za-z0-9]{8,})/);
      if (match) return `prime:${match[1].toUpperCase()}`;
      const gti = url.searchParams.get('gti');
      if (gti) return `prime:${gti}`;
      return `prime:${url.pathname.replace(/\/ref=.*$/, '').replace(/\/+$/, '')}`;
    }
    if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
      const id = youtubeId(url);
      return id ? `youtube:${id}` : null;
    }
    if (/(^|\.)(hbomax\.com|max\.com)$/.test(host)) {
      // play.hbomax.com/video/watch/<Titel>/<Folge> – die letzte ID ist das laufende Video.
      const match = url.pathname.match(/\/video\/watch\/([^/]+)(?:\/([^/]+))?/);
      if (match) return `hbomax:${match[2] || match[1]}`;
      return `hbomax:${url.pathname.replace(/\/+$/, '')}`;
    }
    return null;
  }

  function currentVideoUrl() {
    if (PLATFORM === 'netflix') {
      const match = location.pathname.match(/\/watch\/(\d+)/);
      return match ? `${location.origin}/watch/${match[1]}` : null;
    }
    if (PLATFORM === 'youtube') {
      // Ohne t=… – die Position kommt aus dem Sync, nicht aus der URL.
      const id = youtubeId(new URL(location.href));
      return id ? `https://www.youtube.com/watch?v=${id}` : null;
    }
    const url = new URL(location.href);
    url.hash = '';
    return url.toString();
  }

  const round3 = (value) => Math.round(value * 1000) / 1000;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function formatClock(timestamp) {
    return new Date(timestamp).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
  }

  function formatMedia(seconds) {
    const total = Math.max(0, Math.floor(seconds || 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
  }

  function nickColor(seed) {
    let hash = 0;
    for (const char of String(seed || '')) hash = (hash * 31 + char.codePointAt(0)) >>> 0;
    return `hsl(${hash % 360} 70% 76%)`;
  }

  const loadedAvatars = new Set();

  /**
   * Rundes Profilbild von picsum.photos (fester Seed = clientId, also überall
   * dasselbe Bild). Darunter liegt die farbige Initiale – blockiert die Seite
   * externe Bilder (CSP), bleibt einfach diese sichtbar.
   */
  function avatarNode(clientId, nickname) {
    const seed = String(clientId || 'watchparty').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || 'watchparty';
    const node = el('span', 'wp-avatar', (nickname || '?').slice(0, 1).toUpperCase());
    node.style.background = nickColor(clientId);
    const img = document.createElement('img');
    img.alt = '';
    img.decoding = 'async';
    img.referrerPolicy = 'no-referrer';
    if (loadedAvatars.has(seed)) node.classList.add('wp-avatar-img');
    img.addEventListener(
      'load',
      () => {
        loadedAvatars.add(seed);
        node.classList.add('wp-avatar-img');
      },
      { once: true },
    );
    img.addEventListener('error', () => img.remove(), { once: true });
    img.src = `https://picsum.photos/seed/${encodeURIComponent(seed)}/64/64`;
    node.append(img);
    return node;
  }

  function describeAction(nickname, action, time, self = false) {
    const at = formatMedia(time);
    if (self) {
      if (action === 'play') return `▶ Du hast die Wiedergabe gestartet · ${at}`;
      if (action === 'pause') return `⏸ Du hast pausiert · ${at}`;
      return `⏩ Du bist zu ${at} gesprungen`;
    }
    if (action === 'play') return `▶ ${nickname} hat die Wiedergabe gestartet · ${at}`;
    if (action === 'pause') return `⏸ ${nickname} hat pausiert · ${at}`;
    return `⏩ ${nickname} ist zu ${at} gesprungen`;
  }

  /* ================================================================== */
  /* Tastatur-Isolation (läuft ab document_start)                        */
  /* ================================================================== */
  // Netflix/Prime fangen Tasten global ab (Leertaste = Pause, F = Vollbild …).
  // Wir registrieren uns VOR den Seiten-Scripts in der Capture-Phase am
  // window und stoppen Tastatur-Events, die aus unserer UI kommen. Die
  // Texteingabe selbst (Default-Action) bleibt davon unberührt.

  let ui = null;

  function isEventFromUi(event) {
    return Boolean(ui && ui.host && event.composedPath().includes(ui.host));
  }

  for (const type of ['keydown', 'keyup', 'keypress']) {
    listen(
      window,
      type,
      (event) => {
        if (!isEventFromUi(event)) return;
        event.stopImmediatePropagation();
        if (type === 'keydown') ui.handleKeydown(event);
      },
      true,
    );
  }

  /* ================================================================== */
  /* Kommunikation mit dem Service Worker                                */
  /* ================================================================== */

  let port = null;
  let portRetry = 0;
  let portRetryTimer = null;
  let requestCounter = 0;
  const pendingRequests = new Map();

  function connectPort() {
    if (destroyed) return;
    if (!isExtensionAlive()) {
      destroy();
      return;
    }
    try {
      port = chrome.runtime.connect({ name: 'watchparty-content' });
    } catch {
      destroy();
      return;
    }
    port.onMessage.addListener((message) => {
      portRetry = 0;
      handleBackgroundMessage(message);
    });
    port.onDisconnect.addListener(() => {
      port = null;
      for (const resolve of pendingRequests.values()) resolve({ ok: false, error: 'DISCONNECTED' });
      pendingRequests.clear();
      if (destroyed) return;
      if (!isExtensionAlive()) {
        // Extension wurde neu geladen/deaktiviert -> sauber abbauen.
        destroy();
        return;
      }
      // Service Worker wurde beendet -> Port neu aufbauen (weckt ihn wieder auf).
      const delay = Math.min(10000, 500 * 2 ** portRetry);
      portRetry += 1;
      clearTimeout(portRetryTimer);
      portRetryTimer = setTimeout(connectPort, delay);
    });
    post({ type: 'get-state' });
  }

  function post(message) {
    if (!port) return false;
    try {
      port.postMessage(message);
      return true;
    } catch {
      return false;
    }
  }

  function request(type, payload = {}, timeoutMs = 10000) {
    return new Promise((resolve) => {
      requestCounter += 1;
      const requestId = `${Date.now().toString(36)}-${requestCounter}`;
      const timer = setTimeout(() => {
        pendingRequests.delete(requestId);
        resolve({ ok: false, error: 'TIMEOUT' });
      }, timeoutMs);
      pendingRequests.set(requestId, (response) => {
        clearTimeout(timer);
        resolve(response || { ok: false });
      });
      if (!post({ type, payload, requestId })) {
        clearTimeout(timer);
        pendingRequests.delete(requestId);
        resolve({ ok: false, error: 'NO_CONNECTION' });
      }
    });
  }

  function handleBackgroundMessage(message) {
    if (!message || typeof message.type !== 'string' || destroyed) return;
    switch (message.type) {
      case 'response': {
        const resolve = pendingRequests.get(message.requestId);
        if (resolve) {
          pendingRequests.delete(message.requestId);
          resolve(message);
        }
        break;
      }
      case 'state':
        handleState(message.state);
        break;
      case 'sync-event':
        onRemoteSync(message);
        break;
      case 'heartbeat':
        onHeartbeat(message);
        break;
      case 'buffer-update':
        onBufferUpdate(message);
        break;
      case 'video-changed':
        onRemoteVideoChanged(message);
        break;
      case 'chat-message':
        onChatMessage(message.message);
        break;
      case 'reaction':
        onReaction(message.reaction);
        break;
      case 'typing':
        onTyping(message);
        break;
      case 'users':
        onUsers(message);
        break;
      case 'room-closed':
        getUi().showBanner('room-closed', {
          icon: '🚪',
          text: message.message || 'Die Party wurde beendet.',
          tone: 'warn',
          dismissible: true,
          timeout: 10000,
        });
        break;
      default:
        break;
    }
  }

  /* ================================================================== */
  /* Zustand                                                             */
  /* ================================================================== */

  let appState = null; // Snapshot aus dem Service Worker
  let roomVideo = null; // aktueller Video-State des Raums (lastUpdatedLocal = lokale Uhr)
  let video = null;
  let videoCleanup = null;
  let syncReady = false;
  let syncToken = 0;
  let settleTimer = null;
  let pendingInitialSync = false;
  let lastSeenVideoKey = null;
  let lastHref = location.href;
  let scanMisses = 0;

  // Echo-Schutz
  let isRemoteAction = false;
  let remoteActionTimer = null;
  let lastRemoteSeek = { target: null, at: 0 };
  let lastRemoteSyncAt = 0;
  let lastLocalSyncAt = 0;
  let lastCorrectionAt = 0;

  // Lokale Events bündeln
  let pendingLocalKinds = new Set();
  let localReportTimer = null;

  // Buffering
  let localBuffering = false;
  let bufferReportTimer = null;
  let othersBuffering = [];

  // Apply-Serialisierung
  let applying = false;
  let applyQueued = null;

  // Folgen-Countdown
  let followTimer = null;

  // Chat
  const renderedMessageIds = new Set();
  let typingActive = false;
  let typingTimer = null;
  let lastClaimRequestAt = 0;

  const selfId = () => (appState && appState.self ? appState.self.clientId : null);
  const partyActive = () => Boolean(appState && appState.room && appState.room.isPartyTab);

  function getUi() {
    if (!ui) ui = createUi(uiHandlers);
    return ui;
  }

  function updateRoomVideo(next) {
    if (!next) return;
    roomVideo = { ...next };
    if (appState && appState.room) appState.room.video = roomVideo;
  }

  /** Erwartete Position des Raums jetzt (lokale Uhr, bereits clock-synchronisiert). */
  function expectedRoomTime(state = roomVideo) {
    if (!state) return 0;
    if (!state.isPlaying || state.holdForBuffering) return state.currentTime;
    const elapsed = Math.max(0, Date.now() - state.lastUpdatedLocal) / 1000;
    return state.currentTime + elapsed * (state.playbackRate || 1);
  }

  function isOnRoomVideo() {
    if (!roomVideo || !roomVideo.videoUrl) return true;
    return videoKeyFromUrl(roomVideo.videoUrl) === videoKeyFromUrl(location.href);
  }

  /* ================================================================== */
  /* Echo-Schutz                                                         */
  /* ================================================================== */

  /**
   * Striktes Flag: Solange true, werden ALLE lokalen Video-Events ignoriert.
   * Jeder neue Remote-Befehl verlängert das Fenster (Timeout-Reset).
   */
  function beginRemoteAction(ms = CONFIG.REMOTE_ACTION_WINDOW) {
    isRemoteAction = true;
    clearTimeout(remoteActionTimer);
    remoteActionTimer = setTimeout(() => {
      isRemoteAction = false;
      remoteActionTimer = null;
    }, ms);
  }

  /* ================================================================== */
  /* Netflix-Player-Bridge                                               */
  /* ================================================================== */

  const netflixBridge = (() => {
    const pending = new Map();
    let injectPromise = null;
    let counter = 0;

    listen(window, 'message', (event) => {
      if (event.source !== window) return;
      const data = event.data;
      if (!data || data.source !== 'watchparty-page' || typeof data.id !== 'string') return;
      const resolve = pending.get(data.id);
      if (resolve) {
        pending.delete(data.id);
        resolve(data);
      }
    });

    function injectViaScriptTag() {
      return new Promise((resolve) => {
        try {
          const script = document.createElement('script');
          script.src = chrome.runtime.getURL('page-script.js');
          script.onload = () => {
            script.remove();
            resolve(true);
          };
          script.onerror = () => {
            script.remove();
            resolve(false);
          };
          (document.head || document.documentElement).appendChild(script);
        } catch {
          resolve(false);
        }
      });
    }

    function ensureInjected() {
      if (PLATFORM !== 'netflix') return Promise.resolve(false);
      if (!injectPromise) {
        injectPromise = request('inject-page-script', {}, 4000)
          .then((response) => (response.ok ? true : injectViaScriptTag()))
          .then((ok) => {
            if (!ok) injectPromise = null;
            return ok;
          });
      }
      return injectPromise;
    }

    async function call(command, args = {}, timeoutMs = 1500) {
      if (!(await ensureInjected())) return { ok: false, error: 'NOT_INJECTED' };
      return new Promise((resolve) => {
        counter += 1;
        const id = `wp-${Date.now().toString(36)}-${counter}`;
        const timer = setTimeout(() => {
          pending.delete(id);
          resolve({ ok: false, error: 'TIMEOUT' });
        }, timeoutMs);
        pending.set(id, (data) => {
          clearTimeout(timer);
          resolve(data);
        });
        window.postMessage({ source: 'watchparty-content', id, command, args }, location.origin);
      });
    }

    return { ensureInjected, call };
  })();

  /* ================================================================== */
  /* Player-Steuerung                                                    */
  /* ================================================================== */

  async function html5Seek(target) {
    try {
      video.currentTime = target;
      return true;
    } catch {
      return false;
    }
  }

  async function netflixApiSeek(target) {
    const response = await netflixBridge.call('seek', { ms: Math.round(target * 1000) });
    return Boolean(response && response.ok);
  }

  function verifySeek(target) {
    return new Promise((resolve) => {
      const started = Date.now();
      const check = () => {
        if (!video) {
          resolve(false);
          return;
        }
        const diff = video.currentTime - target;
        if (diff > -0.75 && diff < 2.5) {
          resolve(true);
          return;
        }
        if (Date.now() - started > CONFIG.SEEK_VERIFY_TIMEOUT) {
          resolve(false);
          return;
        }
        setTimeout(check, 100);
      };
      setTimeout(check, 120);
    });
  }

  async function seekTo(seconds) {
    if (!video) return false;
    let target = Math.max(0, seconds);
    const duration = video.duration;
    if (Number.isFinite(duration) && duration > 2) target = Math.min(target, duration - 1);

    beginRemoteAction(CONFIG.REMOTE_ACTION_WINDOW + CONFIG.SEEK_VERIFY_TIMEOUT);
    lastRemoteSeek = { target, at: Date.now() };

    let strategies = [html5Seek];
    if (PLATFORM === 'netflix') {
      strategies =
        CONFIG.NETFLIX_SEEK_STRATEGY === 'api-first' ? [netflixApiSeek, html5Seek] : [html5Seek, netflixApiSeek];
    }

    for (const strategy of strategies) {
      if (!video) return false;
      const issued = await strategy(target);
      if (issued && (await verifySeek(target))) {
        beginRemoteAction();
        return true;
      }
    }
    beginRemoteAction();
    console.warn('[WatchParty] Seek auf', target, 's hat nicht gegriffen.');
    return false;
  }

  async function playVideo() {
    if (!video) return false;
    beginRemoteAction();
    try {
      await video.play();
      getUi().hideBanner('autoplay');
      return true;
    } catch (error) {
      if (PLATFORM === 'netflix') {
        beginRemoteAction();
        await netflixBridge.call('play');
        await sleep(300);
        if (video && !video.paused) {
          getUi().hideBanner('autoplay');
          return true;
        }
      }
      if (error && error.name === 'NotAllowedError') showAutoplayBanner();
      return false;
    }
  }

  async function pauseVideo() {
    if (!video) return;
    beginRemoteAction();
    try {
      video.pause();
    } catch {
      /* ignorieren */
    }
    if (PLATFORM === 'netflix') {
      await sleep(250);
      if (video && !video.paused) {
        beginRemoteAction();
        await netflixBridge.call('pause');
      }
    }
  }

  function showAutoplayBanner() {
    getUi().showBanner('autoplay', {
      icon: '🔇',
      text: 'Chrome hat die automatische Wiedergabe blockiert.',
      tone: 'warn',
      actions: [
        {
          label: 'Weiterschauen',
          primary: true,
          onClick: () => {
            getUi().hideBanner('autoplay');
            applyRoomState({});
          },
        },
      ],
    });
  }

  /* ================================================================== */
  /* Sync-Engine                                                         */
  /* ================================================================== */

  async function applyRoomState(options = {}) {
    if (applying) {
      applyQueued = {
        ...(applyQueued || {}),
        ...options,
        forceSeek: Boolean(options.forceSeek || (applyQueued && applyQueued.forceSeek)),
      };
      return;
    }
    applying = true;
    try {
      await applyRoomStateNow(options);
    } catch (error) {
      console.warn('[WatchParty] Sync fehlgeschlagen', error);
    } finally {
      applying = false;
      if (applyQueued) {
        const queued = applyQueued;
        applyQueued = null;
        applyRoomState(queued);
      }
    }
  }

  async function applyRoomStateNow({ forceSeek = false } = {}) {
    if (!video || !roomVideo || !partyActive() || !isOnRoomVideo()) return;
    const shouldPlay = roomVideo.isPlaying && !roomVideo.holdForBuffering;
    let target = expectedRoomTime();
    const diff = Math.abs(video.currentTime - target);

    beginRemoteAction();
    if (diff > (forceSeek ? 0.75 : CONFIG.DRIFT_THRESHOLD)) {
      if (shouldPlay) target += CONFIG.SEEK_LEAD;
      await seekTo(target);
    }
    if (!video) return;
    if (shouldPlay && video.paused) await playVideo();
    else if (!shouldPlay && !video.paused) await pauseVideo();
    lastCorrectionAt = Date.now();
    updateSyncInfo();
  }

  function onLocalEvent(kind) {
    if (isRemoteAction || !partyActive() || !syncReady) return;
    if (kind === 'seek' && lastRemoteSeek.target !== null && Date.now() - lastRemoteSeek.at < 4000) {
      if (video && Math.abs(video.currentTime - lastRemoteSeek.target) < 1.5) return;
    }
    pendingLocalKinds.add(kind);
    clearTimeout(localReportTimer);
    localReportTimer = setTimeout(flushLocalEvents, CONFIG.LOCAL_EVENT_DEBOUNCE);
  }

  /**
   * Vergleicht den lokalen Zustand NACH dem Debounce mit dem Raum-Zustand.
   * Nur echte Abweichungen werden gesendet – zweite Echo-Schutz-Ebene.
   */
  function flushLocalEvents() {
    const kinds = pendingLocalKinds;
    pendingLocalKinds = new Set();
    if (!video || !roomVideo || !partyActive() || !syncReady || isRemoteAction || !isOnRoomVideo()) return;

    const hold = roomVideo.holdForBuffering;
    const localPlaying = !video.paused;

    if (hold && localPlaying && roomVideo.isPlaying) {
      // Jemand lädt noch – nicht vorlaufen.
      beginRemoteAction();
      video.pause();
      getUi().pulseBanner('buffering');
      return;
    }

    const intentPlaying = hold ? (kinds.has('pause') ? false : roomVideo.isPlaying) : localPlaying;
    const drift = Math.abs(video.currentTime - expectedRoomTime());

    if (kinds.has('seek') && drift > CONFIG.SEEK_REPORT_THRESHOLD) {
      sendSync('seek', { isPlaying: intentPlaying });
      return;
    }
    if (intentPlaying !== roomVideo.isPlaying) sendSync(intentPlaying ? 'play' : 'pause');
  }

  function sendSync(action, extra = {}) {
    if (!video || !roomVideo) return;
    const now = Date.now();
    const payload = {
      action,
      currentTime: round3(video.currentTime),
      playbackRate: video.playbackRate || 1,
      timestamp: now,
      ...extra,
    };
    let isPlaying = roomVideo.isPlaying;
    if (action === 'play') isPlaying = true;
    else if (action === 'pause') isPlaying = false;
    else if (typeof extra.isPlaying === 'boolean') isPlaying = extra.isPlaying;

    updateRoomVideo({
      ...roomVideo,
      currentTime: payload.currentTime,
      lastUpdatedLocal: now,
      isPlaying,
      holdForBuffering: action !== 'seek' && othersBuffering.length === 0 ? false : roomVideo.holdForBuffering,
    });
    lastLocalSyncAt = now;
    getUi().addSystem(describeAction('', action, payload.currentTime, true), 'sync');

    request('sync-event', payload).then((response) => {
      if (response.ok && response.video) updateRoomVideo(response.video);
      else if (response.error === 'OFFLINE' && response.queued) {
        getUi().addSystem('Offline – deine Aktion wird nach dem Reconnect übertragen.', 'warn');
      }
    });
  }

  function onRemoteSync({ action, video: nextVideo, from }) {
    updateRoomVideo(nextVideo);
    lastRemoteSyncAt = Date.now();
    getUi().addSystem(describeAction(from ? from.nickname : 'Jemand', action, nextVideo.currentTime), 'sync');
    // Remote gewinnt: ausstehende lokale Meldungen verwerfen.
    clearTimeout(localReportTimer);
    pendingLocalKinds.clear();
    if (video && partyActive()) applyRoomState({ forceSeek: action === 'seek' });
  }

  function onHeartbeat({ video: nextVideo }) {
    updateRoomVideo(nextVideo);
    if (!video || !syncReady || !partyActive() || !appState.room || appState.room.isHost) return;
    if (!isOnRoomVideo() || isRemoteAction || applying || video.seeking || localBuffering) return;
    if (Date.now() - lastCorrectionAt < CONFIG.CORRECTION_COOLDOWN) return;

    const drift = video.currentTime - expectedRoomTime();
    const shouldPlay = roomVideo.isPlaying && !roomVideo.holdForBuffering;
    const playingMismatch = !video.paused !== shouldPlay;
    updateSyncInfo(drift);
    if (Math.abs(drift) > CONFIG.DRIFT_THRESHOLD || playingMismatch) {
      getUi().setSyncInfo(`Korrigiere Drift (${drift > 0 ? '+' : ''}${drift.toFixed(1)} s) …`, 'warn');
      applyRoomState({});
    }
  }

  function sendHeartbeat() {
    if (!video || !roomVideo || !partyActive() || !syncReady || !appState.room.isHost || !isOnRoomVideo()) return;
    if (isRemoteAction || applying || video.seeking || localBuffering || roomVideo.holdForBuffering) return;
    if (video.readyState < 2) return;
    const now = Date.now();
    if (now - lastRemoteSyncAt < 2500 || now - lastLocalSyncAt < 1000) return;
    const isPlaying = !video.paused;
    if (isPlaying !== roomVideo.isPlaying) return; // Zustand wird per sync-event geklärt
    const payload = {
      currentTime: round3(video.currentTime),
      isPlaying,
      playbackRate: video.playbackRate || 1,
      timestamp: now,
    };
    request('heartbeat', payload).then((response) => {
      if (response.ok && !response.ignored && roomVideo) {
        updateRoomVideo({ ...roomVideo, currentTime: payload.currentTime, lastUpdatedLocal: now, isPlaying });
      }
    });
  }

  /* ---------------- Buffering ---------------- */

  function setLocalBuffering(value) {
    if (localBuffering === value) return;
    localBuffering = value;
    request('buffer-state', {
      isBuffering: value,
      currentTime: video ? round3(video.currentTime) : undefined,
    });
  }

  function onWaiting() {
    if (!partyActive() || !roomVideo) return;
    clearTimeout(bufferReportTimer);
    bufferReportTimer = setTimeout(() => {
      if (video && !video.paused && video.readyState < 3 && roomVideo && roomVideo.isPlaying && isOnRoomVideo()) {
        setLocalBuffering(true);
      }
    }, CONFIG.BUFFER_REPORT_DELAY);
  }

  function onBufferResolved() {
    clearTimeout(bufferReportTimer);
    if (localBuffering && video && video.readyState >= 3) setLocalBuffering(false);
  }

  function onBufferUpdate({ bufferingUsers, users, video: nextVideo }) {
    updateRoomVideo(nextVideo);
    if (appState && appState.room) {
      appState.room.users = users || appState.room.users;
      appState.room.bufferingUsers = bufferingUsers || [];
      getUi().renderUsers(appState);
    }
    othersBuffering = (bufferingUsers || []).filter((user) => user.clientId !== selfId());
    getUi().setBuffering(othersBuffering);
    if (video && partyActive() && isOnRoomVideo()) applyRoomState({});
  }

  /* ---------------- Videowechsel ---------------- */

  function waitForMetadata(element, timeoutMs) {
    if (element.readyState >= 1) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        element.removeEventListener('loadedmetadata', done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      element.addEventListener('loadedmetadata', done);
    });
  }

  async function announceCurrentVideo() {
    const url = currentVideoUrl();
    if (!url || !video) return false;
    const response = await request('video-changed', {
      videoUrl: url,
      currentTime: round3(video.currentTime),
      isPlaying: !video.paused,
      timestamp: Date.now(),
    });
    if (response.ok && response.video) updateRoomVideo(response.video);
    return Boolean(response.ok);
  }

  async function startInitialSync() {
    syncToken += 1;
    const token = syncToken;
    syncReady = false;
    clearTimeout(settleTimer);

    if (!video || !partyActive() || !appState.room.synced || !roomVideo) {
      pendingInitialSync = true;
      return;
    }
    pendingInitialSync = false;
    if (PLATFORM === 'netflix') netflixBridge.ensureInjected();

    await waitForMetadata(video, 8000);
    if (token !== syncToken || !video || !partyActive()) return;

    const pageKey = videoKeyFromUrl(location.href);
    if (!pageKey) return;
    const roomKey = roomVideo.videoUrl ? videoKeyFromUrl(roomVideo.videoUrl) : null;

    if (!roomKey) {
      await announceCurrentVideo();
    } else if (pageKey !== roomKey) {
      if (lastSeenVideoKey === roomKey) {
        // SPA-Navigation: Du hast selbst ein anderes Video/eine andere Folge gestartet.
        // Kurz warten, bis der Player die neue Quelle geladen hat – sonst würde
        // die Position der alten Folge (z. B. Abspann) übertragen.
        await sleep(2000);
        if (token !== syncToken || !video) return;
        await waitForMetadata(video, 6000);
        if (token !== syncToken || !video) return;
        await announceCurrentVideo();
      } else {
        lastSeenVideoKey = pageKey;
        showMismatchBanner();
        updateSyncInfo();
        return;
      }
    } else {
      getUi().hideBanner('mismatch');
      getUi().hideBanner('follow');
      await applyRoomState({ forceSeek: true });
    }

    lastSeenVideoKey = pageKey;
    if (token !== syncToken) return;
    settleTimer = setTimeout(() => {
      if (token === syncToken) {
        syncReady = true;
        updateSyncInfo();
      }
    }, CONFIG.INITIAL_SETTLE);
  }

  function showMismatchBanner() {
    const url = roomVideo && roomVideo.videoUrl;
    if (!url || !isAllowedVideoUrl(url)) return;
    getUi().showBanner('mismatch', {
      icon: '🔀',
      text: 'Du schaust gerade ein anderes Video als die Party.',
      tone: 'info',
      actions: [
        { label: 'Zur Party wechseln', primary: true, onClick: () => location.assign(url) },
        {
          label: 'Dieses Video für alle',
          onClick: async () => {
            getUi().hideBanner('mismatch');
            if (await announceCurrentVideo()) startInitialSync();
          },
        },
      ],
    });
  }

  function cancelFollowCountdown() {
    clearInterval(followTimer);
    followTimer = null;
  }

  function offerFollow(url, nickname) {
    if (!isAllowedVideoUrl(url)) return;
    cancelFollowCountdown();
    const who = nickname || 'Jemand';
    const go = () => {
      cancelFollowCountdown();
      getUi().hideBanner('follow');
      location.assign(url);
    };
    const cancel = () => {
      cancelFollowCountdown();
      getUi().hideBanner('follow');
      showMismatchBanner();
    };

    if (PLATFORM === 'netflix' || PLATFORM === 'youtube') {
      // Netflix-/YouTube-URLs sind eindeutig (/watch/ID bzw. ?v=ID) -> automatisch folgen.
      let remaining = 4;
      const render = () =>
        getUi().showBanner('follow', {
          icon: '🎬',
          text: `${who} hat das Video gewechselt – du folgst in ${remaining} s …`,
          actions: [
            { label: 'Jetzt', primary: true, onClick: go },
            { label: 'Abbrechen', onClick: cancel },
          ],
        });
      render();
      followTimer = setInterval(() => {
        remaining -= 1;
        if (remaining <= 0) go();
        else render();
      }, 1000);
    } else {
      getUi().showBanner('follow', {
        icon: '🎬',
        text: `${who} schaut jetzt ein anderes Video.`,
        actions: [
          { label: 'Öffnen', primary: true, onClick: go },
          { label: 'Später', onClick: cancel },
        ],
      });
    }
  }

  function onRemoteVideoChanged({ video: nextVideo, from }) {
    updateRoomVideo(nextVideo);
    if (!partyActive()) return;
    const roomKey = videoKeyFromUrl(nextVideo.videoUrl);
    const pageKey = videoKeyFromUrl(location.href);
    if (roomKey && roomKey !== pageKey) {
      syncReady = false;
      offerFollow(nextVideo.videoUrl, from && from.nickname);
    } else if (video) {
      startInitialSync();
    }
  }

  /* ================================================================== */
  /* Video-Erkennung                                                     */
  /* ================================================================== */

  function findBestVideo() {
    if (PLATFORM === 'netflix' && !location.pathname.startsWith('/watch')) return null;
    // YouTube: nur der echte Player auf einer Video-Seite, nicht die Vorschau-Videos der Startseite.
    if (PLATFORM === 'youtube' && !youtubeId(new URL(location.href))) return null;
    let candidates = [];
    if (PLATFORM === 'prime') {
      candidates = [
        ...document.querySelectorAll(
          '.webPlayerSDKContainer video, #dv-web-player video, .dv-player-fullscreen video, .rendererContainer video',
        ),
      ];
    } else if (PLATFORM === 'youtube') {
      candidates = [
        ...document.querySelectorAll('#movie_player video, #shorts-player video, ytd-reel-video-renderer[is-active] video'),
      ];
    } else if (PLATFORM === 'hbomax') {
      candidates = [...document.querySelectorAll('[data-testid*="player" i] video, [class*="player" i] video')];
    }
    if (!candidates.length) candidates = [...document.querySelectorAll('video')];

    let best = null;
    let bestScore = 0;
    for (const element of candidates) {
      if (!element.isConnected) continue;
      const rect = element.getBoundingClientRect();
      const area = rect.width * rect.height;
      if (area < 40000) continue; // Mini-Vorschauen ignorieren
      let score = area;
      if (element.readyState >= 1) score *= 1.5;
      if (Number.isFinite(element.duration) && element.duration > 300) score *= 3;
      else if (PLATFORM === 'prime' && Number.isFinite(element.duration) && element.duration < 240) score *= 0.2; // Trailer
      if (element.currentSrc || element.src) score *= 1.2;
      if (score > bestScore) {
        best = element;
        bestScore = score;
      }
    }
    return best;
  }

  function attachVideo(element) {
    detachVideo();
    video = element;
    const handlers = {
      play: () => onLocalEvent('play'),
      pause: () => onLocalEvent('pause'),
      seeked: () => {
        onLocalEvent('seek');
        onBufferResolved();
      },
      waiting: onWaiting,
      playing: onBufferResolved,
      canplay: onBufferResolved,
      canplaythrough: onBufferResolved,
      loadedmetadata: () => {
        if (partyActive() && !syncReady && !pendingInitialSync) updateSyncInfo();
      },
    };
    for (const [type, handler] of Object.entries(handlers)) element.addEventListener(type, handler);
    videoCleanup = () => {
      for (const [type, handler] of Object.entries(handlers)) element.removeEventListener(type, handler);
    };
    if (PLATFORM === 'netflix' && appState && appState.room) netflixBridge.ensureInjected();
    updateMode();
    if (partyActive()) startInitialSync();
  }

  function detachVideo() {
    if (videoCleanup) videoCleanup();
    videoCleanup = null;
    if (localBuffering) setLocalBuffering(false);
    video = null;
    syncReady = false;
    syncToken += 1;
    clearTimeout(bufferReportTimer);
  }

  function scanForVideo() {
    if (destroyed) return;
    const best = findBestVideo();
    if (best && best !== video) {
      scanMisses = 0;
      attachVideo(best);
      return;
    }
    if (best) {
      scanMisses = 0;
      return;
    }
    if (!video) return;
    // Hysterese: erst nach mehreren Fehlschlägen abkoppeln (z. B. Vollbild-Wechsel).
    scanMisses += 1;
    if (!video.isConnected || scanMisses >= 3) {
      detachVideo();
      updateMode();
      updateSyncInfo();
    }
  }

  let scanScheduled = false;
  function scheduleScan() {
    if (scanScheduled) return;
    scanScheduled = true;
    setTimeout(() => {
      scanScheduled = false;
      scanForVideo();
    }, 250);
  }

  const observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      if (mutation.type === 'childList' && (mutation.addedNodes.length || mutation.removedNodes.length)) {
        scheduleScan();
        return;
      }
    }
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });
  disposers.push(() => observer.disconnect());

  function onUrlMaybeChanged() {
    if (location.href === lastHref) return;
    lastHref = location.href;
    scheduleScan();
    if (video && partyActive()) startInitialSync();
  }
  listen(window, 'popstate', onUrlMaybeChanged);

  /* ================================================================== */
  /* Zustand aus dem Service Worker anwenden                             */
  /* ================================================================== */

  function updateMode() {
    const room = appState && appState.room;
    if (!room) {
      if (ui) ui.setMode('hidden');
      return;
    }
    if (room.isPartyTab) {
      getUi().setMode('party');
      return;
    }
    if (video) {
      if (!room.partyTabId && Date.now() - lastClaimRequestAt > 3000) {
        lastClaimRequestAt = Date.now();
        request('claim-tab', { force: false });
      }
      getUi().setMode('claim');
      return;
    }
    if (ui) ui.setMode('hidden');
  }

  function resetPartyRuntime() {
    syncReady = false;
    syncToken += 1;
    othersBuffering = [];
    pendingLocalKinds.clear();
    clearTimeout(localReportTimer);
    clearTimeout(settleTimer);
    cancelFollowCountdown();
    if (localBuffering) setLocalBuffering(false);
    lastSeenVideoKey = null;
    roomVideo = null;
    renderedMessageIds.clear();
    if (ui) {
      ui.clearMessages();
      ui.setBuffering([]);
      ['mismatch', 'follow', 'autoplay', 'buffering', 'connection'].forEach((id) => ui.hideBanner(id));
    }
  }

  function videoMateriallyChanged(previous, next) {
    if (!previous || !next) return Boolean(next);
    if (previous.isPlaying !== next.isPlaying || previous.holdForBuffering !== next.holdForBuffering) return true;
    if (previous.videoUrl !== next.videoUrl) return true;
    return Math.abs(expectedRoomTime(previous) - expectedRoomTime(next)) > 0.5;
  }

  function handleState(next) {
    if (!next) return;
    const previous = appState;
    const previousRoom = previous && previous.room;
    const room = next.room;
    appState = next;

    if (!room) {
      if (previousRoom) resetPartyRuntime();
      updateMode();
      return;
    }

    const roomChanged = !previousRoom || previousRoom.roomCode !== room.roomCode;
    if (roomChanged && previousRoom) resetPartyRuntime();

    const previousVideo = roomVideo;
    if (room.video) roomVideo = { ...room.video };
    room.video = roomVideo;

    updateMode();
    if (!room.isPartyTab) {
      syncReady = false;
      if (ui) ui.setConnection(next.connection, next.lastError);
      return;
    }

    const currentUi = getUi();
    currentUi.render(next);
    currentUi.setConnection(next.connection, next.lastError);
    renderHistory(room.chatHistory || []);
    othersBuffering = (room.bufferingUsers || []).filter((user) => user.clientId !== next.self.clientId);
    currentUi.setBuffering(othersBuffering);

    const becameActive = roomChanged || !previousRoom.isPartyTab;
    const becameSynced = room.synced && (!previousRoom || !previousRoom.synced);
    if (video && room.synced && (becameActive || becameSynced || pendingInitialSync)) {
      startInitialSync();
    } else if (video && syncReady && room.synced && videoMateriallyChanged(previousVideo, roomVideo)) {
      // z. B. nach Reconnect: Raum-Zustand hat sich zwischenzeitlich geändert.
      applyRoomState({});
    }
    updateSyncInfo();
  }

  /* ================================================================== */
  /* Chat, Reactions, Nutzer                                             */
  /* ================================================================== */

  function renderHistory(history) {
    const currentUi = getUi();
    for (const message of history) {
      if (!message || renderedMessageIds.has(message.id)) continue;
      renderedMessageIds.add(message.id);
      currentUi.addMessage(message, selfId());
    }
  }

  function onChatMessage(message) {
    if (!message || renderedMessageIds.has(message.id) || !partyActive()) return;
    renderedMessageIds.add(message.id);
    if (appState && appState.room) {
      appState.room.chatHistory = [...(appState.room.chatHistory || []), message].slice(-100);
    }
    const currentUi = getUi();
    currentUi.addMessage(message, selfId());
    if (message.type === 'user' && message.clientId !== selfId()) {
      typingUsers.delete(message.clientId);
      currentUi.setTyping([...typingUsers.values()].map((entry) => entry.nickname));
      sound.play('message');
      currentUi.notifyIncoming(message);
    } else if (message.type === 'system' && message.kind === 'join' && message.clientId !== selfId()) {
      sound.play('join');
    }
  }

  function onReaction(reaction) {
    if (!reaction || !partyActive()) return;
    if (reaction.clientId === selfId()) return; // eigene Reaction wurde sofort lokal gezeigt
    getUi().showReaction(reaction.emoji, reaction.nickname);
  }

  const typingUsers = new Map();
  function onTyping({ clientId, nickname, isTyping }) {
    if (!clientId || clientId === selfId()) return;
    const existing = typingUsers.get(clientId);
    if (existing) clearTimeout(existing.timer);
    if (isTyping) {
      const timer = setTimeout(() => {
        typingUsers.delete(clientId);
        getUi().setTyping([...typingUsers.values()].map((entry) => entry.nickname));
      }, CONFIG.TYPING_EXPIRE);
      typingUsers.set(clientId, { nickname, timer });
    } else {
      typingUsers.delete(clientId);
    }
    getUi().setTyping([...typingUsers.values()].map((entry) => entry.nickname));
  }

  function onUsers(message) {
    if (!appState || !appState.room) return;
    appState.room.users = message.users;
    appState.room.hostClientId = message.hostClientId;
    appState.room.isHost = message.isHost;
    appState.room.bufferingUsers = message.bufferingUsers || [];
    if (partyActive()) {
      getUi().renderUsers(appState);
      updateSyncInfo();
    }
  }

  function stopTyping() {
    clearTimeout(typingTimer);
    if (typingActive) {
      typingActive = false;
      request('typing', { isTyping: false });
    }
  }

  const uiHandlers = {
    async onSend(text) {
      stopTyping();
      const response = await request('chat-message', { text: text.slice(0, 500) });
      if (!response.ok) {
        const reason =
          response.error === 'RATE_LIMITED'
            ? 'Langsam – zu viele Nachrichten.'
            : response.error === 'OFFLINE'
              ? 'Keine Verbindung zum Server.'
              : 'Nachricht konnte nicht gesendet werden.';
        getUi().addSystem(reason, 'error');
        return false;
      }
      return true;
    },
    onInput() {
      if (!typingActive) {
        typingActive = true;
        request('typing', { isTyping: true });
      }
      clearTimeout(typingTimer);
      typingTimer = setTimeout(stopTyping, CONFIG.TYPING_IDLE);
    },
    onReaction(emoji) {
      getUi().showReaction(emoji, 'Du');
      request('send-reaction', { emoji }).then((response) => {
        if (!response.ok && response.error === 'RATE_LIMITED') getUi().addSystem('Nicht so schnell mit den Reactions 😉', 'warn');
      });
    },
    onToggleMute(muted) {
      sound.setMuted(muted);
      request('set-muted', { muted });
    },
    onLeave() {
      request('leave-room', {});
    },
    onClaim() {
      request('claim-tab', { force: true });
    },
    onUserGesture() {
      sound.unlock();
    },
  };

  /* ================================================================== */
  /* Sync-Anzeige                                                        */
  /* ================================================================== */

  function updateSyncInfo(drift) {
    if (!ui || !partyActive()) return;
    if (!appState || appState.connection !== 'connected') {
      ui.setSyncInfo('Offline – verbinde neu …', 'error');
      return;
    }
    if (!video) {
      ui.setSyncInfo(`Starte ein Video auf ${PLATFORM_NAMES[PLATFORM]} …`, 'idle');
      return;
    }
    if (!isOnRoomVideo()) {
      ui.setSyncInfo('Anderes Video als die Party', 'warn');
      return;
    }
    if (!syncReady) {
      ui.setSyncInfo('Synchronisiere …', 'warn');
      return;
    }
    if (othersBuffering.length) {
      ui.setSyncInfo('Warte, bis alle geladen haben …', 'warn');
      return;
    }
    if (appState.room.isHost) {
      ui.setSyncInfo('Synchron · Du gibst den Takt vor 👑', 'ok');
      return;
    }
    const delta = typeof drift === 'number' ? drift : video.currentTime - expectedRoomTime();
    ui.setSyncInfo(`Synchron · Abweichung ${delta >= 0 ? '+' : ''}${delta.toFixed(1)} s`, 'ok');
  }

  /* ================================================================== */
  /* Web Audio – Benachrichtigungston                                    */
  /* ================================================================== */

  const sound = (() => {
    let context = null;
    let muted = false;
    let lastPlayed = 0;

    function unlock() {
      if (!context) {
        const AudioContextClass = window.AudioContext || window.webkitAudioContext;
        if (!AudioContextClass) return null;
        context = new AudioContextClass();
      }
      if (context.state === 'suspended') context.resume().catch(() => {});
      return context;
    }

    /** Sanftes Glocken-Arpeggio: Sinus + leiser Oberton, weiche Hüllkurve, Tiefpass. */
    function play(kind = 'message') {
      if (muted) return;
      const now = performance.now();
      if (now - lastPlayed < 700) return;
      lastPlayed = now;
      const ctx = unlock();
      if (!ctx || ctx.state !== 'running') return;

      const notes = kind === 'join' ? [523.25, 659.25, 783.99] : [880, 1318.51];
      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.value = 2600;
      filter.Q.value = 0.4;
      const master = ctx.createGain();
      master.gain.value = 0.9;
      filter.connect(master).connect(ctx.destination);

      const start = ctx.currentTime + 0.02;
      notes.forEach((frequency, index) => {
        const t = start + index * 0.11;
        for (const [type, multiplier, peak] of [
          ['sine', 1, 0.11],
          ['triangle', 2, 0.025],
        ]) {
          const oscillator = ctx.createOscillator();
          oscillator.type = type;
          oscillator.frequency.setValueAtTime(frequency * multiplier, t);
          const gain = ctx.createGain();
          gain.gain.setValueAtTime(0.0001, t);
          gain.gain.exponentialRampToValueAtTime(peak, t + 0.018);
          gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.6);
          oscillator.connect(gain).connect(filter);
          oscillator.start(t);
          oscillator.stop(t + 0.65);
        }
      });
    }

    return {
      unlock,
      play,
      setMuted(value) {
        muted = Boolean(value);
      },
      isMuted: () => muted,
    };
  })();

  // AudioContext braucht eine Nutzer-Geste – erste Interaktion auf der Seite nutzen.
  const unlockAudioOnce = () => {
    if (appState && appState.room) sound.unlock();
  };
  listen(window, 'pointerdown', unlockAudioOnce, { capture: true, passive: true });
  listen(window, 'keydown', unlockAudioOnce, { capture: true, passive: true });

  /* ================================================================== */
  /* Shadow-DOM-UI                                                       */
  /* ================================================================== */

  // Icons als Formdaten – das DOM wird komplett per createElement(NS) gebaut,
  // ohne innerHTML (funktioniert damit auch auf Seiten mit Trusted Types).
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const ICON_SHAPES = {
    chat: [['path', { d: 'M21 11.5a8.4 8.4 0 0 1-12.3 7.5L3 21l1.9-5.4A8.5 8.5 0 1 1 21 11.5z' }]],
    chevron: [['path', { d: 'M9 6l6 6-6 6' }]],
    bell: [
      ['path', { d: 'M6 8a6 6 0 1 1 12 0c0 7 3 8 3 8H3s3-1 3-8' }],
      ['path', { d: 'M10.3 21a1.94 1.94 0 0 0 3.4 0' }],
    ],
    bellOff: [
      ['path', { d: 'M8.7 3A6 6 0 0 1 18 8a21 21 0 0 0 .6 5' }],
      ['path', { d: 'M17 17H3s3-2 3-9a4.7 4.7 0 0 1 .3-1.7' }],
      ['path', { d: 'M10.3 21a1.94 1.94 0 0 0 3.4 0' }],
      ['path', { d: 'M2 2l20 20' }],
    ],
    copy: [
      ['rect', { x: '9', y: '9', width: '13', height: '13', rx: '2' }],
      ['path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' }],
    ],
    send: [
      ['path', { d: 'M22 2L11 13' }],
      ['path', { d: 'M22 2l-7 20-4-9-9-4 20-7z' }],
    ],
    smile: [
      ['circle', { cx: '12', cy: '12', r: '10' }],
      ['path', { d: 'M8 14s1.5 2 4 2 4-2 4-2' }],
      ['path', { d: 'M9 9h.01M15 9h.01' }],
    ],
    logout: [
      ['path', { d: 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4' }],
      ['path', { d: 'M16 17l5-5-5-5' }],
      ['path', { d: 'M21 12H9' }],
    ],
    play: [['path', { class: 'wp-fill', d: 'M8 5.5v13l10.5-6.5z' }]],
    close: [['path', { d: 'M18 6L6 18M6 6l12 12' }]],
  };

  function icon(name) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    for (const [tag, attrs] of ICON_SHAPES[name]) {
      const shape = document.createElementNS(SVG_NS, tag);
      for (const [key, value] of Object.entries(attrs)) shape.setAttribute(key, value);
      svg.append(shape);
    }
    return svg;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  /** Mini-Hyperscript: h('button', { class: 'x', title: 'y' }, child1, child2) */
  function h(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (value === false || value === null || value === undefined) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else node.setAttribute(key, value === true ? '' : String(value));
    }
    for (const child of children.flat()) {
      if (child !== null && child !== undefined && child !== false) node.append(child);
    }
    return node;
  }

  const iconSpan = (name, extraClass = '') => h('span', { class: `wp-ico ${extraClass}`.trim() }, icon(name));

  function buildDom() {
    return [
      h('div', { class: 'wp-reactions', 'aria-hidden': 'true' }),
      h('div', { class: 'wp-banners', role: 'status', 'aria-live': 'polite' }),
      h('div', { class: 'wp-toasts', 'aria-live': 'polite' }),
      h(
        'button',
        { class: 'wp-toggle', type: 'button', title: 'Watch-Party-Chat ein-/ausblenden', 'aria-label': 'Chat ein- oder ausblenden' },
        iconSpan('chat', 'wp-toggle-chat'),
        iconSpan('chevron', 'wp-toggle-chevron'),
        h('span', { class: 'wp-badge', hidden: true, text: '0' }),
      ),
      h(
        'aside',
        { class: 'wp-sidebar', 'aria-label': 'Watch Party' },
        h(
          'header',
          { class: 'wp-header' },
          h(
            'div',
            { class: 'wp-brand' },
            h('div', { class: 'wp-logo wp-ico' }, icon('play')),
            h(
              'div',
              { class: 'wp-brand-text' },
              h(
                'div',
                { class: 'wp-title' },
                'Watch Party ',
                h('span', { class: 'wp-status', 'data-state': 'connecting', title: 'Verbinde …' }),
              ),
              h(
                'button',
                { class: 'wp-code', type: 'button', title: 'Raum-Code kopieren' },
                h('span', { class: 'wp-code-text', text: '------' }),
                iconSpan('copy'),
              ),
            ),
          ),
          h(
            'div',
            { class: 'wp-header-actions' },
            h('button', { class: 'wp-icon-btn wp-mute', type: 'button', title: 'Benachrichtigungston aus', 'aria-label': 'Ton umschalten' }, iconSpan('bell')),
            h('button', { class: 'wp-icon-btn wp-leave', type: 'button', title: 'Party verlassen', 'aria-label': 'Party verlassen' }, iconSpan('logout')),
            h('button', { class: 'wp-icon-btn wp-collapse', type: 'button', title: 'Einklappen', 'aria-label': 'Sidebar einklappen' }, iconSpan('chevron')),
          ),
        ),
        h('div', { class: 'wp-users' }),
        h(
          'div',
          { class: 'wp-syncbar', 'data-tone': 'idle' },
          h('span', { class: 'wp-sync-dot' }),
          h('span', { class: 'wp-sync-text', text: 'Verbinde …' }),
        ),
        h(
          'div',
          { class: 'wp-messages-wrap' },
          h('div', { class: 'wp-messages', role: 'log', 'aria-live': 'polite' }),
          h('button', { class: 'wp-new-pill', type: 'button', hidden: true, text: 'Neue Nachrichten ↓' }),
        ),
        h(
          'div',
          { class: 'wp-typing', hidden: true },
          h('span', { class: 'wp-typing-text' }),
          h('span', { class: 'wp-dots' }, h('i'), h('i'), h('i')),
        ),
        h('div', { class: 'wp-reaction-bar', role: 'toolbar', 'aria-label': 'Reactions' }),
        h(
          'div',
          { class: 'wp-composer' },
          h('button', { class: 'wp-icon-btn wp-emoji-toggle', type: 'button', title: 'Emoji einfügen', 'aria-label': 'Emoji-Auswahl' }, iconSpan('smile')),
          h('textarea', { class: 'wp-input', rows: '1', maxlength: '500', placeholder: 'Nachricht schreiben …', 'aria-label': 'Nachricht' }),
          h('button', { class: 'wp-send', type: 'button', title: 'Senden (Enter)', 'aria-label': 'Senden' }, iconSpan('send')),
        ),
        h(
          'div',
          { class: 'wp-picker', hidden: true },
          h('div', { class: 'wp-picker-tabs', role: 'tablist' }),
          h('div', { class: 'wp-picker-title' }),
          h('div', { class: 'wp-picker-grid' }),
        ),
      ),
      h(
        'button',
        { class: 'wp-claim', type: 'button' },
        iconSpan('play'),
        h('span', {}, 'Party ', h('b', { class: 'wp-claim-code' }), ' in diesem Tab fortsetzen'),
      ),
    ];
  }

  async function loadStyles(shadow) {
    const href = chrome.runtime.getURL('styles.css');
    try {
      const response = await fetch(href);
      const css = await response.text();
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      shadow.adoptedStyleSheets = [sheet];
    } catch {
      await new Promise((resolve) => {
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = href;
        link.onload = resolve;
        link.onerror = resolve;
        shadow.prepend(link);
      });
    }
  }

  function createUi(handlers) {
    const host = document.createElement('div');
    host.id = 'watchparty-root';
    const shadow = host.attachShadow({ mode: 'open' });
    const root = el('div', 'wp-root');
    root.dataset.mode = 'hidden';
    root.style.visibility = 'hidden';
    root.append(...buildDom());
    shadow.appendChild(root);
    loadStyles(shadow).finally(() => {
      root.style.visibility = '';
    });

    const q = (selector) => root.querySelector(selector);
    const els = {
      reactions: q('.wp-reactions'),
      banners: q('.wp-banners'),
      toasts: q('.wp-toasts'),
      toggle: q('.wp-toggle'),
      badge: q('.wp-badge'),
      sidebar: q('.wp-sidebar'),
      status: q('.wp-status'),
      code: q('.wp-code'),
      codeText: q('.wp-code-text'),
      mute: q('.wp-mute'),
      leave: q('.wp-leave'),
      collapse: q('.wp-collapse'),
      users: q('.wp-users'),
      syncbar: q('.wp-syncbar'),
      syncText: q('.wp-sync-text'),
      messages: q('.wp-messages'),
      newPill: q('.wp-new-pill'),
      typing: q('.wp-typing'),
      typingText: q('.wp-typing-text'),
      reactionBar: q('.wp-reaction-bar'),
      emojiToggle: q('.wp-emoji-toggle'),
      input: q('.wp-input'),
      send: q('.wp-send'),
      picker: q('.wp-picker'),
      pickerTabs: q('.wp-picker-tabs'),
      pickerTitle: q('.wp-picker-title'),
      pickerGrid: q('.wp-picker-grid'),
      claim: q('.wp-claim'),
      claimCode: q('.wp-claim-code'),
    };

    const banners = new Map();
    let open = true;
    let unread = 0;
    let lastMessage = null;
    let leaveConfirmTimer = null;
    let idleTimer = null;
    let recentEmojis = [];
    let activeCategory = 'smileys';
    let connectionBannerTimer = null;

    /* ---------- Events nicht an Netflix/Prime durchreichen ---------- */
    for (const type of [
      'click',
      'dblclick',
      'mousedown',
      'mouseup',
      'pointerdown',
      'pointerup',
      'wheel',
      'contextmenu',
      'touchstart',
      'touchend',
      'keydown',
      'keyup',
      'keypress',
    ]) {
      host.addEventListener(type, (event) => event.stopPropagation());
    }
    shadow.addEventListener('pointerdown', () => handlers.onUserGesture(), true);

    /* ---------- Offen/Zu ---------- */
    function setOpen(value, persist = true) {
      open = Boolean(value);
      root.classList.toggle('wp-open', open);
      if (open) {
        unread = 0;
        updateBadge();
        els.toasts.replaceChildren();
        scrollToBottom(true);
      } else {
        closePicker();
      }
      if (persist) chrome.storage.local.set({ sidebarOpen: open }).catch(() => {});
    }

    chrome.storage.local
      .get(['sidebarOpen', 'recentEmojis'])
      .then((stored) => {
        setOpen(stored.sidebarOpen !== false, false);
        recentEmojis = Array.isArray(stored.recentEmojis) ? stored.recentEmojis.slice(0, 24) : [];
        if (recentEmojis.length) activeCategory = 'recent';
        renderPicker();
      })
      .catch(() => setOpen(true, false));
    root.classList.add('wp-open');

    function updateBadge() {
      els.badge.hidden = unread === 0;
      els.badge.textContent = unread > 9 ? '9+' : String(unread);
      els.toggle.classList.toggle('wp-has-unread', unread > 0);
    }

    els.toggle.addEventListener('click', () => setOpen(!open));
    els.collapse.addEventListener('click', () => setOpen(false));

    /* ---------- Idle-Abblenden (wie Netflix-Controls) ---------- */
    function markActive() {
      root.classList.remove('wp-idle');
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => root.classList.add('wp-idle'), 3500);
    }
    listen(window, 'mousemove', markActive, { passive: true });
    markActive();

    /* ---------- Header-Aktionen ---------- */
    els.code.addEventListener('click', async () => {
      const code = els.codeText.textContent;
      try {
        await navigator.clipboard.writeText(code);
        flashCode('Kopiert!');
      } catch {
        flashCode('Strg+C');
      }
    });

    function flashCode(text) {
      const original = appState && appState.room ? appState.room.roomCode : els.codeText.textContent;
      els.code.classList.add('wp-copied');
      els.codeText.textContent = text;
      setTimeout(() => {
        els.code.classList.remove('wp-copied');
        els.codeText.textContent = original;
      }, 1400);
    }

    els.mute.addEventListener('click', () => {
      const next = !sound.isMuted();
      setMuted(next);
      handlers.onToggleMute(next);
    });

    function setMuted(value) {
      sound.setMuted(value);
      els.mute.classList.toggle('wp-active', value);
      els.mute.title = value ? 'Benachrichtigungston an' : 'Benachrichtigungston aus';
      els.mute.querySelector('.wp-ico').replaceChildren(icon(value ? 'bellOff' : 'bell'));
    }

    els.leave.addEventListener('click', () => {
      if (els.leave.classList.contains('wp-confirm')) {
        clearTimeout(leaveConfirmTimer);
        els.leave.classList.remove('wp-confirm');
        handlers.onLeave();
        return;
      }
      els.leave.classList.add('wp-confirm');
      els.leave.title = 'Zum Verlassen erneut klicken';
      leaveConfirmTimer = setTimeout(() => {
        els.leave.classList.remove('wp-confirm');
        els.leave.title = 'Party verlassen';
      }, 3000);
    });

    els.claim.addEventListener('click', () => handlers.onClaim());

    /* ---------- Reactions ---------- */
    for (const emoji of REACTIONS) {
      const button = el('button', 'wp-reaction-btn', emoji);
      button.type = 'button';
      button.title = `${emoji} senden`;
      button.addEventListener('click', () => {
        handlers.onReaction(emoji);
        button.classList.remove('wp-pop');
        void button.offsetWidth;
        button.classList.add('wp-pop');
      });
      els.reactionBar.append(button);
    }

    function showReaction(emoji, nickname) {
      while (els.reactions.childElementCount >= 40) els.reactions.firstElementChild.remove();
      const wrap = el('div', 'wp-float');
      const inner = el('div', 'wp-float-inner');
      inner.append(el('span', 'wp-float-emoji', emoji), el('span', 'wp-float-name', nickname || ''));
      wrap.append(inner);
      const maxX = open && root.dataset.mode === 'party' ? 60 : 85;
      wrap.style.setProperty('--x', `${6 + Math.random() * (maxX - 6)}%`);
      wrap.style.setProperty('--dx', `${Math.round((Math.random() - 0.5) * 180)}px`);
      wrap.style.setProperty('--rot', `${Math.round((Math.random() - 0.5) * 50)}deg`);
      wrap.style.setProperty('--dur', `${(2.8 + Math.random() * 1.4).toFixed(2)}s`);
      wrap.style.setProperty('--size', `${Math.round(38 + Math.random() * 20)}px`);
      wrap.addEventListener('animationend', (event) => {
        if (event.target === wrap) wrap.remove();
      });
      setTimeout(() => wrap.remove(), 6000);
      els.reactions.append(wrap);
    }

    /* ---------- Composer ---------- */
    function autoGrow() {
      els.input.style.height = 'auto';
      els.input.style.height = `${Math.min(els.input.scrollHeight, 120)}px`;
    }

    els.input.addEventListener('input', () => {
      autoGrow();
      if (els.input.value.trim()) handlers.onInput();
    });

    async function submit() {
      const text = els.input.value.trim();
      if (!text) return;
      els.input.value = '';
      autoGrow();
      closePicker();
      const ok = await handlers.onSend(text);
      if (!ok && !els.input.value) {
        els.input.value = text;
        autoGrow();
      }
    }
    els.send.addEventListener('click', submit);

    function insertAtCursor(text) {
      const input = els.input;
      const start = input.selectionStart ?? input.value.length;
      const end = input.selectionEnd ?? input.value.length;
      if (input.value.length + text.length > 500) return;
      input.value = input.value.slice(0, start) + text + input.value.slice(end);
      const caret = start + text.length;
      input.setSelectionRange(caret, caret);
      input.focus();
      autoGrow();
    }

    /* ---------- Emoji-Picker ---------- */
    function categories() {
      const list = [...EMOJI_CATEGORIES];
      if (recentEmojis.length) list.unshift({ id: 'recent', label: 'Zuletzt verwendet', icon: '🕘', emojis: recentEmojis });
      return list;
    }

    function renderPicker() {
      const list = categories();
      if (!list.some((category) => category.id === activeCategory)) activeCategory = list[0].id;
      els.pickerTabs.replaceChildren(
        ...list.map((category) => {
          const tab = el('button', 'wp-picker-tab', category.icon);
          tab.type = 'button';
          tab.title = category.label;
          tab.setAttribute('role', 'tab');
          tab.setAttribute('aria-selected', String(category.id === activeCategory));
          tab.addEventListener('click', () => {
            activeCategory = category.id;
            renderPicker();
          });
          return tab;
        }),
      );
      const current = list.find((category) => category.id === activeCategory);
      els.pickerTitle.textContent = current.label;
      els.pickerGrid.replaceChildren(
        ...current.emojis.map((emoji) => {
          const button = el('button', 'wp-emoji', emoji);
          button.type = 'button';
          button.addEventListener('click', () => {
            insertAtCursor(emoji);
            rememberEmoji(emoji);
          });
          return button;
        }),
      );
    }

    function rememberEmoji(emoji) {
      recentEmojis = [emoji, ...recentEmojis.filter((entry) => entry !== emoji)].slice(0, 24);
      chrome.storage.local.set({ recentEmojis }).catch(() => {});
      if (activeCategory !== 'recent') return;
      renderPicker();
    }

    function openPicker() {
      renderPicker();
      els.picker.hidden = false;
      els.emojiToggle.classList.add('wp-active');
    }

    function closePicker() {
      els.picker.hidden = true;
      els.emojiToggle.classList.remove('wp-active');
    }

    els.emojiToggle.addEventListener('click', () => {
      if (els.picker.hidden) openPicker();
      else closePicker();
    });

    shadow.addEventListener('pointerdown', (event) => {
      if (els.picker.hidden) return;
      const path = event.composedPath();
      if (!path.includes(els.picker) && !path.includes(els.emojiToggle)) closePicker();
    });

    /* ---------- Nachrichten ---------- */
    function isNearBottom() {
      const list = els.messages;
      return list.scrollHeight - list.scrollTop - list.clientHeight < 80;
    }

    function scrollToBottom(force = false) {
      if (force || isNearBottom()) {
        els.messages.scrollTop = els.messages.scrollHeight;
        els.newPill.hidden = true;
      }
    }

    els.messages.addEventListener('scroll', () => {
      if (isNearBottom()) els.newPill.hidden = true;
    });
    els.newPill.addEventListener('click', () => scrollToBottom(true));

    function appendNode(node) {
      const stick = isNearBottom();
      els.messages.append(node);
      while (els.messages.childElementCount > CONFIG.MAX_RENDERED_MESSAGES) els.messages.firstElementChild.remove();
      if (stick) scrollToBottom(true);
      else els.newPill.hidden = false;
    }

    function addMessage(message, ownId) {
      if (message.type === 'system') {
        addSystem(message.text, message.kind || 'info', message.timestamp);
        return;
      }
      const own = message.clientId === ownId;
      const grouped =
        lastMessage &&
        lastMessage.type === 'user' &&
        lastMessage.clientId === message.clientId &&
        message.timestamp - lastMessage.timestamp < 120000;
      const wrap = el('div', `wp-msg${own ? ' wp-msg-own' : ''}${grouped ? ' wp-msg-grouped' : ''}`);
      if (!grouped) {
        const meta = el('div', 'wp-msg-meta');
        const name = el('span', 'wp-msg-name', own ? 'Du' : message.nickname);
        if (!own) name.style.color = nickColor(message.clientId);
        meta.append(avatarNode(message.clientId, message.nickname), name, el('span', 'wp-msg-time', formatClock(message.timestamp)));
        wrap.append(meta);
      }
      const bubble = el('div', 'wp-bubble', message.text);
      bubble.title = new Date(message.timestamp).toLocaleString('de-DE');
      wrap.append(bubble);
      appendNode(wrap);
      lastMessage = message;
    }

    function addSystem(text, kind = 'info', timestamp = Date.now()) {
      const line = el('div', `wp-system wp-system-${kind}`);
      line.append(el('span', 'wp-system-text', text), el('span', 'wp-system-time', formatClock(timestamp)));
      appendNode(line);
      lastMessage = { type: 'system' };
    }

    function clearMessages() {
      els.messages.replaceChildren();
      lastMessage = null;
      unread = 0;
      updateBadge();
    }

    function notifyIncoming(message) {
      if (open) return;
      unread += 1;
      updateBadge();
      const toast = el('button', 'wp-toast');
      toast.type = 'button';
      const name = el('span', 'wp-toast-name', message.nickname);
      name.style.color = nickColor(message.clientId);
      const text = message.text.length > 120 ? `${message.text.slice(0, 117)}…` : message.text;
      toast.append(name, el('span', 'wp-toast-text', text));
      toast.addEventListener('click', () => setOpen(true));
      els.toasts.append(toast);
      while (els.toasts.childElementCount > 3) els.toasts.firstElementChild.remove();
      setTimeout(() => {
        toast.classList.add('wp-toast-out');
        setTimeout(() => toast.remove(), 350);
      }, 4500);
    }

    function setTyping(names) {
      if (!names.length) {
        els.typing.hidden = true;
        return;
      }
      els.typing.hidden = false;
      els.typingText.textContent =
        names.length === 1
          ? `${names[0]} schreibt gerade`
          : names.length === 2
            ? `${names[0]} und ${names[1]} schreiben gerade`
            : `${names.length} Personen schreiben gerade`;
    }

    /* ---------- Nutzer & Status ---------- */
    function renderUsers(state) {
      const room = state.room;
      if (!room) return;
      const buffering = new Set((room.bufferingUsers || []).map((user) => user.clientId));
      els.users.replaceChildren(
        ...(room.users || []).map((user) => {
          const chip = el('div', 'wp-user');
          if (!user.connected) chip.classList.add('wp-user-offline');
          if (user.clientId === state.self.clientId) chip.classList.add('wp-user-self');
          const avatar = avatarNode(user.clientId, user.nickname);
          const name = el('span', 'wp-user-name', user.clientId === state.self.clientId ? `${user.nickname} (Du)` : user.nickname);
          chip.append(avatar, name);
          if (user.clientId === room.hostClientId) {
            const crown = el('span', 'wp-crown', '👑');
            crown.title = 'Host';
            chip.append(crown);
          }
          if (buffering.has(user.clientId)) {
            const spinner = el('span', 'wp-spinner');
            spinner.title = 'Lädt …';
            chip.append(spinner);
          }
          chip.title = user.connected ? user.nickname : `${user.nickname} (Verbindung unterbrochen)`;
          return chip;
        }),
      );
    }

    function render(state) {
      const room = state.room;
      if (!room) return;
      if (!els.code.classList.contains('wp-copied')) els.codeText.textContent = room.roomCode;
      els.claimCode.textContent = room.roomCode;
      setMuted(state.muted);
      renderUsers(state);
    }

    function setConnection(connection, error) {
      els.status.dataset.state = connection;
      const labels = {
        connected: 'Verbunden',
        connecting: 'Verbinde …',
        reconnecting: 'Verbindung unterbrochen – verbinde neu …',
        disconnected: 'Getrennt',
        error: error || 'Server nicht erreichbar',
      };
      els.status.title = labels[connection] || connection;
      clearTimeout(connectionBannerTimer);
      if (connection === 'connected') {
        hideBanner('connection');
        return;
      }
      if (root.dataset.mode !== 'party') return;
      // Kurze Aussetzer nicht sofort anzeigen.
      connectionBannerTimer = setTimeout(() => {
        showBanner('connection', {
          icon: '📡',
          text: error || labels[connection] || 'Keine Verbindung zum Server.',
          tone: connection === 'error' ? 'error' : 'warn',
        });
      }, 2500);
    }

    function setSyncInfo(text, tone) {
      els.syncText.textContent = text;
      els.syncbar.dataset.tone = tone;
    }

    function setBuffering(users) {
      if (!users.length) {
        hideBanner('buffering');
        return;
      }
      const names = users.map((user) => user.nickname).join(', ');
      showBanner('buffering', {
        icon: '⏳',
        text: `Warte auf ${names} – lädt noch …`,
        tone: 'info',
        spinner: true,
      });
    }

    /* ---------- Banner ---------- */
    function showBanner(id, { icon = 'ℹ️', text, tone = 'info', actions = [], dismissible = false, timeout = 0, spinner = false }) {
      let entry = banners.get(id);
      if (!entry) {
        entry = { node: el('div', 'wp-banner'), timer: null };
        els.banners.append(entry.node);
        banners.set(id, entry);
      }
      clearTimeout(entry.timer);
      const node = entry.node;
      node.dataset.tone = tone;
      node.replaceChildren();
      node.append(spinner ? el('span', 'wp-spinner wp-banner-spinner') : el('span', 'wp-banner-icon', icon));
      node.append(el('span', 'wp-banner-text', text));
      for (const action of actions) {
        const button = el('button', `wp-banner-btn${action.primary ? ' wp-primary' : ''}`, action.label);
        button.type = 'button';
        button.addEventListener('click', action.onClick);
        node.append(button);
      }
      if (dismissible) {
        const close = el('button', 'wp-banner-close wp-ico');
        close.type = 'button';
        close.title = 'Schließen';
        close.append(icon('close'));
        close.addEventListener('click', () => hideBanner(id));
        node.append(close);
      }
      if (timeout > 0) entry.timer = setTimeout(() => hideBanner(id), timeout);
      syncMount();
    }

    function hideBanner(id) {
      const entry = banners.get(id);
      if (!entry) return;
      clearTimeout(entry.timer);
      entry.node.remove();
      banners.delete(id);
      syncMount();
    }

    function pulseBanner(id) {
      const entry = banners.get(id);
      if (!entry) return;
      entry.node.classList.remove('wp-pulse');
      void entry.node.offsetWidth;
      entry.node.classList.add('wp-pulse');
    }

    /* ---------- Tastatur (aus dem globalen Guard) ---------- */
    function handleKeydown(event) {
      const target = event.composedPath()[0];
      if (event.key === 'Escape') {
        if (!els.picker.hidden) {
          event.preventDefault();
          closePicker();
          return;
        }
        if (target === els.input) els.input.blur();
        return;
      }
      if (target === els.input && event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        submit();
      }
    }

    /* ---------- Einhängen / Vollbild ---------- */
    function relocate() {
      const fullscreen = document.fullscreenElement;
      const parent = fullscreen && fullscreen.tagName !== 'VIDEO' ? fullscreen : document.documentElement;
      if (host.parentNode !== parent) parent.appendChild(host);
    }

    function syncMount() {
      const needed = root.dataset.mode !== 'hidden' || banners.size > 0;
      if (needed && !host.isConnected) relocate();
      else if (!needed && host.isConnected) host.remove();
    }

    listen(document, 'fullscreenchange', () => {
      if (host.isConnected) relocate();
    });

    function setMode(mode) {
      if (root.dataset.mode === mode) {
        syncMount();
        return;
      }
      root.dataset.mode = mode;
      if (mode !== 'party') {
        closePicker();
        els.toasts.replaceChildren();
        hideBanner('connection');
      }
      syncMount();
    }

    function destroyUi() {
      clearTimeout(idleTimer);
      clearTimeout(leaveConfirmTimer);
      clearTimeout(connectionBannerTimer);
      for (const entry of banners.values()) clearTimeout(entry.timer);
      host.remove();
    }

    return {
      host,
      setMode,
      render,
      renderUsers,
      setConnection,
      setSyncInfo,
      setBuffering,
      setTyping,
      addMessage,
      addSystem,
      clearMessages,
      notifyIncoming,
      showReaction,
      showBanner,
      hideBanner,
      pulseBanner,
      handleKeydown,
      ensureMounted: syncMount,
      destroy: destroyUi,
    };
  }

  /* ================================================================== */
  /* Handy-Stream: Steuerung durch die Handys & Status-Meldungen         */
  /* ================================================================== */

  /**
   * Wird dieser Tab per Handy-Stream übertragen, meldet er seinen
   * Wiedergabe-Status an das Offscreen-Dokument (Stream-Host) und führt
   * Play/Pause/Spulen-Befehle der Handys aus. Läuft parallel eine Party,
   * werden die Befehle wie eigene Aktionen an die Party weitergegeben.
   */
  const streamLink = (() => {
    let active = false;
    let lastSentAt = 0;
    let lastKey = '';

    const TITLE_SELECTORS = {
      netflix: ['[data-uia="video-title"]', '.video-title h4', '.ellipsize-text'],
      prime: ['.atvwebplayersdk-title-text', '.atvwebplayersdk-subtitle-text', '[data-automation-id="title"]'],
      youtube: ['ytd-watch-metadata h1', '#title h1', 'h1.title'],
      hbomax: ['[data-testid="player-ux-asset-title"]', '[data-testid*="title" i]'],
    };

    function playerTitle() {
      for (const selector of TITLE_SELECTORS[PLATFORM] || []) {
        const node = document.querySelector(selector);
        const text = node && node.textContent ? node.textContent.trim() : '';
        if (text) return text.slice(0, 120);
      }
      return document.title
        .replace(/^\(\d+\)\s*/, '')
        .replace(/^(Prime Video|Amazon\.de)\s*[:|-]\s*/i, '')
        .replace(/\s*[|•-]\s*(Netflix|YouTube|HBO Max|Max)$/i, '')
        .trim()
        .slice(0, 120);
    }

    function snapshot() {
      if (!video) return { currentTime: 0, duration: null, paused: true, buffering: false, title: playerTitle(), hasVideo: false };
      return {
        currentTime: Number.isFinite(video.currentTime) ? video.currentTime : 0,
        duration: Number.isFinite(video.duration) ? video.duration : null,
        paused: video.paused,
        buffering: localBuffering || (!video.paused && video.readyState < 3),
        title: playerTitle(),
        hasVideo: true,
      };
    }

    function send(force = false) {
      if (!active || destroyed || !isExtensionAlive()) return;
      const media = snapshot();
      const key = `${media.paused}|${media.buffering}|${media.hasVideo}|${Math.round(media.currentTime)}`;
      const now = Date.now();
      if (!force && key === lastKey && now - lastSentAt < 900) return;
      lastKey = key;
      lastSentAt = now;
      chrome.runtime.sendMessage({ target: 'offscreen', type: 'stream-media', media }).catch(() => {
        // Offscreen-Dokument weg -> Stream ist beendet
        setActive(false);
      });
    }

    function setActive(value) {
      if (active === value) return;
      active = value;
      lastKey = '';
      if (active) send(true);
    }

    function onMediaEvent(event) {
      if (active && event.target === video) send(true);
    }

    function describe(command) {
      const name = command.from && command.from.name ? command.from.name : 'Handy';
      switch (command.action) {
        case 'play':
          return `${name} hat fortgesetzt`;
        case 'pause':
          return `${name} hat pausiert`;
        case 'seekBy':
          return `${name}: ${command.delta > 0 ? '+' : '−'}${Math.abs(Math.round(command.delta))} s`;
        case 'seek':
          return `${name} springt zu ${formatMedia(command.time)}`;
        default:
          return '';
      }
    }

    async function control(command) {
      if (!command || typeof command.action !== 'string') return { ok: false, error: 'INVALID' };
      if (!video) return { ok: false, error: 'NO_VIDEO' };
      switch (command.action) {
        case 'play':
          await playVideo();
          break;
        case 'pause':
          await pauseVideo();
          break;
        case 'seek':
          if (!Number.isFinite(command.time)) return { ok: false, error: 'INVALID' };
          await seekTo(command.time);
          break;
        case 'seekBy':
          if (!Number.isFinite(command.delta)) return { ok: false, error: 'INVALID' };
          await seekTo(video.currentTime + command.delta);
          break;
        default:
          return { ok: false, error: 'INVALID' };
      }
      // Party parallel aktiv: Befehl gilt wie eine eigene Aktion für alle.
      if (video && partyActive() && syncReady && roomVideo && isOnRoomVideo()) {
        if (command.action === 'seek' || command.action === 'seekBy') sendSync('seek', { isPlaying: !video.paused });
        else sendSync(video.paused ? 'pause' : 'play');
      }
      const text = describe(command);
      if (text) getUi().showBanner('stream-control', { icon: '📱', text, tone: 'info', timeout: 2600 });
      send(true);
      return { ok: true };
    }

    /* ---------------- Fernbedienung: Film am Handy aussuchen ---------------- */
    // Das Handy sieht genau diesen Tab. Tippt es aufs Bild, klicken wir hier an derselben
    // Stelle; Wischen scrollt, Text landet im Suchfeld. Kaufen, Leihen, Abos und Konto-
    // Seiten bleiben gesperrt – das geht nur direkt am PC.

    const REMOTE_HOMES = {
      prime: 'https://www.primevideo.com/',
      youtube: 'https://www.youtube.com/',
      hbomax: 'https://play.hbomax.com/',
      netflix: 'https://www.netflix.com/browse',
    };
    const BLOCKED_LABEL =
      /(kauf|leih|miete|bestell|abonn|mitglied|probe(monat|abo|zeit)|(gratis|kostenlos|jetzt) testen|zahlung|abmeld|konto|lösch|\b(buy|rent|order|subscri\w*|member\w*|trial|upgrade|payment|billing|sign ?out|log ?out|account|delete)\b)/i;
    const BLOCKED_PATH =
      /(settings|einstellung|account|konto|payment|billing|purchase|checkout|subscription|membership|signout|logout|\/gp\/(buy|cart|prime|css|your-account)|\/offers?\b)/i;
    const SEARCH_FIELDS = [
      'input[type="search"]',
      'input[name="search_query"]',
      'input[name="phrase"]',
      'input[name*="search" i]',
      'input[data-uia*="search" i]',
      'input[aria-label*="such" i]',
      'input[placeholder*="such" i]',
      'input[aria-label*="search" i]',
      'input[placeholder*="search" i]',
    ];

    function remoteUrlAllowed(value) {
      let url;
      try {
        url = new URL(value, location.href);
      } catch {
        return false;
      }
      if (!isAllowedVideoUrl(url.href) || BLOCKED_PATH.test(url.pathname)) return false;
      // amazon.de: nur der Video-Bereich, nicht der Shop.
      if (/(^|\.)amazon\.de$/i.test(url.hostname) && !url.pathname.startsWith('/gp/video')) return false;
      return true;
    }

    function deepElementFromPoint(x, y) {
      let element = document.elementFromPoint(x, y);
      while (element && element.shadowRoot) {
        const inner = element.shadowRoot.elementFromPoint(x, y);
        if (!inner || inner === element) break;
        element = inner;
      }
      return element;
    }

    function deepActiveElement() {
      let element = document.activeElement;
      while (element && element.shadowRoot && element.shadowRoot.activeElement) element = element.shadowRoot.activeElement;
      return element;
    }

    function isTextField(element) {
      if (!element || element.disabled || element.readOnly) return false;
      if (element.isContentEditable || element.tagName === 'TEXTAREA') return true;
      // Nie in Passwort-, E-Mail- oder Zahlungsfelder schreiben.
      return element.tagName === 'INPUT' && /^(text|search)$/i.test(element.type || 'text');
    }

    function labelOf(element) {
      const text = element.getAttribute('aria-label') || element.getAttribute('title') || element.value || element.textContent || '';
      return String(text).replace(/\s+/g, ' ').trim().slice(0, 160);
    }

    function closestAcrossShadow(element, selector) {
      let node = element;
      while (node) {
        const match = node.closest ? node.closest(selector) : null;
        if (match) return match;
        const root = node.getRootNode ? node.getRootNode() : null;
        node = root && root.host ? root.host : null;
      }
      return null;
    }

    function showTapMark(x, y, blocked = false) {
      const mark = document.createElement('div');
      Object.assign(mark.style, {
        position: 'fixed',
        left: `${x - 20}px`,
        top: `${y - 20}px`,
        width: '40px',
        height: '40px',
        borderRadius: '50%',
        border: `3px solid ${blocked ? '#ff6b6b' : '#ffffff'}`,
        boxShadow: '0 0 0 2px rgba(0, 0, 0, 0.35)',
        boxSizing: 'border-box',
        pointerEvents: 'none',
        zIndex: '2147483647',
      });
      document.documentElement.append(mark);
      const done = () => mark.remove();
      mark
        .animate([{ transform: 'scale(0.5)', opacity: 1 }, { transform: 'scale(1.4)', opacity: 0 }], { duration: 700, easing: 'ease-out' })
        .finished.then(done, done);
    }

    function showBlocked(x, y) {
      if (Number.isFinite(x)) showTapMark(x, y, true);
      getUi().showBanner('stream-control', {
        icon: '🔒',
        text: 'Kaufen, Leihen, Abos & Konto gehen nur direkt am PC.',
        tone: 'warn',
        timeout: 3500,
      });
      return { ok: false, error: 'BLOCKED' };
    }

    function fireClick(target, x, y) {
      const mouse = { bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y, screenX: x, screenY: y, button: 0 };
      const pointer = { ...mouse, pointerId: 1, pointerType: 'mouse', isPrimary: true };
      target.dispatchEvent(new PointerEvent('pointerover', pointer));
      target.dispatchEvent(new MouseEvent('mouseover', mouse));
      target.dispatchEvent(new PointerEvent('pointerdown', { ...pointer, buttons: 1 }));
      target.dispatchEvent(new MouseEvent('mousedown', { ...mouse, buttons: 1 }));
      const field = closestAcrossShadow(target, 'input, textarea, [contenteditable]');
      if (field && typeof field.focus === 'function') field.focus();
      target.dispatchEvent(new PointerEvent('pointerup', pointer));
      target.dispatchEvent(new MouseEvent('mouseup', mouse));
      target.dispatchEvent(new MouseEvent('click', mouse));
    }

    function remoteTap(command) {
      const x = command.x * window.innerWidth;
      const y = command.y * window.innerHeight;
      if (!remoteUrlAllowed(location.href)) return showBlocked(x, y);
      const target = deepElementFromPoint(x, y);
      if (!target) return { ok: false, error: 'NOTHING_THERE' };
      const clickable = closestAcrossShadow(
        target,
        'a[href], button, [role="button"], [role="link"], [role="menuitem"], [role="tab"], input, label, summary',
      );
      const anchor = closestAcrossShadow(target, 'a[href]');
      if (anchor && !remoteUrlAllowed(anchor.href)) return showBlocked(x, y);
      const label = labelOf(clickable || target);
      // Bei Links entscheidet das Ziel; bei Knöpfen (und kurzen Texten) die Beschriftung.
      if ((!anchor || label.length <= 40) && label.length <= 120 && BLOCKED_LABEL.test(label)) return showBlocked(x, y);
      showTapMark(x, y);
      if (anchor && anchor.target === '_blank') {
        // Neue Fenster blockiert der Browser ohne echten Klick – im selben Tab öffnen.
        location.assign(anchor.href);
        return { ok: true };
      }
      fireClick(target, x, y);
      return { ok: true };
    }

    function scrollableAncestor(element, vertical) {
      let node = element;
      while (node && node !== document.body && node !== document.documentElement) {
        if (node.nodeType === 1) {
          const style = getComputedStyle(node);
          const overflow = vertical ? style.overflowY : style.overflowX;
          const room = vertical ? node.scrollHeight - node.clientHeight : node.scrollWidth - node.clientWidth;
          if (/(auto|scroll|overlay)/.test(overflow) && room > 1) return node;
        }
        const root = node.getRootNode ? node.getRootNode() : null;
        node = node.parentElement || (root && root.host) || null;
      }
      return null;
    }

    function remoteScroll(command) {
      const x = command.x * window.innerWidth;
      const y = command.y * window.innerHeight;
      const left = command.dx * window.innerWidth;
      const top = command.dy * window.innerHeight;
      const target = deepElementFromPoint(x, y);
      const vertical = Math.abs(top) >= Math.abs(left);
      const container = target ? scrollableAncestor(target, vertical) : null;
      if (target) {
        // Manche Seiten reagieren nur aufs Mausrad (z. B. Karussells).
        target.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, deltaX: left, deltaY: top, deltaMode: 0 }));
      }
      (container || window).scrollBy({ left, top, behavior: 'smooth' });
      return { ok: true };
    }

    function findSearchField() {
      for (const selector of SEARCH_FIELDS) {
        for (const field of document.querySelectorAll(selector)) {
          const rect = field.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0 && isTextField(field)) return field;
        }
      }
      return null;
    }

    function searchUrl(text) {
      const query = encodeURIComponent(text);
      if (PLATFORM === 'youtube') return `https://www.youtube.com/results?search_query=${query}`;
      if (PLATFORM === 'netflix') return `https://www.netflix.com/search?q=${query}`;
      if (PLATFORM === 'prime' && /primevideo\.com$/i.test(location.hostname)) return `${location.origin}/search?phrase=${query}`;
      return null;
    }

    function remoteType(command) {
      if (!remoteUrlAllowed(location.href)) return showBlocked();
      const active = deepActiveElement();
      const field = isTextField(active) ? active : findSearchField();
      if (!field) {
        const url = searchUrl(command.text);
        if (!url) return { ok: false, error: 'NO_FIELD' };
        location.assign(url);
        return { ok: true, navigated: true };
      }
      field.focus();
      if (command.replace) {
        if (typeof field.select === 'function') field.select();
        else document.execCommand('selectAll');
      }
      const inserted = document.execCommand('insertText', false, command.text);
      if ('value' in field && (!inserted || !String(field.value).includes(command.text))) {
        const proto = field.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(field, command.replace ? command.text : field.value + command.text);
        field.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        field.dispatchEvent(new Event('change', { bubbles: true }));
      }
      return { ok: true };
    }

    function remoteKey(command) {
      const target = deepActiveElement() || document.body;
      const init = { key: command.key, code: command.key, bubbles: true, cancelable: true, composed: true };
      const proceed = target.dispatchEvent(new KeyboardEvent('keydown', init));
      if (command.key === 'Enter') target.dispatchEvent(new KeyboardEvent('keypress', init));
      target.dispatchEvent(new KeyboardEvent('keyup', init));
      if (!proceed) return { ok: true };
      if (command.key === 'Enter' && target.form && typeof target.form.requestSubmit === 'function') {
        try {
          target.form.requestSubmit();
        } catch {
          /* Formular lässt sich nicht absenden */
        }
      }
      if (command.key === 'Backspace' && isTextField(target)) document.execCommand('delete');
      return { ok: true };
    }

    function remote(command) {
      if (!command || typeof command.action !== 'string') return { ok: false, error: 'INVALID' };
      let result;
      switch (command.action) {
        case 'tap':
          result = remoteTap(command);
          break;
        case 'scroll':
          result = remoteScroll(command);
          break;
        case 'type':
          result = remoteType(command);
          break;
        case 'key':
          result = remoteKey(command);
          break;
        case 'back':
          history.back();
          result = { ok: true };
          break;
        case 'open':
          if (!REMOTE_HOMES[command.site]) return { ok: false, error: 'INVALID' };
          location.assign(REMOTE_HOMES[command.site]);
          result = { ok: true };
          break;
        default:
          return { ok: false, error: 'INVALID' };
      }
      setTimeout(() => send(true), 400);
      return result;
    }

    function onRuntimeMessage(message, sender, sendResponse) {
      // Nur vom eigenen Service Worker (chrome.tabs.sendMessage), nie von Webseiten.
      if (destroyed || !message || sender.id !== chrome.runtime.id || sender.tab) return false;
      if (message.type === 'wp-stream-remote') {
        let result;
        try {
          result = remote(message.command);
        } catch (error) {
          result = { ok: false, error: String((error && error.message) || error) };
        }
        sendResponse(result);
        return false;
      }
      if (message.type === 'wp-stream-status') {
        setActive(message.active === true);
        sendResponse({ ok: true, hasVideo: Boolean(video) });
        return false;
      }
      if (message.type === 'wp-stream-control') {
        control(message.command)
          .then(sendResponse)
          .catch(() => sendResponse({ ok: false, error: 'FAILED' }));
        return true;
      }
      return false;
    }

    function init() {
      chrome.runtime.onMessage.addListener(onRuntimeMessage);
      disposers.push(() => chrome.runtime.onMessage.removeListener(onRuntimeMessage));
      for (const type of ['play', 'pause', 'seeked', 'waiting', 'playing', 'durationchange']) {
        listen(document, type, onMediaEvent, true);
      }
      // Nach Reload/Folgenwechsel nachfragen, ob dieser Tab gerade gestreamt wird.
      chrome.runtime
        .sendMessage({ target: 'offscreen', type: 'stream-hello' })
        .then((response) => setActive(Boolean(response && response.active)))
        .catch(() => setActive(false));
    }

    return { init, send, isActive: () => active };
  })();

  /* ================================================================== */
  /* Periodische Aufgaben & Start                                        */
  /* ================================================================== */

  every(sendHeartbeat, CONFIG.HEARTBEAT_INTERVAL);
  every(() => {
    if (streamLink.isActive()) streamLink.send();
  }, 1000);

  every(() => {
    onUrlMaybeChanged();
    if (!video || !video.isConnected) scanForVideo();
    if (localBuffering && video && video.readyState >= 3) setLocalBuffering(false);
    if (ui && partyActive()) ui.ensureMounted();
    if (partyActive() && syncReady && !appState.room.isHost && video && !video.paused) updateSyncInfo();
  }, 1000);

  every(() => {
    if (!post({ type: 'ping' }) && !port) connectPort();
  }, CONFIG.PORT_PING_INTERVAL);

  chrome.storage.onChanged.addListener(function onStorageChange(changes, area) {
    if (destroyed) {
      chrome.storage.onChanged.removeListener(onStorageChange);
      return;
    }
    if (area === 'local' && changes.muted) sound.setMuted(changes.muted.newValue === true);
  });

  connectPort();
  streamLink.init();
  if (document.readyState === 'loading') {
    listen(document, 'DOMContentLoaded', scanForVideo, { once: true });
  } else {
    scanForVideo();
  }
})();
