import "./style.css";
import * as echarts from "echarts";

/* ── Types matching Rust backend ─────────────────────────────────── */
interface Inverter {
  sn: string;
  full_sn: string;
  watts: number;
  max_watts: number;
}

interface EnphaseData {
  info: { ip: string; reachable: boolean; serial: string; software: string | null };
  authenticated: boolean;
  stale: boolean;
  production_w: number | null;
  consumption_w: number | null;
  net_w: number | null;
  apparent_va: number | null;
  power_factor: number | null;
  voltage_v: number | null;
  current_a: number | null;
  freq_hz: number | null;
  self_consumption_pct: number | null;
  prod_today_kwh: number | null;
  prod_7d_kwh: number | null;
  prod_lifetime_kwh: number | null;
  cons_lifetime_kwh: number | null;
  inverters: Inverter[];
  error: string | null;
}

interface FreeboxHost {
  name: string;
  custom_name: string | null;
  ip: string;
  mac: string;
  vendor: string;
  host_type: string;
  active: boolean;
  reachable: boolean;
  last_seen: number;
  trusted: boolean;
  is_private_mac: boolean;
  note: string;
}

interface FreeboxData {
  info: { reachable: boolean; box_model_name: string | null; api_version: string | null };
  paired: boolean;
  stale: boolean;
  hosts: FreeboxHost[];
  connection: {
    state: string | null;
    ipv4: string | null;
    rate_down_mbps: number;
    rate_up_mbps: number;
    bw_down_mbps: number;
    bw_up_mbps: number;
    bytes_down_gb: number;
    bytes_up_gb: number;
  } | null;
  system: {
    firmware: string | null;
    uptime: string | null;
    temp_cpu: number | null;
    temp_box: number | null;
    fan_rpm: number | null;
  } | null;
  error: string | null;
}

interface HabitStatus {
  ready: boolean;
  hours_collected: number;
  required_hours: number;
  current_hour: number;
  usual_w: number | null;
  upper_bound_w: number | null;
  smoothed_w: number | null;
  delta_w: number | null;
  state: "calibrating" | "normal" | "elevated" | "unusual";
  summary: string;
}

interface AnomalyRecord {
  id: number;
  ts: number;
  kind: string;
  severity: string;
  title: string;
  detail: string;
  value: number | null;
  baseline: number | null;
  ack: boolean;
}

interface AppSettings {
  tariff_mode: string;
  price_hp_eur: number;
  price_hc_eur: number;
  hc_start_hour: number;
  hc_end_hour: number;
  alert_sensitivity: string;
  alert_new_mac: boolean;
  alert_freebox_cpu_c: number;
  alert_upload_mbps: number;
  alert_voltage_min: number;
  alert_voltage_max: number;
  min_baseline_hours: number;
}

interface TelemetrySnapshot {
  ts: number;
  paris_time: string;
  tariff_slot: string;
  tariff_eur_kwh: number;
  hourly_cost_eur: number;
  enphase: EnphaseData;
  freebox: FreeboxData;
  habit: HabitStatus;
  active_anomalies: AnomalyRecord[];
  talon_kw: number | null;
  settings: AppSettings;
  sources: {
    enphase_configured: boolean;
    enphase_ip: string;
    freebox_paired: boolean;
    freebox_host: string;
  };
  user_email?: string | null;
}

interface HistoryPoint {
  ts: number;
  label: string;
  cons_kw: number;
  cons_max_kw: number;
  prod_kw: number;
  net_kw: number;
  baseline_kw: number | null;
  baseline_hi_kw: number | null;
}

interface HistoryResponse {
  range: string;
  unit: string;
  kind: string;
  points: HistoryPoint[];
  total_cons_kwh: number;
  total_prod_kwh: number;
  total_cost_eur: number;
  solar_saved_eur: number;
  peak_val: number;
  peak_label: string;
  talon_kw: number | null;
  peaks: {
    ts: number;
    label: string;
    title: string;
    sub: string;
    kw: number;
    is_top: boolean;
    is_anomaly: boolean;
  }[];
}

interface HeatmapResponse {
  days: {
    date: string;
    label: string;
    is_today: boolean;
    cons_kwh: number;
    prod_kwh: number;
    hours: { cons_kw: number | null; prod_kw: number | null; is_future: boolean; is_now: boolean }[];
  }[];
  peak_thr_kw: number;
  busiest_hour: [number, number] | null;
  quietest_hour: [number, number] | null;
}

/* ── Icons (1.5px stroke, zero emojis) ───────────────────────────── */
const ICONS: Record<string, string> = {
  home: '<path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  sliders: '<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/>',
  thermo: '<path d="M14 4v10.54a4 4 0 1 1-4 0V4a2 2 0 0 1 4 0z"/>',
  snow: '<path d="M12 2v20M4.93 4.93l14.14 14.14M2 12h20M19.07 4.93 4.93 19.07"/>',
  gauge: '<path d="m12 14 4-4"/><path d="M3.34 19a10 10 0 1 1 17.32 0"/>',
  cam: '<path d="m22 8-6 4 6 4V8z"/><rect x="2" y="6" width="14" height="12" rx="2"/>',
  layout: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M9 21V9"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  wifi: '<path d="M5 12.55a11 11 0 0 1 14 0M1.42 9a16 16 0 0 1 21.16 0M8.53 16.11a6 6 0 0 1 6.95 0M12 20h.01"/>',
  arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  arrowL: '<path d="M19 12H5M11 6l-6 6 6 6"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  pylon: '<path d="M12 2v20M3 6h18M5 6l7 6 7-6M4 22l8-16 8 16"/>',
  activity: '<path d="M22 12h-4l-3 8L9 4l-3 8H2"/>',
  zap: '<path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/>',
  shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
};
const ic = (n: string, s = 14) =>
  `<svg class="ic" width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[n] || ""}</svg>`;

/* ── Formatters ──────────────────────────────────────────────────── */
const nf = (v: number | null | undefined, d = 0): string => {
  if (v == null || Number.isNaN(v)) return "—";
  return Number(v).toLocaleString("fr-FR", { minimumFractionDigits: d, maximumFractionDigits: d }).replace(/\u202f/g, "\u00a0");
};
const big = (v: number | null | undefined): string =>
  v == null ? "—" : nf(Math.round(v)).split("\u00a0").join('<span class="gap"></span>');
