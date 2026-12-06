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
  error: string | null;
}
interface HabitStatus {
  ready: boolean; hours_collected: number; required_hours: number; current_hour: number;
  usual_w: number | null; upper_bound_w: number | null; smoothed_w: number | null; delta_w: number | null;
  state: "calibrating" | "normal" | "elevated" | "unusual"; summary: string;
}
interface AnomalyRecord { id: number; ts: number; kind: string; severity: string; title: string; detail: string; value: number | null; baseline: number | null; ack: boolean; }
interface LanEvent { id: number; ts: number; mac: string; name: string; ip: string; event: string; detail: string; }
interface NetPoint { ts: number; label: string; down_mbps: number; up_mbps: number; cpu_c: number | null; lan_active: number; }
interface WeatherData {
  city: string; lat: number; lon: number;
  temp_c: number | null; feels_like_c: number | null; humidity_pct: number | null;
  wind_kmh: number | null; cloud_pct: number | null; solar_wm2: number | null;
  condition: string; is_day: boolean; min_c: number | null; max_c: number | null;
  precip_mm: number | null; model: string; updated_at: number;
}
interface PowerTariff {
  kva: number; base_ttc: number; base_sub_year_ttc: number;
  hp_ttc: number; hc_ttc: number; hphc_sub_year_ttc: number;
}
interface CreTariffCatalog {
  source: string; effective_date: string; synced_at: number;
  live_open_data: boolean; powers: PowerTariff[];
}
interface HaEntity {
  entity_id: string; domain: string; name: string; state: string;
  unit: string | null; device_class: string | null;
  current_temp: number | null; target_temp: number | null;
  hvac_modes: string[]; brightness_pct: number | null; last_changed: string;
}
interface HomeIntegration {
  entry_id: string; home_id: string; domain: string; title: string; created_at: number;
}
interface HaOverview {
  configured: boolean; reachable: boolean; is_builtin_hub?: boolean; integrations?: HomeIntegration[]; ha_url: string; version: string | null;
  total_entities: number; power_w: number | null;
  climates: HaEntity[]; switches_lights: HaEntity[]; locks: HaEntity[];
  sensors: HaEntity[]; cameras: HaEntity[]; trackers: HaEntity[];
  error: string | null;
}
interface HomePublic {
  id: string; name: string; city: string; lat: number; lon: number;
  tariff_provider: string; power_kva: number; enphase_ip: string; freebox_host: string;
  ha_url?: string; created_at: number; my_role: string; members_count: number; is_primary: boolean; ha_configured?: boolean;
}
interface HomeMember {
  home_id: string; email: string; role: string; added_at: number;
}
interface AppSettings {
  tariff_mode: string; tariff_provider?: string; power_kva?: number; auto_sync_tariff?: boolean; price_hp_eur: number; price_hc_eur: number; hc_start_hour: number; hc_end_hour: number;
  alert_sensitivity: string; alert_new_mac: boolean; alert_freebox_cpu_c: number; alert_upload_mbps: number;
  alert_voltage_min: number; alert_voltage_max: number; min_baseline_hours: number;
}
interface TelemetrySnapshot {
  ts: number; paris_time: string; tariff_slot: string; tariff_eur_kwh: number; hourly_cost_eur: number;
  enphase: EnphaseData; freebox: FreeboxData; habit: HabitStatus;
  active_anomalies: AnomalyRecord[]; recent_anomalies: AnomalyRecord[];
  lan_events: LanEvent[]; talon_kw: number | null;
  settings: AppSettings;
  sources: {
    enphase_configured: boolean; enphase_ip: string; freebox_paired: boolean; freebox_host: string;
    go2rtc_online?: boolean; cameras_count?: number;
    linky_last_import?: {
      prm_masked: string; imported_at: number; days_requested: number;
      hours_inserted: number; hours_total_in_db: number; points_cons: number; points_prod: number;
      date_from: string; date_to: string; note: string;
    } | null;
    enphase_csv_last_import?: {
      filename: string; imported_at: number; rows_parsed: number;
      hours_inserted: number; hours_total_in_db: number;
      total_cons_kwh: number; total_prod_kwh: number;
      date_from: string; date_to: string; interval_minutes: number;
    } | null;
  };
  weather?: WeatherData | null;
  cre_tariffs?: CreTariffCatalog | null;
  user_email?: string | null;
}
interface HistoryPoint { ts: number; label: string; cons_kw: number; cons_max_kw: number; prod_kw: number; net_kw: number; baseline_kw: number | null; baseline_hi_kw: number | null; cost_eur?: number; saved_eur?: number; }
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


interface CameraPublic {
  id: string; name: string; location: string; kind: string; source_masked: string;
  enabled: boolean; created_at: number; stream_mp4: string; stream_mjpeg: string;
  snapshot_url: string; local_direct: boolean;
}
interface CamerasOverview {
  go2rtc_online: boolean; go2rtc_version: string | null; cameras: CameraPublic[];
}
interface LanScanFinding {
  ip: string; name: string; vendor: string; mac: string; open_ports: number[];
  detected_role: string; direct_stream_possible: boolean; suggested_kind: string;
  suggested_url: string; note: string;
}
interface LanScanResponse {
  scanned_hosts: number; subnet: string; deco_nat_warning: boolean; findings: LanScanFinding[];
}

interface AccessEmailsResponse {
  configured: boolean;
  policy_name: string;
  session_duration: string;
  current_user: string | null;
  emails: string[];
}

/* ── Icons ───────────────────────────────────────────────────────── */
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
const shortUptime = (raw: string | null | undefined): string => {
  if (!raw) return "—";
  const j = raw.match(/(\d+)\s*jour/i)?.[1];
  const h = raw.match(/(\d+)\s*heure/i)?.[1];
  const m = raw.match(/(\d+)\s*min/i)?.[1];
  if (j) return `${j} j ${h || "0"} h`;
  if (h) return `${h} h ${m || "0"} m`;
  return m ? `${m} min` : raw.slice(0, 12);
};
const fmtTime = (ts: number) => new Date(ts * 1000).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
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
  energyUnit: "power" as "power" | "eur",
  tf: "24h" as "1h" | "24h" | "7d" | "30d" | "1y",
  netTf: "24h" as "1h" | "24h",
  lanFilter: "active" as "active" | "all" | "wifi" | "eth" | "priv" | "untrusted",
  lanSearch: "",
  sseState: "connecting" as "connecting" | "live" | "reconnecting",
  userEmail: null as string | null,
  snap: null as TelemetrySnapshot | null,
  hist: null as HistoryResponse | null,
  heat: null as HeatmapResponse | null,
  netHist: [] as NetPoint[],
  cameras: null as CamerasOverview | null,
  camScan: null as LanScanResponse | null,
  camScanning: false,
  camMode: {} as Record<string, "mp4" | "mjpeg" | "snap">,
  settingsTab: "access" as "access" | "energy" | "linky" | "sources" | "devices",
  accessEmails: null as AccessEmailsResponse | null,
  accessLoading: false,
  accessError: null as string | null,
  devSearch: "",
  devOnlyActive: false,
  homes: [] as HomePublic[],
  activeHomeId: localStorage.getItem("maison_home_id") || "bulle",
  homeMembers: [] as HomeMember[],
  homeWeather: {} as Record<string, WeatherData>,
  homeMenuOpen: false,
  haByHome: {} as Record<string, HaOverview>,
  wzStep: 1,
  activeFlow: null as { homeId: string; flowId: string; handler: string; label: string; step: any } | null,
};

const TF_LBL: Record<string, string> = {
  "1h": "dernière heure",
  "24h": "24 h glissantes",
  "7d": "7 jours · moy. horaire",
  "30d": "30 jours · kWh/jour",
  "1y": "Historique mensuel · kWh/mois",
};

let chart: echarts.ECharts | null = null;
let chartDomKey = "";



function activeHa(): HaOverview | null {
  const h = activeHome();
  return h ? (S.haByHome[h.id] ?? null) : null;
}
async function fetchHomeHa(homeId: string) {
  const r = await fetch(`/api/homes/${encodeURIComponent(homeId)}/ha`).then((x) => x.json()).catch(() => null);
  if (r && typeof r.configured === "boolean") {
    S.haByHome[homeId] = r;
    renderSidebar();
    if (S.section === "domotique" || S.section === "cameras" || (S.section !== "settings" && !activeHome()?.is_primary)) {
      render(true);
    }
  }
}

function activeHome(): HomePublic | null {
  return S.homes.find((h) => h.id === S.activeHomeId) || S.homes[0] || null;
}
function activeWeather(): WeatherData | null {
  const h = activeHome();
  if (h && S.homeWeather[h.id]) return S.homeWeather[h.id];
  return S.snap?.weather ?? null;
}
async function fetchHomes() {
  const r = await fetch("/api/homes").then((x) => x.json()).catch(() => null);
  if (Array.isArray(r) && r.length) {
    S.homes = r;
    if (!S.homes.some((h) => h.id === S.activeHomeId)) {
      S.activeHomeId = S.homes[0].id;
    }
    const h = activeHome();
    if (h) {
      await fetchHomeMembers(h.id);
      fetchHomeHa(h.id);
      if (!h.is_primary) fetchHomeWeather(h.id);
    }
    renderSidebar();
    if (S.section === "settings") render(true);
  }
}
async function fetchHomeMembers(homeId: string) {
  const r = await fetch(`/api/homes/${encodeURIComponent(homeId)}/members`).then((x) => x.json()).catch(() => null);
  if (Array.isArray(r)) S.homeMembers = r;
}
async function fetchHomeWeather(homeId: string) {
  const r = await fetch(`/api/homes/${encodeURIComponent(homeId)}/weather`).then((x) => x.json()).catch(() => null);
  if (r && r.city) { S.homeWeather[homeId] = r; renderTopbar(); renderSidebar(); }
}
function switchHome(homeId: string) {
  S.activeHomeId = homeId;
  S.homeMenuOpen = false;
  localStorage.setItem("maison_home_id", homeId);
  const menu = document.getElementById("home-menu");
  if (menu) menu.hidden = true;
  document.getElementById("home-switch-btn")?.setAttribute("aria-expanded", "false");
  fetchHomeMembers(homeId).then(() => { if (S.section === "settings") render(true); });
  fetchHomeHa(homeId);
  const h = activeHome();
  if (h && !h.is_primary) fetchHomeWeather(h.id);
  render(true);
}
function renderWeatherPill(): string {
  const w = activeWeather();
  if (!w || w.temp_c == null) return "";
  const sol = w.solar_wm2 != null && w.solar_wm2 > 5 ? ` · ${Math.round(w.solar_wm2)} W/m²` : "";
  const tip = `${w.city} (${w.model}) · Ressenti ${nf(w.feels_like_c, 1)} °C · Min ${nf(w.min_c, 1)}° / Max ${nf(w.max_c, 1)}° · Humidité ${nf(w.humidity_pct, 0)} % · Vent ${nf(w.wind_kmh, 0)} km/h`;
  return `<div class="wx-pill" title="${esc(tip)}">${ic("sun", 13)}<strong>${nf(w.temp_c, 1)} °C</strong><span>${esc(w.condition)}${sol}</span></div>`;
}
function renderHomeMenu() {
  const menu = document.getElementById("home-menu");
  if (!menu) return;
  const cur = activeHome();
  const list = S.homes.length ? S.homes : [{ id: "bulle", name: "Bulle", city: "Grenoble", my_role: "owner", members_count: 6, is_primary: true } as HomePublic];
  menu.innerHTML = `
    <div class="org-pop-hd">Dari · Mes maisons</div>
    ${list.map((h) => `
      <button class="org-opt ${cur?.id === h.id ? "on" : ""}" data-pick-home="${esc(h.id)}" type="button">
        <span class="org-dot ${h.is_primary ? "ok" : ""}"></span>
        <div class="org-opt-m">
          <strong>${esc(h.name)}</strong>
          <span>${esc(h.city)} · ${h.members_count} membre${h.members_count > 1 ? "s" : ""}</span>
        </div>
        <span class="org-role">${esc(h.my_role)}</span>
      </button>`).join("")}
    <div class="org-pop-sep"></div>
    <button class="org-opt org-new" id="open-new-home" type="button">
      <span>+</span>
      <div class="org-opt-m"><strong>Nouvelle maison</strong><span>Appartement, résidence…</span></div>
    </button>`;
  menu.querySelectorAll<HTMLButtonElement>("[data-pick-home]").forEach((b) => {
    b.addEventListener("click", () => switchHome(b.dataset.pickHome!));
  });
  document.getElementById("open-new-home")?.addEventListener("click", () => {
    S.homeMenuOpen = false;
    menu.hidden = true;
    const modal = document.getElementById("home-modal");
    if (modal) {
      modal.hidden = false;
      (document.getElementById("hm-name") as HTMLInputElement | null)?.focus();
    }
  });
}

/* ── Sidebar Bold Colored Tiles ──────────────────────────────────── */
function renderSidebar() {
  const snap = S.snap;
  const hCur = activeHome();
  const isPrim = !hCur || hCur.is_primary;
  const ha = activeHa();
  const wCur = activeWeather();

  let eColor = "var(--sol)", eVal = "À connecter", eSub = "Linky · HA";
  let nColor = "var(--ok)", nVal = "À lier", nSub = "Box · HA";
  let cVal = "0 flux", cSub = "prêt";
  const intCnt = ha?.integrations?.length ?? 0;
  let dVal = ha?.reachable ? (ha.total_entities > 0 ? `${ha.total_entities} ent.` : `${intCnt} source`) : "HA prêt";
  let dSub = ha?.reachable ? (ha.is_builtin_hub ? "hub haros" : `HA ${ha.version || ""}`) : "démarrage";

  if (isPrim) {
    const cons = snap?.enphase.consumption_w;
    const prod = snap?.enphase.production_w;
    const hosts = snap?.freebox.hosts ?? [];
    const active = hosts.filter((h) => h.active).length;
    const secScore = snap?.freebox.security?.score ?? 100;
    const intrus = snap?.freebox.security?.untrusted_active ?? 0;
    const camCnt = (snap?.sources.cameras_count ?? S.cameras?.cameras.length ?? 0) + (ha?.cameras.length ?? 0);

    eColor = snap?.habit.state === "unusual" ? "var(--pk)" : "var(--sol)";
    eVal = cons != null ? `${nf(Math.round(cons))} W` : "Hors ligne";
    eSub = prod != null && prod >= 20 ? `sol. ${nf(Math.round(prod))} W` : `${nf(snap?.enphase.prod_today_kwh, 2)} kWh`;

    nColor = intrus > 0 ? "var(--pk)" : "var(--ok)";
    nVal = hosts.length ? `${active} / ${hosts.length}` : "—";
    nSub = intrus > 0 ? `${intrus} intrus` : `score ${secScore}`;

    cVal = camCnt > 0 ? `${camCnt} flux` : (snap?.sources.go2rtc_online ? "go2rtc local" : "RTSP · HA");
    cSub = camCnt > 0 ? "direct" : "prêt";
  } else {
    // Secondary home (e.g. Hut): strictly isolated — NEVER show Bulle's telemetry!
    if (ha?.reachable && ha.power_w != null) {
      eVal = `${nf(Math.round(ha.power_w))} W`;
      eSub = "Home Assistant";
    } else {
      eVal = "À connecter";
      eSub = "Linky · HA";
    }
    if (ha?.reachable && ha.trackers.length > 0) {
      const homeCnt = ha.trackers.filter((t) => t.state === "home").length;
      nVal = `${homeCnt} / ${ha.trackers.length}`;
      nSub = "présents HA";
    } else {
      nVal = "À lier";
      nSub = "Réseau · HA";
    }
    if (ha?.reachable && ha.cameras.length > 0) {
      cVal = `${ha.cameras.length} cam.`;
      cSub = "via HA";
    } else {
      cVal = "0 flux";
      cSub = "prêt";
    }
  }

  const tiles: { id: Section; kbd: string; icon: string; title: string; color: string; val: string; sub: string }[] = [
    { id: "energy", kbd: "1", icon: "zap", title: "Énergie", color: eColor, val: eVal, sub: eSub },
    { id: "network", kbd: "2", icon: "shield", title: "Réseau & Sécu", color: nColor, val: nVal, sub: nSub },
    { id: "cameras", kbd: "3", icon: "cam", title: "Caméras", color: "var(--grd)", val: cVal, sub: cSub },
    { id: "domotique", kbd: "4", icon: "thermo", title: "Domotique", color: "var(--sand)", val: dVal, sub: dSub },
  ];

  document.getElementById("sb-nav")!.innerHTML = tiles.map((t) => `
    <button class="nav-tile" data-nav="${t.id}" style="--tc:${t.color}" ${S.section === t.id ? 'aria-current="page"' : ""}>
      <div class="nt-top">
        <span class="nt-title">${ic(t.icon, 15)}<span>${t.title}</span></span>
        <span class="nt-kbd">${t.kbd}</span>
      </div>
      <div class="nt-val"><span>${t.val}</span><small>${t.sub}</small></div>
    </button>
  `).join("");

  document.getElementById("sb-settings")!.setAttribute("aria-pressed", String(S.section === "settings"));
  const hNameEl = document.getElementById("sb-home-name");
  const hSubEl = document.getElementById("sb-home-sub");
  if (hNameEl) hNameEl.textContent = hCur ? hCur.name : "Bulle";
  if (hSubEl) {
    const tStr = wCur?.temp_c != null ? ` · ${nf(wCur.temp_c, 1)} °C` : "";
    hSubEl.textContent = `${hCur ? hCur.city : "Grenoble"}${tStr}`;
  }
  document.getElementById("sb-meta")!.textContent = S.userEmail || (isPrim ? "WireGuard · Enphase + Freebox" : `${hCur?.name || "Maison"} · ${hCur?.my_role || "owner"}`);

  const st = document.getElementById("st-pill")!;
  const txt = document.getElementById("st-txt")!;
  if (isPrim) {
    st.className = "sb-live " + (S.sseState === "live" ? "live" : S.sseState === "reconnecting" ? "warn" : "");
    if (snap) {
      if (snap.enphase.stale || snap.freebox.stale) st.className = "sb-live warn";
      txt.textContent = S.sseState === "live" ? `En direct · ${snap.paris_time}` : `Reconnexion · ${snap.paris_time}`;
    } else {
      txt.textContent = "Connexion…";
    }
  } else {
    st.className = "sb-live " + (ha?.reachable ? "live" : "");
    txt.textContent = ha?.reachable ? `HA connecté · ${snap?.paris_time || ""}` : `${hCur?.name || "Maison"} · prêt à lier`;
  }
}

