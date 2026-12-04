/**
 * Watch Party – Page Script (läuft in der MAIN World von netflix.com)
 *
 * Content-Scripts leben in einer isolierten Welt und sehen `window.netflix`
 * nicht. Dieses Script wird per chrome.scripting.executeScript({ world: 'MAIN' })
 * injiziert und steuert den Netflix-Player über dessen interne API.
 * Hintergrund: Ein direktes `video.currentTime = x` wird von Netflix oft
 * überschrieben oder führt zum Fehler M7375 – die interne API seekt sauber.
 *
 * Kommunikation ausschließlich über window.postMessage:
 *   Content -> Page: { source: 'watchparty-content', id, command, args }
 *   Page -> Content: { source: 'watchparty-page', id, ok, result?, error? }
 */
(() => {
  'use strict';

  if (window.__watchPartyPageScript) return;
  window.__watchPartyPageScript = true;

  const SOURCE_IN = 'watchparty-content';
  const SOURCE_OUT = 'watchparty-page';

  function getVideoPlayerApi() {
    const api = window.netflix?.appContext?.state?.playerApp?.getAPI?.();
    return api?.videoPlayer ?? null;
  }

  function getPlayer() {
    const videoPlayer = getVideoPlayerApi();
    if (!videoPlayer) return null;
    const sessionIds = videoPlayer.getAllPlayerSessionIds?.() ?? [];
    if (!sessionIds.length) return null;
    // Die "watch"-Session ist der Hauptplayer (Vorschau-Trailer haben andere IDs).
    const sessionId = sessionIds.find((id) => String(id).startsWith('watch')) ?? sessionIds[sessionIds.length - 1];
    return videoPlayer.getVideoPlayerBySessionId?.(sessionId) ?? null;
  }

  function requirePlayer() {
    const player = getPlayer();
    if (!player) throw new Error('PLAYER_NOT_FOUND');
    return player;
  }

  const commands = {
    ping() {
      return { available: Boolean(getPlayer()) };
    },
    seek(args) {
      const ms = Math.max(0, Math.round(Number(args?.ms)));
      if (!Number.isFinite(ms)) throw new Error('INVALID_TIME');
      requirePlayer().seek(ms);
      return { ms };
    },
    play() {
      requirePlayer().play();
      return true;
    },
    pause() {
      requirePlayer().pause();
      return true;
    },
    getState() {
      const player = requirePlayer();
      return {
        currentTime: Number(player.getCurrentTime?.()) / 1000,
        duration: Number(player.getDuration?.()) / 1000,
        paused: Boolean(player.isPaused?.()),
      };
    },
  };

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const data = event.data;
    if (!data || data.source !== SOURCE_IN || typeof data.id !== 'string') return;
    const handler = commands[data.command];
    let reply;
    if (!handler) {
      reply = { ok: false, error: 'UNKNOWN_COMMAND' };
    } else {
      try {
        reply = { ok: true, result: handler(data.args) };
      } catch (error) {
        reply = { ok: false, error: String(error?.message || error) };
      }
    }
    window.postMessage({ source: SOURCE_OUT, id: data.id, ...reply }, window.location.origin);
  });

  window.postMessage({ source: SOURCE_OUT, id: 'ready', ok: true, result: { ready: true } }, window.location.origin);
})();
