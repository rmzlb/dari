use crate::db::CameraConfigRecord;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Mutex, OnceLock};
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
    pub enabled_in_config: bool,
    pub detection_enabled: bool,
    pub camera_fps: f64,
    pub detection_fps: f64,
    pub connection_quality: String,
    pub power_mode: String,
    pub wake_duration_sec: i64,
    pub auto_sleep_in_sec: Option<i64>,
    pub last_wake_ts: Option<i64>,
    pub last_wake_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct FrigateStatusResp {
    pub online: bool,
    pub model_name: Option<String>,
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

#[derive(Debug, Deserialize)]
pub struct FrigateWakeReq {
    #[serde(default)]
    pub duration_sec: Option<i64>,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct FrigateProvisionReq {
    pub name: String,
    pub source_url: String,
    #[serde(default)]
    pub power_mode: Option<String>, // "always_on" (default for RTSP) | "battery_pir"
    #[serde(default)]
    pub entity_id: Option<String>,
}

fn sleep_deadlines() -> &'static Mutex<HashMap<String, i64>> {
    static MAP: OnceLock<Mutex<HashMap<String, i64>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

fn wake_history() -> &'static Mutex<HashMap<String, (i64, String)>> {
    static MAP: OnceLock<Mutex<HashMap<String, (i64, String)>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn set_auto_sleep_sec(frigate_name: &str, seconds: Option<i64>) {
    let mut map = sleep_deadlines().lock().unwrap();
    match seconds {
        Some(s) if s > 0 => {
            map.insert(
                frigate_name.to_string(),
                chrono::Utc::now().timestamp() + s.clamp(10, 12 * 3600),
            );
        }
        _ => {
            map.remove(frigate_name);
        }
    }
}

pub fn set_auto_sleep(frigate_name: &str, minutes: Option<i64>) {
    set_auto_sleep_sec(frigate_name, minutes.map(|m| m.saturating_mul(60)));
}

pub fn remaining_sleep_sec(frigate_name: &str) -> Option<i64> {
    let map = sleep_deadlines().lock().unwrap();
    let now = chrono::Utc::now().timestamp();
    map.get(frigate_name).map(|dl| (*dl - now).max(0))
}

fn record_wake(frigate_name: &str, reason: &str) {
    let mut map = wake_history().lock().unwrap();
    map.insert(
        frigate_name.to_string(),
        (chrono::Utc::now().timestamp(), reason.to_string()),
    );
}

fn last_wake(frigate_name: &str) -> (Option<i64>, Option<String>) {
    let map = wake_history().lock().unwrap();
    match map.get(frigate_name) {
        Some((ts, r)) => (Some(*ts), Some(r.clone())),
        None => (None, None),
    }
}

pub fn slugify_camera(name: &str) -> String {
    let mut out = String::new();
    let mut prev_us = false;
    for ch in name.trim().to_lowercase().chars() {
        let mapped = match ch {
            'à' | 'â' | 'ä' => 'a',
            'é' | 'è' | 'ê' | 'ë' => 'e',
            'î' | 'ï' => 'i',
            'ô' | 'ö' => 'o',
            'ù' | 'û' | 'ü' => 'u',
            'ç' => 'c',
            c if c.is_ascii_alphanumeric() => c,
            _ => '_',
        };
        if mapped == '_' {
            if !prev_us && !out.is_empty() {
                out.push('_');
                prev_us = true;
            }
        } else {
            out.push(mapped);
            prev_us = false;
        }
    }
    out.trim_matches('_').chars().take(36).collect()
}

/// Map a Frigate camera slug (e.g. `derriere_maison`) to `(home_id, entity_id)` using
/// explicit `CameraConfigRecord.frigate_name` overrides first, then `home_entity_assignments`.
pub fn map_camera_with_configs(
    frigate_name: &str,
    configs: &[CameraConfigRecord],
    assignments: &HashMap<String, String>,
    default_home: &str,
) -> (String, String) {
    let norm = frigate_name.to_lowercase();
    for cfg in configs {
        if !cfg.frigate_name.trim().is_empty() && cfg.frigate_name.trim().eq_ignore_ascii_case(&norm) {
            let hid = assignments
                .get(&cfg.entity_id)
                .cloned()
                .unwrap_or_else(|| cfg.home_id.clone());
            return (hid, cfg.entity_id.clone());
        }
    }
    map_camera(frigate_name, assignments, default_home)
}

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
    let exact_fr = format!("frigate.{norm}");
    if let Some(h) = assignments.get(&exact_fr) {
        return (h.clone(), exact_fr);
    }

    let tokens: Vec<&str> = norm
        .split(|c: char| !c.is_alphanumeric())
        .filter(|t| t.len() >= 3)
        .collect();

    let mut best: Option<(usize, String, String)> = None;
    for (eid, hid) in assignments {
        if !(eid.starts_with("camera.") || eid.starts_with("frigate.")) || hid == "__hidden__" {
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

/// Resolve the Frigate camera slug corresponding to a Dari `entity_id` (supports unlimited cameras).
pub async fn resolve_frigate_name_for_entity(
    http: &reqwest::Client,
    entity_id: &str,
    cfg: &CameraConfigRecord,
    configs: &[CameraConfigRecord],
    assignments: &HashMap<String, String>,
    default_home: &str,
) -> Option<String> {
    if !cfg.frigate_name.trim().is_empty() {
        return Some(cfg.frigate_name.trim().to_string());
    }
    let base = base_url();
    let resp = http
        .get(format!("{base}/api/config"))
        .timeout(Duration::from_secs(3))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let v: serde_json::Value = resp.json().await.ok()?;
    let cams = v.get("cameras")?.as_object()?;
    for fname in cams.keys() {
        let (_, mapped_eid) = map_camera_with_configs(fname, configs, assignments, default_home);
        if mapped_eid == entity_id {
            return Some(fname.clone());
        }
    }
    None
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
    configs: &[CameraConfigRecord],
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
                    model_name: None,
                    inference_ms: None,
                    cameras: Vec::new(),
                }
            }
        },
        _ => {
            return FrigateStatusResp {
                online: false,
                model_name: None,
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

    let model_name = cfg
        .pointer("/model/model_type")
        .and_then(|s| s.as_str())
        .map(|s| s.to_uppercase());

    let inference_ms = stats
        .get("detectors")
        .and_then(|d| d.as_object())
        .and_then(|m| m.values().next())
        .and_then(|v| v.get("inference_speed"))
        .and_then(|x| x.as_f64());

    let mut cameras = Vec::new();
    if let Some(cams) = stats.get("cameras").and_then(|c| c.as_object()) {
        for (fname, cval) in cams {
            let (mapped_home, entity_id) =
                map_camera_with_configs(fname, configs, assignments, default_home);
            if mapped_home != home_id {
                continue;
            }
            let cam_cfg_json = cfg.get("cameras").and_then(|m| m.get(fname));
            let cfg_enabled = cam_cfg_json
                .and_then(|c| c.get("enabled"))
                .and_then(|b| b.as_bool())
                .unwrap_or(false);
            let enabled_in_config = cam_cfg_json
                .and_then(|c| c.get("enabled_in_config"))
                .and_then(|b| b.as_bool())
                .unwrap_or(cfg_enabled);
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

            let dari_cfg = configs.iter().find(|c| c.entity_id == entity_id);
            let power_mode = dari_cfg
                .map(|c| c.power_mode.clone())
                .unwrap_or_else(|| "battery_pir".to_string());
            let wake_duration_sec = dari_cfg.map(|c| c.wake_duration_sec).unwrap_or(45);
            let is_active = cfg_enabled && (detection_enabled || camera_fps > 0.0);
            let (last_wake_ts, last_wake_reason) = last_wake(fname);

            cameras.push(FrigateCameraStatus {
                frigate_name: fname.clone(),
                entity_id,
                enabled: is_active,
                enabled_in_config,
                detection_enabled,
                camera_fps,
                detection_fps,
                connection_quality,
                power_mode,
                wake_duration_sec,
                auto_sleep_in_sec: if is_active {
                    remaining_sleep_sec(fname)
                } else {
                    None
                },
                last_wake_ts,
                last_wake_reason,
            });
        }
    }
    cameras.sort_by(|a, b| a.frigate_name.cmp(&b.frigate_name));

    FrigateStatusResp {
        online: true,
        model_name,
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
    let feats = if enabled {
        ["enabled", "detect", "recordings"]
    } else {
        ["recordings", "detect", "enabled"]
    };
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
        set_auto_sleep_sec(frigate_name, None);
    }
    Ok(())
}

/// On-demand PIR/Event wake-up (community best practice for battery cameras):
/// wakes Frigate for `duration_sec` seconds (default 45s) — or extends the timer if already awake —
/// then `run_event_poller` automatically returns the camera to deep sleep (0% battery).
pub async fn wake_camera_for_seconds(
    http: &reqwest::Client,
    frigate_name: &str,
    duration_sec: i64,
    reason: &str,
) -> Result<i64, String> {
    let dur = duration_sec.clamp(15, 300);
    let already_awake = remaining_sleep_sec(frigate_name).unwrap_or(0) > 3;
    record_wake(frigate_name, reason);
    if already_awake {
        set_auto_sleep_sec(frigate_name, Some(dur));
        info!("Frigate wake EXTENDED for {frigate_name} (+{dur}s · {reason})");
        return Ok(dur);
    }
    set_camera_enabled(http, frigate_name, true, None).await?;
    set_auto_sleep_sec(frigate_name, Some(dur));
    info!("Frigate PIR WAKE started for {frigate_name} ({dur}s · {reason})");
    Ok(dur)
}

/// Safety belt on boot / Frigate reconnect: put every `battery_pir` camera without an active wake timer
/// into deep sleep (`OFF`) so no reboot can ever leave a battery camera draining continuously.
pub async fn enforce_battery_defaults(
    http: &reqwest::Client,
    configs: &[CameraConfigRecord],
    assignments: &HashMap<String, String>,
    default_home: &str,
) {
    let base = base_url();
    let Ok(resp) = http
        .get(format!("{base}/api/config"))
        .timeout(Duration::from_secs(4))
        .send()
        .await
    else {
        return;
    };
    if !resp.status().is_success() {
        return;
    }
    let Ok(v) = resp.json::<serde_json::Value>().await else {
        return;
    };
    let Some(cams) = v.get("cameras").and_then(|c| c.as_object()) else {
        return;
    };
    for (fname, cjson) in cams {
        let is_enabled = cjson.get("enabled").and_then(|b| b.as_bool()).unwrap_or(false);
        let (_, eid) = map_camera_with_configs(fname, configs, assignments, default_home);
        let power_mode = configs
            .iter()
            .find(|c| c.entity_id == eid)
            .map(|c| c.power_mode.as_str())
            .unwrap_or("battery_pir");
        if power_mode == "battery_pir" && is_enabled && remaining_sleep_sec(fname).is_none() {
            info!("Frigate battery safety: putting {fname} ({eid}) back to sleep (mode battery_pir)");
            let _ = set_camera_enabled(http, fname, false, None).await;
        }
    }
}

/// Plug-and-play provisioning for adding a new RTSP / Reolink / Tapo / ONVIF camera into Frigate 0.18.
pub async fn provision_camera(
    http: &reqwest::Client,
    slug: &str,
    source_url: &str,
) -> Result<(), String> {
    if slug.is_empty() || !slug.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_') {
        return Err("Nom de caméra invalide (lettres minuscules, chiffres et _ uniquement).".into());
    }
    let u = source_url.trim();
    let allowed = u.starts_with("rtsp://")
        || u.starts_with("rtsps://")
        || u.starts_with("http://")
        || u.starts_with("https://")
        || u.starts_with("tapo://")
        || u.starts_with("ffmpeg:");
    if !allowed || u.contains('\n') || u.contains('\r') {
        return Err("URL de flux invalide (rtsp://, rtsps://, http://, tapo://).".into());
    }

    let base = base_url();
    let raw_resp = http
        .get(format!("{base}/api/config/raw"))
        .timeout(Duration::from_secs(5))
        .send()
        .await
        .map_err(|e| format!("Frigate inaccessible: {e}"))?;
    if !raw_resp.status().is_success() {
        return Err(format!("Lecture config Frigate HTTP {}", raw_resp.status()));
    }
    let raw = raw_resp.text().await.map_err(|e| e.to_string())?;
    if raw.contains(&format!("\n  {slug}:\n")) || raw.contains(&format!("\n    {slug}:\n")) {
        return Err(format!("La caméra « {slug} » existe déjà dans Frigate."));
    }

    let stream_block = format!("    {slug}:\n      - {u}\n");
    let cam_block = format!(
        "  {slug}:\n\
    enabled: true\n\
    ffmpeg:\n\
      path: \"7.0\"\n\
      output_args:\n\
        record: preset-record-generic\n\
      inputs:\n\
        - path: rtsp://127.0.0.1:8554/{slug}\n\
          input_args: preset-rtsp-restream\n\
          roles:\n\
            - detect\n\
            - record\n\
    detect:\n\
      enabled: true\n\
      width: 1280\n\
      height: 720\n\
      fps: 3\n\
      min_initialized: 2\n\
    motion:\n\
      threshold: 30\n\
      contour_area: 20\n\
      improve_contrast: true\n\
    objects:\n\
      track:\n\
        - person\n\
        - car\n\
        - dog\n\
        - cat\n\
        - bicycle\n\
      filters:\n\
        person:\n\
          min_score: 0.38\n\
          threshold: 0.50\n\
    snapshots:\n\
      enabled: true\n\
      bounding_box: true\n\
      timestamp: true\n\
      retain:\n\
        default: 90\n\
    record:\n\
      enabled: true\n\
      alerts:\n\
        retain:\n\
          days: 30\n\
          mode: motion\n\
      detections:\n\
        retain:\n\
          days: 90\n\
          mode: active_objects\n"
    );

    let updated = if let Some(pos) = raw.find("go2rtc:\n  streams:\n") {
        let insert_at = pos + "go2rtc:\n  streams:\n".len();
        format!("{}{}{}", &raw[..insert_at], stream_block, &raw[insert_at..])
    } else {
        return Err("Section go2rtc.streams introuvable dans config.yml Frigate.".into());
    };
    let updated = if let Some(pos) = updated.find("\ncameras:\n") {
        let insert_at = pos + "\ncameras:\n".len();
        format!("{}{}{}", &updated[..insert_at], cam_block, &updated[insert_at..])
    } else {
        return Err("Section cameras introuvable dans config.yml Frigate.".into());
    };

    let save_resp = http
        .post(format!("{base}/api/config/save?save_option=restart"))
        .header("Content-Type", "text/plain")
        .body(updated)
        .timeout(Duration::from_secs(12))
        .send()
        .await
        .map_err(|e| format!("Échec sauvegarde Frigate: {e}"))?;
    if !save_resp.status().is_success() {
        let st = save_resp.status();
        let txt = save_resp.text().await.unwrap_or_default();
        return Err(format!("Frigate config/save HTTP {st}: {}", txt.chars().take(200).collect::<String>()));
    }
    info!("Provisioned new camera '{slug}' into Frigate NVR (restarting Frigate)");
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


fn is_valid_mp4(bytes: &[u8]) -> bool {
    bytes.len() > 8_000 && bytes.windows(4).take(40).any(|w| w == b"ftyp")
}

/// Download a playable MP4 clip for an existing Frigate event ID (used for native YOLOX detections).
pub async fn save_event_clip(
    http: &reqwest::Client,
    event_id: &str,
    camera: &str,
    start_ts: i64,
    dest: &Path,
) -> bool {
    let base = base_url();
    // Wait for Frigate to flush at least one 10s MP4 segment
    tokio::time::sleep(Duration::from_secs(16)).await;
    for attempt in 0..3 {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_secs(6)).await;
        }
        let end_ts = chrono::Utc::now().timestamp();
        let urls = [
            format!("{base}/api/events/{event_id}/clip.mp4"),
            format!("{base}/api/{camera}/start/{}/end/{end_ts}/clip.mp4", start_ts - 5),
            format!("{base}/api/{camera}/start/{}/end/{end_ts}/preview.mp4", start_ts - 5),
        ];
        for url in urls {
            if let Ok(resp) = http.get(&url).timeout(Duration::from_secs(20)).send().await {
                if resp.status().is_success() {
                    if let Ok(bytes) = resp.bytes().await {
                        if is_valid_mp4(&bytes) {
                            if let Some(parent) = dest.parent() {
                                let _ = std::fs::create_dir_all(parent);
                            }
                            if std::fs::write(dest, &bytes).is_ok() {
                                crate::clip::normalize_h264(dest).await;
                                return true;
                            }
                        }
                    }
                }
            }
        }
    }
    false
}

/// During an on-demand PIR wake (e.g. Google Nest WebRTC battery camera where Google's cloud API rejects
/// CameraEventImage.GenerateImage), capture BOTH:
///   1) a fresh HD JPEG snapshot right when Frigate receives its first new live frame (~7-10s),
///   2) a full playable MP4 video clip retained via Frigate's manual event API (score=0.0 so no duplicate notif!).
/// Uses the exact same active wake stream -> 0% extra battery drain!
pub async fn capture_wake_media<FImg, FVid>(
    http: reqwest::Client,
    camera: String,
    label: String,
    wake_duration_sec: i64,
    need_image: bool,
    jpg_dest: std::path::PathBuf,
    mp4_dest: std::path::PathBuf,
    on_image: FImg,
    on_video: FVid,
) where
    FImg: FnOnce() + Send + 'static,
    FVid: FnOnce() + Send + 'static,
{
    let base = base_url();
    let start_ts = chrono::Utc::now().timestamp();
    let prev_jpg: Vec<u8> = match http
        .get(format!("{base}/api/{camera}/latest.jpg"))
        .timeout(Duration::from_secs(3))
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => r.bytes().await.map(|b| b.to_vec()).unwrap_or_default(),
        _ => Vec::new(),
    };

    // Step 1: wait for raw `latest.jpg` bytes to differ from `prev_jpg`.
    // Note: do NOT gate on `/api/stats` `camera_fps > 0.2` — Frigate 0.18 reports rolling fps lazily (often 0.0
    // for 20+s on WebRTC battery cameras like Google Nest even while fresh 150 KB live frames are already arriving!).
    // Comparing raw-to-raw bytes without `?timestamp=1` guarantees 100% that a genuine new live frame arrived.
    let mut got_live = false;
    let mut on_img_opt = Some(on_image);
    for _ in 0..38 {
        tokio::time::sleep(Duration::from_millis(800)).await;
        if let Ok(resp) = http
            .get(format!("{base}/api/{camera}/latest.jpg"))
            .timeout(Duration::from_secs(5))
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(raw_bytes) = resp.bytes().await {
                    if raw_bytes.len() > 4000
                        && raw_bytes.starts_with(&[0xFF, 0xD8])
                        && (prev_jpg.is_empty() || raw_bytes.as_ref() != prev_jpg.as_slice())
                    {
                        got_live = true;
                        if need_image {
                            // Give WebRTC 1.5s to ramp from the initial low-res keyframe to crisp HD.
                            tokio::time::sleep(Duration::from_millis(1500)).await;
                            let final_bytes = match http
                                .get(format!("{base}/api/{camera}/latest.jpg"))
                                .timeout(Duration::from_secs(5))
                                .send()
                                .await
                            {
                                Ok(r2) if r2.status().is_success() => r2
                                    .bytes()
                                    .await
                                    .ok()
                                    .filter(|b| b.len() > 4000 && b.starts_with(&[0xFF, 0xD8]))
                                    .unwrap_or(raw_bytes),
                                _ => raw_bytes,
                            };
                            if let Some(parent) = jpg_dest.parent() {
                                let _ = std::fs::create_dir_all(parent);
                            }
                            if std::fs::write(&jpg_dest, &final_bytes).is_ok() {
                                if let Some(cb) = on_img_opt.take() {
                                    cb();
                                }
                            }
                        }
                        break;
                    }
                }
            }
        }
    }
    if !got_live {
        warn!("Frigate wake media: no fresh frame arrived for {camera} within 30s");
        return;
    }

    // Step 2: create a manual Frigate retention event (score=0.0 -> ignored by Dari's AI poller so zero dup notif,
    // while forcing Frigate to flush & retain all 1080p MP4 segments for the whole wake window!)
    let mut manual_event_id: Option<String> = None;
    let create_body = serde_json::json!({
        "sub_label": "Réveil PIR",
        "score": 0.0,
        "duration": wake_duration_sec.clamp(20, 180),
        "include_recording": true,
        "pre_capture": 10
    });
    if let Ok(resp) = http
        .post(format!("{base}/api/events/{camera}/{label}/create"))
        .json(&create_body)
        .timeout(Duration::from_secs(5))
        .send()
        .await
    {
        if resp.status().is_success() {
            if let Ok(v) = resp.json::<serde_json::Value>().await {
                manual_event_id = v
                    .get("event_id")
                    .or_else(|| v.get("id"))
                    .and_then(|s| s.as_str())
                    .map(String::from);
            }
        }
    }

    // Step 3: wait until the wake window has recorded clean segments (works even after camera goes back to sleep!)
    let elapsed = chrono::Utc::now().timestamp() - start_ts;
    let target_wait = (wake_duration_sec - 2).clamp(18, 55) - elapsed;
    if target_wait > 0 {
        tokio::time::sleep(Duration::from_secs(target_wait as u64)).await;
    }
    if let Some(ref feid) = manual_event_id {
        let _ = http
            .put(format!("{base}/api/events/{feid}/end"))
            .timeout(Duration::from_secs(4))
            .send()
            .await;
    }

    // Retry fetching MP4 clip while Frigate flushes final 10s segment from /tmp/cache (0 camera wake!)
    for attempt in 0..4 {
        tokio::time::sleep(Duration::from_secs(if attempt == 0 { 4 } else { 5 })).await;
        let end_ts = chrono::Utc::now().timestamp() + 2;
        let mut urls = Vec::new();
        if let Some(ref feid) = manual_event_id {
            urls.push(format!("{base}/api/events/{feid}/clip.mp4"));
        }
        urls.push(format!("{base}/api/{camera}/start/{}/end/{end_ts}/clip.mp4", start_ts - 2));
        urls.push(format!("{base}/api/{camera}/start/{}/end/{end_ts}/preview.mp4", start_ts - 2));
        for url in urls {
            if let Ok(resp) = http.get(&url).timeout(Duration::from_secs(25)).send().await {
                if resp.status().is_success() {
                    if let Ok(bytes) = resp.bytes().await {
                        if is_valid_mp4(&bytes) {
                            if let Some(parent) = mp4_dest.parent() {
                                let _ = std::fs::create_dir_all(parent);
                            }
                            let tmp_raw = mp4_dest.with_extension("raw.mp4");
                            let tmp_fast = mp4_dest.with_extension("fast.mp4");
                            let saved = if std::fs::write(&tmp_raw, &bytes).is_ok() {
                                let remux_ok = tokio::process::Command::new("/usr/bin/ffmpeg")
                                    .args(["-y", "-hide_banner", "-loglevel", "error", "-i"])
                                    .arg(&tmp_raw)
                                    .args(["-c", "copy", "-movflags", "+faststart"])
                                    .arg(&tmp_fast)
                                    .status()
                                    .await
                                    .map(|st| st.success())
                                    .unwrap_or(false);
                                if remux_ok && std::fs::metadata(&tmp_fast).map(|m| m.len() >= 4096).unwrap_or(false) {
                                    let _ = std::fs::remove_file(&tmp_raw);
                                    std::fs::rename(&tmp_fast, &mp4_dest).is_ok()
                                } else {
                                    let _ = std::fs::remove_file(&tmp_fast);
                                    std::fs::rename(&tmp_raw, &mp4_dest).is_ok()
                                }
                            } else {
                                std::fs::write(&mp4_dest, &bytes).is_ok()
                            };
                            if saved {
                                crate::clip::normalize_h264(&mp4_dest).await;
                                let kb = std::fs::metadata(&mp4_dest).map(|m| m.len() / 1024).unwrap_or(bytes.len() as u64 / 1024);
                                info!("Archived Frigate wake +faststart MP4 clip for {camera} ({kb} KB)");
                                on_video();
                                return;
                            }
                        }
                    }
                }
            }
        }
    }
    warn!("Frigate wake media: MP4 clip unavailable for {camera}");
}

