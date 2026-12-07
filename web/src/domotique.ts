/* Domotique: live control + 1,200+ searchable Home Assistant brands with official French wizards. */
import { getJSON, homeApi, send } from "./api";
import { HaFlow } from "./ha-flow";
import { pinButton, PlaceTwin } from "./place";
import { activeHa, activeHome, canManage, loadHa, S, type Page, type Topic } from "./store";
import type { HaEntity, HaOverview } from "./types";
import { esc, ic, nf, say } from "./ui";

interface CatalogItem {
  domain: string;
  handler: string;
  name: string;
  categories: string[];
  iot_class: string;
  is_local: boolean;
  icon_url: string;
}

const POPULAR_DOMAINS = [
  "blink", "nest", "daikin", "melcloud", "overkiz", "atlantic", "tuya", "smartlife",
  "tplink", "hue", "nuki", "shelly", "reolink", "netatmo", "tado", "sonos",
  "apple_tv", "devialet", "somfy", "sensibo", "switchbot", "ring", "eufy", "zigbee",
];

type CatFilter = "popular" | "climate" | "camera" | "lighting" | "energy" | "security" | "media" | "all";
const CATS: [CatFilter, string][] = [
  ["popular", "Populaires"],
  ["climate", "Climat"],
  ["camera", "Caméras"],
  ["lighting", "Éclairage"],
  ["energy", "Énergie"],
  ["security", "Sécurité"],
  ["media", "Audio & TV"],
  ["all", "Toutes"],
];

const fold = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

function matchesCat(it: CatalogItem, cat: CatFilter): boolean {
  if (cat === "all") return true;
  if (cat === "popular") return POPULAR_DOMAINS.includes(it.domain) || POPULAR_DOMAINS.includes(it.handler);
  const joined = `${it.categories.join(" ")} ${it.domain} ${it.name}`.toLowerCase();
  if (cat === "climate") return /climate|hvac|thermostat|heating|air_condition|daikin|melcloud|overkiz|netatmo|tado|sensibo|nest/.test(joined);
  if (cat === "camera") return /camera|doorbell|blink|reolink|ring|unifi|onvif|ezviz|imou|eufy/.test(joined);
  if (cat === "lighting") return /light|hue|lifx|nanoleaf|wiz|yeelight|ikea|tradfri|lutron/.test(joined);
  if (cat === "energy") return /energy|power|meter|solar|plug|switch|shelly|tplink|tuya|enphase|linky/.test(joined);
  if (cat === "security") return /security|alarm|lock|nuki|yale|august|somfy|aqara|switchbot/.test(joined);
  if (cat === "media") return /media|audio|speaker|tv|sonos|devialet|apple_tv|spotify|chromecast|lg|samsung/.test(joined);
  return true;
}

interface FrigateCamRow {
  frigate_name: string;
  entity_id: string;
  enabled: boolean;
  camera_fps: number;
  connection_quality: string;
  power_mode?: string;
  wake_duration_sec?: number;
  auto_sleep_in_sec?: number | null;
}

interface FrigateOverview {
  online: boolean;
  inference_ms?: number | null;
  cameras: FrigateCamRow[];
}

export class DomotiquePage implements Page {
  private root!: HTMLElement;
  private flow!: HaFlow;
  private catalog: CatalogItem[] = [];
  private catalogLoaded = false;
  private catalogError = "";
  private cat: CatFilter = "popular";
  private query = "";
  private pt: PlaceTwin | null = null;
  private frigate: FrigateOverview | null = null;

  mount(root: HTMLElement): void {
    this.root = root;
    this.flow = new HaFlow(S.homeId, () => { void loadHa(); });
    const h = activeHome();
    root.innerHTML = `<div class="page">
      <div class="dm-hd">
        <div>
          <h1 class="dm-h1">Domotique · ${esc(h?.name ?? "Maison")}</h1>
          <p class="dm-lead" data-b="sub">Chargement du moteur Home Assistant…</p>
        </div>
        <div class="dm-hd-acts">
          <button type="button" class="btn sm" data-act="refresh">${ic("refresh", 13)} Actualiser</button>
        </div>
      </div>
      <div class="dm-twin" data-b="twin"></div>
      <span class="msg" data-b="msg"></span>
      <div class="dm-body" data-b="body"></div>
    </div>`;
    this.pt = new PlaceTwin(root.querySelector<HTMLElement>('[data-b="twin"]')!, "ha");
    root.addEventListener("click", this.onClick);
    root.addEventListener("input", this.onInput);
    void loadHa();
    void this.fetchCatalog();
    void this.fetchFrigate();
    this.render();
  }

