/* History explorer: presets, arrows and a navigator over the whole history (drag or resize its window) drive a
   detail curve with the habit line, the unusual episodes of the window, an hours × days heat map (gap to the
   window's typical hour, to habits, or power), and the energy flows against the same weeks last year. */
import { getJSON, homeApi, send } from "./api";
import { alpha, axisLabel, mountChart, palette, tipRow, tooltip, type Chart } from "./charts";
import { flowsHTML } from "./flows";
import { HeatGrid, heatLegend, type HeatCell, type HeatMode } from "./heatmap";
import type { Episode, EpisodeKind, Insights, Metric, Series, SeriesPoint } from "./types";
import { dayMonth, dayShort, esc, eur, fullDate, hm, ic, isoDay, kwh, nf } from "./ui";

const DAY = 86400;
type Step = Series["step"];
type Preset = "24h" | "7d" | "30d" | "1y" | "all";
const PRESETS: [Preset, string][] = [["24h", "24 h"], ["7d", "7 j"], ["30d", "30 j"], ["1y", "1 an"], ["all", "Tout"]];
const STEP_SEC: Record<Step, number> = { "5m": 300, "1h": 3600, "1d": DAY, "1mo": 30 * DAY };
export const EPISODE_LABEL: Record<EpisodeKind, string> = {
  heating: "Chauffage d’appoint probable", continuous: "Appareil en continu", ev: "Recharge probable", unusual: "Conso inhabituelle",
};

/** What the page shows while the pointer is over the history (heat map cell or curve point). */
export interface HoverInfo { title: string; consKw: number | null; prodKw: number; netKw: number; energyKwh: number | null; refKw: number | null; mid: number; }

const isBars = (s: Step) => s === "1d" || s === "1mo";
const halfStep = (s: Step) => (s === "1d" ? DAY / 2 : s === "1mo" ? 15 * DAY : 0);
type Key = "cons_kwh" | "prod_kwh" | "cost_eur" | "saved_eur";
type Unit = "kwh" | "eur";
const KEYS: Record<Unit, { a: Key; b: Key; la: string; lb: string }> = {
  kwh: { a: "cons_kwh", b: "prod_kwh", la: "Conso", lb: "Production" },
  eur: { a: "cost_eur", b: "saved_eur", la: "Coût réseau", lb: "Économisé" },
};
const monthLong = (ts: number) => new Intl.DateTimeFormat("fr-FR", { month: "long", year: "numeric", timeZone: "Europe/Paris" }).format(ts * 1000);

export function episodeDates(e: Episode): string {
  const end = e.ongoing ? "en cours" : dayMonth(e.end - 1);
  return isoDay(e.start) === isoDay(e.end - 1) ? `${dayShort(e.start)} · ${hm(e.start)}–${hm(e.end)}` : `${dayMonth(e.start)} → ${end}`;
}

export function weatherNote(d: number | null): string {
  if (d == null || Math.abs(d) < 0.5) return "";
  return d > 0 ? `${nf(d, 1)} °C plus doux que l’an dernier` : `${nf(-d, 1)} °C plus froid que l’an dernier`;
}

export class HistoryExplorer {
  private detail: { chart: Chart; dispose: () => void };
  private nav: { chart: Chart; dispose: () => void };
  private navReady = false;
  private grid: HeatGrid;
  private from: number;
  private to: number;
  private dataStart: number;
  private main: Series | null = null;
  private ins: Insights | null = null;
  private metric: Metric = "cons";
  private unit: Unit = "kwh";
  private mode: HeatMode = "period";
  private timer = 0;
  private ctrl: AbortController | null = null;
  private hoverIdx = -1;

