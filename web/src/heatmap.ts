/* Hours × days heat map: one column per day (or per month, its mean day), one row per hour.
   Colour is the mean power, or its gap to habits: orange above, dim green below, grey when usual. */
import { alpha, palette } from "./charts";
import type { Episode, HeatCol, Heatmap } from "./types";
import { esc, eur, kw, kwh, nf } from "./ui";

export type HeatMode = "gap" | "kw";
export interface HeatCell { col: HeatCol; hour: number; kw: number | null; normal: number | null; unit: Heatmap["unit"]; }

const GUTTER = 30, BAND = 10, AXIS = 20;
const fmt = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", ...o });
const DAY_LONG = fmt({ weekday: "short", day: "numeric", month: "short" });
const DAY_MID = fmt({ day: "numeric", month: "short" });
const MONTH = fmt({ month: "short", year: "2-digit" });

/** Colour of one cell, or null when nothing was measured. */
function cellColor(c: ReturnType<typeof palette>, mode: HeatMode, v: number | null, n: number | null, data: Heatmap): string | null {
  if (v == null) return null;
  if (mode === "kw") return alpha(c.ink, 0.07 + 0.88 * Math.pow(Math.min(1, v / data.scale_kw), 0.8));
  if (n == null) return alpha(c.ink, 0.05);
  const t = Math.max(-1, Math.min(1, (v - n) / data.dev_kw));
  if (Math.abs(t) < 0.1) return alpha(c.ink, 0.08);
  return t > 0 ? alpha(c.alert, 0.2 + 0.8 * t) : alpha(c.ok, 0.12 + 0.33 * -t);
}

export class HeatGrid {
  private cv: HTMLCanvasElement;
  private tip: HTMLElement;
  private xs: HTMLElement;
  private data: Heatmap | null = null;
  private eps: Episode[] = [];
  private mode: HeatMode = "gap";
  private ro: ResizeObserver;
  private hot = -1;
  private touched = -1;
  private lastPointer = "mouse";

  constructor(private el: HTMLElement, private onHover: (c: HeatCell | null) => void, private onPick: (col: HeatCol) => void) {
    el.classList.add("hg");
    el.innerHTML = `<div class="hg-y" aria-hidden="true">${[0, 6, 12, 18].map((h) => `<span style="top:calc(${BAND}px + (100% - ${BAND + AXIS}px) * ${h / 24})">${h} h</span>`).join("")}</div>
      <canvas class="hg-cv" role="img" aria-label="Puissance moyenne heure par heure"></canvas>
      <div class="hg-x" aria-hidden="true"></div>
      <div class="hg-tip" hidden></div>`;
    this.cv = el.querySelector("canvas")!;
    this.tip = el.querySelector(".hg-tip")!;
    this.xs = el.querySelector(".hg-x")!;
    this.cv.addEventListener("pointermove", this.onMove);
    this.cv.addEventListener("pointerdown", (e) => { this.lastPointer = e.pointerType; this.onMove(e); });
    this.cv.addEventListener("pointerleave", this.onLeave);
    this.cv.addEventListener("click", this.onClick);
    this.ro = new ResizeObserver(() => this.draw());
    this.ro.observe(el);
  }

  set(data: Heatmap, eps: Episode[], mode: HeatMode): void {
    this.data = data;
    this.eps = eps;
    this.mode = mode;
    this.draw();
  }

  destroy(): void {
    this.ro.disconnect();
  }

  private geom() {
    const W = this.cv.clientWidth, H = this.cv.clientHeight, n = this.data?.cols.length ?? 0;
    const cw = n ? W / n : W, rh = (H - BAND - AXIS) / 24;
    return { W, H, n, cw, rh, gx: cw >= 6 ? 1 : 0, gy: rh >= 6 ? 1 : 0 };
  }

