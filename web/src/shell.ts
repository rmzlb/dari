/* App chrome: top bar (home switcher, live state, weather), mobile dock, alert bar, ⌘K palette, new-home dialog. */
import { getJSON, homeApi, send } from "./api";
import { activeHa, activeHome, activeNotifs, activeWeather, canManagePrimary, emit, isPrimary, loadHomes, S, SECTIONS, switchHome, type Section, type Topic } from "./store";
import type { AnomalyRecord, HomePublic } from "./types";
import { esc, hm, ic, nf, say, val } from "./ui";

/* Dari emblem: two interlaced squares (eight-point star) around the hearth. */
const DARI_MARK = `<svg width="30" height="30" viewBox="0 0 64 64" fill="none" aria-hidden="true"><path d="M19.5 64V42.43A20.5 20.5 0 0 1 32 14A20.5 20.5 0 0 1 44.5 42.43V64Z" fill="currentColor"/><path d="M32 26.9L33.52 28.43L35.68 28.43L35.68 30.58L37.2 32.1L35.68 33.63L35.68 35.78L33.52 35.78L32 37.3L30.48 35.78L28.32 35.78L28.32 33.63L26.8 32.1L28.32 30.58L28.32 28.43L30.48 28.43Z" fill="var(--sol)"/></svg>`;

export const SECTION_LABEL: Record<Section, string> = { energy: "Énergie", network: "Réseau", cameras: "Caméras", domotique: "Domotique", notifs: "Notifications", settings: "Réglages" };
const SECTION_ICON: Record<Section, string> = { energy: "zap", network: "wifi", cameras: "cam", domotique: "bulb", notifs: "bell", settings: "sliders" };
const NET_KINDS = ["new_mac", "freebox_cpu", "freebox_upload", "freebox_offline"];
const SETTINGS_TABS: [string, string, boolean][] = [["maison", "Maison", false], ["acces", "Accès", false], ["tarifs", "Tarifs et alertes", true], ["historique", "Historique", true], ["sources", "Sources", true], ["appareils", "Appareils", true]];

interface Cmd { group: string; label: string; hint: string; icon: string; run: () => void; }
const fold = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

export class Shell {
  private cmds: Cmd[] = [];
  private sel = 0;
  private lastFocus: HTMLElement | null = null;
  private pendingInvite: string | null = null;