/// Long-running background poller on Frigate NVR `/api/events` + auto-sleep enforcement.
pub async fn run_event_poller<F, R>(http: reqwest::Client, on_reconnect: R, on_hit: F)
where
    F: Fn(FrigateHit) + Send + Sync + 'static,
    R: Fn() -> (Vec<CameraConfigRecord>, HashMap<String, String>, String) + Send + Sync + 'static,
{
    let base = base_url();
    let mut seen: HashSet<String> = HashSet::new();
    let mut initialized = false;
    let mut was_offline = true;
    let mut last_offline_log = std::time::Instant::now() - Duration::from_secs(600);

    loop {
        match http
            .get(format!("{base}/api/events?limit=25"))
            .timeout(Duration::from_secs(4))
            .send()
            .await
        {
            Ok(resp) if resp.status().is_success() => {
                if was_offline {
                    was_offline = false;
                    let (cfgs, assigns, def_home) = on_reconnect();
                    enforce_battery_defaults(&http, &cfgs, &assigns, &def_home).await;
                }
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
                was_offline = true;
                if last_offline_log.elapsed() > Duration::from_secs(300) {
                    warn!("Frigate NVR HTTP {}", resp.status());
                    last_offline_log = std::time::Instant::now();
                }
            }
            Err(_) => {
                was_offline = true;
                if last_offline_log.elapsed() > Duration::from_secs(300) {
                    info!("Frigate NVR not reachable at {base} (optional, retrying quietly)");
                    last_offline_log = std::time::Instant::now();
                }
            }
        }

        // Enforce exact battery auto-sleep deadlines on Frigate cameras
        let expired: Vec<String> = {
            let now = chrono::Utc::now().timestamp();
            let map = sleep_deadlines().lock().unwrap();
            map.iter()
                .filter(|(_, dl)| now >= **dl)
                .map(|(k, _)| k.clone())
                .collect()
        };
        for cam in expired {
            info!("Frigate auto-sleep triggered for {cam} (protection batterie -> OFF)");
            let _ = set_camera_enabled(&http, &cam, false, None).await;
        }
        tokio::time::sleep(Duration::from_secs(3)).await;
    }
}


