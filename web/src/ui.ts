/* Shared UI helpers: icons, number and time formatting (Europe/Paris), delta chips. */
import type { Metric } from "./types";

const ICONS: Record<string, string> = {
  home: '<path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  sliders: '<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/>',
  thermo: '<path d="M14 4v10.54a4 4 0 1 1-4 0V4a2 2 0 0 1 4 0z"/>',
  gauge: '<path d="m12 14 4-4"/><path d="M3.34 19a10 10 0 1 1 17.32 0"/>',
  cam: '<path d="m22 8-6 4 6 4V8z"/><rect x="2" y="6" width="14" height="12" rx="2"/>',
  wifi: '<path d="M5 12.55a11 11 0 0 1 14 0M1.42 9a16 16 0 0 1 21.16 0M8.53 16.11a6 6 0 0 1 6.95 0M12 20h.01"/>',
  shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
  pylon: '<path d="M12 2v20M3 6h18M5 6l7 6 7-6M4 22l8-16 8 16"/>',
  zap: '<path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/>',
  plug: '<path d="M9 2v6M15 2v6M6 8h12v4a6 6 0 0 1-12 0zM12 18v4"/>',
  server: '<rect x="2" y="3" width="20" height="7" rx="2"/><rect x="2" y="14" width="20" height="7" rx="2"/><path d="M6 6.5h.01M6 17.5h.01"/>',
  lock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  bulb: '<path d="M9 18h6M10 22h4M12 2a7 7 0 0 0-4 12.7V17h8v-2.3A7 7 0 0 0 12 2z"/>',
  users: '<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>',
  chevL: '<path d="m15 18-6-6 6-6"/>',
  chevR: '<path d="m9 18 6-6-6-6"/>',
  chevD: '<path d="m6 9 6 6 6-6"/>',
  rotL: '<path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/>',
  rotR: '<path d="M21 12a9 9 0 1 1-3-6.7"/><path d="M21 4v5h-5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  bell: '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>',
  battery: '<rect x="2" y="7" width="16" height="10" rx="2"/><path d="M22 11v2"/>',
  alert: '<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17h.01"/>',
  refresh: '<path d="M21 12a9 9 0 0 1-15.5 6.2L3 16"/><path d="M3 12a9 9 0 0 1 15.5-6.2L21 8"/><path d="M21 3v5h-5M3 21v-5h5"/>',
  upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m17 8-5-5-5 5M12 3v12"/>',
  ext: '<path d="M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  pin: '<path d="M12 21s-6.5-5.7-6.5-11.2a6.5 6.5 0 1 1 13 0C18.5 15.3 12 21 12 21z"/><circle cx="12" cy="9.8" r="2.3"/>',
  menu: '<path d="M4 7h16M4 12h12M4 17h16"/>',
  play: '<polygon points="7 5 19 12 7 19 7 5" fill="currentColor" stroke="none"/>',
  image: '<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.5"/><path d="m21 16-5-5-4 4-2-2-7 6"/>',
  cube: '<path d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3z"/><path d="M12 12l8-4.5M12 12v9M12 12 4 7.5"/>',
  spark: '<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3z"/>',
  dl: '<path d="M12 3v12m0 0-4-4m4 4 4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/>',
  record: '<circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="3" fill="currentColor" stroke="none"/>',
  expand: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
  qr: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 14h3v3h-3zM18 18h3v3h-3zM14 20h2M20 14h1"/>',
};

