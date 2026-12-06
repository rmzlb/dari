/* Digital twin: the real building footprint (or a generic house) extruded in an orthographic SVG view.
   Fill height = power / subscribed power, solid bottom = talon, dashed ring = last year at the same moment. */
import { ccw, centroid, clipRect, hull, inset, orientedBox, type P2, type P3 } from "./geometry";
import type { HomePublic } from "./types";
import { esc, ic, kw } from "./ui";

export interface TwinModel {
  ring: P2[];
  height: number;
  levels: number | null;
  neighbors: { ring: P2[]; height: number }[];
  generic: boolean;
}
export interface TwinFrame {
  consKw: number | null;
  prodKw: number;
  gridKw: number;
  talonKw: number | null;
  refKw: number | null;
  capKw: number;
  sun: { alt: number; dir: P3 };
  hasSolar: boolean;
  /** Name of the dashed reference ("an dernier", "habitude"). */
  refLabel?: string;
  /** Building only: no power labels or flows (pages other than energy). */
  quiet?: boolean;
}
/** A device placed on the plan (metres in the building frame). */
export interface TwinMarker { id: string; x: number; y: number; level: number; label: string; tone: "on" | "off" | "alert"; angle: number | null; }
/** A probable consumer shown under the building. */
export interface TwinConsumer { label: string; kw: number | null; active: boolean; note: string; }

export const GENERIC_HOUSE: TwinModel = { ring: [[-5, -3.5], [5, -3.5], [5, 3.5], [-5, 3.5]], height: 3, levels: 1, neighbors: [], generic: true };

export function modelFromHome(h: HomePublic | null): TwinModel {
  const m = h?.model;
  if (!m || m.ring.length < 3) return GENERIC_HOUSE;
  return { ring: m.ring, height: m.height_m, levels: m.levels, neighbors: m.neighbors.map((n) => ({ ring: n.ring, height: n.height_m })), generic: false };
}

const PITCH = (30 * Math.PI) / 180;
const MAT = {
  plate: "#19191b", side: "#0f0f11", floor: "#1e1e21", edge: "#8e8c87", roof: "#2d2d31",
  panel: "#25272d", panelOn: "#e8b53e", solid: "#76746f", solidTop: "#8f8d88", glass: "#f3f2ee", meter: "#8a8883",
  nbSide: "#202023", nbTop: "#2b2b2f", nbEdge: "#4b4a46",
};

type Face = { n: P3; pts: P3[] };
interface Shape {
  ring: P2[];
  walls: number;
  top: number;
  lift: number;
  gable: { c: P2; u: P2; v: P2; hu: number; hv: number; zr0: number; zr1: number } | null;
  plate: [number, number, number, number];
  thick: number;
  neighbors: { ring: P2[]; height: number }[];
}

function shapeOf(m: TwinModel): Shape {
  const ring = ccw(m.ring);
  const xs = ring.map((p) => p[0]), ys = ring.map((p) => p[1]);
  const size = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys), 6);
  const margin = Math.max(2.6, size * 0.26);
  const plate: [number, number, number, number] = [Math.min(...xs) - margin, Math.min(...ys) - margin, Math.max(...xs) + margin, Math.max(...ys) + margin];
  const box = orientedBox(ring);
  const isHouse = box.fill > 0.78 && Math.abs(ringArea(ring)) < 420 && m.height <= 12;
  const walls = Math.max(2.6, m.height);
  const lift = Math.max(0.9, Math.min(walls * 0.32, 2.6));
  let gable: Shape["gable"] = null;
  if (isHouse) {
    const zr0 = walls + lift - 0.17;
    gable = { c: box.c, u: box.u, v: box.v, hu: box.hu, hv: box.hv, zr0, zr1: zr0 + box.hv * 0.72 };
  }
  const neighbors = m.neighbors
    .map((n) => ({ ring: clipRect(ccw(n.ring), plate), height: n.height }))
    .filter((n) => n.ring.length > 2);
  return { ring, walls, top: gable ? gable.zr1 : walls + lift, lift, gable, plate, thick: size * 0.03, neighbors };
}

const ringArea = (r: P2[]): number => r.reduce((s, p, i) => s + p[0] * r[(i + 1) % r.length][1] - r[(i + 1) % r.length][0] * p[1], 0) / 2;

function prism(ring: P2[], z0: number, z1: number): { walls: Face[]; top: Face } {
  const walls: Face[] = ring.map((p, i) => {
    const q = ring[(i + 1) % ring.length], dx = q[0] - p[0], dy = q[1] - p[1], len = Math.hypot(dx, dy) || 1;
    return { n: [dy / len, -dx / len, 0], pts: [[p[0], p[1], z0], [q[0], q[1], z0], [q[0], q[1], z1], [p[0], p[1], z1]] };
  });
  return { walls, top: { n: [0, 0, 1], pts: ring.map((p) => [p[0], p[1], z1]) } };
}

