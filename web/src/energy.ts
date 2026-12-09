/* Energy page: live reading next to the twin, one sentence that explains it, the comparison that says the most, then history, cost per month, comparator and detail. */
import { getJSON, homeApi, send } from "./api";
import { alpha, axisLabel, mountChart, palette, tipRow, tooltip } from "./charts";
import { Comparator } from "./compare";
import { MonthlyCost } from "./costs";
import { detailSkeleton, renderDetail } from "./energy-detail";
import { sunPosition, type P3 } from "./geometry";
import { EPISODE_LABEL, HistoryExplorer, type HoverInfo } from "./history";
import { activeHa, activeHome, activeWeather, canManage, isPrimary, loadHa, S, type Page, type Topic } from "./store";
import { modelFromHome, Twin, type TwinConsumer } from "./twin";
import type { Comparison, EnergySummary, Episode, LoadKey, LoadsReport, Metric, Unit } from "./types";
import { ago, chip, dayMonth, delta, esc, eur, hm, ic, isoDay, kwh, nf, say, type Delta } from "./ui";

const UNIT_CAP: Record<Unit, string> = { day: "Jour", week: "Semaine", month: "Mois", year: "Année" };
const UNIT_NOW: Record<Unit, string> = { day: "Aujourd’hui", week: "Cette semaine", month: "Ce mois-ci", year: "Cette année" };
type GapRow = { c: Comparison; a: number; b: number; d: Delta | null; total: number; score: number };
const NIGHT: { alt: number; dir: P3 } = { alt: -90, dir: [0, 0, 1] };
const GEG_DATE = new Intl.DateTimeFormat("fr-FR", { dateStyle: "medium", timeZone: "UTC" });
const GEG_DAY = new Intl.DateTimeFormat("fr-FR", { day: "numeric", month: "short", timeZone: "UTC" });
const GEG_MONTH = new Intl.DateTimeFormat("fr-FR", { month: "short", year: "2-digit", timeZone: "UTC" });
const GEG_KWH = new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 3 });
const DAY_MS = 86_400_000;
type GegPeriod = { start_date: string; end_date: string; consumption_kwh: number };
type GegUnit = "period" | "day";
const gegDates = (period: GegPeriod): string =>
  `${GEG_DATE.format(new Date(period.start_date))} → ${GEG_DATE.format(new Date(period.end_date))}`;
const LOAD_LABEL: Record<LoadKey, string> = {
  ev: "Recharge voiture", water: "Chauffe-eau", kettle: "Bouilloire", microwave: "Micro-ondes", cooking: "Plaques · four",
  washing: "Lave-linge · vaisselle", dryer: "Sèche-linge", heater: "Radiateur", ac: "Clim", unknown: "Non identifié",
};