/* ── Topbar ──────────────────────────────────────────────────────── */
function renderTopbar() {
  const tb = document.getElementById("topbar")!;
  if (S.section === "energy") {
    tb.innerHTML = `
      <div class="tb-title">${ic("zap", 15)}<span>Énergie &amp; Habitudes</span><small>Enphase · 9 micro-onduleurs</small></div>
      <div class="tb-r">
        ${renderWeatherPill()}
        <div class="seg"><button data-eunit="power" aria-pressed="${S.energyUnit === "power"}">kWh</button><button data-eunit="eur" aria-pressed="${S.energyUnit === "eur"}">Coût €</button></div>
        <div class="seg"><button data-emode="simple" aria-pressed="${S.energyMode === "simple"}">Simple</button><button data-emode="cons" aria-pressed="${S.energyMode === "cons"}">Consolidé</button></div>
        <div class="seg">${(["1h", "24h", "7d", "30d", "1y"] as const).map((k) => `<button data-tf="${k}" aria-pressed="${S.tf === k}">${k === "1y" ? "TOUT" : k.toUpperCase().replace("D", "J")}</button>`).join("")}</div>
      </div>`;
  } else if (S.section === "network") {
    const hosts = S.snap?.freebox.hosts ?? [];
    const active = hosts.filter((h) => h.active).length;
    const wifi = hosts.filter((h) => h.link_type.startsWith("Wi-Fi")).length;
    const eth = hosts.filter((h) => h.link_type.startsWith("Ethernet")).length;
    const susp = hosts.filter((h) => !h.trusted).length;
    tb.innerHTML = `
      <div class="tb-title">${ic("shield", 15)}<span>Réseau &amp; Sécurité</span><small>Freebox Pop · Wi-Fi + Switch</small></div>
      <div class="tb-r">
        ${renderWeatherPill()}
        <div class="seg sm"><button data-ntf="1h" aria-pressed="${S.netTf === "1h"}">1H</button><button data-ntf="24h" aria-pressed="${S.netTf === "24h"}">24H</button></div>
        <div class="seg sm">
          ${([["active", `Actifs ${active}`], ["all", `Tous ${hosts.length}`], ["wifi", `Wi-Fi ${wifi}`], ["eth", `Eth ${eth}`], ...(susp > 0 ? [["untrusted", `Suspects ${susp}`]] : [])] as [typeof S.lanFilter, string][])
            .map(([k, lbl]) => `<button data-lf="${k}" aria-pressed="${S.lanFilter === k}">${lbl}</button>`).join("")}
        </div>
      </div>`;
  } else if (S.section === "cameras") {
    tb.innerHTML = `<div class="tb-title">${ic("cam", 15)}<span>Caméras &amp; Sonnette</span><small>go2rtc local · RTSP · Blink</small></div><div class="tb-r">${renderWeatherPill()}</div>`;
  } else if (S.section === "domotique") {
    tb.innerHTML = `<div class="tb-title">${ic("thermo", 15)}<span>Domotique &amp; Climat</span><small>Nest, Clims, Capteurs &amp; Prises</small></div><div class="tb-r">${renderWeatherPill()}</div>`;
  } else {
    tb.innerHTML = `<div class="tb-title">${ic("sliders", 15)}<span>Paramètres</span><small>${esc(activeHome()?.name || "Bulle")} · Orgs, Tarifs Open Data &amp; Sources</small></div><div class="tb-r">${renderWeatherPill()}</div>`;
  }
}

/* ── Alert Strip ─────────────────────────────────────────────────── */
function renderAlertBar() {
  const el = document.getElementById("alert-bar")!;
  const hCur = activeHome();
  if (hCur && !hCur.is_primary) { el.innerHTML = ""; return; }
  const list = S.snap?.active_anomalies ?? [];
  if (!list.length) { el.innerHTML = ""; return; }
  el.innerHTML = list.slice(0, 3).map((a) => {
    const macMatch = a.kind === "new_mac" ? a.detail.match(/([0-9A-F]{2}(?::[0-9A-F]{2}){5})/i) : null;
    const trustBtn = macMatch ? `<button class="abtn ok" data-trust-mac="${macMatch[1]}">Faire confiance</button>` : "";
    return `<div class="alert-strip"><i class="adot"></i><b>${esc(a.title)}</b><span class="adet">${esc(a.detail)}</span>${trustBtn}<button class="abtn" data-ack-id="${a.id}">Acquitter</button></div>`;
  }).join("");
}

/* ── Compact Ortho Flow SVG ──────────────────────────────────────── */
function flowSVG(w: number, h: number, snap: TelemetrySnapshot): string {
  const en = snap.enphase;
  const prod = Math.max(0, en.production_w ?? 0), cons = Math.max(0, en.consumption_w ?? 0), net = en.net_w ?? cons - prod;
  const imp = Math.max(0, net), exp = Math.max(0, -net), cov = cons > 0 ? Math.min(100, (prod / cons) * 100) : 0;

  const P: string[] = [], T: string[] = [];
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

  const xL = w * 0.22, xR = w * 0.78, xm = w * 0.5;
  const yTop = 40, bw = Math.min(148, w * 0.48), bh = 42, yMid = h * 0.50, yBot = h - 34;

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
    txt(xL, 12, "middle", "SOLAIRE"), val(xL, 30, "middle", nf(Math.round(prod)), "W"),
    txt(xR, 12, "middle", exp >= 20 ? "EXPORT" : "RÉSEAU"), val(xR, 30, "middle", nf(Math.round(exp >= 20 ? exp : imp)), "W"),
    txt(xm, yMid - bh / 2 - 7, "middle", `MAISON · ${nf(cov, 0)}% SOL.`), val(xm, yMid + 7, "middle", nf(Math.round(cons)), "W", "fl-v fl-big"),
    txt(xL, yBot + 14, "middle", "ACTIF"), val(xL, yBot + 30, "middle", nf(Math.round(activeW)), "W"),
    txt(xR, yBot + 14, "middle", "TALON"), val(xR, yBot + 30, "middle", nf(Math.round(Math.min(cons, talonW))), "W"),
  );
  return `<svg viewBox="0 0 ${w} ${h}" role="img" aria-label="Flux temps réel">${P.join("")}${T.join("")}</svg>`;
}

/* ── Heatmap ─────────────────────────────────────────────────────── */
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