interface Cam {
  P: (x: number, y: number, z: number) => P2;
  depth: (x: number, y: number, z: number) => number;
  vis: (n: P3) => boolean;
  /** Screen → ground (exact for the top-down plan). */
  inv: (u: number, v: number) => P2;
}

function camera(W: number, H: number, az: number, sh: Shape, pitch = PITCH): Cam {
  const r = Math.PI / 180, th = az * r, ct = Math.cos(th), st = Math.sin(th), sp = Math.sin(pitch), cp = Math.cos(pitch);
  const [px0, py0, px1, py1] = sh.plate, CX = (px0 + px1) / 2, CY = (py0 + py1) / 2;
  const tops: P3[] = sh.ring.map((p) => [p[0], p[1], sh.top + 0.3] as P3);
  sh.neighbors.forEach((n) => n.ring.forEach((p) => tops.push([p[0], p[1], n.height])));
  const corners: P2[] = [[px0, py0], [px1, py0], [px1, py1], [px0, py1]];
  let bx = 0, by0 = 0, by1 = 0;
  /* The 3D view keeps one scale for every azimuth (no zoom while turning); the plan fits its fixed north-up view. */
  const angles = pitch === PITCH ? Array.from({ length: 24 }, (_, i) => i * 15) : [az];
  for (const a of angles) {
    const c2 = Math.cos(a * r), s2 = Math.sin(a * r);
    const q = (x: number, y: number): P2 => [(x - CX) * c2 - (y - CY) * s2, ((x - CX) * s2 + (y - CY) * c2) * sp];
    for (const [x, y] of corners) {
      const [xr, yr] = q(x, y);
      bx = Math.max(bx, Math.abs(xr));
      by0 = Math.min(by0, yr - sh.thick * cp);
      by1 = Math.max(by1, yr);
    }
    for (const [x, y, z] of tops) {
      const [xr, yr] = q(x, y);
      bx = Math.max(bx, Math.abs(xr));
      by1 = Math.max(by1, yr + z * cp);
    }
  }
  const pad = 14, s = Math.min((W - 2 * pad) / (2 * bx), (H - 2 * pad) / (by1 - by0)), ox = W / 2, oy = H / 2 + ((by0 + by1) / 2) * s;
  return {
    P: (x, y, z) => [ox + ((x - CX) * ct - (y - CY) * st) * s, oy - (((x - CX) * st + (y - CY) * ct) * sp + z * cp) * s],
    depth: (x, y, z) => ((x - CX) * st + (y - CY) * ct) * cp - z * sp,
    vis: (n) => -(n[0] * st + n[1] * ct) * cp + n[2] * sp > 1e-6,
    inv: (u, v) => {
      const a = (u - ox) / s, b = (oy - v) / s / Math.max(sp, 1e-6);
      return [CX + a * ct + b * st, CY - a * st + b * ct];
    },
  };
}

const hex = (h: string): number[] => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const mix = (a: string, b: string, t: number): string => {
  const p = hex(a), q = hex(b), k = Math.max(0, Math.min(1, t));
  return "#" + p.map((v, i) => Math.round(v + (q[i] - v) * k).toString(16).padStart(2, "0")).join("");
};

/** Lambert shading from the real sun; a fixed soft light when it is below the horizon. */
const NIGHT_LIGHT: P3 = [-0.42, -0.52, 0.74];
function shader(f: TwinFrame | null) {
  const day = !!f && f.sun.alt > 0;
  const L = day ? f!.sun.dir : NIGHT_LIGHT, k = day ? 1 : 0.55;
  return (n: P3, dark: string, light: string) => mix(dark, light, k * (0.25 + 0.75 * Math.max(0, n[0] * L[0] + n[1] * L[1] + n[2] * L[2])));
}

export class Twin {
  private view: HTMLElement;
  private svg: SVGSVGElement;
  private labs: HTMLElement;
  private leg: HTMLElement;
  private markers: TwinMarker[] = [];
  private consumers: TwinConsumer[] = [];
  private plan: { level: number; pick: ((x: number, y: number) => void) | null } | null = null;
  private cam: Cam | null = null;
  private model: TwinModel = GENERIC_HOUSE;
  private shape: Shape = shapeOf(GENERIC_HOUSE);
  private frame: TwinFrame | null = null;
  private az = -30;
  private drag: { x: number; az: number } | null = null;
  private raf = 0;
  private tween = 0;
  private ro: ResizeObserver;