  constructor(private root: HTMLElement) {
    root.innerHTML = `
      <header class="bar">
        <div class="brand">
          <button type="button" class="burger-btn" data-act="drawer" aria-label="Ouvrir le menu" aria-controls="dari-drawer" aria-expanded="false">${ic("menu", 19)}</button>
          <button type="button" class="home-btn" data-act="homes" aria-haspopup="menu" aria-expanded="false"><span class="mk" title="Dari">${DARI_MARK}</span><b data-b="home-name">Maison</b>${ic("chevD", 14)}</button>
          <div class="menu" data-b="home-menu" role="menu" hidden></div>
          <span class="st" data-b="live"><i></i><span class="tx">Connexion</span></span>
        </div>
        <div class="bar-cur" data-b="cur-sec">Énergie</div>
        <div class="tools">
          <span class="wx" data-b="wx"></span>
          <a class="kbtn nf-bell" href="#notifs" data-nav="notifs" aria-label="Notifications">${ic("bell", 15)}<span class="nf-badge" data-b="nf-badge" hidden></span></a>
          <button type="button" class="kbtn" data-act="ck" aria-label="Rechercher">${ic("search", 15)}<span class="kk">⌘K</span></button>
        </div>
      </header>
      <div class="drw-bg" data-b="drw-bg" hidden></div>
      <aside id="dari-drawer" class="drw" data-b="drw" aria-label="Navigation">
        <div class="drw-hd">
          <a href="#energy" class="drw-brand" data-drw-close>
            <span class="mk">${DARI_MARK}</span>
            <span><b>Dari</b><small>داري · Ma Maison</small></span>
          </a>
          <button type="button" class="ibtn drw-x" data-act="drawer-close" aria-label="Fermer le menu">${ic("x", 17)}</button>
        </div>
        <nav class="drw-nav" aria-label="Sections">
          ${SECTIONS.map((s, i) => `<a href="#${s}" data-nav="${s}" data-drw-close>
            <span class="drw-ic">${ic(SECTION_ICON[s], 18)}</span>
            <span class="drw-lb">${SECTION_LABEL[s]}</span>
            ${s === "notifs" ? `<span class="drw-badge" data-b="drw-nf-badge" hidden></span>` : `<kbd class="drw-k">${i + 1}</kbd>`}
          </a>`).join("")}
        </nav>
        <div class="drw-sep"></div>
        <div class="drw-sec">
          <div class="drw-cap">Maisons</div>
          <div class="drw-homes" data-b="drw-homes"></div>
        </div>
        <div class="drw-ft">
          <span class="st" data-b="drw-live"><i></i><span class="tx">Connexion</span></span>
          <span class="drw-wx" data-b="drw-wx"></span>
        </div>
      </aside>
      <div class="alerts" data-b="alerts"></div>
      <main id="page" tabindex="-1"></main>
      <dialog class="wz inv-dlg" data-b="inv-dlg" aria-label="Invitation Dari">
        <div class="inv-wrap">
          <div class="inv-mark">${DARI_MARK}</div>
          <div class="inv-kicker">DARI · INVITATION</div>
          <h3 data-b="inv-title">Invitation</h3>
          <p class="inv-sub" data-b="inv-sub"></p>
          <div class="inv-pills" data-b="inv-pills"></div>
          <div class="inv-acts">
            <button type="button" class="btn pri" data-act="inv-accept">Accepter et ouvrir →</button>
            <button type="button" class="btn" data-act="inv-close">Plus tard</button>
          </div>
        </div>
      </dialog>
      <div class="ck" data-b="ck" hidden>
        <div class="ck-box" role="dialog" aria-modal="true" aria-label="Recherche">
          <div class="ck-in">${ic("search", 15)}<input data-b="ck-q" placeholder="Section, maison, appareil, réglage…" autocomplete="off" spellcheck="false" aria-controls="ck-list" /><kbd>esc</kbd></div>
          <div class="ck-list" id="ck-list" data-b="ck-list" role="listbox"></div>
        </div>
      </div>
      <dialog class="wz" data-b="wz" aria-label="Nouvelle maison">
        <div class="wz-box">
          <div class="dt-h"><b>Nouvelle maison</b><button type="button" class="ibtn" data-act="wz-close" aria-label="Fermer">${ic("x", 15)}</button></div>
          <div class="form">
            <label class="wide">Nom<input data-w="name" placeholder="Hut" /></label>
            <label class="wide">Adresse<input data-w="address" placeholder="N° et rue, ville · sert au modèle 3D" autocomplete="street-address" /></label>
            <label>Ville<input data-w="city" placeholder="si pas d’adresse" /></label>
            <label>Puissance<select data-w="kva">${[3, 6, 9, 12, 15, 18, 24, 30, 36].map((k) => `<option value="${k}"${k === 6 ? " selected" : ""}>${k} kVA</option>`).join("")}</select></label>
            <label class="wide">Fournisseur<select data-w="prov"><option value="trv_greenalp">TRV · GEG / GreenAlp</option><option value="trv_edf">TRV · EDF</option><option value="custom">Personnalisé</option></select></label>
            <label class="wide">Home Assistant<input data-w="ha-url" placeholder="http://100.x.y.z:8123 (optionnel)" autocomplete="off" spellcheck="false" /></label>
            <label class="wide">Jeton Home Assistant<input data-w="ha-tok" type="password" autocomplete="off" /></label>
            <label class="wide">Inviter<input data-w="emails" placeholder="emails séparés par des virgules" autocomplete="off" /></label>
            <label>Rôle<select data-w="role"><option value="member">Membre</option><option value="admin">Admin</option></select></label>
          </div>
          <div class="acts"><button type="button" class="btn pri" data-act="wz-create">Créer</button><span class="msg" data-b="wz-msg"></span></div>
        </div>
      </dialog>`;
    root.addEventListener("click", this.onClick);
    document.addEventListener("click", this.onOutside);
    document.addEventListener("keydown", this.onKey);
    window.matchMedia("(min-width: 1024px)").addEventListener("change", () => this.setDrawer(false));
    this.setDrawer(false);
    this.q<HTMLInputElement>("ck-q").addEventListener("input", () => { this.sel = 0; this.renderCk(); });
  }