/* ── PAGE 1 · ÉNERGIE (4 KPI / 8+4 Courbe+Flux / 12 Heatmap) ─────── */
function renderEnergySimple(snap: TelemetrySnapshot, hist: HistoryResponse | null, heat: HeatmapResponse | null): string {
  const en = snap.enphase;
  const prod = en.production_w ?? 0, cons = en.consumption_w ?? 0, net = en.net_w ?? cons - prod;
  const cov = cons > 0 ? Math.min(100, (prod / cons) * 100) : 0, gridPct = 100 - cov;
  const solOn = prod >= 20, imp = net >= 20, exp = net <= -20;
  const habit = snap.habit;
  const lvl = habit.state === "unusual" ? ["Hors habitude", "var(--pk)", "14%"]
    : cons >= 3200 ? ["Élevée", "var(--pk)", "11%"]
    : cons >= 1000 ? ["Modérée", "var(--tx2)", "5%"] : ["Sobre", "var(--ok)", "10%"];
  const invs = en.inverters || [];
  const invNow = invs.reduce((s, v) => s + v.watts, 0), invMax = invs.reduce((s, v) => s + v.max_watts, 0);
  const pctW = (v: number, m: number) => `${Math.max(0, Math.min(100, (v / Math.max(1, m)) * 100)).toFixed(1)}%`;
  const meterMax = Math.max(6, Math.ceil((hist?.peak_val || 5) * 1.15));
  const usualKw = habit.usual_w != null ? habit.usual_w / 1000 : null;
  const energyAlerts = (snap.recent_anomalies || []).filter((a) => ["power_habit", "grid_voltage", "enphase_offline"].includes(a.kind));

  return `<div class="sv">
    <div class="tile" style="--c:var(--sol);--t:${solOn ? "12%" : "5%"};--o:${solOn ? 1 : 0.55}">
      <div class="cap2">${ic("sun", 14)}<span>Solaire</span><span class="state"><i></i>${solOn ? "Produit" : "Nuit"}</span></div>
      <div class="big">${big(prod)}<u>W</u></div>
      <div class="tline">Auj. <b>${nf(en.prod_today_kwh, 2)} kWh</b> · 7 j <b>${nf(en.prod_7d_kwh, 2)} kWh</b></div>
      <div class="tfoot">
        <div class="inv9">${invs.map((v) => `<i><b class="g" style="height:${pctW(v.max_watts, 230)}"></b>${v.watts > 0 ? `<b style="height:${pctW(v.watts, 230)}"></b>` : ""}</i>`).join("")}</div>
        <div class="mlbl"><span>${invs.length} panneaux</span><span>${solOn ? nf(invNow) + " W" : "pic " + nf(invMax) + " W"}</span></div>
      </div>
    </div>

    <div class="tile" style="--c:${lvl[1]};--t:${lvl[2]}">
      <div class="cap2">${ic("home", 14)}<span>Maison</span><span class="state"><i></i>${lvl[0]}</span></div>
      <div class="big">${big(cons)}<u>W</u></div>
      <div class="tline">${esc(habit.summary)}</div>
      <div class="tfoot">
        <div class="meter"><i style="width:${pctW(cons / 1000, meterMax)}"></i>${usualKw != null ? `<s style="left:${pctW(usualKw, meterMax)}"></s>` : ""}</div>
        <div class="mlbl"><span>${usualKw != null ? `hab. ${hh(habit.current_hour)}h : ${nf(usualKw, 1)} kW` : `profil ${habit.hours_collected}/${habit.required_hours} h`}</span><span>${nf(snap.hourly_cost_eur, 2)} €/h</span></div>
      </div>
    </div>

    <div class="tile" style="--c:${exp ? "var(--ok)" : "var(--grd)"};--t:${imp || exp ? "12%" : "5%"}">
      <div class="cap2">${ic("pylon", 14)}<span>Réseau EDF</span><span class="state"><i></i>${exp ? "Export" : imp ? "Import" : "Équilibre"}</span></div>
      <div class="big">${big(Math.abs(net))}<u>W</u></div>
      <div class="tline"><b>${nf(en.voltage_v, 1)} V</b> · <b>${nf(en.freq_hz, 2)} Hz</b> · PF <b>${nf(en.power_factor, 2)}</b></div>
      <div class="tfoot">
        <div class="split"><i style="flex:${Math.max(0.5, cov).toFixed(1)};background:var(--sol)"></i><i style="flex:${Math.max(0.5, gridPct).toFixed(1)};background:var(--grd)"></i></div>
        <div class="mlbl"><span>solaire ${nf(cov, 1)} %</span><span>réseau ${nf(gridPct, 1)} %</span></div>
      </div>
    </div>

    <div class="tile" style="--c:${snap.active_anomalies.length ? "var(--pk)" : "var(--ok)"};--t:10%">
      <div class="cap2">${ic("activity", 14)}<span>Coût &amp; Alertes</span><span class="state"><i></i>${snap.active_anomalies.length ? snap.active_anomalies.length + " alerte" : "Normal"}</span></div>
      <div class="big">${hist ? nf(hist.total_cost_eur, 2) : "—"}<u>€</u></div>
      <div class="tline">Éco. solaire <b>${hist ? nf(hist.solar_saved_eur, 2) + " €" : "—"}</b> · ${snap.tariff_slot}</div>
      <div class="tfoot">
        <div class="meter"><i style="width:${Math.min(100, Math.round((habit.hours_collected / Math.max(1, habit.required_hours)) * 100))}%"></i></div>
        <div class="mlbl"><span>${habit.ready ? "Habitudes actives" : `Apprentissage ${habit.hours_collected}/${habit.required_hours} h`}</span><span>${nf(snap.tariff_eur_kwh, 4)} €</span></div>
      </div>
    </div>

    <div class="sp s-8 band2">
      <div class="cap2">${ic("activity", 14)}<span>${hist?.unit === "kWh" ? "Énergie" : "Puissance"} · ${TF_LBL[S.tf]}</span>
        <span class="r">
          <span class="key" style="--c:var(--cons)"><i></i>Conso <b>${hist ? nf(hist.total_cons_kwh, S.tf === "1h" ? 2 : 1) + " kWh" : "—"}</b></span>
          <span class="key" style="--c:var(--sol)"><i></i>Solaire <b>${hist ? nf(hist.total_prod_kwh, 2) + " kWh" : "—"}</b></span>
          ${habit.ready && S.tf !== "30d" && S.tf !== "1y" ? `<span class="key" style="--c:var(--tx3)"><i class="dash"></i>Habitude</span>` : ""}
        </span>
      </div>
      <div class="chart" id="ch"></div>
    </div>

    <div class="sp s-4 band2">
      <div class="cap2">${ic("zap", 14)}<span>Flux &amp; Alertes</span><span class="r"><b>${snap.tariff_slot}</b> · ${nf(snap.hourly_cost_eur, 2)} €/h</span></div>
      <div class="flow-box" data-flow="simple" style="margin-top:4px"></div>
      <div class="subsec" style="margin-top:6px;padding-top:8px">
        <div class="subhd"><span>Historique alertes lissées</span><span>${energyAlerts.length ? energyAlerts.length + " réc." : "0 anomalie"}</span></div>
        <div class="rows">
          ${energyAlerts.slice(0, 2).map((a) => `<div class="row" style="grid-template-columns:46px minmax(0,1fr)"><span class="t">${fmtTime(a.ts)}</span><span class="nm">${esc(a.title)}</span></div>`).join("")
            || `<div class="lbl" style="padding:2px 0">Aucune dérive hors habitude · mode ${esc(snap.settings.alert_sensitivity)}</div>`}
        </div>
      </div>
    </div>

    <div class="sp s-12">
      <div class="cap2">${ic("layout", 14)}<span>Habitudes · 7 jours × 24 h</span>
        <span class="r">
          ${heat?.busiest_hour ? `<span>pic <b>${hh(heat.busiest_hour[0])}h</b> · ${nf(heat.busiest_hour[1], 1)} kW</span>` : ""}
          ${heat?.quietest_hour ? `<span>calme <b>${hh(heat.quietest_hour[0])}h</b> · ${nf(heat.quietest_hour[1], 1)} kW</span>` : ""}
          ${heatLegend(heat?.peak_thr_kw ?? 3.8)}
        </span>
      </div>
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
  const invs = en.inverters || [], N = 16;
  const invSeg = '<div class="seg9">' + invs.map((v) => {
    const on = Math.round((v.watts / 230) * N), mx = Math.max(0, Math.round((v.max_watts / 230) * N) - 1);
    return `<div><span class="w">${v.watts}</span><div class="col">${Array.from({ length: N }, (_, i) => `<i class="${i < on ? "on" : ""}${i === mx ? " mx" : ""}"></i>`).join("")}</div><span class="sn">${esc(v.sn)}</span></div>`;
  }).join("") + "</div>";
  const invTot = invs.reduce((a, b) => a + b.watts, 0), invMax = invs.reduce((a, b) => a + b.max_watts, 0);

  return `<div class="g a2">
    <div class="cell c-cons">${cap("01", "Consommation", esc(snap.paris_time))}<div class="rd">${big(cons)}<u>W</u></div><div class="rs">réseau <b>${nf(Math.round(net))} W</b> · solaire <b>${nf(cov, 1)} %</b> · <b>${nf(snap.hourly_cost_eur, 2)} €/h</b></div></div>
    <div class="cell c-sol">${cap("02", "Solaire")}<div class="rd md">${big(prod)}<u>W</u></div><div class="rs">auj. <b>${nf(en.prod_today_kwh, 2)}</b> · 7 j <b>${nf(en.prod_7d_kwh, 2)}</b> kWh</div></div>
    <div class="cell c-elec">${cap("03", "Télémétrie électrique", `conso vie <b>${nf(en.cons_lifetime_kwh, 0)} kWh</b>`)}<div class="el">${elec.map(([k, x, u]) => `<div><span class="k">${k}</span><span class="x">${x}<u>${u}</u></span></div>`).join("")}</div></div>
    <div class="cell c-flow">${cap("04", "Flux", `${esc(snap.tariff_slot)}`)}<div class="flow-box" data-flow="cons" style="margin-top:6px"></div></div>
    <div class="cell c-curve">${cap("05", "Puissance · " + TF_LBL[S.tf], hist && hist.peak_val > 0 ? `pic <b>${nf(hist.peak_val, 2)} ${hist.unit}</b>` : "")}<div class="chart" id="ch" style="margin-top:8px"></div></div>
    <div class="cell c-peaks peaks">${cap("06", "Pics & habitudes", snap.habit.ready ? "actif" : `${snap.habit.hours_collected}/${snap.habit.required_hours}h`)}<div class="rows scroll-y" style="margin-top:6px">${peaksRows}</div></div>
    <div class="cell c-heat">${cap("07", "Matrice 7 j × 24 h", heatLegend(heat?.peak_thr_kw ?? 3.8))}${heatmapHTML(heat)}</div>
    <div class="cell c-inv">${cap("08", "9 Micro-onduleurs", invTot > 0 ? `<b>${nf(invTot)} W</b>` : `max <b>${nf(invMax)} W</b>`)}${invSeg}</div>
  </div>`;
}

/* ── PAGE 2 · RÉSEAU & SÉCURITÉ (Exact same 4 / 8+4 / 12 layout!) ── */
function renderNetwork(snap: TelemetrySnapshot): string {
  const fbx = snap.freebox, sec = fbx.security, hosts = fbx.hosts || [];
  const active = hosts.filter((h) => h.active).length;
  const stations = fbx.wifi_stations || [];
  const ethActive = hosts.filter((h) => h.active && h.link_type.startsWith("Ethernet")).length;
  const avgRssi = stations.length ? Math.round(stations.reduce((a, b) => a + b.signal_dbm, 0) / stations.length) : null;
  const bwDown = fbx.connection?.bw_down_mbps ? `${Math.round(fbx.connection.bw_down_mbps / 1000)}G` : "—";
  const bwUp = fbx.connection?.bw_up_mbps ? `${Math.round(fbx.connection.bw_up_mbps)}M` : "—";
  const secColor = sec.untrusted_active > 0 ? "var(--pk)" : sec.score >= 90 ? "var(--ok)" : "var(--sol)";

  const q = S.lanSearch.trim().toLowerCase();
  const filtered = hosts.filter((h) => {
    if (S.lanFilter === "active" && !h.active) return false;
    if (S.lanFilter === "wifi" && !h.link_type.startsWith("Wi-Fi")) return false;
    if (S.lanFilter === "eth" && !h.link_type.startsWith("Ethernet")) return false;
    if (S.lanFilter === "priv" && !h.is_private_mac) return false;
    if (S.lanFilter === "untrusted" && h.trusted) return false;
    if (q && !(hostLabel(h) + " " + h.name + " " + h.ip + " " + h.mac + " " + h.vendor + " " + h.link_type).toLowerCase().includes(q)) return false;
    return true;
  });

  const checksHtml = (sec.checks || []).map((c) => `
    <div class="chk-row"><i class="chk-dot ${c.status}"></i><div><b>${esc(c.label)}</b><span>${esc(c.detail)}</span></div></div>`).join("");

  const swHtml = (fbx.switch_ports || []).map((p) => `
    <div class="sw-port ${p.link === "up" ? "up" : ""}">
      <div><b>${esc(p.name)}</b><span>${p.devices.length ? esc(p.devices.join(", ")) : "Libre"}</span></div>
      <span class="pill ${p.link === "up" ? "ok" : ""}">${p.speed ? p.speed + "M" : p.link.toUpperCase()}</span>
    </div>`).join("");

  // Combined clean timeline: LAN joins/leaves + security alerts
  const secAlerts = (snap.recent_anomalies || []).filter((a) => ["new_mac", "freebox_cpu", "freebox_upload", "freebox_offline"].includes(a.kind));
  const timelineRows = [
    ...secAlerts.map((a) => ({ ts: a.ts, badge: "Alerte", cls: "alert", title: a.title, meta: a.ack ? "acquittée" : "active" })),
    ...(snap.lan_events || []).map((e) => ({
      ts: e.ts,
      badge: e.event === "joined" ? "Arrivée" : e.event === "left" ? "Départ" : "Nouveau",
      cls: e.event === "new_device" ? "alert" : e.event === "joined" ? "ok" : "",
      title: e.name,
      meta: e.detail,
    })),
  ].sort((a, b) => b.ts - a.ts).slice(0, 8);

  const timelineHtml = timelineRows.map((r) => `
    <div class="row" style="grid-template-columns:44px 58px minmax(0,1fr)">
      <span class="t">${fmtTime(r.ts)}</span>
      <span><span class="pill ${r.cls}">${r.badge}</span></span>
      <span class="nm">${esc(r.title)}<small>${esc(r.meta)}</small></span>
    </div>`).join("") || `<div class="lbl" style="padding:6px 0">Aucun événement récent — les arrivées, départs et alertes s’afficheront ici.</div>`;

  return `<div class="sv">
    <div class="tile" style="--c:${secColor};--t:12%">
      <div class="cap2">${ic("shield", 14)}<span>Sécurité</span><span class="state"><i></i>${sec.untrusted_active > 0 ? sec.untrusted_active + " intrus" : "Protégé"}</span></div>
      <div class="big">${sec.score}<u>/ 100</u></div>
      <div class="tline"><b>${sec.untrusted_active}</b> intrus · DMZ <b>${sec.dmz_enabled ? "ON" : "OFF"}</b> · <b>${sec.port_forwards_count}</b> port</div>
      <div class="tfoot">
        <div class="meter"><i style="width:${sec.score}%"></i></div>
        <div class="mlbl"><span>${sec.double_nat_detected ? "NAT Deco .154" : "LAN direct"}</span><span>${hosts.length} connus</span></div>
      </div>
    </div>

    <div class="tile" style="--c:var(--grd);--t:10%">
      <div class="cap2">${ic("activity", 14)}<span>Fibre</span><span class="state"><i></i>${fbx.connection?.state === "up" ? "UP" : "OFF"}</span></div>
      <div class="big">${nf(fbx.connection?.rate_down_mbps, 1)}<u>Mb/s ↓</u></div>
      <div class="tline">Upload <b>${nf(fbx.connection?.rate_up_mbps, 2)} Mb/s</b> · <b>${bwDown}/${bwUp}</b></div>
      <div class="tfoot">
        <div class="mlbl"><span>↓ ${nf(fbx.connection?.bytes_down_gb, 0)} Go</span><span>↑ ${nf(fbx.connection?.bytes_up_gb, 0)} Go</span></div>
      </div>
    </div>

    <div class="tile" style="--c:var(--ok);--t:10%">
      <div class="cap2">${ic("wifi", 14)}<span>Appareils</span><span class="state"><i></i>${active} en ligne</span></div>
      <div class="big">${active}<u>/ ${hosts.length}</u></div>
      <div class="tline"><b>${stations.length}</b> Wi-Fi (${avgRssi != null ? avgRssi + " dBm" : "—"}) · <b>${ethActive}</b> Ethernet</div>
      <div class="tfoot">
        <div class="split"><i style="flex:${Math.max(1, active)};background:var(--ok)"></i><i style="flex:${Math.max(1, hosts.length - active)};background:var(--ln2)"></i></div>
        <div class="mlbl"><span>2.4 + 5 GHz</span><span>${sec.weak_signal_unknown} signal suspect</span></div>
      </div>
    </div>

    <div class="tile" style="--c:${(fbx.system?.temp_cpu ?? 0) >= snap.settings.alert_freebox_cpu_c ? "var(--pk)" : "var(--sand)"};--t:8%">
      <div class="cap2">${ic("server", 14)}<span>Freebox Pop</span><span class="state"><i></i>fw ${esc(fbx.system?.firmware || "—")}</span></div>
      <div class="big">${nf(fbx.system?.temp_cpu)}<u>°C CPU</u></div>
      <div class="tline">Boîtier <b>${nf(fbx.system?.temp_box)} °C</b> · <b>${nf(fbx.system?.fan_rpm)} rpm</b></div>
      <div class="tfoot">
        <div class="mlbl"><span>Uptime ${shortUptime(fbx.system?.uptime)}</span><span>${esc(fbx.connection?.ipv4 || "")}</span></div>
      </div>
    </div>

    <div class="sp s-8 band2">
      <div class="cap2">${ic("activity", 14)}<span>Activité Réseau &amp; Présence · ${S.netTf === "1h" ? "1 heure" : "24 h"}</span>
        <span class="r">
          <span class="key" style="--c:var(--grd)"><i></i>Débit ↓ Mb/s</span>
          <span class="key" style="--c:var(--ok)"><i></i>Appareils actifs</span>
        </span>
      </div>
      <div class="chart" id="ch-net"></div>
      <div class="sw-strip">${swHtml}</div>
    </div>

    <div class="sp s-4 band2">
      <div class="cap2">${ic("shield", 14)}<span>Alertes &amp; Historique Réseau</span></div>
      <div style="margin-top:6px">${checksHtml}</div>
      <div class="subsec" style="flex:1;min-height:0">
        <div class="subhd"><span>Journal présence &amp; alertes</span><span>SQLite</span></div>
        <div class="rows scroll-y">${timelineHtml}</div>
      </div>
    </div>

    <div class="sp s-12">
      <div class="cap2">${ic("layout", 14)}<span>Appareils du réseau (${filtered.length} / ${hosts.length})</span>
        <span class="r"><input class="search-inp" id="net-search" value="${esc(S.lanSearch)}" placeholder="Rechercher un appareil ou IP…" /></span>
      </div>
      <div style="overflow-x:auto">
        <table class="dt">
          <thead>
            <tr><th>Statut</th><th>Appareil</th><th>Connexion</th><th>IP</th><th>Activité</th><th>Confiance</th></tr>
          </thead>
          <tbody>
            ${filtered.map((h) => {
              const sig = h.signal_dbm != null ? ` · ${h.signal_dbm} dBm` : "";
              const conn = h.link_type ? `${esc(h.link_type)}${sig}` : esc(h.vendor || (h.is_private_mac ? "MAC privée" : "—"));
              return `<tr title="MAC ${esc(h.mac)} · ${esc(h.vendor || "Inconnu")}">
                <td><span class="pill ${!h.trusted ? "alert" : h.active ? "ok" : ""}">${!h.trusted ? "Suspect" : h.active ? "Actif" : "Veille"}</span></td>
                <td style="color:var(--tx);font-weight:600">${esc(hostLabel(h))}${h.note ? ` <span class="pill warn">${esc(h.note)}</span>` : ""}</td>
                <td class="m">${conn}</td>
                <td class="m">${esc(h.ip || "—")}</td>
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

/* ── PAGE 3 · CAMÉRAS & SONNETTE (4 / 8+4 / 12 layout) ──────────── */
function renderCameras(snap: TelemetrySnapshot): string {
  const ov = S.cameras;
  const cams = ov?.cameras ?? [];
  const g2 = ov?.go2rtc_online ?? snap.sources.go2rtc_online ?? false;
  const g2Ver = ov?.go2rtc_version ? `v${ov.go2rtc_version}` : "127.0.0.1:1984";
  const decoNat = snap.freebox.security?.double_nat_detected ?? true;
  const scan = S.camScan;
  const directCount = cams.filter((c) => c.local_direct).length;

  const haCams = activeHa()?.cameras ?? [];
  const hIdNow = activeHome()?.id || "bulle";
  const haCamCards = haCams.map((hc) => `<div class="cam-card">
    <div class="cam-head">
      <div><strong>${esc(hc.name)}</strong><span class="cam-loc">Home Assistant · ${esc(hc.state)}</span></div>
      <span class="pill ok">Hub haros</span>
    </div>
    <div class="cam-stage"><img class="cam-video" src="/api/homes/${encodeURIComponent(hIdNow)}/ha/camera/${encodeURIComponent(hc.entity_id)}?t=${Date.now()}" alt="${esc(hc.name)}" /></div>
    <div class="cam-foot">
      <span class="mono cam-src">${esc(hc.entity_id)}</span>
      <div class="cam-acts"><button class="btn sm" onclick="this.closest('.cam-card').querySelector('img').src='/api/homes/${encodeURIComponent(hIdNow)}/ha/camera/${encodeURIComponent(hc.entity_id)}?t='+Date.now()">Actualiser</button></div>
    </div>
  </div>`).join("");

  const camGridHtml = (cams.length || haCams.length)
    ? `<div class="cam-grid">${cams.map((c) => {
        const mode = S.camMode[c.id] || "mp4";
        const ts = Date.now();
        const media = mode === "mp4"
          ? `<video class="cam-video" autoplay muted playsinline controls poster="${esc(c.snapshot_url)}?t=${ts}" src="${esc(c.stream_mp4)}"></video>`
          : mode === "mjpeg"
          ? `<img class="cam-video" src="${esc(c.stream_mjpeg)}" alt="${esc(c.name)}" />`
          : `<img class="cam-video" src="${esc(c.snapshot_url)}?t=${ts}" alt="${esc(c.name)}" />`;
        return `<div class="cam-card">
          <div class="cam-head">
            <div>
              <strong>${esc(c.name)}</strong>
              <span class="cam-loc">${esc(c.location)} · ${esc(c.kind.toUpperCase())}</span>
            </div>
            <span class="pill ${c.local_direct ? "ok" : "warn"}">${c.local_direct ? "Direct local" : "Cloud"}</span>
          </div>
          <div class="cam-stage">${media}</div>
          <div class="cam-foot">
            <span class="mono cam-src" title="${esc(c.source_masked)}">${esc(c.source_masked)}</span>
            <div class="cam-acts">
              <button class="btn sm ${mode === "mp4" ? "pri" : ""}" data-cam-mode="${esc(c.id)}:mp4">MP4</button>
              <button class="btn sm ${mode === "mjpeg" ? "pri" : ""}" data-cam-mode="${esc(c.id)}:mjpeg">MJPEG</button>
              <button class="btn sm ${mode === "snap" ? "pri" : ""}" data-cam-mode="${esc(c.id)}:snap">Photo</button>
              <button class="btn sm" data-cam-del="${esc(c.id)}">Suppr.</button>
            </div>
          </div>
        </div>`;
      }).join("")}${haCamCards}</div>`
    : `<div class="slot-grid" style="margin-top:8px">
        <div class="slot-card" style="--c:var(--ok)">
          <h3>${ic("cam", 15)}<span>Flux direct 100 % local (zéro cloud)</span></h3>
          <p><strong>TP-Link Tapo, Reolink, UniFi, Hikvision, Dahua, RTSP/ONVIF :</strong> flux tiré en direct sur le LAN via WireGuard + <code>go2rtc</code>, servi ici en HTTPS privé.</p>
          <div class="slot-foot"><span>go2rtc ${esc(g2Ver)}</span><span class="pill ${g2 ? "ok" : "warn"}">${g2 ? "Prêt" : "Hors ligne"}</span></div>
        </div>
        <div class="slot-card" style="--c:var(--grd)">
          <h3>${ic("bell", 15)}<span>Blink &amp; Google Nest (API cloud requise)</span></h3>
          <p>Blink (batterie) et Nest ne publient <strong>pas de flux RTSP local</strong>. Ils passent par leur API officielle/communautaire (<code>blinkpy</code> 2FA / Google SDM 5 $).</p>
          <div class="slot-foot"><span>Snapshots &amp; alertes</span><button class="btn sm pri" data-start-flow="blink|Amazon Blink (Caméras & Sonnette)">Connecter Blink</button></div>
        </div>
      </div>`;

  const scanHtml = scan
    ? `<div class="sp s-12">
        <div class="cap2">${ic("search", 14)}<span>Résultat du scan local (${esc(scan.subnet)} · ${scan.scanned_hosts} hôtes actifs)</span><span class="r">${scan.findings.length} détecté(s)</span></div>
        ${scan.deco_nat_warning ? `<div class="scan-note warn"><strong>TP-Link Deco M4R détecté en mode Routeur NAT :</strong> les caméras et objets connectés sur le Wi-Fi Deco (<code>192.168.x.x</code>) sont masqués. Passez le Deco en mode <strong>Point d’accès (AP)</strong> dans l’app TP-Link Deco puis relancez le scan.</div>` : ""}
        ${scan.findings.length
          ? `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Appareil</th><th>IP LAN</th><th>Ports ouverts</th><th>Type &amp; Flux direct</th><th>Diagnostic</th><th></th></tr></thead><tbody>
              ${scan.findings.map((f) => `<tr>
                <td><strong>${esc(f.name)}</strong><div class="sub">${esc(f.vendor || f.mac)}</div></td>
                <td class="mono">${esc(f.ip)}</td>
                <td class="mono">${f.open_ports.length ? f.open_ports.join(", ") : "—"}</td>
                <td><span class="pill ${f.direct_stream_possible ? "ok" : "warn"}">${esc(f.detected_role)}</span></td>
                <td>${esc(f.note)}</td>
                <td>${f.suggested_url ? `<button class="btn sm pri" data-fill-cam="${esc(f.name)}|${esc(f.suggested_kind)}|${esc(f.suggested_url)}">Pré-remplir</button>` : ""}</td>
              </tr>`).join("")}
            </tbody></table></div>`
          : `<div class="lbl" style="margin-top:8px">Aucune caméra IP avec port RTSP/ONVIF (554, 2020, 8000) trouvée sur les ${scan.scanned_hosts} appareils visibles sur 192.168.1.x.</div>`}
      </div>`
    : (decoNat
        ? `<div class="sp s-12">
            <div class="cap2">${ic("wifi", 14)}<span>Découverte automatique des caméras sur le réseau</span><span class="r">192.168.1.0/24</span></div>
            <div class="scan-note warn"><strong>Action recommandée :</strong> vos caméras / sonnette sont probablement sur le Wi-Fi <code>deco_M4R</code> (NAT <code>192.168.x.x</code>). Dans l’app <strong>TP-Link Deco</strong> → <em>Plus → Avancé → Mode de fonctionnement → Point d’accès</em>, puis cliquez sur <strong>Scanner le LAN</strong> ci-dessus.</div>
          </div>`
        : "");

  return `<div class="sv">
    <div class="tile" style="--c:var(--ok);--t:10%">
      <div class="cap2">${ic("server", 14)}<span>Relais local go2rtc</span><span class="state ${g2 ? "" : "warn"}"><i></i>${g2 ? "Actif" : "Arrêté"}</span></div>
      <div class="big">${g2 ? "Local" : "Off"}</div>
      <div class="tline">RTSP · Tapo · ONVIF · MJPEG · MP4</div>
      <div class="tfoot"><div class="mlbl"><span>Sur haros via WireGuard</span><span class="mono">${esc(g2Ver)}</span></div></div>
    </div>
    <div class="tile" style="--c:var(--grd);--t:10%">
      <div class="cap2">${ic("cam", 14)}<span>Caméras configurées</span><span class="state"><i></i>${cams.length > 0 ? "En ligne" : "Prêt"}</span></div>
      <div class="big">${cams.length}<u>flux</u></div>
      <div class="tline">${directCount} direct(s) LAN · ${cams.length - directCount} autre(s)</div>
      <div class="tfoot"><div class="mlbl"><span>Zéro port exposé</span><span>Proxy Rust</span></div></div>
    </div>
    <div class="tile" style="--c:var(--sol);--t:8%">
      <div class="cap2">${ic("search", 14)}<span>Découverte LAN</span><span class="state ${decoNat ? "warn" : ""}"><i></i>${decoNat ? "NAT Deco" : "Visible"}</span></div>
      <div class="big">${snap.freebox.hosts.filter((h) => h.active).length}<u>actifs</u></div>
      <div class="tline">${decoNat ? "Deco .154 masque 192.168.x.x" : "Tous les hôtes sur 192.168.1.x"}</div>
      <div class="tfoot"><div class="mlbl"><span>Ports 554 · 2020 · 8000</span><span>Auto-scan</span></div></div>
    </div>
    <div class="tile" style="--c:var(--sand);--t:8%">
      <div class="cap2">${ic("shield", 14)}<span>Accès privé</span><span class="state"><i></i>Actif</span></div>
      <div class="big">OTP</div>
      <div class="tline">Cloudflare Access · 6 emails</div>
      <div class="tfoot"><div class="mlbl"><span>Chiffré bout-en-bout</span><span>100 % privé</span></div></div>
    </div>

    <div class="sp s-8">
      <div class="cap2">
        ${ic("cam", 14)}<span>Flux caméras locaux &amp; directs</span>
        <span class="r" style="display:flex;gap:8px;align-items:center">
          <button class="btn sm pri" id="scan-lan-btn" ${S.camScanning ? "disabled" : ""}>${S.camScanning ? "Scan en cours…" : "Scanner le LAN"}</button>
        </span>
      </div>
      ${camGridHtml}
    </div>

    <div class="sp s-4">
      <div class="cap2">${ic("sliders", 14)}<span>Ajouter un flux local</span></div>
      <div class="cam-form">
        <div class="fgrid" style="margin-top:8px">
          <div class="fld"><label>Nom</label><input id="cam-name" type="text" placeholder="Entrée / Jardin" /></div>
          <div class="fld"><label>Zone</label><input id="cam-loc" type="text" value="Extérieur" /></div>
        </div>
        <div class="fld" style="margin-top:8px">
          <label>Protocole</label>
          <select id="cam-kind">
            <option value="rtsp">RTSP direct (Tapo / Reolink / UniFi / IP)</option>
            <option value="tapo">TP-Link Tapo natif (tapo://)</option>
            <option value="onvif">ONVIF local (onvif://)</option>
            <option value="mjpeg">HTTP / MJPEG / Snapshot</option>
          </select>
        </div>
        <div class="fld" style="margin-top:8px">
          <label>URL source locale (LAN 192.168.1.x)</label>
          <input id="cam-url" type="text" placeholder="rtsp://user:pass@192.168.1.42:554/stream1" />
        </div>
        <div style="margin-top:10px;display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <button class="btn pri" id="add-cam-btn">Connecter le flux</button>
          <span class="dr-msg" id="cam-msg"></span>
        </div>
        <div class="lbl" style="margin-top:10px;font-size:11px;line-height:1.45">
          <strong>Exemples locaux :</strong><br/>
          Tapo : <code>rtsp://compte:mdp@192.168.1.X:554/stream1</code><br/>
          Reolink : <code>rtsp://admin:mdp@192.168.1.X:554/h264Preview_01_main</code>
        </div>
      </div>
    </div>

    ${scanHtml}
  </div>`;
}

async function fetchCameras() {
  const res = await fetch("/api/cameras").then((r) => r.json()).catch(() => null);
  if (res) S.cameras = res;
}

function bindCamerasEvents() {
  bindFlowTriggers();
  document.getElementById("scan-lan-btn")?.addEventListener("click", async () => {
    S.camScanning = true;
    render(true);
    const res = await fetch("/api/cameras/scan", { method: "POST" }).then((r) => r.json()).catch(() => null);
    S.camScanning = false;
    if (res) S.camScan = res;
    render(true);
  });

  document.getElementById("add-cam-btn")?.addEventListener("click", async () => {
    const name = (document.getElementById("cam-name") as HTMLInputElement).value.trim();
    const location = (document.getElementById("cam-loc") as HTMLInputElement).value.trim() || "Extérieur";
    const kind = (document.getElementById("cam-kind") as HTMLSelectElement).value;
    const source_url = (document.getElementById("cam-url") as HTMLInputElement).value.trim();
    const msg = document.getElementById("cam-msg")!;
    if (!name || !source_url) { msg.textContent = "Nom et URL requis"; return; }
    msg.textContent = "Connexion…";
    const r = await fetch("/api/cameras", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, location, kind, source_url }),
    });
    if (r.ok) {
      await fetchCameras();
      render(true);
    } else {
      const err = await r.json().catch(() => ({ error: "Erreur" }));
      msg.textContent = err.error || "Erreur";
    }
  });

  document.querySelectorAll<HTMLButtonElement>("[data-cam-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const [id, mode] = btn.dataset.camMode!.split(":");
      S.camMode[id] = mode as "mp4" | "mjpeg" | "snap";
      render(true);
    });
  });

  document.querySelectorAll<HTMLButtonElement>("[data-cam-del]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.camDel!;
      await fetch(`/api/cameras/${encodeURIComponent(id)}`, { method: "DELETE" });
      await fetchCameras();
      render(true);
    });
  });

  document.querySelectorAll<HTMLButtonElement>("[data-fill-cam]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const [name, kind, url] = btn.dataset.fillCam!.split("|");
      const nEl = document.getElementById("cam-name") as HTMLInputElement | null;
      const kEl = document.getElementById("cam-kind") as HTMLSelectElement | null;
      const uEl = document.getElementById("cam-url") as HTMLInputElement | null;
      if (nEl) nEl.value = name;
      if (kEl && ["rtsp", "tapo", "onvif", "mjpeg"].includes(kind)) kEl.value = kind;
      if (uEl) { uEl.value = url; uEl.focus(); }
    });
  });
}

/* ── PAGE 4 · DOMOTIQUE & CLIMAT (Zero-Touch HA Hub + Catalog) ──── */
const HA_CATALOG: { handler: string; name: string; sub: string; cat: string }[] = [
  { handler: "blink", name: "Amazon Blink", sub: "Caméras & sonnette (2FA)", cat: "Caméras" },
  { handler: "melcloud", name: "Mitsubishi MELCloud", sub: "Clims & PAC Wi-Fi", cat: "Climat" },
  { handler: "overkiz", name: "Atlantic / Somfy / Cozytouch", sub: "Clims, radiateurs, volets", cat: "Climat" },
  { handler: "tuya", name: "Tuya / SmartLife", sub: "Clims, prises & capteurs", cat: "Climat" },
  { handler: "daikin", name: "Daikin", sub: "Clims Wi-Fi locales", cat: "Climat" },
  { handler: "tplink", name: "TP-Link Tapo / Kasa", sub: "Caméras & prises conso", cat: "Prises" },
  { handler: "hue", name: "Philips Hue", sub: "Éclairage & pont local", cat: "Éclairage" },
  { handler: "nuki", name: "Nuki Smart Lock", sub: "Serrure connectée", cat: "Sécurité" },
  { handler: "shelly", name: "Shelly", sub: "Prises & compteurs", cat: "Énergie" },
  { handler: "reolink", name: "Reolink", sub: "Caméras & sonnettes IP", cat: "Caméras" },
  { handler: "netatmo", name: "Netatmo", sub: "Thermostat & météo", cat: "Climat" },
  { handler: "tado", name: "Tado°", sub: "Thermostats intelligents", cat: "Climat" },
];

function renderDomotique(): string {
  const h = activeHome();
  const hName = h?.name || "Bulle";
  const ha = activeHa();
  const canCtrl = !h || h.my_role === "owner" || h.my_role === "admin";
  const climbs = ha?.climates ?? [];
  const swl = ha?.switches_lights ?? [];
  const locks = ha?.locks ?? [];
  const sensors = ha?.sensors ?? [];
  const integs = ha?.integrations ?? [];
  const onCount = swl.filter((x) => x.state === "on").length;
  const lockedCount = locks.filter((x) => x.state === "locked").length;
  const firstClim = climbs[0];
  const hasDevices = climbs.length + swl.length + locks.length + sensors.length > 0;

  const catalogHtml = `
    <div class="sp s-12">
      <div class="cap2">
        ${ic("plug", 14)}<span>Ajouter un équipement dans ${esc(hName)} (2 500+ drivers Home Assistant intégrés — zéro compte HA requis)</span>
        <span class="r" style="display:flex;gap:6px;align-items:center">
          <input id="custom-ha-domain" class="cat-inp" type="text" placeholder="Autre driver (ex: sensibo, sonos, ring…)" />
          <button class="btn sm pri" id="custom-ha-go" ${!canCtrl ? "disabled" : ""}>Connecter</button>
        </span>
      </div>
      <div class="cat-grid">
        ${HA_CATALOG.map((it) => `
          <button class="cat-card" type="button" data-start-flow="${esc(it.handler)}|${esc(it.name)}" ${!canCtrl ? "disabled" : ""}>
            <div class="cat-top"><strong>${esc(it.name)}</strong><span class="cat-tag">${esc(it.cat)}</span></div>
            <div class="cat-sub">${esc(it.sub)}</div>
          </button>`).join("")}
      </div>
      ${integs.length ? `
        <div class="lin-subcap" style="margin-top:16px"><span>Intégrations actives sur ${esc(hName)} (${integs.length})</span></div>
        <div class="lin-group">
          ${integs.map((ig) => `<div class="lin-row">
            <div class="lin-k"><strong>${esc(ig.title)}</strong><span class="mono">${esc(ig.domain)} · isolé sur ${esc(hName)}</span></div>
            <div class="lin-v">
              <span class="pill ok">Connecté</span>
              ${canCtrl ? `<button class="btn sm ghost-del" data-del-integ="${esc(ig.entry_id)}">Déconnecter</button>` : ""}
            </div>
          </div>`).join("")}
        </div>` : ""}
    </div>`;

  const liveBlock = hasDevices
    ? `<div class="sp s-8">
        <div class="cap2">${ic("sliders", 14)}<span>Pilotage en direct — ${esc(hName)}</span><span class="r"><button class="btn sm" id="ha-refresh-btn">Actualiser</button></span></div>
        ${climbs.length ? `
          <div class="lin-subcap" style="margin-top:10px"><span>Climatisation &amp; Thermostats (${climbs.length})</span></div>
          <div class="ha-grid">${climbs.map((c) => `
            <div class="ha-card">
              <div class="ha-top"><strong>${esc(c.name)}</strong><span class="pill ${c.state !== "off" ? "ok" : ""}">${esc(c.state)}</span></div>
              <div class="ha-temp">${c.current_temp != null ? `${nf(c.current_temp, 1)} °C` : "—"} <small>cible ${c.target_temp != null ? `${nf(c.target_temp, 1)} °C` : "—"}</small></div>
              ${canCtrl && c.target_temp != null ? `<div class="ha-acts">
                <button class="btn sm" data-ha-temp="${esc(c.entity_id)}|${(c.target_temp - 0.5).toFixed(1)}">− 0,5°</button>
                <button class="btn sm" data-ha-temp="${esc(c.entity_id)}|${(c.target_temp + 0.5).toFixed(1)}">+ 0,5°</button>
                <button class="btn sm" data-ha-hvac="${esc(c.entity_id)}|${c.state === "off" ? "heat" : "off"}">${c.state === "off" ? "Allumer" : "Éteindre"}</button>
              </div>` : ""}
            </div>`).join("")}</div>` : ""}
        ${locks.length ? `
          <div class="lin-subcap" style="margin-top:12px"><span>Serrures connectées (${locks.length})</span></div>
          <div class="ha-grid">${locks.map((l) => `
            <div class="ha-card">
              <div class="ha-top"><strong>${esc(l.name)}</strong><span class="pill ${l.state === "locked" ? "ok" : "warn"}">${l.state === "locked" ? "Verrouillée" : esc(l.state)}</span></div>
              ${canCtrl ? `<div class="ha-acts" style="margin-top:8px">
                <button class="btn sm ${l.state === "locked" ? "" : "pri"}" data-ha-lock="${esc(l.entity_id)}|${l.state === "locked" ? "unlock" : "lock"}">${l.state === "locked" ? "Déverrouiller" : "Verrouiller"}</button>
              </div>` : ""}
            </div>`).join("")}</div>` : ""}
        ${swl.length ? `
          <div class="lin-subcap" style="margin-top:12px"><span>Lumières &amp; Prises (${onCount}/${swl.length} allumées)</span></div>
          <div class="ha-grid">${swl.slice(0, 24).map((x) => `
            <div class="ha-card compact">
              <div class="ha-top">
                <div style="min-width:0"><strong style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;display:block">${esc(x.name)}</strong><span class="dev-meta">${esc(x.domain)}${x.brightness_pct != null ? ` · ${x.brightness_pct} %` : ""}</span></div>
                ${canCtrl
                  ? `<button class="btn sm ${x.state === "on" ? "pri" : ""}" data-ha-toggle="${esc(x.domain)}|${esc(x.entity_id)}">${x.state === "on" ? "ON" : "OFF"}</button>`
                  : `<span class="pill ${x.state === "on" ? "ok" : ""}">${esc(x.state.toUpperCase())}</span>`}
              </div>
            </div>`).join("")}</div>` : ""}
      </div>
      <div class="sp s-4">
        <div class="cap2">${ic("gauge", 14)}<span>Capteurs (${sensors.length})</span></div>
        <div class="rows scroll-y" style="margin-top:8px;max-height:420px">
          ${sensors.slice(0, 30).map((s) => `<div class="row"><span>${esc(s.name)}</span><strong class="mono">${esc(s.state)}${s.unit ? ` ${esc(s.unit)}` : ""}</strong></div>`).join("") || `<div class="lbl">Aucun capteur actif.</div>`}
        </div>
      </div>`
    : "";

  return `<div class="sv">
    <div class="tile" style="--c:var(--ok);--t:10%">
      <div class="cap2">${ic("server", 14)}<span>Moteur intégré</span><span class="state ${ha?.reachable ? "" : "warn"}"><i></i>${ha?.reachable ? "Actif" : "Init"}</span></div>
      <div class="big">${ha?.reachable ? "Prêt" : "…"}</div>
      <div class="tline">HA Core ${esc(ha?.version || "2026")} sur haros · zéro login</div>
      <div class="tfoot"><div class="mlbl"><span>Session unique OTP</span><span>${integs.length} liée(s)</span></div></div>
    </div>
    <div class="tile" style="--c:var(--sand);--t:10%">
      <div class="cap2">${ic("thermo", 14)}<span>Climat &amp; Nest</span><span class="state"><i></i>${climbs.length ? "Actif" : "Prêt"}</span></div>
      <div class="big">${firstClim?.current_temp != null ? nf(firstClim.current_temp, 1) : "--.-"}<u>°C</u></div>
      <div class="tline">${climbs.length ? `${climbs.length} zone(s) · cible ${firstClim?.target_temp ?? "—"} °C` : "MELCloud · Daikin · Tuya · Overkiz"}</div>
      <div class="tfoot"><div class="mlbl"><span>${esc(hName)}</span><span>${canCtrl ? "Pilotage ON" : "Lecture"}</span></div></div>
    </div>
    <div class="tile" style="--c:var(--sol);--t:10%">
      <div class="cap2">${ic("plug", 14)}<span>Lumières &amp; Prises</span><span class="state"><i></i>${onCount > 0 ? `${onCount} ON` : "Calme"}</span></div>
      <div class="big">${onCount}<u>/ ${swl.length}</u></div>
      <div class="tline">Hue · Tapo · Shelly · SmartLife</div>
      <div class="tfoot"><div class="mlbl"><span>Contrôle direct</span><span>1 clic</span></div></div>
    </div>
    <div class="tile" style="--c:var(--grd);--t:8%">
      <div class="cap2">${ic("shield", 14)}<span>Serrures &amp; Capteurs</span><span class="state"><i></i>${ha?.total_entities ? "Live" : "Prêt"}</span></div>
      <div class="big">${locks.length + sensors.length}<u>ent.</u></div>
      <div class="tline">${locks.length ? `${lockedCount}/${locks.length} serr. fermées` : "Nuki · Ouvertures · Températures"}</div>
      <div class="tfoot"><div class="mlbl"><span>Isolé par maison</span><span>${esc(hName)}</span></div></div>
    </div>
    ${liveBlock}
    ${catalogHtml}
  </div>`;
}

function renderFlowStepModal() {
  const fl = S.activeFlow;
  const modal = document.getElementById("flow-modal");
  if (!fl || !modal) return;
  modal.hidden = false;
  const step = fl.step;
  const titleEl = document.getElementById("fl-title")!;
  const descEl = document.getElementById("fl-desc")!;
  const fieldsEl = document.getElementById("fl-fields")!;
  const msgEl = document.getElementById("fl-msg")!;
  const submitBtn = document.getElementById("fl-submit") as HTMLButtonElement;

  titleEl.textContent = `Connecter ${fl.label} → ${activeHome()?.name || "Maison"}`;
  msgEl.textContent = "";

  if (step.type === "abort") {
    descEl.textContent = `Configuration interrompue (${step.reason || "non supporté ou déjà configuré"}).`;
    fieldsEl.innerHTML = "";
    submitBtn.hidden = true;
    return;
  }
  if (step.type === "external") {
    descEl.innerHTML = `Ce service utilise OAuth externe. Ouvrez le lien ci-dessous pour autoriser l'accès :`;
    fieldsEl.innerHTML = `<a class="btn pri" href="${esc(step.url || "#")}" target="_blank" rel="noopener">Autoriser sur le site externe ↗</a>`;
    submitBtn.hidden = true;
    return;
  }

  submitBtn.hidden = false;
  submitBtn.disabled = false;
  submitBtn.textContent = step.step_id === "2fa" ? "Valider le code 2FA" : "Connecter";

  const stepHint = step.step_id === "2fa"
    ? "Saisissez le code de vérification (PIN) reçu par email ou SMS."
    : `Étape "${step.step_id || "config"}" — vos identifiants restent chiffrés localement sur haros.`;
  descEl.textContent = stepHint;

  const errs = step.errors || {};
  const errSummary = Object.entries(errs).map(([k, v]) => `${k}: ${v}`).join(" · ");
  if (errSummary) {
    msgEl.innerHTML = `<span style="color:var(--al)">${esc(errSummary)}</span>`;
  }

  const schema: any[] = Array.isArray(step.data_schema) ? step.data_schema : [];
  if (!schema.length) {
    fieldsEl.innerHTML = `<div class="lbl">Aucun champ requis pour cette étape. Cliquez sur <strong>Connecter</strong> pour valider.</div>`;
    return;
  }

  fieldsEl.innerHTML = schema.map((f) => {
    const name = String(f.name || "");
    const label = name.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
    const defVal = f.default ?? f.description?.suggested_value ?? "";
    const isSecret = Boolean(f.secret) || /pass|token|secret|key|pin/i.test(name);
    if (f.type === "select" && Array.isArray(f.options)) {
      return `<div class="fld"><label>${esc(label)}</label><select data-fl-field="${esc(name)}" data-fl-type="string">
        ${f.options.map((opt: any) => {
          const val = Array.isArray(opt) ? opt[0] : (typeof opt === "object" ? opt.value : opt);
          const lbl = Array.isArray(opt) ? opt[1] : (typeof opt === "object" ? opt.label : opt);
          return `<option value="${esc(String(val))}" ${String(val) === String(defVal) ? "selected" : ""}>${esc(String(lbl))}</option>`;
        }).join("")}
      </select></div>`;
    }
    if (f.type === "boolean") {
      return `<label class="chk" style="margin:4px 0"><input type="checkbox" data-fl-field="${esc(name)}" data-fl-type="boolean" ${defVal ? "checked" : ""} /> ${esc(label)}</label>`;
    }
    const itype = isSecret ? "password" : (f.type === "integer" || f.type === "float" ? "number" : "text");
    return `<div class="fld"><label>${esc(label)}${f.required ? " *" : ""}</label><input type="${itype}" data-fl-field="${esc(name)}" data-fl-type="${esc(String(f.type || "string"))}" value="${esc(String(defVal))}" autocomplete="off" /></div>`;
  }).join("");
}

async function openHaFlow(handler: string, label: string) {
  const hid = activeHome()?.id || "bulle";
  const modal = document.getElementById("flow-modal")!;
  modal.hidden = false;
  document.getElementById("fl-title")!.textContent = `Chargement ${label}…`;
  document.getElementById("fl-desc")!.textContent = "Initialisation du module sur le moteur Home Assistant de haros…";
  document.getElementById("fl-fields")!.innerHTML = "";
  document.getElementById("fl-msg")!.textContent = "";
  (document.getElementById("fl-submit") as HTMLButtonElement).hidden = true;

  const r = await fetch(`/api/homes/${encodeURIComponent(hid)}/ha/flow/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ handler }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || !data.flow_id) {
    document.getElementById("fl-desc")!.textContent = data.error || "Impossible d'ouvrir ce module.";
    return;
  }
  S.activeFlow = { homeId: hid, flowId: data.flow_id, handler, label, step: data };
  renderFlowStepModal();
}

function bindFlowTriggers() {
  document.querySelectorAll<HTMLButtonElement>("[data-start-flow]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const [handler, label] = btn.dataset.startFlow!.split("|");
      openHaFlow(handler, label || handler);
    });
  });
}

function bindDomotiqueEvents() {
  const h = activeHome();
  const hid = h?.id || "bulle";
  bindFlowTriggers();

  document.getElementById("custom-ha-go")?.addEventListener("click", () => {
    const val = (document.getElementById("custom-ha-domain") as HTMLInputElement | null)?.value.trim();
    if (val) openHaFlow(val, val);
  });
  document.getElementById("ha-refresh-btn")?.addEventListener("click", () => fetchHomeHa(hid));

  document.querySelectorAll<HTMLButtonElement>("[data-del-integ]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const eid = btn.dataset.delInteg!;
      btn.disabled = true;
      await fetch(`/api/homes/${encodeURIComponent(hid)}/ha/integrations/${encodeURIComponent(eid)}`, { method: "DELETE" });
      await fetchHomeHa(hid);
    });
  });

  document.querySelectorAll<HTMLButtonElement>("[data-ha-toggle]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const [domain, entity_id] = btn.dataset.haToggle!.split("|");
      btn.disabled = true;
      await fetch(`/api/homes/${encodeURIComponent(hid)}/ha/service`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ domain, service: "toggle", entity_id }),
      });
      setTimeout(() => fetchHomeHa(hid), 400);
    });
  });
  document.querySelectorAll<HTMLButtonElement>("[data-ha-lock]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const [entity_id, service] = btn.dataset.haLock!.split("|");
      btn.disabled = true;
      await fetch(`/api/homes/${encodeURIComponent(hid)}/ha/service`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ domain: "lock", service, entity_id }),
      });
      setTimeout(() => fetchHomeHa(hid), 600);
    });
  });
  document.querySelectorAll<HTMLButtonElement>("[data-ha-temp]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const [entity_id, tempStr] = btn.dataset.haTemp!.split("|");
      await fetch(`/api/homes/${encodeURIComponent(hid)}/ha/service`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ domain: "climate", service: "set_temperature", entity_id, data: { temperature: parseFloat(tempStr) } }),
      });
      setTimeout(() => fetchHomeHa(hid), 500);
    });
  });
  document.querySelectorAll<HTMLButtonElement>("[data-ha-hvac]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const [entity_id, hvac_mode] = btn.dataset.haHvac!.split("|");
      await fetch(`/api/homes/${encodeURIComponent(hid)}/ha/service`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ domain: "climate", service: "set_hvac_mode", entity_id, data: { hvac_mode } }),
      });
      setTimeout(() => fetchHomeHa(hid), 500);
    });
  });
}

async function fetchAccessEmails() {
  S.accessLoading = true;
  S.accessError = null;
  try {
    const r = await fetch("/api/access/emails");
    const data = await r.json().catch(() => null);
    if (r.ok && data) S.accessEmails = data;
    else S.accessError = data?.error || "Impossible de lire la liste Cloudflare Access.";
  } catch {
    S.accessError = "Erreur réseau Cloudflare Access.";
  } finally {
    S.accessLoading = false;
  }
}

function renderSettingsPage(snap: TelemetrySnapshot): string {
  const st = snap.settings;
  const hosts = snap.freebox.hosts || [];
  const tab = S.settingsTab;
  const linkyDone = Boolean(snap.sources.linky_last_import || snap.sources.enphase_csv_last_import) || snap.habit.ready;
  const decoNat = snap.freebox.security?.double_nat_detected ?? false;
  const activeCount = hosts.filter((h) => h.active).length;
  const emailCount = S.accessEmails?.emails.length ?? 0;

  const navItems: { id: typeof S.settingsTab; icon: string; label: string; meta: string; dot: "ok" | "warn" | "none" }[] = [
    { id: "access", icon: "shield", label: "Accès & Famille", meta: emailCount ? `${emailCount}` : "OTP", dot: "ok" },
    { id: "energy", icon: "sliders", label: "Tarifs & Alertes", meta: st.tariff_mode === "hphc" ? "HP/HC" : "Base", dot: "ok" },
    { id: "linky", icon: "zap", label: "Historique Énergie", meta: linkyDone ? "Actif" : "À faire", dot: linkyDone ? "ok" : "warn" },
    { id: "sources", icon: "server", label: "Sources & Réseau", meta: decoNat ? "Deco NAT" : "OK", dot: decoNat ? "warn" : "ok" },
    { id: "devices", icon: "wifi", label: "Appareils LAN", meta: `${activeCount}/${hosts.length}`, dot: "none" },
  ];

  let body = "";

  if (tab === "access") {
    const h = activeHome();
    const hName = h?.name || "Bulle";
    const hId = h?.id || "bulle";
    const canManage = !h || h.my_role === "owner" || h.my_role === "admin";
    const curUser = (S.accessEmails?.current_user || S.userEmail || "").toLowerCase();
    const members = S.homeMembers;
    const cfCount = S.accessEmails?.emails.length ?? 0;

    body = `
      <div class="lin-hd">
        <div>
          <h2>Maison &amp; Membres — ${esc(hName)}</h2>
          <p>Modifiez le nom, l'adresse (ville météo AROME), les emails et les rôles d'accès de <strong>${esc(hName)}</strong>.</p>
        </div>
        <span class="pill ok">${esc(h?.my_role || "owner")} · OTP 30 j</span>
      </div>

      ${canManage && h ? `
      <div class="lin-subcap"><span>Identité &amp; Adresse de la maison</span></div>
      <div class="lin-group">
        <div class="lin-row">
          <div class="lin-k"><strong>Nom de la maison</strong><span>Affiché dans le sélecteur en haut à gauche.</span></div>
          <div class="lin-v"><input id="edit-home-name" type="text" value="${esc(h.name)}" /></div>
        </div>
        <div class="lin-row">
          <div class="lin-k"><strong>Adresse / Ville (météo locale)</strong><span>Géocodage automatique Météo-France AROME (${nf(h.lat, 3)}, ${nf(h.lon, 3)}).</span></div>
          <div class="lin-v">
            <input id="edit-home-city" type="text" value="${esc(h.city)}" placeholder="ex: Grenoble, Meylan, Lyon…" />
            <button class="btn pri sm" id="save-home-meta">Enregistrer</button>
          </div>
        </div>
      </div>
      <div class="lin-msg-line" id="home-meta-msg"></div>` : ""}

      ${canManage ? `
      <div class="lin-subcap"><span>Inviter un membre dans ${esc(hName)}</span></div>
      <div class="lin-group">
        <div class="lin-row">
          <div class="lin-k">
            <strong>Nouvel utilisateur</strong>
            <span>Synchronisé automatiquement avec Cloudflare Access OTP.</span>
          </div>
          <div class="lin-v lin-add">
            <input id="hm-add-email" type="email" placeholder="prenom@domaine.fr" autocomplete="off" />
            <select id="hm-add-role" style="min-width:110px">
              <option value="member">Membre</option>
              <option value="admin">Admin</option>
              <option value="owner">Owner</option>
            </select>
            <button class="btn pri" id="hm-add-btn">Ajouter</button>
          </div>
        </div>
      </div>` : `<div class="scan-note">Vous avez le rôle <strong>Membre</strong> sur ${esc(hName)} (lecture seule des réglages d'accès).</div>`}

      <div class="lin-msg-line" id="cf-msg">${S.accessError ? `<span style="color:var(--al)">${esc(S.accessError)}</span>` : ""}</div>

      <div class="lin-subcap">
        <span>Membres de ${esc(hName)} (${members.length}) — cliquez sur un email ou rôle pour modifier</span>
        <span style="font-weight:400;text-transform:none">Cloudflare : ${cfCount} email(s)</span>
      </div>

      <div class="lin-group">
        ${members.length
          ? members.map((m) => {
              const isMe = curUser && m.email.toLowerCase() === curUser;
              const init = m.email.slice(0, 1).toUpperCase();
              return `<div class="lin-row lin-member" data-member-row="${esc(m.email)}">
                <div class="lin-user" style="flex:1">
                  <span class="lin-av">${esc(init)}</span>
                  <div style="flex:1;min-width:0">
                    ${canManage && !isMe
                      ? `<input class="lin-inline-inp mono" data-mem-email="${esc(m.email)}" type="email" value="${esc(m.email)}" />`
                      : `<strong class="mono">${esc(m.email)}</strong>`}
                    <span>${isMe ? "Session active · protégé" : `Accès à ${esc(hName)}`}</span>
                  </div>
                </div>
                <div class="lin-v" style="gap:6px">
                  ${canManage
                    ? `<select class="mem-role-sel" data-mem-role="${esc(m.email)}" style="min-width:104px;padding:4px 8px">
                        <option value="owner" ${m.role === "owner" ? "selected" : ""}>Owner</option>
                        <option value="admin" ${m.role === "admin" ? "selected" : ""}>Admin</option>
                        <option value="member" ${m.role === "member" ? "selected" : ""}>Membre</option>
                      </select>`
                    : `<span class="pill ${m.role === "owner" ? "ok" : ""}">${esc(m.role)}</span>`}
                  ${canManage && !isMe ? `<button class="btn sm" data-mem-save="${esc(m.email)}">OK</button>` : ""}
                  ${!isMe && canManage ? `<button class="btn sm ghost-del" data-hm-del="${esc(hId)}|${esc(m.email)}">Retirer</button>` : ""}
                </div>
              </div>`;
            }).join("")
          : `<div class="lin-empty">Chargement des membres…</div>`}
      </div>

      ${h && !h.is_primary && h.my_role === "owner" ? `
      <div class="lin-foot" style="margin-top:22px;padding-top:14px;border-top:1px solid var(--ln)">
        <button class="btn ghost-del" id="del-home-btn" data-del-home="${esc(h.id)}">Supprimer la maison "${esc(h.name)}"</button>
      </div>` : ""}
    `;
  } else if (tab === "energy") {
    body = `
      <div class="lin-hd">
        <div>
          <h2>Tarifs &amp; Alertes</h2>
          <p>Calcul du coût en temps réel et seuils lissés pour éviter toute fausse alerte.</p>
        </div>
        <span class="pill">${snap.habit.hours_collected} h / ${st.min_baseline_hours} h</span>
      </div>

      <div class="lin-subcap">
        <span>Tarification électricité (Open Data CRE · GreenAlp / GEG / EDF)</span>
        <button class="btn sm" id="sync-cre-btn">Synchroniser CRE</button>
      </div>
      ${snap.cre_tariffs ? `<div class="scan-note" style="margin-bottom:10px;border-color:rgba(125,211,160,0.28);background:rgba(125,211,160,0.06)"><strong>${esc(snap.cre_tariffs.source)}</strong> · en vigueur depuis le <strong>${esc(snap.cre_tariffs.effective_date)}</strong> (${snap.cre_tariffs.live_open_data ? "synchronisé en direct depuis data.gouv.fr / CRE" : "barème officiel intégré"}).</div>` : ""}
      <div class="lin-group">
        <div class="lin-row">
          <div class="lin-k"><strong>Grille tarifaire</strong><span>GEG / GreenAlp (Grenoble) et EDF appliquent le TRV officiel CRE.</span></div>
          <div class="lin-v">
            <select id="set-tprov">
              <option value="trv_greenalp" ${(st.tariff_provider || "trv_greenalp") === "trv_greenalp" ? "selected" : ""}>TRV · GEG / GreenAlp (Grenoble)</option>
              <option value="trv_edf" ${st.tariff_provider === "trv_edf" ? "selected" : ""}>TRV · EDF Bleu (Enedis)</option>
              <option value="custom" ${st.tariff_provider === "custom" ? "selected" : ""}>Tarif personnalisé (Manuel)</option>
            </select>
          </div>
        </div>
        <div class="lin-row">
          <div class="lin-k"><strong>Puissance compteur &amp; synchro auto</strong><span>Met à jour HP/HC/Base automatiquement à chaque évolution CRE.</span></div>
          <div class="lin-v" style="gap:10px">
            <select id="set-kva" style="min-width:96px">
              ${[3, 6, 9, 12, 15].map((k) => `<option value="${k}" ${(st.power_kva || 6) === k ? "selected" : ""}>${k} kVA</option>`).join("")}
            </select>
            <label class="lin-sw" title="Synchro auto Open Data CRE"><input id="set-autosync" type="checkbox" ${st.auto_sync_tariff !== false ? "checked" : ""} /><i></i></label>
          </div>
        </div>
        <div class="lin-row">
          <div class="lin-k"><strong>Option tarifaire</strong><span>Utilisée pour le coût horaire, journalier et l'économie solaire.</span></div>
          <div class="lin-v">
            <select id="set-tmode">
              <option value="hphc" ${st.tariff_mode === "hphc" ? "selected" : ""}>Heures Pleines / Creuses</option>
              <option value="base" ${st.tariff_mode === "base" ? "selected" : ""}>Tarif Base</option>
            </select>
          </div>
        </div>
        <div class="lin-row">
          <div class="lin-k"><strong>Prix Heures Pleines / Base</strong><span>Tarif TTC en €/kWh.</span></div>
          <div class="lin-v"><input id="set-php" class="lin-num" type="number" step="0.0001" value="${st.price_hp_eur}" /></div>
        </div>
        <div class="lin-row">
          <div class="lin-k"><strong>Prix Heures Creuses</strong><span>Tarif TTC en €/kWh pendant la plage HC.</span></div>
          <div class="lin-v"><input id="set-phc" class="lin-num" type="number" step="0.0001" value="${st.price_hc_eur}" /></div>
        </div>
        <div class="lin-row">
          <div class="lin-k"><strong>Plage Heures Creuses</strong><span>Heure de début et heure de fin (heure de Paris).</span></div>
          <div class="lin-v" style="gap:6px">
            <input id="set-hcs" class="lin-num sm" type="number" min="0" max="23" value="${st.hc_start_hour}" />
            <span style="color:var(--tx3)">→</span>
            <input id="set-hce" class="lin-num sm" type="number" min="0" max="23" value="${st.hc_end_hour}" />
          </div>
        </div>
      </div>

      <div class="lin-subcap"><span>Alertes habitudes &amp; réseau</span></div>
      <div class="lin-group">
        <div class="lin-row">
          <div class="lin-k"><strong>Sensibilité des anomalies énergie</strong><span>Moyenne glissante 10 min comparée à vos habitudes par heure.</span></div>
          <div class="lin-v">
            <select id="set-sens">
              <option value="calm" ${st.alert_sensitivity === "calm" ? "selected" : ""}>Calme (+2 kW · 20 min)</option>
              <option value="balanced" ${st.alert_sensitivity === "balanced" ? "selected" : ""}>Équilibrée (+1,2 kW · 15 min)</option>
              <option value="sensitive" ${st.alert_sensitivity === "sensitive" ? "selected" : ""}>Sensible (+0,8 kW · 10 min)</option>
            </select>
          </div>
        </div>
        <div class="lin-row">
          <div class="lin-k"><strong>Heures d'apprentissage minimales</strong><span>Aucune alerte habitude avant d'avoir ce volume en base SQLite.</span></div>
          <div class="lin-v"><input id="set-minh" class="lin-num sm" type="number" min="6" max="168" value="${st.min_baseline_hours}" /></div>
        </div>
        <div class="lin-row">
          <div class="lin-k"><strong>Alerte nouvel appareil inconnu</strong><span>Signale toute nouvelle adresse MAC non marquée Fiable.</span></div>
          <div class="lin-v"><label class="lin-sw"><input id="set-mac" type="checkbox" ${st.alert_new_mac ? "checked" : ""} /><i></i></label></div>
        </div>
        <div class="lin-row">
          <div class="lin-k"><strong>Seuil CPU Freebox / Upload soutenu</strong><span>Température max (°C) et débit montant soutenu (Mb/s).</span></div>
          <div class="lin-v" style="gap:6px">
            <input id="set-cpu" class="lin-num sm" type="number" min="55" max="95" value="${st.alert_freebox_cpu_c}" title="CPU °C" />
            <span style="color:var(--tx3);font-size:11px">°C</span>
            <input id="set-up" class="lin-num sm" type="number" min="5" max="900" value="${st.alert_upload_mbps}" title="Upload Mb/s" />
            <span style="color:var(--tx3);font-size:11px">Mb/s</span>
          </div>
        </div>
      </div>

      <div class="lin-foot">
        <button class="btn pri" id="save-settings">Enregistrer les préférences</button>
        <button class="btn" id="ack-all-btn">Acquitter toutes les alertes</button>
        <span class="dr-msg" id="save-msg"></span>
      </div>
    `;
  } else if (tab === "linky") {
    const last = snap.sources.linky_last_import;
    const lastCsv = snap.sources.enphase_csv_last_import;
    body = `
      <div class="lin-hd">
        <div>
          <h2>Historique Énergie</h2>
          <p>Importez votre mois de novembre (ou l'année) depuis <strong>Enphase Enlighten (CSV)</strong> ou <strong>Linky Enedis</strong> pour activer la heatmap et la baseline d'habitudes.</p>
        </div>
        <span class="pill ${linkyDone ? "ok" : "warn"}">${lastCsv ? `${lastCsv.hours_total_in_db} h en base` : last ? `${last.hours_total_in_db} h en base` : `${snap.habit.hours_collected}/${st.min_baseline_hours} h`}</span>
      </div>

      <div class="lin-subcap"><span>Option 1 · Import CSV Enphase Enlighten (recommandé · conso + solaire)</span></div>
      <div class="lin-steps">
        <div class="lin-step"><span>1</span><div>Ouvrez <a href="https://enlighten.enphaseenergy.com/" target="_blank" rel="noopener">enlighten.enphaseenergy.com ↗</a> → <strong>Menu → Système → Rapports</strong>.</div></div>
        <div class="lin-step"><span>2</span><div>Choisissez <strong>Rapport d'énergie récente</strong> (ou <em>Production et consommation 15 min</em>) sur <strong>Novembre</strong> → <strong>Exporter en CSV</strong>.</div></div>
        <div class="lin-step"><span>3</span><div>Déposez le fichier <code>.csv</code> ci-dessous : les tranches de 15 min sont agrégées en heures sans jamais écraser le temps réel.</div></div>
      </div>

      ${lastCsv ? `<div class="scan-note" style="margin-bottom:12px;border-color:rgba(125,211,160,0.3);background:rgba(125,211,160,0.06)">Dernier CSV Enphase : <strong>${esc(lastCsv.filename)}</strong> — <strong>${lastCsv.hours_inserted} h</strong> ajoutées (${esc(lastCsv.date_from)} → ${esc(lastCsv.date_to)} · conso ${nf(lastCsv.total_cons_kwh, 1)} kWh · solaire ${nf(lastCsv.total_prod_kwh, 1)} kWh).</div>` : ""}

      <div class="lin-drop" id="enp-csv-drop">
        <input id="enp-csv-file" type="file" accept=".csv,text/csv" style="display:none" />
        <div class="lin-drop-t">Glissez votre fichier CSV Enphase ici, ou cliquez pour le choisir</div>
        <div class="lin-drop-s">Supporte CSV FR/EN · 15 min / 30 min / 1 h · Wh ou kWh · jusqu'à 10 Mo</div>
        <div style="margin-top:10px;display:flex;align-items:center;justify-content:center;gap:10px;flex-wrap:wrap">
          <button class="btn pri" id="enp-csv-pick" type="button">Choisir un CSV Enphase</button>
          <a class="btn" href="https://enlighten.enphaseenergy.com/" target="_blank" rel="noopener">Ouvrir Enphase Enlighten ↗</a>
        </div>
        <div class="dr-msg" id="enp-csv-msg" style="margin-top:8px"></div>
      </div>

      <div class="lin-subcap" style="margin-top:24px"><span>Option 2 · Courbe de charge Linky (MyElectricalData / Enedis)</span></div>
      ${last ? `<div class="scan-note" style="margin-bottom:12px;border-color:rgba(125,211,160,0.3);background:rgba(125,211,160,0.06)">Dernier import Linky : <strong>${last.hours_inserted} h</strong> ajoutées (${esc(last.date_from)} → ${esc(last.date_to)} · PRM <span class="mono">${esc(last.prm_masked)}</span>).</div>` : ""}

      <div class="lin-group">
        <div class="lin-row">
          <div class="lin-k"><strong>PRM / PDL Linky</strong><span>14 chiffres (facture EDF ou <a href="https://myelectricaldata.fr/" target="_blank" rel="noopener" style="color:var(--grd);text-decoration:underline">myelectricaldata.fr ↗</a>).</span></div>
          <div class="lin-v"><input id="linky-prm" type="text" placeholder="14235678901234" /></div>
        </div>
        <div class="lin-row">
          <div class="lin-k"><strong>Token MyElectricalData</strong><span>Utilisé uniquement pour cet import.</span></div>
          <div class="lin-v"><input id="linky-tok" type="password" placeholder="Coller le token…" /></div>
        </div>
        <div class="lin-row">
          <div class="lin-k"><strong>Profondeur d'historique</strong><span>30 à 365 jours de courbe 30 min.</span></div>
          <div class="lin-v">
            <select id="linky-days">
              <option value="30">30 derniers jours</option>
              <option value="90" selected>90 derniers jours (recommandé)</option>
              <option value="180">180 derniers jours</option>
              <option value="365">365 jours (1 an)</option>
            </select>
          </div>
        </div>
      </div>

      <div class="lin-foot">
        <button class="btn" id="import-linky-btn">Importer depuis Enedis</button>
        <a class="btn" href="https://myelectricaldata.fr/" target="_blank" rel="noopener">myelectricaldata.fr ↗</a>
        <span class="dr-msg" id="linky-msg"></span>
      </div>
    `;
  } else if (tab === "sources") {
    const g2 = snap.sources.go2rtc_online ?? false;
    body = `
      <div class="lin-hd">
        <div>
          <h2>Sources &amp; Réseau local</h2>
          <p>Connexions privées via le tunnel WireGuard permanent entre la Freebox Pop et le serveur <code>haros</code>.</p>
        </div>
        <span class="pill ok">WireGuard actif</span>
      </div>

      ${decoNat ? `
      <div class="scan-note warn" style="margin-bottom:14px">
        <strong>Action recommandée — TP-Link Deco M4R en mode Routeur NAT (.154) :</strong><br/>
        Votre clim Wi-Fi, vos caméras et objets sur le Wi-Fi Deco sont isolés dans <code>192.168.x.x</code> et invisibles depuis la Freebox.
        Dans l'app <strong>TP-Link Deco</strong> → <em>Plus → Avancé → Mode de fonctionnement → Point d'accès (AP)</em>. Le Wi-Fi garde le même nom/mot de passe et tout apparaît instantanément ici.
      </div>` : ""}

      <div class="lin-subcap"><span>État des liaisons</span></div>
      <div class="lin-group">
        <div class="lin-row">
          <div class="lin-k"><strong>Freebox Pop</strong><span>${esc(snap.sources.freebox_host)} · Firmware ${esc(snap.freebox.system?.firmware || "—")} · ${activeCount} appareils actifs</span></div>
          <div class="lin-v"><span class="pill ${snap.freebox.info.reachable ? "ok" : "warn"}">${snap.freebox.info.reachable ? "Connectée" : "Hors ligne"}</span></div>
        </div>
        <div class="lin-row">
          <div class="lin-k"><strong>Enphase Envoy</strong><span>${esc(snap.sources.enphase_ip)} · ${snap.enphase.inverters.length} micro-onduleurs · sessionId · 12 s live / 60 s veille</span></div>
          <div class="lin-v"><span class="pill ${snap.enphase.info.reachable ? "ok" : "warn"}">${snap.enphase.info.reachable ? "Connectée" : "Hors ligne"}</span></div>
        </div>
        <div class="lin-row">
          <div class="lin-k"><strong>Relais Caméras go2rtc</strong><span>Streaming local direct RTSP / Tapo / ONVIF / MP4 sans cloud</span></div>
          <div class="lin-v"><span class="pill ${g2 ? "ok" : "warn"}">${g2 ? "Actif" : "Arrêté"}</span></div>
        </div>
      </div>

      <div class="lin-subcap"><span>Maintenance Enphase (renouvellement JWT annuel)</span></div>
      <div class="lin-group">
        <div class="lin-row">
          <div class="lin-k"><strong>IP locale Enphase Envoy</strong><span>Adresse sur le LAN Freebox.</span></div>
          <div class="lin-v"><input id="enp-ip" type="text" value="${esc(snap.sources.enphase_ip)}" /></div>
        </div>
        <div class="lin-row">
          <div class="lin-k"><strong>Nouveau Token JWT Enphase</strong><span>Laisser vide pour conserver le token actuel.</span></div>
          <div class="lin-v"><input id="enp-tok" type="password" placeholder="eyJraWQi…" /></div>
        </div>
      </div>

      <div class="lin-foot">
        <button class="btn pri" id="save-enphase">Mettre à jour Enphase</button>
        <a class="btn" href="https://entrez.enphaseenergy.com/" target="_blank" rel="noopener">entrez.enphaseenergy.com ↗</a>
        <span class="dr-msg" id="enp-msg"></span>
      </div>
    `;
  } else {
    const q = S.devSearch.trim().toLowerCase();
    const filtered = hosts
      .filter((h) => (!S.devOnlyActive || h.active))
      .filter((h) => !q || `${h.custom_name || ""} ${h.name} ${h.ip} ${h.mac} ${h.vendor}`.toLowerCase().includes(q))
      .sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name));

    body = `
      <div class="lin-hd">
        <div>
          <h2>Appareils LAN</h2>
          <p>Renommez vos appareils et définissez ceux de confiance pour la détection d'intrus.</p>
        </div>
        <span class="pill">${activeCount} actifs / ${hosts.length}</span>
      </div>

      <div class="lin-toolbar">
        <input id="set-dev-search" type="text" value="${esc(S.devSearch)}" placeholder="Rechercher nom, IP, MAC, fabricant…" />
        <button class="btn sm ${S.devOnlyActive ? "pri" : ""}" id="set-dev-active">Actifs uniquement</button>
      </div>

      <div class="lin-group">
        ${filtered.map((h) => `
          <div class="lin-row lin-dev" data-mac="${esc(h.mac)}">
            <div class="lin-dev-main">
              <span class="dot ${h.active ? "ok" : ""}"></span>
              <div style="flex:1;min-width:0">
                <input class="lin-inline-inp" type="text" value="${esc(h.custom_name || "")}" placeholder="${esc(h.name)}" />
                <div class="dev-meta">${esc(h.ip || "—")} · ${esc(h.mac)} · ${esc(h.link_type || h.vendor || "MAC privée")}</div>
              </div>
            </div>
            <div class="lin-v" style="gap:10px">
              <label class="lin-sw" title="Appareil fiable"><input type="checkbox" ${h.trusted ? "checked" : ""} /><i></i></label>
              <button class="btn sm" data-save-dev="${esc(h.mac)}">OK</button>
            </div>
          </div>`).join("") || `<div class="lin-empty">Aucun appareil correspondant.</div>`}
      </div>
    `;
  }

  return `<div class="lin-wrap">
    <aside class="lin-nav">
      <div class="lin-nav-title">Paramètres</div>
      ${navItems.map((it) => `
        <button class="lin-nav-item ${tab === it.id ? "on" : ""}" data-set-tab="${it.id}">
          ${ic(it.icon, 14)}
          <span class="lin-nav-lbl">${it.label}</span>
          <span class="lin-nav-meta">${it.dot !== "none" ? `<i class="ldot ${it.dot}"></i>` : ""}${it.meta}</span>
        </button>`).join("")}
    </aside>
    <section class="lin-pane">${body}</section>
  </div>`;
}

function bindSettingsEvents() {
  document.querySelectorAll<HTMLButtonElement>("[data-set-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      S.settingsTab = btn.dataset.setTab as typeof S.settingsTab;
      if (S.settingsTab === "access" && !S.accessEmails && !S.accessLoading) {
        fetchAccessEmails().then(() => render(true));
      }
      render(true);
    });
  });

  // Edit Home Name & City/Address (auto re-geocodes Météo-France AROME!)
  document.getElementById("save-home-meta")?.addEventListener("click", async () => {
    const h = activeHome();
    if (!h) return;
    const name = (document.getElementById("edit-home-name") as HTMLInputElement)?.value.trim();
    const city = (document.getElementById("edit-home-city") as HTMLInputElement)?.value.trim();
    const msg = document.getElementById("home-meta-msg");
    if (msg) msg.textContent = "Mise à jour + géocodage météo…";
    const r = await fetch(`/api/homes/${encodeURIComponent(h.id)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, city }),
    });
    if (r.ok) {
      await fetchHomes();
      await fetchHomeWeather(h.id);
      render(true);
      const m2 = document.getElementById("home-meta-msg");
      if (m2) m2.innerHTML = `<span style="color:var(--ok)">Maison &amp; météo locale mises à jour.</span>`;
    } else if (msg) {
      const err = await r.json().catch(() => ({}));
      msg.innerHTML = `<span style="color:var(--al)">${esc(err.error || "Erreur")}</span>`;
    }
  });

  // Inline edit member role (auto-save on select change) & email (OK / Enter)
  const updateMember = async (oldEmail: string, newEmail?: string, role?: string, feedbackBtn?: HTMLButtonElement) => {
    const hid = activeHome()?.id || "bulle";
    const msg = document.getElementById("cf-msg");
    const r = await fetch(`/api/homes/${encodeURIComponent(hid)}/members/${encodeURIComponent(oldEmail)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ new_email: newEmail, role }),
    });
    const data = await r.json().catch(() => ({}));
    if (r.ok && Array.isArray(data)) {
      S.homeMembers = data;
      if (feedbackBtn) { feedbackBtn.textContent = "✓"; setTimeout(() => { feedbackBtn.textContent = "OK"; }, 1200); }
      if (newEmail && newEmail !== oldEmail) {
        await fetchAccessEmails();
        render(true);
      }
      if (msg) msg.innerHTML = `<span style="color:var(--ok)">Membre mis à jour.</span>`;
    } else if (msg) {
      msg.innerHTML = `<span style="color:var(--al)">${esc(data.error || "Erreur mise à jour")}</span>`;
      await fetchHomeMembers(hid);
      render(true);
    }
  };
  document.querySelectorAll<HTMLSelectElement>("[data-mem-role]").forEach((sel) => {
    sel.addEventListener("change", () => {
      updateMember(sel.dataset.memRole!, undefined, sel.value);
    });
  });
  document.querySelectorAll<HTMLButtonElement>("[data-mem-save]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const oldEmail = btn.dataset.memSave!;
      const row = btn.closest("[data-member-row]")!;
      const inp = row.querySelector<HTMLInputElement>("[data-mem-email]");
      const sel = row.querySelector<HTMLSelectElement>("[data-mem-role]");
      updateMember(oldEmail, inp?.value.trim(), sel?.value, btn);
    });
  });
  document.querySelectorAll<HTMLInputElement>("[data-mem-email]").forEach((inp) => {
    inp.addEventListener("keydown", (e) => {
      if ((e as KeyboardEvent).key === "Enter") {
        const oldEmail = inp.dataset.memEmail!;
        const row = inp.closest("[data-member-row]")!;
        const sel = row.querySelector<HTMLSelectElement>("[data-mem-role]");
        updateMember(oldEmail, inp.value.trim(), sel?.value);
      }
    });
  });

  // Home Members + RBAC + auto Cloudflare Access sync
  const doAddMember = async () => {
    const h = activeHome();
    const homeId = h?.id || "bulle";
    const inp = document.getElementById("hm-add-email") as HTMLInputElement | null;
    const roleSel = document.getElementById("hm-add-role") as HTMLSelectElement | null;
    const msg = document.getElementById("cf-msg");
    const email = inp?.value.trim() || "";
    const role = roleSel?.value || "member";
    if (!email) { if (msg) msg.textContent = "Saisissez une adresse email."; return; }
    if (msg) msg.textContent = "Ajout + synchro Cloudflare Access…";
    const r = await fetch(`/api/homes/${encodeURIComponent(homeId)}/members`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, role }),
    });
    const data = await r.json().catch(() => ({}));
    if (r.ok && Array.isArray(data)) {
      S.homeMembers = data;
      await fetchAccessEmails();
      await fetchHomes();
      render(true);
      const m2 = document.getElementById("cf-msg");
      if (m2) m2.innerHTML = `<span style="color:var(--ok)">${esc(email)} (${esc(role)}) ajouté et autorisé dans Cloudflare Access.</span>`;
    } else if (msg) {
      msg.innerHTML = `<span style="color:var(--al)">${esc(data.error || "Erreur")}</span>`;
    }
  };
  document.getElementById("hm-add-btn")?.addEventListener("click", doAddMember);
  document.getElementById("hm-add-email")?.addEventListener("keydown", (e) => {
    if ((e as KeyboardEvent).key === "Enter") doAddMember();
  });
  document.querySelectorAll<HTMLButtonElement>("[data-hm-del]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const [hid, email] = btn.dataset.hmDel!.split("|");
      btn.disabled = true;
      const r = await fetch(`/api/homes/${encodeURIComponent(hid)}/members/${encodeURIComponent(email)}`, { method: "DELETE" });
      const data = await r.json().catch(() => ({}));
      if (r.ok && Array.isArray(data)) {
        S.homeMembers = data;
        await fetchHomes();
        render(true);
      } else {
        S.accessError = data.error || "Erreur";
        render(true);
      }
    });
  });
  document.getElementById("del-home-btn")?.addEventListener("click", async (e) => {
    const hid = (e.currentTarget as HTMLButtonElement).dataset.delHome!;
    const r = await fetch(`/api/homes/${encodeURIComponent(hid)}`, { method: "DELETE" });
    if (r.ok) {
      await fetchHomes();
      switchHome("bulle");
    }
  });
  document.getElementById("sync-cre-btn")?.addEventListener("click", async () => {
    const msg = document.getElementById("save-msg");
    if (msg) msg.textContent = "Synchronisation CRE Open Data…";
    const r = await fetch("/api/tariffs/sync", { method: "POST" });
    if (r.ok) {
      const ov = await fetch("/api/overview").then((x) => x.json()).catch(() => null);
      if (ov) S.snap = ov;
      render(true);
      const m2 = document.getElementById("save-msg");
      if (m2) m2.textContent = "Tarifs CRE synchronisés !";
    }
  });

  // Cloudflare Access email actions
  const doAddEmail = async () => {
    const inp = document.getElementById("cf-add-email") as HTMLInputElement | null;
    const msg = document.getElementById("cf-msg");
    const email = inp?.value.trim() || "";
    if (!email) { if (msg) msg.textContent = "Saisissez une adresse email."; return; }
    if (msg) msg.textContent = "Ajout dans Cloudflare Access…";
    const r = await fetch("/api/access/emails", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email }),
    });
    const data = await r.json().catch(() => ({}));
    if (r.ok) {
      S.accessEmails = data;
      S.accessError = null;
      render(true);
      const m2 = document.getElementById("cf-msg");
      if (m2) m2.innerHTML = `<span style="color:var(--ok)">${esc(email)} ajouté dans Cloudflare Access.</span>`;
    } else if (msg) {
      msg.innerHTML = `<span style="color:var(--al)">${esc(data.error || "Erreur Cloudflare")}</span>`;
    }
  };
  document.getElementById("cf-add-btn")?.addEventListener("click", doAddEmail);
  document.getElementById("cf-add-email")?.addEventListener("keydown", (e) => {
    if ((e as KeyboardEvent).key === "Enter") doAddEmail();
  });
  document.getElementById("cf-refresh-btn")?.addEventListener("click", async () => {
    await fetchAccessEmails();
    render(true);
  });
  document.querySelectorAll<HTMLButtonElement>("[data-cf-del]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const email = btn.dataset.cfDel!;
      btn.disabled = true;
      btn.textContent = "…";
      const r = await fetch(`/api/access/emails/${encodeURIComponent(email)}`, { method: "DELETE" });
      const data = await r.json().catch(() => ({}));
      if (r.ok) {
        S.accessEmails = data;
        S.accessError = null;
        render(true);
        const m2 = document.getElementById("cf-msg");
        if (m2) m2.innerHTML = `<span style="color:var(--ok)">${esc(email)} retiré.</span>`;
      } else {
        S.accessError = data.error || "Impossible de retirer cet email.";
        render(true);
      }
    });
  });

  // Energy & Alerts save
  document.getElementById("save-settings")?.addEventListener("click", async () => {
    const payload: AppSettings = {
      ...S.snap!.settings,
      tariff_mode: (document.getElementById("set-tmode") as HTMLSelectElement).value,
      tariff_provider: (document.getElementById("set-tprov") as HTMLSelectElement)?.value || "trv_greenalp",
      power_kva: parseInt((document.getElementById("set-kva") as HTMLSelectElement)?.value || "6", 10) || 6,
      auto_sync_tariff: (document.getElementById("set-autosync") as HTMLInputElement)?.checked ?? true,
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
    if (r.ok) { document.getElementById("save-msg")!.textContent = "Préférences enregistrées"; await refreshAllHistory(); }
  });
  document.getElementById("ack-all-btn")?.addEventListener("click", async () => {
    await fetch("/api/anomalies/ack-all", { method: "POST" });
    if (S.snap) S.snap.active_anomalies = [];
    renderAlertBar();
    document.getElementById("save-msg")!.textContent = "Alertes acquittées";
  });

  // Enphase CSV import (file picker + drag & drop)
  const uploadEnphaseCsv = async (file: File) => {
    const msg = document.getElementById("enp-csv-msg");
    if (msg) msg.textContent = `Lecture et import de ${file.name}…`;
    try {
      const csv = await file.text();
      const r = await fetch("/api/import/enphase-csv", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ filename: file.name, csv }),
      });
      const data = await r.json().catch(() => ({}));
      if (r.ok) {
        if (msg) msg.innerHTML = `<span style="color:var(--ok)">${data.hours_inserted} nouvelles heures importées (${esc(data.date_from)} → ${esc(data.date_to)} · ${nf(data.total_cons_kwh, 1)} kWh conso · ${nf(data.total_prod_kwh, 1)} kWh solaire).</span>`;
        await refreshAllHistory();
      } else if (msg) {
        msg.innerHTML = `<span style="color:var(--al)">${esc(data.error || "Erreur import CSV")}</span>`;
      }
    } catch {
      if (msg) msg.innerHTML = `<span style="color:var(--al)">Erreur lecture fichier</span>`;
    }
  };
  const csvInp = document.getElementById("enp-csv-file") as HTMLInputElement | null;
  document.getElementById("enp-csv-pick")?.addEventListener("click", () => csvInp?.click());
  csvInp?.addEventListener("change", () => {
    const f = csvInp.files?.[0];
    if (f) uploadEnphaseCsv(f);
  });
  const dropEl = document.getElementById("enp-csv-drop");
  dropEl?.addEventListener("dragover", (e) => { e.preventDefault(); dropEl.classList.add("over"); });
  dropEl?.addEventListener("dragleave", () => dropEl.classList.remove("over"));
  dropEl?.addEventListener("drop", (e) => {
    e.preventDefault();
    dropEl.classList.remove("over");
    const f = (e as DragEvent).dataTransfer?.files?.[0];
    if (f) uploadEnphaseCsv(f);
  });

  // Linky import
  document.getElementById("import-linky-btn")?.addEventListener("click", async () => {
    const prm = (document.getElementById("linky-prm") as HTMLInputElement).value.trim();
    const token = (document.getElementById("linky-tok") as HTMLInputElement).value.trim();
    const days = parseInt((document.getElementById("linky-days") as HTMLSelectElement).value, 10) || 90;
    const msg = document.getElementById("linky-msg")!;
    const btn = document.getElementById("import-linky-btn") as HTMLButtonElement;
    if (!prm || !token) { msg.textContent = "PRM et Token requis"; return; }
    btn.disabled = true;
    msg.textContent = `Import Enedis (${days} j) en cours…`;
    try {
      const r = await fetch("/api/import/myelectricaldata", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prm, token, days }),
      });
      const data = await r.json().catch(() => ({}));
      if (r.ok) {
        (document.getElementById("linky-tok") as HTMLInputElement).value = "";
        msg.textContent = `${data.hours_inserted} h importées (${data.hours_total_in_db} h en base) !`;
        await refreshAllHistory();
      } else {
        msg.textContent = data.error || "Erreur import Linky";
      }
    } catch {
      msg.textContent = "Erreur réseau";
    } finally {
      btn.disabled = false;
    }
  });

  // Enphase token update
  document.getElementById("save-enphase")?.addEventListener("click", async () => {
    const token = (document.getElementById("enp-tok") as HTMLInputElement).value.trim();
    const envoy_ip = (document.getElementById("enp-ip") as HTMLInputElement).value.trim();
    const r = await fetch("/api/config/enphase", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token, envoy_ip }) });
    if (r.ok) { (document.getElementById("enp-tok") as HTMLInputElement).value = ""; document.getElementById("enp-msg")!.textContent = "Mis à jour"; }
  });

  // Devices LAN
  document.getElementById("set-dev-search")?.addEventListener("input", (e) => {
    S.devSearch = (e.target as HTMLInputElement).value;
    render(true);
    const inp = document.getElementById("set-dev-search") as HTMLInputElement | null;
    if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
  });
  document.getElementById("set-dev-active")?.addEventListener("click", () => {
    S.devOnlyActive = !S.devOnlyActive;
    render(true);
  });
  document.querySelectorAll<HTMLButtonElement>("[data-save-dev]").forEach((btn) => {
    const saveRow = async () => {
      const mac = btn.dataset.saveDev!;
      const row = btn.closest(".lin-dev")!;
      const custom_name = (row.querySelector('input[type="text"]') as HTMLInputElement).value;
      const trusted = (row.querySelector('input[type="checkbox"]') as HTMLInputElement).checked;
      const r = await fetch(`/api/devices/${encodeURIComponent(mac)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ custom_name, trusted }) });
      if (r.ok) { btn.textContent = "✓"; setTimeout(() => { btn.textContent = "OK"; }, 1200); }
    };
    btn.addEventListener("click", saveRow);
    const row = btn.closest(".lin-dev");
    row?.querySelector('input[type="checkbox"]')?.addEventListener("change", saveRow);
    row?.querySelector('input[type="text"]')?.addEventListener("keydown", (e) => {
      if ((e as KeyboardEvent).key === "Enter") saveRow();
    });
  });
}