  constructor(private stage: HTMLElement) {
    stage.classList.add("tw");
    stage.tabIndex = 0;
    stage.setAttribute("aria-label", "Maquette de la maison. Glisser ou flèches gauche et droite pour tourner.");
    stage.innerHTML = `<div class="tw-view"><svg class="tw-svg" role="img" aria-label="Maison : consommation empilée, production et réseau"></svg>
      <div class="tw-labs"></div>
      <div class="tw-rot"><button type="button" data-rot="-30" aria-label="Tourner à gauche">${ic("rotL", 14)}</button><button type="button" data-rot="30" aria-label="Tourner à droite">${ic("rotR", 14)}</button></div></div>
      <div class="tw-leg" aria-live="polite"></div>`;
    this.view = stage.querySelector(".tw-view")!;
    this.svg = stage.querySelector("svg")!;
    this.labs = stage.querySelector(".tw-labs")!;
    this.leg = stage.querySelector(".tw-leg")!;
    this.svg.addEventListener("click", this.onPlanClick);
    stage.addEventListener("click", this.onClick);
    stage.addEventListener("keydown", this.onKey);
    this.svg.addEventListener("pointerdown", this.onDown);
    this.svg.addEventListener("pointermove", this.onMove);
    this.svg.addEventListener("pointerup", this.onUp);
    this.svg.addEventListener("pointercancel", this.onUp);
    this.svg.addEventListener("dblclick", () => this.rotateTo(-30));
    this.ro = new ResizeObserver(() => this.redraw());
    this.ro.observe(this.view);
  }

  setMarkers(m: TwinMarker[]): void {
    this.markers = m;
    this.redraw();
  }
  setConsumers(c: TwinConsumer[]): void {
    this.consumers = c;
    this.redraw();
  }
  /** Top-down plan of one level; `pick` receives ground coordinates of a click (placement). */
  setPlan(p: { level: number; pick: ((x: number, y: number) => void) | null } | null): void {
    this.plan = p;
    this.stage.classList.toggle("tw-plan", !!p);
    this.stage.classList.toggle("tw-arm", !!p?.pick);
    this.redraw();
  }
  get levels(): number {
    return Math.max(1, this.model.levels ?? 1);
  }
  private levelZ(level: number): number {
    return (this.shape.walls * Math.min(level, this.levels - 1)) / this.levels;
  }

  setModel(m: TwinModel): void {
    this.model = m;
    this.shape = shapeOf(m);
    this.redraw();
  }
  get current(): TwinModel {
    return this.model;
  }
  setFrame(f: TwinFrame): void {
    this.frame = f;
    this.redraw();
  }
  destroy(): void {
    this.ro.disconnect();
    cancelAnimationFrame(this.raf);
    cancelAnimationFrame(this.tween);
  }

  private redraw(): void {
    cancelAnimationFrame(this.raf);
    this.raf = requestAnimationFrame(() => this.draw());
  }

  private rotateTo(target: number): void {
    cancelAnimationFrame(this.tween);
    const a0 = this.az, t0 = performance.now(), D = matchMedia("(prefers-reduced-motion: reduce)").matches ? 1 : 480;
    const step = (t: number) => {
      const p = Math.min(1, (t - t0) / D);
      this.az = a0 + (target - a0) * (1 - Math.pow(1 - p, 3));
      this.draw();
      if (p < 1) this.tween = requestAnimationFrame(step);
    };
    this.tween = requestAnimationFrame(step);
  }