  constructor(private root: HTMLElement, private homeId: string, private onHover: (h: HoverInfo | null) => void, private canName: boolean) {
    const now = this.now();
    this.to = now;
    this.from = now - 7 * DAY;
    this.dataStart = now - 365 * DAY;
    root.innerHTML = `
      <div class="hx-h">
        <span class="cap">Historique</span>
        <div class="seg" role="group" aria-label="Fenêtre">${PRESETS.map(([k, l]) => `<button type="button" data-preset="${k}">${l}</button>`).join("")}</div>
        <div class="hx-nav">
          <button type="button" class="ibtn" data-shift="-1" aria-label="Période précédente">${ic("chevL", 15)}</button>
          <span class="hx-range" data-b="range"></span>
          <button type="button" class="ibtn" data-shift="1" aria-label="Période suivante">${ic("chevR", 15)}</button>
        </div>
      </div>
      <div class="legend">
        <span><i style="background:var(--ink)"></i><span data-b="la">Conso</span></span>
        <span><i style="background:var(--sol)"></i><span data-b="lb">Production</span></span>
        <span data-b="lg-hab"><i class="dash"></i>Habitude</span>
        <span data-b="lg-over"><i style="background:var(--alert)"></i>Au-dessus</span>
        <span class="hx-unit" data-b="unit"></span>
        <span class="seg sm" role="group" aria-label="Unité"><button type="button" data-unit="kwh" aria-pressed="true">kWh</button><button type="button" data-unit="eur" aria-pressed="false">€</button></span>
      </div>
      <div class="hx-chart"><div class="chart" data-b="detail"></div></div>
      <div class="hx-navc" title="Glissez ou étirez la fenêtre pour choisir la période"><div class="chart" data-b="nav"></div></div>
      <div class="hx-eps" data-b="eps"></div>
      <div class="hx-heat" data-b="heatwrap">
        <div class="hx-hh">
          <span class="cap">Heure par heure</span><span class="hx-sum" data-b="hsum"></span>
          <span class="hx-hm"><span data-b="hleg"></span><span class="seg sm" role="group" aria-label="Couleur"><button type="button" data-mode="period" title="Chaque heure comparée à la même heure, typique sur la période affichée">Période</button><button type="button" data-mode="habit" title="Chaque heure comparée aux mêmes semaines l’an dernier">Habitudes</button><button type="button" data-mode="kw">kW</button></span></span>
        </div>
        <div class="hx-grid" data-b="heat"></div>
      </div>
      <div class="hx-flows" data-b="flows"></div>`;
    this.detail = mountChart(root.querySelector<HTMLElement>('[data-b="detail"]')!);
    this.nav = mountChart(root.querySelector<HTMLElement>('[data-b="nav"]')!);
    this.nav.chart.on("datazoom", this.onZoom);
    this.grid = new HeatGrid(root.querySelector<HTMLElement>('[data-b="heat"]')!, (c) => this.onCell(c), (col) => {
      const cols = this.ins?.heatmap.cols ?? [], i = cols.indexOf(col);
      const end = this.ins?.heatmap.unit === "month" ? cols[i + 1]?.ts ?? this.now() : col.ts + DAY;
      this.setWindow(col.ts, Math.min(end, this.now()));
    });
    root.addEventListener("click", this.onClick);
    root.addEventListener("keydown", this.onKey);
    this.detail.chart.on("updateAxisPointer", this.onPointer as never);
    this.detail.chart.getZr().on("globalout", () => this.hover(-1));
    this.markPreset();
    this.markMode();
    this.schedule(0);
    void this.loadNavigator();
  }

  destroy(): void {
    clearTimeout(this.timer);
    this.ctrl?.abort();
    this.detail.dispose();
    this.nav.dispose();
    this.grid.destroy();
  }

  setMetric(m: Metric): void {
    this.metric = m;
    this.render();
  }

  /** Keeps a window that ends now up to date. */
  refreshIfLive(): void {
    const now = this.now();
    if (this.to < now - 600) return;
    const span = this.to - this.from;
    this.to = now;
    this.from = now - span;
    this.schedule(0);
  }

  private now(): number {
    return Math.floor(Date.now() / 1000);
  }

  private heatOn(): boolean {
    return this.to - this.from > 36 * 3600;
  }

  private onClick = (e: Event) => {
    const t = e.target as HTMLElement;
    const pre = t.closest<HTMLElement>("[data-preset]");
    if (pre) return this.applyPreset(pre.dataset.preset as Preset);
    const sh = t.closest<HTMLElement>("[data-shift]");
    if (sh) {
      const span = this.to - this.from, dir = Number(sh.dataset.shift);
      const to = Math.min(this.now(), Math.max(this.dataStart + span, this.to + dir * span));
      return this.setWindow(to - span, to);
    }
    const mo = t.closest<HTMLElement>("[data-mode]");
    if (mo) {
      this.mode = mo.dataset.mode as HeatMode;
      this.markMode();
      return this.renderHeat();
    }
    const un = t.closest<HTMLElement>("[data-unit]");
    if (un) {
      this.unit = un.dataset.unit as Unit;
      this.root.querySelectorAll<HTMLElement>("[data-unit]").forEach((b) => b.setAttribute("aria-pressed", String(b === un)));
      const k = KEYS[this.unit];
      this.root.querySelector('[data-b="la"]')!.textContent = k.la;
      this.root.querySelector('[data-b="lb"]')!.textContent = k.lb;
      return void this.load();
    }
    const nm = t.closest<HTMLElement>("[data-name]");
    if (nm) return this.editName(nm);
    const ok = t.closest<HTMLElement>("[data-name-ok]");
    if (ok) return void this.saveName(ok.closest<HTMLElement>(".ep")!);
    const ep = t.closest<HTMLElement>("[data-ep]");
    if (ep && !t.closest("input,button")) {
      const [a, b] = ep.dataset.ep!.split("|").map(Number);
      this.setWindow(Math.max(this.dataStart, a - DAY), Math.min(this.now(), b + DAY));
    }
  };