/* ── ECharts (Energy + Network) ──────────────────────────────────── */
function mountEnergyChart() {
  const el = document.getElementById("ch");
  if (!el) return;
  const hist = S.hist;
  if (!hist || !hist.points.length) {
    if (chart) { chart.dispose(); chart = null; chartDomKey = ""; }
    el.innerHTML = '<div class="off">Collecte SQLite en cours…</div>';
    return;
  }
  const isEur = S.energyUnit === "eur";
  const key = `energy:${S.energyMode}:${S.tf}:${S.energyUnit}`;
  if (chart && (chartDomKey !== key || chart.getDom() !== el)) { chart.dispose(); chart = null; }
  if (!chart) { el.innerHTML = ""; chart = echarts.init(el, undefined, { renderer: "canvas" }); chartDomKey = key; }

  const c = { cons: cssv("--cons"), sol: cssv("--sol"), grd: cssv("--grd"), ok: cssv("--ok"), pk: cssv("--pk"), ln: cssv("--ln"), tx: cssv("--tx"), tx3: cssv("--tx3"), pn: cssv("--pn"), pn2: cssv("--pn2"), f: cssv("--f"), fm: cssv("--fm") };
  const bar = hist.kind === "bar" || isEur;
  const simple = S.energyMode === "simple";
  const dec = isEur ? (S.tf === "1y" ? 0 : 2) : (hist.unit === "kWh" ? 1 : 2);
  const unitLbl = isEur ? "€" : hist.unit;

  const pts = hist.points;
  const x = pts.map((p) => p.label);
  const primaryData = isEur ? pts.map((p) => p.cost_eur ?? 0) : pts.map((p) => p.cons_kw);
  const secondaryData = isEur ? pts.map((p) => p.saved_eur ?? 0) : pts.map((p) => p.prod_kw);
  const baseData = pts.map((p) => p.baseline_kw);
  const hasBase = !isEur && !bar && baseData.some((v) => v != null);

  let peakIdx = 0;
  primaryData.forEach((v, i) => { if (v > primaryData[peakIdx]) peakIdx = i; });
  const every = Math.max(1, Math.floor(pts.length / 7));

  const primaryColor = isEur ? c.grd : c.cons;
  const secondaryColor = isEur ? c.ok : c.sol;

  const seriesList: echarts.SeriesOption[] = [
    {
      name: isEur ? "Coût EDF (€)" : "Conso",
      type: bar ? "bar" : "line",
      data: primaryData,
      showSymbol: pts.length <= 2,
      step: !simple && !bar ? "end" : false,
      smooth: !bar && simple ? 0.18 : false,
      lineStyle: { width: simple ? 1.75 : 1.5, color: primaryColor },
      itemStyle: { color: bar ? hexA(primaryColor, 0.82) : primaryColor, borderRadius: [3, 3, 0, 0] },
      areaStyle: bar ? undefined : { color: hexA(primaryColor, simple ? 0.07 : 0.045) },
      barMaxWidth: simple ? 18 : 12,
      markPoint: pts.length > 2 && primaryData[peakIdx] > 0 ? {
        symbol: "circle", symbolSize: 7, silent: true,
        data: [{ name: "Pic", coord: [peakIdx, primaryData[peakIdx]], value: isEur ? `${nf(primaryData[peakIdx], dec)} €` : nf(primaryData[peakIdx], dec), itemStyle: { color: c.pk, borderColor: c.pn, borderWidth: 2 } }],
        label: { show: true, position: "top", distance: 5, color: c.tx, fontSize: 10, fontFamily: c.fm },
      } : undefined,
    },
    {
      name: isEur ? "Économie solaire (€)" : "Solaire",
      type: bar ? "bar" : "line",
      data: secondaryData,
      showSymbol: false,
      smooth: !bar ? 0.2 : false,
      lineStyle: { width: 1.5, color: secondaryColor },
      itemStyle: { color: secondaryColor, borderRadius: [3, 3, 0, 0] },
      areaStyle: bar ? undefined : { color: hexA(secondaryColor, simple ? 0.16 : 0.1) },
      barMaxWidth: simple ? 18 : 12,
    },
  ];
  if (hasBase) {
    seriesList.push({ name: "Habitude", type: "line", data: baseData, showSymbol: false, lineStyle: { width: 1.2, type: "dashed", color: c.tx3 }, itemStyle: { color: c.tx3 } });
  }

  chart.setOption({
    animation: false,
    grid: simple ? { top: 24, right: 12, bottom: 22, left: 46 } : { top: 20, right: 10, bottom: 20, left: 40 },
    tooltip: {
      trigger: "axis", backgroundColor: c.pn2, borderColor: c.ln, borderWidth: 1, padding: [8, 10],
      textStyle: { color: c.tx, fontSize: 11, fontFamily: c.f },
      axisPointer: { type: bar ? "shadow" : "line", lineStyle: { color: c.tx3, width: 1 } },
      formatter: (ps: unknown) => {
        const arr = ps as { dataIndex: number; axisValue: string; value: number | null; seriesName: string; color: string }[];
        if (!arr?.length) return "";
        const pt = pts[arr[0].dataIndex];
        const rows = arr.map((p) => `<div style="display:flex;align-items:center;gap:8px"><i style="display:inline-block;width:10px;height:2px;background:${p.color}"></i><b>${p.value == null ? "—" : nf(p.value, dec) + " " + unitLbl}</b><span style="color:${c.tx3}">${esc(p.seriesName)}</span></div>`).join("");
        const extra = pt ? (isEur
          ? `<div style="margin-top:4px;padding-top:4px;border-top:1px solid ${c.ln};color:${c.tx3};font-size:10.5px">Conso ${nf(pt.cons_kw, 1)} ${hist.unit} · Solaire ${nf(pt.prod_kw, 1)} ${hist.unit}</div>`
          : `<div style="margin-top:4px;padding-top:4px;border-top:1px solid ${c.ln};color:${c.tx3};font-size:10.5px">Coût EDF <b>${nf(pt.cost_eur ?? 0, 2)} €</b> · Économisé <b style="color:${c.ok}">${nf(pt.saved_eur ?? 0, 2)} €</b></div>`) : "";
        return `<div style="color:${c.tx3};margin-bottom:4px;font-weight:500">${esc(arr[0].axisValue)}</div>${rows}${extra}`;
      },
    },
    xAxis: { type: "category", data: x, boundaryGap: bar, axisLine: { lineStyle: { color: c.ln } }, axisTick: { show: false }, axisLabel: { color: c.tx3, fontSize: 10, fontFamily: c.fm, interval: (i: number) => i % every === 0, hideOverlap: true } },
    yAxis: {
      type: "value", splitNumber: 4,
      max: bar ? undefined : (v: { max: number }) => Math.max(1, Math.ceil(v.max * 1.15)),
      axisLine: { show: false },
      splitLine: { lineStyle: { color: c.ln } },
      name: simple ? unitLbl : "",
      nameTextStyle: { color: c.tx3, fontSize: 10, fontFamily: c.fm, align: "right" },
      axisLabel: { color: c.tx3, fontSize: 10, fontFamily: c.fm, formatter: (v: number) => isEur ? `${nf(v, v < 10 && v % 1 ? 1 : 0)} €` : nf(v, v % 1 ? 1 : 0) },
    },
    series: seriesList,
  }, true);
}