  update(t: Topic): void {
    if (t === "ha" || t === "homes" || t === "placements") this.render();
    if (t === "home" || t === "homes") this.pt?.refresh();
  }

  unmount(): void {
    this.root.removeEventListener("click", this.onClick);
    this.root.removeEventListener("input", this.onInput);
    this.flow.destroy();
    this.pt?.destroy();
    this.pt = null;
  }

  private set(key: string, html: string): void {
    const el = this.root.querySelector(`[data-b="${key}"]`);
    if (el) el.innerHTML = html;
  }

  private async fetchFrigate(): Promise<void> {
    const r = await getJSON<FrigateOverview>(homeApi(S.homeId, "/frigate/status"));
    if (r) {
      this.frigate = r;
      this.render();
    }
  }

  private async fetchCatalog(): Promise<void> {
    this.catalogError = "";
    const list = await getJSON<CatalogItem[]>(homeApi(S.homeId, "/ha/catalog"));
    if (Array.isArray(list)) {
      this.catalog = list;
      this.catalogLoaded = true;
      this.renderCatalogGrid();
    } else {
      this.catalogError = "Moteur Home Assistant momentanément injoignable.";
      this.renderCatalogGrid();
    }
  }

  private render(): void {
    const ha = activeHa(), ctrl = canManage(), h = activeHome();
    if (!ha) {
      this.set("sub", "Connexion au moteur domotique intégré…");
      return;
    }
    const tone = (x: HaEntity): "on" | "off" | "alert" => (x.domain === "lock" ? (x.state === "locked" ? "on" : "alert") : x.state === "off" || x.state === "unavailable" ? "off" : "on");
    this.pt?.setItems([...ha.climates, ...ha.locks, ...ha.switches_lights, ...ha.sensors].map((x) => ({ key: x.entity_id, label: x.name, tone: tone(x) })));
    const modeLbl = ha.is_builtin_hub
      ? `Moteur intégré Home Assistant ${ha.version ?? ""} · isolé sur ${h?.name ?? "cette maison"}`
      : `Home Assistant externe (${ha.ha_url}) · ${ha.version ?? ""}`;
    this.set("sub", ha.reachable ? `${modeLbl} · ${ha.total_entities} entité${ha.total_entities > 1 ? "s" : ""}` : (ha.error ?? "Moteur injoignable"));

    const lights = ha.switches_lights, on = lights.filter((x) => x.state === "on").length;
    const climate = (c: HaEntity) => `<div class="dv">
      <div class="dv-top"><b>${esc(c.name)}</b><span class="tag${c.state !== "off" ? " on" : ""}">${esc(c.state)}</span>${pinButton("ha", c.entity_id, c.name)}</div>
      <div class="dv-val">${c.current_temp != null ? nf(c.current_temp, 1) : "—"}<small>°C${c.target_temp != null ? ` · cible ${nf(c.target_temp, 1)}°` : ""}</small></div>
      ${ctrl && c.target_temp != null ? `<div class="dv-acts">
        <button type="button" class="btn sm" data-temp="${esc(c.entity_id)}|${(c.target_temp - 0.5).toFixed(1)}">− 0,5°</button>
        <button type="button" class="btn sm" data-temp="${esc(c.entity_id)}|${(c.target_temp + 0.5).toFixed(1)}">+ 0,5°</button>
        <button type="button" class="btn sm" data-hvac="${esc(c.entity_id)}|${c.state === "off" ? "heat" : "off"}">${c.state === "off" ? "Allumer" : "Éteindre"}</button>
      </div>` : ""}
    </div>`;

    const lock = (l: HaEntity) => `<div class="dv">
      <div class="dv-top"><b>${esc(l.name)}</b><span class="tag${l.state === "locked" ? " on" : ""}">${l.state === "locked" ? "verrouillée" : esc(l.state)}</span>${pinButton("ha", l.entity_id, l.name)}</div>
      ${ctrl ? `<div class="dv-acts"><button type="button" class="btn sm${l.state === "locked" ? "" : " pri"}" data-lock="${esc(l.entity_id)}|${l.state === "locked" ? "unlock" : "lock"}">${l.state === "locked" ? "Déverrouiller" : "Verrouiller"}</button></div>` : ""}
    </div>`;

    const sw = (x: HaEntity) => `<span class="sw-w"><button type="button" class="sw${x.state === "on" ? " on" : ""}" ${ctrl ? `data-toggle="${esc(x.domain)}|${esc(x.entity_id)}"` : "disabled"} aria-pressed="${x.state === "on"}">
      ${ic(x.domain === "light" ? "bulb" : "plug", 15)}<span>${esc(x.name)}</span><small>${x.state === "on" ? (x.brightness_pct != null ? `${x.brightness_pct} %` : "on") : "off"}</small></button>${pinButton("ha", x.entity_id, x.name)}</span>`;

    const hasEntities = ha.climates.length + ha.locks.length + lights.length + ha.sensors.length > 0;
    const entitiesHtml = hasEntities ? `
      ${ha.climates.length || ha.locks.length ? `<div class="dv-grid">${ha.climates.map(climate).join("")}${ha.locks.map(lock).join("")}</div>` : ""}
      <div class="dm-grid">
        <div class="zone"><div class="dt-h"><span class="cap">Lumières et prises</span><span class="cap">${on} / ${lights.length}</span></div>
          <div class="sws">${lights.map(sw).join("") || `<span class="empty">Aucune</span>`}</div></div>
        <div class="zone"><div class="dt-h"><span class="cap">Capteurs</span><span class="cap">${ha.sensors.length}</span></div>
          <div class="rows">${ha.sensors.slice(0, 40).map((s) => `<div class="row"><span class="nm">${esc(s.name)}</span><b class="m">${esc(s.state)}${s.unit ? ` ${esc(s.unit)}` : ""}</b>${pinButton("ha", s.entity_id, s.name)}</div>`).join("") || `<span class="empty">Aucun</span>`}</div></div>
      </div>` : ha.reachable && !(ha.integrations?.length || ha.cameras?.length) ? `<div class="lit dm-empty"><span class="cap">${ic("plug", 13)} Rien de connecté à ${esc(h?.name ?? "cette maison")}</span>
        <b>Le moteur Home Assistant est prêt : il attend vos appareils.</b>
        <span class="s">Ajoutez une marque ci-dessous : thermostats, températures, prises et serrures apparaîtront ici et sur la maquette, où vous pourrez les placer.</span></div>` : "";

    this.set("body", `
      ${this.connectorsPanel(ha, ctrl)}
      ${entitiesHtml}
      ${this.catalogSection(ctrl)}
    `);
    this.renderCatalogGrid();
  }

