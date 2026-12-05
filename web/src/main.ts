import "./style.css";
import * as echarts from "echarts";

/* ── Types matching Rust backend ─────────────────────────────────── */
interface Inverter { sn: string; full_sn: string; watts: number; max_watts: number; }
interface EnphaseData {
  info: { ip: string; reachable: boolean; serial: string; software: string | null };
  authenticated: boolean; stale: boolean;
  production_w: number | null; consumption_w: number | null; net_w: number | null;
  apparent_va: number | null; power_factor: number | null;
  voltage_v: number | null; current_a: number | null; freq_hz: number | null;
  self_consumption_pct: number | null;
  prod_today_kwh: number | null; prod_7d_kwh: number | null;
  prod_lifetime_kwh: number | null; cons_lifetime_kwh: number | null;
  inverters: Inverter[]; error: string | null;
}
interface FreeboxHost {
  name: string; custom_name: string | null; ip: string; mac: string; vendor: string;
  host_type: string; active: boolean; reachable: boolean; last_seen: number; first_activity: number;
  trusted: boolean; is_private_mac: boolean; note: string;
  link_type: string; signal_dbm: number | null; rx_bytes: number | null; tx_bytes: number | null; conn_duration: number | null;
}
interface WifiStation {
  mac: string; hostname: string; band: string; signal_dbm: number; conn_duration: number;
  rx_bytes: number; tx_bytes: number; rx_rate: number; tx_rate: number;
}
interface SwitchPort { id: number; name: string; link: string; speed: string; mode: string; devices: string[]; }
interface SecurityAudit {
  score: number; dmz_enabled: boolean; dmz_ip: string; port_forwards_count: number;
  untrusted_active: number; weak_signal_unknown: number; private_mac_active: number;
  double_nat_detected: boolean;
  checks: { label: string; status: "ok" | "warn" | "alert"; detail: string }[];
}
interface ConnectionLog { date: number; state: string; link: string; bw_down_mbps: number; bw_up_mbps: number; }
interface FreeboxData {
  info: { reachable: boolean; box_model_name: string | null; api_version: string | null };
  paired: boolean; stale: boolean;
  hosts: FreeboxHost[];
  wifi_stations: WifiStation[];
  switch_ports: SwitchPort[];
  connection: {
    state: string | null; ipv4: string | null;
    rate_down_mbps: number; rate_up_mbps: number;
    bw_down_mbps: number; bw_up_mbps: number;
    bytes_down_gb: number; bytes_up_gb: number;
  } | null;
  system: { firmware: string | null; uptime: string | null; temp_cpu: number | null; temp_box: number | null; fan_rpm: number | null } | null;
  security: SecurityAudit;
  connection_logs: ConnectionLog[];
  error: string | null;
}
interface HabitStatus {
  ready: boolean; hours_collected: number; required_hours: number; current_hour: number;
  usual_w: number | null; upper_bound_w: number | null; smoothed_w: number | null; delta_w: number | null;
  state: "calibrating" | "normal" | "elevated" | "unusual"; summary: string;
}
interface AnomalyRecord { id: number; ts: number; kind: string; severity: string; title: string; detail: string; value: number | null; baseline: number | null; ack: boolean; }
interface LanEvent { id: number; ts: number; mac: string; name: string; ip: string; event: string; detail: string; }
interface AppSettings {
  tariff_mode: string; price_hp_eur: number; price_hc_eur: number; hc_start_hour: number; hc_end_hour: number;
  alert_sensitivity: string; alert_new_mac: boolean; alert_freebox_cpu_c: number; alert_upload_mbps: number;
  alert_voltage_min: number; alert_voltage_max: number; min_baseline_hours: number;
}
interface TelemetrySnapshot {
  ts: number; paris_time: string; tariff_slot: string; tariff_eur_kwh: number; hourly_cost_eur: number;
  enphase: EnphaseData; freebox: FreeboxData; habit: HabitStatus;
  active_anomalies: AnomalyRecord[]; lan_events: LanEvent[]; talon_kw: number | null;
  settings: AppSettings;
  sources: { enphase_configured: boolean; enphase_ip: string; freebox_paired: boolean; freebox_host: string };
  user_email?: string | null;
}
interface HistoryPoint { ts: number; label: string; cons_kw: number; cons_max_kw: number; prod_kw: number; net_kw: number; baseline_kw: number | null; baseline_hi_kw: number | null; }
interface HistoryResponse {
  range: string; unit: string; kind: string; points: HistoryPoint[];
  total_cons_kwh: number; total_prod_kwh: number; total_cost_eur: number; solar_saved_eur: number;
  peak_val: number; peak_label: string; talon_kw: number | null;
  peaks: { ts: number; label: string; title: string; sub: string; kw: number; is_top: boolean; is_anomaly: boolean }[];
}
interface HeatmapResponse {
  days: { date: string; label: string; is_today: boolean; cons_kwh: number; prod_kwh: number; hours: { cons_kw: number | null; prod_kw: number | null; is_future: boolean; is_now: boolean }[] }[];
  peak_thr_kw: number; busiest_hour: [number, number] | null; quietest_hour: [number, number] | null;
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
  bell: '<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/>',
  layout: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M9 21V9"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  wifi: '<path d="M5 12.55a11 11 0 0 1 14 0M1.42 9a16 16 0 0 1 21.16 0M8.53 16.11a6 6 0 0 1 6.95 0M12 20h.01"/>',
  shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
  arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  arrowL: '<path d="M19 12H5M11 6l-6 6 6 6"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  pylon: '<path d="M12 2v20M3 6h18M5 6l7 6 7-6M4 22l8-16 8 16"/>',
  activity: '<path d="M22 12h-4l-3 8L9 4l-3 8H2"/>',
  zap: '<path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/>',
  plug: '<path d="M9 2v6M15 2v6M6 8h12v4a6 6 0 0 1-12 0zM12 18v4"/>',
  server: '<rect x="2" y="3" width="20" height="7" rx="2"/><rect x="2" y="14" width="20" height="7" rx="2"/><path d="M6 6.5h.01M6 17.5h.01"/>',
};
const ic = (n: string, s = 15) =>
  `<svg class="ic" width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[n] || ""}</svg>`;

/* ── Formatters ──────────────────────────────────────────────────── */
const nf = (v: number | null | undefined, d = 0): string =>
  v == null || Number.isNaN(v) ? "—" : Number(v).toLocaleString("fr-FR", { minimumFractionDigits: d, maximumFractionDigits: d }).replace(/\u202f/g, "\u00a0");
const big = (v: number | null | undefined): string =>
  v == null ? "—" : nf(Math.round(v)).split("\u00a0").join('<span class="gap"></span>');
