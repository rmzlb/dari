/* Settings · Maison: identity, address → real building model (IGN BD TOPO) with live twin preview, Home Assistant link. */
import { homeApi, send } from "./api";
import { area, centroid, sunPosition, type P2 } from "./geometry";
import { activeHome, canManage, loadHa, loadHomes, loadWeather, S, switchHome } from "./store";
import { GENERIC_HOUSE, modelFromHome, Twin, type TwinModel } from "./twin";
import type { Building, HomePublic, ModelLookup } from "./types";
import { esc, ic, nf, say, val } from "./ui";

const NEIGHBOR_RADIUS_M = 45;
const MAX_NEIGHBORS = 24;
const PROVIDERS: [string, string][] = [["trv_greenalp", "TRV · GEG / GreenAlp"], ["trv_edf", "TRV · EDF"], ["custom", "Personnalisé"]];
const KVA = [3, 6, 9, 12, 15, 18, 24, 30, 36];

const dist = (a: P2, b: P2) => Math.hypot(a[0] - b[0], a[1] - b[1]);

/** Same selection as the server (geo::model_from): neighbours by centroid distance, in lookup order. */
function nearby(lk: ModelLookup, idx: number): Building[] {
  const c = centroid(lk.buildings[idx].ring);
  return lk.buildings.filter((b, i) => i !== idx && dist(centroid(b.ring), c) <= NEIGHBOR_RADIUS_M).slice(0, MAX_NEIGHBORS);
}

function preview(lk: ModelLookup, idx: number | null): TwinModel {
  if (idx == null) return GENERIC_HOUSE;
  const b = lk.buildings[idx], [cx, cy] = centroid(b.ring);
  const shift = (r: P2[]): P2[] => r.map(([x, y]) => [x - cx, y - cy]);
  return { ring: shift(b.ring), height: b.height_m, levels: b.levels, neighbors: nearby(lk, idx).map((n) => ({ ring: shift(n.ring), height: n.height_m })), generic: false };
}

function describe(b: Building | null | undefined, generic: boolean): string {
  if (generic || !b) return "Maison générique 10 × 7 m";
  return [`${nf(b.area_m2)} m²`, b.levels ? `${b.levels} niveau${b.levels > 1 ? "x" : ""}` : "", `${nf(b.height_m, 1)} m`, b.usage].filter(Boolean).join(" · ");
}

function describeSaved(h: HomePublic): string {
  const m = h.model;
  return m ? describe({ ring: m.ring, height_m: m.height_m, levels: m.levels, usage: m.usage, area_m2: Math.abs(area(m.ring)), dist_m: 0 }, false) : describe(null, true);
}

function planSVG(lk: ModelLookup, sel: number | null): string {
  const pts = lk.buildings.flatMap((b) => b.ring).concat([[0, 0]]);
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]), pad = 4;
  const x0 = Math.min(...xs) - pad, x1 = Math.max(...xs) + pad, y0 = Math.min(...ys) - pad, y1 = Math.max(...ys) + pad;
  const poly = (b: Building, i: number) => `<polygon data-i="${i}" class="${i === sel ? "sel" : ""}${i === lk.suggested ? " sug" : ""}" points="${b.ring.map(([x, y]) => `${x.toFixed(1)},${(-y).toFixed(1)}`).join(" ")}"><title>${esc(describe(b, false))}</title></polygon>`;
  return `<svg class="plan-svg" viewBox="${x0.toFixed(1)} ${(-y1).toFixed(1)} ${(x1 - x0).toFixed(1)} ${(y1 - y0).toFixed(1)}" role="img" aria-label="Plan des bâtiments autour de l’adresse. Cliquer pour choisir.">
    ${lk.buildings.map(poly).join("")}
    <circle cx="0" cy="0" r="${((x1 - x0) / 90).toFixed(2)}" class="pt"/>
  </svg>`;
}