  private onKey = (e: KeyboardEvent) => {
    const input = (e.target as HTMLElement).closest<HTMLInputElement>(".ep input");
    if (!input) return;
    if (e.key === "Enter") void this.saveName(input.closest<HTMLElement>(".ep")!);
    if (e.key === "Escape") this.renderEpisodes();
  };

  private editName(btn: HTMLElement): void {
    const row = btn.closest<HTMLElement>(".ep");
    const e = this.ins?.episodes.find((x) => String(x.start) === btn.dataset.name);
    if (!row || !e) return;
    row.querySelector(".ep-nm b")!.outerHTML = `<input class="ep-in" maxlength="40" value="${esc(e.label ?? "")}" placeholder="Chape, travaux, invités…" aria-label="Nom de l’épisode" />`;
    btn.outerHTML = `<button type="button" class="btn sm" data-name-ok>OK</button>`;
    row.querySelector<HTMLInputElement>("input")!.focus();
  }

  private async saveName(row: HTMLElement): Promise<void> {
    const input = row.querySelector<HTMLInputElement>("input"), start = row.dataset.start;
    if (!input || !start) return;
    input.disabled = true;
    const r = await send("PUT", homeApi(this.homeId, `/energy/episodes/${start}`), { label: input.value.trim() });
    if (!r.ok) {
      input.disabled = false;
      input.classList.add("err");
      input.title = r.error ?? "Échec";
      return;
    }
    await this.loadInsights();
  }

  private applyPreset(p: Preset): void {
    const now = this.now();
    const span = p === "24h" ? DAY : p === "7d" ? 7 * DAY : p === "30d" ? 30 * DAY : p === "1y" ? 365 * DAY : now - this.dataStart;
    this.setWindow(Math.max(this.dataStart, now - span), now);
  }

  private setWindow(from: number, to: number): void {
    this.from = Math.round(from);
    this.to = Math.round(to);
    if (this.navReady) this.nav.chart.dispatchAction({ type: "dataZoom", dataZoomIndex: 0, startValue: this.from * 1000, endValue: this.to * 1000 }, { silent: true });
    this.markPreset();
    this.schedule(60);
  }

  /** The navigator window moved or was resized: it becomes the explored window. */
  private onZoom = () => {
    const dz = (this.nav.chart.getOption() as { dataZoom: { start: number; end: number }[] }).dataZoom[0];
    const min = this.dataStart, max = this.now();
    this.from = Math.round(min + ((max - min) * dz.start) / 100);
    this.to = Math.round(min + ((max - min) * dz.end) / 100);
    this.markPreset();
    this.schedule(220);
  };