  private onClick = (e: Event) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-rot]");
    if (b) this.rotateTo(this.az + Number(b.dataset.rot));
  };
  private onKey = (e: KeyboardEvent) => {
    if (e.target !== this.stage || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
    e.preventDefault();
    this.rotateTo(this.az + (e.key === "ArrowLeft" ? -15 : 15));
  };
  private onPlanClick = (e: MouseEvent) => {
    if (!this.plan?.pick || !this.cam) return;
    const r = this.svg.getBoundingClientRect(), [x, y] = this.cam.inv(e.clientX - r.left, e.clientY - r.top);
    const [px0, py0, px1, py1] = this.shape.plate;
    if (x >= px0 && x <= px1 && y >= py0 && y <= py1) this.plan.pick(Math.round(x * 10) / 10, Math.round(y * 10) / 10);
  };
  private onDown = (e: PointerEvent) => {
    if (this.plan) return;
    this.drag = { x: e.clientX, az: this.az };
    this.svg.setPointerCapture(e.pointerId);
    this.svg.classList.add("drag");
  };
  private onMove = (e: PointerEvent) => {
    if (!this.drag) return;
    this.az = this.drag.az + (e.clientX - this.drag.x) * 0.35;
    this.redraw();
  };
  private onUp = () => {
    this.drag = null;
    this.svg.classList.remove("drag");
  };

  private draw(): void {
    const W = this.view.clientWidth, H = this.view.clientHeight;
    if (W < 40 || H < 40) return;
    if (this.plan) return this.drawPlan(W, H);
    const sh = this.shape, f = this.frame, cam = (this.cam = camera(W, H, this.az, sh)), shade = shader(f);
    const xray = this.markers.length > 0;
    const out: string[] = [];
    const pts = (a: P3[]) => a.map((p) => cam.P(p[0], p[1], p[2]).map((v) => v.toFixed(1)).join(",")).join(" ");
    const poly = (a: P3[], fill: string, extra = "") => out.push(`<polygon points="${pts(a)}" fill="${fill}" ${extra}/>`);
    const edge = `stroke="${MAT.edge}" stroke-width="1" stroke-linejoin="round"`;
    const zOf = (k: number) => sh.walls * Math.max(0, Math.min(1.04, k / Math.max(0.5, f?.capKw ?? 6)));
    const [px0, py0, px1, py1] = sh.plate;
    const [cx, cy] = centroid(sh.ring);
    const homeDepth = cam.depth(cx, cy, 0);

    /* plate */
    prism([[px0, py0], [px1, py0], [px1, py1], [px0, py1]], -sh.thick, 0).walls.forEach((w) => cam.vis(w.n) && poly(w.pts, MAT.side));
    poly([[px0, py0, 0], [px1, py0, 0], [px1, py1, 0], [px0, py1, 0]], MAT.plate);

    /* neighbours behind the home: muted solids */
    const nbs = sh.neighbors.map((n) => ({ ...n, d: cam.depth(...centroid(n.ring), 0) })).sort((a, b) => b.d - a.d);
    for (const n of nbs.filter((n) => n.d > homeDepth)) {
      const p = prism(n.ring, 0, n.height);
      p.walls.filter((w) => cam.vis(w.n)).sort((a, b) => depthOf(cam, b.pts) - depthOf(cam, a.pts))
        .forEach((w) => poly(w.pts, shade(w.n, MAT.nbSide, "#4a4945"), `fill-opacity=".9" stroke="${MAT.nbEdge}" stroke-opacity=".5" stroke-width=".7"`));
      poly(p.top.pts, shade(p.top.n, MAT.nbTop, "#55534f"), `fill-opacity=".92" stroke="${MAT.nbEdge}" stroke-opacity=".6" stroke-width=".7"`);
    }

    /* cast shadow */
    if (f && f.sun.alt > 0.5) {
      const [dx, dy, dz] = f.sun.dir, pr = (x: number, y: number, z: number): P2 => [x - (dx / dz) * z, y - (dy / dz) * z];
      const cast: P2[] = [];
      sh.ring.forEach(([x, y]) => cast.push(pr(x, y, 0), pr(x, y, sh.walls)));
      if (sh.gable) roofPoints(sh).forEach(([x, y, z]) => cast.push(pr(x, y, z)));
      else sh.ring.forEach(([x, y]) => cast.push(pr(x, y, sh.top)));
      const shadow = clipRect(hull(cast), sh.plate);
      if (shadow.length > 2) poly(shadow.map((p) => [p[0], p[1], 0] as P3), "#000", `fill-opacity="${Math.min(0.32, 0.1 + f.sun.alt / 120).toFixed(2)}"`);
    }

    /* grid cable and meter */
    const xs = sh.ring.map((p) => p[0]), x1 = Math.max(...xs), my = cy, mx = x1 + (px1 - x1) * 0.45;
    const a0 = cam.P(px1, my, 0.02), a1 = cam.P(x1, my, 0.02), cable = `M${a0[0].toFixed(1)},${a0[1].toFixed(1)}L${a1[0].toFixed(1)},${a1[1].toFixed(1)}`;
    out.push(`<path d="${cable}" fill="none" stroke="var(--ink4)" stroke-width="1.5"/>`);
    const g = f?.quiet ? 0 : f?.gridKw ?? 0;
    if (Math.abs(g) > 0.02) out.push(`<path class="tw-flow${g < 0 ? " rev" : ""}" d="${cable}" stroke="${g < 0 ? "var(--sol)" : "var(--ink2)"}" stroke-width="${(1.2 + 3.2 * Math.min(1, Math.abs(g) / 4.5)).toFixed(1)}"/>`);
    const u = Math.max(0.25, (px1 - px0) / 60);
    const box = prism([[mx - u, my - u * 0.7], [mx + u, my - u * 0.7], [mx + u, my + u * 0.7], [mx - u, my + u * 0.7]], 0, u * 3);
    const meter = () => [...box.walls, box.top].filter((w) => cam.vis(w.n)).forEach((w) => poly(w.pts, MAT.meter, `stroke="${MAT.edge}" stroke-opacity=".5" stroke-width=".8"`));
    const meterBehind = cam.depth(mx, my, 0) > homeDepth;
    if (meterBehind) meter();

    /* home: floor, back walls, floors, strata, reference, front walls */
    const home = prism(sh.ring, 0, sh.walls);
    poly(home.top.pts.map((p) => [p[0], p[1], 0.01] as P3), MAT.floor, edge);
    home.walls.filter((w) => !cam.vis(w.n)).forEach((w) => poly(w.pts, shade([-w.n[0], -w.n[1], 0], "#1d1d20", "#5d5c58"), `fill-opacity=".6" ${edge}`));
    const levels = this.model.levels ?? 1;
    if (levels > 1) for (let i = 1; i < levels; i++) {
      const z = (sh.walls * i) / levels;
      out.push(`<polygon points="${pts(sh.ring.map((p) => [p[0], p[1], z] as P3))}" fill="none" stroke="var(--ink3)" stroke-opacity=".35" stroke-width=".8" stroke-dasharray="2 4"/>`);
    }
    const inner = inset(sh.ring, Math.max(0.35, (px1 - px0) * 0.02));
    const strata: { z0: number; z1: number; solid: boolean }[] = [];
    let over = false;
    if (f?.consKw != null && f.consKw > 0) {
      const talon = Math.min(f.consKw, f.talonKw ?? 0);
      if (talon > 0.02) strata.push({ z0: 0, z1: Math.max(0.05, zOf(talon)), solid: true });
      const z0 = strata.length ? strata[0].z1 + 0.04 : 0;
      if (f.consKw - talon > 0.02) strata.push({ z0, z1: Math.max(z0 + 0.04, zOf(f.consKw)), solid: false });
      over = f.refKw != null && f.consKw > f.refKw * 1.3 + 0.3;
    }
    strata.forEach((st, i) => {
      const p = prism(inner, st.z0, st.z1), top = i === strata.length - 1;
      p.walls.filter((w) => cam.vis(w.n)).sort((a, b) => depthOf(cam, b.pts) - depthOf(cam, a.pts)).forEach((w) =>
        poly(w.pts, st.solid ? MAT.solid : MAT.glass, `fill-opacity="${st.solid ? 1 : 0.1}" stroke="${st.solid ? MAT.edge : "var(--ink)"}" stroke-opacity="${st.solid ? 0.5 : 0.5}" stroke-width=".9" stroke-linejoin="round"`));
      const lidFill = st.solid ? MAT.solidTop : top && over ? "var(--alert)" : MAT.glass;
      poly(p.top.pts, lidFill, `fill-opacity="${st.solid ? 1 : top && over ? 0.9 : 0.24}" stroke="${st.solid ? MAT.edge : "var(--ink)"}" stroke-opacity=".55" stroke-width=".9" stroke-linejoin="round"`);
    });
    let refPt: P2 | null = null;
    if (f?.refKw != null && f.refKw > 0) {
      const z = zOf(f.refKw), ringPts = inner.map((p) => [p[0], p[1], z] as P3);
      out.push(`<polygon points="${pts(ringPts)}" fill="none" stroke="var(--ink)" stroke-width="1.3" stroke-dasharray="5 4" stroke-opacity=".8"/>`);
      refPt = ringPts.map((p) => cam.P(p[0], p[1], p[2])).reduce((a, b) => (b[0] > a[0] ? b : a));
    }
    home.walls.filter((w) => cam.vis(w.n)).forEach((w) => poly(w.pts, shade(w.n, "#26262a", "#8d8b85"), `fill-opacity=".2" ${edge}`));
    sh.ring.forEach(([x, y]) => {
      const a = cam.P(x, y, sh.walls), b = cam.P(x, y, sh.walls + sh.lift - 0.17);
      out.push(`<line x1="${a[0].toFixed(1)}" y1="${a[1].toFixed(1)}" x2="${b[0].toFixed(1)}" y2="${b[1].toFixed(1)}" stroke="${MAT.edge}" stroke-opacity=".5" stroke-dasharray="2 4"/>`);
    });

    /* roof, exploded above the walls, with the solar panels */
    const panelFill = mix(MAT.panel, MAT.panelOn, Math.min(1, (f?.prodKw ?? 0) / 1.8));
    const panelAttr = `stroke="${MAT.edge}" stroke-opacity=".55" stroke-width=".8"`;
    let panelMid: P3 | null = null;
    if (sh.gable) {
      const faces = gableFaces(sh);
      for (const fc of faces) if (!cam.vis(fc.n)) poly(fc.pts, MAT.roof, `fill-opacity=".45" ${edge} stroke-opacity=".7"`);
      for (const fc of faces) {
        if (!cam.vis(fc.n)) continue;
        poly(fc.pts, shade(fc.n, "#242427", "#9a9892"), `fill-opacity="${xray ? 0.2 : 0.66}" ${edge}`);
        if (fc.south && f?.hasSolar) panelMid = drawPanels(sh, poly, panelFill, panelAttr);
      }
      if (f?.hasSolar && panelMid === null) panelMid = southPanelMid(sh);
    } else {
      const lid = sh.ring.map((p) => [p[0], p[1], sh.top] as P3);
      poly(lid, shade([0, 0, 1], "#242427", "#8f8d87"), `fill-opacity="${xray ? 0.18 : 0.5}" ${edge}`);
      if (f?.hasSolar) panelMid = drawFlatPanels(sh, poly, panelFill, panelAttr);
    }
    if (!meterBehind) meter();

    /* sun → house */
    const zTop = strata.length ? strata[strata.length - 1].z1 : 0;
    if (f && !f.quiet && f.prodKw > 0.02 && panelMid !== null) {
      const pm: P3 = panelMid, a = cam.P(pm[0], pm[1], pm[2]), b = cam.P(cx, cy, zTop + 0.05);
      out.push(`<path class="tw-flow" d="M${a[0].toFixed(1)},${a[1].toFixed(1)}L${b[0].toFixed(1)},${b[1].toFixed(1)}" stroke="var(--sol)" stroke-width="${(1.4 + 4 * Math.min(1, f.prodKw / 1.6)).toFixed(1)}"/>`);
    }

    /* neighbours in front: outlines only, so they never hide the home */
    for (const n of nbs.filter((n) => n.d <= homeDepth)) {
      out.push(`<polygon points="${pts(n.ring.map((p) => [p[0], p[1], 0] as P3))}" fill="${MAT.nbSide}" fill-opacity=".5" stroke="${MAT.nbEdge}" stroke-opacity=".5" stroke-width=".7"/>`);
      out.push(`<polygon points="${pts(n.ring.map((p) => [p[0], p[1], n.height] as P3))}" fill="none" stroke="${MAT.nbEdge}" stroke-opacity=".55" stroke-width=".7" stroke-dasharray="3 3"/>`);
    }

    out.push(this.markerSVG(cam, null));
    this.svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    this.svg.innerHTML = out.join("");
    this.labels(W, cam, sh, f, refPt, over, zOf);
  }

  /** Top-down plan: plate, neighbours, footprint, the markers of one level. */
  private drawPlan(W: number, H: number): void {
    const sh = this.shape, cam = (this.cam = camera(W, H, 0, sh, Math.PI / 2)), out: string[] = [];
    const pts = (a: P2[]) => a.map((p) => cam.P(p[0], p[1], 0).map((v) => v.toFixed(1)).join(",")).join(" ");
    const [px0, py0, px1, py1] = sh.plate;
    out.push(`<polygon points="${pts([[px0, py0], [px1, py0], [px1, py1], [px0, py1]])}" fill="${MAT.plate}"/>`);
    sh.neighbors.forEach((n) => out.push(`<polygon points="${pts(n.ring)}" fill="${MAT.nbTop}" fill-opacity=".55" stroke="${MAT.nbEdge}" stroke-opacity=".6" stroke-width=".7"/>`));
    out.push(`<polygon points="${pts(sh.ring)}" fill="${MAT.floor}" stroke="${MAT.edge}" stroke-width="1.6" stroke-linejoin="round"/>`);
    out.push(`<polygon points="${pts(inset(sh.ring, 0.25))}" fill="none" stroke="${MAT.edge}" stroke-opacity=".35" stroke-width=".8"/>`);
    const n = cam.P(px1 - 1.2, py1 - 1.2, 0);
    out.push(`<text x="${n[0].toFixed(1)}" y="${(n[1] + 4).toFixed(1)}" text-anchor="middle" class="tw-n">N</text>`);
    out.push(this.markerSVG(cam, this.plan!.level));
    this.svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    this.svg.innerHTML = out.join("");
    this.labs.innerHTML = "";
    this.renderLegend(null);
  }

  /** Device dots (and camera view cones); in the plan, other levels are faded. */
  private markerSVG(cam: Cam, level: number | null): string {
    const out: string[] = [];
    for (const m of this.markers) {
      const other = level != null && m.level !== level, z = level != null ? 0 : this.levelZ(m.level) + 0.3;
      const op = other ? 0.25 : 1, p = cam.P(m.x, m.y, z);
      if (m.angle != null && !other) {
        const a = (m.angle * Math.PI) / 180, R = 3.4, w = (30 * Math.PI) / 180;
        const q1 = cam.P(m.x + R * Math.cos(a - w), m.y + R * Math.sin(a - w), z), q2 = cam.P(m.x + R * Math.cos(a + w), m.y + R * Math.sin(a + w), z);
        out.push(`<path d="M${p[0].toFixed(1)},${p[1].toFixed(1)}L${q1[0].toFixed(1)},${q1[1].toFixed(1)}L${q2[0].toFixed(1)},${q2[1].toFixed(1)}Z" class="tw-cone"/>`);
      }
      out.push(`<g class="tw-mk ${m.tone}" opacity="${op}"><title>${esc(m.label)}</title><circle cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="${level != null ? 6 : 4.5}"/></g>`);
    }
    return out.join("");
  }

  /** Narrow stage: the numbers move to a legend under the building. Always: probable consumers. */
  private renderLegend(f: TwinFrame | null): void {
    const items: string[] = [];
    if (f && !f.quiet) {
      if (f.hasSolar) items.push(`<span class="${f.prodKw >= 0.03 ? "sol" : ""}"><em>Soleil</em>${kw(f.prodKw)}</span>`);
      if (Math.abs(f.gridKw) > 0.02) items.push(`<span><em>${f.gridKw >= 0 ? "Réseau" : "Export"}</em>${kw(Math.abs(f.gridKw))}</span>`);
      if (f.refKw != null) items.push(`<span class="ref"><em>${esc(f.refLabel ?? "An dernier")}</em>${kw(f.refKw)}</span>`);
      if (f.consKw != null && f.refKw != null && f.consKw > f.refKw * 1.3 + 0.3) items.push(`<span class="alr">+${kw(f.consKw - f.refKw)}</span>`);
    }
    const cons = this.consumers.map((c) => `<span class="tw-c${c.active ? " on" : ""}" title="${esc(c.note)}"><i></i>${esc(c.label)}${c.kw != null ? ` <b>${kw(c.kw)}</b>` : ""}</span>`);
    this.leg.innerHTML = `${items.length ? `<div class="tw-nums">${items.join("")}</div>` : ""}${cons.length ? `<div class="tw-cons">${cons.join("")}</div>` : ""}`;
  }

  private labels(W: number, cam: Cam, sh: Shape, f: TwinFrame | null, refPt: P2 | null, over: boolean, zOf: (k: number) => number): void {
    const narrow = W < 520;
    this.renderLegend(narrow ? f : null);
    if (!f || narrow || f.quiet) {
      this.labs.innerHTML = "";
      return;
    }
    const html: string[] = [];
    const topY = Math.min(...sh.ring.map((p) => cam.P(p[0], p[1], sh.top)[1]));
    const midX = sh.ring.map((p) => cam.P(p[0], p[1], sh.top)[0]).reduce((a, b) => a + b, 0) / sh.ring.length;
    if (f.hasSolar) html.push(`<div class="tw-lab up${f.prodKw >= 0.03 ? " sol" : ""}" style="left:${midX.toFixed(0)}px;top:${(topY - 8).toFixed(0)}px">${kw(f.prodKw)}</div>`);
    const [, , px1] = sh.plate, gp = cam.P(px1, centroid(sh.ring)[1], 0), right = gp[0] + 120 < W;
    if (Math.abs(f.gridKw) > 0.02) html.push(`<div class="tw-lab${right ? "" : " r"}" style="left:${(gp[0] + (right ? 10 : -10)).toFixed(0)}px;top:${(gp[1] + 2).toFixed(0)}px">${kw(Math.abs(f.gridKw))} <span>${f.gridKw >= 0 ? "réseau" : "export"}</span></div>`);
    if (refPt) {
      const flip = refPt[0] + 140 > W;
      html.push(`<div class="tw-lab ref${flip ? " r" : ""}" style="left:${(refPt[0] + (flip ? -10 : 10)).toFixed(0)}px;top:${refPt[1].toFixed(0)}px">${kw(f.refKw)} <span>${esc((f.refLabel ?? "an dernier").toLowerCase())}</span></div>`);
    }
    if (over && f.consKw != null && f.refKw != null) {
      const [cx, cy] = centroid(sh.ring), p = cam.P(cx, cy, zOf(f.consKw));
      html.push(`<div class="tw-lab alr up" style="left:${p[0].toFixed(0)}px;top:${(p[1] - 6).toFixed(0)}px">+${esc(kw(f.consKw - f.refKw))}</div>`);
    }
    this.labs.innerHTML = html.join("");
  }
}

