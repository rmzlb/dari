/* Settings: tabs routed as #settings/<tab>. Bulle-only tabs (telemetry, LAN) appear for its owners and admins. */
import QRCode from "qrcode";
import { getJSON, homeApi, send } from "./api";
import { camName } from "./cam-ui";
import { isIosNative, logoutIosSession, openIosNativeAppSettings } from "./native-bridge";
import { activeHa, activeHome, canManage, canManagePrimary, emit, isPrimary, loadAccess, loadHomes, loadMembers, S, type Page, type Topic } from "./store";
import { HomeSettings } from "./settings-home";
import type { AccessEmailsResponse, AppSettings, HomeMember, ImportSummaryCsv, ImportSummaryLinky, TelemetrySnapshot } from "./types";
import { esc, ic, nf, say, val } from "./ui";

type Tab = "maison" | "acces" | "tarifs" | "historique" | "sources" | "appareils";
const TABS: [Tab, string, boolean][] = [
  ["maison", "Maison", false], ["acces", "Accès", false], ["tarifs", "Tarifs et alertes", true],
  ["historique", "Historique", true], ["sources", "Sources", true], ["appareils", "Appareils", true],
];

const field = (label: string, input: string, wide = false) => `<label${wide ? ' class="wide"' : ""}>${label}${input}</label>`;
const num = (k: string, v: number, attrs = "") => `<input data-f="${k}" type="number" value="${v}" ${attrs} />`;
const sel = (k: string, v: string, opts: [string, string][]) => `<select data-f="${k}">${opts.map(([o, l]) => `<option value="${o}"${o === v ? " selected" : ""}>${l}</option>`).join("")}</select>`;

interface DetectionStatus {
  online: boolean;
  model_name?: string;
  inference_ms?: number | null;
  cameras: { frigate_name: string; entity_id: string; enabled: boolean; camera_fps: number; connection_quality: string }[];
}

export class SettingsPage implements Page {
  private root!: HTMLElement;
  private tab: Tab = "maison";
  private home: HomeSettings | null = null;
  private lastInvite: { email: string; role: string; homeName: string; url: string; shareText: string } | null = null;
  private devSearch = "";
  private devActive = true;

  mount(root: HTMLElement): void {
    this.root = root;
    root.innerHTML = `<section class="set"><h1 class="sr">Réglages</h1><nav class="tabs" data-b="tabs" aria-label="Réglages"></nav><div class="set-body" data-b="body"></div></section>`;
    root.addEventListener("click", this.onClick);
    root.addEventListener("change", this.onChange);
    root.addEventListener("input", this.onInput);
    root.querySelector('[data-b="tabs"]')?.addEventListener("scroll", this.hintTabs, { passive: true });
    root.addEventListener("dragover", this.onDrag);
    root.addEventListener("dragleave", this.onDrag);
    root.addEventListener("drop", this.onDrag);
    window.addEventListener("hashchange", this.onHash);
    loadMembers();
    loadAccess();
    this.onHash();
  }

  update(t: Topic): void {
    if (t === "homes" || t === "home") { this.lastInvite = null; return this.renderTab(); }
    if (t === "ha" && this.tab === "maison") this.home?.refreshHa();
    if (t === "members" && this.tab === "acces") this.renderTab();
    if (t === "access" && this.tab === "acces") this.renderTab();
  }

  unmount(): void {
    this.home?.destroy();
    this.home = null;
    window.removeEventListener("hashchange", this.onHash);
    this.root.removeEventListener("click", this.onClick);
    this.root.removeEventListener("change", this.onChange);
    this.root.removeEventListener("input", this.onInput);
    this.root.removeEventListener("dragover", this.onDrag);
    this.root.removeEventListener("dragleave", this.onDrag);
    this.root.removeEventListener("drop", this.onDrag);
  }

  private allowed(): Tab[] {
    const bulle = isPrimary() && canManagePrimary();
    return TABS.filter(([, , primaryOnly]) => !primaryOnly || bulle).map(([t]) => t);
  }

  private onHash = () => {
    const want = location.hash.split("/")[1] as Tab | undefined;
    const ok = this.allowed();
    this.tab = want && ok.includes(want) ? want : "maison";
    this.renderTab();
  };

  private set(k: string, html: string): void {
    const el = this.root.querySelector(`[data-b="${k}"]`);
    if (el) el.innerHTML = html;
  }