#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct YoloxDetection {
    pub label: String,
    pub label_fr: String,
    #[serde(default)]
    pub group: Option<String>,
    pub score: f64,
    pub bbox: [i32; 4],
    #[serde(default)]
    pub norm: Option<[f64; 4]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub motion_pct: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub roi: Option<bool>,
}

/// Frigate-style per-class confidence threshold relative to the user's base slider.
/// Noisy classes (bicycles, birds, parked vehicles) require higher confidence to eliminate
/// false positives on static vines, wrought-iron gates, or shadows.
pub fn class_threshold_for(label: &str, base: f64) -> f64 {
    let b = base.clamp(0.30, 0.90);
    match label {
        "person" => b,
        "dog" | "cat" => b.max(0.54),
        "car" | "truck" | "bus" => b.max(0.60),
        "bicycle" | "motorcycle" => b.max(0.66),
        "bird" => b.max(0.72),
        _ => b.max(0.55),
    }
}

fn zone_contains_point(z: &crate::db::CameraZone, px: f64, py: f64, margin: f64) -> bool {
    let zx1 = (z.x - margin).max(0.0);
    let zy1 = (z.y - margin).max(0.0);
    let zx2 = (z.x + z.w + margin).min(1.0);
    let zy2 = (z.y + z.h + margin).min(1.0);
    px >= zx1 && px <= zx2 && py >= zy1 && py <= zy2
}

