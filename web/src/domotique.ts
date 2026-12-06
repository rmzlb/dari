/* Home automation page (Home Assistant): climate first, then lights, locks and sensors with direct controls. */
import { homeApi, send } from "./api";
import { HaFlow } from "./ha-flow";
import { activeHa, activeHome, canManage, loadHa, S, type Page, type Topic } from "./store";
import type { HaEntity, HaOverview } from "./types";
import { esc, ic, nf, say, val } from "./ui";

/* Drivers offered first; any other Home Assistant integration can be typed by its domain. */
const CATALOG: [handler: string, name: string, tag: string][] = [
  ["melcloud", "Mitsubishi MELCloud", "Climat"], ["daikin", "Daikin", "Climat"], ["overkiz", "Atlantic · Somfy", "Climat"],
  ["tado", "Tado°", "Climat"], ["netatmo", "Netatmo", "Climat"], ["tuya", "Tuya · SmartLife", "Prises"],
  ["hue", "Philips Hue", "Éclairage"], ["shelly", "Shelly", "Énergie"], ["tplink", "TP-Link Tapo · Kasa", "Prises"],
  ["nuki", "Nuki", "Serrure"], ["blink", "Amazon Blink", "Caméras"], ["reolink", "Reolink", "Caméras"],
];

export class DomotiquePage implements Page {
  private root!: HTMLElement;
  private timer = 0;
  private flow!: HaFlow;

  mount(root: HTMLElement): void {
    this.root = root;
    root.innerHTML = `
      <section class="dm">
        <div class="nw-top">
          <div class="en-hero"><div class="cap" data-b="hcap">Domotique</div><div class="hero" data-b="hero"><span class="na">—</span></div><div class="stats" data-b="stats"></div></div>
          <div data-b="side"></div>
        </div>
        <div data-b="body"></div>
        <span class="msg" data-b="msg"></span>
      </section>`;
    root.addEventListener("click", this.onClick);
    this.flow = new HaFlow(S.homeId, () => loadHa());
    this.timer = window.setInterval(() => loadHa(), 30_000);
    loadHa();
    this.render();
  }

  update(t: Topic): void {
    if (t === "ha" || t === "home" || t === "homes") this.render();
  }

  unmount(): void {
    clearInterval(this.timer);
    this.flow.destroy();
    this.root.removeEventListener("click", this.onClick);
  }

  private set(k: string, html: string): void {
    const el = this.root.querySelector(`[data-b="${k}"]`);
    if (el) el.innerHTML = html;
  }

