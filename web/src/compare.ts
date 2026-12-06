/* Period comparator: a day, week, month or year against last year, the previous period or any other one. */
import { getJSON, homeApi } from "./api";
import { alpha, axisLabel, mountChart, palette, tipRow, tooltip, type Chart } from "./charts";
import type { Comparison, Metric, Unit } from "./types";
import { chip, delta, esc, ic, kwh, nf } from "./ui";

const UNITS: [Unit, string][] = [["day", "Jour"], ["week", "Semaine"], ["month", "Mois"], ["year", "Année"]];
type Ref = "yoy" | "prev" | "custom";

/* Calendar arithmetic on YYYY-MM-DD strings (no timezone involved). */
const parse = (d: string) => { const [y, m, day] = d.split("-").map(Number); return new Date(Date.UTC(y, m - 1, day)); };
const iso = (d: Date) => d.toISOString().slice(0, 10);
function shift(d: string, unit: Unit, n: number): string {
  const t = parse(d);
  if (unit === "day") t.setUTCDate(t.getUTCDate() + n);
  else if (unit === "week") t.setUTCDate(t.getUTCDate() + 7 * n);
  else if (unit === "month") { t.setUTCDate(1); t.setUTCMonth(t.getUTCMonth() + n); }
  else t.setUTCFullYear(t.getUTCFullYear() + n);
  return iso(t);
}

export class Comparator {
  private unit: Unit = "month";
  private a: string;
  private ref: Ref = "yoy";
  private b = "";
  private metric: Metric = "cons";
  private data: Comparison | null = null;
  private chart: { chart: Chart; dispose: () => void };
  private ctrl: AbortController | null = null;

  constructor(private root: HTMLElement, private homeId: string, private today: string, private onMetric: (m: Metric) => void) {
    this.a = today;
    root.innerHTML = `
      <div class="cm-h">
        <span class="cap">Comparer</span>
        <div class="seg" role="group" aria-label="Période">${UNITS.map(([u, l]) => `<button type="button" data-unit="${u}">${l}</button>`).join("")}</div>
        <div class="seg" role="group" aria-label="Mesure"><button type="button" data-metric="cons">Conso</button><button type="button" data-metric="prod">Production</button></div>
      </div>
      <div class="cm-row">
        <div class="cm-side a">
          <div class="cm-pick">
            <button type="button" class="ibtn" data-anav="-1" aria-label="Période précédente">${ic("chevL", 15)}</button>
            <span class="cm-label" data-b="alabel"></span>
            <button type="button" class="ibtn" data-anav="1" aria-label="Période suivante">${ic("chevR", 15)}</button>
          </div>
          <div class="cm-val"><b data-b="aval">—</b><small>kWh</small><span data-b="chip"></span></div>
          <span class="s" data-b="anote"></span>
        </div>
        <div class="cm-side b">
          <div class="cm-pick">
            <select data-b="ref" aria-label="Comparer à">
              <option value="yoy">L’an dernier</option>
              <option value="prev">Période précédente</option>
              <option value="custom">Autre période…</option>
            </select>
            <input data-b="bdate" hidden aria-label="Période de référence" />
          </div>
          <div class="cm-val ref"><b data-b="bval">—</b><small>kWh</small></div>
          <span class="s" data-b="bnote"></span>
        </div>
      </div>
      <div class="legend"><span><i data-b="aswatch"></i><span data-b="alegend">Période</span></span><span><i style="background:var(--ink4)"></i><span data-b="blegend">Référence</span></span></div>
      <div class="cm-chart"><div class="chart" data-b="chart"></div></div>`;
    this.chart = mountChart(root.querySelector<HTMLElement>('[data-b="chart"]')!);
    root.addEventListener("click", this.onClick);
    root.addEventListener("change", this.onChange);
    this.setMetric(this.metric);
    this.sync();
    this.load();
  }

  destroy(): void {
    this.ctrl?.abort();
    this.chart.dispose();
  }