/** The built-in hub serves every home that has no Home Assistant of its own. */
function haState(h: HomePublic): string {
  const ha = S.ha[h.id];
  if (!ha) return h.ha_configured ? "…" : "non connecté";
  if (ha.reachable) return ha.is_builtin_hub ? "hub intégré" : `connecté · ${esc(ha.version ?? "")}`;
  return ha.configured ? "injoignable" : "non connecté";
}

export class HomeSettings {
  private twin: Twin | null = null;
  private lookup: ModelLookup | null = null;
  private sel: number | null = null;
  private generic = false;
  private confirmDelete = false;

  constructor(private root: HTMLElement) {
    root.addEventListener("click", this.onClick);
    root.addEventListener("keydown", this.onKey);
    this.render();
  }

  /** Home Assistant status arrives after the first paint; update it without redrawing the lookup. */
  refreshHa(): void {
    const h = activeHome(), el = this.root.querySelector('[data-b="ha-state"]');
    if (h && el) el.innerHTML = haState(h);
  }

  destroy(): void {
    this.twin?.destroy();
    this.twin = null;
    this.root.removeEventListener("click", this.onClick);
    this.root.removeEventListener("keydown", this.onKey);
  }

  render(): void {
    const h = activeHome();
    if (!h) return;
    const edit = canManage();
    this.twin?.destroy();
    this.root.innerHTML = `
      <div class="set-grid">
        <div class="zone set-model">
          <div class="dt-h"><span class="cap">${ic("home", 14)} Adresse et modèle</span><span class="cap" data-b="src">${h.model ? "IGN BD TOPO" : "générique"}</span></div>
          ${edit ? `<div class="addr"><input data-f="address" value="${esc(h.address ?? "")}" placeholder="N° et rue, ville" autocomplete="street-address" aria-label="Adresse de la maison" />
            <button type="button" class="btn pri" data-act="lookup">${ic("search", 14)} Chercher</button></div>` : `<p class="s">${esc(h.address || "Adresse non renseignée")}</p>`}
          <div class="model-row">
            <div class="plan" data-b="plan"><span class="empty">${edit ? "Entrez l’adresse : les bâtiments autour s’affichent ici, cliquez sur le vôtre." : ""}</span></div>
            <div class="preview" data-b="preview"></div>
          </div>
          <div class="pick"><span data-b="pick">${esc(describeSaved(h))}</span>
            ${edit ? `<span class="acts" data-b="pick-acts" hidden><button type="button" class="btn sm" data-act="generic" aria-pressed="false">Modèle générique</button><button type="button" class="btn sm pri" data-act="save-model">Enregistrer</button></span>` : ""}</div>
          <span class="msg" data-b="model-msg"></span>
        </div>
        <div class="set-col">
          <div class="zone">
            <div class="dt-h"><span class="cap">Maison</span></div>
            ${edit ? `<div class="form">
              <label>Nom<input data-f="name" value="${esc(h.name)}" /></label>
              <label>Ville<input data-f="city" value="${esc(h.city)}" placeholder="météo locale" /></label>
              <label>Puissance<select data-f="kva">${KVA.map((k) => `<option value="${k}"${k === h.power_kva ? " selected" : ""}>${k} kVA</option>`).join("")}</select></label>
              <label>Fournisseur<select data-f="prov">${PROVIDERS.map(([v, l]) => `<option value="${v}"${v === h.tariff_provider ? " selected" : ""}>${l}</option>`).join("")}</select></label>
              <div class="acts"><button type="button" class="btn pri" data-act="save-home">Enregistrer</button><span class="msg" data-b="home-msg"></span></div>
            </div>` : `<div class="kv"><div><span>Nom</span><b>${esc(h.name)}</b></div><div><span>Puissance</span><b>${h.power_kva}<small>kVA</small></b></div><div><span>Rôle</span><b>${esc(h.my_role)}</b></div></div>`}
          </div>
          <div class="zone">
            <div class="dt-h"><span class="cap">${ic("plug", 14)} Home Assistant</span><span class="cap" data-b="ha-state">${haState(h)}</span></div>
            ${edit ? `<div class="form">
              <label class="wide">URL<input data-f="ha-url" value="${esc(h.ha_url ?? "")}" placeholder="vide = hub intégré · http://100.x.y.z:8123" autocomplete="off" spellcheck="false" /></label>
              <label class="wide">Jeton longue durée<input data-f="ha-tok" type="password" placeholder="${h.ha_configured ? "inchangé si vide" : "Profil HA → Sécurité → Jetons"}" autocomplete="off" /></label>
              <div class="acts"><button type="button" class="btn pri" data-act="save-ha">Tester et connecter</button><span class="msg" data-b="ha-msg"></span></div>
            </div>` : ""}
          </div>
          ${h.my_role === "owner" && !h.is_primary ? `<div class="zone danger"><div class="dt-h"><span class="cap">Zone sensible</span></div>
            <button type="button" class="btn del" data-act="delete">${this.confirmDelete ? `Confirmer : supprimer « ${esc(h.name)} »` : "Supprimer cette maison"}</button><span class="msg" data-b="del-msg"></span></div>` : ""}
        </div>
      </div>`;
    this.twin = new Twin(this.root.querySelector<HTMLElement>('[data-b="preview"]')!);
    this.twin.setModel(this.lookup ? preview(this.lookup, this.generic ? null : this.sel) : modelFromHome(h));
    this.frame();
    if (this.lookup) this.renderPick();
  }