const esc = (s: string) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] || c));
const ago = (ts: number, now: number) => {
  if (!ts) return "—";
  const s = Math.max(0, now - ts);
  return s < 120 ? "à l’inst." : s < 3600 ? Math.round(s / 60) + " min" : s < 86400 ? Math.round(s / 3600) + " h" : Math.round(s / 86400) + " j";
};
const fmtBytes = (b: number | null | undefined) => {
  if (b == null) return "—";
  if (b >= 1e9) return nf(b / 1e9, 1) + " Go";
  if (b >= 1e6) return nf(b / 1e6, 0) + " Mo";
  if (b >= 1e3) return nf(b / 1e3, 0) + " ko";
  return b + " o";
};
const fmtTime = (ts: number) => new Date(ts * 1000).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const fmtDate = (ts: number) => new Date(ts * 1000).toLocaleString("fr-FR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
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
type Section = "energy" | "network" | "cameras" | "domotique" | "settings";
const S = {
  section: "energy" as Section,
  energyMode: "simple" as "simple" | "cons",
  tf: "24h" as "1h" | "24h" | "7d" | "30d",
  lanFilter: "active" as "active" | "all" | "wifi" | "eth" | "priv" | "untrusted",
  lanSearch: "",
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

/* ── Sidebar Bold Colored Tiles ──────────────────────────────────── */
function renderSidebar() {
  const snap = S.snap;
  const cons = snap?.enphase.consumption_w;
  const prod = snap?.enphase.production_w;
  const hosts = snap?.freebox.hosts ?? [];
  const active = hosts.filter((h) => h.active).length;
  const secScore = snap?.freebox.security?.score ?? 100;
  const intrus = snap?.freebox.security?.untrusted_active ?? 0;

  const tiles: { id: Section; kbd: string; icon: string; title: string; color: string; val: string; sub: string }[] = [
    {
      id: "energy",
      kbd: "1",
      icon: "zap",
      title: "Énergie",
      color: snap?.habit.state === "unusual" ? "var(--pk)" : "var(--sol)",
      val: cons != null ? `${nf(Math.round(cons))} W` : "—",
      sub: prod != null && prod >= 20 ? `sol. ${nf(Math.round(prod))} W` : `${nf(snap?.enphase.prod_today_kwh, 2)} kWh`,
    },
    {
      id: "network",
      kbd: "2",
      icon: "shield",
      title: "Réseau & Sécu",
      color: intrus > 0 ? "var(--pk)" : "var(--ok)",
      val: hosts.length ? `${active} / ${hosts.length}` : "—",
      sub: intrus > 0 ? `${intrus} intrus` : `score ${secScore}`,
    },
    {
      id: "cameras",
      kbd: "3",
      icon: "cam",
      title: "Caméras",
      color: "var(--grd)",
      val: "Blink · Sonnette",
      sub: "prêt",
    },
    {
      id: "domotique",
      kbd: "4",
      icon: "thermo",
      title: "Domotique",
      color: "var(--sand)",
      val: "Nest · Clims",
      sub: "prêt",
    },
  ];

  const nav = document.getElementById("sb-nav")!;
  nav.innerHTML = tiles.map((t) => `
    <button class="nav-tile" data-nav="${t.id}" style="--tc:${t.color}" ${S.section === t.id ? 'aria-current="page"' : ""}>
      <div class="nt-top">
        <span class="nt-title">${ic(t.icon, 16)}<span>${t.title}</span></span>
        <span class="nt-kbd">${t.kbd}</span>
      </div>
      <div class="nt-val">
        <span>${t.val}</span>
        <small>${t.sub}</small>
      </div>
    </button>
  `).join("");

  document.getElementById("sb-settings")!.setAttribute("aria-pressed", String(S.section === "settings"));
  const meta = document.getElementById("sb-meta")!;
  meta.textContent = S.userEmail ? S.userEmail : "WireGuard · Enphase + Freebox";

  const st = document.getElementById("st-pill")!;
  const txt = document.getElementById("st-txt")!;
  st.className = "sb-live " + (S.sseState === "live" ? "live" : S.sseState === "reconnecting" ? "warn" : "");
  if (snap) {
    if (snap.enphase.stale || snap.freebox.stale) st.className = "sb-live warn";
    txt.textContent = S.sseState === "live" ? `En direct · ${snap.paris_time}` : `Reconnexion · ${snap.paris_time}`;
  } else {
    txt.textContent = "Connexion…";
  }
}

/* ── Contextual Topbar ───────────────────────────────────────────── */
function renderTopbar() {
  const tb = document.getElementById("topbar")!;
  if (S.section === "energy") {
    tb.innerHTML = `
      <div class="tb-title">${ic("zap", 15)}<span>Énergie &amp; Habitudes</span><small>Enphase Envoy · 9 micro-onduleurs</small></div>
      <div class="tb-r">
        <div class="seg" role="group" aria-label="Mode énergie">
          <button data-emode="simple" aria-pressed="${S.energyMode === "simple"}">Simple</button>
          <button data-emode="cons" aria-pressed="${S.energyMode === "cons"}">Consolidé</button>
        </div>
        <div class="seg" role="group" aria-label="Période">
          ${(["1h", "24h", "7d", "30d"] as const).map((k) => `<button data-tf="${k}" aria-pressed="${S.tf === k}">${k.toUpperCase().replace("D", "J")}</button>`).join("")}
        </div>
      </div>`;
  } else if (S.section === "network") {
    const hosts = S.snap?.freebox.hosts ?? [];
    const active = hosts.filter((h) => h.active).length;
    const wifi = hosts.filter((h) => h.link_type.startsWith("Wi-Fi")).length;
    const eth = hosts.filter((h) => h.link_type.startsWith("Ethernet")).length;
    const priv = hosts.filter((h) => h.is_private_mac).length;
    const susp = hosts.filter((h) => !h.trusted).length;
    tb.innerHTML = `
      <div class="tb-title">${ic("shield", 15)}<span>Réseau &amp; Détection d’intrus</span><small>Freebox Pop · Wi-Fi + Switch + Pare-feu</small></div>
      <div class="tb-r">
        <div class="seg sm" role="group">
          ${([
            ["active", `Actifs ${active}`],
            ["all", `Tous ${hosts.length}`],
            ["wifi", `Wi-Fi ${wifi}`],
            ["eth", `Ethernet ${eth}`],
            ["priv", `MAC priv. ${priv}`],
            ...(susp > 0 ? [["untrusted", `Suspects ${susp}`]] : []),
          ] as [typeof S.lanFilter, string][])
            .map(([k, lbl]) => `<button data-lf="${k}" aria-pressed="${S.lanFilter === k}">${lbl}</button>`)
            .join("")}
        </div>
      </div>`;
  } else if (S.section === "cameras") {
    tb.innerHTML = `<div class="tb-title">${ic("cam", 15)}<span>Caméras &amp; Sonnette</span><small>Module prêt pour Blink &amp; flux locaux</small></div>`;
  } else if (S.section === "domotique") {
    tb.innerHTML = `<div class="tb-title">${ic("thermo", 15)}<span>Domotique &amp; Climat</span><small>Prêt pour Google Nest, Clims Wi-Fi, Capteurs &amp; Prises</small></div>`;
  } else {
    tb.innerHTML = `<div class="tb-title">${ic("sliders", 15)}<span>Paramètres</span><small>Tarifs HP/HC, alertes lissées, appareils LAN &amp; sources</small></div>`;
  }
}

/* ── Alerts Strip ────────────────────────────────────────────────── */
function renderAlertBar() {
  const el = document.getElementById("alert-bar")!;
  const list = S.snap?.active_anomalies ?? [];
  if (!list.length) { el.innerHTML = ""; return; }
  el.innerHTML = list.slice(0, 3).map((a) => {
    const macMatch = a.kind === "new_mac" ? a.detail.match(/([0-9A-F]{2}(?::[0-9A-F]{2}){5})/i) : null;
    const trustBtn = macMatch ? `<button class="abtn ok" data-trust-mac="${macMatch[1]}">Faire confiance</button>` : "";
    return `<div class="alert-strip"><i class="adot"></i><b>${esc(a.title)}</b><span class="adet">${esc(a.detail)}</span>${trustBtn}<button class="abtn" data-ack-id="${a.id}">Acquitter</button></div>`;
  }).join("");
}

/* ── Braun Orthogonal Animated Flow SVG ──────────────────────────── */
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
    if (W < 20) { P.push(`<path class="fl" d="${d}" stroke="var(--tx4)" stroke-width="1" stroke-dasharray="2 4"/>`); return; }
    const dur = Math.max(0.55, 3.0 - (2.35 * Math.min(W, 4500)) / 4500).toFixed(2);
    P.push(
      `<path class="fl" d="${d}" stroke="${col}" stroke-opacity=".35" stroke-width="${sw(W).toFixed(2)}"/>`,
      `<path class="fl-a" d="${d}" stroke="${col}" stroke-width="${sw(W).toFixed(2)}" style="--dur:${dur}s"/>`,
    );
  };
  const node = (x: number, y: number, col: string) =>
    P.push(`<rect x="${x - 3}" y="${y - 3}" width="6" height="6" fill="var(--pn)" stroke="${col}" stroke-width="1.25"/>`);
  const num = (v: string) => { const [head, ...rest] = v.split("\u00a0"); return head + rest.map((x) => `<tspan dx="3">${x}</tspan>`).join(""); };
  const val = (x: number, y: number, a: string, v: string, u: string, cls = "fl-v") =>
    `<text x="${x}" y="${y}" text-anchor="${a}" class="${cls}">${num(v)}<tspan class="u" dx="3">${u}</tspan></text>`;
  const txt = (x: number, y: number, a: string, s: string, cls = "fl-l") =>
    `<text x="${x}" y="${y}" text-anchor="${a}" class="${cls}">${s}</text>`;

  const xL = w * 0.22, xR = w * 0.78, xm = w * 0.5, yTop = 44, bw = Math.min(156, w * 0.44), bh = 46, yMid = h * 0.52, yBot = h - 38;
  drawPath(`M${xL},${yTop} V${yMid} H${xm - bw / 2}`, prod, "var(--sol)");
  if (exp >= 20) drawPath(`M${xm + bw / 2},${yMid} H${xR} V${yTop}`, exp, "var(--ok)");
  else drawPath(`M${xR},${yTop} V${yMid} H${xm + bw / 2}`, imp, "var(--grd)");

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
    txt(xL, 12, "middle", "SOLAIRE"), val(xL, 32, "middle", nf(Math.round(prod)), "W"),
    txt(xR, 12, "middle", exp >= 20 ? "EXPORT EDF" : "RÉSEAU EDF"), val(xR, 32, "middle", nf(Math.round(exp >= 20 ? exp : imp)), "W"),
    txt(xm, yMid - bh / 2 - 8, "middle", `MAISON · AUTOCONSO ${nf(cov, 1)} %`), val(xm, yMid + 8, "middle", nf(Math.round(cons)), "W", "fl-v fl-big"),
    txt(xL, yBot + 15, "middle", "CHARGE ACTIVE"), val(xL, yBot + 32, "middle", nf(Math.round(activeW)), "W"),
    txt(xR, yBot + 15, "middle", snap.talon_kw ? "TALON NUIT" : "TALON EST."), val(xR, yBot + 32, "middle", nf(Math.round(Math.min(cons, talonW))), "W"),
  );
  return `<svg viewBox="0 0 ${w} ${h}" role="img" aria-label="Flux temps réel">${P.join("")}${T.join("")}</svg>`;
}