  private q<T extends HTMLElement = HTMLElement>(k: string): T {
    return this.root.querySelector<T>(`[data-b="${k}"]`)!;
  }

  update(t: Topic): void {
    if (t === "homes" || t === "home") { this.renderHome(); this.renderLive(); this.renderAlerts(); this.renderWx(); this.renderNotifBadge(); }
    if (t === "notifs") this.renderNotifBadge();
    if (t === "snap" || t === "sse" || t === "ha") { this.renderLive(); this.renderAlerts(); }
    if (t === "weather" || t === "snap") this.renderWx();
  }

  setSection(s: Section): void {
    this.root.querySelectorAll<HTMLElement>("[data-nav]").forEach((a) => {
      if (a.dataset.nav === s) a.setAttribute("aria-current", "page");
      else a.removeAttribute("aria-current");
    });
    const cur = this.root.querySelector<HTMLElement>('[data-b="cur-sec"]');
    if (cur) cur.textContent = SECTION_LABEL[s] ?? "";
    this.setDrawer(false);
  }

  private renderNotifBadge(): void {
    const n = activeNotifs()?.unread_count ?? 0;
    const label = n > 99 ? "99+" : String(n);
    for (const sel of ['[data-b="nf-badge"]', '[data-b="drw-nf-badge"]']) {
      const el = this.root.querySelector<HTMLElement>(sel);
      if (!el) continue;
      el.hidden = n <= 0;
      el.textContent = label;
    }
  }

  private renderHome(): void {
    const h = activeHome();
    this.q("home-name").textContent = h?.name ?? "Maison";
    const menu = this.q("home-menu");
    menu.innerHTML = `${S.homes.map((x: HomePublic) => `<button type="button" role="menuitemradio" aria-checked="${x.id === S.homeId}" data-home="${esc(x.id)}">
        <span class="nm"><b>${esc(x.name)}</b><small>${esc(x.city)} · ${esc(x.my_role)}${x.is_primary ? " · Enphase + Freebox" : x.ha_configured ? " · Home Assistant" : ""}</small></span>${x.id === S.homeId ? ic("check", 15) : ""}</button>`).join("")}
      <button type="button" role="menuitem" data-act="wz-open"><span class="nm"><b>${ic("plus", 14)} Nouvelle maison</b></span></button>`;
    const dh = this.root.querySelector<HTMLElement>('[data-b="drw-homes"]');
    if (dh) {
      dh.innerHTML = S.homes.map((x: HomePublic) =>
        `<button type="button" class="drw-home${x.id === S.homeId ? " on" : ""}" data-home="${esc(x.id)}">
          <span><b>${esc(x.name)}</b><small>${esc(x.city || x.my_role)}</small></span>
          ${x.id === S.homeId ? ic("check", 15) : ""}
        </button>`
      ).join("") + `<button type="button" class="drw-home add" data-act="wz-open"><span><b>${ic("plus", 14)} Nouvelle maison</b></span></button>`;
    }
  }

  private renderLive(): void {
    const el = this.q("live");
    let cls = "", txt = "Connexion";
    if (isPrimary()) {
      if (S.sse === "live" && S.snap) { txt = `Direct · ${hm(S.snap.ts)}`; cls = Date.now() / 1000 - S.snap.ts > 180 ? "warn" : "ok"; }
      else if (S.sse === "reconnecting") { txt = "Reconnexion"; cls = "warn"; }
    } else {
      const ha = activeHa();
      txt = !ha ? "Home Assistant" : !ha.configured ? "Sans Home Assistant" : ha.reachable ? "Home Assistant" : "HA injoignable";
      cls = !ha?.configured ? "" : ha.reachable ? "ok" : "warn";
    }
    el.className = `st ${cls}`;
    el.querySelector(".tx")!.textContent = txt;
    const dl = this.root.querySelector<HTMLElement>('[data-b="drw-live"]');
    if (dl) {
      dl.className = `st ${cls}`;
      const tx = dl.querySelector(".tx");
      if (tx) tx.textContent = txt;
    }
  }

