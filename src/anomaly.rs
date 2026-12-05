use crate::config::AppSettings;
use crate::db::Db;
use crate::enphase::EnphaseData;
use crate::freebox::{FreeboxData, FreeboxHost};
use chrono::{Timelike, Utc};
use chrono_tz::Europe::Paris;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HabitStatus {
    pub ready: bool,
    pub hours_collected: u32,
    pub required_hours: u32,
    pub current_hour: u8,
    pub usual_w: Option<f64>,
    pub upper_bound_w: Option<f64>,
    pub smoothed_w: Option<f64>,
    pub delta_w: Option<f64>,
    /// "calibrating" | "normal" | "elevated" | "unusual"
    pub state: String,
    pub summary: String,
}

pub struct AnomalyEngine {
    /// Start timestamp when an abnormal condition began (for persistence debounce)
    persist_since: HashMap<String, i64>,
    /// Last alert timestamp per category (for cooldown anti-spam)
    last_alert: HashMap<String, i64>,
}

impl AnomalyEngine {
    pub fn new() -> Self {
        Self {
            persist_since: HashMap::new(),
            last_alert: HashMap::new(),
        }
    }

    fn check_sustained(&mut self, key: &str, active: bool, now: i64, sustain_secs: i64, cooldown_secs: i64) -> bool {
        if !active {
            self.persist_since.remove(key);
            return false;
        }
        let start = *self.persist_since.entry(key.to_string()).or_insert(now);
        if now - start < sustain_secs {
            return false;
        }
        if let Some(&last) = self.last_alert.get(key) {
            if now - last < cooldown_secs {
                return false;
            }
        }
        self.last_alert.insert(key.to_string(), now);
        true
    }

