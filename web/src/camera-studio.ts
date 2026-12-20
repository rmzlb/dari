/* One camera: the picture first, its last day underneath (timeline, events), settings in plain words behind one button. */
import { getJSON, homeApi, send } from "./api";
import { eventCardHtml, eventMedia, markEventSeen, STATE_LABEL, type TileState } from "./cam-ui";
import { activeHa, canManage, S } from "./store";
import type { NotificationItem } from "./types";
import { dayShort, esc, hm, ic } from "./ui";
import { attachVideoTracks } from "./video-tracks";

export interface CameraZone {
  id: string;
  name: string;
  color: string;
  x: number;
  y: number;
  w: number;
  h: number;
  active: boolean;
  /** "include" watches the area (default), "exclude" ignores it. */
  mode?: "include" | "exclude";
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

export type StudioTab = "live" | "settings";
type Flag = "notify_person" | "notify_animal" | "notify_vehicle" | "notify_motion" | "notify_sound";
type SchedMode = "always" | "night" | "custom";

export interface StudioOpts {
  liveCapable: boolean;
  blinkLive: boolean;
  online: boolean;
  /** What Home Assistant reports about the power source, when it knows. */
  power: "secteur" | "batterie" | null;
  initialTab: StudioTab;
  initialEventId: number | null;
  events: () => NotificationItem[];
  getVideo: () => HTMLVideoElement | null;
  onBack: () => void;
  onResume: () => void;
  onReplayChange: (eventId: number | null) => void;
  onSeen: () => void;
  onEventsChanged: () => void;
  onConfigSaved: (cfg: CameraConfig) => void;
}

const NOTIFY: [Flag, string][] = [["notify_person", "Personnes"], ["notify_animal", "Animaux"], ["notify_vehicle", "Véhicules"], ["notify_motion", "Mouvements"], ["notify_sound", "Sons"]];
const SENSITIVITY: [number, string][] = [[35, "Sensible"], [48, "Équilibrée"], [65, "Stricte"]];
const COOLDOWNS: [number, string][] = [[0, "Aucun"], [30, "30 s"], [60, "1 min"], [300, "5 min"], [900, "15 min"]];
/** Stored with the camera, so plain hex: the values of --sol, --ok, --ink and --ink2. */
const ZONE_COLORS = ["#e8b53e", "#8cc07a", "#f3f2ee", "#b3b1aa"];
const DAY_SEC = 86_400;
/** Zone colours come from the server: only plain colour values reach a style attribute. */
const zoneColor = (c: string): string => (/^(#[0-9a-f]{3,8}|var\(--[\w-]+\)|[a-z]{3,20})$/i.test(c) ? c : "var(--ink2)");

export class CameraStudio {
  private cfg: CameraConfig | null = null;
  private saveRev = 0;
  private saveChain: Promise<boolean> = Promise.resolve(true);
  private zonesBefore: CameraZone[] | null = null;
  private state: TileState = "connecting";
  private replayItem: NotificationItem | null = null;
  private stopReplayTracks: (() => void) | null = null;
  private pendingReplayId: number | null;
  private wantSettings: boolean;
  private schedMode: SchedMode = "always";
  private zoom = 1;
  private panX = 0;
  private panY = 0;
  private draggingPan = false;
  private panStart = { x: 0, y: 0, ox: 0, oy: 0 };
  private zoneEdit = false;
  private drawingZone = false;
  private zStart = { x: 0, y: 0 };
  private zDraft: { x: number; y: number; w: number; h: number } | null = null;
  private isNightIr = false;
  private sampleCanvas: HTMLCanvasElement | null = null;
  private msgTimer: number | null = null;
  private clarityTimer: number;

  constructor(private host: HTMLElement, public readonly entityId: string, private name: string, private o: StudioOpts) {
    this.pendingReplayId = o.initialEventId;
    this.wantSettings = o.initialTab === "settings";
    host.addEventListener("click", this.onClick);
    host.addEventListener("dblclick", this.onDblClick);
    host.addEventListener("change", this.onChange);
    host.addEventListener("wheel", this.onWheel, { passive: false });
    host.addEventListener("pointerdown", this.onPointerDown);
    window.addEventListener("pointermove", this.onPointerMove);
    window.addEventListener("pointerup", this.onPointerUp);
    this.renderShell();
    this.reloadEvents();
    void this.loadConfig();
    this.clarityTimer = window.setInterval(() => { if (!document.hidden) this.applyClarity(); }, 4_000);
  }

  destroy(): void {
    this.host.removeEventListener("click", this.onClick);
    this.host.removeEventListener("dblclick", this.onDblClick);
    this.host.removeEventListener("change", this.onChange);
    this.host.removeEventListener("wheel", this.onWheel);
    this.host.removeEventListener("pointerdown", this.onPointerDown);
    window.removeEventListener("pointermove", this.onPointerMove);
    window.removeEventListener("pointerup", this.onPointerUp);
    window.clearInterval(this.clarityTimer);
    if (this.msgTimer != null) window.clearTimeout(this.msgTimer);
    this.host.querySelector<HTMLDialogElement>('[data-st="settings"]')?.close();
    this.stopReplayTracks?.();
    this.stopReplayTracks = null;
    this.host.querySelector<HTMLVideoElement>('[data-st="replay"] video')?.pause();
  }

  private el<T extends HTMLElement = HTMLElement>(k: string): T | null {
    return this.host.querySelector<T>(`[data-st="${k}"]`);
  }

  public getStageSlot(): HTMLElement | null {
    return this.el("video-slot");
  }

  public setState(state: TileState): void {
    this.state = state;
    const chip = this.el("state");
    if (chip) {
      chip.dataset.state = state;
      const lb = chip.querySelector("span");
      if (lb) lb.textContent = STATE_LABEL[state];
    }
    const resume = this.host.querySelector<HTMLElement>('[data-stact="resume"]');
    if (resume) resume.hidden = !(this.o.liveCapable && state === "standby" && !this.replayItem && !this.zoneEdit);
  }

  public reloadEvents(): void {
    const evs = this.o.events();
    if (this.pendingReplayId != null) {
      const hit = evs.find((x) => x.id === this.pendingReplayId);
      if (hit) {
        if (hit.has_video || hit.has_image) {
          this.pendingReplayId = null;
          this.enterReplay(hit, true);
          return;
        }
        const pendingClip = Date.now() / 1000 - hit.ts < 120;
        if (pendingClip && this.o.liveCapable) {
          // Stay on LiveView while Blink finishes writing the clip instead of covering live video with "Image indisponible"!
          this.pendingReplayId = null;
          this.flash("Direct prioritaire · clip en cours d’archivage…");
        } else {
          this.pendingReplayId = null;
          this.enterReplay(hit, true);
          return;
        }
      }
    }
    if (this.replayItem) {
      const cur = evs.find((x) => x.id === this.replayItem!.id);
      if (cur && ((cur.has_video && !this.replayItem.has_video) || (cur.has_image && !this.replayItem.has_image))) {
        this.enterReplay(cur, true);
        return;
      }
    }
    this.renderTimeline();
    this.renderEvents();
  }

  public openEventById(id: number): void {
    const hit = this.o.events().find((x) => x.id === id);
    if (hit) this.enterReplay(hit);
    else this.pendingReplayId = id;
  }

  public openSettings(): void {
    if (!canManage()) return;
    if (!this.cfg) { this.wantSettings = true; return; }
    this.renderSettings();
    const dlg = this.el<HTMLDialogElement>("settings");
    if (dlg && !dlg.open) dlg.showModal();
  }

  /* ── Shell ──────────────────────────────────────────────────────── */

  private renderShell(): void {
    const edit = canManage();
    this.host.innerHTML = `
      <div class="cs">
        <div class="cs-head">
          <button type="button" class="ibtn" data-stact="back" aria-label="Retour aux caméras">${ic("chevL", 16)}</button>
          <h2>${esc(this.name)}</h2>
          <span class="cam-st" data-st="state" data-state="${this.state}"><i></i><span>${STATE_LABEL[this.state]}</span></span>
          <span class="cs-msg" data-st="msg" aria-live="polite"></span>
          ${edit ? `<button type="button" class="ca-btn" data-stact="settings">Réglages</button>` : ""}
        </div>
        <div class="cs-viewport" data-st="viewport">
          <div class="cs-panzoom" data-st="panzoom">
            <div class="cs-vslot" data-st="video-slot"></div>
            <div class="cs-zlayer" data-st="zlayer" hidden></div>
          </div>
          <div class="cs-replay" data-st="replay" hidden></div>
          <button type="button" class="cs-resume" data-stact="resume" hidden>${ic("play", 14)}<span>Direct</span></button>
          <div class="cs-hud">
            <button type="button" class="cs-hbtn" data-stact="zreset" data-st="zoom" hidden>1×</button>
            ${this.o.liveCapable ? `<button type="button" class="cs-hbtn" data-stact="mute" data-st="mute" aria-pressed="false">Son</button>` : ""}
            ${edit && this.o.online ? `<button type="button" class="cs-hbtn" data-stact="photo">Photo</button>` : ""}
            ${edit && this.o.blinkLive && this.o.online ? `<button type="button" class="cs-hbtn" data-stact="clip">Clip</button>` : ""}
            <button type="button" class="cs-hbtn" data-stact="fs" aria-label="Plein écran">${ic("expand", 14)}</button>
          </div>
          <svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs>
            <filter id="dari-sharp-soft"><feConvolveMatrix order="3" kernelMatrix="0 -0.35 0 -0.35 2.4 -0.35 0 -0.35 0" preserveAlpha="true"/></filter>
          </defs></svg>
        </div>
        <div class="cs-zonebar" data-st="zonebar" hidden></div>
        <div class="cs-tl" data-st="timeline"></div>
        <div class="cs-evs" data-st="events"></div>
        <dialog class="wz cs-set" data-st="settings" aria-label="Réglages ${esc(this.name)}"></dialog>
      </div>`;
    if (!this.o.liveCapable) this.mountSnapshot();
    this.applyTransform();
  }

  private mountSnapshot(): void {
    const slot = this.getStageSlot();
    if (!slot) return;
    const url = `${homeApi(S.homeId, `/ha/camera/${encodeURIComponent(this.entityId)}`)}?t=${Date.now()}`;
    slot.innerHTML = `<img src="${esc(url)}" alt="${esc(this.name)}" data-st="snap" />`;
  }

  private flash(text: string): void {
    const m = this.el("msg");
    if (!m) return;
    m.textContent = text;
    if (this.msgTimer != null) window.clearTimeout(this.msgTimer);
    this.msgTimer = window.setTimeout(() => { m.textContent = ""; }, 3_500);
  }

  /* ── Replay ─────────────────────────────────────────────────────── */

  public enterReplay(it: NotificationItem, silent = false): void {
    if (this.zoneEdit) this.exitZoneEdit(false);
    this.replayItem = it;
    const layer = this.el("replay");
    if (!layer) return;
    const bust = Date.now();
    const img = it.has_image ? eventMedia(it, "image", bust) : "";
    const vid = it.has_video ? eventMedia(it, "video", bust) : "";
    this.stopReplayTracks?.();
    this.stopReplayTracks = null;
    layer.hidden = false;
    const pendingClip = !vid && !img && Date.now() / 1000 - it.ts < 120;
    layer.innerHTML = `${vid
      ? `<video controls autoplay muted playsinline${img ? ` poster="${esc(img)}"` : ""} src="${esc(vid)}"></video>`
      : img ? `<img src="${esc(img)}" alt="" />` : `<p class="ca-empty">${pendingClip ? "Récupération du clip en cours…" : "Image indisponible"}</p>`}
      <div class="cs-replay-bar"><span>${esc(it.title)} · ${esc(dayShort(it.ts))} · ${hm(it.ts)}</span><button type="button" class="cs-hbtn" data-stact="exit-replay">${ic("play", 11)}<span>Direct</span></button></div>`;
    const v = layer.querySelector("video");
    const off = it.meta?.trigger_offset_sec;
    if (v) {
      this.stopReplayTracks = attachVideoTracks(v, it.meta);
      if (typeof off === "number") {
        v.addEventListener("loadedmetadata", () => {
          if (Number.isFinite(v.duration) && v.duration > 3.5 && off > 2.5 && off < v.duration - 0.5) v.currentTime = off - 2;
        }, { once: true });
      }
    }
    this.setState(this.state);
    this.renderTimeline();
    this.renderEvents();
    this.el("viewport")?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    if (!it.read) void markEventSeen(it).then(() => { this.o.onSeen(); this.renderTimeline(); this.renderEvents(); });
    if (!silent) this.o.onReplayChange(it.id);
  }

  public exitReplay(silent = false): void {
    this.stopReplayTracks?.();
    this.stopReplayTracks = null;
    const had = this.replayItem !== null;
    this.replayItem = null;
    this.pendingReplayId = null;
    const layer = this.el("replay");
    if (layer) {
      const v = layer.querySelector("video");
      if (v) { v.pause(); v.removeAttribute("src"); v.load(); }
      layer.hidden = true;
      layer.innerHTML = "";
    }
    this.setState(this.state);
    this.renderTimeline();
    this.renderEvents();
    if (had && !silent) this.o.onReplayChange(null);
  }

  private renderTimeline(): void {
    const box = this.el("timeline");
    if (!box) return;
    const start = Date.now() / 1000 - DAY_SEC;
    // Events closer than 12 px on the track share one tick, which opens the first of them.
    const near = (12 / (box.clientWidth || 600)) * DAY_SEC;
    const groups: NotificationItem[][] = [];
    for (const it of this.o.events().filter((e) => e.ts >= start).sort((a, b) => a.ts - b.ts)) {
      const g = groups[groups.length - 1];
      if (g && it.ts - g[0].ts < near) g.push(it);
      else groups.push([it]);
    }
    const ticks = groups.map((g) => {
      const it = g[0], pct = Math.max(1, Math.min(99, ((it.ts - start) / DAY_SEC) * 100));
      const label = g.length > 1 ? `${g.length} événements de ${hm(it.ts)} à ${hm(g[g.length - 1].ts)}` : `${it.title} à ${hm(it.ts)}`;
      const cls = `${g.some((x) => !x.read) ? " is-new" : ""}${g.some((x) => x.id === this.replayItem?.id) ? " on" : ""}${g.length > 1 ? " multi" : ""}`;
      return `<button type="button" class="cs-tick${cls}" style="left:${pct.toFixed(2)}%" data-ev="${it.id}" aria-label="${esc(label)}"></button>`;
    }).join("");
    box.innerHTML = `<div class="cs-tl-track">${ticks}</div><div class="cs-tl-axis"><span>Il y a 24 h</span><span>Maintenant</span></div>`;
  }

  private renderEvents(): void {
    const box = this.el("events");
    if (!box) return;
    const evs = this.o.events();
    box.innerHTML = evs.length
      ? `<h3>Événements</h3><div class="ev-grid">${evs.slice(0, 60).map((it) => eventCardHtml(it, { attr: `data-ev="${it.id}"`, label: dayShort(it.ts), bust: it.ts, on: this.replayItem?.id === it.id })).join("")}</div>`
      : `<p class="ca-empty">Aucun événement pour cette caméra</p>`;
  }

  /* ── Settings ───────────────────────────────────────────────────── */

  private async loadConfig(): Promise<void> {
    const r = await getJSON<CameraConfig>(homeApi(S.homeId, `/camera-config/${encodeURIComponent(this.entityId)}`));
    if (!r) return;
    this.cfg = r;
    this.schedMode = !r.schedule_enabled ? "always" : r.schedule_start === "22:00" && r.schedule_end === "07:00" ? "night" : "custom";
    this.renderZones();
    if (this.wantSettings) {
      this.wantSettings = false;
      this.openSettings();
    }
  }

  private flag(k: Flag): boolean {
    const v = this.cfg?.[k];
    return k === "notify_animal" || k === "notify_vehicle" ? v !== false : Boolean(v);
  }

  private renderSettings(): void {
    const c = this.cfg, dlg = this.el<HTMLDialogElement>("settings");
    if (!c || !dlg) return;
    const conf = c.min_confidence ?? 48;
    const sens = SENSITIVITY.reduce((best, s) => (Math.abs(s[0] - conf) < Math.abs(best[0] - conf) ? s : best))[0];
    const zones = c.zones.filter((z) => z.active).length;
    const lights = (activeHa()?.switches_lights ?? []).filter((e) => e.domain === "light");
    const doorbell = /sonnette|doorbell/i.test(`${this.entityId} ${this.name}`);
    const wins = c.schedule_windows?.length ?? 0;
    const opt = (v: string | number, label: string, cur: string | number) => `<option value="${esc(v)}"${String(v) === String(cur) ? " selected" : ""}>${esc(label)}</option>`;
    dlg.innerHTML = `
      <div class="cs-set-hd"><b>Réglages · ${esc(this.name)}</b><button type="button" class="ibtn" data-stact="settings-close" aria-label="Fermer">${ic("x", 15)}</button></div>
      <div class="cs-set-body">
        <label class="cs-row"><span><b>Alertes</b><small>Notifications et enregistrements de cette caméra</small></span><input type="checkbox" class="sw" data-cf="enabled"${c.enabled ? " checked" : ""} /></label>
        <div class="cs-field"><span>Me prévenir pour</span><div class="ca-chips">${NOTIFY.map(([k, lb]) => `<button type="button" class="ca-chip" data-ctog="${k}" aria-pressed="${this.flag(k)}">${k === "notify_sound" && doorbell ? "Sonnette" : lb}</button>`).join("")}</div></div>
        <div class="cs-field"><span>Quand</span>
          <div class="seg" role="group" aria-label="Quand">${([["always", "Tout le temps"], ["night", "La nuit"], ["custom", "Horaires"]] as [SchedMode, string][]).map(([k, lb]) => `<button type="button" data-sched="${k}" aria-pressed="${this.schedMode === k}">${lb}</button>`).join("")}</div>
          ${this.schedMode === "custom" ? (wins
            ? `<small>${wins} plages horaires</small>`
            : `<div class="cs-times"><input type="time" data-cf="schedule_start" value="${esc(c.schedule_start)}" aria-label="Début" /><span>à</span><input type="time" data-cf="schedule_end" value="${esc(c.schedule_end)}" aria-label="Fin" /></div>`) : ""}
        </div>
        <div class="cs-field"><span>Zones</span><div class="cs-zone-sum"><small>${zones ? `${zones} zone${zones > 1 ? "s" : ""} surveillée${zones > 1 ? "s" : ""}` : "Toute l’image"}</small>${this.o.online ? `<button type="button" class="btn sm" data-stact="zones">Modifier sur l’image</button>` : ""}</div></div>
        <div class="cs-field"><span>Sensibilité</span><div class="seg" role="group" aria-label="Sensibilité">${SENSITIVITY.map(([v, lb]) => `<button type="button" data-sens="${v}" aria-pressed="${sens === v}">${lb}</button>`).join("")}</div></div>
        <details class="cs-more"><summary>Plus d’options</summary>
          <label class="cs-field"><span>Délai entre deux alertes</span><select data-cf="cooldown_sec">${COOLDOWNS.map(([v, lb]) => opt(v, lb, c.cooldown_sec)).join("")}</select></label>
          <label class="cs-row"><span><b>Garder photos et vidéos</b><small>90 jours, sur votre serveur</small></span><input type="checkbox" class="sw" data-cf="save_snapshots"${c.save_snapshots ? " checked" : ""} /></label>
          <label class="cs-row"><span><b>Encadrer ce qui est détecté</b></span><input type="checkbox" class="sw" data-cf="show_bbox"${c.show_bbox !== false ? " checked" : ""} /></label>
          ${lights.length ? `<label class="cs-field"><span>Allumer automatiquement</span><select data-cf="ha_action_entity">${opt("", "Rien", c.ha_action_entity)}${lights.map((e) => opt(e.entity_id, e.name, c.ha_action_entity)).join("")}</select></label>` : ""}
          <label class="cs-field"><span>Prévenir aussi par lien (ntfy, Discord…)</span><input type="url" data-cf="webhook_url" value="${esc(c.webhook_url)}" placeholder="https://…" autocomplete="off" spellcheck="false" /></label>
          ${this.o.power ? `<p class="cs-power">${this.o.power === "secteur" ? "Branchée sur secteur : image en continu." : "Sur batterie : l’image démarre quand vous ouvrez la caméra."}</p>` : ""}
          <button type="button" class="btn sm" data-stact="test">Envoyer une alerte test</button>
        </details>
        <span class="msg" data-st="set-msg" aria-live="polite"></span>
      </div>`;
  }

  /** A local edit not saved yet: a reply still in flight must not undo it. */
  private touch(): void {
    this.saveRev++;
  }

  /** Saves run one at a time and always send the latest settings; a reply never undoes a newer edit. */
  private saveConfig(okText = "Enregistré"): Promise<boolean> {
    const rev = ++this.saveRev;
    this.saveChain = this.saveChain.then(() => (rev === this.saveRev ? this.putConfig(rev, okText) : true));
    return this.saveChain;
  }

  private async putConfig(rev: number, okText: string): Promise<boolean> {
    if (!this.cfg) return false;
    const r = await send<CameraConfig>("PUT", homeApi(S.homeId, `/camera-config/${encodeURIComponent(this.entityId)}`), this.cfg);
    const ok = r.ok && !!r.data;
    if (r.ok && r.data && rev === this.saveRev) {
      this.cfg = r.data;
      this.o.onConfigSaved(r.data);
    }
    const text = ok ? okText : r.error ?? "Échec de l’enregistrement";
    const msg = this.el("set-msg");
    if (this.el<HTMLDialogElement>("settings")?.open && msg) { msg.textContent = text; msg.className = `msg ${ok ? "ok" : "err"}`; }
    else this.flash(text);
    return ok;
  }

  private setSchedule(mode: SchedMode): void {
    const c = this.cfg;
    if (!c) return;
    this.schedMode = mode;
    c.schedule_enabled = mode !== "always";
    if (mode === "night") {
      c.schedule_start = "22:00";
      c.schedule_end = "07:00";
      c.schedule_days = [1, 2, 3, 4, 5, 6, 7];
      c.schedule_windows = [];
    } else if (mode === "custom" && c.schedule_start === "22:00" && c.schedule_end === "07:00" && !c.schedule_windows?.length) {
      c.schedule_start = "08:30";
      c.schedule_end = "18:30";
    }
    this.renderSettings();
    void this.saveConfig();
  }

  /* ── Zones ──────────────────────────────────────────────────────── */

  private enterZoneEdit(): void {
    this.el<HTMLDialogElement>("settings")?.close();
    if (this.replayItem) this.exitReplay();
    this.zonesBefore = structuredClone(this.cfg?.zones ?? []);
    this.zoneEdit = true;
    this.zoom = 1;
    this.applyTransform();
    this.renderZones();
    this.setState(this.state);
  }

  /** Leaving without "Terminé" puts the zones back as they were. */
  private exitZoneEdit(save: boolean): void {
    if (!save && this.zonesBefore && this.cfg) this.cfg.zones = this.zonesBefore;
    this.zonesBefore = null;
    this.zoneEdit = false;
    this.zDraft = null;
    this.applyTransform();
    this.renderZones();
    this.setState(this.state);
    if (save) void this.saveConfig("Zones enregistrées");
  }

  private renderZones(): void {
    const layer = this.el("zlayer"), bar = this.el("zonebar");
    const zones = this.cfg?.zones ?? [];
    if (layer) {
      layer.hidden = !this.zoneEdit;
      const box = (z: { x: number; y: number; w: number; h: number }, cls: string, color: string, label: string) =>
        `<div class="cs-zone${cls}" style="left:${(z.x * 100).toFixed(2)}%;top:${(z.y * 100).toFixed(2)}%;width:${(z.w * 100).toFixed(2)}%;height:${(z.h * 100).toFixed(2)}%;--zc:${color}"><span>${esc(label)}</span></div>`;
      layer.innerHTML = zones.map((z) => box(z, z.mode === "exclude" ? " is-excl" : z.active ? "" : " off", z.mode === "exclude" ? "var(--ink3)" : zoneColor(z.color), z.name)).join("")
        + (this.zDraft ? box(this.zDraft, " draft", "var(--ink)", "Nouvelle zone") : "");
    }
    if (bar) {
      bar.hidden = !this.zoneEdit;
      if (this.zoneEdit) {
        bar.innerHTML = `<span class="cs-zhint">Glissez sur l’image pour tracer une zone</span>
          <span class="cs-zchips">${zones.map((z) => `<span class="cs-zchip">${esc(z.name)}<button type="button" data-zdel="${esc(z.id)}" aria-label="Supprimer ${esc(z.name)}">${ic("x", 11)}</button></span>`).join("")}</span>
          <button type="button" class="btn sm" data-stact="zones-cancel">Annuler</button>
          <button type="button" class="btn sm pri" data-stact="zones-done">Terminé</button>`;
      }
    }
    const vp = this.el("viewport");
    vp?.classList.toggle("is-draw", this.zoneEdit);
  }

  /* ── Actions ────────────────────────────────────────────────────── */

  private async capturePhoto(btn: HTMLButtonElement): Promise<void> {
    btn.disabled = true;
    let ok = false;
    if (!this.o.liveCapable) {
      const r = await send("POST", homeApi(S.homeId, `/ha/camera/${encodeURIComponent(this.entityId)}/refresh?save=1`), {});
      ok = r.ok;
      if (ok) this.mountSnapshot();
    } else {
      let blob: Blob | null = null;
      const v = this.o.getVideo();
      if (v && v.videoWidth > 0) {
        const c = document.createElement("canvas");
        c.width = v.videoWidth;
        c.height = v.videoHeight;
        c.getContext("2d")?.drawImage(v, 0, 0);
        blob = await new Promise<Blob | null>((res) => c.toBlob(res, "image/jpeg", 0.92));
      }
      const r = await fetch(homeApi(S.homeId, `/ha/camera/${encodeURIComponent(this.entityId)}/save-photo`), {
        method: "POST",
        headers: blob ? { "Content-Type": "image/jpeg" } : {},
        body: blob ?? undefined,
      }).catch(() => null);
      const data = r?.ok ? await r.json().catch(() => null) as { ok?: boolean } | null : null;
      ok = Boolean(data?.ok);
    }
    btn.disabled = false;
    this.flash(ok ? "Photo enregistrée" : "Photo impossible, réessayez");
    if (ok) this.o.onEventsChanged();
  }

  private async saveClip(btn: HTMLButtonElement): Promise<void> {
    btn.disabled = true;
    const r = await send("POST", homeApi(S.homeId, `/ha/camera/${encodeURIComponent(this.entityId)}/save-clip`), {});
    btn.disabled = false;
    this.flash(r.ok ? "Clip enregistré" : "Clip impossible, réessayez");
    if (r.ok) this.o.onEventsChanged();
  }

  private async testAlert(): Promise<void> {
    const r = await send("POST", homeApi(S.homeId, `/camera-config/${encodeURIComponent(this.entityId)}/test`), {});
    const msg = this.el("set-msg");
    if (msg) { msg.textContent = r.ok ? "Alerte test envoyée" : r.error ?? "Échec"; msg.className = `msg ${r.ok ? "ok" : "err"}`; }
    if (r.ok) this.o.onEventsChanged();
  }

  public toggleFullscreen(): void {
    const vp = this.el("viewport") as (HTMLElement & { webkitRequestFullscreen?: () => void }) | null;
    if (!vp) return;
    const doc = document as Document & { webkitFullscreenElement?: Element; webkitExitFullscreen?: () => void };
    if (doc.fullscreenElement || doc.webkitFullscreenElement) {
      if (doc.exitFullscreen) void doc.exitFullscreen().catch(() => {});
      else doc.webkitExitFullscreen?.();
      return;
    }
    const v = this.o.getVideo() as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null;
    if (vp.requestFullscreen) void vp.requestFullscreen().catch(() => {});
    else if (vp.webkitRequestFullscreen) vp.webkitRequestFullscreen();
    else v?.webkitEnterFullscreen?.();
  }

  private onClick = (e: Event) => {
    const t = e.target as HTMLElement;
    const ev = t.closest<HTMLElement>("[data-ev]");
    if (ev) {
      const it = this.o.events().find((x) => x.id === Number(ev.dataset.ev));
      if (it) this.enterReplay(it);
      return;
    }
    const tog = t.closest<HTMLButtonElement>("[data-ctog]");
    if (tog && this.cfg) {
      const k = tog.dataset.ctog as Flag;
      this.cfg[k] = !this.flag(k);
      tog.setAttribute("aria-pressed", String(this.flag(k)));
      void this.saveConfig();
      return;
    }
    const sched = t.closest<HTMLButtonElement>("[data-sched]");
    if (sched) return this.setSchedule(sched.dataset.sched as SchedMode);
    const sens = t.closest<HTMLButtonElement>("[data-sens]");
    if (sens && this.cfg) {
      this.cfg.min_confidence = Number(sens.dataset.sens);
      this.renderSettings();
      void this.saveConfig();
      return;
    }
    const zdel = t.closest<HTMLButtonElement>("[data-zdel]");
    if (zdel && this.cfg) {
      this.cfg.zones = this.cfg.zones.filter((z) => z.id !== zdel.dataset.zdel);
      this.touch();
      this.renderZones();
      return;
    }
    if (t.matches('[data-st="settings"]')) return this.el<HTMLDialogElement>("settings")?.close();
    const actBtn = t.closest<HTMLButtonElement>("[data-stact]");
    const act = actBtn?.dataset.stact;
    if (!act || !actBtn) return;
    if (act === "back") this.o.onBack();
    else if (act === "settings") this.openSettings();
    else if (act === "settings-close") this.el<HTMLDialogElement>("settings")?.close();
    else if (act === "resume") this.o.onResume();
    else if (act === "exit-replay") this.exitReplay();
    else if (act === "zones") this.enterZoneEdit();
    else if (act === "zones-done") this.exitZoneEdit(true);
    else if (act === "zones-cancel") this.exitZoneEdit(false);
    else if (act === "zreset") { this.zoom = 1; this.applyTransform(); }
    else if (act === "fs") this.toggleFullscreen();
    else if (act === "photo") void this.capturePhoto(actBtn);
    else if (act === "clip") void this.saveClip(actBtn);
    else if (act === "test") void this.testAlert();
    else if (act === "mute") {
      const v = this.o.getVideo();
      if (!v) return;
      v.muted = !v.muted;
      actBtn.setAttribute("aria-pressed", String(!v.muted));
    }
  };

  private onChange = (e: Event) => {
    const t = e.target as HTMLInputElement | HTMLSelectElement;
    const k = t.dataset.cf;
    if (!k || !this.cfg) return;
    const cfg = this.cfg as unknown as Record<string, unknown>;
    if (t instanceof HTMLInputElement && t.type === "checkbox") cfg[k] = t.checked;
    else if (k === "cooldown_sec") cfg[k] = Number(t.value);
    else cfg[k] = t.value.trim();
    void this.saveConfig();
  };

  private onDblClick = (e: Event) => {
    const t = e.target as HTMLElement;
    if (this.zoneEdit || t.closest(".cs-hud, .cs-replay-bar") || !t.closest('[data-st="viewport"]')) return;
    this.toggleFullscreen();
  };

  /* ── Zoom, pan, zone drawing ────────────────────────────────────── */

  private applyTransform(): void {
    if (this.zoom <= 1) { this.zoom = 1; this.panX = 0; this.panY = 0; }
    const maxPan = ((this.zoom - 1) / (2 * this.zoom)) * 100;
    this.panX = Math.max(-maxPan, Math.min(maxPan, this.panX));
    this.panY = Math.max(-maxPan, Math.min(maxPan, this.panY));
    const pz = this.el("panzoom");
    if (pz) pz.style.transform = `scale(${this.zoom.toFixed(2)}) translate(${this.panX.toFixed(2)}%, ${this.panY.toFixed(2)}%)`;
    const zb = this.el("zoom");
    if (zb) { zb.hidden = this.zoom <= 1; zb.textContent = `${this.zoom.toFixed(1).replace(".", ",")}×`; }
    this.el("viewport")?.classList.toggle("is-zoomed", this.zoom > 1);
    this.applyClarity();
  }

  private onWheel = (e: WheelEvent) => {
    if (this.zoneEdit || (!e.ctrlKey && !e.metaKey && this.zoom <= 1)) return;
    if (!(e.target as HTMLElement).closest('[data-st="viewport"]')) return;
    e.preventDefault();
    this.zoom = Math.max(1, Math.min(4, +(this.zoom + (e.deltaY < 0 ? 0.25 : -0.25)).toFixed(2)));
    this.applyTransform();
  };

  private onPointerDown = (e: PointerEvent) => {
    const t = e.target as HTMLElement;
    const vp = t.closest<HTMLElement>('[data-st="viewport"]');
    if (!vp || t.closest(".cs-hud, .cs-replay, .cs-resume")) return;
    const rect = vp.getBoundingClientRect();
    if (this.zoneEdit && this.cfg) {
      this.drawingZone = true;
      this.zStart = { x: (e.clientX - rect.left) / rect.width, y: (e.clientY - rect.top) / rect.height };
      this.zDraft = { x: this.zStart.x, y: this.zStart.y, w: 0, h: 0 };
      e.preventDefault();
    } else if (this.zoom > 1) {
      this.draggingPan = true;
      this.panStart = { x: e.clientX, y: e.clientY, ox: this.panX, oy: this.panY };
      e.preventDefault();
    }
  };

  private onPointerMove = (e: PointerEvent) => {
    if (!this.drawingZone && !this.draggingPan) return;
    const vp = this.el("viewport");
    if (!vp) return;
    const rect = vp.getBoundingClientRect();
    if (this.drawingZone) {
      const cx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      const cy = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
      this.zDraft = { x: Math.min(this.zStart.x, cx), y: Math.min(this.zStart.y, cy), w: Math.abs(cx - this.zStart.x), h: Math.abs(cy - this.zStart.y) };
      this.renderZones();
    } else {
      this.panX = this.panStart.ox + ((e.clientX - this.panStart.x) / rect.width) * (100 / this.zoom);
      this.panY = this.panStart.oy + ((e.clientY - this.panStart.y) / rect.height) * (100 / this.zoom);
      this.applyTransform();
    }
  };

  private onPointerUp = () => {
    if (this.drawingZone && this.cfg) {
      const d = this.zDraft;
      if (d && d.w > 0.04 && d.h > 0.04) {
        const n = this.cfg.zones.length;
        this.touch();
        this.cfg.zones.push({
          id: `z_${Date.now()}`, name: `Zone ${n + 1}`, color: ZONE_COLORS[n % ZONE_COLORS.length],
          x: +d.x.toFixed(4), y: +d.y.toFixed(4), w: +d.w.toFixed(4), h: +d.h.toFixed(4), active: true, mode: "include",
        });
      }
      this.zDraft = null;
      this.renderZones();
    }
    this.drawingZone = false;
    this.draggingPan = false;
  };

  /* ── Zoomed picture: sharpen colour scenes; infrared stays untouched, as sharpening turns its greys black ── */

  private applyClarity(): void {
    const v = this.o.getVideo();
    if (v && v.videoWidth && v.readyState >= 2) {
      try {
        this.sampleCanvas ??= Object.assign(document.createElement("canvas"), { width: 32, height: 18 });
        const ctx = this.sampleCanvas.getContext("2d", { willReadFrequently: true });
        if (ctx) {
          ctx.drawImage(v, 0, 0, 32, 18);
          const d = ctx.getImageData(0, 0, 32, 18).data;
          let sat = 0, lum = 0;
          for (let i = 0; i < d.length; i += 4) {
            sat += Math.max(d[i], d[i + 1], d[i + 2]) - Math.min(d[i], d[i + 1], d[i + 2]);
            lum += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
          }
          const n = d.length / 4;
          this.isNightIr = sat / n < 10 || lum / n < 68;
        }
      } catch { /* frame not readable */ }
    }
    const sharpen = !this.isNightIr && this.zoom >= 2.25;
    for (const m of [v, this.host.querySelector<HTMLImageElement>('[data-st="snap"]')]) {
      m?.classList.toggle("cl-day", sharpen);
    }
  }
}
