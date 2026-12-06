/* Grid electricity cost per month over the last twelve months against the same months a year earlier, with the
   index (the month ÷ the same month a year earlier × 100) under each month. The current month adds its
   forecast. Costs use today's tariff, like the rest of the page. */
import { getJSON, homeApi } from "./api";
import { alpha, axisLabel, mountChart, palette, tipRow, tooltip, type Chart } from "./charts";
import type { Comparison, Series, SeriesPoint } from "./types";
import { esc, eur, isoDay, kwh, nf } from "./ui";

interface Month { key: string; cost: number | null; kwh: number | null; prev: number | null; forecast: number | null; samePoint: number | null; partial: boolean; prevPartial: boolean; }

const DAY = 86400;
const SHORT = new Intl.DateTimeFormat("fr-FR", { month: "short", timeZone: "UTC" });
const LONG = new Intl.DateTimeFormat("fr-FR", { month: "long", year: "numeric", timeZone: "UTC" });
const monthDate = (key: string) => { const [y, m] = key.split("-").map(Number); return Date.UTC(y, m - 1, 15); };
const ratio = (a: number, b: number) => (b > 0.05 ? Math.round((a / b) * 100) : null);
const tone = (v: number | null) => (v == null ? "" : v > 115 ? "hot" : v < 90 ? "good" : "");
const money = (v: number | null, partial: boolean) => (v != null ? eur(v) : partial ? "incomplet" : "—");

