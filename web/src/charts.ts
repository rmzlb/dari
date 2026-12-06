/* ECharts, tree-shaken, plus the shared chart look (recessive axes, crosshair tooltip, design tokens). */
import * as echarts from "echarts/core";
import { BarChart, LineChart } from "echarts/charts";
import { DataZoomComponent, GridComponent, MarkLineComponent, TooltipComponent } from "echarts/components";
import { CanvasRenderer } from "echarts/renderers";

echarts.use([LineChart, BarChart, GridComponent, TooltipComponent, DataZoomComponent, MarkLineComponent, CanvasRenderer]);

export { echarts };
export type Chart = echarts.ECharts;

export interface Palette { ink: string; ink2: string; ink3: string; ink4: string; line: string; zone: string; bg: string; sol: string; alert: string; ok: string; f: string; fm: string; tip: string; }

export function palette(): Palette {
  const css = getComputedStyle(document.documentElement);
  const v = (n: string) => css.getPropertyValue(n).trim();
  return {
    ink: v("--ink"), ink2: v("--ink2"), ink3: v("--ink3"), ink4: v("--ink4"), line: v("--line"), zone: v("--zone"), bg: v("--bg"),
    sol: v("--sol"), alert: v("--alert"), ok: v("--ok"), f: v("--f"), fm: v("--fm"), tip: v("--tip"),
  };
}

export const alpha = (hex: string, a: number): string => {
  let h = hex.replace("#", "");
  if (h.length === 3) h = h.split("").map((x) => x + x).join("");
  const n = parseInt(h, 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
};

/** Chart bound to an element, resized with it, disposed by the caller. */
export function mountChart(el: HTMLElement): { chart: Chart; dispose: () => void } {
  const chart = echarts.init(el, undefined, { renderer: "canvas" });
  const ro = new ResizeObserver(() => chart.resize());
  ro.observe(el);
  return { chart, dispose: () => { ro.disconnect(); chart.dispose(); } };
}

export function tooltip(c: Palette, formatter: (params: unknown) => string, pointer: "line" | "shadow" = "line"): Record<string, unknown> {
  return {
    trigger: "axis",
    confine: true,
    backgroundColor: c.tip,
    borderColor: c.line,
    borderWidth: 1,
    padding: [8, 10],
    textStyle: { color: c.ink, fontSize: 12, fontFamily: c.f },
    axisPointer: { type: pointer, lineStyle: { color: c.ink3, width: 1 }, shadowStyle: { color: alpha(c.ink, 0.06) } },
    formatter,
  };
}

export const axisLabel = (c: Palette, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ color: c.ink3, fontSize: 10.5, fontFamily: c.fm, ...extra });

/** One tooltip row: swatch, value, series name. Values are pre-formatted, names are trusted constants. */
export const tipRow = (swatch: string, value: string, name: string, dashed = false): string =>
  `<div class="tt-row"><i style="${dashed ? `border-top:2px dashed ${swatch};height:0` : `background:${swatch}`}"></i><b>${value}</b><span>${name}</span></div>`;