    pub fn evaluate(
        &mut self,
        db: &Db,
        settings: &AppSettings,
        enphase: &EnphaseData,
        freebox: &FreeboxData,
        newly_untrusted: &[FreeboxHost],
        now: i64,
    ) -> HabitStatus {
        let dt = Utc::now().with_timezone(&Paris);
        let hour = dt.hour() as u8;
        let (habits, total_hours) = db.query_hourly_habits();
        let ready = total_hours >= settings.min_baseline_hours;
        let (sigma_mult, min_delta_w, sustain_secs, cooldown_secs) = settings.sensitivity_params();

        let smoothed = db.recent_smoothed_cons_w(now, 600).map(|(v, _)| v).or(enphase.consumption_w);
        let habit = habits.get(&hour);

        let mut status = HabitStatus {
            ready,
            hours_collected: total_hours,
            required_hours: settings.min_baseline_hours,
            current_hour: hour,
            usual_w: habit.map(|h| h.mean_w.round()),
            upper_bound_w: habit.map(|h| (h.mean_w + sigma_mult * h.std_w).max(h.mean_w + min_delta_w).round()),
            smoothed_w: smoothed.map(|v| v.round()),
            delta_w: match (smoothed, habit) {
                (Some(s), Some(h)) => Some((s - h.mean_w).round()),
                _ => None,
            },
            state: if ready { "normal".into() } else { "calibrating".into() },
            summary: if ready {
                "Dans les habitudes".into()
            } else {
                format!("Apprentissage du profil ({total_hours} h / {} h)", settings.min_baseline_hours)
            },
        };

        // 1. Smoothed Power Habit Anomaly (ONLY once calibrated >= min_baseline_hours)
        if ready {
            if let (Some(sw), Some(h)) = (smoothed, habit) {
                let threshold = (h.mean_w + sigma_mult * h.std_w).max(h.mean_w + min_delta_w);
                let delta = sw - h.mean_w;
                if sw > threshold {
                    status.state = "unusual".into();
                    status.summary = format!("Hors habitude (+{} W vs {:02}h habituel)", delta.round() as i64, hour);
                    if self.check_sustained("power_habit", true, now, sustain_secs, cooldown_secs) {
                        let _ = db.insert_anomaly(
                            now,
                            "power_habit",
                            "warning",
                            &format!("Consommation inhabituelle à {:02}h", hour),
                            &format!(
                                "Moyenne lissée 10 min à {:.2} kW contre {:.2} kW habituellement à {:02}h (+{:.2} kW soutenu {} min).",
                                sw / 1000.0,
                                h.mean_w / 1000.0,
                                hour,
                                delta / 1000.0,
                                sustain_secs / 60
                            ),
                            Some(sw),
                            Some(h.mean_w),
                        );
                    }
                } else {
                    self.check_sustained("power_habit", false, now, sustain_secs, cooldown_secs);
                    if delta > min_delta_w * 0.6 {
                        status.state = "elevated".into();
                        status.summary = format!("Un peu élevé (+{} W vs habituel)", delta.round() as i64);
                    } else {
                        status.summary = format!("Dans les habitudes ({:.1} kW à {:02}h)", h.mean_w / 1000.0, hour);
                    }
                }
            }
        }

        // 2. Security: brand-new untrusted MAC on LAN
        if settings.alert_new_mac {
            for h in newly_untrusted {
                let _ = db.insert_anomaly(
                    now,
                    "new_mac",
                    "security",
                    &format!("Nouvel appareil sur le réseau : {}", h.name),
                    &format!(
                        "IP {} · MAC {} · {} — marque-le de confiance dans Paramètres si c'est un appareil connu.",
                        h.ip,
                        h.mac,
                        if h.vendor.is_empty() { "MAC privée / inconnu" } else { &h.vendor }
                    ),
                    None,
                    None,
                );
            }
        }

        // 3. Hardware: Freebox CPU overheat sustained >= 5 min
        if let Some(cpu) = freebox.system.as_ref().and_then(|s| s.temp_cpu) {
            if self.check_sustained("fbx_cpu", cpu >= settings.alert_freebox_cpu_c, now, 5 * 60, 120 * 60) {
                let _ = db.insert_anomaly(
                    now,
                    "freebox_cpu",
                    "warning",
                    &format!("Température Freebox élevée ({cpu:.0} °C)"),
                    &format!("CPU Freebox Pop au-dessus de {:.0} °C depuis plus de 5 min.", settings.alert_freebox_cpu_c),
                    Some(cpu),
                    Some(settings.alert_freebox_cpu_c),
                );
            }
        }

        // 4. Security: abnormal sustained upload >= 3 min
        if let Some(up) = freebox.connection.as_ref().map(|c| c.rate_up_mbps) {
            if self.check_sustained("fbx_upload", up >= settings.alert_upload_mbps, now, 3 * 60, 60 * 60) {
                let _ = db.insert_anomaly(
                    now,
                    "freebox_upload",
                    "security",
                    &format!("Débit montant inhabituel ({up:.1} Mb/s)"),
                    &format!("Upload soutenu au-dessus de {:.0} Mb/s depuis plus de 3 min.", settings.alert_upload_mbps),
                    Some(up),
                    Some(settings.alert_upload_mbps),
                );
            }
        }

        // 5. Grid quality: voltage out of bounds sustained >= 2 min
        if let Some(v) = enphase.voltage_v {
            let bad = v > 10.0 && (v < settings.alert_voltage_min || v > settings.alert_voltage_max);
            if self.check_sustained("grid_voltage", bad, now, 2 * 60, 60 * 60) {
                let _ = db.insert_anomaly(
                    now,
                    "grid_voltage",
                    "warning",
                    &format!("Tension réseau hors plage ({v:.1} V)"),
                    &format!("Tension relevée hors [{:.0} V – {:.0} V] depuis plus de 2 min.", settings.alert_voltage_min, settings.alert_voltage_max),
                    Some(v),
                    Some(230.0),
                );
            }
        }

        // 6. Connectivity: Enphase or Freebox offline >= 2 min
        let envoy_down = !enphase.authenticated && enphase.error.is_some();
        if self.check_sustained("envoy_down", envoy_down, now, 2 * 60, 60 * 60) {
            let _ = db.insert_anomaly(
                now,
                "enphase_offline",
                "error",
                "Passerelle Enphase injoignable",
                enphase.error.as_deref().unwrap_or("Erreur de connexion Enphase Envoy."),
                None,
                None,
            );
        }
        let fbx_down = !freebox.info.reachable;
        if self.check_sustained("fbx_down", fbx_down, now, 2 * 60, 60 * 60) {
            let _ = db.insert_anomaly(
                now,
                "freebox_offline",
                "error",
                "Freebox Pop injoignable (tunnel WireGuard ?)",
                freebox.error.as_deref().unwrap_or("Impossible de joindre 192.168.1.254."),
                None,
                None,
            );
        }

        status
    }
}