function mountNetChart() {
  const el = document.getElementById("ch-net");
  if (!el) return;
  const pts = S.netHist;
  if (!pts.length) {
    if (chart) { chart.dispose(); chart = null; chartDomKey = ""; }
    el.innerHTML = '<div class="off">Collecte SQLite réseau en cours…</div>';
    return;
  }
  const key = `net:${S.netTf}`;
  if (chart && (chartDomKey !== key || chart.getDom() !== el)) { chart.dispose(); chart = null; }
  if (!chart) { el.innerHTML = ""; chart = echarts.init(el, undefined, { renderer: "canvas" }); chartDomKey = key; }

  const c = { grd: cssv("--grd"), ok: cssv("--ok"), ln: cssv("--ln"), tx: cssv("--tx"), tx3: cssv("--tx3"), pn2: cssv("--pn2"), f: cssv("--f"), fm: cssv("--fm") };
  const every = Math.max(1, Math.floor(pts.length / 6));

  chart.setOption({
    animation: false,
    grid: { top: 18, right: 34, bottom: 20, left: 38 },
    tooltip: { trigger: "axis", backgroundColor: c.pn2, borderColor: c.ln, borderWidth: 1, textStyle: { color: c.tx, fontSize: 11, fontFamily: c.f } },
    xAxis: { type: "category", data: pts.map((p) => p.label), axisLine: { lineStyle: { color: c.ln } }, axisTick: { show: false }, axisLabel: { color: c.tx3, fontSize: 10, fontFamily: c.fm, interval: (i: number) => i % every === 0, hideOverlap: true } },
    yAxis: [
      { type: "value", splitNumber: 3, axisLine: { show: false }, splitLine: { lineStyle: { color: c.ln } }, axisLabel: { color: c.tx3, fontSize: 10, fontFamily: c.fm, formatter: (v: number) => nf(v, 1) } },
      { type: "value", min: 0, minInterval: 1, splitLine: { show: false }, axisLabel: { color: c.ok, fontSize: 10, fontFamily: c.fm } },
    ],
    series: [
      { name: "Débit ↓ (Mb/s)", type: "line", smooth: 0.2, showSymbol: false, data: pts.map((p) => p.down_mbps), lineStyle: { width: 1.75, color: c.grd }, itemStyle: { color: c.grd }, areaStyle: { color: hexA(c.grd, 0.12) } },
      { name: "Appareils actifs", type: "line", yAxisIndex: 1, step: "end", showSymbol: false, data: pts.map((p) => p.lan_active), lineStyle: { width: 1.5, color: c.ok }, itemStyle: { color: c.ok } },
    ],
  }, true);
}

