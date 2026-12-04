/**
 * Watch Party – Popup
 *  - Party: Nickname, Raum erstellen/beitreten, Code kopieren
 *  - Handy-Stream: aktuellen Tab per Link/QR an Handys streamen
 *  - Server-URL konfigurieren
 * Die eigentliche Logik lebt im Service Worker bzw. im Offscreen-Dokument.
 */
(() => {
  'use strict';

  const DEFAULT_SERVER_URL = 'https://watchiwithbestie.onrender.com';
  const SUPPORTED_HOSTS = ['netflix.com', 'primevideo.com', 'amazon.de', 'youtube.com', 'hbomax.com', 'max.com'];
  const STREAM_QUALITIES = ['1440', '1080', '720'];
  const $ = (id) => document.getElementById(id);

  const els = {
    meAvatar: $('meAvatar'),
    topSub: $('topSub'),
    conn: $('conn'),
    tabParty: $('tabParty'),
    tabStream: $('tabStream'),
    streamLiveDot: $('streamLiveDot'),
    paneParty: $('pane-party'),
    paneStream: $('pane-stream'),
    tabNotice: $('tabNotice'),
    nickname: $('nickname'),
    lobby: $('lobby'),
    createBtn: $('createBtn'),
    joinForm: $('joinForm'),
    roomCode: $('roomCode'),
    joinBtn: $('joinBtn'),
    room: $('room'),
    hostBadge: $('hostBadge'),
    roomCodeDisplay: $('roomCodeDisplay'),
    copyBtn: $('copyBtn'),
    copyInviteBtn: $('copyInviteBtn'),
    userList: $('userList'),
    tabActions: $('tabActions'),
    leaveBtn: $('leaveBtn'),
    streamIntro: $('streamIntro'),
    streamSaved: $('streamSaved'),
    streamSavedLink: $('streamSavedLink'),
    streamSavedCopy: $('streamSavedCopy'),
    streamNewLink: $('streamNewLink'),
    streamFixedHint: $('streamFixedHint'),
    streamLive: $('streamLive'),
    streamQr: $('streamQr'),
    streamPill: $('streamPill'),
    streamStatusText: $('streamStatusText'),
    streamCode: $('streamCode'),
    streamLink: $('streamLink'),
    streamCopy: $('streamCopy'),
    streamLinkBaseField: $('streamLinkBaseField'),
    streamLinkBase: $('streamLinkBase'),
    streamWarn: $('streamWarn'),
    streamCount: $('streamCount'),
    streamViewers: $('streamViewers'),
    streamEmpty: $('streamEmpty'),
    streamQuality: $('streamQuality'),
    optControl: $('optControl'),
    optRemote: $('optRemote'),
    optLocalAudio: $('optLocalAudio'),
    streamStartBtn: $('streamStartBtn'),
    streamStopBtn: $('streamStopBtn'),
    streamTabHint: $('streamTabHint'),
    message: $('message'),
    settings: $('settings'),
    serverUrl: $('serverUrl'),
    saveServerBtn: $('saveServerBtn'),
    testServerBtn: $('testServerBtn'),
    serverStatus: $('serverStatus'),
  };

  let activeTab = null;
  let state = null;
  let streamState = { status: 'idle', viewers: [] };
  let streamOptions = { quality: '1080', allowControl: true, allowRemote: true, localAudio: true };
  let busy = false;
  let messageTimer = null;
  let lastQrUrl = null;
  let savedLink = null;

  function sameServer(a, b) {
    const clean = (value) => String(value || '').trim().replace(/\/+$/, '').toLowerCase();
    return clean(a) !== '' && clean(a) === clean(b);
  }

  function readSavedLink(value) {
    if (!value || typeof value !== 'object' || typeof value.viewerUrl !== 'string' || !/^https?:\/\//.test(value.viewerUrl)) return null;
    return value;
  }

  /* ---------------- Hilfsfunktionen ---------------- */

  function isSupportedUrl(value) {
    try {
      const host = new URL(value).hostname.toLowerCase();
      return SUPPORTED_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`));
    } catch {
      return false;
    }
  }

  const activeTabSupported = () => Boolean(activeTab && activeTab.url && isSupportedUrl(activeTab.url));
  const activeTabStreamable = () => Boolean(activeTab && activeTab.url && /^https?:/i.test(activeTab.url));

  function send(type, extra = {}) {
    return chrome.runtime
      .sendMessage({ type, tabId: activeTab ? activeTab.id : undefined, ...extra })
      .then((response) => response || { ok: false, message: 'Keine Antwort.' })
      .catch((error) => ({ ok: false, message: error.message || String(error) }));
  }

  function showMessage(text, tone = 'info', timeoutMs = 0) {
    clearTimeout(messageTimer);
    els.message.textContent = text;
    els.message.dataset.tone = tone;
    els.message.hidden = !text;
    if (timeoutMs > 0) messageTimer = setTimeout(() => (els.message.hidden = true), timeoutMs);
  }

  function setBusy(button, value, label) {
    busy = value;
    button.classList.toggle('loading', value);
    button.disabled = value;
    const labelNode = button.querySelector('.btn-label');
    if (labelNode) {
      if (value) {
        labelNode.dataset.original = labelNode.dataset.original || labelNode.textContent;
        if (label) labelNode.textContent = label;
      } else if (labelNode.dataset.original) {
        labelNode.textContent = labelNode.dataset.original;
      }
    }
  }

  function normalizeCode(value) {
    return value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  }

  function nicknameValue() {
    return els.nickname.value.replace(/\s+/g, ' ').trim();
  }

  function requireNickname() {
    const value = nicknameValue();
    if (value) return value;
    els.nickname.classList.remove('shake');
    void els.nickname.offsetWidth;
    els.nickname.classList.add('shake');
    els.nickname.focus();
    showMessage('Bitte gib zuerst deinen Namen ein.', 'error');
    return null;
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }

  function flashButton(button, text) {
    const original = button.dataset.originalTitle || button.title;
    button.dataset.originalTitle = original;
    button.classList.add('done');
    button.title = text;
    setTimeout(() => {
      button.classList.remove('done');
      button.title = original;
    }, 1400);
  }

  function avatarSeed(value) {
    return String(value || 'watchparty').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || 'watchparty';
  }

  /** Profilbild von picsum.photos (fester Seed pro Person), Initiale als Fallback. */
  function avatar(seed, name, className = 'avatar') {
    const node = document.createElement('span');
    node.className = className;
    node.title = name || '';
    const img = new Image();
    img.alt = '';
    img.referrerPolicy = 'no-referrer';
    img.addEventListener(
      'error',
      () => {
        img.remove();
        node.textContent = (String(name || '?').trim().charAt(0) || '?').toUpperCase();
      },
      { once: true },
    );
    img.src = `https://picsum.photos/seed/${encodeURIComponent(avatarSeed(seed))}/80/80`;
    node.append(img);
    return node;
  }

  function renderMeAvatar() {
    if (!state || !state.self) return;
    const next = avatar(state.self.clientId, nicknameValue() || state.self.nickname || 'Du', 'avatar avatar-md');
    next.id = 'meAvatar';
    els.meAvatar.replaceWith(next);
    els.meAvatar = next;
  }

  /* ---------------- Reiter ---------------- */

  function showPane(name) {
    const stream = name === 'stream';
    els.paneParty.hidden = stream;
    els.paneStream.hidden = !stream;
    els.tabParty.classList.toggle('is-active', !stream);
    els.tabStream.classList.toggle('is-active', stream);
    els.tabParty.setAttribute('aria-selected', String(!stream));
    els.tabStream.setAttribute('aria-selected', String(stream));
    chrome.storage.local.set({ popupPane: name }).catch(() => {});
  }

  /* ---------------- Party-Rendering ---------------- */

  const CONNECTION_LABELS = {
    connected: 'Verbunden',
    connecting: 'Verbinde …',
    reconnecting: 'Verbinde neu …',
    disconnected: 'Nicht verbunden',
    error: 'Server nicht erreichbar',
  };

  function renderTop() {
    const live = streamState.status === 'live' || streamState.status === 'reconnecting';
    if (live) els.topSub.textContent = `Handy-Stream läuft · ${streamState.viewers.length} Zuschauer`;
    else if (state && state.room) els.topSub.textContent = `Party ${state.room.roomCode}`;
    else els.topSub.textContent = 'Gemeinsam schauen';
    els.streamLiveDot.hidden = !live;
  }

  function render() {
    if (!state) return;
    els.conn.dataset.state = state.connection;
    els.conn.title = state.lastError || CONNECTION_LABELS[state.connection] || state.connection;
    renderTop();

    const room = state.room;
    els.lobby.hidden = Boolean(room);
    els.room.hidden = !room;
    els.serverUrl.disabled = Boolean(room);
    els.saveServerBtn.disabled = Boolean(room);

    if (!activeTabSupported() && !room) {
      els.tabNotice.hidden = false;
      els.tabNotice.textContent = 'Tipp: Öffne zuerst Netflix, Prime Video, YouTube oder HBO Max in diesem Tab – dann startet die Party direkt hier.';
    } else {
      els.tabNotice.hidden = true;
    }

    if (!room) return;

    els.roomCodeDisplay.textContent = room.roomCode;
    els.hostBadge.hidden = !room.isHost;

    const users = room.users.length ? room.users : [{ nickname: state.self.nickname, clientId: state.self.clientId, connected: true }];
    els.userList.replaceChildren(
      ...users.map((user) => {
        const item = document.createElement('li');
        item.className = `user${user.connected ? '' : ' offline'}`;
        const name = document.createElement('span');
        name.className = 'name';
        name.textContent = user.clientId === state.self.clientId ? `${user.nickname} (Du)` : user.nickname;
        item.append(avatar(user.clientId, user.nickname), name);
        if (user.clientId === room.hostClientId) {
          const tag = document.createElement('span');
          tag.className = 'tag accent';
          tag.textContent = 'Host';
          item.append(tag);
        }
        if (!user.connected) {
          const offline = document.createElement('span');
          offline.className = 'tag';
          offline.textContent = 'getrennt';
          item.append(offline);
        }
        return item;
      }),
    );

    renderTabActions(room);

    if (state.lastError && state.connection !== 'connected') showMessage(state.lastError, 'error');
    else if (els.message.dataset.tone === 'error' && state.connection === 'connected') els.message.hidden = true;
  }

  function renderTabActions(room) {
    const nodes = [];
    const makeButton = (label, className, onClick) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `btn ${className} block`;
      button.textContent = label;
      button.addEventListener('click', onClick);
      return button;
    };
    const makeHint = (text, tone = 'info') => {
      const hint = document.createElement('p');
      hint.className = `tab-hint ${tone}`;
      hint.textContent = text;
      return hint;
    };

    if (room.isPartyTab) {
      nodes.push(makeHint('Die Party läuft in diesem Tab. Viel Spaß!', 'ok'));
    } else if (room.partyTabId !== null) {
      nodes.push(makeHint('Die Party läuft in einem anderen Tab.'));
      nodes.push(
        makeButton('Zum Party-Tab wechseln', 'secondary', async () => {
          await send('popup:focus-party-tab');
          window.close();
        }),
      );
      if (activeTabSupported()) nodes.push(makeButton('Party in diesem Tab fortsetzen', 'ghost', claimHere));
    } else if (activeTabSupported()) {
      nodes.push(makeButton('Party in diesem Tab starten', 'primary', claimHere));
    } else {
      nodes.push(makeHint('Öffne Netflix, Prime Video, YouTube oder HBO Max – die Party verbindet sich automatisch, sobald ein Video läuft.'));
    }
    els.tabActions.replaceChildren(...nodes);
  }

  async function claimHere() {
    const response = await send('popup:claim-tab');
    if (response.ok) {
      state = response.state;
      render();
      showMessage('Party in diesem Tab aktiviert.', 'ok', 2500);
    } else {
      showMessage(response.message || 'Konnte die Party nicht in diesen Tab holen.', 'error');
    }
  }

  async function refresh() {
    const response = await send('popup:get-state');
    if (response && response.ok) {
      state = response.state;
      render();
    }
  }

  /* ---------------- Party-Aktionen ---------------- */

  async function createRoom() {
    if (busy) return;
    const nickname = requireNickname();
    if (!nickname) return;
    setBusy(els.createBtn, true, 'Verbinde …');
    showMessage('');
    const slowHint = setTimeout(
      () => showMessage('Der Server wacht gerade auf (kostenlose Hoster brauchen bis zu ~50 s) …', 'info'),
      4000,
    );
    const response = await send('popup:create-room', {
      nickname,
      serverUrl: els.serverUrl.value,
      tabId: activeTabSupported() ? activeTab.id : null,
    });
    clearTimeout(slowHint);
    setBusy(els.createBtn, false);
    if (!response.ok) {
      showMessage(response.message || 'Raum konnte nicht erstellt werden.', 'error');
      return;
    }
    state = response.state;
    render();
    const copied = await copyText(state.room.roomCode);
    showMessage(
      copied
        ? `Party erstellt! Code ${state.room.roomCode} ist kopiert – schick ihn deinen Freunden.`
        : `Party erstellt! Dein Code: ${state.room.roomCode}`,
      'ok',
    );
  }

  async function joinRoom(event) {
    event.preventDefault();
    if (busy) return;
    const nickname = requireNickname();
    if (!nickname) return;
    const code = normalizeCode(els.roomCode.value);
    if (code.length !== 6) {
      els.roomCode.classList.remove('shake');
      void els.roomCode.offsetWidth;
      els.roomCode.classList.add('shake');
      showMessage('Der Raum-Code hat 6 Zeichen.', 'error');
      return;
    }
    setBusy(els.joinBtn, true, '…');
    showMessage('');
    const slowHint = setTimeout(
      () => showMessage('Der Server wacht gerade auf (kostenlose Hoster brauchen bis zu ~50 s) …', 'info'),
      4000,
    );
    const response = await send('popup:join-room', {
      roomCode: code,
      nickname,
      serverUrl: els.serverUrl.value,
      tabId: activeTabSupported() ? activeTab.id : null,
    });
    clearTimeout(slowHint);
    setBusy(els.joinBtn, false);
    if (!response.ok) {
      showMessage(response.message || 'Beitritt fehlgeschlagen.', 'error');
      return;
    }
    state = response.state;
    render();
    showMessage(`Willkommen in Raum ${code}!`, 'ok', 3000);
  }

  async function leaveRoom() {
    if (busy) return;
    if (!els.leaveBtn.classList.contains('confirm')) {
      els.leaveBtn.classList.add('confirm');
      els.leaveBtn.textContent = 'Wirklich verlassen?';
      setTimeout(() => {
        els.leaveBtn.classList.remove('confirm');
        els.leaveBtn.textContent = 'Party verlassen';
      }, 3000);
      return;
    }
    els.leaveBtn.classList.remove('confirm');
    els.leaveBtn.textContent = 'Party verlassen';
    const response = await send('popup:leave-room');
    if (response.ok) {
      state = response.state;
      render();
      showMessage('Du hast die Party verlassen.', 'info', 2500);
    }
  }

  async function saveNickname() {
    const nickname = nicknameValue();
    if (!nickname) return;
    els.nickname.value = nickname;
    await send('popup:save-settings', { nickname });
    renderMeAvatar();
  }

  async function saveServer() {
    const response = await send('popup:save-settings', { serverUrl: els.serverUrl.value || DEFAULT_SERVER_URL });
    if (response.ok) {
      els.serverUrl.value = response.state.serverUrl;
      els.serverStatus.textContent = 'Gespeichert.';
      els.serverStatus.dataset.tone = 'ok';
    } else {
      els.serverStatus.textContent = response.message || 'Speichern fehlgeschlagen.';
      els.serverStatus.dataset.tone = 'error';
    }
  }

  async function testServer() {
    setBusy(els.testServerBtn, true, 'Teste …');
    els.serverStatus.textContent = '';
    const response = await send('popup:test-server', { serverUrl: els.serverUrl.value || DEFAULT_SERVER_URL });
    setBusy(els.testServerBtn, false);
    if (response.ok) {
      els.serverStatus.textContent = `Server erreichbar (${response.latency} ms, ${response.rooms} aktive Räume).`;
      els.serverStatus.dataset.tone = 'ok';
    } else {
      els.serverStatus.textContent = response.message || 'Server nicht erreichbar.';
      els.serverStatus.dataset.tone = 'error';
    }
  }

  /* ---------------- Handy-Stream ---------------- */

  const STREAM_STATUS_TEXT = {
    starting: 'Startet …',
    live: 'Live',
    reconnecting: 'Verbinde neu …',
  };

  const CONNECTION_TAGS = {
    connected: ['verbunden', 'ok'],
    connecting: ['verbindet …', 'warn'],
    new: ['verbindet …', 'warn'],
    disconnected: ['wackelt …', 'warn'],
    failed: ['fehlgeschlagen', ''],
  };

  const PATH_TAGS = { lan: 'WLAN', direct: 'Internet', relay: 'Relay' };

  function renderStreamOptions() {
    for (const button of els.streamQuality.querySelectorAll('button')) {
      button.classList.toggle('is-active', button.dataset.quality === streamOptions.quality);
    }
    els.optControl.checked = streamOptions.allowControl;
    els.optRemote.checked = streamOptions.allowRemote;
    els.optRemote.disabled = !streamOptions.allowControl;
    els.optLocalAudio.checked = streamOptions.localAudio;
  }

  function renderStream() {
    const current = streamState || { status: 'idle', viewers: [] };
    const running = ['starting', 'live', 'reconnecting'].includes(current.status);
    const hasLink = running && Boolean(current.viewerUrl);
    renderTop();

    els.streamIntro.hidden = hasLink;
    els.streamLive.hidden = !hasLink;
    // Fester Link vom letzten Mal: schon vor dem Start teilbar, solange derselbe Server benutzt wird.
    const showSaved = !running && savedLink && sameServer(savedLink.serverUrl, (state && state.serverUrl) || els.serverUrl.value);
    els.streamSaved.hidden = !showSaved;
    if (showSaved && document.activeElement !== els.streamSavedLink) els.streamSavedLink.value = savedLink.viewerUrl;
    els.streamFixedHint.hidden = !(hasLink && current.fixedLink);
    els.streamFixedHint.textContent = current.homeLink
      ? 'Dein kurzer Link – bleibt immer gleich, auch nach PC-Neustart.'
      : 'Fester Link – bleibt auch beim nächsten Mal gleich.';
    els.streamStartBtn.hidden = running;
    els.streamStopBtn.hidden = !running;
    if (!running) {
      const label = els.streamStartBtn.querySelector('.btn-label');
      label.textContent = current.status === 'ended' || current.status === 'error' ? 'Neu starten' : 'Stream starten';
      label.dataset.original = label.textContent;
    }

    if (!running) {
      els.streamTabHint.textContent = activeTabStreamable()
        ? activeTabSupported()
          ? 'Gestreamt wird dieser Tab. Tipp: danach Vollbild am PC.'
          : 'Gestreamt wird dieser Tab. Steuern per Handy klappt bei Netflix, Prime Video, YouTube & HBO Max.'
        : 'Öffne zuerst den Tab, den du streamen willst.';
      if (current.error && (current.status === 'ended' || current.status === 'error')) showMessage(current.error, 'error');
    } else {
      els.streamTabHint.textContent = current.autoQuality
        ? `Dein PC kommt nicht ganz hinterher – sendet automatisch ${current.autoQuality}p, damit es flüssig bleibt.`
        : '';
    }

    if (current.settings) {
      streamOptions = {
        quality: STREAM_QUALITIES.includes(current.settings.quality) ? current.settings.quality : streamOptions.quality,
        allowControl: current.settings.allowControl !== false,
        allowRemote: current.settings.allowRemote !== false,
        localAudio: current.settings.localAudio !== false,
      };
    }
    renderStreamOptions();
    if (!hasLink) return;

    els.streamPill.dataset.state = current.status;
    els.streamStatusText.textContent = STREAM_STATUS_TEXT[current.status] || current.status;
    els.streamCode.textContent = current.code || '------';
    if (document.activeElement !== els.streamLink) els.streamLink.value = current.viewerUrl;
    if (current.qrUrl && current.qrUrl !== lastQrUrl) {
      lastQrUrl = current.qrUrl;
      els.streamQr.src = current.qrUrl;
    }

    // Mehrere Netzwerkadressen (z. B. WLAN + LAN-Kabel): Auswahl anbieten.
    const bases = (current.links && current.links.lanBases) || [];
    els.streamLinkBaseField.hidden = bases.length < 2;
    if (bases.length >= 2) {
      const selected = current.links.selected;
      const options = bases.map((base) => {
        const option = document.createElement('option');
        option.value = base;
        option.textContent = base.replace(/^https?:\/\//, '');
        option.selected = base === selected;
        return option;
      });
      els.streamLinkBase.replaceChildren(...options);
    }

    const warnings = [];
    if (current.links && current.links.isLocal && bases.length === 0) {
      warnings.push('Kein Heimnetz gefunden – Handys können „localhost“ nicht öffnen.');
    }
    if (current.blackScreen) {
      warnings.push('Das Bild kommt schwarz an: Der Anbieter blockiert die Aufnahme (Kopierschutz). Ton & Steuerung laufen weiter.');
    }
    if (current.status === 'live' && !current.controllable && streamOptions.allowControl) {
      warnings.push('Steuerung per Handy: Starte im Tab ein Video, dann können die Handys es steuern.');
    }
    if (current.status === 'reconnecting') warnings.push('Verbindung zum Server unterbrochen – verbinde neu …');
    els.streamWarn.textContent = warnings.join(' ');
    els.streamWarn.hidden = warnings.length === 0;

    const viewers = current.viewers || [];
    els.streamCount.textContent = String(viewers.length);
    els.streamEmpty.hidden = viewers.length > 0;
    els.streamEmpty.textContent = 'Noch niemand da – QR-Code scannen lassen.';
    els.streamViewers.replaceChildren(
      ...viewers.map((viewer) => {
        const item = document.createElement('li');
        item.className = 'user';
        const name = document.createElement('span');
        name.className = 'name';
        name.textContent = viewer.name;
        item.append(avatar(viewer.avatar, viewer.name), name);
        const [label, tone] = CONNECTION_TAGS[viewer.connection] || ['…', ''];
        const tag = document.createElement('span');
        tag.className = `tag ${tone}`;
        tag.textContent = viewer.connection === 'connected' && viewer.path ? PATH_TAGS[viewer.path] || label : label;
        item.append(tag);
        const kick = document.createElement('button');
        kick.type = 'button';
        kick.className = 'icon-btn';
        kick.title = `${viewer.name} entfernen`;
        kick.setAttribute('aria-label', kick.title);
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('class', 'i');
        const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
        use.setAttribute('href', '#i-close');
        svg.append(use);
        kick.append(svg);
        kick.addEventListener('click', () => kickViewer(viewer));
        item.append(kick);
        return item;
      }),
    );
  }

  async function refreshStream() {
    const response = await send('popup:stream-state');
    if (response && response.state) {
      streamState = response.state;
      renderStream();
    }
  }

  async function startStream() {
    if (busy) return;
    if (!activeTabStreamable()) {
      showMessage('Öffne zuerst den Tab, den du streamen willst (z. B. Prime Video).', 'error');
      return;
    }
    showMessage('');
    setBusy(els.streamStartBtn, true, 'Starte …');
    let streamId;
    try {
      // Muss im Popup passieren: Der Klick erlaubt die Aufnahme genau dieses Tabs.
      streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: activeTab.id });
    } catch (error) {
      setBusy(els.streamStartBtn, false);
      showMessage(`Aufnahme nicht möglich: ${error.message || error}`, 'error');
      return;
    }
    const slowHint = setTimeout(() => showMessage('Verbinde mit dem Server …', 'info'), 3000);
    const wakeHint = setTimeout(
      () => showMessage('Server wacht gerade auf – beim ersten Start bis zu 1 Minute. Popup kann offen bleiben …', 'info'),
      10000,
    );
    const response = await send('popup:stream-start', { streamId, tabId: activeTab.id, settings: streamOptions });
    clearTimeout(slowHint);
    clearTimeout(wakeHint);
    setBusy(els.streamStartBtn, false);
    if (response.state) streamState = response.state;
    renderStream();
    if (!response.ok) {
      showMessage(response.message || 'Der Stream konnte nicht starten.', 'error');
      return;
    }
    const copied = streamState.viewerUrl ? await copyText(streamState.viewerUrl) : false;
    showMessage(copied ? 'Stream läuft! Link ist kopiert – oder QR-Code scannen.' : 'Stream läuft! QR-Code scannen lassen.', 'ok', 5000);
  }

  async function stopStream() {
    if (!els.streamStopBtn.classList.contains('confirm')) {
      els.streamStopBtn.classList.add('confirm');
      els.streamStopBtn.textContent = 'Wirklich beenden?';
      setTimeout(() => {
        els.streamStopBtn.classList.remove('confirm');
        els.streamStopBtn.textContent = 'Stream beenden';
      }, 3000);
      return;
    }
    els.streamStopBtn.classList.remove('confirm');
    els.streamStopBtn.textContent = 'Stream beenden';
    const response = await send('popup:stream-stop');
    streamState = (response && response.state) || { status: 'idle', viewers: [] };
    lastQrUrl = null;
    renderStream();
    showMessage('Stream beendet.', 'info', 2500);
  }

  async function updateStreamOptions(changes) {
    streamOptions = { ...streamOptions, ...changes };
    renderStreamOptions();
    await chrome.storage.local.set({ streamOptions });
    if (['starting', 'live', 'reconnecting'].includes(streamState.status)) {
      const response = await send('popup:stream-settings', { settings: changes });
      if (response && response.state) {
        streamState = response.state;
        renderStream();
      }
    }
  }

  async function kickViewer(viewer) {
    const response = await send('popup:stream-kick', { viewerId: viewer.id });
    showMessage(response.ok ? `${viewer.name} wurde entfernt.` : 'Entfernen fehlgeschlagen.', response.ok ? 'info' : 'error', 2500);
  }

  /* ---------------- Start ---------------- */

  function bindEvents() {
    els.tabParty.addEventListener('click', () => showPane('party'));
    els.tabStream.addEventListener('click', () => showPane('stream'));

    els.createBtn.addEventListener('click', createRoom);
    els.joinForm.addEventListener('submit', joinRoom);
    els.leaveBtn.addEventListener('click', leaveRoom);
    els.saveServerBtn.addEventListener('click', saveServer);
    els.testServerBtn.addEventListener('click', testServer);
    els.nickname.addEventListener('change', saveNickname);
    els.nickname.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        saveNickname();
        els.roomCode.focus();
      }
    });
    els.roomCode.addEventListener('input', () => {
      const position = els.roomCode.selectionStart;
      els.roomCode.value = normalizeCode(els.roomCode.value);
      els.roomCode.setSelectionRange(position, position);
    });
    els.roomCode.addEventListener('paste', (event) => {
      const text = (event.clipboardData && event.clipboardData.getData('text')) || '';
      const code = normalizeCode(text.replace(/^.*code[:\s]*/i, ''));
      if (code) {
        event.preventDefault();
        els.roomCode.value = code;
      }
    });
    els.copyBtn.addEventListener('click', async () => {
      if (!state || !state.room) return;
      const ok = await copyText(state.room.roomCode);
      flashButton(els.copyBtn, ok ? 'Kopiert!' : 'Kopieren fehlgeschlagen');
      showMessage(ok ? 'Raum-Code kopiert.' : 'Kopieren fehlgeschlagen – bitte manuell abschreiben.', ok ? 'ok' : 'error', 2000);
    });
    els.copyInviteBtn.addEventListener('click', async () => {
      if (!state || !state.room) return;
      const text = [
        'Komm in meine Watch Party!',
        `Raum-Code: ${state.room.roomCode}`,
        `Server: ${state.serverUrl}`,
        'So geht’s: Watch-Party-Extension öffnen → Server-URL eintragen → Code eingeben → Beitreten.',
      ].join('\n');
      const ok = await copyText(text);
      showMessage(ok ? 'Einladung kopiert.' : 'Kopieren fehlgeschlagen.', ok ? 'ok' : 'error', 2000);
    });

    els.streamStartBtn.addEventListener('click', startStream);
    els.streamStopBtn.addEventListener('click', stopStream);
    els.streamCopy.addEventListener('click', async () => {
      if (!streamState.viewerUrl) return;
      const ok = await copyText(streamState.viewerUrl);
      flashButton(els.streamCopy, ok ? 'Kopiert!' : 'Kopieren fehlgeschlagen');
      showMessage(ok ? 'Link kopiert.' : 'Kopieren fehlgeschlagen.', ok ? 'ok' : 'error', 2000);
    });
    els.streamLink.addEventListener('focus', () => els.streamLink.select());
    els.streamSavedLink.addEventListener('focus', () => els.streamSavedLink.select());
    els.streamSavedCopy.addEventListener('click', async () => {
      if (!savedLink) return;
      const ok = await copyText(savedLink.viewerUrl);
      flashButton(els.streamSavedCopy, ok ? 'Kopiert!' : 'Kopieren fehlgeschlagen');
      showMessage(ok ? 'Link kopiert – schick ihn einfach rum.' : 'Kopieren fehlgeschlagen.', ok ? 'ok' : 'error', 2000);
    });
    els.streamNewLink.addEventListener('click', async () => {
      if (!els.streamNewLink.classList.contains('confirm')) {
        els.streamNewLink.classList.add('confirm');
        els.streamNewLink.textContent = 'Alter Link geht dann nicht mehr – sicher?';
        setTimeout(() => {
          els.streamNewLink.classList.remove('confirm');
          els.streamNewLink.textContent = 'Neuen Link erzeugen';
        }, 3500);
        return;
      }
      els.streamNewLink.classList.remove('confirm');
      els.streamNewLink.textContent = 'Neuen Link erzeugen';
      const response = await send('popup:stream-new-link');
      if (!response.ok) {
        showMessage(response.message || 'Neuer Link nicht möglich.', 'error');
        return;
      }
      savedLink = null;
      renderStream();
      showMessage('Neuer Link kommt beim nächsten Start. Der alte gilt nicht mehr.', 'info', 3500);
    });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes.streamLink) return;
      savedLink = readSavedLink(changes.streamLink.newValue);
      renderStream();
    });
    els.streamLinkBase.addEventListener('change', () => updateStreamOptions({ linkBase: els.streamLinkBase.value }));
    els.streamQuality.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-quality]');
      if (button && STREAM_QUALITIES.includes(button.dataset.quality)) updateStreamOptions({ quality: button.dataset.quality });
    });
    els.optControl.addEventListener('change', () => updateStreamOptions({ allowControl: els.optControl.checked }));
    els.optRemote.addEventListener('change', () => updateStreamOptions({ allowRemote: els.optRemote.checked }));
    els.optLocalAudio.addEventListener('change', () => updateStreamOptions({ localAudio: els.optLocalAudio.checked }));

    chrome.runtime.onMessage.addListener((message) => {
      if (!message || typeof message.type !== 'string') return;
      if (message.type === 'state-changed') refresh();
      if (message.type === 'room-closed') showMessage(message.message, 'error');
      if (message.type === 'stream-state' && message.target === 'popup' && message.state) {
        streamState = message.state;
        renderStream();
      }
    });
  }

  async function init() {
    try {
      [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    } catch {
      activeTab = null;
    }
    const stored = await chrome.storage.local.get(['nickname', 'serverUrl', 'streamOptions', 'popupPane', 'streamLink']);
    savedLink = readSavedLink(stored.streamLink);
    els.nickname.value = stored.nickname || '';
    els.serverUrl.value = stored.serverUrl || DEFAULT_SERVER_URL;
    if (stored.streamOptions && typeof stored.streamOptions === 'object') {
      streamOptions = {
        quality: STREAM_QUALITIES.includes(stored.streamOptions.quality) ? stored.streamOptions.quality : '1080',
        allowControl: stored.streamOptions.allowControl !== false,
        allowRemote: stored.streamOptions.allowRemote !== false,
        localAudio: stored.streamOptions.localAudio !== false,
      };
    }
    bindEvents();
    renderStreamOptions();

    await Promise.all([refresh(), refreshStream()]);
    renderMeAvatar();
    const streaming = ['starting', 'live', 'reconnecting'].includes(streamState.status);
    showPane(streaming ? 'stream' : stored.popupPane === 'stream' && !(state && state.room) ? 'stream' : 'party');
    if (!els.paneParty.hidden) {
      if (!els.nickname.value) els.nickname.focus();
      else if (!state || !state.room) els.roomCode.focus();
    }
    if (state && state.serverUrl) els.serverUrl.value = state.serverUrl;
  }

  init();
})();