const esc = (s: string) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] || c));
const ago = (ts: number, now: number) => {
  if (!ts) return "—";
  const s = Math.max(0, now - ts);
  return s < 120 ? "à l’inst." : s < 3600 ? Math.round(s / 60) + " min" : s < 86400 ? Math.round(s / 3600) + " h" : Math.round(s / 86400) + " j";
};
const hh = (h: number) => String(h % 24).padStart(2, "0");
const hostLabel = (h: FreeboxHost) => h.custom_name || h.name;
const cssv = (n: string) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
const hexA = (hex: string, a: number) => {
  let h = hex.replace("#", "");
  if (h.length === 3) h = h.split("").map((x) => x + x).join("");
  const n = parseInt(h, 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
};

/* ── App State ───────────────────────────────────────────────────── */
const S = {
  view: "simple" as "simple" | "cons",
  tf: "24h" as "1h" | "24h" | "7d" | "30d",
  lan: "active" as "active" | "all" | "priv" | "untrusted",
  q: "",
  sseState: "connecting" as "connecting" | "live" | "reconnecting",
  userEmail: null as string | null,
  snap: null as TelemetrySnapshot | null,
  hist: null as HistoryResponse | null,
  heat: null as HeatmapResponse | null,
};

const TF_LBL: Record<string, string> = {
  "1h": "dernière heure",
  "24h": "24 h glissantes",
  "7d": "7 jours · moy. horaire",
  "30d": "30 jours · kWh/jour",
};

let chart: echarts.ECharts | null = null;
let chartDomKey = "";

/* ── Braun Orthogonal Animated Energy Flow SVG ───────────────────── */
function flowSVG(w: number, h: number, snap: TelemetrySnapshot): string {
  const en = snap.enphase;
  const prod = Math.max(0, en.production_w ?? 0);
  const cons = Math.max(0, en.consumption_w ?? 0);
  const net = en.net_w ?? cons - prod;
  const imp = Math.max(0, net);
  const exp = Math.max(0, -net);
  const cov = cons > 0 ? Math.min(100, (prod / cons) * 100) : 0;

  const P: string[] = [];
  const T: string[] = [];
  const sw = (W: number) => Math.max(1.2, Math.min(3.2, 1.2 + (2 * W) / 4500));
  const drawPath = (d: string, W: number, col: string) => {
    if (W < 20) {
      P.push(`<path class="fl" d="${d}" stroke="var(--tx4)" stroke-width="1" stroke-dasharray="2 4"/>`);
      return;
    }
    const dur = Math.max(0.55, 3.0 - (2.35 * Math.min(W, 4500)) / 4500).toFixed(2);
    P.push(
      `<path class="fl" d="${d}" stroke="${col}" stroke-opacity=".35" stroke-width="${sw(W).toFixed(2)}"/>`,
      `<path class="fl-a" d="${d}" stroke="${col}" stroke-width="${sw(W).toFixed(2)}" style="--dur:${dur}s"/>`,
    );
  };
  const node = (x: number, y: number, col: string) =>
    P.push(`<rect x="${x - 3}" y="${y - 3}" width="6" height="6" fill="var(--pn)" stroke="${col}" stroke-width="1.25"/>`);
  const num = (v: string) => {
    const [head, ...rest] = v.split("\u00a0");
    return head + rest.map((x) => `<tspan dx="3">${x}</tspan>`).join("");
  };
  const val = (x: number, y: number, a: string, v: string, u: string, cls = "fl-v") =>
    `<text x="${x}" y="${y}" text-anchor="${a}" class="${cls}">${num(v)}<tspan class="u" dx="3">${u}</tspan></text>`;
  const txt = (x: number, y: number, a: string, s: string, cls = "fl-l") =>
    `<text x="${x}" y="${y}" text-anchor="${a}" class="${cls}">${s}</text>`;

  const xL = w * 0.22;
  const xR = w * 0.78;
  const xm = w * 0.5;
  const yTop = 44;
  const bw = Math.min(156, w * 0.44);
  const bh = 46;
  const yMid = h * 0.52;
  const yBot = h - 38;

  // Solar -> Maison
  drawPath(`M${xL},${yTop} V${yMid} H${xm - bw / 2}`, prod, "var(--sol)");
  // Grid <-> Maison (reverse path direction when exporting)
  if (exp >= 20) {
    drawPath(`M${xm + bw / 2},${yMid} H${xR} V${yTop}`, exp, "var(--ok)");
  } else {
    drawPath(`M${xR},${yTop} V${yMid} H${xm + bw / 2}`, imp, "var(--grd)");
  }
  // Maison -> Charges (bottom rail: Talon vs Usage actif)
  const talonW = (snap.talon_kw ?? 0.42) * 1000;
  const activeW = Math.max(0, cons - talonW);
  const yJ = (yMid + bh / 2 + yBot) / 2;
  drawPath(`M${xm},${yMid + bh / 2} V${yJ} H${xL} V${yBot}`, activeW, "var(--cons)");
  drawPath(`M${xm},${yMid + bh / 2} V${yJ} H${xR} V${yBot}`, Math.min(cons, talonW), "var(--tx3)");

  node(xL, yTop, "var(--sol)");
  node(xR, yTop, exp >= 20 ? "var(--ok)" : "var(--grd)");
  node(xL, yBot, "var(--tx2)");
  node(xR, yBot, "var(--tx3)");

  P.push(`<rect x="${xm - bw / 2}" y="${yMid - bh / 2}" width="${bw}" height="${bh}" rx="3" fill="var(--pn2)" stroke="var(--ln2)"/>`);

  T.push(
    txt(xL, 12, "middle", "SOLAIRE"),
    val(xL, 32, "middle", nf(Math.round(prod)), "W"),
    txt(xR, 12, "middle", exp >= 20 ? "EXPORT EDF" : "RÉSEAU EDF"),
    val(xR, 32, "middle", nf(Math.round(exp >= 20 ? exp : imp)), "W"),
    txt(xm, yMid - bh / 2 - 8, "middle", `MAISON · AUTOCONSO ${nf(cov, 1)} %`),
    val(xm, yMid + 8, "middle", nf(Math.round(cons)), "W", "fl-v fl-big"),
    txt(xL, yBot + 15, "middle", "CHARGE ACTIVE"),
    val(xL, yBot + 32, "middle", nf(Math.round(activeW)), "W"),
    txt(xR, yBot + 15, "middle", snap.talon_kw ? "TALON NUIT" : "TALON EST."),
    val(xR, yBot + 32, "middle", nf(Math.round(Math.min(cons, talonW))), "W"),
  );

  return `<svg viewBox="0 0 ${w} ${h}" role="img" aria-label="Flux temps réel">${P.join("")}${T.join("")}</svg>`;
}

/* ── Heatmap 7j × 24h (Real SQLite) ──────────────────────────────── */
function hmLevel(v: number, thr: number): number {
  const steps = [0.6, 1.0, 1.6, 2.4, Math.min(3.2, thr * 0.85), thr];
  let l = 0;
  while (l < 6 && v >= steps[l]) l++;
  return l;
}

function heatLegend(thr: number): string {
  return `<span class="leg"><span>0,3</span>${[0, 1, 2, 3, 4, 5].map((l) => `<i style="background:var(--h${l})"></i>`).join("")}<span>${nf(thr, 1)}+</span><i style="background:var(--hp)"></i><span>kW</span></span>`;
}

function heatmapHTML(heat: HeatmapResponse | null): string {
  if (!heat) return `<div class="lbl" style="padding:18px 0">Chargement de la matrice 7 j × 24 h…</div>`;
  let s = '<div class="hm" role="img" aria-label="Consommation moyenne par heure sur 7 jours"><span></span>';
  for (let h = 0; h < 24; h++) s += `<span class="hl">${h % 3 ? "" : hh(h)}</span>`;
  s += '<span class="hl" style="text-align:right">kWh · sol.</span>';

  heat.days.forEach((day, k) => {
    s += `<span class="dl${day.is_today ? " today" : ""}">${esc(day.label)}</span>`;
    day.hours.forEach((cell, h) => {
      if (cell.is_future) {
        s += `<i class="c fut"></i>`;
      } else if (cell.cons_kw != null) {
        s += `<i class="c${cell.is_now ? " now" : ""}" data-l="${hmLevel(cell.cons_kw, heat.peak_thr_kw)}" data-val="${cell.cons_kw}" data-k="${k}" data-h="${h}"></i>`;
      } else {
        s += `<i class="c empty${cell.is_now ? " now" : ""}"></i>`;
      }
    });
    const totTxt = day.cons_kwh > 0 ? `${nf(day.cons_kwh, 1)} <em>· ${nf(day.prod_kwh, 1)}</em>` : "<em>—</em>";
    s += `<span class="tot">${totTxt}</span>`;
  });
  return s + "</div>";
}

/* ── Alerts Banner (only when active anomalies exist) ────────────── */
function renderAlertBar() {
  const el = document.getElementById("alert-bar")!;
  const list = S.snap?.active_anomalies ?? [];
  if (!list.length) {
    el.innerHTML = "";
    return;
  }
  el.innerHTML = list.slice(0, 3).map((a) => {
    const macMatch = a.kind === "new_mac" ? a.detail.match(/([0-9A-F]{2}(?::[0-9A-F]{2}){5})/i) : null;
    const trustBtn = macMatch
      ? `<button class="abtn ok" data-trust-mac="${macMatch[1]}">Faire confiance</button>`
      : "";
    return `<div class="alert-strip">
      <i class="adot"></i>
      <b>${esc(a.title)}</b>
      <span class="adet">${esc(a.detail)}</span>
      ${trustBtn}
      <button class="abtn" data-ack-id="${a.id}">Acquitter</button>
    </div>`;
  }).join("");
}

/* ── View 1 · Simple (Tiles + Chart + FLUX + Heatmap) ────────────── */
function viewSimple(snap: TelemetrySnapshot, hist: HistoryResponse | null, heat: HeatmapResponse | null): string {
  const en = snap.enphase;
  const fbx = snap.freebox;
  const prod = en.production_w ?? 0;
  const cons = en.consumption_w ?? 0;
  const net = en.net_w ?? cons - prod;
  const cov = cons > 0 ? Math.min(100, (prod / cons) * 100) : 0;
  const gridPct = 100 - cov;
  const solOn = prod >= 20;
  const imp = net >= 20;
  const exp = net <= -20;

  const habit = snap.habit;
  const lvl =
    habit.state === "unusual"
      ? ["Hors habitude", "var(--pk)", "14%"]
      : cons >= 3200
        ? ["Élevée", "var(--pk)", "11%"]
        : cons >= 1000
          ? ["Modérée", "var(--tx2)", "5%"]
          : ["Sobre", "var(--ok)", "10%"];

  const invs = en.inverters || [];
  const invNow = invs.reduce((s, v) => s + v.watts, 0);
  const invMax = invs.reduce((s, v) => s + v.max_watts, 0);
  const pctW = (v: number, m: number) => `${Math.max(0, Math.min(100, (v / Math.max(1, m)) * 100)).toFixed(1)}%`;

  const meterMax = Math.max(6, Math.ceil((hist?.peak_val || 5) * 1.15));
  const usualKw = habit.usual_w != null ? habit.usual_w / 1000 : null;

  const hosts = fbx.hosts || [];
  const activeCount = hosts.filter((h) => h.active).length;
  const untrustedActive = hosts.filter((h) => h.active && !h.trusted).length;
  const cpu = fbx.system?.temp_cpu ?? 0;
  const lanOk = fbx.info.reachable && cpu < snap.settings.alert_freebox_cpu_c && untrustedActive === 0;
  const bwDown = fbx.connection?.bw_down_mbps ? `${Math.round(fbx.connection.bw_down_mbps / 1000)}G` : "Fibre";
  const bwUp = fbx.connection?.bw_up_mbps ? `${Math.round(fbx.connection.bw_up_mbps)}M` : "";

  const tCons = hist ? `${nf(hist.total_cons_kwh, S.tf === "1h" ? 2 : 1)} kWh` : "—";
  const tSol = hist ? `${nf(hist.total_prod_kwh, 2)} kWh` : "—";
  const tCost = hist ? `${nf(hist.total_cost_eur, 2)} €` : "—";

  const busyTxt = heat?.busiest_hour ? `<span>plus chargé <b>${hh(heat.busiest_hour[0])}–${hh(heat.busiest_hour[0] + 1)} h</b> · ${nf(heat.busiest_hour[1], 1)} kW</span>` : "";
  const quietTxt = heat?.quietest_hour ? `<span>plus calme <b>${hh(heat.quietest_hour[0])}–${hh(heat.quietest_hour[0] + 1)} h</b> · ${nf(heat.quietest_hour[1], 1)} kW</span>` : "";

  return `<div class="sv">
    <div class="tile" style="--c:var(--sol);--t:${solOn ? "12%" : "4%"};--o:${solOn ? 1 : 0.5}">
      <div class="cap2">${ic("sun", 15)}<span>Solaire</span><span class="state"><i></i>${solOn ? "Produit" : "Nuit"}</span></div>
      <div class="big">${big(prod)}<u>W</u></div>
      <div class="tline">Aujourd’hui <b>${nf(en.prod_today_kwh, 2)} kWh</b> · 7 j <b>${nf(en.prod_7d_kwh, 2)} kWh</b></div>
      <div class="tfoot">
        <div class="inv9" aria-hidden="true">${invs.map((v) => `<i><b class="g" style="height:${pctW(v.max_watts, 230)}"></b>${v.watts > 0 ? `<b style="height:${pctW(v.watts, 230)}"></b>` : ""}</i>`).join("")}</div>
        <div class="mlbl"><span>${invs.length} micro-onduleurs</span><span>${solOn ? nf(invNow) + " W" : "pic du jour " + nf(invMax) + " W"}</span></div>
      </div>
      <span class="to${solOn ? "" : " idle"}" aria-hidden="true">${ic("arrow", 12)}</span>
    </div>

    <div class="tile" style="--c:${lvl[1]};--t:${lvl[2]}">
      <div class="cap2">${ic("home", 15)}<span>Maison</span><span class="state"><i></i>${lvl[0]}</span></div>
      <div class="big">${big(cons)}<u>W</u></div>
      <div class="tline">${esc(habit.summary)}</div>
      <div class="tfoot">
        <div class="meter">
          <i style="width:${pctW(cons / 1000, meterMax)}"></i>
          ${usualKw != null ? `<s style="left:${pctW(usualKw, meterMax)}" title="Habitude à ${hh(habit.current_hour)}h"></s>` : ""}
        </div>
        <div class="mlbl">
          <span>${usualKw != null ? `habituel ${hh(habit.current_hour)}h : ${nf(usualKw, 1)} kW` : `calibration ${habit.hours_collected}/${habit.required_hours} h`}</span>
          <span>${nf(snap.hourly_cost_eur, 2)} €/h · ${snap.tariff_slot}</span>
        </div>
      </div>
    </div>

    <div class="tile" style="--c:${exp ? "var(--ok)" : "var(--grd)"};--t:${imp || exp ? "12%" : "4%"}">
      <div class="cap2">${ic("pylon", 15)}<span>Réseau</span><span class="state"><i></i>${exp ? "Export" : imp ? "Import" : "Équilibre"}</span></div>
      <div class="big">${big(Math.abs(net))}<u>W</u></div>
      <div class="tline">Tension <b>${nf(en.voltage_v, 1)} V</b> · <b>${nf(en.freq_hz, 2)} Hz</b> · PF <b>${nf(en.power_factor, 2)}</b></div>
      <div class="tfoot">
        <div class="split" aria-hidden="true"><i style="flex:${Math.max(0.5, cov).toFixed(1)};background:var(--sol)"></i><i style="flex:${Math.max(0.5, gridPct).toFixed(1)};background:var(--grd)"></i></div>
        <div class="mlbl"><span>solaire ${nf(cov, 1)} %</span><span>réseau ${nf(gridPct, 1)} %</span></div>
      </div>
      <span class="to left${imp || exp ? "" : " idle"}" aria-hidden="true">${ic(exp ? "arrow" : "arrowL", 12)}</span>
    </div>

    <div class="tile" style="--c:${lanOk ? "var(--ok)" : "var(--pk)"};--t:10%">
      <div class="cap2">${ic("wifi", 15)}<span>Freebox Pop</span><span class="state"><i></i>${lanOk ? "OK" : "À vérifier"}</span></div>
      <div class="big">${activeCount}<u>/ ${hosts.length} actifs</u></div>
      <div class="tline">${bwDown}/${bwUp} · ${esc(fbx.system?.uptime || "en ligne")}</div>
      <div class="tfoot">
        <div class="split" aria-hidden="true"><i style="flex:${Math.max(1, activeCount)};background:var(--ok)"></i><i style="flex:${Math.max(1, hosts.length - activeCount)};background:var(--ln2)"></i></div>
        <div class="mlbl"><span>↓ ${nf(fbx.connection?.rate_down_mbps, 2)} · ↑ ${nf(fbx.connection?.rate_up_mbps, 2)} Mb/s</span><span>box ${nf(fbx.system?.temp_box)} °C · CPU ${nf(fbx.system?.temp_cpu)} °C</span></div>
      </div>
    </div>

    <div class="sp s-chart">
      <div class="cap2">${ic("activity", 14)}<span>${hist?.unit === "kWh" ? "Énergie" : "Puissance"} · ${TF_LBL[S.tf]}</span>
        <span class="r">
          <span class="key" style="--c:var(--cons)"><i></i>Conso<b>${tCons}</b></span>
          <span class="key" style="--c:var(--sol)"><i></i>Solaire<b>${tSol}</b></span>
          ${habit.ready && S.tf !== "30d" ? `<span class="key" style="--c:var(--tx3)"><i class="dash"></i>Habitude</span>` : ""}
          <span>coût <b>${tCost}</b></span>
        </span>
      </div>
      <div class="chart" id="ch"></div>
    </div>

    <div class="sp s-flow">
      <div class="cap2">${ic("zap", 14)}<span>Flux en temps réel</span>
        <span class="r"><span>${snap.tariff_slot} <b>${nf(snap.tariff_eur_kwh, 4)} €/kWh</b></span></span>
      </div>
      <div class="flow-box" data-flow="simple" style="margin-top:6px"></div>
      <div class="flow-kpis">
        <div class="fk"><span>Autoconso</span><b>${nf(cov, 1)} %</b></div>
        <div class="fk"><span>Coût actuel</span><b>${nf(snap.hourly_cost_eur, 2)} €/h</b></div>
        <div class="fk"><span>Économisé (${S.tf})</span><b style="color:var(--ok)">${hist ? nf(hist.solar_saved_eur, 2) + " €" : "—"}</b></div>
        <div class="fk"><span>Alertes lissées</span><b style="color:${snap.active_anomalies.length ? "var(--pk)" : "var(--ok)"}">${snap.active_anomalies.length ? snap.active_anomalies.length + " active(s)" : "RAS"}</b></div>
      </div>
    </div>

    <div class="sp s-heat">
      <div class="cap2">${ic("layout", 14)}<span>Habitudes · 7 jours × 24 h</span>
        <span class="r">${busyTxt}${quietTxt}${heatLegend(heat?.peak_thr_kw ?? 3.8)}</span>
      </div>
      ${heatmapHTML(heat)}
    </div>
  </div>`;
}

/* ── View 2 · Consolidé (Braun Swiss Instrument) ─────────────────── */
function lanFiltered(hosts: FreeboxHost[]): FreeboxHost[] {
  const q = S.q.trim().toLowerCase();
  return hosts.filter((h) => {
    if (S.lan === "active" && !h.active) return false;
    if (S.lan === "priv" && !h.is_private_mac) return false;
    if (S.lan === "untrusted" && h.trusted) return false;
    if (q && !(hostLabel(h) + " " + h.name + " " + h.ip + " " + h.mac + " " + h.vendor + " " + h.note).toLowerCase().includes(q)) return false;
    return true;
  });
}

function lanListHTML(hosts: FreeboxHost[], nowTs: number): string {
  const rows = lanFiltered(hosts);
  if (!rows.length) return '<div class="row" style="color:var(--tx3)">Aucun appareil</div>';
  return rows.map((h) => {
    const cls = !h.trusted ? " untrusted" : h.active ? " on" : "";
    const vend = h.vendor || (h.is_private_mac ? "MAC privée" : "—");
    return `<div class="row">
      <i class="sd${cls}"></i>
      <span class="nm">${esc(hostLabel(h))}${h.note ? `<small>${esc(h.note)}</small>` : ""}</span>
      <span class="t">${esc(h.ip || "—")}</span>
      <span class="nm" style="color:var(--tx3)">${esc(vend)}</span>
      <span class="t" style="text-align:right">${h.active ? "actif" : ago(h.last_seen, nowTs)}</span>
    </div>`;
  }).join("");
}

function viewCons(snap: TelemetrySnapshot, hist: HistoryResponse | null, heat: HeatmapResponse | null): string {
  const en = snap.enphase;
  const fbx = snap.freebox;
  const prod = en.production_w ?? 0;
  const cons = en.consumption_w ?? 0;
  const net = en.net_w ?? cons - prod;
  const cov = cons > 0 ? Math.min(100, (prod / cons) * 100) : 0;
  const hosts = fbx.hosts || [];
  const counts = {
    active: hosts.filter((h) => h.active).length,
    all: hosts.length,
    priv: hosts.filter((h) => h.is_private_mac).length,
    untrusted: hosts.filter((h) => !h.trusted).length,
  };

  const cap = (ix: string, t: string, r = "") =>
    `<div class="cap"><span class="ix">${ix}</span><span>${t}</span>${r ? `<span class="r">${r}</span>` : ""}</div>`;

  const elec = [
    ["Tension", nf(en.voltage_v, 1), "V"],
    ["Courant", nf(en.current_a, 2), "A"],
    ["Fréquence", nf(en.freq_hz, 2), "Hz"],
    ["Facteur P.", nf(en.power_factor, 2), ""],
    ["Apparente", nf(en.apparent_va), "VA"],
    ["Cumul prod.", nf(en.prod_lifetime_kwh, 0), "kWh"],
  ];

  const peaksRows = (hist?.peaks ?? []).map((p) => `
    <div class="row">
      <span class="t">${p.is_top || p.is_anomaly ? '<i class="pk-dot"></i>' : ""}${esc(p.label)}</span>
      <span class="nm">${esc(p.title)}</span>
      <span class="v">${nf(p.kw, hist?.unit === "kWh" ? 1 : 2)}<u>${hist?.unit || "kW"}</u></span>
      <span class="sb">${esc(p.sub)}</span>
    </div>
  `).join("") || `<div class="row"><span class="t">—</span><span class="nm" style="color:var(--tx3)">Collecte en cours…</span><span class="v"></span></div>`;

  const talonRow = snap.talon_kw != null
    ? `<div class="row"><span class="t">03–05 h</span><span class="nm">Talon nuit mesuré</span><span class="v">${nf(snap.talon_kw, 2)}<u>kW</u></span><span class="sb">veilles · froid · box</span></div>`
    : "";

  const invs = en.inverters || [];
  const N = 16;
  const invSeg = '<div class="seg9">' + invs.map((v) => {
    const on = Math.round((v.watts / 230) * N);
    const mx = Math.max(0, Math.round((v.max_watts / 230) * N) - 1);
    const segs = Array.from({ length: N }, (_, i) => `<i class="${i < on ? "on" : ""}${i === mx ? " mx" : ""}"></i>`).join("");
    return `<div><span class="w">${v.watts}</span><div class="col">${segs}</div><span class="sn">${esc(v.sn)}</span></div>`;
  }).join("") + "</div>";
  const invTotal = invs.reduce((a, b) => a + b.watts, 0);
  const invMaxTotal = invs.reduce((a, b) => a + b.max_watts, 0);
  const invHead = invTotal > 0 ? `<b>${nf(invTotal)} W</b> · ${invs.length}` : `max auj. <b>${nf(invMaxTotal)} W</b>`;

  const lanSeg = (S.q ? `<button class="chip" data-clearq>${esc(S.q)}${ic("x", 10)}</button>` : "")
    + `<div class="seg sm" role="group">`
    + ([["active", "Actifs", counts.active], ["all", "Tous", counts.all], ["priv", "MAC priv.", counts.priv]] as const)
      .map(([k, l, n]) => `<button data-lf="${k}" aria-pressed="${S.lan === k}">${l}<span class="n" style="color:var(--tx3)">${n}</span></button>`).join("")
    + `</div>`;

  const fbxKV = `<dl class="kv">
    <dt>Fibre</dt><dd>${fbx.connection ? `${Math.round(fbx.connection.bw_down_mbps / 1000)}G / ${Math.round(fbx.connection.bw_up_mbps)}M` : "—"}</dd>
    <dt>Débit Mb/s</dt><dd>${nf(fbx.connection?.rate_down_mbps, 2)} ↓ · ${nf(fbx.connection?.rate_up_mbps, 2)} ↑</dd>
    <dt>CPU · box</dt><dd>${nf(fbx.system?.temp_cpu)} °C · ${nf(fbx.system?.temp_box)} °C</dd>
    <dt>Ventilo</dt><dd>${nf(fbx.system?.fan_rpm)} rpm</dd>
    <dt>Uptime</dt><dd>${esc(fbx.system?.uptime || "—")}</dd>
    <dt>Sensibilité</dt><dd>${esc(snap.settings.alert_sensitivity)}</dd>
  </dl>`;

  const peakRight = hist && hist.peak_val > 0 ? `pic <b>${nf(hist.peak_val, hist.unit === "kWh" ? 1 : 2)} ${hist.unit}</b> · ${esc(hist.peak_label)}` : "";

  return `<div class="g a2">
    <div class="cell c-cons">
      ${cap("01", "Consommation", `<span class="led"></span>${esc(snap.paris_time)}`)}
      <div class="rd">${big(cons)}<u>W</u></div>
      <div class="rs">réseau <b>${nf(Math.round(net))} W</b> · solaire <b>${nf(cov, 1)} %</b> · <b>${nf(snap.hourly_cost_eur, 2)} €/h</b></div>
    </div>
    <div class="cell c-sol">
      ${cap("02", "Solaire")}
      <div class="rd md">${big(prod)}<u>W</u></div>
      <div class="rs">auj. <b>${nf(en.prod_today_kwh, 2)}</b> · 7 j <b>${nf(en.prod_7d_kwh, 2)}</b> kWh</div>
    </div>
    <div class="cell c-elec">
      ${cap("03", "Télémétrie électrique", `conso vie <b>${nf(en.cons_lifetime_kwh, 0)} kWh</b>`)}
      <div class="el">${elec.map(([k, x, u]) => `<div><span class="k">${k}</span><span class="x">${x}<u>${u}</u></span></div>`).join("")}</div>
    </div>
    <div class="cell c-flow">
      ${cap("04", "Flux temps réel", `${esc(snap.tariff_slot)} · ${nf(snap.tariff_eur_kwh, 4)} €/kWh`)}
      <div class="flow-box" data-flow="cons" style="margin-top:8px"></div>
    </div>
    <div class="cell c-curve">
      ${cap("05", "Puissance · " + TF_LBL[S.tf], peakRight)}
      <div class="chart" id="ch" style="margin-top:8px"></div>
    </div>
    <div class="cell c-peaks peaks">
      ${cap("06", "Pics & habitudes", snap.habit.ready ? "profil actif" : `${snap.habit.hours_collected}/${snap.habit.required_hours}h`)}
      <div class="rows" style="margin-top:6px">${peaksRows}${talonRow}</div>
    </div>
    <div class="cell c-heat">
      ${cap("07", "Matrice 7 j × 24 h", heatLegend(heat?.peak_thr_kw ?? 3.8))}
      ${heatmapHTML(heat)}
    </div>
    <div class="cell c-inv">
      ${cap("08", "Micro-onduleurs", invHead)}
      ${invSeg}
    </div>
    <div class="cell c-lan">
      ${cap("09", "Réseau local · Freebox Pop", lanSeg)}
      <div class="lanb">${fbxKV}<div class="lan-list" data-lan="list">${lanListHTML(hosts, snap.ts)}</div></div>
    </div>
    <div class="cell c-clim">
      ${cap("10", "Sources & intégrations", "WireGuard OK")}
      <div style="margin-top:6px">
        <div class="slot">${ic("sun", 14)}<span class="nm">Enphase Envoy<small>${esc(snap.sources.enphase_ip)} · ${en.authenticated ? "connecté" : "erreur"}</small></span><span class="oklbl">${en.authenticated ? "LIVE" : "ERR"}</span></div>
        <div class="slot">${ic("wifi", 14)}<span class="nm">Freebox Pop<small>192.168.1.254 · WireGuard</small></span><span class="oklbl">${fbx.info.reachable ? "LIVE" : "ERR"}</span></div>
        <div class="slot">${ic("thermo", 14)}<span class="nm">Google Nest · Clims<small>SDM API / Cloud (bientôt)</small></span><span class="lbl">prêt</span></div>
        <div class="slot">${ic("cam", 14)}<span class="nm">Blink Caméras<small>API Cloud (à connecter)</small></span><span class="lbl">prêt</span></div>
      </div>
    </div>
  </div>`;
}

/* ── ECharts Rendering ───────────────────────────────────────────── */
function mountOrUpdateChart() {
  const el = document.getElementById("ch");
  if (!el) return;
  const hist = S.hist;
  if (!hist || !hist.points.length) {
    if (chart) { chart.dispose(); chart = null; chartDomKey = ""; }
    el.innerHTML = '<div class="off">Collecte des premiers relevés SQLite en cours…</div>';
    return;
  }

  const key = `${S.view}:${S.tf}`;
  if (chart && (chartDomKey !== key || chart.getDom() !== el)) {
    chart.dispose();
    chart = null;
  }
  if (!chart) {
    el.innerHTML = "";
    chart = echarts.init(el, undefined, { renderer: "canvas" });
    chartDomKey = key;
  }

  const c = {
    cons: cssv("--cons"),
    sol: cssv("--sol"),
    pk: cssv("--pk"),
    ln: cssv("--ln"),
    tx: cssv("--tx"),
    tx2: cssv("--tx2"),
    tx3: cssv("--tx3"),
    pn: cssv("--pn"),
    pn2: cssv("--pn2"),
    f: cssv("--f"),
    fm: cssv("--fm"),
  };

  const bar = hist.kind === "bar";
  const simple = S.view === "simple";
  const dec = hist.unit === "kWh" ? 1 : 2;
  const pts = hist.points;
  const x = pts.map((p) => p.label);
  const consData = pts.map((p) => p.cons_kw);
  const solData = pts.map((p) => p.prod_kw);
  const baseData = pts.map((p) => p.baseline_kw);
  const hasBase = !bar && baseData.some((v) => v != null);

  let peakIdx = 0;
  pts.forEach((p, i) => { if (p.cons_kw > pts[peakIdx].cons_kw) peakIdx = i; });
  const every = Math.max(1, Math.floor(pts.length / 6));

  const seriesList: echarts.SeriesOption[] = [
    {
      name: "Conso",
      type: bar ? "bar" : "line",
      data: consData,
      showSymbol: pts.length <= 2,
      step: !simple && !bar ? "end" : false,
      smooth: !bar && simple ? 0.18 : false,
      lineStyle: { width: simple ? 1.75 : 1.5, color: c.cons },
      itemStyle: { color: bar ? hexA(c.cons, 0.78) : c.cons, borderRadius: [2, 2, 0, 0] },
      areaStyle: bar ? undefined : { color: hexA(c.cons, simple ? 0.07 : 0.045) },
      barMaxWidth: simple ? 14 : 10,
      markPoint: pts.length > 3 ? {
        symbol: "circle",
        symbolSize: 7,
        silent: true,
        data: [{ name: "Pic", coord: [peakIdx, pts[peakIdx].cons_kw], value: nf(pts[peakIdx].cons_kw, dec), itemStyle: { color: c.pk, borderColor: c.pn, borderWidth: 2 } }],
        label: { show: true, position: "top", distance: 5, color: c.tx, fontSize: 10, fontFamily: c.fm },
      } : undefined,
    },
    {
      name: "Solaire",
      type: bar ? "bar" : "line",
      data: solData,
      showSymbol: false,
      smooth: !bar ? 0.2 : false,
      lineStyle: { width: 1.5, color: c.sol },
      itemStyle: { color: c.sol, borderRadius: [2, 2, 0, 0] },
      areaStyle: bar ? undefined : { color: hexA(c.sol, simple ? 0.16 : 0.1) },
      barMaxWidth: simple ? 14 : 10,
    },
  ];

  if (hasBase) {
    seriesList.push({
      name: "Habitude",
      type: "line",
      data: baseData,
      showSymbol: false,
      lineStyle: { width: 1.2, type: "dashed", color: c.tx3 },
      itemStyle: { color: c.tx3 },
    });
  }

  chart.setOption({
    animation: false,
    grid: simple ? { top: 22, right: 10, bottom: 22, left: 36 } : { top: 18, right: 8, bottom: 20, left: 32 },
    tooltip: {
      trigger: "axis",
      backgroundColor: c.pn2,
      borderColor: c.ln,
      borderWidth: 1,
      padding: [6, 8],
      textStyle: { color: c.tx, fontSize: 11, fontFamily: c.f },
      axisPointer: { type: bar ? "shadow" : "line", lineStyle: { color: c.tx3, width: 1 } },
      formatter: (ps: unknown) => {
        const arr = ps as { axisValue: string; value: number | null; seriesName: string; color: string }[];
        if (!arr?.length) return "";
        return `<div style="color:${c.tx3};margin-bottom:3px">${esc(arr[0].axisValue)}</div>`
          + arr.map((p) => `<div style="display:flex;align-items:center;gap:8px"><i style="display:inline-block;width:10px;height:2px;background:${p.color}"></i><b style="font-variant-numeric:tabular-nums">${p.value == null ? "—" : nf(p.value, dec) + " " + hist.unit}</b><span style="color:${c.tx3}">${esc(p.seriesName)}</span></div>`).join("");
      },
    },
    xAxis: {
      type: "category",
      data: x,
      boundaryGap: bar,
      axisLine: { lineStyle: { color: c.ln } },
      axisTick: { show: false },
      axisLabel: { color: c.tx3, fontSize: 10, fontFamily: c.fm, interval: (i: number) => i % every === 0, hideOverlap: true },
    },
    yAxis: {
      type: "value",
      splitNumber: 4,
      max: bar ? undefined : (v: { max: number }) => Math.max(1, Math.ceil(v.max * 1.15)),
      axisLine: { show: false },
      splitLine: { lineStyle: { color: c.ln } },
      name: simple ? hist.unit : "",
      nameTextStyle: { color: c.tx3, fontSize: 10, fontFamily: c.fm, align: "right" },
      axisLabel: { color: c.tx3, fontSize: 10, fontFamily: c.fm, formatter: (v: number) => nf(v, v % 1 ? 1 : 0) },
    },
    series: seriesList,
  }, true);
}

function mountFlows() {
  if (!S.snap) return;
  document.querySelectorAll<HTMLElement>(".view.on [data-flow]").forEach((el) => {
    const w = Math.round(el.clientWidth);
    const h = Math.round(el.clientHeight);
    if (w > 20 && h > 20) el.innerHTML = flowSVG(w, h, S.snap!);
  });
}

function syncTopbar() {
  document.querySelectorAll<HTMLButtonElement>("#views [data-view]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.view === S.view)));
  document.querySelectorAll<HTMLButtonElement>("#tf [data-tf]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.tf === S.tf)));
  const st = document.getElementById("st-pill")!;
  const txt = document.getElementById("st-txt")!;
  st.className = "st " + (S.sseState === "live" ? "live" : S.sseState === "reconnecting" ? "warn" : "");
  if (S.snap) {
    const stale = S.snap.enphase.stale || S.snap.freebox.stale;
    if (stale) st.className = "st warn";
    txt.textContent = S.sseState === "live" ? `En direct · ${S.snap.paris_time}` : `Reconnexion · ${S.snap.paris_time}`;
  } else {
    txt.textContent = "Connexion…";
  }
}

function render() {
  document.body.dataset.view = S.view;
  syncTopbar();
  if (!S.snap) return;
  renderAlertBar();

  document.querySelectorAll<HTMLElement>(".view").forEach((v) => {
    const on = v.id === "v-" + S.view;
    v.classList.toggle("on", on);
    if (!on) v.innerHTML = "";
  });

  const target = document.getElementById("v-" + S.view)!;
  target.innerHTML = S.view === "simple" ? viewSimple(S.snap, S.hist, S.heat) : viewCons(S.snap, S.hist, S.heat);
  mountFlows();
  mountOrUpdateChart();
  history.replaceState(null, "", "#" + (S.view === "simple" ? "simple" : "consolide"));
}

/* ── Settings Drawer ─────────────────────────────────────────────── */
const drawerBg = document.getElementById("drawer-bg")!;
const drawerBody = document.getElementById("dr-body")!;
const drawerUser = document.getElementById("dr-user")!;

function openDrawer() {
  drawerBg.classList.add("open");
  drawerBg.setAttribute("aria-hidden", "false");
  renderDrawer();
}
function closeDrawer() {
  drawerBg.classList.remove("open");
  drawerBg.setAttribute("aria-hidden", "true");
}

function renderDrawer() {
  if (!S.snap) return;
  const st = S.snap.settings;
  const hosts = S.snap.freebox.hosts || [];
  drawerUser.textContent = S.userEmail ? `· ${S.userEmail}` : "";

  drawerBody.innerHTML = `
    <div class="dr-sec">
      <h3>01 · Tarif électricité &amp; coûts</h3>
      <div class="fgrid">
        <div class="fld">
          <label>Option tarifaire</label>
          <select id="set-tmode">
            <option value="hphc" ${st.tariff_mode === "hphc" ? "selected" : ""}>Heures Pleines / Creuses</option>
            <option value="base" ${st.tariff_mode === "base" ? "selected" : ""}>Tarif Base</option>
          </select>
        </div>
        <div class="fld">
          <label>Prix HP / Base (€/kWh)</label>
          <input id="set-php" type="number" step="0.0001" value="${st.price_hp_eur}" />
        </div>
        <div class="fld">
          <label>Prix Heures Creuses (€/kWh)</label>
          <input id="set-phc" type="number" step="0.0001" value="${st.price_hc_eur}" />
        </div>
        <div class="fld">
          <label>Plage HC (début → fin h)</label>
          <div style="display:flex;gap:6px">
            <input id="set-hcs" type="number" min="0" max="23" value="${st.hc_start_hour}" style="width:50%" />
            <input id="set-hce" type="number" min="0" max="23" value="${st.hc_end_hour}" style="width:50%" />
          </div>
        </div>
      </div>
    </div>

    <div class="dr-sec">
      <h3>02 · Alertes lissées (anti-spam sur habitudes)</h3>
      <div class="fgrid">
        <div class="fld">
          <label>Sensibilité habitudes</label>
          <select id="set-sens">
            <option value="calm" ${st.alert_sensitivity === "calm" ? "selected" : ""}>Calme (+2 kW · 3σ · 20 min)</option>
            <option value="balanced" ${st.alert_sensitivity === "balanced" ? "selected" : ""}>Équilibré (+1,2 kW · 2.5σ · 15 min)</option>
            <option value="sensitive" ${st.alert_sensitivity === "sensitive" ? "selected" : ""}>Sensible (+0,8 kW · 2σ · 10 min)</option>
          </select>
        </div>
        <div class="fld">
          <label>Heures avant activation profil</label>
          <input id="set-minh" type="number" min="6" max="168" value="${st.min_baseline_hours}" />
        </div>
        <div class="fld">
          <label>Alerte CPU Freebox (°C)</label>
          <input id="set-cpu" type="number" min="55" max="95" value="${st.alert_freebox_cpu_c}" />
        </div>
        <div class="fld">
          <label>Alerte upload soutenu (Mb/s)</label>
          <input id="set-up" type="number" min="5" max="900" value="${st.alert_upload_mbps}" />
        </div>
      </div>
      <label class="chk"><input id="set-mac" type="checkbox" ${st.alert_new_mac ? "checked" : ""} /> Alerter si un nouvel appareil inconnu se connecte au Wi-Fi</label>
      <div class="dr-note">Les alertes énergie utilisent une moyenne lissée 10 min comparée à l'historique réel de cette heure-là — aucune fausse alerte pendant les ${st.min_baseline_hours} premières heures d'apprentissage (${S.snap.habit.hours_collected}/${st.min_baseline_hours} h).</div>
      <div style="margin-top:10px;display:flex;align-items:center;gap:8px">
        <button class="btn pri" id="save-settings">Enregistrer</button>
        <button class="btn" id="ack-all-btn">Tout acquitter</button>
        <span class="dr-msg" id="save-msg"></span>
      </div>
    </div>

    <div class="dr-sec">
      <h3>03 · Appareils LAN (${hosts.length}) — renommer &amp; confiance</h3>
      <div class="dr-note" style="margin-top:0;margin-bottom:8px">Donne un nom lisible aux appareils (ex. « TV Salon ») et gère ceux de confiance.</div>
      <div>
        ${hosts.map((h) => `
          <div class="dev-edit" data-mac="${esc(h.mac)}">
            <div>
              <input type="text" value="${esc(h.custom_name || "")}" placeholder="${esc(h.name)}" />
              <div class="dev-meta">${esc(h.ip || "—")} · ${esc(h.mac)} · ${esc(h.vendor || "MAC privée")}</div>
            </div>
            <label class="chk" style="margin:0"><input type="checkbox" ${h.trusted ? "checked" : ""} /> Fiable</label>
            <button class="btn sm" data-save-dev="${esc(h.mac)}">OK</button>
          </div>
        `).join("")}
      </div>
    </div>

    <div class="dr-sec">
      <h3>04 · Sources &amp; Token Enphase</h3>
      <div class="fgrid">
        <div class="fld">
          <label>IP Enphase Envoy</label>
          <input id="enp-ip" type="text" value="${esc(S.snap.sources.enphase_ip)}" />
        </div>
        <div class="fld">
          <label>Statut Freebox Pop</label>
          <input type="text" value="${S.snap.freebox.info.reachable ? "Connectée (WireGuard)" : "Hors ligne"}" disabled />
        </div>
      </div>
      <div class="fld" style="margin-top:8px">
        <label>Renouveler Token JWT Enphase (laisser vide pour conserver l'actuel)</label>
        <input id="enp-tok" type="password" placeholder="Coller le token depuis entrez.enphaseenergy.com…" />
      </div>
      <div style="margin-top:8px;display:flex;align-items:center;gap:8px">
        <button class="btn" id="save-enphase">Mettre à jour Enphase</button>
        <a href="https://entrez.enphaseenergy.com/" target="_blank" rel="noopener" style="color:var(--tx3);font-size:11px;text-decoration:underline">entrez.enphaseenergy.com ↗</a>
        <span class="dr-msg" id="enp-msg"></span>
      </div>
    </div>
  `;

  document.getElementById("save-settings")!.addEventListener("click", async () => {
    const payload: AppSettings = {
      ...S.snap!.settings,
      tariff_mode: (document.getElementById("set-tmode") as HTMLSelectElement).value,
      price_hp_eur: parseFloat((document.getElementById("set-php") as HTMLInputElement).value) || 0.2146,
      price_hc_eur: parseFloat((document.getElementById("set-phc") as HTMLInputElement).value) || 0.1696,
      hc_start_hour: parseInt((document.getElementById("set-hcs") as HTMLInputElement).value, 10) || 22,
      hc_end_hour: parseInt((document.getElementById("set-hce") as HTMLInputElement).value, 10) || 6,
      alert_sensitivity: (document.getElementById("set-sens") as HTMLSelectElement).value,
      min_baseline_hours: parseInt((document.getElementById("set-minh") as HTMLInputElement).value, 10) || 24,
      alert_freebox_cpu_c: parseFloat((document.getElementById("set-cpu") as HTMLInputElement).value) || 78,
      alert_upload_mbps: parseFloat((document.getElementById("set-up") as HTMLInputElement).value) || 80,
      alert_new_mac: (document.getElementById("set-mac") as HTMLInputElement).checked,
    };
    const r = await fetch("/api/settings", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
    if (r.ok) {
      document.getElementById("save-msg")!.textContent = "Enregistré";
      await refreshHistoryAndHeat();
    }
  });

  document.getElementById("ack-all-btn")!.addEventListener("click", async () => {
    await fetch("/api/anomalies/ack-all", { method: "POST" });
    if (S.snap) S.snap.active_anomalies = [];
    renderAlertBar();
    document.getElementById("save-msg")!.textContent = "Alertes acquittées";
  });

  document.getElementById("save-enphase")!.addEventListener("click", async () => {
    const token = (document.getElementById("enp-tok") as HTMLInputElement).value.trim();
    const envoy_ip = (document.getElementById("enp-ip") as HTMLInputElement).value.trim();
    const r = await fetch("/api/config/enphase", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token, envoy_ip }) });
    if (r.ok) {
      (document.getElementById("enp-tok") as HTMLInputElement).value = "";
      document.getElementById("enp-msg")!.textContent = "Mis à jour";
    }
  });

  drawerBody.querySelectorAll<HTMLButtonElement>("[data-save-dev]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const mac = btn.dataset.saveDev!;
      const row = btn.closest(".dev-edit")!;
      const custom_name = (row.querySelector('input[type="text"]') as HTMLInputElement).value;
      const trusted = (row.querySelector('input[type="checkbox"]') as HTMLInputElement).checked;
      const r = await fetch(`/api/devices/${encodeURIComponent(mac)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ custom_name, trusted }),
      });
      if (r.ok) {
        btn.textContent = "✓";
        setTimeout(() => { btn.textContent = "OK"; }, 1200);
      }
    });
  });
}

/* ── Data Loading & Real-time SSE ────────────────────────────────── */
async function refreshHistoryAndHeat() {
  const [rh, rm] = await Promise.all([
    fetch(`/api/history?range=${S.tf}`).then((r) => r.json()).catch(() => null),
    fetch("/api/heatmap").then((r) => r.json()).catch(() => null),
  ]);
  if (rh) S.hist = rh;
  if (rm) S.heat = rm;
  render();
}

function connectSSE() {
  const es = new EventSource("/api/stream");
  es.addEventListener("telemetry", (ev) => {
    try {
      const snap = JSON.parse((ev as MessageEvent).data) as TelemetrySnapshot;
      const first = !S.snap;
      S.snap = snap;
      S.sseState = "live";
      // Append live point into 1h/24h history smoothly
      if (S.hist && (S.tf === "1h" || S.tf === "24h") && snap.enphase.consumption_w != null) {
        const ckw = Math.round((snap.enphase.consumption_w / 1000) * 100) / 100;
        const pkw = Math.round(((snap.enphase.production_w ?? 0) / 1000) * 100) / 100;
        const nkw = Math.round(((snap.enphase.net_w ?? 0) / 1000) * 100) / 100;
        const pts = S.hist.points;
        const last = pts[pts.length - 1];
        if (!last || snap.ts - last.ts >= (S.tf === "1h" ? 8 : 280)) {
          pts.push({
            ts: snap.ts,
            label: snap.paris_time,
            cons_kw: ckw,
            cons_max_kw: ckw,
            prod_kw: pkw,
            net_kw: nkw,
            baseline_kw: snap.habit.ready && snap.habit.usual_w != null ? snap.habit.usual_w / 1000 : null,
            baseline_hi_kw: snap.habit.ready && snap.habit.upper_bound_w != null ? snap.habit.upper_bound_w / 1000 : null,
          });
          if (pts.length > 420) pts.shift();
        } else {
          last.cons_kw = ckw;
          last.prod_kw = pkw;
          last.net_kw = nkw;
        }
      }
      render();
      if (first) refreshHistoryAndHeat();
    } catch { /* ignore malformed frame */ }
  });
  es.onerror = () => {
    S.sseState = "reconnecting";
    syncTopbar();
  };
}

/* ── Command Palette (⌘K) ────────────────────────────────────────── */
const ck = document.getElementById("ck")!;
const ckQ = document.getElementById("ck-q") as HTMLInputElement;
const ckList = document.getElementById("ck-list")!;
let ckItems: { g: string; l: string; h: string; ic: string; kw?: string; run: () => void }[] = [];
let ckSel = 0;

function allCmds(): { g: string; l: string; h: string; ic: string; kw?: string; run: () => void }[] {
  const hosts = S.snap?.freebox.hosts ?? [];
  return [
    { g: "Vue", l: "Simple · tuiles, courbe & flux temps réel", h: "1", ic: "layout", run: () => { S.view = "simple"; render(); } },
    { g: "Vue", l: "Consolidé · instrument complet", h: "2", ic: "layout", run: () => { S.view = "cons"; render(); } },
    { g: "Vue", l: "Paramètres · tarifs, alertes, appareils, Enphase", h: "3", ic: "sliders", run: () => openDrawer() },
    ...([["1h", "Dernière heure", "1H"], ["24h", "24 heures", "24H"], ["7d", "7 jours", "7J"], ["30d", "30 jours", "30J"]] as const)
      .map(([k, l, h]) => ({ g: "Période", l, h, ic: "clock", run: () => { S.tf = k; refreshHistoryAndHeat(); } })),
    ...hosts.map((h) => ({
      g: "Réseau local",
      l: `${hostLabel(h)} · ${h.ip || "—"}`,
      h: h.active ? "actif" : "veille",
      ic: "wifi",
      kw: `${h.name} ${h.mac} ${h.vendor} ${h.note}`,
      run: () => { S.view = "cons"; S.lan = "all"; S.q = h.ip || h.mac; render(); },
    })),
  ];
}

function renderCk() {
  const q = ckQ.value.trim().toLowerCase();
  ckItems = allCmds().filter((c) => !q || (c.l + " " + (c.kw || "") + " " + c.g).toLowerCase().includes(q));
  ckSel = Math.max(0, Math.min(ckSel, ckItems.length - 1));
  let g = "";
  let html = "";
  ckItems.forEach((c, i) => {
    if (c.g !== g) { g = c.g; html += `<div class="ck-grp">${g}</div>`; }
    html += `<button class="ck-it" role="option" data-i="${i}" aria-selected="${i === ckSel}">${ic(c.ic, 14)}<span>${esc(c.l)}</span><span class="h">${esc(c.h)}</span></button>`;
  });
  ckList.innerHTML = html || '<div class="ck-empty">Aucun résultat</div>';
}
function openCk() { ck.classList.add("open"); ck.setAttribute("aria-hidden", "false"); ckQ.value = ""; ckSel = 0; renderCk(); ckQ.focus(); }
function closeCk() { ck.classList.remove("open"); ck.setAttribute("aria-hidden", "true"); }

/* ── Tooltip & Event Wiring ──────────────────────────────────────── */
document.querySelectorAll<HTMLElement>("[data-ic]").forEach((el) => {
  el.outerHTML = ic(el.dataset.ic!, Number(el.dataset.s) || 15);
});
document.querySelectorAll<HTMLButtonElement>("#views [data-view]").forEach((b) =>
  b.addEventListener("click", () => { S.view = b.dataset.view as "simple" | "cons"; render(); }),
);
document.querySelectorAll<HTMLButtonElement>("#tf [data-tf]").forEach((b) =>
  b.addEventListener("click", () => { S.tf = b.dataset.tf as "1h" | "24h" | "7d" | "30d"; refreshHistoryAndHeat(); }),
);
document.getElementById("settings-btn")!.addEventListener("click", openDrawer);
document.getElementById("dr-close")!.addEventListener("click", closeDrawer);
drawerBg.addEventListener("mousedown", (e) => { if (e.target === drawerBg) closeDrawer(); });
document.getElementById("cmdk-btn")!.addEventListener("click", openCk);
ck.addEventListener("mousedown", (e) => { if (e.target === ck) closeCk(); });
ckQ.addEventListener("input", () => { ckSel = 0; renderCk(); });
ckList.addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>(".ck-it");
  if (b) { const it = ckItems[Number(b.dataset.i)]; closeCk(); it?.run(); }
});

const mainEl = document.querySelector("main")!;
mainEl.addEventListener("click", async (e) => {
  const t = e.target as HTMLElement;
  const lf = t.closest<HTMLElement>("[data-lf]");
  if (lf) { S.lan = lf.dataset.lf as typeof S.lan; render(); return; }
  if (t.closest("[data-clearq]")) { S.q = ""; render(); return; }
  const ack = t.closest<HTMLElement>("[data-ack-id]");
  if (ack) {
    const id = Number(ack.dataset.ackId);
    await fetch(`/api/anomalies/${id}/ack`, { method: "POST" });
    if (S.snap) S.snap.active_anomalies = S.snap.active_anomalies.filter((a) => a.id !== id);
    renderAlertBar();
    return;
  }
  const trust = t.closest<HTMLElement>("[data-trust-mac]");
  if (trust) {
    const mac = trust.dataset.trustMac!;
    await fetch(`/api/devices/${encodeURIComponent(mac)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ trusted: true }) });
    if (S.snap) S.snap.active_anomalies = S.snap.active_anomalies.filter((a) => !a.detail.includes(mac));
    renderAlertBar();
  }
});