  /** Shape preview: no consumption drawn, real sun at the (looked-up) location. */
  private frame(): void {
    const h = activeHome(), p = this.lookup?.point ?? h;
    if (!h || !this.twin) return;
    const sun = p && (p.lat || p.lon) ? sunPosition(Date.now() / 1000, p.lat, p.lon) : { alt: -90, dir: [0, 0, 1] as [number, number, number] };
    this.twin.setFrame({ consKw: null, prodKw: 0, gridKw: 0, talonKw: null, refKw: null, capKw: h.power_kva || 6, sun, hasSolar: h.is_primary });
  }

  private renderPick(): void {
    const lk = this.lookup;
    if (!lk) return;
    const plan = this.root.querySelector<HTMLElement>('[data-b="plan"]');
    if (plan) plan.innerHTML = lk.buildings.length ? planSVG(lk, this.generic ? null : this.sel) : `<span class="empty">Aucun bâtiment IGN trouvé ici : le modèle générique sera utilisé.</span>`;
    const b = this.sel == null ? null : lk.buildings[this.sel];
    const pick = this.root.querySelector('[data-b="pick"]');
    if (pick) pick.textContent = `${lk.point.label} · ${describe(b, this.generic || !b)}`;
    const acts = this.root.querySelector<HTMLElement>('[data-b="pick-acts"]');
    if (acts) acts.hidden = false;
    this.root.querySelector('[data-act="generic"]')?.setAttribute("aria-pressed", String(this.generic || !b));
    this.twin?.setModel(preview(lk, this.generic ? null : this.sel));
    this.frame();
  }

  private onKey = (e: KeyboardEvent) => {
    if (e.key === "Enter" && (e.target as HTMLElement).matches('[data-f="address"]')) {
      e.preventDefault();
      this.runLookup();
    }
  };

  private onClick = (e: Event) => {
    const t = e.target as Element;
    const poly = t.closest<SVGPolygonElement>("polygon[data-i]");
    if (poly && this.lookup) {
      this.sel = Number(poly.dataset.i);
      this.generic = false;
      return this.renderPick();
    }
    const act = t.closest<HTMLElement>("[data-act]")?.dataset.act;
    if (act === "lookup") this.runLookup();
    else if (act === "generic") {
      this.generic = !this.generic;
      this.renderPick();
    } else if (act === "save-model") this.saveModel();
    else if (act === "save-home") this.saveHome();
    else if (act === "save-ha") this.saveHa();
    else if (act === "delete") this.deleteHome();
  };

