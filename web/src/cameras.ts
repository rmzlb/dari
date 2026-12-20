/* Cameras: a video wall under the top bar, one studio per camera, one history.
   Wired and cloud WebRTC cameras play on the wall. Battery Blink cameras join them for thirty seconds each time
   the page opens, then rest on their last picture until one is opened.
   Streams run only while this page is shown and the tab is visible. */
import { getJSON, homeApi, send } from "./api";
import { camName, eventCamName, eventCardHtml, eventMedia, markEventSeen, STATE_LABEL, type TileState } from "./cam-ui";
import { CameraStudio, type CameraConfig, type StudioTab } from "./camera-studio";
import { HaFlow } from "./ha-flow";
import { startGo2rtcMse, type MseState } from "./mse-player";
import { isIosNative } from "./native-bridge";
import { pinButton, placementOf, PlaceTwin } from "./place";
import { activeHa, canManage, canManagePrimary, isPrimary, loadCameras, loadHa, S, type Page, type Topic } from "./store";
import type { CameraPublic, HaEntity, LanScanResponse, NotificationItem, NotificationsResponse } from "./types";
import { dayShort, esc, hm, ic, say, val } from "./ui";
import { attachVideoTracks } from "./video-tracks";

const CAM_DRIVERS: [handler: string, name: string][] = [["blink", "Blink"], ["reolink", "Reolink"], ["tplink", "Tapo"]];
const ACTIVITY = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart"] as const;
const IDLE_MS = 300_000;
/** How long opening the page wakes the battery cameras. */
const WAKE_MS = 30_000;