  private draw(): void {
    const d = this.data, ctx = this.cv.getContext("2d");
    if (!d || !ctx) return;
    const { W, H, n, cw, rh, gx, gy } = this.geom();
    if (W < 20 || H < 40) return;
    const dpr = window.devicePixelRatio || 1;
    this.cv.width = Math.round(W * dpr);
    this.cv.height = Math.round(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const c = palette(), round = cw >= 10 && rh >= 8 && typeof ctx.roundRect === "function";
    d.cols.forEach((col, i) => {
      for (let h = 0; h < 24; h++) {
        const fill = cellColor(c, this.mode, col.kw[h], col.normal[h], d);
        if (!fill) continue;
        ctx.fillStyle = fill;
        const x = i * cw, y = BAND + h * rh, w = Math.max(0.6, cw - gx), hh = Math.max(0.6, rh - gy);
        if (round) {
          ctx.beginPath();
          ctx.roundRect(x, y, w, hh, 2);
          ctx.fill();
        } else ctx.fillRect(x, y, w, hh);
      }
    });
    ctx.fillStyle = c.alert;
    const t0 = d.cols[0]?.ts ?? 0, t1 = (d.cols[n - 1]?.ts ?? 0) + (d.unit === "month" ? 31 : 1) * 86400;
    for (const e of this.eps) {
      if (e.end <= t0 || e.start >= t1) continue;
      const a = this.colAt(Math.max(e.start, t0)), b = this.colAt(Math.min(e.end, t1) - 1);
      ctx.fillRect(a * cw, 1, Math.max(2, (b - a + 1) * cw - gx), 4);
    }
    if (this.hot >= 0 && this.hot < n) {
      ctx.strokeStyle = alpha(c.ink, 0.9);
      ctx.lineWidth = 1;
      ctx.strokeRect(this.hot * cw + 0.5, BAND - 1.5, Math.max(1, cw - gx) - 1, 24 * rh + 2);
    }
    this.drawAxis(W, cw, n);
  }

  /** Last column starting at or before a timestamp. */
  private colAt(ts: number): number {
    const cols = this.data?.cols ?? [];
    let i = cols.length - 1;
    while (i > 0 && cols[i].ts > ts) i--;
    return Math.max(0, i);
  }

  private drawAxis(W: number, cw: number, n: number): void {
    const d = this.data!, month = d.unit === "month", minPx = month ? 52 : n <= 8 ? 70 : 54;
    const every = Math.max(1, Math.ceil(minPx / Math.max(cw, 0.1)));
    const label = (col: HeatCol) => (month ? MONTH.format(col.ts * 1000) : n <= 8 ? DAY_LONG.format(col.ts * 1000) : DAY_MID.format(col.ts * 1000));
    const marks: string[] = [];
    for (let i = n - 1; i >= 0; i -= every) {
      const x = i * cw + cw / 2;
      if (x < 18 || x > W - 18) continue;
      marks.push(`<span style="left:${(GUTTER + x).toFixed(1)}px">${esc(label(d.cols[i]))}</span>`);
    }
    this.xs.innerHTML = marks.join("");
  }

  private cellAt(e: PointerEvent): { i: number; h: number } | null {
    const r = this.cv.getBoundingClientRect(), { n, cw, rh } = this.geom();
    const i = Math.floor((e.clientX - r.left) / cw), h = Math.floor((e.clientY - r.top - BAND) / rh);
    return i >= 0 && i < n && h >= 0 && h < 24 ? { i, h } : null;
  }

  private onMove = (e: PointerEvent) => {
    const d = this.data, at = this.cellAt(e);
    if (!d || !at) return this.onLeave();
    const col = d.cols[at.i], v = col.kw[at.h], n = col.normal[at.h];
    if (this.hot !== at.i) {
      this.hot = at.i;
      this.draw();
    }
    this.showTip(e, col, at.h, v, n);
    this.onHover({ col, hour: at.h, kw: v, normal: n, unit: d.unit });
  };

  private onLeave = () => {
    this.tip.hidden = true;
    if (this.hot !== -1) {
      this.hot = -1;
      this.draw();
    }
    this.onHover(null);
  };

  /** Mouse: a click opens the day. Touch: the first tap shows it, a second tap on the same column opens it. */
  private onClick = (e: MouseEvent) => {
    const at = this.cellAt(e as PointerEvent);
    if (!at || !this.data) return;
    if (this.lastPointer === "touch" && this.touched !== at.i) {
      this.touched = at.i;
      return;
    }
    this.touched = -1;
    this.onPick(this.data.cols[at.i]);
  };

  private showTip(e: PointerEvent, col: HeatCol, h: number, v: number | null, n: number | null): void {
    const month = this.data!.unit === "month";
    const title = `${month ? MONTH.format(col.ts * 1000) : DAY_LONG.format(col.ts * 1000)} · ${h} h${month ? " (moyenne)" : ""}`;
    const gap = v != null && n != null ? v - n : null;
    const tone = gap == null ? "" : gap > Math.max(0.15, n! * 0.2) ? "hot" : gap < -Math.max(0.15, n! * 0.2) ? "good" : "";
    const extra = col.normal_kwh != null ? col.kwh - col.normal_kwh : null;
    this.tip.innerHTML = `<div class="tt-t">${esc(title)}</div>
      <div class="hg-tr"><b>${v == null ? "—" : kw(v)}</b><span>conso</span></div>
      <div class="hg-tr"><b>${n == null ? "—" : kw(n)}</b><span>habitude</span></div>
      ${gap == null ? "" : `<div class="hg-tr"><b class="tt-d ${tone}">${gap >= 0 ? "+" : "−"}${kw(Math.abs(gap))}</b><span>écart</span></div>`}
      <div class="hg-sum">${month ? "Mois" : "Jour"} : ${kwh(col.kwh)} kWh${extra != null ? ` · ${extra >= 0 ? "+" : "−"}${kwh(Math.abs(extra))} vs habitude` : ""}${col.extra_eur >= 0.5 ? ` · <span class="alr">+${eur(col.extra_eur)}</span>` : ""}</div>
      ${this.lastPointer === "touch" ? `<div class="hg-hint">Toucher encore pour ouvrir ${month ? "le mois" : "la journée"}</div>` : ""}`;
    this.tip.hidden = false;
    const box = this.el.getBoundingClientRect(), tw = this.tip.offsetWidth, th = this.tip.offsetHeight;
    let x = e.clientX - box.left + 14, y = e.clientY - box.top - th - 10;
    if (x + tw > box.width) x = e.clientX - box.left - tw - 14;
    if (y < 0) y = e.clientY - box.top + 16;
    this.tip.style.transform = `translate(${Math.max(0, x).toFixed(0)}px, ${y.toFixed(0)}px)`;
  }
}

/** Legend for the current mode, as HTML. */
export function heatLegend(mode: HeatMode, data: Heatmap | null): string {
  if (mode === "kw") return `<span class="hg-leg"><i class="kw"></i>0 → ${data ? nf(data.scale_kw, 1) : "—"} kW</span>`;
  return `<span class="hg-leg"><i class="lo"></i>sous l’habitude<i class="mid"></i>habituel<i class="hi"></i>au-dessus</span>`;
}