  private connectorsPanel(ha: HaOverview, ctrl: boolean): string {
    const list = ha.integrations ?? [];
    const h = activeHome();
    const f = this.frigate;
    const fCams = f?.online ? f.cameras : [];
    const rows: string[] = [];

    // 1. Built-in Home Assistant Core hub status
    rows.push(`<div class="row">
      <span class="nm dm-row-brand">
        <img class="dm-mini-ico" src="https://brands.home-assistant.io/_/homeassistant/icon.png" alt="" onerror="this.style.display='none'" />
        <span><b>Home Assistant Core ${esc(ha.version ?? "")}</b><small>${ha.reachable ? `${ha.total_entities} entité${ha.total_entities > 1 ? "s" : ""} · ${ha.cameras.length} caméra${ha.cameras.length > 1 ? "s" : ""}` : (ha.error ?? "Hors ligne")}</small></span>
      </span>
      <span style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
        <span class="tag${ha.reachable ? " on" : ""}">${ha.reachable ? "En ligne" : "Hors ligne"}</span>
        <button type="button" class="btn sm" data-act="refresh">${ic("refresh", 12)} Vérifier</button>
      </span>
    </div>`);

    // 2. Every connected HA integration on this home (with 1-click Reload!)
    for (const i of list) {
      rows.push(`<div class="row">
        <span class="nm dm-row-brand">
          <img class="dm-mini-ico" src="https://brands.home-assistant.io/_/${encodeURIComponent(i.domain)}/icon.png" alt="" onerror="this.style.display='none'" />
          <span><b>${esc(i.title)}</b><small>${esc(i.domain)} · connecté sur ${esc(h?.name ?? "")}</small></span>
        </span>
        <span style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
          <span class="tag on">Connecté</span>
          ${ctrl ? `<button type="button" class="btn sm" data-reload-integ="${esc(i.entry_id)}">${ic("refresh", 12)} Relancer</button><button type="button" class="btn sm" data-del-integ="${esc(i.entry_id)}">Déconnecter</button>` : ""}
        </span>
      </div>`);
    }

    // 3. Frigate NVR local AI engine rows for this home
    for (const fc of fCams) {
      const ms = f?.inference_ms != null ? `${Math.round(f.inference_ms)} ms` : "CPU";
      const dur = fc.wake_duration_sec ?? 45;
      const pm = fc.power_mode ?? "battery_pir";
      const fmtRem = (sec: number) => sec < 90 ? `${sec} s` : `${Math.ceil(sec / 60)} min`;
      const sleepTxt = fc.enabled && fc.auto_sleep_in_sec != null && fc.auto_sleep_in_sec > 0
        ? ` · extinction ${fmtRem(fc.auto_sleep_in_sec)}`
        : fc.enabled ? " · continu 24h" : "";
      const sub = fc.enabled
        ? (fc.camera_fps > 0 ? `${fc.camera_fps.toFixed(1)} fps · YOLOX ${ms}${sleepTxt}` : `Réveil flux…${sleepTxt}`)
        : (pm === "battery_pir" ? `Veille PIR · 0 % batterie (réveil auto ${dur} s)` : "En veille · 0 % batterie");
      rows.push(`<div class="row">
        <span class="nm dm-row-brand">
          <img class="dm-mini-ico" src="https://brands.home-assistant.io/_/frigate/icon.png" alt="" onerror="this.style.display='none'" />
          <span><b>Frigate IA · ${esc(fc.frigate_name.replace(/_/g, " "))}</b><small>${esc(sub)}</small></span>
        </span>
        <span style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
          <span class="tag${fc.enabled ? " on" : ""}">${fc.enabled ? "IA active" : (pm === "battery_pir" ? "Veille PIR" : "En veille")}</span>
          ${ctrl ? (fc.enabled
            ? `<button type="button" class="btn sm" data-fr-off="${esc(fc.frigate_name)}">Rendormir</button>`
            : `<button type="button" class="btn sm pri" data-fr-wake="${esc(fc.frigate_name)}|${dur}">Réveil ${dur} s</button><button type="button" class="btn sm" data-fr-eco="${esc(fc.frigate_name)}">30 min</button>`) : ""}
        </span>
      </div>`);
    }

    return `<div class="zone dm-add">
      <div class="dt-h"><span class="cap">${ic("plug", 13)} Connecteurs actifs · ${esc(h?.name ?? "")}</span><span class="cap">${rows.length}</span></div>
      <div class="rows">${rows.join("")}</div>
    </div>`;
  }