  /** On a narrow screen the tab row scrolls: its right edge fades while tabs hide past it. */
  private hintTabs = () => {
    const nav = this.root.querySelector<HTMLElement>('[data-b="tabs"]');
    if (nav) nav.classList.toggle("more", nav.scrollLeft + nav.clientWidth < nav.scrollWidth - 2);
  };

  private renderTab(): void {
    const ok = this.allowed();
    if (!ok.includes(this.tab)) this.tab = "maison";
    this.set("tabs", TABS.filter(([t]) => ok.includes(t)).map(([t, l]) => `<a href="#settings/${t}" aria-current="${t === this.tab ? "page" : "false"}">${l}</a>`).join(""));
    this.hintTabs();
    this.home?.destroy();
    this.home = null;
    const body = this.root.querySelector<HTMLElement>('[data-b="body"]')!;
    if (this.tab === "maison") {
      this.home = new HomeSettings(body);
      return;
    }
    const snap = S.snap;
    if (this.tab === "acces") {
      body.innerHTML = this.access();
      this.renderPairQr();
    }
    else if (!snap) body.innerHTML = `<span class="empty">Connexion…</span>`;
    else if (this.tab === "tarifs") body.innerHTML = this.tariffs(snap);
    else if (this.tab === "historique") body.innerHTML = this.imports(snap);
    else if (this.tab === "sources") {
      body.innerHTML = this.sources(snap);
      void this.loadDetection();
    }
    else {
      body.innerHTML = `<div class="zone"><div class="dt-h"><span class="cap">Appareils du réseau</span>
        <span class="tools"><input type="search" data-f="dev-q" value="${esc(this.devSearch)}" placeholder="Nom, IP, MAC…" aria-label="Rechercher" /><button type="button" class="btn sm" data-act="dev-active" aria-pressed="${this.devActive}">En ligne</button></span></div>
        <div class="rows" data-b="devs"></div></div>`;
      this.renderDevices(snap);
    }
  }

  private pairLink(): { origin: string; deepLink: string; homeName: string } {
    const origin = location.origin.replace(/\/+$/, "");
    const homeName = activeHome()?.name?.trim() || "Dari";
    const deepLink = `dari://connect?url=${encodeURIComponent(origin)}&name=${encodeURIComponent(homeName)}`;
    return { origin, deepLink, homeName };
  }

  private renderPairQr(): void {
    const box = this.root.querySelector<HTMLElement>('[data-b="pair-qr"]');
    if (!box) return;
    const { deepLink } = this.pairLink();
    void QRCode.toString(deepLink, {
      type: "svg",
      margin: 1,
      width: 152,
      color: { dark: "#111213", light: "#ffffff" },
    })
      .then((svg) => { box.innerHTML = svg; })
      .catch(() => { box.textContent = deepLink; });
  }