  private renderWx(): void {
    const w = activeWeather();
    const html = w && w.temp_c != null ? `${ic("sun", 14)}<b>${nf(w.temp_c, 0)}°</b><span>${esc(w.condition)}</span>` : "";
    this.q("wx").innerHTML = html;
    const dw = this.root.querySelector<HTMLElement>('[data-b="drw-wx"]');
    if (dw) dw.innerHTML = w && w.temp_c != null ? `${nf(w.temp_c, 0)}° · ${esc(w.condition)}` : "";
  }

  private renderAlerts(): void {
    const el = this.q("alerts");
    const list = isPrimary() ? (S.snap?.active_anomalies ?? []).filter((a) => !a.ack) : [];
    if (!list.length) { el.innerHTML = ""; return; }
    const a: AnomalyRecord = list[0], to = NET_KINDS.includes(a.kind) ? "#network" : "#energy";
    el.innerHTML = `<div class="alert-bar">${ic("alert", 15)}<span class="lb"><b>${esc(a.title)}</b><span>${esc(a.detail)}</span></span>
      <em>${hm(a.ts)}${list.length > 1 ? ` · +${list.length - 1}` : ""}</em>
      <a class="btn sm" href="${to}">Voir</a>${canManagePrimary() ? `<button type="button" class="btn sm" data-ack="${a.id}">Acquitter</button>` : ""}</div>`;
  }

  /* ── ⌘K ─────────────────────────────────────────────────────────── */
  private buildCmds(): Cmd[] {
    const go = (hash: string) => () => { location.hash = hash; };
    const bulle = isPrimary() && canManagePrimary();
    const cmds: Cmd[] = SECTIONS.map((s, i) => ({ group: "Aller à", label: SECTION_LABEL[s], hint: String(i + 1), icon: SECTION_ICON[s], run: go(`#${s}`) }));
    S.homes.forEach((h) => cmds.push({ group: "Maison", label: h.name, hint: h.city, icon: "home", run: () => switchHome(h.id) }));
    cmds.push({ group: "Maison", label: "Nouvelle maison", hint: "", icon: "plus", run: () => this.openWizard() });
    SETTINGS_TABS.filter(([, , p]) => !p || bulle).forEach(([t, l]) => cmds.push({ group: "Réglages", label: l, hint: "", icon: "sliders", run: go(`#settings/${t}`) }));
    if (isPrimary()) (S.snap?.freebox.hosts ?? []).forEach((h) => cmds.push({ group: "Appareil", label: h.custom_name || h.name || h.mac, hint: h.ip || h.mac, icon: h.active ? "wifi" : "server",
      run: () => { S.netQuery = h.custom_name || h.name || h.mac; if (S.section === "network") emit("query"); else location.hash = "#network"; } }));
    return cmds;
  }

  private openCk(): void {
    this.lastFocus = document.activeElement as HTMLElement | null;
    this.cmds = this.buildCmds();
    this.sel = 0;
    const input = this.q<HTMLInputElement>("ck-q");
    input.value = "";
    this.q("ck").hidden = false;
    this.renderCk();
    input.focus();
  }

  private closeCk(): void {
    this.q("ck").hidden = true;
    this.lastFocus?.focus();
  }

  private filtered(): Cmd[] {
    const q = fold(this.q<HTMLInputElement>("ck-q").value.trim());
    const out = q ? this.cmds.filter((c) => fold(`${c.label} ${c.hint} ${c.group}`).includes(q)) : this.cmds.filter((c) => c.group !== "Appareil");
    return out.slice(0, 40);
  }

  private renderCk(): void {
    const items = this.filtered();
    this.sel = Math.max(0, Math.min(this.sel, items.length - 1));
    let group = "";
    this.q("ck-list").innerHTML = items.length ? items.map((c, i) => {
      const head = c.group !== group ? `<div class="ck-g">${esc((group = c.group))}</div>` : "";
      return `${head}<button type="button" role="option" aria-selected="${i === this.sel}" data-ck="${i}">${ic(c.icon, 15)}<span>${esc(c.label)}</span><small>${esc(c.hint)}</small></button>`;
    }).join("") : `<span class="empty">Aucun résultat</span>`;
    this.q("ck-list").querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }

