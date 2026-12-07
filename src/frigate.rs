use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};
use std::path::Path;
use std::time::Duration;
use tracing::{info, warn};

pub fn base_url() -> String {
    std::env::var("FRIGATE_URL")
        .ok()
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "http://127.0.0.1:5000".to_string())
}

#[derive(Debug, Clone, Serialize)]
pub struct FrigateCameraStatus {
    pub frigate_name: String,
    pub entity_id: String,
    pub enabled: bool,
    pub detection_enabled: bool,
    pub camera_fps: f64,
    pub detection_fps: f64,
    pub connection_quality: String,
    pub auto_sleep_in_sec: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct FrigateStatusResp {
    pub online: bool,
    pub inference_ms: Option<f64>,
    pub cameras: Vec<FrigateCameraStatus>,
}

#[derive(Debug, Clone)]
pub struct FrigateHit {
    pub event_id: String,
    pub camera: String,
    pub label: String,
    pub score: f64,
    pub has_snapshot: bool,
}

#[derive(Debug, Deserialize)]
pub struct FrigateToggleReq {
    pub enabled: bool,
    #[serde(default)]
    pub auto_sleep_min: Option<i64>,
}

fn sleep_deadlines() -> &'static Mutex<HashMap<String, i64>> {
    static MAP: OnceLock<Mutex<HashMap<String, i64>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn set_auto_sleep(frigate_name: &str, minutes: Option<i64>) {
    let mut map = sleep_deadlines().lock().unwrap();
    match minutes {
        Some(m) if m > 0 => {
            map.insert(frigate_name.to_string(), chrono::Utc::now().timestamp() + m.min(720) * 60);
        }
        _ => {
            map.remove(frigate_name);
        }
    }
}

pub fn remaining_sleep_sec(frigate_name: &str) -> Option<i64> {
    let map = sleep_deadlines().lock().unwrap();
    let now = chrono::Utc::now().timestamp();
    map.get(frigate_name).map(|dl| (*dl - now).max(0))
}

/// Map a Frigate camera slug (e.g. `derriere_maison`) to `(home_id, entity_id)` using
/// `home_entity_assignments`, without hardcoding any user-specific camera names.
pub fn map_camera(
    frigate_name: &str,
    assignments: &HashMap<String, String>,
    default_home: &str,
) -> (String, String) {
    let norm = frigate_name.to_lowercase();
    let exact_eid = format!("camera.{norm}");
    if let Some(h) = assignments.get(&exact_eid) {
        return (h.clone(), exact_eid);
    }

    let tokens: Vec<&str> = norm
        .split(|c: char| !c.is_alphanumeric())
        .filter(|t| t.len() >= 3)
        .collect();

    let mut best: Option<(usize, String, String)> = None;
    for (eid, hid) in assignments {
        if !eid.starts_with("camera.") || hid == "__hidden__" {
            continue;
        }
        let low = eid.to_lowercase();
        let hits = tokens.iter().filter(|t| low.contains(**t)).count();
        if hits > 0 {
            let take = match &best {
                None => true,
                Some((bh, _, _)) => hits > *bh,
            };
            if take {
                best = Some((hits, hid.clone(), eid.clone()));
            }
        }
    }

    if let Some((hits, hid, eid)) = best {
        if !tokens.is_empty() && hits * 2 >= tokens.len() {
            return (hid, eid);
        }
    }

    (default_home.to_string(), format!("frigate.{norm}"))
}

pub fn label_fr(label: &str) -> (&'static str, &'static str) {
    match label.to_lowercase().as_str() {
        "person" => ("Personne détectée (IA)", "alert"),
        "car" | "truck" | "bus" | "motorcycle" => ("Véhicule détecté (IA)", "warn"),
        "dog" => ("Chien détecté (IA)", "info"),
        "cat" => ("Chat détecté (IA)", "info"),
        "bicycle" => ("Vélo détecté (IA)", "info"),
        "bird" => ("Oiseau détecté (IA)", "info"),
        "package" => ("Colis détecté (IA)", "info"),
        _ => ("Objet détecté (IA)", "info"),
    }
}

pub async fn get_home_status(
    http: &reqwest::Client,
    home_id: &str,
    assignments: &HashMap<String, String>,
    default_home: &str,
) -> FrigateStatusResp {
    let base = base_url();
    let stats_res = http
        .get(format!("{base}/api/stats"))
        .timeout(Duration::from_secs(3))
        .send()
        .await;
    let stats: serde_json::Value = match stats_res {
        Ok(r) if r.status().is_success() => match r.json().await {
            Ok(v) => v,
            Err(_) => {
                return FrigateStatusResp {
                    online: false,
                    inference_ms: None,
                    cameras: Vec::new(),
                }
            }
        },
        _ => {
            return FrigateStatusResp {
                online: false,
                inference_ms: None,
                cameras: Vec::new(),
            }
        }
    };

    let cfg: serde_json::Value = match http
        .get(format!("{base}/api/config"))
        .timeout(Duration::from_secs(3))
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => r.json().await.unwrap_or_default(),
        _ => serde_json::Value::Null,
    };