/* ── Heatmap Helper ──────────────────────────────────────────────── */
function hmLevel(v: number, thr: number): number {
  const steps = [0.6, 1.0, 1.6, 2.4, Math.min(3.2, thr * 0.85), thr];
  let l = 0; while (l < 6 && v >= steps[l]) l++; return l;
}
function heatLegend(thr: number): string {
  return `<span class="leg"><span>0,3</span>${[0, 1, 2, 3, 4, 5].map((l) => `<i style="background:var(--h${l})"></i>`).join("")}<span>${nf(thr, 1)}+</span><i style="background:var(--hp)"></i><span>kW</span></span>`;
}
function heatmapHTML(heat: HeatmapResponse | null): string {
  if (!heat) return `<div class="lbl" style="padding:18px 0">Chargement de la matrice 7 j × 24 h…</div>`;
  let s = '<div class="hm"><span></span>';
  for (let h = 0; h < 24; h++) s += `<span class="hl">${h % 3 ? "" : hh(h)}</span>`;
  s += '<span class="hl" style="text-align:right">kWh · sol.</span>';
  heat.days.forEach((day, k) => {
    s += `<span class="dl${day.is_today ? " today" : ""}">${esc(day.label)}</span>`;
    day.hours.forEach((cell, h) => {
      if (cell.is_future) s += `<i class="c fut"></i>`;
      else if (cell.cons_kw != null) s += `<i class="c${cell.is_now ? " now" : ""}" data-l="${hmLevel(cell.cons_kw, heat.peak_thr_kw)}" data-val="${cell.cons_kw}" data-k="${k}" data-h="${h}"></i>`;
      else s += `<i class="c empty${cell.is_now ? " now" : ""}"></i>`;
    });
    s += `<span class="tot">${day.cons_kwh > 0 ? `${nf(day.cons_kwh, 1)} <em>· ${nf(day.prod_kwh, 1)}</em>` : "<em>—</em>"}</span>`;
  });
  return s + "</div>";
}

/* ── PAGE 1 · ÉNERGIE (Simple + Consolidé) ───────────────────────── */
function renderEnergySimple(snap: TelemetrySnapshot, hist: HistoryResponse | null, heat: HeatmapResponse | null): string {
  const en = snap.enphase;
  const prod = en.production_w ?? 0;
  const cons = en.consumption_w ?? 0;
  const net = en.net_w ?? cons - prod;
  const cov = cons > 0 ? Math.min(100, (prod / cons) * 100) : 0;
  const gridPct = 100 - cov;
  const solOn = prod >= 20, imp = net >= 20, exp = net <= -20;
  const habit = snap.habit;
  const lvl = habit.state === "unusual" ? ["Hors habitude", "var(--pk)", "14%"]
    : cons >= 3200 ? ["Élevée", "var(--pk)", "11%"]
    : cons >= 1000 ? ["Modérée", "var(--tx2)", "5%"] : ["Sobre", "var(--ok)", "10%"];
  const invs = en.inverters || [];
  const invNow = invs.reduce((s, v) => s + v.watts, 0);
  const invMax = invs.reduce((s, v) => s + v.max_watts, 0);
  const pctW = (v: number, m: number) => `${Math.max(0, Math.min(100, (v / Math.max(1, m)) * 100)).toFixed(1)}%`;
  const meterMax = Math.max(6, Math.ceil((hist?.peak_val || 5) * 1.15));
  const usualKw = habit.usual_w != null ? habit.usual_w / 1000 : null;
  const busyTxt = heat?.busiest_hour ? `<span>plus chargé <b>${hh(heat.busiest_hour[0])}–${hh(heat.busiest_hour[0] + 1)} h</b> · ${nf(heat.busiest_hour[1], 1)} kW</span>` : "";
  const quietTxt = heat?.quietest_hour ? `<span>plus calme <b>${hh(heat.quietest_hour[0])}–${hh(heat.quietest_hour[0] + 1)} h</b> · ${nf(heat.quietest_hour[1], 1)} kW</span>` : "";

  return `<div class="sv">
    <div class="tile" style="--c:var(--sol);--t:${solOn ? "12%" : "5%"};--o:${solOn ? 1 : 0.55}">
      <div class="cap2">${ic("sun", 15)}<span>Solaire</span><span class="state"><i></i>${solOn ? "Produit" : "Nuit"}</span></div>
      <div class="big">${big(prod)}<u>W</u></div>
      <div class="tline">Auj. <b>${nf(en.prod_today_kwh, 2)} kWh</b> · 7 j <b>${nf(en.prod_7d_kwh, 2)} kWh</b></div>
      <div class="tfoot">
        <div class="inv9">${invs.map((v) => `<i><b class="g" style="height:${pctW(v.max_watts, 230)}"></b>${v.watts > 0 ? `<b style="height:${pctW(v.watts, 230)}"></b>` : ""}</i>`).join("")}</div>
        <div class="mlbl"><span>${invs.length} micro-onduleurs</span><span>${solOn ? nf(invNow) + " W" : "pic " + nf(invMax) + " W"}</span></div>
      </div>
      <span class="to${solOn ? "" : " idle"}">${ic("arrow", 12)}</span>
    </div>

    <div class="tile" style="--c:${lvl[1]};--t:${lvl[2]}">
      <div class="cap2">${ic("home", 15)}<span>Maison</span><span class="state"><i></i>${lvl[0]}</span></div>
      <div class="big">${big(cons)}<u>W</u></div>
      <div class="tline">${esc(habit.summary)}</div>
      <div class="tfoot">
        <div class="meter"><i style="width:${pctW(cons / 1000, meterMax)}"></i>${usualKw != null ? `<s style="left:${pctW(usualKw, meterMax)}"></s>` : ""}</div>
        <div class="mlbl">
          <span>${usualKw != null ? `habituel ${hh(habit.current_hour)}h : ${nf(usualKw, 1)} kW` : `profil ${habit.hours_collected}/${habit.required_hours} h`}</span>
          <span>${nf(snap.hourly_cost_eur, 2)} €/h · ${snap.tariff_slot}</span>
        </div>
      </div>
    </div>

    <div class="tile" style="--c:${exp ? "var(--ok)" : "var(--grd)"};--t:${imp || exp ? "12%" : "5%"}">
      <div class="cap2">${ic("pylon", 15)}<span>Réseau</span><span class="state"><i></i>${exp ? "Export" : imp ? "Import" : "Équilibre"}</span></div>
      <div class="big">${big(Math.abs(net))}<u>W</u></div>
      <div class="tline"><b>${nf(en.voltage_v, 1)} V</b> · <b>${nf(en.freq_hz, 2)} Hz</b> · PF <b>${nf(en.power_factor, 2)}</b></div>
      <div class="tfoot">
        <div class="split"><i style="flex:${Math.max(0.5, cov).toFixed(1)};background:var(--sol)"></i><i style="flex:${Math.max(0.5, gridPct).toFixed(1)};background:var(--grd)"></i></div>
        <div class="mlbl"><span>solaire ${nf(cov, 1)} %</span><span>réseau ${nf(gridPct, 1)} %</span></div>
      </div>
      <span class="to left${imp || exp ? "" : " idle"}">${ic(exp ? "arrow" : "arrowL", 12)}</span>
    </div>

    <div class="tile" style="--c:${snap.active_anomalies.length ? "var(--pk)" : "var(--ok)"};--t:10%">
      <div class="cap2">${ic("activity", 15)}<span>Coût &amp; Habitudes</span><span class="state"><i></i>${snap.active_anomalies.length ? snap.active_anomalies.length + " alerte" : "Normal"}</span></div>
      <div class="big">${hist ? nf(hist.total_cost_eur, 2) : "—"}<u>€</u></div>
      <div class="tline">Sur ${TF_LBL[S.tf]} · solaire éco. <b>${hist ? nf(hist.solar_saved_eur, 2) + " €" : "—"}</b></div>
      <div class="tfoot">
        <div class="meter"><i style="width:${Math.min(100, Math.round((habit.hours_collected / Math.max(1, habit.required_hours)) * 100))}%"></i></div>
        <div class="mlbl"><span>${habit.ready ? "Baseline lissée active" : `Apprentissage ${habit.hours_collected}/${habit.required_hours} h`}</span><span>${snap.tariff_slot} · ${nf(snap.tariff_eur_kwh, 4)} €</span></div>
      </div>
    </div>

    <div class="sp s-chart">
      <div class="cap2">${ic("activity", 14)}<span>${hist?.unit === "kWh" ? "Énergie" : "Puissance"} · ${TF_LBL[S.tf]}</span>
        <span class="r">
          <span class="key" style="--c:var(--cons)"><i></i>Conso<b>${hist ? nf(hist.total_cons_kwh, S.tf === "1h" ? 2 : 1) + " kWh" : "—"}</b></span>
          <span class="key" style="--c:var(--sol)"><i></i>Solaire<b>${hist ? nf(hist.total_prod_kwh, 2) + " kWh" : "—"}</b></span>
          ${habit.ready && S.tf !== "30d" ? `<span class="key" style="--c:var(--tx3)"><i class="dash"></i>Habitude</span>` : ""}
        </span>
      </div>
      <div class="chart" id="ch"></div>
    </div>

    <div class="sp s-flow">
      <div class="cap2">${ic("zap", 14)}<span>Flux en temps réel</span><span class="r"><span>${snap.tariff_slot} <b>${nf(snap.hourly_cost_eur, 2)} €/h</b></span></span></div>
      <div class="flow-box" data-flow="simple" style="margin-top:6px"></div>
      <div class="flow-kpis">
        <div class="fk"><span>Autoconso</span><b>${nf(cov, 1)} %</b></div>
        <div class="fk"><span>Cumul prod.</span><b>${nf(en.prod_lifetime_kwh, 0)} kWh</b></div>
        <div class="fk"><span>Cumul conso</span><b>${nf(en.cons_lifetime_kwh, 0)} kWh</b></div>
        <div class="fk"><span>Sensibilité</span><b>${esc(snap.settings.alert_sensitivity)}</b></div>
      </div>
    </div>

    <div class="sp s-heat">
      <div class="cap2">${ic("layout", 14)}<span>Habitudes · 7 jours × 24 h</span><span class="r">${busyTxt}${quietTxt}${heatLegend(heat?.peak_thr_kw ?? 3.8)}</span></div>
      ${heatmapHTML(heat)}
    </div>
  </div>`;
}

