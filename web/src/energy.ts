/* Energy page: live reading next to the twin, deviations vs last year, then history, comparator and detail. */
import { getJSON, homeApi } from "./api";
import { Comparator } from "./compare";
import { detailSkeleton, renderDetail, renderHeat } from "./energy-detail";
import { sunPosition, type P3 } from "./geometry";
import { HistoryExplorer, type HoverPoint } from "./history";
import { activeHa, activeHome, activeWeather, isPrimary, loadHa, S, type Page, type Topic } from "./store";
import { modelFromHome, Twin } from "./twin";
import type { Comparison, EnergySummary, HeatmapResponse, Metric, Unit } from "./types";
import { chip, dayShort, delta, esc, fullDate, hm, ic, isoDay, kwh, nf } from "./ui";

const UNIT_CAP: Record<Unit, string> = { day: "Jour", week: "Semaine", month: "Mois", year: "Année" };
const NIGHT: { alt: number; dir: P3 } = { alt: -90, dir: [0, 0, 1] };

function power(w: number | null | undefined): { n: string; u: string } {
  if (w == null || !Number.isFinite(w)) return { n: "—", u: "" };
  const a = Math.abs(w);
  return a >= 1000 ? { n: nf(w / 1000, a >= 10000 ? 1 : 2), u: "kW" } : { n: nf(Math.round(w)), u: "W" };
}
/** Hero power reading; a quiet dash when the source has no value. */
const heroPower = (w: number | null | undefined): string => {
  const p = power(w);
  return p.u ? `${p.n}<span class="u">${p.u}</span>` : '<span class="na">—</span>';
};
const stat = (cap: string, w: number | null | undefined, cls = "", extra = "") => {
  const p = power(w);
  return `<div class="st-i"><span class="cap">${cap}</span><b class="${cls}">${p.n}${p.u ? `<small>${p.u}</small>` : ""}</b>${extra}</div>`;
};

export class EnergyPage implements Page {
  private root!: HTMLElement;
  private twin: Twin | null = null;
  private hist: HistoryExplorer | null = null;
  private cmp: Comparator | null = null;
  private summary: EnergySummary | null = null;
  private metric: Metric = "cons";
  private hover: HoverPoint | null = null;
  private timers: number[] = [];
  private primary = true;

  mount(root: HTMLElement): void {
    this.root = root;
    this.primary = isPrimary();
    root.innerHTML = `
      <section class="en">
        <div class="en-top">
          <div class="en-hero">
            <div class="cap" data-b="hcap">Conso</div>
            <div class="hero" data-b="hero"><span class="na">—</span></div>
            <div class="stats" data-b="stats"></div>
          </div>
          <div class="en-twin" data-b="twin"></div>
          ${this.primary ? `<div class="en-gaps">
            <div class="gp-h"><span class="cap">Vs l’an dernier</span>
              <div class="seg" role="group" aria-label="Mesure"><button type="button" data-metric="cons">Conso</button><button type="button" data-metric="prod">Production</button></div>
            </div>
            <div class="gp-grid" data-b="gaps">${(["day", "week", "month", "year"] as Unit[]).map((u) => `<div class="gp zone sk"><span class="cap">${UNIT_CAP[u]}</span><b>—</b></div>`).join("")}</div>
          </div>` : `<div class="en-gaps" data-b="side"></div>`}
        </div>
        ${this.primary ? `
        <div class="zone en-hist" data-b="hist"></div>
        <div class="zone en-cmp" data-b="cmp"></div>
        <div class="en-detail" data-b="detail">${detailSkeleton()}</div>` : ""}
      </section>`;
    this.twin = new Twin(root.querySelector<HTMLElement>('[data-b="twin"]')!);
    this.twin.setModel(modelFromHome(activeHome()));
    root.addEventListener("click", this.onClick);
    if (this.primary) {
      const id = S.homeId;
      this.hist = new HistoryExplorer(root.querySelector<HTMLElement>('[data-b="hist"]')!, id, (h) => this.onHover(h));
      this.cmp = new Comparator(root.querySelector<HTMLElement>('[data-b="cmp"]')!, id, isoDay(Date.now() / 1000), (m) => this.setMetric(m));
      this.setMetric(this.metric);
      this.loadSummary();
      this.loadHeat();
      this.timers.push(window.setInterval(() => { this.loadSummary(); this.hist?.refreshIfLive(); }, 300_000));
      this.timers.push(window.setInterval(() => this.loadHeat(), 600_000));
    } else {
      this.timers.push(window.setInterval(() => loadHa(), 30_000));
    }
    this.renderLive();
  }

  update(t: Topic): void {
    if (t === "snap" || t === "ha" || t === "weather" || t === "tariffs") this.renderLive();
    if (t === "snap" && this.primary && S.snap) renderDetail(this.root, S.snap);
    if (t === "homes") this.twin?.setModel(modelFromHome(activeHome()));
  }

