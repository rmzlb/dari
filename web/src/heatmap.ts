/* Hours × days heat map. Up to 40 days (or months) it reads one row per day with the 24 hours across;
   longer windows keep one column per day. Colour: gap to the typical hour of the window (the median of
   that hour over the window), gap to habits, or plain power. */
import { alpha, palette } from "./charts";
import type { Episode, HeatCol, Heatmap } from "./types";
import { esc, eur, kw, kwh, nf } from "./ui";

export type HeatMode = "period" | "habit" | "kw";
export interface HeatCell { col: HeatCol; hour: number; kw: number | null; normal: number | null; unit: Heatmap["unit"]; }

interface Geom { W: number; H: number; n: number; rows: boolean; cw: number; rh: number; gx: number; gy: number; }
interface Typical { ref: (number | null)[]; dev: number; }

const BAND = 8, AXIS = 18, ROWS_MAX = 40;
const fmt = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", ...o });
const DAY_LONG = fmt({ weekday: "short", day: "numeric", month: "short" });
const DAY_WD = fmt({ weekday: "short", day: "numeric" });
const DAY_MID = fmt({ day: "numeric", month: "short" });
const MONTH = fmt({ month: "short", year: "2-digit" });

function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Typical value of each hour over the window (its median) and a robust colour scale (90th percentile of the gaps). */
function typical(d: Heatmap): Typical {
  const ref = Array.from({ length: 24 }, (_, h) => median(d.cols.flatMap((c) => (c.kw[h] == null ? [] : [c.kw[h] as number]))));
  const gaps = d.cols.flatMap((c) => c.kw.flatMap((v, h) => (v == null || ref[h] == null ? [] : [Math.abs(v - (ref[h] as number))])));
  gaps.sort((a, b) => a - b);
  return { ref, dev: Math.max(0.15, gaps[Math.floor(gaps.length * 0.9)] ?? 0) };
}

/** Colour of one cell, or null when nothing was measured. */
function cellColor(c: ReturnType<typeof palette>, mode: HeatMode, v: number | null, ref: number | null, dev: number, scaleKw: number): string | null {
  if (v == null) return null;
  if (mode === "kw") return alpha(c.ink, 0.07 + 0.88 * Math.pow(Math.min(1, v / scaleKw), 0.8));
  if (ref == null) return alpha(c.ink, 0.05);
  const t = Math.max(-1, Math.min(1, (v - ref) / dev));
  if (Math.abs(t) < 0.12) return alpha(c.ink, 0.08);
  return t > 0 ? alpha(c.alert, 0.2 + 0.8 * t) : alpha(c.ok, 0.15 + 0.55 * -t);
}

export class HeatGrid {
  private cv: HTMLCanvasElement;
  private tip: HTMLElement;
  private ys: HTMLElement;
  private xs: HTMLElement;
  private data: Heatmap | null = null;
  private eps: Episode[] = [];
  private mode: HeatMode = "period";
  private typ: Typical = { ref: [], dev: 1 };
  private ro: ResizeObserver;
  private hot = -1;
  private touched = -1;
  private lastPointer = "mouse";

  constructor(private el: HTMLElement, private onHover: (c: HeatCell | null) => void, private onPick: (col: HeatCol) => void) {
    el.classList.add("hg");
    el.innerHTML = `<div class="hg-y" aria-hidden="true"></div>
      <canvas class="hg-cv" role="img" aria-label="Puissance moyenne heure par heure"></canvas>
      <div class="hg-x" aria-hidden="true"></div>
      <div class="hg-tip" hidden></div>`;
    this.cv = el.querySelector("canvas")!;
    this.tip = el.querySelector(".hg-tip")!;
    this.ys = el.querySelector(".hg-y")!;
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
    this.typ = typical(data);
    const n = data.cols.length, rows = n <= ROWS_MAX;
    this.el.classList.toggle("rows", rows);
    this.el.style.height = rows ? `${n * (n <= 10 ? 26 : n <= 20 ? 18 : 11) + AXIS}px` : "";
    this.draw();
  }

  destroy(): void {
    this.ro.disconnect();
  }

  /** Reference of a cell in the current colour mode: the window's typical hour, or habits. */
  private refOf(col: HeatCol, h: number): number | null {
    return this.mode === "period" ? this.typ.ref[h] ?? null : col.normal[h];
  }

