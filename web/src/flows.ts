/* Energy flows of a window, left to right: sources (sun, grid) → destinations (home, export) → what the
   home used it for (always-on, unusual episodes, heating, cooling, the rest). Ribbons are sized by kWh;
   sources and destinations also show the same weeks last year. */
import type { Metric, Totals, Usage, UsageKey } from "./types";
import { chip, delta, esc, eur, kwh } from "./ui";

export const USAGE_LABEL: Record<UsageKey, string> = {
  base: "Talon", unusual: "Inhabituel", heating: "Chauffage", cooling: "Clim", rest: "Usage courant",
};
const USAGE_COLOR: Record<UsageKey, string> = {
  base: "var(--ink3)", unusual: "var(--alert)", heating: "var(--ink2)", cooling: "var(--ink2)", rest: "var(--ink)",
};

interface Node { id: string; label: string; kwh: number; eur?: number; color: string; y: number; h: number; }

const W = 1000, NODE = 10, PAD = 10;
/** Last-year counterpart of a node, and whether more is worse (consumption) or better (production). */
const REF: Record<string, [keyof Totals, Metric]> = { sol: ["prod_kwh", "prod"], grid: ["import_kwh", "cons"], home: ["cons_kwh", "cons"], exp: ["export_kwh", "prod"] };

/** Stacks nodes from the top of the column; heights are proportional with a small floor so labels fit. */
function stack(nodes: Omit<Node, "y" | "h">[], scale: number, H: number): Node[] {
  const live = nodes.filter((n) => n.kwh > 0.005);
  const gaps = PAD * Math.max(0, live.length - 1), minH = 3;
  const used = live.reduce((s, n) => s + Math.max(minH, n.kwh * scale), 0) + gaps;
  let y = Math.max(0, (H - used) / 2);
  return live.map((n) => {
    const h = Math.max(minH, n.kwh * scale), out = { ...n, y, h };
    y += h + PAD;
    return out;
  });
}

/** Label centres for one column: each at its node's middle, pushed apart by `gap` px and kept inside the plot. */
function spread(nodes: Node[], gap: number, H: number): number[] {
  const tops = nodes.map((n) => n.y + n.h / 2), lo = gap / 2, hi = H - gap / 2;
  for (let i = 0; i < tops.length; i++) tops[i] = Math.max(tops[i], i ? tops[i - 1] + gap : lo);
  for (let i = tops.length - 1; i >= 0; i--) tops[i] = Math.min(tops[i], i < tops.length - 1 ? tops[i + 1] - gap : hi);
  return tops.map((t) => Math.max(lo, t));
}

function ribbon(x0: number, y0: number, x1: number, y1: number, h0: number, h1: number, color: string, op: number): string {
  if (h0 < 0.4 && h1 < 0.4) return "";
  const xm = (x0 + x1) / 2;
  return `<path d="M${x0},${y0}C${xm},${y0} ${xm},${y1} ${x1},${y1}L${x1},${y1 + h1}C${xm},${y1 + h1} ${xm},${y0 + h0} ${x0},${y0 + h0}Z" fill="${color}" fill-opacity="${op}"/>`;
}