function renderEnergyCons(snap: TelemetrySnapshot, hist: HistoryResponse | null, heat: HeatmapResponse | null): string {
  const en = snap.enphase;
  const prod = en.production_w ?? 0, cons = en.consumption_w ?? 0, net = en.net_w ?? cons - prod;
  const cov = cons > 0 ? Math.min(100, (prod / cons) * 100) : 0;
  const cap = (ix: string, t: string, r = "") => `<div class="cap"><span class="ix">${ix}</span><span>${t}</span>${r ? `<span class="r">${r}</span>` : ""}</div>`;
  const elec = [
    ["Tension", nf(en.voltage_v, 1), "V"], ["Courant", nf(en.current_a, 2), "A"], ["Fréquence", nf(en.freq_hz, 2), "Hz"],
    ["Facteur P.", nf(en.power_factor, 2), ""], ["Apparente", nf(en.apparent_va), "VA"], ["Cumul prod.", nf(en.prod_lifetime_kwh, 0), "kWh"],
  ];
  const peaksRows = (hist?.peaks ?? []).map((p) => `
    <div class="row">
      <span class="t">${p.is_top || p.is_anomaly ? '<i class="pk-dot"></i>' : ""}${esc(p.label)}</span>
      <span class="nm">${esc(p.title)}</span>
      <span class="v">${nf(p.kw, hist?.unit === "kWh" ? 1 : 2)}<u>${hist?.unit || "kW"}</u></span>
      <span class="sb">${esc(p.sub)}</span>
    </div>`).join("") || `<div class="row"><span class="t">—</span><span class="nm" style="color:var(--tx3)">Collecte en cours…</span><span class="v"></span></div>`;
  const invs = en.inverters || [];
  const N = 16;
  const invSeg = '<div class="seg9">' + invs.map((v) => {
    const on = Math.round((v.watts / 230) * N), mx = Math.max(0, Math.round((v.max_watts / 230) * N) - 1);
    return `<div><span class="w">${v.watts}</span><div class="col">${Array.from({ length: N }, (_, i) => `<i class="${i < on ? "on" : ""}${i === mx ? " mx" : ""}"></i>`).join("")}</div><span class="sn">${esc(v.sn)}</span></div>`;
  }).join("") + "</div>";
  const invTot = invs.reduce((a, b) => a + b.watts, 0), invMax = invs.reduce((a, b) => a + b.max_watts, 0);

  return `<div class="g a2">
    <div class="cell c-cons">${cap("01", "Consommation", esc(snap.paris_time))}<div class="rd">${big(cons)}<u>W</u></div><div class="rs">réseau <b>${nf(Math.round(net))} W</b> · solaire <b>${nf(cov, 1)} %</b> · <b>${nf(snap.hourly_cost_eur, 2)} €/h</b></div></div>
    <div class="cell c-sol">${cap("02", "Solaire")}<div class="rd md">${big(prod)}<u>W</u></div><div class="rs">auj. <b>${nf(en.prod_today_kwh, 2)}</b> · 7 j <b>${nf(en.prod_7d_kwh, 2)}</b> kWh</div></div>
    <div class="cell c-elec">${cap("03", "Télémétrie électrique", `conso vie <b>${nf(en.cons_lifetime_kwh, 0)} kWh</b>`)}<div class="el">${elec.map(([k, x, u]) => `<div><span class="k">${k}</span><span class="x">${x}<u>${u}</u></span></div>`).join("")}</div></div>
    <div class="cell c-flow">${cap("04", "Flux temps réel", `${esc(snap.tariff_slot)} · ${nf(snap.tariff_eur_kwh, 4)} €`)}<div class="flow-box" data-flow="cons" style="margin-top:8px"></div></div>
    <div class="cell c-curve">${cap("05", "Puissance · " + TF_LBL[S.tf], hist && hist.peak_val > 0 ? `pic <b>${nf(hist.peak_val, 2)} ${hist.unit}</b>` : "")}<div class="chart" id="ch" style="margin-top:8px"></div></div>
    <div class="cell c-peaks peaks">${cap("06", "Pics & habitudes", snap.habit.ready ? "actif" : `${snap.habit.hours_collected}/${snap.habit.required_hours}h`)}<div class="rows" style="margin-top:6px">${peaksRows}</div></div>
    <div class="cell c-heat">${cap("07", "Matrice 7 j × 24 h", heatLegend(heat?.peak_thr_kw ?? 3.8))}${heatmapHTML(heat)}</div>
    <div class="cell c-inv">${cap("08", "9 Micro-onduleurs", invTot > 0 ? `<b>${nf(invTot)} W</b>` : `max <b>${nf(invMax)} W</b>`)}${invSeg}</div>
  </div>`;
}