  private render(): void {
    const ha = activeHa(), home = activeHome(), ctrl = canManage();
    if (!ha?.configured || !ha.reachable) {
      this.set("hcap", `Domotique · ${esc(home?.name ?? "")}`);
      this.set("hero", '<span class="na">—</span>');
      this.set("stats", "");
      this.set("side", ha?.configured ? `<div class="lit nw-alert"><span class="cap">${ic("alert", 14)} Home Assistant injoignable</span><span class="s">${esc(ha.error ?? "")}</span></div>` : "");
      this.set("body", ctrl ? `<a class="cta" href="#settings/maison">${ic("plug", 15)}<span>${ha?.configured ? "Vérifier la connexion" : "Connecter Home Assistant"}</span></a>` : `<span class="empty">Home Assistant non connecté</span>`);
      return;
    }
    const clim = ha.climates[0], lights = ha.switches_lights, on = lights.filter((x) => x.state === "on").length;
    const locked = ha.locks.filter((x) => x.state === "locked").length;
    const source = ha.is_builtin_hub ? "hub intégré" : `Home Assistant ${esc(ha.version ?? "")}`;
    this.set("hcap", clim ? `${esc(clim.name)} · cible ${clim.target_temp == null ? "—" : nf(clim.target_temp, 1) + " °C"}` : `Domotique · ${source}`);
    this.set("hero", clim ? `${nf(clim.current_temp, 1)}<span class="u">°C</span>` : lights.length ? `${on}<span class="u">/ ${lights.length} allumées</span>` : '<span class="na">—</span>');
    this.set("stats", [
      `<div class="st-i"><span class="cap">Lumières</span><b>${on}<small>/ ${lights.length}</small></b></div>`,
      `<div class="st-i"><span class="cap">Serrures</span><b class="${ha.locks.length && locked < ha.locks.length ? "alr" : ""}">${locked}<small>/ ${ha.locks.length}</small></b></div>`,
      `<div class="st-i"><span class="cap">Capteurs</span><b>${ha.sensors.length}</b></div>`,
      `<div class="st-i"><span class="cap">Puissance</span><b>${ha.power_w == null ? "—" : nf(ha.power_w)}<small>W</small></b></div>`,
    ].join(""));
    this.set("side", "");
    const climate = (c: HaEntity) => `<div class="zone dv">
      <span class="cap">${ic("thermo", 13)} ${esc(c.name)}</span>
      <b class="big">${nf(c.current_temp, 1)}<small>°C</small></b>
      <span class="s">${esc(c.state)} · cible ${c.target_temp == null ? "—" : nf(c.target_temp, 1) + " °C"}</span>
      ${ctrl && c.target_temp != null ? `<span class="acts">
        <button type="button" class="btn sm" data-temp="${esc(c.entity_id)}|${(c.target_temp - 0.5).toFixed(1)}" aria-label="Baisser">−</button>
        <button type="button" class="btn sm" data-temp="${esc(c.entity_id)}|${(c.target_temp + 0.5).toFixed(1)}" aria-label="Monter">+</button>
        <button type="button" class="btn sm" data-hvac="${esc(c.entity_id)}|${c.state === "off" ? "heat" : "off"}">${c.state === "off" ? "Allumer" : "Éteindre"}</button></span>` : ""}
    </div>`;
    const lock = (l: HaEntity) => `<div class="zone dv${l.state === "locked" ? "" : " warn"}">
      <span class="cap">${ic("lock", 13)} ${esc(l.name)}</span>
      <b>${l.state === "locked" ? "Verrouillée" : esc(l.state)}</b>
      ${ctrl ? `<span class="acts"><button type="button" class="btn sm${l.state === "locked" ? "" : " pri"}" data-lock="${esc(l.entity_id)}|${l.state === "locked" ? "unlock" : "lock"}">${l.state === "locked" ? "Déverrouiller" : "Verrouiller"}</button></span>` : ""}
    </div>`;
    const sw = (x: HaEntity) => `<button type="button" class="sw${x.state === "on" ? " on" : ""}" ${ctrl ? `data-toggle="${esc(x.domain)}|${esc(x.entity_id)}"` : "disabled"} aria-pressed="${x.state === "on"}">
      ${ic(x.domain === "light" ? "bulb" : "plug", 15)}<span>${esc(x.name)}</span><small>${x.state === "on" ? (x.brightness_pct != null ? `${x.brightness_pct} %` : "on") : "off"}</small></button>`;
    this.set("body", `
      ${ha.climates.length || ha.locks.length ? `<div class="dv-grid">${ha.climates.map(climate).join("")}${ha.locks.map(lock).join("")}</div>` : ""}
      <div class="dm-grid">
        <div class="zone"><div class="dt-h"><span class="cap">Lumières et prises</span><span class="cap">${on} / ${lights.length}</span></div>
          <div class="sws">${lights.map(sw).join("") || `<span class="empty">Aucune</span>`}</div></div>
        <div class="zone"><div class="dt-h"><span class="cap">Capteurs</span></div>
          <div class="rows">${ha.sensors.slice(0, 40).map((s) => `<div class="row"><span class="nm">${esc(s.name)}</span><b class="m">${esc(s.state)}${s.unit ? ` ${esc(s.unit)}` : ""}</b></div>`).join("") || `<span class="empty">Aucun</span>`}</div></div>
      </div>
      ${this.integrations(ha, ctrl)}`);
  }

  /** Connected integrations, then (owners and admins) the drivers to add. */
  private integrations(ha: HaOverview, ctrl: boolean): string {
    const list = ha.integrations ?? [];
    const rows = list.map((i) => `<div class="row"><span class="nm">${esc(i.title)}<small>${esc(i.domain)}</small></span>${ctrl ? `<button type="button" class="btn sm" data-del-integ="${esc(i.entry_id)}">Déconnecter</button>` : '<span class="tag">connecté</span>'}</div>`).join("");
    const linked = list.length ? `<div class="zone dm-add"><div class="dt-h"><span class="cap">${ic("plug", 13)} Intégrations</span><span class="cap">${list.length}</span></div><div class="rows">${rows}</div></div>` : "";
    if (!ctrl) return linked;
    return `${linked}<div class="zone dm-add">
      <div class="dt-h"><span class="cap">${ic("plus", 13)} Ajouter un équipement</span>
        <span class="dm-other"><input data-f="domain" placeholder="autre : sonos, ring…" autocomplete="off" spellcheck="false" aria-label="Autre intégration Home Assistant" /><button type="button" class="btn sm" data-flow-custom>Connecter</button></span></div>
      <div class="dm-cat">${CATALOG.map(([h, n, t]) => `<button type="button" class="dm-card" data-flow="${h}|${esc(n)}"><b>${esc(n)}</b><span class="tag">${t}</span></button>`).join("")}</div>
    </div>`;
  }

  private onClick = async (e: Event) => {
    const t = e.target as HTMLElement;
    const fl = t.closest<HTMLElement>("[data-flow]");
    if (fl) {
      const [handler, name] = fl.dataset.flow!.split("|");
      return void this.flow.open(handler, name);
    }
    if (t.closest("[data-flow-custom]")) {
      const domain = val(this.root, '[data-f="domain"]').toLowerCase();
      if (domain) void this.flow.open(domain, domain);
      return;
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
