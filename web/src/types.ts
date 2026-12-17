/* Types matching the Rust backend. */

export interface Inverter { sn: string; full_sn: string; watts: number; max_watts: number; }
export interface EnphaseData {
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
export interface FreeboxHost {
  name: string; custom_name: string | null; ip: string; mac: string; vendor: string;
  host_type: string; active: boolean; reachable: boolean; last_seen: number; first_activity: number;
  trusted: boolean; is_private_mac: boolean; note: string;
  link_type: string; signal_dbm: number | null; rx_bytes: number | null; tx_bytes: number | null; conn_duration: number | null;
}
export interface WifiStation {
  mac: string; hostname: string; band: string; signal_dbm: number; conn_duration: number;
  rx_bytes: number; tx_bytes: number; rx_rate: number; tx_rate: number;
}
export interface SwitchPort { id: number; name: string; link: string; speed: string; mode: string; devices: string[]; }
export interface SecurityAudit {
  score: number; dmz_enabled: boolean; dmz_ip: string; port_forwards_count: number;
  untrusted_active: number; weak_signal_unknown: number; private_mac_active: number;
  double_nat_detected: boolean;
  checks: { label: string; status: "ok" | "warn" | "alert"; detail: string }[];
}
export interface FreeboxData {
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
export interface HabitStatus {
  ready: boolean; hours_collected: number; required_hours: number; current_hour: number;
  usual_w: number | null; upper_bound_w: number | null; smoothed_w: number | null; delta_w: number | null;
  state: "calibrating" | "normal" | "elevated" | "unusual"; summary: string;
}
export interface AnomalyRecord { id: number; ts: number; kind: string; severity: string; title: string; detail: string; value: number | null; baseline: number | null; ack: boolean; }
export interface LanEvent { id: number; ts: number; mac: string; name: string; ip: string; event: string; detail: string; }
export interface NetPoint { ts: number; label: string; down_mbps: number; up_mbps: number; cpu_c: number | null; lan_active: number; }
export interface WeatherData {
  city: string; lat: number; lon: number;
  temp_c: number | null; feels_like_c: number | null; humidity_pct: number | null;
  wind_kmh: number | null; cloud_pct: number | null; solar_wm2: number | null;
  condition: string; is_day: boolean; min_c: number | null; max_c: number | null;
  precip_mm: number | null; model: string; updated_at: number;
}
export interface PowerTariff { kva: number; base_ttc: number; base_sub_year_ttc: number; hp_ttc: number; hc_ttc: number; hphc_sub_year_ttc: number; }
export interface CreTariffCatalog { source: string; effective_date: string; synced_at: number; live_open_data: boolean; powers: PowerTariff[]; }
export interface HaEntity {
  entity_id: string; domain: string; name: string; state: string;
  unit: string | null; device_class: string | null;
  current_temp: number | null; target_temp: number | null;
  hvac_modes: string[]; brightness_pct: number | null; battery_pct?: number | null;
  supports_webrtc?: boolean;
  supports_blink_live?: boolean;
  online?: boolean | null;
  wired?: boolean | null;
  brand?: string | null;
  temperature_c?: number | null;
  wifi_dbm?: number | null;
  battery_low?: boolean | null;
  motion_enabled?: boolean | null;
  last_changed: string;
}
export interface HomeIntegration { entry_id: string; home_id: string; domain: string; title: string; created_at: number; }
export interface HaOverview {
  configured: boolean; reachable: boolean; is_builtin_hub: boolean; ha_url: string; version: string | null;
  total_entities: number; power_w: number | null; integrations: HomeIntegration[];
  climates: HaEntity[]; switches_lights: HaEntity[]; locks: HaEntity[];
  sensors: HaEntity[]; cameras: HaEntity[]; alarms?: HaEntity[]; trackers: HaEntity[];
  error: string | null;
}
export interface HomePublic {
  id: string; name: string; city: string; lat: number; lon: number;
  tariff_provider: string; power_kva: number; enphase_ip: string; freebox_host: string;
  ha_url?: string; created_at: number; my_role: string; members_count: number; is_primary: boolean; ha_configured?: boolean;
  address?: string; model?: HomeModel | null;
}
export interface Building { ring: [number, number][]; height_m: number; levels: number | null; usage: string; area_m2: number; dist_m: number; }
export interface HomeModel { ring: [number, number][]; height_m: number; levels: number | null; usage: string; neighbors: Building[]; source: string; }
export interface ModelLookup { point: { label: string; city: string; lat: number; lon: number; score: number }; buildings: Building[]; suggested: number | null; }
export interface HomeMember { home_id: string; email: string; role: string; added_at: number; }
export interface AppSettings {
  tariff_mode: string; tariff_provider?: string; power_kva?: number; auto_sync_tariff?: boolean; price_hp_eur: number; price_hc_eur: number; hc_start_hour: number; hc_end_hour: number;
  alert_sensitivity: string; alert_new_mac: boolean; alert_freebox_cpu_c: number; alert_upload_mbps: number;
  alert_voltage_min: number; alert_voltage_max: number; min_baseline_hours: number;
}
export interface ImportSummaryLinky {
  prm_masked: string; imported_at: number; days_requested: number;
  hours_inserted: number; hours_total_in_db: number; points_cons: number; points_prod: number;
  date_from: string; date_to: string; note: string;
}
export interface ImportSummaryCsv {
  filename: string; imported_at: number; rows_parsed: number;
  hours_inserted: number; hours_total_in_db: number;
  total_cons_kwh: number; total_prod_kwh: number;
  date_from: string; date_to: string; interval_minutes: number;
}
export interface TelemetrySnapshot {
  ts: number; paris_time: string; tariff_slot: string; tariff_eur_kwh: number; hourly_cost_eur: number;
  enphase: EnphaseData; freebox: FreeboxData; habit: HabitStatus;
  active_anomalies: AnomalyRecord[]; recent_anomalies: AnomalyRecord[];
  lan_events: LanEvent[]; talon_kw: number | null;
  settings: AppSettings;
  sources: {
    enphase_configured: boolean; enphase_ip: string; freebox_paired: boolean; freebox_host: string;
    go2rtc_online?: boolean; cameras_count?: number;
    linky_last_import?: ImportSummaryLinky | null;
    enphase_csv_last_import?: ImportSummaryCsv | null;
  };
  weather?: WeatherData | null;
  cre_tariffs?: CreTariffCatalog | null;
  user_email?: string | null;
}
export interface CameraPublic {
  id: string; name: string; location: string; kind: string; source_masked: string;
  enabled: boolean; created_at: number; stream_mp4: string; stream_mjpeg: string;
  snapshot_url: string; local_direct: boolean;
}
export interface CamerasOverview { go2rtc_online: boolean; go2rtc_version: string | null; cameras: CameraPublic[]; }
export interface LanScanFinding {
  ip: string; name: string; vendor: string; mac: string; open_ports: number[];
  detected_role: string; direct_stream_possible: boolean; suggested_kind: string;
  suggested_url: string; note: string;
}
export interface LanScanResponse { scanned_hosts: number; subnet: string; deco_nat_warning: boolean; findings: LanScanFinding[]; }
export interface AccessEmailsResponse { configured: boolean; policy_name: string; session_duration: string; current_user: string | null; emails: string[]; }

/* ── Energy history ──────────────────────────────────────────────── */
export type Unit = "day" | "week" | "month" | "year";
export type Metric = "cons" | "prod";
export interface Totals {
  cons_kwh: number; prod_kwh: number; import_kwh: number; export_kwh: number;
  self_kwh: number; cost_eur: number; saved_eur: number; hours: number;
}
export interface CompareBucket { label: string; a_cons: number | null; a_prod: number | null; b_cons: number | null; b_prod: number | null; }
export interface Comparison {
  available: boolean; unit: Unit; reference: "yoy" | "prev" | "custom"; in_progress: boolean;
  a: { start: string; end: string; label: string; totals: Totals };
  b: { start: string; end: string; label: string; totals: Totals };
  b_full: Totals;
  cmp: { a_cons: number; b_cons: number; a_prod: number; b_prod: number; coverage: number; since: string | null };
  buckets: CompareBucket[];
  forecast?: { cons_kwh: number; cost_eur: number } | null;
  temp_a?: number | null; temp_b?: number | null;
}
export interface EnergySummary {
  available: boolean; now: number; data_start: string | null;
  periods: Comparison[];
  talon: { now_kw: number | null; ref_kw: number | null; nights: number };
  ref_hour_kw: number | null;
}
export interface SeriesPoint {
  ts: number; label: string; cons_kwh: number; prod_kwh: number; import_kwh: number; export_kwh: number;
  max_kw: number; cost_eur: number; saved_eur: number; hours: number;
  normal_kwh?: number | null;
}
export interface Series {
  available: boolean; step: "5m" | "1h" | "1d" | "1mo"; step_hours: number; from: number; to: number;
  points: SeriesPoint[]; totals: Totals; last_year: Totals | null; data_start: number | null; data_end: number | null;
}
export interface Unavailable { available: false; }

/* ── Habits, episodes, probable appliances ──────────────────────── */
export interface HeatCol {
  key: string; ts: number; label: string; kw: (number | null)[]; normal: (number | null)[];
  kwh: number; normal_kwh: number | null; cost_eur: number; extra_eur: number;
}
export interface Heatmap { unit: "day" | "month"; cols: HeatCol[]; scale_kw: number; dev_kw: number; }
export type EpisodeKind = "heating" | "continuous" | "ev" | "unusual";
export interface Episode {
  start: number; end: number; ongoing: boolean; excess_kwh: number; excess_eur: number; mean_kw: number;
  night_share: number; probable: EpisodeKind; label: string | null; temp_delta: number | null;
}
export type UsageKey = "base" | "unusual" | "heating" | "cooling" | "rest";
export interface Usage { key: UsageKey; kwh: number; eur: number; }
export interface Insights {
  available: boolean; heatmap: Heatmap; episodes: Episode[]; usage: Usage[];
  model: { base_kwh: number; heat: number; cool: number; days: number } | null;
}
export type LoadKey = "ev" | "water" | "kettle" | "microwave" | "cooking" | "washing" | "dryer" | "heater" | "ac" | "unknown";
export interface SeenLoad { key: LoadKey; count: number; kwh: number; eur: number; kw: number; last: number; active: boolean; }
export interface LoadsReport { available: boolean; from: number; to: number; seen: SeenLoad[]; episode: Episode | null; base_kw: number | null; }
export type PlaceKind = "lan" | "camera" | "ha";
export interface Placement { kind: PlaceKind; key: string; level: number; x: number | null; y: number | null; angle: number | null; owner: string; }

export interface AiDetectionBox {
  label: string;
  label_fr: string;
  score: number;
  norm?: [number, number, number, number];
  motion_pct?: number;
}
export interface AiTrackBox {
  l: string;
  g: string;
  s: number;
  n: [number, number, number, number];
}
export interface AiTrackFrame {
  t: number;
  boxes: AiTrackBox[];
}
export interface NotificationMeta {
  detections?: AiDetectionBox[];
  tracks?: AiTrackFrame[];
  frame_motion_pct?: number;
  trigger_offset_sec?: number;
  clip_duration_sec?: number;
}
export interface NotificationItem {
  id: number;
  ts: number;
  home_id: string;
  category: string;
  severity: string;
  title: string;
  detail: string;
  entity_id: string | null;
  has_image?: boolean;
  has_video?: boolean;
  read: boolean;
  meta?: NotificationMeta | null;
}
export interface NotificationsResponse {
  items: NotificationItem[];
  unread_count: number;
}
