/* History explorer: a navigator over the whole history drives a detail chart at adaptive resolution,
   with last year's same window as a dashed overlay and the energy flows of the window. */
import { getJSON, homeApi } from "./api";
import { alpha, axisLabel, mountChart, palette, tipRow, tooltip, type Chart } from "./charts";
import type { Metric, Series, SeriesPoint } from "./types";
import { dayMonth, dayShort, esc, eur, fullDate, hm, ic, isoDay, kwh, nf } from "./ui";

const DAY = 86400;
const YEAR_SHIFT = 364 * DAY;
type Step = Series["step"];
type Preset = "24h" | "7d" | "30d" | "1y" | "all";
const PRESETS: [Preset, string][] = [["24h", "24 h"], ["7d", "7 j"], ["30d", "30 j"], ["1y", "1 an"], ["all", "Tout"]];
const STEP_SEC: Record<Step, number> = { "5m": 300, "1h": 3600, "1d": DAY, "1mo": 30 * DAY };

export interface HoverPoint { p: SeriesPoint; o: SeriesPoint | null; step: Step; }

/** Same rule as the backend, so the overlay can be requested in parallel at the same step. */
function autoStep(from: number, to: number, now: number): Step {
  const span = to - from;
  if (span <= 60 * 3600 && from >= now - 34 * DAY) return "5m";
  if (span <= 62 * DAY) return "1h";
  if (span <= 3 * 366 * DAY) return "1d";
  return "1mo";
}

const isBars = (s: Step) => s === "1d" || s === "1mo";
const halfStep = (s: Step) => (s === "1d" ? DAY / 2 : s === "1mo" ? 15 * DAY : 0);
type Key = "cons_kwh" | "prod_kwh" | "cost_eur" | "saved_eur";
type Unit = "kwh" | "eur";
const perHour = (p: SeriesPoint, k: Key) => p[k] / Math.max(p.hours, 1e-6);
/* Series keys and labels per unit: energy flows, or what the grid cost and what the sun saved (HP/HC hour by hour). */
const KEYS: Record<Unit, { a: Key; b: Key; la: string; lb: string }> = {
  kwh: { a: "cons_kwh", b: "prod_kwh", la: "Conso", lb: "Production" },
  eur: { a: "cost_eur", b: "saved_eur", la: "Coût réseau", lb: "Économisé" },
};

export class HistoryExplorer {
  private detail: { chart: Chart; dispose: () => void };
  private nav: { chart: Chart; dispose: () => void };
  private from: number;
  private to: number;
  private dataStart: number;
  private main: Series | null = null;
  private overlay: Series | null = null;
  private overlayOn = true;
  private metric: Metric = "cons";
  private unit: Unit = "kwh";
  private timer = 0;
  private ctrl: AbortController | null = null;
  private navReady = false;
  private hoverIdx = -1;