  private async runLookup(): Promise<void> {
    const h = activeHome(), msg = this.root.querySelector('[data-b="model-msg"]'), address = val(this.root, '[data-f="address"]');
    if (!h || address.length < 5) return say(msg, "Adresse trop courte", "err");
    say(msg, "Recherche IGN…");
    const r = await send<ModelLookup>("POST", homeApi(h.id, "/model/lookup"), { address });
    if (!r.ok || !r.data) return say(msg, r.error ?? "Adresse introuvable", "err");
    this.lookup = r.data;
    this.sel = r.data.suggested;
    this.generic = r.data.suggested == null;
    say(msg, r.data.suggested == null ? "Choisissez votre bâtiment sur le plan" : "Bâtiment suggéré en surbrillance · cliquez un autre si besoin", "ok");
    this.renderPick();
  }

  private async saveModel(): Promise<void> {
    const h = activeHome(), lk = this.lookup, msg = this.root.querySelector('[data-b="model-msg"]');
    if (!h || !lk) return;
    const idx = this.generic ? null : this.sel;
    const building = idx == null ? null : lk.buildings[idx];
    const buildings = idx == null ? [] : [lk.buildings[idx], ...nearby(lk, idx)];
    say(msg, "Enregistrement…");
    const r = await send<HomePublic>("PUT", homeApi(h.id, "/model"), { address: lk.point.label, city: lk.point.city, lat: lk.point.lat, lon: lk.point.lon, building, buildings });
    if (!r.ok) return say(msg, r.error ?? "Échec", "err");
    this.lookup = null;
    await loadHomes();
    say(this.root.querySelector('[data-b="model-msg"]'), "Modèle enregistré", "ok");
  }

  private async saveHome(): Promise<void> {
    const h = activeHome(), msg = this.root.querySelector('[data-b="home-msg"]');
    if (!h) return;
    const name = val(this.root, '[data-f="name"]');
    if (!name) return say(msg, "Nom requis", "err");
    const city = val(this.root, '[data-f="city"]');
    const body = { name, power_kva: Number(val(this.root, '[data-f="kva"]')), tariff_provider: val(this.root, '[data-f="prov"]'), ...(city && city !== h.city ? { city } : {}) };
    const r = await send("PUT", homeApi(h.id), body);
    if (!r.ok) return say(msg, r.error ?? "Échec", "err");
    await loadHomes();
    if (body.city) void loadWeather();
    say(this.root.querySelector('[data-b="home-msg"]'), "Enregistré", "ok");
  }

  private async saveHa(): Promise<void> {
    const h = activeHome(), msg = this.root.querySelector('[data-b="ha-msg"]');
    if (!h) return;
    const ha_url = val(this.root, '[data-f="ha-url"]'), ha_token = val(this.root, '[data-f="ha-tok"]');
    if (!ha_url && !h.ha_url) return say(msg, "URL requise", "err");
    say(msg, ha_url ? "Test de connexion…" : "Retour au hub intégré…");
    const r = await send<{ ok: boolean; message: string }>("PUT", homeApi(h.id, "/ha"), { ha_url, ha_token: ha_token || undefined });
    if (!r.ok || !r.data?.ok) return say(msg, r.data?.message ?? r.error ?? "Connexion échouée", "err");
    await Promise.all([loadHomes(), loadHa(h.id)]);
    say(this.root.querySelector('[data-b="ha-msg"]'), r.data.message, "ok");
  }

  private async deleteHome(): Promise<void> {
    const h = activeHome();
    if (!h) return;
    if (!this.confirmDelete) {
      this.confirmDelete = true;
      const b = this.root.querySelector('[data-act="delete"]');
      if (b) b.textContent = `Confirmer : supprimer « ${h.name} »`;
      return;
    }
    const r = await send("DELETE", homeApi(h.id));
    if (!r.ok) return say(this.root.querySelector('[data-b="del-msg"]'), r.error ?? "Échec", "err");
    this.confirmDelete = false;
    await loadHomes();
    const primary = S.homes.find((x) => x.is_primary) ?? S.homes[0];
    if (primary) switchHome(primary.id);
  }
}