function mountFlows() {
  if (!S.snap) return;
  document.querySelectorAll<HTMLElement>("[data-flow]").forEach((el) => {
    const w = Math.round(el.clientWidth), h = Math.round(el.clientHeight);
    if (w > 20 && h > 20) el.innerHTML = flowSVG(w, h, S.snap!);
  });
}


function renderSecondaryHomeSetup(h: HomePublic): string {
  const w = activeWeather();
  const cat = S.snap?.cre_tariffs;
  const tier = cat?.powers.find((p) => p.kva === h.power_kva) || cat?.powers[0];
  const provLbl = h.tariff_provider === "trv_greenalp" ? "TRV · GEG / GreenAlp (Grenoble)" : h.tariff_provider === "trv_edf" ? "TRV · EDF Bleu" : "Personnalisé";
  return `<div class="sv">
    <div class="tile" style="--c:var(--ok);--t:10%">
      <div class="cap2">${ic("home", 14)}<span>Maison active</span><span class="state"><i></i>${esc(h.my_role)}</span></div>
      <div class="big">${esc(h.name)}</div>
      <div class="tline">${esc(h.city)} · ${h.members_count} membre${h.members_count > 1 ? "s" : ""}</div>
      <div class="tfoot"><div class="mlbl"><span>Organisation isolée</span><span>RBAC actif</span></div></div>
    </div>
    <div class="tile" style="--c:var(--sol);--t:10%">
      <div class="cap2">${ic("sun", 14)}<span>Météo locale</span><span class="state"><i></i>AROME</span></div>
      <div class="big">${w?.temp_c != null ? nf(w.temp_c, 1) : "—"}<u>°C</u></div>
      <div class="tline">${esc(w?.condition || "Chargement Météo-France…")}</div>
      <div class="tfoot"><div class="mlbl"><span>Ensoleillement</span><span>${w?.solar_wm2 != null ? `${Math.round(w.solar_wm2)} W/m²` : "—"}</span></div></div>
    </div>
    <div class="tile" style="--c:var(--grd);--t:10%">
      <div class="cap2">${ic("zap", 14)}<span>Tarif Open Data</span><span class="state"><i></i>CRE</span></div>
      <div class="big">${tier ? nf(tier.hp_ttc, 4) : "0,2142"}<u>€/kWh</u></div>
      <div class="tline">${esc(provLbl)} · ${h.power_kva} kVA</div>
      <div class="tfoot"><div class="mlbl"><span>Heures Creuses</span><span>${tier ? `${nf(tier.hc_ttc, 4)} €` : "0,1589 €"}</span></div></div>
    </div>
    <div class="tile" style="--c:var(--sand);--t:8%">
      <div class="cap2">${ic("server", 14)}<span>Sources connectées</span><span class="state warn"><i></i>À lier</span></div>
      <div class="big">0<u>sonde</u></div>
      <div class="tline">Linky · Bbox · Enphase · Home Assistant</div>
      <div class="tfoot"><div class="mlbl"><span>Prêt à connecter</span><span>Paramètres</span></div></div>
    </div>

    <div class="sp s-12">
      <div class="cap2">${ic("sliders", 14)}<span>Connecter les équipements de ${esc(h.name)}</span><span class="r"><button class="btn sm pri" onclick="document.getElementById('sb-settings').click()">Ouvrir Paramètres</button></span></div>
      <div class="lin-steps" style="margin-top:10px;margin-bottom:0">
        <div class="lin-step"><span>1</span><div><strong>Énergie (Linky / Enphase)</strong> — Dans <em>Paramètres → Historique Énergie</em>, importez la courbe Linky (MyElectricalData) ou un CSV Enphase de ce logement.</div></div>
        <div class="lin-step"><span>2</span><div><strong>Membres &amp; Rôles</strong> — Dans <em>Paramètres → Accès &amp; Famille</em>, invitez qui vous voulez avec le rôle <code>admin</code> ou <code>member</code> (isolé de Bulle).</div></div>
        <div class="lin-step"><span>3</span><div><strong>Box internet / Caméras / Domotique</strong> — Ajoutez un tunnel WireGuard ou le pont Home Assistant Core (Lot 2) pour suivre votre box, clims, prises et caméras locales.</div></div>
      </div>
    </div>
  </div>`;
}