  constructor(private root: HTMLElement, private homeId: string, private onHover: (h: HoverPoint | null) => void) {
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
        <button type="button" class="lg-toggle" data-overlay aria-pressed="true"><i class="dash"></i>Il y a un an</button>
        <span class="hx-unit" data-b="unit"></span>
        <span class="seg sm" role="group" aria-label="Unité"><button type="button" data-unit="kwh" aria-pressed="true">kWh</button><button type="button" data-unit="eur" aria-pressed="false">€</button></span>
      </div>
      <div class="hx-chart"><div class="chart" data-b="detail"></div></div>
      <div class="hx-navc"><div class="chart" data-b="nav"></div></div>
      <div class="hx-flows" data-b="flows"></div>`;
    this.detail = mountChart(root.querySelector<HTMLElement>('[data-b="detail"]')!);
    this.nav = mountChart(root.querySelector<HTMLElement>('[data-b="nav"]')!);
    root.addEventListener("click", this.onClick);
    this.nav.chart.on("datazoom", this.onZoom);
    this.detail.chart.on("updateAxisPointer", this.onPointer as never);
    this.detail.chart.getZr().on("globalout", () => this.hover(-1));
    this.markPreset();
    this.schedule(0);
    this.loadNavigator();
  }

  destroy(): void {
    clearTimeout(this.timer);
    this.ctrl?.abort();
    this.detail.dispose();
    this.nav.dispose();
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
    const un = t.closest<HTMLElement>("[data-unit]");
    if (un) {
      this.unit = un.dataset.unit as Unit;
      this.root.querySelectorAll<HTMLElement>("[data-unit]").forEach((b) => b.setAttribute("aria-pressed", String(b === un)));
      const k = KEYS[this.unit];
      this.root.querySelector('[data-b="la"]')!.textContent = k.la;
      this.root.querySelector('[data-b="lb"]')!.textContent = k.lb;
      return void this.load();
    }
    const ov = t.closest<HTMLElement>("[data-overlay]");
    if (ov) {
      this.overlayOn = !this.overlayOn;
      ov.setAttribute("aria-pressed", String(this.overlayOn));
      this.render();
    }
  };

  private applyPreset(p: Preset): void {
    const now = this.now();
    const span = p === "24h" ? DAY : p === "7d" ? 7 * DAY : p === "30d" ? 30 * DAY : p === "1y" ? 365 * DAY : now - this.dataStart;
    this.setWindow(Math.max(this.dataStart, now - span), now);
  }

  private setWindow(from: number, to: number): void {
    this.from = Math.round(from);
    this.to = Math.round(to);
    if (this.navReady) this.nav.chart.dispatchAction({ type: "dataZoom", dataZoomIndex: 0, startValue: this.from * 1000, endValue: this.to * 1000 });
    this.markPreset();
    this.schedule(60);
  }

  private onZoom = () => {
    const dz = (this.nav.chart.getOption() as { dataZoom: { start: number; end: number }[] }).dataZoom[0];
    const min = this.dataStart, max = this.now();
    this.from = Math.round(min + ((max - min) * dz.start) / 100);
    this.to = Math.round(min + ((max - min) * dz.end) / 100);
    this.markPreset();
    this.renderRange();
    this.schedule(220);
  };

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
    this.renderRange();
  }

  private renderRange(): void {
    const span = this.to - this.from;
    const sameYear = isoDay(this.from).slice(0, 4) === isoDay(this.to).slice(0, 4);
    const txt = span < 36 * 3600 ? `${dayShort(this.from)} ${hm(this.from)} – ${hm(this.to)}` : `${sameYear ? dayMonth(this.from) : fullDate(this.from)} – ${fullDate(this.to)}`;
    const el = this.root.querySelector('[data-b="range"]');
    if (el) el.textContent = txt;
  }

  private schedule(ms: number): void {
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.load(), ms);
  }

  private url(from: number, to: number, step?: Step): string {
    return homeApi(this.homeId, `/energy/series?from=${Math.floor(from)}&to=${Math.ceil(to)}${step ? `&step=${step}` : ""}`);
  }

  private async load(): Promise<void> {
    this.ctrl?.abort();
    const ctrl = (this.ctrl = new AbortController());
    const step = this.stepFor();
    const [main, ov] = await Promise.all([
      getJSON<Series>(this.url(this.from, this.to, step), ctrl.signal),
      getJSON<Series>(this.url(this.from - YEAR_SHIFT, this.to - YEAR_SHIFT, step), ctrl.signal),
    ]);
    if (ctrl.signal.aborted || !main?.available) return;
    this.main = main;
    this.overlay = ov?.available && ov.points.length ? ov : null;
    this.render();
    this.renderFlows();
  }

  /** Money reads per day: euros never go below the hour, and switch to days past a two-day window. */
  private stepFor(): Step {
    const s = autoStep(this.from, this.to, this.now());
    if (this.unit !== "eur") return s;
    if (s === "5m") return "1h";
    return s === "1h" && this.to - this.from > 2 * DAY ? "1d" : s;
  }

  private async loadNavigator(): Promise<void> {
    const now = this.now();
    const s = await getJSON<Series>(this.url(now - 6 * 365 * DAY, now, "1d"));
    if (!s?.available) return;
    if (s.data_start) this.dataStart = Math.min(s.data_start, this.from);
    const c = palette(), min = this.dataStart * 1000, max = now * 1000;
    const pts = s.points.map((p) => [(p.ts + DAY / 2) * 1000, p.cons_kwh]);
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
        { type: "line", data: pts, showSymbol: false, silent: true, lineStyle: { width: 1, color: alpha(c.ink, 0.5) }, areaStyle: { color: alpha(c.ink, 0.12) } },
        { type: "line", data: prod, showSymbol: false, silent: true, lineStyle: { width: 1, color: c.sol } },
        { type: "line", data: pts, xAxisIndex: 1, yAxisIndex: 1, showSymbol: false, silent: true, lineStyle: { opacity: 0 } },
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

  private render(): void {
    const s = this.main;
    if (!s) return;
    /* Daily and monthly buckets are energy (kWh); they are drawn as bars only while they stay readable. */
    const c = palette(), energy = isBars(s.step), bars = energy && s.points.length <= 70, half = halfStep(s.step), step = STEP_SEC[s.step];
    const eurMode = this.unit === "eur", K = KEYS[this.unit];
    const value = (p: SeriesPoint, k: Key) => (energy ? p[k] : perHour(p, k));
    const series = (src: SeriesPoint[], k: Key, shift = 0) => {
      const out: (number | null)[][] = [];
      src.forEach((p, i) => {
        const prev = src[i - 1];
        if (!bars && prev && p.ts - prev.ts > Math.max(step, prev.hours * 3600) * 1.6) out.push([(prev.ts + shift + step) * 1000, null]);
        out.push([(p.ts + shift + half) * 1000, Math.round(value(p, k) * 1000) / 1000]);
      });
      return out;
    };
    const per = s.step === "1d" ? " / jour" : " / mois";
    const unit = eurMode ? (energy ? `€${per}` : "€ / h") : energy ? `kWh${per}` : "kW moyen";
    const unitEl = this.root.querySelector('[data-b="unit"]');
    if (unitEl) unitEl.textContent = unit;
    const metricKey = this.metric === "cons" ? K.a : K.b;
    const ovColor = this.metric === "cons" ? c.ink3 : alpha(c.sol, 0.85);
    const ovData = this.overlayOn && this.overlay ? series(this.overlay.points, metricKey, YEAR_SHIFT) : [];
    const short = this.to - this.from <= 2 * DAY;
    const dec = eurMode || !energy ? 2 : 1, u = eurMode ? "€" : energy ? "kWh" : "kW";
    const fmtV = (v: number | null | undefined) => (v == null ? "—" : `${nf(v, dec)} ${u}`);
    this.detail.chart.setOption({
      animation: false,
      grid: { left: 40, right: 8, top: 10, bottom: 24 },
      tooltip: tooltip(c, (params: unknown) => {
        const arr = params as { seriesId: string; value: [number, number | null] }[];
        if (!arr?.length) return "";
        const ts = arr[0].value[0] / 1000 - half;
        const title = s.step === "1mo" ? new Intl.DateTimeFormat("fr-FR", { month: "long", year: "numeric", timeZone: "Europe/Paris" }).format(ts * 1000) : energy ? fullDate(ts) : `${dayShort(ts)} · ${hm(ts)}`;
        const get = (id: string) => arr.find((p) => p.seriesId === id)?.value[1];
        return `<div class="tt-t">${esc(title)}</div>${tipRow(c.ink, fmtV(get("cons")), K.la)}${tipRow(c.sol, fmtV(get("prod")), K.lb)}${ovData.length ? tipRow(ovColor, fmtV(get("ov")), "Il y a un an", true) : ""}`;
      }, bars ? "shadow" : "line"),
      xAxis: {
        type: "time", min: this.from * 1000, max: this.to * 1000,
        axisLine: { lineStyle: { color: c.line } }, axisTick: { show: false }, splitLine: { show: false },
        axisLabel: axisLabel(c, { hideOverlap: true, formatter: (v: number) => (short ? hm(v / 1000) : s.step === "1mo" ? new Intl.DateTimeFormat("fr-FR", { month: "short", year: "2-digit", timeZone: "Europe/Paris" }).format(v) : dayMonth(v / 1000)) }),
      },
      yAxis: { type: "value", splitNumber: 3, axisLine: { show: false }, splitLine: { lineStyle: { color: c.line } }, axisLabel: axisLabel(c, { formatter: (v: number) => nf(v, v % 1 ? (Math.abs(v) < 1 ? 2 : 1) : 0) }) },
      series: [
        bars
          ? { id: "cons", name: K.la, type: "bar", data: series(s.points, K.a), itemStyle: { color: alpha(c.ink, 0.85), borderRadius: [3, 3, 0, 0] }, barMaxWidth: 12, barGap: "20%" }
          : { id: "cons", name: K.la, type: "line", data: series(s.points, K.a), showSymbol: false, connectNulls: false, lineStyle: { width: 2, color: c.ink }, itemStyle: { color: c.ink }, areaStyle: { color: alpha(c.ink, 0.07) } },
        bars
          ? { id: "prod", name: K.lb, type: "bar", data: series(s.points, K.b), itemStyle: { color: c.sol, borderRadius: [3, 3, 0, 0] }, barMaxWidth: 12 }
          : { id: "prod", name: K.lb, type: "line", data: series(s.points, K.b), showSymbol: false, connectNulls: false, lineStyle: { width: 2, color: c.sol }, itemStyle: { color: c.sol }, areaStyle: { color: alpha(c.sol, 0.16) } },
        { id: "ov", name: "Il y a un an", type: "line", data: ovData, step: bars ? "middle" : false, showSymbol: false, connectNulls: false, lineStyle: { width: 1.5, type: "dashed", color: ovColor }, itemStyle: { color: ovColor }, z: 1 },
      ],
    }, { notMerge: true });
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
    const p = s.points[i];
    const o = this.overlay?.points.find((q) => Math.abs(q.ts + YEAR_SHIFT - p.ts) < STEP_SEC[s.step] / 2) ?? null;
    this.onHover({ p, o, step: s.step });
  }

  private renderFlows(): void {
    const el = this.root.querySelector<HTMLElement>('[data-b="flows"]');
    const t = this.main?.totals;
    if (!el || !t) return;
    const own = t.self_kwh, exp = t.export_kwh, imp = t.import_kwh, prod = t.prod_kwh, cons = t.cons_kwh;
    const selfUse = prod > 0.05 ? (own / prod) * 100 : null, cover = cons > 0.05 ? (own / cons) * 100 : null;
    el.innerHTML = `<div class="fl-wrap">${flowSVG(prod, exp, own, imp, cons)}</div>
      <div class="hx-kpis">
        <div><span class="cap">Autoconsommation</span><b>${selfUse == null ? "—" : nf(selfUse) + " %"}</b></div>
        <div><span class="cap">Couverture solaire</span><b>${cover == null ? "—" : nf(cover) + " %"}</b></div>
        <div><span class="cap">Coût réseau</span><b>${eur(t.cost_eur)}</b></div>
        <div><span class="cap">Économisé</span><b class="sol">${eur(t.saved_eur)}</b></div>
      </div>`;
  }
}

/** Sources on top (Soleil, Réseau), uses below (Export, Maison), ribbons sized by kWh. */
function flowSVG(prod: number, exp: number, own: number, imp: number, cons: number): string {
  const W = 1000, H = 108, gap = 14, top = 26, bar = 8, bot = H - 26 - bar;
  const total = Math.max(prod + imp, 0.001), k = (W - gap) / total;
  const xs = { solExp: 0, solOwn: exp * k, grid: prod * k + gap };
  const xb = { exp: 0, own: exp * k + gap, imp: (exp + own) * k + gap };
  const band = (x0: number, x1: number, y0: number, w: number, color: string, op: number) => {
    if (w < 0.5) return "";
    const ym = (top + bar + bot) / 2;
    return `<path d="M${x0},${y0}C${x0},${ym} ${x1},${ym} ${x1},${bot}L${x1 + w},${bot}C${x1 + w},${ym} ${x0 + w},${ym} ${x0 + w},${y0}Z" fill="${color}" fill-opacity="${op}"/>`;
  };
  const rect = (x: number, y: number, w: number, color: string) => (w < 0.5 ? "" : `<rect x="${x}" y="${y}" width="${w}" height="${bar}" rx="2" fill="${color}"/>`);
  const label = (name: string, v: number) => `<span><em>${name}</em> ${kwh(v)} kWh</span>`;
  return `<svg class="fl" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Flux d’énergie de la période">
    ${band(xs.solExp, xb.exp, top + bar, exp * k, "var(--sol)", 0.18)}
    ${band(xs.solOwn, xb.own, top + bar, own * k, "var(--sol)", 0.4)}
    ${band(xs.grid, xb.imp, top + bar, imp * k, "var(--ink)", 0.16)}
    ${rect(xs.solExp, top, prod * k, "var(--sol)")}${rect(xs.grid, top, imp * k, "var(--ink2)")}
    ${rect(xb.exp, bot, exp * k, "var(--sol)")}${rect(xb.own, bot, cons * k, "var(--ink)")}
  </svg>
  <div class="fl-lab top">${label("Soleil", prod)}${label("Réseau", imp)}</div>
  <div class="fl-lab bot">${label("Export", exp)}${label("Maison", cons)}</div>`;
}