  private runCk(i: number): void {
    const c = this.filtered()[i];
    if (!c) return;
    this.closeCk();
    c.run();
  }


  async openInvite(token: string): Promise<void> {
    this.pendingInvite = token;
    const data = await getJSON<{ invite: { inviter_name: string; home_id: string; home_name: string; city: string; email: string; role: string }; current_user?: string | null }>(`/api/invites/${encodeURIComponent(token)}`);
    if (!data?.invite) return;
    const inv = data.invite;
    this.q("inv-title").textContent = `${inv.inviter_name} vous invite à rejoindre ${inv.home_name}`;
    this.q("inv-sub").textContent = `Accédez en temps réel à l'énergie, la météo locale, le réseau et la domotique de ${inv.home_name} sur Dari.`;
    this.q("inv-pills").innerHTML = `<span class="tag">${esc(inv.home_name)} · ${esc(inv.city)}</span><span class="tag">Rôle : ${esc(inv.role)}</span><span class="tag">${esc(data.current_user || inv.email)}</span>`;
    const btn = this.root.querySelector<HTMLButtonElement>('[data-act="inv-accept"]');
    if (btn) btn.textContent = `Rejoindre ${inv.home_name} →`;
    this.q<HTMLDialogElement>("inv-dlg").showModal();
  }

  /* ── New home ───────────────────────────────────────────────────── */
  private openWizard(): void {
    this.closeMenu();
    const d = this.q<HTMLDialogElement>("wz");
    say(this.q("wz-msg"), "");
    d.showModal();
    d.querySelector<HTMLInputElement>('[data-w="name"]')?.focus();
  }