  private geom(): Geom {
    const W = this.cv.clientWidth, H = this.cv.clientHeight, n = this.data?.cols.length ?? 0, rows = n <= ROWS_MAX;
    const cw = rows ? (W - BAND) / 24 : n ? W / n : W;
    const rh = rows ? (H - AXIS) / Math.max(1, n) : (H - BAND - AXIS) / 24;
    return { W, H, n, rows, cw, rh, gx: cw >= 6 ? 1 : 0, gy: rh >= 6 ? 1 : 0 };
  }

  private draw(): void {
    const d = this.data, ctx = this.cv.getContext("2d");
    if (!d || !ctx) return;
    const g = this.geom();
    if (g.W < 20 || g.H < 40) return;
    const dpr = window.devicePixelRatio || 1;
    this.cv.width = Math.round(g.W * dpr);
    this.cv.height = Math.round(g.H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, g.W, g.H);
    const c = palette(), round = g.cw >= 10 && g.rh >= 8 && typeof ctx.roundRect === "function";
    const dev = this.mode === "period" ? this.typ.dev : d.dev_kw;
    d.cols.forEach((col, i) => {
      for (let h = 0; h < 24; h++) {
        const fill = cellColor(c, this.mode, col.kw[h], this.refOf(col, h), dev, d.scale_kw);
        if (!fill) continue;
        ctx.fillStyle = fill;
        const x = g.rows ? BAND + h * g.cw : i * g.cw, y = g.rows ? i * g.rh : BAND + h * g.rh;
        const w = Math.max(0.6, g.cw - g.gx), hh = Math.max(0.6, g.rh - g.gy);
        if (round) {
          ctx.beginPath();
          ctx.roundRect(x, y, w, hh, 2);
          ctx.fill();
        } else ctx.fillRect(x, y, w, hh);
      }
    });
    this.drawEpisodes(ctx, g, c.alert);
    if (this.hot >= 0 && this.hot < g.n) {
      ctx.strokeStyle = alpha(c.ink, 0.9);
      ctx.lineWidth = 1;
      if (g.rows) ctx.strokeRect(BAND - 1.5, this.hot * g.rh - 0.5, 24 * g.cw + 2, g.rh - g.gy + 1);
      else ctx.strokeRect(this.hot * g.cw + 0.5, BAND - 1.5, Math.max(1, g.cw - g.gx) - 1, 24 * g.rh + 2);
    }
    this.drawAxis(g);
  }

  /** Episodes as a thin band: down the left edge of the rows, or along the top of the columns. */
  private drawEpisodes(ctx: CanvasRenderingContext2D, g: Geom, color: string): void {
    const d = this.data!, t0 = d.cols[0]?.ts ?? 0, t1 = (d.cols[g.n - 1]?.ts ?? 0) + (d.unit === "month" ? 31 : 1) * 86400;
    ctx.fillStyle = color;
    for (const e of this.eps) {
      if (e.end <= t0 || e.start >= t1) continue;
      const a = this.colAt(Math.max(e.start, t0)), b = this.colAt(Math.min(e.end, t1) - 1);
      if (g.rows) ctx.fillRect(1, a * g.rh, 3, Math.max(2, (b - a + 1) * g.rh - g.gy));
      else ctx.fillRect(a * g.cw, 1, Math.max(2, (b - a + 1) * g.cw - g.gx), 4);
    }
  }

  /** Last column starting at or before a timestamp. */
  private colAt(ts: number): number {
    const cols = this.data?.cols ?? [];
    let i = cols.length - 1;
    while (i > 0 && cols[i].ts > ts) i--;
    return Math.max(0, i);
  }

