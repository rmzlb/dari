/* Per-camera 10/10 Cockpit:
   - Tab 1: Direct & Zoom (smooth 1x-4x digital pan/zoom, instant HD frame capture, live zone overlay)
   - Tab 2: Zones d'alerte (click-and-drag visual zone editor over the camera frame, saved in SQLite)
   - Tab 3: Triggers & Alertes (per-camera person/motion/sound, Paris night schedule, cooldown, HA action, webhook, 1-click test)
   - Tab 4: Événements 3 mois (pre-filtered to this camera) */
import { getJSON, homeApi, send } from "./api";
import { activeHa, canManage, loadNotifs, S } from "./store";
import type { StreamQuality } from "./mse-player";
import type { NotificationItem, NotificationsResponse } from "./types";
import { esc, ic, say } from "./ui";

export interface CameraZone {
  id: string;
  name: string;
  color: string;
  x: number;
  y: number;
  w: number;
  h: number;
  active: boolean;
  /** "include" = zone d'alerte (défaut), "exclude" = masque IA anti-faux positifs (Frigate best practice) */
  mode?: "include" | "exclude";
}

/** Render crisp #22c55e emerald-green optical reticle overlays from saved normalized detection boxes. */
export function renderAiOverlayHtml(it: NotificationItem): string {
  const dets = (it.meta?.detections ?? []).filter((d) => Array.isArray(d.norm) && d.norm.length === 4);
  if (!dets.length) return "";
  return dets.slice(0, 8).map((d) => {
    const [x1, y1, x2, y2] = d.norm!;
    const left = Math.max(0, Math.min(99, x1 * 100));
    const top = Math.max(0, Math.min(99, y1 * 100));
    const width = Math.max(1.5, Math.min(100 - left, (x2 - x1) * 100));
    const height = Math.max(1.5, Math.min(100 - top, (y2 - y1) * 100));
    const pct = Math.round((d.score || 0) * 100);
    const mot = typeof d.motion_pct === "number" ? ` · mvt ${Math.round(d.motion_pct)}%` : "";
    const lbl = d.label_fr || d.label || "Objet";
    const below = top < 8 ? " is-below" : "";
    return `<div class="ai-reticle" style="left:${left.toFixed(2)}%;top:${top.toFixed(2)}%;width:${width.toFixed(2)}%;height:${height.toFixed(2)}%">
      <i class="c tl"></i><i class="c tr"></i><i class="c bl"></i><i class="c br"></i>
      <span class="ai-ret-lbl${below}"><em></em>${esc(lbl)} ${pct}%${esc(mot)}</span>
    </div>`;
  }).join("");
}

export interface ScheduleWindow {
  start: string;
  end: string;
  days: number[];
}

export interface CameraConfig {
  entity_id: string;
  home_id: string;
  enabled: boolean;
  notify_person: boolean;
  notify_animal?: boolean;
  notify_vehicle?: boolean;
  notify_motion: boolean;
  notify_sound: boolean;
  save_snapshots: boolean;
  min_confidence?: number;
  show_bbox?: boolean;
  schedule_enabled: boolean;
  schedule_start: string;
  schedule_end: string;
  schedule_days?: number[];
  schedule_windows?: ScheduleWindow[];
  pre_roll_sec?: number;
  post_roll_sec?: number;
  cooldown_sec: number;
  webhook_url: string;
  ha_action_entity: string;
  zones: CameraZone[];
  power_mode: string;
  wake_duration_sec: number;
  wake_sensor_entity: string;
  frigate_name: string;
}

interface FrigateCamStatus {
  frigate_name: string;
  entity_id: string;
  enabled: boolean;
  detection_enabled: boolean;
  camera_fps: number;
  detection_fps: number;
  connection_quality: string;
  enabled_in_config?: boolean;
  power_mode?: string;
  wake_duration_sec?: number;
  auto_sleep_in_sec?: number | null;
  last_wake_ts?: number | null;
  last_wake_reason?: string | null;
}

interface FrigateStatusResp {
  online: boolean;
  model_name?: string | null;
  inference_ms?: number | null;
  cameras: FrigateCamStatus[];
}

interface CamAiTelemetry {
  warm: boolean;
  streaming: boolean;
  preroll_sec: number;
  uptime_sec: number;
  last_scan_ts: number;
  last_scan_ms: number;
  last_motion_pct: number;
  skipped_static: number;
  yolox_runs: number;
  roi_runs: number;
  confirmed_alerts: number;
  active_tracks: number;
  state: string;
}

export type StudioTab = "live" | "zones" | "triggers" | "events";
type ClarityMode = "auto" | "night" | "max" | "off";
type AppliedClarity = "off" | "day" | "night" | "max";
const CLARITY_LABELS: Record<ClarityMode, string> = { auto: "Image: Auto", night: "Clarté Nuit+", max: "Netteté Max", off: "Image: Brut" };
const ZONE_COLORS = ["#ff6b3d", "#e8b53e", "#8cc07a", "#60a5fa", "#c084fc"];

export class CameraStudio {
  private tab: StudioTab = "live";
  private cfg: CameraConfig | null = null;
  private events: NotificationItem[] = [];
  private frigate: { online: boolean; inference_ms?: number | null; cam: FrigateCamStatus | null } | null = null;
  private aiStat: CamAiTelemetry | null = null;
  private frigateTimer: number | null = null;
  private statsTimer: number | null = null;
  private prevBytes = 0;
  private prevStatsAt = 0;
  private clarity: ClarityMode = (["auto", "night", "max", "off"].includes(localStorage.getItem("dari_cam_clarity") || "")
    ? (localStorage.getItem("dari_cam_clarity") as ClarityMode)
    : "auto");
  private isNightIr = false;
  private sampleCanvas: HTMLCanvasElement | null = null;
  private lastSampleAt = 0;
  private zoom = 1;
  private panX = 0;
  private panY = 0;
  private showZones = false;
  private draggingPan = false;
  private panStart = { x: 0, y: 0, ox: 0, oy: 0 };
  private drawingZone = false;
  private zStart = { x: 0, y: 0 };
  private zDraft: { x: number; y: number; w: number; h: number } | null = null;

  private snapshotMode: boolean;
  private blinkLive: boolean;
  private camOnline: boolean;
  private blinkStreaming = false;
  private blinkFallbackTimer: number | null = null;
  private brand: string;
  private onBack?: () => void;
  private onEventCreated?: () => void;
  private snapBusy = false;
  private snapNote = "";
  private replayItem: NotificationItem | null = null;
  private showAiBoxes = true;
  private pendingReplayId: number | null = null;
  private tlHours = 24;
  private onConfigSaved?: (cfg: CameraConfig) => void;
  private onTabChange?: (tab: StudioTab) => void;
  private onReplayChange?: (eventId: number | null) => void;
  private quality: StreamQuality = "hd";
  private onQualityChange?: (q: StreamQuality) => void;
  private evFilter: "all" | "person" | "animal" | "vehicle" | "photo" = "all";

  constructor(
    private host: HTMLElement,
    public readonly entityId: string,
    public readonly name: string,
    private getVideoEl: () => HTMLVideoElement | null,
    private getPc: () => RTCPeerConnection | null,
    private onRequestRtc: (paused: boolean) => void,
    opts?: {
      supportsWebrtc?: boolean;
      supportsBlinkLive?: boolean;
      online?: boolean | null;
      brand?: string | null;
      initialTab?: StudioTab;
      initialEventId?: number | null;
      quality?: StreamQuality;
      onQualityChange?: (q: StreamQuality) => void;
      onBack?: () => void;
      onEventCreated?: () => void;
      onConfigSaved?: (cfg: CameraConfig) => void;
      onTabChange?: (tab: StudioTab) => void;
      onReplayChange?: (eventId: number | null) => void;
    },
  ) {
    this.blinkLive = Boolean(opts?.supportsBlinkLive);
    this.camOnline = opts?.online !== false;
    this.snapshotMode = opts?.supportsWebrtc === false && !(this.blinkLive && this.camOnline);
    this.brand = opts?.brand || "";
    if (opts?.initialTab) this.tab = opts.initialTab;
    if (opts?.initialEventId != null) this.pendingReplayId = opts.initialEventId;
    if (opts?.quality) this.quality = opts.quality;
    this.onQualityChange = opts?.onQualityChange;
    this.onBack = opts?.onBack;
    this.onEventCreated = opts?.onEventCreated;
    this.onConfigSaved = opts?.onConfigSaved;
    this.onTabChange = opts?.onTabChange;
    this.onReplayChange = opts?.onReplayChange;
    host.addEventListener("click", this.onClick);
    host.addEventListener("dblclick", this.onDblClick);
    host.addEventListener("input", this.onInput);
    host.addEventListener("change", this.onChange);
    host.addEventListener("wheel", this.onWheel, { passive: false });
    host.addEventListener("pointerdown", this.onPointerDown);
    window.addEventListener("pointermove", this.onPointerMove);
    window.addEventListener("pointerup", this.onPointerUp);
    document.addEventListener("fullscreenchange", this.onFsChange);
    document.addEventListener("keydown", this.onStudioKey);
    this.renderShell();
    if (this.tab !== "live") {
      this.host.querySelectorAll<HTMLButtonElement>("[data-stab]").forEach((b) =>
        b.setAttribute("aria-pressed", String(b.dataset.stab === this.tab))
      );
      this.renderPanel();
    }
    void this.loadConfig();
    void this.loadCamEvents();
    void this.loadFrigate();
    this.frigateTimer = window.setInterval(() => { if (!document.hidden) void this.loadFrigate(); }, 15_000);
    this.statsTimer = window.setInterval(() => { if (!document.hidden) void this.updateQualityBadge(); }, 2_000);
    window.setTimeout(() => { this.applyClarity(); void this.updateQualityBadge(); }, 200);
  }

  destroy(): void {
    this.host.removeEventListener("click", this.onClick);
    this.host.removeEventListener("dblclick", this.onDblClick);
    this.host.removeEventListener("input", this.onInput);
    this.host.removeEventListener("change", this.onChange);
    this.host.removeEventListener("wheel", this.onWheel);
    this.host.removeEventListener("pointerdown", this.onPointerDown);
    window.removeEventListener("pointermove", this.onPointerMove);
    window.removeEventListener("pointerup", this.onPointerUp);
    document.removeEventListener("fullscreenchange", this.onFsChange);
    document.removeEventListener("keydown", this.onStudioKey);
    if (this.frigateTimer != null) { clearInterval(this.frigateTimer); this.frigateTimer = null; }
    this.stopBlinkLive();
    if (this.statsTimer != null) { clearInterval(this.statsTimer); this.statsTimer = null; }
  }

  public toggleFullscreen(forceEnter = false): void {
    const vp = this.host.querySelector<HTMLElement>('[data-st="viewport"]') as (HTMLElement & { webkitRequestFullscreen?: () => Promise<void> | void }) | null;
    if (!vp) return;
    const doc = document as Document & { webkitFullscreenElement?: Element; webkitExitFullscreen?: () => Promise<void> | void };
    const inFs = Boolean(doc.fullscreenElement || doc.webkitFullscreenElement);
    if (inFs && !forceEnter) {
      if (doc.exitFullscreen) void doc.exitFullscreen().catch(() => {});
      else doc.webkitExitFullscreen?.();
      return;
    }
    const pb = this.getPauseBtn();
    if (pb?.textContent === "Direct") {
      pb.textContent = "Pause";
      this.onRequestRtc(false);
    }
    if (vp.requestFullscreen) void vp.requestFullscreen().catch(() => {});
    else vp.webkitRequestFullscreen?.();
  }

  private onDblClick = (e: Event) => {
    if (this.tab !== "live") return;
    const t = e.target as HTMLElement;
    if (t.closest(".cs-hud-bar") || !t.closest('[data-st="viewport"]')) return;
    this.toggleFullscreen();
  };

  public getViewportEl(): HTMLElement | null {
    return this.host.querySelector<HTMLElement>('[data-st="viewport"]');
  }

  public getStageSlot(): HTMLElement | null {
    return this.host.querySelector<HTMLElement>('[data-st="video-slot"]');
  }

  public getPauseBtn(): HTMLElement | null {
    return this.host.querySelector<HTMLElement>('[data-st="pause-btn"]');
  }

  public setLiveStatus(txt: string): void {
    const el = this.host.querySelector<HTMLElement>('[data-st="live-status"]');
    if (el) el.textContent = txt;
  }