type EvType = "all" | "person" | "animal" | "vehicle" | "motion";
const EV_TYPES: [EvType, string, RegExp][] = [
  ["person", "Personnes", /personne/],
  ["animal", "Animaux", /animal|chien|chat|oiseau/],
  ["vehicle", "Véhicules", /vehicule|voiture|moto|camion|velo/],
  ["motion", "Mouvements", /mouvement/],
];
const fold = (x: string) => x.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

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
  video.muted = true;
  video.defaultMuted = true;
  video.playsInline = true;
  video.autoplay = true;
  video.setAttribute("muted", "");
  video.setAttribute("playsinline", "");
  video.setAttribute("webkit-playsinline", "");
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
  private camConfigs = new Map<string, CameraConfig>();
  private rtcSessions = new Map<string, RtcHandle>();
  private tileStates = new Map<string, TileState>();
  private frozenPosters = new Map<string, { url: string; at: number }>();
  private retryTimers = new Map<string, number>();
  private alertTimers = new Map<string, number>();
  private visibleTiles = new Set<string>();
  private tileObserver: IntersectionObserver | null = null;
  private evSource: EventSource | null = null;
  private evSourceHome = "";
  private pendingDeepEvent: number | null = null;
  private pendingRouteSlug: string | null = null;
  private pendingRouteTab: StudioTab = "live";
  private hideTimer: number | null = null;
  private resumeStudio = false;
  private lastActiveAt = Date.now();
  private slept = false;
  private wakePending = true;
  private wakeUntil = 0;
  private wakeTimer: number | null = null;
  private timers: number[] = [];
  private drawn = "";
  private evItems: NotificationItem[] = [];
  private evType: EvType = "all";
  private evQuery = "";
  private lbId: number | null = null;
  private lbFiltered: NotificationItem[] = [];
  private lbDelAsk = false;
  private lbTouchX: number | null = null;
  private lbStopTracks: (() => void) | null = null;
  private selectedCam: string | null = null;
  private showPlan = localStorage.getItem("dari_cams_plan") === "1";
  private showAdd = false;
  private showEvents = false;
  private disarmAsk: { eid: string; timer: number } | null = null;
  private mediaBust = Date.now();
  private studio: CameraStudio | null = null;
  private flow!: HaFlow;
  private pt: PlaceTwin | null = null;
  private scan: LanScanResponse | null = null;

  mount(root: HTMLElement): void {
    this.root = root;
    this.wakePending = true;
    const admin = isPrimary() && canManagePrimary();
    root.innerHTML = `
      <section class="ca">
        <h1 class="sr">Caméras</h1>
        <div class="ca-bar" data-b="bar"></div>
        <section class="zone ca-plan" data-b="plan" hidden>
          <div class="ca-twin" data-b="twin"></div>
          <div class="ca-pins" data-b="pins"></div>
        </section>
        <section class="zone ca-add" data-b="add" hidden>
          <div class="ca-add-hd"><b>Ajouter une caméra</b><button type="button" class="ibtn" data-act="toggle-add" aria-label="Fermer">${ic("x", 14)}</button></div>
          <div class="acts" data-b="drivers"></div>
          ${admin ? `<details class="ca-local">
            <summary>Flux vidéo local</summary>
            <div class="form">
              <label>Nom<input data-f="name" placeholder="Entrée" /></label>
              <label>Adresse du flux<input data-f="url" placeholder="rtsp://…" autocomplete="off" spellcheck="false" /></label>
              <div class="acts"><button type="button" class="btn pri sm" data-act="add">Connecter</button><button type="button" class="btn sm" data-act="scan">Chercher sur le réseau</button><span class="msg" data-b="msg"></span></div>
            </div>
            <div data-b="scan"></div>
          </details>` : ""}
        </section>
        <div data-b="studio-host" hidden></div>
        <div class="cams" data-b="grid"></div>
        <section class="ca-ev" id="cam-events" data-b="events-sec" hidden>
          <div class="ca-ev-hd">
            <h2>Historique</h2>
            <div class="ca-chips" data-b="ev-types"></div>
            <label class="ca-search">${ic("search", 14)}<input data-f="ev-q" type="search" placeholder="Rechercher" aria-label="Rechercher dans l’historique" autocomplete="off" spellcheck="false" /></label>
          </div>
          <div class="ca-days" data-b="ev-grid"></div>
        </section>
        <div class="ca-toasts" data-b="toasts" aria-live="polite"></div>
        <dialog class="wz ca-lb" data-b="ev-lb" aria-label="Événement caméra">
          <div class="ca-lb-hd">
            <div class="ca-lb-t"><b data-b="lb-t"></b><small data-b="lb-s"></small></div>
            <button type="button" class="ibtn ca-lb-x" data-act="lb-close" aria-label="Fermer">${ic("x", 16)}</button>
          </div>
          <div class="ca-lb-stage" data-b="lb-stage"></div>
          <div class="ca-lb-ft">
            <div class="ca-lb-nav">
              <button type="button" class="ibtn" data-act="lb-prev" aria-label="Événement précédent">${ic("chevL", 16)}</button>
              <span class="ca-lb-pos" data-b="lb-pos"></span>
              <button type="button" class="ibtn" data-act="lb-next" aria-label="Événement suivant">${ic("chevR", 16)}</button>
            </div>
            <div class="ca-lb-acts">
              <a class="ibtn" data-b="lb-dl" download aria-label="Télécharger">${ic("dl", 16)}</a>
              <button type="button" class="btn sm ghost" data-act="lb-del" hidden>Supprimer</button>
            </div>
          </div>
        </dialog>
      </section>`;
    root.addEventListener("click", this.onClick);
    root.addEventListener("input", this.onInput);
    const lbStage = this.q("lb-stage");
    lbStage?.addEventListener("touchstart", this.onLbTouchStart, { passive: true });
    lbStage?.addEventListener("touchend", this.onLbTouchEnd, { passive: true });
    this.q("ev-lb")?.addEventListener("close", this.onLightboxClose);
    document.addEventListener("keydown", this.onKey);
    document.addEventListener("visibilitychange", this.onVisibility);
    for (const ev of ACTIVITY) window.addEventListener(ev, this.onActivity, { passive: true });
    this.timers.push(window.setInterval(() => this.checkIdle(), 5_000));
    this.timers.push(window.setInterval(() => this.refreshSnapshots(), 45_000));
    this.timers.push(window.setInterval(() => void loadHa(), 60_000));
    this.flow = new HaFlow(S.homeId, () => loadHa());
    this.readHashIntent();
    this.render();
    if (this.showEvents) this.updateBreadcrumb("Historique");
    void loadHa();
    void this.loadCamConfigs();
    void this.loadEvents();
    this.connectCamSse();
  }

  async onRefresh(): Promise<void> {
    this.slept = false;
    this.wakePending = true;
    this.frozenPosters.clear();
    this.drawn = "";
    await Promise.all([loadHa(), this.loadCamConfigs(), this.loadEvents()]);
    this.render();
  }

  update(t: Topic): void {
    if (t === "cameras" || t === "ha" || t === "placements" || t === "homes") this.render();
    if (t === "notifs" || t === "home") void this.loadEvents();
    if (t === "home") { this.frozenPosters.clear(); this.wakePending = true; void loadHa(); void this.loadCamConfigs(); this.connectCamSse(); }
    if (t === "homes" || t === "home") this.pt?.refresh();
  }

  unmount(): void {
    if (this.hideTimer != null) { window.clearTimeout(this.hideTimer); this.hideTimer = null; }
    if (this.wakeTimer != null) { window.clearTimeout(this.wakeTimer); this.wakeTimer = null; }
    this.wakeUntil = 0;
    if (this.disarmAsk) window.clearTimeout(this.disarmAsk.timer);
    this.timers.forEach(clearInterval);
    this.timers = [];
    this.retryTimers.forEach(clearTimeout);
    this.retryTimers.clear();
    this.alertTimers.forEach(clearTimeout);
    this.alertTimers.clear();
    this.tileObserver?.disconnect();
    this.tileObserver = null;
    this.visibleTiles.clear();
    this.stopAllStreams();
    this.closeStudio(true, true);
    this.flow.destroy();
    this.pt?.destroy();
    this.pt = null;
    this.disconnectCamSse();
    document.removeEventListener("keydown", this.onKey);
    document.removeEventListener("visibilitychange", this.onVisibility);
    for (const ev of ACTIVITY) window.removeEventListener(ev, this.onActivity);
    this.root.removeEventListener("click", this.onClick);
    this.root.removeEventListener("input", this.onInput);
    this.root.querySelectorAll("video").forEach((v) => { v.pause(); v.removeAttribute("src"); v.srcObject = null; v.load(); });
  }

  /* ── Routing: #cameras, #cameras/<slug>[/reglages][?event=ID], #cameras?event=ID ── */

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

  private parseCamHash(): { slug: string | null; history: boolean; tab: StudioTab; eventId: number | null } {
    const [pathPart, qs = ""] = location.hash.replace(/^#/, "").split("?");
    const segs = pathPart.split("/").filter(Boolean);
    const rawSlug = segs[0] === "cameras" && segs[1] ? decodeURIComponent(segs[1]) : null;
    const isHist = rawSlug?.toLowerCase() === "historique" || rawSlug?.toLowerCase() === "history";
    const slug = isHist ? null : rawSlug;
    const sub = segs[0] === "cameras" && segs[2] ? segs[2].toLowerCase() : "";
    const tab: StudioTab = ["reglages", "settings", "zones", "triggers"].includes(sub) ? "settings" : "live";
    const mEv = qs.match(/(?:^|&)event=(\d+)/);
    return { slug, history: isHist, tab, eventId: mEv ? Number(mEv[1]) : null };
  }

  private readHashIntent(): void {
    const r = this.parseCamHash();
    this.pendingRouteSlug = r.slug;
    this.pendingRouteTab = r.tab;
    this.pendingDeepEvent = r.eventId;
    if (r.history || (!r.slug && r.eventId != null)) this.showEvents = true;
  }

  private updateBreadcrumb(name: string | null): void {
    const el = document.querySelector<HTMLElement>('[data-b="cur-sec"]');
    if (el && S.section === "cameras") el.textContent = name ? `Caméras / ${name}` : "Caméras";
  }

  private syncHash(push = false, evOverride?: number | null): void {
    if (S.section !== "cameras") return;
    let next = this.showEvents && !this.selectedCam ? "#cameras/historique" : "#cameras";
    if (this.selectedCam) {
      next = `#cameras/${encodeURIComponent(this.camSlug(this.selectedCam))}`;
      const evId = evOverride !== undefined ? evOverride : null;
      if (evId != null) next += `?event=${evId}`;
    } else if (evOverride != null) {
      next = `${this.showEvents ? "#cameras/historique" : "#cameras"}?event=${evOverride}`;
    }
    if (location.hash === next) return;
    if (push) history.pushState(null, "", location.pathname + next);
    else history.replaceState(null, "", location.pathname + next);
  }

  private setHistoryMode(on: boolean, opts?: { push?: boolean; skipUrl?: boolean }): void {
    this.showEvents = on;
    if (on) {
      for (const eid of Array.from(this.rtcSessions.keys())) this.rest(eid);
    }
    this.renderBar();
    this.renderPlan();
    this.renderAdd();
    this.renderGrid();
    this.renderEvents();
    this.updateBreadcrumb(on ? "Historique" : null);
    if (!opts?.skipUrl) this.syncHash(Boolean(opts?.push), null);
    if (!on) this.startWall();
    else window.scrollTo(0, 0);
  }

  onRoute(): void {
    const r = this.parseCamHash();
    if (!r.slug) {
      this.pendingRouteSlug = null;
      this.pendingRouteTab = "live";
      this.pendingDeepEvent = null;
      if (this.studio || this.selectedCam) {
        this.closeStudio(false, true);
      }
      const wantHist = r.history || r.eventId != null;
      if (wantHist !== this.showEvents) {
        this.setHistoryMode(wantHist, { skipUrl: true });
      } else {
        this.updateBreadcrumb(this.showEvents ? "Historique" : null);
        if (!this.showEvents) this.startWall();
      }
      const dlg = this.q<HTMLDialogElement>("ev-lb");
      if (r.eventId != null) {
        const idx = this.lbFiltered.findIndex((x) => x.id === r.eventId);
        if (idx !== -1) this.openLightbox(idx);
        else {
          this.pendingDeepEvent = r.eventId;
          void this.loadEvents();
        }
      } else if (dlg?.open) {
        dlg.close();
      }
      return;
    }
    const eid = this.findCamBySlug(r.slug);
    if (!eid) {
      this.pendingRouteSlug = r.slug;
      this.pendingRouteTab = r.tab;
      this.pendingDeepEvent = r.eventId;
      void loadHa();
      if (r.eventId != null) void this.loadEvents();
      return;
    }
    const dlg = this.q<HTMLDialogElement>("ev-lb");
    if (dlg?.open) dlg.close();
    this.openStudio(eid, { tab: r.tab, eventId: r.eventId, skipUrl: true });
    if (r.eventId != null && !this.evItems.some((x) => x.id === r.eventId)) void this.loadEvents();
  }

  /* ── Data ───────────────────────────────────────────────────────── */

  private q<T extends HTMLElement = HTMLElement>(k: string): T | null {
    return this.root.querySelector<T>(`[data-b="${k}"]`);
  }

  private setIfChanged(k: string, html: string): void {
    const el = this.q(k);
    if (el && el.dataset.html !== html) {
      el.innerHTML = html;
      el.dataset.html = html;
    }
  }

  private local(): CameraPublic[] {
    return isPrimary() ? S.cameras?.cameras ?? [] : [];
  }

  private haCams(): HaEntity[] {
    const ha = activeHa();
    return ha?.configured && ha.reachable ? ha.cameras : [];
  }

  private cam(eid: string): HaEntity | undefined {
    return this.haCams().find((c) => c.entity_id === eid);
  }

  private card(eid: string): HTMLElement | null {
    return this.root.querySelector<HTMLElement>(`[data-ha-cam="${CSS.escape(eid)}"]`);
  }

  /** Home Assistant knows the power source of Blink cameras; the stored mode only fills the gaps. */
  private isWiredEntity(eid: string): boolean {
    const cam = this.cam(eid);
    if (cam?.wired != null) return cam.wired;
    return this.camConfigs.get(eid)?.power_mode === "always_on";
  }

  private supportsRtc(eid: string): boolean {
    const cam = this.cam(eid);
    if (!cam || cam.online === false) return false;
    return cam.supports_webrtc !== false || Boolean(cam.supports_blink_live);
  }

  private isBlinkMse(eid: string): boolean {
    const cam = this.cam(eid);
    return Boolean(cam && cam.supports_webrtc === false && cam.supports_blink_live && cam.online !== false);
  }

  /** A wired Blink Mini sharing a Sync Module with battery cameras must rest after WAKE_MS
      so an idle open tab never locks the Sync Module 2 with code 307 ("System is busy"). */
  private sharesBlinkBatteryNet(c: HaEntity | undefined): boolean {
    if (!c || !this.isBlinkMse(c.entity_id)) return false;
    return this.haCams().some((o) => o.entity_id !== c.entity_id && this.isBlinkMse(o.entity_id) && !this.isWiredEntity(o.entity_id));
  }

  private wantsWall(c: HaEntity): boolean {
    if (!this.supportsRtc(c.entity_id)) return false;
    const continuousWired = this.isWiredEntity(c.entity_id) && !this.sharesBlinkBatteryNet(c);
    return continuousWired || c.supports_webrtc !== false || Date.now() < this.wakeUntil;
  }

  private lowBattery(c: HaEntity): boolean {
    return c.battery_low === true || (c.battery_pct != null && c.battery_pct <= 20);
  }

  private async loadCamConfigs(): Promise<void> {
    const list = await getJSON<CameraConfig[]>(homeApi(S.homeId, "/camera-configs"));
    if (!list) return;
    this.camConfigs.clear();
    for (const c of list) this.camConfigs.set(c.entity_id, c);
    this.render();
  }

  private async loadEvents(): Promise<void> {
    const r = await getJSON<NotificationsResponse>(homeApi(S.homeId, "/notifications?category=camera&days=90&limit=500"));
    if (!r || !Array.isArray(r.items)) return;
    this.evItems = r.items;
    this.renderBar();
    this.renderEvents();
    this.applyEventPosters();
    this.studio?.reloadEvents();
  }

  /* ── Streams ────────────────────────────────────────────────────── */

  private videoFor(eid: string): HTMLVideoElement | null {
    if (this.studio?.entityId === eid) return this.studio.getStageSlot()?.querySelector("video") ?? null;
    return this.card(eid)?.querySelector("video") ?? null;
  }

  private isCompactMobile(): boolean {
    return isIosNative() || window.innerWidth <= 860;
  }

  private setTileState(eid: string, state: TileState): void {
    this.tileStates.set(eid, state);
    const card = this.card(eid);
    if (card) {
      card.dataset.state = state;
      const lb = card.querySelector<HTMLElement>("[data-cam-state]");
      if (lb) lb.textContent = STATE_LABEL[state];
      const v = card.querySelector<HTMLVideoElement>("video");
      const img = card.querySelector<HTMLImageElement>("img[data-snap]");
      const showVideo = Boolean(v) && (state === "live" || (state === "connecting" && (v?.readyState ?? 0) >= 2)) && !img?.dataset.mjpeg;
      // Never set display:none (hidden) on active <video>: iOS WKWebView suspends ManagedMediaSource
      // & WebRTC hardware decoding when a video element is hidden. Instead cross-fade the poster img above it.
      card.dataset.video = showVideo ? "1" : "0";
      if (v) v.hidden = Boolean(img?.dataset.mjpeg);
    }
    if (this.studio?.entityId === eid) this.studio.setState(state);
  }

  private startStream(eid: string, startDelayMs = 0): void {
    if (!this.supportsRtc(eid)) return;
    if (document.hidden) {
      if (eid === this.selectedCam) this.resumeStudio = true;
      return;
    }
    const video = this.videoFor(eid);
    if (!video) return;
    this.stopStream(eid);
    this.clearRetry(eid);
    this.setTileState(eid, "connecting");
    const handle = this.isBlinkMse(eid)
      ? startGo2rtcMse(S.homeId, eid, video, (s) => this.onMseState(eid, s), startDelayMs, "hd")
      : startHaWebRtc(S.homeId, eid, video, (s) => this.onRtcState(eid, s));
    this.rtcSessions.set(eid, handle);
  }

  private onMseState(eid: string, s: MseState): void {
    if (s === "live") return this.setTileState(eid, "live");
    if (s !== "fallback") return this.setTileState(eid, "connecting");
    // Browsers without MediaSource get the same live stream as MJPEG frames.
    const url = `${homeApi(S.homeId, `/ha/camera/${encodeURIComponent(eid)}/live.mjpeg`)}?t=${Date.now()}`;
    const slot = this.studio?.entityId === eid ? this.studio.getStageSlot() : null;
    const img = slot ? slot.querySelector<HTMLImageElement>("img[data-mjpeg]") ?? slot.appendChild(document.createElement("img")) : this.card(eid)?.querySelector<HTMLImageElement>("img[data-snap]");
    if (!img) return this.setTileState(eid, "standby");
    img.dataset.mjpeg = "1";
    img.hidden = false;
    img.src = url;
    const v = this.videoFor(eid);
    if (v) v.hidden = true;
    this.setTileState(eid, "live");
  }

  private onRtcState(eid: string, s: "connecting" | "live" | "fallback"): void {
    const v = s === "live" ? this.videoFor(eid) : null;
    if (v && v.readyState < 2) {
      // Connected is not yet watchable: "Direct" waits for the first picture.
      const reveal = () => { if (this.rtcSessions.has(eid)) this.setTileState(eid, "live"); };
      v.addEventListener("loadeddata", reveal, { once: true });
      v.addEventListener("playing", reveal, { once: true });
      void v.play().catch(() => {});
      return this.setTileState(eid, "connecting");
    }
    if (s !== "fallback") return this.setTileState(eid, s);
    this.rtcSessions.delete(eid);
    this.setTileState(eid, "standby");
    this.scheduleRetry(eid);
  }

  private stopStream(eid: string): void {
    const h = this.rtcSessions.get(eid);
    if (h) {
      h.stop();
      this.rtcSessions.delete(eid);
    }
    const card = this.card(eid);
    const img = card?.querySelector<HTMLImageElement>("img[data-snap]");
    if (img?.dataset.mjpeg) {
      delete img.dataset.mjpeg;
      img.src = this.frozenPosters.get(eid)?.url ?? `${img.dataset.snap}?t=${Date.now()}`;
    }
    this.studio?.getStageSlot()?.querySelector("img[data-mjpeg]")?.remove();
  }

  private stopAllStreams(): void {
    for (const eid of Array.from(this.rtcSessions.keys())) this.stopStream(eid);
  }

  /** Stop a stream but keep its last frame on screen. */
  private rest(eid: string): void {
    this.freezePoster(eid);
    this.stopStream(eid);
    this.setTileState(eid, this.cam(eid)?.online === false ? "offline" : "standby");
  }

  private freezePoster(eid: string): void {
    const v = this.videoFor(eid);
    if (!v || v.videoWidth < 64 || v.videoHeight < 64) return;
    try {
      const c = document.createElement("canvas");
      c.width = Math.min(960, v.videoWidth);
      c.height = Math.round((c.width * v.videoHeight) / v.videoWidth);
      c.getContext("2d")?.drawImage(v, 0, 0, c.width, c.height);
      const url = c.toDataURL("image/jpeg", 0.84);
      this.frozenPosters.set(eid, { url, at: Date.now() });
      v.poster = url;
      const img = this.card(eid)?.querySelector<HTMLImageElement>("img[data-snap]");
      if (img) img.src = url;
    } catch { /* frame not readable */ }
  }

  private bindTileObserver(): void {
    this.tileObserver?.disconnect();
    this.tileObserver = null;
    this.visibleTiles.clear();
    if (!this.isCompactMobile() || typeof IntersectionObserver === "undefined") return;
    const grid = this.q("grid");
    if (!grid) return;
    this.tileObserver = new IntersectionObserver(
      (entries) => {
        for (const en of entries) {
          const eid = (en.target as HTMLElement).dataset.haCam;
          if (!eid) continue;
          if (en.isIntersecting) this.visibleTiles.add(eid);
          else this.visibleTiles.delete(eid);
        }
        if (document.hidden || this.selectedCam || this.showEvents || this.slept) return;
        for (const c of this.haCams()) {
          const eid = c.entity_id;
          if (!this.wantsWall(c)) continue;
          if (this.visibleTiles.has(eid)) {
            if (!this.rtcSessions.has(eid) && !this.retryTimers.has(eid)) this.startStream(eid);
          } else if (this.rtcSessions.has(eid)) {
            // Pause off-screen mobile tiles on their last crisp frame to spare iOS hardware H.264 decoders
            this.rest(eid);
          }
        }
      },
      { rootMargin: "140px 0px", threshold: 0.01 },
    );
    grid.querySelectorAll<HTMLElement>("[data-ha-cam]").forEach((el) => {
      this.tileObserver?.observe(el);
      const r = el.getBoundingClientRect();
      if (r.bottom > -140 && r.top < window.innerHeight + 140) {
        if (el.dataset.haCam) this.visibleTiles.add(el.dataset.haCam);
      }
    });
  }

  private startWall(): void {
    if (document.hidden || this.selectedCam || this.pendingRouteSlug || this.showEvents || this.slept) return;
    if (this.wakePending && this.haCams().length) this.wakeBatteries();
    const compact = this.isCompactMobile() && this.tileObserver != null;
    let blinkDelay = 0;
    for (const c of this.haCams()) {
      const eid = c.entity_id;
      if (!this.wantsWall(c) || this.rtcSessions.has(eid) || this.retryTimers.has(eid)) continue;
      if (compact && !this.visibleTiles.has(eid)) continue;
      const delay = this.isBlinkMse(eid) ? blinkDelay : 0;
      if (this.isBlinkMse(eid)) blinkDelay += compact ? 220 : 120;
      this.startStream(eid, delay);
    }
  }

  /** Opening the page wakes the battery cameras for thirty seconds; then each rests on its last frame. */
  private wakeBatteries(): void {
    this.wakePending = false;
    this.wakeUntil = Date.now() + WAKE_MS;
    if (this.wakeTimer != null) window.clearTimeout(this.wakeTimer);
    this.wakeTimer = window.setTimeout(() => {
      this.wakeTimer = null;
      this.wakeUntil = 0;
      for (const c of this.haCams()) {
        const eid = c.entity_id;
        if (eid === this.selectedCam || this.wantsWall(c) || !this.supportsRtc(eid)) continue;
        this.clearRetry(eid);
        if (this.rtcSessions.has(eid)) this.rest(eid);
        else this.setTileState(eid, "standby");
      }
    }, WAKE_MS);
  }

  /** Opening one battery camera rests the other battery cameras, to spare their batteries. */
  private releaseBatterySiblings(eid: string): void {
    if (!this.isBlinkMse(eid) || this.isWiredEntity(eid)) return;
    for (const other of Array.from(this.rtcSessions.keys())) {
      if (other !== eid && this.isBlinkMse(other) && !this.isWiredEntity(other)) this.rest(other);
    }
  }

  private ensureLive(eid: string): void {
    if (!this.supportsRtc(eid) || this.rtcSessions.has(eid)) return;
    this.releaseBatterySiblings(eid);
    this.startStream(eid);
  }

  private scheduleRetry(eid: string): void {
    this.clearRetry(eid);
    this.retryTimers.set(eid, window.setTimeout(() => {
      this.retryTimers.delete(eid);
      if (this.rtcSessions.has(eid)) return;
      const c = this.cam(eid);
      if (!c) {
        if (eid === this.selectedCam) this.scheduleRetry(eid);
        return;
      }
      if (document.hidden) {
        if (eid === this.selectedCam) this.resumeStudio = true;
        return;
      }
      if (this.selectedCam === eid || (!this.selectedCam && !this.slept && this.wantsWall(c))) this.startStream(eid);
    }, 60_000));
  }

  private clearRetry(eid: string): void {
    const t = this.retryTimers.get(eid);
    if (t != null) { window.clearTimeout(t); this.retryTimers.delete(eid); }
  }

  private onActivity = () => {
    const now = Date.now();
    if (now - this.lastActiveAt < 2_000) return;
    this.lastActiveAt = now;
    if (this.slept && !document.hidden) {
      this.slept = false;
      this.startWall();
    }
  };

  /** Battery and cloud cameras rest after five idle minutes; standalone wired cameras keep playing. */
  private checkIdle(): void {
    if (document.hidden || Date.now() - this.lastActiveAt < IDLE_MS) return;
    for (const eid of Array.from(this.rtcSessions.keys())) {
      if (this.isWiredEntity(eid) && !this.sharesBlinkBatteryNet(this.cam(eid))) continue;
      this.rest(eid);
      this.slept = true;
    }
  }

  private onVisibility = () => {
    if (document.hidden) {
      if (this.hideTimer != null) window.clearTimeout(this.hideTimer);
      this.hideTimer = window.setTimeout(() => {
        this.hideTimer = null;
        if (!document.hidden) return;
        this.resumeStudio = Boolean(this.selectedCam && this.rtcSessions.has(this.selectedCam));
        this.slept = true;
        this.wakePending = true;
        for (const eid of Array.from(this.rtcSessions.keys())) this.rest(eid);
      }, 30_000);
      return;
    }
    if (this.hideTimer != null) { window.clearTimeout(this.hideTimer); this.hideTimer = null; }
    this.lastActiveAt = Date.now();
    this.slept = false;
    if (this.selectedCam && this.resumeStudio) this.ensureLive(this.selectedCam);
    this.resumeStudio = false;
    this.startWall();
  };

  /** A frozen live frame holds until the camera has something newer: a later event, or half an hour. */
  private keepsFrozen(eid: string): boolean {
    const f = this.frozenPosters.get(eid);
    if (!f) return false;
    const last = this.evItems.reduce((m, x) => (x.entity_id === eid && x.ts > m ? x.ts : m), 0);
    if (last * 1000 < f.at && Date.now() - f.at < 1_800_000) return true;
    this.frozenPosters.delete(eid);
    return false;
  }

  private refreshSnapshots(): void {
    if (document.hidden) return;
    const t = Date.now();
    for (const c of this.haCams()) {
      if (c.supports_webrtc !== false || this.keepsFrozen(c.entity_id)) continue;
      const card = this.card(c.entity_id);
      if (card?.dataset.video === "1") continue;
      const img = card?.querySelector<HTMLImageElement>("img[data-snap]");
      if (img && !img.dataset.mjpeg) img.src = `${img.dataset.snap}?t=${t}`;
    }
  }

  /** Cloud WebRTC cameras have no still image in Home Assistant: their latest event picture stands in. */
  private applyEventPosters(): void {
    for (const c of this.haCams()) {
      if (c.supports_webrtc === false || this.keepsFrozen(c.entity_id)) continue;
      const it = this.evItems.find((x) => x.entity_id === c.entity_id && x.has_image);
      if (!it) continue;
      const url = eventMedia(it, "image", this.mediaBust);
      const img = this.card(c.entity_id)?.querySelector<HTMLImageElement>("img[data-snap]");
      if (img && img.dataset.poster !== url) { img.src = url; img.dataset.poster = url; }
      const v = this.videoFor(c.entity_id);
      if (v && !v.poster) v.poster = url;
    }
  }

  /* ── Rendering ──────────────────────────────────────────────────── */

  private render(): void {
    this.renderBar();
    this.renderPlan();
    this.renderAdd();
    this.renderGrid();
  }

  private renderBar(): void {
    const hub = activeHa(), ctrl = canManage();
    const alarms = (hub?.configured && hub.reachable ? hub.alarms : undefined) ?? [];
    const unread = this.evItems.filter((x) => !x.read).length;
    const arm = alarms.map((al) => {
      const armed = al.state.startsWith("armed");
      const asking = armed && this.disarmAsk?.eid === al.entity_id;
      const label = asking ? "Désarmer ?" : armed ? "Armé" : "Désarmé";
      return `<button type="button" class="ca-arm${armed ? " on" : ""}${asking ? " ask" : ""}" data-alarm="${esc(al.entity_id)}"${ctrl ? "" : " disabled"}><i></i>${label}</button>`;
    }).join("");
    const count = unread ? `<em class="ca-count">${unread > 99 ? "99+" : unread}</em>` : "";
    const tabs = `<div class="ca-tabs" role="tablist" aria-label="Vue caméras">
      <button type="button" role="tab" class="ca-tab${!this.showEvents ? " on" : ""}" data-act="tab-live" aria-selected="${!this.showEvents}">Direct</button>
      <button type="button" role="tab" class="ca-tab${this.showEvents ? " on" : ""}" data-act="tab-history" aria-selected="${this.showEvents}">Historique${count}</button>
    </div>`;
    const plan = !this.showEvents ? `<button type="button" class="ibtn${this.showPlan ? " on" : ""}" data-act="toggle-plan" aria-label="Plan de la maison" aria-pressed="${this.showPlan}">${ic("cube", 15)}</button>` : "";
    const add = ctrl && !this.showEvents ? `<button type="button" class="ibtn${this.showAdd ? " on" : ""}" data-act="toggle-add" aria-label="Ajouter une caméra" aria-pressed="${this.showAdd}">${ic("plus", 15)}</button>` : "";
    this.setIfChanged("bar", `<div class="ca-bar-l">${tabs}</div><div class="ca-bar-r">${arm}${plan}${add}</div>`);
  }

  private renderPlan(): void {
    const sec = this.q("plan");
    if (!sec) return;
    sec.hidden = !this.showPlan || this.showEvents || Boolean(this.selectedCam);
    if (sec.hidden) return;
    const twinEl = this.q("twin");
    if (!this.pt && twinEl) this.pt = new PlaceTwin(twinEl, "camera");
    const local = this.local(), ha = this.haCams();
    this.pt?.setItems([
      ...local.map((c) => ({ key: c.id, label: c.name, tone: c.enabled ? "on" as const : "off" as const })),
      ...ha.map((c) => ({ key: c.entity_id, label: camName(c.name), tone: c.online === false ? "off" as const : "on" as const })),
    ]);
    const rows = [
      ...local.map((c) => [c.id, c.name] as const),
      ...ha.map((c) => [c.entity_id, camName(c.name)] as const),
    ].map(([key, name]) => `<div class="ca-pin-row"><span>${esc(name)}</span>${pinButton("camera", key, name)}</div>`);
    this.setIfChanged("pins", rows.join(""));
    this.root.querySelectorAll<HTMLElement>("[data-place]").forEach((b) => b.classList.toggle("on", placementOf("camera", b.dataset.place!)?.x != null));
  }

  private renderAdd(): void {
    const sec = this.q("add");
    if (!sec) return;
    const hub = activeHa();
    sec.hidden = !this.showAdd || this.showEvents || !canManage() || Boolean(this.selectedCam);
    if (sec.hidden) return;
    const drivers = hub?.configured && hub.reachable
      ? CAM_DRIVERS.map(([h, n]) => `<button type="button" class="btn sm" data-flow="${h}|${n}">${n}</button>`).join("")
      : `<a class="btn sm" href="#settings/maison">Connecter Home Assistant</a>`;
    const locals = isPrimary() && canManagePrimary()
      ? this.local().map((c) => `<span class="ca-local-row">${esc(c.name)}<button type="button" class="ibtn" data-del="${esc(c.id)}" aria-label="Retirer ${esc(c.name)}">${ic("x", 13)}</button></span>`).join("")
      : "";
    this.setIfChanged("drivers", drivers + locals);
  }

  private sortedCams(): HaEntity[] {
    const rank = (c: HaEntity) => (c.online === false ? 2 : this.wantsWall(c) ? 0 : 1);
    return [...this.haCams()].sort((a, b) => rank(a) - rank(b));
  }

  private tileHtml(c: HaEntity, t: number): string {
    const eid = c.entity_id, url = homeApi(S.homeId, `/ha/camera/${encodeURIComponent(eid)}`);
    const state: TileState = c.online === false ? "offline" : this.rtcSessions.has(eid) ? this.tileStates.get(eid) ?? "connecting" : this.wantsWall(c) ? "connecting" : "standby";
    this.tileStates.set(eid, state);
    const src = this.frozenPosters.get(eid)?.url ?? `${url}?t=${t}`;
    return `<a class="cam" href="#cameras/${esc(encodeURIComponent(this.camSlug(eid)))}" data-ha-cam="${esc(eid)}" data-state="${state}">
      <span class="cam-v">
        <span class="cam-none">${ic("cam", 22)}</span>
        <img alt="" data-snap="${esc(url)}" src="${esc(src)}" onerror="this.dataset.broken='1'" onload="delete this.dataset.broken" />
        ${this.supportsRtc(eid) ? `<video muted playsinline webkit-playsinline autoplay></video>` : ""}
      </span>
      <span class="cam-cap">
        <b>${esc(camName(c.name))}</b>
        <span class="cam-st"><i></i><span data-cam-state>${STATE_LABEL[state]}</span></span>
        ${this.lowBattery(c) ? `<span class="cam-low">Batterie faible</span>` : ""}
      </span>
    </a>`;
  }

  private localTileHtml(c: CameraPublic, t: number): string {
    return `<div class="cam" data-state="live">
      <span class="cam-v"><video autoplay muted playsinline poster="${esc(c.snapshot_url)}?t=${t}" src="${esc(c.stream_mp4)}"></video></span>
      <span class="cam-cap"><b>${esc(c.name)}</b><span class="cam-st"><i></i><span>${STATE_LABEL.live}</span></span></span>
    </div>`;
  }

  private renderGrid(): void {
    const grid = this.q("grid");
    if (!grid) return;
    grid.hidden = Boolean(this.selectedCam) || this.showEvents;
    const local = this.local(), ha = this.sortedCams(), hub = activeHa();
    const loadingHa = !hub;
    const key = JSON.stringify([S.homeId, loadingHa, Boolean(hub?.configured), Boolean(hub?.reachable), local.map((c) => c.id), ha.map((c) => [c.entity_id, c.name, c.online !== false, this.supportsRtc(c.entity_id), this.wantsWall(c), this.lowBattery(c)])]);
    if (key !== this.drawn) {
      this.drawn = key;
      for (const eid of Array.from(this.rtcSessions.keys())) if (eid !== this.selectedCam) this.stopStream(eid);
      const t = Date.now();
      const tiles = [...local.map((c) => this.localTileHtml(c, t)), ...ha.map((c) => this.tileHtml(c, t))];
      grid.innerHTML = tiles.length
        ? tiles.join("")
        : loadingHa
        ? `<div class="zone empty-big">${ic("cam", 20)}<span>Chargement des caméras…</span></div>`
        : `<div class="zone empty-big">${ic("cam", 20)}<span>${hub?.configured && !hub.reachable ? "Caméras injoignables pour le moment" : "Aucune caméra"}</span><button type="button" class="btn sm" data-act="retry-ha">Actualiser</button></div>`;
      this.applyEventPosters();
      this.bindTileObserver();
    }
    // Home Assistant out of reach for a moment is no reason to leave the camera being watched.
    if (this.selectedCam && !this.cam(this.selectedCam) && !(hub?.configured && !hub.reachable)) this.closeStudio();
    if (!this.selectedCam && this.pendingRouteSlug) {
      const eid = this.findCamBySlug(this.pendingRouteSlug);
      if (eid) {
        const tab = this.pendingRouteTab, evId = this.pendingDeepEvent;
        this.pendingRouteSlug = null;
        this.pendingDeepEvent = null;
        this.openStudio(eid, { tab, eventId: evId, skipUrl: true });
      }
    }
    this.renderEvents();
    this.startWall();
  }

  private renderEvents(): void {
    const sec = this.q("events-sec"), box = this.q("ev-grid");
    if (!sec || !box) return;
    sec.hidden = Boolean(this.selectedCam) || !this.drawn || !this.showEvents;
    const cams = this.haCams();
    const present = EV_TYPES.filter(([, , re]) => this.evItems.some((it) => re.test(fold(it.title))));
    if (this.evType !== "all" && !present.some(([k]) => k === this.evType)) this.evType = "all";
    this.setIfChanged("ev-types", present.length > 1
      ? [["all", "Tout"] as const, ...present.map(([k, lb]) => [k, lb] as const)].map(([k, lb]) =>
          `<button type="button" class="ca-chip" data-evt="${k}" aria-pressed="${this.evType === k}">${lb}</button>`).join("")
      : "");
    const q = fold(this.evQuery.trim());
    const re = EV_TYPES.find(([k]) => k === this.evType)?.[2];
    this.lbFiltered = this.evItems.filter((it) => {
      if (re && !re.test(fold(it.title))) return false;
      return !q || fold(`${it.title} ${eventCamName(it, cams)} ${dayShort(it.ts)}`).includes(q);
    });
    if (this.q<HTMLDialogElement>("ev-lb")?.open) {
      const pos = this.lbPos();
      const prev = this.root.querySelector<HTMLButtonElement>('[data-act="lb-prev"]'), next = this.root.querySelector<HTMLButtonElement>('[data-act="lb-next"]');
      if (prev) prev.disabled = pos <= 0;
      if (next) next.disabled = pos < 0 || pos >= this.lbFiltered.length - 1;
    }
    if (this.pendingDeepEvent != null && !this.pendingRouteSlug && !this.selectedCam) {
      const idx = this.lbFiltered.findIndex((x) => x.id === this.pendingDeepEvent);
      if (idx !== -1) {
        this.pendingDeepEvent = null;
        this.openLightbox(idx);
      }
    }
    if (!this.lbFiltered.length) {
      this.setIfChanged("ev-grid", `<p class="ca-empty">${q || this.evType !== "all" ? "Rien pour cette recherche" : "Aucun événement pour l’instant"}</p>`);
      return;
    }
    const groups = new Map<string, { label: string; html: string[] }>();
    const today = dayShort(Date.now() / 1000), yesterday = dayShort(Date.now() / 1000 - 86_400);
    this.lbFiltered.forEach((it) => {
      const d = dayShort(it.ts);
      if (!groups.has(d)) groups.set(d, { label: d === today ? "Aujourd’hui" : d === yesterday ? "Hier" : d, html: [] });
      groups.get(d)!.html.push(eventCardHtml(it, { attr: `data-ev-open="${it.id}"`, label: eventCamName(it, cams), bust: this.mediaBust }));
    });
    this.setIfChanged("ev-grid", Array.from(groups.values()).map((g) =>
      `<div class="ca-day"><h3>${esc(g.label)}</h3><div class="ev-grid">${g.html.join("")}</div></div>`).join(""));
  }

  /* ── Studio ─────────────────────────────────────────────────────── */

  private layoutForStudio(open: boolean): void {
    const bar = this.q("bar");
    if (bar) bar.hidden = open;
    const grid = this.q("grid");
    if (grid) grid.hidden = open || this.showEvents;
    const host = this.q("studio-host");
    if (host) host.hidden = !open;
    this.renderPlan();
    this.renderAdd();
    this.renderEvents();
  }

  private openStudio(entityId: string, opts?: { tab?: StudioTab; eventId?: number | null; skipUrl?: boolean; push?: boolean }): void {
    const cam = this.cam(entityId);
    if (!cam) return this.closeStudio();
    const name = camName(cam.name);
    if (this.studio?.entityId === entityId) {
      if (opts?.eventId != null) this.studio.openEventById(opts.eventId);
      else this.studio.exitReplay(true);
      if (opts?.tab === "settings") this.studio.openSettings();
      this.updateBreadcrumb(name);
      if (!opts?.skipUrl) this.syncHash(Boolean(opts?.push), opts?.eventId ?? null);
      return;
    }
    this.closeStudio(true, true);
    this.selectedCam = entityId;
    for (const eid of Array.from(this.rtcSessions.keys())) if (eid !== entityId) this.rest(eid);
    const host = this.q("studio-host");
    if (!host) return;
    this.layoutForStudio(true);
    window.scrollTo(0, 0);
    const video = this.card(entityId)?.querySelector<HTMLVideoElement>("video") ?? null;
    this.studio = new CameraStudio(host, entityId, name, {
      liveCapable: this.supportsRtc(entityId),
      blinkLive: Boolean(cam.supports_blink_live),
      online: cam.online !== false,
      power: cam.wired == null ? null : cam.wired ? "secteur" : "batterie",
      initialTab: opts?.tab ?? "live",
      initialEventId: opts?.eventId ?? null,
      events: () => this.evItems.filter((x) => x.entity_id === entityId),
      getVideo: () => this.videoFor(entityId),
      onBack: () => {
        this.closeStudio();
        this.startWall();
      },
      onResume: () => this.ensureLive(entityId),
      onReplayChange: (evId) => this.syncHash(false, evId),
      onSeen: () => { this.renderBar(); this.renderEvents(); },
      onEventsChanged: () => {
        this.mediaBust = Date.now();
        void this.loadEvents();
      },
      onConfigSaved: (saved) => { this.camConfigs.set(saved.entity_id, saved); },
    });
    const slot = this.studio.getStageSlot();
    if (slot && video) {
      // Until the first live frame, the studio shows the tile's last picture instead of black.
      const poster = this.card(entityId)?.querySelector<HTMLImageElement>("img[data-snap]");
      if (poster?.src && !poster.dataset.broken && !poster.dataset.mjpeg) video.poster = poster.src;
      video.hidden = false;
      slot.appendChild(video);
      void video.play().catch(() => {});
    }
    this.studio.setState(this.tileStates.get(entityId) ?? (cam.online === false ? "offline" : "standby"));
    this.updateBreadcrumb(name);
    if (!opts?.skipUrl) this.syncHash(opts?.push !== false, opts?.eventId ?? null);
    this.ensureLive(entityId);
  }

  private closeStudio(silent = false, skipUrl = false): void {
    if (this.studio) {
      const eid = this.studio.entityId;
      const video = this.studio.getStageSlot()?.querySelector("video");
      const cardV = this.card(eid)?.querySelector(".cam-v");
      if (video) video.muted = true;
      if (video && cardV) {
        const old = cardV.querySelector("video");
        if (old && old !== video) old.replaceWith(video);
        else if (!old) cardV.append(video);
        if (this.rtcSessions.has(eid)) void video.play().catch(() => {});
      }
      this.studio.destroy();
      this.studio = null;
      const c = this.cam(eid);
      if (!c || !cardV) this.stopStream(eid);
      else if (!this.wantsWall(c) && this.rtcSessions.has(eid)) this.rest(eid);
      else this.setTileState(eid, this.tileStates.get(eid) ?? "standby");
    }
    const host = this.q("studio-host");
    if (host) host.innerHTML = "";
    this.selectedCam = null;
    this.layoutForStudio(false);
    if (!silent) {
      this.updateBreadcrumb(null);
      if (!skipUrl) this.syncHash(true, null);
    }
  }

  /* ── Lightbox ───────────────────────────────────────────────────── */

  private lbPos(): number {
    return this.lbFiltered.findIndex((x) => x.id === this.lbId);
  }

  private openEvent(id: number): void {
    const idx = this.lbFiltered.findIndex((x) => x.id === id);
    if (idx !== -1) this.openLightbox(idx);
  }

  private openLightbox(idx: number): void {
    if (idx < 0 || idx >= this.lbFiltered.length) return;
    this.lbId = this.lbFiltered[idx].id;
    this.lbDelAsk = false;
    const it = this.lbFiltered[idx];
    const dlg = this.q<HTMLDialogElement>("ev-lb"), stage = this.q("lb-stage"), dl = this.q<HTMLAnchorElement>("lb-dl");
    if (!dlg || !stage) return;
    const tEl = this.q("lb-t"), sEl = this.q("lb-s");
    if (tEl) tEl.textContent = it.title;
    if (sEl) sEl.textContent = `${eventCamName(it, this.haCams())} · ${dayShort(it.ts)} · ${hm(it.ts)}`;
    const img = it.has_image ? eventMedia(it, "image", this.mediaBust) : "";
    const vid = it.has_video ? eventMedia(it, "video", this.mediaBust) : "";
    this.lbStopTracks?.();
    this.lbStopTracks = null;
    if (vid) {
      stage.innerHTML = `<video controls autoplay muted playsinline${img ? ` poster="${esc(img)}"` : ""} src="${esc(vid)}"></video>`;
      const v = stage.querySelector("video");
      const off = it.meta?.trigger_offset_sec;
      if (v) {
        this.lbStopTracks = attachVideoTracks(v, it.meta);
        if (typeof off === "number") {
          v.addEventListener("loadedmetadata", () => {
            if (Number.isFinite(v.duration) && v.duration > 3.5 && off > 2.5 && off < v.duration - 0.5) v.currentTime = off - 2;
          }, { once: true });
        }
      }
    } else if (img) {
      stage.innerHTML = `<img src="${esc(img)}" alt="" />`;
    } else {
      const pendingClip = Date.now() / 1000 - it.ts < 100;
      stage.innerHTML = `<p class="ca-empty">${pendingClip ? "Récupération de la vidéo en cours…" : "Image indisponible"}</p>`;
    }
    if (dl) {
      dl.hidden = !vid && !img;
      dl.href = vid || img;
      dl.download = `dari-${it.id}.${vid ? "mp4" : "jpg"}`;
    }
    const prev = this.root.querySelector<HTMLButtonElement>('[data-act="lb-prev"]');
    const next = this.root.querySelector<HTMLButtonElement>('[data-act="lb-next"]');
    if (prev) prev.disabled = idx <= 0;
    if (next) next.disabled = idx >= this.lbFiltered.length - 1;
    const posEl = this.q("lb-pos");
    if (posEl) posEl.textContent = `${idx + 1} / ${this.lbFiltered.length}`;
    const del = this.root.querySelector<HTMLButtonElement>('[data-act="lb-del"]');
    if (del) { del.hidden = !canManage(); del.textContent = "Supprimer"; }
    if (!this.selectedCam) this.syncHash(false, it.id);
    if (!dlg.open) dlg.showModal();
    if (!it.read) void markEventSeen(it).then(() => { this.renderBar(); this.renderEvents(); });
  }

  private onLbTouchStart = (e: TouchEvent) => {
    this.lbTouchX = e.touches.length === 1 ? e.touches[0].clientX : null;
  };

  private onLbTouchEnd = (e: TouchEvent) => {
    if (this.lbTouchX == null || !e.changedTouches.length) return;
    const dx = e.changedTouches[0].clientX - this.lbTouchX;
    this.lbTouchX = null;
    if (Math.abs(dx) < 48) return;
    if (dx < 0) this.openLightbox(this.lbPos() + 1);
    else this.openLightbox(this.lbPos() - 1);
  };

  private onLightboxClose = () => {
    this.lbStopTracks?.();
    this.lbStopTracks = null;
    this.q("lb-stage")?.querySelector("video")?.pause();
    if (location.hash.includes("?event=") && !this.selectedCam) {
      const base = this.showEvents ? "#cameras/historique" : "#cameras";
      history.replaceState(null, "", `${location.pathname}${base}`);
    }
  };

  /* ── Live events ────────────────────────────────────────────────── */

  private disconnectCamSse(): void {
    if (!this.evSource) return;
    try { this.evSource.close(); } catch { /* already closed */ }
    this.evSource = null;
    this.evSourceHome = "";
  }

  private connectCamSse(): void {
    if (!S.homeId || (this.evSource && this.evSourceHome === S.homeId)) return;
    this.disconnectCamSse();
    this.evSourceHome = S.homeId;
    const es = new EventSource(homeApi(S.homeId, "/events"));
    es.addEventListener("cam_event", (ev) => {
      let d: { kind: string; id: number; entity_id?: string; title?: string; has_image?: boolean };
      try { d = JSON.parse((ev as MessageEvent).data); } catch { return; }
      this.mediaBust = Date.now();
      const loaded = this.loadEvents();
      if (d.kind === "new" && d.entity_id) {
        this.pulseCamera(d.entity_id);
        // The server files an incident's later detections as read: only its first one pops up.
        void loaded.then(() => { if (!this.evItems.find((x) => x.id === d.id)?.read) this.showToast(d); });
      } else if (d.kind === "media" && this.q<HTMLDialogElement>("ev-lb")?.open && this.lbId === d.id) {
        void loaded.then(() => {
          const pos = this.lbPos();
          if (pos !== -1 && this.q<HTMLDialogElement>("ev-lb")?.open && this.lbId === d.id) {
            this.openLightbox(pos);
          }
        });
      }
    });
    this.evSource = es;
  }

  private pulseCamera(eid: string): void {
    const prev = this.alertTimers.get(eid);
    if (prev != null) window.clearTimeout(prev);
    this.card(eid)?.classList.add("is-alert");
    this.alertTimers.set(eid, window.setTimeout(() => {
      this.card(eid)?.classList.remove("is-alert");
      this.alertTimers.delete(eid);
    }, 12_000));
  }

  private showToast(d: { id: number; title?: string; entity_id?: string; has_image?: boolean }): void {
    const wrap = this.q("toasts");
    if (!wrap) return;
    const el = document.createElement("button");
    el.type = "button";
    el.className = "ca-toast";
    el.dataset.evId = String(d.id);
    const name = d.entity_id ? camName(this.cam(d.entity_id)?.name ?? "") : "";
    const pic = d.has_image ? `<img src="${esc(homeApi(S.homeId, `/notifications/${d.id}/image`))}?v=${Date.now()}" alt="" />` : `<span class="ca-toast-ic">${ic("cam", 16)}</span>`;
    el.innerHTML = `${pic}<span><b>${esc(d.title || "Événement")}</b>${name ? `<small>${esc(name)}</small>` : ""}</span>`;
    wrap.prepend(el);
    while (wrap.children.length > 3) wrap.lastElementChild?.remove();
    window.setTimeout(() => { el.classList.add("out"); window.setTimeout(() => el.remove(), 260); }, 7_500);
  }

  /* ── Input ──────────────────────────────────────────────────────── */

  private onInput = (e: Event) => {
    const inp = (e.target as HTMLElement).closest<HTMLInputElement>('[data-f="ev-q"]');
    if (!inp) return;
    this.evQuery = inp.value;
    this.renderEvents();
  };

  private onKey = (e: KeyboardEvent) => {
    if (!this.q<HTMLDialogElement>("ev-lb")?.open) return;
    if (e.key === "ArrowLeft") this.openLightbox(this.lbPos() - 1);
    else if (e.key === "ArrowRight") this.openLightbox(this.lbPos() + 1);
  };

  private async onAlarm(btn: HTMLButtonElement): Promise<void> {
    const eid = btn.dataset.alarm!;
    const al = (activeHa()?.alarms ?? []).find((a) => a.entity_id === eid);
    if (!al) return;
    const armed = al.state.startsWith("armed");
    if (armed && this.disarmAsk?.eid !== eid) {
      if (this.disarmAsk) window.clearTimeout(this.disarmAsk.timer);
      this.disarmAsk = { eid, timer: window.setTimeout(() => { this.disarmAsk = null; this.renderBar(); }, 4_000) };
      this.renderBar();
      return;
    }
    if (this.disarmAsk) { window.clearTimeout(this.disarmAsk.timer); this.disarmAsk = null; }
    btn.disabled = true;
    btn.lastChild!.textContent = armed ? "Désarmement…" : "Armement…";
    const r = await send("POST", homeApi(S.homeId, "/ha/service"), {
      domain: "alarm_control_panel",
      service: armed ? "alarm_disarm" : "alarm_arm_away",
      entity_id: eid,
    });
    if (!r.ok) this.showToast({ id: 0, title: armed ? "Désarmement refusé, réessayez" : "Armement refusé, réessayez" });
    const bar = this.q("bar");
    if (bar) delete bar.dataset.html;
    await loadHa(S.homeId);
    window.setTimeout(() => void loadHa(S.homeId), 1_200);
  }

  private onClick = async (e: Event) => {
    const t = e.target as HTMLElement;
    const toast = t.closest<HTMLElement>("[data-ev-id]");
    if (toast) {
      const id = Number(toast.dataset.evId);
      if (!id) return;
      this.evType = "all";
      this.evQuery = "";
      this.renderEvents();
      return this.openEvent(id);
    }
    const evOpen = t.closest<HTMLElement>("[data-ev-open]");
    if (evOpen) return this.openEvent(Number(evOpen.dataset.evOpen));
    const evt = t.closest<HTMLElement>("[data-evt]");
    if (evt) {
      this.evType = evt.dataset.evt as EvType;
      return this.renderEvents();
    }
    if (t.closest('[data-act="lb-close"]') || t.matches('[data-b="ev-lb"]')) return this.q<HTMLDialogElement>("ev-lb")?.close();
    if (t.closest('[data-act="lb-prev"]')) return this.openLightbox(this.lbPos() - 1);
    if (t.closest('[data-act="lb-next"]')) return this.openLightbox(this.lbPos() + 1);
    const del = t.closest<HTMLButtonElement>('[data-act="lb-del"]');
    if (del && this.lbId != null) {
      if (!this.lbDelAsk) {
        this.lbDelAsk = true;
        del.textContent = "Confirmer";
        return;
      }
      const id = this.lbId;
      del.disabled = true;
      await send("DELETE", homeApi(S.homeId, `/notifications/${id}`));
      del.disabled = false;
      this.q<HTMLDialogElement>("ev-lb")?.close();
      return void this.loadEvents();
    }
    const alarm = t.closest<HTMLButtonElement>("[data-alarm]");
    if (alarm) return void this.onAlarm(alarm);
    const pin = t.closest<HTMLElement>("[data-place]");
    if (pin) return this.pt?.arm(pin.dataset.place!);
    const fl = t.closest<HTMLElement>("[data-flow]");
    if (fl) {
      const [handler, name] = fl.dataset.flow!.split("|");
      return void this.flow.open(handler, name);
    }
    const d = t.closest<HTMLButtonElement>("[data-del]");
    if (d) {
      d.disabled = true;
      const r = await send("DELETE", `/api/cameras/${encodeURIComponent(d.dataset.del!)}`);
      d.disabled = false;
      return r.ok ? void loadCameras() : say(this.q("msg"), r.error ?? "Échec", "err");
    }
    const fill = t.closest<HTMLElement>("[data-fill]");
    if (fill) {
      const f = this.scan?.findings[Number(fill.dataset.fill)];
      const name = this.root.querySelector<HTMLInputElement>('[data-f="name"]'), url = this.root.querySelector<HTMLInputElement>('[data-f="url"]');
      if (!f || !name || !url) return;
      name.value = f.name;
      url.value = f.suggested_url;
      url.focus();
      return;
    }
    const act = t.closest<HTMLElement>("[data-act]")?.dataset.act;
    if (act === "toggle-plan") {
      this.showPlan = !this.showPlan;
      localStorage.setItem("dari_cams_plan", this.showPlan ? "1" : "0");
      this.renderBar();
      this.renderPlan();
      if (this.showPlan) window.setTimeout(() => this.pt?.refresh(), 40);
    } else if (act === "toggle-add") {
      this.showAdd = !this.showAdd;
      this.renderBar();
      this.renderAdd();
    } else if (act === "tab-live") {
      if (this.showEvents) this.setHistoryMode(false, { push: true });
    } else if (act === "tab-history") {
      if (!this.showEvents) this.setHistoryMode(true, { push: true });
    } else if (act === "toggle-ev") {
      this.setHistoryMode(!this.showEvents, { push: true });
    } else if (act === "add") {
      await this.add();
    } else if (act === "scan") {
      await this.runScan(t.closest<HTMLButtonElement>("[data-act]")!);
    } else if (act === "retry-ha") {
      await this.onRefresh();
    }
  };

  /* ── Local streams (primary home only) ──────────────────────────── */

  private async add(): Promise<void> {
    const msg = this.q("msg");
    const name = val(this.root, '[data-f="name"]'), source_url = val(this.root, '[data-f="url"]');
    if (!name || !source_url) return say(msg, "Nom et adresse requis", "err");
    say(msg, "Connexion…");
    const kind = /^rtsp/i.test(source_url) ? "rtsp" : "mjpeg";
    const r = await send("POST", "/api/cameras", { name, location: "Extérieur", kind, source_url });
    if (!r.ok) return say(msg, r.error ?? "Échec", "err");
    await send("POST", homeApi(S.homeId, "/frigate/provision"), { name, source_url, power_mode: "always_on" });
    say(msg, "Caméra ajoutée", "ok");
    const url = this.root.querySelector<HTMLInputElement>('[data-f="url"]');
    if (url) url.value = "";
    await loadCameras();
  }

  private async runScan(btn: HTMLButtonElement): Promise<void> {
    const msg = this.q("msg");
    btn.disabled = true;
    say(msg, "Recherche…");
    const r = await send<LanScanResponse>("POST", "/api/cameras/scan");
    btn.disabled = false;
    if (!r.ok || !r.data) return say(msg, r.error ?? "Recherche impossible", "err");
    this.scan = r.data;
    say(msg, `${r.data.findings.length} trouvée${r.data.findings.length > 1 ? "s" : ""}`, "ok");
    this.setIfChanged("scan", r.data.findings.map((f, i) =>
      `<div class="row"><span class="nm"><b>${esc(f.name)}</b><small>${esc(f.ip)}</small></span>${f.suggested_url ? `<button type="button" class="btn sm" data-fill="${i}">Utiliser</button>` : ""}</div>`).join(""));
  }
}