  /* ── Accès ─────────────────────────────────────────────────────── */
  private access(): string {
    const h = activeHome(), edit = canManage(), me = (S.access?.current_user || S.userEmail || "").toLowerCase();
    const members: HomeMember[] = S.members;
    const cf = S.access, memberEmails = new Set(members.map((m) => m.email.toLowerCase()));
    const pair = this.pairLink();
    return `<div class="set-grid one">
      ${isIosNative() ? `<div class="zone">
        <div class="dt-h"><span class="cap">${ic("sliders", 14)} Application iOS</span><span class="tag">${esc(location.host)}</span></div>
        <div class="ios-quick">
          <button type="button" class="btn sm pri" data-act="ios-native-settings">Serveurs · Face ID · Notifications</button>
          <button type="button" class="btn sm" data-act="session-logout">Se déconnecter</button>
        </div>
      </div>` : ""}
      <div class="zone">
        <div class="dt-h"><span class="cap">${ic("qr", 14)} App iPhone · Connexion rapide</span><span class="tag">${esc(pair.homeName)}</span></div>
        <div class="pair-box">
          <div class="pair-qr" data-b="pair-qr" aria-label="QR code de connexion Dari iOS"></div>
          <div class="pair-info">
            <p class="pair-lead">Scannez ce QR code depuis l’app <b>Dari</b> sur iPhone (ou directement avec l’appareil photo iOS) pour rejoindre ce serveur sans rien saisir.</p>
            <code class="inv-url">${esc(pair.origin)}</code>
            <div class="inv-card-acts">
              <button type="button" class="btn sm pri" data-act="copy-server-url">Copier l’adresse</button>
              ${!isIosNative() ? `<a class="btn sm" href="${esc(pair.deepLink)}">Ouvrir dans Dari ↗</a>` : ""}
            </div>
            <p class="pair-tip">Avec Cloudflare Access : saisissez les <b>6 chiffres</b> reçus par email directement dans l’app (ne cliquez pas sur le lien dans le mail).</p>
          </div>
        </div>
      </div>
      <div class="zone">
        <div class="dt-h"><span class="cap">${ic("users", 14)} Membres · ${esc(h?.name ?? "")}</span><span class="cap">${members.length}</span></div>
        ${edit ? `<div class="addr"><input data-f="email" type="email" placeholder="prenom@domaine.fr" autocomplete="off" aria-label="Email à inviter" />
          ${sel("role", "member", [["member", "Membre"], ["admin", "Admin"], ["owner", "Owner"]])}
          <button type="button" class="btn pri" data-act="add-member">Inviter</button></div>` : ""}
        <div class="rows">${members.map((m) => this.memberRow(m, edit && m.email.toLowerCase() !== me, m.email.toLowerCase() === me)).join("") || `<span class="empty">Chargement…</span>`}</div>
        <span class="msg" data-b="acc-msg">${S.accessError && canManagePrimary() ? esc(S.accessError) : ""}</span>
        ${this.lastInvite ? `<div class="inv-card">
          <div class="inv-card-top"><b>Lien d'invitation prêt · ${esc(this.lastInvite.email)}</b><span class="tag">${esc(this.lastInvite.homeName)} · ${esc(this.lastInvite.role)}</span></div>
          <code class="inv-url">${esc(this.lastInvite.url)}</code>
          <div class="inv-card-acts">
            <button type="button" class="btn sm pri" data-act="copy-inv-url">Copier le lien</button>
            <button type="button" class="btn sm" data-act="copy-inv-msg">Copier le message d'invitation</button>
            <a class="btn sm" href="https://wa.me/?text=${encodeURIComponent(this.lastInvite.shareText)}" target="_blank" rel="noopener">WhatsApp ↗</a>
          </div>
        </div>` : ""}
      </div>
      ${canManagePrimary() && cf ? `<details class="zone"><summary><span class="cap">${ic("lock", 14)} Cloudflare Access · ${cf.emails.length} email${cf.emails.length > 1 ? "s" : ""}</span>${ic("chevD", 15)}</summary>
        <div class="rows">${cf.emails.map((e) => `<div class="row"><span class="nm">${esc(e)}${memberEmails.has(e.toLowerCase()) ? "" : "<small>hors de cette maison</small>"}</span>
          ${e.toLowerCase() !== me ? `<button type="button" class="ibtn" data-del-cf="${esc(e)}" aria-label="Révoquer ${esc(e)}">${ic("x", 14)}</button>` : ""}</div>`).join("")}</div></details>` : ""}
    </div>`;
  }

  /** Owners and admins edit the email and role in place; your own row stays read-only. */
  private memberRow(m: HomeMember, editable: boolean, isMe: boolean): string {
    const av = `<span class="av">${esc(m.email.slice(0, 1).toUpperCase())}</span>`;
    if (!editable) return `<div class="row mem">${av}<span class="nm">${esc(m.email)}${isMe ? "<small>vous</small>" : ""}</span><span class="tag">${esc(m.role)}</span>${isMe ? `<button type="button" class="btn sm" data-act="session-logout">Déconnexion</button>` : ""}</div>`;
    const roles = [["member", "Membre"], ["admin", "Admin"], ["owner", "Owner"]].map(([v, l]) => `<option value="${v}" ${m.role === v ? "selected" : ""}>${l}</option>`).join("");
    return `<div class="row mem" data-mem="${esc(m.email)}">${av}
      <input class="mem-em" data-mem-email type="email" value="${esc(m.email)}" autocomplete="off" spellcheck="false" aria-label="Email de ${esc(m.email)}" />
      <select data-mem-role aria-label="Rôle de ${esc(m.email)}">${roles}</select>
      <button type="button" class="btn sm" data-inv-member="${esc(m.email)}|${esc(m.role)}" title="Copier un lien d'invitation">Lien</button><button type="button" class="ibtn" data-del-member="${esc(m.email)}" aria-label="Retirer ${esc(m.email)}">${ic("x", 14)}</button></div>`;
  }