/* ── Main Render ─────────────────────────────────────────────────── */
function render(forcePage = true) {
  renderSidebar();
  renderTopbar();
  if (!S.snap) return;
  renderAlertBar();

  const activeTag = document.activeElement?.tagName || "";
  if (!forcePage && (S.section === "settings" || S.section === "cameras" || S.section === "domotique" || activeTag === "INPUT" || activeTag === "SELECT")) return;

  const page = document.getElementById("page")!;
  const curHome = activeHome();
  if (curHome && !curHome.is_primary && (S.section === "energy" || S.section === "network")) {
    if (chart) { chart.dispose(); chart = null; chartDomKey = ""; }
    page.innerHTML = renderSecondaryHomeSetup(curHome);
  } else if (S.section === "energy") {
    page.innerHTML = S.energyMode === "simple" ? renderEnergySimple(S.snap, S.hist, S.heat) : renderEnergyCons(S.snap, S.hist, S.heat);
    mountFlows();
    mountEnergyChart();
  } else if (S.section === "network") {
    page.innerHTML = renderNetwork(S.snap);
    mountNetChart();
    document.getElementById("net-search")?.addEventListener("input", (e) => {
      S.lanSearch = (e.target as HTMLInputElement).value;
      render(true);
      const inp = document.getElementById("net-search") as HTMLInputElement | null;
      if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
    });
  } else {
    if (chart) { chart.dispose(); chart = null; chartDomKey = ""; }
    if (S.section === "cameras") { page.innerHTML = renderCameras(S.snap); bindCamerasEvents(); }
    else if (S.section === "domotique") { page.innerHTML = renderDomotique(); bindDomotiqueEvents(); }
    else { page.innerHTML = renderSettingsPage(S.snap); bindSettingsEvents(); }
  }
  history.replaceState(null, "", "#" + S.section);
}