/** Horizontal flows SVG plus HTML labels; `usage` may be empty (no habit model yet), `ref` is null without a full year. */
export function flowsHTML(t: Totals, usage: Usage[], episodeLabel: string | null, ref: Totals | null, refLabel: string): string {
  const prod = t.prod_kwh, imp = t.import_kwh, own = t.self_kwh, exp = t.export_kwh, cons = t.cons_kwh;
  const total = Math.max(prod + imp, cons + exp, 0.001);
  const parts = usage.filter((u) => u.kwh > 0.05);
  const H = Math.max(ref ? 150 : 120, 30 + 26 * Math.max(2, parts.length));
  const scale = (H - PAD * 4) / total;
  const xs = [0, W / 2 - NODE / 2, W - NODE];
  const src = stack([
    { id: "sol", label: "Soleil", kwh: prod, color: "var(--sol)" },
    { id: "grid", label: "Réseau", kwh: imp, color: "var(--ink2)" },
  ], scale, H);
  const mid = stack([
    { id: "home", label: "Maison", kwh: cons, color: "var(--ink)" },
    { id: "exp", label: "Export", kwh: exp, color: "var(--sol)" },
  ], scale, H);
  const homeScale = cons > 0.005 ? (mid.find((m) => m.id === "home")?.h ?? 0) / Math.max(cons, 0.001) : 0;
  const use = stack(parts.map((u) => ({ id: u.key, label: u.key === "unusual" && episodeLabel ? episodeLabel : USAGE_LABEL[u.key], kwh: u.kwh, eur: u.eur, color: USAGE_COLOR[u.key] })), homeScale || scale, H);
  const out: string[] = [];
  const at = (list: Node[], id: string) => list.find((n) => n.id === id);
  const sol = at(src, "sol"), grid = at(src, "grid"), home = at(mid, "home"), ex = at(mid, "exp");
  /* sources → destinations: sun feeds the home first, its surplus goes out; the grid only feeds the home */
  let solY = sol?.y ?? 0, homeY = home?.y ?? 0;
  if (sol && home && own > 0.005) {
    const h = own * scale;
    out.push(ribbon(xs[0] + NODE, solY, xs[1], homeY, h, h, "var(--sol)", 0.35));
    solY += h;
    homeY += h;
  }
  if (sol && ex && exp > 0.005) out.push(ribbon(xs[0] + NODE, solY, xs[1], ex.y, exp * scale, ex.h, "var(--sol)", 0.2));
  if (grid && home && imp > 0.005) out.push(ribbon(xs[0] + NODE, grid.y, xs[1], homeY, grid.h, Math.min(grid.h, home.y + home.h - homeY), "var(--ink)", 0.14));
  /* home → uses */
  if (home) {
    let y = home.y;
    for (const u of use) {
      const h = Math.min(u.h, home.y + home.h - y);
      out.push(ribbon(xs[1] + NODE, y, xs[2], u.y, h, u.h, u.color, u.id === "unusual" ? 0.3 : 0.13));
      y += h;
    }
  }
  const rect = (n: Node, x: number) => `<rect x="${x}" y="${n.y.toFixed(1)}" width="${NODE}" height="${Math.max(1, n.h).toFixed(1)}" rx="2" fill="${n.color}"/>`;
  src.forEach((n) => out.push(rect(n, xs[0])));
  mid.forEach((n) => out.push(rect(n, xs[1])));
  use.forEach((n) => out.push(rect(n, xs[2])));
  const past = (n: Node) => {
    const k = REF[n.id];
    if (!ref || !k) return "";
    const r = ref[k[0]], d = delta(n.kwh, r, k[1]);
    return `<small class="fx-ref${d ? " d" : ""}"><span class="fx-ry">${esc(refLabel)} : ${kwh(r)} kWh</span>${d ? `<span class="fx-rs">vs ${esc(refLabel)}</span>${chip(d)}` : ""}</small>`;
  };
  const lab = (n: Node, side: "l" | "m" | "r", top: number) => {
    const money = n.eur != null && n.eur >= 0.5 ? ` · ${eur(n.eur)}` : "";
    return `<span class="fx-l ${side}${n.id === "unusual" ? " alr" : ""}" style="top:${top.toFixed(1)}px"><span class="fx-v"><em>${esc(n.label)}</em>${kwh(n.kwh)} kWh${money}</span>${past(n)}</span>`;
  };
  const column = (nodes: Node[], side: "l" | "m" | "r") => {
    const tops = spread(nodes, side !== "r" && ref ? 32 : 17, H);
    return nodes.map((n, i) => lab(n, side, tops[i])).join("");
  };
  const list = use.map((n) => `<span class="${n.id === "unusual" ? "alr" : ""}"><i style="background:${n.color}"></i><em>${esc(n.label)}</em>${kwh(n.kwh)} kWh${n.eur != null && n.eur >= 0.5 ? ` · ${eur(n.eur)}` : ""}</span>`).join("");
  return `<div class="fx">
    <div class="fx-plot" style="height:${H}px">
      <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Flux d’énergie : sources, maison, usages">${out.join("")}</svg>
      ${column(src, "l")}${column(mid, "m")}${column(use, "r")}
    </div>
    ${list ? `<div class="fx-list">${list}</div>` : ""}
  </div>`;
}