// Heatmap hover tooltip
const tip = document.getElementById("tip")!;
mainEl.addEventListener("mouseover", (e) => {
  const cell = (e.target as HTMLElement).closest<HTMLElement>(".hm .c[data-k]");
  if (!cell || !S.heat) { tip.style.opacity = "0"; return; }
  const k = Number(cell.dataset.k);
  const h = Number(cell.dataset.h);
  const day = S.heat.days[k];
  const v = day?.hours[h];
  if (!v || v.cons_kw == null) { tip.style.opacity = "0"; return; }
  tip.innerHTML = `<div class="k">${esc(day.label)} · ${hh(h)}–${hh(h + 1)} h</div><b>${nf(v.cons_kw, 2)} kW</b> <span class="k">moyenne · solaire ${nf(v.prod_kw, 2)} kW</span>`;
  tip.style.opacity = "1";
  const r = cell.getBoundingClientRect();
  tip.style.left = Math.min(innerWidth - tip.offsetWidth - 8, Math.max(8, r.left + r.width / 2 - tip.offsetWidth / 2)) + "px";
  tip.style.top = (r.top - tip.offsetHeight - 8 >= 48 ? r.top - tip.offsetHeight - 8 : r.bottom + 8) + "px";
});
mainEl.addEventListener("mouseleave", () => { tip.style.opacity = "0"; });

