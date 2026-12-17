/* Home Assistant / go2rtc best-practice MSE-over-WebSocket live video player.
   - Supports standard MediaSource (Chrome, Firefox, Edge, Desktop Safari, Android)
     AND Apple ManagedMediaSource (iPhone/iPad iOS 17.1+).
   - Chases the live edge (< 1s latency) and trims old buffer (> 14s) for long continuous viewing.
   - Auto-reconnects cleanly on cloud handover while freezing the LAST live video frame on screen.
   - Never fires Safari Range: bytes=0-1 double-requests. */
import { homeApi } from "./api";

export type MseState = "connecting" | "live" | "reconnecting" | "fallback";
export type StreamQuality = "hd" | "sd" | "eco";

export interface MseHandle {
  stop: () => void;
  getPc: () => RTCPeerConnection | null;
}

const CODECS = [
  "avc1.64002A", // H.264 High 4.2
  "avc1.640029", // H.264 High 4.1 (go2rtc canonical)
  "avc1.640028", // H.264 High 4.0 (Blink 720p)
  "avc1.64001F", // H.264 High 3.1
  "avc1.64001E", // H.264 High 3.0
  "avc1.4D0029", // H.264 Main 4.1
  "avc1.4D401F", // H.264 Main 3.1 (Blink 720p)
  "avc1.4D001F", // H.264 Main 3.1 (constrained=0)
  "avc1.4D401E", // H.264 Main 3.0 (480p SD)
  "avc1.4D001E", // H.264 Main 3.0 (constrained=0)
  "avc1.42E01F", // H.264 Constrained Baseline 3.1
  "avc1.42E01E", // H.264 Constrained Baseline 3.0
  "avc1.420029",
  "avc1.42001E", // H.264 Baseline 3.0 (480p/360p zerolatency)
  "mp4a.40.2",   // AAC-LC
];

type MsCtor = typeof MediaSource;

function getMediaSourceCtor(): { ctor: MsCtor; managed: boolean } | null {
  const w = window as unknown as { MediaSource?: MsCtor; ManagedMediaSource?: MsCtor };
  if (w.MediaSource && typeof w.MediaSource.isTypeSupported === "function") {
    return { ctor: w.MediaSource, managed: false };
  }
  if (w.ManagedMediaSource && typeof w.ManagedMediaSource.isTypeSupported === "function") {
    return { ctor: w.ManagedMediaSource, managed: true };
  }
  return null;
}

