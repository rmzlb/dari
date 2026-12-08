/* Cameras page: live WebRTC streams for Home Assistant cameras (Nest, etc.) + local go2rtc relay.
   WebRTC sessions run ONLY while this page is active and the browser tab is visible; leaving the
   page or hiding the tab immediately closes the WebSocket so HA tears down the cloud stream. */
import { getJSON, homeApi, send } from "./api";
import { CameraStudio, renderAiOverlayHtml, type CameraConfig, type StudioTab } from "./camera-studio";
import { HaFlow } from "./ha-flow";
import { startGo2rtcMse, type StreamQuality } from "./mse-player";
import { pinButton, placementOf, PlaceTwin } from "./place";
import { activeHa, activeHome, canManage, canManagePrimary, isPrimary, loadCameras, loadHa, S, type Page, type Topic } from "./store";
import type { CameraPublic, HaEntity, LanScanResponse, NotificationItem, NotificationsResponse } from "./types";
import { esc, ic, say, val } from "./ui";

type Mode = "mp4" | "mjpeg" | "snap";
const CAM_DRIVERS: [handler: string, name: string, local: boolean][] = [["blink", "Blink", false], ["reolink", "Reolink", true], ["tplink", "Tapo", true]];

interface RtcHandle {
  stop: () => void;
  getPc: () => RTCPeerConnection | null;
}

function startHaWebRtc(
  homeId: string,
  entityId: string,
  video: HTMLVideoElement,
  onState: (state: "connecting" | "live" | "fallback", detail?: string) => void,
): RtcHandle {
  let closed = false;
  let ws: WebSocket | null = null;
  let pc: RTCPeerConnection | null = null;
  let sessionId: string | null = null;
  const pendingCands: RTCIceCandidateInit[] = [];
  let gatherTimer: number | null = null;

  const stop = () => {
    if (closed) return;
    closed = true;
    if (gatherTimer != null) { window.clearTimeout(gatherTimer); gatherTimer = null; }
    try { ws?.close(); } catch { /* noop */ }
    try { pc?.close(); } catch { /* noop */ }
    ws = null;
    pc = null;
    video.pause();
    video.srcObject = null;
  };

  onState("connecting");
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const wsUrl = `${proto}//${location.host}${homeApi(homeId, `/ha/camera/${encodeURIComponent(entityId)}/webrtc`)}`;
  ws = new WebSocket(wsUrl);

  const sendCand = (cand: RTCIceCandidateInit) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (!sessionId) { pendingCands.push(cand); return; }
    ws.send(JSON.stringify({ type: "candidate", session_id: sessionId, candidate: cand }));
  };

  ws.onerror = () => { if (!closed) { stop(); onState("fallback", "WebSocket indisponible"); } };
  ws.onclose = () => { if (!closed && !video.srcObject) { stop(); onState("fallback"); } };

  ws.onmessage = async (ev) => {
    if (closed) return;
    let msg: Record<string, unknown>;
    try { msg = JSON.parse(String(ev.data)) as Record<string, unknown>; } catch { return; }
    const type = String(msg.type ?? "");

    if (type === "error") {
      stop();
      onState("fallback", String(msg.message ?? "WebRTC non supporté"));
      return;
    }

    if (type === "config") {
      try {
        const cfg = (msg.config ?? {}) as { configuration?: RTCConfiguration; dataChannel?: string };
        const rtcCfg: RTCConfiguration = cfg.configuration?.iceServers?.length
          ? cfg.configuration
          : { iceServers: [{ urls: "stun:stun.l.google.com:19302" }] };
        pc = new RTCPeerConnection(rtcCfg);
        const media = new MediaStream();
        video.srcObject = media;

        pc.ontrack = (e) => {
          try {
            const rx = e.receiver as RTCRtpReceiver & { playoutDelayHint?: number };
            if (rx && "playoutDelayHint" in rx) rx.playoutDelayHint = 0;
          } catch { /* noop */ }
          if (e.streams?.[0]) {
            video.srcObject = e.streams[0];
          } else {
            media.addTrack(e.track);
          }
          void video.play().catch(() => { /* autoplay guard */ });
          onState("live");
        };

        pc.onconnectionstatechange = () => {
          if (!pc || closed) return;
          if (pc.connectionState === "connected") onState("live");
          else if (pc.connectionState === "failed") { stop(); onState("fallback", "Connexion WebRTC interrompue"); }
        };

        // Google Nest SDM strictly requires audio + video recvonly transceivers + dataChannel
        pc.addTransceiver("audio", { direction: "recvonly" });
        const vtx = pc.addTransceiver("video", { direction: "recvonly" });
        // Prefer native hardware H.264 High profile (e.g. Nest 1080p) while keeping all fallback codecs intact
        try {
          const caps = RTCRtpReceiver.getCapabilities?.("video");
          if (caps?.codecs?.length && typeof vtx.setCodecPreferences === "function") {
            const isH264High = (c: { mimeType: string; sdpFmtpLine?: string }) =>
              c.mimeType.toLowerCase() === "video/h264" && (c.sdpFmtpLine || "").toLowerCase().includes("profile-level-id=6400");
            const isH264 = (c: { mimeType: string }) => c.mimeType.toLowerCase() === "video/h264";
            const isRtx = (c: { mimeType: string }) => c.mimeType.toLowerCase() === "video/rtx";
            // Keep each codec with its immediately following rtx companion (RFC 4588)
            const groups: (typeof caps.codecs)[] = [];
            for (let i = 0; i < caps.codecs.length; i++) {
              const cur = caps.codecs[i];
              if (i + 1 < caps.codecs.length && isRtx(caps.codecs[i + 1])) {
                groups.push([cur, caps.codecs[i + 1]]);
                i++;
              } else {
                groups.push([cur]);
              }
            }
            const grank = (g: typeof caps.codecs) => (isH264High(g[0]) ? 0 : isH264(g[0]) ? 1 : 2);
            const ordered = groups.sort((a, b) => grank(a) - grank(b)).flat();
            vtx.setCodecPreferences(ordered);
          }
        } catch { /* browser rejected preference ordering — keep default */ }
        pc.createDataChannel(cfg.dataChannel || "dataSendChannel");

        let offerSent = false;
        const sendOffer = () => {
          if (offerSent || closed || !pc?.localDescription || !ws || ws.readyState !== WebSocket.OPEN) return;
          offerSent = true;
          if (gatherTimer != null) { window.clearTimeout(gatherTimer); gatherTimer = null; }
          ws.send(JSON.stringify({ type: "offer", offer: pc.localDescription.sdp }));
        };

        pc.onicecandidate = (e) => {
          if (closed) return;
          if (e.candidate) {
            if (offerSent) sendCand(e.candidate.toJSON());
          } else {
            sendOffer();
          }
        };

        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        if (pc.iceGatheringState === "complete") {
          sendOffer();
        } else {
          gatherTimer = window.setTimeout(sendOffer, 2200);
        }
      } catch (err) {
        stop();
        onState("fallback", String(err));
      }
      return;
    }

    if (type === "session" && typeof msg.sessionId === "string") {
      sessionId = msg.sessionId;
      while (pendingCands.length) sendCand(pendingCands.shift()!);
      return;
    }

    if (type === "answer" && typeof msg.answer === "string" && pc) {
      try {
        await pc.setRemoteDescription({ type: "answer", sdp: msg.answer });
      } catch (err) {
        stop();
        onState("fallback", String(err));
      }
      return;
    }

    if (type === "candidate" && msg.candidate && pc) {
      try {
        await pc.addIceCandidate(msg.candidate as RTCIceCandidateInit);
      } catch { /* ignore late candidates */ }
    }
  };

  return { stop, getPc: () => pc };
}

export class CamerasPage implements Page {
  private root!: HTMLElement;
  private modes: Record<string, Mode> = {};
  private pausedRtc: Record<string, boolean> = {};
  private wallMode: "live" | "auto" | "pause" = (() => {
    const saved = localStorage.getItem("dari_cams_wall_mode");
    return saved === "live" ? "live" : "auto";
  })();
  private pendingArrivalPeek = false;
  private get allPaused(): boolean { return this.wallMode === "pause"; }
  private set allPaused(v: boolean) { this.wallMode = v ? "pause" : "live"; localStorage.setItem("dari_cams_wall_mode", this.wallMode); }
  private autoSlept = false;
  private camConfigs = new Map<string, CameraConfig>();
  private evSource: EventSource | null = null;
  private evSourceHome = "";
  private alertTimers = new Map<string, number>();
  private pendingDeepEvent: number | null = null;
  private pendingRouteSlug: string | null = null;
  private pendingRouteTab: StudioTab = "live";
  private lbShowBoxes = true;
  private lbMode: "video" | "image" = "video";
  private peekUntil = 0;
  private peekDone = false;
  private peekTimer: number | null = null;
  private frozenPosters = new Map<string, string>();
  private armBannerDismissed = sessionStorage.getItem("dari_hide_arm_banner") === "1";
  private streamQuality: StreamQuality = (() => {
    const v = localStorage.getItem("dari_cam_quality");
    return v === "sd" || v === "eco" ? v : "hd";
  })();
  private rtcSessions = new Map<string, RtcHandle>();
  private hideTimer: number | null = null;
  private lastActiveAt = Date.now();
  private idleWarned = false;
  private timers: number[] = [];
  private scan: LanScanResponse | null = null;
  private drawn = "";
  private evItems: NotificationItem[] = [];
  private evDays = 90;
  private evType = "all";
  private evQuery = "";
  private lbIdx = -1;
  private lbFiltered: NotificationItem[] = [];
  private selectedCam: string | null = null;
  private activeBlinkLive: string | null = null;
  private blinkCardTimer: number | null = null;
  private showTwin = true;
  private showAdd = false;
  private mediaBust = Date.now();
  private studio: CameraStudio | null = null;
  private flow!: HaFlow;
  private pt: PlaceTwin | null = null;

  mount(root: HTMLElement): void {
    this.root = root;
    const admin = isPrimary() && canManagePrimary();
    root.innerHTML = `
      <section class="ca">
        <section class="zone ca-hero" data-b="hero-wrap">
          <div class="ca-hero-info">
            <div class="ca-hero-top">
              <span class="ca-eyebrow" data-b="eyebrow">Surveillance</span>
              <h1>Caméras</h1>
              <span class="ca-head-sub" data-b="hcap">Chargement…</span>
            </div>
            <div class="ca-head-r" data-b="head-acts"></div>
            <div class="ca-map-list" data-b="map-list"></div>
          </div>
          <div class="ca-hero-plan" data-b="twin-wrap">
            <div class="en-twin ca-twin" data-b="twin"></div>
          </div>
        </section>
        <div data-b="arm-banner" hidden></div>
        <div class="ca-add-bar" data-b="add-wrap" hidden></div>
        <div class="ca-nav-row"><div class="cam-tabs" data-b="cam-tabs" hidden></div><div class="ca-peek" data-b="peek-bar" hidden></div></div>
        <div data-b="studio-host" hidden></div>
        <div class="cams" data-b="grid"></div>
        <div class="ca-toast-wrap" data-b="toasts" aria-live="polite"></div>
        <section class="zone ca-ev" id="cam-events" data-b="events-sec">
          <div class="ca-ev-hd">
            <div>
              <span class="cap">${ic("bell", 13)} Événements capturés · 90 jours</span>
              <small class="dm-store-sub" data-b="ev-sub">Photos et clips vidéo archivés automatiquement</small>
            </div>
            <div class="dm-search-wrap">
              ${ic("search", 14)}
              <input class="dm-search" data-f="ev-q" type="search" placeholder="Rechercher : personne, chien, voiture, caméra…" autocomplete="off" spellcheck="false" />
            </div>
          </div>
          <div class="ca-ev-bar">
            <div class="dm-pills" data-b="ev-types">
              <button type="button" class="dm-pill on" data-evt="all">Tous</button>
              <button type="button" class="dm-pill" data-evt="personne">Personne</button>
              <button type="button" class="dm-pill" data-evt="animal">Animal</button>
              <button type="button" class="dm-pill" data-evt="vehicule">Véhicule</button>
              <button type="button" class="dm-pill" data-evt="mouvement">Mouvement</button>
              <button type="button" class="dm-pill" data-evt="son">Sonnette</button>
              <button type="button" class="dm-pill" data-evt="batterie">Batterie</button>
            </div>
            <div class="seg sm" data-b="ev-days">
              <button type="button" data-evd="1" aria-pressed="false">24 h</button>
              <button type="button" data-evd="7" aria-pressed="false">7 j</button>
              <button type="button" data-evd="30" aria-pressed="false">30 j</button>
              <button type="button" data-evd="90" aria-pressed="true">3 mois</button>
            </div>
          </div>
          <div data-b="ev-grid"></div>
        </section>
        <dialog class="wz nf-lb" data-b="ev-lb" aria-label="Événement caméra">
          <div class="nf-lb-hd">
            <div><b data-b="lb-t"></b><small class="nf-lb-sub" style="margin:2px 0 0" data-b="lb-s"></small></div>
            <div class="dm-hd-acts">
              <div class="seg sm" data-b="lb-sw" hidden>
                <button type="button" data-lbm="video" aria-pressed="true">Vidéo</button>
                <button type="button" data-lbm="image" aria-pressed="false">Photo IA</button>
              </div>
              <button type="button" class="btn sm on-green" data-act="lb-box" hidden title="Afficher/masquer le cadre vert IA sur la vidéo">Cadre IA</button>
              <button type="button" class="btn sm" data-act="lb-trig" hidden title="Aller au moment exact de la détection">⌖ Pic</button>
              <button type="button" class="btn sm" data-act="lb-prev" aria-label="Précédent">←</button>
              <button type="button" class="btn sm" data-act="lb-next" aria-label="Suivant">→</button>
              <a class="btn sm" data-b="lb-dl" download>Télécharger</a>
              <button type="button" class="btn sm" data-act="lb-del">Supprimer</button>
              <button type="button" class="ibtn" data-act="lb-close" aria-label="Fermer">${ic("x", 15)}</button>
            </div>
          </div>
          <div class="nf-lb-stage" data-b="lb-stage"></div>
        </dialog>
        ${admin ? `<details class="zone ca-setup">
          <summary><span class="cap">${ic("plus", 14)} Ajouter un flux local</span>${ic("chevD", 15)}</summary>
          <div class="form">
            <label>Nom<input data-f="name" placeholder="Entrée" /></label>
            <label>Zone<input data-f="loc" value="Extérieur" /></label>
            <label>Protocole<select data-f="kind"><option value="rtsp">RTSP</option><option value="tapo">Tapo</option><option value="onvif">ONVIF</option><option value="mjpeg">HTTP / MJPEG</option></select></label>
            <label class="wide">URL locale<input data-f="url" placeholder="rtsp://compte:mdp@192.168.1.42:554/stream1" autocomplete="off" spellcheck="false" /></label>
            <label>Alimentation IA<select data-f="pmode"><option value="always_on">Secteur / PoE · Frigate 24h/24</option><option value="battery_pir">Batterie · Réveil PIR 45 s</option><option value="none">Direct seul (sans Frigate IA)</option></select></label>
            <div class="acts"><button type="button" class="btn pri" data-act="add">Connecter</button><button type="button" class="btn" data-act="scan">${ic("search", 14)} Scanner le LAN</button><span class="msg" data-b="msg"></span></div>
          </div>
          <div data-b="scan"></div>
        </details>` : ""}
      </section>`;
    root.addEventListener("click", this.onClick);
    root.addEventListener("change", this.onChange);
    root.addEventListener("input", this.onInput);
    document.addEventListener("keydown", this.onKey);
    document.addEventListener("visibilitychange", this.onVisibility);
    window.addEventListener("pointerdown", this.onActivity, { passive: true });
    window.addEventListener("pointermove", this.onActivity, { passive: true });
    window.addEventListener("keydown", this.onActivity, { passive: true });
    window.addEventListener("wheel", this.onActivity, { passive: true });
    window.addEventListener("touchstart", this.onActivity, { passive: true });
    this.timers.push(window.setInterval(() => this.checkIdleBattery(), 5_000));
    this.readHashIntent();
    this.peekTimer = window.setInterval(() => this.tickPeek(), 1_000);
    if (this.wallMode === "auto" && !this.pendingRouteSlug) {
      this.pendingArrivalPeek = true;
      this.peekUntil = Date.now() + 35_000;
      this.peekDone = false;
    }
    this.timers.push(window.setInterval(() => { if (!document.hidden) void this.refreshCardQuality(); }, 2_500));
    this.pt = new PlaceTwin(root.querySelector<HTMLElement>('[data-b="twin"]')!, "camera");
    this.flow = new HaFlow(S.homeId, () => loadHa());
    this.timers.push(window.setInterval(() => this.refreshSnapshots(), 45_000));
    if (!isPrimary()) this.timers.push(window.setInterval(() => loadHa(), 60_000));
    root.addEventListener("pointerenter", this.onCardHoverIn, true);
    root.addEventListener("pointerleave", this.onCardHoverOut, true);
    this.render();
    void this.loadCamConfigs();
    void this.loadEvents();
    this.connectCamSse();
  }