    let inference_ms = stats
        .get("detectors")
        .and_then(|d| d.as_object())
        .and_then(|m| m.values().next())
        .and_then(|v| v.get("inference_speed"))
        .and_then(|x| x.as_f64());

    let mut cameras = Vec::new();
    if let Some(cams) = stats.get("cameras").and_then(|c| c.as_object()) {
        for (fname, cval) in cams {
            let (mapped_home, entity_id) = map_camera(fname, assignments, default_home);
            if mapped_home != home_id {
                continue;
            }
            let cfg_enabled = cfg
                .get("cameras")
                .and_then(|m| m.get(fname))
                .and_then(|c| c.get("enabled"))
                .and_then(|b| b.as_bool())
                .unwrap_or(true);
            let detection_enabled = cval
                .get("detection_enabled")
                .and_then(|b| b.as_bool())
                .unwrap_or(false);
            let camera_fps = cval.get("camera_fps").and_then(|x| x.as_f64()).unwrap_or(0.0);
            let detection_fps = cval.get("detection_fps").and_then(|x| x.as_f64()).unwrap_or(0.0);
            let connection_quality = cval
                .get("connection_quality")
                .and_then(|s| s.as_str())
                .unwrap_or("unknown")
                .to_string();
            cameras.push(FrigateCameraStatus {
                frigate_name: fname.clone(),
                entity_id,
                enabled: cfg_enabled && (detection_enabled || camera_fps > 0.0),
                detection_enabled,
                camera_fps,
                detection_fps,
                connection_quality,
                auto_sleep_in_sec: if cfg_enabled && (detection_enabled || camera_fps > 0.0) { remaining_sleep_sec(fname) } else { None },
            });
        }
    }
    cameras.sort_by(|a, b| a.frigate_name.cmp(&b.frigate_name));

    FrigateStatusResp {
        online: true,
        inference_ms,
        cameras,
    }
}

pub async fn set_camera_enabled(
    http: &reqwest::Client,
    frigate_name: &str,
    enabled: bool,
    auto_sleep_min: Option<i64>,
) -> Result<(), String> {
    let base = base_url();
    let val = if enabled { "ON" } else { "OFF" };
    let body = serde_json::json!({ "value": val });
    let feats = if enabled { ["enabled", "detect", "recordings"] } else { ["recordings", "detect", "enabled"] };
    for feature in feats {
        let resp = http
            .put(format!("{base}/api/camera/{frigate_name}/set/{feature}"))
            .json(&body)
            .timeout(Duration::from_secs(6))
            .send()
            .await
            .map_err(|e| format!("Frigate inaccessible: {e}"))?;
        if !resp.status().is_success() {
            let st = resp.status();
            let txt = resp.text().await.unwrap_or_default();
            return Err(format!("Frigate {feature}={val} HTTP {st}: {txt}"));
        }
    }
    if enabled {
        set_auto_sleep(frigate_name, auto_sleep_min);
    } else {
        set_auto_sleep(frigate_name, None);
    }
    Ok(())
}