  /** Daily consumption and production over the whole history, under a draggable and resizable window. */
  private async loadNavigator(): Promise<void> {
    const now = this.now();
    const s = await getJSON<Series>(homeApi(this.homeId, `/energy/series?from=${now - 6 * 365 * DAY}&to=${now}&step=1d`));
    if (!s?.available) return;
    if (s.data_start) this.dataStart = Math.min(s.data_start, this.from);
    const c = palette(), min = this.dataStart * 1000, max = now * 1000;
    const cons = s.points.map((p) => [(p.ts + DAY / 2) * 1000, p.cons_kwh]);
    const prod = s.points.map((p) => [(p.ts + DAY / 2) * 1000, p.prod_kwh]);
    const transparent = { lineStyle: { opacity: 0 }, areaStyle: { opacity: 0 } };
    this.nav.chart.setOption({
      animation: false,
      grid: { left: 2, right: 2, top: 2, bottom: 18 },
      xAxis: [
        { type: "time", min, max, axisLine: { lineStyle: { color: c.line } }, axisTick: { show: false }, splitLine: { show: false }, axisLabel: axisLabel(c, { hideOverlap: true, formatter: (v: number) => new Intl.DateTimeFormat("fr-FR", { month: "short", year: "2-digit", timeZone: "Europe/Paris" }).format(v) }) },
        { type: "time", min, max, show: false },
      ],
      yAxis: [{ type: "value", show: false, min: 0 }, { type: "value", show: false, min: 0 }],
      series: [
        { type: "line", data: cons, showSymbol: false, silent: true, lineStyle: { width: 1, color: alpha(c.ink, 0.5) }, areaStyle: { color: alpha(c.ink, 0.12) } },
        { type: "line", data: prod, showSymbol: false, silent: true, lineStyle: { width: 1, color: c.sol } },
        { type: "line", data: cons, xAxisIndex: 1, yAxisIndex: 1, showSymbol: false, silent: true, lineStyle: { opacity: 0 } },
      ],
      dataZoom: [{
        type: "slider", xAxisIndex: 1, filterMode: "none", left: 2, right: 2, top: 2, bottom: 18,
        startValue: this.from * 1000, endValue: this.to * 1000, minValueSpan: 6 * 3600 * 1000,
        backgroundColor: "rgba(0,0,0,0)", borderColor: "rgba(0,0,0,0)", fillerColor: alpha(c.ink, 0.13),
        dataBackground: transparent, selectedDataBackground: transparent,
        handleSize: "100%", handleStyle: { color: c.ink, borderColor: c.ink, borderWidth: 0 },
        moveHandleSize: 0, showDetail: false, brushSelect: true, realtime: true,
        emphasis: { handleStyle: { color: c.ink } },
      }],
    });
    this.navReady = true;
    this.markPreset();
  }

  private markMode(): void {
    this.root.querySelectorAll<HTMLElement>("[data-mode]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.mode === this.mode)));
  }

  private markPreset(): void {
    const now = this.now(), span = this.to - this.from, live = this.to >= now - 900;
    const match: Record<Preset, boolean> = {
      "24h": live && Math.abs(span - DAY) < 900,
      "7d": live && Math.abs(span - 7 * DAY) < 900,
      "30d": live && Math.abs(span - 30 * DAY) < 900,
      "1y": live && Math.abs(span - 365 * DAY) < 3600,
      all: live && this.from <= this.dataStart + 3600,
    };
    this.root.querySelectorAll<HTMLElement>("[data-preset]").forEach((b) => b.setAttribute("aria-pressed", String(match[b.dataset.preset as Preset])));
    const next = this.root.querySelector<HTMLButtonElement>('[data-shift="1"]');
    if (next) next.disabled = live;
    const span36 = this.heatOn();
    this.root.querySelector<HTMLElement>('[data-b="heatwrap"]')!.hidden = !span36;
    const wholeDay = hm(this.from) === "00:00" && hm(this.to) === "00:00";
    const txt = span < 36 * 3600 ? (wholeDay ? dayShort(this.from) : `${dayShort(this.from)} ${hm(this.from)} – ${hm(this.to)}`)
      : `${isoDay(this.from).slice(0, 4) === isoDay(this.to).slice(0, 4) ? dayMonth(this.from) : fullDate(this.from)} – ${fullDate(this.to)}`;
    const el = this.root.querySelector('[data-b="range"]');
    if (el) el.textContent = txt;
  }

  private schedule(ms: number): void {
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.load(), ms);
  }

  private q(): string {
    return `from=${Math.floor(this.from)}&to=${Math.ceil(this.to)}`;
  }

  private async load(): Promise<void> {
    this.ctrl?.abort();
    const ctrl = (this.ctrl = new AbortController());
    const step = this.stepFor();
    const [main, ins] = await Promise.all([
      getJSON<Series>(homeApi(this.homeId, `/energy/series?${this.q()}${step ? `&step=${step}` : ""}`), ctrl.signal),
      getJSON<Insights>(homeApi(this.homeId, `/energy/insights?${this.q()}`), ctrl.signal),
    ]);
    if (ctrl.signal.aborted || !main?.available) return;
    this.main = main;
    if (main.data_start && main.data_start < this.dataStart) {
      this.dataStart = main.data_start;
      this.markPreset();
    }
    this.ins = ins?.available ? ins : null;
    this.render();
    this.renderHeat();
    this.renderEpisodes();
    this.renderFlows();
  }