function go(section: Section) { S.section = section; if (section === "cameras") { fetchCameras().then(() => render(true)); } if (section === "settings" && !S.accessEmails) { fetchAccessEmails().then(() => render(true)); } render(true); }

async function refreshAllHistory() {
  const [rh, rm, rn] = await Promise.all([
    fetch(`/api/history?range=${S.tf}`).then((r) => r.json()).catch(() => null),
    fetch("/api/heatmap").then((r) => r.json()).catch(() => null),
    fetch(`/api/network-history?range=${S.netTf}`).then((r) => r.json()).catch(() => null),
  ]);
  if (rh) S.hist = rh;
  if (rm) S.heat = rm;
  if (rn) S.netHist = rn;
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
      if (first) refreshAllHistory();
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
    { g: "Sections", l: "Réseau & Sécurité · Détection d’intrus", h: "2", ic: "shield", run: () => go("network") },
    { g: "Sections", l: "Caméras & Sonnette", h: "3", ic: "cam", run: () => go("cameras") },
    { g: "Sections", l: "Domotique & Climat", h: "4", ic: "thermo", run: () => go("domotique") },
    { g: "Sections", l: "Paramètres", h: "5", ic: "sliders", run: () => go("settings") },
    ...([["1h", "Dernière heure", "1H"], ["24h", "24 heures", "24H"], ["7d", "7 jours", "7J"], ["30d", "30 jours", "30J"], ["1y", "Tout l’historique (mensuel)", "TOUT"]] as const)
      .map(([k, l, h]) => ({ g: "Période", l, h, ic: "clock", run: () => { S.tf = k; S.section = "energy"; refreshAllHistory(); } })),
    ...hosts.map((h) => ({
      g: "Réseau local", l: `${hostLabel(h)} · ${h.ip || "—"}`, h: h.active ? "actif" : "veille", ic: "wifi",
      kw: `${h.name} ${h.mac} ${h.vendor} ${h.link_type}`,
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

/* ── Wiring ──────────────────────────────────────────────────────── */
document.querySelectorAll<HTMLElement>("[data-ic]").forEach((el) => { el.outerHTML = ic(el.dataset.ic!, Number(el.dataset.s) || 15); });
document.querySelector(".sb")!.addEventListener("click", (e) => { const n = (e.target as HTMLElement).closest<HTMLElement>("[data-nav]"); if (n) go(n.dataset.nav as Section); });
document.getElementById("topbar")!.addEventListener("click", (e) => {
  const t = e.target as HTMLElement;
  const eu = t.closest<HTMLElement>("[data-eunit]");
  if (eu) {
    S.energyUnit = eu.dataset.eunit as "power" | "eur";
    if (S.energyUnit === "eur" && S.tf === "1h") {
      S.tf = "30d";
      refreshAllHistory();
    }
    render(true);
    return;
  }
  const em = t.closest<HTMLElement>("[data-emode]"); if (em) { S.energyMode = em.dataset.emode as "simple" | "cons"; render(true); return; }
  const tf = t.closest<HTMLElement>("[data-tf]"); if (tf) { S.tf = tf.dataset.tf as typeof S.tf; refreshAllHistory(); return; }
  const ntf = t.closest<HTMLElement>("[data-ntf]"); if (ntf) { S.netTf = ntf.dataset.ntf as "1h" | "24h"; refreshAllHistory(); return; }
  const lf = t.closest<HTMLElement>("[data-lf]"); if (lf) { S.lanFilter = lf.dataset.lf as typeof S.lanFilter; render(true); }
});
document.getElementById("cmdk-btn")!.addEventListener("click", openCk);
ck.addEventListener("mousedown", (e) => { if (e.target === ck) closeCk(); });
ckQ.addEventListener("input", () => { ckSel = 0; renderCk(); });
ckList.addEventListener("click", (e) => { const b = (e.target as HTMLElement).closest<HTMLElement>(".ck-it"); if (b) { const it = ckItems[Number(b.dataset.i)]; closeCk(); it?.run(); } });

const mainEl = document.getElementById("main")!;
mainEl.addEventListener("click", async (e) => {
  const t = e.target as HTMLElement;
  const ack = t.closest<HTMLElement>("[data-ack-id]");
  if (ack) { const id = Number(ack.dataset.ackId); await fetch(`/api/anomalies/${id}/ack`, { method: "POST" }); if (S.snap) S.snap.active_anomalies = S.snap.active_anomalies.filter((a) => a.id !== id); renderAlertBar(); return; }
  const trust = t.closest<HTMLElement>("[data-trust-mac]");
  if (trust) { const mac = trust.dataset.trustMac!; await fetch(`/api/devices/${encodeURIComponent(mac)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ trusted: true }) }); if (S.snap) S.snap.active_anomalies = S.snap.active_anomalies.filter((a) => !a.detail.includes(mac)); renderAlertBar(); return; }
  const tog = t.closest<HTMLElement>("[data-toggle-trust]");
  if (tog) { const mac = tog.dataset.toggleTrust!; const next = tog.dataset.cur !== "1"; await fetch(`/api/devices/${encodeURIComponent(mac)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ trusted: next }) }); const h = S.snap?.freebox.hosts.find((x) => x.mac === mac); if (h) h.trusted = next; render(true); }
});

const tip = document.getElementById("tip")!;
mainEl.addEventListener("mouseover", (e) => {
  const cell = (e.target as HTMLElement).closest<HTMLElement>(".hm .c[data-k]");
  if (!cell || !S.heat) { tip.style.opacity = "0"; return; }
  const day = S.heat.days[Number(cell.dataset.k)], v = day?.hours[Number(cell.dataset.h)];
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
new ResizeObserver(() => { cancelAnimationFrame(raf); raf = requestAnimationFrame(() => { chart?.resize(); mountFlows(); }); }).observe(mainEl);

const hashSec = location.hash.slice(1) as Section;
if (["energy", "network", "cameras", "domotique", "settings"].includes(hashSec)) S.section = hashSec;

fetch("/api/overview").then((r) => r.json()).then((d) => {
  S.userEmail = d.user_email ?? null;
  S.snap = d;
  render(true);
  refreshAllHistory();
}).catch(() => {});
connectSSE();
setInterval(refreshAllHistory, 60_000);
fetchHomes();
fetchCameras();
fetchAccessEmails();

// Linear Home/Org Switcher & Create Modal
document.getElementById("home-switch-btn")?.addEventListener("click", (e) => {
  e.stopPropagation();
  const menu = document.getElementById("home-menu");
  if (!menu) return;
  S.homeMenuOpen = !S.homeMenuOpen;
  if (S.homeMenuOpen) renderHomeMenu();
  menu.hidden = !S.homeMenuOpen;
  (e.currentTarget as HTMLElement).setAttribute("aria-expanded", String(S.homeMenuOpen));
});
document.addEventListener("click", (e) => {
  const menu = document.getElementById("home-menu");
  const btn = document.getElementById("home-switch-btn");
  if (S.homeMenuOpen && menu && !menu.contains(e.target as Node) && !btn?.contains(e.target as Node)) {
    S.homeMenuOpen = false;
    menu.hidden = true;
    btn?.setAttribute("aria-expanded", "false");
  }
});
const setWzStep = (step: number) => {
  S.wzStep = Math.max(1, Math.min(3, step));
  document.querySelectorAll<HTMLElement>("[data-wz]").forEach((el) => {
    const n = Number(el.dataset.wz);
    el.className = n === S.wzStep ? "on" : (n < S.wzStep ? "done" : "");
  });
  document.querySelectorAll<HTMLElement>("[data-wz-pane]").forEach((el) => {
    el.hidden = Number(el.dataset.wzPane) !== S.wzStep;
  });
  const back = document.getElementById("hm-back");
  const next = document.getElementById("hm-next");
  const create = document.getElementById("hm-create");
  if (back) back.hidden = S.wzStep === 1;
  if (next) next.hidden = S.wzStep === 3;
  if (create) create.hidden = S.wzStep !== 3;
};
const closeHmModal = () => { const m = document.getElementById("home-modal"); if (m) m.hidden = true; setWzStep(1); };
document.getElementById("hm-close")?.addEventListener("click", closeHmModal);
document.getElementById("hm-cancel")?.addEventListener("click", closeHmModal);
document.getElementById("hm-back")?.addEventListener("click", () => setWzStep(S.wzStep - 1));
document.getElementById("hm-next")?.addEventListener("click", () => {
  const msg = document.getElementById("hm-msg")!;
  if (S.wzStep === 1 && !(document.getElementById("hm-name") as HTMLInputElement).value.trim()) {
    msg.textContent = "Indiquez un nom de maison";
    return;
  }
  msg.textContent = "";
  setWzStep(S.wzStep + 1);
});
document.getElementById("hm-create")?.addEventListener("click", async () => {
  const name = (document.getElementById("hm-name") as HTMLInputElement).value.trim();
  const city = (document.getElementById("hm-city") as HTMLInputElement).value.trim() || "Grenoble";
  const tariff_provider = (document.getElementById("hm-prov") as HTMLSelectElement).value;
  const power_kva = parseInt((document.getElementById("hm-kva") as HTMLSelectElement).value, 10) || 6;
  const ha_url = (document.getElementById("hm-ha-url") as HTMLInputElement)?.value.trim() || "";
  const ha_token = (document.getElementById("hm-ha-tok") as HTMLInputElement)?.value.trim() || "";
  const emailsRaw = (document.getElementById("hm-emails") as HTMLInputElement)?.value.trim() || "";
  const invRole = (document.getElementById("hm-role") as HTMLSelectElement)?.value || "member";
  const msg = document.getElementById("hm-msg")!;
  if (!name) { setWzStep(1); msg.textContent = "Nom requis"; return; }
  msg.textContent = "Création + géocodage météo…";
  const r = await fetch("/api/homes", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, city, tariff_provider, power_kva, ha_url, ha_token }),
  });
  const data = await r.json().catch(() => ({}));
  if (r.ok && data.id) {
    if (emailsRaw) {
      for (const em of emailsRaw.split(",").map((s) => s.trim()).filter((s) => s.includes("@"))) {
        await fetch(`/api/homes/${encodeURIComponent(data.id)}/members`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: em, role: invRole }),
        }).catch(() => {});
      }
    }
    (document.getElementById("hm-name") as HTMLInputElement).value = "";
    (document.getElementById("hm-ha-url") as HTMLInputElement).value = "";
    (document.getElementById("hm-ha-tok") as HTMLInputElement).value = "";
    (document.getElementById("hm-emails") as HTMLInputElement).value = "";
    msg.textContent = "";
    closeHmModal();
    await fetchHomes();
    switchHome(data.id);
  } else {
    msg.textContent = data.error || "Erreur";
  }
});

const closeFlowModal = async () => {
  const modal = document.getElementById("flow-modal");
  if (modal) modal.hidden = true;
  if (S.activeFlow) {
    const { homeId, flowId } = S.activeFlow;
    S.activeFlow = null;
    fetch(`/api/homes/${encodeURIComponent(homeId)}/ha/flow/${encodeURIComponent(flowId)}`, { method: "DELETE" }).catch(() => {});
  }
};
document.getElementById("fl-close")?.addEventListener("click", closeFlowModal);
document.getElementById("fl-cancel")?.addEventListener("click", closeFlowModal);
document.getElementById("fl-submit")?.addEventListener("click", async () => {
  const fl = S.activeFlow;
  if (!fl) return;
  const payload: Record<string, any> = {};
  document.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-fl-field]").forEach((el) => {
    const k = el.dataset.flField!;
    const t = el.dataset.flType || "string";
    if (t === "boolean") payload[k] = (el as HTMLInputElement).checked;
    else if (t === "integer") { const n = parseInt(el.value, 10); if (!Number.isNaN(n)) payload[k] = n; }
    else if (t === "float") { const n = parseFloat(el.value); if (!Number.isNaN(n)) payload[k] = n; }
    else if (el.value !== "") payload[k] = el.value;
  });
  const btn = document.getElementById("fl-submit") as HTMLButtonElement;
  const msg = document.getElementById("fl-msg")!;
  btn.disabled = true;
  msg.textContent = "Validation en cours…";
  const r = await fetch(`/api/homes/${encodeURIComponent(fl.homeId)}/ha/flow/${encodeURIComponent(fl.flowId)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    btn.disabled = false;
    msg.innerHTML = `<span style="color:var(--al)">${esc(data.error || "Erreur")}</span>`;
    return;
  }
  if (data.type === "create_entry") {
    S.activeFlow = null;
    document.getElementById("flow-modal")!.hidden = true;
    await fetchHomeHa(fl.homeId);
    render(true);
  } else {
    fl.step = data;
    renderFlowStepModal();
  }
});