pub async fn save_event_snapshot(
    http: &reqwest::Client,
    event_id: &str,
    camera: &str,
    dest: &Path,
) -> bool {
    let base = base_url();
    tokio::time::sleep(Duration::from_millis(1200)).await;
    let urls = [
        format!("{base}/api/events/{event_id}/snapshot.jpg?bbox=1&timestamp=1"),
        format!("{base}/api/events/{event_id}/thumbnail.jpg"),
        format!("{base}/api/{camera}/latest.jpg?bbox=1"),
    ];
    for url in urls {
        if let Ok(resp) = http.get(&url).timeout(Duration::from_secs(8)).send().await {
            if resp.status().is_success() {
                if let Ok(bytes) = resp.bytes().await {
                    if bytes.len() > 2000 && bytes.starts_with(&[0xFF, 0xD8]) {
                        if let Some(parent) = dest.parent() {
                            let _ = std::fs::create_dir_all(parent);
                        }
                        if std::fs::write(dest, &bytes).is_ok() {
                            return true;
                        }
                    }
                }
            }
        }
    }
    false
}

/// Long-running background poller on Frigate NVR `/api/events`.
pub async fn run_event_poller<F>(http: reqwest::Client, on_hit: F)
where
    F: Fn(FrigateHit) + Send + Sync + 'static,
{
    let base = base_url();
    let mut seen: HashSet<String> = HashSet::new();
    let mut initialized = false;
    let mut last_offline_log = std::time::Instant::now() - Duration::from_secs(600);

    loop {
        match http
            .get(format!("{base}/api/events?limit=25"))
            .timeout(Duration::from_secs(4))
            .send()
            .await
        {
            Ok(resp) if resp.status().is_success() => {
                if let Ok(items) = resp.json::<Vec<serde_json::Value>>().await {
                    let now_f = chrono::Utc::now().timestamp() as f64;
                    if !initialized {
                        initialized = true;
                        info!("Frigate NVR poller connected ({base}, {} recent events)", items.len());
                        for ev in &items {
                            let st = ev.get("start_time").and_then(|x| x.as_f64()).unwrap_or(0.0);
                            if now_f - st > 120.0 {
                                if let Some(id) = ev.get("id").and_then(|s| s.as_str()) {
                                    seen.insert(id.to_string());
                                }
                            }
                        }
                    }
                    for ev in items.iter().rev() {
                        let Some(id) = ev.get("id").and_then(|s| s.as_str()) else { continue };
                        if seen.contains(id) {
                            continue;
                        }
                        let camera = ev.get("camera").and_then(|s| s.as_str()).unwrap_or("");
                        let label = ev.get("label").and_then(|s| s.as_str()).unwrap_or("");
                        if camera.is_empty() || label.is_empty() {
                            seen.insert(id.to_string());
                            continue;
                        }
                        let score = ev
                            .get("top_score")
                            .and_then(|x| x.as_f64())
                            .or_else(|| {
                                ev.get("data")
                                    .and_then(|d| d.get("top_score").or_else(|| d.get("score")))
                                    .and_then(|x| x.as_f64())
                            })
                            .unwrap_or(0.75);
                        let has_snapshot = ev
                            .get("has_snapshot")
                            .and_then(|b| b.as_bool())
                            .unwrap_or(true);
                        seen.insert(id.to_string());
                        if seen.len() > 2000 {
                            seen.clear();
                            for k in items.iter().filter_map(|e| e.get("id").and_then(|s| s.as_str())) {
                                seen.insert(k.to_string());
                            }
                        }
                        if score >= 0.40 {
                            on_hit(FrigateHit {
                                event_id: id.to_string(),
                                camera: camera.to_string(),
                                label: label.to_string(),
                                score,
                                has_snapshot,
                            });
                        }
                    }
                }
            }
            Ok(resp) => {
                if last_offline_log.elapsed() > Duration::from_secs(300) {
                    warn!("Frigate NVR HTTP {}", resp.status());
                    last_offline_log = std::time::Instant::now();
                }
            }
            Err(_) => {
                if last_offline_log.elapsed() > Duration::from_secs(300) {
                    info!("Frigate NVR not reachable at {base} (optional, retrying quietly)");
                    last_offline_log = std::time::Instant::now();
                }
            }
        }
        // Enforce battery auto-sleep deadlines on Frigate cameras
        let expired: Vec<String> = {
            let now = chrono::Utc::now().timestamp();
            let map = sleep_deadlines().lock().unwrap();
            map.iter().filter(|(_, dl)| now >= **dl).map(|(k, _)| k.clone()).collect()
        };
        for cam in expired {
            info!("Frigate auto-sleep triggered for {cam} (protection batterie)");
            let _ = set_camera_enabled(&http, &cam, false, None).await;
        }
        tokio::time::sleep(Duration::from_secs(4)).await;
    }
}