const depthOf = (cam: Cam, pts: P3[]): number => pts.reduce((s, p) => s + cam.depth(p[0], p[1], p[2]), 0) / pts.length;

function gableCorners(sh: Shape) {
  const g = sh.gable!, ex = 0.25, oy = 0.3;
  const at = (a: number, b: number, z: number): P3 => [g.c[0] + g.u[0] * a + g.v[0] * b, g.c[1] + g.u[1] * a + g.v[1] * b, z];
  const A = g.hu + ex, B = g.hv + oy;
  return { g, A, B, at };
}

function roofPoints(sh: Shape): P3[] {
  const { g, A, B, at } = gableCorners(sh);
  return [at(-A, -B, g.zr0), at(A, -B, g.zr0), at(A, B, g.zr0), at(-A, B, g.zr0), at(-A, 0, g.zr1), at(A, 0, g.zr1)];
}

function gableFaces(sh: Shape): (Face & { south: boolean })[] {
  const { g, A, B, at } = gableCorners(sh);
  const sl = Math.atan((g.zr1 - g.zr0) / B), s = Math.sin(sl), c = Math.cos(sl);
  const southSide = g.v[1] <= 0 ? 1 : -1;
  return [
    { n: [g.v[0] * s, g.v[1] * s, c], pts: [at(-A, B, g.zr0), at(A, B, g.zr0), at(A, 0, g.zr1), at(-A, 0, g.zr1)], south: southSide === 1 },
    { n: [-g.v[0] * s, -g.v[1] * s, c], pts: [at(A, -B, g.zr0), at(-A, -B, g.zr0), at(-A, 0, g.zr1), at(A, 0, g.zr1)], south: southSide === -1 },
    { n: [-g.u[0], -g.u[1], 0], pts: [at(-A, -B, g.zr0), at(-A, B, g.zr0), at(-A, 0, g.zr1)], south: false },
    { n: [g.u[0], g.u[1], 0], pts: [at(A, B, g.zr0), at(A, -B, g.zr0), at(A, 0, g.zr1)], south: false },
  ];
}

