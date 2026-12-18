/* Dedicated Notifications center (#notifs): per-home AI camera events (Nest/Blink/Reolink),
   LAN security alerts, energy events, plus optional native browser/OS push alerts. */
import { getJSON, homeApi, send } from "./api";
import { camName, eventCamName } from "./cam-ui";
import {
  fetchPushStatus, getIosPermission, isIosNative, notifyIosLocal, openIosSettings, requestIosPermission, syncIosPushRegistration, triggerPushTest, type NativePerm, type PushStatus,
} from "./native-bridge";
import { activeHa, activeHome, activeNotifs, loadHa, loadNotifs, S, type Page, type Topic } from "./store";
import type { NotificationItem } from "./types";
import { esc, ic } from "./ui";
import { attachVideoTracks } from "./video-tracks";

type Cat = "all" | "doorbell" | "camera" | "network" | "energy";
const CATS: [Cat, string][] = [
  ["all", "Toutes"],
  ["doorbell", "Sonnette"],
  ["camera", "Caméras IA"],
  ["network", "Réseau"],
  ["energy", "Énergie"],
];

interface MemberNotifPrefs {
  push_enabled: boolean;
  doorbell: boolean;
  camera_person: boolean;
  camera_motion: boolean;
  camera_vehicles: boolean;
  smart_presence: boolean;
  night_start: string;
  night_end: string;
  presence_macs: string[];
  push_cooldown_sec: number;
  network: boolean;
  energy: boolean;
  muted_cameras: string[];
  quiet_enabled: boolean;
  quiet_start: string;
  quiet_end: string;
  quiet_allow_doorbell: boolean;
}

interface PresencePhone {
  mac: string;
  name: string;
  present: boolean;
  active: boolean;
  last_seen: number;
  tracked: boolean;
}

interface HomePresenceStatus {
  available: boolean;
  occupied: boolean;
  active_phones: string[];
  phones: PresencePhone[];
  night_active: boolean;
  grace_sec: number;
}

const DEFAULT_PREFS: MemberNotifPrefs = {
  push_enabled: true,
  doorbell: true,
  camera_person: true,
  camera_motion: false,
  camera_vehicles: false,
  smart_presence: true,
  night_start: "22:30",
  night_end: "07:00",
  presence_macs: [],
  push_cooldown_sec: 180,
  network: true,
  energy: true,
  muted_cameras: [],
  quiet_enabled: false,
  quiet_start: "23:00",
  quiet_end: "07:00",
  quiet_allow_doorbell: true,
};

function isDoorbellItem(n: NotificationItem): boolean {
  return n.category === "doorbell" || /sonnette/i.test(n.title);
}

function relTime(ts: number): string {
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - ts);
  const d = new Date(ts * 1000);
  const hhmm = d.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
  if (diff < 60) return `à l’instant · ${hhmm}`;
  if (diff < 3600) return `il y a ${Math.floor(diff / 60)} min · ${hhmm}`;
  if (diff < 86400) return `il y a ${Math.floor(diff / 3600)} h · ${hhmm}`;
  return `${d.toLocaleDateString("fr-FR", { day: "numeric", month: "short" })} · ${hhmm}`;
}

function catIcon(cat: string, title = ""): string {
  if (cat === "doorbell" || /sonnette/i.test(title)) return ic("bell", 15);
  if (cat === "camera") return ic("cam", 15);
  if (cat === "network") return ic("wifi", 15);
  return ic("zap", 15);
}

function catHref(n: NotificationItem): string {
  if (isDoorbellItem(n) && n.entity_id?.startsWith("camera.")) {
    const slug = encodeURIComponent(n.entity_id.replace(/^camera\./, ""));
    return n.has_video || n.has_image ? `#cameras/${slug}?event=${n.id}` : `#cameras/${slug}`;
  }
  if (n.category === "camera") return `#cameras?event=${n.id}`;
  if (n.category === "network") return "#network";
  return "#energy";
}