export const ic = (name: string, size = 16): string =>
  `<svg class="ic" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] ?? ""}</svg>`;

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (v: unknown): string => String(v ?? "").replace(/[&<>"']/g, (c) => ENTITIES[c] ?? c);

export const nf = (v: number | null | undefined, d = 0): string =>
  v == null || !Number.isFinite(v)
    ? "—"
    : v.toLocaleString("fr-FR", { minimumFractionDigits: d, maximumFractionDigits: d }).replace(/ /g, " ");

/** Big hero number: integer with a narrow gap instead of the thousands space. */
export const heroNum = (v: number | null | undefined): string =>
  v == null || !Number.isFinite(v) ? "—" : nf(Math.round(v)).split(" ").join('<span class="gap"></span>');

/** kWh with precision adapted to magnitude. */
export const kwh = (v: number | null | undefined): string => {
  if (v == null || !Number.isFinite(v)) return "—";
  const a = Math.abs(v);
  return nf(v, a >= 100 ? 0 : a >= 10 ? 1 : 2);
};

/** Instant power from watts: "820 W" or "4,31 kW". */
export const watts = (w: number | null | undefined): string => {
  if (w == null || !Number.isFinite(w)) return "—";
  return Math.abs(w) >= 1000 ? `${nf(w / 1000, Math.abs(w) >= 10000 ? 1 : 2)} kW` : `${nf(Math.round(w))} W`;
};

export const kw = (v: number | null | undefined): string => (v == null ? "—" : watts(v * 1000));
export const eur = (v: number | null | undefined): string => (v == null ? "—" : `${nf(v, Math.abs(v) >= 100 ? 0 : 2)} €`);

/* ── Time, always in the home's timezone ───────────────────────────── */
const TZ = "Europe/Paris";
const formats = new Map<string, Intl.DateTimeFormat>();
const fmt = (opts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat => {
  const key = JSON.stringify(opts);
  let f = formats.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat("fr-FR", { timeZone: TZ, ...opts });
    formats.set(key, f);
  }
  return f;
};
export const hm = (ts: number): string => fmt({ hour: "2-digit", minute: "2-digit" }).format(ts * 1000);
export const dayShort = (ts: number): string => fmt({ weekday: "short", day: "numeric", month: "short" }).format(ts * 1000);
export const dayMonth = (ts: number): string => fmt({ day: "numeric", month: "short" }).format(ts * 1000);
export const monthYear = (ts: number): string => fmt({ month: "long", year: "numeric" }).format(ts * 1000);
export const fullDate = (ts: number): string => fmt({ day: "numeric", month: "short", year: "numeric" }).format(ts * 1000);

/** YYYY-MM-DD of a timestamp in the home's timezone. */
export const isoDay = (ts: number): string => {
  const p = Object.fromEntries(fmt({ year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(ts * 1000).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
};

export const ago = (ts: number, now: number): string => {
  if (!ts) return "—";
  const s = Math.max(0, now - ts);
  if (s < 120) return "à l’instant";
  if (s < 3600) return `${Math.round(s / 60)} min`;
  if (s < 86400) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86400)} j`;
};

/* ── Deviation chips ───────────────────────────────────────────────── */
export interface Delta { txt: string; tone: "hot" | "good" | "flat"; ratio: number; }

/** a vs reference b. Consumption: orange above +15 %, green below −10 %. Production: green from −10 %, orange below −25 %. */
export function delta(a: number | null | undefined, b: number | null | undefined, metric: Metric): Delta | null {
  if (a == null || b == null || !(b > 0.05)) return null;
  const ratio = a / b;
  const pct = (ratio - 1) * 100;
  const txt = ratio >= 2 ? `×${nf(ratio, ratio >= 10 ? 0 : 1)}` : `${pct >= 0 ? "+" : "−"}${nf(Math.abs(pct))} %`;
  const tone = metric === "cons" ? (pct > 15 ? "hot" : pct < -10 ? "good" : "flat") : pct >= -10 ? "good" : pct < -25 ? "hot" : "flat";
  return { txt, tone, ratio };
}

export const chip = (d: Delta | null, extra = ""): string => (d ? `<span class="chip ${d.tone}${extra ? " " + extra : ""}">${d.txt}</span>` : "");

/* ── DOM ───────────────────────────────────────────────────────────── */
export function qs<T extends Element = HTMLElement>(sel: string, root: ParentNode = document): T {
  const el = root.querySelector<T>(sel);
  if (!el) throw new Error(`Élément introuvable : ${sel}`);
  return el;
}
export const val = (root: ParentNode, sel: string): string => (root.querySelector<HTMLInputElement | HTMLSelectElement>(sel)?.value ?? "").trim();

/** Feedback line next to a form action. */
export function say(el: Element | null, text: string, tone: "ok" | "err" | "" = ""): void {
  if (!el) return;
  el.textContent = text;
  el.className = `msg ${tone}`.trim();
}
