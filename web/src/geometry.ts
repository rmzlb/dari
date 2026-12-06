/* Plain geometry for the twin: footprints in metres (x = east, y = north), sun position, hull, clipping. */

export type P2 = [number, number];
export type P3 = [number, number, number];

export const area = (r: P2[]): number => {
  let s = 0;
  for (let i = 0; i < r.length; i++) {
    const p = r[i], q = r[(i + 1) % r.length];
    s += p[0] * q[1] - q[0] * p[1];
  }
  return s / 2;
};

export const centroid = (r: P2[]): P2 => {
  const a = area(r);
  if (Math.abs(a) < 1e-9) return [r.reduce((s, p) => s + p[0], 0) / r.length, r.reduce((s, p) => s + p[1], 0) / r.length];
  let cx = 0, cy = 0;
  for (let i = 0; i < r.length; i++) {
    const p = r[i], q = r[(i + 1) % r.length], c = p[0] * q[1] - q[0] * p[1];
    cx += (p[0] + q[0]) * c;
    cy += (p[1] + q[1]) * c;
  }
  return [cx / (6 * a), cy / (6 * a)];
};

/** Counter-clockwise copy of a ring. */
export const ccw = (r: P2[]): P2[] => (area(r) < 0 ? r.slice().reverse() : r.slice());

/** Shrinks a ring toward its centroid by `m` metres (approximation good enough for drawing). */
export function inset(r: P2[], m: number): P2[] {
  const [cx, cy] = centroid(r);
  const radius = Math.max(...r.map((p) => Math.hypot(p[0] - cx, p[1] - cy)));
  const k = Math.max(0.5, 1 - m / Math.max(radius, 0.1));
  return r.map((p) => [cx + (p[0] - cx) * k, cy + (p[1] - cy) * k]);
}

export function hull(points: P2[]): P2[] {
  const P = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o: P2, a: P2, b: P2) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo: P2[] = [], up: P2[] = [];
  for (const p of P) {
    while (lo.length > 1 && cross(lo[lo.length - 2], lo[lo.length - 1], p) <= 0) lo.pop();
    lo.push(p);
  }
  for (const p of P.slice().reverse()) {
    while (up.length > 1 && cross(up[up.length - 2], up[up.length - 1], p) <= 0) up.pop();
    up.push(p);
  }
  return lo.slice(0, -1).concat(up.slice(0, -1));
}

/** Sutherland–Hodgman clip of a polygon by an axis-aligned rectangle [x0, y0, x1, y1]. */
export function clipRect(poly: P2[], [x0, y0, x1, y1]: [number, number, number, number]): P2[] {
  const edges: [(p: P2) => boolean, (a: P2, b: P2) => P2][] = [
    [(p) => p[0] >= x0, (a, b) => [x0, a[1] + ((b[1] - a[1]) * (x0 - a[0])) / (b[0] - a[0])]],
    [(p) => p[0] <= x1, (a, b) => [x1, a[1] + ((b[1] - a[1]) * (x1 - a[0])) / (b[0] - a[0])]],
    [(p) => p[1] >= y0, (a, b) => [a[0] + ((b[0] - a[0]) * (y0 - a[1])) / (b[1] - a[1]), y0]],
    [(p) => p[1] <= y1, (a, b) => [a[0] + ((b[0] - a[0]) * (y1 - a[1])) / (b[1] - a[1]), y1]],
  ];
  let out = poly;
  for (const [inside, cut] of edges) {
    const next: P2[] = [];
    out.forEach((p, i) => {
      const q = out[(i + 1) % out.length];
      if (inside(p)) {
        next.push(p);
        if (!inside(q)) next.push(cut(p, q));
      } else if (inside(q)) next.push(cut(p, q));
    });
    out = next;
    if (!out.length) break;
  }
  return out;
}

/** Minimum-area oriented rectangle of a ring: centre, half sizes along the long axis u and the short axis v. */
export function orientedBox(r: P2[]): { c: P2; u: P2; v: P2; hu: number; hv: number; fill: number } {
  const H = hull(r);
  let best = { c: [0, 0] as P2, u: [1, 0] as P2, v: [0, 1] as P2, hu: 1, hv: 1, a: Infinity };
  for (let i = 0; i < H.length; i++) {
    const p = H[i], q = H[(i + 1) % H.length], len = Math.hypot(q[0] - p[0], q[1] - p[1]);
    if (len < 1e-6) continue;
    const u: P2 = [(q[0] - p[0]) / len, (q[1] - p[1]) / len], v: P2 = [-u[1], u[0]];
    let a0 = Infinity, a1 = -Infinity, b0 = Infinity, b1 = -Infinity;
    for (const s of H) {
      const a = s[0] * u[0] + s[1] * u[1], b = s[0] * v[0] + s[1] * v[1];
      a0 = Math.min(a0, a); a1 = Math.max(a1, a); b0 = Math.min(b0, b); b1 = Math.max(b1, b);
    }
    const ar = (a1 - a0) * (b1 - b0);
    if (ar < best.a) {
      const ca = (a0 + a1) / 2, cb = (b0 + b1) / 2;
      best = { c: [ca * u[0] + cb * v[0], ca * u[1] + cb * v[1]], u, v, hu: (a1 - a0) / 2, hv: (b1 - b0) / 2, a: ar };
    }
  }
  if (best.hu < best.hv) best = { ...best, u: best.v, v: [-best.v[1], best.v[0]], hu: best.hv, hv: best.hu };
  return { c: best.c, u: best.u, v: best.v, hu: best.hu, hv: best.hv, fill: Math.abs(area(r)) / Math.max(best.a, 1e-6) };
}

/** Solar altitude (degrees) and unit vector toward the sun (x east, y north, z up). NOAA approximation. */
export function sunPosition(tsSec: number, lat: number, lon: number): { alt: number; dir: P3 } {
  const rad = Math.PI / 180;
  const d = new Date(tsSec * 1000);
  const start = Date.UTC(d.getUTCFullYear(), 0, 1);
  const doy = (d.getTime() - start) / 86_400_000;
  const g = ((2 * Math.PI) / 365) * (doy - 1 + (d.getUTCHours() - 12) / 24);
  const eqt = 229.18 * (0.000075 + 0.001868 * Math.cos(g) - 0.032077 * Math.sin(g) - 0.014615 * Math.cos(2 * g) - 0.040849 * Math.sin(2 * g));
  const decl = 0.006918 - 0.399912 * Math.cos(g) + 0.070257 * Math.sin(g) - 0.006758 * Math.cos(2 * g) + 0.000907 * Math.sin(2 * g) - 0.002697 * Math.cos(3 * g) + 0.00148 * Math.sin(3 * g);
  const minutes = d.getUTCHours() * 60 + d.getUTCMinutes() + d.getUTCSeconds() / 60;
  const ha = ((minutes + eqt + 4 * lon) / 4 - 180) * rad;
  const la = lat * rad;
  const cosZen = Math.sin(la) * Math.sin(decl) + Math.cos(la) * Math.cos(decl) * Math.cos(ha);
  const zen = Math.acos(Math.max(-1, Math.min(1, cosZen)));
  const alt = Math.PI / 2 - zen;
  const az = Math.atan2(Math.sin(ha), Math.cos(ha) * Math.sin(la) - Math.tan(decl) * Math.cos(la)) + Math.PI;
  return { alt: alt / rad, dir: [Math.sin(az) * Math.cos(alt), Math.cos(az) * Math.cos(alt), Math.sin(alt)] };
}