  public reloadEvents(): void {
    void this.loadCamEvents();
  }

  private onStudioKey = (e: KeyboardEvent) => {
    if ((e.target as HTMLElement)?.closest("input,select,textarea,dialog")) return;
    if (e.key.toLowerCase() === "l" && this.replayItem) {
      e.preventDefault();
      this.exitReplay();
    }
  };

  public getTab(): StudioTab {
    return this.tab;
  }

  public getReplayEventId(): number | null {
    return this.replayItem?.id ?? null;
  }

  public setTab(tab: StudioTab, silent = false): void {
    if (this.tab === tab) return;
    this.tab = tab;
    if (this.tab !== "zones") this.showZones = false;
    this.host.querySelectorAll<HTMLButtonElement>("[data-stab]").forEach((b) =>
      b.setAttribute("aria-pressed", String(b.dataset.stab === this.tab))
    );
    if (this.tab === "events") void this.loadCamEvents();
    this.renderPanel();
    if (!silent) this.onTabChange?.(tab);
  }

  public openEventById(id: number): void {
    const hit = this.events.find((x) => x.id === id);
    if (hit) {
      this.pendingReplayId = null;
      this.enterReplay(hit);
    } else {
      this.pendingReplayId = id;
    }
  }

  public setQuality(q: StreamQuality): void {
    this.quality = q;
    const qb = this.host.querySelector<HTMLElement>('[data-st="qual-btn"]');
    if (qb) qb.textContent = q === "eco" ? "360p Éco" : q === "sd" ? "480p" : "HD 720p";
    this.host.querySelectorAll<HTMLButtonElement>("[data-sq]").forEach((b) =>
      b.setAttribute("aria-pressed", String(b.dataset.sq === q))
    );
  }