/* ── PAGE 2 · RÉSEAU & SÉCURITÉ / DÉTECTION D'INTRUS ─────────────── */
function renderNetwork(snap: TelemetrySnapshot): string {
  const fbx = snap.freebox;
  const sec = fbx.security;
  const hosts = fbx.hosts || [];
  const active = hosts.filter((h) => h.active).length;
  const stations = fbx.wifi_stations || [];
  const avgRssi = stations.length ? Math.round(stations.reduce((a, b) => a + b.signal_dbm, 0) / stations.length) : null;
  const bwDown = fbx.connection?.bw_down_mbps ? `${Math.round(fbx.connection.bw_down_mbps / 1000)}G` : "—";
  const bwUp = fbx.connection?.bw_up_mbps ? `${Math.round(fbx.connection.bw_up_mbps)}M` : "—";

  const q = S.lanSearch.trim().toLowerCase();
  const filtered = hosts.filter((h) => {
    if (S.lanFilter === "active" && !h.active) return false;
    if (S.lanFilter === "wifi" && !h.link_type.startsWith("Wi-Fi")) return false;
    if (S.lanFilter === "eth" && !h.link_type.startsWith("Ethernet")) return false;
    if (S.lanFilter === "priv" && !h.is_private_mac) return false;
    if (S.lanFilter === "untrusted" && h.trusted) return false;
    if (q && !(hostLabel(h) + " " + h.name + " " + h.ip + " " + h.mac + " " + h.vendor + " " + h.link_type + " " + h.note).toLowerCase().includes(q)) return false;
    return true;
  });

  const secColor = sec.untrusted_active > 0 ? "var(--pk)" : sec.score >= 90 ? "var(--ok)" : "var(--sol)";

  const checksHtml = (sec.checks || []).map((c) => `
    <div class="chk-row">
      <i class="chk-dot ${c.status}"></i>
      <div><b>${esc(c.label)}</b><span>${esc(c.detail)}</span></div>
    </div>`).join("");

  const wifiHtml = stations.map((s) => {
    const sigCls = s.signal_dbm <= -78 ? "alert" : s.signal_dbm <= -70 ? "warn" : "ok";
    return `<div class="row" style="grid-template-columns:minmax(0,1.2fr) 74px 66px auto">
      <span class="nm">${esc(s.hostname)}<small>${esc(s.mac)}</small></span>
      <span class="t">${esc(s.band.replace("Wi-Fi ", ""))}</span>
      <span><span class="pill ${sigCls}">${s.signal_dbm} dBm</span></span>
      <span class="v m">↓${fmtBytes(s.tx_bytes)} · ↑${fmtBytes(s.rx_bytes)}</span>
    </div>`;
  }).join("") || `<div class="lbl" style="padding:10px 0">Aucune station Wi-Fi directe sur la Freebox</div>`;

  const swHtml = (fbx.switch_ports || []).map((p) => `
    <div class="sw-port ${p.link === "up" ? "up" : ""}">
      <b><span>${esc(p.name)}</span><span class="pill ${p.link === "up" ? "ok" : ""}">${p.link.toUpperCase()}</span></b>
      <div class="sp-spd">${esc(p.mode || (p.speed ? p.speed + " Mb/s" : "libre"))}</div>
      <div class="sp-dev">${p.devices.length ? esc(p.devices.join(", ")) : "Aucun appareil"}</div>
    </div>`).join("");

  const evHtml = (snap.lan_events || []).slice(0, 10).map((e) => {
    const lbl = e.event === "joined" ? "Arrivée" : e.event === "left" ? "Départ" : "Nouveau";
    const cls = e.event === "new_device" ? "alert" : e.event === "joined" ? "ok" : "";
    return `<div class="row" style="grid-template-columns:62px 64px minmax(0,1fr) auto">
      <span class="t">${fmtTime(e.ts)}</span>
      <span><span class="pill ${cls}">${lbl}</span></span>
      <span class="nm">${esc(e.name)}<small>${esc(e.detail)}</small></span>
      <span class="t">${esc(e.ip)}</span>
    </div>`;
  }).join("") || `<div class="lbl" style="padding:12px 0">Journal de présence actif — les arrivées, départs et nouveaux appareils s’afficheront ici en temps réel.</div>`;

  const logsHtml = (fbx.connection_logs || []).slice(0, 4).map((l) => `
    <div class="row" style="grid-template-columns:96px 52px minmax(0,1fr)">
      <span class="t">${fmtDate(l.date)}</span>
      <span class="pill ${l.state === "up" ? "ok" : "alert"}">${esc(l.state.toUpperCase())}</span>
      <span class="m" style="color:var(--tx2)">${esc(l.link.toUpperCase())} · ${Math.round(l.bw_down_mbps / 1000)}G / ${Math.round(l.bw_up_mbps)}M</span>
    </div>`).join("");

  return `<div class="sv">
    <div class="tile" style="--c:${secColor};--t:12%">
      <div class="cap2">${ic("shield", 15)}<span>Sécurité &amp; Intrus</span><span class="state"><i></i>${sec.untrusted_active > 0 ? sec.untrusted_active + " suspect" : "Protégé"}</span></div>
      <div class="big">${sec.score}<u>/ 100</u></div>
      <div class="tline"><b>${sec.untrusted_active}</b> intrus actif · DMZ <b>${sec.dmz_enabled ? "ON" : "OFF"}</b> · <b>${sec.port_forwards_count}</b> port</div>
      <div class="tfoot">
        <div class="meter"><i style="width:${sec.score}%"></i></div>
        <div class="mlbl"><span>${active} actifs / ${hosts.length} connus</span><span>${sec.double_nat_detected ? "NAT Deco .154" : "LAN direct"}</span></div>
      </div>
    </div>

    <div class="tile" style="--c:var(--grd);--t:10%">
      <div class="cap2">${ic("activity", 15)}<span>Fibre Freebox</span><span class="state"><i></i>${fbx.connection?.state === "up" ? "UP" : "OFF"}</span></div>
      <div class="big">${nf(fbx.connection?.rate_down_mbps, 1)}<u>Mb/s ↓</u></div>
      <div class="tline">Upload <b>${nf(fbx.connection?.rate_up_mbps, 2)} Mb/s</b> · synchro <b>${bwDown}/${bwUp}</b></div>
      <div class="tfoot">
        <div class="mlbl"><span>Volume ↓ ${nf(fbx.connection?.bytes_down_gb, 1)} Go</span><span>↑ ${nf(fbx.connection?.bytes_up_gb, 1)} Go</span></div>
      </div>
    </div>

    <div class="tile" style="--c:var(--ok);--t:10%">
      <div class="cap2">${ic("wifi", 15)}<span>Stations Wi-Fi</span><span class="state"><i></i>2.4 + 5 GHz</span></div>
      <div class="big">${stations.length}<u>actives</u></div>
      <div class="tline">Signal moyen <b>${avgRssi != null ? avgRssi + " dBm" : "—"}</b> · <b>${sec.weak_signal_unknown}</b> faible inconnu</div>
      <div class="tfoot">
        <div class="mlbl"><span>+ clients derrière Deco M4R</span><span>192.168.x.x</span></div>
      </div>
    </div>

    <div class="tile" style="--c:${(fbx.system?.temp_cpu ?? 0) >= snap.settings.alert_freebox_cpu_c ? "var(--pk)" : "var(--sand)"};--t:8%">
      <div class="cap2">${ic("server", 15)}<span>Freebox Pop</span><span class="state"><i></i>fw ${esc(fbx.system?.firmware || "—")}</span></div>
      <div class="big">${nf(fbx.system?.temp_cpu)}<u>°C CPU</u></div>
      <div class="tline">Boîtier <b>${nf(fbx.system?.temp_box)} °C</b> · ventilo <b>${nf(fbx.system?.fan_rpm)} rpm</b></div>
      <div class="tfoot">
        <div class="mlbl"><span>Uptime ${esc(fbx.system?.uptime || "—")}</span><span>${esc(fbx.connection?.ipv4 || "")}</span></div>
      </div>
    </div>

    <div class="sp s-4">
      <div class="cap2">${ic("shield", 14)}<span>Audit Sécurité &amp; Intrus</span></div>
      <div style="margin-top:8px">${checksHtml}</div>
      ${logsHtml ? `<div class="cap2" style="margin-top:14px">${ic("clock", 13)}<span>Logs Fibre FTTH</span></div><div class="rows" style="margin-top:6px">${logsHtml}</div>` : ""}
    </div>

    <div class="sp s-4">
      <div class="cap2">${ic("wifi", 14)}<span>Stations Wi-Fi (Signal RSSI &amp; Trafic)</span></div>
      <div class="rows" style="margin-top:8px">${wifiHtml}</div>
      <div class="cap2" style="margin-top:14px">${ic("server", 13)}<span>Switch Ethernet physique</span></div>
      <div class="sw-grid">${swHtml}</div>
    </div>

    <div class="sp s-4">
      <div class="cap2">${ic("clock", 14)}<span>Journal de présence (SQLite)</span></div>
      <div class="rows" style="margin-top:8px">${evHtml}</div>
    </div>

    <div class="sp s-12">
      <div class="cap2">${ic("layout", 14)}<span>Inventaire Réseau (${filtered.length} / ${hosts.length} appareils)</span>
        <span class="r"><input class="search-inp" id="net-search" value="${esc(S.lanSearch)}" placeholder="Rechercher nom, IP, MAC, fabricant…" /></span>
      </div>
      <div style="overflow-x:auto">
        <table class="dt">
          <thead>
            <tr>
              <th>Statut</th><th>Appareil</th><th>IP LAN</th><th>Connexion &amp; Signal</th><th>Trafic Wi-Fi</th><th>MAC &amp; Fabricant</th><th>Activité</th><th>Confiance</th>
            </tr>
          </thead>
          <tbody>
            ${filtered.map((h) => {
              const linkTxt = h.link_type ? `${esc(h.link_type)}${h.signal_dbm != null ? ` · ${h.signal_dbm} dBm` : ""}` : "—";
              const trafTxt = h.tx_bytes != null || h.rx_bytes != null ? `↓${fmtBytes(h.tx_bytes)} · ↑${fmtBytes(h.rx_bytes)}` : "—";
              return `<tr>
                <td><span class="pill ${!h.trusted ? "alert" : h.active ? "ok" : ""}">${!h.trusted ? "Suspect" : h.active ? "Actif" : "Veille"}</span></td>
                <td style="color:var(--tx);font-weight:600">${esc(hostLabel(h))}${h.note ? ` <span class="pill warn">${esc(h.note)}</span>` : ""}</td>
                <td class="m">${esc(h.ip || "—")}</td>
                <td class="m">${linkTxt}</td>
                <td class="m">${trafTxt}</td>
                <td><span class="m">${esc(h.mac)}</span><div style="font-size:10.5px;color:var(--tx3)">${esc(h.vendor || (h.is_private_mac ? "MAC privée" : "Inconnu"))}</div></td>
                <td class="m">${h.active ? "en ligne" : ago(h.last_seen, snap.ts)}</td>
                <td><button class="abtn ${h.trusted ? "" : "ok"}" data-toggle-trust="${esc(h.mac)}" data-cur="${h.trusted ? "1" : "0"}">${h.trusted ? "Fiable" : "Approuver"}</button></td>
              </tr>`;
            }).join("")}
          </tbody>
        </table>
      </div>
    </div>
  </div>`;
}

/* ── PAGE 3 · CAMÉRAS & SONNETTE (Ready) ─────────────────────────── */
function renderCameras(): string {
  return `<div class="g">
    <div class="mod-tile" style="--c:var(--grd)">
      <h3>${ic("bell", 18)}<span>Sonnette &amp; Caméras Blink</span></h3>
      <p>Emplacement prêt pour connecter ton compte <b>Amazon Blink</b> (snapshots à la demande, dernier clip de mouvement, état batterie &amp; signal Wi-Fi des caméras, protégé derrière Cloudflare Access).</p>
      <div class="mod-foot"><span>Connecteur : API Blink Cloud (2FA)</span><span class="pill warn">À connecter</span></div>
    </div>
    <div class="mod-tile" style="--c:var(--ok)">
      <h3>${ic("cam", 18)}<span>Flux vidéo directs (RTSP / MJPEG / HLS)</span></h3>
      <p>Support prévu pour caméras locales sur le réseau Freebox ou TP-Link Deco (Tapo, Reolink, UniFi, ESP32-CAM) via relais local ou <b>go2rtc</b> en WebRTC ultra-faible latence.</p>
      <div class="mod-foot"><span>Protocole : WebRTC / HLS</span><span class="pill">Prêt</span></div>
    </div>
    <div class="sp s-12">
      <div class="cap2">${ic("shield", 14)}<span>Sécurité des flux vidéo</span></div>
      <p class="dr-note" style="font-size:12px;color:var(--tx2)">Tous les flux et snapshots passeront exclusivement par le tunnel privé <b>haros ↔ WireGuard Freebox</b> et seront accessibles uniquement aux 6 emails autorisés sur <b>home.example.com</b> (aucun port caméra ouvert sur Internet).</p>
    </div>
  </div>`;
}