export class NotifsPage implements Page {
  private root!: HTMLElement;
  private cat: Cat = "all";
  private iosPerm: NativePerm | null = null;
  private pushStatus: PushStatus | null = null;
  private pushMsg = "";
  private prefs: MemberNotifPrefs = { ...DEFAULT_PREFS };
  private presence: HomePresenceStatus | null = null;
  private prefsHome = "";
  private prefsMsg = "";
  private prefsOpen = false;
  private stopLbTracks: (() => void) | null = null;

  mount(root: HTMLElement): void {
    this.root = root;
    const h = activeHome();
    root.innerHTML = `<div class="page">
      <div class="dm-hd">
        <div>
          <h1 class="dm-h1" data-b="title">Notifications · ${esc(h?.name ?? "Maison")}</h1>
          <p class="dm-lead" data-b="sub">Événements IA caméras, sécurité réseau et alertes isolés sur ${esc(h?.name ?? "cette maison")}.</p>
        </div>
        <div class="dm-hd-acts">
          <button type="button" class="btn sm" data-act="os-push" data-b="os-btn"></button>
          <button type="button" class="btn sm" data-act="push-test" data-b="test-btn" hidden>Tester une notif</button>
          <button type="button" class="btn sm" data-act="ios-settings" data-b="ios-set-btn" hidden>Réglages iOS</button>
          <button type="button" class="btn sm" data-act="read-all">Tout marquer lu</button>
          <button type="button" class="btn sm" data-act="refresh">${ic("refresh", 13)} Actualiser</button>
        </div>
      </div>
      <p class="nf-push-msg" data-b="push-msg" hidden></p>
      <details class="zone nf-prefs" data-b="prefs-wrap">
        <summary class="nf-prefs-sum">
          <span>${ic("sliders", 14)} Mes préférences d’alertes</span>
          <small data-b="prefs-summary">Personnaliser ce que je reçois</small>
        </summary>
        <div class="nf-prefs-body" data-b="prefs-body"></div>
      </details>
      <div class="dm-pills" data-b="pills">
        ${CATS.map(([k, lbl]) => `<button type="button" class="dm-pill${this.cat === k ? " on" : ""}" data-ncat="${k}">${lbl}</button>`).join("")}
      </div>
      <div class="zone nf-list" data-b="list"></div>
      <dialog class="wz nf-lb" data-b="lb" aria-label="Aperçu événement">
        <div class="nf-lb-hd"><b data-b="lb-title"></b><button type="button" class="ibtn" data-act="lb-close" aria-label="Fermer">${ic("x", 15)}</button></div>
        <div data-b="lb-media"></div>
        <small class="nf-lb-sub" data-b="lb-sub"></small>
      </dialog>
    </div>`;
    root.addEventListener("click", this.onClick);
    root.addEventListener("change", this.onChange);
    root.querySelector<HTMLDetailsElement>('[data-b="prefs-wrap"]')?.addEventListener("toggle", (ev) => {
      this.prefsOpen = (ev.currentTarget as HTMLDetailsElement).open;
    });
    void loadNotifs();
    void loadHa();
    void this.loadPrefs();
    void this.loadPresence();
    void this.refreshNativeState();
    this.render();
  }

  async onRefresh(): Promise<void> {
    await Promise.all([loadNotifs(), loadHa(), this.loadPrefs(), this.loadPresence(), this.refreshNativeState()]);
    this.render();
  }

  private async loadPresence(): Promise<void> {
    const hid = S.homeId;
    const r = await getJSON<HomePresenceStatus>(homeApi(hid, "/presence"));
    if (r && hid === S.homeId) {
      this.presence = r;
      this.renderPrefs();
    }
  }