/// Filter YOLOX detections against per-camera class toggles, Frigate-style `exclude` object masks
/// (bottom-center anchor), and active `include` alert zones.
pub fn filter_detections_for_config(
    dets: &[YoloxDetection],
    cfg: &crate::db::CameraConfigRecord,
) -> Vec<YoloxDetection> {
    let exclude_zones: Vec<&crate::db::CameraZone> = cfg
        .zones
        .iter()
        .filter(|z| z.active && z.mode == "exclude")
        .collect();
    let include_zones: Vec<&crate::db::CameraZone> = cfg
        .zones
        .iter()
        .filter(|z| z.active && z.mode != "exclude")
        .collect();

    dets.iter()
        .filter(|d| {
            let grp = d.group.as_deref().unwrap_or(match d.label.as_str() {
                "person" => "person",
                "dog" | "cat" | "bird" => "animal",
                "car" | "truck" | "bus" | "motorcycle" | "bicycle" => "vehicle",
                _ => "other",
            });
            let class_ok = match grp {
                "person" => cfg.notify_person,
                "animal" => cfg.notify_animal,
                "vehicle" => cfg.notify_vehicle,
                _ => cfg.notify_motion,
            };
            if !class_ok {
                return false;
            }
            if let Some([x1, y1, x2, y2]) = d.norm {
                let cx = (x1 + x2) * 0.5;
                let cy = (y1 + y2) * 0.5;
                // Frigate bottom-center anchor `(cx, y2)` + 85% foot point
                let fy = y1 + (y2 - y1) * 0.85;
                if exclude_zones.iter().any(|z| {
                    zone_contains_point(z, cx, y2, 0.01)
                        || zone_contains_point(z, cx, cy, 0.0)
                }) {
                    return false;
                }
                if include_zones.is_empty() {
                    return true;
                }
                include_zones.iter().any(|z| {
                    zone_contains_point(z, cx, y2, 0.03)
                        || zone_contains_point(z, cx, fy, 0.03)
                        || zone_contains_point(z, cx, cy, 0.03)
                })
            } else {
                true
            }
        })
        .cloned()
        .collect()
}