/** At most three probable consumers: the ongoing unusual episode, appliances on now, then the biggest of 48 h. */
function consumers(r: LoadsReport, now: number): TwinConsumer[] {
  const out: TwinConsumer[] = [];
  const e = r.episode;
  if (e) out.push({ label: e.label || EPISODE_LABEL[e.probable].replace(" probable", ""), kw: e.mean_kw, active: true, note: `+${eur(e.excess_eur)} au-dessus des habitudes depuis le ${dayMonth(e.start)}` });
  const skip = (k: LoadKey) => !!e && e.probable === "heating" && k === "heater";
  r.seen.filter((x) => x.active && !skip(x.key)).forEach((x) => out.push({ label: LOAD_LABEL[x.key], kw: x.kw, active: true, note: "en marche" }));
  r.seen.filter((x) => !x.active && !skip(x.key) && x.kwh >= 0.1).forEach((x) => out.push({
    label: LOAD_LABEL[x.key], kw: x.kw, active: false,
    note: `${x.count} fois en 48 h · ${kwh(x.kwh)} kWh · ${eur(x.eur)} · dernier ${ago(x.last, now)}`,
  }));
  return out.slice(0, 3);
}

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
  private cost: MonthlyCost | null = null;
  private summary: EnergySummary | null = null;
  private metric: Metric = "cons";
  private hover: HoverInfo | null = null;
  private timers: number[] = [];
  private primary = true;
  private gegPeriods: GegPeriod[] = [];
  private gegChart: ReturnType<typeof mountChart> | null = null;
  private gegUnit: GegUnit = "period";
  private episode: Episode | null = null;

  mount(root: HTMLElement): void {
    this.root = root;
    this.primary = isPrimary();
    root.innerHTML = `
      <section class="en">
        <h1 class="sr">Énergie</h1>
        <div class="en-top">
          <div class="en-hero">
            <div class="cap" data-b="hcap">Conso</div>
            <div class="hero" data-b="hero"><span class="na">—</span></div>
            <div class="stats" data-b="stats"></div>
            ${this.primary ? `<p class="en-insight" data-b="insight"></p>` : ""}
          </div>
          <div class="en-twin" data-b="twin"></div>
          ${this.primary ? `<div class="en-gaps">
            <div class="gp-h"><span class="cap">Vs l’an dernier</span>
              <div class="seg" role="group" aria-label="Mesure"><button type="button" data-metric="cons">Conso</button><button type="button" data-metric="prod">Production</button></div>
            </div>
            <div class="gp-one" data-b="gaps"><div class="gp zone sk"><span class="cap">Mois</span><b>—</b><span class="gp-bar"></span><span class="s">—</span></div></div>
          </div>` : `<div class="en-gaps" data-b="side"></div>`}
        </div>
        ${this.primary ? `
        <div class="zone en-hist" data-b="hist"></div>
        <div class="zone en-cost" data-b="cost"></div>
        <div class="zone en-cmp" data-b="cmp"></div>
        <div class="en-detail" data-b="detail">${detailSkeleton()}</div>` : `
        <div class="zone en-hist" data-b="geg">
          <div class="hx-h"><span class="cap">Historique · Relevés GEG</span>
            <span class="hx-sum" data-geg-total hidden></span>
            <div class="seg sm" role="group" aria-label="Unité du graphique" data-geg-units hidden>
              <button type="button" data-geg-unit="period" aria-pressed="true">kWh par relevé</button>
              <button type="button" data-geg-unit="day" aria-pressed="false">kWh par jour</button>
            </div>
            ${canManage() ? `<button type="button" class="btn sm" data-geg-pick>Importer le CSV</button>
            <input type="file" accept=".csv,text/csv" data-geg-file hidden />` : ""}</div>
          <div class="hx-chart" data-geg-plot hidden><div class="chart" data-geg-chart role="img" aria-label="Consommation par période de relève"></div></div>
          <details class="geg-readings" data-geg-details hidden><summary>Détail des relevés</summary><div class="rows" data-geg-rows></div></details>
          <span class="empty" data-geg-empty>Chargement…</span>
          <span class="msg" role="status" data-geg-status></span>
        </div>`}
      </section>`;
    this.twin = new Twin(root.querySelector<HTMLElement>('[data-b="twin"]')!);
    this.twin.setModel(modelFromHome(activeHome()));
    root.addEventListener("click", this.onClick);
    root.addEventListener("change", this.onChange);
    if (this.primary) {
      const id = S.homeId;
      this.hist = new HistoryExplorer(root.querySelector<HTMLElement>('[data-b="hist"]')!, id, (h) => this.onHover(h), canManage());
      this.cmp = new Comparator(root.querySelector<HTMLElement>('[data-b="cmp"]')!, id, isoDay(Date.now() / 1000), (m) => this.setMetric(m));
      this.cost = new MonthlyCost(root.querySelector<HTMLElement>('[data-b="cost"]')!, id);
      this.setMetric(this.metric);
      this.loadSummary();
      this.loadLoads();
      this.timers.push(window.setInterval(() => { this.loadSummary(); this.hist?.refreshIfLive(); }, 300_000));
      this.timers.push(window.setInterval(() => this.loadLoads(), 60_000));
    } else {
      this.timers.push(window.setInterval(() => loadHa(), 30_000));
      void this.loadGegPeriods(S.homeId);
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
    this.cost?.destroy();
    this.gegChart?.dispose();
    this.gegChart = null;
    this.twin = this.hist = this.cmp = this.cost = null;
    this.root.removeEventListener("click", this.onClick);
    this.root.removeEventListener("change", this.onChange);
  }

  private onClick = (e: Event) => {
    const t = e.target as HTMLElement;
    const m = t.closest<HTMLElement>(".en-gaps [data-metric]");
    if (m) return this.setMetric(m.dataset.metric as Metric);
    const g = t.closest<HTMLElement>("[data-gap]");
    if (g) this.cmp?.focus(g.dataset.gap as Unit);
    const unit = t.closest<HTMLElement>("[data-geg-unit]");
    if (unit) {
      this.gegUnit = unit.dataset.gegUnit as GegUnit;
      this.root.querySelectorAll("[data-geg-unit]").forEach((btn) => btn.setAttribute("aria-pressed", String(btn === unit)));
      return this.renderGegChart();
    }
    if (t.closest("[data-geg-pick]")) this.root.querySelector<HTMLInputElement>("[data-geg-file]")?.click();
  };

  private onChange = async (e: Event) => {
    const input = e.target as HTMLInputElement;
    if (!input.matches("[data-geg-file]")) return;
    const file = input.files?.[0];
    if (!file) return;
    input.value = "";
    const panel = input.closest<HTMLElement>('[data-b="geg"]')!;
    const msg = panel.querySelector("[data-geg-status]");
    const button = panel.querySelector<HTMLButtonElement>("[data-geg-pick]")!;
    const url = homeApi(S.homeId, "/energy/geg-periods");
    button.disabled = true;
    say(msg, "Import des relevés…");
    try {
      const result = await send<GegPeriod[]>("POST", url, { csv: await file.text() });
      if (!result.ok || !result.data) return say(msg, result.error ?? "Import refusé", "err");
      this.renderGegPeriods(panel, result.data);
      say(msg, "Relevés enregistrés", "ok");
    } catch {
      say(msg, "Impossible de lire ce fichier", "err");
    } finally {
      button.disabled = false;
    }
  };

  private async loadGegPeriods(id: string): Promise<void> {
    const panel = this.root.querySelector<HTMLElement>('[data-b="geg"]')!;
    const button = panel.querySelector<HTMLButtonElement>("[data-geg-pick]");
    if (button) button.disabled = true;
    const rows = await getJSON<GegPeriod[]>(homeApi(id, "/energy/geg-periods"));
    this.renderGegPeriods(panel, rows);
    if (button) button.disabled = false;
  }

  private renderGegPeriods(panel: HTMLElement, periods: GegPeriod[] | null): void {
    if (!panel.isConnected) return;
    this.gegPeriods = periods ?? [];
    this.renderLive();
    const hasReadings = this.gegPeriods.length > 0;
    panel.querySelectorAll<HTMLElement>("[data-geg-total], [data-geg-units], [data-geg-plot], [data-geg-details]")
      .forEach((element) => { element.hidden = !hasReadings; });
    const empty = panel.querySelector<HTMLElement>("[data-geg-empty]")!;
    empty.hidden = hasReadings;
    empty.textContent = periods ? "Aucun relevé importé" : "Impossible de charger les relevés";
    if (!hasReadings) {
      this.gegChart?.dispose();
      this.gegChart = null;
      return;
    }
    const total = this.gegPeriods.reduce((sum, p) => sum + p.consumption_kwh, 0);
    panel.querySelector("[data-geg-total]")!.textContent = `${GEG_KWH.format(total)} kWh · ${this.gegPeriods.length} ${this.gegPeriods.length === 1 ? "relevé" : "relevés"}`;
    panel.querySelector("[data-geg-rows]")!.innerHTML = this.gegPeriods.map((p) =>
      `<div class="row"><span class="nm">${gegDates(p)}</span><span class="m">${GEG_KWH.format(p.consumption_kwh)} kWh</span></div>`).join("");
    this.gegChart ??= mountChart(panel.querySelector<HTMLElement>("[data-geg-chart]")!);
    this.renderGegChart();
  }

  private renderGegChart(): void {
    if (!this.gegChart) return;
    const c = palette(), daily = this.gegUnit === "day";
    const periods = [...this.gegPeriods].reverse();
    const points = periods.map((p) => {
      const start = Date.parse(p.start_date), end = Date.parse(p.end_date);
      return { x: (start + end) / 2, total: p.consumption_kwh, daily: p.consumption_kwh / ((end - start) / DAY_MS) };
    });
    const from = Date.parse(periods[0].start_date), to = Date.parse(periods[periods.length - 1].end_date);
    const dateFormat = to - from < 90 * DAY_MS ? GEG_DAY : GEG_MONTH;
    this.gegChart.chart.setOption({
      animation: false,
      useUTC: true,
      grid: { left: 10, right: 12, top: 28, bottom: 10, containLabel: true },
      tooltip: tooltip(c, (params: unknown) => {
        const [item] = params as { dataIndex: number }[];
        const p = item && periods[item.dataIndex];
        if (!p) return "";
        const point = points[item.dataIndex];
        return `<div class="tt-t">${gegDates(p)}</div>${tipRow(c.ink, `${GEG_KWH.format(point.total)} kWh`, "Consommation")}${tipRow(c.ink3, `${nf(point.daily, 1)} kWh/j`, "Moyenne")}`;
      }, "shadow"),
      xAxis: {
        type: "time", min: from, max: to, splitNumber: 5,
        axisLine: { lineStyle: { color: c.line } }, axisTick: { show: false }, splitLine: { show: false },
        axisLabel: axisLabel(c, { hideOverlap: true, formatter: (value: number) => dateFormat.format(value) }),
      },
      yAxis: {
        type: "value", min: 0, name: daily ? "kWh/j" : "kWh", splitNumber: 4,
        nameTextStyle: axisLabel(c), axisLine: { show: false }, splitLine: { lineStyle: { color: c.line } },
        axisLabel: axisLabel(c, { formatter: (value: number) => GEG_KWH.format(value) }),
      },
      series: [{
        type: "bar", data: points.map((p) => [p.x, daily ? p.daily : p.total]),
        barMaxWidth: 42, itemStyle: { color: alpha(c.ink, 0.85), borderRadius: [3, 3, 0, 0] },
        label: {
          show: points.length === 1, position: "top", color: c.ink,
          formatter: () => daily ? nf(points[0].daily, 1) : GEG_KWH.format(points[0].total),
        },
      }],
    }, { notMerge: true });
  }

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
    this.cost?.setMonth(s.periods.find((p) => p.unit === "month") ?? null);
    this.renderGaps();
    this.renderLive();
  }

  private async loadLoads(): Promise<void> {
    const r = await getJSON<LoadsReport>(homeApi(S.homeId, "/energy/loads"));
    if (!r?.available || !this.twin) return;
    this.twin.setConsumers(consumers(r, Date.now() / 1000));
    this.episode = r.episode;
    this.renderInsight();
  }

  private onHover(h: HoverInfo | null): void {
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

  private renderHover(h: HoverInfo): void {
    const cons = h.consKw == null ? null : h.consKw * 1000, prod = h.prodKw * 1000, net = h.netKw * 1000;
    const ref = h.refKw == null ? null : h.refKw * 1000;
    this.set("hcap", esc(h.title));
    this.set("hero", heroPower(cons));
    this.set("stats", [
      stat("Soleil", prod, prod >= 30 ? "sol" : ""),
      stat(net < 0 ? "Export" : "Réseau", Math.abs(net), net < -30 ? "sol" : ""),
      `<div class="st-i"><span class="cap">Énergie</span><b>${h.energyKwh == null ? "—" : kwh(h.energyKwh)}<small>kWh</small></b></div>`,
      stat("Habitude", ref, "ref", ref != null && cons != null ? chip(delta(cons, ref, "cons")) : ""),
    ].join(""));
    this.twin!.setFrame({
      consKw: h.consKw, prodKw: h.prodKw, gridKw: h.netKw, talonKw: this.summary?.talon.now_kw ?? null,
      refKw: h.refKw, capKw: this.capKw(), sun: this.sunAt(h.mid), hasSolar: this.hasSolar(), refLabel: "Habitude",
    });
  }

  private renderSecondary(): void {
    const ha = activeHa(), w = activeWeather(), home = activeHome(), now = Date.now() / 1000;
    const pw = ha?.power_w ?? null;
    const period = pw == null ? this.gegPeriods[0] : null;
    if (period) {
      this.set("hcap", `Relevé GEG · ${gegDates(period)}`);
      this.set("hero", `${GEG_KWH.format(period.consumption_kwh)}<span class="u">kWh</span>`);
    } else {
      this.set("hcap", ha?.configured ? `Conso · ${ha.reachable ? "Home Assistant" : '<span class="alr">Home Assistant injoignable</span>'}` : "Conso");
      this.set("hero", heroPower(pw));
    }
    const tariff = S.tariffs?.powers.find((t) => t.kva === home?.power_kva);
    this.set("stats", [
      `<div class="st-i"><span class="cap">Météo</span><b>${w?.temp_c == null ? "—" : nf(w.temp_c, 0)}<small>°C</small></b></div>`,
      `<div class="st-i"><span class="cap">Tarif base</span><b>${tariff ? nf(tariff.base_ttc, 4) : "—"}<small>€/kWh</small></b></div>`,
      `<div class="st-i"><span class="cap">Abonnement</span><b>${home?.power_kva ?? "—"}<small>kVA</small></b></div>`,
    ].join(""));
    this.set("side", ha?.configured
      ? ""
      : `<a class="cta" href="#settings/maison">${ic("plug", 15)}<span>Connecter Home Assistant</span></a>`);
    this.twin!.setFrame({
      consKw: pw == null ? null : pw / 1000, prodKw: 0, gridKw: pw == null ? 0 : pw / 1000,
      talonKw: null, refKw: null, capKw: this.capKw(), sun: this.sunAt(now), hasSolar: false,
    });
  }

  private gapRows(m: Metric): GapRow[] {
    const cons = m === "cons";
    return (this.summary?.periods ?? []).map((c) => {
      const a = cons ? c.cmp.a_cons : c.cmp.a_prod, b = cons ? c.cmp.b_cons : c.cmp.b_prod;
      const d = delta(a, b, m), total = cons ? c.a.totals.cons_kwh : c.a.totals.prod_kwh;
      return { c, a, b, d, total, score: d && d.tone !== "flat" ? Math.abs(Math.log(d.ratio)) : 0 };
    });
  }

  /** The period that differs most from last year (the month when none does). */
  private topGap(m: Metric): GapRow | null {
    const rows = this.gapRows(m);
    return rows.reduce<GapRow | null>((best, r) => (!best || r.score > best.score ? r : best), rows.find((r) => r.c.unit === "month") ?? null);
  }

  /** One sentence under the hero: what explains the consumption, else how it compares with last year. */
  private renderInsight(): void {
    if (!this.primary) return;
    const e = this.episode, top = this.topGap("cons");
    let html = "";
    if (e?.ongoing && e.excess_eur >= 1) html = `${esc(e.label || EPISODE_LABEL[e.probable].replace(" probable", ""))} depuis le ${dayMonth(e.start)} : <b>+${eur(e.excess_eur)}</b> au-dessus de vos habitudes.`;
    else if (top?.d) html = top.d.tone === "flat" ? `${UNIT_NOW[top.c.unit]}, comme l’an dernier.` : `${UNIT_NOW[top.c.unit]} : <b>${top.d.txt}</b> par rapport à l’an dernier.`;
    this.set("insight", html);
  }

  /** A single comparison card, the one that says the most; the comparator below holds every period. */
  private renderGaps(): void {
    if (!this.summary || !this.primary) return;
    const m = this.metric, cons = m === "cons", r = this.topGap(m);
    this.renderInsight();
    if (!r) return;
    const max = Math.max(r.a, r.b, 1e-6);
    const partial = r.c.cmp.coverage > 0 && r.c.cmp.coverage < 0.9;
    const refTxt = r.b > 0.05 ? `${kwh(r.b)} kWh${partial ? " · partiel" : ""}` : "pas de données";
    const f = cons && r.c.in_progress ? r.c.forecast : null, last = r.c.b_full.cost_eur, diff = f ? f.cost_eur - last : 0;
    const fTxt = f ? `<span class="s gp-f">≈ ${eur(f.cost_eur)} prévus${last > 0.5 ? ` · <b class="${diff > 0.5 ? "alr" : diff < -0.5 ? "ok" : ""}">${diff >= 0 ? "+" : "−"}${eur(Math.abs(diff))}</b> vs ${esc(r.c.b.start.slice(0, 4))}` : ""}</span>` : "";
    const temps = r.c.temp_a != null && r.c.temp_b != null ? ` · ${nf(r.c.temp_a, 1)} °C en moyenne contre ${nf(r.c.temp_b, 1)} °C l’an dernier` : "";
    this.set("gaps", `<button type="button" class="gp zone" data-gap="${r.c.unit}" aria-label="Comparer ${UNIT_CAP[r.c.unit]}" title="${f ? `Fin de période estimée au rythme des 7 derniers jours : ${kwh(f.cons_kwh)} kWh` : ""}${temps}">
        <span class="gp-t"><span class="cap">${UNIT_CAP[r.c.unit]} <em>${esc(r.c.a.label)}</em></span>${chip(r.d)}</span>
        <b>${kwh(r.total)}<small>kWh</small></b>
        <span class="gp-bar${cons ? "" : " sol"}"><i style="width:${((r.a / max) * 100).toFixed(1)}%"></i>${r.b > 0.05 ? `<u style="left:${((r.b / max) * 100).toFixed(1)}%"></u>` : ""}</span>
        <span class="s">${r.c.in_progress ? "même point " : ""}${esc(r.c.b.label)} · ${refTxt}</span>
        ${fTxt}
      </button>`);
  }
}