  private async loadPrefs(): Promise<void> {
    const hid = S.homeId;
    const r = await getJSON<MemberNotifPrefs>(homeApi(hid, "/my-notif-prefs"));
    if (r && hid === S.homeId) {
      this.prefs = {
        ...DEFAULT_PREFS,
        ...r,
        muted_cameras: Array.isArray(r.muted_cameras) ? r.muted_cameras : [],
        presence_macs: Array.isArray(r.presence_macs) ? r.presence_macs : [],
      };
      this.prefsHome = hid;
      this.renderPrefs();
    }
  }

  private async savePrefs(): Promise<void> {
    this.prefsMsg = "Enregistrement…";
    this.renderPrefsStatus();
    const res = await send<MemberNotifPrefs>("PUT", homeApi(S.homeId, "/my-notif-prefs"), this.prefs);
    if (res.ok && res.data) {
      this.prefs = {
        ...DEFAULT_PREFS,
        ...res.data,
        muted_cameras: Array.isArray(res.data.muted_cameras) ? res.data.muted_cameras : [],
        presence_macs: Array.isArray(res.data.presence_macs) ? res.data.presence_macs : [],
      };
      this.prefsMsg = "Enregistré ✓";
      void this.loadPresence();
    } else {
      this.prefsMsg = res.error || "Erreur d’enregistrement";
    }
    this.renderPrefs();
  }

  private renderPrefsStatus(): void {
    const el = this.root.querySelector<HTMLElement>('[data-b="prefs-msg"]');
    if (el) {
      el.textContent = this.prefsMsg;
      el.hidden = !this.prefsMsg;
    }
  }