  setMetric(m: Metric): void {
    this.metric = m;
    this.root.querySelectorAll<HTMLElement>("[data-metric]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.metric === m)));
    this.render();
  }

  /** Entry point from an écart tile: current period vs last year. */
  focus(unit: Unit): void {
    this.unit = unit;
    this.a = this.today;
    this.ref = "yoy";
    this.sync();
    this.load();
    this.root.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
  }

  private onClick = (e: Event) => {
    const t = e.target as HTMLElement;
    const mb = t.closest<HTMLElement>("[data-metric]");
    if (mb) return this.onMetric(mb.dataset.metric as Metric);
    const u = t.closest<HTMLElement>("[data-unit]");
    if (u) {
      this.unit = u.dataset.unit as Unit;
      this.a = this.today;
      if (this.ref === "custom") this.b = shift(this.a, this.unit, -1);
      this.sync();
      return this.load();
    }
    const nav = t.closest<HTMLElement>("[data-anav]");
    if (nav) {
      const next = shift(this.a, this.unit, Number(nav.dataset.anav));
      this.a = next > this.today ? this.today : next;
      this.sync();
      this.load();
    }
  };

  private onChange = (e: Event) => {
    const t = e.target as HTMLInputElement | HTMLSelectElement;
    if (t.dataset.b === "ref") {
      this.ref = t.value as Ref;
      if (this.ref === "custom") this.b = shift(this.a, this.unit, -1);
      this.sync();
      this.load();
    } else if (t.dataset.b === "bdate" && t.value) {
      this.b = this.unit === "month" ? `${t.value}-01` : this.unit === "year" ? `${t.value}-01-01` : t.value;
      this.load();
    }
  };

  private sync(): void {
    this.root.querySelectorAll<HTMLElement>("[data-unit]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.unit === this.unit)));
    const sel = this.root.querySelector<HTMLSelectElement>('[data-b="ref"]')!;
    sel.value = this.ref;
    const input = this.root.querySelector<HTMLInputElement>('[data-b="bdate"]')!;
    input.hidden = this.ref !== "custom";
    if (this.ref === "custom") {
      input.type = this.unit === "month" ? "month" : this.unit === "year" ? "number" : "date";
      input.min = this.unit === "year" ? "2000" : "";
      input.max = this.unit === "year" ? this.today.slice(0, 4) : this.unit === "month" ? this.today.slice(0, 7) : this.today;
      input.value = this.unit === "month" ? this.b.slice(0, 7) : this.unit === "year" ? this.b.slice(0, 4) : this.b;
    }
    const next = this.root.querySelector<HTMLButtonElement>('[data-anav="1"]')!;
    next.disabled = shift(this.a, this.unit, 1) > this.today;
  }

  private async load(): Promise<void> {
    this.ctrl?.abort();
    const ctrl = (this.ctrl = new AbortController());
    const q = `unit=${this.unit}&a=${this.a}&ref=${this.ref}${this.ref === "custom" && this.b ? `&b=${this.b}` : ""}`;
    const d = await getJSON<Comparison>(homeApi(this.homeId, `/energy/compare?${q}`), ctrl.signal);
    if (ctrl.signal.aborted || !d?.available) return;
    this.data = d;
    this.sync();
    this.render();
  }

  private render(): void {
    const d = this.data;
    if (!d) return;
    const m = this.metric, cons = m === "cons";
    const pick = (t: { cons_kwh: number; prod_kwh: number }) => (cons ? t.cons_kwh : t.prod_kwh);
    const set = (k: string, html: string) => { const el = this.root.querySelector(`[data-b="${k}"]`); if (el) el.innerHTML = html; };
    const matchedA = cons ? d.cmp.a_cons : d.cmp.a_prod, matchedB = cons ? d.cmp.b_cons : d.cmp.b_prod;
    set("alabel", esc(d.a.label));
    set("aval", kwh(pick(d.a.totals)));
    set("chip", chip(delta(matchedA, matchedB, m)));
    set("anote", d.in_progress ? "en cours" : "");
    set("bval", kwh(pick(d.b.totals)));
    const notes = [esc(d.b.label)];
    if (d.in_progress) notes.push(`au même point · ${kwh(pick(d.b_full))} kWh au total`);
    if (d.cmp.since) notes.push(`données depuis ${esc(d.cmp.since)}`);
    set("bnote", notes.join(" · "));
    set("alegend", esc(d.a.label));
    set("blegend", esc(d.b.label));
    const sw = this.root.querySelector<HTMLElement>('[data-b="aswatch"]');
    if (sw) sw.style.background = cons ? "var(--ink)" : "var(--sol)";

    const c = palette(), aColor = cons ? c.ink : c.sol;
    const labels = d.buckets.map((b) => b.label);
    const av = d.buckets.map((b) => (cons ? b.a_cons : b.a_prod));
    const bv = d.buckets.map((b) => (cons ? b.b_cons : b.b_prod));
    const fmt = (v: number | null | undefined) => (v == null ? "—" : `${nf(v, v >= 100 ? 0 : 1)} kWh`);
    const unitWord = d.unit === "day" ? "h" : "";
    this.chart.chart.setOption({
      animation: false,
      grid: { left: 40, right: 6, top: 10, bottom: 24 },
      tooltip: tooltip(c, (params: unknown) => {
        const arr = params as { dataIndex: number }[];
        if (!arr?.length) return "";
        const i = arr[0].dataIndex, a = av[i], b = bv[i], dl = a != null && b != null ? delta(a, b, m) : null;
        return `<div class="tt-t">${esc(labels[i])}${unitWord}${dl ? ` · <span class="tt-d ${dl.tone}">${dl.txt}</span>` : ""}</div>${tipRow(aColor, fmt(a), esc(d.a.label))}${tipRow(c.ink3, fmt(b), esc(d.b.label))}`;
      }, "shadow"),
      xAxis: { type: "category", data: labels, axisLine: { lineStyle: { color: c.line } }, axisTick: { show: false }, axisLabel: axisLabel(c, { hideOverlap: true, interval: d.unit === "month" ? 4 : d.unit === "day" ? 2 : 0 }) },
      yAxis: { type: "value", splitNumber: 3, axisLine: { show: false }, splitLine: { lineStyle: { color: c.line } }, axisLabel: axisLabel(c, { formatter: (v: number) => nf(v, v % 1 ? 1 : 0) }) },
      series: [
        { id: "b", type: "bar", data: bv, itemStyle: { color: alpha(c.ink3, 0.45), borderRadius: [3, 3, 0, 0] }, barMaxWidth: 16, barGap: "12%" },
        { id: "a", type: "bar", data: av, itemStyle: { color: aColor, borderRadius: [3, 3, 0, 0] }, barMaxWidth: 16 },
      ],
    }, { notMerge: true });
  }
}