  private async loadInsights(): Promise<void> {
    const ins = await getJSON<Insights>(homeApi(this.homeId, `/energy/insights?${this.q()}`));
    if (!ins?.available) return;
    this.ins = ins;
    this.renderHeat();
    this.renderEpisodes();
    this.renderFlows();
  }

  /** Money reads per day: euros never go below the hour, and switch to days past a two-day window. */
  private stepFor(): Step | null {
    const span = this.to - this.from;
    if (this.unit !== "eur") return null;
    if (span <= 60 * 3600) return "1h";
    return span <= 3 * 366 * DAY ? "1d" : "1mo";
  }

  private renderHeat(): void {
    const h = this.ins?.heatmap;
    this.root.querySelector('[data-b="hleg"]')!.innerHTML = heatLegend(this.mode, h ?? null);
    if (!h || !this.heatOn()) return;
    this.grid.set(h, this.ins!.episodes, this.mode);
    let extra = 0, eurX = 0, known = false;
    for (const c of h.cols) {
      if (c.normal_kwh == null) continue;
      known = true;
      extra += c.kwh - c.normal_kwh;
      eurX += c.extra_eur;
    }
    this.root.querySelector('[data-b="hsum"]')!.innerHTML = known
      ? `<b class="${extra > 0.5 ? "alr" : ""}">${extra >= 0 ? "+" : "−"}${kwh(Math.abs(extra))} kWh</b> vs habitudes${eurX >= 1 ? ` · <b class="alr">+${eur(eurX)}</b> au-dessus` : ""}`
      : "habitudes en cours d’apprentissage";
  }

  private renderEpisodes(): void {
    const el = this.root.querySelector<HTMLElement>('[data-b="eps"]')!;
    const eps = (this.ins?.episodes ?? []).slice(0, 3);
    el.innerHTML = eps.map((e) => {
      const wx = weatherNote(e.temp_delta);
      return `<div class="ep" data-ep="${e.start}|${e.end}" data-start="${e.start}" title="Afficher la période">
        <i class="dot alert"></i>
        <span class="ep-nm"><b>${esc(e.label || EPISODE_LABEL[e.probable])}</b><small>${esc(episodeDates(e))} · +${nf(e.mean_kw, 1)} kW en moyenne${wx ? ` · ${wx}` : ""}</small></span>
        <span class="m">+${kwh(e.excess_kwh)} kWh</span><b class="ep-eur">+${eur(e.excess_eur)}</b>
        ${this.canName ? `<button type="button" class="btn sm ghost" data-name="${e.start}">${e.label ? "Renommer" : "Nommer"}</button>` : ""}
      </div>`;
    }).join("");
  }

  private renderFlows(): void {
    const el = this.root.querySelector<HTMLElement>('[data-b="flows"]');
    const t = this.main?.totals;
    if (!el || !t) return;
    const own = t.self_kwh, prod = t.prod_kwh, cons = t.cons_kwh;
    const selfUse = prod > 0.05 ? (own / prod) * 100 : null, cover = cons > 0.05 ? (own / cons) * 100 : null;
    const named = this.ins?.episodes.length === 1 ? this.ins.episodes[0].label : null;
    const ya = isoDay(this.from - 364 * DAY).slice(0, 4), yb = isoDay(this.to - 1 - 364 * DAY).slice(0, 4);
    el.innerHTML = `${flowsHTML(t, this.ins?.usage ?? [], named, this.main?.last_year ?? null, ya === yb ? ya : "an dernier")}
      <div class="hx-kpis">
        <div><span class="cap">Autoconsommation</span><b>${selfUse == null ? "—" : nf(selfUse) + " %"}</b></div>
        <div><span class="cap">Couverture solaire</span><b>${cover == null ? "—" : nf(cover) + " %"}</b></div>
        <div><span class="cap">Coût réseau</span><b>${eur(t.cost_eur)}</b></div>
        <div><span class="cap">Économisé</span><b class="sol">${eur(t.saved_eur)}</b></div>
      </div>`;
  }