  private renderPrefs(): void {
    const body = this.root.querySelector<HTMLElement>('[data-b="prefs-body"]');
    const sum = this.root.querySelector<HTMLElement>('[data-b="prefs-summary"]');
    const wrap = this.root.querySelector<HTMLDetailsElement>('[data-b="prefs-wrap"]');
    if (wrap) wrap.open = this.prefsOpen;
    const p = this.prefs;
    const pr = this.presence;
    if (sum) {
      if (!p.push_enabled) sum.textContent = "Alertes Push coupées pour moi";
      else {
        const parts: string[] = [];
        if (p.smart_presence) {
          if (pr?.night_active) parts.push(`Garde nuit active (${p.night_start}–${p.night_end})`);
          else if (pr?.available && pr.occupied) parts.push("Maison occupée · jour silencieux");
          else if (pr?.available) parts.push("Maison vide · surveillance active");
          else parts.push(`Présence auto + nuit ${p.night_start}–${p.night_end}`);
        }
        if (p.camera_person && !p.camera_motion && !p.camera_vehicles) parts.push("Personne seule");
        if (p.push_cooldown_sec > 0) parts.push(`anti-rafale ${Math.round(p.push_cooldown_sec / 60)} min`);
        if (p.muted_cameras.length) parts.push(`${p.muted_cameras.length} cam. muette${p.muted_cameras.length > 1 ? "s" : ""}`);
        sum.textContent = parts.length ? parts.join(" · ") : "Toutes actives";
      }
    }
    if (!body) return;
    const cams = activeHa()?.cameras ?? [];
    const mutedSet = new Set(p.muted_cameras);
    const macSet = new Set(p.presence_macs.map((m) => m.toUpperCase()));
    const tog = (k: keyof MemberNotifPrefs, label: string, hint: string, disabled = false) =>
      `<label class="nf-tog${disabled ? " dim" : ""}">
        <span><b>${label}</b><small>${hint}</small></span>
        <input type="checkbox" data-pref="${k}"${p[k] ? " checked" : ""}${disabled ? " disabled" : ""} />
      </label>`;

    const presBadge = pr?.available
      ? (pr.night_active
        ? `<div class="nf-pres-bar is-guard"><i></i><span><b>Garde de nuit active (${esc(p.night_start)}–${esc(p.night_end)})</b><small>Push Personne actif même si un téléphone est sur le Wi-Fi · Sonnette 24h/24</small></span></div>`
        : pr.occupied
        ? `<div class="nf-pres-bar is-home"><i></i><span><b>Maison occupée (${esc(pr.active_phones.join(", "))})</b><small>Clips enregistrés en silence dans l’historique · Push en pause en journée (sauf Sonnette)</small></span></div>`
        : `<div class="nf-pres-bar is-away"><i></i><span><b>Maison vide · Surveillance active</b><small>Aucun smartphone détecté sur le Wi-Fi Freebox · Push Personne immédiat</small></span></div>`)
      : "";

    body.innerHTML = `
      ${p.smart_presence ? presBadge : ""}
      <div class="nf-pref-grid">
        ${tog("push_enabled", "Recevoir les alertes Push", "Réglage personnel — n’affecte pas les autres membres")}
        ${tog("smart_presence", "Présence auto (Wi-Fi) + Garde nuit", "Journée silencieuse si présent · Push Personne si absent ou la nuit (clips toujours archivés)", !p.push_enabled)}
        ${tog("doorbell", "Sonnette (prioritaire 24h/24)", "Alerte immédiate quand quelqu’un appuie sur la sonnette", !p.push_enabled)}
        ${tog("camera_person", "Personnes & animaux (IA)", "Détections confirmées par l’IA locale ou Google Nest", !p.push_enabled)}
        ${tog("camera_vehicles", "Véhicules (voitures, vélos)", "Désactivé = voitures filmées en historique sans faire sonner l’iPhone", !p.push_enabled)}
        ${tog("camera_motion", "Mouvements bruts", "Désactivé = ombres / mouvements sans personne archivés en silence", !p.push_enabled)}
        ${tog("network", "Réseau & Freebox", "Nouvel appareil inconnu ou coupure", !p.push_enabled)}
        ${tog("energy", "Énergie & Batteries", "Anomalies conso et batterie caméra faible", !p.push_enabled)}
      </div>
      ${p.smart_presence ? `<div class="nf-pref-sec${!p.push_enabled ? " dim" : ""}">
        <div class="nf-pref-cap">Garde de nuit & Anti-rafale</div>
        <div class="nf-quiet-row">
          <label>Nuit de <input type="time" data-pref-time="night_start" value="${esc(p.night_start)}"${!p.push_enabled ? " disabled" : ""} /></label>
          <label>à <input type="time" data-pref-time="night_end" value="${esc(p.night_end)}"${!p.push_enabled ? " disabled" : ""} /></label>
          <label>Anti-rafale
            <select data-pref-num="push_cooldown_sec"${!p.push_enabled ? " disabled" : ""}>
              ${[[0, "Aucun"], [60, "1 min"], [180, "3 min (reco)"], [300, "5 min"], [600, "10 min"]].map(([v, lbl]) =>
                `<option value="${v}"${p.push_cooldown_sec === v ? " selected" : ""}>${lbl}</option>`).join("")}
            </select>
          </label>
        </div>
        ${pr && pr.phones.length ? `
          <div class="nf-pref-cap" style="margin-top:4px">Téléphones suivis pour la présence Wi-Fi ${macSet.size === 0 ? "(auto : tous les smartphones)" : `(${macSet.size} choisi${macSet.size > 1 ? "s" : ""})`}</div>
          <div class="nf-cam-chips">
            <button type="button" class="nf-cam-chip${macSet.size === 0 ? " on" : ""}" data-pref-mac="__auto__"${!p.push_enabled ? " disabled" : ""}><i></i>Auto (${pr.phones.length})</button>
            ${pr.phones.map((ph) => {
              const sel = macSet.size > 0 && macSet.has(ph.mac.toUpperCase());
              return `<button type="button" class="nf-cam-chip${sel ? " on" : ""}" data-pref-mac="${esc(ph.mac)}" title="${esc(ph.mac)}"${!p.push_enabled ? " disabled" : ""}><i></i>${esc(ph.name)}${ph.present ? " · ici" : ""}</button>`;
            }).join("")}
          </div>` : ""}
      </div>` : ""}
      ${cams.length ? `<div class="nf-pref-sec${!p.push_enabled ? " dim" : ""}">
        <div class="nf-pref-cap">Caméras actives pour mes alertes</div>
        <div class="nf-cam-chips">
          ${cams.map((c) => {
            const on = !mutedSet.has(c.entity_id);
            return `<button type="button" class="nf-cam-chip${on ? " on" : ""}" data-pref-cam="${esc(c.entity_id)}" aria-pressed="${on}"${!p.push_enabled ? " disabled" : ""}><i></i>${esc(camName(c.name))}</button>`;
          }).join("")}
        </div>
      </div>` : ""}
      <div class="nf-pref-sec${!p.push_enabled ? " dim" : ""}">
        ${tog("quiet_enabled", "Silence total planifié (optionnel)", "Coupe tous les Push sur une plage horaire", !p.push_enabled)}
        ${p.quiet_enabled ? `<div class="nf-quiet-row">
          <label>De <input type="time" data-pref-time="quiet_start" value="${esc(p.quiet_start)}"${!p.push_enabled ? " disabled" : ""} /></label>
          <label>à <input type="time" data-pref-time="quiet_end" value="${esc(p.quiet_end)}"${!p.push_enabled ? " disabled" : ""} /></label>
          <label class="nf-quiet-ring"><input type="checkbox" data-pref="quiet_allow_doorbell"${p.quiet_allow_doorbell ? " checked" : ""}${!p.push_enabled ? " disabled" : ""} /><span>Laisser passer la sonnette</span></label>
        </div>` : ""}
      </div>
      <p class="nf-prefs-msg" data-b="prefs-msg"${this.prefsMsg ? "" : " hidden"}>${esc(this.prefsMsg)}</p>`;
  }

