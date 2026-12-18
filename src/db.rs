use crate::config::AppSettings;
use crate::freebox::FreeboxHost;
use crate::ha::HomeIntegration;
use crate::homes::{HomeInvite, HomeMember, HomeRecord};
use chrono::{Datelike, Duration, TimeZone, Timelike, Utc};
use chrono_tz::Europe::Paris;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;
use std::sync::Mutex;

mod insights;
pub use insights::Placement;


#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CameraRecord {
    pub id: String,
    pub name: String,
    pub location: String,
    pub kind: String,
    pub source_url: String,
    pub enabled: bool,
    pub created_at: i64,
}

#[derive(Debug, Clone)]
pub struct ImportedHourlyBucket {
    pub bucket_ts: i64,
    pub date_paris: String,
    pub dow: i64,
    pub hour_paris: i64,
    pub cons_sum: f64,
    pub cons_max: f64,
    pub prod_sum: f64,
    pub net_sum: f64,
    pub n: i64,
}

/// Camera detections closer than this belong to one incident.
const INCIDENT_SEC: i64 = 180;

pub struct Db {
    conn: Mutex<Connection>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HistoryPoint {
    pub ts: i64,
    pub label: String,
    pub cons_kw: f64,
    pub cons_max_kw: f64,
    pub prod_kw: f64,
    pub net_kw: f64,
    pub baseline_kw: Option<f64>,
    pub baseline_hi_kw: Option<f64>,
    pub cost_eur: f64,
    pub saved_eur: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HistoryResponse {
    pub range: String,
    pub unit: String,
    pub kind: String,
    pub points: Vec<HistoryPoint>,
    pub total_cons_kwh: f64,
    pub total_prod_kwh: f64,
    pub total_cost_eur: f64,
    pub solar_saved_eur: f64,
    pub peak_val: f64,
    pub peak_label: String,
    pub talon_kw: Option<f64>,
    pub peaks: Vec<PeakEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PeakEntry {
    pub ts: i64,
    pub label: String,
    pub title: String,
    pub sub: String,
    pub kw: f64,
    pub is_top: bool,
    pub is_anomaly: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HeatmapCell {
    pub cons_kw: Option<f64>,
    pub prod_kw: Option<f64>,
    pub is_future: bool,
    pub is_now: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HeatmapDay {
    pub date: String,
    pub label: String,
    pub is_today: bool,
    pub cons_kwh: f64,
    pub prod_kwh: f64,
    pub hours: Vec<HeatmapCell>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HeatmapResponse {
    pub days: Vec<HeatmapDay>,
    pub peak_thr_kw: f64,
    pub busiest_hour: Option<(u8, f64)>,
    pub quietest_hour: Option<(u8, f64)>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HourlyHabit {
    pub hour: u8,
    pub mean_w: f64,
    pub std_w: f64,
    pub count: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CameraZone {
    pub id: String,
    pub name: String,
    pub color: String,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    #[serde(default = "default_true_db")]
    pub active: bool,
    /// `"include"` (alert zone, default) or `"exclude"` (Frigate-style object filter mask)
    #[serde(default = "default_zone_mode")]
    pub mode: String,
}

fn default_true_db() -> bool { true }
fn default_zone_mode() -> String { "include".to_string() }

fn default_power_mode() -> String {
    "battery_pir".to_string()
}
fn default_wake_duration_sec() -> i64 {
    45
}
fn default_min_confidence() -> u8 { 48 }
fn default_pre_roll_sec() -> u8 { 10 }
fn default_post_roll_sec() -> u8 { 5 }
fn default_all_days() -> Vec<u8> { vec![1, 2, 3, 4, 5, 6, 7] }

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScheduleWindow {
    pub start: String,
    pub end: String,
    #[serde(default = "default_all_days")]
    pub days: Vec<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CameraConfigRecord {
    pub entity_id: String,
    pub home_id: String,
    pub enabled: bool,
    pub notify_person: bool,
    pub notify_motion: bool,
    pub notify_sound: bool,
    pub save_snapshots: bool,
    pub schedule_enabled: bool,
    pub schedule_start: String,   // "22:00"
    pub schedule_end: String,     // "07:00"
    pub cooldown_sec: i64,        // 15, 60, 300, 900
    pub webhook_url: String,      // optional ntfy/Discord/Telegram/custom POST webhook
    pub ha_action_entity: String, // optional light.*/switch.* to turn_on on trigger
    pub zones: Vec<CameraZone>,
    #[serde(default = "default_power_mode")]
    pub power_mode: String,         // "battery_pir" | "always_on" | "manual"
    #[serde(default = "default_wake_duration_sec")]
    pub wake_duration_sec: i64,     // 15..=300 (default 45s on PIR/event wake)
    #[serde(default)]
    pub wake_sensor_entity: String, // optional binary_sensor.* / event.* HA trigger
    #[serde(default)]
    pub frigate_name: String,       // optional explicit Frigate camera slug override
    #[serde(default = "default_true_db")]
    pub notify_animal: bool,        // dogs, cats, birds
    #[serde(default = "default_true_db")]
    pub notify_vehicle: bool,       // cars, trucks, bikes, motorcycles
    #[serde(default = "default_min_confidence")]
    pub min_confidence: u8,         // 30..=90 % YOLOX confidence threshold
    #[serde(default = "default_true_db")]
    pub show_bbox: bool,            // draw crisp #22c55e emerald green bounding box
    #[serde(default = "default_all_days")]
    pub schedule_days: Vec<u8>,     // 1=Mon .. 7=Sun (Europe/Paris)
    #[serde(default)]
    pub schedule_windows: Vec<ScheduleWindow>, // optional multi-slot schedules
    #[serde(default = "default_pre_roll_sec")]
    pub pre_roll_sec: u8,           // 3..=18 s before trigger
    #[serde(default = "default_post_roll_sec")]
    pub post_roll_sec: u8,          // 2..=10 s after trigger
}

impl CameraConfigRecord {
    pub fn default_for(home_id: &str, entity_id: &str) -> Self {
        Self {
            entity_id: entity_id.to_string(),
            home_id: home_id.to_string(),
            enabled: true,
            notify_person: true,
            notify_motion: true,
            notify_sound: true,
            save_snapshots: true,
            schedule_enabled: false,
            schedule_start: "22:00".to_string(),
            schedule_end: "07:00".to_string(),
            cooldown_sec: 30,
            webhook_url: String::new(),
            ha_action_entity: String::new(),
            zones: Vec::new(),
            power_mode: default_power_mode(),
            wake_duration_sec: default_wake_duration_sec(),
            wake_sensor_entity: String::new(),
            frigate_name: String::new(),
            notify_animal: true,
            notify_vehicle: true,
            min_confidence: default_min_confidence(),
            show_bbox: true,
            schedule_days: default_all_days(),
            schedule_windows: Vec::new(),
            pre_roll_sec: default_pre_roll_sec(),
            post_roll_sec: default_post_roll_sec(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PushDevice {
    pub token: String,
    pub user_email: String,
    pub platform: String,
    pub apns_env: String,
    pub device_name: String,
    pub updated_at: i64,
}

fn default_quiet_start() -> String { "23:00".to_string() }
fn default_quiet_end() -> String { "07:00".to_string() }
fn default_night_start() -> String { "22:30".to_string() }
fn default_night_end() -> String { "07:00".to_string() }
fn default_push_cooldown() -> i64 { 180 }

/// Per-member, per-home notification preferences so each household member chooses
/// independently which alerts & cameras reach their phone (defaults to Scenario B:
/// silent daytime recording while home is occupied on Freebox Wi-Fi, instant Person push
/// when away or during night guard 22:30-07:00, Doorbell 24/7, 3-min anti-burst cooldown).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MemberNotifPrefs {
    #[serde(default = "default_true_db")]
    pub push_enabled: bool,
    #[serde(default = "default_true_db")]
    pub doorbell: bool,
    #[serde(default = "default_true_db")]
    pub camera_person: bool,
    #[serde(default)]
    pub camera_motion: bool,
    #[serde(default)]
    pub camera_vehicles: bool,
    #[serde(default = "default_true_db")]
    pub smart_presence: bool,
    #[serde(default = "default_night_start")]
    pub night_start: String,
    #[serde(default = "default_night_end")]
    pub night_end: String,
    #[serde(default)]
    pub presence_macs: Vec<String>,
    #[serde(default = "default_push_cooldown")]
    pub push_cooldown_sec: i64,
    #[serde(default = "default_true_db")]
    pub network: bool,
    #[serde(default = "default_true_db")]
    pub energy: bool,
    #[serde(default)]
    pub muted_cameras: Vec<String>,
    #[serde(default)]
    pub quiet_enabled: bool,
    #[serde(default = "default_quiet_start")]
    pub quiet_start: String,
    #[serde(default = "default_quiet_end")]
    pub quiet_end: String,
    #[serde(default = "default_true_db")]
    pub quiet_allow_doorbell: bool,
}

impl Default for MemberNotifPrefs {
    fn default() -> Self {
        Self {
            push_enabled: true,
            doorbell: true,
            camera_person: true,
            camera_motion: false,
            camera_vehicles: false,
            smart_presence: true,
            night_start: default_night_start(),
            night_end: default_night_end(),
            presence_macs: Vec::new(),
            push_cooldown_sec: default_push_cooldown(),
            network: true,
            energy: true,
            muted_cameras: Vec::new(),
            quiet_enabled: false,
            quiet_start: default_quiet_start(),
            quiet_end: default_quiet_end(),
            quiet_allow_doorbell: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NotificationRecord {
    pub id: i64,
    pub ts: i64,
    pub home_id: String,
    pub category: String,
    pub severity: String,
    pub title: String,
    pub detail: String,
    pub entity_id: Option<String>,
    pub has_image: bool,
    pub has_video: bool,
    pub read: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub meta: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AnomalyRecord {
    pub id: i64,
    pub ts: i64,
    pub kind: String,
    pub severity: String,
    pub title: String,
    pub detail: String,
    pub value: Option<f64>,
    pub baseline: Option<f64>,
    pub ack: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LanEvent {
    pub id: i64,
    pub ts: i64,
    pub mac: String,
    pub name: String,
    pub ip: String,
    pub event: String,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NetworkHistoryPoint {
    pub ts: i64,
    pub label: String,
    pub down_mbps: f64,
    pub up_mbps: f64,
    pub cpu_c: Option<f64>,
    pub lan_active: i64,
}

#[derive(Debug, Clone)]
pub struct EnergyRow {
    pub ts: i64,
    pub date: String,
    pub hour: u8,
    pub cons_w: f64,
    pub prod_w: f64,
    pub max_w: f64,
}

#[derive(Debug, Clone)]
pub struct SampleInput {
    pub ts: i64,
    pub cons_w: f64,
    pub prod_w: f64,
    pub net_w: f64,
    pub voltage_v: Option<f64>,
    pub current_a: Option<f64>,
    pub freq_hz: Option<f64>,
    pub pf: Option<f64>,
    pub apparent_va: Option<f64>,
    pub fbx_down: Option<f64>,
    pub fbx_up: Option<f64>,
    pub fbx_cpu: Option<f64>,
    pub fbx_box: Option<f64>,
    pub lan_active: i64,
}

impl Db {
    pub fn open(path: &Path) -> rusqlite::Result<Self> {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let conn = Connection::open(path)?;
        conn.execute_batch(
            "
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA busy_timeout = 5000;

            CREATE TABLE IF NOT EXISTS samples (
                ts INTEGER PRIMARY KEY,
                cons_w REAL NOT NULL,
                prod_w REAL NOT NULL,
                net_w REAL NOT NULL,
                voltage_v REAL,
                current_a REAL,
                freq_hz REAL,
                pf REAL,
                apparent_va REAL,
                fbx_down REAL,
                fbx_up REAL,
                fbx_cpu REAL,
                fbx_box REAL,
                lan_active INTEGER
            );

            CREATE TABLE IF NOT EXISTS rollups_5m (
                bucket_ts INTEGER PRIMARY KEY,
                cons_sum REAL NOT NULL,
                cons_max REAL NOT NULL,
                prod_sum REAL NOT NULL,
                net_sum REAL NOT NULL,
                n INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS rollups_1h (
                bucket_ts INTEGER PRIMARY KEY,
                date_paris TEXT NOT NULL,
                dow INTEGER NOT NULL,
                hour_paris INTEGER NOT NULL,
                cons_sum REAL NOT NULL,
                cons_max REAL NOT NULL,
                prod_sum REAL NOT NULL,
                net_sum REAL NOT NULL,
                n INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS lan_devices (
                mac TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                custom_name TEXT,
                ip TEXT NOT NULL,
                vendor TEXT NOT NULL,
                host_type TEXT NOT NULL,
                trusted INTEGER NOT NULL DEFAULT 1,
                first_seen INTEGER NOT NULL,
                last_seen INTEGER NOT NULL,
                active INTEGER NOT NULL DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS anomalies (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ts INTEGER NOT NULL,
                kind TEXT NOT NULL,
                severity TEXT NOT NULL,
                title TEXT NOT NULL,
                detail TEXT NOT NULL,
                value REAL,
                baseline REAL,
                ack INTEGER NOT NULL DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS kv (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_rollups_1h_hour ON rollups_1h(hour_paris);
            CREATE INDEX IF NOT EXISTS idx_rollups_1h_date ON rollups_1h(date_paris);
            CREATE TABLE IF NOT EXISTS lan_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ts INTEGER NOT NULL,
                mac TEXT NOT NULL,
                name TEXT NOT NULL,
                ip TEXT NOT NULL,
                event TEXT NOT NULL,
                detail TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_anomalies_ts ON anomalies(ts DESC);
            CREATE INDEX IF NOT EXISTS idx_lan_events_ts ON lan_events(ts DESC);
            CREATE TABLE IF NOT EXISTS homes (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                city TEXT NOT NULL DEFAULT 'Grenoble',
                lat REAL NOT NULL DEFAULT 45.1885,
                lon REAL NOT NULL DEFAULT 5.7245,
                tariff_provider TEXT NOT NULL DEFAULT 'trv_greenalp',
                power_kva INTEGER NOT NULL DEFAULT 6,
                enphase_ip TEXT NOT NULL DEFAULT '',
                freebox_host TEXT NOT NULL DEFAULT '',
                created_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS home_members (
                home_id TEXT NOT NULL,
                email TEXT NOT NULL,
                role TEXT NOT NULL DEFAULT 'member',
                added_at INTEGER NOT NULL,
                PRIMARY KEY (home_id, email)
            );
            CREATE TABLE IF NOT EXISTS geg_periods (
                home_id TEXT NOT NULL,
                start_date TEXT NOT NULL,
                end_date TEXT NOT NULL,
                consumption_kwh REAL NOT NULL,
                PRIMARY KEY (home_id, start_date, end_date)
            );
            CREATE TABLE IF NOT EXISTS home_invites (
                token TEXT PRIMARY KEY,
                home_id TEXT NOT NULL,
                home_name TEXT NOT NULL,
                city TEXT NOT NULL DEFAULT 'Grenoble',
                email TEXT NOT NULL,
                role TEXT NOT NULL,
                invited_by TEXT NOT NULL,
                inviter_name TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                accepted_at INTEGER
            );
            CREATE TABLE IF NOT EXISTS home_integrations (
                entry_id TEXT PRIMARY KEY,
                home_id TEXT NOT NULL,
                domain TEXT NOT NULL,
                title TEXT NOT NULL,
                created_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS home_entity_assignments (
                entity_id TEXT PRIMARY KEY,
                home_id TEXT NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS notifications (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ts INTEGER NOT NULL,
                home_id TEXT NOT NULL,
                category TEXT NOT NULL,
                severity TEXT NOT NULL DEFAULT 'info',
                title TEXT NOT NULL,
                detail TEXT NOT NULL DEFAULT '',
                entity_id TEXT,
                image_path TEXT,
                video_path TEXT,
                read INTEGER NOT NULL DEFAULT 0
            );
            CREATE INDEX IF NOT EXISTS idx_notifications_home_ts ON notifications(home_id, ts DESC);
            CREATE TABLE IF NOT EXISTS push_devices (
                token TEXT PRIMARY KEY,
                user_email TEXT NOT NULL,
                platform TEXT NOT NULL DEFAULT 'ios',
                apns_env TEXT NOT NULL DEFAULT 'production',
                device_name TEXT NOT NULL DEFAULT '',
                updated_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_push_devices_email ON push_devices(lower(user_email));
            CREATE TABLE IF NOT EXISTS member_notif_prefs (
                home_id TEXT NOT NULL,
                user_email TEXT NOT NULL,
                prefs_json TEXT NOT NULL,
                updated_at INTEGER NOT NULL,
                PRIMARY KEY (home_id, user_email)
            );
            CREATE TABLE IF NOT EXISTS camera_configs (
                entity_id TEXT PRIMARY KEY,
                home_id TEXT NOT NULL,
                config_json TEXT NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS cameras (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                location TEXT NOT NULL,
                kind TEXT NOT NULL,
                source_url TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 1,
                created_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS weather_daily (
                loc TEXT NOT NULL,
                date TEXT NOT NULL,
                tmean REAL NOT NULL,
                PRIMARY KEY (loc, date)
            );
            CREATE TABLE IF NOT EXISTS energy_labels (
                home_id TEXT NOT NULL,
                start_ts INTEGER NOT NULL,
                label TEXT NOT NULL,
                PRIMARY KEY (home_id, start_ts)
            );
            CREATE TABLE IF NOT EXISTS placements (
                home_id TEXT NOT NULL,
                kind TEXT NOT NULL,
                key TEXT NOT NULL,
                level INTEGER NOT NULL DEFAULT 0,
                x REAL,
                y REAL,
                angle REAL,
                owner TEXT NOT NULL DEFAULT '',
                updated_at INTEGER NOT NULL,
                PRIMARY KEY (home_id, kind, key)
            );
            ",
        )?;
        let _ = conn.execute("ALTER TABLE notifications ADD COLUMN image_path TEXT", []);
        let _ = conn.execute("ALTER TABLE notifications ADD COLUMN video_path TEXT", []);
        let _ = conn.execute("ALTER TABLE notifications ADD COLUMN meta_json TEXT", []);
        let _ = conn.execute("ALTER TABLE notifications ADD COLUMN detection INTEGER NOT NULL DEFAULT 0", []);
        let _ = conn.execute("ALTER TABLE homes ADD COLUMN ha_url TEXT NOT NULL DEFAULT ''", []);
        let _ = conn.execute("ALTER TABLE homes ADD COLUMN ha_token TEXT NOT NULL DEFAULT ''", []);
        let _ = conn.execute("ALTER TABLE homes ADD COLUMN address TEXT NOT NULL DEFAULT ''", []);
        let _ = conn.execute("ALTER TABLE homes ADD COLUMN model TEXT NOT NULL DEFAULT ''", []);
        Ok(Self { conn: Mutex::new(conn) })
    }

    pub fn load_settings(&self) -> AppSettings {
        let c = self.conn.lock().unwrap();
        let val: Option<String> = c
            .query_row("SELECT value FROM kv WHERE key = 'settings'", [], |r| r.get(0))
            .optional()
            .unwrap_or(None);
        match val {
            Some(raw) => serde_json::from_str(&raw).unwrap_or_default(),
            None => AppSettings::default(),
        }
    }

    pub fn save_settings(&self, s: &AppSettings) -> rusqlite::Result<()> {
        let raw = serde_json::to_string(s).unwrap_or_else(|_| "{}".into());
        let c = self.conn.lock().unwrap();
        c.execute(
            "INSERT INTO kv(key, value) VALUES ('settings', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![raw],
        )?;
        Ok(())
    }

    pub fn record_sample(&self, s: &SampleInput) -> rusqlite::Result<()> {
        let c = self.conn.lock().unwrap();
        c.execute(
            "INSERT OR REPLACE INTO samples (ts, cons_w, prod_w, net_w, voltage_v, current_a, freq_hz, pf, apparent_va, fbx_down, fbx_up, fbx_cpu, fbx_box, lan_active)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)",
            params![s.ts, s.cons_w, s.prod_w, s.net_w, s.voltage_v, s.current_a, s.freq_hz, s.pf, s.apparent_va, s.fbx_down, s.fbx_up, s.fbx_cpu, s.fbx_box, s.lan_active],
        )?;

        let b5 = (s.ts / 300) * 300;
        c.execute(
            "INSERT INTO rollups_5m (bucket_ts, cons_sum, cons_max, prod_sum, net_sum, n)
             VALUES (?1, ?2, ?2, ?3, ?4, 1)
             ON CONFLICT(bucket_ts) DO UPDATE SET
               cons_sum = cons_sum + excluded.cons_sum,
               cons_max = MAX(cons_max, excluded.cons_max),
               prod_sum = prod_sum + excluded.prod_sum,
               net_sum = net_sum + excluded.net_sum,
               n = n + 1",
            params![b5, s.cons_w, s.prod_w, s.net_w],
        )?;

        let dt = Utc.timestamp_opt(s.ts, 0).single().unwrap_or_else(Utc::now).with_timezone(&Paris);
        let b1h = (s.ts / 3600) * 3600;
        let date_paris = dt.format("%Y-%m-%d").to_string();
        let dow = dt.weekday().num_days_from_sunday() as i64;
        let hour_paris = dt.hour() as i64;

        c.execute(
            "INSERT INTO rollups_1h (bucket_ts, date_paris, dow, hour_paris, cons_sum, cons_max, prod_sum, net_sum, n)
             VALUES (?1, ?2, ?3, ?4, ?5, ?5, ?6, ?7, 1)
             ON CONFLICT(bucket_ts) DO UPDATE SET
               cons_sum = cons_sum + excluded.cons_sum,
               cons_max = MAX(cons_max, excluded.cons_max),
               prod_sum = prod_sum + excluded.prod_sum,
               net_sum = net_sum + excluded.net_sum,
               n = n + 1",
            params![b1h, date_paris, dow, hour_paris, s.cons_w, s.prod_w, s.net_w],
        )?;

        // Periodic pruning (cheap, only every ~50th insert)
        if s.ts % 600 < 12 {
            let _ = c.execute("DELETE FROM samples WHERE ts < ?1", params![s.ts - 48 * 3600]);
            let _ = c.execute("DELETE FROM rollups_5m WHERE bucket_ts < ?1", params![s.ts - 35 * 86400]);
        }
        Ok(())
    }

    /// Syncs LAN devices and returns any newly discovered UNTRUSTED devices (never fires on initial seed).
    pub fn sync_lan_devices(&self, hosts: &mut [FreeboxHost], now_ts: i64) -> Vec<FreeboxHost> {
        let c = self.conn.lock().unwrap();
        let existing_count: i64 = c
            .query_row("SELECT COUNT(*) FROM lan_devices", [], |r| r.get(0))
            .unwrap_or(0);
        let is_initial_seed = existing_count == 0;
        let mut newly_untrusted = Vec::new();

        for h in hosts.iter_mut() {
            if h.mac.is_empty() {
                continue;
            }
            let row: Option<(Option<String>, i64, i64)> = c
                .query_row(
                    "SELECT custom_name, trusted, active FROM lan_devices WHERE mac = ?1",
                    params![h.mac],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()
                .unwrap_or(None);

            match row {
                Some((custom_name, trusted, prev_active)) => {
                    h.custom_name = custom_name.filter(|s| !s.trim().is_empty());
                    h.trusted = trusted != 0;
                    let now_active = h.active as i64;
                    if prev_active != now_active {
                        let ev = if now_active == 1 { "joined" } else { "left" };
                        let disp = h.custom_name.as_deref().unwrap_or(&h.name);
                        let det = if !h.link_type.is_empty() {
                            if let Some(sig) = h.signal_dbm {
                                format!("{} · {} dBm", h.link_type, sig)
                            } else {
                                h.link_type.clone()
                            }
                        } else if !h.vendor.is_empty() {
                            h.vendor.clone()
                        } else {
                            "MAC privée".to_string()
                        };
                        let _ = c.execute(
                            "INSERT INTO lan_events (ts, mac, name, ip, event, detail) VALUES (?1,?2,?3,?4,?5,?6)",
                            params![now_ts, h.mac, disp, h.ip, ev, det],
                        );
                    }
                    let _ = c.execute(
                        "UPDATE lan_devices SET name = ?2, ip = ?3, vendor = ?4, host_type = ?5, last_seen = MAX(last_seen, ?6), active = ?7 WHERE mac = ?1",
                        params![h.mac, h.name, h.ip, h.vendor, h.host_type, if h.last_seen > 0 { h.last_seen } else { now_ts }, now_active],
                    );
                }
                None => {
                    let trusted_val: i64 = if is_initial_seed { 1 } else { 0 };
                    h.trusted = trusted_val != 0;
                    let _ = c.execute(
                        "INSERT INTO lan_devices (mac, name, custom_name, ip, vendor, host_type, trusted, first_seen, last_seen, active)
                         VALUES (?1, ?2, NULL, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                        params![h.mac, h.name, h.ip, h.vendor, h.host_type, trusted_val, now_ts, if h.last_seen > 0 { h.last_seen } else { now_ts }, h.active as i64],
                    );
                    if !is_initial_seed {
                        let _ = c.execute(
                            "INSERT INTO lan_events (ts, mac, name, ip, event, detail) VALUES (?1,?2,?3,?4,'new_device',?5)",
                            params![now_ts, h.mac, h.name, h.ip, if h.vendor.is_empty() { "MAC inconnue" } else { &h.vendor }],
                        );
                        if h.active {
                            newly_untrusted.push(h.clone());
                        }
                    }
                }
            }
        }
        newly_untrusted
    }

    pub fn update_device(&self, mac: &str, custom_name: Option<String>, trusted: Option<bool>) -> rusqlite::Result<()> {
        let c = self.conn.lock().unwrap();
        let mac_u = mac.to_uppercase();
        if let Some(cn) = custom_name {
            let trimmed = cn.trim().to_string();
            let val: Option<String> = if trimmed.is_empty() { None } else { Some(trimmed) };
            c.execute("UPDATE lan_devices SET custom_name = ?2 WHERE mac = ?1", params![mac_u, val])?;
        }
        if let Some(tr) = trusted {
            c.execute("UPDATE lan_devices SET trusted = ?2 WHERE mac = ?1", params![mac_u, tr as i64])?;
            if tr {
                // Auto-acknowledge new-device anomalies mentioning this MAC
                let pattern = format!("%{mac_u}%");
                let _ = c.execute("UPDATE anomalies SET ack = 1 WHERE kind = 'new_mac' AND detail LIKE ?1", params![pattern]);
            }
        }
        Ok(())
    }

    pub fn insert_anomaly(&self, ts: i64, kind: &str, severity: &str, title: &str, detail: &str, value: Option<f64>, baseline: Option<f64>) -> rusqlite::Result<i64> {
        let c = self.conn.lock().unwrap();
        c.execute(
            "INSERT INTO anomalies (ts, kind, severity, title, detail, value, baseline, ack) VALUES (?1,?2,?3,?4,?5,?6,?7,0)",
            params![ts, kind, severity, title, detail, value, baseline],
        )?;
        Ok(c.last_insert_rowid())
    }

    pub fn list_anomalies(&self, include_ack: bool, limit: usize) -> Vec<AnomalyRecord> {
        let c = self.conn.lock().unwrap();
        let sql = if include_ack {
            "SELECT id, ts, kind, severity, title, detail, value, baseline, ack FROM anomalies ORDER BY ts DESC LIMIT ?1"
        } else {
            "SELECT id, ts, kind, severity, title, detail, value, baseline, ack FROM anomalies WHERE ack = 0 ORDER BY ts DESC LIMIT ?1"
        };
        let mut stmt = match c.prepare(sql) {
            Ok(s) => s,
            Err(_) => return Vec::new(),
        };
        stmt.query_map(params![limit as i64], |r| {
            Ok(AnomalyRecord {
                id: r.get(0)?,
                ts: r.get(1)?,
                kind: r.get(2)?,
                severity: r.get(3)?,
                title: r.get(4)?,
                detail: r.get(5)?,
                value: r.get(6)?,
                baseline: r.get(7)?,
                ack: r.get::<_, i64>(8)? != 0,
            })
        })
        .map(|rows| rows.filter_map(Result::ok).collect())
        .unwrap_or_default()
    }

    pub fn list_lan_events(&self, limit: usize) -> Vec<LanEvent> {
        let c = self.conn.lock().unwrap();
        let mut stmt = match c.prepare("SELECT id, ts, mac, name, ip, event, detail FROM lan_events ORDER BY ts DESC LIMIT ?1") {
            Ok(s) => s,
            Err(_) => return Vec::new(),
        };
        stmt.query_map(params![limit as i64], |r| {
            Ok(LanEvent {
                id: r.get(0)?,
                ts: r.get(1)?,
                mac: r.get(2)?,
                name: r.get(3)?,
                ip: r.get(4)?,
                event: r.get(5)?,
                detail: r.get(6)?,
            })
        })
        .map(|rows| rows.filter_map(Result::ok).collect())
        .unwrap_or_default()
    }

    pub fn ack_anomaly(&self, id: i64) -> rusqlite::Result<()> {
        let c = self.conn.lock().unwrap();
        c.execute("UPDATE anomalies SET ack = 1 WHERE id = ?1", params![id])?;
        Ok(())
    }

    pub fn ack_all_anomalies(&self) -> rusqlite::Result<()> {
        let c = self.conn.lock().unwrap();
        c.execute("UPDATE anomalies SET ack = 1 WHERE ack = 0", [])?;
        Ok(())
    }

    /// Returns hourly baselines (0..23 in Europe/Paris) and total distinct hours collected.
    pub fn query_hourly_habits(&self) -> (HashMap<u8, HourlyHabit>, u32) {
        let c = self.conn.lock().unwrap();
        let total_hours: u32 = c
            .query_row("SELECT COUNT(*) FROM rollups_1h WHERE n >= 3", [], |r| r.get::<_, i64>(0))
            .unwrap_or(0) as u32;

        let mut by_hour: HashMap<u8, Vec<f64>> = HashMap::new();
        if let Ok(mut stmt) = c.prepare(
            "SELECT hour_paris, cons_sum / n FROM rollups_1h WHERE n >= 3 ORDER BY bucket_ts DESC LIMIT 720",
        ) {
            if let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, i64>(0)? as u8, r.get::<_, f64>(1)?))) {
                for row in rows.flatten() {
                    by_hour.entry(row.0).or_default().push(row.1);
                }
            }
        }

        let mut habits = HashMap::new();
        for (h, vals) in by_hour {
            if vals.is_empty() {
                continue;
            }
            let n = vals.len() as f64;
            let mean = vals.iter().sum::<f64>() / n;
            let var = vals.iter().map(|v| (v - mean).powi(2)).sum::<f64>() / n;
            let std = var.sqrt().max(350.0); // floor 350W prevents false triggers on quiet hours
            habits.insert(
                h,
                HourlyHabit {
                    hour: h,
                    mean_w: mean,
                    std_w: std,
                    count: vals.len() as u32,
                },
            );
        }
        (habits, total_hours)
    }

    /// 10-minute smoothed average consumption from recent raw samples.
    pub fn recent_smoothed_cons_w(&self, now_ts: i64, window_secs: i64) -> Option<(f64, usize)> {
        let c = self.conn.lock().unwrap();
        c.query_row(
            "SELECT AVG(cons_w), COUNT(*) FROM samples WHERE ts >= ?1",
            params![now_ts - window_secs],
            |r| Ok((r.get::<_, Option<f64>>(0)?, r.get::<_, i64>(1)? as usize)),
        )
        .ok()
        .and_then(|(avg, cnt)| avg.map(|v| (v, cnt)))
    }

    pub fn query_talon_kw(&self) -> Option<f64> {
        let c = self.conn.lock().unwrap();
        c.query_row(
            "SELECT AVG(cons_sum / n) / 1000.0 FROM (SELECT cons_sum, n FROM rollups_1h WHERE hour_paris IN (3, 4) AND n >= 3 ORDER BY bucket_ts DESC LIMIT 20)",
            [],
            |r| r.get::<_, Option<f64>>(0),
        )
        .ok()
        .flatten()
    }

    /// Hourly buckets in [from_ts, to_ts), mean power in W (Paris date/hour as stored).
    pub fn hourly_rows(&self, from_ts: i64, to_ts: i64) -> Vec<EnergyRow> {
        let c = self.conn.lock().unwrap();
        let mut stmt = match c.prepare(
            "SELECT bucket_ts, date_paris, hour_paris, cons_sum / n, prod_sum / n, cons_max
             FROM rollups_1h WHERE bucket_ts >= ?1 AND bucket_ts < ?2 AND n > 0 ORDER BY bucket_ts ASC",
        ) {
            Ok(s) => s,
            Err(_) => return Vec::new(),
        };
        stmt.query_map(params![from_ts, to_ts], |r| {
            Ok(EnergyRow {
                ts: r.get(0)?,
                date: r.get(1)?,
                hour: r.get::<_, i64>(2)? as u8,
                cons_w: r.get(3)?,
                prod_w: r.get(4)?,
                max_w: r.get(5)?,
            })
        })
        .map(|rows| rows.filter_map(Result::ok).collect())
        .unwrap_or_default()
    }

    /// 5-minute buckets in [from_ts, to_ts) (retained 35 days), mean power in W.
    pub fn rows_5m(&self, from_ts: i64, to_ts: i64) -> Vec<(i64, f64, f64, f64)> {
        let c = self.conn.lock().unwrap();
        let mut stmt = match c.prepare(
            "SELECT bucket_ts, cons_sum / n, prod_sum / n, cons_max
             FROM rollups_5m WHERE bucket_ts >= ?1 AND bucket_ts < ?2 AND n > 0 ORDER BY bucket_ts ASC",
        ) {
            Ok(s) => s,
            Err(_) => return Vec::new(),
        };
        stmt.query_map(params![from_ts, to_ts], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .map(|rows| rows.filter_map(Result::ok).collect())
            .unwrap_or_default()
    }

    /// First and last hourly bucket holding energy data.
    pub fn energy_bounds(&self) -> Option<(i64, i64)> {
        let c = self.conn.lock().unwrap();
        c.query_row("SELECT MIN(bucket_ts), MAX(bucket_ts) FROM rollups_1h WHERE n > 0", [], |r| {
            Ok((r.get::<_, Option<i64>>(0)?, r.get::<_, Option<i64>>(1)?))
        })
        .ok()
        .and_then(|(a, b)| Some((a?, b?)))
    }

    pub fn query_history(&self, range: &str, settings: &AppSettings) -> HistoryResponse {
        let (habits, total_hours) = self.query_hourly_habits();
        let habits_ready = total_hours >= settings.min_baseline_hours;
        let (sigma_mult, min_delta_w, _, _) = settings.sensitivity_params();
        let now = Utc::now().timestamp();
        let c = self.conn.lock().unwrap();
        let mut points: Vec<HistoryPoint> = Vec::new();

        let (unit, kind, step_hours) = match range {
            "1h" => ("kW", "line", 10.0 / 3600.0),
            "7d" => ("kW", "line", 1.0),
            "30d" => ("kWh", "bar", 1.0),
            "1y" => ("kWh", "bar", 1.0),
            _ => ("kW", "line", 5.0 / 60.0),
        };

        let dow_fr = ["Dim", "Lun", "Mar", "Mer", "Jeu", "Ven", "Sam"];

        match range {
            "1h" => {
                if let Ok(mut stmt) = c.prepare(
                    "SELECT ts, cons_w, prod_w, net_w FROM samples WHERE ts >= ?1 ORDER BY ts ASC",
                ) {
                    if let Ok(rows) = stmt.query_map(params![now - 3600], |r| {
                        Ok((r.get::<_, i64>(0)?, r.get::<_, f64>(1)?, r.get::<_, f64>(2)?, r.get::<_, f64>(3)?))
                    }) {
                        for (ts, cw, pw, nw) in rows.flatten() {
                            let dt = Utc.timestamp_opt(ts, 0).single().unwrap_or_else(Utc::now).with_timezone(&Paris);
                            let h = dt.hour() as u8;
                            let (bl, bl_hi) = if habits_ready {
                                habits.get(&h).map(|hb| {
                                    let hi = (hb.mean_w + sigma_mult * hb.std_w).max(hb.mean_w + min_delta_w);
                                    (Some(hb.mean_w / 1000.0), Some(hi / 1000.0))
                                }).unwrap_or((None, None))
                            } else { (None, None) };
                            points.push(HistoryPoint {
                                ts,
                                label: dt.format("%H:%M:%S").to_string(),
                                cons_kw: (cw / 1000.0 * 1000.0).round() / 1000.0,
                                cons_max_kw: (cw / 1000.0 * 1000.0).round() / 1000.0,
                                prod_kw: (pw / 1000.0 * 1000.0).round() / 1000.0,
                                net_kw: (nw / 1000.0 * 1000.0).round() / 1000.0,
                                baseline_kw: bl,
                                baseline_hi_kw: bl_hi,
                                cost_eur: ((nw / 1000.0).max(0.0) * step_hours * settings.current_price_for_hour(h).0 * 1000.0).round() / 1000.0,
                                saved_eur: (((cw / 1000.0).max(0.0).min((pw / 1000.0).max(0.0))) * step_hours * settings.current_price_for_hour(h).0 * 1000.0).round() / 1000.0,
                            });
                        }
                    }
                }
            }
            "7d" => {
                if let Ok(mut stmt) = c.prepare(
                    "SELECT bucket_ts, cons_sum / n, cons_max, prod_sum / n, net_sum / n, hour_paris
                     FROM rollups_1h WHERE bucket_ts >= ?1 ORDER BY bucket_ts ASC",
                ) {
                    if let Ok(rows) = stmt.query_map(params![now - 7 * 86400], |r| {
                        Ok((r.get::<_, i64>(0)?, r.get::<_, f64>(1)?, r.get::<_, f64>(2)?, r.get::<_, f64>(3)?, r.get::<_, f64>(4)?, r.get::<_, i64>(5)? as u8))
                    }) {
                        for (ts, cw, cmax, pw, nw, h) in rows.flatten() {
                            let dt = Utc.timestamp_opt(ts, 0).single().unwrap_or_else(Utc::now).with_timezone(&Paris);
                            let dname = dow_fr[dt.weekday().num_days_from_sunday() as usize];
                            let (bl, bl_hi) = if habits_ready {
                                habits.get(&h).map(|hb| {
                                    let hi = (hb.mean_w + sigma_mult * hb.std_w).max(hb.mean_w + min_delta_w);
                                    (Some(hb.mean_w / 1000.0), Some(hi / 1000.0))
                                }).unwrap_or((None, None))
                            } else { (None, None) };
                            points.push(HistoryPoint {
                                ts,
                                label: format!("{dname} {} · {:02}h", dt.day(), dt.hour()),
                                cons_kw: (cw / 1000.0 * 100.0).round() / 100.0,
                                cons_max_kw: (cmax / 1000.0 * 100.0).round() / 100.0,
                                prod_kw: (pw / 1000.0 * 100.0).round() / 100.0,
                                net_kw: (nw / 1000.0 * 100.0).round() / 100.0,
                                baseline_kw: bl,
                                baseline_hi_kw: bl_hi,
                                cost_eur: ((nw / 1000.0).max(0.0) * step_hours * settings.current_price_for_hour(h).0 * 1000.0).round() / 1000.0,
                                saved_eur: (((cw / 1000.0).max(0.0).min((pw / 1000.0).max(0.0))) * step_hours * settings.current_price_for_hour(h).0 * 1000.0).round() / 1000.0,
                            });
                        }
                    }
                }
            }
            "30d" => {
                use std::collections::BTreeMap;
                struct DayAgg { ts: i64, ckwh: f64, cmax: f64, pkwh: f64, nkwh: f64, cost: f64, saved: f64 }
                let mut by_day: BTreeMap<String, DayAgg> = BTreeMap::new();
                if let Ok(mut stmt) = c.prepare(
                    "SELECT bucket_ts, date_paris, hour_paris, cons_sum / n, cons_max, prod_sum / n, net_sum / n
                     FROM rollups_1h WHERE bucket_ts >= ?1 ORDER BY bucket_ts ASC",
                ) {
                    if let Ok(rows) = stmt.query_map(params![now - 30 * 86400], |r| {
                        Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)? as u8, r.get::<_, f64>(3)?, r.get::<_, f64>(4)?, r.get::<_, f64>(5)?, r.get::<_, f64>(6)?))
                    }) {
                        for (ts, ds_day, h, cw, cmax, pw, nw) in rows.flatten() {
                            let ck = (cw / 1000.0).max(0.0);
                            let pk = (pw / 1000.0).max(0.0);
                            let nk = nw / 1000.0;
                            let (pr, _) = settings.current_price_for_hour(h);
                            let e = by_day.entry(ds_day).or_insert(DayAgg { ts, ckwh: 0.0, cmax: 0.0, pkwh: 0.0, nkwh: 0.0, cost: 0.0, saved: 0.0 });
                            e.ckwh += ck;
                            if cmax / 1000.0 > e.cmax { e.cmax = cmax / 1000.0; }
                            e.pkwh += pk;
                            e.nkwh += nk;
                            e.cost += nk.max(0.0) * pr;
                            e.saved += ck.min(pk) * pr;
                        }
                    }
                }
                for (_ds_day, a) in by_day {
                    let dt = Utc.timestamp_opt(a.ts, 0).single().unwrap_or_else(Utc::now).with_timezone(&Paris);
                    let dname = dow_fr[dt.weekday().num_days_from_sunday() as usize];
                    points.push(HistoryPoint {
                        ts: a.ts,
                        label: format!("{dname} {}", dt.day()),
                        cons_kw: (a.ckwh * 10.0).round() / 10.0,
                        cons_max_kw: (a.cmax * 100.0).round() / 100.0,
                        prod_kw: (a.pkwh * 10.0).round() / 10.0,
                        net_kw: (a.nkwh * 10.0).round() / 10.0,
                        baseline_kw: None,
                        baseline_hi_kw: None,
                        cost_eur: (a.cost * 100.0).round() / 100.0,
                        saved_eur: (a.saved * 100.0).round() / 100.0,
                    });
                }
            }
            "1y" => {
                use std::collections::BTreeMap;
                let mon_fr = ["", "Jan", "Fév", "Mar", "Avr", "Mai", "Jun", "Jul", "Aoû", "Sep", "Oct", "Nov", "Déc"];
                struct MonAgg { ts: i64, ckwh: f64, cmax: f64, pkwh: f64, nkwh: f64, cost: f64, saved: f64 }
                let mut by_mon: BTreeMap<String, MonAgg> = BTreeMap::new();
                if let Ok(mut stmt) = c.prepare(
                    "SELECT bucket_ts, substr(date_paris, 1, 7), hour_paris, cons_sum / n, cons_max, prod_sum / n, net_sum / n
                     FROM rollups_1h ORDER BY bucket_ts ASC",
                ) {
                    if let Ok(rows) = stmt.query_map([], |r| {
                        Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)? as u8, r.get::<_, f64>(3)?, r.get::<_, f64>(4)?, r.get::<_, f64>(5)?, r.get::<_, f64>(6)?))
                    }) {
                        for (ts, ym, h, cw, cmax, pw, nw) in rows.flatten() {
                            let ck = (cw / 1000.0).max(0.0);
                            let pk = (pw / 1000.0).max(0.0);
                            let nk = nw / 1000.0;
                            let (pr, _) = settings.current_price_for_hour(h);
                            let e = by_mon.entry(ym).or_insert(MonAgg { ts, ckwh: 0.0, cmax: 0.0, pkwh: 0.0, nkwh: 0.0, cost: 0.0, saved: 0.0 });
                            e.ckwh += ck;
                            if cmax / 1000.0 > e.cmax { e.cmax = cmax / 1000.0; }
                            e.pkwh += pk;
                            e.nkwh += nk;
                            e.cost += nk.max(0.0) * pr;
                            e.saved += ck.min(pk) * pr;
                        }
                    }
                }
                for (ym, a) in by_mon {
                    let parts: Vec<&str> = ym.split('-').collect();
                    let lbl = if parts.len() == 2 {
                        let m = parts[1].parse::<usize>().unwrap_or(0);
                        let y2 = &parts[0][parts[0].len().saturating_sub(2)..];
                        format!("{} {}", mon_fr.get(m).copied().unwrap_or(parts[1]), y2)
                    } else {
                        ym
                    };
                    points.push(HistoryPoint {
                        ts: a.ts,
                        label: lbl,
                        cons_kw: (a.ckwh * 10.0).round() / 10.0,
                        cons_max_kw: (a.cmax * 100.0).round() / 100.0,
                        prod_kw: (a.pkwh * 10.0).round() / 10.0,
                        net_kw: (a.nkwh * 10.0).round() / 10.0,
                        baseline_kw: None,
                        baseline_hi_kw: None,
                        cost_eur: (a.cost * 100.0).round() / 100.0,
                        saved_eur: (a.saved * 100.0).round() / 100.0,
                    });
                }
            }
            _ => {
                // 24h from rollups_5m (fallback to samples if < 3 rollups exist yet)
                if let Ok(mut stmt) = c.prepare(
                    "SELECT bucket_ts, cons_sum / n, cons_max, prod_sum / n, net_sum / n
                     FROM rollups_5m WHERE bucket_ts >= ?1 ORDER BY bucket_ts ASC",
                ) {
                    if let Ok(rows) = stmt.query_map(params![now - 86400], |r| {
                        Ok((r.get::<_, i64>(0)?, r.get::<_, f64>(1)?, r.get::<_, f64>(2)?, r.get::<_, f64>(3)?, r.get::<_, f64>(4)?))
                    }) {
                        for (ts, cw, cmax, pw, nw) in rows.flatten() {
                            let dt = Utc.timestamp_opt(ts, 0).single().unwrap_or_else(Utc::now).with_timezone(&Paris);
                            let h = dt.hour() as u8;
                            let dname = dow_fr[dt.weekday().num_days_from_sunday() as usize];
                            let (bl, bl_hi) = if habits_ready {
                                habits.get(&h).map(|hb| {
                                    let hi = (hb.mean_w + sigma_mult * hb.std_w).max(hb.mean_w + min_delta_w);
                                    (Some(hb.mean_w / 1000.0), Some(hi / 1000.0))
                                }).unwrap_or((None, None))
                            } else { (None, None) };
                            points.push(HistoryPoint {
                                ts,
                                label: format!("{dname} {}", dt.format("%H:%M")),
                                cons_kw: (cw / 1000.0 * 100.0).round() / 100.0,
                                cons_max_kw: (cmax / 1000.0 * 100.0).round() / 100.0,
                                prod_kw: (pw / 1000.0 * 100.0).round() / 100.0,
                                net_kw: (nw / 1000.0 * 100.0).round() / 100.0,
                                baseline_kw: bl,
                                baseline_hi_kw: bl_hi,
                                cost_eur: ((nw / 1000.0).max(0.0) * step_hours * settings.current_price_for_hour(h).0 * 1000.0).round() / 1000.0,
                                saved_eur: (((cw / 1000.0).max(0.0).min((pw / 1000.0).max(0.0))) * step_hours * settings.current_price_for_hour(h).0 * 1000.0).round() / 1000.0,
                            });
                        }
                    }
                }
                if points.len() < 4 {
                    points.clear();
                    if let Ok(mut stmt) = c.prepare(
                        "SELECT ts, cons_w, prod_w, net_w FROM samples WHERE ts >= ?1 ORDER BY ts ASC",
                    ) {
                        if let Ok(rows) = stmt.query_map(params![now - 86400], |r| {
                            Ok((r.get::<_, i64>(0)?, r.get::<_, f64>(1)?, r.get::<_, f64>(2)?, r.get::<_, f64>(3)?))
                        }) {
                            for (ts, cw, pw, nw) in rows.flatten() {
                                let dt = Utc.timestamp_opt(ts, 0).single().unwrap_or_else(Utc::now).with_timezone(&Paris);
                                points.push(HistoryPoint {
                                    ts,
                                    label: dt.format("%H:%M:%S").to_string(),
                                    cons_kw: (cw / 1000.0 * 100.0).round() / 100.0,
                                    cons_max_kw: (cw / 1000.0 * 100.0).round() / 100.0,
                                    prod_kw: (pw / 1000.0 * 100.0).round() / 100.0,
                                    net_kw: (nw / 1000.0 * 100.0).round() / 100.0,
                                    baseline_kw: None,
                                    baseline_hi_kw: None,
                                        cost_eur: 0.0,
                                        saved_eur: 0.0,
                                });
                            }
                        }
                    }
                }
            }
        }

        // Totals & cost
        let mut total_cons_kwh = 0.0;
        let mut total_prod_kwh = 0.0;
        let mut total_cost_eur = 0.0;
        let mut solar_saved_eur = 0.0;
        let mut peak_val = 0.0;
        let mut peak_label = String::new();

        for (i, p) in points.iter().enumerate() {
            let dt_h = if range == "30d" || range == "1y" {
                1.0
            } else if i > 0 {
                let d = (p.ts - points[i - 1].ts).clamp(1, 3600) as f64 / 3600.0;
                d.min(step_hours * 1.5)
            } else {
                step_hours
            };
            let ckwh = if range == "30d" || range == "1y" { p.cons_kw } else { p.cons_kw * dt_h };
            let pkwh = if range == "30d" || range == "1y" { p.prod_kw } else { p.prod_kw * dt_h };
            let nkwh = if range == "30d" || range == "1y" { p.net_kw.max(0.0) } else { p.net_kw.max(0.0) * dt_h };
            let dt = Utc.timestamp_opt(p.ts, 0).single().unwrap_or_else(Utc::now).with_timezone(&Paris);
            let (price, _) = settings.current_price_for_hour(dt.hour() as u8);
            total_cons_kwh += ckwh;
            total_prod_kwh += pkwh;
            if range == "30d" || range == "1y" {
                total_cost_eur += p.cost_eur;
                solar_saved_eur += p.saved_eur;
            } else {
                total_cost_eur += nkwh * price;
                solar_saved_eur += pkwh.min(ckwh) * price;
            }

            if p.cons_kw > peak_val {
                peak_val = p.cons_kw;
                peak_label = p.label.clone();
            }
        }

        // Top distinct peaks separated by >= 30 min (or >= 1 day on 30d)
        let sep_secs = match range {
            "1h" => 180,
            "30d" => 86400,
            "7d" => 3 * 3600,
            _ => 1800,
        };
        let mut sorted_pts = points.clone();
        sorted_pts.sort_by(|a, b| b.cons_kw.partial_cmp(&a.cons_kw).unwrap_or(std::cmp::Ordering::Equal));
        let mut peaks: Vec<PeakEntry> = Vec::new();
        for p in sorted_pts {
            if peaks.len() >= 4 {
                break;
            }
            if peaks.iter().any(|k| (k.ts - p.ts).abs() < sep_secs) {
                continue;
            }
            let is_anom = p.baseline_hi_kw.map(|hi| p.cons_kw > hi).unwrap_or(false);
            let sub = if let Some(bl) = p.baseline_kw {
                let diff = p.cons_kw - bl;
                if diff >= 0.2 {
                    format!("+{:.2} kW vs habitude ({:.1} kW)", diff, bl)
                } else {
                    format!("dans l'habitude ({:.1} kW)", bl)
                }
            } else {
                format!("max {:.2} {}", p.cons_max_kw, unit)
            };
            peaks.push(PeakEntry {
                ts: p.ts,
                label: p.label.clone(),
                title: if is_anom { "Pic hors habitude".into() } else if peaks.is_empty() { "Pic maximal".into() } else { "Pic relevé".into() },
                sub,
                kw: p.cons_kw,
                is_top: peaks.is_empty(),
                is_anomaly: is_anom,
            });
        }

        drop(c);
        let talon_kw = self.query_talon_kw();

        HistoryResponse {
            range: range.to_string(),
            unit: unit.to_string(),
            kind: kind.to_string(),
            points,
            total_cons_kwh: (total_cons_kwh * 100.0).round() / 100.0,
            total_prod_kwh: (total_prod_kwh * 100.0).round() / 100.0,
            total_cost_eur: (total_cost_eur * 100.0).round() / 100.0,
            solar_saved_eur: (solar_saved_eur * 100.0).round() / 100.0,
            peak_val: (peak_val * 100.0).round() / 100.0,
            peak_label,
            talon_kw: talon_kw.map(|v| (v * 100.0).round() / 100.0),
            peaks,
        }
    }

    pub fn query_network_history(&self, range: &str) -> Vec<NetworkHistoryPoint> {
        let now = Utc::now().timestamp();
        let span = if range == "1h" { 3600 } else { 86400 };
        let bucket = if range == "1h" { 30 } else { 300 };
        let c = self.conn.lock().unwrap();
        let mut pts = Vec::new();
        let sql = "SELECT (ts / ?1) * ?1 AS b, AVG(COALESCE(fbx_down, 0)), AVG(COALESCE(fbx_up, 0)), AVG(fbx_cpu), MAX(COALESCE(lan_active, 0))
                   FROM samples WHERE ts >= ?2 GROUP BY b ORDER BY b ASC";
        if let Ok(mut stmt) = c.prepare(sql) {
            if let Ok(rows) = stmt.query_map(params![bucket, now - span], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, f64>(1)?,
                    r.get::<_, f64>(2)?,
                    r.get::<_, Option<f64>>(3)?,
                    r.get::<_, i64>(4)?,
                ))
            }) {
                for (ts, down, up, cpu, act) in rows.flatten() {
                    let dt = Utc.timestamp_opt(ts, 0).single().unwrap_or_else(Utc::now).with_timezone(&Paris);
                    pts.push(NetworkHistoryPoint {
                        ts,
                        label: dt.format("%H:%M").to_string(),
                        down_mbps: (down * 100.0).round() / 100.0,
                        up_mbps: (up * 100.0).round() / 100.0,
                        cpu_c: cpu.map(|v| (v * 10.0).round() / 10.0),
                        lan_active: act,
                    });
                }
            }
        }
        pts
    }

    pub fn query_heatmap(&self) -> HeatmapResponse {
        let now_paris = Utc::now().with_timezone(&Paris);
        let today_date = now_paris.date_naive();
        let now_hour = now_paris.hour() as u8;
        let dow_fr = ["Dim", "Lun", "Mar", "Mer", "Jeu", "Ven", "Sam"];

        let c = self.conn.lock().unwrap();
        let mut grid: HashMap<(String, u8), (f64, f64)> = HashMap::new();
        let cutoff = (Utc::now() - Duration::days(8)).timestamp();
        if let Ok(mut stmt) = c.prepare(
            "SELECT date_paris, hour_paris, cons_sum / n / 1000.0, prod_sum / n / 1000.0
             FROM rollups_1h WHERE bucket_ts >= ?1",
        ) {
            if let Ok(rows) = stmt.query_map(params![cutoff], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)? as u8, r.get::<_, f64>(2)?, r.get::<_, f64>(3)?))
            }) {
                for (ds, h, ckw, pkw) in rows.flatten() {
                    grid.insert((ds, h), (ckw, pkw));
                }
            }
        }

        let mut days = Vec::with_capacity(7);
        let mut all_vals: Vec<f64> = Vec::new();
        let mut by_hour: Vec<Vec<f64>> = vec![Vec::new(); 24];

        for offset in (0..7).rev() {
            let d = today_date - Duration::days(offset);
            let ds = d.format("%Y-%m-%d").to_string();
            let is_today = offset == 0;
            let label = format!("{} {}", dow_fr[d.weekday().num_days_from_sunday() as usize], d.day());
            let mut hours = Vec::with_capacity(24);
            let mut cons_kwh = 0.0;
            let mut prod_kwh = 0.0;

            for h in 0u8..24 {
                let is_future = is_today && h > now_hour;
                let is_now = is_today && h == now_hour;
                if is_future {
                    hours.push(HeatmapCell { cons_kw: None, prod_kw: None, is_future: true, is_now: false });
                } else if let Some(&(ckw, pkw)) = grid.get(&(ds.clone(), h)) {
                    all_vals.push(ckw);
                    by_hour[h as usize].push(ckw);
                    cons_kwh += ckw;
                    prod_kwh += pkw;
                    hours.push(HeatmapCell {
                        cons_kw: Some((ckw * 100.0).round() / 100.0),
                        prod_kw: Some((pkw * 100.0).round() / 100.0),
                        is_future: false,
                        is_now,
                    });
                } else {
                    hours.push(HeatmapCell { cons_kw: None, prod_kw: None, is_future: false, is_now });
                }
            }

            days.push(HeatmapDay {
                date: ds,
                label,
                is_today,
                cons_kwh: (cons_kwh * 10.0).round() / 10.0,
                prod_kwh: (prod_kwh * 10.0).round() / 10.0,
                hours,
            });
        }

        all_vals.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let peak_thr_kw = if all_vals.len() >= 10 {
            all_vals[(all_vals.len() as f64 * 0.94) as usize].max(3.6)
        } else {
            3.8
        };

        let mut busiest: Option<(u8, f64)> = None;
        let mut quietest: Option<(u8, f64)> = None;
        for (h, vals) in by_hour.iter().enumerate() {
            if vals.is_empty() { continue; }
            let avg = vals.iter().sum::<f64>() / vals.len() as f64;
            if busiest.map(|b| avg > b.1).unwrap_or(true) {
                busiest = Some((h as u8, (avg * 100.0).round() / 100.0));
            }
            if quietest.map(|q| avg < q.1).unwrap_or(true) {
                quietest = Some((h as u8, (avg * 100.0).round() / 100.0));
            }
        }

        HeatmapResponse {
            days,
            peak_thr_kw: (peak_thr_kw * 10.0).round() / 10.0,
            busiest_hour: busiest,
            quietest_hour: quietest,
        }
    }

    pub fn get_kv(&self, key: &str) -> Option<String> {
        let c = self.conn.lock().unwrap();
        c.query_row("SELECT value FROM kv WHERE key = ?1", params![key], |r| r.get(0))
            .optional()
            .unwrap_or(None)
    }

    pub fn set_kv(&self, key: &str, value: &str) -> rusqlite::Result<()> {
        let c = self.conn.lock().unwrap();
        c.execute(
            "INSERT INTO kv(key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
        Ok(())
    }

    pub fn count_rollup_hours(&self) -> i64 {
        let c = self.conn.lock().unwrap();
        c.query_row("SELECT COUNT(*) FROM rollups_1h", [], |r| r.get(0))
            .unwrap_or(0)
    }

    pub fn import_hourly_rollups(&self, rows: &[ImportedHourlyBucket]) -> rusqlite::Result<usize> {
        let mut c = self.conn.lock().unwrap();
        let tx = c.transaction()?;
        let mut inserted = 0usize;
        {
            let mut stmt = tx.prepare(
                "INSERT OR IGNORE INTO rollups_1h (bucket_ts, date_paris, dow, hour_paris, cons_sum, cons_max, prod_sum, net_sum, n)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            )?;
            for r in rows {
                let changed = stmt.execute(params![
                    r.bucket_ts,
                    r.date_paris,
                    r.dow,
                    r.hour_paris,
                    r.cons_sum,
                    r.cons_max,
                    r.prod_sum,
                    r.net_sum,
                    r.n,
                ])?;
                inserted += changed;
            }
        }
        tx.commit()?;
        Ok(inserted)
    }

    pub fn list_cameras(&self) -> Vec<CameraRecord> {
        let c = self.conn.lock().unwrap();
        let mut stmt = match c.prepare(
            "SELECT id, name, location, kind, source_url, enabled, created_at FROM cameras ORDER BY created_at ASC",
        ) {
            Ok(s) => s,
            Err(_) => return Vec::new(),
        };
        let rows = stmt
            .query_map([], |r| {
                Ok(CameraRecord {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    location: r.get(2)?,
                    kind: r.get(3)?,
                    source_url: r.get(4)?,
                    enabled: r.get::<_, i64>(5)? != 0,
                    created_at: r.get(6)?,
                })
            })
            .ok();
        let mut out = Vec::new();
        if let Some(iter) = rows {
            for item in iter.flatten() {
                out.push(item);
            }
        }
        out
    }

    pub fn get_camera(&self, id: &str) -> Option<CameraRecord> {
        let c = self.conn.lock().unwrap();
        c.query_row(
            "SELECT id, name, location, kind, source_url, enabled, created_at FROM cameras WHERE id = ?1",
            params![id],
            |r| {
                Ok(CameraRecord {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    location: r.get(2)?,
                    kind: r.get(3)?,
                    source_url: r.get(4)?,
                    enabled: r.get::<_, i64>(5)? != 0,
                    created_at: r.get(6)?,
                })
            },
        )
        .optional()
        .unwrap_or(None)
    }

    pub fn upsert_camera(&self, cam: &CameraRecord) -> rusqlite::Result<()> {
        let c = self.conn.lock().unwrap();
        c.execute(
            "INSERT INTO cameras (id, name, location, kind, source_url, enabled, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name,
               location = excluded.location,
               kind = excluded.kind,
               source_url = excluded.source_url,
               enabled = excluded.enabled",
            params![
                cam.id,
                cam.name,
                cam.location,
                cam.kind,
                cam.source_url,
                if cam.enabled { 1i64 } else { 0i64 },
                cam.created_at,
            ],
        )?;
        Ok(())
    }

    pub fn delete_camera(&self, id: &str) -> rusqlite::Result<()> {
        let c = self.conn.lock().unwrap();
        c.execute("DELETE FROM cameras WHERE id = ?1", params![id])?;
        Ok(())
    }

    pub fn seed_default_home(&self, envoy_ip: &str, freebox_host: &str, owner_email: &str) {
        let c = self.conn.lock().unwrap();
        let count: i64 = c.query_row("SELECT COUNT(*) FROM homes", [], |r| r.get(0)).unwrap_or(0);
        if count > 0 {
            return;
        }
        let now = Utc::now().timestamp();
        let _ = c.execute(
            "INSERT OR IGNORE INTO homes (id, name, city, lat, lon, tariff_provider, power_kva, enphase_ip, freebox_host, created_at)
             VALUES ('bulle', 'Ma Maison', '', 0.0, 0.0, 'trv_edf', 6, ?1, ?2, ?3)",
            params![envoy_ip, freebox_host, now],
        );
        let owner = owner_email.trim().to_lowercase();
        if !owner.is_empty() {
            let _ = c.execute(
                "INSERT OR IGNORE INTO home_members (home_id, email, role, added_at) VALUES ('bulle', ?1, 'owner', ?2)",
                params![owner, now],
            );
        }
    }

    pub fn list_homes_for_user(&self, email: Option<&str>) -> Vec<(HomeRecord, String, usize)> {
        let c = self.conn.lock().unwrap();
        let mut stmt = match c.prepare(
            "SELECT id, name, city, lat, lon, tariff_provider, power_kva, enphase_ip, freebox_host, ha_url, ha_token, created_at, address, model FROM homes ORDER BY CASE WHEN id='bulle' THEN 0 ELSE 1 END, created_at ASC",
        ) {
            Ok(s) => s,
            Err(_) => return Vec::new(),
        };
        let all_homes: Vec<HomeRecord> = stmt
            .query_map([], |r| {
                Ok(HomeRecord {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    city: r.get(2)?,
                    lat: r.get(3)?,
                    lon: r.get(4)?,
                    tariff_provider: r.get(5)?,
                    power_kva: r.get::<_, i64>(6)? as u32,
                    enphase_ip: r.get(7)?,
                    freebox_host: r.get(8)?,
                    ha_url: r.get(9)?,
                    ha_token: r.get(10)?,
                    created_at: r.get(11)?,
                    address: r.get(12)?,
                    model: serde_json::from_str(&r.get::<_, String>(13)?).ok(),
                })
            })
            .ok()
            .map(|iter| iter.flatten().collect())
            .unwrap_or_default();

        let mut out = Vec::new();
        for h in all_homes {
            let mcount: usize = c
                .query_row("SELECT COUNT(*) FROM home_members WHERE home_id = ?1", params![h.id], |r| r.get::<_, i64>(0))
                .unwrap_or(0) as usize;
            match email {
                Some(em) if !em.trim().is_empty() => {
                    let norm = em.trim().to_lowercase();
                    let role: Option<String> = c
                        .query_row(
                            "SELECT role FROM home_members WHERE home_id = ?1 AND lower(email) = ?2",
                            params![h.id, norm],
                            |r| r.get(0),
                        )
                        .optional()
                        .unwrap_or(None);
                    if let Some(r) = role {
                        out.push((h, r, mcount));
                    }
                }
                _ => {
                    // Local / Tailscale direct access (no CF header) -> owner view for local admin
                    out.push((h, "owner".to_string(), mcount));
                }
            }
        }
        out
    }

    pub fn get_home(&self, id: &str) -> Option<HomeRecord> {
        let c = self.conn.lock().unwrap();
        c.query_row(
            "SELECT id, name, city, lat, lon, tariff_provider, power_kva, enphase_ip, freebox_host, ha_url, ha_token, created_at, address, model FROM homes WHERE id = ?1",
            params![id],
            |r| {
                Ok(HomeRecord {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    city: r.get(2)?,
                    lat: r.get(3)?,
                    lon: r.get(4)?,
                    tariff_provider: r.get(5)?,
                    power_kva: r.get::<_, i64>(6)? as u32,
                    enphase_ip: r.get(7)?,
                    freebox_host: r.get(8)?,
                    ha_url: r.get(9)?,
                    ha_token: r.get(10)?,
                    created_at: r.get(11)?,
                    address: r.get(12)?,
                    model: serde_json::from_str(&r.get::<_, String>(13)?).ok(),
                })
            },
        )
        .optional()
        .unwrap_or(None)
    }

    pub fn upsert_home(&self, h: &HomeRecord) -> rusqlite::Result<()> {
        let c = self.conn.lock().unwrap();
        c.execute(
            "INSERT INTO homes (id, name, city, lat, lon, tariff_provider, power_kva, enphase_ip, freebox_host, ha_url, ha_token, created_at, address, model)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name,
               city = excluded.city,
               lat = excluded.lat,
               lon = excluded.lon,
               tariff_provider = excluded.tariff_provider,
               power_kva = excluded.power_kva,
               enphase_ip = excluded.enphase_ip,
               freebox_host = excluded.freebox_host,
               ha_url = excluded.ha_url,
               ha_token = excluded.ha_token,
               address = excluded.address,
               model = excluded.model",
            params![
                h.id, h.name, h.city, h.lat, h.lon, h.tariff_provider, h.power_kva as i64, h.enphase_ip, h.freebox_host, h.ha_url, h.ha_token, h.created_at,
                h.address,
                h.model.as_ref().and_then(|m| serde_json::to_string(m).ok()).unwrap_or_default()
            ],
        )?;
        Ok(())
    }

    pub fn delete_home(&self, id: &str) -> rusqlite::Result<()> {
        let mut c = self.conn.lock().unwrap();
        let tx = c.transaction()?;
        tx.execute("DELETE FROM home_members WHERE home_id = ?1", params![id])?;
        tx.execute("DELETE FROM geg_periods WHERE home_id = ?1", params![id])?;
        tx.execute("DELETE FROM homes WHERE id = ?1", params![id])?;
        tx.commit()
    }

    pub fn geg_periods(&self, home_id: &str) -> rusqlite::Result<Vec<crate::geg::Period>> {
        let c = self.conn.lock().unwrap();
        let mut stmt = c.prepare(
            "SELECT start_date, end_date, consumption_kwh FROM geg_periods
             WHERE home_id = ?1 ORDER BY end_date DESC",
        )?;
        let rows = stmt.query_map(params![home_id], |row| {
            Ok(crate::geg::Period {
                start_date: row.get(0)?,
                end_date: row.get(1)?,
                consumption_kwh: row.get(2)?,
            })
        })?;
        rows.collect()
    }

    pub fn import_geg_periods(&self, home_id: &str, periods: &[crate::geg::Period]) -> rusqlite::Result<bool> {
        let mut c = self.conn.lock().unwrap();
        let tx = c.transaction()?;
        let exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM homes WHERE id = ?1)",
            params![home_id],
            |row| row.get(0),
        )?;
        if !exists {
            return Ok(false);
        }
        {
            let mut overlap = tx.prepare(
                "SELECT EXISTS(SELECT 1 FROM geg_periods WHERE home_id = ?1
                 AND start_date < ?3 AND end_date > ?2
                 AND (start_date <> ?2 OR end_date <> ?3))",
            )?;
            let mut upsert = tx.prepare(
                "INSERT INTO geg_periods (home_id, start_date, end_date, consumption_kwh)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(home_id, start_date, end_date) DO UPDATE SET consumption_kwh = excluded.consumption_kwh",
            )?;
            for period in periods {
                if overlap.query_row(params![home_id, period.start_date, period.end_date], |row| row.get::<_, bool>(0))? {
                    return Ok(false);
                }
                upsert.execute(params![home_id, period.start_date, period.end_date, period.consumption_kwh])?;
            }
        }
        tx.commit()?;
        Ok(true)
    }

    pub fn get_member_role(&self, home_id: &str, email: Option<&str>) -> Option<String> {
        let Some(em) = email.filter(|s| !s.trim().is_empty()) else {
            return Some("owner".into()); // direct local / Tailscale access
        };
        let c = self.conn.lock().unwrap();
        c.query_row(
            "SELECT role FROM home_members WHERE home_id = ?1 AND lower(email) = ?2",
            params![home_id, em.trim().to_lowercase()],
            |r| r.get(0),
        )
        .optional()
        .unwrap_or(None)
    }

    pub fn list_home_members(&self, home_id: &str) -> Vec<HomeMember> {
        let c = self.conn.lock().unwrap();
        let mut stmt = match c.prepare(
            "SELECT home_id, email, role, added_at FROM home_members WHERE home_id = ?1 ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, email ASC",
        ) {
            Ok(s) => s,
            Err(_) => return Vec::new(),
        };
        stmt.query_map(params![home_id], |r| {
            Ok(HomeMember {
                home_id: r.get(0)?,
                email: r.get(1)?,
                role: r.get(2)?,
                added_at: r.get(3)?,
            })
        })
        .ok()
        .map(|it| it.flatten().collect())
        .unwrap_or_default()
    }

    pub fn upsert_home_member(&self, home_id: &str, email: &str, role: &str) -> rusqlite::Result<()> {
        let c = self.conn.lock().unwrap();
        let now = Utc::now().timestamp();
        c.execute(
            "INSERT INTO home_members (home_id, email, role, added_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(home_id, email) DO UPDATE SET role = excluded.role",
            params![home_id, email.trim().to_lowercase(), role, now],
        )?;
        Ok(())
    }

    pub fn remove_home_member(&self, home_id: &str, email: &str) -> rusqlite::Result<()> {
        let c = self.conn.lock().unwrap();
        c.execute(
            "DELETE FROM home_members WHERE home_id = ?1 AND lower(email) = ?2",
            params![home_id, email.trim().to_lowercase()],
        )?;
        Ok(())
    }

    pub fn list_home_integrations(&self, home_id: &str) -> Vec<HomeIntegration> {
        let c = self.conn.lock().unwrap();
        let mut stmt = match c.prepare(
            "SELECT entry_id, home_id, domain, title, created_at FROM home_integrations WHERE home_id = ?1 ORDER BY created_at ASC",
        ) {
            Ok(s) => s,
            Err(_) => return Vec::new(),
        };
        stmt.query_map(params![home_id], |r| {
            Ok(HomeIntegration {
                entry_id: r.get(0)?,
                home_id: r.get(1)?,
                domain: r.get(2)?,
                title: r.get(3)?,
                created_at: r.get(4)?,
            })
        })
        .ok()
        .map(|it| it.flatten().collect())
        .unwrap_or_default()
    }

    pub fn upsert_home_integration(&self, integ: &HomeIntegration) -> rusqlite::Result<()> {
        let c = self.conn.lock().unwrap();
        c.execute(
            "INSERT INTO home_integrations (entry_id, home_id, domain, title, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(entry_id) DO UPDATE SET home_id = excluded.home_id, title = excluded.title",
            params![integ.entry_id, integ.home_id, integ.domain, integ.title, integ.created_at],
        )?;
        Ok(())
    }

    pub fn delete_home_integration(&self, home_id: &str, entry_id: &str) -> rusqlite::Result<()> {
        let c = self.conn.lock().unwrap();
        c.execute(
            "DELETE FROM home_integrations WHERE home_id = ?1 AND entry_id = ?2",
            params![home_id, entry_id],
        )?;
        Ok(())
    }

    pub fn update_home_member(&self, home_id: &str, old_email: &str, new_email: Option<&str>, new_role: Option<&str>) -> rusqlite::Result<()> {
        let c = self.conn.lock().unwrap();
        let old_norm = old_email.trim().to_lowercase();
        let existing: Option<String> = c
            .query_row(
                "SELECT role FROM home_members WHERE home_id = ?1 AND lower(email) = ?2",
                params![home_id, old_norm],
                |r| r.get(0),
            )
            .optional()?;
        let cur_role = existing.unwrap_or_else(|| "member".into());
        let final_role = new_role.unwrap_or(&cur_role);
        let final_email = new_email
            .map(|e| e.trim().to_lowercase())
            .filter(|e| !e.is_empty())
            .unwrap_or_else(|| old_norm.clone());

        if final_email != old_norm {
            let now = Utc::now().timestamp();
            c.execute("DELETE FROM home_members WHERE home_id = ?1 AND lower(email) = ?2", params![home_id, old_norm])?;
            c.execute(
                "INSERT INTO home_members (home_id, email, role, added_at) VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(home_id, email) DO UPDATE SET role = excluded.role",
                params![home_id, final_email, final_role, now],
            )?;
        } else {
            c.execute(
                "UPDATE home_members SET role = ?1 WHERE home_id = ?2 AND lower(email) = ?3",
                params![final_role, home_id, old_norm],
            )?;
        }
        Ok(())
    }

    pub fn create_invite(&self, inv: &HomeInvite) -> rusqlite::Result<()> {
        let c = self.conn.lock().unwrap();
        c.execute(
            "INSERT INTO home_invites (token, home_id, home_name, city, email, role, invited_by, inviter_name, created_at, accepted_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                inv.token, inv.home_id, inv.home_name, inv.city,
                inv.email.trim().to_lowercase(), inv.role,
                inv.invited_by, inv.inviter_name, inv.created_at, inv.accepted_at
            ],
        )?;
        Ok(())
    }

    pub fn get_invite(&self, token: &str) -> Option<HomeInvite> {
        let c = self.conn.lock().unwrap();
        c.query_row(
            "SELECT token, home_id, home_name, city, email, role, invited_by, inviter_name, created_at, accepted_at
             FROM home_invites WHERE token = ?1",
            params![token],
            |r| {
                Ok(HomeInvite {
                    token: r.get(0)?,
                    home_id: r.get(1)?,
                    home_name: r.get(2)?,
                    city: r.get(3)?,
                    email: r.get(4)?,
                    role: r.get(5)?,
                    invited_by: r.get(6)?,
                    inviter_name: r.get(7)?,
                    created_at: r.get(8)?,
                    accepted_at: r.get(9)?,
                })
            },
        )
        .optional()
        .unwrap_or(None)
    }

    pub fn accept_invite(&self, token: &str) -> rusqlite::Result<()> {
        let c = self.conn.lock().unwrap();
        let now = Utc::now().timestamp();
        c.execute("UPDATE home_invites SET accepted_at = ?1 WHERE token = ?2", params![now, token])?;
        Ok(())
    }

    pub fn list_entity_assignments(&self) -> std::collections::HashMap<String, String> {
        let c = self.conn.lock().unwrap();
        let mut out = std::collections::HashMap::new();
        if let Ok(mut stmt) = c.prepare("SELECT entity_id, home_id FROM home_entity_assignments") {
            if let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) {
                for row in rows.flatten() {
                    out.insert(row.0, row.1);
                }
            }
        }
        out
    }

    pub fn set_entity_assignment(&self, entity_id: &str, home_id: &str) -> rusqlite::Result<()> {
        let c = self.conn.lock().unwrap();
        let now = Utc::now().timestamp();
        c.execute(
            "INSERT INTO home_entity_assignments (entity_id, home_id, updated_at)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(entity_id) DO UPDATE SET home_id = excluded.home_id, updated_at = excluded.updated_at",
            params![entity_id, home_id, now],
        )?;
        Ok(())
    }

    pub fn list_all_home_integrations(&self) -> Vec<HomeIntegration> {
        let c = self.conn.lock().unwrap();
        let mut stmt = match c.prepare(
            "SELECT entry_id, home_id, domain, title, created_at FROM home_integrations ORDER BY created_at ASC",
        ) {
            Ok(s) => s,
            Err(_) => return Vec::new(),
        };
        stmt.query_map([], |r| {
            Ok(HomeIntegration {
                entry_id: r.get(0)?,
                home_id: r.get(1)?,
                domain: r.get(2)?,
                title: r.get(3)?,
                created_at: r.get(4)?,
            })
        })
        .ok()
        .map(|it| it.flatten().collect())
        .unwrap_or_default()
    }

    pub fn add_notification(
        &self,
        home_id: &str,
        category: &str,
        severity: &str,
        title: &str,
        detail: &str,
        entity_id: Option<&str>,
    ) -> rusqlite::Result<i64> {
        self.insert_notification(home_id, category, severity, title, detail, entity_id, None)
    }

    /// Records what a camera detected on its own, or what an AI pass saw in its picture. Detections less than
    /// two minutes apart on one camera are one incident and only its first one alerts: a later AI confirmation
    /// adds nothing and is dropped (0), any other later detection keeps its clip in the history, filed as read.
    pub fn add_detection(
        &self,
        home_id: &str,
        severity: &str,
        title: &str,
        detail: &str,
        entity_id: &str,
        confirmation: bool,
    ) -> rusqlite::Result<i64> {
        self.insert_notification(home_id, "camera", severity, title, detail, Some(entity_id), Some(confirmation))
    }

    #[allow(clippy::too_many_arguments)]
    fn insert_notification(
        &self,
        home_id: &str,
        category: &str,
        severity: &str,
        title: &str,
        detail: &str,
        entity_id: Option<&str>,
        detection: Option<bool>,
    ) -> rusqlite::Result<i64> {
        let c = self.conn.lock().unwrap();
        let now = Utc::now().timestamp();
        // Deduplicate identical unread/recent notification within 15 seconds
        let recent: i64 = c
            .query_row(
                "SELECT COUNT(*) FROM notifications WHERE home_id = ?1 AND title = ?2 AND COALESCE(entity_id, '') = COALESCE(?3, '') AND ts >= ?4",
                params![home_id, title, entity_id, now - 15],
                |r| r.get(0),
            )
            .unwrap_or(0);
        if recent > 0 {
            return Ok(0);
        }
        let mut read = false;
        if let Some(confirmation) = detection {
            let ongoing: i64 = c
                .query_row(
                    "SELECT COUNT(*) FROM notifications WHERE home_id = ?1 AND entity_id = ?2 AND detection = 1 AND ts >= ?3",
                    params![home_id, entity_id, now - INCIDENT_SEC],
                    |r| r.get(0),
                )
                .unwrap_or(0);
            if ongoing > 0 {
                if confirmation {
                    return Ok(0);
                }
                read = true;
            }
        }
        c.execute(
            "INSERT INTO notifications (ts, home_id, category, severity, title, detail, entity_id, read, detection)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![now, home_id, category, severity, title, detail, entity_id, read, detection.is_some()],
        )?;
        let id = c.last_insert_rowid();
        // Retain 90 days (3 months) of notifications & camera event history per home (cap 5000)
        let cutoff = now - 90 * 86400;
        let _ = c.execute(
            "DELETE FROM notifications WHERE home_id = ?1 AND ts < ?2",
            params![home_id, cutoff],
        );
        Ok(id)
    }

    pub fn list_notifications(&self, home_id: &str, limit: usize) -> (Vec<NotificationRecord>, usize) {
        let c = self.conn.lock().unwrap();
        let unread: usize = c
            .query_row(
                "SELECT COUNT(*) FROM notifications WHERE home_id = ?1 AND read = 0",
                params![home_id],
                |r| r.get::<_, i64>(0),
            )
            .unwrap_or(0) as usize;
        let mut stmt = match c.prepare(
            "SELECT id, ts, home_id, category, severity, title, detail, entity_id, image_path, video_path, read, meta_json
             FROM notifications WHERE home_id = ?1 ORDER BY ts DESC, id DESC LIMIT ?2",
        ) {
            Ok(s) => s,
            Err(_) => return (Vec::new(), unread),
        };
        let list = stmt
            .query_map(params![home_id, limit as i64], |r| {
                let img: Option<String> = r.get(8)?;
                let vid: Option<String> = r.get(9)?;
                let meta_raw: Option<String> = r.get(11).ok().flatten();
                let meta = meta_raw.as_deref().and_then(|m| serde_json::from_str::<serde_json::Value>(m).ok());
                Ok(NotificationRecord {
                    id: r.get(0)?,
                    ts: r.get(1)?,
                    home_id: r.get(2)?,
                    category: r.get(3)?,
                    severity: r.get(4)?,
                    title: r.get(5)?,
                    detail: r.get(6)?,
                    entity_id: r.get(7)?,
                    has_image: img.as_deref().map(|s| !s.is_empty()).unwrap_or(false),
                    has_video: vid.as_deref().map(|s| !s.is_empty()).unwrap_or(false),
                    read: r.get::<_, i64>(10)? != 0,
                    meta,
                })
            })
            .ok()
            .map(|it| it.flatten().collect())
            .unwrap_or_default();
        (list, unread)
    }

    pub fn mark_notifications_read(&self, home_id: &str, id: Option<i64>) -> rusqlite::Result<()> {
        let c = self.conn.lock().unwrap();
        if let Some(nid) = id {
            c.execute("UPDATE notifications SET read = 1 WHERE home_id = ?1 AND id = ?2", params![home_id, nid])?;
        } else {
            c.execute("UPDATE notifications SET read = 1 WHERE home_id = ?1", params![home_id])?;
        }
        Ok(())
    }



    pub fn list_notifications_filtered(
        &self,
        home_id: &str,
        category: Option<&str>,
        q: Option<&str>,
        days: Option<i64>,
        limit: usize,
    ) -> (Vec<NotificationRecord>, usize) {
        let c = self.conn.lock().unwrap();
        let unread: usize = c
            .query_row(
                "SELECT COUNT(*) FROM notifications WHERE home_id = ?1 AND read = 0",
                params![home_id],
                |r| r.get::<_, i64>(0),
            )
            .unwrap_or(0) as usize;

        let min_ts = days
            .filter(|d| *d > 0)
            .map(|d| Utc::now().timestamp() - d.min(90) * 86400)
            .unwrap_or(0);
        let cat = category.map(|s| s.trim().to_string()).filter(|s| !s.is_empty() && s != "all");
        let pat = q
            .map(|s| s.trim().to_lowercase())
            .filter(|s| !s.is_empty())
            .map(|s| format!("%{s}%"));

        let mut stmt = match c.prepare(
            "SELECT id, ts, home_id, category, severity, title, detail, entity_id, image_path, video_path, read, meta_json
             FROM notifications
             WHERE home_id = ?1
               AND ts >= ?2
               AND (?3 IS NULL OR category = ?3)
               AND (?4 IS NULL OR lower(title) LIKE ?4 OR lower(detail) LIKE ?4 OR lower(COALESCE(entity_id, '')) LIKE ?4)
             ORDER BY ts DESC, id DESC
             LIMIT ?5",
        ) {
            Ok(s) => s,
            Err(_) => return (Vec::new(), unread),
        };
        let list = stmt
            .query_map(params![home_id, min_ts, cat, pat, limit as i64], |r| {
                let img: Option<String> = r.get(8)?;
                let vid: Option<String> = r.get(9)?;
                let meta_raw: Option<String> = r.get(11).ok().flatten();
                let meta = meta_raw.as_deref().and_then(|m| serde_json::from_str::<serde_json::Value>(m).ok());
                Ok(NotificationRecord {
                    id: r.get(0)?,
                    ts: r.get(1)?,
                    home_id: r.get(2)?,
                    category: r.get(3)?,
                    severity: r.get(4)?,
                    title: r.get(5)?,
                    detail: r.get(6)?,
                    entity_id: r.get(7)?,
                    has_image: img.as_deref().map(|s| !s.is_empty()).unwrap_or(false),
                    has_video: vid.as_deref().map(|s| !s.is_empty()).unwrap_or(false),
                    read: r.get::<_, i64>(10)? != 0,
                    meta,
                })
            })
            .ok()
            .map(|it| it.flatten().collect())
            .unwrap_or_default();
        (list, unread)
    }

    pub fn set_notification_image(&self, id: i64, image_path: &str) -> rusqlite::Result<()> {
        let c = self.conn.lock().unwrap();
        c.execute("UPDATE notifications SET image_path = ?1 WHERE id = ?2", params![image_path, id])?;
        Ok(())
    }

    pub fn get_notification_image(&self, home_id: &str, id: i64) -> Option<String> {
        let c = self.conn.lock().unwrap();
        c.query_row(
            "SELECT image_path FROM notifications WHERE home_id = ?1 AND id = ?2",
            params![home_id, id],
            |r| r.get::<_, Option<String>>(0),
        )
        .ok()
        .flatten()
        .filter(|s| !s.is_empty())
    }

    pub fn set_notification_video(&self, id: i64, video_path: &str) -> rusqlite::Result<()> {
        let c = self.conn.lock().unwrap();
        c.execute("UPDATE notifications SET video_path = ?1 WHERE id = ?2", params![video_path, id])?;
        Ok(())
    }

    pub fn set_notification_meta(&self, id: i64, meta_json: &str) -> rusqlite::Result<()> {
        let c = self.conn.lock().unwrap();
        c.execute("UPDATE notifications SET meta_json = ?1 WHERE id = ?2", params![meta_json, id])?;
        Ok(())
    }

    pub fn merge_notification_clip_timing(
        &self,
        id: i64,
        trigger_offset_sec: Option<f64>,
        clip_duration_sec: Option<f64>,
    ) -> rusqlite::Result<()> {
        if trigger_offset_sec.is_none() && clip_duration_sec.is_none() {
            return Ok(());
        }
        let c = self.conn.lock().unwrap();
        let cur: Option<String> = c
            .query_row("SELECT meta_json FROM notifications WHERE id = ?1", params![id], |r| r.get(0))
            .optional()?
            .flatten();
        let mut val = cur
            .as_deref()
            .and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok())
            .filter(|v| v.is_object())
            .unwrap_or_else(|| serde_json::json!({}));
        if let Some(obj) = val.as_object_mut() {
            if let Some(off) = trigger_offset_sec {
                obj.insert("trigger_offset_sec".to_string(), serde_json::json!(off));
            }
            if let Some(dur) = clip_duration_sec {
                obj.insert("clip_duration_sec".to_string(), serde_json::json!(dur));
            }
        }
        c.execute(
            "UPDATE notifications SET meta_json = ?1 WHERE id = ?2",
            params![val.to_string(), id],
        )?;
        Ok(())
    }

    pub fn merge_notification_tracks(&self, id: i64, tracks: &serde_json::Value) -> rusqlite::Result<()> {
        let c = self.conn.lock().unwrap();
        let cur: Option<String> = c
            .query_row("SELECT meta_json FROM notifications WHERE id = ?1", params![id], |r| r.get(0))
            .optional()?
            .flatten();
        let mut val = cur
            .as_deref()
            .and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok())
            .filter(|v| v.is_object())
            .unwrap_or_else(|| serde_json::json!({}));
        if let Some(obj) = val.as_object_mut() {
            obj.insert("tracks".to_string(), tracks.clone());
        }
        c.execute(
            "UPDATE notifications SET meta_json = ?1 WHERE id = ?2",
            params![val.to_string(), id],
        )?;
        Ok(())
    }

    pub fn update_notification_summary(
        &self,
        id: i64,
        title: &str,
        severity: &str,
        detail: &str,
    ) -> rusqlite::Result<()> {
        let c = self.conn.lock().unwrap();
        c.execute(
            "UPDATE notifications SET title = ?1, severity = ?2, detail = ?3 WHERE id = ?4",
            params![title, severity, detail, id],
        )?;
        Ok(())
    }

    pub fn get_notification_video(&self, home_id: &str, id: i64) -> Option<String> {
        let c = self.conn.lock().unwrap();
        c.query_row(
            "SELECT video_path FROM notifications WHERE home_id = ?1 AND id = ?2",
            params![home_id, id],
            |r| r.get::<_, Option<String>>(0),
        )
        .ok()
        .flatten()
        .filter(|s| !s.is_empty())
    }

    pub fn delete_notification(&self, home_id: &str, id: i64) -> rusqlite::Result<()> {
        let c = self.conn.lock().unwrap();
        c.execute("DELETE FROM notifications WHERE home_id = ?1 AND id = ?2", params![home_id, id])?;
        Ok(())
    }

    pub fn get_camera_config(&self, home_id: &str, entity_id: &str) -> CameraConfigRecord {
        let c = self.conn.lock().unwrap();
        let raw: Option<String> = c
            .query_row(
                "SELECT config_json FROM camera_configs WHERE entity_id = ?1",
                params![entity_id],
                |r| r.get(0),
            )
            .ok();
        raw.and_then(|s| serde_json::from_str::<CameraConfigRecord>(&s).ok())
            .map(|mut cfg| {
                cfg.home_id = home_id.to_string();
                cfg.entity_id = entity_id.to_string();
                cfg
            })
            .unwrap_or_else(|| CameraConfigRecord::default_for(home_id, entity_id))
    }

    pub fn upsert_camera_config(&self, cfg: &CameraConfigRecord) -> rusqlite::Result<()> {
        let c = self.conn.lock().unwrap();
        let now = Utc::now().timestamp();
        let json = serde_json::to_string(cfg).unwrap_or_else(|_| "{}".to_string());
        c.execute(
            "INSERT INTO camera_configs (entity_id, home_id, config_json, updated_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(entity_id) DO UPDATE SET home_id = excluded.home_id, config_json = excluded.config_json, updated_at = excluded.updated_at",
            params![cfg.entity_id, cfg.home_id, json, now],
        )?;
        Ok(())
    }

    pub fn list_all_camera_configs(&self) -> Vec<CameraConfigRecord> {
        let c = self.conn.lock().unwrap();
        let mut stmt = match c.prepare("SELECT entity_id, home_id, config_json FROM camera_configs") {
            Ok(s) => s,
            Err(_) => return Vec::new(),
        };
        stmt.query_map([], |r| {
            let eid: String = r.get(0)?;
            let hid: String = r.get(1)?;
            let raw: String = r.get(2)?;
            Ok((eid, hid, raw))
        })
        .ok()
        .map(|it| {
            it.flatten()
                .filter_map(|(eid, hid, raw)| {
                    serde_json::from_str::<CameraConfigRecord>(&raw).ok().map(|mut cfg| {
                        cfg.entity_id = eid;
                        cfg.home_id = hid;
                        cfg
                    })
                })
                .collect()
        })
        .unwrap_or_default()
    }

    pub fn last_notification_ts(&self, home_id: &str, entity_id: &str) -> i64 {
        let c = self.conn.lock().unwrap();
        c.query_row(
            "SELECT COALESCE(MAX(ts), 0) FROM notifications WHERE home_id = ?1 AND entity_id = ?2",
            params![home_id, entity_id],
            |r| r.get::<_, i64>(0),
        )
        .unwrap_or(0)
    }

    pub fn get_notification_by_id(&self, home_id: &str, nid: i64) -> Option<NotificationRecord> {
        let c = self.conn.lock().unwrap();
        c.query_row(
            "SELECT id, ts, home_id, category, severity, title, detail, entity_id, image_path, video_path, read, meta_json
             FROM notifications WHERE home_id = ?1 AND id = ?2",
            params![home_id, nid],
            |r| {
                let img: Option<String> = r.get(8)?;
                let vid: Option<String> = r.get(9)?;
                let meta_raw: Option<String> = r.get(11)?;
                Ok(NotificationRecord {
                    id: r.get(0)?,
                    ts: r.get(1)?,
                    home_id: r.get(2)?,
                    category: r.get(3)?,
                    severity: r.get(4)?,
                    title: r.get(5)?,
                    detail: r.get(6)?,
                    entity_id: r.get(7)?,
                    has_image: img.as_deref().map(|s| !s.is_empty()).unwrap_or(false),
                    has_video: vid.as_deref().map(|s| !s.is_empty()).unwrap_or(false),
                    read: r.get::<_, i64>(10)? != 0,
                    meta: meta_raw.and_then(|s| serde_json::from_str(&s).ok()),
                })
            },
        )
        .ok()
    }

    pub fn upsert_push_device(
        &self,
        token: &str,
        user_email: &str,
        platform: &str,
        apns_env: &str,
        device_name: &str,
    ) -> rusqlite::Result<()> {
        let c = self.conn.lock().unwrap();
        let now = Utc::now().timestamp();
        c.execute(
            "INSERT INTO push_devices (token, user_email, platform, apns_env, device_name, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(token) DO UPDATE SET
               user_email = excluded.user_email,
               platform = excluded.platform,
               apns_env = excluded.apns_env,
               device_name = excluded.device_name,
               updated_at = excluded.updated_at",
            params![
                token,
                user_email.trim().to_lowercase(),
                platform,
                apns_env,
                device_name.trim(),
                now
            ],
        )?;
        Ok(())
    }

    pub fn delete_push_device(&self, token: &str) -> rusqlite::Result<()> {
        let c = self.conn.lock().unwrap();
        c.execute("DELETE FROM push_devices WHERE token = ?1", params![token])?;
        Ok(())
    }

    pub fn update_push_device_env(&self, token: &str, apns_env: &str) -> rusqlite::Result<()> {
        let c = self.conn.lock().unwrap();
        c.execute(
            "UPDATE push_devices SET apns_env = ?1, updated_at = ?2 WHERE token = ?3",
            params![apns_env, Utc::now().timestamp(), token],
        )?;
        Ok(())
    }

    pub fn find_recent_camera_notif_without_video(&self, home_id: &str, entity_id: &str, max_age_sec: i64) -> Option<i64> {
        let c = self.conn.lock().unwrap();
        let cutoff = Utc::now().timestamp() - max_age_sec;
        c.query_row(
            "SELECT id FROM notifications
             WHERE home_id = ?1 AND entity_id = ?2 AND ts >= ?3
               AND (video_path IS NULL OR video_path = '')
             ORDER BY id DESC LIMIT 1",
            params![home_id, entity_id, cutoff],
            |r| r.get::<_, i64>(0),
        )
        .ok()
    }

    pub fn get_member_notif_prefs(&self, home_id: &str, user_email: &str) -> MemberNotifPrefs {
        let c = self.conn.lock().unwrap();
        let email = user_email.trim().to_lowercase();
        let raw: Option<String> = c
            .query_row(
                "SELECT prefs_json FROM member_notif_prefs WHERE home_id = ?1 AND lower(user_email) = ?2",
                params![home_id, email],
                |r| r.get(0),
            )
            .ok();
        raw.and_then(|s| serde_json::from_str::<MemberNotifPrefs>(&s).ok())
            .unwrap_or_default()
    }

    pub fn set_member_notif_prefs(&self, home_id: &str, user_email: &str, prefs: &MemberNotifPrefs) -> rusqlite::Result<()> {
        let c = self.conn.lock().unwrap();
        let email = user_email.trim().to_lowercase();
        let json = serde_json::to_string(prefs).unwrap_or_else(|_| "{}".to_string());
        c.execute(
            "INSERT INTO member_notif_prefs (home_id, user_email, prefs_json, updated_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(home_id, user_email) DO UPDATE SET prefs_json = excluded.prefs_json, updated_at = excluded.updated_at",
            params![home_id, email, json, Utc::now().timestamp()],
        )?;
        Ok(())
    }

    pub fn delete_push_device_for_user(&self, token: &str, user_email: &str) -> rusqlite::Result<()> {
        let c = self.conn.lock().unwrap();
        c.execute(
            "DELETE FROM push_devices WHERE token = ?1 AND lower(user_email) = ?2",
            params![token, user_email.trim().to_lowercase()],
        )?;
        Ok(())
    }

    pub fn list_push_devices_for_user(&self, user_email: &str) -> Vec<PushDevice> {
        let c = self.conn.lock().unwrap();
        let mut stmt = match c.prepare(
            "SELECT token, user_email, platform, apns_env, device_name, updated_at
             FROM push_devices WHERE lower(user_email) = ?1 ORDER BY updated_at DESC",
        ) {
            Ok(s) => s,
            Err(_) => return Vec::new(),
        };
        stmt.query_map(params![user_email.trim().to_lowercase()], |r| {
            Ok(PushDevice {
                token: r.get(0)?,
                user_email: r.get(1)?,
                platform: r.get(2)?,
                apns_env: r.get(3)?,
                device_name: r.get(4)?,
                updated_at: r.get(5)?,
            })
        })
        .ok()
        .map(|it| it.flatten().collect())
        .unwrap_or_default()
    }

    /// Strict multi-home isolation: returns only push devices belonging to members of `home_id`,
    /// paired with each user's total unread notification count across all their homes.
    pub fn list_push_devices_for_home(&self, home_id: &str) -> Vec<(PushDevice, usize)> {
        let c = self.conn.lock().unwrap();
        let mut stmt = match c.prepare(
            "SELECT d.token, d.user_email, d.platform, d.apns_env, d.device_name, d.updated_at
             FROM push_devices d
             INNER JOIN home_members m ON lower(m.email) = lower(d.user_email)
             WHERE m.home_id = ?1
             ORDER BY d.updated_at DESC",
        ) {
            Ok(s) => s,
            Err(_) => return Vec::new(),
        };
        let devices: Vec<PushDevice> = stmt
            .query_map(params![home_id], |r| {
                Ok(PushDevice {
                    token: r.get(0)?,
                    user_email: r.get(1)?,
                    platform: r.get(2)?,
                    apns_env: r.get(3)?,
                    device_name: r.get(4)?,
                    updated_at: r.get(5)?,
                })
            })
            .ok()
            .map(|it| it.flatten().collect())
            .unwrap_or_default();

        devices
            .into_iter()
            .map(|d| {
                let unread: i64 = c
                    .query_row(
                        "SELECT COUNT(*) FROM notifications n
                         INNER JOIN home_members m ON m.home_id = n.home_id
                         WHERE lower(m.email) = lower(?1) AND n.read = 0",
                        params![d.user_email],
                        |r| r.get(0),
                    )
                    .unwrap_or(0);
                (d, unread.max(0) as usize)
            })
            .collect()
    }

    pub fn count_unread_for_user(&self, user_email: &str) -> usize {
        let c = self.conn.lock().unwrap();
        c.query_row(
            "SELECT COUNT(*) FROM notifications n
             INNER JOIN home_members m ON m.home_id = n.home_id
             WHERE lower(m.email) = lower(?1) AND n.read = 0",
            params![user_email.trim().to_lowercase()],
            |r| r.get::<_, i64>(0),
        )
        .unwrap_or(0)
        .max(0) as usize
    }

    pub fn latest_image_notification_for_home(&self, home_id: &str) -> Option<i64> {
        let c = self.conn.lock().unwrap();
        c.query_row(
            "SELECT id FROM notifications WHERE home_id = ?1 AND image_path IS NOT NULL AND image_path != '' ORDER BY ts DESC, id DESC LIMIT 1",
            params![home_id],
            |r| r.get(0),
        )
        .ok()
    }

}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> Db {
        Db::open(Path::new(":memory:")).unwrap()
    }

    fn age(db: &Db, id: i64, secs: i64) {
        db.conn.lock().unwrap().execute("UPDATE notifications SET ts = ts - ?2 WHERE id = ?1", params![id, secs]).unwrap();
    }

    fn is_read(db: &Db, id: i64) -> bool {
        db.conn.lock().unwrap().query_row("SELECT read FROM notifications WHERE id = ?1", params![id], |r| r.get(0)).unwrap()
    }

    #[test]
    fn one_incident_alerts_once() {
        let db = db();
        let first = db.add_detection("h", "alert", "Personne détectée", "Zone 1", "camera.a", false).unwrap();
        age(&db, first, 49);
        assert_eq!(db.add_detection("h", "alert", "Personne détectée (IA)", "Frigate", "camera.a", true).unwrap(), 0);
        let next = db.add_detection("h", "alert", "Personne détectée", "IA locale", "camera.a", false).unwrap();
        assert!(next > 0 && is_read(&db, next) && !is_read(&db, first));
        let elsewhere = db.add_detection("h", "alert", "Personne détectée", "IA locale", "camera.b", false).unwrap();
        assert!(!is_read(&db, elsewhere));
    }

    #[test]
    fn quiet_camera_starts_a_new_incident() {
        let db = db();
        let first = db.add_detection("h", "alert", "Personne détectée", "Zone 1", "camera.a", false).unwrap();
        age(&db, first, INCIDENT_SEC + 1);
        let ai = db.add_detection("h", "alert", "Personne détectée (IA)", "Frigate", "camera.a", true).unwrap();
        assert!(ai > 0 && !is_read(&db, ai));
    }

    #[test]
    fn user_saves_are_not_incidents() {
        let db = db();
        db.add_notification("h", "camera", "alert", "Photo · Personne détectée", "capture", Some("camera.a")).unwrap();
        let id = db.add_detection("h", "alert", "Personne détectée", "Zone 1", "camera.a", false).unwrap();
        assert!(!is_read(&db, id));
    }

    #[test]
    fn push_devices_strictly_isolated_per_home() {
        let db = db();
        db.upsert_home_member("bulle", "alice@example.com", "owner").unwrap();
        db.upsert_home_member("hut", "bob@example.com", "owner").unwrap();
        let tok_a = "a".repeat(64);
        let tok_b = "b".repeat(64);
        db.upsert_push_device(&tok_a, "alice@example.com", "ios", "production", "iPhone Alice").unwrap();
        db.upsert_push_device(&tok_b, "bob@example.com", "ios", "sandbox", "iPhone Bob").unwrap();
        db.add_notification("bulle", "camera", "alert", "Personne", "Façade", Some("camera.facade")).unwrap();
        let bulle_devs = db.list_push_devices_for_home("bulle");
        assert_eq!(bulle_devs.len(), 1);
        assert_eq!(bulle_devs[0].0.token, tok_a);
        assert_eq!(bulle_devs[0].1, 1);
        let hut_devs = db.list_push_devices_for_home("hut");
        assert_eq!(hut_devs.len(), 1);
        assert_eq!(hut_devs[0].0.token, tok_b);
        assert_eq!(hut_devs[0].1, 0);
    }
}