  private render(): void {
    const s = this.main;
    if (!s) return;
    const c = palette(), energy = isBars(s.step), bars = energy && s.points.length <= 70, half = halfStep(s.step), step = STEP_SEC[s.step];
    const eurMode = this.unit === "eur", K = KEYS[this.unit], habits = !eurMode && this.metric === "cons";
    const per = (p: SeriesPoint, v: number) => (energy ? v : v / Math.max(p.hours, 1e-6));
    const r3 = (v: number) => Math.round(v * 1000) / 1000;
    const build = (fn: (p: SeriesPoint) => number | null) => {
      const out: (number | null)[][] = [];
      s.points.forEach((p, i) => {
        const prev = s.points[i - 1];
        if (!bars && prev && p.ts - prev.ts > Math.max(step, prev.hours * 3600) * 1.6) out.push([(prev.ts + step) * 1000, null]);
        const v = fn(p);
        out.push([(p.ts + half) * 1000, v == null ? null : r3(per(p, v))]);
      });
      return out;
    };
    const normal = (p: SeriesPoint) => (p.normal_kwh == null ? null : p.normal_kwh);
    const cons = build((p) => p[K.a]), prod = build((p) => p[K.b]);
    const hab = habits ? build(normal) : [];
    const base = habits ? build((p) => (p.normal_kwh == null ? p.cons_kwh : Math.min(p.cons_kwh, p.normal_kwh))) : [];
    const over = habits ? build((p) => (p.normal_kwh == null ? 0 : Math.max(0, p.cons_kwh - p.normal_kwh))) : [];
    const perTxt = s.step === "1d" ? " / jour" : " / mois";
    this.root.querySelector('[data-b="unit"]')!.textContent = eurMode ? (energy ? `€${perTxt}` : "€ / h") : energy ? `kWh${perTxt}` : "kW moyen";
    this.root.querySelector<HTMLElement>('[data-b="lg-hab"]')!.hidden = !habits;
    this.root.querySelector<HTMLElement>('[data-b="lg-over"]')!.hidden = !habits;
    const short = this.to - this.from <= 2 * DAY;
    const dec = eurMode || !energy ? 2 : 1, u = eurMode ? "€" : energy ? "kWh" : "kW";
    const fmtV = (v: number | null | undefined) => (v == null ? "—" : `${nf(v, dec)} ${u}`);
    const series: Record<string, unknown>[] = [];
    if (bars && habits) {
      series.push({ id: "base", name: K.la, type: "bar", stack: "c", data: base, itemStyle: { color: alpha(c.ink, 0.85) }, barMaxWidth: 12 });
      series.push({ id: "over", name: "Au-dessus", type: "bar", stack: "c", data: over, itemStyle: { color: c.alert, borderRadius: [3, 3, 0, 0] }, barMaxWidth: 12 });
    } else if (bars) {
      series.push({ id: "cons", name: K.la, type: "bar", data: cons, itemStyle: { color: alpha(c.ink, 0.85), borderRadius: [3, 3, 0, 0] }, barMaxWidth: 12, barGap: "20%" });
    } else {
      series.push({ id: "cons", name: K.la, type: "line", data: cons, showSymbol: false, connectNulls: false, lineStyle: { width: 2, color: c.ink }, itemStyle: { color: c.ink }, areaStyle: { color: alpha(c.ink, 0.06) }, z: 3 });
      if (habits) {
        series.push({ id: "base", type: "line", stack: "x", data: base, showSymbol: false, silent: true, lineStyle: { opacity: 0 }, areaStyle: { opacity: 0 }, z: 1 });
        series.push({ id: "over", type: "line", stack: "x", data: over, showSymbol: false, silent: true, lineStyle: { opacity: 0 }, areaStyle: { color: alpha(c.alert, 0.32) }, z: 2 });
      }
    }
    series.push(bars
      ? { id: "prod", name: K.lb, type: "bar", data: prod, itemStyle: { color: c.sol, borderRadius: [3, 3, 0, 0] }, barMaxWidth: 12 }
      : { id: "prod", name: K.lb, type: "line", data: prod, showSymbol: false, connectNulls: false, lineStyle: { width: 2, color: c.sol }, itemStyle: { color: c.sol }, areaStyle: { color: alpha(c.sol, 0.16) }, z: 3 });
    if (habits) series.push({ id: "hab", name: "Habitude", type: "line", data: hab, step: bars ? "middle" : false, showSymbol: false, connectNulls: false, lineStyle: { width: 1.5, type: "dashed", color: c.ink3 }, itemStyle: { color: c.ink3 }, z: 4 });
    this.detail.chart.setOption({
      animation: false,
      grid: { left: 40, right: 8, top: 10, bottom: 24 },
      tooltip: tooltip(c, (params: unknown) => {
        const arr = params as { seriesId: string; value: [number, number | null] }[];
        if (!arr?.length) return "";
        const ts = arr[0].value[0] / 1000 - half;
        const title = s.step === "1mo" ? monthLong(ts) : energy ? fullDate(ts) : `${dayShort(ts)} · ${hm(ts)}`;
        const get = (id: string) => arr.find((p) => p.seriesId === id)?.value[1];
        const consV = bars && habits ? (get("base") ?? 0) + (get("over") ?? 0) : get("cons"), habV = get("hab");
        const gap = consV != null && habV != null ? consV - habV : null;
        const gapRow = gap == null ? "" : `<div class="tt-row"><i></i><b class="tt-d ${gap > habV! * 0.2 + 0.05 ? "hot" : gap < -(habV! * 0.2 + 0.05) ? "good" : ""}">${gap >= 0 ? "+" : "−"}${nf(Math.abs(gap), dec)} ${u}</b><span>écart</span></div>`;
        return `<div class="tt-t">${esc(title)}</div>${tipRow(c.ink, fmtV(consV), K.la)}${tipRow(c.sol, fmtV(get("prod")), K.lb)}${habits ? tipRow(c.ink3, fmtV(habV), "Habitude", true) + gapRow : ""}`;
      }, bars ? "shadow" : "line"),
      xAxis: {
        type: "time", min: this.from * 1000, max: this.to * 1000,
        axisLine: { lineStyle: { color: c.line } }, axisTick: { show: false }, splitLine: { show: false },
        axisLabel: axisLabel(c, { hideOverlap: true, formatter: (v: number) => (short ? hm(v / 1000) : s.step === "1mo" ? new Intl.DateTimeFormat("fr-FR", { month: "short", year: "2-digit", timeZone: "Europe/Paris" }).format(v) : dayMonth(v / 1000)) }),
      },
      yAxis: { type: "value", splitNumber: 3, axisLine: { show: false }, splitLine: { lineStyle: { color: c.line } }, axisLabel: axisLabel(c, { formatter: (v: number) => nf(v, v % 1 ? (Math.abs(v) < 1 ? 2 : 1) : 0) }) },
      series,
    }, { notMerge: true });
  }