  private catalogSection(ctrl: boolean): string {
    if (!ctrl) return "";
    return `
      <div class="zone dm-add">
        <div class="dm-store-hd">
          <div>
            <span class="cap">${ic("plus", 13)} Ajouter une marque ou un appareil</span>
            <small class="dm-store-sub" data-b="cat-count">${this.catalogLoaded ? `${this.catalog.length} marques compatibles · assistants officiels en français` : "Chargement du catalogue complet Home Assistant…"}</small>
          </div>
          <div class="dm-search-wrap">
            ${ic("search", 14)}
            <input class="dm-search" data-f="cat-q" type="search" value="${esc(this.query)}" placeholder="Rechercher : Blink, Atlantic, Hue, Nuki, Daikin, Tuya, Tapo…" autocomplete="off" spellcheck="false" />
          </div>
        </div>
        <div class="dm-pills" data-b="cat-pills">
          ${CATS.map(([k, lbl]) => `<button type="button" class="dm-pill${this.cat === k ? " on" : ""}" data-cat="${k}">${lbl}</button>`).join("")}
        </div>
        <div class="dm-store-grid" data-b="cat-grid"></div>
      </div>`;
  }

  private renderCatalogGrid(): void {
    const grid = this.root.querySelector<HTMLElement>('[data-b="cat-grid"]');
    if (!grid) return;
    const cnt = this.root.querySelector<HTMLElement>('[data-b="cat-count"]');
    if (cnt && this.catalogLoaded) {
      cnt.textContent = `${this.catalog.length} marques compatibles · assistants officiels en français`;
    }
    if (!this.catalogLoaded) {
      grid.innerHTML = this.catalogError
        ? `<div class="empty">${esc(this.catalogError)} <button type="button" class="btn sm" data-act="retry-cat" style="margin-left:8px">Réessayer</button></div>`
        : '<span class="empty">Chargement des 1 200+ marques Home Assistant…</span>';
      return;
    }

    const q = fold(this.query.trim());
    let filtered = this.catalog.filter((it) => {
      if (q) {
        return fold(`${it.name} ${it.domain} ${it.handler} ${it.categories.join(" ")}`).includes(q);
      }
      return matchesCat(it, this.cat);
    });

    if (q) {
      // Rank exact / prefix matches first
      filtered.sort((a, b) => {
        const an = fold(a.name), bn = fold(b.name);
        const as = an.startsWith(q) || a.domain.startsWith(q) ? 0 : 1;
        const bs = bn.startsWith(q) || b.domain.startsWith(q) ? 0 : 1;
        return as - bs || an.localeCompare(bn);
      });
    } else if (this.cat === "popular") {
      filtered.sort((a, b) => {
        const ai = POPULAR_DOMAINS.indexOf(a.domain);
        const bi = POPULAR_DOMAINS.indexOf(b.domain);
        return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
      });
    }

    const shown = filtered.slice(0, q ? 48 : 36);
    if (!shown.length) {
      grid.innerHTML = `<span class="empty">Aucune marque trouvée pour « ${esc(this.query)} ». Essayez un autre nom (ex. Tuya, Overkiz, Hue, Blink).</span>`;
      return;
    }

    grid.innerHTML = shown.map((it) => `
      <button type="button" class="dm-brand" data-flow="${esc(it.handler)}|${esc(it.name)}|${esc(it.domain)}">
        <span class="dm-b-ico">
          <img src="${esc(it.icon_url)}" alt="" loading="lazy" onerror="this.style.display='none'" />
          <span>${esc(it.name.slice(0, 1).toUpperCase())}</span>
        </span>
        <span class="dm-b-txt">
          <b>${esc(it.name)}</b>
          <small>${it.domain !== it.handler ? `via ${esc(it.handler)}` : esc(it.domain)}</small>
        </span>
        <span class="tag${it.is_local ? " on" : ""}">${it.is_local ? "Local" : "Cloud"}</span>
      </button>`).join("")
      + (filtered.length > shown.length ? `<div class="dm-more">+ ${filtered.length - shown.length} autres marques — affinez votre recherche ci-dessus.</div>` : "");
  }