/* ── PAGE 4 · DOMOTIQUE & CLIMAT (Ready) ─────────────────────────── */
function renderDomotique(): string {
  return `<div class="g">
    <div class="mod-tile" style="--c:var(--sand)">
      <h3>${ic("thermo", 18)}<span>Google Nest Thermostat</span></h3>
      <p>Température ambiante, humidité, consigne de chauffe, mode Éco et corrélation directe avec les pics électriques Enphase sur la courbe 24h/7j.</p>
      <div class="mod-foot"><span>API : Google Smart Device Management (SDM)</span><span class="pill warn">À connecter</span></div>
    </div>
    <div class="mod-tile" style="--c:var(--grd)">
      <h3>${ic("snow", 18)}<span>Climatisations Wi-Fi</span></h3>
      <p>Suivi état ON/OFF, mode Chaud/Froid, consigne par pièce et estimation de la part de consommation des clims dans la charge globale de la maison.</p>
      <div class="mod-foot"><span>Marques : Daikin Onecta · MELCloud · Cozytouch · Tuya</span><span class="pill warn">À identifier</span></div>
    </div>
    <div class="mod-tile" style="--c:var(--sol)">
      <h3>${ic("plug", 18)}<span>Prises connectées &amp; sous-comptage</span></h3>
      <p>Ajoute des prises <b>Shelly Plug S</b> ou <b>TP-Link Tapo P110</b> (~12 €) ou une pince <b>Shelly EM</b> au tableau pour isoler au watt près ballon d'eau chaude, PAC, four et lave-linge.</p>
      <div class="mod-foot"><span>Protocole : Local HTTP / MQTT / Home Assistant</span><span class="pill">Optionnel</span></div>
    </div>
    <div class="mod-tile" style="--c:var(--ok)">
      <h3>${ic("gauge", 18)}<span>Capteurs Température &amp; Humidité</span></h3>
      <p>Relevés pièce par pièce + température extérieure pour expliquer automatiquement les variations de consommation hivernales dans l'historique lissé.</p>
      <div class="mod-foot"><span>Netatmo · SwitchBot · Aqara / Zigbee</span><span class="pill">Prêt</span></div>
    </div>
    <div class="sp s-12">
      <div class="cap2">${ic("wifi", 14)}<span>Note architecture réseau (TP-Link Deco 192.168.1.2)</span></div>
      <p class="dr-note" style="font-size:12px;color:var(--tx2)">Ton routeur mesh <b>deco_M4R</b> gère un sous-réseau séparé <b>192.168.x.x</b> : les objets qui passent par leur API Cloud (Google Nest, Daikin, Mitsubishi, Blink, Netatmo) peuvent être branchés dès maintenant depuis <b>haros</b> sans toucher au Deco. Pour des objets 100 % locaux sur le Deco, il suffira de passer le Deco en mode Point d'Accès (AP) pour unifier tout sur 192.168.1.x.</p>
    </div>
  </div>`;
}

/* ── PAGE 5 · PARAMÈTRES ─────────────────────────────────────────── */
function renderSettingsPage(snap: TelemetrySnapshot): string {
  const st = snap.settings;
  const hosts = snap.freebox.hosts || [];
  return `<div class="g">
    <div class="sp s-6">
      <div class="cap2">${ic("zap", 14)}<span>01 · Tarif électricité &amp; coûts</span></div>
      <div class="fgrid">
        <div class="fld">
          <label>Option tarifaire</label>
          <select id="set-tmode">
            <option value="hphc" ${st.tariff_mode === "hphc" ? "selected" : ""}>Heures Pleines / Creuses</option>
            <option value="base" ${st.tariff_mode === "base" ? "selected" : ""}>Tarif Base</option>
          </select>
        </div>
        <div class="fld"><label>Prix HP / Base (€/kWh)</label><input id="set-php" type="number" step="0.0001" value="${st.price_hp_eur}" /></div>
        <div class="fld"><label>Prix Heures Creuses (€/kWh)</label><input id="set-phc" type="number" step="0.0001" value="${st.price_hc_eur}" /></div>
        <div class="fld">
          <label>Plage Heures Creuses (début → fin h)</label>
          <div style="display:flex;gap:6px">
            <input id="set-hcs" type="number" min="0" max="23" value="${st.hc_start_hour}" style="width:50%" />
            <input id="set-hce" type="number" min="0" max="23" value="${st.hc_end_hour}" style="width:50%" />
          </div>
        </div>
      </div>

      <div class="cap2" style="margin-top:18px">${ic("shield", 14)}<span>02 · Alertes lissées (habitudes &amp; sécurité)</span></div>
      <div class="fgrid">
        <div class="fld">
          <label>Sensibilité habitudes</label>
          <select id="set-sens">
            <option value="calm" ${st.alert_sensitivity === "calm" ? "selected" : ""}>Calme (+2 kW · 3σ · 20 min)</option>
            <option value="balanced" ${st.alert_sensitivity === "balanced" ? "selected" : ""}>Équilibré (+1,2 kW · 2.5σ · 15 min)</option>
            <option value="sensitive" ${st.alert_sensitivity === "sensitive" ? "selected" : ""}>Sensible (+0,8 kW · 2σ · 10 min)</option>
          </select>
        </div>
        <div class="fld"><label>Heures d'apprentissage profil</label><input id="set-minh" type="number" min="6" max="168" value="${st.min_baseline_hours}" /></div>
        <div class="fld"><label>Alerte CPU Freebox (°C)</label><input id="set-cpu" type="number" min="55" max="95" value="${st.alert_freebox_cpu_c}" /></div>
        <div class="fld"><label>Alerte upload soutenu (Mb/s)</label><input id="set-up" type="number" min="5" max="900" value="${st.alert_upload_mbps}" /></div>
      </div>
      <label class="chk"><input id="set-mac" type="checkbox" ${st.alert_new_mac ? "checked" : ""} /> Alerter si un nouvel appareil inconnu rejoint le réseau</label>
      <p class="dr-note">Profil actuel : <b>${snap.habit.hours_collected} h / ${st.min_baseline_hours} h</b> collectées dans SQLite. Aucune fausse alerte énergie pendant l'apprentissage.</p>
      <div style="margin-top:12px;display:flex;align-items:center;gap:8px">
        <button class="btn pri" id="save-settings">Enregistrer les paramètres</button>
        <button class="btn" id="ack-all-btn">Acquitter toutes les alertes</button>
        <span class="dr-msg" id="save-msg"></span>
      </div>

      <div class="cap2" style="margin-top:18px">${ic("sun", 14)}<span>03 · Sources matérielles (100 % local via WireGuard)</span></div>
      <div class="fgrid">
        <div class="fld"><label>IP Enphase Envoy</label><input id="enp-ip" type="text" value="${esc(snap.sources.enphase_ip)}" /></div>
        <div class="fld"><label>Freebox Pop (192.168.1.254)</label><input type="text" value="${snap.freebox.info.reachable ? "Connectée (WireGuard)" : "Hors ligne"}" disabled /></div>
      </div>
      <div class="fld" style="margin-top:8px">
        <label>Renouveler Token JWT Enphase (laisser vide pour garder l'actuel)</label>
        <input id="enp-tok" type="password" placeholder="Coller le token depuis entrez.enphaseenergy.com…" />
      </div>
      <div style="margin-top:10px;display:flex;align-items:center;gap:10px">
        <button class="btn" id="save-enphase">Mettre à jour Enphase</button>
        <a href="https://entrez.enphaseenergy.com/" target="_blank" rel="noopener" style="color:var(--tx3);font-size:11px;text-decoration:underline">entrez.enphaseenergy.com ↗</a>
        <span class="dr-msg" id="enp-msg"></span>
      </div>
    </div>

    <div class="sp s-6">
      <div class="cap2">${ic("wifi", 14)}<span>04 · Appareils LAN (${hosts.length}) — renommer &amp; confiance</span></div>
      <p class="dr-note" style="margin-top:4px;margin-bottom:8px">Les noms personnalisés et le statut Fiable sont enregistrés dans SQLite et répercutés partout.</p>
      <div style="max-height:620px;overflow-y:auto;padding-right:4px">
        ${hosts.map((h) => `
          <div class="dev-edit" data-mac="${esc(h.mac)}">
            <div>
              <input type="text" value="${esc(h.custom_name || "")}" placeholder="${esc(h.name)}" />
              <div class="dev-meta">${esc(h.ip || "—")} · ${esc(h.mac)} · ${esc(h.link_type || h.vendor || "MAC privée")}</div>
            </div>
            <label class="chk" style="margin:0"><input type="checkbox" ${h.trusted ? "checked" : ""} /> Fiable</label>
            <button class="btn sm" data-save-dev="${esc(h.mac)}">OK</button>
          </div>
        `).join("")}
      </div>
    </div>
  </div>`;
}