  unmount(): void {
    this.timers.forEach(clearInterval);
    this.timers = [];
    this.twin?.destroy();
    this.hist?.destroy();
    this.cmp?.destroy();
    this.twin = this.hist = this.cmp = null;
    this.root.removeEventListener("click", this.onClick);
  }

  private onClick = (e: Event) => {
    const t = e.target as HTMLElement;
    const m = t.closest<HTMLElement>(".en-gaps [data-metric]");
    if (m) return this.setMetric(m.dataset.metric as Metric);
    const g = t.closest<HTMLElement>("[data-gap]");
    if (g) this.cmp?.focus(g.dataset.gap as Unit);
  };

  private setMetric(m: Metric): void {
    this.metric = m;
    this.root.querySelectorAll<HTMLElement>(".en-gaps [data-metric]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.metric === m)));
    this.hist?.setMetric(m);
    this.cmp?.setMetric(m);
    this.renderGaps();
  }

  private async loadSummary(): Promise<void> {
    const s = await getJSON<EnergySummary>(homeApi(S.homeId, "/energy/summary"));
    if (!s?.available || !this.twin) return;
    this.summary = s;
    this.renderGaps();
    this.renderLive();
  }

  private async loadHeat(): Promise<void> {
    const h = await getJSON<HeatmapResponse>("/api/heatmap");
    if (this.twin) renderHeat(this.root, h);
  }

  private onHover(h: HoverPoint | null): void {
    this.hover = h;
    this.renderLive();
  }

  private sunAt(ts: number) {
    const h = activeHome();
    return h && (h.lat || h.lon) ? sunPosition(ts, h.lat, h.lon) : NIGHT;
  }

  private hasSolar(): boolean {
    const snap = S.snap;
    return (snap?.enphase.inverters?.length ?? 0) > 0 || !!snap?.sources.enphase_configured;
  }

  private capKw(): number {
    return activeHome()?.power_kva || S.snap?.settings.power_kva || 9;
  }

  private set(k: string, html: string): void {
    const el = this.root.querySelector(`[data-b="${k}"]`);
    if (el) el.innerHTML = html;
  }

  private renderLive(): void {
    if (!this.twin) return;
    if (this.hover) return this.renderHover(this.hover);
    if (this.primary) this.renderPrimary();
    else this.renderSecondary();
  }

  private renderPrimary(): void {
    const snap = S.snap, en = snap?.enphase, now = Date.now() / 1000;
    const cons = en?.consumption_w ?? null, prod = en?.production_w ?? null, net = en?.net_w ?? null;
    const sm = this.summary, talon = sm?.talon.now_kw ?? null, ref = sm?.ref_hour_kw ?? null;
    const offline = !!snap && (cons == null || !!en?.stale || !en?.info.reachable), late = !!snap && now - snap.ts > 180;
    this.set("hcap", snap ? `Conso · ${offline ? '<span class="alr">Enphase hors ligne</span>' : late ? '<span class="alr">flux interrompu</span>' : hm(snap.ts)}` : "Conso");
    this.set("hero", heroPower(cons));
    const talonChip = sm?.talon.ref_kw != null && talon != null ? chip(delta(talon, sm.talon.ref_kw, "cons")) : "";
    const exporting = net != null && net < 0;
    this.set("stats", [
      stat("Soleil", prod, prod != null && prod >= 30 ? "sol" : ""),
      stat(exporting ? "Export" : "Réseau", net == null ? null : Math.abs(net), net != null && net < -30 ? "sol" : ""),
      stat("Talon nuit", talon == null ? null : talon * 1000, "", talonChip),
      stat("Il y a un an", ref == null ? null : ref * 1000, "ref"),
    ].join(""));
    this.twin!.setFrame({
      consKw: cons == null ? null : cons / 1000, prodKw: (prod ?? 0) / 1000, gridKw: (net ?? 0) / 1000,
      talonKw: talon, refKw: ref, capKw: this.capKw(), sun: this.sunAt(snap?.ts ?? now), hasSolar: this.hasSolar(),
    });
  }

  private renderHover(h: HoverPoint): void {
    const { p, o, step } = h, hours = Math.max(p.hours, 1e-6);
    const mid = step === "1d" ? p.ts + 12 * 3600 : step === "1mo" ? p.ts + 15 * 86400 : p.ts + (hours * 3600) / 2;
    const title = step === "1mo" ? new Intl.DateTimeFormat("fr-FR", { month: "long", year: "numeric", timeZone: "Europe/Paris" }).format(p.ts * 1000)
      : step === "1d" ? fullDate(p.ts) : `${dayShort(p.ts)} · ${hm(p.ts)}`;
    const cons = (p.cons_kwh / hours) * 1000, prod = (p.prod_kwh / hours) * 1000, net = ((p.import_kwh - p.export_kwh) / hours) * 1000;
    const ref = o ? (o.cons_kwh / Math.max(o.hours, 1e-6)) * 1000 : null;
    this.set("hcap", `Moyenne · ${esc(title)}`);
    this.set("hero", heroPower(cons));
    this.set("stats", [
      stat("Soleil", prod, prod >= 30 ? "sol" : ""),
      stat(net < 0 ? "Export" : "Réseau", Math.abs(net), net < -30 ? "sol" : ""),
      `<div class="st-i"><span class="cap">Énergie</span><b>${kwh(p.cons_kwh)}<small>kWh</small></b></div>`,
      stat("Il y a un an", ref, "ref", ref != null ? chip(delta(cons, ref, "cons")) : ""),
    ].join(""));
    this.twin!.setFrame({
      consKw: cons / 1000, prodKw: prod / 1000, gridKw: net / 1000, talonKw: this.summary?.talon.now_kw ?? null,
      refKw: ref == null ? null : ref / 1000, capKw: this.capKw(), sun: this.sunAt(mid), hasSolar: this.hasSolar(),
    });
  }

  private renderSecondary(): void {
    const ha = activeHa(), w = activeWeather(), home = activeHome(), now = Date.now() / 1000;
    const pw = ha?.power_w ?? null;
    this.set("hcap", ha?.configured ? `Conso · ${ha.reachable ? "Home Assistant" : '<span class="alr">Home Assistant injoignable</span>'}` : "Conso");
    this.set("hero", heroPower(pw));
    const tariff = S.tariffs?.powers.find((t) => t.kva === home?.power_kva);
    this.set("stats", [
      `<div class="st-i"><span class="cap">Météo</span><b>${w?.temp_c == null ? "—" : nf(w.temp_c, 0)}<small>°C</small></b></div>`,
      `<div class="st-i"><span class="cap">Tarif base</span><b>${tariff ? nf(tariff.base_ttc, 4) : "—"}<small>€/kWh</small></b></div>`,
      `<div class="st-i"><span class="cap">Abonnement</span><b>${home?.power_kva ?? "—"}<small>kVA</small></b></div>`,
    ].join(""));
    this.set("side", ha?.configured
      ? `<span class="s">Historique et comparaisons : Bulle uniquement pour l’instant.</span>`
      : `<a class="cta" href="#settings/maison">${ic("plug", 15)}<span>Connecter Home Assistant</span></a>`);
    this.twin!.setFrame({
      consKw: pw == null ? null : pw / 1000, prodKw: 0, gridKw: pw == null ? 0 : pw / 1000,
      talonKw: null, refKw: null, capKw: this.capKw(), sun: this.sunAt(now), hasSolar: false,
    });
  }

  private renderGaps(): void {
    const sm = this.summary;
    if (!sm || !this.primary) return;
    const m = this.metric, cons = m === "cons";
    const rows = sm.periods.map((c: Comparison) => {
      const a = cons ? c.cmp.a_cons : c.cmp.a_prod, b = cons ? c.cmp.b_cons : c.cmp.b_prod;
      const d = delta(a, b, m), total = cons ? c.a.totals.cons_kwh : c.a.totals.prod_kwh;
      return { c, a, b, d, total, score: d && d.tone !== "flat" ? Math.abs(Math.log(d.ratio)) : 0 };
    });
    const best = rows.reduce((i, r, k) => (r.score > (rows[i]?.score ?? 0) ? k : i), -1);
    this.set("gaps", rows.map((r, k) => {
      const lit = k === best, max = Math.max(r.a, r.b, 1e-6);
      const partial = r.c.cmp.coverage > 0 && r.c.cmp.coverage < 0.9;
      const refTxt = r.b > 0.05 ? `${kwh(r.b)} kWh${partial ? " · partiel" : ""}` : "pas de données";
      return `<button type="button" class="gp ${lit ? "lit" : "zone"}" data-gap="${r.c.unit}" aria-label="Comparer ${UNIT_CAP[r.c.unit]}">
        <span class="gp-t"><span class="cap">${UNIT_CAP[r.c.unit]} <em>${esc(r.c.a.label)}</em></span>${chip(r.d)}</span>
        <b>${kwh(r.total)}<small>kWh</small></b>
        <span class="gp-bar${cons ? "" : " sol"}"><i style="width:${((r.a / max) * 100).toFixed(1)}%"></i>${r.b > 0.05 ? `<u style="left:${((r.b / max) * 100).toFixed(1)}%"></u>` : ""}</span>
        <span class="s">${r.c.in_progress ? "même point " : ""}${esc(r.c.b.label)} · ${refTxt}</span>
      </button>`;
    }).join(""));
  }
}