  private onCell(c: HeatCell | null): void {
    if (!c) return this.onHover(null);
    const month = c.unit === "month", mid = c.col.ts + (month ? 14 * DAY : 0) + c.hour * 3600 + 1800;
    const title = `${month ? `${monthLong(c.col.ts)} · moyenne` : dayShort(c.col.ts)} · ${c.hour} h`;
    this.onHover({ title, consKw: c.kw, prodKw: 0, netKw: c.kw ?? 0, energyKwh: c.kw, refKw: c.normal, mid });
  }

  private onPointer = (e: { axesInfo?: { value: number }[] }) => {
    const x = e.axesInfo?.[0]?.value;
    if (x == null || !this.main?.points.length) return;
    const half = halfStep(this.main.step), ts = x / 1000 - half, pts = this.main.points;
    let lo = 0, hi = pts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pts[mid].ts < ts) lo = mid + 1;
      else hi = mid;
    }
    const i = lo > 0 && Math.abs(pts[lo - 1].ts - ts) < Math.abs(pts[lo].ts - ts) ? lo - 1 : lo;
    this.hover(i);
  };

  private hover(i: number): void {
    if (i === this.hoverIdx) return;
    this.hoverIdx = i;
    const s = this.main;
    if (i < 0 || !s) return this.onHover(null);
    const p = s.points[i], hours = Math.max(p.hours, 1e-6), step = s.step;
    const mid = step === "1d" ? p.ts + 12 * 3600 : step === "1mo" ? p.ts + 15 * DAY : p.ts + (hours * 3600) / 2;
    const title = step === "1mo" ? monthLong(p.ts) : step === "1d" ? fullDate(p.ts) : `${dayShort(p.ts)} · ${hm(p.ts)}`;
    this.onHover({
      title: `Moyenne · ${title}`, consKw: p.cons_kwh / hours, prodKw: p.prod_kwh / hours, netKw: (p.import_kwh - p.export_kwh) / hours,
      energyKwh: p.cons_kwh, refKw: p.normal_kwh == null ? null : p.normal_kwh / hours, mid,
    });
  }
}