function bindSettingsEvents() {
  document.getElementById("save-settings")?.addEventListener("click", async () => {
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
  document.getElementById("ack-all-btn")?.addEventListener("click", async () => {
    await fetch("/api/anomalies/ack-all", { method: "POST" });
    if (S.snap) S.snap.active_anomalies = [];
    renderAlertBar();
    document.getElementById("save-msg")!.textContent = "Alertes acquittées";
  });
  document.getElementById("save-enphase")?.addEventListener("click", async () => {
    const token = (document.getElementById("enp-tok") as HTMLInputElement).value.trim();
    const envoy_ip = (document.getElementById("enp-ip") as HTMLInputElement).value.trim();
    const r = await fetch("/api/config/enphase", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token, envoy_ip }) });
    if (r.ok) {
      (document.getElementById("enp-tok") as HTMLInputElement).value = "";
      document.getElementById("enp-msg")!.textContent = "Mis à jour";
    }
  });
  document.querySelectorAll<HTMLButtonElement>("[data-save-dev]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const mac = btn.dataset.saveDev!;
      const row = btn.closest(".dev-edit")!;
      const custom_name = (row.querySelector('input[type="text"]') as HTMLInputElement).value;
      const trusted = (row.querySelector('input[type="checkbox"]') as HTMLInputElement).checked;
      const r = await fetch(`/api/devices/${encodeURIComponent(mac)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ custom_name, trusted }) });
      if (r.ok) { btn.textContent = "✓"; setTimeout(() => { btn.textContent = "OK"; }, 1200); }
    });
  });
}

/* ── ECharts ─────────────────────────────────────────────────────── */
function mountOrUpdateChart() {
  const el = document.getElementById("ch");
  if (!el) return;
  const hist = S.hist;
  if (!hist || !hist.points.length) {
    if (chart) { chart.dispose(); chart = null; chartDomKey = ""; }
    el.innerHTML = '<div class="off">Collecte SQLite en cours…</div>';
    return;
  }
  const key = `${S.energyMode}:${S.tf}`;
  if (chart && (chartDomKey !== key || chart.getDom() !== el)) { chart.dispose(); chart = null; }
  if (!chart) { el.innerHTML = ""; chart = echarts.init(el, undefined, { renderer: "canvas" }); chartDomKey = key; }

  const c = {
    cons: cssv("--cons"), sol: cssv("--sol"), pk: cssv("--pk"), ln: cssv("--ln"),
    tx: cssv("--tx"), tx3: cssv("--tx3"), pn: cssv("--pn"), pn2: cssv("--pn2"), f: cssv("--f"), fm: cssv("--fm"),
  };
  const bar = hist.kind === "bar", simple = S.energyMode === "simple", dec = hist.unit === "kWh" ? 1 : 2;
  const pts = hist.points, x = pts.map((p) => p.label), consData = pts.map((p) => p.cons_kw), solData = pts.map((p) => p.prod_kw), baseData = pts.map((p) => p.baseline_kw);
  const hasBase = !bar && baseData.some((v) => v != null);
  let peakIdx = 0; pts.forEach((p, i) => { if (p.cons_kw > pts[peakIdx].cons_kw) peakIdx = i; });
  const every = Math.max(1, Math.floor(pts.length / 6));

  const seriesList: echarts.SeriesOption[] = [
    {
      name: "Conso", type: bar ? "bar" : "line", data: consData, showSymbol: pts.length <= 2,
      step: !simple && !bar ? "end" : false, smooth: !bar && simple ? 0.18 : false,
      lineStyle: { width: simple ? 1.75 : 1.5, color: c.cons },
      itemStyle: { color: bar ? hexA(c.cons, 0.78) : c.cons, borderRadius: [2, 2, 0, 0] },
      areaStyle: bar ? undefined : { color: hexA(c.cons, simple ? 0.07 : 0.045) },
      barMaxWidth: simple ? 14 : 10,
      markPoint: pts.length > 3 ? {
        symbol: "circle", symbolSize: 7, silent: true,
        data: [{ name: "Pic", coord: [peakIdx, pts[peakIdx].cons_kw], value: nf(pts[peakIdx].cons_kw, dec), itemStyle: { color: c.pk, borderColor: c.pn, borderWidth: 2 } }],
        label: { show: true, position: "top", distance: 5, color: c.tx, fontSize: 10, fontFamily: c.fm },
      } : undefined,
    },
    {
      name: "Solaire", type: bar ? "bar" : "line", data: solData, showSymbol: false, smooth: !bar ? 0.2 : false,
      lineStyle: { width: 1.5, color: c.sol }, itemStyle: { color: c.sol, borderRadius: [2, 2, 0, 0] },
      areaStyle: bar ? undefined : { color: hexA(c.sol, simple ? 0.16 : 0.1) }, barMaxWidth: simple ? 14 : 10,
    },
  ];
  if (hasBase) {
    seriesList.push({ name: "Habitude", type: "line", data: baseData, showSymbol: false, lineStyle: { width: 1.2, type: "dashed", color: c.tx3 }, itemStyle: { color: c.tx3 } });
  }

  chart.setOption({
    animation: false,
    grid: simple ? { top: 22, right: 10, bottom: 22, left: 36 } : { top: 18, right: 8, bottom: 20, left: 32 },
    tooltip: {
      trigger: "axis", backgroundColor: c.pn2, borderColor: c.ln, borderWidth: 1, padding: [6, 8],
      textStyle: { color: c.tx, fontSize: 11, fontFamily: c.f },
      axisPointer: { type: bar ? "shadow" : "line", lineStyle: { color: c.tx3, width: 1 } },
      formatter: (ps: unknown) => {
        const arr = ps as { axisValue: string; value: number | null; seriesName: string; color: string }[];
        if (!arr?.length) return "";
        return `<div style="color:${c.tx3};margin-bottom:3px">${esc(arr[0].axisValue)}</div>`
          + arr.map((p) => `<div style="display:flex;align-items:center;gap:8px"><i style="display:inline-block;width:10px;height:2px;background:${p.color}"></i><b style="font-variant-numeric:tabular-nums">${p.value == null ? "—" : nf(p.value, dec) + " " + hist.unit}</b><span style="color:${c.tx3}">${esc(p.seriesName)}</span></div>`).join("");
      },
    },
    xAxis: { type: "category", data: x, boundaryGap: bar, axisLine: { lineStyle: { color: c.ln } }, axisTick: { show: false }, axisLabel: { color: c.tx3, fontSize: 10, fontFamily: c.fm, interval: (i: number) => i % every === 0, hideOverlap: true } },
    yAxis: { type: "value", splitNumber: 4, max: bar ? undefined : (v: { max: number }) => Math.max(1, Math.ceil(v.max * 1.15)), axisLine: { show: false }, splitLine: { lineStyle: { color: c.ln } }, name: simple ? hist.unit : "", nameTextStyle: { color: c.tx3, fontSize: 10, fontFamily: c.fm, align: "right" }, axisLabel: { color: c.tx3, fontSize: 10, fontFamily: c.fm, formatter: (v: number) => nf(v, v % 1 ? 1 : 0) } },
    series: seriesList,
  }, true);
}

function mountFlows() {
  if (!S.snap) return;
  document.querySelectorAll<HTMLElement>("[data-flow]").forEach((el) => {
    const w = Math.round(el.clientWidth), h = Math.round(el.clientHeight);
    if (w > 20 && h > 20) el.innerHTML = flowSVG(w, h, S.snap!);
  });
}

/* ── Main Render ─────────────────────────────────────────────────── */
function render(forcePage = true) {
  renderSidebar();
  renderTopbar();
  if (!S.snap) return;
  renderAlertBar();

  // Do not clobber user typing in inputs on live 3s SSE ticks
  const activeTag = document.activeElement?.tagName || "";
  if (!forcePage && (S.section === "settings" || activeTag === "INPUT" || activeTag === "SELECT")) {
    return;
  }

  const page = document.getElementById("page")!;
  if (S.section === "energy") {
    page.innerHTML = S.energyMode === "simple" ? renderEnergySimple(S.snap, S.hist, S.heat) : renderEnergyCons(S.snap, S.hist, S.heat);
    mountFlows();
    mountOrUpdateChart();
  } else {
    if (chart) { chart.dispose(); chart = null; chartDomKey = ""; }
    if (S.section === "network") {
      page.innerHTML = renderNetwork(S.snap);
      document.getElementById("net-search")?.addEventListener("input", (e) => {
        S.lanSearch = (e.target as HTMLInputElement).value;
        render(true);
        const inp = document.getElementById("net-search") as HTMLInputElement | null;
        if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
      });
    } else if (S.section === "cameras") {
      page.innerHTML = renderCameras();
    } else if (S.section === "domotique") {
      page.innerHTML = renderDomotique();
    } else {
      page.innerHTML = renderSettingsPage(S.snap);
      bindSettingsEvents();
    }
  }
  history.replaceState(null, "", "#" + S.section);
}

function go(section: Section) {
  S.section = section;
  render(true);
}

/* ── Data Loading & Real-time SSE ────────────────────────────────── */
async function refreshHistoryAndHeat() {
  const [rh, rm] = await Promise.all([
    fetch(`/api/history?range=${S.tf}`).then((r) => r.json()).catch(() => null),
    fetch("/api/heatmap").then((r) => r.json()).catch(() => null),
  ]);
  if (rh) S.hist = rh;
  if (rm) S.heat = rm;
  render(false);
}

function connectSSE() {
  const es = new EventSource("/api/stream");
  es.addEventListener("telemetry", (ev) => {
    try {
      const snap = JSON.parse((ev as MessageEvent).data) as TelemetrySnapshot;
      const first = !S.snap;
      S.snap = snap;
      S.sseState = "live";
      if (S.hist && (S.tf === "1h" || S.tf === "24h") && snap.enphase.consumption_w != null) {
        const ckw = Math.round((snap.enphase.consumption_w / 1000) * 100) / 100;
        const pkw = Math.round(((snap.enphase.production_w ?? 0) / 1000) * 100) / 100;
        const nkw = Math.round(((snap.enphase.net_w ?? 0) / 1000) * 100) / 100;
        const pts = S.hist.points, last = pts[pts.length - 1];
        if (!last || snap.ts - last.ts >= (S.tf === "1h" ? 8 : 280)) {
          pts.push({ ts: snap.ts, label: snap.paris_time, cons_kw: ckw, cons_max_kw: ckw, prod_kw: pkw, net_kw: nkw, baseline_kw: snap.habit.ready && snap.habit.usual_w != null ? snap.habit.usual_w / 1000 : null, baseline_hi_kw: snap.habit.ready && snap.habit.upper_bound_w != null ? snap.habit.upper_bound_w / 1000 : null });
          if (pts.length > 420) pts.shift();
        } else { last.cons_kw = ckw; last.prod_kw = pkw; last.net_kw = nkw; }
      }
      render(first);
      if (first) refreshHistoryAndHeat();
    } catch { /* ignore */ }
  });
  es.onerror = () => { S.sseState = "reconnecting"; renderSidebar(); };
}

/* ── Command Palette ⌘K ──────────────────────────────────────────── */
const ck = document.getElementById("ck")!, ckQ = document.getElementById("ck-q") as HTMLInputElement, ckList = document.getElementById("ck-list")!;
let ckItems: { g: string; l: string; h: string; ic: string; kw?: string; run: () => void }[] = [], ckSel = 0;

function allCmds(): { g: string; l: string; h: string; ic: string; kw?: string; run: () => void }[] {
  const hosts = S.snap?.freebox.hosts ?? [];
  return [
    { g: "Sections", l: "Énergie · Simple (Flux + Courbe + Heatmap)", h: "1", ic: "zap", run: () => { S.energyMode = "simple"; go("energy"); } },
    { g: "Sections", l: "Énergie · Consolidé (9 micro-onduleurs + V/A/Hz)", h: "1", ic: "zap", run: () => { S.energyMode = "cons"; go("energy"); } },
    { g: "Sections", l: "Réseau & Sécurité · Détection d’intrus & Wi-Fi", h: "2", ic: "shield", run: () => go("network") },
    { g: "Sections", l: "Caméras & Sonnette", h: "3", ic: "cam", run: () => go("cameras") },
    { g: "Sections", l: "Domotique & Climat (Nest, Clims, Capteurs)", h: "4", ic: "thermo", run: () => go("domotique") },
    { g: "Sections", l: "Paramètres · Tarifs, Alertes lissées, Appareils", h: "5", ic: "sliders", run: () => go("settings") },
    ...([["1h", "Dernière heure", "1H"], ["24h", "24 heures", "24H"], ["7d", "7 jours", "7J"], ["30d", "30 jours", "30J"]] as const)
      .map(([k, l, h]) => ({ g: "Période", l, h, ic: "clock", run: () => { S.tf = k; S.section = "energy"; refreshHistoryAndHeat(); } })),
    ...hosts.map((h) => ({
      g: "Réseau local", l: `${hostLabel(h)} · ${h.ip || "—"}`, h: h.active ? "actif" : "veille", ic: "wifi",
      kw: `${h.name} ${h.mac} ${h.vendor} ${h.link_type} ${h.note}`,
      run: () => { S.lanFilter = "all"; S.lanSearch = h.ip || h.mac; go("network"); },
    })),
  ];
}
function renderCk() {
  const q = ckQ.value.trim().toLowerCase();
  ckItems = allCmds().filter((c) => !q || (c.l + " " + (c.kw || "") + " " + c.g).toLowerCase().includes(q));
  ckSel = Math.max(0, Math.min(ckSel, ckItems.length - 1));
  let g = "", html = "";
  ckItems.forEach((c, i) => {
    if (c.g !== g) { g = c.g; html += `<div class="ck-grp">${g}</div>`; }
    html += `<button class="ck-it" role="option" data-i="${i}" aria-selected="${i === ckSel}">${ic(c.ic, 14)}<span>${esc(c.l)}</span><span class="h">${esc(c.h)}</span></button>`;
  });
  ckList.innerHTML = html || '<div class="ck-empty">Aucun résultat</div>';
}
function openCk() { ck.classList.add("open"); ck.setAttribute("aria-hidden", "false"); ckQ.value = ""; ckSel = 0; renderCk(); ckQ.focus(); }
function closeCk() { ck.classList.remove("open"); ck.setAttribute("aria-hidden", "true"); }

/* ── Event Delegation ────────────────────────────────────────────── */
document.querySelectorAll<HTMLElement>("[data-ic]").forEach((el) => { el.outerHTML = ic(el.dataset.ic!, Number(el.dataset.s) || 15); });
document.querySelector(".sb")!.addEventListener("click", (e) => {
  const nav = (e.target as HTMLElement).closest<HTMLElement>("[data-nav]");
  if (nav) go(nav.dataset.nav as Section);
});
document.getElementById("topbar")!.addEventListener("click", (e) => {
  const t = e.target as HTMLElement;
  const em = t.closest<HTMLElement>("[data-emode]");
  if (em) { S.energyMode = em.dataset.emode as "simple" | "cons"; render(true); return; }
  const tf = t.closest<HTMLElement>("[data-tf]");
  if (tf) { S.tf = tf.dataset.tf as typeof S.tf; refreshHistoryAndHeat(); return; }
  const lf = t.closest<HTMLElement>("[data-lf]");
  if (lf) { S.lanFilter = lf.dataset.lf as typeof S.lanFilter; render(true); }
});
document.getElementById("cmdk-btn")!.addEventListener("click", openCk);
ck.addEventListener("mousedown", (e) => { if (e.target === ck) closeCk(); });
ckQ.addEventListener("input", () => { ckSel = 0; renderCk(); });
ckList.addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>(".ck-it");
  if (b) { const it = ckItems[Number(b.dataset.i)]; closeCk(); it?.run(); }
});

const mainEl = document.getElementById("main")!;
mainEl.addEventListener("click", async (e) => {
  const t = e.target as HTMLElement;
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
    return;
  }
  const tog = t.closest<HTMLElement>("[data-toggle-trust]");
  if (tog) {
    const mac = tog.dataset.toggleTrust!;
    const next = tog.dataset.cur !== "1";
    await fetch(`/api/devices/${encodeURIComponent(mac)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ trusted: next }) });
    const h = S.snap?.freebox.hosts.find((x) => x.mac === mac);
    if (h) h.trusted = next;
    render(true);
  }
});