pub fn bbox_iou(a: [f64; 4], b: [f64; 4]) -> f64 {
    let ix1 = a[0].max(b[0]);
    let iy1 = a[1].max(b[1]);
    let ix2 = a[2].min(b[2]);
    let iy2 = a[3].min(b[3]);
    let iw = (ix2 - ix1).max(0.0);
    let ih = (iy2 - iy1).max(0.0);
    let inter = iw * ih;
    if inter <= 0.0 {
        return 0.0;
    }
    let area_a = ((a[2] - a[0]).max(0.0)) * ((a[3] - a[1]).max(0.0));
    let area_b = ((b[2] - b[0]).max(0.0)) * ((b[3] - b[1]).max(0.0));
    let uni = area_a + area_b - inter;
    if uni <= 1e-9 { 0.0 } else { inter / uni }
}

fn center_dist(a: [f64; 4], b: [f64; 4]) -> f64 {
    let dx = (a[0] + a[2] - b[0] - b[2]) * 0.5;
    let dy = (a[1] + a[3] - b[1] - b[3]) * 0.5;
    (dx * dx + dy * dy).sqrt()
}

fn median_score(scores: &[f64]) -> f64 {
    if scores.is_empty() {
        return 0.0;
    }
    let mut v = scores.to_vec();
    v.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let mid = v.len() / 2;
    if v.len() % 2 == 1 { v[mid] } else { (v[mid - 1] + v[mid]) * 0.5 }
}