  private async saveMember(row: HTMLElement, field: HTMLInputElement | HTMLSelectElement): Promise<void> {
    const h = activeHome(), old = row.dataset.mem!, isEmail = field.matches("[data-mem-email]");
    const value = field.value.trim().toLowerCase(), msg = () => this.root.querySelector('[data-b="acc-msg"]');
    if (!h || (isEmail && value === old.toLowerCase())) return;
    if (isEmail && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value)) {
      field.value = old;
      return say(msg(), "Email invalide", "err");
    }
    field.disabled = true;
    const r = await send<HomeMember[]>("PUT", homeApi(h.id, `/members/${encodeURIComponent(old)}`), isEmail ? { new_email: value } : { role: value });
    field.disabled = false;
    if (!r.ok || !Array.isArray(r.data)) {
      if (isEmail) field.value = old;
      return say(msg(), r.error ?? "Échec", "err");
    }
    S.members = r.data;
    if (isEmail && canManagePrimary()) await loadAccess();
    emit("members");
    say(msg(), "Membre mis à jour", "ok");
  }

  /* ── Tarifs et alertes ─────────────────────────────────────────── */
  private tariffs(snap: TelemetrySnapshot): string {
    const st = snap.settings, cre = snap.cre_tariffs;
    return `<div class="set-grid">
      <div class="zone"><div class="dt-h"><span class="cap">Tarif</span>${cre ? `<span class="cap">${esc(cre.source)} · ${esc(cre.effective_date)}</span>` : ""}</div>
        <div class="form">
          ${field("Grille", sel("prov", st.tariff_provider ?? "trv_greenalp", [["trv_greenalp", "TRV · GEG / GreenAlp"], ["trv_edf", "TRV · EDF"], ["custom", "Personnalisé"]]))}
          ${field("Option", sel("mode", st.tariff_mode, [["hphc", "Heures pleines / creuses"], ["base", "Base"]]))}
          ${field("Puissance", sel("kva", String(st.power_kva ?? 6), [3, 6, 9, 12, 15, 18, 24, 30, 36].map((k) => [String(k), `${k} kVA`])))}
          ${field("Synchro CRE auto", `<input data-f="autosync" type="checkbox" ${st.auto_sync_tariff !== false ? "checked" : ""} />`)}
          ${field("Prix HP / base €/kWh", num("php", st.price_hp_eur, 'step="0.0001" min="0"'))}
          ${field("Prix HC €/kWh", num("phc", st.price_hc_eur, 'step="0.0001" min="0"'))}
          ${field("Début HC", num("hcs", st.hc_start_hour, 'min="0" max="23"'))}
          ${field("Fin HC", num("hce", st.hc_end_hour, 'min="0" max="23"'))}
        </div></div>
      <div class="zone"><div class="dt-h"><span class="cap">Alertes</span><span class="cap">${snap.habit.hours_collected} h appris</span></div>
        <div class="form">
          ${field("Sensibilité énergie", sel("sens", st.alert_sensitivity, [["calm", "Calme · +2 kW 20 min"], ["balanced", "Équilibrée · +1,2 kW 15 min"], ["sensitive", "Sensible · +0,8 kW 10 min"]]), true)}
          ${field("Apprentissage min. (h)", num("minh", st.min_baseline_hours, 'min="6" max="168"'))}
          ${field("Nouvel appareil", `<input data-f="mac" type="checkbox" ${st.alert_new_mac ? "checked" : ""} />`)}
          ${field("CPU Freebox max (°C)", num("cpu", st.alert_freebox_cpu_c, 'min="55" max="95"'))}
          ${field("Upload soutenu (Mb/s)", num("up", st.alert_upload_mbps, 'min="5" max="900"'))}
          ${field("Tension min (V)", num("vmin", st.alert_voltage_min, 'min="180" max="230"'))}
          ${field("Tension max (V)", num("vmax", st.alert_voltage_max, 'min="230" max="270"'))}
        </div></div>
      <div class="acts wide"><button type="button" class="btn pri" data-act="save-settings">Enregistrer</button><button type="button" class="btn" data-act="sync-cre">${ic("refresh", 14)} Synchroniser CRE</button><button type="button" class="btn" data-act="ack-all">Acquitter les alertes</button><span class="msg" data-b="set-msg"></span></div>
    </div>`;
  }

  private async saveSettings(): Promise<void> {
    const snap = S.snap, msg = this.root.querySelector('[data-b="set-msg"]');
    if (!snap) return;
    const n = (k: string) => Number(val(this.root, `[data-f="${k}"]`));
    const chk = (k: string) => this.root.querySelector<HTMLInputElement>(`[data-f="${k}"]`)?.checked ?? false;
    const nums = { price_hp_eur: n("php"), price_hc_eur: n("phc"), hc_start_hour: n("hcs"), hc_end_hour: n("hce"), min_baseline_hours: n("minh"), alert_freebox_cpu_c: n("cpu"), alert_upload_mbps: n("up"), alert_voltage_min: n("vmin"), alert_voltage_max: n("vmax"), power_kva: n("kva") };
    if (Object.values(nums).some((v) => !Number.isFinite(v))) return say(msg, "Valeur numérique invalide", "err");
    const payload: AppSettings = { ...snap.settings, ...nums, tariff_mode: val(this.root, '[data-f="mode"]'), tariff_provider: val(this.root, '[data-f="prov"]'), auto_sync_tariff: chk("autosync"), alert_sensitivity: val(this.root, '[data-f="sens"]'), alert_new_mac: chk("mac") };
    const r = await send("PUT", "/api/settings", payload);
    if (!r.ok) return say(msg, r.error ?? "Échec", "err");
    snap.settings = payload;
    say(msg, "Enregistré", "ok");
  }

  /* ── Historique (imports) ──────────────────────────────────────── */
  private imports(snap: TelemetrySnapshot): string {
    const csv: ImportSummaryCsv | null | undefined = snap.sources.enphase_csv_last_import, lk: ImportSummaryLinky | null | undefined = snap.sources.linky_last_import;
    return `<div class="set-grid">
      <div class="zone"><div class="dt-h"><span class="cap">${ic("upload", 14)} CSV Enphase Enlighten</span><a class="cap" href="https://enlighten.enphaseenergy.com/" target="_blank" rel="noopener">Enlighten ${ic("ext", 12)}</a></div>
        ${csv ? `<p class="s">Dernier : ${esc(csv.filename)} · ${csv.hours_inserted} h · ${esc(csv.date_from)} → ${esc(csv.date_to)}</p>` : ""}
        <label class="drop" data-b="drop"><input type="file" accept=".csv,text/csv" data-f="csv" hidden /><span>${ic("upload", 18)} Déposer ou choisir un CSV (15 min à 1 h, 10 Mo max)</span></label>
        <span class="msg" data-b="csv-msg"></span></div>
      <div class="zone"><div class="dt-h"><span class="cap">${ic("zap", 14)} Linky · MyElectricalData</span>${lk ? `<span class="cap">${lk.hours_total_in_db} h en base</span>` : ""}</div>
        ${lk ? `<p class="s">Dernier : ${lk.hours_inserted} h · ${esc(lk.date_from)} → ${esc(lk.date_to)} · PRM ${esc(lk.prm_masked)}</p>` : ""}
        <div class="form">
          ${field("PRM (14 chiffres)", `<input data-f="prm" inputmode="numeric" autocomplete="off" />`)}
          ${field("Jeton", `<input data-f="mtok" type="password" autocomplete="off" />`)}
          ${field("Profondeur", sel("days", "90", [["30", "30 jours"], ["90", "90 jours"], ["180", "180 jours"], ["365", "1 an"]]))}
          <div class="acts"><button type="button" class="btn pri" data-act="linky">Importer</button><span class="msg" data-b="linky-msg"></span></div>
        </div></div>
    </div>`;
  }

  private async uploadCsv(file: File): Promise<void> {
    const msg = this.root.querySelector('[data-b="csv-msg"]');
    if (file.size > 10 * 1024 * 1024) return say(msg, "Fichier trop gros (10 Mo max)", "err");
    say(msg, `Import de ${file.name}…`);
    const r = await send<ImportSummaryCsv>("POST", "/api/import/enphase-csv", { filename: file.name, csv: await file.text() });
    if (!r.ok || !r.data) return say(msg, r.error ?? "Import refusé", "err");
    say(msg, `${r.data.hours_inserted} h ajoutées · ${nf(r.data.total_cons_kwh, 1)} kWh conso · ${nf(r.data.total_prod_kwh, 1)} kWh solaire`, "ok");
  }

  private async importLinky(btn: HTMLButtonElement): Promise<void> {
    const msg = this.root.querySelector('[data-b="linky-msg"]'), prm = val(this.root, '[data-f="prm"]'), token = val(this.root, '[data-f="mtok"]');
    if (!/^\d{14}$/.test(prm) || !token) return say(msg, "PRM à 14 chiffres et jeton requis", "err");
    btn.disabled = true;
    say(msg, "Import Enedis…");
    const r = await send<ImportSummaryLinky>("POST", "/api/import/myelectricaldata", { prm, token, days: Number(val(this.root, '[data-f="days"]')) });
    btn.disabled = false;
    if (!r.ok || !r.data) return say(msg, r.error ?? "Import refusé", "err");
    this.root.querySelector<HTMLInputElement>('[data-f="mtok"]')!.value = "";
    say(msg, `${r.data.hours_inserted} h ajoutées · ${r.data.hours_total_in_db} h en base`, "ok");
  }

  /* ── Sources ───────────────────────────────────────────────────── */
  private sources(snap: TelemetrySnapshot): string {
    const src = snap.sources, en = snap.enphase, fb = snap.freebox;
    const link = (name: string, ok: boolean, detail: string) => `<div class="row"><i class="dot ${ok ? "ok" : "alert"}"></i><span class="nm">${name}<small>${detail}</small></span><span class="tag ${ok ? "" : "hot"}">${ok ? "connecté" : "hors ligne"}</span></div>`;
    return `<div class="set-grid">
      <div class="zone"><div class="dt-h"><span class="cap">Liaisons</span></div>
        <div class="rows">
          ${link("Enphase Envoy", en.info.reachable, `${esc(src.enphase_ip)} · ${en.inverters.length} micro-onduleurs`)}
          ${link("Freebox", fb.info.reachable, `${esc(fb.info.box_model_name ?? "")} · ${fb.hosts.filter((h) => h.active).length} appareils actifs`)}
          ${link("Relais vidéo", !!src.go2rtc_online, `${src.cameras_count ?? 0} flux`)}
        </div>
        <div class="rows" data-b="detection"></div>
        ${fb.security.double_nat_detected ? `<p class="warn">${ic("alert", 14)} Deco en mode routeur : les appareils derrière lui sont invisibles. App Deco → Avancé → Mode de fonctionnement → Point d’accès.</p>` : ""}
      </div>
      <div class="zone"><div class="dt-h"><span class="cap">Enphase</span><a class="cap" href="https://entrez.enphaseenergy.com/" target="_blank" rel="noopener">Jeton ${ic("ext", 12)}</a></div>
        <div class="form">
          ${field("IP locale", `<input data-f="enp-ip" value="${esc(src.enphase_ip)}" autocomplete="off" />`)}
          ${field("Nouveau jeton JWT", `<input data-f="enp-tok" type="password" placeholder="inchangé si vide" autocomplete="off" />`)}
          <div class="acts"><button type="button" class="btn pri" data-act="save-enphase">Mettre à jour</button><span class="msg" data-b="enp-msg"></span></div>
        </div></div>
    </div>`;
  }

  /** The detection engine's technical state: the camera pages stay free of it. */
  private async loadDetection(): Promise<void> {
    const r = await getJSON<DetectionStatus>(homeApi(S.homeId, "/frigate/status"));
    if (!r || this.tab !== "sources") return;
    const cams = activeHa()?.cameras ?? [];
    const row = (ok: boolean, name: string, detail: string, tag: string) => `<div class="row"><i class="dot ${ok ? "ok" : ""}"></i><span class="nm">${esc(name)}<small>${esc(detail)}</small></span><span class="tag">${esc(tag)}</span></div>`;
    this.set("detection", [
      row(r.online, "Détection locale", `${r.model_name ?? "—"} · ${r.inference_ms != null ? `${Math.round(r.inference_ms)} ms par image` : "—"}`, r.online ? "connecté" : "hors ligne"),
      ...r.cameras.map((c) => row(c.enabled, camName(cams.find((x) => x.entity_id === c.entity_id)?.name ?? c.frigate_name), `${c.camera_fps.toFixed(1)} images/s · flux ${c.connection_quality}`, c.enabled ? "analyse" : "veille")),
    ].join(""));
  }

  /* ── Appareils ─────────────────────────────────────────────────── */
  private renderDevices(snap: TelemetrySnapshot): void {
    const q = this.devSearch.toLowerCase();
    const hosts = snap.freebox.hosts.filter((h) => (!this.devActive || h.active) && (!q || `${h.custom_name ?? ""} ${h.name} ${h.ip} ${h.mac} ${h.vendor}`.toLowerCase().includes(q)))
      .sort((a, b) => Number(b.active) - Number(a.active) || (a.custom_name || a.name).localeCompare(b.custom_name || b.name, "fr"));
    this.set("devs", hosts.map((h) => `<div class="row dev" data-mac="${esc(h.mac)}"><i class="dot ${h.active ? "ok" : ""}"></i>
      <span class="nm"><input data-dev-name value="${esc(h.custom_name ?? "")}" placeholder="${esc(h.name)}" aria-label="Nom de ${esc(h.name)}" /><small>${esc(h.ip || "—")} · ${esc(h.mac)} · ${esc(h.link_type || h.vendor || "")}</small></span>
      <label class="tgl"><input type="checkbox" data-dev-trust ${h.trusted ? "checked" : ""} /><span>fiable</span></label></div>`).join("") || `<span class="empty">Aucun appareil</span>`);
  }

  private async saveDevice(row: HTMLElement): Promise<void> {
    const mac = row.dataset.mac!, custom_name = row.querySelector<HTMLInputElement>("[data-dev-name]")!.value.trim();
    const trusted = row.querySelector<HTMLInputElement>("[data-dev-trust]")!.checked;
    row.classList.add("saving");
    const r = await send("POST", `/api/devices/${encodeURIComponent(mac)}`, { custom_name, trusted });
    row.classList.remove("saving");
    row.classList.toggle("err", !r.ok);
    const h = S.snap?.freebox.hosts.find((x) => x.mac === mac);
    if (r.ok && h) {
      h.custom_name = custom_name || null;
      h.trusted = trusted;
    }
  }

  /* ── Events ────────────────────────────────────────────────────── */
  private onDrag = (e: DragEvent) => {
    const zone = (e.target as HTMLElement).closest<HTMLElement>(".drop");
    if (!zone) return;
    e.preventDefault();
    zone.classList.toggle("over", e.type === "dragover");
    const file = e.type === "drop" ? e.dataTransfer?.files?.[0] : undefined;
    if (file) void this.uploadCsv(file);
  };

  private onInput = (e: Event) => {
    const t = e.target as HTMLInputElement;
    if (t.dataset.f === "dev-q" && S.snap) {
      this.devSearch = t.value.trim();
      this.renderDevices(S.snap);
    }
  };

  private onChange = (e: Event) => {
    const t = e.target as HTMLInputElement;
    if (t.dataset.f === "csv" && t.files?.[0]) return void this.uploadCsv(t.files[0]);
    const row = t.closest<HTMLElement>(".row.dev");
    if (row && (t.matches("[data-dev-trust]") || t.matches("[data-dev-name]"))) return void this.saveDevice(row);
    const mem = t.closest<HTMLElement>(".row.mem[data-mem]");
    if (mem && t.matches("[data-mem-email], [data-mem-role]")) void this.saveMember(mem, t);
  };

  private onClick = async (e: Event) => {
    const t = e.target as HTMLElement;
    const btn = t.closest<HTMLButtonElement>("[data-act]"), act = btn?.dataset.act;
    const h = activeHome();
    if (act === "ios-native-settings") {
      openIosNativeAppSettings();
      return;
    }
    if (act === "session-logout") {
      logoutIosSession();
      return;
    }
    if (act === "copy-server-url" && btn) {
      await navigator.clipboard.writeText(this.pairLink().origin).catch(() => {});
      btn.textContent = "Adresse copiée ✓";
      setTimeout(() => { btn.textContent = "Copier l’adresse"; }, 1600);
      return;
    }
    if (act === "copy-inv-url" && this.lastInvite && btn) {
      await navigator.clipboard.writeText(this.lastInvite.url).catch(() => {});
      btn.textContent = "Copié ✓";
      setTimeout(() => { btn.textContent = "Copier le lien"; }, 1500);
      return;
    }
    if (act === "copy-inv-msg" && this.lastInvite && btn) {
      await navigator.clipboard.writeText(this.lastInvite.shareText).catch(() => {});
      btn.textContent = "Message copié ✓";
      setTimeout(() => { btn.textContent = "Copier le message d'invitation"; }, 1500);
      return;
    }
    const invM = t.closest<HTMLButtonElement>("[data-inv-member]");
    if (invM && h) {
      const [email, role] = invM.dataset.invMember!.split("|");
      invM.disabled = true;
      invM.textContent = "…";
      const r = await send<{ invite_url: string; share_text: string; members?: HomeMember[] }>("POST", homeApi(h.id, "/invites"), { email, role });
      if (r.ok && r.data?.invite_url) {
        this.lastInvite = { email, role, homeName: h.name, url: r.data.invite_url, shareText: r.data.share_text };
        await navigator.clipboard.writeText(r.data.invite_url).catch(() => {});
        this.renderTab();
        return say(this.root.querySelector('[data-b="acc-msg"]'), `Lien d'invitation copié pour ${email}`, "ok");
      }
      invM.disabled = false;
      invM.textContent = "Lien";
      return say(this.root.querySelector('[data-b="acc-msg"]'), r.error ?? "Échec", "err");
    }
    if (act === "add-member" && h) {
      const msg = this.root.querySelector('[data-b="acc-msg"]'), email = val(this.root, '[data-f="email"]'), role = val(this.root, '[data-f="role"]');
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return say(msg, "Email invalide", "err");
      say(msg, "Création de l'invitation…");
      const r = await send<{ invite_url: string; share_text: string; members?: HomeMember[] }>("POST", homeApi(h.id, "/invites"), { email, role });
      if (!r.ok || !r.data?.invite_url) return say(msg, r.error ?? "Échec", "err");
      if (Array.isArray(r.data.members)) S.members = r.data.members;
      this.lastInvite = { email, role, homeName: h.name, url: r.data.invite_url, shareText: r.data.share_text };
      await Promise.all([loadAccess(), loadHomes()]);
      emit("members");
      return say(this.root.querySelector('[data-b="acc-msg"]'), `${email} invité · lien prêt à partager`, "ok");
    }
    const delM = t.closest<HTMLButtonElement>("[data-del-member]");
    if (delM && h) {
      delM.disabled = true;
      const r = await send<HomeMember[]>("DELETE", homeApi(h.id, `/members/${encodeURIComponent(delM.dataset.delMember!)}`));
      if (!r.ok || !Array.isArray(r.data)) return say(this.root.querySelector('[data-b="acc-msg"]'), r.error ?? "Échec", "err");
      S.members = r.data;
      await loadHomes();
      return emit("members");
    }
    const delC = t.closest<HTMLButtonElement>("[data-del-cf]");
    if (delC) {
      delC.disabled = true;
      const r = await send<AccessEmailsResponse>("DELETE", `/api/access/emails/${encodeURIComponent(delC.dataset.delCf!)}`);
      if (!r.ok || !r.data) return say(this.root.querySelector('[data-b="acc-msg"]'), r.error ?? "Échec", "err");
      S.access = r.data;
      return emit("access");
    }
    if (act === "save-settings") return this.saveSettings();
    if (act === "sync-cre") {
      const msg = this.root.querySelector('[data-b="set-msg"]');
      say(msg, "Synchronisation CRE…");
      const r = await send("POST", "/api/tariffs/sync");
      if (!r.ok) return say(msg, r.error ?? "Échec", "err");
      const ov = await getJSON<TelemetrySnapshot>("/api/overview");
      if (ov) {
        S.snap = ov;
        emit("snap");
        this.renderTab();
      }
      return say(this.root.querySelector('[data-b="set-msg"]'), "Tarifs CRE à jour", "ok");
    }
    if (act === "ack-all") {
      const r = await send("POST", "/api/anomalies/ack-all");
      if (r.ok && S.snap) {
        S.snap.active_anomalies = [];
        emit("snap");
      }
      return say(this.root.querySelector('[data-b="set-msg"]'), r.ok ? "Alertes acquittées" : r.error ?? "Échec", r.ok ? "ok" : "err");
    }
    if (act === "linky" && btn) return this.importLinky(btn);
    if (act === "save-enphase") {
      const msg = this.root.querySelector('[data-b="enp-msg"]');
      const r = await send("POST", "/api/config/enphase", { token: val(this.root, '[data-f="enp-tok"]'), envoy_ip: val(this.root, '[data-f="enp-ip"]') });
      if (!r.ok) return say(msg, r.error ?? "Échec", "err");
      this.root.querySelector<HTMLInputElement>('[data-f="enp-tok"]')!.value = "";
      return say(msg, "Enphase mis à jour", "ok");
    }
    if (act === "dev-active" && S.snap) {
      this.devActive = !this.devActive;
      btn?.setAttribute("aria-pressed", String(this.devActive));
      this.renderDevices(S.snap);
    }
  };
}