  public enterReplay(it: NotificationItem, forceMode?: "video" | "image", silent = false): void {
    this.replayItem = it;
    const layer = this.host.querySelector<HTMLElement>('[data-st="replay-layer"]');
    if (!layer) return;
    const bust = Date.now();
    const imgUrl = it.has_image ? `${homeApi(S.homeId, `/notifications/${it.id}/image`)}?v=${bust}` : "";
    const vidUrl = it.has_video ? `${homeApi(S.homeId, `/notifications/${it.id}/video`)}?v=${bust}` : "";
    const mode: "video" | "image" = forceMode ?? (vidUrl ? "video" : "image");
    const dt = new Date(it.ts * 1000).toLocaleString("fr-FR", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const boxHtml = renderAiOverlayHtml(it);
    const hasBoxes = boxHtml.length > 0;
    const trigOff = typeof it.meta?.trigger_offset_sec === "number" ? it.meta.trigger_offset_sec : null;
    layer.hidden = false;
    layer.innerHTML = `
      ${mode === "video" && vidUrl
        ? `<div class="ai-media-frame" data-st="replay-frame">
             <video class="cs-replay-media" controls autoplay muted playsinline loop${imgUrl ? ` poster="${esc(imgUrl)}"` : ""} src="${esc(vidUrl)}"></video>
             ${hasBoxes ? `<div class="ai-box-layer" data-st="replay-boxes"${this.showAiBoxes ? "" : " hidden"}>${boxHtml}</div>` : ""}
           </div>`
        : imgUrl
        ? `<div class="ai-media-frame" data-st="replay-frame">
             <img class="cs-replay-media" src="${esc(imgUrl)}" alt="" />
           </div>`
        : `<div class="cam-ph">${ic("cam", 24)}<span>Capture indisponible</span></div>`}
      <div class="cs-replay-bar">
        <span class="cs-replay-tag">REPLAY · ${esc(it.title)} · ${esc(dt)}${trigOff != null ? ` · pic ${trigOff.toFixed(0)}s` : ""}</span>
        <div class="cs-replay-acts">
          ${vidUrl && imgUrl ? `<div class="cs-rseg">
            <button type="button" data-rmode="video" aria-pressed="${mode === "video"}">Vidéo</button>
            <button type="button" data-rmode="image" aria-pressed="${mode === "image"}">Photo IA</button>
          </div>` : ""}
          ${mode === "video" && hasBoxes ? `<button type="button" class="cs-hbtn${this.showAiBoxes ? " cs-hbtn-green" : ""}" data-stact="toggle-rbox" title="Afficher/masquer le cadre vert IA sur la vidéo">Cadre IA</button>` : ""}
          ${mode === "video" && trigOff != null && trigOff > 1.5 ? `<button type="button" class="cs-hbtn" data-stact="seek-trig" title="Sauter au moment exact de la détection">⌖ ${trigOff.toFixed(0)} s</button>` : ""}
          ${mode === "video" && vidUrl ? `<a class="cs-hbtn" href="${esc(vidUrl)}" download="dari-${it.id}.mp4">MP4</a>` : imgUrl ? `<a class="cs-hbtn" href="${esc(imgUrl)}" download="dari-${it.id}.jpg">Photo</a>` : ""}
          <button type="button" class="cs-live-back" data-stact="exit-replay"><i></i>Direct <kbd>L</kbd></button>
        </div>
      </div>`;
    const rv = layer.querySelector<HTMLVideoElement>("video");
    const frame = layer.querySelector<HTMLElement>('[data-st="replay-frame"]');
    if (rv && frame) {
      rv.addEventListener("loadedmetadata", () => {
        if (rv.videoWidth > 0 && rv.videoHeight > 0) {
          frame.style.aspectRatio = `${rv.videoWidth} / ${rv.videoHeight}`;
        }
        if (trigOff != null && Number.isFinite(rv.duration) && rv.duration > 3.5 && trigOff > 2.5 && trigOff < rv.duration - 0.5) {
          try { rv.currentTime = Math.max(0, trigOff - 2.0); } catch {}
        }
      }, { once: true });
    }
    this.renderTimeline();
    this.renderUnderEvents();
    if (this.tab === "events") this.renderPanel();
    if (!silent) this.onReplayChange?.(it.id);
  }

  public exitReplay(silent = false): void {
    const had = this.replayItem !== null;
    this.replayItem = null;
    this.pendingReplayId = null;
    const layer = this.host.querySelector<HTMLElement>('[data-st="replay-layer"]');
    if (layer) {
      const rv = layer.querySelector("video");
      if (rv) { rv.pause(); rv.removeAttribute("src"); rv.load(); }
      layer.hidden = true;
      layer.innerHTML = "";
    }
    this.renderTimeline();
    this.renderUnderEvents();
    if (this.tab === "events") this.renderPanel();
    if (had && !silent) this.onReplayChange?.(null);
  }

  private renderTimeline(): void {
    const host = this.host.querySelector<HTMLElement>('[data-st="timeline"]');
    if (!host) return;
    const nowSec = Math.floor(Date.now() / 1000);
    const spanSec = this.tlHours * 3600;
    const startSec = nowSec - spanSec;
    const inRange = this.events.filter((e) => e.ts >= startSec);
    const ticks = inRange.map((it) => {
      const pct = Math.max(1.5, Math.min(98.5, ((it.ts - startSec) / spanSec) * 100));
      const low = it.title.toLowerCase();
      const cls = low.includes("personne") ? "person" : (low.includes("animal") || low.includes("chien") || low.includes("chat") || low.includes("véhicule") || low.includes("voiture") || low.includes("vélo")) ? "obj" : "mot";
      const active = this.replayItem?.id === it.id ? " on" : "";
      const hh = new Date(it.ts * 1000).toLocaleString("fr-FR", { day: this.tlHours > 24 ? "numeric" : undefined, month: this.tlHours > 24 ? "short" : undefined, hour: "2-digit", minute: "2-digit" });
      return `<button type="button" class="cs-tl-tick ${cls}${active}" style="left:${pct.toFixed(2)}%" data-tl-ev="${it.id}" title="${esc(it.title)} · ${esc(hh)}${it.has_video ? " (vidéo)" : ""}"></button>`;
    }).join("");
    const startLbl = this.tlHours === 24 ? "−24 h" : this.tlHours === 168 ? "−7 j" : "−30 j";
    host.innerHTML = `
      <div class="cs-tl-top">
        <span class="cs-tl-lbl">${this.replayItem ? `<b>Replay</b> · ${esc(this.replayItem.title)}` : `<b>Frise Live ↔ Replay</b> · ${inRange.length} événement${inRange.length > 1 ? "s" : ""}`}</span>
        <div class="cs-tl-r">
          ${this.replayItem ? `<button type="button" class="cs-live-back sm" data-stact="exit-replay"><i></i>Direct</button>` : `<span class="cs-tl-now"><i></i>DIRECT</span>`}
          <div class="seg xs">
            ${[[24, "24h"], [168, "7j"], [720, "30j"]].map(([h, l]) => `<button type="button" data-tlh="${h}" aria-pressed="${this.tlHours === h}">${l}</button>`).join("")}
          </div>
        </div>
      </div>
      <div class="cs-tl-track">
        <div class="cs-tl-rail"></div>
        ${ticks || `<span class="cs-tl-empty">Aucun événement sur la fenêtre</span>`}
      </div>
      <div class="cs-tl-axis"><span>${startLbl}</span><span><em class="dot-p"></em>Personne · <em class="dot-o"></em>Animal/Véhicule · <em class="dot-m"></em>Mouvement</span><span>Maintenant</span></div>`;
  }

  private async saveDashcamClip(): Promise<void> {
    const btn = this.host.querySelector<HTMLButtonElement>('[data-st="dash-btn"]');
    if (btn) { btn.disabled = true; btn.textContent = "Sauvegarde…"; }
    this.setLiveStatus("Export pré-roll −15 s + analyse IA verte…");
    const r = await send<{ ok: boolean; id?: number; title?: string; has_video?: boolean; duration_sec?: number | null }>(
      "POST",
      homeApi(S.homeId, `/ha/camera/${encodeURIComponent(this.entityId)}/save-clip`),
      {},
    );
    if (btn) { btn.disabled = false; btn.textContent = "● −15 s"; }
    if (r.ok && r.data) {
      const ds = typeof r.data.duration_sec === "number" ? ` ${r.data.duration_sec.toFixed(1)} s` : "";
      this.setLiveStatus(`${r.data.title || "Clip sauvegardé"}${r.data.has_video ? ` (MP4${ds} + photo)` : " (photo)"} ✓`);
      void loadNotifs();
      void this.loadCamEvents();
      this.onEventCreated?.();
    } else {
      this.setLiveStatus(r.error ?? "Impossible de sauvegarder le clip pré-roll");
    }
  }

  private async loadConfig(): Promise<void> {
    const r = await getJSON<CameraConfig>(homeApi(S.homeId, `/camera-config/${encodeURIComponent(this.entityId)}`));
    if (r) {
      if (r.notify_animal === undefined) r.notify_animal = true;
      if (r.notify_vehicle === undefined) r.notify_vehicle = true;
      if (r.min_confidence === undefined) r.min_confidence = 48;
      if (r.show_bbox === undefined) r.show_bbox = true;
      if (!r.schedule_days) r.schedule_days = [1, 2, 3, 4, 5, 6, 7];
      if (!r.schedule_windows) r.schedule_windows = [];
      if (r.pre_roll_sec === undefined) r.pre_roll_sec = 10;
      if (r.post_roll_sec === undefined) r.post_roll_sec = 5;
      this.cfg = r;
      this.renderZoneOverlays();
      this.renderPanel();
    }
  }

  private async loadFrigate(): Promise<void> {
    const [r, aiMap] = await Promise.all([
      getJSON<FrigateStatusResp>(homeApi(S.homeId, "/frigate/status")),
      getJSON<Record<string, CamAiTelemetry>>(homeApi(S.homeId, "/camera-ai-stats")),
    ]);
    if (aiMap) this.aiStat = aiMap[this.entityId] ?? null;
    if (r) {
      const cam = r.cameras.find((c) => c.entity_id === this.entityId) ?? null;
      this.frigate = { online: r.online, inference_ms: r.inference_ms, cam };
    }
    this.updateAiBadge();
    if (this.tab === "live" || this.tab === "triggers") this.renderPanel();
  }

  private updateAiBadge(): void {
    const el = this.host.querySelector<HTMLElement>('[data-st="ai-readout"]');
    if (!el) return;
    const a = this.aiStat;
    if (!a || !a.streaming) { el.hidden = true; return; }
    const pre = a.preroll_sec > 0 ? `pré-roll ${Math.round(a.preroll_sec)} s` : "tampon…";
    if (a.state === "motion") {
      el.textContent = `● Mvt ${a.last_motion_pct.toFixed(1)} % · ${pre}`;
      el.classList.add("is-mot");
    } else if (a.state === "watching") {
      el.textContent = `IA ${a.last_scan_ms} ms · ${pre}`;
      el.classList.remove("is-mot");
    } else if (a.state === "paused") {
      el.textContent = `IA pause · ${pre}`;
      el.classList.remove("is-mot");
    } else {
      el.textContent = pre;
      el.classList.remove("is-mot");
    }
    el.hidden = false;
  }

  private async setFrigateMode(enabled: boolean, autoSleepMin?: number): Promise<void> {
    const cam = this.frigate?.cam;
    if (!cam) return;
    const msg = this.host.querySelector('[data-st="frigate-msg"]');
    say(msg, enabled ? "Activation IA Frigate…" : "Mise en veille IA…");
    const r = await send<{ ok: boolean; enabled: boolean; auto_sleep_in_sec?: number | null }>(
      "PUT",
      homeApi(S.homeId, `/frigate/camera/${encodeURIComponent(cam.frigate_name)}`),
      { enabled, auto_sleep_min: autoSleepMin ?? 0 },
    );
    if (!r.ok) return say(msg, r.error ?? "Échec Frigate", "err");
    cam.enabled = enabled;
    cam.auto_sleep_in_sec = r.data?.auto_sleep_in_sec ?? null;
    if (!enabled) { cam.camera_fps = 0; cam.detection_fps = 0; }
    this.renderPanel();
    const okMsg = !enabled
      ? "Frigate IA en veille · 0 % batterie ✓"
      : autoSleepMin ? `Frigate IA active (${autoSleepMin} min éco) ✓` : "Frigate IA active (continu 24h/24) ✓";
    say(this.host.querySelector('[data-st="frigate-msg"]'), okMsg, "ok");
    window.setTimeout(() => void this.loadFrigate(), 6000);
  }

  private async wakeFrigate(): Promise<void> {
    const cam = this.frigate?.cam;
    if (!cam) return;
    const dur = this.cfg?.wake_duration_sec ?? cam.wake_duration_sec ?? 45;
    const msg = this.host.querySelector('[data-st="frigate-msg"]');
    say(msg, `Réveil IA ${dur} s…`);
    const r = await send<{ ok: boolean; wake_sec: number; auto_sleep_in_sec?: number | null }>(
      "POST",
      homeApi(S.homeId, `/frigate/camera/${encodeURIComponent(cam.frigate_name)}/wake`),
      { duration_sec: dur, reason: "Test manuel" },
    );
    if (!r.ok) return say(msg, r.error ?? "Échec réveil Frigate", "err");
    cam.enabled = true;
    cam.auto_sleep_in_sec = r.data?.auto_sleep_in_sec ?? dur;
    this.renderPanel();
    say(this.host.querySelector('[data-st="frigate-msg"]'), `Réveillée pour ${dur} s — veille auto ensuite ✓`, "ok");
    window.setTimeout(() => void this.loadFrigate(), 5000);
  }

  private renderFrigateCard(compact: boolean): string {
    const f = this.frigate;
    if (!f || !f.online || !f.cam) {
      if (!this.snapshotMode && !this.blinkLive) return "";
      const pm = this.cfg?.power_mode ?? "battery_pir";
      const wiredOn = pm === "always_on";
      return `<div class="cs-mini-card" style="margin-bottom:10px">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
          <div>
            <b>${(() => {
              const a = this.aiStat;
              if (a && a.streaming) {
                const st = a.state === "motion" ? `Mouvement ${a.last_motion_pct.toFixed(1)} %` : a.state === "paused" ? "Pré-roll chaud · IA en pause" : `Veille mouvement (${a.last_scan_ms || 5} ms)`;
                return `IA Rust + YOLOX v3.1 · ${st}`;
              }
              return `IA Rust + YOLOX v3.1 · ${wiredOn ? "Pré-roll 30 s secteur 24h" : "Sur mouvement / direct"}`;
            })()}</b>
            <small>${esc((() => {
              if (this.snapNote) return this.snapNote;
              const a = this.aiStat;
              if (a && a.streaming) {
                const tot = a.skipped_static + a.yolox_runs;
                const eco = tot > 0 ? Math.round((a.skipped_static * 100) / tot) : 100;
                const roi = a.roi_runs > 0 ? ` · ${a.roi_runs} zoom ROI` : "";
                return `Pré-roll RAM ${a.preroll_sec.toFixed(0)} s · ${tot} vérifs (${eco} % éco CPU · ${a.yolox_runs} IA${roi}) · ${a.active_tracks} objet${a.active_tracks > 1 ? "s" : ""} suivi${a.active_tracks > 1 ? "s" : ""} · MP4 +faststart.`;
              }
              return this.blinkLive
                ? "Pipeline 2 étages : filtre mouvement 5 ms → YOLOX-s + zoom ROI → tracker fixe IoU Rust. Flux 720p H.264 + AAC à la demande, clips MP4 +faststart."
                : "Chaque alerte mouvement récupère la photo HD + clip MP4 et classe Personne / Chien / Chat / Véhicule en local.";
            })())}</small>
          </div>
          ${canManage() ? `<div style="display:flex;gap:6px;flex-wrap:wrap">
            ${this.blinkLive ? `<button type="button" class="btn sm on-green" data-stact="dash-clip">● −15 s</button>` : ""}
            <button type="button" class="btn sm pri" data-stact="blink-snap">↻ Photo + IA</button>
            ${!this.blinkLive ? `<button type="button" class="btn sm" data-stact="blink-rec">● Clip vidéo</button>` : ""}
          </div>` : ""}
        </div>
      </div>`;
    }
    const c = f.cam;
    const edit = canManage();
    const pm = this.cfg?.power_mode ?? c.power_mode ?? "battery_pir";
    const dur = this.cfg?.wake_duration_sec ?? c.wake_duration_sec ?? 45;
    const ms = f.inference_ms != null ? `${Math.round(f.inference_ms)} ms` : "CPU";
    const fmtRem = (sec: number) => sec < 90 ? `${sec} s` : `${Math.ceil(sec / 60)} min`;
    const sleepTxt = c.enabled && c.auto_sleep_in_sec != null && c.auto_sleep_in_sec > 0
      ? ` · veille auto ${fmtRem(c.auto_sleep_in_sec)}`
      : c.enabled ? " · continu 24h" : "";
    const statusTxt = c.enabled
      ? (c.camera_fps > 0 ? `Active · ${c.camera_fps.toFixed(1)} fps · ${ms}${sleepTxt}` : `Réveil flux…${sleepTxt}`)
      : (pm === "battery_pir" ? `Veille PIR · 0 % batterie (réveil auto ${dur} s)` : "En veille · 0 % batterie");
    const lastTxt = c.last_wake_ts
      ? `Dernier réveil : ${new Date(c.last_wake_ts * 1000).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })}${c.last_wake_reason ? ` (${c.last_wake_reason})` : ""}`
      : (pm === "battery_pir" ? "Dort 99,5 % du temps · s’active sur détection Nest ou capteur PIR" : "Prête — activez selon votre alimentation");
    const btns = edit ? (c.enabled
      ? `<button type="button" class="btn sm" data-stact="frigate-off">Rendormir</button>`
      : `<button type="button" class="btn sm pri" data-stact="frigate-wake">Tester réveil ${dur} s</button><button type="button" class="btn sm" data-stact="frigate-eco">30 min</button>`) : "";
    if (compact) {
      return `<div class="cs-mini-card">
        <span class="cap">Frigate IA · ${pm === "always_on" ? "Secteur 24h" : pm === "manual" ? "Manuel" : "Mode Batterie PIR"}</span>
        <b style="color:${c.enabled ? "var(--ok)" : "var(--ink)"}">${esc(statusTxt)}</b>
        <small>${esc(lastTxt)}</small>
        ${edit ? `<div style="margin-top:8px;display:flex;align-items:center;gap:6px;flex-wrap:wrap">${btns}<span class="msg" data-st="frigate-msg"></span></div>` : ""}
      </div>`;
    }
    return `<div class="cs-tcard" style="margin-bottom:14px;display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap">
      <div>
        <div class="cap" style="margin-bottom:4px">Moteur IA local · Frigate NVR (YOLOX-s 640px)</div>
        <b style="color:${c.enabled ? "var(--ok)" : "var(--ink)"}">${esc(statusTxt)}</b>
        <div class="fl-hint" style="margin-top:3px">${esc(lastTxt)}</div>
      </div>
      ${edit ? `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap"><span class="msg" data-st="frigate-msg"></span>${btns}</div>` : ""}
    </div>`;
  }

  private async loadCamEvents(): Promise<void> {
    const r = await getJSON<NotificationsResponse>(homeApi(S.homeId, `/notifications?category=camera&days=90&limit=300`));
    if (r?.items) {
      this.events = r.items.filter((x) => !x.entity_id || x.entity_id === this.entityId);
      this.renderTimeline();
      if (this.pendingReplayId != null) {
        const hit = this.events.find((x) => x.id === this.pendingReplayId);
        if (hit) { this.pendingReplayId = null; this.enterReplay(hit, undefined, true); }
      }
      this.renderUnderEvents();
      if (this.tab === "events" || this.tab === "live") this.renderPanel();
    }
  }

  private renderShell(): void {
    this.host.innerHTML = `
      <div class="zone cs-wrap">
        <div class="cs-top">
          <div class="cs-hd-l">
            <button type="button" class="cs-back" data-stact="back">${ic("chevL", 14)}<span>Vue d’ensemble</span></button>
            <div>
              <h2 class="cs-h2">${esc(this.name)}</h2>
              <small class="cs-sub" data-st="live-status">${!this.camOnline ? `${esc(this.brand || "Caméra")} · hors ligne` : this.blinkLive ? `${esc(this.brand || "Blink")} · connexion vidéo directe…` : this.snapshotMode ? `${esc(this.brand || "Snapshot")} · photo HD + IA locale` : "Connexion WebRTC…"}</small>
            </div>
          </div>
          ${this.blinkLive ? `<div class="seg sm" data-st="qseg" title="Qualité vidéo Blink (fluidité / bande passante)">
            <button type="button" data-sq="hd" aria-pressed="${this.quality === "hd"}">HD 720p</button>
            <button type="button" data-sq="sd" aria-pressed="${this.quality === "sd"}">480p</button>
            <button type="button" data-sq="eco" aria-pressed="${this.quality === "eco"}">360p Éco</button>
          </div>` : ""}
        </div>

        <div class="cs-split">
          <div class="cs-left" data-st="stage-wrap">
            <div class="cs-stage-wrap">
              <div class="cs-viewport" data-st="viewport">
                <div class="cs-panzoom" data-st="panzoom">
                  <div class="cs-vslot" data-st="video-slot"></div>
                  <div class="cs-zlayer" data-st="zlayer"></div>
                </div>
                <div class="cs-replay-layer" data-st="replay-layer" hidden></div>
                <svg width="0" height="0" style="position:absolute;pointer-events:none" aria-hidden="true">
                  <defs>
                    <filter id="dari-sharp-soft"><feConvolveMatrix order="3" kernelMatrix="0 -0.35 0 -0.35 2.4 -0.35 0 -0.35 0" preserveAlpha="true"/></filter>
                    <filter id="dari-sharp-max"><feConvolveMatrix order="3" kernelMatrix="0 -0.7 0 -0.7 3.8 -0.7 0 -0.7 0" preserveAlpha="true"/></filter>
                  </defs>
                </svg>
                <div class="cs-hud-top">
                  <span style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                    <span class="cs-pill-live" data-st="zoom-readout">1.0×</span>
                    <span class="cs-pill-live" data-st="qual-readout" hidden></span>
                    <span class="cs-pill-live cs-pill-ai" data-st="ai-readout" hidden></span>
                  </span>
                  <span class="cs-hud-hint" data-st="hud-hint">Molette : zoom · glisser : déplacer</span>
                </div>
                <div class="cs-hud-bar">
                  <button type="button" class="cs-hbtn" data-stact="zout" title="Dézoomer">−</button>
                  <button type="button" class="cs-hbtn" data-stact="zreset" title="Réinitialiser le zoom">1×</button>
                  <button type="button" class="cs-hbtn" data-stact="zin" title="Zoomer">+</button>
                  <span class="cs-hsep"></span>
                  <button type="button" class="cs-hbtn" data-stact="toggle-zones" title="Afficher/masquer les zones">Zones</button>
                  <button type="button" class="cs-hbtn" data-stact="clarity" data-st="clarity-btn" title="Clarté adaptative (jour / nuit IR)">Auto · Jour</button>
                  ${this.snapshotMode
                    ? `<button type="button" class="cs-hbtn" data-stact="snap-hd" data-st="photo-btn" title="Archiver une photo HD dans l’historique Dari">Photo</button>
                       <button type="button" class="cs-hbtn" data-stact="blink-snap" data-st="bsnap-btn" title="Photo fraîche + analyse IA locale">↻ IA</button>
                       <button type="button" class="cs-hbtn" data-stact="blink-rec" data-st="brec-btn" title="Enregistrer un clip vidéo Blink">● Clip</button>`
                    : `<button type="button" class="cs-hbtn" data-stact="snap-hd" data-st="photo-btn" title="Capturer et archiver la photo HD dans l’historique (avec cadre IA si détection)">Photo</button>
                       <button type="button" class="cs-hbtn" data-stact="mute" data-st="mute-btn" title="Son">Muet</button>
                       <button type="button" class="cs-hbtn" data-stact="pause" data-st="pause-btn">Pause</button>
                       ${this.blinkLive ? `<span class="cs-hsep"></span>
                       <button type="button" class="cs-hbtn cs-hbtn-green" data-stact="dash-clip" data-st="dash-btn" title="Dashcam : archiver les 15 dernières secondes (+faststart) dans l’historique">● −15 s</button>
                       <button type="button" class="cs-hbtn" data-stact="cycle-qual" data-st="qual-btn" title="Changer la qualité (HD / 480p / 360p Éco)">${this.quality === "eco" ? "360p Éco" : this.quality === "sd" ? "480p" : "HD 720p"}</button>` : ""}`}
                  <button type="button" class="cs-hbtn" data-stact="fs" title="Plein écran">⛶</button>
                </div>
              </div>
            </div>
            <div class="cs-tl" data-st="timeline"></div>
            <div class="cs-under-evs" data-st="under-evs"></div>
          </div>

          <aside class="cs-right">
            <div class="seg sm cs-rtabs" data-st="tabs">
              <button type="button" data-stab="live" aria-pressed="true">Aperçu</button>
              <button type="button" data-stab="zones" aria-pressed="false">Zones</button>
              <button type="button" data-stab="triggers" aria-pressed="false">Triggers</button>
              <button type="button" data-stab="events" aria-pressed="false">Événements</button>
            </div>
            <div class="cs-panel" data-st="panel"></div>
          </aside>
        </div>
      </div>`;
    if (this.snapshotMode) this.mountSnapshotImg();
    this.applyTransform();
    this.renderTimeline();
    this.renderUnderEvents();
    this.renderPanel();
  }

  private isIosSafari(): boolean {
    const ua = navigator.userAgent || "";
    return /iP(hone|ad|od)/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  }

  public stopBlinkLive(showPoster = false): void {
    if (this.blinkFallbackTimer != null) {
      window.clearTimeout(this.blinkFallbackTimer);
      this.blinkFallbackTimer = null;
    }
    this.blinkStreaming = false;
    const slot = this.getStageSlot();
    if (slot) {
      const v = slot.querySelector<HTMLVideoElement>("video");
      if (v) { v.pause(); v.removeAttribute("src"); v.load(); }
      const mj = slot.querySelector<HTMLImageElement>('[data-st="mjpeg-img"]');
      if (mj) { mj.src = ""; }
    }
    const pb = this.host.querySelector<HTMLElement>('[data-st="pause-btn"]');
    if (pb && this.blinkLive) pb.textContent = "Direct";
    const qr = this.host.querySelector<HTMLElement>('[data-st="qual-readout"]');
    if (qr && this.blinkLive) qr.hidden = true;
    if (showPoster) {
      this.mountSnapshotImg();
      this.setLiveStatus(`${this.brand || "Blink"} · en pause (cliquez Direct pour la vidéo)`);
    }
  }

  private startBlinkMjpeg(posterUrl: string): void {
    const slot = this.getStageSlot();
    if (!slot) return;
    const mjUrl = `${homeApi(S.homeId, `/ha/camera/${encodeURIComponent(this.entityId)}/live.mjpeg`)}?t=${Date.now()}`;
    slot.innerHTML = `<img src="${esc(mjUrl)}" alt="${esc(this.name)}" data-st="mjpeg-img" style="background:#000 url('${esc(posterUrl)}') center/contain no-repeat" /><div class="cam-wake" data-st="bwake"><span class="fl-spin"></span><span>Connexion flux direct Blink (~5–9 s)…</span></div>`;
    const img = slot.querySelector<HTMLImageElement>('[data-st="mjpeg-img"]');
    const wk = slot.querySelector<HTMLElement>('[data-st="bwake"]');
    const qr = this.host.querySelector<HTMLElement>('[data-st="qual-readout"]');
    if (img) {
      img.onload = () => {
        if (wk) wk.hidden = true;
        this.setLiveStatus("En direct · Blink vidéo (MJPEG 10 fps)");
        if (qr) { qr.hidden = false; qr.textContent = `${img.naturalHeight || 720}p · 10 fps`; }
        this.applyClarity();
      };
      img.onerror = () => {
        if (this.blinkStreaming) {
          this.stopBlinkLive(true);
          this.setLiveStatus("Flux Blink interrompu ou caméra occupée — cliquez Direct");
        }
      };
    }
  }

  public startBlinkLive(): void {
    if (!this.blinkLive || !this.camOnline) { this.mountSnapshotImg(); return; }
    this.stopBlinkLive(false);
    this.blinkStreaming = true;
    const pb = this.host.querySelector<HTMLElement>('[data-st="pause-btn"]');
    if (pb) pb.textContent = "Pause";
    const slot = this.getStageSlot();
    if (!slot) return;
    const ts = Date.now();
    const posterUrl = `${homeApi(S.homeId, `/ha/camera/${encodeURIComponent(this.entityId)}`)}?t=${ts}`;
    this.setLiveStatus("Connexion direct Blink IMMIS (~5–9 s)…");

    // iOS Safari cannot stream infinite chunked fMP4 in <video src> without Range -> use native MJPEG directly!
    if (this.isIosSafari()) {
      this.startBlinkMjpeg(posterUrl);
      return;
    }

    const mp4Url = `${homeApi(S.homeId, `/ha/camera/${encodeURIComponent(this.entityId)}/live.mp4`)}?t=${ts}`;
    slot.innerHTML = `<video autoplay muted playsinline poster="${esc(posterUrl)}" src="${esc(mp4Url)}"></video><div class="cam-wake" data-st="bwake"><span class="fl-spin"></span><span>Connexion direct Blink (~5–9 s)…</span></div>`;
    const v = slot.querySelector<HTMLVideoElement>("video");
    const wk = slot.querySelector<HTMLElement>('[data-st="bwake"]');
    const qr = this.host.querySelector<HTMLElement>('[data-st="qual-readout"]');
    if (!v) return;

    const onPlaying = () => {
      if (this.blinkFallbackTimer != null) { window.clearTimeout(this.blinkFallbackTimer); this.blinkFallbackTimer = null; }
      if (wk) wk.hidden = true;
      const q = v.videoHeight ? `${v.videoHeight}p · H.264` : "H.264";
      if (qr) { qr.hidden = false; qr.textContent = q; }
      this.setLiveStatus("En direct · Blink IMMIS (vidéo + audio)");
      this.applyClarity();
    };
    v.addEventListener("loadeddata", onPlaying, { once: true });
    v.addEventListener("playing", onPlaying, { once: true });
    v.addEventListener("ended", () => {
      if (this.blinkStreaming) {
        this.setLiveStatus("Session Blink terminée (limite cloud) — cliquez Direct pour relancer");
        this.stopBlinkLive(true);
      }
    });
    v.addEventListener("error", () => {
      if (!this.blinkStreaming) return;
      if (!v.videoWidth) {
        // Browser couldn't decode chunked fMP4 (e.g. strict Safari) -> fall back transparently to live MJPEG
        v.pause(); v.removeAttribute("src"); v.load();
        this.startBlinkMjpeg(posterUrl);
      } else {
        this.stopBlinkLive(true);
        this.setLiveStatus("Flux Blink interrompu — cliquez Direct pour relancer");
      }
    });
    void v.play().catch(() => { /* autoplay guard */ });
    this.blinkFallbackTimer = window.setTimeout(() => {
      if (this.blinkStreaming && !v.videoWidth) {
        v.pause(); v.removeAttribute("src"); v.load();
        this.startBlinkMjpeg(posterUrl);
      }
    }, 18_000);
  }

  private mountSnapshotImg(ts = Date.now()): void {
    const slot = this.getStageSlot();
    if (!slot) return;
    const url = `${homeApi(S.homeId, `/ha/camera/${encodeURIComponent(this.entityId)}`)}?t=${ts}`;
    const emptyMsg = !this.camOnline
      ? "Caméra hors ligne dans l’app Blink"
      : "Aucune miniature reçue — appuyez sur <b>↻ Photo + IA</b>";
    slot.innerHTML = `<img src="${esc(url)}" alt="${esc(this.name)}" data-st="snap-img" /><div class="cam-ph" data-st="snap-ph" hidden>${ic("cam", 28)}<span>${emptyMsg}</span></div>`;
    const img = slot.querySelector<HTMLImageElement>('[data-st="snap-img"]');
    const ph = slot.querySelector<HTMLElement>('[data-st="snap-ph"]');
    if (img && ph) {
      img.onerror = () => { img.hidden = true; ph.hidden = false; };
      img.onload = () => { img.hidden = false; ph.hidden = true; this.applyClarity(); };
    }
  }

  private async triggerBlinkSnap(): Promise<void> {
    if (this.snapBusy) return;
    this.snapBusy = true;
    const btn = this.host.querySelector<HTMLButtonElement>('[data-st="bsnap-btn"]');
    if (btn) { btn.disabled = true; btn.textContent = "Analyse IA…"; }
    this.setLiveStatus("Capture caméra + analyse YOLOX-s…");
    const r = await send<{ ok: boolean; detections: { label_fr: string; score: number }[]; ms: number; notif_id?: number | null }>(
      "POST",
      homeApi(S.homeId, `/ha/camera/${encodeURIComponent(this.entityId)}/refresh?save=1`),
      {},
    );
    this.snapBusy = false;
    if (btn) { btn.disabled = false; btn.textContent = "↻ Photo + IA"; }
    if (this.snapshotMode) this.mountSnapshotImg(Date.now());
    if (r.ok && r.data) {
      const dets = r.data.detections ?? [];
      if (dets.length) {
        const txt = dets.slice(0, 3).map((d) => `${d.label_fr} ${Math.round(d.score * 100)} %`).join(", ");
        this.snapNote = `IA locale (${r.data.ms} ms) : ${txt}${r.data.notif_id ? " · archivé dans l’historique ✓" : ""}`;
        this.setLiveStatus(this.snapNote);
        void loadNotifs();
        void this.loadCamEvents();
        this.onEventCreated?.();
      } else {
        this.snapNote = `Photo actualisée · IA locale (${r.data.ms} ms) : rien détecté`;
        this.setLiveStatus(this.snapNote);
      }
    } else {
      this.setLiveStatus(r.error ?? "Impossible de rafraîchir la photo");
    }
    if (this.tab === "live") this.renderPanel();
  }

  private async triggerBlinkRecord(): Promise<void> {
    const btn = this.host.querySelector<HTMLButtonElement>('[data-st="brec-btn"]');
    if (btn) { btn.disabled = true; btn.textContent = "Enreg…"; }
    const r = await send("POST", homeApi(S.homeId, `/ha/camera/${encodeURIComponent(this.entityId)}/record`), {});
    if (btn) { btn.disabled = false; btn.textContent = "● Clip"; }
    this.setLiveStatus(r.ok ? "Clip Blink lancé — archivage auto dans l’historique (~16 s) ✓" : (r.error ?? "Échec enregistrement Blink"));
    if (r.ok) {
      window.setTimeout(() => {
        void loadNotifs();
        void this.loadCamEvents();
        this.onEventCreated?.();
      }, 18_000);
    }
  }

  private applyTransform(): void {
    const pz = this.host.querySelector<HTMLElement>('[data-st="panzoom"]');
    const zr = this.host.querySelector<HTMLElement>('[data-st="zoom-readout"]');
    const vp = this.host.querySelector<HTMLElement>('[data-st="viewport"]');
    if (this.zoom <= 1) { this.zoom = 1; this.panX = 0; this.panY = 0; }
    const maxPan = ((this.zoom - 1) / (2 * this.zoom)) * 100;
    this.panX = Math.max(-maxPan, Math.min(maxPan, this.panX));
    this.panY = Math.max(-maxPan, Math.min(maxPan, this.panY));
    if (pz) pz.style.transform = `scale(${this.zoom.toFixed(2)}) translate(${this.panX.toFixed(2)}%, ${this.panY.toFixed(2)}%)`;
    if (zr) zr.textContent = `${this.zoom.toFixed(1)}×`;
    if (vp) vp.classList.toggle("is-draw", this.tab === "zones");
    if (vp) vp.classList.toggle("is-zoomed", this.zoom > 1 && this.tab !== "zones");
    if (this.clarity === "auto") this.applyClarity();
  }

  private renderZoneOverlays(): void {
    const layer = this.host.querySelector<HTMLElement>('[data-st="zlayer"]');
    if (!layer) return;
    const zones = this.cfg?.zones ?? [];
    const show = this.tab === "zones" || this.showZones;
    layer.hidden = !show;
    const zbtn = this.host.querySelector<HTMLElement>('[data-stact="toggle-zones"]');
    if (zbtn) zbtn.classList.toggle("on", show);
    const boxes = zones
      .filter((z) => z.active || this.tab === "zones")
      .map((z) => {
        const excl = z.mode === "exclude";
        const col = excl ? "#ef4444" : z.color;
        return `<div class="cs-zone-box${z.active ? "" : " off"}${excl ? " is-excl" : ""}" style="left:${(z.x * 100).toFixed(2)}%;top:${(z.y * 100).toFixed(2)}%;width:${(z.w * 100).toFixed(2)}%;height:${(z.h * 100).toFixed(2)}%;--zc:${esc(col)}"><span>${excl ? "⊘ " : ""}${esc(z.name)}</span></div>`;
      })
      .join("");
    const draft = this.zDraft
      ? `<div class="cs-zone-box draft" style="left:${(this.zDraft.x * 100).toFixed(2)}%;top:${(this.zDraft.y * 100).toFixed(2)}%;width:${(this.zDraft.w * 100).toFixed(2)}%;height:${(this.zDraft.h * 100).toFixed(2)}%;--zc:#e8b53e"><span>Nouvelle zone</span></div>`
      : "";
    layer.innerHTML = boxes + draft;
  }

  private renderPanel(): void {
    const panel = this.host.querySelector<HTMLElement>('[data-st="panel"]');
    const stageWrap = this.host.querySelector<HTMLElement>('[data-st="stage-wrap"]');
    const hint = this.host.querySelector<HTMLElement>('[data-st="hud-hint"]');
    if (!panel) return;

    // Split cockpit: ALWAYS keep the live/replay video mounted & visible on the left across all tabs!
    if (stageWrap) stageWrap.hidden = false;
    if (hint) {
      hint.textContent = this.tab === "zones"
        ? "Cliquez et glissez sur l’image pour tracer une zone d’alerte"
        : "Molette pour zoomer (1×–4×) · glisser pour déplacer";
    }
    this.renderZoneOverlays();
    this.applyTransform();

    if (this.tab === "live") {
      const c = this.cfg;
      const edit = canManage();
      const incCnt = (c?.zones ?? []).filter((z) => z.active && z.mode !== "exclude").length;
      const excCnt = (c?.zones ?? []).filter((z) => z.active && z.mode === "exclude").length;
      const qChip = (key: string, label: string, on: boolean, hint: string) =>
        `<button type="button" class="cs-qchip${on ? " on" : ""}" data-qtog="${key}" title="${esc(hint)}"${edit ? "" : " disabled"}><i></i>${esc(label)}</button>`;
      const schedTxt = c?.schedule_enabled
        ? (c.schedule_windows?.length ? `${c.schedule_windows.length} plages` : `${c.schedule_start} → ${c.schedule_end}`)
        : "24h/24";
      panel.innerHTML = `<div class="cs-insp-stack">
        <div class="cs-mini-card">
          <div class="cs-card-hd">
            <span class="cap">Ce qui déclenche l’IA</span>
            <button type="button" class="cs-link-btn" data-stab="triggers">Réglages fins →</button>
          </div>
          ${c ? `
            <div class="cs-qchips">
              ${qChip("enabled", c.enabled ? "Détection ON" : "Détection OFF", c.enabled, "Activer/couper les alertes IA de cette caméra")}
              ${qChip("notify_person", "Personne", c.notify_person, "Alerter quand une personne bouge")}
              ${qChip("notify_animal", "Animal", c.notify_animal !== false, "Chiens, chats, oiseaux en mouvement")}
              ${qChip("notify_vehicle", "Véhicule", c.notify_vehicle !== false, "Voitures, vélos, motos en mouvement")}
              ${qChip("notify_motion", "Mouvement", c.notify_motion, "Mouvement natif PIR caméra")}
              ${qChip("show_bbox", "Cadre vert", c.show_bbox !== false, "Encadrer en vert #22c55e l’objet détecté")}
            </div>
            <small class="cs-kv-line">Seuil <b>${c.min_confidence ?? 48} %</b> · ${esc(schedTxt)} · cooldown <b>${c.cooldown_sec} s</b> · clip <b>−${c.pre_roll_sec ?? 10}s/+${c.post_roll_sec ?? 5}s</b></small>
            <small class="cs-kv-line" data-st="qtog-msg" hidden></small>
          ` : `<small>Chargement des triggers…</small>`}
        </div>
        ${c ? `<div class="cs-mini-card">
          <div class="cs-card-hd">
            <span class="cap">Alimentation & Réactivité</span>
            <span class="cap">${c.power_mode === "always_on" ? "⚡ 24h" : "Éco"}</span>
          </div>
          <div class="seg sm cs-pseg" role="group" aria-label="Mode d’alimentation">
            <button type="button" data-spwr="always_on" aria-pressed="${c.power_mode === "always_on"}"${edit ? "" : " disabled"} title="Branchée secteur/USB : direct instantané (< 40 ms), pré-roll RAM 30 s & IA continue">⚡ Secteur 24h</button>
            <button type="button" data-spwr="battery_pir" aria-pressed="${c.power_mode !== "always_on"}"${edit ? "" : " disabled"} title="Sur piles/batterie : veille PIR (0 % batterie), réveil auto sur alerte ou en 1 clic">Batterie · Éco</button>
          </div>
          <small>${c.power_mode === "always_on"
            ? "Flux gardé chaud en RAM (30 s de pré-roll) : direct ultra-fluide en < 40 ms sur la vue d’ensemble en mode Auto."
            : "Reste en miniature nette en mode Auto (0 % drain, 0 conflit radio) et démarre en direct dès que tu cliques ou sur alerte."}</small>
          <small class="cs-kv-line" data-st="pwr-msg" hidden></small>
        </div>` : ""}
        ${this.renderFrigateCard(true)}
        <div class="cs-mini-card">
          <div class="cs-card-hd">
            <span class="cap">Zones & Masques IA</span>
            <button type="button" class="cs-link-btn" data-stab="zones">Dessiner →</button>
          </div>
          <b>${incCnt} zone${incCnt > 1 ? "s" : ""} d’alerte · ${excCnt} masque${excCnt > 1 ? "s" : ""}</b>
          <small>Tracez une zone d’alerte ou un masque d’exclusion directement sur la vidéo à gauche (ancrage bas-centre Frigate).</small>
        </div>
        <div class="cs-mini-card">
          <div class="cs-card-hd">
            <span class="cap">Actions rapides</span>
            <span class="cap">${this.events.length} capture${this.events.length > 1 ? "s" : ""}</span>
          </div>
          <div class="cs-qacts">
            ${edit ? `<button type="button" class="btn sm" data-stact="snap-hd">Photo → Historique</button>` : ""}
            ${edit && this.blinkLive ? `<button type="button" class="btn sm on-green" data-stact="dash-clip">● Clip −15 s</button>` : ""}
            ${edit ? `<button type="button" class="btn sm" data-stact="blink-snap">↻ Scan IA</button>` : ""}
          </div>
          <small>Les photos et clips sont archivés 90 jours dans l’historique Dari (téléchargeables depuis le replay).</small>
        </div>
      </div>`;
      return;
    }

    if (this.tab === "zones") {
      const zones = this.cfg?.zones ?? [];
      const edit = canManage();
      panel.innerHTML = `<div class="cs-zones-ed">
        <div class="dt-h"><span class="cap">Zones dessinées sur ${esc(this.name)}</span><span class="cap">${zones.length}</span></div>
        ${edit ? `<p class="s" style="margin-bottom:10px">Tracez un rectangle sur l’image : choisissez <b>Alerte (inclure)</b> pour surveiller une entrée/portail, ou <b>Masque (exclure)</b> pour ignorer un objet fixe (plante, vélo garé, grille) — ancrage Frigate bas-centre.</p>` : ""}
        <div class="cs-zlist">
          ${zones.length ? zones.map((z) => {
            const excl = z.mode === "exclude";
            return `
            <div class="cs-zrow">
              <span class="cs-zdot" style="background:${esc(excl ? "#ef4444" : z.color)}"></span>
              <input type="text" data-zname="${esc(z.id)}" value="${esc(z.name)}" ${edit ? "" : "disabled"} />
              <select class="cs-zmode" data-zmode="${esc(z.id)}" ${edit ? "" : "disabled"} title="Type de zone IA">
                <option value="include"${excl ? "" : " selected"}>Alerte (inclure)</option>
                <option value="exclude"${excl ? " selected" : ""}>Masque (exclure)</option>
              </select>
              <label class="cs-ztog"><input type="checkbox" data-zact="${esc(z.id)}" ${z.active ? "checked" : ""} ${edit ? "" : "disabled"} /><span>Active</span></label>
              ${edit ? `<button type="button" class="ibtn" data-zdel="${esc(z.id)}" aria-label="Supprimer">${ic("x", 14)}</button>` : ""}
            </div>`;
          }).join("") : `<span class="empty">Aucune zone définie — cliquez-glissez sur la vidéo ci-dessus pour en créer une.</span>`}
        </div>
        ${edit ? `<div class="acts" style="margin-top:12px"><button type="button" class="btn pri sm" data-stact="save-cfg">Enregistrer les zones</button><span class="msg" data-st="cfg-msg"></span></div>` : ""}
      </div>`;
      return;
    }

    if (this.tab === "triggers") {
      const c = this.cfg;
      if (!c) { panel.innerHTML = '<span class="empty">Chargement des règles…</span>'; return; }
      const edit = canManage();
      const ha = activeHa();
      const actEntities = [...(ha?.switches_lights ?? []), ...(ha?.locks ?? [])];
      const conf = c.min_confidence ?? 48;
      const days = c.schedule_days ?? [1, 2, 3, 4, 5, 6, 7];
      const wins = c.schedule_windows ?? [];
      const dayLabels: [number, string][] = [[1, "L"], [2, "M"], [3, "M"], [4, "J"], [5, "V"], [6, "S"], [7, "D"]];
      panel.innerHTML = `<div class="cs-trig">
        ${this.renderFrigateCard(false)}
        <div class="cs-trig-grid">
          <div class="cs-tcard">
            <div class="cap" style="margin-bottom:6px">Détection IA & Objets ciblés</div>
            <label class="fl-chk"><input type="checkbox" data-cf="enabled" ${c.enabled ? "checked" : ""} ${edit ? "" : "disabled"} /><span><b>Surveillance active</b><small class="fl-hint">Coupe ou active toutes les alertes IA de cette caméra</small></span></label>
            <label class="fl-chk"><input type="checkbox" data-cf="notify_person" ${c.notify_person ? "checked" : ""} ${edit ? "" : "disabled"} /><span><b>Personnes</b><small class="fl-hint">Alerte prioritaire avec photo & clip pré-roll</small></span></label>
            <label class="fl-chk"><input type="checkbox" data-cf="notify_animal" ${c.notify_animal !== false ? "checked" : ""} ${edit ? "" : "disabled"} /><span><b>Animaux</b><small class="fl-hint">Chiens, chats, oiseaux (YOLOX-s local)</small></span></label>
            <label class="fl-chk"><input type="checkbox" data-cf="notify_vehicle" ${c.notify_vehicle !== false ? "checked" : ""} ${edit ? "" : "disabled"} /><span><b>Véhicules</b><small class="fl-hint">Voitures, motos, vélos, camions</small></span></label>
            <label class="fl-chk"><input type="checkbox" data-cf="notify_motion" ${c.notify_motion ? "checked" : ""} ${edit ? "" : "disabled"} /><span><b>Mouvement générique</b><small class="fl-hint">Capteur PIR / mouvement natif caméra</small></span></label>
            <label class="fl-chk"><input type="checkbox" data-cf="notify_sound" ${c.notify_sound ? "checked" : ""} ${edit ? "" : "disabled"} /><span><b>Son / Sonnette</b><small class="fl-hint">Appui carillon ou bruit inhabituel</small></span></label>
            <label class="fl-chk"><input type="checkbox" data-cf="show_bbox" ${c.show_bbox !== false ? "checked" : ""} ${edit ? "" : "disabled"} /><span><b>Encadrement vert IA <span class="cs-gdot"></span></b><small class="fl-hint">Réticule #22c55e + % autour de l’objet déclencheur</small></span></label>
            <label class="fl-chk"><input type="checkbox" data-cf="save_snapshots" ${c.save_snapshots ? "checked" : ""} ${edit ? "" : "disabled"} /><span><b>Archiver photo & MP4 (90 jours)</b><small class="fl-hint">100 % local sur ton serveur Dari</small></span></label>

            <div class="cs-slider-row">
              <div class="cs-slider-hd"><span>Sensibilité IA (seuil min.)</span><b data-st="conf-val">${conf} %</b></div>
              <input type="range" min="30" max="85" step="1" value="${conf}" data-cf="min_confidence" ${edit ? "" : "disabled"} />
              <div class="cs-slider-leg"><span>30 % très sensible</span><span>48 % équilibré</span><span>85 % strict</span></div>
            </div>

            <div class="cap" style="margin:10px 0 4px">Alimentation, Réactivité & Clip vidéo</div>
            <label class="fl-fld"><span>Profil caméra</span>
              <select data-cf="power_mode" ${edit ? "" : "disabled"}>
                <option value="always_on"${c.power_mode === "always_on" ? " selected" : ""}>Secteur / Filaire · Direct instantané (~0,2 s) + IA continue + pré-roll</option>
                <option value="battery_pir"${(c.power_mode || "battery_pir") === "battery_pir" ? " selected" : ""}>Batterie · Veille éco + réveil sur mouvement</option>
                <option value="manual"${c.power_mode === "manual" ? " selected" : ""}>Manuel uniquement</option>
              </select>
            </label>
            <div class="cs-time-row" style="margin-top:6px">
              <label class="fl-fld"><span>Pré-roll vidéo</span>
                <select data-cf="pre_roll_sec" ${edit ? "" : "disabled"}>
                  ${[5, 8, 10, 12, 15, 18].map((v) => `<option value="${v}"${(c.pre_roll_sec ?? 10) === v ? " selected" : ""}>−${v} s avant</option>`).join("")}
                </select>
              </label>
              <label class="fl-fld"><span>Post-roll vidéo</span>
                <select data-cf="post_roll_sec" ${edit ? "" : "disabled"}>
                  ${[3, 5, 7, 10].map((v) => `<option value="${v}"${(c.post_roll_sec ?? 5) === v ? " selected" : ""}>+${v} s après</option>`).join("")}
                </select>
              </label>
              <label class="fl-fld"><span>Anti-spam</span>
                <select data-cf="cooldown_sec" ${edit ? "" : "disabled"}>
                  ${[[0, "Aucun"], [15, "15 s"], [30, "30 s"], [60, "1 min"], [180, "3 min"], [300, "5 min"], [900, "15 min"]].map(([v, l]) => `<option value="${v}"${c.cooldown_sec === v ? " selected" : ""}>${l}</option>`).join("")}
                </select>
              </label>
            </div>
            ${(c.power_mode || "battery_pir") === "battery_pir" ? `<div class="cs-time-row" style="margin-top:6px">
              <label class="fl-fld"><span>Durée réveil</span>
                <select data-cf="wake_duration_sec" ${edit ? "" : "disabled"}>
                  ${[[20, "20 s"], [30, "30 s"], [45, "45 s (reco)"], [60, "1 min"], [90, "1m30"], [120, "2 min"]].map(([v, l]) => `<option value="${v}"${(c.wake_duration_sec || 45) === v ? " selected" : ""}>${l}</option>`).join("")}
                </select>
              </label>
              <label class="fl-fld" style="grid-column:span 2"><span>Capteur PIR externe HA</span>
                <select data-cf="wake_sensor_entity" ${edit ? "" : "disabled"}>
                  <option value="">Automatique (événement caméra)</option>
                  ${(ha?.sensors ?? []).filter((x) => x.domain === "binary_sensor").map((s) => `<option value="${esc(s.entity_id)}"${c.wake_sensor_entity === s.entity_id ? " selected" : ""}>${esc(s.name)}</option>`).join("")}
                </select>
              </label>
            </div>` : ""}
          </div>

          <div class="cs-tcard">
            <div class="cap" style="margin-bottom:6px">Plages horaires & Automatisations</div>
            <label class="fl-chk"><input type="checkbox" data-cf="schedule_enabled" ${c.schedule_enabled ? "checked" : ""} ${edit ? "" : "disabled"} /><span><b>Restreindre à des plages horaires</b><small class="fl-hint">Heure de Paris · gère le passage de minuit</small></span></label>
            ${edit ? `<div class="cs-presets">
              <button type="button" class="btn xs" data-sched-pre="always">24h/24</button>
              <button type="button" class="btn xs" data-sched-pre="night">Nuit 22h–07h</button>
              <button type="button" class="btn xs" data-sched-pre="work">Travail 08h30–18h30</button>
              <button type="button" class="btn xs" data-sched-pre="evening">Soirée 18h–23h</button>
            </div>` : ""}
            <div class="cs-sched-box${c.schedule_enabled ? "" : " dim"}">
              ${wins.length ? wins.map((w, wi) => `
                <div class="cs-win-row">
                  <input type="time" data-win-s="${wi}" value="${esc(w.start)}" ${edit ? "" : "disabled"} />
                  <span>→</span>
                  <input type="time" data-win-e="${wi}" value="${esc(w.end)}" ${edit ? "" : "disabled"} />
                  <div class="cs-days sm">${dayLabels.map(([d, lb]) => `<button type="button" class="cs-day${(w.days?.length ? w.days : [1,2,3,4,5,6,7]).includes(d) ? " on" : ""}" data-win-d="${wi}:${d}" ${edit ? "" : "disabled"}>${lb}</button>`).join("")}</div>
                  ${edit ? `<button type="button" class="ibtn" data-win-del="${wi}" aria-label="Supprimer">${ic("x", 13)}</button>` : ""}
                </div>`).join("") : `
                <div class="cs-time-row" style="grid-template-columns:1fr 1fr">
                  <label class="fl-fld"><span>De</span><input type="time" data-cf="schedule_start" value="${esc(c.schedule_start)}" ${edit ? "" : "disabled"} /></label>
                  <label class="fl-fld"><span>À</span><input type="time" data-cf="schedule_end" value="${esc(c.schedule_end)}" ${edit ? "" : "disabled"} /></label>
                </div>
                <div class="cs-days" style="margin-top:8px">${dayLabels.map(([d, lb]) => `<button type="button" class="cs-day${days.includes(d) ? " on" : ""}" data-sday="${d}" ${edit ? "" : "disabled"}>${lb}</button>`).join("")}</div>`}
              ${edit ? `<button type="button" class="btn xs" style="margin-top:8px" data-stact="add-win">${ic("plus", 12)} Ajouter une plage horaire</button>` : ""}
            </div>

            <label class="fl-fld" style="margin-top:10px"><span>Action Home Assistant automatique (lumière / sirène)</span>
              <select data-cf="ha_action_entity" ${edit ? "" : "disabled"}>
                <option value="">Aucune action HA</option>
                ${actEntities.map((e) => `<option value="${esc(e.entity_id)}"${c.ha_action_entity === e.entity_id ? " selected" : ""}>${esc(e.name)} (${esc(e.domain)})</option>`).join("")}
              </select>
            </label>
            <label class="fl-fld" style="margin-top:8px"><span>Webhook push externe (ntfy.sh, Discord, Telegram…)</span>
              <input type="url" data-cf="webhook_url" value="${esc(c.webhook_url)}" placeholder="https://ntfy.sh/mon-topic-prive" autocomplete="off" spellcheck="false" ${edit ? "" : "disabled"} />
            </label>
          </div>
        </div>
        ${edit ? `<div class="acts" style="margin-top:14px">
          <button type="button" class="btn pri" data-stact="save-cfg">Enregistrer les triggers</button>
          <button type="button" class="btn" data-stact="test-trig">${ic("bell", 13)} Tester ce trigger</button>
          <span class="msg" data-st="cfg-msg"></span>
        </div>` : ""}
      </div>`;
      return;
    }

    // Tab 4: Events strictly filtered to THIS camera (plays inline on the LEFT without leaving the list!)
    const fold = (x: string) => x.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
    const list = this.events.filter((it) => {
      if (this.evFilter === "all") return true;
      const hay = fold(`${it.title} ${it.detail}`);
      if (this.evFilter === "person") return hay.includes("personne");
      if (this.evFilter === "animal") return /animal|chien|chat|oiseau/.test(hay);
      if (this.evFilter === "vehicle") return /vehicule|voiture|velo|moto|camion|bus/.test(hay);
      if (this.evFilter === "photo") return !it.has_video && Boolean(it.has_image);
      return true;
    });
    const pills: Array<[typeof this.evFilter, string]> = [
      ["all", `Tous (${this.events.length})`],
      ["person", "Personne"],
      ["animal", "Animal"],
      ["vehicle", "Véhicule"],
      ["photo", "Photos"],
    ];
    panel.innerHTML = `<div class="cs-ev-filt">${pills.map(([k, lb]) =>
      `<button type="button" class="dm-pill${this.evFilter === k ? " on" : ""}" data-sevf="${k}">${esc(lb)}</button>`
    ).join("")}</div>` + (list.length
      ? `<div class="cs-ev-list">${list.map((it) => {
          const hhmm = new Date(it.ts * 1000).toLocaleString("fr-FR", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
          const imgUrl = it.has_image ? `${homeApi(S.homeId, `/notifications/${it.id}/image`)}?v=${it.ts}` : "";
          const on = this.replayItem?.id === it.id;
          const vtag = it.has_video ? `<span class="sentry-vtag">▶ Vidéo</span>` : `<span class="sentry-vtag">Photo</span>`;
          return `<button type="button" class="sentry-card${on ? " is-playing" : ""}" data-tl-ev="${it.id}">
            ${imgUrl ? `<img src="${esc(imgUrl)}" alt="" loading="lazy" />` : `<div class="sentry-ph">${ic("cam", 20)}</div>`}
            <span class="sentry-badge${it.severity === "alert" ? " alr" : ""}">${esc(it.title)}</span>${vtag}
            <div class="sentry-meta"><b>${esc(it.detail)}</b><span>${esc(hhmm)}</span></div>
          </button>`;
        }).join("")}</div>`
      : `<div class="empty-big">${ic("cam", 18)}<span>Aucun événement${this.evFilter !== "all" ? " pour ce filtre" : ` pour ${esc(this.name)}`} — cliquez sur « Photo » ou « ● −15 s » pour archiver une capture.</span></div>`);
  }

  private async saveConfig(): Promise<void> {
    if (!this.cfg) return;
    const msg = this.host.querySelector('[data-st="cfg-msg"]');
    say(msg, "Enregistrement…");
    const r = await send<CameraConfig>("PUT", homeApi(S.homeId, `/camera-config/${encodeURIComponent(this.entityId)}`), this.cfg);
    if (!r.ok || !r.data) return say(msg, r.error ?? "Échec", "err");
    this.cfg = r.data;
    this.onConfigSaved?.(r.data);
    say(msg, "Configuration enregistrée & synchronisée ✓", "ok");
    window.setTimeout(() => void this.loadFrigate(), 1500);
  }

  private async testTrigger(): Promise<void> {
    const msg = this.host.querySelector('[data-st="cfg-msg"]');
    say(msg, "Envoi du test…");
    const r = await send<{ ok: boolean; webhook_sent?: boolean }>("POST", homeApi(S.homeId, `/camera-config/${encodeURIComponent(this.entityId)}/test`), {});
    if (!r.ok) return say(msg, r.error ?? "Échec test", "err");
    void loadNotifs();
    void this.loadCamEvents();
    say(msg, r.data?.webhook_sent ? "Notif créée + Webhook envoyé ✓" : "Notification test créée dans la cloche 🔔 ✓", "ok");
  }

  private onFsChange = () => {
    this.applyClarity();
  };

  private sampleSceneLighting(v: HTMLVideoElement): void {
    if (!v.videoWidth || !v.videoHeight || v.readyState < 2) return;
    const now = Date.now();
    if (now - this.lastSampleAt < 4_000) return;
    this.lastSampleAt = now;
    try {
      if (!this.sampleCanvas) {
        this.sampleCanvas = document.createElement("canvas");
        this.sampleCanvas.width = 32;
        this.sampleCanvas.height = 18;
      }
      const ctx = this.sampleCanvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) return;
      ctx.drawImage(v, 0, 0, 32, 18);
      const data = ctx.getImageData(0, 0, 32, 18).data;
      let satSum = 0;
      let lumSum = 0;
      const n = data.length / 4;
      for (let i = 0; i < data.length; i += 4) {
        const r = data[i], g = data[i + 1], b = data[i + 2];
        satSum += Math.max(r, g, b) - Math.min(r, g, b);
        lumSum += 0.299 * r + 0.587 * g + 0.114 * b;
      }
      const avgSat = satSum / n;
      const avgLum = lumSum / n;
      // Low-saturation grayscale IR or very dark night scene
      this.isNightIr = avgSat < 10 || avgLum < 68;
    } catch { /* ignore cross-origin or decode race */ }
  }

  private resolveClarity(): AppliedClarity {
    if (this.clarity !== "auto") return this.clarity;
    const doc = document as Document & { webkitFullscreenElement?: Element };
    const inFs = Boolean(doc.fullscreenElement || doc.webkitFullscreenElement);
    if (this.isNightIr) {
      return (this.zoom >= 1.75 || inFs) ? "max" : "night";
    }
    return this.zoom >= 2.25 ? "day" : "off";
  }

  private applyClarity(): void {
    const v = this.getVideoEl();
    const imgEl = this.host.querySelector<HTMLImageElement>('[data-st="snap-img"], [data-st="mjpeg-img"]');
    if (v && this.clarity === "auto") this.sampleSceneLighting(v);
    const applied = this.resolveClarity();
    for (const el of [v, imgEl]) {
      if (!el) continue;
      el.classList.toggle("cl-day", applied === "day");
      el.classList.toggle("cl-night", applied === "night");
      el.classList.toggle("cl-max", applied === "max");
    }
    const b = this.host.querySelector<HTMLElement>('[data-st="clarity-btn"]');
    if (b) {
      if (this.clarity === "auto") {
        b.textContent = applied === "max" ? "Auto · Max" : applied === "night" ? "Auto · Nuit+" : applied === "day" ? "Auto · Net+" : "Auto · Jour";
      } else {
        b.textContent = CLARITY_LABELS[this.clarity] || CLARITY_LABELS.auto;
      }
      b.classList.toggle("on", applied !== "off");
    }
  }

  private async updateQualityBadge(): Promise<void> {
    const badge = this.host.querySelector<HTMLElement>('[data-st="qual-readout"]');
    const v = this.getVideoEl();
    if (!badge || !v) return;
    if (!v.videoWidth || !v.videoHeight) { badge.hidden = true; return; }
    if (this.clarity === "auto") this.applyClarity();
    const parts: string[] = [`${v.videoHeight}p`];
    const pc = this.getPc();
    if (pc && pc.connectionState === "connected") {
      try {
        const stats = await pc.getStats();
        let bytes = 0, fps = 0, ts = 0;
        stats.forEach((rep) => {
          if (rep.type === "inbound-rtp" && rep.kind === "video") {
            bytes = Number(rep.bytesReceived || 0);
            fps = Number(rep.framesPerSecond || 0);
            ts = Number(rep.timestamp || 0);
          }
        });
        if (fps > 0) parts.push(`${Math.round(fps)} fps`);
        if (bytes > 0 && this.prevStatsAt > 0 && ts > this.prevStatsAt && bytes >= this.prevBytes) {
          const kbps = ((bytes - this.prevBytes) * 8) / (ts - this.prevStatsAt);
          parts.push(kbps >= 1000 ? `${(kbps / 1000).toFixed(1)} Mb/s` : `${Math.round(kbps)} kb/s`);
        }
        if (ts > 0) { this.prevBytes = bytes; this.prevStatsAt = ts; }
      } catch { /* ignore stats error */ }
    }
    badge.textContent = parts.join(" · ");
    badge.hidden = false;
  }

  private renderUnderEvents(): void {
    const box = this.host.querySelector<HTMLElement>('[data-st="under-evs"]');
    if (!box) return;
    const rec = this.events.slice(0, 8);
    const tabBtn = this.host.querySelector<HTMLButtonElement>('[data-stab="events"]');
    if (tabBtn) tabBtn.textContent = this.events.length ? `Événements (${this.events.length})` : "Événements";
    if (!rec.length) {
      box.innerHTML = `<div class="cs-ue-hd"><span class="cap">Événements · ${esc(this.name)}</span><small class="cs-ue-empty">Aucune capture récente · utilisez Photo ou ● −15 s</small></div>`;
      return;
    }
    box.innerHTML = `
      <div class="cs-ue-hd">
        <span class="cap">Dernières captures · ${esc(this.name)} (${this.events.length})</span>
        ${this.events.length > 4 ? `<button type="button" class="cs-link-btn" data-stab="events">Tout voir →</button>` : ""}
      </div>
      <div class="cs-ue-strip">${rec.map((it) => {
        const hh = new Date(it.ts * 1000).toLocaleString("fr-FR", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
        const imgUrl = it.has_image ? `${homeApi(S.homeId, `/notifications/${it.id}/image`)}?v=${it.ts}` : "";
        const on = this.replayItem?.id === it.id;
        return `<button type="button" class="cs-ue-card${on ? " is-playing" : ""}" data-tl-ev="${it.id}" title="${esc(it.title)} · ${esc(it.detail)}">
          ${imgUrl ? `<img src="${esc(imgUrl)}" alt="" loading="lazy" />` : `<div class="sentry-ph">${ic("cam", 16)}</div>`}
          <span class="cs-ue-tag">${it.has_video ? "▶ " : ""}${esc(it.title)}</span>
          <small>${esc(hh)}</small>
        </button>`;
      }).join("")}</div>`;
  }

  /** Capture live HD frame directly into Dari's 90-day Event History (with local YOLOX-s green boxes!). */
  private async captureHdFrame(): Promise<void> {
    const btn = this.host.querySelector<HTMLButtonElement>('[data-st="photo-btn"]');
    if (btn) { btn.disabled = true; btn.textContent = "Enreg…"; }
    this.setLiveStatus("Archivage photo HD dans l’historique…");
    let blob: Blob | null = null;
    const v = this.getVideoEl();
    if (v && v.videoWidth > 0 && v.videoHeight > 0) {
      try {
        const c = document.createElement("canvas");
        c.width = v.videoWidth;
        c.height = v.videoHeight;
        const ctx = c.getContext("2d");
        if (ctx) {
          ctx.drawImage(v, 0, 0, c.width, c.height);
          blob = await new Promise<Blob | null>((res) => c.toBlob(res, "image/jpeg", 0.92));
        }
      } catch { blob = null; }
    }
    try {
      const resp = await fetch(homeApi(S.homeId, `/ha/camera/${encodeURIComponent(this.entityId)}/save-photo`), {
        method: "POST",
        headers: blob ? { "Content-Type": "image/jpeg" } : {},
        body: blob ?? undefined,
      });
      const data = await resp.json().catch(() => ({})) as { ok?: boolean; title?: string; error?: string; detections?: number };
      if (resp.ok && data.ok) {
        const extra = data.detections ? ` · ${data.detections} objet${data.detections > 1 ? "s" : ""} IA` : "";
        this.setLiveStatus(`${data.title || "Photo"} archivée dans l’historique${extra} ✓`);
        void loadNotifs();
        void this.loadCamEvents();
        this.onEventCreated?.();
      } else {
        this.setLiveStatus(data.error || "Impossible d’archiver la photo");
      }
    } catch {
      this.setLiveStatus("Erreur réseau lors de l’archivage photo");
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = "Photo"; }
    }
  }

  private onClick = (e: Event) => {
    const t = e.target as HTMLElement;
    const tb = t.closest<HTMLButtonElement>("[data-stab]");
    if (tb) {
      const next = tb.dataset.stab as StudioTab;
      if (next === "live" && this.replayItem) this.exitReplay();
      this.setTab(next);
      return;
    }
    const rm = t.closest<HTMLButtonElement>("[data-rmode]");
    if (rm && this.replayItem) {
      this.enterReplay(this.replayItem, rm.dataset.rmode === "image" ? "image" : "video", true);
      return;
    }
    const sq = t.closest<HTMLButtonElement>("[data-sq]");
    if (sq) {
      const next = (sq.dataset.sq as StreamQuality) || "hd";
      this.setQuality(next);
      this.onQualityChange?.(next);
      return;
    }
    const sevf = t.closest<HTMLButtonElement>("[data-sevf]");
    if (sevf) {
      this.evFilter = (sevf.dataset.sevf as typeof this.evFilter) || "all";
      this.renderPanel();
      return;
    }
    const sp = t.closest<HTMLButtonElement>("[data-spwr]");
    if (sp && this.cfg && canManage()) {
      const nextPm = sp.dataset.spwr === "always_on" ? "always_on" : "battery_pir";
      if (this.cfg.power_mode === nextPm) return;
      this.cfg.power_mode = nextPm;
      this.renderPanel();
      const msg = this.host.querySelector<HTMLElement>('[data-st="pwr-msg"]');
      if (msg) { msg.hidden = false; msg.textContent = "Application du mode…"; }
      void send<CameraConfig>("POST", homeApi(S.homeId, `/ha/camera/${encodeURIComponent(this.entityId)}/toggle-ai`), {
        enabled: this.cfg.enabled,
        power_mode: nextPm,
      }).then((r) => {
        if (r.ok && r.data) {
          this.cfg = r.data;
          this.onConfigSaved?.(r.data);
          const m = this.host.querySelector<HTMLElement>('[data-st="pwr-msg"]');
          if (m) {
            m.hidden = false;
            m.textContent = nextPm === "always_on"
              ? "Mode Secteur 24h activé (pré-roll 30 s en chauffe) ✓"
              : "Mode Batterie Éco activé (veille PIR) ✓";
            window.setTimeout(() => { m.hidden = true; }, 3200);
          }
          window.setTimeout(() => void this.loadFrigate(), 2000);
        }
      });
      return;
    }
    const qt = t.closest<HTMLButtonElement>("[data-qtog]");
    if (qt && this.cfg && canManage()) {
      const k = qt.dataset.qtog as keyof CameraConfig;
      const cur = (k === "notify_animal" || k === "notify_vehicle" || k === "show_bbox")
        ? this.cfg[k] !== false
        : Boolean(this.cfg[k]);
      (this.cfg as unknown as Record<string, unknown>)[k] = !cur;
      this.renderPanel();
      const msg = this.host.querySelector<HTMLElement>('[data-st="qtog-msg"]');
      if (msg) { msg.hidden = false; msg.textContent = "Enregistrement…"; }
      void send<CameraConfig>("PUT", homeApi(S.homeId, `/camera-config/${encodeURIComponent(this.entityId)}`), this.cfg).then((r) => {
        if (r.ok && r.data) {
          this.cfg = r.data;
          this.onConfigSaved?.(r.data);
          const m = this.host.querySelector<HTMLElement>('[data-st="qtog-msg"]');
          if (m) { m.hidden = false; m.textContent = "Synchronisé ✓"; window.setTimeout(() => { m.hidden = true; }, 1800); }
        }
      });
      return;
    }
    const zdel = t.closest<HTMLButtonElement>("[data-zdel]");
    if (zdel && this.cfg) {
      this.cfg.zones = this.cfg.zones.filter((z) => z.id !== zdel.dataset.zdel);
      this.renderZoneOverlays();
      this.renderPanel();
      return;
    }
    const tlEv = t.closest<HTMLElement>("[data-tl-ev]");
    if (tlEv) {
      const id = Number(tlEv.dataset.tlEv);
      const it = this.events.find((x) => x.id === id);
      if (it) this.enterReplay(it);
      return;
    }
    const tlH = t.closest<HTMLButtonElement>("[data-tlh]");
    if (tlH) {
      this.tlHours = Number(tlH.dataset.tlh) || 24;
      this.renderTimeline();
      return;
    }
    const pre = t.closest<HTMLButtonElement>("[data-sched-pre]");
    if (pre && this.cfg) {
      const k = pre.dataset.schedPre;
      this.cfg.schedule_windows = [];
      if (k === "always") { this.cfg.schedule_enabled = false; }
      else if (k === "night") { this.cfg.schedule_enabled = true; this.cfg.schedule_start = "22:00"; this.cfg.schedule_end = "07:00"; this.cfg.schedule_days = [1,2,3,4,5,6,7]; }
      else if (k === "work") { this.cfg.schedule_enabled = true; this.cfg.schedule_start = "08:30"; this.cfg.schedule_end = "18:30"; this.cfg.schedule_days = [1,2,3,4,5]; }
      else if (k === "evening") { this.cfg.schedule_enabled = true; this.cfg.schedule_start = "18:00"; this.cfg.schedule_end = "23:00"; this.cfg.schedule_days = [1,2,3,4,5,6,7]; }
      this.renderPanel();
      return;
    }
    const sday = t.closest<HTMLButtonElement>("[data-sday]");
    if (sday && this.cfg) {
      const d = Number(sday.dataset.sday);
      const set = new Set(this.cfg.schedule_days ?? [1,2,3,4,5,6,7]);
      if (set.has(d)) set.delete(d); else set.add(d);
      this.cfg.schedule_days = Array.from(set).sort();
      this.renderPanel();
      return;
    }
    const wind = t.closest<HTMLButtonElement>("[data-win-d]");
    if (wind && this.cfg?.schedule_windows) {
      const [wi, d] = wind.dataset.winD!.split(":").map(Number);
      const w = this.cfg.schedule_windows[wi];
      if (w) {
        const set = new Set(w.days?.length ? w.days : [1,2,3,4,5,6,7]);
        if (set.has(d)) set.delete(d); else set.add(d);
        w.days = Array.from(set).sort();
        this.renderPanel();
      }
      return;
    }
    const wdel = t.closest<HTMLButtonElement>("[data-win-del]");
    if (wdel && this.cfg?.schedule_windows) {
      this.cfg.schedule_windows.splice(Number(wdel.dataset.winDel), 1);
      this.renderPanel();
      return;
    }
    const act = t.closest<HTMLElement>("[data-stact]")?.dataset.stact;
    if (!act) return;
    if (act === "back") { this.onBack?.(); return; }
    else if (act === "blink-toggle") {
      if (this.blinkStreaming) this.stopBlinkLive(true);
      else this.startBlinkLive();
      return;
    }
    else if (act === "blink-snap") { void this.triggerBlinkSnap(); return; }
    else if (act === "blink-rec") { void this.triggerBlinkRecord(); return; }
    else if (act === "dash-clip") { void this.saveDashcamClip(); return; }
    else if (act === "exit-replay") { this.exitReplay(); return; }
    else if (act === "toggle-rbox") {
      this.showAiBoxes = !this.showAiBoxes;
      const box = this.host.querySelector<HTMLElement>('[data-st="replay-boxes"]');
      if (box) box.hidden = !this.showAiBoxes;
      const btn = t.closest<HTMLElement>('[data-stact="toggle-rbox"]');
      if (btn) btn.classList.toggle("cs-hbtn-green", this.showAiBoxes);
      return;
    }
    else if (act === "seek-trig") {
      const rv = this.host.querySelector<HTMLVideoElement>('[data-st="replay-layer"] video');
      const off = this.replayItem?.meta?.trigger_offset_sec;
      if (rv && typeof off === "number") {
        try { rv.currentTime = Math.max(0, off - 1.5); void rv.play(); } catch {}
      }
      return;
    }
    else if (act === "add-win" && this.cfg) {
      this.cfg.schedule_enabled = true;
      const cur = this.cfg.schedule_windows ?? [];
      if (!cur.length) cur.push({ start: this.cfg.schedule_start || "22:00", end: this.cfg.schedule_end || "07:00", days: [...(this.cfg.schedule_days ?? [1,2,3,4,5,6,7])] });
      cur.push({ start: "08:30", end: "18:30", days: [1,2,3,4,5] });
      this.cfg.schedule_windows = cur;
      this.renderPanel();
      return;
    }
    else if (act === "zin") { this.zoom = Math.min(4, +(this.zoom + 0.5).toFixed(2)); this.applyTransform(); }
    else if (act === "zout") { this.zoom = Math.max(1, +(this.zoom - 0.5).toFixed(2)); this.applyTransform(); }
    else if (act === "zreset") { this.zoom = 1; this.panX = 0; this.panY = 0; this.applyTransform(); }
    else if (act === "toggle-zones") { this.showZones = !this.showZones; this.renderZoneOverlays(); }
    else if (act === "clarity") {
      this.clarity = this.clarity === "auto" ? "night" : this.clarity === "night" ? "max" : this.clarity === "max" ? "off" : "auto";
      localStorage.setItem("dari_cam_clarity", this.clarity);
      this.applyClarity();
    }
    else if (act === "snap-hd") void this.captureHdFrame();
    else if (act === "cycle-qual") {
      const next: StreamQuality = this.quality === "hd" ? "sd" : this.quality === "sd" ? "eco" : "hd";
      this.setQuality(next);
      this.onQualityChange?.(next);
    }
    else if (act === "mute") {
      const v = this.getVideoEl();
      const b = this.host.querySelector<HTMLElement>('[data-st="mute-btn"]');
      if (v) { v.muted = !v.muted; if (b) b.textContent = v.muted ? "Muet" : "Son ON"; }
    } else if (act === "pause") {
      const b = this.host.querySelector<HTMLElement>('[data-st="pause-btn"]');
      const nowPaused = b?.textContent === "Pause";
      if (b) b.textContent = nowPaused ? "Direct" : "Pause";
      this.onRequestRtc(nowPaused);
    } else if (act === "fs") {
      this.toggleFullscreen();
    } else if (act === "save-cfg") void this.saveConfig();
    else if (act === "test-trig") void this.testTrigger();
    else if (act === "frigate-off") void this.setFrigateMode(false);
    else if (act === "frigate-wake") void this.wakeFrigate();
    else if (act === "frigate-eco") void this.setFrigateMode(true, 30);
    else if (act === "frigate-24h") void this.setFrigateMode(true, 0);
  };

  private onInput = (e: Event) => {
    if (!this.cfg) return;
    const t = e.target as HTMLInputElement;
    if (t.dataset.zname) {
      const z = this.cfg.zones.find((x) => x.id === t.dataset.zname);
      if (z) { z.name = t.value; this.renderZoneOverlays(); }
    } else if (t.dataset.cf === "webhook_url") {
      this.cfg.webhook_url = t.value;
    } else if (t.dataset.cf === "min_confidence") {
      this.cfg.min_confidence = Number(t.value);
      const cv = this.host.querySelector<HTMLElement>('[data-st="conf-val"]');
      if (cv) cv.textContent = `${t.value} %`;
    }
  };

  private onChange = (e: Event) => {
    if (!this.cfg) return;
    const t = e.target as HTMLInputElement | HTMLSelectElement;
    if (t.dataset.zact) {
      const z = this.cfg.zones.find((x) => x.id === t.dataset.zact);
      if (z) { z.active = (t as HTMLInputElement).checked; this.renderZoneOverlays(); }
      return;
    }
    if (t.dataset.zmode) {
      const z = this.cfg.zones.find((x) => x.id === t.dataset.zmode);
      if (z) {
        z.mode = t.value === "exclude" ? "exclude" : "include";
        this.renderZoneOverlays();
        this.renderPanel();
      }
      return;
    }
    if (t.dataset.winS !== undefined && this.cfg.schedule_windows) {
      const w = this.cfg.schedule_windows[Number(t.dataset.winS)];
      if (w) w.start = t.value;
      return;
    }
    if (t.dataset.winE !== undefined && this.cfg.schedule_windows) {
      const w = this.cfg.schedule_windows[Number(t.dataset.winE)];
      if (w) w.end = t.value;
      return;
    }
    const k = t.dataset.cf;
    if (!k) return;
    if (t.type === "checkbox") (this.cfg as unknown as Record<string, unknown>)[k] = (t as HTMLInputElement).checked;
    else if (k === "cooldown_sec" || k === "wake_duration_sec" || k === "min_confidence" || k === "pre_roll_sec" || k === "post_roll_sec") (this.cfg as unknown as Record<string, unknown>)[k] = Number(t.value);
    else (this.cfg as unknown as Record<string, unknown>)[k] = t.value;
    if (k === "power_mode" || k === "schedule_enabled") this.renderPanel();
  };

  private onWheel = (e: WheelEvent) => {
    if (this.tab !== "live") return;
    if (!e.ctrlKey && !e.metaKey && this.zoom <= 1) return;
    const vp = (e.target as HTMLElement).closest<HTMLElement>('[data-st="viewport"]');
    if (!vp) return;
    e.preventDefault();
    const delta = e.deltaY < 0 ? 0.25 : -0.25;
    this.zoom = Math.max(1, Math.min(4, +(this.zoom + delta).toFixed(2)));
    this.applyTransform();
  };

  private onPointerDown = (e: PointerEvent) => {
    const vp = (e.target as HTMLElement).closest<HTMLElement>('[data-st="viewport"]');
    if (!vp || (e.target as HTMLElement).closest(".cs-hud-bar")) return;
    const rect = vp.getBoundingClientRect();
    if (this.tab === "zones" && canManage()) {
      this.drawingZone = true;
      this.zStart = { x: (e.clientX - rect.left) / rect.width, y: (e.clientY - rect.top) / rect.height };
      this.zDraft = { x: this.zStart.x, y: this.zStart.y, w: 0, h: 0 };
      e.preventDefault();
    } else if (this.tab === "live" && this.zoom > 1) {
      this.draggingPan = true;
      this.panStart = { x: e.clientX, y: e.clientY, ox: this.panX, oy: this.panY };
      e.preventDefault();
    }
  };

  private onPointerMove = (e: PointerEvent) => {
    const vp = this.host.querySelector<HTMLElement>('[data-st="viewport"]');
    if (!vp) return;
    const rect = vp.getBoundingClientRect();
    if (this.drawingZone && this.zDraft) {
      const cx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      const cy = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
      this.zDraft = {
        x: Math.min(this.zStart.x, cx),
        y: Math.min(this.zStart.y, cy),
        w: Math.abs(cx - this.zStart.x),
        h: Math.abs(cy - this.zStart.y),
      };
      this.renderZoneOverlays();
    } else if (this.draggingPan) {
      const dxPct = ((e.clientX - this.panStart.x) / rect.width) * (100 / this.zoom);
      const dyPct = ((e.clientY - this.panStart.y) / rect.height) * (100 / this.zoom);
      this.panX = this.panStart.ox + dxPct;
      this.panY = this.panStart.oy + dyPct;
      this.applyTransform();
    }
  };

  private onPointerUp = () => {
    if (this.drawingZone && this.zDraft && this.cfg) {
      this.drawingZone = false;
      if (this.zDraft.w > 0.04 && this.zDraft.h > 0.04) {
        const idx = this.cfg.zones.length;
        this.cfg.zones.push({
          id: `z_${Date.now()}`,
          name: `Zone ${idx + 1}`,
          color: ZONE_COLORS[idx % ZONE_COLORS.length],
          x: +this.zDraft.x.toFixed(4),
          y: +this.zDraft.y.toFixed(4),
          w: +this.zDraft.w.toFixed(4),
          h: +this.zDraft.h.toFixed(4),
          active: true,
          mode: "include",
        });
        this.renderPanel();
      }
      this.zDraft = null;
      this.renderZoneOverlays();
    }
    this.draggingPan = false;
  };
}