  private async refreshNativeState(): Promise<void> {
    if (isIosNative()) {
      this.iosPerm = await getIosPermission();
      if (this.iosPerm === "granted") await syncIosPushRegistration(false);
    }
    this.pushStatus = await fetchPushStatus();
    this.renderOsBtn();
  }

  update(t: Topic): void {
    if (t === "home" && this.prefsHome !== S.homeId) {
      void this.loadPrefs();
      void this.loadPresence();
    }
    if (t === "notifs" || t === "homes" || t === "ha" || t === "home") this.render();
  }

  unmount(): void {
    this.stopLbTracks?.();
    this.stopLbTracks = null;
    this.root.removeEventListener("click", this.onClick);
    this.root.removeEventListener("change", this.onChange);
  }

  private renderOsBtn(): void {
    const btn = this.root.querySelector<HTMLButtonElement>('[data-b="os-btn"]');
    const testBtn = this.root.querySelector<HTMLButtonElement>('[data-b="test-btn"]');
    const setBtn = this.root.querySelector<HTMLButtonElement>('[data-b="ios-set-btn"]');
    const msgEl = this.root.querySelector<HTMLElement>('[data-b="push-msg"]');
    if (msgEl) {
      msgEl.hidden = !this.pushMsg;
      msgEl.textContent = this.pushMsg;
    }
    if (!btn) return;
    if (isIosNative()) {
      btn.hidden = false;
      const perm = this.iosPerm ?? "prompt";
      if (perm === "granted") {
        const apnsLive = Boolean(this.pushStatus?.configured && (this.pushStatus?.devices_count ?? 0) > 0);
        btn.classList.add("pri");
        btn.innerHTML = `${ic("bell", 13)} ${apnsLive ? "Push iPhone APNs actif" : "Alertes iPhone actives"}`;
        if (testBtn) testBtn.hidden = false;
        if (setBtn) setBtn.hidden = false;
      } else if (perm === "denied") {
        btn.classList.remove("pri");
        btn.innerHTML = `${ic("bell", 13)} Alertes iPhone coupées`;
        if (testBtn) testBtn.hidden = true;
        if (setBtn) setBtn.hidden = false;
      } else {
        btn.classList.add("pri");
        btn.innerHTML = `${ic("bell", 13)} Activer alertes iPhone`;
        if (testBtn) testBtn.hidden = true;
        if (setBtn) setBtn.hidden = true;
      }
      return;
    }
    if (setBtn) setBtn.hidden = true;
    if (testBtn) {
      testBtn.hidden = !(this.pushStatus?.configured && (this.pushStatus?.devices_count ?? 0) > 0);
    }
    if (typeof Notification === "undefined") {
      btn.hidden = true;
      return;
    }
    btn.hidden = false;
    const enabled = localStorage.getItem("dari_browser_notifs") === "1" && Notification.permission === "granted";
    btn.classList.toggle("pri", enabled);
    btn.innerHTML = `${ic("bell", 13)} ${enabled ? "Alertes navigateur actives" : "Activer alertes navigateur"}`;
  }

