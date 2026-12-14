use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SecretConfig {
    #[serde(default)]
    pub enphase_token: String,
    #[serde(default = "default_envoy_ip")]
    pub envoy_ip: String,
    #[serde(default = "default_freebox_host")]
    pub freebox_host: String,
    #[serde(default)]
    pub freebox_app_token: String,
    #[serde(default)]
    pub cameras: Vec<serde_json::Value>,
    #[serde(default)]
    pub cf_api_token: String,
    #[serde(default)]
    pub cf_account_id: String,
    #[serde(default)]
    pub cf_access_app_id: String,
    #[serde(default)]
    pub cf_access_policy_id: String,
    #[serde(default)]
    pub ha_internal_url: String,
    #[serde(default)]
    pub ha_internal_token: String,
    #[serde(default)]
    pub apns_key_path: String,
    #[serde(default)]
    pub apns_key_id: String,
    #[serde(default)]
    pub apns_team_id: String,
    #[serde(default)]
    pub apns_bundle_id: String,
    #[serde(default)]
    pub public_base_url: String,
    #[serde(default)]
    pub push_media_secret: String,
    #[serde(default)]
    pub owner_email: String,
    #[serde(default)]
    pub envoy_mac: String,
}

fn default_envoy_ip() -> String {
    "192.168.1.34".to_string()
}

fn default_freebox_host() -> String {
    "http://192.168.1.254".to_string()
}

impl Default for SecretConfig {
    fn default() -> Self {
        Self {
            enphase_token: String::new(),
            envoy_ip: default_envoy_ip(),
            freebox_host: default_freebox_host(),
            freebox_app_token: String::new(),
            cameras: Vec::new(),
            cf_api_token: String::new(),
            cf_account_id: String::new(),
            cf_access_app_id: String::new(),
            cf_access_policy_id: String::new(),
            ha_internal_url: String::new(),
            ha_internal_token: String::new(),
            apns_key_path: String::new(),
            apns_key_id: String::new(),
            apns_team_id: String::new(),
            apns_bundle_id: String::new(),
            public_base_url: String::new(),
            push_media_secret: String::new(),
            owner_email: String::new(),
            envoy_mac: String::new(),
        }
    }
}

impl SecretConfig {
    pub fn load(path: &Path) -> Self {
        match fs::read_to_string(path) {
            Ok(raw) => serde_json::from_str(&raw).unwrap_or_default(),
            Err(_) => Self::default(),
        }
    }

    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let data = serde_json::to_string_pretty(self)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
        fs::write(path, data)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppSettings {
    /// "base" or "hphc"
    #[serde(default = "default_tariff_mode")]
    pub tariff_mode: String,
    #[serde(default = "default_tariff_provider")]
    pub tariff_provider: String,
    #[serde(default = "default_power_kva")]
    pub power_kva: u32,
    #[serde(default = "default_true")]
    pub auto_sync_tariff: bool,
    #[serde(default = "default_price_hp")]
    pub price_hp_eur: f64,
    #[serde(default = "default_price_hc")]
    pub price_hc_eur: f64,
    #[serde(default = "default_hc_start")]
    pub hc_start_hour: u8,
    #[serde(default = "default_hc_end")]
    pub hc_end_hour: u8,

    /// "calm" | "balanced" | "sensitive"
    #[serde(default = "default_sensitivity")]
    pub alert_sensitivity: String,
    #[serde(default = "default_true")]
    pub alert_new_mac: bool,
    #[serde(default = "default_max_cpu")]
    pub alert_freebox_cpu_c: f64,
    #[serde(default = "default_max_upload")]
    pub alert_upload_mbps: f64,
    #[serde(default = "default_min_volt")]
    pub alert_voltage_min: f64,
    #[serde(default = "default_max_volt")]
    pub alert_voltage_max: f64,
    #[serde(default = "default_baseline_hours")]
    pub min_baseline_hours: u32,
}

fn default_tariff_mode() -> String { "hphc".into() }
fn default_tariff_provider() -> String { "trv_greenalp".into() }
fn default_power_kva() -> u32 { 6 }
fn default_price_hp() -> f64 { 0.2146 }
fn default_price_hc() -> f64 { 0.1696 }
fn default_hc_start() -> u8 { 22 }
fn default_hc_end() -> u8 { 6 }
fn default_sensitivity() -> String { "balanced".into() }
fn default_true() -> bool { true }
fn default_max_cpu() -> f64 { 78.0 }
fn default_max_upload() -> f64 { 80.0 }
fn default_min_volt() -> f64 { 212.0 }
fn default_max_volt() -> f64 { 248.0 }
fn default_baseline_hours() -> u32 { 24 }

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            tariff_mode: default_tariff_mode(),
            tariff_provider: default_tariff_provider(),
            power_kva: default_power_kva(),
            auto_sync_tariff: true,
            price_hp_eur: default_price_hp(),
            price_hc_eur: default_price_hc(),
            hc_start_hour: default_hc_start(),
            hc_end_hour: default_hc_end(),
            alert_sensitivity: default_sensitivity(),
            alert_new_mac: true,
            alert_freebox_cpu_c: default_max_cpu(),
            alert_upload_mbps: default_max_upload(),
            alert_voltage_min: default_min_volt(),
            alert_voltage_max: default_max_volt(),
            min_baseline_hours: default_baseline_hours(),
        }
    }
}

impl AppSettings {
    pub fn current_price_for_hour(&self, hour: u8) -> (f64, &'static str) {
        if self.tariff_mode == "base" {
            return (self.price_hp_eur, "Base");
        }
        let is_hc = if self.hc_start_hour > self.hc_end_hour {
            hour >= self.hc_start_hour || hour < self.hc_end_hour
        } else {
            hour >= self.hc_start_hour && hour < self.hc_end_hour
        };
        if is_hc {
            (self.price_hc_eur, "HC")
        } else {
            (self.price_hp_eur, "HP")
        }
    }

    pub fn sensitivity_params(&self) -> (f64, f64, i64, i64) {
        // (sigma_mult, min_delta_w, sustain_secs, cooldown_secs)
        match self.alert_sensitivity.as_str() {
            "calm" => (3.0, 2000.0, 20 * 60, 120 * 60),
            "sensitive" => (2.0, 800.0, 10 * 60, 30 * 60),
            _ => (2.5, 1200.0, 15 * 60, 60 * 60),
        }
    }
}

pub fn data_dir() -> PathBuf {
    if let Ok(d) = std::env::var("MAISON_DATA_DIR") {
        return PathBuf::from(d);
    }
    let home = std::env::var("HOME").unwrap_or_else(|_| "/home/openclaw".into());
    PathBuf::from(home).join(".config").join("maison-telemetry")
}