  private async createHome(btn: HTMLButtonElement): Promise<void> {
    const d = this.q<HTMLDialogElement>("wz"), msg = this.q("wz-msg"), v = (k: string) => val(d, `[data-w="${k}"]`);
    const name = v("name");
    if (!name) return say(msg, "Nom requis", "err");
    const emails = v("emails").split(",").map((s) => s.trim()).filter(Boolean);
    const bad = emails.find((e) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e));
    if (bad) return say(msg, `Email invalide : ${bad}`, "err");
    btn.disabled = true;
    say(msg, v("address") ? "Création · recherche du bâtiment…" : "Création…");
    const r = await send<HomePublic>("POST", "/api/homes", {
      name, address: v("address") || undefined, city: v("city") || undefined, power_kva: Number(v("kva")), tariff_provider: v("prov"),
      ha_url: v("ha-url") || undefined, ha_token: v("ha-tok") || undefined,
    });
    if (!r.ok || !r.data) { btn.disabled = false; return say(msg, r.error ?? "Création refusée", "err"); }
    const failed: string[] = [];
    for (const email of emails) {
      const m = await send("POST", homeApi(r.data.id, "/members"), { email, role: v("role") });
      if (!m.ok) failed.push(email);
    }
    btn.disabled = false;
    await loadHomes();
    switchHome(r.data.id);
    if (failed.length) return say(msg, `Maison créée. Invitation refusée : ${failed.join(", ")}`, "err");
    d.querySelectorAll<HTMLInputElement>("input").forEach((i) => { i.value = ""; });
    d.close();
    location.hash = r.data.model ? "#energy" : "#settings/maison";
  }

  /* ── Events ─────────────────────────────────────────────────────── */
  private setDrawer(open: boolean): void {
    const isDesktop = window.matchMedia("(min-width: 1024px)").matches;
    const drw = this.root.querySelector<HTMLElement>('[data-b="drw"]');
    const bg = this.root.querySelector<HTMLElement>('[data-b="drw-bg"]');
    const btn = this.root.querySelector<HTMLElement>('[data-act="drawer"]');
    if (!drw || !bg) return;
    const effective = !isDesktop && open;
    drw.classList.toggle("open", effective);
    drw.setAttribute("aria-hidden", String(!isDesktop && !effective));
    bg.hidden = !effective;
    btn?.setAttribute("aria-expanded", String(effective));
    document.documentElement.classList.toggle("drw-open", effective);
    if (effective) {
      this.closeMenu();
      drw.querySelector<HTMLElement>('[aria-current="page"], a')?.focus({ preventScroll: true });
    }
  }

  private closeMenu(): void {
    this.q("home-menu").hidden = true;
    this.root.querySelector('[data-act="homes"]')?.setAttribute("aria-expanded", "false");
  }

  private onOutside = (e: Event) => {
    const t = e.target as HTMLElement;
    if (!t.closest(".brand")) this.closeMenu();
    if (!this.q("ck").hidden && !t.closest(".ck-box") && !t.closest('[data-act="ck"]')) this.closeCk();
  };

  private onClick = async (e: Event) => {
    const t = e.target as HTMLElement;
    if (t.matches('[data-b="drw-bg"]')) { this.setDrawer(false); return; }
    if (t.closest("[data-drw-close]")) { this.setDrawer(false); }
    const home = t.closest<HTMLElement>("[data-home]");
    if (home) { this.closeMenu(); this.setDrawer(false); switchHome(home.dataset.home!); return; }
    const ck = t.closest<HTMLElement>("[data-ck]");
    if (ck) return this.runCk(Number(ck.dataset.ck));
    const ack = t.closest<HTMLButtonElement>("[data-ack]");
    if (ack) {
      ack.disabled = true;
      const r = await send("POST", `/api/anomalies/${ack.dataset.ack}/ack`);
      if (r.ok && S.snap) { S.snap.active_anomalies = S.snap.active_anomalies.filter((a) => String(a.id) !== ack.dataset.ack); emit("snap"); }
      else ack.disabled = false;
      return;
    }
    const act = t.closest<HTMLButtonElement>("[data-act]");
    switch (act?.dataset.act) {
      case "homes": {
        if (t.closest(".mk") && S.section !== "energy") {
          this.closeMenu();
          location.hash = "#energy";
          return;
        }
        const menu = this.q("home-menu"), open = menu.hidden;
        menu.hidden = !open;
        act.setAttribute("aria-expanded", String(open));
        if (open) menu.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
        return;
      }
      case "drawer": {
        const isOpen = this.root.querySelector('[data-b="drw"]')?.classList.contains("open") ?? false;
        return this.setDrawer(!isOpen);
      }
      case "drawer-close": return this.setDrawer(false);
      case "ck": { this.setDrawer(false); return this.openCk(); }
      case "wz-open": { this.setDrawer(false); return this.openWizard(); }
      case "inv-close": {
        this.q<HTMLDialogElement>("inv-dlg").close();
        history.replaceState(null, "", location.pathname + (location.hash || "#energy"));
        return;
      }
      case "inv-accept": {
        if (!this.pendingInvite) return;
        const r = await send<{ ok: boolean; home_id?: string }>("POST", `/api/invites/${encodeURIComponent(this.pendingInvite)}/accept`);
        this.q<HTMLDialogElement>("inv-dlg").close();
        history.replaceState(null, "", location.pathname + "#energy");
        await loadHomes();
        if (r.ok && r.data?.home_id) switchHome(r.data.home_id);
        location.hash = "#energy";
        return;
      }
      case "wz-close": return this.q<HTMLDialogElement>("wz").close();
      case "wz-create": return this.createHome(act);
    }
  };

  private onKey = (e: KeyboardEvent) => {
    const ckOpen = !this.q("ck").hidden;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); return ckOpen ? this.closeCk() : this.openCk(); }
    if (ckOpen) {
      if (e.key === "Escape") { e.preventDefault(); return this.closeCk(); }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); this.sel += e.key === "ArrowDown" ? 1 : -1; return this.renderCk(); }
      if (e.key === "Enter") { e.preventDefault(); return this.runCk(this.sel); }
      return;
    }
    if (e.key === "Escape") { this.setDrawer(false); return this.closeMenu(); }
    const typing = (e.target as HTMLElement).closest("input,select,textarea,[contenteditable],dialog");
    if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "/") { e.preventDefault(); return this.openCk(); }
    const n = Number(e.key);
    if (n >= 1 && n <= SECTIONS.length) location.hash = `#${SECTIONS[n - 1]}`;
  };
}