  private render(): void {
    this.renderOsBtn();
    this.renderPrefs();
    const data = activeNotifs();
    const h = activeHome();
    const title = this.root.querySelector('[data-b="title"]');
    if (title && h) title.textContent = `Notifications · ${h.name}`;
    const sub = this.root.querySelector('[data-b="sub"]');
    const listEl = this.root.querySelector('[data-b="list"]');
    if (!listEl) return;

    const all = data?.items ?? [];
    const unread = data?.unread_count ?? 0;
    if (sub) {
      sub.textContent = unread > 0
        ? `${unread} non lue${unread > 1 ? "s" : ""} · flux temps réel isolé sur ${h?.name ?? "cette maison"}`
        : `Tout est à jour · événements IA caméras & réseau isolés sur ${h?.name ?? "cette maison"}`;
    }

    const items: NotificationItem[] = this.cat === "all"
      ? all
      : this.cat === "doorbell"
      ? all.filter((x) => isDoorbellItem(x))
      : all.filter((x) => x.category === this.cat);
    if (!items.length) {
      listEl.innerHTML = `<div class="empty-big">${ic("bell", 20)}<span>Aucune notification${this.cat !== "all" ? " dans cette catégorie" : ""} pour le moment</span></div>`;
      return;
    }

    const cams = activeHa()?.cameras ?? [];
    listEl.innerHTML = items.map((n) => {
      const detail = n.entity_id ? eventCamName(n, cams) : n.detail;
      const imgUrl = n.has_image ? homeApi(S.homeId, `/notifications/${n.id}/image`) : "";
      const vidUrl = n.has_video ? homeApi(S.homeId, `/notifications/${n.id}/video`) : "";
      const thumb = (imgUrl || vidUrl)
        ? `<button type="button" class="nf-thumb" data-znid="${n.id}" data-zoom="${esc(imgUrl)}" data-zvid="${esc(vidUrl)}" data-ztitle="${esc(n.title)}" data-zsub="${esc(`${detail} · ${relTime(n.ts)}`)}" aria-label="Agrandir ${esc(n.title)}">${imgUrl ? `<img src="${esc(imgUrl)}" alt="" loading="lazy" />` : catIcon(n.category, n.title)}</button>`
        : `<span class="nf-ico">${catIcon(n.category, n.title)}</span>`;
      return `
      <div class="nf-row${n.read ? "" : " unread"}${n.severity === "alert" ? " sev-alert" : ""}">
        ${thumb}
        <div class="nf-main">
          <div class="nf-top"><b>${esc(n.title)}</b><span class="nf-time">${esc(relTime(n.ts))}</span></div>
          ${detail ? `<p class="nf-det">${esc(detail)}</p>` : ""}
        </div>
        <div class="nf-acts">
          <a class="btn sm" href="${catHref(n)}">${isDoorbellItem(n) ? "Direct" : "Voir"}</a>
          ${!n.read ? `<button type="button" class="btn sm" data-read="${n.id}" aria-label="Marquer comme lu">${ic("check", 13)}</button>` : ""}
          <button type="button" class="ibtn" data-del="${n.id}" aria-label="Supprimer">${ic("x", 14)}</button>
        </div>
      </div>`;
    }).join("");
  }