// Heatmap tooltip
const tip = document.getElementById("tip")!;
mainEl.addEventListener("mouseover", (e) => {
  const cell = (e.target as HTMLElement).closest<HTMLElement>(".hm .c[data-k]");
  if (!cell || !S.heat) { tip.style.opacity = "0"; return; }
  const day = S.heat.days[Number(cell.dataset.k)];
  const v = day?.hours[Number(cell.dataset.h)];
  if (!v || v.cons_kw == null) { tip.style.opacity = "0"; return; }
  tip.innerHTML = `<div class="k">${esc(day.label)} · ${hh(Number(cell.dataset.h))}–${hh(Number(cell.dataset.h) + 1)} h</div><b>${nf(v.cons_kw, 2)} kW</b> <span class="k">moyenne · solaire ${nf(v.prod_kw, 2)} kW</span>`;
  tip.style.opacity = "1";
  const r = cell.getBoundingClientRect();
  tip.style.left = Math.min(innerWidth - tip.offsetWidth - 8, Math.max(8, r.left + r.width / 2 - tip.offsetWidth / 2)) + "px";
  tip.style.top = (r.top - tip.offsetHeight - 8 >= 48 ? r.top - tip.offsetHeight - 8 : r.bottom + 8) + "px";
});
mainEl.addEventListener("mouseleave", () => { tip.style.opacity = "0"; });

addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); ck.classList.contains("open") ? closeCk() : openCk(); return; }
  if (ck.classList.contains("open")) {
    if (e.key === "Escape") { e.preventDefault(); closeCk(); }
    else if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); ckSel = (ckSel + (e.key === "ArrowDown" ? 1 : -1) + ckItems.length) % Math.max(1, ckItems.length); renderCk(); }
    else if (e.key === "Enter") { e.preventDefault(); const it = ckItems[ckSel]; closeCk(); it?.run(); }
    return;
  }
  if (/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName || "")) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === "1") go("energy");
  else if (e.key === "2") go("network");
  else if (e.key === "3") go("cameras");
  else if (e.key === "4") go("domotique");
  else if (e.key === "5") go("settings");
});

let raf = 0;
new ResizeObserver(() => {
  cancelAnimationFrame(raf);
  raf = requestAnimationFrame(() => { chart?.resize(); mountFlows(); });
}).observe(mainEl);

const hashSec = location.hash.slice(1) as Section;
if (["energy", "network", "cameras", "domotique", "settings"].includes(hashSec)) S.section = hashSec;

fetch("/api/overview").then((r) => r.json()).then((d) => {
  S.userEmail = d.user_email ?? null;
  S.snap = d;
  render(true);
  refreshHistoryAndHeat();
}).catch(() => {});
connectSSE();
setInterval(refreshHistoryAndHeat, 60_000);