#[derive(Debug, Clone)]
struct TrackedObj {
    label: String,
    norm: [f64; 4],
    scores: Vec<f64>,
    last_seen: std::time::Instant,
    alerted_at: Option<std::time::Instant>,
}

/// Pure-Rust per-camera stationary-object suppressor & Frigate-style median-score confirmer.
/// Eliminates repeated false alerts on parked cars, bicycles, trellises, vines, or furniture.
#[derive(Debug, Default)]
pub struct StationaryTracker {
    cams: std::collections::HashMap<String, Vec<TrackedObj>>,
}

impl StationaryTracker {
    pub fn prune(&mut self, cam_id: &str, now: std::time::Instant) {
        if let Some(list) = self.cams.get_mut(cam_id) {
            list.retain(|t| now.duration_since(t.last_seen) <= Duration::from_secs(45));
        }
    }

    pub fn active_count(&self, cam_id: &str) -> usize {
        self.cams.get(cam_id).map(|v| v.len()).unwrap_or(0)
    }

    pub fn evaluate(
        &mut self,
        cam_id: &str,
        now: std::time::Instant,
        dets: &[YoloxDetection],
        base_conf: f64,
    ) -> Vec<YoloxDetection> {
        let list = self.cams.entry(cam_id.to_string()).or_default();
        list.retain(|t| now.duration_since(t.last_seen) <= Duration::from_secs(45));

        let mut confirmed: Vec<YoloxDetection> = Vec::new();
        for d in dets {
            let cls_thr = class_threshold_for(&d.label, base_conf);
            // Allow narrow min_score margin (-4 pts) into rolling buffer; require median >= cls_thr
            if d.score < (cls_thr - 0.04).max(0.30) {
                continue;
            }
            let norm = d.norm.unwrap_or([0.0, 0.0, 1.0, 1.0]);
            let mpct = d.motion_pct.unwrap_or(0.0);

            // Match strongest same-label track by IoU or short displacement
            let match_idx = list
                .iter()
                .enumerate()
                .filter(|(_, t)| t.label == d.label)
                .filter_map(|(i, t)| {
                    let iou = bbox_iou(t.norm, norm);
                    let cd = center_dist(t.norm, norm);
                    if iou >= 0.35 || cd <= 0.14 {
                        Some((i, iou - cd * 0.25))
                    } else {
                        None
                    }
                })
                .max_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal))
                .map(|(i, _)| i);

            if let Some(i) = match_idx {
                let t = &mut list[i];
                let iou = bbox_iou(t.norm, norm);
                let cd = center_dist(t.norm, norm);
                let is_moving = mpct >= 5.0 || (mpct >= 2.2 && (iou < 0.72 || cd >= 0.045));
                t.last_seen = now;
                t.norm = norm;

                // Already alerted & stayed put -> stay silent until object leaves > 45s
                if t.alerted_at.is_some() && iou >= 0.58 && mpct < 14.0 {
                    continue;
                }
                if !is_moving {
                    if mpct < 1.5 && t.alerted_at.is_none() {
                        t.scores.clear();
                    }
                    continue;
                }
                t.scores.push(d.score);
                if t.scores.len() > 5 {
                    t.scores.remove(0);
                }
                let fast_person = (d.label == "person" && d.score >= cls_thr.max(0.62) && mpct >= 6.0)
                    || ((d.label == "dog" || d.label == "cat") && d.score >= cls_thr.max(0.62) && mpct >= 7.5);
                let med_ok = t.scores.len() >= 2 && median_score(&t.scores) >= cls_thr;
                if t.alerted_at.is_none() && (fast_person || med_ok) {
                    t.alerted_at = Some(now);
                    confirmed.push(d.clone());
                }
            } else {
                let is_moving = mpct >= 4.5;
                let fast_person = (d.label == "person" && d.score >= cls_thr.max(0.62) && mpct >= 6.0)
                    || ((d.label == "dog" || d.label == "cat") && d.score >= cls_thr.max(0.62) && mpct >= 7.5);
                list.push(TrackedObj {
                    label: d.label.clone(),
                    norm,
                    scores: if is_moving { vec![d.score] } else { Vec::new() },
                    last_seen: now,
                    alerted_at: if fast_person { Some(now) } else { None },
                });
                if fast_person {
                    confirmed.push(d.clone());
                }
            }
        }
        confirmed
    }
}