export function startGo2rtcMse(
  homeId: string,
  entityId: string,
  video: HTMLVideoElement,
  onState: (state: MseState, detail?: string) => void,
  startDelayMs = 0,
  quality: StreamQuality = "hd",
): MseHandle {
  const msInfo = getMediaSourceCtor();
  if (!msInfo) {
    // Legacy iOS < 17.1 without ManagedMediaSource -> trigger clean MJPEG fallback
    onState("fallback", "MSE non supporté");
    return { stop: () => {}, getPc: () => null };
  }

  let closed = false;
  let ws: WebSocket | null = null;
  let ms: MediaSource | null = null;
  let sb: SourceBuffer | null = null;
  let objUrl: string | null = null;
  let retryTimer: number | null = null;
  let delayTimer: number | null = null;
  let chaseTimer: number | null = null;
  let everPlayed = false;
  let retryCount = 0;
  let queue: Uint8Array[] = [];
  let queuedBytes = 0;
  let lastDataAt = 0;
  let unbindVideoEvents: (() => void) | null = null;

  const markLiveIfReady = () => {
    if (closed) return;
    if (video.paused && sb && sb.buffered.length > 0) {
      try {
        const end = sb.buffered.end(sb.buffered.length - 1);
        if (video.currentTime < sb.buffered.start(0)) video.currentTime = Math.max(sb.buffered.start(0), end - 0.25);
      } catch { /* noop */ }
      void video.play().catch(() => { /* autoplay guard */ });
    }
    if (video.videoWidth > 0 && video.readyState >= 2) {
      everPlayed = true;
      retryCount = 0;
      onState("live");
    }
  };

  const cleanupConn = (releaseVideo: boolean) => {
    if (unbindVideoEvents) { unbindVideoEvents(); unbindVideoEvents = null; }
    if (chaseTimer != null) { window.clearInterval(chaseTimer); chaseTimer = null; }
    if (ws) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      try { ws.close(); } catch { /* noop */ }
      ws = null;
    }
    queue = [];
    queuedBytes = 0;
    sb = null;
    if (ms) {
      try { if (ms.readyState === "open") ms.endOfStream(); } catch { /* noop */ }
      ms = null;
    }
    try { video.playbackRate = 1.0; } catch { /* noop */ }
    if (releaseVideo) {
      video.pause();
      video.removeAttribute("src");
      try { video.load(); } catch { /* noop */ }
      if (objUrl) { URL.revokeObjectURL(objUrl); objUrl = null; }
    }
  };

  const scheduleReconnect = (reason?: string, fastMs?: number) => {
    if (closed) return;
    cleanupConn(false); // Keep the last decoded video frame visible (NO flash to stale thumbnail!)
    retryCount += 1;
    // Only switch to MJPEG when browser lacks MSE; on Blink 307 Sync busy, retry gently in place
    const backoff = fastMs != null
      ? fastMs
      : !everPlayed && retryCount >= 4
      ? Math.min(14000, 3200 * Math.min(retryCount, 4))
      : Math.min(6000, 650 * Math.min(retryCount, 5));
    onState(everPlayed ? "reconnecting" : "connecting", reason);
    retryTimer = window.setTimeout(() => {
      retryTimer = null;
      if (!closed) connect();
    }, backoff);
  };

  const pump = () => {
    if (closed || !sb || sb.updating || !ms || ms.readyState !== "open") return;
    // Trim old media buffer past 14s behind live edge so memory stays flat forever
    try {
      if (sb.buffered.length > 0) {
        const start = sb.buffered.start(0);
        const end = sb.buffered.end(sb.buffered.length - 1);
        if (end - start > 16 && video.currentTime > start + 4) {
          const cutTo = Math.max(start, Math.min(end - 10, video.currentTime - 2));
          if (cutTo > start + 1) {
            sb.remove(start, cutTo);
            return;
          }
        }
      }
    } catch { /* noop */ }

    const next = queue.shift();
    if (!next) return;
    queuedBytes -= next.byteLength;
    try {
      sb.appendBuffer(next as unknown as BufferSource);
    } catch (err) {
      // QuotaExceededError or decode hiccup -> clear old buffer or reconnect cleanly
      const name = (err as { name?: string })?.name || "";
      if (name === "QuotaExceededError" && sb.buffered.length > 0) {
        queue.unshift(next);
        queuedBytes += next.byteLength;
        try {
          sb.remove(sb.buffered.start(0), Math.max(sb.buffered.start(0) + 1, sb.buffered.end(0) - 3));
        } catch {
          scheduleReconnect("Mémoire tampon saturée");
        }
      } else {
        scheduleReconnect("Réinitialisation décodeur");
      }
    }
  };

  const connect = () => {
    if (closed) return;
    cleanupConn(false);
    onState(everPlayed ? "reconnecting" : "connecting");

    const supported = CODECS.filter((c) => msInfo.ctor.isTypeSupported(`video/mp4; codecs="${c}"`));
    if (!supported.length) {
      onState("fallback", "Codec H.264 MSE indisponible");
      return;
    }

    const nextMs = new msInfo.ctor();
    ms = nextMs;
    video.muted = true;
    video.defaultMuted = true;
    video.playsInline = true;
    video.autoplay = true;
    video.setAttribute("muted", "");
    video.setAttribute("playsinline", "");
    video.setAttribute("webkit-playsinline", "");
    if (msInfo.managed) {
      (video as HTMLVideoElement & { disableRemotePlayback?: boolean }).disableRemotePlayback = true;
      video.setAttribute("disableremoteplayback", "");
    }
    const onVideoReady = () => markLiveIfReady();
    video.addEventListener("loadeddata", onVideoReady);
    video.addEventListener("canplay", onVideoReady);
    video.addEventListener("playing", onVideoReady);
    unbindVideoEvents = () => {
      video.removeEventListener("loadeddata", onVideoReady);
      video.removeEventListener("canplay", onVideoReady);
      video.removeEventListener("playing", onVideoReady);
    };
    const prevUrl = objUrl;
    objUrl = URL.createObjectURL(nextMs);

    const onSourceOpen = () => {
      if (closed || ms !== nextMs) return;
      if (prevUrl) URL.revokeObjectURL(prevUrl);
      const proto = location.protocol === "https:" ? "wss:" : "ws:";
      const qStr = quality !== "hd" ? `?q=${encodeURIComponent(quality)}` : "";
      const wsUrl = `${proto}//${location.host}${homeApi(homeId, `/ha/camera/${encodeURIComponent(entityId)}/mse`)}${qStr}`;
      const sock = new WebSocket(wsUrl);
      sock.binaryType = "arraybuffer";
      ws = sock;
      lastDataAt = Date.now();

      sock.onopen = () => {
        if (closed || ws !== sock) return;
        sock.send(JSON.stringify({ type: "mse", value: supported.join(",") }));
      };

      sock.onmessage = (ev) => {
        if (closed || ws !== sock || ms !== nextMs || nextMs.readyState !== "open") return;
        lastDataAt = Date.now();
        if (typeof ev.data === "string") {
          let msg: { type?: string; value?: string };
          try { msg = JSON.parse(ev.data) as { type?: string; value?: string }; } catch { return; }
          if (msg.type === "mse" && msg.value && !sb) {
            try {
              const mime = msg.value;
              // Guard: NEVER lock onto an audio-only go2rtc offer (missing avc1) which stalls video forever!
              if (!/avc1|hev1|hvc1|vp09|av01/i.test(mime)) {
                scheduleReconnect("Attente image clé vidéo…", 450);
                return;
              }
              if (!msInfo.ctor.isTypeSupported(mime)) {
                scheduleReconnect(`Mime non supporté: ${mime}`);
                return;
              }
              sb = nextMs.addSourceBuffer(mime);
              sb.mode = "segments";
              sb.addEventListener("updateend", () => {
                if (closed) return;
                markLiveIfReady();
                pump();
              });
              pump();
            } catch {
              scheduleReconnect("Initialisation SourceBuffer");
            }
          } else if (msg.type === "error") {
            scheduleReconnect(msg.value || "Flux occupé");
          }
          return;
        }

        const chunk = new Uint8Array(ev.data as ArrayBuffer);
        if (!chunk.byteLength) return;
        // Backpressure cap: if browser decode falls > 4 MB behind, drop queued non-init chunks or reconnect
        if (queuedBytes + chunk.byteLength > 4_000_000) {
          scheduleReconnect("Resynchronisation direct");
          return;
        }
        queue.push(chunk);
        queuedBytes += chunk.byteLength;
        pump();
      };

      sock.onerror = () => {
        if (!closed && ws === sock) scheduleReconnect("Connexion interrompue");
      };
      sock.onclose = () => {
        if (!closed && ws === sock) scheduleReconnect("Renouvellement flux");
      };

      // Chase live edge gently & watch for stalled upstream (> 24s silent)
      chaseTimer = window.setInterval(() => {
        if (closed || !sb) return;
        const silentMs = Date.now() - lastDataAt;
        if (silentMs > 24_000) {
          scheduleReconnect("Relance flux silencieux");
          return;
        }
        try {
          if (video.videoWidth > 0 && video.readyState >= 2 && !everPlayed) {
            everPlayed = true;
            retryCount = 0;
            onState("live");
          }
          if (sb.buffered.length > 0 && !video.paused) {
            const start = sb.buffered.start(0);
            const end = sb.buffered.end(sb.buffered.length - 1);
            const lag = end - video.currentTime;
            if (video.currentTime < start) {
              video.currentTime = Math.max(start, end - 0.45);
              if (video.playbackRate !== 1.0) video.playbackRate = 1.0;
            } else if (lag > 5.0) {
              // Hard jump only on genuine stall (>5s); otherwise glide smoothly with zero stutter!
              video.currentTime = end - 0.55;
              if (video.playbackRate !== 1.0) video.playbackRate = 1.0;
            } else if (lag > 1.9) {
              if (video.playbackRate !== 1.08) video.playbackRate = 1.08;
            } else if (lag > 1.15) {
              if (video.playbackRate !== 1.03) video.playbackRate = 1.03;
            } else if (lag <= 0.85 && video.playbackRate !== 1.0) {
              video.playbackRate = 1.0;
            }
          }
        } catch { /* noop */ }
      }, 1_000);
    };

    nextMs.addEventListener("sourceopen", onSourceOpen, { once: true });
    video.src = objUrl;
    void video.play().catch(() => { /* autoplay guard */ });
  };

  if (startDelayMs > 0) {
    onState("connecting");
    delayTimer = window.setTimeout(() => {
      delayTimer = null;
      if (!closed) connect();
    }, startDelayMs);
  } else {
    connect();
  }

  return {
    stop: () => {
      if (closed) return;
      closed = true;
      if (delayTimer != null) { window.clearTimeout(delayTimer); delayTimer = null; }
      if (retryTimer != null) { window.clearTimeout(retryTimer); retryTimer = null; }
      cleanupConn(true);
    },
    getPc: () => null,
  };
}