  private camSlug(entityId: string): string {
    const raw = entityId.replace(/^camera\./i, "").toLowerCase();
    const dup = raw.match(/^([a-z0-9_]+)_camera_\1$/);
    return dup ? dup[1] : raw;
  }

  private findCamBySlug(slug: string): string | null {
    const want = decodeURIComponent(slug).trim().toLowerCase();
    if (!want) return null;
    for (const c of this.haCams()) {
      const eid = c.entity_id.toLowerCase();
      if (eid === want || eid === `camera.${want}` || this.camSlug(eid) === want) return c.entity_id;
    }
    return null;
  }

  private parseCamHash(): { slug: string | null; tab: StudioTab; eventId: number | null } {
    const h = location.hash.replace(/^#/, "");
    const [pathPart, qs = ""] = h.split("?");
    const segs = pathPart.split("/").filter(Boolean);
    const slug = segs[0] === "cameras" && segs[1] ? decodeURIComponent(segs[1]) : null;
    const rawTab = segs[0] === "cameras" && segs[2] ? segs[2].toLowerCase() : "live";
    const tab: StudioTab = (["live", "zones", "triggers", "events"].includes(rawTab) ? rawTab : "live") as StudioTab;
    const mEv = qs.match(/(?:^|&)event=(\d+)/);
    return { slug, tab, eventId: mEv ? Number(mEv[1]) : null };
  }

  private readHashIntent(): void {
    const r = this.parseCamHash();
    this.pendingRouteSlug = r.slug;
    this.pendingRouteTab = r.tab;
    this.pendingDeepEvent = r.eventId;
  }

  private updateBreadcrumb(camName?: string | null): void {
    const el = document.querySelector<HTMLElement>('[data-b="cur-sec"]');
    if (el && S.section === "cameras") {
      el.textContent = camName ? `Caméras / ${camName}` : "Caméras";
    }
  }

  private syncHash(push = false, evOverride?: number | null): void {
    if (S.section !== "cameras") return;
    let next = "#cameras";
    if (this.selectedCam) {
      next = `#cameras/${encodeURIComponent(this.camSlug(this.selectedCam))}`;
      const tab = this.studio?.getTab() ?? "live";
      if (tab !== "live") next += `/${tab}`;
      const evId = evOverride !== undefined ? evOverride : (this.studio?.getReplayEventId() ?? null);
      if (evId != null) next += `?event=${evId}`;
    } else if (evOverride != null) {
      next = `#cameras?event=${evOverride}`;
    }
    if (location.hash === next) return;
    if (push) history.pushState(null, "", location.pathname + next);
    else history.replaceState(null, "", location.pathname + next);
  }

  onRoute(): void {
    const r = this.parseCamHash();
    if (!r.slug) {
      if (this.studio || this.selectedCam) {
        this.closeStudio(false, true);
        this.startActiveRtc();
      }
      this.updateBreadcrumb(null);
      if (r.eventId != null) {
        const idx = this.lbFiltered.findIndex((x) => x.id === r.eventId);
        if (idx !== -1) this.openLightbox(idx);
        else this.pendingDeepEvent = r.eventId;
      } else {
        const dlg = this.root.querySelector<HTMLDialogElement>('[data-b="ev-lb"]');
        if (dlg?.open) dlg.close();
      }
      return;
    }
    const eid = this.findCamBySlug(r.slug);
    if (!eid) {
      this.pendingRouteSlug = r.slug;
      this.pendingRouteTab = r.tab;
      this.pendingDeepEvent = r.eventId;
      return;
    }
    const dlg = this.root.querySelector<HTMLDialogElement>('[data-b="ev-lb"]');
    if (dlg?.open) dlg.close();
    this.openStudio(eid, { tab: r.tab, eventId: r.eventId, skipUrl: true });
    this.ensureLiveStarted(eid);
  }

  private ensureLiveStarted(eid: string): void {
    if (this.supportsRtc(eid)) {
      this.pausedRtc[eid] = false;
      const pb = this.studio?.getPauseBtn();
      if (pb) pb.textContent = "Pause";
      if (!this.rtcSessions.has(eid)) this.startOneRtc(eid);
    }
  }

  update(t: Topic): void {
    if (t === "cameras" || t === "ha" || t === "snap" || t === "placements" || t === "homes") this.render();
    if (t === "notifs" || t === "home") void this.loadEvents();
    if (t === "home") { this.pausedRtc = {}; this.frozenPosters.clear(); if (this.wallMode === "auto" && !this.selectedCam) { this.pendingArrivalPeek = true; this.peekUntil = Date.now() + 35_000; } void this.loadCamConfigs(); this.connectCamSse(); }
    if (t === "homes" || t === "home") this.pt?.refresh();
  }

  unmount(): void {
    if (this.hideTimer != null) { window.clearTimeout(this.hideTimer); this.hideTimer = null; }
    this.stopBlinkCard();
    this.stopBlinkCard(); this.studio?.stopBlinkLive(true); this.stopAllRtc();
    if (this.studio) { this.studio.destroy(); this.studio = null; }
    if (this.peekTimer != null) { clearInterval(this.peekTimer); this.peekTimer = null; }
    this.timers.forEach(clearInterval);
    this.timers = [];
    this.closeStudio(true);
    this.flow.destroy();
    this.pt?.destroy();
    this.pt = null;
    document.removeEventListener("visibilitychange", this.onVisibility);
    window.removeEventListener("pointerdown", this.onActivity);
    window.removeEventListener("pointermove", this.onActivity);
    window.removeEventListener("keydown", this.onActivity);
    window.removeEventListener("wheel", this.onActivity);
    window.removeEventListener("touchstart", this.onActivity);
    this.root.removeEventListener("click", this.onClick);
    this.root.removeEventListener("change", this.onChange);
    this.disconnectCamSse();
    this.alertTimers.forEach(clearTimeout);
    this.alertTimers.clear();
    this.root.removeEventListener("pointerenter", this.onCardHoverIn, true);
    this.root.removeEventListener("pointerleave", this.onCardHoverOut, true);
    this.root.removeEventListener("input", this.onInput);
    document.removeEventListener("keydown", this.onKey);
    this.root.querySelectorAll("video").forEach((v) => { v.pause(); v.removeAttribute("src"); v.srcObject = null; v.load(); });
  }

  private onActivity = () => {
    const now = Date.now();
    if (now - this.lastActiveAt < 2_000) return;
    this.lastActiveAt = now;
    if (this.idleWarned) {
      this.idleWarned = false;
      if (this.rtcSessions.size > 0) {
        this.root.querySelectorAll<HTMLElement>("[data-rtc-status]").forEach((el) => {
          if (el.textContent?.includes("Veille batterie")) el.textContent = "En direct · WebRTC";
        });
        if (this.studio && this.rtcSessions.has(this.studio.entityId)) this.studio.setLiveStatus("En direct · WebRTC");
      }
    }
  };

  private prevCardStats = new Map<string, { bytes: number; ts: number }>();

  private async refreshCardQuality(): Promise<void> {
    if (this.studio || this.rtcSessions.size === 0) return;
    for (const [eid, handle] of this.rtcSessions.entries()) {
      const card = this.root.querySelector<HTMLElement>(`[data-ha-cam="${CSS.escape(eid)}"]`);
      const pill = card?.querySelector<HTMLElement>("[data-rtc-qual]");
      const v = card?.querySelector<HTMLVideoElement>("video");
      if (!pill || !v || !v.videoWidth || !v.videoHeight) continue;
      const parts = [`${v.videoHeight}p`];
      const camObj = this.haCams().find((x) => x.entity_id === eid);
      if (camObj && camObj.supports_webrtc === false) {
        parts.push("Direct");
        pill.textContent = parts.join(" · ");
        pill.hidden = false;
        continue;
      }
      const pc = handle.getPc();
      if (pc && pc.connectionState === "connected") {
        try {
          const st = await pc.getStats();
          let bytes = 0, fps = 0, ts = 0;
          st.forEach((rep) => {
            if (rep.type === "inbound-rtp" && rep.kind === "video") {
              bytes = Number(rep.bytesReceived || 0);
              fps = Number(rep.framesPerSecond || 0);
              ts = Number(rep.timestamp || 0);
            }
          });
          if (fps > 0) parts.push(`${Math.round(fps)} fps`);
          const prev = this.prevCardStats.get(eid);
          if (prev && bytes >= prev.bytes && ts > prev.ts) {
            const kbps = ((bytes - prev.bytes) * 8) / (ts - prev.ts);
            parts.push(kbps >= 1000 ? `${(kbps / 1000).toFixed(1)} Mb/s` : `${Math.round(kbps)} kb/s`);
          }
          if (ts > 0) this.prevCardStats.set(eid, { bytes, ts });
        } catch { /* ignore */ }
      }
      pill.textContent = parts.join(" · ");
      pill.hidden = false;
    }
  }

  private isWiredEntity(eid: string): boolean {
    const cf = this.camConfigs.get(eid);
    if (cf?.power_mode === "always_on") return true;
    if (cf?.power_mode === "battery_pir" || cf?.power_mode === "manual") return false;
    const cam = this.haCams().find((x) => x.entity_id === eid);
    return cam?.wired === true;
  }

  private isPeekActive(): boolean {
    return this.wallMode === "auto" && !this.selectedCam && this.peekUntil > Date.now();
  }

  private hasBatteryLiveCams(): boolean {
    return this.haCams().some((c) => this.supportsRtc(c.entity_id) && !this.isWiredEntity(c.entity_id));
  }

  private isReachableForAutoPeek(c: { entity_id: string; supports_webrtc?: boolean; supports_blink_live?: boolean; wifi_dbm?: number | null; temperature_c?: number | null; online?: boolean | null }): boolean {
    if (c.online === false) return false;
    // Skip dormant Blink doorbell with zero telemetry during auto-peek so it never stalls Sync Module 900 MHz radio (still clickable manually!)
    if (c.supports_blink_live && !this.isWiredEntity(c.entity_id) && /sonnette|doorbell/i.test(c.entity_id) && c.wifi_dbm == null && c.temperature_c == null) {
      return false;
    }
    return true;
  }

  private startPeek(durationSec = 35): void {
    if (this.wallMode === "pause") {
      this.wallMode = "auto";
      localStorage.setItem("dari_cams_wall_mode", "auto");
      localStorage.setItem("dari_cams_all_paused", "0");
    }
    this.autoSlept = false;
    this.lastActiveAt = Date.now();
    this.peekDone = false;
    this.peekUntil = Date.now() + durationSec * 1000;
    for (const c of this.haCams()) {
      if (!this.supportsRtc(c.entity_id)) continue;
      if (this.isWiredEntity(c.entity_id) || this.isReachableForAutoPeek(c)) {
        this.pausedRtc[c.entity_id] = false;
        const card = this.root.querySelector<HTMLElement>(`[data-ha-cam="${CSS.escape(c.entity_id)}"]`);
        const ov = card?.querySelector<HTMLElement>("[data-play-ov]");
        if (ov) ov.hidden = true;
      }
    }
    this.startActiveRtc();
    this.renderPeekBar();
    this.render();
  }

  private endPeek(): void {
    this.peekUntil = 0;
    this.peekDone = true;
    for (const c of this.haCams()) {
      if (!this.supportsRtc(c.entity_id)) continue;
      if (this.isWiredEntity(c.entity_id)) continue; // Keep wired 24h cameras playing smoothly non-stop!
      this.freezePosterFromVideo(c.entity_id);
      this.stopRtc(c.entity_id);
      this.pausedRtc[c.entity_id] = true;
      this.applyCardStandbyUi(c.entity_id, "Au repos", "Batterie · cliquez ▶ Re-regarder ou Direct");
    }
    this.renderPeekBar();
  }

  private tickPeek(): void {
    if (document.hidden || this.selectedCam || this.wallMode !== "auto") return;
    if (this.peekUntil > 0) {
      if (Date.now() >= this.peekUntil) {
        this.endPeek();
      } else {
        this.renderPeekBar();
      }
    }
  }

  private renderPeekBar(): void {
    const bar = this.root.querySelector<HTMLElement>('[data-b="peek-bar"]');
    if (!bar) return;
    if (this.selectedCam || !this.hasBatteryLiveCams()) {
      bar.hidden = true;
      return;
    }
    if (this.wallMode === "live") {
      bar.hidden = false;
      bar.innerHTML = `<button type="button" class="ca-peek-btn calm" data-act="peek-rest" title="Passer les caméras batterie au repos (garde les filaires en direct)">Mettre batteries au repos</button>`;
      return;
    }
    if (this.isPeekActive()) {
      const rem = Math.max(1, Math.ceil((this.peekUntil - Date.now()) / 1000));
      bar.hidden = false;
      bar.innerHTML = `<span class="ca-peek-live"><i></i>Direct auto · repos dans <b>${rem} s</b></span>
        <button type="button" class="ca-peek-sub" data-act="peek-more" title="Ajouter 30 secondes de direct">+30 s</button>
        <button type="button" class="ca-peek-sub" data-act="peek-rest" title="Mettre les batteries au repos maintenant">Repos</button>`;
      return;
    }
    bar.hidden = false;
    bar.innerHTML = `<button type="button" class="ca-peek-btn" data-act="peek-go" title="Relancer toutes les caméras en ligne pendant 30 secondes (les filaires restent continues)">${this.peekDone ? "▶ Re-regarder tout (30 s)" : "▶ Voir tout en direct (30 s)"}</button>`;
  }

  /** Capture the last decoded live video frame into the card thumbnail so resting views stay fresh & crisp. */
  private freezePosterFromVideo(entityId: string): void {
    const card = this.root.querySelector<HTMLElement>(`[data-ha-cam="${CSS.escape(entityId)}"]`);
    if (!card) return;
    const v = (this.studio?.entityId === entityId
      ? this.studio.getStageSlot()?.querySelector<HTMLVideoElement>("video")
      : null) ?? card.querySelector<HTMLVideoElement>("video");
    const img = card.querySelector<HTMLImageElement>("img[data-snap]");
    if (!v || !img || v.videoWidth < 64 || v.videoHeight < 64) return;
    try {
      const c = document.createElement("canvas");
      c.width = Math.min(960, v.videoWidth);
      c.height = Math.round((c.width * v.videoHeight) / v.videoWidth);
      const ctx = c.getContext("2d");
      if (ctx) {
        ctx.drawImage(v, 0, 0, c.width, c.height);
        const dataUrl = c.toDataURL("image/jpeg", 0.84);
        this.frozenPosters.set(entityId, dataUrl);
        img.src = dataUrl;
      }
    } catch { /* ignore cross-origin */ }
  }

  /** Put a card visually into clean resting thumbnail + play overlay (never stuck on a spinner!). */
  private applyCardStandbyUi(entityId: string, label = "Veille éco", sub = "Batterie · 1 clic pour le direct"): void {
    const card = this.root.querySelector<HTMLElement>(`[data-ha-cam="${CSS.escape(entityId)}"]`);
    if (!card) return;
    const v = card.querySelector<HTMLVideoElement>("video");
    const img = card.querySelector<HTMLImageElement>("img[data-snap]");
    const wk = card.querySelector<HTMLElement>("[data-rtc-wake]");
    const ov = card.querySelector<HTMLElement>("[data-play-ov]");
    const chip = card.querySelector<HTMLElement>("[data-cam-chip]");
    const qual = card.querySelector<HTMLElement>("[data-rtc-qual]");
    const st = card.querySelector<HTMLElement>("[data-rtc-status]");
    const btn = card.querySelector<HTMLButtonElement>(`figcaption [data-rtc-toggle="${CSS.escape(entityId)}"]`);
    if (wk) wk.hidden = true;
    if (v) v.hidden = true;
    if (img) img.hidden = false;
    if (ov) ov.hidden = false;
    if (chip) chip.className = "cam-chip snap";
    if (qual) qual.textContent = label;
    if (st) st.textContent = sub;
    if (btn) btn.textContent = "Direct";
  }

  /** Pause other live battery Blink siblings sharing the 900 MHz Sync Module to eliminate 307 System is busy errors! */
  private releaseBatteryBlinkSiblings(exceptEid: string): void {
    if (!this.isBlinkMse(exceptEid) || this.isWiredEntity(exceptEid)) return;
    for (const eid of Array.from(this.rtcSessions.keys())) {
      if (eid === exceptEid) continue;
      if (this.isBlinkMse(eid) && !this.isWiredEntity(eid)) {
        this.freezePosterFromVideo(eid);
        this.stopRtc(eid);
        this.pausedRtc[eid] = true;
        this.applyCardStandbyUi(eid, "Veille Auto", "Mis en veille · Sync Module libéré");
      }
    }
  }

  private checkIdleBattery(): void {
    if (document.hidden || this.rtcSessions.size === 0) return;
    const batteryActive = Array.from(this.rtcSessions.keys()).filter((eid) => !this.isWiredEntity(eid));
    if (!batteryActive.length) return; // NEVER auto-sleep wired 24h cameras!
    const idleMs = Date.now() - this.lastActiveAt;
    if (idleMs >= 300_000) {
      this.idleWarned = false;
      this.autoSlept = true;
      for (const eid of batteryActive) {
        this.freezePosterFromVideo(eid);
        this.stopRtc(eid);
        this.pausedRtc[eid] = true;
        this.applyCardStandbyUi(eid, "Veille éco", "Pause batterie (inactif 5 min) · cliquez Direct");
      }
      if (this.studio && batteryActive.includes(this.studio.entityId)) {
        this.studio.setLiveStatus("Veille batterie (inactif 5 min) — cliquez Direct");
        const pb = this.studio.getPauseBtn();
        if (pb) pb.textContent = "Direct";
      }
    } else if (idleMs >= 280_000 && !this.idleWarned) {
      this.idleWarned = true;
      const rem = Math.max(1, Math.ceil((300_000 - idleMs) / 1000));
      for (const eid of batteryActive) {
        const st = this.root.querySelector<HTMLElement>(`[data-ha-cam="${CSS.escape(eid)}"] [data-rtc-status]`);
        if (st && st.textContent?.toLowerCase().includes("direct")) st.textContent = `Veille batterie dans ${rem} s (bougez pour rester)`;
      }
      if (this.studio && batteryActive.includes(this.studio.entityId)) {
        this.studio.setLiveStatus(`Veille batterie dans ${rem} s…`);
      }
    }
  }

  private onVisibility = () => {
    if (document.hidden) {
      if (this.hideTimer != null) window.clearTimeout(this.hideTimer);
      this.hideTimer = window.setTimeout(() => {
        this.hideTimer = null;
        if (!document.hidden) return;
        this.autoSlept = true;
        this.stopBlinkCard();
        for (const eid of Array.from(this.rtcSessions.keys())) {
          this.stopRtc(eid);
        }
      }, 30_000);
    } else {
      if (this.hideTimer != null) { window.clearTimeout(this.hideTimer); this.hideTimer = null; }
      this.lastActiveAt = Date.now();
      if (this.autoSlept && !this.allPaused) {
        this.autoSlept = false;
        this.startActiveRtc();
      }
    }
  };

  private stopRtc(entityId: string): void {
    const h = this.rtcSessions.get(entityId);
    if (h) {
      h.stop();
      this.rtcSessions.delete(entityId);
    }
  }

  private stopAllRtc(): void {
    this.rtcSessions.forEach((h) => h.stop());
    this.rtcSessions.clear();
  }

  private supportsRtc(entityId: string): boolean {
    const cam = this.haCams().find((c) => c.entity_id === entityId);
    if (!cam) return false;
    if (cam.online === false) return false;
    return cam.supports_webrtc !== false || Boolean(cam.supports_blink_live);
  }

  private isBlinkMse(entityId: string): boolean {
    const cam = this.haCams().find((c) => c.entity_id === entityId);
    return Boolean(cam && cam.supports_webrtc === false && cam.supports_blink_live && cam.online !== false);
  }

  private startOneRtc(entityId: string, delayMs = 0): void {
    if (!this.supportsRtc(entityId)) return;
    if (document.hidden || this.pausedRtc[entityId]) return;
    if (this.isBlinkMse(entityId)) {
      this.startOneBlinkMse(entityId, delayMs);
      return;
    }
    this.lastActiveAt = Date.now();
    this.idleWarned = false;
    this.stopRtc(entityId);
    const card = this.root.querySelector<HTMLElement>(`[data-ha-cam="${CSS.escape(entityId)}"]`);
    if (!card) return;
    const video = (this.studio?.entityId === entityId ? this.studio.getStageSlot()?.querySelector<HTMLVideoElement>("video") : null) ?? card.querySelector<HTMLVideoElement>("video");
    const img = card.querySelector<HTMLImageElement>("img");
    const st = card.querySelector<HTMLElement>("[data-rtc-status]");
    const wake = card.querySelector<HTMLElement>("[data-rtc-wake]");
    if (!video) return;
    if (wake) wake.hidden = false;
    const ov = card.querySelector<HTMLElement>("[data-play-ov]");
    if (ov) ov.hidden = true;

    video.hidden = false;
    if (img) img.hidden = true;
    const handle = startHaWebRtc(S.homeId, entityId, video, (state, detail) => {
      if (state === "connecting") {
        if (st) st.textContent = "Connexion WebRTC…";
        if (this.studio?.entityId === entityId) this.studio.setLiveStatus("Connexion WebRTC…");
      } else if (state === "live") {
        if (wake) wake.hidden = true;
        if (st) st.textContent = "En direct · WebRTC";
        if (this.studio?.entityId === entityId) this.studio.setLiveStatus("En direct · WebRTC");
        video.hidden = false;
        if (img) img.hidden = true;
      } else {
        if (wake) wake.hidden = true;
        video.hidden = true;
        const ovFail = card.querySelector<HTMLElement>("[data-play-ov]");
        if (ovFail) ovFail.hidden = false;
        if (img) {
          img.hidden = false;
          if (img.dataset.snap) img.src = `${img.dataset.snap}?t=${Date.now()}`;
        }
        const btn = card.querySelector<HTMLButtonElement>(`[data-rtc-toggle="${CSS.escape(entityId)}"]`);
        if (btn && !this.pausedRtc[entityId]) {
          this.pausedRtc[entityId] = true;
          btn.textContent = "Réessayer";
        }
        if (st) {
          const d = detail ?? "";
          st.textContent = /429|Too Many Requests|RESOURCE_EXHAUSTED/i.test(d)
            ? "Quota Google Nest (max 5 flux/min) — cliquez Réessayer dans ~60 s"
            : /not available for streaming/i.test(d)
            ? "Caméra hors ligne ou flux désactivé dans Google Home"
            : d ? `Indisponible · ${d.slice(0, 60)}` : "Home Assistant · photo / 10 s";
        }
      }
    });
    this.rtcSessions.set(entityId, handle);
  }

  private startOneBlinkMse(entityId: string, delayMs = 0): void {
    this.lastActiveAt = Date.now();
    this.idleWarned = false;
    this.stopRtc(entityId);
    const card = this.root.querySelector<HTMLElement>(`[data-ha-cam="${CSS.escape(entityId)}"]`);
    if (!card) return;
    const video = (this.studio?.entityId === entityId
      ? this.studio.getStageSlot()?.querySelector<HTMLVideoElement>("video")
      : null) ?? card.querySelector<HTMLVideoElement>("video");
    const img = card.querySelector<HTMLImageElement>("img[data-snap]");
    const st = card.querySelector<HTMLElement>("[data-rtc-status]");
    const wake = card.querySelector<HTMLElement>("[data-rtc-wake]");
    const chip = card.querySelector<HTMLElement>("[data-cam-chip]");
    const qual = card.querySelector<HTMLElement>("[data-rtc-qual]");
    if (!video) return;

    const btn = card.querySelector<HTMLButtonElement>(`[data-rtc-toggle="${CSS.escape(entityId)}"]`);
    if (btn) btn.textContent = "Pause";
    if (wake && !video.videoWidth) wake.hidden = false;
    const ov = card.querySelector<HTMLElement>("[data-play-ov]");
    if (ov) ov.hidden = true;
    video.hidden = false;
    if (img) img.hidden = true;

    const handle = startGo2rtcMse(S.homeId, entityId, video, (state, detail) => {
      if (state === "connecting") {
        if (st) st.textContent = detail && /busy|occup/i.test(detail) ? "En attente du Sync Module Blink…" : detail ? `Connexion · ${detail.slice(0, 42)}` : "Connexion direct Blink…";
        if (chip) chip.className = "cam-chip snap";
        if (qual) qual.textContent = "Connexion…";
        if (this.studio?.entityId === entityId) this.studio.setLiveStatus("Connexion direct Blink (MSE)…");
      } else if (state === "reconnecting") {
        // Keep last live frame visible — NEVER revert to an old static thumbnail!
        if (wake) wake.hidden = true;
        if (chip) chip.className = "cam-chip snap";
        if (qual) qual.textContent = "Reconnexion…";
        if (st) st.textContent = "Renouvellement flux continu…";
        if (this.studio?.entityId === entityId) this.studio.setLiveStatus("Renouvellement continu Blink…");
      } else if (state === "live") {
        if (wake) wake.hidden = true;
        video.hidden = false;
        if (img) img.hidden = true;
        if (chip) chip.className = "cam-chip live";
        const res = video.videoHeight ? `${video.videoHeight}p · Direct` : "Direct";
        if (qual) qual.textContent = res;
        if (st) st.textContent = "En direct continu · Blink MSE";
        if (this.studio?.entityId === entityId) this.studio.setLiveStatus("En direct continu · Blink MSE (go2rtc)");
      } else {
        // Legacy browser without MediaSource / ManagedMediaSource -> seamless MJPEG stream fallback
        if (wake) wake.hidden = true;
        video.hidden = true;
        if (img && !this.pausedRtc[entityId]) {
          img.dataset.liveMj = "1";
          img.hidden = false;
          img.src = `${homeApi(S.homeId, `/ha/camera/${encodeURIComponent(entityId)}/live.mjpeg`)}?t=${Date.now()}`;
          if (chip) chip.className = "cam-chip live";
          if (qual) qual.textContent = "Direct · MJPEG";
          if (st) st.textContent = "En direct · Blink (MJPEG)";
        }
      }
    }, delayMs, this.streamQuality);

    this.rtcSessions.set(entityId, handle);
  }

  private startActiveRtc(): void {
    if (document.hidden || this.allPaused) return;
    // Start wired always_on cameras FIRST with 0 ms delay; only stagger 2nd+ battery Blink Sync Module cams (avoids 307 busy!)
    const ordered = [...this.haCams()].sort((a, b) => {
      const aw = a.wired === true || this.camConfigs.get(a.entity_id)?.power_mode === "always_on" ? 0 : 1;
      const bw = b.wired === true || this.camConfigs.get(b.entity_id)?.power_mode === "always_on" ? 0 : 1;
      return aw - bw;
    });
    let batteryBlinkIdx = 0;
    for (const c of ordered) {
      if (!this.supportsRtc(c.entity_id)) continue;
      if (this.selectedCam && c.entity_id !== this.selectedCam) {
        if (this.rtcSessions.has(c.entity_id)) this.stopRtc(c.entity_id);
        continue;
      }
      const isWired = this.isWiredEntity(c.entity_id);
      if (this.wallMode === "auto" && !this.selectedCam) {
        const allowPeek = this.isPeekActive() && this.isReachableForAutoPeek(c);
        if (!isWired && !allowPeek && this.pausedRtc[c.entity_id] !== false) continue;
      }
      if (!this.pausedRtc[c.entity_id] && !this.rtcSessions.has(c.entity_id)) {
        const isBlink = c.supports_webrtc === false && c.supports_blink_live;
        let delay = 0;
        const usesSyncRadio = isBlink && c.wired !== true;
        if (usesSyncRadio && !this.selectedCam) {
          delay = batteryBlinkIdx * 4_500;
          batteryBlinkIdx += 1;
        }
        this.startOneRtc(c.entity_id, delay);
      }
    }
  }

  private setStreamQuality(q: StreamQuality): void {
    if (this.streamQuality === q) return;
    this.streamQuality = q;
    localStorage.setItem("dari_cam_quality", q);
    this.root.querySelectorAll<HTMLButtonElement>("[data-wall-q]").forEach((b) =>
      b.setAttribute("aria-pressed", String(b.dataset.wallQ === q))
    );
    this.studio?.setQuality(q);
    for (const eid of Array.from(this.rtcSessions.keys())) {
      if (this.isBlinkMse(eid)) {
        this.stopRtc(eid);
        this.startOneBlinkMse(eid, 0);
      }
    }
  }

  private setAllPaused(paused: boolean): void {
    this.allPaused = paused;
    this.autoSlept = false;
    localStorage.setItem("dari_cams_all_paused", paused ? "1" : "0");
    for (const c of this.haCams()) {
      if (!this.supportsRtc(c.entity_id)) continue;
      this.pausedRtc[c.entity_id] = paused;
      const card = this.root.querySelector<HTMLElement>(`[data-ha-cam="${CSS.escape(c.entity_id)}"]`);
      const btn = card?.querySelector<HTMLButtonElement>(`[data-rtc-toggle="${CSS.escape(c.entity_id)}"]`);
      const st = card?.querySelector<HTMLElement>("[data-rtc-status]");
      const qual = card?.querySelector<HTMLElement>("[data-rtc-qual]");
      const chip = card?.querySelector<HTMLElement>("[data-cam-chip]");
      const v = card?.querySelector<HTMLVideoElement>("video");
      const img = card?.querySelector<HTMLImageElement>("img[data-snap]");
      const wk = card?.querySelector<HTMLElement>("[data-rtc-wake]");
      if (paused) {
        this.freezePosterFromVideo(c.entity_id);
      this.stopRtc(c.entity_id);
      const ovP = card?.querySelector<HTMLElement>("[data-play-ov]");
      if (ovP) ovP.hidden = false;
        if (wk) wk.hidden = true;
        if (v) v.hidden = true;
        if (img) {
          if (img.dataset.liveMj) { delete img.dataset.liveMj; img.src = `${img.dataset.snap}?t=${Date.now()}`; }
          img.hidden = false;
        }
        if (btn) btn.textContent = "Direct";
        if (chip) chip.className = "cam-chip snap";
        if (qual) qual.textContent = "En pause";
        if (st) st.textContent = "En pause · éco";
      } else {
        if (btn) btn.textContent = "Pause";
      }
    }
    if (this.studio) {
      const pb = this.studio.getPauseBtn();
      if (pb) pb.textContent = paused ? "Direct" : "Pause";
      if (paused) this.studio.setLiveStatus("En pause · éco");
    }
    if (!paused) this.startActiveRtc();
    this.render();
  }

  private set(k: string, html: string): void {
    const el = this.root.querySelector(`[data-b="${k}"]`);
    if (el) el.innerHTML = html;
  }

  private local(): CameraPublic[] {
    return isPrimary() ? S.cameras?.cameras ?? [] : [];
  }

  private haCams(): HaEntity[] {
    const ha = activeHa();
    return ha?.configured && ha.reachable ? ha.cameras : [];
  }

  private render(): void {
    const local = this.local(), ha = this.haCams();
    const hub = activeHa(), ctrl = canManage();
    const alarms = (hub?.configured && hub.reachable ? hub.alarms : undefined) ?? [];
    const total = local.length + ha.length;
    const onlineLive = local.length + ha.filter((c) => c.supports_webrtc !== false || (c.supports_blink_live && c.online !== false)).length;
    const offlineCnt = ha.filter((c) => c.online === false).length;
    const parts = [`${total} caméra${total > 1 ? "s" : ""}`];
    if (onlineLive) parts.push(`${onlineLive} direct`);
    if (offlineCnt) parts.push(`${offlineCnt} hors ligne`);
    if (this.evItems.length) parts.push(`${this.evItems.length} événement${this.evItems.length > 1 ? "s" : ""}`);
    this.set("hcap", parts.join(" · "));

    const alarmPills = alarms.map((al) => {
      const armed = al.state.startsWith("armed");
      const label = al.name.replace(/^blink\s+/i, "Blink · ");
      return `<button type="button" class="ca-pill ${armed ? "armed" : "disarmed"}" data-alarm="${esc(al.entity_id)}" data-alarm-armed="${armed ? "1" : "0"}" ${ctrl ? "" : "disabled"} title="${armed ? "Cliquer pour désarmer la détection mouvement" : "Cliquer pour armer et recevoir les alertes + photos/vidéos"}"><i></i><span>${esc(label)} · ${armed ? "Armé" : "Désarmé"}</span></button>`;
    }).join("");
    const evPill = `<button type="button" class="ca-pill" data-act="jump-ev">${ic("bell", 13)}<span>Historique${this.evItems.length ? ` (${this.evItems.length})` : ""}</span></button>`;
    const twinPill = `<button type="button" class="ca-pill${this.showTwin ? " on" : ""}" data-act="toggle-twin">${ic("cube", 13)}<span>Plan 3D</span></button>`;
    const addPill = ctrl && hub?.configured && hub.reachable
      ? `<button type="button" class="ca-pill${this.showAdd ? " on" : ""}" data-act="toggle-add">${ic("plus", 13)}<span>Ajouter</span></button>`
      : ctrl && !hub?.configured
      ? `<a class="ca-pill" href="#settings/maison">${ic("plug", 13)}<span>Connecter HA</span></a>`
      : "";
    const anyLiveCapable = ha.some((c) => this.supportsRtc(c.entity_id));
    const liveAllPill = anyLiveCapable
      ? `<div class="seg sm ca-wall-seg" role="group" aria-label="Mode de lecture">
          <button type="button" data-wall="auto" aria-pressed="${this.wallMode === "auto"}" title="Filaires en direct continu (< 40 ms), batteries en veille éco (1 clic ou alerte)">Auto</button>
          <button type="button" data-wall="live" aria-pressed="${this.wallMode === "live"}" title="Lancer toutes les caméras en ligne en direct">Tout direct</button>
          <button type="button" data-wall="pause" aria-pressed="${this.wallMode === "pause"}" title="Affichage en pause (pré-roll 30 s & IA filaires toujours actifs)">Pause</button>
        </div>`
      : "";
    const anyBlinkLive = ha.some((c) => c.supports_blink_live && c.online !== false);
    const qualPill = anyBlinkLive
      ? `<div class="seg sm ca-wall-seg" role="group" aria-label="Qualité vidéo" title="Qualité vidéo Blink (HD natif sans latence, 480p/360p pour connexion lente)">
          <button type="button" data-wall-q="hd" aria-pressed="${this.streamQuality === "hd"}">HD</button>
          <button type="button" data-wall-q="sd" aria-pressed="${this.streamQuality === "sd"}">480p</button>
          <button type="button" data-wall-q="eco" aria-pressed="${this.streamQuality === "eco"}">360p</button>
        </div>`
      : "";
    this.set("head-acts", `${liveAllPill}${qualPill}${alarmPills}${evPill}${twinPill}${addPill}`);

    const disarmedAl = alarms.find((a) => !a.state.startsWith("armed"));
    const banner = this.root.querySelector<HTMLElement>('[data-b="arm-banner"]');
    if (banner) {
      if (disarmedAl && !this.armBannerDismissed) {
        banner.hidden = false;
        banner.innerHTML = `<div class="ca-banner-arm"><span><b>${esc(disarmedAl.name)} désarmé</b> — n’empêche pas le direct ; armez uniquement pour recevoir les alertes mouvement automatiques Blink.</span><span style="display:inline-flex;align-items:center;gap:6px;flex-shrink:0">${ctrl ? `<button type="button" class="btn sm pri" data-alarm="${esc(disarmedAl.entity_id)}" data-alarm-armed="0">Armer</button>` : ""}<button type="button" class="ibtn" data-act="dismiss-arm" aria-label="Masquer">${ic("x", 13)}</button></span></div>`;
      } else {
        banner.hidden = true;
        banner.innerHTML = "";
      }
    }

    const addWrap = this.root.querySelector<HTMLElement>('[data-b="add-wrap"]');
    if (addWrap) {
      addWrap.hidden = !this.showAdd || !ctrl || !hub?.reachable;
      if (!addWrap.hidden) {
        addWrap.innerHTML = `<span class="cap">${ic("plus", 13)} Connecter un compte caméra</span><span class="acts">${CAM_DRIVERS.map(([h, n, lan]) => `<button type="button" class="btn sm" data-flow="${h}|${n}">${n}<span class="tag">${lan ? "local" : "cloud"}</span></button>`).join("")}</span>`;
      }
    }
    const hName = activeHome()?.name ?? "Maison";
    const mHint = this.wallMode === "auto"
      ? "Auto · 30 s de direct à l’arrivée · filaires en continu"
      : this.wallMode === "live"
      ? "Tout direct · toutes les caméras en ligne"
      : "Pause · pré-roll 30 s & IA filaires actifs en fond";
    this.set("eyebrow", `Surveillance · ${esc(hName)} <span class="ca-mode-hint">· ${mHint}</span>`);
    const twinWrap = this.root.querySelector<HTMLElement>('[data-b="twin-wrap"]');
    const heroWrap = this.root.querySelector<HTMLElement>('[data-b="hero-wrap"]');
    if (twinWrap) twinWrap.hidden = !this.showTwin;
    if (heroWrap) heroWrap.classList.toggle("no-plan", !this.showTwin);

    // Compact interactive camera disposition list right next to the 3D plan
    const mapRows = [
      ...local.map((c) => {
        const pl = placementOf("camera", c.id);
        return `<div class="ca-mrow">
          <span class="ca-mdot ${c.enabled ? "live" : ""}"></span>
          <span class="ca-mname">${esc(c.name)}</span>
          <small class="ca-mtag">${pl?.x != null ? "Sur le plan" : "À placer"}</small>
          ${pinButton("camera", c.id, c.name)}
        </div>`;
      }),
      ...ha.map((c) => {
        const pl = placementOf("camera", c.entity_id);
        const isRtc = c.supports_webrtc !== false;
        const isOff = c.online === false;
        const hasLive = isRtc || (Boolean(c.supports_blink_live) && !isOff);
        return `<div class="ca-mrow${this.selectedCam === c.entity_id ? " on" : ""}">
          <span class="ca-mdot ${isOff ? "off" : hasLive ? "live" : "snap"}"></span>
          <button type="button" class="ca-mname" data-open-cam="${esc(c.entity_id)}">${esc(c.name)}</button>
          <small class="ca-mtag">${isOff ? "Hors ligne" : isRtc ? "WebRTC" : c.supports_blink_live ? "Blink · Live" : esc(c.brand || "Photo")}${pl?.x != null ? " · placé" : ""}</small>
          ${pinButton("camera", c.entity_id, c.name)}
        </div>`;
      }),
    ];
    this.set("map-list", mapRows.length ? mapRows.join("") : "");

    this.pt?.setItems([...local.map((c) => ({ key: c.id, label: c.name, tone: c.enabled ? "on" as const : "off" as const })), ...ha.map((c) => ({ key: c.entity_id, label: c.name, tone: "on" as const }))]);
    this.syncPins();
    if (!S.homesLoaded && ha.length) return;
    // Patch temp / Wi-Fi dBm & IA ON/OFF badge IN-PLACE so polling NEVER destroys playing <video> streams!
    for (const c of ha) {
      const card = this.root.querySelector<HTMLElement>(`[data-ha-cam="${CSS.escape(c.entity_id)}"]`);
      if (!card) continue;
      const pwrEl = card.querySelector<HTMLButtonElement>("[data-toggle-power]");
      if (pwrEl) {
        const w = this.isWiredEntity(c.entity_id);
        pwrEl.dataset.pwrState = w ? "always_on" : "battery_pir";
        pwrEl.classList.toggle("is-wired", w);
        pwrEl.textContent = w ? "⚡ 24h" : "Éco";
        pwrEl.title = w ? "Secteur 24h (cliquer pour passer en Batterie Éco)" : "Batterie Éco (cliquer si branchée secteur H24)";
      }
      const el = card.querySelector<HTMLElement>("[data-cam-env]");
      if (el) {
        const bits: string[] = [];
        if (c.temperature_c != null) bits.push(`${c.temperature_c.toFixed(1).replace(".", ",")} °C`);
        if (c.wifi_dbm != null) bits.push(`${c.wifi_dbm} dBm`);
        el.textContent = bits.length ? ` · ${bits.join(" · ")}` : "";
      }
      const cfg = this.camConfigs.get(c.entity_id);
      const aiOn = cfg ? cfg.enabled : true;
      const aiBtn = card.querySelector<HTMLButtonElement>("[data-toggle-ai]");
      if (aiBtn) {
        aiBtn.classList.toggle("ai-on", aiOn);
        aiBtn.classList.toggle("ai-off", !aiOn);
        aiBtn.dataset.aiState = aiOn ? "1" : "0";
        aiBtn.innerHTML = `<i></i>${aiOn ? (cfg?.power_mode === "always_on" ? "IA 24h" : "IA ON") : "IA OFF"}`;
      }
    }
    const key = JSON.stringify([S.homeId, local.map((c) => [c.id, this.modes[c.id] ?? "mp4"]), ha.map((c) => [c.entity_id, c.supports_webrtc !== false, !!c.supports_blink_live, c.online !== false]), canManagePrimary(), canManage()]);
    if (key === this.drawn) return;
    this.drawn = key;
    this.stopAllRtc();
    const t = Date.now(), del = canManagePrimary();
    const cards = [
      ...local.map((c) => {
        const mode = this.modes[c.id] ?? "mp4";
        const media = mode === "mp4"
          ? `<video autoplay muted playsinline controls poster="${esc(c.snapshot_url)}?t=${t}" src="${esc(c.stream_mp4)}"></video>`
          : `<img alt="${esc(c.name)}" data-snap="${mode === "snap" ? esc(c.snapshot_url) : ""}" src="${esc(mode === "mjpeg" ? c.stream_mjpeg : `${c.snapshot_url}?t=${t}`)}" />`;
        return `<figure class="cam">
          <div class="cam-v">${media}</div>
          <figcaption><span><b>${esc(c.name)}</b><small>${esc(c.location)}${c.local_direct ? " · local" : ""}</small></span>${pinButton("camera", c.id, c.name)}
            <span class="seg sm">${(["mp4", "mjpeg", "snap"] as Mode[]).map((m) => `<button type="button" data-mode="${esc(c.id)}:${m}" aria-pressed="${m === mode}">${m === "snap" ? "Photo" : m.toUpperCase()}</button>`).join("")}</span>
            ${del ? `<button type="button" class="ibtn" data-del="${esc(c.id)}" aria-label="Supprimer ${esc(c.name)}">${ic("x", 14)}</button>` : ""}
          </figcaption>
        </figure>`;
      }),
      ...[...ha].sort((a, b) => {
        const ao = a.online === false ? 2 : this.isWiredEntity(a.entity_id) ? 0 : 1;
        const bo = b.online === false ? 2 : this.isWiredEntity(b.entity_id) ? 0 : 1;
        return ao - bo;
      }).map((c) => {
        const url = homeApi(S.homeId, `/ha/camera/${encodeURIComponent(c.entity_id)}`);
        const isRtc = c.supports_webrtc !== false;
        const batt = c.battery_pct != null
          ? `<span class="tag${c.battery_pct <= 20 ? " alr" : ""}" title="Batterie">${ic("battery", 11)} ${c.battery_pct}%</span>`
          : c.battery_low === true
          ? `<span class="tag alr" title="Batterie faible">${ic("battery", 11)} Faible</span>`
          : "";
        const assignSel = "";

        const isOff = c.online === false;
        const canBlinkMse = !isRtc && Boolean(c.supports_blink_live) && !isOff;
        const isWired = this.isWiredEntity(c.entity_id);
        if (this.allPaused && this.pausedRtc[c.entity_id] === undefined) {
          this.pausedRtc[c.entity_id] = true;
        }
        const autoStandby = this.wallMode === "auto" && !isWired && !(this.isPeekActive() && this.isReachableForAutoPeek(c)) && this.pausedRtc[c.entity_id] !== false;
        const snapSrc = this.frozenPosters.get(c.entity_id) ?? `${url}?t=${t}`;
        const isPaused = this.allPaused || this.pausedRtc[c.entity_id] === true || autoStandby;
        const pwrBtn = ctrl
          ? `<button type="button" class="pwr-tog${isWired ? " is-wired" : ""}" data-toggle-power="${esc(c.entity_id)}" data-pwr-state="${isWired ? "always_on" : "battery_pir"}" title="${isWired ? "Secteur 24h · direct instantané & pré-roll 30 s (cliquer pour passer en Batterie Éco)" : "Batterie Éco · veille PIR (cliquer si branchée secteur H24)"}">${isWired ? "⚡ 24h" : "Éco"}</button>`
          : `<span class="pwr-tog static${isWired ? " is-wired" : ""}">${isWired ? "⚡ 24h" : "Éco"}</span>`;
        const standbyChip = autoStandby ? "Veille Auto" : "En pause";
        const standbySub = autoStandby ? "Batterie · 1 clic ou alerte" : "En pause · éco";
        const envBits: string[] = [];
        if (c.temperature_c != null) envBits.push(`${c.temperature_c.toFixed(1).replace(".", ",")} °C`);
        if (c.wifi_dbm != null) envBits.push(`${c.wifi_dbm} dBm`);
        const envHtml = `<span data-cam-env>${envBits.length ? ` · ${esc(envBits.join(" · "))}` : ""}</span>`;

        if (!isRtc && !canBlinkMse) {
          return `<figure class="cam${isOff ? " is-off" : ""}" data-ha-cam="${esc(c.entity_id)}" data-snap-cam="1">
            <div class="cam-v" data-open-cam="${esc(c.entity_id)}">
              <img alt="${esc(c.name)}" loading="lazy" data-snap="${esc(url)}" src="${esc(url)}?t=${t}" onerror="this.hidden=true;this.nextElementSibling.hidden=false" onload="this.hidden=false;this.nextElementSibling.hidden=true" />
              <div class="cam-ph" hidden>${ic("cam", 24)}<span>${isOff ? "Caméra hors ligne dans l’app Blink" : "Miniature en attente"}</span></div>
              <div class="cam-ov-top">
                <span class="cam-chip ${isOff ? "off" : "snap"}"><i></i><span>${isOff ? "Hors ligne" : `${esc(c.brand || "Photo")} · IA`}</span></span>
              </div>
            </div>
            <figcaption>
              <div class="cam-meta">
                <b data-open-cam="${esc(c.entity_id)}">${esc(c.name)} ${batt}</b>
                <small>${isOff ? `${esc(c.brand || "Blink")} · Hors ligne` : `${esc(c.brand || "Snapshot")} · IA locale`}${envHtml}</small>
              </div>
              <div class="cam-acts">
                ${ctrl && !isOff ? `<button type="button" class="btn sm" data-snap-refresh="${esc(c.entity_id)}">${ic("refresh", 12)} Photo + IA</button>` : ""}
                <button type="button" class="btn sm" data-open-cam="${esc(c.entity_id)}">Ouvrir</button>
                ${assignSel}
                ${pinButton("camera", c.entity_id, c.name)}
              </div>
            </figcaption>
            <div class="cam-ai-res" data-ai-res hidden></div>
          </figure>`;
        }

        if (canBlinkMse) {
          return `<figure class="cam" data-ha-cam="${esc(c.entity_id)}">
            <div class="cam-v" data-open-cam="${esc(c.entity_id)}" title="Ouvrir ${esc(c.name)} en grand (zoom, clarté nuit, IA & historique)">
              <video autoplay muted playsinline poster="${esc(url)}?t=${t}"${isPaused ? " hidden" : ""}></video>
              <img alt="${esc(c.name)}" loading="lazy" data-snap="${esc(url)}" src="${esc(snapSrc)}"${isPaused ? "" : " hidden"} onerror="this.hidden=true;this.nextElementSibling.hidden=false" />
              <div class="cam-ph" hidden>${ic("cam", 24)}<span>Aperçu en attente</span></div>
              <div class="cam-ov-top">
                <span class="cam-chip snap" data-cam-chip><i></i><span data-rtc-qual>${isPaused ? standbyChip : isWired ? "Chaud…" : "Connexion…"}</span></span>
                <button type="button" class="cam-fs-btn" data-open-fs="${esc(c.entity_id)}" aria-label="Plein écran 16:9">⛶</button>
              </div>
              <button type="button" class="cam-play-ov" data-play-ov data-rtc-toggle="${esc(c.entity_id)}"${isPaused ? "" : " hidden"} aria-label="Lancer le direct de ${esc(c.name)}"><span>▶ Direct</span></button>
              <div class="cam-wake" data-rtc-wake${isPaused ? " hidden" : ""}><span class="fl-spin"></span><span>${isWired ? "Direct instantané…" : "Réveil Blink…"}</span></div>
            </div>
            <figcaption>
              <div class="cam-meta">
                <b data-open-cam="${esc(c.entity_id)}">${esc(c.name)} ${batt}</b>
                <small><span data-rtc-status>${isPaused ? standbySub : isWired ? "Flux secteur 24h…" : "Connexion direct Blink…"}</span>${envHtml}</small>
              </div>
              <div class="cam-acts">
                ${ctrl ? (() => { const cf = this.camConfigs.get(c.entity_id); const on = cf ? cf.enabled : true; return `<button type="button" class="ai-tog ${on ? "ai-on" : "ai-off"}" data-toggle-ai="${esc(c.entity_id)}" data-ai-state="${on ? "1" : "0"}" title="Activer / désactiver la détection IA sur cette caméra"><i></i>${on ? (isWired ? "IA 24h" : "IA ON") : "IA OFF"}</button>`; })() : ""}
                ${pwrBtn}
                <button type="button" class="btn sm" data-rtc-toggle="${esc(c.entity_id)}">${isPaused ? "Direct" : "Pause"}</button>
                ${ctrl ? `<button type="button" class="btn sm" data-dash-save="${esc(c.entity_id)}" title="Dashcam : sauver immédiatement les 15 dernières secondes + photo encadrée verte">● −15 s</button>` : ""}
                <button type="button" class="btn sm" data-open-cam="${esc(c.entity_id)}">Ouvrir</button>
                ${assignSel}
                ${pinButton("camera", c.entity_id, c.name)}
              </div>
            </figcaption>
            <div class="cam-ai-res" data-ai-res hidden></div>
          </figure>`;
        }

        return `<figure class="cam" data-ha-cam="${esc(c.entity_id)}">
          <div class="cam-v" data-open-cam="${esc(c.entity_id)}" title="Ouvrir ${esc(c.name)} en grand (zoom, clarté nuit, zones & historique)">
            <video autoplay muted playsinline${isPaused ? " hidden" : ""}></video>
            <img alt="${esc(c.name)}" data-snap="${esc(url)}" src="${esc(snapSrc)}"${isPaused ? "" : " hidden"} />
            <div class="cam-ov-top">
              <span class="cam-chip ${isPaused ? "snap" : "live"}" data-cam-chip><i></i><span data-rtc-qual>${isPaused ? standbyChip : "Direct"}</span></span>
              <button type="button" class="cam-fs-btn" data-open-fs="${esc(c.entity_id)}" aria-label="Plein écran 16:9">⛶</button>
            </div>
            <button type="button" class="cam-play-ov" data-play-ov data-rtc-toggle="${esc(c.entity_id)}"${isPaused ? "" : " hidden"} aria-label="Lancer le direct de ${esc(c.name)}"><span>▶ Direct</span></button>
            <div class="cam-wake" data-rtc-wake${isPaused ? " hidden" : ""}><span class="fl-spin"></span><span>Réveil caméra…</span></div>
          </div>
          <figcaption>
            <div class="cam-meta">
              <b data-open-cam="${esc(c.entity_id)}">${esc(c.name)} ${batt}</b>
              <small data-rtc-status>${isPaused ? standbySub : "Connexion WebRTC…"}</small>
            </div>
            <div class="cam-acts">
              ${ctrl ? (() => { const cf = this.camConfigs.get(c.entity_id); const on = cf ? cf.enabled : true; return `<button type="button" class="ai-tog ${on ? "ai-on" : "ai-off"}" data-toggle-ai="${esc(c.entity_id)}" data-ai-state="${on ? "1" : "0"}" title="Activer / désactiver les alertes de cette caméra"><i></i>${on ? (isWired ? "IA 24h" : "IA ON") : "IA OFF"}</button>`; })() : ""}
              ${pwrBtn}
              <button type="button" class="btn sm" data-rtc-toggle="${esc(c.entity_id)}">${isPaused ? "Direct" : "Pause"}</button>
              <button type="button" class="btn sm" data-open-cam="${esc(c.entity_id)}">Ouvrir</button>
              ${assignSel}
              ${pinButton("camera", c.entity_id, c.name)}
            </div>
          </figcaption>
        </figure>`;
      }),
    ];
    this.set("grid", cards.length ? cards.join("") : `<div class="zone empty-big">${ic("cam", 20)}<span>Aucune caméra</span></div>`);
    // Restore deep-linked camera (#cameras/facade[/tab][?event=ID]) on load/refresh; otherwise land on Vue d'ensemble
    if (!this.selectedCam && this.pendingRouteSlug) {
      const resolved = this.findCamBySlug(this.pendingRouteSlug);
      if (resolved) {
        const tab = this.pendingRouteTab;
        const evId = this.pendingDeepEvent;
        this.pendingRouteSlug = null;
        this.pendingDeepEvent = null;
        this.openStudio(resolved, { tab, eventId: evId, skipUrl: true });
        this.ensureLiveStarted(resolved);
      } else {
        this.renderCamTabs();
      }
    } else if (this.selectedCam && ha.some((c) => c.entity_id === this.selectedCam)) {
      this.openStudio(this.selectedCam, { skipUrl: true });
    } else {
      this.selectedCam = null;
      this.updateBreadcrumb(null);
      this.renderCamTabs();
      this.renderPeekBar();
    }
    if (this.pendingArrivalPeek && !this.selectedCam && ha.length > 0 && this.wallMode === "auto") {
      this.pendingArrivalPeek = false;
      this.peekUntil = Date.now() + 35_000;
      this.peekDone = false;
      for (const c of ha) {
        if (!this.supportsRtc(c.entity_id)) continue;
        if (this.isWiredEntity(c.entity_id) || this.isReachableForAutoPeek(c)) {
          this.pausedRtc[c.entity_id] = false;
        }
      }
      this.renderPeekBar();
    }
    this.startActiveRtc();
  }

  /** Pin state follows placements without re-rendering the streams. */
  private syncPins(): void {
    this.root.querySelectorAll<HTMLElement>("[data-place]").forEach((b) => b.classList.toggle("on", placementOf("camera", b.dataset.place!)?.x != null));
  }

  private stopBlinkCard(): void {
    if (this.blinkCardTimer != null) {
      window.clearTimeout(this.blinkCardTimer);
      this.blinkCardTimer = null;
    }
    const eid = this.activeBlinkLive;
    this.activeBlinkLive = null;
    if (!eid) return;
    const card = this.root.querySelector<HTMLElement>(`[data-ha-cam="${CSS.escape(eid)}"]`);
    if (!card) return;
    const v = card.querySelector<HTMLVideoElement>("[data-blink-vid]");
    if (v) { v.pause(); v.removeAttribute("src"); v.load(); v.hidden = true; }
    const img = card.querySelector<HTMLImageElement>("img[data-snap]");
    if (img) {
      if (img.dataset.liveMj) {
        delete img.dataset.liveMj;
        img.src = `${img.dataset.snap}?t=${Date.now()}`;
      }
      img.hidden = false;
    }
    const wk = card.querySelector<HTMLElement>("[data-blink-wake]");
    if (wk) wk.hidden = true;
    const chip = card.querySelector<HTMLElement>("[data-blink-chip]");
    if (chip) { chip.className = "cam-chip snap"; const sp = chip.querySelector("span"); if (sp) sp.textContent = "Blink · Aperçu"; }
    const fab = card.querySelector<HTMLElement>(".cam-play-fab");
    if (fab) fab.hidden = false;
    card.querySelectorAll<HTMLButtonElement>("figcaption [data-blink-live]").forEach((b) => { b.textContent = "▶ Direct"; b.classList.add("pri"); });
  }

  private startBlinkCard(entityId: string): void {
    if (this.activeBlinkLive === entityId) { this.stopBlinkCard(); return; }
    this.stopBlinkCard();
    this.lastActiveAt = Date.now();
    const card = this.root.querySelector<HTMLElement>(`[data-ha-cam="${CSS.escape(entityId)}"]`);
    if (!card) return;
    this.activeBlinkLive = entityId;
    const v = card.querySelector<HTMLVideoElement>("[data-blink-vid]");
    const img = card.querySelector<HTMLImageElement>("img[data-snap]");
    const wk = card.querySelector<HTMLElement>("[data-blink-wake]");
    const chip = card.querySelector<HTMLElement>("[data-blink-chip]");
    const fab = card.querySelector<HTMLElement>(".cam-play-fab");
    if (fab) fab.hidden = true;
    if (wk) wk.hidden = false;
    card.querySelectorAll<HTMLButtonElement>("figcaption [data-blink-live]").forEach((b) => { b.textContent = "■ Stop"; b.classList.remove("pri"); });

    const ua = navigator.userAgent || "";
    const isIos = /iP(hone|ad|od)/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    const ts = Date.now();

    const startMj = () => {
      if (this.activeBlinkLive !== entityId || !img) return;
      if (v) { v.pause(); v.removeAttribute("src"); v.load(); v.hidden = true; }
      img.dataset.liveMj = "1";
      img.hidden = false;
      img.onload = () => {
        if (this.activeBlinkLive !== entityId) return;
        if (wk) wk.hidden = true;
        if (chip) { chip.className = "cam-chip live"; const sp = chip.querySelector("span"); if (sp) sp.textContent = "Direct · 10 fps"; }
      };
      img.onerror = () => { if (this.activeBlinkLive === entityId) this.stopBlinkCard(); };
      img.src = `${homeApi(S.homeId, `/ha/camera/${encodeURIComponent(entityId)}/live.mjpeg`)}?t=${Date.now()}`;
    };

    if (isIos || !v) { startMj(); return; }

    v.poster = `${homeApi(S.homeId, `/ha/camera/${encodeURIComponent(entityId)}`)}?t=${ts}`;
    v.src = `${homeApi(S.homeId, `/ha/camera/${encodeURIComponent(entityId)}/live.mp4`)}?t=${ts}`;
    v.hidden = false;
    if (img) img.hidden = true;

    const onLive = () => {
      if (this.activeBlinkLive !== entityId) return;
      if (this.blinkCardTimer != null) { window.clearTimeout(this.blinkCardTimer); this.blinkCardTimer = null; }
      if (wk) wk.hidden = true;
      if (chip) {
        chip.className = "cam-chip live";
        const sp = chip.querySelector("span");
        if (sp) sp.textContent = `Direct · ${v.videoHeight ? `${v.videoHeight}p` : "H.264"}`;
      }
    };
    v.onloadeddata = onLive;
    v.onplaying = onLive;
    v.onended = () => { if (this.activeBlinkLive === entityId) this.stopBlinkCard(); };
    v.onerror = () => {
      if (this.activeBlinkLive !== entityId) return;
      if (!v.videoWidth) startMj();
      else this.stopBlinkCard();
    };
    void v.play().catch(() => { /* autoplay guard */ });
    this.blinkCardTimer = window.setTimeout(() => {
      if (this.activeBlinkLive === entityId && !v.videoWidth) startMj();
    }, 18_000);
  }

  private refreshSnapshots(): void {
    if (document.hidden) return;
    const t = Date.now();
    this.root.querySelectorAll<HTMLImageElement>("img[data-snap]").forEach((img) => {
      if (!img.hidden && !img.dataset.liveMj && img.dataset.snap) img.src = `${img.dataset.snap}?t=${t}`;
    });
  }




  private renderCamTabs(): void {
    const bar = this.root.querySelector<HTMLElement>('[data-b="cam-tabs"]');
    if (!bar) return;
    const ha = this.haCams();
    if (!ha.length) {
      bar.hidden = true;
      if (this.studio || this.selectedCam) this.closeStudio(true);
      return;
    }
    if (this.selectedCam && !ha.some((c) => c.entity_id === this.selectedCam)) {
      this.closeStudio(true);
    }
    bar.hidden = false;
    this.root.querySelectorAll<HTMLElement>(".ca-mrow").forEach((r) => r.classList.toggle("on", r.querySelector<HTMLElement>("[data-open-cam]")?.dataset.openCam === this.selectedCam));
    this.renderPeekBar();
    bar.innerHTML = `<button type="button" class="dm-pill${!this.selectedCam ? " on" : ""}" data-cam-tab="">Vue d’ensemble</button>`
      + ha.map((c) => `<button type="button" class="dm-pill${this.selectedCam === c.entity_id ? " on" : ""}" data-cam-tab="${esc(c.entity_id)}">${ic("cam", 13)} ${esc(c.name)}</button>`).join("");
  }

  private closeStudio(skipTabs = false, skipUrl = false): void {
    if (this.studio) {
      // Reparent the live <video> back into its overview card seamlessly (ZERO WebRTC reconnect!)
      const eid = this.studio.entityId;
      const slot = this.studio.getStageSlot();
      const video = slot?.querySelector("video");
      const cardV = this.root.querySelector<HTMLElement>(`[data-ha-cam="${CSS.escape(eid)}"] .cam-v`);
      if (video && cardV) {
        video.controls = false;
        cardV.prepend(video);
      }
      this.studio.destroy();
      this.studio = null;
    }
    this.selectedCam = null;
    const host = this.root.querySelector<HTMLElement>('[data-b="studio-host"]');
    const grid = this.root.querySelector<HTMLElement>('[data-b="grid"]');
    const evSec = this.root.querySelector<HTMLElement>('[data-b="events-sec"]');
    if (host) { host.hidden = true; host.innerHTML = ""; }
    if (grid) grid.hidden = false;
    if (evSec) evSec.hidden = false;
    if (!skipTabs) {
      this.renderCamTabs();
      this.updateBreadcrumb(null);
      if (!skipUrl) this.syncHash(true, null);
    }
  }

  private openStudio(
    entityId: string,
    opts?: { tab?: StudioTab; eventId?: number | null; push?: boolean; skipUrl?: boolean },
  ): void {
    const cam = this.haCams().find((c) => c.entity_id === entityId);
    if (!cam) return this.closeStudio();
    const wantTab = opts?.tab ?? "live";
    if (this.studio?.entityId === entityId) {
      if (opts?.eventId != null) {
        this.studio.openEventById(opts.eventId);
      } else {
        // Opening a camera always returns directly to LIVE view (never stuck on an old replay!)
        this.studio.exitReplay(true);
      }
      if (opts?.tab) this.studio.setTab(opts.tab, true);
      this.updateBreadcrumb(cam.name);
      if (!opts?.skipUrl) this.syncHash(Boolean(opts?.push), opts?.eventId ?? null);
      return;
    }
    this.stopBlinkCard();
    this.closeStudio(true, true);
    this.selectedCam = entityId;
    for (const eid of Array.from(this.rtcSessions.keys())) {
      if (eid !== entityId) this.stopRtc(eid);
    }
    const host = this.root.querySelector<HTMLElement>('[data-b="studio-host"]');
    const grid = this.root.querySelector<HTMLElement>('[data-b="grid"]');
    const evSec = this.root.querySelector<HTMLElement>('[data-b="events-sec"]');
    if (!host) return;
    if (grid) grid.hidden = true;
    if (evSec) evSec.hidden = true;
    host.hidden = false;

    const card = this.root.querySelector<HTMLElement>(`[data-ha-cam="${CSS.escape(entityId)}"]`);
    const hasLiveVideo = this.supportsRtc(entityId);
    const video = hasLiveVideo ? (card?.querySelector<HTMLVideoElement>("video") ?? null) : null;
    const stTxt = hasLiveVideo
      ? (card?.querySelector<HTMLElement>("[data-rtc-status]")?.textContent ?? "En direct…")
      : (card?.querySelector<HTMLElement>("[data-snap-sub]")?.textContent ?? `${cam.brand || "Snapshot"} · Hors ligne`);

    this.studio = new CameraStudio(
      host,
      entityId,
      cam.name,
      () => this.studio?.getStageSlot()?.querySelector<HTMLVideoElement>("video") ?? video,
      () => this.rtcSessions.get(entityId)?.getPc() ?? null,
      (paused) => {
        this.pausedRtc[entityId] = paused;
        const cBtn = card?.querySelector<HTMLButtonElement>(`[data-rtc-toggle="${CSS.escape(entityId)}"]`);
        if (cBtn) cBtn.textContent = paused ? "Direct" : "Pause";
        if (paused) {
          this.stopRtc(entityId);
          this.studio?.setLiveStatus("En pause · éco batterie");
        } else {
          this.startOneRtc(entityId);
        }
      },
      {
        supportsWebrtc: cam.supports_webrtc !== false,
        supportsBlinkLive: Boolean(cam.supports_blink_live),
        online: cam.online ?? true,
        brand: cam.brand ?? null,
        initialTab: wantTab,
        initialEventId: opts?.eventId ?? null,
        quality: this.streamQuality,
        onQualityChange: (q) => this.setStreamQuality(q),
        onBack: () => {
          this.closeStudio();
          this.startActiveRtc();
        },
        onTabChange: () => {
          this.syncHash(false);
        },
        onReplayChange: (evId) => {
          this.syncHash(false, evId);
        },
        onEventCreated: () => {
          this.mediaBust = Date.now();
          void this.loadEvents();
        },
        onConfigSaved: (saved: CameraConfig) => {
          this.camConfigs.set(saved.entity_id, saved);
          this.render();
        },
      },
    );
    const slot = this.studio.getStageSlot();
    if (slot && video) {
      video.controls = false; // Studio provides custom HUD bar with Zoom, Pan, HD Snap, Mute & Fullscreen
      video.hidden = false;
      slot.appendChild(video);
      void video.play().catch(() => {});
    }
    this.studio.setLiveStatus(stTxt);
    const pb = this.studio.getPauseBtn();
    if (pb) pb.textContent = this.pausedRtc[entityId] ? "Direct" : "Pause";
    this.renderCamTabs();
    this.updateBreadcrumb(cam.name);
    if (!opts?.skipUrl) this.syncHash(opts?.push !== false, opts?.eventId ?? null);
  }

  private async loadEvents(): Promise<void> {
    const r = await getJSON<NotificationsResponse>(
      homeApi(S.homeId, `/notifications?category=camera&days=${this.evDays}&limit=500`),
    );
    if (!r || !Array.isArray(r.items)) return;
    this.evItems = r.items;
    this.renderEvents();
  }

  private renderEvents(): void {
    const box = this.root.querySelector<HTMLElement>('[data-b="ev-grid"]');
    const sub = this.root.querySelector<HTMLElement>('[data-b="ev-sub"]');
    if (!box) return;
    const fold = (x: string) => x.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
    const q = fold(this.evQuery.trim());

    const filtered = this.evItems.filter((it) => {
      const hay = fold(`${it.title} ${it.detail} ${new Date(it.ts * 1000).toLocaleString("fr-FR")}`);
      if (this.evType !== "all") {
        if (this.evType === "son" && !hay.includes("son") && !hay.includes("sonnette") && !hay.includes("carillon")) return false;
        else if (this.evType === "animal" && !hay.includes("animal") && !hay.includes("chien") && !hay.includes("chat") && !hay.includes("oiseau")) return false;
        else if (this.evType === "vehicule" && !hay.includes("véhicule") && !hay.includes("vehicule") && !hay.includes("voiture") && !hay.includes("moto") && !hay.includes("camion") && !hay.includes("vélo") && !hay.includes("velo")) return false;
        else if (!["son", "animal", "vehicule"].includes(this.evType) && !hay.includes(this.evType)) return false;
      }
      if (q && !hay.includes(q)) return false;
      return true;
    });
    this.lbFiltered = filtered;
    // Set latest archived event image as poster for each camera video (instant visual preview during battery wakeup!)
    const seenPoster = new Set<string>();
    for (const it of this.evItems) {
      if (it.has_image && it.entity_id && !seenPoster.has(it.entity_id)) {
        seenPoster.add(it.entity_id);
        const v = this.root.querySelector<HTMLVideoElement>(`[data-ha-cam="${CSS.escape(it.entity_id)}"] video`);
        if (v && !v.poster) v.poster = `${homeApi(S.homeId, `/notifications/${it.id}/image`)}?v=${this.mediaBust}`;
      }
    }
    if (sub) {
      sub.textContent = `${filtered.length} événement${filtered.length > 1 ? "s" : ""} · conservation 90 jours sur ${activeHome()?.name ?? "cette maison"}`;
    }
    const jp = this.root.querySelector<HTMLElement>('[data-act="jump-ev"] span');
    if (jp) jp.textContent = `Historique${this.evItems.length ? ` (${this.evItems.length})` : ""}`;
    if (this.pendingDeepEvent != null && !this.pendingRouteSlug && !this.selectedCam) {
      const targetId = this.pendingDeepEvent;
      const idx = this.lbFiltered.findIndex((x) => x.id === targetId);
      if (idx !== -1) {
        this.pendingDeepEvent = null;
        this.openLightbox(idx);
      }
    }
    if (!filtered.length) {
      box.innerHTML = `<div class="empty-big">${ic("cam", 18)}<span>Aucun événement IA enregistré${q || this.evType !== "all" ? " pour ce filtre" : " — les détections Personne / Mouvement apparaîtront ici avec leur capture"}</span></div>`;
      return;
    }

    // Group events by Paris calendar day (Tesla Sentry timeline style)
    const todayKey = new Date().toLocaleDateString("fr-FR");
    const yestKey = new Date(Date.now() - 86400_000).toLocaleDateString("fr-FR");
    const groups = new Map<string, { label: string; items: { it: NotificationItem; idx: number }[] }>();
    filtered.forEach((it, idx) => {
      const d = new Date(it.ts * 1000);
      const dk = d.toLocaleDateString("fr-FR");
      const label = dk === todayKey ? "Aujourd’hui" : dk === yestKey ? "Hier" : d.toLocaleDateString("fr-FR", { weekday: "short", day: "numeric", month: "long" });
      if (!groups.has(dk)) groups.set(dk, { label, items: [] });
      groups.get(dk)!.items.push({ it, idx });
    });

    box.innerHTML = Array.from(groups.values()).map((g) => `
      <div class="ca-ev-day">
        <div class="ca-ev-day-h"><span>${esc(g.label)}</span><small>${g.items.length}</small></div>
        <div class="ca-ev-grid">
          ${g.items.map(({ it, idx }) => {
            const hhmm = new Date(it.ts * 1000).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
            const imgUrl = it.has_image ? `${homeApi(S.homeId, `/notifications/${it.id}/image`)}?v=${this.mediaBust}` : "";
            const badgeCls = it.severity === "alert" ? " sentry-badge alr" : " sentry-badge";
            const vtag = it.has_video ? `<span class="sentry-vtag">▶ Vidéo</span>` : "";
            const vidPrev = it.has_video ? `${homeApi(S.homeId, `/notifications/${it.id}/video`)}?v=${this.mediaBust}` : "";
            return `<button type="button" class="sentry-card" data-ev-open="${idx}"${vidPrev ? ` data-hover-vid="${esc(vidPrev)}"` : ""}>
              ${imgUrl ? `<img src="${esc(imgUrl)}" alt="" loading="lazy" />` : `<div class="sentry-ph">${ic("cam", 22)}</div>`}
              <span class="${badgeCls}">${esc(it.title)}</span>${vtag}
              <div class="sentry-meta"><b>${esc(it.detail.split("·")[0].trim() || "Caméra")}</b><span>${esc(hhmm)}</span></div>
            </button>`;
          }).join("")}
        </div>
      </div>`).join("");
  }

  private openLightbox(idx: number, forceMode?: "video" | "image"): void {
    if (idx < 0 || idx >= this.lbFiltered.length) return;
    this.lbIdx = idx;
    const it = this.lbFiltered[idx];
    const dlg = this.root.querySelector<HTMLDialogElement>('[data-b="ev-lb"]');
    const tEl = this.root.querySelector<HTMLElement>('[data-b="lb-t"]');
    const sEl = this.root.querySelector<HTMLElement>('[data-b="lb-s"]');
    const stg = this.root.querySelector<HTMLElement>('[data-b="lb-stage"]');
    const dl = this.root.querySelector<HTMLAnchorElement>('[data-b="lb-dl"]');
    const sw = this.root.querySelector<HTMLElement>('[data-b="lb-sw"]');
    if (!dlg || !stg) return;
    const dt = new Date(it.ts * 1000).toLocaleString("fr-FR", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    if (tEl) tEl.textContent = it.title;
    if (sEl) sEl.textContent = `${it.detail} · ${dt} (${idx + 1}/${this.lbFiltered.length})`;
    const imgUrl = it.has_image ? `${homeApi(S.homeId, `/notifications/${it.id}/image`)}?v=${this.mediaBust}` : "";
    const vidUrl = it.has_video ? `${homeApi(S.homeId, `/notifications/${it.id}/video`)}?v=${this.mediaBust}` : "";
    const mode: "video" | "image" = forceMode ?? (vidUrl ? "video" : "image");
    this.lbMode = mode;
    const boxHtml = renderAiOverlayHtml(it);
    const hasBoxes = boxHtml.length > 0;
    const trigOff = typeof it.meta?.trigger_offset_sec === "number" ? it.meta.trigger_offset_sec : null;
    const boxBtn = this.root.querySelector<HTMLButtonElement>('[data-act="lb-box"]');
    const trigBtn = this.root.querySelector<HTMLButtonElement>('[data-act="lb-trig"]');
    if (boxBtn) {
      boxBtn.hidden = !(mode === "video" && vidUrl && hasBoxes);
      boxBtn.classList.toggle("on-green", this.lbShowBoxes);
    }
    if (trigBtn) {
      trigBtn.hidden = !(mode === "video" && vidUrl && trigOff != null && trigOff > 1.5);
      if (trigOff != null) trigBtn.textContent = `⌖ ${trigOff.toFixed(0)} s`;
    }
    if (sw) {
      sw.hidden = !(vidUrl && imgUrl);
      sw.querySelectorAll<HTMLButtonElement>("[data-lbm]").forEach((b) =>
        b.setAttribute("aria-pressed", String(b.dataset.lbm === mode))
      );
    }
    if (mode === "video" && vidUrl) {
      stg.innerHTML = `<div class="ai-media-frame nf-lb-frame" data-b="lb-frame">
        <video class="nf-lb-vid" controls autoplay muted playsinline loop${imgUrl ? ` poster="${esc(imgUrl)}"` : ""} src="${esc(vidUrl)}"></video>
        ${hasBoxes ? `<div class="ai-box-layer" data-b="lb-boxes"${this.lbShowBoxes ? "" : " hidden"}>${boxHtml}</div>` : ""}
      </div>`;
      const v = stg.querySelector<HTMLVideoElement>("video");
      const fr = stg.querySelector<HTMLElement>('[data-b="lb-frame"]');
      if (v && fr) {
        v.addEventListener("loadedmetadata", () => {
          if (v.videoWidth > 0 && v.videoHeight > 0) {
            fr.style.aspectRatio = `${v.videoWidth} / ${v.videoHeight}`;
          }
          if (trigOff != null && Number.isFinite(v.duration) && v.duration > 3.5 && trigOff > 2.5 && trigOff < v.duration - 0.5) {
            try { v.currentTime = Math.max(0, trigOff - 2.0); } catch {}
          }
        }, { once: true });
      }
      if (dl) { dl.hidden = false; dl.href = vidUrl; dl.download = `dari-event-${it.id}.mp4`; dl.textContent = "MP4"; }
    } else if (imgUrl) {
      stg.innerHTML = `<img class="nf-lb-img" src="${esc(imgUrl)}" alt="" />`;
      if (dl) { dl.hidden = false; dl.href = imgUrl; dl.download = `dari-event-${it.id}.jpg`; dl.textContent = "Photo"; }
    } else {
      stg.innerHTML = `<div class="empty-big">${ic("cam", 24)}<span>Capture en cours de préparation ou indisponible</span></div>`;
      if (dl) dl.hidden = true;
    }
    if (!this.selectedCam) this.syncHash(false, it.id);
    if (!dlg.open) dlg.showModal();
  }

  private onInput = (e: Event) => {
    const inp = (e.target as HTMLElement).closest<HTMLInputElement>('[data-f="ev-q"]');
    if (!inp) return;
    this.evQuery = inp.value;
    this.renderEvents();
  };

  private onKey = (e: KeyboardEvent) => {
    const dlg = this.root.querySelector<HTMLDialogElement>('[data-b="ev-lb"]');
    if (!dlg?.open) return;
    if (e.key === "ArrowLeft") this.openLightbox(this.lbIdx - 1);
    else if (e.key === "ArrowRight") this.openLightbox(this.lbIdx + 1);
  };

  private onChange = async (e: Event) => {
    const sel = (e.target as HTMLElement).closest<HTMLSelectElement>("[data-assign-cam]");
    if (!sel) return;
    const entity_id = sel.dataset.assignCam!;
    const target_home_id = sel.value;
    sel.disabled = true;
    const r = await send("PUT", homeApi(S.homeId, "/ha/entities/assign"), { entity_id, target_home_id });
    sel.disabled = false;
    if (r.ok) {
      this.stopRtc(entity_id);
      this.drawn = "";
      await loadHa(S.homeId);
      if (target_home_id !== "__hidden__" && target_home_id !== S.homeId) {
        void loadHa(target_home_id);
      }
    }
  };

  private async loadCamConfigs(): Promise<void> {
    const list = await getJSON<CameraConfig[]>(homeApi(S.homeId, "/camera-configs"));
    if (!list) return;
    this.camConfigs.clear();
    for (const c of list) this.camConfigs.set(c.entity_id, c);
    this.render();
    if (this.wallMode === "auto") {
      for (const c of this.haCams()) {
        if (!this.supportsRtc(c.entity_id)) continue;
        if (this.isWiredEntity(c.entity_id) && this.pausedRtc[c.entity_id] !== true && !this.rtcSessions.has(c.entity_id)) {
          this.startOneRtc(c.entity_id, 0);
        } else if (!this.isWiredEntity(c.entity_id) && !this.isPeekActive() && this.pausedRtc[c.entity_id] === undefined && !this.rtcSessions.has(c.entity_id)) {
          this.applyCardStandbyUi(c.entity_id, "Veille Auto", "Batterie · 1 clic ou alerte");
        }
      }
    }
  }

  private disconnectCamSse(): void {
    if (this.evSource) {
      try { this.evSource.close(); } catch { /* noop */ }
      this.evSource = null;
      this.evSourceHome = "";
    }
  }

  private connectCamSse(): void {
    if (!S.homeId || (this.evSource && this.evSourceHome === S.homeId)) return;
    this.disconnectCamSse();
    this.evSourceHome = S.homeId;
    const es = new EventSource(homeApi(S.homeId, "/events"));
    es.addEventListener("cam_event", (ev) => {
      try {
        const d = JSON.parse((ev as MessageEvent).data) as {
          kind: string; id: number; entity_id?: string; title?: string; detail?: string; severity?: string; has_image?: boolean; has_video?: boolean;
        };
        this.mediaBust = Date.now();
        void this.loadEvents();
        this.studio?.reloadEvents();
        if (d.kind === "new" && d.entity_id) {
          this.pulseCamera(d.entity_id);
          this.showToast(d);
          // In "Auto" (activity-driven) wall mode, wake the alerting camera automatically!
          if (this.wallMode === "auto" && this.supportsRtc(d.entity_id) && !this.rtcSessions.has(d.entity_id)) {
            this.pausedRtc[d.entity_id] = false;
            this.startOneRtc(d.entity_id, 0);
          }
        }
      } catch { /* noop */ }
    });
    this.evSource = es;
  }

  private pulseCamera(entityId: string): void {
    const prev = this.alertTimers.get(entityId);
    if (prev != null) window.clearTimeout(prev);
    const card = this.root.querySelector<HTMLElement>(`[data-ha-cam="${CSS.escape(entityId)}"]`);
    const row = this.root.querySelector<HTMLElement>(`.ca-mrow:has([data-open-cam="${CSS.escape(entityId)}"])`);
    card?.classList.add("is-alert");
    row?.classList.add("is-alert");
    const tm = window.setTimeout(() => {
      card?.classList.remove("is-alert");
      row?.classList.remove("is-alert");
      this.alertTimers.delete(entityId);
    }, 12_000);
    this.alertTimers.set(entityId, tm);
  }

  private showToast(d: { id: number; title?: string; detail?: string; has_image?: boolean }): void {
    const wrap = this.root.querySelector<HTMLElement>('[data-b="toasts"]');
    if (!wrap) return;
    const el = document.createElement("button");
    el.type = "button";
    el.className = "ca-toast";
    el.dataset.evId = String(d.id);
    const img = d.has_image ? `<img src="${esc(homeApi(S.homeId, `/notifications/${d.id}/image`))}?v=${Date.now()}" alt="" />` : `<span class="ca-toast-ic">${ic("cam", 16)}</span>`;
    el.innerHTML = `${img}<span><b>${esc(d.title || "Événement IA")}</b><small>${esc(d.detail || "")}</small></span><em>Voir →</em>`;
    wrap.prepend(el);
    while (wrap.children.length > 3) wrap.lastElementChild?.remove();
    window.setTimeout(() => { el.classList.add("out"); window.setTimeout(() => el.remove(), 260); }, 7_500);
  }

  private onCardHoverIn = (e: Event) => {
    const card = (e.target as HTMLElement)?.closest<HTMLElement>("[data-hover-vid]");
    if (!card || card.querySelector("video.sentry-prev")) return;
    const url = card.dataset.hoverVid;
    if (!url) return;
    const v = document.createElement("video");
    v.className = "sentry-prev";
    v.muted = true;
    v.autoplay = true;
    v.loop = true;
    v.playsInline = true;
    v.src = url;
    card.prepend(v);
    void v.play().catch(() => {});
  };

  private onCardHoverOut = (e: Event) => {
    const card = (e.target as HTMLElement)?.closest<HTMLElement>("[data-hover-vid]");
    if (!card) return;
    const v = card.querySelector<HTMLVideoElement>("video.sentry-prev");
    if (v) { v.pause(); v.removeAttribute("src"); v.load(); v.remove(); }
  };

  private setWallMode(mode: "live" | "auto" | "pause"): void {
    this.wallMode = mode;
    localStorage.setItem("dari_cams_wall_mode", mode);
    localStorage.setItem("dari_cams_all_paused", mode === "pause" ? "1" : "0");
    if (mode === "pause") {
      this.peekUntil = 0;
      this.peekDone = true;
      this.setAllPaused(true);
      this.renderPeekBar();
      return;
    }
    if (mode === "live") {
      this.peekUntil = 0;
      this.peekDone = false;
    }
    if (mode === "auto") {
      this.startPeek(35);
      return;
    }
    this.autoSlept = false;
    for (const c of this.haCams()) {
      if (!this.supportsRtc(c.entity_id)) continue;
      if (mode === "live") {
        this.pausedRtc[c.entity_id] = false;
      } else {
        const cfg = this.camConfigs.get(c.entity_id);
        const keep = cfg?.power_mode === "always_on" || c.wired === true;
        this.pausedRtc[c.entity_id] = !keep;
        if (!keep) {
          this.freezePosterFromVideo(c.entity_id);
          this.stopRtc(c.entity_id);
          this.applyCardStandbyUi(c.entity_id, "Veille Auto", "Batterie · 1 clic ou alerte");
        }
      }
    }
    this.startActiveRtc();
    this.render();
  }

  private onClick = async (e: Event) => {
    const t = e.target as HTMLElement;
    if (t.closest('[data-act="peek-go"]')) { this.startPeek(35); return; }
    if (t.closest('[data-act="peek-more"]')) { this.peekUntil = Math.max(Date.now(), this.peekUntil) + 30_000; this.renderPeekBar(); return; }
    if (t.closest('[data-act="peek-rest"]')) {
      if (this.wallMode === "live") {
        this.wallMode = "auto";
        localStorage.setItem("dari_cams_wall_mode", "auto");
      }
      this.endPeek();
      this.render();
      return;
    }
    if (t.closest('[data-act="dismiss-arm"]')) {
      this.armBannerDismissed = true;
      sessionStorage.setItem("dari_hide_arm_banner", "1");
      const bn = this.root.querySelector<HTMLElement>('[data-b="arm-banner"]');
      if (bn) bn.hidden = true;
      return;
    }
    const wallBtn = t.closest<HTMLButtonElement>("[data-wall]");
    if (wallBtn) {
      this.setWallMode(wallBtn.dataset.wall as "live" | "auto" | "pause");
      return;
    }
    const pwrBtn = t.closest<HTMLButtonElement>("[data-toggle-power]");
    if (pwrBtn) {
      e.stopPropagation();
      const eid = pwrBtn.dataset.togglePower!;
      const nextPm = pwrBtn.dataset.pwrState === "always_on" ? "battery_pir" : "always_on";
      const curCfg = this.camConfigs.get(eid);
      pwrBtn.disabled = true;
      const r = await send<CameraConfig>("POST", homeApi(S.homeId, `/ha/camera/${encodeURIComponent(eid)}/toggle-ai`), {
        enabled: curCfg ? curCfg.enabled : true,
        power_mode: nextPm,
      });
      pwrBtn.disabled = false;
      if (r.ok && r.data) {
        this.camConfigs.set(eid, r.data);
        const card = this.root.querySelector<HTMLElement>(`[data-ha-cam="${CSS.escape(eid)}"]`);
        const resEl = card?.querySelector<HTMLElement>("[data-ai-res]");
        if (nextPm === "always_on") {
          this.pausedRtc[eid] = false;
          if (this.wallMode !== "pause" && !this.rtcSessions.has(eid)) this.startOneRtc(eid, 0);
          if (resEl) {
            resEl.hidden = false;
            const otherOutdoor = this.isBlinkMse(eid) && this.haCams().some((x) =>
              x.entity_id !== eid && this.isBlinkMse(x.entity_id) && x.wired !== true && this.camConfigs.get(x.entity_id)?.power_mode === "always_on"
            );
            resEl.textContent = otherOutdoor
              ? "Secteur 24h activé ✓ (Sync Module Blink : 1 extérieure continue fiable à la fois)"
              : "Secteur 24h activé — pré-roll 30 s & direct instantané ✓";
            window.setTimeout(() => { resEl.hidden = true; }, 4200);
          }
        } else if (this.wallMode === "auto") {
          this.freezePosterFromVideo(eid);
          this.stopRtc(eid);
          this.pausedRtc[eid] = true;
          this.applyCardStandbyUi(eid, "Veille Auto", "Batterie · 1 clic ou alerte");
        }
        this.render();
      }
      return;
    }
    const aiBtn = t.closest<HTMLButtonElement>("[data-toggle-ai]");
    if (aiBtn) {
      e.stopPropagation();
      const eid = aiBtn.dataset.toggleAi!;
      const next = aiBtn.dataset.aiState !== "1";
      aiBtn.disabled = true;
      const r = await send<CameraConfig>("POST", homeApi(S.homeId, `/ha/camera/${encodeURIComponent(eid)}/toggle-ai`), { enabled: next });
      aiBtn.disabled = false;
      if (r.ok && r.data) {
        this.camConfigs.set(eid, r.data);
        this.render();
      }
      return;
    }
    const dashBtn = t.closest<HTMLButtonElement>("[data-dash-save]");
    if (dashBtn) {
      e.stopPropagation();
      const eid = dashBtn.dataset.dashSave!;
      const card = this.root.querySelector<HTMLElement>(`[data-ha-cam="${CSS.escape(eid)}"]`);
      const resEl = card?.querySelector<HTMLElement>("[data-ai-res]");
      dashBtn.disabled = true;
      const old = dashBtn.textContent;
      dashBtn.textContent = "Export…";
      const r = await send<{ ok: boolean; title?: string; has_video?: boolean; duration_sec?: number | null }>(
        "POST",
        homeApi(S.homeId, `/ha/camera/${encodeURIComponent(eid)}/save-clip`),
        {},
      );
      dashBtn.disabled = false;
      dashBtn.textContent = old || "● −15 s";
      if (resEl) {
        resEl.hidden = false;
        const ds = r.data && typeof r.data.duration_sec === "number" ? ` ${r.data.duration_sec.toFixed(1)} s` : "";
        resEl.textContent = r.ok && r.data
          ? `${r.data.title || "Clip sauvegardé"} archivé${r.data.has_video ? ` (MP4${ds} + photo)` : " (photo)"} ✓`
          : (r.error ?? "Échec capture");
      }
      if (r.ok) { this.mediaBust = Date.now(); void this.loadEvents(); }
      return;
    }
    const alarmBtn = t.closest<HTMLButtonElement>("[data-alarm]");
    if (alarmBtn) {
      const eid = alarmBtn.dataset.alarm!;
      const armed = alarmBtn.dataset.alarmArmed === "1";
      const oldTxt = alarmBtn.textContent || "";
      alarmBtn.disabled = true;
      alarmBtn.textContent = armed ? "Désarmement…" : "Armement…";
      const r = await send("POST", homeApi(S.homeId, "/ha/service"), {
        domain: "alarm_control_panel",
        service: armed ? "alarm_disarm" : "alarm_arm_away",
        entity_id: eid,
      });
      if (r.ok) {
        this.showToast({
          id: 0,
          title: armed ? "Blink désarmé ✓" : "Blink armé · alertes actives ✓",
          detail: "État confirmé par Home1",
        });
        await loadHa(S.homeId);
        window.setTimeout(() => void loadHa(S.homeId), 1200);
      } else {
        alarmBtn.disabled = false;
        alarmBtn.textContent = oldTxt;
        this.showToast({
          id: 0,
          title: "Échec commande Blink",
          detail: r.error || "Système occupé (307) — réessayez",
        });
      }
      return;
    }
    const blBtn = t.closest<HTMLButtonElement>("[data-blink-live]");
    if (blBtn) {
      e.stopPropagation();
      this.startBlinkCard(blBtn.dataset.blinkLive!);
      return;
    }
    const refBtn = t.closest<HTMLButtonElement>("[data-snap-refresh]");
    if (refBtn) {
      const eid = refBtn.dataset.snapRefresh!;
      if (this.activeBlinkLive === eid) this.stopBlinkCard();
      const card = this.root.querySelector<HTMLElement>(`[data-ha-cam="${CSS.escape(eid)}"]`);
      const resEl = card?.querySelector<HTMLElement>("[data-ai-res]");
      refBtn.disabled = true;
      const prevHtml = refBtn.innerHTML;
      refBtn.textContent = "Analyse…";
      const r = await send<{ ok: boolean; detections: { label_fr: string; score: number }[]; ms: number; notif_id?: number | null }>(
        "POST",
        homeApi(S.homeId, `/ha/camera/${encodeURIComponent(eid)}/refresh?save=1`),
        {},
      );
      refBtn.disabled = false;
      refBtn.innerHTML = prevHtml;
      const img = card?.querySelector<HTMLImageElement>("img[data-snap]");
      if (img && img.dataset.snap) img.src = `${img.dataset.snap}?t=${Date.now()}`;
      if (resEl && r.ok && r.data) {
        const dets = r.data.detections ?? [];
        resEl.hidden = false;
        resEl.textContent = dets.length
          ? `IA locale (${r.data.ms} ms) · ${dets.slice(0, 3).map((d) => `${d.label_fr} ${Math.round(d.score * 100)} %`).join(", ")}${r.data.notif_id ? " · archivé ✓" : ""}`
          : `Photo actualisée · rien détecté (${r.data.ms} ms)`;
        if (r.data.notif_id) { this.mediaBust = Date.now(); void this.loadEvents(); }
      }
      return;
    }
    const wq = t.closest<HTMLButtonElement>("[data-wall-q]");
    if (wq) {
      this.setStreamQuality((wq.dataset.wallQ as StreamQuality) || "hd");
      return;
    }
    const lbm = t.closest<HTMLButtonElement>("[data-lbm]");
    if (lbm && this.lbIdx >= 0) {
      this.openLightbox(this.lbIdx, lbm.dataset.lbm === "image" ? "image" : "video");
      return;
    }
    const camTab = t.closest<HTMLButtonElement>("[data-cam-tab]");
    if (camTab) {
      const target = camTab.dataset.camTab || "";
      if (!target) {
        this.closeStudio();
        this.startActiveRtc();
      } else {
        this.openStudio(target, { tab: "live", eventId: null, push: true });
        this.ensureLiveStarted(target);
      }
      return;
    }
    const fsBtn = t.closest<HTMLButtonElement>("[data-open-fs]");
    if (fsBtn) {
      const eid = fsBtn.dataset.openFs!;
      this.openStudio(eid);
      if (this.supportsRtc(eid) && (this.pausedRtc[eid] || !this.rtcSessions.has(eid))) {
        this.pausedRtc[eid] = false;
        const pb = this.studio?.getPauseBtn();
        if (pb) pb.textContent = "Pause";
        this.startOneRtc(eid);
      }
      this.studio?.toggleFullscreen(true);
      return;
    }
    const openEl = t.closest("[data-rtc-toggle],[data-open-fs],[data-toggle-ai],[data-toggle-power]") ? null : t.closest<HTMLElement>("[data-open-cam]");
    if (openEl) {
      const eid = openEl.dataset.openCam!;
      this.openStudio(eid, { tab: "live", eventId: null, push: true });
      this.ensureLiveStarted(eid);
      return;
    }
    const evIdBtn = t.closest<HTMLElement>("[data-ev-id]");
    if (evIdBtn) {
      const nid = Number(evIdBtn.dataset.evId);
      let idx = this.lbFiltered.findIndex((x) => x.id === nid);
      if (idx === -1) {
        this.lbFiltered = [...this.evItems];
        idx = this.lbFiltered.findIndex((x) => x.id === nid);
      }
      if (idx !== -1) this.openLightbox(idx);
      return;
    }
    const evOpen = t.closest<HTMLElement>("[data-ev-open]");
    if (evOpen) { this.openLightbox(Number(evOpen.dataset.evOpen)); return; }
    const evtBtn = t.closest<HTMLButtonElement>("[data-evt]");
    if (evtBtn) {
      this.evType = evtBtn.dataset.evt!;
      this.root.querySelectorAll<HTMLButtonElement>("[data-evt]").forEach((b) => b.classList.toggle("on", b.dataset.evt === this.evType));
      this.renderEvents();
      return;
    }
    const evdBtn = t.closest<HTMLButtonElement>("[data-evd]");
    if (evdBtn) {
      this.evDays = Number(evdBtn.dataset.evd);
      this.root.querySelectorAll<HTMLButtonElement>("[data-evd]").forEach((b) => b.setAttribute("aria-pressed", String(Number(b.dataset.evd) === this.evDays)));
      void this.loadEvents();
      return;
    }
    if (t.closest('[data-act="lb-close"]') || t.matches('[data-b="ev-lb"]')) {
      this.root.querySelector<HTMLDialogElement>('[data-b="ev-lb"]')?.close();
      if (location.hash.includes("?event=")) history.replaceState(null, "", "#cameras");
      return;
    }
    if (t.closest('[data-act="lb-box"]')) {
      this.lbShowBoxes = !this.lbShowBoxes;
      const bEl = this.root.querySelector<HTMLElement>('[data-b="lb-boxes"]');
      if (bEl) bEl.hidden = !this.lbShowBoxes;
      const btn = this.root.querySelector<HTMLElement>('[data-act="lb-box"]');
      if (btn) btn.classList.toggle("on-green", this.lbShowBoxes);
      return;
    }
    if (t.closest('[data-act="lb-trig"]') && this.lbIdx >= 0) {
      const off = this.lbFiltered[this.lbIdx]?.meta?.trigger_offset_sec;
      const v = this.root.querySelector<HTMLVideoElement>('[data-b="lb-stage"] video');
      if (v && typeof off === "number") { try { v.currentTime = Math.max(0, off - 1.5); void v.play(); } catch {} }
      return;
    }
    if (t.closest('[data-act="lb-prev"]')) { this.openLightbox(this.lbIdx - 1, this.lbMode); return; }
    if (t.closest('[data-act="lb-next"]')) { this.openLightbox(this.lbIdx + 1); return; }
    if (t.closest('[data-act="lb-del"]') && this.lbIdx >= 0 && this.lbFiltered[this.lbIdx]) {
      const id = this.lbFiltered[this.lbIdx].id;
      await send("DELETE", homeApi(S.homeId, `/notifications/${id}`));
      this.root.querySelector<HTMLDialogElement>('[data-b="ev-lb"]')?.close();
      void this.loadEvents();
      return;
    }
    const pin = t.closest<HTMLElement>("[data-place]");
    if (pin) return this.pt?.arm(pin.dataset.place!);
    const rtcBtn = t.closest<HTMLButtonElement>("[data-rtc-toggle]");
    if (rtcBtn) {
      e.stopPropagation();
      const eid = rtcBtn.dataset.rtcToggle!;
      const wasActive = this.rtcSessions.has(eid);
      const nowPaused = wasActive;
      this.pausedRtc[eid] = nowPaused;
      if (!nowPaused && this.allPaused) {
        this.wallMode = "auto";
        localStorage.setItem("dari_cams_wall_mode", "auto");
        localStorage.setItem("dari_cams_all_paused", "0");
        for (const c of this.haCams()) {
          if (c.entity_id !== eid && this.pausedRtc[c.entity_id] === undefined) this.pausedRtc[c.entity_id] = true;
        }
      }
      const card = this.root.querySelector<HTMLElement>(`[data-ha-cam="${CSS.escape(eid)}"]`);
      const footBtn = card?.querySelector<HTMLButtonElement>(`figcaption [data-rtc-toggle="${CSS.escape(eid)}"]`);
      if (footBtn) footBtn.textContent = nowPaused ? "Direct" : "Pause";
      if (nowPaused) {
        this.freezePosterFromVideo(eid);
        this.stopRtc(eid);
        const img = card?.querySelector<HTMLImageElement>("img[data-snap]");
        if (img && img.dataset.liveMj) { delete img.dataset.liveMj; img.src = `${img.dataset.snap}?t=${Date.now()}`; }
        this.applyCardStandbyUi(
          eid,
          this.wallMode === "auto" && !this.isWiredEntity(eid) ? "Veille Auto" : "En pause",
          this.isWiredEntity(eid) ? "Pause affichage · pré-roll 30 s actif" : "En pause · batterie préservée",
        );
      } else {
        this.releaseBatteryBlinkSiblings(eid);
        this.startOneRtc(eid);
      }
      return;
    }
    const fl = t.closest<HTMLElement>("[data-flow]");
    if (fl) {
      const [handler, name] = fl.dataset.flow!.split("|");
      return void this.flow.open(handler, name);
    }
    const m = t.closest<HTMLElement>("[data-mode]");
    if (m) {
      const [id, mode] = m.dataset.mode!.split(":");
      this.modes[id] = mode as Mode;
      return this.render();
    }
    const d = t.closest<HTMLButtonElement>("[data-del]");
    if (d) {
      d.disabled = true;
      const r = await send("DELETE", `/api/cameras/${encodeURIComponent(d.dataset.del!)}`);
      d.disabled = false;
      if (r.ok) return loadCameras();
      return say(this.root.querySelector('[data-b="msg"]'), r.error ?? "Échec", "err");
    }
    const fill = t.closest<HTMLElement>("[data-fill]");
    if (fill) {
      const f = this.scan?.findings[Number(fill.dataset.fill)];
      if (!f) return;
      const set = (k: string, v: string) => { const el = this.root.querySelector<HTMLInputElement | HTMLSelectElement>(`[data-f="${k}"]`); if (el) el.value = v; };
      set("name", f.name);
      if (["rtsp", "tapo", "onvif", "mjpeg"].includes(f.suggested_kind)) set("kind", f.suggested_kind);
      set("url", f.suggested_url);
      this.root.querySelector<HTMLInputElement>('[data-f="url"]')?.focus();
      return;
    }
    const act = t.closest<HTMLButtonElement>("[data-act]")?.dataset.act;
    if (act === "toggle-all-live") { this.setAllPaused(!this.allPaused); return; }
    if (act === "toggle-twin") { this.showTwin = !this.showTwin; this.render(); if (this.showTwin) window.setTimeout(() => this.pt?.refresh(), 40); return; }
    if (act === "toggle-add") { this.showAdd = !this.showAdd; this.render(); return; }
    if (act === "jump-ev") {
      if (this.studio) this.closeStudio();
      this.root.querySelector("#cam-events")?.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    if (act === "add") return this.add();
    if (act === "scan") return this.runScan(t.closest<HTMLButtonElement>("[data-act]")!);
  };

  private async add(): Promise<void> {
    const msg = this.root.querySelector('[data-b="msg"]');
    const name = val(this.root, '[data-f="name"]'), source_url = val(this.root, '[data-f="url"]');
    if (!name || !source_url) return say(msg, "Nom et URL requis", "err");
    say(msg, "Connexion…");
    const r = await send("POST", "/api/cameras", { name, location: val(this.root, '[data-f="loc"]') || "Extérieur", kind: val(this.root, '[data-f="kind"]'), source_url });
    if (!r.ok) return say(msg, r.error ?? "Échec", "err");
    const pmode = val(this.root, '[data-f="pmode"]') || "always_on";
    if (pmode !== "none") {
      say(msg, "Flux ajouté — activation IA Frigate (YOLOX-s)…");
      const fr = await send("POST", homeApi(S.homeId, "/frigate/provision"), { name, source_url, power_mode: pmode });
      if (!fr.ok) say(msg, `Flux ajouté (Frigate: ${fr.error ?? "non configuré"})`, "ok");
      else say(msg, `Caméra connectée + IA Frigate (${pmode === "always_on" ? "24h/24" : "réveil PIR 45 s"}) ✓`, "ok");
    } else {
      say(msg, "Flux ajouté ✓", "ok");
    }
    this.root.querySelector<HTMLInputElement>('[data-f="url"]')!.value = "";
    await loadCameras();
  }

  private async runScan(btn: HTMLButtonElement): Promise<void> {
    const msg = this.root.querySelector('[data-b="msg"]');
    btn.disabled = true;
    say(msg, "Scan en cours…");
    const r = await send<LanScanResponse>("POST", "/api/cameras/scan");
    btn.disabled = false;
    if (!r.ok || !r.data) return say(msg, r.error ?? "Échec du scan", "err");
    this.scan = r.data;
    say(msg, `${r.data.findings.length} trouvée(s) sur ${r.data.scanned_hosts} hôtes`, "ok");
    this.set("scan", `${r.data.deco_nat_warning ? `<p class="warn">${ic("alert", 14)} Le Deco est en mode routeur : les appareils derrière lui (192.168.x.x) sont invisibles. Passez-le en point d’accès puis relancez.</p>` : ""}
      ${r.data.findings.map((f, i) => `<div class="row"><span class="nm"><b>${esc(f.name)}</b><small>${esc(f.ip)} · ${esc(f.detected_role)}${f.open_ports.length ? ` · ports ${f.open_ports.join(", ")}` : ""}</small></span>${f.suggested_url ? `<button type="button" class="btn sm" data-fill="${i}">Pré-remplir</button>` : ""}</div>`).join("")}`);
  }
}