  private onInput = (e: Event) => {
    const t = e.target as HTMLInputElement;
    if (t.matches('[data-f="cat-q"]')) {
      this.query = t.value;
      this.renderCatalogGrid();
    }
  };

  private onClick = async (e: Event) => {
    const t = e.target as HTMLElement;
    const pin = t.closest<HTMLElement>("[data-place]");
    if (pin) return this.pt?.arm(pin.dataset.place!);
    const catBtn = t.closest<HTMLButtonElement>("[data-cat]");
    if (catBtn) {
      this.cat = catBtn.dataset.cat as CatFilter;
      this.query = "";
      const inp = this.root.querySelector<HTMLInputElement>('[data-f="cat-q"]');
      if (inp) inp.value = "";
      this.root.querySelectorAll<HTMLButtonElement>("[data-cat]").forEach((b) => b.classList.toggle("on", b.dataset.cat === this.cat));
      this.renderCatalogGrid();
      return;
    }
    if (t.closest('[data-act="refresh"]')) {
      void loadHa();
      void this.fetchFrigate();
      say(this.root.querySelector('[data-b="msg"]'), "État des connecteurs actualisé ✓", "ok");
      return;
    }
    const rel = t.closest<HTMLButtonElement>("[data-reload-integ]");
    if (rel) {
      rel.disabled = true;
      say(this.root.querySelector('[data-b="msg"]'), "Relance du connecteur en cours…");
      const r = await send("POST", homeApi(S.homeId, `/ha/integrations/${encodeURIComponent(rel.dataset.reloadInteg!)}/reload`));
      rel.disabled = false;
      if (!r.ok) return say(this.root.querySelector('[data-b="msg"]'), r.error ?? "Échec relance", "err");
      say(this.root.querySelector('[data-b="msg"]'), "Connecteur relancé avec succès ✓", "ok");
      window.setTimeout(() => void loadHa(), 1500);
      return;
    }
    const frOff = t.closest<HTMLButtonElement>("[data-fr-off]");
    if (frOff) {
      frOff.disabled = true;
      const r = await send("PUT", homeApi(S.homeId, `/frigate/camera/${encodeURIComponent(frOff.dataset.frOff!)}`), { enabled: false });
      frOff.disabled = false;
      if (!r.ok) return say(this.root.querySelector('[data-b="msg"]'), r.error ?? "Échec Frigate", "err");
      say(this.root.querySelector('[data-b="msg"]'), "Frigate IA mis en veille · 0 % batterie ✓", "ok");
      void this.fetchFrigate();
      return;
    }
    const frWake = t.closest<HTMLButtonElement>("[data-fr-wake]");
    if (frWake) {
      const [fname, durS] = frWake.dataset.frWake!.split("|");
      const dur = Number(durS) || 45;
      frWake.disabled = true;
      const r = await send("POST", homeApi(S.homeId, `/frigate/camera/${encodeURIComponent(fname)}/wake`), { duration_sec: dur, reason: "Test Domotique" });
      frWake.disabled = false;
      if (!r.ok) return say(this.root.querySelector('[data-b="msg"]'), r.error ?? "Échec réveil Frigate", "err");
      say(this.root.querySelector('[data-b="msg"]'), `Frigate réveillée ${dur} s — rendormissement auto ensuite ✓`, "ok");
      void this.fetchFrigate();
      return;
    }
    const frEco = t.closest<HTMLButtonElement>("[data-fr-eco]");
    if (frEco) {
      frEco.disabled = true;
      const r = await send("PUT", homeApi(S.homeId, `/frigate/camera/${encodeURIComponent(frEco.dataset.frEco!)}`), { enabled: true, auto_sleep_min: 30 });
      frEco.disabled = false;
      if (!r.ok) return say(this.root.querySelector('[data-b="msg"]'), r.error ?? "Échec Frigate", "err");
      say(this.root.querySelector('[data-b="msg"]'), "Frigate IA activée pour 30 min (mode éco batterie) ✓", "ok");
      window.setTimeout(() => void this.fetchFrigate(), 5000);
      return;
    }
    const fl = t.closest<HTMLElement>("[data-flow]");
    if (fl) {
      const [handler, name, domain] = fl.dataset.flow!.split("|");
      return void this.flow.open(handler, name, domain || handler);
    }
    const del = t.closest<HTMLButtonElement>("[data-del-integ]");
    if (del) {
      del.disabled = true;
      const r = await send("DELETE", homeApi(S.homeId, `/ha/integrations/${encodeURIComponent(del.dataset.delInteg!)}`));
      del.disabled = false;
      if (!r.ok) return say(this.root.querySelector('[data-b="msg"]'), r.error ?? "Échec", "err");
      return void loadHa();
    }
    const btn = t.closest<HTMLButtonElement>("[data-toggle],[data-lock],[data-temp],[data-hvac]");
    if (!btn || !canManage()) return;
    let body: { domain: string; service: string; entity_id: string; data?: Record<string, unknown> };
    if (btn.dataset.toggle) {
      const [domain, entity_id] = btn.dataset.toggle.split("|");
      body = { domain, service: "toggle", entity_id };
    } else if (btn.dataset.lock) {
      const [entity_id, service] = btn.dataset.lock.split("|");
      body = { domain: "lock", service, entity_id };
    } else if (btn.dataset.temp) {
      const [entity_id, temp] = btn.dataset.temp.split("|");
      body = { domain: "climate", service: "set_temperature", entity_id, data: { temperature: Number(temp) } };
    } else {
      const [entity_id, hvac_mode] = btn.dataset.hvac!.split("|");
      body = { domain: "climate", service: "set_hvac_mode", entity_id, data: { hvac_mode } };
    }
    btn.disabled = true;
    const r = await send("POST", homeApi(S.homeId, "/ha/service"), body);
    btn.disabled = false;
    if (!r.ok) return say(this.root.querySelector('[data-b="msg"]'), r.error ?? "Commande refusée", "err");
    window.setTimeout(() => loadHa(), 500);
  };
}