/** 3 × 3 panels (one per micro-inverter) on the south-facing pan. Returns the panel centre. */
function drawPanels(sh: Shape, poly: (a: P3[], fill: string, extra?: string) => void, fill: string, attr: string): P3 {
  const { g, A, B, at } = gableCorners(sh);
  const side = g.v[1] <= 0 ? 1 : -1;
  const p = (a: number, t: number): P3 => {
    const q = at(a, side * B * (1 - t), g.zr0 + t * (g.zr1 - g.zr0));
    return [q[0], q[1], q[2] + 0.03];
  };
  const w = (A * 1.6) / 3;
  for (let col = 0; col < 3; col++) for (let row = 0; row < 3; row++) {
    const a0 = -A * 0.8 + col * w + w * 0.05, a1 = a0 + w * 0.9, t0 = 0.12 + row * 0.27, t1 = t0 + 0.25;
    poly([p(a0, t0), p(a1, t0), p(a1, t1), p(a0, t1)], fill, attr);
  }
  return p(0, 0.5);
}

function southPanelMid(sh: Shape): P3 {
  const { g, B, at } = gableCorners(sh);
  return at(0, (g.v[1] <= 0 ? 1 : -1) * B * 0.5, (g.zr0 + g.zr1) / 2);
}

function drawFlatPanels(sh: Shape, poly: (a: P3[], fill: string, extra?: string) => void, fill: string, attr: string): P3 {
  const box = orientedBox(sh.ring), z = sh.top + 0.04;
  const at = (a: number, b: number): P3 => [box.c[0] + box.u[0] * a + box.v[0] * b, box.c[1] + box.u[1] * a + box.v[1] * b, z];
  const pw = Math.min(box.hu, 6) * 0.5, ph = Math.min(box.hv, 4) * 0.5;
  for (let col = 0; col < 3; col++) for (let row = 0; row < 3; row++) {
    const a0 = -pw + (col * 2 * pw) / 3, b0 = -ph + (row * 2 * ph) / 3, da = ((2 * pw) / 3) * 0.88, db = ((2 * ph) / 3) * 0.86;
    poly([at(a0, b0), at(a0 + da, b0), at(a0 + da, b0 + db), at(a0, b0 + db)], fill, attr);
  }
  return at(0, 0);
}