  private onChange = (e: Event) => {
    const t = e.target as HTMLInputElement;
    if (t.dataset.pref) {
      const key = t.dataset.pref as keyof MemberNotifPrefs;
      if (typeof this.prefs[key] === "boolean") {
        (this.prefs as unknown as Record<string, unknown>)[key] = t.checked;
        void this.savePrefs();
      }
      return;
    }
    if (t.dataset.prefTime && /^\d{2}:\d{2}$/.test(t.value)) {
      const key = t.dataset.prefTime as "quiet_start" | "quiet_end" | "night_start" | "night_end";
      this.prefs[key] = t.value;
      void this.savePrefs();
      return;
    }
    if (t.dataset.prefNum) {
      const n = Number(t.value);
      if (Number.isFinite(n)) {
        this.prefs.push_cooldown_sec = n;
        void this.savePrefs();
      }
    }
  };

  private onClick = async (e: Event) => {
    const t = e.target as HTMLElement;
    const macChip = t.closest<HTMLButtonElement>("[data-pref-mac]");
    if (macChip && !macChip.disabled) {
      const mac = macChip.dataset.prefMac!;
      if (mac === "__auto__") {
        this.prefs.presence_macs = [];
      } else {
        const up = mac.toUpperCase();
        const cur = new Set(this.prefs.presence_macs.map((m) => m.toUpperCase()));
        if (cur.has(up)) cur.delete(up);
        else cur.add(up);
        this.prefs.presence_macs = Array.from(cur);
      }
      void this.savePrefs();
      return;
    }
    const camChip = t.closest<HTMLButtonElement>("[data-pref-cam]");
    if (camChip && !camChip.disabled) {
      const eid = camChip.dataset.prefCam!;
      const cur = new Set(this.prefs.muted_cameras);
      if (cur.has(eid)) cur.delete(eid);
      else cur.add(eid);
      this.prefs.muted_cameras = Array.from(cur);
      void this.savePrefs();
      return;
    }
    const zoom = t.closest<HTMLButtonElement>("[data-zoom]");
    if (zoom) {
      const dlg = this.root.querySelector<HTMLDialogElement>('[data-b="lb"]');
      const media = this.root.querySelector<HTMLElement>('[data-b="lb-media"]');
      const ttl = this.root.querySelector<HTMLElement>('[data-b="lb-title"]');
      const sub = this.root.querySelector<HTMLElement>('[data-b="lb-sub"]');
      if (dlg && media) {
        this.stopLbTracks?.();
        this.stopLbTracks = null;
        const vurl = zoom.dataset.zvid || "";
        const iurl = zoom.dataset.zoom || "";
        const nid = Number(zoom.dataset.znid || "0");
        const item = activeNotifs()?.items?.find((x) => x.id === nid);
        media.innerHTML = vurl
          ? `<video class="nf-lb-vid" controls autoplay muted playsinline loop${iurl ? ` poster="${esc(iurl)}"` : ""} src="${esc(vurl)}"></video>`
          : `<img class="nf-lb-img" src="${esc(iurl)}" alt="" />`;
        const v = media.querySelector("video");
        if (v && item?.meta) this.stopLbTracks = attachVideoTracks(v, item.meta);
        if (ttl) ttl.textContent = zoom.dataset.ztitle ?? "";
        if (sub) sub.textContent = zoom.dataset.zsub ?? "";
        dlg.showModal();
      }
      return;
    }
    if (t.closest('[data-act="lb-close"]') || t.matches('[data-b="lb"]')) {
      this.stopLbTracks?.();
      this.stopLbTracks = null;
      this.root.querySelector<HTMLVideoElement>('[data-b="lb-media"] video')?.pause();
      this.root.querySelector<HTMLDialogElement>('[data-b="lb"]')?.close();
      return;
    }
    const pill = t.closest<HTMLButtonElement>("[data-ncat]");
    if (pill) {
      this.cat = pill.dataset.ncat as Cat;
      this.root.querySelectorAll<HTMLButtonElement>("[data-ncat]").forEach((b) => b.classList.toggle("on", b.dataset.ncat === this.cat));
      this.render();
      return;
    }
    const readBtn = t.closest<HTMLButtonElement>("[data-read]");
    if (readBtn) {
      await send("POST", homeApi(S.homeId, "/notifications/read"), { id: Number(readBtn.dataset.read) });
      void loadNotifs();
      return;
    }
    const delBtn = t.closest<HTMLButtonElement>("[data-del]");
    if (delBtn) {
      await send("DELETE", homeApi(S.homeId, `/notifications/${Number(delBtn.dataset.del)}`));
      void loadNotifs();
      return;
    }
    const act = t.closest<HTMLButtonElement>("[data-act]")?.dataset.act;
    if (act === "refresh") {
      void loadNotifs();
    } else if (act === "read-all") {
      await send("POST", homeApi(S.homeId, "/notifications/read"), {});
      void loadNotifs();
    } else if (act === "ios-settings") {
      openIosSettings();
    } else if (act === "push-test") {
      this.pushMsg = "Envoi d’une notification de test…";
      this.renderOsBtn();
      const res = await triggerPushTest(S.homeId);
      if (res?.ok) {
        this.pushMsg = `Push APNs envoyé sur ${res.sent ?? 1} appareil${(res.sent ?? 1) > 1 ? "s" : ""} ✓`;
      } else if (isIosNative()) {
        notifyIosLocal({
          title: "Test Dari · Alertes iPhone",
          subtitle: activeHome()?.name ?? "Maison",
          body: res?.configured
            ? (res.detail || "Bannière locale OK — vérifiez la connexion APNs.")
            : "Bannière iPhone OK · ajoutez votre clé APNs (.p8) sur le serveur pour les alertes app fermée.",
          url: "#notifs",
          homeId: S.homeId,
        });
        this.pushMsg = res?.configured
          ? (res.detail || "Bannière locale affichée (token APNs en attente).")
          : "Bannière iPhone affichée ✓ — ajoutez votre clé .p8 sur le serveur pour le push écran verrouillé.";
      } else {
        this.pushMsg = res?.detail || "Échec d’envoi du test push.";
      }
      this.renderOsBtn();
    } else if (act === "os-push") {
      if (isIosNative()) {
        if (this.iosPerm === "denied") {
          openIosSettings();
          return;
        }
        this.iosPerm = await requestIosPermission();
        if (this.iosPerm === "granted") {
          await syncIosPushRegistration(true);
          this.pushStatus = await fetchPushStatus();
          notifyIosLocal({
            title: "Alertes Dari activées",
            subtitle: activeHome()?.name ?? "Maison",
            body: "Vous recevrez les détections caméras et alertes réseau sur cet iPhone.",
            url: "#cameras",
            homeId: S.homeId,
          });
          this.pushMsg = "Alertes iPhone activées ✓";
        } else {
          this.pushMsg = "Autorisation refusée — réactivez dans Réglages iOS.";
        }
        this.renderOsBtn();
        return;
      }
      if (typeof Notification !== "undefined") {
        const enabled = localStorage.getItem("dari_browser_notifs") === "1" && Notification.permission === "granted";
        if (enabled) {
          localStorage.setItem("dari_browser_notifs", "0");
        } else {
          const perm = await Notification.requestPermission();
          if (perm === "granted") {
            localStorage.setItem("dari_browser_notifs", "1");
            new Notification("Dari · Alertes activées", { body: `Vous recevrez les alertes IA en direct pour ${activeHome()?.name ?? "votre maison"}.` });
          }
        }
        this.renderOsBtn();
      }
    }
  };
}