// Keyboard shortcuts
addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); ck.classList.contains("open") ? closeCk() : openCk(); return; }
  if (ck.classList.contains("open")) {
    if (e.key === "Escape") { e.preventDefault(); closeCk(); }
    else if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); ckSel = (ckSel + (e.key === "ArrowDown" ? 1 : -1) + ckItems.length) % Math.max(1, ckItems.length); renderCk(); }
    else if (e.key === "Enter") { e.preventDefault(); const it = ckItems[ckSel]; closeCk(); it?.run(); }
    return;
  }
  if (drawerBg.classList.contains("open")) {
    if (e.key === "Escape") closeDrawer();
    return;
  }
  if (/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName || "")) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === "1") { S.view = "simple"; render(); }
  else if (e.key === "2") { S.view = "cons"; render(); }
  else if (e.key === "3") { openDrawer(); }
});

let raf = 0;
new ResizeObserver(() => {
  cancelAnimationFrame(raf);
  raf = requestAnimationFrame(() => { chart?.resize(); mountFlows(); });
}).observe(mainEl);

// Boot
if (["consolide", "2"].includes(location.hash.slice(1))) S.view = "cons";
fetch("/api/overview").then((r) => r.json()).then((d) => {
  S.userEmail = d.user_email ?? null;
  S.snap = d;
  render();
  refreshHistoryAndHeat();
}).catch(() => {});
connectSSE();
setInterval(refreshHistoryAndHeat, 60_000);