/// Build compact JSON metadata saved in SQLite `notifications.meta_json` for instant
/// replay/lightbox green bounding-box overlays and trigger timestamp seeking.
pub fn build_notif_meta(
    dets: &[YoloxDetection],
    frame_motion_pct: Option<f64>,
    trigger_offset_sec: Option<f64>,
    clip_duration_sec: Option<f64>,
) -> String {
    let mut obj = serde_json::Map::new();
    let slim: Vec<serde_json::Value> = dets
        .iter()
        .take(8)
        .map(|d| {
            let mut m = serde_json::json!({
                "label": d.label,
                "label_fr": d.label_fr,
                "score": (d.score * 1000.0).round() / 1000.0,
            });
            if let Some(n) = d.norm {
                m["norm"] = serde_json::json!(n);
            }
            if let Some(mp) = d.motion_pct {
                m["motion_pct"] = serde_json::json!(mp);
            }
            m
        })
        .collect();
    obj.insert("detections".to_string(), serde_json::Value::Array(slim));
    if let Some(fm) = frame_motion_pct {
        obj.insert("frame_motion_pct".to_string(), serde_json::json!(fm));
    }
    if let Some(off) = trigger_offset_sec {
        obj.insert("trigger_offset_sec".to_string(), serde_json::json!(off));
    }
    if let Some(dur) = clip_duration_sec {
        obj.insert("clip_duration_sec".to_string(), serde_json::json!(dur));
    }
    serde_json::Value::Object(obj).to_string()
}

fn escape_json_ascii(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        let code = ch as u32;
        if (0x20..=0x7E).contains(&code) {
            out.push(ch);
        } else if code <= 0xFFFF {
            out.push_str(&format!("\\u{code:04x}"));
        }
    }
    out
}

#[derive(Debug, Clone)]
pub struct YoloxResult {
    pub detections: Vec<YoloxDetection>,
    pub annotated_jpg: Option<Vec<u8>>,
    pub ms: u64,
    pub frame_motion_pct: Option<f64>,
    pub skipped_static: bool,
    pub warmup: bool,
    pub roi_used: bool,
}

fn yolox_base_url() -> String {
    std::env::var("MAISON_YOLOX_URL")
        .ok()
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "http://127.0.0.1:5055".to_string())
}

/// Run local YOLOX-s 640x640 ONNX object detection on a raw JPEG snapshot (Blink & snapshot cameras).
/// Returns `None` silently if the optional `maison-yolox` sidecar is not reachable.
pub async fn classify_snapshot_yolox(
    http: &reqwest::Client,
    jpg: &[u8],
    min_score: f64,
) -> Option<YoloxResult> {
    classify_snapshot_yolox_ext(http, jpg, min_score, true).await
}

pub async fn classify_snapshot_yolox_groups(
    http: &reqwest::Client,
    jpg: &[u8],
    min_score: f64,
    groups: Option<&str>,
) -> Option<YoloxResult> {
    classify_snapshot_yolox_full(http, jpg, min_score, None, false, true, groups).await
}

pub async fn classify_snapshot_yolox_ext(
    http: &reqwest::Client,
    jpg: &[u8],
    min_score: f64,
    annotate: bool,
) -> Option<YoloxResult> {
    classify_snapshot_yolox_full(http, jpg, min_score, None, false, annotate, None).await
}

/// Run two-stage motion-gated YOLOX-s detection (`~1.5 ms` skip on static scenes!).
pub async fn classify_snapshot_yolox_motion(
    http: &reqwest::Client,
    jpg: &[u8],
    min_score: f64,
    cam_id: Option<&str>,
    motion_gate: bool,
    annotate: bool,
) -> Option<YoloxResult> {
    classify_snapshot_yolox_full(http, jpg, min_score, cam_id, motion_gate, annotate, None).await
}