/** "YYYY-MM" of the month `back` months before the one holding `ts` (Paris time). */
function monthKey(ts: number, back: number): string {
  const [y, m] = isoDay(ts).slice(0, 7).split("-").map(Number), t = y * 12 + (m - 1) - back;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, "0")}`;
}

/** A month's cost only when the data covers at least 95 % of it, so a partial month never passes for a full one. */
function fullCost(p: SeriesPoint | undefined): number | null {
  if (!p) return null;
  const [y, m] = isoDay(p.ts).slice(0, 7).split("-").map(Number);
  return p.hours >= 0.95 * new Date(Date.UTC(y, m, 0)).getUTCDate() * 24 ? p.cost_eur : null;
}

/** Index of a month: full months against full months; the current month by its forecast, else at the same point. */
function indexOf(m: Month, current: boolean): number | null {
  if (!current) return m.cost != null && m.prev != null ? ratio(m.cost, m.prev) : null;
  if (m.forecast != null && m.prev != null) return ratio(m.forecast, m.prev);
  return m.cost != null && m.samePoint != null ? ratio(m.cost, m.samePoint) : null;
}

export class MonthlyCost {
  private chart: { chart: Chart; dispose: () => void };
  private series: Series | null = null;
  private month: Comparison | null = null;

  constructor(private root: HTMLElement, private homeId: string) {
    root.innerHTML = `
      <div class="mc-h"><span class="cap">Coût par mois</span><span class="mc-sum" data-b="sum"></span>
        <span class="legend"><span><i style="background:var(--ink)"></i>12 derniers mois</span><span><i class="ghost"></i>Prévu</span><span><i class="prev"></i>Un an avant</span></span>
      </div>
      <div class="mc-chart"><div class="chart" data-b="chart"></div></div>
      <div class="mc-idx" data-b="idx"></div>
      <p class="mc-note">Électricité achetée au réseau, au tarif actuel. Indice : le mois ÷ le même mois un an avant × 100 (100 = pareil).</p>`;
    this.chart = mountChart(root.querySelector<HTMLElement>('[data-b="chart"]')!);
    void this.load();
  }

  destroy(): void {
    this.chart.dispose();
  }

  /** Month comparison of the page summary: its forecast completes the current month. Refreshes the months too. */
  setMonth(c: Comparison | null): void {
    this.month = c;
    void this.load();
  }

  private async load(): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    const s = await getJSON<Series>(homeApi(this.homeId, `/energy/series?from=${now - 760 * DAY}&to=${now}&step=1mo`));
    if (!s?.available) return;
    this.series = s;
    this.render();
  }

  private months(): Month[] {
    const now = Date.now() / 1000, cur = this.month?.in_progress ? this.month : null;
    const by = new Map((this.series?.points ?? []).map((p) => [isoDay(p.ts).slice(0, 7), p]));
    return Array.from({ length: 12 }, (_, i) => {
      const back = 11 - i, current = back === 0;
      const p = by.get(monthKey(now, back)), old = by.get(monthKey(now, back + 12));
      const cost = current ? p?.cost_eur ?? null : fullCost(p), prev = fullCost(old);
      return {
        key: monthKey(now, back),
        cost,
        kwh: cost != null ? p?.cons_kwh ?? null : null,
        prev,
        forecast: current ? cur?.forecast?.cost_eur ?? null : null,
        samePoint: current ? cur?.b.totals.cost_eur ?? null : null,
        partial: !!p && cost == null,
        prevPartial: !!old && prev == null,
      };
    });
  }

  private render(): void {
    if (!this.series) return;
    const c = palette(), ms = this.months(), last = ms.length - 1;
    const idx = ms.map((m, i) => indexOf(m, i === last));
    const rest = ms.map((m) => (m.forecast != null && m.cost != null && m.forecast > m.cost ? m.forecast - m.cost : null));
    this.chart.chart.setOption({
      animation: false,
      grid: { left: 44, right: 8, top: 12, bottom: 22 },
      tooltip: tooltip(c, (params: unknown) => {
        const i = (params as { dataIndex: number }[])?.[0]?.dataIndex;
        if (i == null) return "";
        const m = ms[i], v = idx[i];
        return `<div class="tt-t">${esc(LONG.format(monthDate(m.key)))}</div>
          ${tipRow(c.ink, money(m.cost, m.partial), i === last ? "à date" : "sur le mois")}
          ${m.forecast != null ? tipRow(c.ink2, eur(m.forecast), "prévu sur le mois", true) : ""}
          ${tipRow(alpha(c.ink, 0.3), money(m.prev, m.prevPartial), "un an avant")}
          ${v != null ? `<div class="tt-row"><i></i><b class="tt-d ${tone(v)}">${v}</b><span>indice</span></div>` : ""}
          ${m.kwh != null ? `<div class="tt-row"><i></i><b>${kwh(m.kwh)} kWh</b><span>consommés</span></div>` : ""}`;
      }, "shadow"),
      xAxis: { type: "category", data: ms.map((m) => SHORT.format(monthDate(m.key))), axisLine: { lineStyle: { color: c.line } }, axisTick: { show: false }, axisLabel: axisLabel(c) },
      yAxis: { type: "value", splitNumber: 3, axisLine: { show: false }, splitLine: { lineStyle: { color: c.line } }, axisLabel: axisLabel(c, { formatter: (v: number) => `${nf(v)} €` }) },
      series: [
        { id: "prev", name: "Un an avant", type: "bar", data: ms.map((m) => m.prev), itemStyle: { color: alpha(c.ink, 0.3), borderRadius: [4, 4, 0, 0] }, barMaxWidth: 16, barGap: "15%" },
        { id: "done", name: "12 derniers mois", type: "bar", stack: "now", barMaxWidth: 16, itemStyle: { color: alpha(c.ink, 0.88) },
          data: ms.map((m, i) => ({ value: m.cost, itemStyle: { borderRadius: rest[i] != null ? 0 : [4, 4, 0, 0] } })) },
        { id: "rest", name: "Prévu", type: "bar", stack: "now", barMaxWidth: 16, data: rest,
          itemStyle: { color: alpha(c.ink, 0.12), borderColor: alpha(c.ink, 0.7), borderType: "dashed", borderWidth: 1, borderRadius: [4, 4, 0, 0] } },
      ],
    }, { notMerge: true });
    this.root.querySelector('[data-b="idx"]')!.innerHTML = `<span class="cap">Indice</span>${idx.map((v, i) =>
      `<b class="${tone(v)}" title="${esc(LONG.format(monthDate(ms[i].key)))}">${v ?? "—"}</b>`).join("")}`;
    const total = ms.reduce((s, m) => s + (m.forecast ?? m.cost ?? 0), 0);
    const complete = ms.every((m, i) => m.prev != null && (m.cost != null || i === last));
    const ti = complete ? ratio(total, ms.reduce((s, m) => s + (m.prev ?? 0), 0)) : null;
    this.root.querySelector('[data-b="sum"]')!.innerHTML = `${ms[last].forecast != null ? "≈ " : ""}<b>${eur(total)}</b> sur 12 mois${ti != null ? ` · indice <b class="${tone(ti)}">${ti}</b>` : ""}`;
  }
}