  private drawAxis(g: Geom): void {
    const d = this.data!, month = d.unit === "month", left = this.cv.offsetLeft;
    const label = (col: HeatCol, f: Intl.DateTimeFormat) => esc(f.format(col.ts * 1000));
    if (g.rows) {
      const every = Math.max(1, Math.ceil(13 / Math.max(g.rh, 0.1))), f = month ? MONTH : g.n <= 10 ? DAY_WD : DAY_MID;
      const ys: string[] = [];
      for (let i = g.n - 1; i >= 0; i -= every) ys.push(`<span style="top:${(i * g.rh + g.rh / 2).toFixed(1)}px">${label(d.cols[i], f)}</span>`);
      this.ys.innerHTML = ys.join("");
      const step = g.cw >= 28 ? 2 : 3, xs: string[] = [];
      for (let h = 0; h < 24; h += step) xs.push(`<span style="left:${(left + BAND + h * g.cw + g.cw / 2).toFixed(1)}px">${h} h</span>`);
      this.xs.innerHTML = xs.join("");
      return;
    }
    this.ys.innerHTML = [0, 6, 12, 18].map((h) => `<span style="top:${(BAND + h * g.rh + g.rh / 2).toFixed(1)}px">${h} h</span>`).join("");
    const every = Math.max(1, Math.ceil((month ? 52 : 54) / Math.max(g.cw, 0.1))), marks: string[] = [];
    for (let i = g.n - 1; i >= 0; i -= every) {
      const x = i * g.cw + g.cw / 2;
      if (x < 18 || x > g.W - 18) continue;
      marks.push(`<span style="left:${(left + x).toFixed(1)}px">${label(d.cols[i], month ? MONTH : DAY_MID)}</span>`);
    }
    this.xs.innerHTML = marks.join("");
  }

  private cellAt(e: PointerEvent): { i: number; h: number } | null {
    const r = this.cv.getBoundingClientRect(), g = this.geom(), x = e.clientX - r.left, y = e.clientY - r.top;
    const i = Math.floor(g.rows ? y / g.rh : x / g.cw), h = Math.floor(g.rows ? (x - BAND) / g.cw : (y - BAND) / g.rh);
    return i >= 0 && i < g.n && h >= 0 && h < 24 ? { i, h } : null;
  }

  private onMove = (e: PointerEvent) => {
    const d = this.data, at = this.cellAt(e);
    if (!d || !at) return this.onLeave();
    const col = d.cols[at.i], v = col.kw[at.h];
    if (this.hot !== at.i) {
      this.hot = at.i;
      this.draw();
    }
    this.showTip(e, col, at.h, v);
    this.onHover({ col, hour: at.h, kw: v, normal: col.normal[at.h], unit: d.unit });
  };

  private onLeave = () => {
    this.tip.hidden = true;
    if (this.hot !== -1) {
      this.hot = -1;
      this.draw();
    }
    this.onHover(null);
  };

  /** Mouse: a click opens the day. Touch: the first tap shows it, a second tap on the same day opens it. */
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

  private showTip(e: PointerEvent, col: HeatCol, h: number, v: number | null): void {
    const month = this.data!.unit === "month", n = col.normal[h], typ = this.typ.ref[h] ?? null, ref = this.refOf(col, h);
    const title = `${month ? MONTH.format(col.ts * 1000) : DAY_LONG.format(col.ts * 1000)} · ${h} h${month ? " (moyenne)" : ""}`;
    const gap = v != null && ref != null ? v - ref : null, lim = Math.max(0.15, (ref ?? 0) * 0.2);
    const tone = gap == null ? "" : gap > lim ? "hot" : gap < -lim ? "good" : "";
    const extra = col.normal_kwh != null ? col.kwh - col.normal_kwh : null;
    this.tip.innerHTML = `<div class="tt-t">${esc(title)}</div>
      <div class="hg-tr"><b>${v == null ? "—" : kw(v)}</b><span>conso</span></div>
      <div class="hg-tr"><b>${typ == null ? "—" : kw(typ)}</b><span>typique sur la période</span></div>
      <div class="hg-tr"><b>${n == null ? "—" : kw(n)}</b><span>habitude</span></div>
      ${gap == null ? "" : `<div class="hg-tr"><b class="tt-d ${tone}">${gap >= 0 ? "+" : "−"}${kw(Math.abs(gap))}</b><span>${this.mode === "period" ? "vs typique" : "vs habitude"}</span></div>`}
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
  const [lo, mid] = mode === "period" ? ["en dessous", "typique de la période"] : ["sous l’habitude", "habituel"];
  return `<span class="hg-leg"><i class="lo"></i>${lo}<i class="mid"></i>${mid}<i class="hi"></i>au-dessus</span>`;
}