async fn classify_snapshot_yolox_full(
    http: &reqwest::Client,
    jpg: &[u8],
    min_score: f64,
    cam_id: Option<&str>,
    motion_gate: bool,
    annotate: bool,
    groups: Option<&str>,
) -> Option<YoloxResult> {
    if jpg.len() < 4096 || !jpg.starts_with(&[0xFF, 0xD8]) {
        return None;
    }
    let mut url = if annotate {
        format!("{}/detect?format=jpg&min={:.2}", yolox_base_url(), min_score.clamp(0.2, 0.95))
    } else {
        format!("{}/detect?annotate=0&min={:.2}", yolox_base_url(), min_score.clamp(0.2, 0.95))
    };
    if let Some(gs) = groups {
        if !gs.is_empty() {
            url.push_str(&format!("&groups={gs}"));
        }
    }
    if let Some(cid) = cam_id {
        let safe: String = cid
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '.' || *c == '-')
            .take(96)
            .collect();
        if !safe.is_empty() {
            url.push_str(&format!("&cam={safe}"));
        }
    }
    if motion_gate {
        url.push_str("&motion=1");
    }
    let resp = http
        .post(&url)
        .header(reqwest::header::CONTENT_TYPE, "image/jpeg")
        .body(jpg.to_vec())
        .timeout(Duration::from_secs(6))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let ctype = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_lowercase();
    if ctype.starts_with("image/jpeg") {
        let meta_str = resp
            .headers()
            .get("x-yolox-meta")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("{}")
            .to_string();
        let jpg_bytes = resp.bytes().await.ok()?.to_vec();
        let mv: serde_json::Value = serde_json::from_str(&meta_str).unwrap_or_default();
        let detections: Vec<YoloxDetection> = mv
            .get("detections")
            .and_then(|d| serde_json::from_value(d.clone()).ok())
            .unwrap_or_default();
        return Some(YoloxResult {
            detections,
            annotated_jpg: if jpg_bytes.starts_with(&[0xFF, 0xD8]) { Some(jpg_bytes) } else { None },
            ms: mv.get("ms").and_then(|x| x.as_u64()).unwrap_or(0),
            frame_motion_pct: mv.get("frame_motion_pct").and_then(|x| x.as_f64()),
            skipped_static: mv.get("skipped_static").and_then(|x| x.as_bool()).unwrap_or(false),
            warmup: mv.get("warmup").and_then(|x| x.as_bool()).unwrap_or(false),
            roi_used: mv.get("roi_used").and_then(|x| x.as_bool()).unwrap_or(false),
        });
    }
    let mv: serde_json::Value = resp.json().await.ok()?;
    let detections: Vec<YoloxDetection> = mv
        .get("detections")
        .and_then(|d| serde_json::from_value(d.clone()).ok())
        .unwrap_or_default();
    Some(YoloxResult {
        detections,
        annotated_jpg: None,
        ms: mv.get("ms").and_then(|x| x.as_u64()).unwrap_or(0),
        frame_motion_pct: mv.get("frame_motion_pct").and_then(|x| x.as_f64()),
        skipped_static: mv.get("skipped_static").and_then(|x| x.as_bool()).unwrap_or(false),
        warmup: mv.get("warmup").and_then(|x| x.as_bool()).unwrap_or(false),
        roi_used: mv.get("roi_used").and_then(|x| x.as_bool()).unwrap_or(false),
    })
}

/// Draw emerald-green `#22c55e` optical reticle boxes strictly on confirmed triggering detections (`~8 ms`).
pub async fn annotate_snapshot_yolox(
    http: &reqwest::Client,
    jpg: &[u8],
    dets: &[YoloxDetection],
) -> Option<Vec<u8>> {
    if dets.is_empty() || jpg.len() < 4096 || !jpg.starts_with(&[0xFF, 0xD8]) {
        return None;
    }
    let payload: Vec<serde_json::Value> = dets
        .iter()
        .take(10)
        .map(|d| serde_json::json!({
            "bbox": d.bbox,
            "label_fr": d.label_fr,
            "score": d.score,
        }))
        .collect();
    let hdr = escape_json_ascii(&serde_json::Value::Array(payload).to_string());
    let resp = http
        .post(format!("{}/annotate", yolox_base_url()))
        .header(reqwest::header::CONTENT_TYPE, "image/jpeg")
        .header("X-Boxes", hdr)
        .body(jpg.to_vec())
        .timeout(Duration::from_secs(4))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let out = resp.bytes().await.ok()?.to_vec();
    if out.len() >= 4096 && out.starts_with(&[0xFF, 0xD8]) { Some(out) } else { None }
}

/// Format top YOLOX detection into concise French notification `(title, severity)`.
pub fn format_yolox_hit_fr(det: &YoloxDetection) -> (String, &'static str) {
    match det.label.as_str() {
        "person" => ("Personne détectée".to_string(), "alert"),
        "dog" => ("Animal détecté · Chien".to_string(), "alert"),
        "cat" => ("Animal détecté · Chat".to_string(), "alert"),
        "bird" => ("Animal détecté · Oiseau".to_string(), "info"),
        "car" | "truck" | "bus" | "motorcycle" => (format!("Véhicule détecté · {}", det.label_fr), "warn"),
        "bicycle" => ("Vélo détecté".to_string(), "info"),
        _ => (format!("{} détecté", det.label_fr), "info"),
    }
}

/// Sample frames across an archived MP4 via local `maison-yolox` `/track-video` and return
/// the timed tracking array (`[{"t": 0.4, "boxes": [...]}]`) for live 60fps overlay playback.
pub async fn track_clip_yolox(
    http: &reqwest::Client,
    mp4_path: &std::path::Path,
    min_score: f64,
) -> Option<serde_json::Value> {
    track_clip_yolox_groups(http, mp4_path, min_score, None).await
}

pub async fn track_clip_yolox_groups(
    http: &reqwest::Client,
    mp4_path: &std::path::Path,
    min_score: f64,
    groups: Option<&str>,
) -> Option<serde_json::Value> {
    let bytes = tokio::fs::read(mp4_path).await.ok()?;
    if bytes.len() < 8192 || bytes.len() > 26_000_000 {
        return None;
    }
    let mut url = format!(
        "{}/track-video?min={:.2}&max_frames=22",
        yolox_base_url(),
        min_score.clamp(0.25, 0.9)
    );
    if let Some(gs) = groups {
        if !gs.is_empty() {
            url.push_str(&format!("&groups={gs}"));
        }
    }
    let resp = http
        .post(&url)
        .header(reqwest::header::CONTENT_TYPE, "video/mp4")
        .body(bytes)
        .timeout(Duration::from_secs(28))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let v: serde_json::Value = resp.json().await.ok()?;
    let tracks = v.get("tracks")?;
    let has_any = tracks
        .as_array()
        .map(|arr| {
            arr.iter()
                .any(|f| f.get("boxes").and_then(|b| b.as_array()).map(|a| !a.is_empty()).unwrap_or(false))
        })
        .unwrap_or(false);
    if has_any { Some(tracks.clone()) } else { None }
}
