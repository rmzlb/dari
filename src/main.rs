mod access;
mod anomaly;
mod api_insights;
mod climate;
mod clip;
mod config;
mod db;
mod enphase;
mod enphase_csv;
mod energy;
mod cameras;
mod frigate;
mod freebox;
mod geo;
mod geg;
mod ha;
mod habits;
mod homes;
mod linky;
mod loads;
mod push;
mod tariffs;
mod weather;

use anomaly::{AnomalyEngine, HabitStatus};
use axum::{
    extract::{DefaultBodyLimit, Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{sse::{Event, KeepAlive, Sse}, IntoResponse, Response},
    routing::{delete, get, post},
    Json, Router,
};
use chrono::{Timelike, Utc};
use chrono_tz::Europe::Paris;
use config::{AppSettings, SecretConfig};
use db::{AnomalyRecord, Db, HeatmapResponse, HistoryResponse, LanEvent, NetworkHistoryPoint, SampleInput};
use enphase::{EnphaseClient, EnphaseData};
use freebox::{FreeboxClient, FreeboxData};
use futures_util::stream::{self, Stream};
use serde::{Deserialize, Serialize};
use std::{
    convert::Infallible,
    net::SocketAddr,
    path::PathBuf,
    sync::Arc,
    time::Duration,
};
use tokio::sync::{broadcast, RwLock};
use tokio_stream::{wrappers::BroadcastStream, StreamExt};
use tower_http::{
    compression::CompressionLayer,
    services::{ServeDir, ServeFile},
};
use tracing::{error, info, warn};

#[derive(Debug, Clone, Serialize)]
pub struct TelemetrySnapshot {
    pub ts: i64,
    pub paris_time: String,
    pub tariff_slot: String,
    pub tariff_eur_kwh: f64,
    pub hourly_cost_eur: f64,
    pub enphase: EnphaseData,
    pub freebox: FreeboxData,
    pub habit: HabitStatus,
    pub active_anomalies: Vec<AnomalyRecord>,
    pub recent_anomalies: Vec<AnomalyRecord>,
    pub lan_events: Vec<LanEvent>,
    pub talon_kw: Option<f64>,
    pub settings: AppSettings,
    pub sources: SourcesStatus,
    pub weather: Option<weather::WeatherData>,
    pub cre_tariffs: Option<tariffs::CreTariffCatalog>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SourcesStatus {
    pub enphase_configured: bool,
    pub enphase_ip: String,
    pub freebox_paired: bool,
    pub freebox_host: String,
    pub go2rtc_online: bool,
    pub cameras_count: usize,
    pub linky_last_import: Option<linky::LinkyImportSummary>,
    pub enphase_csv_last_import: Option<enphase_csv::EnphaseCsvSummary>,
}

#[derive(Debug, Clone, Default, Serialize)]
struct CamAiTelemetry {
    warm: bool,
    streaming: bool,
    preroll_sec: f64,
    uptime_sec: f64,
    last_scan_ts: i64,
    last_scan_ms: u64,
    last_motion_pct: f64,
    skipped_static: u64,
    yolox_runs: u64,
    roi_runs: u64,
    confirmed_alerts: u64,
    active_tracks: usize,
    state: String, // "watching" | "motion" | "warmup" | "paused" | "idle"
}

struct AppState {
    db: Db,
    config_path: PathBuf,
    secrets: RwLock<SecretConfig>,
    settings: RwLock<AppSettings>,
    latest: RwLock<TelemetrySnapshot>,
    tx: broadcast::Sender<String>,
    ev_tx: broadcast::Sender<(String, String)>,
    http: reqwest::Client,
    stream_http: reqwest::Client,
    cre_tariffs: RwLock<tariffs::CreTariffCatalog>,
    ha_catalog_cache: RwLock<Option<Vec<ha::CatalogItem>>>,
    ha_import_staging: RwLock<std::collections::HashMap<String, (i64, Vec<serde_json::Value>)>>,
    ai_stats: RwLock<std::collections::HashMap<String, CamAiTelemetry>>,
    /// Home Assistant's wired flag per Blink camera, refreshed by the warm sync so saves never wait on it.
    blink_wired: RwLock<std::collections::HashMap<String, bool>>,
    /// Per-(home_id, camera_entity_id) last APNs push timestamp for Scenario B 3-min anti-burst cooldown.
    last_push_by_cam: RwLock<std::collections::HashMap<(String, String), i64>>,
    push_client: push::PushClient,
}

#[derive(Deserialize)]
struct HistoryQuery {
    range: Option<String>,
}

#[derive(Deserialize)]
struct AnomaliesQuery {
    all: Option<bool>,
}

#[derive(Deserialize)]
struct DeviceUpdateReq {
    custom_name: Option<String>,
    trusted: Option<bool>,
}

#[derive(Deserialize)]
struct EnphaseTokenReq {
    token: String,
    envoy_ip: Option<String>,
}

#[derive(Serialize)]
struct OverviewPayload {
    #[serde(flatten)]
    snapshot: TelemetrySnapshot,
    user_email: Option<String>,
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "maison_telemetry=info,tower_http=warn".into()),
        )
        .init();

    let ddir = config::data_dir();
    let config_path = ddir.join("config.json");
    let db_path = ddir.join("telemetry.db");

    let mut secrets = SecretConfig::load(&config_path);
    if push::ensure_media_secret(&mut secrets) {
        let _ = secrets.save(&config_path);
    }
    let db = Db::open(&db_path).expect("failed to open sqlite telemetry.db");
    db.seed_default_home(&secrets.envoy_ip, &secrets.freebox_host, &secrets.owner_email);
    let settings = db.load_settings();
    let cached_cre: tariffs::CreTariffCatalog = db.get_kv("cre_trv_cache").and_then(|v| serde_json::from_str(&v).ok()).unwrap_or_else(tariffs::default_catalog);

    let now = Utc::now();
    let paris = now.with_timezone(&Paris);
    let (price, slot) = settings.current_price_for_hour(paris.hour() as u8);

    let initial = TelemetrySnapshot {
        ts: now.timestamp(),
        paris_time: paris.format("%H:%M:%S").to_string(),
        tariff_slot: slot.to_string(),
        tariff_eur_kwh: price,
        hourly_cost_eur: 0.0,
        enphase: EnphaseData::default(),
        freebox: FreeboxData::default(),
        habit: HabitStatus {
            ready: false,
            hours_collected: 0,
            required_hours: settings.min_baseline_hours,
            current_hour: paris.hour() as u8,
            usual_w: None,
            upper_bound_w: None,
            smoothed_w: None,
            delta_w: None,
            state: "calibrating".into(),
            summary: "Démarrage de la collecte…".into(),
        },
        active_anomalies: db.list_anomalies(false, 20),
        recent_anomalies: db.list_anomalies(true, 12),
        lan_events: db.list_lan_events(30),
        talon_kw: db.query_talon_kw(),
        settings: settings.clone(),
        sources: SourcesStatus {
            enphase_configured: !secrets.enphase_token.trim().is_empty(),
            enphase_ip: secrets.envoy_ip.clone(),
            freebox_paired: !secrets.freebox_app_token.trim().is_empty(),
            freebox_host: secrets.freebox_host.clone(),
            go2rtc_online: false,
            cameras_count: db.list_cameras().len(),
            linky_last_import: db
                .get_kv("linky_last_import")
                .and_then(|v| serde_json::from_str(&v).ok()),
            enphase_csv_last_import: db
                .get_kv("enphase_csv_last_import")
                .and_then(|v| serde_json::from_str(&v).ok()),
        },
        weather: None,
        cre_tariffs: Some(cached_cre.clone()),
    };

    let (tx, _) = broadcast::channel::<String>(32);
    let (ev_tx, _) = broadcast::channel::<(String, String)>(128);
    let http = reqwest::Client::builder()
        .pool_idle_timeout(Duration::from_secs(30))
        .build()
        .expect("failed to build reqwest client");
    let stream_http = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(5))
        .pool_idle_timeout(Duration::from_secs(60))
        .build()
        .expect("failed to build stream reqwest client");
    let state = Arc::new(AppState {
        db,
        config_path,
        secrets: RwLock::new(secrets),
        settings: RwLock::new(settings),
        latest: RwLock::new(initial),
        tx,
        ev_tx,
        http,
        stream_http,
        cre_tariffs: RwLock::new(cached_cre),
        ha_catalog_cache: RwLock::new(None),
        ha_import_staging: RwLock::new(std::collections::HashMap::new()),
        ai_stats: RwLock::new(std::collections::HashMap::new()),
        blink_wired: RwLock::new(std::collections::HashMap::new()),
        last_push_by_cam: RwLock::new(std::collections::HashMap::new()),
        push_client: push::PushClient::new(),
    });

    // Spawn real-time Home Assistant AI camera event listener (Nest Pub/Sub, Blink, Reolink...)
    {
        let ev_state = state.clone();
        tokio::spawn(async move {
            let sec = ev_state.secrets.read().await.clone();
            let ha_url = sec.ha_internal_url.clone();
            let ha_tok = sec.ha_internal_token.clone();
            let db_state = ev_state.clone();
            let ha_url_cb = ha_url.clone();
            let ha_tok_cb = ha_tok.clone();
            ha::run_event_listener(ha_url, ha_tok, move |hit| {
                let assignments = db_state.db.list_entity_assignments();
                let all_cfgs = db_state.db.list_all_camera_configs();
                let default_home = db_state
                    .db
                    .list_all_home_integrations()
                    .first()
                    .map(|i| i.home_id.clone())
                    .unwrap_or_else(|| "bulle".to_string());

                // External PIR / motion / door binary_sensor.* -> wake linked battery_pir Frigate cameras!
                if hit.category == "pir_trigger" {
                    for cfg in all_cfgs {
                        if !cfg.enabled || cfg.power_mode != "battery_pir" {
                            continue;
                        }
                        if cfg.wake_sensor_entity.trim() != hit.entity_id {
                            continue;
                        }
                        if cfg.schedule_enabled && !in_paris_schedule(&cfg.schedule_start, &cfg.schedule_end) {
                            continue;
                        }
                        let st_w = db_state.clone();
                        let assigns_w = assignments.clone();
                        let def_w = default_home.clone();
                        let reason = format!("PIR · {}", hit.name);
                        tokio::spawn(async move {
                            let cfgs_w = st_w.db.list_all_camera_configs();
                            if let Some(fname) = frigate::resolve_frigate_name_for_entity(
                                &st_w.http,
                                &cfg.entity_id,
                                &cfg,
                                &cfgs_w,
                                &assigns_w,
                                &def_w,
                            ).await {
                                let _ = frigate::wake_camera_for_seconds(&st_w.http, &fname, cfg.wake_duration_sec, &reason).await;
                            }
                        });
                    }
                    return;
                }
                let target_home = assignments
                    .get(&hit.entity_id)
                    .or_else(|| assignments.get(&hit.alt_entity_id))
                    .cloned()
                    .or_else(|| {
                        db_state.db.list_all_home_integrations().first().map(|i| i.home_id.clone())
                    })
                    .unwrap_or_else(|| "bulle".to_string());
                if target_home == "__hidden__" {
                    return;
                }
                // Evaluate per-camera trigger rules (enabled, event types, Paris schedule, cooldown)
                let cam_cfg = db_state.db.get_camera_config(&target_home, &hit.entity_id);
                let is_doorbell_hit = hit.title.to_lowercase().contains("sonnette");
                if hit.category == "camera" && !hit.title.starts_with("Batterie") {
                    if !cam_cfg.enabled && !is_doorbell_hit {
                        return;
                    }
                    let tl = hit.title.to_lowercase();
                    if !is_doorbell_hit {
                        if tl.contains("personne") && !cam_cfg.notify_person { return; }
                        if tl.contains("mouvement") && !cam_cfg.notify_motion { return; }
                        if tl.contains("son") && !cam_cfg.notify_sound { return; }
                        if !in_camera_schedule(&cam_cfg) {
                            return;
                        }
                    }
                    // Deduplication bridge: if <1s Blink FCM live push already created a notification
                    // within the last 5 minutes without its USB MP4 yet, upgrade THAT notification with
                    // the real Sync Module 2 USB clip instead of spamming a duplicate alert!
                    if !hit.is_live_push && hit.nest_event_id.is_none() && hit.entity_id.starts_with("camera.") {
                        if let Some(existing_nid) = db_state.db.find_recent_camera_notif_without_video(&target_home, &hit.entity_id, 300) {
                            let st_up = db_state.clone();
                            let u = ha_url_cb.clone();
                            let t = ha_tok_cb.clone();
                            let home_dir = target_home.clone();
                            let cam_eid = hit.entity_id.clone();
                            let hit_name_m = hit.name.clone();
                            let keep_title = is_doorbell_hit;
                            tokio::spawn(async move {
                                let base_dir = st_up.config_path.parent().unwrap_or(std::path::Path::new(".")).join("events").join(&home_dir);
                                let jpg_dest = base_dir.join(format!("{existing_nid}.jpg"));
                                let mp4_dest = base_dir.join(format!("{existing_nid}.mp4"));
                                if ha::save_blink_video(&st_up.http, &u, &t, &cam_eid, &mp4_dest).await {
                                    analyze_blink_clip_and_upgrade(
                                        &st_up,
                                        &home_dir,
                                        existing_nid,
                                        &cam_eid,
                                        &hit_name_m,
                                        keep_title,
                                        &mp4_dest,
                                        &jpg_dest,
                                    ).await;
                                }
                            });
                            return;
                        }
                    }
                    // On-demand PIR wake (community best practice for battery cameras): wake Frigate briefly then auto-sleep!
                    if cam_cfg.power_mode == "battery_pir" {
                        let st_w = db_state.clone();
                        let cfg_w = cam_cfg.clone();
                        let assigns_w = assignments.clone();
                        let def_w = default_home.clone();
                        let reason = format!("Événement · {}", hit.title);
                        tokio::spawn(async move {
                            let cfgs_w = st_w.db.list_all_camera_configs();
                            if let Some(fname) = frigate::resolve_frigate_name_for_entity(
                                &st_w.http,
                                &cfg_w.entity_id,
                                &cfg_w,
                                &cfgs_w,
                                &assigns_w,
                                &def_w,
                            ).await {
                                let _ = frigate::wake_camera_for_seconds(&st_w.http, &fname, cfg_w.wake_duration_sec, &reason).await;
                            }
                        });
                    }
                    let now_s = Utc::now().timestamp();
                    let last_s = db_state.db.last_notification_ts(&target_home, &hit.entity_id);
                    let min_cd = if is_doorbell_hit { 6 } else { cam_cfg.cooldown_sec };
                    if min_cd > 0 && now_s - last_s < min_cd {
                        return;
                    }
                }
                let added = if hit.category == "camera" {
                    db_state.db.add_detection(&target_home, &hit.severity, &hit.title, &hit.detail, &hit.entity_id, false)
                } else {
                    db_state.db.add_notification(&target_home, &hit.category, &hit.severity, &hit.title, &hit.detail, Some(&hit.entity_id))
                };
                if let Ok(nid) = added {
                    if nid > 0 {
                        info!("Notif #{nid} [{target_home}] {} — {}", hit.title, hit.name);
                        emit_cam_event(&db_state, &target_home, serde_json::json!({
                            "kind": "new",
                            "id": nid,
                            "entity_id": hit.entity_id,
                            "title": hit.title,
                            "detail": hit.detail,
                            "severity": hit.severity,
                            "has_image": false,
                            "has_video": false,
                            "ts": Utc::now().timestamp(),
                        }));
                        // Fire configured per-camera trigger actions (HA light/switch + optional webhook)
                        if !cam_cfg.webhook_url.trim().is_empty() || !cam_cfg.ha_action_entity.trim().is_empty() {
                            let st_act = db_state.clone();
                            let cfg_act = cam_cfg.clone();
                            let title_act = hit.title.clone();
                            let detail_act = hit.detail.clone();
                            let home_act = target_home.clone();
                            let u_act = ha_url_cb.clone();
                            let t_act = ha_tok_cb.clone();
                            tokio::spawn(async move {
                                execute_camera_trigger_actions(&st_act.http, &u_act, &t_act, &home_act, &cfg_act, &title_act, &detail_act).await;
                            });
                        }
                        // Archive event photo + playable MP4 clip locally onto disk for permanent 90-day history!
                        if cam_cfg.save_snapshots && hit.category == "camera" && !hit.title.starts_with("Batterie") && (hit.nest_event_id.is_some() || hit.entity_id.starts_with("camera.")) {
                            let st_img = db_state.clone();
                            let u = ha_url_cb.clone();
                            let t = ha_tok_cb.clone();
                            let home_dir = target_home.clone();
                            let cam_eid = hit.entity_id.clone();
                            let ndid = hit.nest_device_id.clone();
                            let neid = hit.nest_event_id.clone();
                            let cfg_m = cam_cfg.clone();
                            let assigns_m = assignments.clone();
                            let def_m = default_home.clone();
                            let hit_title_low = hit.title.to_lowercase();
                            let hit_name_m = hit.name.clone();
                            let is_nest_ev = neid.is_some();
                            let is_blink_live_push = hit.is_live_push && !is_nest_ev;
                            let is_doorbell_m = is_doorbell_hit;
                            tokio::spawn(async move {
                                let base_dir = st_img.config_path.parent().unwrap_or(std::path::Path::new(".")).join("events").join(&home_dir);
                                let jpg_dest = base_dir.join(format!("{nid}.jpg"));
                                let mp4_dest = base_dir.join(format!("{nid}.mp4"));
                                let event_ts = Utc::now().timestamp();
                                // For <1s Blink FCM live push (doorbell ring / instant motion), dispatch the iOS push
                                // IMMEDIATELY before waiting for Blink Sync Module 2 to finish recording the clip!
                                if is_blink_live_push {
                                    dispatch_push_for_notification(&st_img, &home_dir, nid).await;
                                }
                                // CRITICAL for Blink live pushes: NEVER archive HA's `/api/camera_proxy` thumbnail!
                                // Blink only refreshes its static proxy thumbnail on manual `trigger_camera` calls,
                                // which can be weeks/months stale (e.g. a summer daytime photo during a winter night!).
                                // Only take an instant snapshot if the camera is actively streaming LIVE in RAM right now;
                                // otherwise the authentic frame will be extracted straight from the real USB MP4 clip.
                                let got_ha_img = if is_blink_live_push {
                                    if let Some(live_jpg) = ha::fetch_blink_live_frame(&st_img.http, &u, &t, &cam_eid).await {
                                        if let Some(parent) = jpg_dest.parent() {
                                            let _ = std::fs::create_dir_all(parent);
                                        }
                                        std::fs::write(&jpg_dest, &live_jpg).is_ok()
                                    } else {
                                        false
                                    }
                                } else {
                                    ha::save_event_snapshot(&st_img.http, &u, &t, &cam_eid, ndid.as_deref(), neid.as_deref(), &jpg_dest).await
                                };
                                if got_ha_img {
                                    if !is_nest_ev && !is_doorbell_m {
                                        if let Ok(raw_jpg) = std::fs::read(&jpg_dest) {
                                            if let Some(yres) = frigate::classify_snapshot_yolox(&st_img.http, &raw_jpg, 0.42).await {
                                                if let Some(ann) = yres.annotated_jpg {
                                                    let _ = std::fs::write(&jpg_dest, &ann);
                                                }
                                                if let Some(top) = yres.detections.first() {
                                                    let (new_title, new_sev) = frigate::format_yolox_hit_fr(top);
                                                    let summary = yres
                                                        .detections
                                                        .iter()
                                                        .take(3)
                                                        .map(|d| format!("{} {:.0} %", d.label_fr, d.score * 100.0))
                                                        .collect::<Vec<_>>()
                                                        .join(", ");
                                                    let new_detail = format!("{hit_name_m} · IA locale ({summary})");
                                                    let _ = st_img.db.update_notification_summary(nid, &new_title, new_sev, &new_detail);
                                                    let meta_s = frigate::build_notif_meta(&yres.detections, yres.frame_motion_pct, None, None);
                                                    let _ = st_img.db.set_notification_meta(nid, &meta_s);
                                                    info!("YOLOX upgraded notif #{nid} [{home_dir}] -> {new_title} ({summary}, {} ms)", yres.ms);
                                                }
                                            }
                                        }
                                    }
                                    let _ = st_img.db.set_notification_image(nid, &jpg_dest.to_string_lossy());
                                    emit_cam_event(&st_img, &home_dir, serde_json::json!({ "kind": "media", "id": nid, "entity_id": cam_eid, "has_image": true }));
                                    info!("Archived native HA event image #{nid} -> {}", jpg_dest.display());
                                }
                                if !is_blink_live_push {
                                    dispatch_push_for_notification(&st_img, &home_dir, nid).await;
                                }
                                let mut got_nest_mp4 = false;
                                if let (Some(did), Some(eid)) = (ndid.as_deref(), neid.as_deref()) {
                                    if ha::save_nest_event_clip(&st_img.http, &u, &t, did, eid, &mp4_dest).await {
                                        got_nest_mp4 = true;
                                        clip::normalize_h264(&mp4_dest).await;
                                        let _ = st_img.db.set_notification_video(nid, &mp4_dest.to_string_lossy());
                                        info!("Archived native Nest CameraClipPreview MP4 #{nid} -> {}", mp4_dest.display());
                                        if clip::is_flat_or_missing(&jpg_dest).await && clip::thumbnail_from_clip(&mp4_dest, &jpg_dest).await {
                                            let _ = st_img.db.set_notification_image(nid, &jpg_dest.to_string_lossy());
                                            emit_cam_event(&st_img, &home_dir, serde_json::json!({ "kind": "media", "id": nid, "entity_id": cam_eid, "has_image": true }));
                                            info!("Rebuilt flat Nest thumbnail #{nid} from its clip");
                                        }
                                        if let Some(tracks) = frigate::track_clip_yolox(&st_img.http, &mp4_dest, 0.42).await {
                                            let _ = st_img.db.merge_notification_tracks(nid, &tracks);
                                            info!("Attached YOLOX video tracks to Nest clip #{nid}");
                                        }
                                    }
                                }
                                let cfgs_m = st_img.db.list_all_camera_configs();
                                if !(got_ha_img && got_nest_mp4) {
                                if let Some(fname) = frigate::resolve_frigate_name_for_entity(&st_img.http, &cam_eid, &cfg_m, &cfgs_m, &assigns_m, &def_m).await {
                                    let lbl = if hit_title_low.contains("personne") { "person" }
                                        else if hit_title_low.contains("véhicule") { "car" }
                                        else if hit_title_low.contains("animal") { "dog" }
                                        else { "motion" };
                                    let st_i = st_img.clone();
                                    let jp_str = jpg_dest.to_string_lossy().to_string();
                                    let jp_path_i = jpg_dest.clone();
                                    let home_i = home_dir.clone();
                                    let cam_i = cam_eid.clone();
                                    let st_v = st_img.clone();
                                    let mp_str = mp4_dest.to_string_lossy().to_string();
                                    let mp_path_v = mp4_dest.clone();
                                    let jp_path_v = jpg_dest.clone();
                                    let home_v = home_dir.clone();
                                    let cam_v = cam_eid.clone();
                                    frigate::capture_wake_media(
                                        st_img.http.clone(),
                                        fname,
                                        lbl.to_string(),
                                        cfg_m.wake_duration_sec,
                                        !got_ha_img,
                                        jpg_dest,
                                        mp4_dest,
                                        move || {
                                            let _ = st_i.db.set_notification_image(nid, &jp_str);
                                            emit_cam_event(&st_i, &home_i, serde_json::json!({ "kind": "media", "id": nid, "entity_id": cam_i, "has_image": true }));
                                            info!("Archived Frigate wake snapshot #{nid} -> {jp_str}");
                                            // Annotate Nest/Frigate wake snapshot asynchronously with YOLOX-s emerald boxes
                                            let st_ann = st_i.clone();
                                            let jp_ann = jp_path_i.clone();
                                            let h_ann = home_i.clone();
                                            let c_ann = cam_i.clone();
                                            tokio::spawn(async move {
                                                if let Ok(raw) = tokio::fs::read(&jp_ann).await {
                                                    if let Some(yres) = frigate::classify_snapshot_yolox(&st_ann.http, &raw, 0.42).await {
                                                        if let Some(ann) = yres.annotated_jpg {
                                                            let _ = tokio::fs::write(&jp_ann, &ann).await;
                                                            if !yres.detections.is_empty() {
                                                                let meta_s = frigate::build_notif_meta(&yres.detections, yres.frame_motion_pct, None, None);
                                                                let _ = st_ann.db.set_notification_meta(nid, &meta_s);
                                                            }
                                                            emit_cam_event(&st_ann, &h_ann, serde_json::json!({ "kind": "media", "id": nid, "entity_id": c_ann, "has_image": true }));
                                                        }
                                                    }
                                                }
                                            });
                                        },
                                        move || {
                                            let _ = st_v.db.set_notification_video(nid, &mp_str);
                                            emit_cam_event(&st_v, &home_v, serde_json::json!({ "kind": "media", "id": nid, "entity_id": cam_v, "has_video": true }));
                                            info!("Archived Frigate wake video #{nid} -> {mp_str}");
                                            // Also generate 60fps YOLOX video tracking overlay + rebuild thumbnail if missing
                                            let st_t = st_v.clone();
                                            let mp_t = mp_path_v.clone();
                                            let jp_t = jp_path_v.clone();
                                            let h_t = home_v.clone();
                                            let c_t = cam_v.clone();
                                            tokio::spawn(async move {
                                                if clip::is_flat_or_missing(&jp_t).await && clip::thumbnail_from_clip(&mp_t, &jp_t).await {
                                                    let _ = st_t.db.set_notification_image(nid, &jp_t.to_string_lossy());
                                                    emit_cam_event(&st_t, &h_t, serde_json::json!({ "kind": "media", "id": nid, "entity_id": c_t, "has_image": true }));
                                                }
                                                if let Some(tracks) = frigate::track_clip_yolox(&st_t.http, &mp_t, 0.42).await {
                                                    let _ = st_t.db.merge_notification_tracks(nid, &tracks);
                                                    emit_cam_event(&st_t, &h_t, serde_json::json!({ "kind": "media", "id": nid, "entity_id": c_t, "has_video": true }));
                                                    info!("Attached YOLOX video tracks to Frigate/Nest clip #{nid}");
                                                }
                                            });
                                        },
                                    ).await;
                                } else if !is_nest_ev && cam_eid.starts_with("camera.") {
                                    let mut got_blink_mp4 = false;
                                    if !is_blink_live_push && ha::save_blink_video(&st_img.http, &u, &t, &cam_eid, &mp4_dest).await {
                                        got_blink_mp4 = true;
                                        analyze_blink_clip_and_upgrade(
                                            &st_img,
                                            &home_dir,
                                            nid,
                                            &cam_eid,
                                            &hit_name_m,
                                            is_doorbell_m,
                                            &mp4_dest,
                                            &jpg_dest,
                                        ).await;
                                    }
                                    if !got_blink_mp4 {
                                        if let Some((mp4_b, trig_off, dur_s)) = ha::fetch_blink_preroll_clip_meta(&st_img.http, &u, &t, &cam_eid, cfg_m.pre_roll_sec, cfg_m.post_roll_sec).await {
                                            if let Some(parent) = mp4_dest.parent() { let _ = std::fs::create_dir_all(parent); }
                                            if std::fs::write(&mp4_dest, &mp4_b).is_ok() {
                                                got_blink_mp4 = true;
                                                let _ = st_img.db.set_notification_video(nid, &mp4_dest.to_string_lossy());
                                                let _ = st_img.db.merge_notification_clip_timing(nid, trig_off, dur_s);
                                                emit_cam_event(&st_img, &home_dir, serde_json::json!({ "kind": "media", "id": nid, "entity_id": cam_eid, "has_video": true, "trigger_offset_sec": trig_off }));
                                                info!("Archived Blink RAM pre-roll MP4 #{nid} ({} B, offset={trig_off:?}s)", mp4_b.len());
                                            }
                                        }
                                    }
                                    // For <1s Blink FCM live pushes, proactively fetch THIS exact event's USB clip
                                    // right after Blink finishes writing a typical 5-6.5s clip (+8s, +13s, +20s...)
                                    // AND keep retrying cleanly after any active LiveView closes (+70s, +105s, +150s)
                                    // so we never wait 3+ minutes for Home Assistant's periodic poll!
                                    if is_blink_live_push && !got_blink_mp4 {
                                        let since_ts = event_ts - 20;
                                        for wait_s in [8u64, 5, 7, 10, 15, 25, 35, 45] {
                                            tokio::time::sleep(Duration::from_secs(wait_s)).await;
                                            if mp4_dest.exists() {
                                                break;
                                            }
                                            if ha::save_blink_video_since(&st_img.http, &u, &t, &cam_eid, since_ts, &mp4_dest).await {
                                                analyze_blink_clip_and_upgrade(
                                                    &st_img,
                                                    &home_dir,
                                                    nid,
                                                    &cam_eid,
                                                    &hit_name_m,
                                                    is_doorbell_m,
                                                    &mp4_dest,
                                                    &jpg_dest,
                                                ).await;
                                                break;
                                            }
                                        }
                                    }
                                }
                                }
                                // Retain archived event images & clips for 90 days (3 months) per home
                                let max_age = std::time::Duration::from_secs(90 * 86400);
                                if let Ok(rd) = std::fs::read_dir(&base_dir) {
                                    for entry in rd.flatten() {
                                        if let Ok(meta) = entry.metadata() {
                                            if let Ok(modified) = meta.modified() {
                                                if modified.elapsed().unwrap_or_default() > max_age {
                                                    let _ = std::fs::remove_file(entry.path());
                                                }
                                            }
                                        }
                                    }
                                }
                            });
                        } else {
                            let st_p = db_state.clone();
                            let h_p = target_home.clone();
                            tokio::spawn(async move {
                                dispatch_push_for_notification(&st_p, &h_p, nid).await;
                            });
                        }
                    }
                }
            }).await;
        });
    }

    // Continuous local YOLOX-s AI engine for warm/streaming Blink cameras (zero Blink cloud trigger spam!)
    // - Keeps wired `always_on` Blink cameras warm in RAM (`~0.2s` instant live startup!).
    // - Every 4s, decodes 1 live frame straight from `dari_blink_live` RAM ring (~50 ms) for ANY warm or actively watched camera.
    // - Honors per-camera toggles (person/animal/vehicle), confidence threshold, drawn active zones & multi-slot Paris schedules.
    // - On trigger: saves emerald-green (#22c55e) boxed JPEG + exact pre-roll/post-roll MP4 clip + pushes <50 ms SSE event!
    {
        let sc_state = state.clone();
        tokio::spawn(async move {
            let mut last_sig: std::collections::HashMap<String, (usize, u64)> = std::collections::HashMap::new();
            let mut tracker = frigate::StationaryTracker::default();
            let mut last_warm_sync = std::time::Instant::now() - Duration::from_secs(120);
            tokio::time::sleep(Duration::from_secs(6)).await;
            loop {
                let sec = sc_state.secrets.read().await.clone();
                if !sec.ha_internal_url.trim().is_empty() && !sec.ha_internal_token.trim().is_empty() {
                    let all_cfgs = sc_state.db.list_all_camera_configs();
                    let assigns = sc_state.db.list_entity_assignments();
                    let def_home = sc_state.db.list_all_home_integrations().first().map(|i| i.home_id.clone()).unwrap_or_else(|| "bulle".to_string());

                    // Sync warm wired Blink cameras every 45s (also synced instantly on PUT camera-config)
                    if last_warm_sync.elapsed() >= Duration::from_secs(45) {
                        last_warm_sync = std::time::Instant::now();
                        sync_all_warm_blink(&sc_state, &sec.ha_internal_url, &sec.ha_internal_token).await;
                    }

                    // Active RAM-ring cameras (warm wired OR actively watched in browser) with current pre-roll duration
                    let mut active_cams: Vec<(String, f64, f64, bool)> = Vec::new();
                    if let Ok(r) = sc_state.http
                        .get(format!("{}/api/dari_blink_live/status", sec.ha_internal_url.trim_end_matches('/')))
                        .bearer_auth(sec.ha_internal_token.trim())
                        .timeout(Duration::from_secs(2))
                        .send()
                        .await
                    {
                        if let Ok(v) = r.json::<serde_json::Value>().await {
                            if let Some(obj) = v.get("active").and_then(|a| a.as_object()) {
                                for (k, info_v) in obj {
                                    let pr_sec = info_v.get("preroll_sec").and_then(|x| x.as_f64()).unwrap_or(0.0);
                                    let up_sec = info_v.get("uptime_sec").and_then(|x| x.as_f64()).unwrap_or(0.0);
                                    let is_w = info_v.get("warm").and_then(|x| x.as_bool()).unwrap_or(false);
                                    active_cams.push((k.clone(), pr_sec, up_sec, is_w));
                                }
                            }
                        }
                    }

                    {
                        let mut map = sc_state.ai_stats.write().await;
                        for v in map.values_mut() {
                            v.streaming = false;
                            v.preroll_sec = 0.0;
                            v.state = "idle".to_string();
                        }
                        for (k, pr_s, up_s, is_w) in &active_cams {
                            let e = map.entry(k.clone()).or_default();
                            e.streaming = true;
                            e.warm = *is_w;
                            e.preroll_sec = *pr_s;
                            e.uptime_sec = *up_s;
                        }
                    }

                    let now_mono = std::time::Instant::now();
                    for (eid, preroll_sec, _uptime_sec, _is_warm) in active_cams {
                        let home_id = assigns.get(&eid).cloned().unwrap_or_else(|| def_home.clone());
                        if home_id == "__hidden__" { continue; }
                        let cfg = all_cfgs.iter().find(|c| c.home_id == home_id && c.entity_id == eid).cloned()
                            .unwrap_or_else(|| db::CameraConfigRecord::default_for(&home_id, &eid));
                        if !cfg.enabled || !in_camera_schedule(&cfg) {
                            if let Some(e) = sc_state.ai_stats.write().await.get_mut(&eid) {
                                e.state = "paused".to_string();
                            }
                            continue;
                        }
                        // Wait until >= 2.5s of pre-roll buffer exists before inspecting (avoids truncated 5s clips on open!)
                        if preroll_sec < 2.5 {
                            if let Some(e) = sc_state.ai_stats.write().await.get_mut(&eid) {
                                e.state = "warmup".to_string();
                            }
                            continue;
                        }

                        let now_s = Utc::now().timestamp();
                        let cool = cfg.cooldown_sec.max(20);
                        if now_s - sc_state.db.last_notification_ts(&home_id, &eid) < cool {
                            continue;
                        }
                        let Some(jpg) = ha::fetch_blink_live_frame(&sc_state.http, &sec.ha_internal_url, &sec.ha_internal_token, &eid).await else {
                            continue;
                        };
                        let mut sum: u64 = 0;
                        for &b in jpg.iter().step_by(96) { sum = sum.wrapping_mul(131).wrapping_add(b as u64); }
                        let sig = (jpg.len(), sum);
                        if last_sig.get(&eid).copied() == Some(sig) {
                            continue;
                        }
                        last_sig.insert(eid.clone(), sig);

                        // Stage 1: two-stage pixel motion gate (~1.5 ms skip when scene is static!)
                        let min_conf = (cfg.min_confidence.clamp(30, 90) as f64) / 100.0;
                        let query_min = (min_conf - 0.04).max(0.30);
                        let Some(yres) = frigate::classify_snapshot_yolox_motion(
                            &sc_state.http,
                            &jpg,
                            query_min,
                            Some(&eid),
                            true,
                            false,
                        ).await else {
                            continue;
                        };
                        if yres.skipped_static || yres.warmup {
                            tracker.prune(&eid, now_mono);
                            if let Some(e) = sc_state.ai_stats.write().await.get_mut(&eid) {
                                e.last_scan_ts = now_s;
                                e.last_scan_ms = yres.ms;
                                e.last_motion_pct = yres.frame_motion_pct.unwrap_or(0.0);
                                if !yres.warmup { e.skipped_static = e.skipped_static.saturating_add(1); }
                                e.active_tracks = tracker.active_count(&eid);
                                e.state = if yres.warmup { "warmup".to_string() } else { "watching".to_string() };
                            }
                            continue;
                        }

                        // Stage 2: class toggles + Frigate exclude masks / include zones (bottom-center anchor)
                        let filtered = frigate::filter_detections_for_config(&yres.detections, &cfg);
                        // Stage 3: pure-Rust stationary IoU tracker + per-bbox motion_pct + median score
                        let confirmed = tracker.evaluate(&eid, now_mono, &filtered, min_conf);
                        {
                            let mut map = sc_state.ai_stats.write().await;
                            if let Some(e) = map.get_mut(&eid) {
                                e.last_scan_ts = now_s;
                                e.last_scan_ms = yres.ms;
                                e.last_motion_pct = yres.frame_motion_pct.unwrap_or(0.0);
                                e.yolox_runs = e.yolox_runs.saturating_add(1);
                                if yres.roi_used { e.roi_runs = e.roi_runs.saturating_add(1); }
                                if !confirmed.is_empty() { e.confirmed_alerts = e.confirmed_alerts.saturating_add(1); }
                                e.active_tracks = tracker.active_count(&eid);
                                e.state = "motion".to_string();
                            }
                        }
                        if confirmed.is_empty() {
                            if !yres.detections.is_empty() {
                                let cand = yres.detections.iter().take(3)
                                    .map(|d| format!("{} {:.0}% mot={:.1}%", d.label_fr, d.score * 100.0, d.motion_pct.unwrap_or(0.0)))
                                    .collect::<Vec<_>>()
                                    .join(", ");
                                info!("YOLOX candidate filtered [{home_id}] {eid}: {cand} (frame_mot={:?}%, roi={})", yres.frame_motion_pct, yres.roi_used);
                            }
                            continue;
                        }

                        let top = &confirmed[0];
                        let (title, sev) = frigate::format_yolox_hit_fr(top);
                        let summary = confirmed.iter().take(3)
                            .map(|d| format!("{} {:.0} %", d.label_fr, d.score * 100.0))
                            .collect::<Vec<_>>()
                            .join(", ");
                        let cam_label = pretty_cam_slug(&eid);
                        let detail = format!("{cam_label} · IA locale ({summary})");
                        let meta_str = frigate::build_notif_meta(&confirmed, yres.frame_motion_pct, None, None);
                        let meta_val: serde_json::Value = serde_json::from_str(&meta_str).unwrap_or_default();

                        // Annotate strictly the confirmed moving object(s) (~8 ms) — never static background items!
                        let annotated = if cfg.save_snapshots && cfg.show_bbox {
                            frigate::annotate_snapshot_yolox(&sc_state.http, &jpg, &confirmed).await
                        } else {
                            None
                        };

                        if let Some(nid) = sc_state.db.add_detection(&home_id, sev, &title, &detail, &eid, false).ok().filter(|&n| n > 0) {
                            let _ = sc_state.db.set_notification_meta(nid, &meta_str);
                            let base_dir = sc_state.config_path.parent().unwrap_or(std::path::Path::new(".")).join("events").join(&home_id);
                            let _ = std::fs::create_dir_all(&base_dir);
                            let mut has_img = false;
                            if cfg.save_snapshots {
                                let jpg_dest = base_dir.join(format!("{nid}.jpg"));
                                let out = annotated.as_deref().unwrap_or(&jpg);
                                if std::fs::write(&jpg_dest, out).is_ok() {
                                    let _ = sc_state.db.set_notification_image(nid, &jpg_dest.to_string_lossy());
                                    has_img = true;
                                }
                            }
                            emit_cam_event(&sc_state, &home_id, serde_json::json!({
                                "kind": "new",
                                "id": nid,
                                "entity_id": eid,
                                "title": title,
                                "detail": detail,
                                "severity": sev,
                                "has_image": has_img,
                                "has_video": false,
                                "meta": meta_val,
                                "ts": now_s,
                            }));
                            {
                                let st_p = sc_state.clone();
                                let h_p = home_id.clone();
                                tokio::spawn(async move {
                                    dispatch_push_for_notification(&st_p, &h_p, nid).await;
                                });
                            }
                            info!(
                                "Continuous YOLOX AI #{nid} [{home_id}] {eid} -> {title} ({summary}, bbox_mot={:?}%, frame_mot={:?}%, {} ms)",
                                top.motion_pct, yres.frame_motion_pct, yres.ms
                            );

                            // Capture exact pre-roll + post-roll MP4 video of the event itself (0% CPU remux!)
                            let st_c = sc_state.clone();
                            let u_c = sec.ha_internal_url.clone();
                            let t_c = sec.ha_internal_token.clone();
                            let h_c = home_id.clone();
                            let e_c = eid.clone();
                            let pre_s = cfg.pre_roll_sec;
                            let post_s = cfg.post_roll_sec;
                            let mp4_dest = base_dir.join(format!("{nid}.mp4"));
                            tokio::spawn(async move {
                                if let Some((mp4_b, trig_off, dur_s)) = ha::fetch_blink_preroll_clip_meta(&st_c.http, &u_c, &t_c, &e_c, pre_s, post_s).await {
                                    if std::fs::write(&mp4_dest, &mp4_b).is_ok() {
                                        let _ = st_c.db.set_notification_video(nid, &mp4_dest.to_string_lossy());
                                        let _ = st_c.db.merge_notification_clip_timing(nid, trig_off, dur_s);
                                        emit_cam_event(&st_c, &h_c, serde_json::json!({
                                            "kind": "media",
                                            "id": nid,
                                            "entity_id": e_c,
                                            "has_video": true,
                                            "trigger_offset_sec": trig_off,
                                            "clip_duration_sec": dur_s,
                                        }));
                                        info!("Archived exact AI pre-roll MP4 #{nid} ({} B, offset={trig_off:?}s / dur={dur_s:?}s)", mp4_b.len());
                                    }
                                }
                            });

                            // Fire per-camera webhook / HA light trigger
                            if !cfg.webhook_url.trim().is_empty() || !cfg.ha_action_entity.trim().is_empty() {
                                let st_a = sc_state.clone();
                                let u_a = sec.ha_internal_url.clone();
                                let t_a = sec.ha_internal_token.clone();
                                let h_a = home_id.clone();
                                let cfg_a = cfg.clone();
                                let ti_a = title.clone();
                                let de_a = detail.clone();
                                tokio::spawn(async move {
                                    execute_camera_trigger_actions(&st_a.http, &u_a, &t_a, &h_a, &cfg_a, &ti_a, &de_a).await;
                                });
                            }
                        }
                    }
                }
                // 2.5s cadence catches brisk passersby while costing ~0.1% CPU idle (1.5 ms motion skip!)
                tokio::time::sleep(Duration::from_millis(2500)).await;
            }
        });
    }

    // Spawn local Frigate NVR AI event poller (real-time person/car/pet detection + bounding-box snapshots)
    {
        let fr_state = state.clone();
        tokio::spawn(async move {
            let sec = fr_state.secrets.read().await.clone();
            let ha_url = sec.ha_internal_url.clone();
            let ha_tok = sec.ha_internal_token.clone();
            let http = fr_state.http.clone();
            let db_state = fr_state.clone();
            let rec_state = fr_state.clone();
            let on_reconnect = move || {
                let cfgs = rec_state.db.list_all_camera_configs();
                let assigns = rec_state.db.list_entity_assignments();
                let def_home = rec_state
                    .db
                    .list_all_home_integrations()
                    .first()
                    .map(|i| i.home_id.clone())
                    .unwrap_or_else(|| "bulle".to_string());
                (cfgs, assigns, def_home)
            };
            frigate::run_event_poller(http, on_reconnect, move |hit| {
                let cfgs = db_state.db.list_all_camera_configs();
                let assignments = db_state.db.list_entity_assignments();
                let default_home = db_state
                    .db
                    .list_all_home_integrations()
                    .first()
                    .map(|i| i.home_id.clone())
                    .unwrap_or_else(|| "bulle".to_string());
                let (target_home, entity_id) = frigate::map_camera_with_configs(&hit.camera, &cfgs, &assignments, &default_home);
                if target_home == "__hidden__" {
                    return;
                }
                let cam_cfg = db_state.db.get_camera_config(&target_home, &entity_id);
                if !cam_cfg.enabled {
                    return;
                }
                let (title, severity) = frigate::label_fr(&hit.label);
                if hit.label.eq_ignore_ascii_case("person") && !cam_cfg.notify_person {
                    return;
                }
                if !hit.label.eq_ignore_ascii_case("person") && !cam_cfg.notify_motion {
                    return;
                }
                if !in_camera_schedule(&cam_cfg) {
                    return;
                }
                let now_s = Utc::now().timestamp();
                let last_s = db_state.db.last_notification_ts(&target_home, &entity_id);
                if cam_cfg.cooldown_sec > 0 && now_s - last_s < cam_cfg.cooldown_sec {
                    return;
                }
                let pct = (hit.score * 100.0).round() as i64;
                let nice_cam = hit.camera.replace('_', " ");
                let detail = format!("IA locale Frigate · {pct} % · {nice_cam}");
                if let Ok(nid) = db_state.db.add_detection(&target_home, severity, title, &detail, &entity_id, true) {
                    if nid > 0 {
                        info!("Frigate Notif #{nid} [{target_home}] {title} — {detail}");
                        if !cam_cfg.webhook_url.trim().is_empty() || !cam_cfg.ha_action_entity.trim().is_empty() {
                            let st_act = db_state.clone();
                            let cfg_act = cam_cfg.clone();
                            let title_act = title.to_string();
                            let detail_act = detail.clone();
                            let home_act = target_home.clone();
                            let u_act = ha_url.clone();
                            let t_act = ha_tok.clone();
                            tokio::spawn(async move {
                                execute_camera_trigger_actions(&st_act.http, &u_act, &t_act, &home_act, &cfg_act, &title_act, &detail_act).await;
                            });
                        }
                        if cam_cfg.save_snapshots && hit.has_snapshot {
                            let st_img = db_state.clone();
                            let home_dir = target_home.clone();
                            let feid = hit.event_id.clone();
                            let fcam = hit.camera.clone();
                            tokio::spawn(async move {
                                let base_dir = st_img.config_path.parent().unwrap_or(std::path::Path::new(".")).join("events").join(&home_dir);
                                let dest = base_dir.join(format!("{nid}.jpg"));
                                if frigate::save_event_snapshot(&st_img.http, &feid, &fcam, &dest).await {
                                    let _ = st_img.db.set_notification_image(nid, &dest.to_string_lossy());
                                    info!("Archived Frigate bbox snapshot #{nid} -> {}", dest.display());
                                }
                                dispatch_push_for_notification(&st_img, &home_dir, nid).await;
                                let mp4_dest = base_dir.join(format!("{nid}.mp4"));
                                if frigate::save_event_clip(&st_img.http, &feid, &fcam, now_s, &mp4_dest).await {
                                    let _ = st_img.db.set_notification_video(nid, &mp4_dest.to_string_lossy());
                                    info!("Archived Frigate AI video #{nid} -> {}", mp4_dest.display());
                                }
                                if true {
                                    let max_age = std::time::Duration::from_secs(90 * 86400);
                                    if let Ok(rd) = std::fs::read_dir(&base_dir) {
                                        for entry in rd.flatten() {
                                            if let Ok(meta) = entry.metadata() {
                                                if let Ok(modified) = meta.modified() {
                                                    if modified.elapsed().unwrap_or_default() > max_age {
                                                        let _ = std::fs::remove_file(entry.path());
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            });
                        } else {
                            let st_p = db_state.clone();
                            let h_p = target_home.clone();
                            tokio::spawn(async move {
                                dispatch_push_for_notification(&st_p, &h_p, nid).await;
                            });
                        }
                    }
                }
            }).await;
        });
    }

    // Sync saved local cameras into go2rtc on startup
    {
        let sync_state = state.clone();
        tokio::spawn(async move {
            let cams = sync_state.db.list_cameras();
            cameras::sync_all_cameras(&sync_state.http, &cams).await;
        });
    }

    // Outdoor temperature history for the weather part of consumption
    tokio::spawn(api_insights::climate_loop(state.clone()));

    // Spawn real-time collector loop
    let bg_state = state.clone();
    tokio::spawn(async move {
        collector_loop(bg_state).await;
    });

    let dist_dir = std::env::var("MAISON_DIST_DIR").unwrap_or_else(|_| "dist".into());
    let index_file = format!("{dist_dir}/index.html");

    // Telemetry, LAN, cameras and global settings belong to the primary home (Bulle):
    // reading needs a Bulle membership, any change needs the owner or admin role.
    let primary = Router::new()
        .route("/api/overview", get(api_overview))
        .route("/api/stream", get(api_stream))
        .route("/api/history", get(api_history))
        .route("/api/network-history", get(api_network_history))
        .route("/api/heatmap", get(api_heatmap))
        .route("/api/anomalies", get(api_anomalies))
        .route("/api/anomalies/{id}/ack", post(api_ack_anomaly))
        .route("/api/anomalies/ack-all", post(api_ack_all))
        .route("/api/settings", get(api_get_settings).put(api_put_settings))
        .route("/api/devices/{mac}", post(api_update_device))
        .route("/api/config/enphase", post(api_set_enphase_token))
        .route("/api/import/myelectricaldata", post(api_import_linky))
        .route("/api/import/enphase-csv", post(api_import_enphase_csv).layer(DefaultBodyLimit::max(10 * 1024 * 1024)))
        .route("/api/tariffs/sync", post(api_sync_cre_tariffs))
        .route("/api/cameras", get(api_list_cameras).post(api_create_camera))
        .route("/api/cameras/scan", post(api_scan_lan_cameras))
        .route("/api/cameras/{id}", delete(api_delete_camera))
        .route("/api/cameras/{id}/snapshot", get(api_camera_snapshot))
        .route("/api/cameras/{id}/mp4", get(api_camera_mp4))
        .route("/api/cameras/{id}/mjpeg", get(api_camera_mjpeg))
        .route_layer(axum::middleware::from_fn_with_state(state.clone(), primary_member_guard));
    // The Cloudflare Access policy gates the whole app: only Bulle owners and admins manage it.
    let access_admin = Router::new()
        .route("/api/access/emails", get(api_list_access_emails).post(api_add_access_email))
        .route("/api/access/emails/{email}", delete(api_delete_access_email))
        .route_layer(axum::middleware::from_fn_with_state(state.clone(), primary_admin_guard));

    let app = Router::new()
        .merge(primary)
        .merge(access_admin)
        .route("/api/homes", get(api_list_homes).post(api_create_home))
        .route("/api/homes/{id}", axum::routing::put(api_update_home).delete(api_delete_home))
        .route("/api/homes/{id}/weather", get(api_home_weather))
        .route("/api/homes/{id}/ha", get(api_home_ha_overview).put(api_home_ha_config))
        .route("/api/homes/{id}/ha/test", post(api_home_ha_test))
        .route("/api/homes/{id}/ha/service", post(api_home_ha_service))
        .route("/api/homes/{id}/ha/camera/{entity_id}", get(api_home_ha_camera))
        .route("/api/homes/{id}/ha/camera/{entity_id}/refresh", post(api_home_ha_camera_refresh))
        .route("/api/homes/{id}/ha/camera/{entity_id}/record", post(api_home_ha_camera_record))
        .route("/api/homes/{id}/ha/camera/{entity_id}/save-clip", post(api_home_ha_camera_save_clip))
        .route("/api/homes/{id}/ha/camera/{entity_id}/save-photo", post(api_home_ha_camera_save_photo).layer(DefaultBodyLimit::max(8 * 1024 * 1024)))
        .route("/api/homes/{id}/ha/camera/{entity_id}/toggle-ai", post(api_home_ha_camera_toggle_ai))
        .route("/api/homes/{id}/ha/camera/{entity_id}/live.mp4", get(api_home_ha_camera_live_mp4))
        .route("/api/homes/{id}/ha/camera/{entity_id}/live.mjpeg", get(api_home_ha_camera_live_mjpeg))
        .route("/api/homes/{id}/ha/camera/{entity_id}/mse", get(api_home_ha_camera_mse))
        .route("/api/homes/{id}/ha/camera/{entity_id}/webrtc", get(api_home_ha_camera_webrtc))
        .route("/_internal/blink/{id}/{entity_id}", get(api_internal_blink_ts))
        .route("/api/homes/{id}/ha/entities/assign", axum::routing::put(api_home_ha_assign_entity))
        .route("/api/homes/{id}/notifications", get(api_home_notifications))
        .route("/api/homes/{id}/notifications/read", post(api_home_notifications_read))
        .route("/api/homes/{id}/notifications/{nid}", delete(api_home_notification_delete))
        .route("/api/homes/{id}/notifications/{nid}/image", get(api_home_notification_image))
        .route("/api/homes/{id}/notifications/{nid}/video", get(api_home_notification_video))
        .route("/api/homes/{id}/my-notif-prefs", get(api_home_my_notif_prefs_get).put(api_home_my_notif_prefs_put))
        .route("/api/homes/{id}/presence", get(api_home_presence_get))
        .route("/api/push/status", get(api_push_status))
        .route("/api/push/register", post(api_push_register).delete(api_push_unregister))
        .route("/api/push/test", post(api_push_test))
        .route("/api/push-media/{token}", get(api_push_media))
        .route("/api/homes/{id}/events", get(api_home_events_sse))
        .route("/api/homes/{id}/camera-configs", get(api_home_camera_configs_list))
        .route("/api/homes/{id}/camera-ai-stats", get(api_home_camera_ai_stats))
        .route("/api/homes/{id}/camera-config/{entity_id}", get(api_home_camera_config_get).put(api_home_camera_config_put))
        .route("/api/homes/{id}/camera-config/{entity_id}/test", post(api_home_camera_config_test))
        .route("/api/homes/{id}/frigate/status", get(api_home_frigate_status))
        .route("/api/homes/{id}/frigate/camera/{name}", axum::routing::put(api_home_frigate_camera_toggle))
        .route("/api/homes/{id}/frigate/camera/{name}/wake", post(api_home_frigate_camera_wake))
        .route("/api/homes/{id}/frigate/provision", post(api_home_frigate_provision))
        .route("/api/homes/{id}/ha/flow/start", post(api_home_ha_flow_start))
        .route("/api/homes/{id}/ha/credentials", post(api_home_ha_create_credentials))
        .route("/api/homes/{id}/ha/catalog", get(api_home_ha_catalog))
        .route("/api/homes/{id}/ha/translations/{handler}", get(api_home_ha_translations))
        .route("/api/homes/{id}/ha/flow/{flow_id}", get(api_home_ha_flow_poll).post(api_home_ha_flow_submit).delete(api_home_ha_flow_abort))
        .route("/api/homes/{id}/ha/integrations/{entry_id}", delete(api_home_ha_delete_integration))
        .route("/api/homes/{id}/ha/integrations/{entry_id}/reload", post(api_home_ha_reload_integration))
        .route("/api/homes/{id}/ha/import/preview", post(api_home_ha_import_preview).layer(DefaultBodyLimit::max(64 * 1024 * 1024)))
        .route("/api/homes/{id}/ha/import/apply", post(api_home_ha_import_apply).layer(DefaultBodyLimit::max(16 * 1024 * 1024)))
        .route("/auth/external/callback", get(api_ha_oauth_callback))
        .route("/_my_redirect/oauth", get(api_ha_oauth_callback))
        .route("/api/homes/{id}/members", get(api_list_home_members).post(api_add_home_member))
        .route("/api/homes/{id}/members/{email}", axum::routing::put(api_update_home_member).delete(api_remove_home_member))
        .route("/api/homes/{id}/invites", post(api_create_invite))
        .route("/api/invites/{token}", get(api_get_invite))
        .route("/api/invites/{token}/accept", post(api_accept_invite))
        .route("/api/homes/{id}/model", axum::routing::put(api_save_home_model))
        .route("/api/homes/{id}/model/lookup", post(api_lookup_home_model))
        .route("/api/homes/{id}/energy/summary", get(api_energy_summary))
        .route("/api/homes/{id}/energy/series", get(api_energy_series))
        .route("/api/homes/{id}/energy/compare", get(api_energy_compare))
        .route("/api/homes/{id}/energy/geg-periods", get(api_geg_periods).post(api_import_geg_periods))
        .route("/api/homes/{id}/energy/insights", get(api_insights::insights))
        .route("/api/homes/{id}/energy/loads", get(api_insights::loads))
        .route("/api/homes/{id}/energy/episodes/{start}", axum::routing::put(api_insights::label_episode))
        .route("/api/homes/{id}/placements", get(api_insights::list_placements))
        .route("/api/homes/{id}/placements/{kind}/{key}", axum::routing::put(api_insights::save_placement).delete(api_insights::delete_placement))
        .route("/api/tariffs/cre", get(api_get_cre_tariffs))
        .route("/api/health", get(|| async { Json(serde_json::json!({"ok": true})) }))
        .fallback_service(ServeDir::new(&dist_dir).fallback(ServeFile::new(&index_file)))
        .layer(axum::middleware::from_fn(static_cache_headers))
        .layer(CompressionLayer::new())
        .with_state(state);

    let port: u16 = std::env::var("PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(8789);
    let mut addrs: Vec<SocketAddr> = vec![SocketAddr::from(([127, 0, 0, 1], port))];
    if let Some(ts_ip) = detect_tailscale_ipv4() {
        if let Ok(ip) = ts_ip.parse::<std::net::Ipv4Addr>() {
            addrs.push(SocketAddr::from((ip, port)));
        }
    }

    let mut handles = Vec::new();
    for addr in addrs {
        let app_clone = app.clone();
        handles.push(tokio::spawn(async move {
            match tokio::net::TcpListener::bind(addr).await {
                Ok(listener) => {
                    info!("Maison Telemetry listening on http://{addr}");
                    if let Err(e) = axum::serve(listener, app_clone).await {
                        error!("server error on {addr}: {e}");
                    }
                }
                Err(e) => warn!("could not bind {addr}: {e}"),
            }
        }));
    }

    for h in handles {
        let _ = h.await;
    }
}

async fn collector_loop(state: Arc<AppState>) {
    let mut enphase_client = EnphaseClient::new();
    let mut freebox_client = FreeboxClient::new();
    let mut anomaly_engine = AnomalyEngine::new();

    let mut tick: u64 = 0;
    let mut last_freebox = FreeboxData::default();
    let mut last_enphase = EnphaseData::default();
    let mut last_weather: Option<weather::WeatherData> = None;
    let mut last_weather_poll: i64 = 0;
    let mut last_tariff_sync: i64 = 0;
    let mut last_enphase_poll: i64 = 0;
    let mut last_db_write: i64 = 0;
    let mut last_habit = state.latest.read().await.habit.clone();

    loop {
        let sec = state.secrets.read().await.clone();
        let set = state.settings.read().await.clone();
        let now = Utc::now();
        let now_ts = now.timestamp();
        let paris = now.with_timezone(&Paris);

        // Adaptive Envoy-safe cadence (matches Home Assistant enphase_envoy best practice):
        // - 10s when at least one dashboard client is watching SSE
        // - 60s when idle (night/background) -> ~30x less TLS load on Envoy Wi-Fi chip!
        let viewers = state.tx.receiver_count();
        let envoy_interval = if viewers > 0 { 30 } else { 60 };
        let enphase = if last_enphase_poll == 0 || (now_ts - last_enphase_poll) >= envoy_interval {
            last_enphase_poll = now_ts;
            let polled = enphase_client.poll(&sec.envoy_ip, &sec.enphase_token).await;
            last_enphase = polled.clone();
            polled
        } else {
            last_enphase.clone()
        };

        let mut newly_untrusted = Vec::new();
        if tick % 3 == 0 {
            let mut fbx = freebox_client.poll(&sec.freebox_host, &sec.freebox_app_token).await;
            if !fbx.hosts.is_empty() {
                newly_untrusted = state.db.sync_lan_devices(&mut fbx.hosts, now_ts);
                for dev in &newly_untrusted {
                    if let Ok(nid) = state.db.add_notification(
                        "bulle",
                        "network",
                        "alert",
                        &format!("Nouvel appareil sur le Wi-Fi : {}", dev.name),
                        &format!("IP {} · MAC {} ({})", dev.ip, dev.mac, dev.vendor),
                        Some(&dev.mac),
                    ) {
                        if nid > 0 {
                            let st_p = state.clone();
                            tokio::spawn(async move {
                                dispatch_push_for_notification(&st_p, "bulle", nid).await;
                            });
                        }
                    }
                }
                freebox::compute_security_audit(&mut fbx);
                // Auto-discover Envoy IP if DHCP assigned a new address
                if let Some(ev) = fbx.hosts.iter().find(|h| {
                    h.active
                        && !h.ip.is_empty()
                        && ((!sec.envoy_mac.is_empty() && h.mac.eq_ignore_ascii_case(&sec.envoy_mac))
                            || h.name.eq_ignore_ascii_case("envoy"))
                }) {
                    if ev.ip != sec.envoy_ip {
                        warn!("Enphase Envoy moved IP {} -> {}, auto-updating", sec.envoy_ip, ev.ip);
                        let mut w = state.secrets.write().await;
                        w.envoy_ip = ev.ip.clone();
                        let _ = w.save(&state.config_path);
                    }
                }
            }
            last_freebox = fbx;
        }

        // Persist to SQLite ONLY on a fresh non-stale Enphase reading
        if last_enphase_poll == now_ts && now_ts - last_db_write >= 10 && !enphase.stale {
            if let Some(cons_w) = enphase.consumption_w {
                let sample = SampleInput {
                    ts: now_ts,
                    cons_w,
                    prod_w: enphase.production_w.unwrap_or(0.0),
                    net_w: enphase.net_w.unwrap_or(cons_w),
                    voltage_v: enphase.voltage_v,
                    current_a: enphase.current_a,
                    freq_hz: enphase.freq_hz,
                    pf: enphase.power_factor,
                    apparent_va: enphase.apparent_va,
                    fbx_down: last_freebox.connection.as_ref().map(|c| c.rate_down_mbps),
                    fbx_up: last_freebox.connection.as_ref().map(|c| c.rate_up_mbps),
                    fbx_cpu: last_freebox.system.as_ref().and_then(|s| s.temp_cpu),
                    fbx_box: last_freebox.system.as_ref().and_then(|s| s.temp_box),
                    lan_active: last_freebox.hosts.iter().filter(|h| h.active).count() as i64,
                };
                if let Err(e) = state.db.record_sample(&sample) {
                    warn!("sqlite insert error: {e}");
                } else {
                    last_db_write = now_ts;
                }
            }
        }

        // Evaluate smoothed habit & security anomalies every 15s (or immediately on new untrusted MAC)
        if tick % 5 == 0 || !newly_untrusted.is_empty() {
            last_habit = anomaly_engine.evaluate(
                &state.db,
                &set,
                &enphase,
                &last_freebox,
                &newly_untrusted,
                now_ts,
            );
        }

        // Open-Meteo Météo-France AROME refresh every 15 min for primary home
        if last_weather_poll == 0 || (now_ts - last_weather_poll) >= 900 {
            last_weather_poll = now_ts;
            let h_bulle = state.db.get_home("bulle");
            let (city, lat, lon) = h_bulle
                .map(|h| (h.city, h.lat, h.lon))
                .unwrap_or_else(|| ("Grenoble".into(), 45.1885, 5.7245));
            if let Some(w) = weather::fetch_weather(&state.http, &city, lat, lon).await {
                last_weather = Some(w);
            }
        }

        // Official CRE TRV Open Data sync on startup and every 24h
        if last_tariff_sync == 0 || (now_ts - last_tariff_sync) >= 86400 {
            last_tariff_sync = now_ts;
            let cat = tariffs::fetch_cre_tariffs(&state.http).await;
            if cat.live_open_data {
                if let Ok(raw) = serde_json::to_string(&cat) {
                    let _ = state.db.set_kv("cre_trv_cache", &raw);
                }
            }
            if set.auto_sync_tariff && set.tariff_provider != "custom" {
                if let Some(tier) = cat.powers.iter().find(|p| p.kva == set.power_kva).or_else(|| cat.powers.first()) {
                    let mut updated = set.clone();
                    if updated.tariff_mode == "base" {
                        updated.price_hp_eur = tier.base_ttc;
                    } else {
                        updated.price_hp_eur = tier.hp_ttc;
                        updated.price_hc_eur = tier.hc_ttc;
                    }
                    let _ = state.db.save_settings(&updated);
                    *state.settings.write().await = updated;
                }
            }
            *state.cre_tariffs.write().await = cat;
        }

        let set = state.settings.read().await.clone();
        let (price, slot) = set.current_price_for_hour(paris.hour() as u8);
        let net_kw = enphase.net_w.unwrap_or(0.0).max(0.0) / 1000.0;
        let hourly_cost = (net_kw * price * 100.0).round() / 100.0;

        let snap = TelemetrySnapshot {
            ts: now_ts,
            paris_time: paris.format("%H:%M:%S").to_string(),
            tariff_slot: slot.to_string(),
            tariff_eur_kwh: price,
            hourly_cost_eur: hourly_cost,
            enphase,
            freebox: last_freebox.clone(),
            habit: last_habit.clone(),
            active_anomalies: state.db.list_anomalies(false, 20),
            recent_anomalies: state.db.list_anomalies(true, 12),
            lan_events: state.db.list_lan_events(30),
            talon_kw: state.db.query_talon_kw().map(|v| (v * 100.0).round() / 100.0),
            settings: set,
            sources: {
                let (g2_ok, _) = if tick % 10 == 0 {
                    cameras::go2rtc_info(&state.http).await
                } else {
                    (state.latest.read().await.sources.go2rtc_online, None)
                };
                SourcesStatus {
                    enphase_configured: !sec.enphase_token.trim().is_empty(),
                    enphase_ip: sec.envoy_ip.clone(),
                    freebox_paired: !sec.freebox_app_token.trim().is_empty(),
                    freebox_host: sec.freebox_host.clone(),
                    go2rtc_online: g2_ok,
                    cameras_count: state.db.list_cameras().len(),
                    linky_last_import: state
                        .db
                        .get_kv("linky_last_import")
                        .and_then(|v| serde_json::from_str(&v).ok()),
                    enphase_csv_last_import: state
                        .db
                        .get_kv("enphase_csv_last_import")
                        .and_then(|v| serde_json::from_str(&v).ok()),
                }
            },
            weather: last_weather.clone(),
            cre_tariffs: Some(state.cre_tariffs.read().await.clone()),
        };

        if let Ok(json_str) = serde_json::to_string(&snap) {
            let _ = state.tx.send(json_str);
        }
        *state.latest.write().await = snap;

        tick = tick.wrapping_add(1);
        tokio::time::sleep(Duration::from_secs(6)).await;
    }
}

async fn api_overview(State(st): State<Arc<AppState>>, headers: HeaderMap) -> Json<OverviewPayload> {
    let user_email = headers
        .get("cf-access-authenticated-user-email")
        .and_then(|v| v.to_str().ok())
        .map(String::from);
    let snapshot = st.latest.read().await.clone();
    Json(OverviewPayload { snapshot, user_email })
}

async fn api_stream(
    State(st): State<Arc<AppState>>,
) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let initial_json = serde_json::to_string(&*st.latest.read().await).unwrap_or_else(|_| "{}".into());
    let first = stream::once(async move { Ok(Event::default().event("telemetry").data(initial_json)) });

    let rx = st.tx.subscribe();
    let updates = BroadcastStream::new(rx).filter_map(|msg| match msg {
        Ok(data) => Some(Ok(Event::default().event("telemetry").data(data))),
        Err(_) => None,
    });

    Sse::new(first.chain(updates)).keep_alive(KeepAlive::new().interval(Duration::from_secs(15)).text("ping"))
}

async fn api_history(
    State(st): State<Arc<AppState>>,
    Query(q): Query<HistoryQuery>,
) -> Json<HistoryResponse> {
    let range = q.range.as_deref().unwrap_or("24h");
    let set = st.settings.read().await.clone();
    Json(st.db.query_history(range, &set))
}

async fn api_network_history(
    State(st): State<Arc<AppState>>,
    Query(q): Query<HistoryQuery>,
) -> Json<Vec<NetworkHistoryPoint>> {
    let range = q.range.as_deref().unwrap_or("24h");
    Json(st.db.query_network_history(range))
}

async fn api_heatmap(State(st): State<Arc<AppState>>) -> Json<HeatmapResponse> {
    Json(st.db.query_heatmap())
}

async fn api_anomalies(
    State(st): State<Arc<AppState>>,
    Query(q): Query<AnomaliesQuery>,
) -> Json<Vec<AnomalyRecord>> {
    Json(st.db.list_anomalies(q.all.unwrap_or(false), 50))
}

async fn api_ack_anomaly(State(st): State<Arc<AppState>>, Path(id): Path<i64>) -> StatusCode {
    let _ = st.db.ack_anomaly(id);
    StatusCode::NO_CONTENT
}

async fn api_ack_all(State(st): State<Arc<AppState>>) -> StatusCode {
    let _ = st.db.ack_all_anomalies();
    StatusCode::NO_CONTENT
}

async fn api_get_settings(State(st): State<Arc<AppState>>) -> Json<AppSettings> {
    Json(st.settings.read().await.clone())
}

async fn api_put_settings(
    State(st): State<Arc<AppState>>,
    Json(new_settings): Json<AppSettings>,
) -> Result<Json<AppSettings>, StatusCode> {
    st.db.save_settings(&new_settings).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    *st.settings.write().await = new_settings.clone();
    Ok(Json(new_settings))
}

async fn api_update_device(
    State(st): State<Arc<AppState>>,
    Path(mac): Path<String>,
    Json(req): Json<DeviceUpdateReq>,
) -> StatusCode {
    match st.db.update_device(&mac, req.custom_name, req.trusted) {
        Ok(_) => StatusCode::NO_CONTENT,
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR,
    }
}

async fn api_set_enphase_token(
    State(st): State<Arc<AppState>>,
    Json(req): Json<EnphaseTokenReq>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    let mut sec = st.secrets.write().await;
    if !req.token.trim().is_empty() {
        sec.enphase_token = req.token.trim().to_string();
    }
    if let Some(ip) = req.envoy_ip {
        if !ip.trim().is_empty() {
            sec.envoy_ip = ip.trim().to_string();
        }
    }
    sec.save(&st.config_path).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(Json(serde_json::json!({"ok": true})))
}

fn detect_tailscale_ipv4() -> Option<String> {
    let out = std::process::Command::new("tailscale").args(["ip", "-4"]).output().ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout);
    s.lines().map(str::trim).find(|l| l.starts_with("100.")).map(String::from)
}


async fn api_import_linky(
    State(st): State<Arc<AppState>>,
    Json(req): Json<linky::LinkyImportReq>,
) -> Result<Json<linky::LinkyImportSummary>, (StatusCode, Json<serde_json::Value>)> {
    match linky::import_myelectricaldata(&st.db, req).await {
        Ok(summary) => Ok(Json(summary)),
        Err(msg) => Err((StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": msg })))),
    }
}

async fn api_list_cameras(State(st): State<Arc<AppState>>) -> Json<cameras::CamerasOverview> {
    let (go2rtc_online, go2rtc_version) = cameras::go2rtc_info(&st.http).await;
    let cams = st.db.list_cameras();
    let public = cams.iter().map(cameras::to_public).collect();
    Json(cameras::CamerasOverview {
        go2rtc_online,
        go2rtc_version,
        cameras: public,
    })
}

async fn api_create_camera(
    State(st): State<Arc<AppState>>,
    Json(req): Json<cameras::CameraCreateReq>,
) -> Result<Json<cameras::CameraPublic>, (StatusCode, Json<serde_json::Value>)> {
    let name = req.name.trim().to_string();
    let source_url = req.source_url.trim().to_string();
    if name.is_empty() || source_url.is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "Nom et URL du flux requis." })),
        ));
    }
    let id = req
        .id
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| cameras::make_cam_id(&name));
    let cam = db::CameraRecord {
        id: id.clone(),
        name,
        location: req.location.unwrap_or_else(|| "Extérieur".into()).trim().to_string(),
        kind: req.kind.unwrap_or_else(|| "rtsp".into()).trim().to_lowercase(),
        source_url,
        enabled: req.enabled.unwrap_or(true),
        created_at: Utc::now().timestamp(),
    };
    st.db.upsert_camera(&cam).map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": format!("SQLite: {e}") })),
        )
    })?;
    if let Err(e) = cameras::sync_camera_to_go2rtc(&st.http, &cam).await {
        warn!("go2rtc sync warning for {}: {e}", cam.id);
    }
    Ok(Json(cameras::to_public(&cam)))
}

async fn api_delete_camera(
    State(st): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> StatusCode {
    let _ = cameras::delete_camera_from_go2rtc(&st.http, &id).await;
    match st.db.delete_camera(&id) {
        Ok(_) => StatusCode::NO_CONTENT,
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR,
    }
}

async fn api_scan_lan_cameras(State(st): State<Arc<AppState>>) -> Json<cameras::LanScanResponse> {
    let hosts = st.latest.read().await.freebox.hosts.clone();
    Json(cameras::scan_lan_devices(&hosts).await)
}

async fn api_camera_snapshot(
    State(st): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Result<Response, StatusCode> {
    if st.db.get_camera(&id).is_none() {
        return Err(StatusCode::NOT_FOUND);
    }
    cameras::proxy_snapshot(&st.http, &id).await
}

async fn api_camera_mp4(
    State(st): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Result<Response, StatusCode> {
    if st.db.get_camera(&id).is_none() {
        return Err(StatusCode::NOT_FOUND);
    }
    cameras::proxy_stream(&st.http, &id, "mp4").await
}

async fn api_camera_mjpeg(
    State(st): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Result<Response, StatusCode> {
    if st.db.get_camera(&id).is_none() {
        return Err(StatusCode::NOT_FOUND);
    }
    cameras::proxy_stream(&st.http, &id, "mjpeg").await
}


async fn api_list_access_emails(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<access::AccessEmailsResponse>, (StatusCode, Json<serde_json::Value>)> {
    let cur = headers
        .get("cf-access-authenticated-user-email")
        .and_then(|v| v.to_str().ok())
        .map(String::from);
    let sec = st.secrets.read().await.clone();
    match access::list_emails(&st.http, &sec, cur).await {
        Ok(res) => Ok(Json(res)),
        Err(msg) => Err((StatusCode::BAD_GATEWAY, Json(serde_json::json!({ "error": msg })))),
    }
}

async fn api_add_access_email(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<access::EmailAddReq>,
) -> Result<Json<access::AccessEmailsResponse>, (StatusCode, Json<serde_json::Value>)> {
    let cur = headers
        .get("cf-access-authenticated-user-email")
        .and_then(|v| v.to_str().ok())
        .map(String::from);
    let sec = st.secrets.read().await.clone();
    match access::add_email(&st.http, &sec, &req.email, cur).await {
        Ok(res) => Ok(Json(res)),
        Err(msg) => Err((StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": msg })))),
    }
}

async fn api_delete_access_email(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(email): Path<String>,
) -> Result<Json<access::AccessEmailsResponse>, (StatusCode, Json<serde_json::Value>)> {
    let cur = headers
        .get("cf-access-authenticated-user-email")
        .and_then(|v| v.to_str().ok())
        .map(String::from);
    let sec = st.secrets.read().await.clone();
    match access::remove_email(&st.http, &sec, &email, cur).await {
        Ok(res) => Ok(Json(res)),
        Err(msg) => Err((StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": msg })))),
    }
}


async fn api_import_enphase_csv(
    State(st): State<Arc<AppState>>,
    Json(req): Json<enphase_csv::EnphaseCsvReq>,
) -> Result<Json<enphase_csv::EnphaseCsvSummary>, (StatusCode, Json<serde_json::Value>)> {
    match enphase_csv::import_enphase_csv(&st.db, req) {
        Ok(summary) => Ok(Json(summary)),
        Err(msg) => Err((StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": msg })))),
    }
}


fn current_user_email(headers: &HeaderMap) -> Option<String> {
    headers
        .get("cf-access-authenticated-user-email")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
}

async fn api_list_homes(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Json<Vec<homes::HomePublic>> {
    let cur = current_user_email(&headers);
    let has_builtin = st.secrets.read().await.ha_internal_token.clone();
    let rows = st.db.list_homes_for_user(cur.as_deref());
    let out = rows
        .into_iter()
        .map(|(home, my_role, members_count)| {
            let is_primary = home.id == "bulle";
            let ha_configured = (!home.ha_url.trim().is_empty() && !home.ha_token.trim().is_empty()) || !has_builtin.is_empty();
            homes::HomePublic {
                home,
                my_role,
                members_count,
                is_primary,
                ha_configured,
            }
        })
        .collect();
    Json(out)
}

async fn api_create_home(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<homes::HomeCreateReq>,
) -> Result<Json<homes::HomePublic>, (StatusCode, Json<serde_json::Value>)> {
    let name = req.name.trim().to_string();
    if name.is_empty() {
        return Err((StatusCode::BAD_REQUEST, Json(serde_json::json!({"error": "Nom de la maison requis."}))));
    }
    let city_in = req.city.unwrap_or_else(|| "Grenoble".into()).trim().to_string();
    let (mut city_final, mut lat, mut lon) = match weather::geocode_city(&st.http, &city_in).await {
        Some(g) => (g.name, g.lat, g.lon),
        None => (city_in, 45.1885, 5.7245),
    };
    let mut address = req.address.unwrap_or_default().trim().to_string();
    let mut model = None;
    if !address.is_empty() {
        if let Ok(found) = geo::lookup(&st.http, &address).await {
            address = found.point.label.clone();
            lat = found.point.lat;
            lon = found.point.lon;
            if !found.point.city.is_empty() {
                city_final = found.point.city.clone();
            }
            model = found.suggested.map(|i| geo::model_from(&found.buildings[i], &found.buildings));
        }
    }
    let mut id = homes::make_home_slug(&name);
    if st.db.get_home(&id).is_some() {
        id = format!("{}-{}", id, Utc::now().timestamp() % 10000);
    }
    let rec = homes::HomeRecord {
        id: id.clone(),
        name,
        city: city_final,
        lat,
        lon,
        tariff_provider: req.tariff_provider.unwrap_or_else(|| "trv_greenalp".into()),
        power_kva: req.power_kva.unwrap_or(6),
        enphase_ip: req.enphase_ip.unwrap_or_default().trim().to_string(),
        freebox_host: req.freebox_host.unwrap_or_default().trim().to_string(),
        ha_url: req.ha_url.unwrap_or_default().trim().to_string(),
        ha_token: req.ha_token.unwrap_or_default().trim().to_string(),
        created_at: Utc::now().timestamp(),
        address,
        model,
    };
    st.db.upsert_home(&rec).map_err(|e| {
        (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({"error": format!("SQLite: {e}")})))
    })?;
    let fallback_owner = {
        let sec = st.secrets.read().await;
        if sec.owner_email.trim().is_empty() {
            "owner@dari.local".to_string()
        } else {
            sec.owner_email.trim().to_lowercase()
        }
    };
    let creator = current_user_email(&headers).unwrap_or(fallback_owner);
    let _ = st.db.upsert_home_member(&id, &creator, "owner");

    let ha_configured = !rec.ha_url.trim().is_empty() && !rec.ha_token.trim().is_empty();
    Ok(Json(homes::HomePublic {
        home: rec,
        my_role: "owner".into(),
        members_count: 1,
        is_primary: false,
        ha_configured,
    }))
}

async fn api_update_home(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<homes::HomeUpdateReq>,
) -> Result<Json<homes::HomeRecord>, (StatusCode, Json<serde_json::Value>)> {
    let cur = current_user_email(&headers);
    let role = st.db.get_member_role(&id, cur.as_deref()).unwrap_or_default();
    if !homes::can_manage(&role) {
        return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Rôle owner ou admin requis."}))));
    }
    let mut h = st.db.get_home(&id).ok_or_else(|| {
        (StatusCode::NOT_FOUND, Json(serde_json::json!({"error": "Maison introuvable."})))
    })?;
    if let Some(n) = req.name {
        if !n.trim().is_empty() { h.name = n.trim().to_string(); }
    }
    if let Some(c) = req.city {
        let ct = c.trim();
        if !ct.is_empty() && ct != h.city {
            if let Some(g) = weather::geocode_city(&st.http, ct).await {
                h.city = g.name;
                h.lat = g.lat;
                h.lon = g.lon;
            } else {
                h.city = ct.to_string();
            }
        }
    }
    if let Some(tp) = req.tariff_provider { h.tariff_provider = tp; }
    if let Some(kva) = req.power_kva { h.power_kva = kva; }
    if let Some(ip) = req.enphase_ip { h.enphase_ip = ip.trim().to_string(); }
    if let Some(fb) = req.freebox_host { h.freebox_host = fb.trim().to_string(); }
    if let Some(hu) = req.ha_url { h.ha_url = hu.trim().to_string(); }
    if let Some(ht) = req.ha_token { if !ht.trim().is_empty() { h.ha_token = ht.trim().to_string(); } }
    st.db.upsert_home(&h).map_err(|e| {
        (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({"error": format!("SQLite: {e}")})))
    })?;
    Ok(Json(h))
}

async fn api_delete_home(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<StatusCode, (StatusCode, Json<serde_json::Value>)> {
    if id == "bulle" {
        return Err((StatusCode::BAD_REQUEST, Json(serde_json::json!({"error": "Impossible de supprimer la maison principale."}))) );
    }
    let cur = current_user_email(&headers);
    let role = st.db.get_member_role(&id, cur.as_deref()).unwrap_or_default();
    if role != "owner" {
        return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Rôle owner requis pour supprimer une maison."}))));
    }
    st.db.delete_home(&id).map_err(|e| {
        (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({"error": format!("SQLite: {e}")})))
    })?;
    Ok(StatusCode::NO_CONTENT)
}

async fn api_home_weather(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<weather::WeatherData>, StatusCode> {
    if st.db.get_member_role(&id, current_user_email(&headers).as_deref()).is_none() {
        return Err(StatusCode::FORBIDDEN);
    }
    let h = st.db.get_home(&id).ok_or(StatusCode::NOT_FOUND)?;
    weather::fetch_weather(&st.http, &h.city, h.lat, h.lon)
        .await
        .map(Json)
        .ok_or(StatusCode::BAD_GATEWAY)
}

async fn api_list_home_members(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Vec<homes::HomeMember>>, StatusCode> {
    let cur = current_user_email(&headers);
    if st.db.get_member_role(&id, cur.as_deref()).is_none() {
        return Err(StatusCode::FORBIDDEN);
    }
    Ok(Json(st.db.list_home_members(&id)))
}

async fn api_add_home_member(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<homes::HomeMemberReq>,
) -> Result<Json<Vec<homes::HomeMember>>, (StatusCode, Json<serde_json::Value>)> {
    let cur = current_user_email(&headers);
    let my_role = st.db.get_member_role(&id, cur.as_deref()).unwrap_or_default();
    if !homes::can_manage(&my_role) {
        return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Rôle owner ou admin requis."}))));
    }
    let email = req.email.trim().to_lowercase();
    if !email.contains('@') || !email.contains('.') {
        return Err((StatusCode::BAD_REQUEST, Json(serde_json::json!({"error": "Adresse email invalide."}))));
    }
    let role = homes::normalize_role(req.role.as_deref());
    st.db.upsert_home_member(&id, &email, &role).map_err(|e| {
        (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({"error": format!("SQLite: {e}")})))
    })?;
    // Also ensure this email is whitelisted in Cloudflare Access so they can sign in via OTP
    let sec = st.secrets.read().await.clone();
    let _ = access::add_email(&st.http, &sec, &email, cur).await;

    Ok(Json(st.db.list_home_members(&id)))
}

async fn api_remove_home_member(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, email)): Path<(String, String)>,
) -> Result<Json<Vec<homes::HomeMember>>, (StatusCode, Json<serde_json::Value>)> {
    let cur = current_user_email(&headers);
    let my_role = st.db.get_member_role(&id, cur.as_deref()).unwrap_or_default();
    if !homes::can_manage(&my_role) {
        return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Rôle owner ou admin requis."}))));
    }
    if cur.as_deref() == Some(email.trim().to_lowercase().as_str()) {
        return Err((StatusCode::BAD_REQUEST, Json(serde_json::json!({"error": "Impossible de vous retirer vous-même."}))));
    }
    let _ = st.db.remove_home_member(&id, &email);
    Ok(Json(st.db.list_home_members(&id)))
}

async fn api_get_cre_tariffs(State(st): State<Arc<AppState>>) -> Json<tariffs::CreTariffCatalog> {
    Json(st.cre_tariffs.read().await.clone())
}

async fn api_sync_cre_tariffs(State(st): State<Arc<AppState>>) -> Json<tariffs::CreTariffCatalog> {
    let cat = tariffs::fetch_cre_tariffs(&st.http).await;
    if cat.live_open_data {
        if let Ok(raw) = serde_json::to_string(&cat) {
            let _ = st.db.set_kv("cre_trv_cache", &raw);
        }
    }
    let set = st.settings.read().await.clone();
    if set.auto_sync_tariff && set.tariff_provider != "custom" {
        if let Some(tier) = cat.powers.iter().find(|p| p.kva == set.power_kva).or_else(|| cat.powers.first()) {
            let mut updated = set.clone();
            if updated.tariff_mode == "base" {
                updated.price_hp_eur = tier.base_ttc;
            } else {
                updated.price_hp_eur = tier.hp_ttc;
                updated.price_hc_eur = tier.hc_ttc;
            }
            let _ = st.db.save_settings(&updated);
            *st.settings.write().await = updated;
        }
    }
    *st.cre_tariffs.write().await = cat.clone();
    Json(cat)
}


async fn resolve_home_ha(st: &AppState, h: &homes::HomeRecord) -> (String, String, bool) {
    if !h.ha_url.trim().is_empty() && !h.ha_token.trim().is_empty() {
        return (h.ha_url.clone(), h.ha_token.clone(), false);
    }
    let sec = st.secrets.read().await;
    if !sec.ha_internal_url.trim().is_empty() && !sec.ha_internal_token.trim().is_empty() {
        return (sec.ha_internal_url.clone(), sec.ha_internal_token.clone(), true);
    }
    (String::new(), String::new(), false)
}

async fn api_home_ha_overview(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<ha::HaOverview>, StatusCode> {
    let cur = current_user_email(&headers);
    if st.db.get_member_role(&id, cur.as_deref()).is_none() {
        return Err(StatusCode::FORBIDDEN);
    }
    let h = st.db.get_home(&id).ok_or(StatusCode::NOT_FOUND)?;
    let (url, tok, is_builtin) = resolve_home_ha(&st, &h).await;
    let integrations = st.db.list_home_integrations(&id);
    let assignments = st.db.list_entity_assignments();
    Ok(Json(ha::fetch_overview(&st.http, &url, &tok, is_builtin, &id, integrations, &assignments).await))
}

async fn api_home_ha_config(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<ha::HaConfigReq>,
) -> Result<Json<ha::HaTestResult>, (StatusCode, Json<serde_json::Value>)> {
    let cur = current_user_email(&headers);
    let role = st.db.get_member_role(&id, cur.as_deref()).unwrap_or_default();
    if !homes::can_manage(&role) {
        return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Rôle owner ou admin requis."}))));
    }
    let mut h = st.db.get_home(&id).ok_or_else(|| {
        (StatusCode::NOT_FOUND, Json(serde_json::json!({"error": "Maison introuvable."})))
    })?;
    h.ha_url = req.ha_url.trim().to_string();
    if h.ha_url.is_empty() {
        // Empty URL = revert to zero-touch built-in haros HA hub!
        h.ha_token = String::new();
    } else if let Some(tok) = req.ha_token {
        if !tok.trim().is_empty() {
            h.ha_token = tok.trim().to_string();
        }
    }
    st.db.upsert_home(&h).map_err(|e| {
        (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({"error": format!("SQLite: {e}")})))
    })?;
    let (url, tok, _) = resolve_home_ha(&st, &h).await;
    Ok(Json(ha::test_connection(&st.http, &url, &tok).await))
}

async fn api_home_ha_test(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<ha::HaConfigReq>,
) -> Result<Json<ha::HaTestResult>, StatusCode> {
    let cur = current_user_email(&headers);
    if st.db.get_member_role(&id, cur.as_deref()).is_none() {
        return Err(StatusCode::FORBIDDEN);
    }
    let existing_tok = st.db.get_home(&id).map(|h| h.ha_token).unwrap_or_default();
    let tok = req.ha_token.filter(|t| !t.trim().is_empty()).unwrap_or(existing_tok);
    Ok(Json(ha::test_connection(&st.http, &req.ha_url, &tok).await))
}

async fn api_home_ha_service(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<ha::HaServiceReq>,
) -> Result<StatusCode, (StatusCode, Json<serde_json::Value>)> {
    let cur = current_user_email(&headers);
    let role = st.db.get_member_role(&id, cur.as_deref()).unwrap_or_default();
    if !homes::can_manage(&role) {
        return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Rôle owner ou admin requis pour piloter un appareil."}))));
    }
    let h = st.db.get_home(&id).ok_or_else(|| {
        (StatusCode::NOT_FOUND, Json(serde_json::json!({"error": "Maison introuvable."})))
    })?;
    let (url, tok, is_builtin) = resolve_home_ha(&st, &h).await;
    if !req.entity_id.is_empty() {
        let integrations = st.db.list_home_integrations(&id);
        let assignments = st.db.list_entity_assignments();
        if !ha::entity_belongs_to_home(&st.http, &url, &tok, is_builtin, &id, &req.entity_id, &integrations, &assignments).await {
            return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Cet appareil n'appartient pas à cette maison."}))));
        }
    }
    if req.domain == "alarm_control_panel"
        && req.entity_id.to_lowercase().contains("blink")
        && matches!(req.service.as_str(), "alarm_arm_away" | "alarm_disarm")
    {
        let want_arm = req.service == "alarm_arm_away";
        return match ha::arm_blink_verified(&st.http, &url, &tok, &req.entity_id, want_arm).await {
            Ok(armed) => {
                info!("Blink verified {} on {} (armed={armed})", req.service, req.entity_id);
                Ok(StatusCode::NO_CONTENT)
            }
            Err(msg) => Err((StatusCode::BAD_GATEWAY, Json(serde_json::json!({"error": msg})))),
        };
    }
    match ha::call_service(&st.http, &url, &tok, &req).await {
        Ok(_) => Ok(StatusCode::NO_CONTENT),
        Err(msg) => Err((StatusCode::BAD_GATEWAY, Json(serde_json::json!({"error": msg})))),
    }
}

async fn api_home_ha_camera(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, entity_id)): Path<(String, String)>,
) -> Result<Response, StatusCode> {
    let cur = current_user_email(&headers);
    if st.db.get_member_role(&id, cur.as_deref()).is_none() {
        return Err(StatusCode::FORBIDDEN);
    }
    let h = st.db.get_home(&id).ok_or(StatusCode::NOT_FOUND)?;
    let (url, tok, is_builtin) = resolve_home_ha(&st, &h).await;
    let integrations = st.db.list_home_integrations(&id);
    let assignments = st.db.list_entity_assignments();
    if !ha::entity_belongs_to_home(&st.http, &url, &tok, is_builtin, &id, &entity_id, &integrations, &assignments).await {
        return Err(StatusCode::FORBIDDEN);
    }
    let inm = headers.get(axum::http::header::IF_NONE_MATCH).and_then(|v| v.to_str().ok());
    ha::proxy_camera_snapshot(&st.http, &url, &tok, &entity_id, inm).await
}

async fn api_home_ha_camera_live(
    st: &Arc<AppState>,
    headers: &HeaderMap,
    id: &str,
    entity_id: &str,
    fmt: &str,
) -> Result<Response, StatusCode> {
    let cur = current_user_email(headers);
    if st.db.get_member_role(id, cur.as_deref()).is_none() {
        return Err(StatusCode::FORBIDDEN);
    }
    let h = st.db.get_home(id).ok_or(StatusCode::NOT_FOUND)?;
    let (url, tok, is_builtin) = resolve_home_ha(st, &h).await;
    let integrations = st.db.list_home_integrations(id);
    let assignments = st.db.list_entity_assignments();
    if !ha::entity_belongs_to_home(&st.http, &url, &tok, is_builtin, id, entity_id, &integrations, &assignments).await {
        return Err(StatusCode::FORBIDDEN);
    }
    ha::proxy_blink_live(&st.stream_http, &url, &tok, entity_id, fmt).await
}

async fn api_home_ha_camera_live_mp4(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, entity_id)): Path<(String, String)>,
) -> Result<Response, StatusCode> {
    api_home_ha_camera_live(&st, &headers, &id, &entity_id, "mp4").await
}

async fn api_home_ha_camera_live_mjpeg(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, entity_id)): Path<(String, String)>,
) -> Result<Response, StatusCode> {
    api_home_ha_camera_live(&st, &headers, &id, &entity_id, "mjpeg").await
}

fn internal_blink_key() -> &'static str {
    static KEY: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    KEY.get_or_init(|| {
        let mut buf = [0u8; 24];
        if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
            use std::io::Read;
            let _ = f.read_exact(&mut buf);
        }
        buf.iter().map(|b| format!("{b:02x}")).collect()
    })
}

fn ct_eq(a: &str, b: &str) -> bool {
    if a.len() != b.len() { return false; }
    a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

#[derive(Deserialize)]
struct InternalBlinkQuery {
    k: String,
    #[serde(default)]
    q: Option<String>,
}

#[derive(Deserialize, Default)]
struct MseStreamQuery {
    #[serde(default)]
    q: Option<String>,
}

/// Strictly loopback-only MPEG-TS feed for local `go2rtc` (keeps HA token out of go2rtc & spaces out of stream src).
async fn api_internal_blink_ts(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, entity_id)): Path<(String, String)>,
    Query(q): Query<InternalBlinkQuery>,
) -> Result<Response, StatusCode> {
    if headers.contains_key("cf-ray") || headers.contains_key("cf-connecting-ip") || headers.contains_key("x-forwarded-for") {
        return Err(StatusCode::FORBIDDEN);
    }
    let host = headers.get("host").and_then(|v| v.to_str().ok()).unwrap_or("");
    if !host.starts_with("127.0.0.1:") && !host.starts_with("localhost:") {
        return Err(StatusCode::FORBIDDEN);
    }
    if !ct_eq(&q.k, internal_blink_key()) {
        return Err(StatusCode::FORBIDDEN);
    }
    let h = st.db.get_home(&id).ok_or(StatusCode::NOT_FOUND)?;
    let (url, tok, is_builtin) = resolve_home_ha(&st, &h).await;
    let integrations = st.db.list_home_integrations(&id);
    let assignments = st.db.list_entity_assignments();
    if !ha::entity_belongs_to_home(&st.http, &url, &tok, is_builtin, &id, &entity_id, &integrations, &assignments).await {
        return Err(StatusCode::FORBIDDEN);
    }
    let qual = match q.q.as_deref() { Some("sd") => "sd", Some("eco") => "eco", _ => "hd" };
    ha::proxy_blink_live_q(&st.stream_http, &url, &tok, &entity_id, "ts", qual).await
}

/// Authenticated WebSocket MSE/WebRTC bridge for Blink cameras backed by local `go2rtc`.
async fn api_home_ha_camera_mse(
    ws: axum::extract::ws::WebSocketUpgrade,
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, entity_id)): Path<(String, String)>,
    Query(mq): Query<MseStreamQuery>,
) -> Response {
    let cur = current_user_email(&headers);
    if st.db.get_member_role(&id, cur.as_deref()).is_none() {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Some(h) = st.db.get_home(&id) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let (url, tok, is_builtin) = resolve_home_ha(&st, &h).await;
    let integrations = st.db.list_home_integrations(&id);
    let assignments = st.db.list_entity_assignments();
    if !ha::entity_belongs_to_home(&st.http, &url, &tok, is_builtin, &id, &entity_id, &integrations, &assignments).await {
        return StatusCode::FORBIDDEN.into_response();
    }
    let clean_home: String = id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_').collect();
    let clean_slug: String = entity_id.trim_start_matches("camera.").chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_').collect();
    if clean_home.is_empty() || clean_slug.is_empty() {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let qual = match mq.q.as_deref() { Some("sd") => "sd", Some("eco") => "eco", _ => "hd" };
    let stream_name = if qual == "hd" {
        format!("dari_{clean_home}_{clean_slug}")
    } else {
        format!("dari_{clean_home}_{clean_slug}_{qual}")
    };
    let listen_port = std::env::var("MAISON_PORT").ok().and_then(|s| s.parse::<u16>().ok()).unwrap_or(8789);
    let source_url = if qual == "hd" {
        format!(
            "http://127.0.0.1:{listen_port}/_internal/blink/{clean_home}/camera.{clean_slug}?k={}",
            internal_blink_key()
        )
    } else {
        format!(
            "http://127.0.0.1:{listen_port}/_internal/blink/{clean_home}/camera.{clean_slug}?k={}&q={qual}",
            internal_blink_key()
        )
    };
    let http = st.http.clone();
    ws.on_upgrade(move |socket| ha::bridge_go2rtc_ws(socket, http, stream_name, source_url))
}

#[derive(Deserialize, Default)]
struct CamRefreshQuery {
    #[serde(default)]
    save: bool,
}

async fn api_home_ha_camera_refresh(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, entity_id)): Path<(String, String)>,
    Query(q): Query<CamRefreshQuery>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let cur = current_user_email(&headers);
    let role = st.db.get_member_role(&id, cur.as_deref()).unwrap_or_default();
    if !homes::can_manage(&role) {
        return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Rôle owner ou admin requis."}))));
    }
    let h = st.db.get_home(&id).ok_or_else(|| {
        (StatusCode::NOT_FOUND, Json(serde_json::json!({"error": "Maison introuvable."})))
    })?;
    let (url, tok, is_builtin) = resolve_home_ha(&st, &h).await;
    let integrations = st.db.list_home_integrations(&id);
    let assignments = st.db.list_entity_assignments();
    if !ha::entity_belongs_to_home(&st.http, &url, &tok, is_builtin, &id, &entity_id, &integrations, &assignments).await {
        return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Caméra non autorisée pour cette maison."}))));
    }
    ha::invalidate_snap_cache(&entity_id);
    let mut jpg_fast = ha::fetch_blink_live_frame(&st.http, &url, &tok, &entity_id).await;
    let triggered = if jpg_fast.is_none() {
        let ok = ha::trigger_blink_camera(&st.http, &url, &tok, &entity_id).await.is_ok();
        if ok { tokio::time::sleep(Duration::from_millis(2500)).await; }
        ok
    } else {
        true
    };
    let mut detections: Vec<frigate::YoloxDetection> = Vec::new();
    let mut ms: u64 = 0;
    let mut notif_id: Option<i64> = None;
    if jpg_fast.is_none() {
        jpg_fast = ha::fetch_camera_snapshot_bytes(&st.http, &url, &tok, &entity_id).await;
    }
    if let Some(jpg) = jpg_fast {
        if let Some(yres) = frigate::classify_snapshot_yolox(&st.http, &jpg, 0.42).await {
            ms = yres.ms;
            detections = yres.detections;
            if q.save && !detections.is_empty() {
                let top = &detections[0];
                let (title, sev) = frigate::format_yolox_hit_fr(top);
                let summary = detections
                    .iter()
                    .take(3)
                    .map(|d| format!("{} {:.0} %", d.label_fr, d.score * 100.0))
                    .collect::<Vec<_>>()
                    .join(", ");
                let detail = format!("{} · scan IA manuel ({summary})", entity_id.trim_start_matches("camera."));
                if let Ok(nid) = st.db.add_notification(&id, "camera", sev, &title, &detail, Some(&entity_id)) {
                    let base_dir = st.config_path.parent().unwrap_or(std::path::Path::new(".")).join("events").join(&id);
                    let _ = std::fs::create_dir_all(&base_dir);
                    let jpg_dest = base_dir.join(format!("{nid}.jpg"));
                    let out_bytes = yres.annotated_jpg.as_deref().unwrap_or(&jpg);
                    let meta_s = frigate::build_notif_meta(&detections, yres.frame_motion_pct, None, None);
                    let _ = st.db.set_notification_meta(nid, &meta_s);
                    if std::fs::write(&jpg_dest, out_bytes).is_ok() {
                        let _ = st.db.set_notification_image(nid, &jpg_dest.to_string_lossy());
                    }
                    emit_cam_event(&st, &id, serde_json::json!({
                        "kind": "new", "id": nid, "entity_id": entity_id,
                        "title": title, "detail": detail, "severity": sev,
                        "has_image": true, "has_video": false, "ts": Utc::now().timestamp(),
                    }));
                    notif_id = Some(nid);
                }
            }
        }
    }
    Ok(Json(serde_json::json!({
        "ok": true,
        "triggered": triggered,
        "detections": detections,
        "ms": ms,
        "notif_id": notif_id,
    })))
}

async fn api_home_ha_camera_record(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, entity_id)): Path<(String, String)>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let cur = current_user_email(&headers);
    let role = st.db.get_member_role(&id, cur.as_deref()).unwrap_or_default();
    if !homes::can_manage(&role) {
        return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Rôle owner ou admin requis."}))));
    }
    let h = st.db.get_home(&id).ok_or_else(|| {
        (StatusCode::NOT_FOUND, Json(serde_json::json!({"error": "Maison introuvable."})))
    })?;
    let (url, tok, is_builtin) = resolve_home_ha(&st, &h).await;
    let integrations = st.db.list_home_integrations(&id);
    let assignments = st.db.list_entity_assignments();
    if !ha::entity_belongs_to_home(&st.http, &url, &tok, is_builtin, &id, &entity_id, &integrations, &assignments).await {
        return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Caméra non autorisée pour cette maison."}))));
    }
    match ha::record_blink_camera(&st.http, &url, &tok, &entity_id).await {
        Ok(_) => {
            // Asynchronously fetch & archive the newly recorded Blink clip + YOLOX snapshot (~14s after record)
            let st_bg = st.clone();
            let id_bg = id.clone();
            let eid_bg = entity_id.clone();
            let u_bg = url.clone();
            let t_bg = tok.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_secs(14)).await;
                ha::update_entity(&st_bg.http, &u_bg, &t_bg, &eid_bg).await;
                tokio::time::sleep(Duration::from_secs(2)).await;
                let base_dir = st_bg.config_path.parent().unwrap_or(std::path::Path::new(".")).join("events").join(&id_bg);
                let _ = std::fs::create_dir_all(&base_dir);
                let tmp_mp4 = base_dir.join(format!("tmp_{}.mp4", chrono::Utc::now().timestamp_millis()));
                let got_vid = ha::save_blink_video(&st_bg.http, &u_bg, &t_bg, &eid_bg, &tmp_mp4).await;
                let jpg_opt = ha::fetch_camera_snapshot_bytes(&st_bg.http, &u_bg, &t_bg, &eid_bg).await;
                if got_vid || jpg_opt.is_some() {
                    let cam_lbl = eid_bg.trim_start_matches("camera.").replace('_', " ");
                    let mut title = "Clip enregistré".to_string();
                    let mut sev = "info";
                    let mut detail = format!("{cam_lbl} · enregistrement manuel Blink");
                    let mut final_jpg = jpg_opt.clone();
                    let mut meta_rec: Option<String> = None;
                    if let Some(ref raw_j) = jpg_opt {
                        if let Some(yres) = frigate::classify_snapshot_yolox(&st_bg.http, raw_j, 0.42).await {
                            if let Some(ann) = yres.annotated_jpg { final_jpg = Some(ann); }
                            if let Some(top) = yres.detections.first() {
                                let (nt, ns) = frigate::format_yolox_hit_fr(top);
                                title = nt;
                                sev = ns;
                                let sum = yres.detections.iter().take(3)
                                    .map(|d| format!("{} {:.0} %", d.label_fr, d.score * 100.0))
                                    .collect::<Vec<_>>()
                                    .join(", ");
                                detail = format!("{cam_lbl} · clip Blink + IA ({sum})");
                                meta_rec = Some(frigate::build_notif_meta(&yres.detections, yres.frame_motion_pct, None, None));
                            }
                        }
                    }
                    if let Ok(nid) = st_bg.db.add_notification(&id_bg, "camera", sev, &title, &detail, Some(&eid_bg)) {
                        if let Some(ref ms) = meta_rec { let _ = st_bg.db.set_notification_meta(nid, ms); }
                        if let Some(jb) = final_jpg {
                            let jp = base_dir.join(format!("{nid}.jpg"));
                            if std::fs::write(&jp, &jb).is_ok() {
                                let _ = st_bg.db.set_notification_image(nid, &jp.to_string_lossy());
                            }
                        }
                        if got_vid {
                            let mp = base_dir.join(format!("{nid}.mp4"));
                            if std::fs::rename(&tmp_mp4, &mp).is_ok() {
                                let _ = st_bg.db.set_notification_video(nid, &mp.to_string_lossy());
                            }
                        }
                        info!("Archived manual Blink clip notif #{nid} [{id_bg}] (video={got_vid})");
                    } else {
                        let _ = std::fs::remove_file(&tmp_mp4);
                    }
                }
            });
            Ok(Json(serde_json::json!({"ok": true, "archiving": true})))
        }
        Err(msg) => Err((StatusCode::BAD_GATEWAY, Json(serde_json::json!({"error": msg})))),
    }
}

async fn api_home_ha_flow_start(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<ha::HaFlowStartReq>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let cur = current_user_email(&headers);
    let role = st.db.get_member_role(&id, cur.as_deref()).unwrap_or_default();
    if !homes::can_manage(&role) {
        return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Rôle owner ou admin requis."}))));
    }
    let h = st.db.get_home(&id).ok_or_else(|| {
        (StatusCode::NOT_FOUND, Json(serde_json::json!({"error": "Maison introuvable."})))
    })?;
    let (url, tok, _) = resolve_home_ha(&st, &h).await;
    match ha::start_flow(&st.http, &url, &tok, &req.handler).await {
        Ok(v) => Ok(Json(v)),
        Err(msg) => Err((StatusCode::BAD_GATEWAY, Json(serde_json::json!({"error": msg})))),
    }
}

async fn api_home_ha_flow_submit(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, flow_id)): Path<(String, String)>,
    Json(payload): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let cur = current_user_email(&headers);
    let role = st.db.get_member_role(&id, cur.as_deref()).unwrap_or_default();
    if !homes::can_manage(&role) {
        return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Rôle owner ou admin requis."}))));
    }
    let h = st.db.get_home(&id).ok_or_else(|| {
        (StatusCode::NOT_FOUND, Json(serde_json::json!({"error": "Maison introuvable."})))
    })?;
    let (url, tok, _) = resolve_home_ha(&st, &h).await;
    match ha::submit_flow(&st.http, &url, &tok, &flow_id, payload).await {
        Ok(v) => {
            if v.get("type").and_then(|s| s.as_str()) == Some("create_entry") {
                if let Some(entry_id) = v.pointer("/result/entry_id").and_then(|s| s.as_str()) {
                    let domain = v
                        .pointer("/result/domain")
                        .or_else(|| v.get("handler"))
                        .and_then(|s| s.as_str())
                        .unwrap_or("integration")
                        .to_string();
                    let title = v
                        .pointer("/result/title")
                        .or_else(|| v.get("title"))
                        .and_then(|s| s.as_str())
                        .unwrap_or(&domain)
                        .to_string();
                    let _ = st.db.upsert_home_integration(&ha::HomeIntegration {
                        entry_id: entry_id.to_string(),
                        home_id: id,
                        domain,
                        title,
                        created_at: Utc::now().timestamp(),
                    });
                }
            }
            Ok(Json(v))
        }
        Err(msg) => Err((StatusCode::BAD_GATEWAY, Json(serde_json::json!({"error": msg})))),
    }
}

async fn api_home_ha_flow_abort(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, flow_id)): Path<(String, String)>,
) -> StatusCode {
    let cur = current_user_email(&headers);
    if st.db.get_member_role(&id, cur.as_deref()).is_none() {
        return StatusCode::FORBIDDEN;
    }
    if let Some(h) = st.db.get_home(&id) {
        let (url, tok, _) = resolve_home_ha(&st, &h).await;
        ha::abort_flow(&st.http, &url, &tok, &flow_id).await;
    }
    StatusCode::NO_CONTENT
}

async fn api_home_ha_reload_integration(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, entry_id)): Path<(String, String)>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let cur = current_user_email(&headers);
    let role = st.db.get_member_role(&id, cur.as_deref()).unwrap_or_default();
    if !homes::can_manage(&role) {
        return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Rôle owner ou admin requis."}))));
    }
    let h = st.db.get_home(&id).ok_or_else(|| {
        (StatusCode::NOT_FOUND, Json(serde_json::json!({"error": "Maison introuvable."})))
    })?;
    let owned = st.db.list_home_integrations(&id).iter().any(|i| i.entry_id == entry_id);
    if !owned {
        return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Intégration non rattachée à cette maison."}))));
    }
    let (url, tok, _) = resolve_home_ha(&st, &h).await;
    ha::reload_entry(&st.http, &url, &tok, &entry_id)
        .await
        .map_err(|e| (StatusCode::BAD_GATEWAY, Json(serde_json::json!({"error": e}))))?;
    Ok(Json(serde_json::json!({ "ok": true, "entry_id": entry_id })))
}

async fn api_home_ha_delete_integration(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, entry_id)): Path<(String, String)>,
) -> Result<StatusCode, (StatusCode, Json<serde_json::Value>)> {
    let cur = current_user_email(&headers);
    let role = st.db.get_member_role(&id, cur.as_deref()).unwrap_or_default();
    if !homes::can_manage(&role) {
        return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Rôle owner ou admin requis."}))));
    }
    let h = st.db.get_home(&id).ok_or_else(|| {
        (StatusCode::NOT_FOUND, Json(serde_json::json!({"error": "Maison introuvable."})))
    })?;
    let (url, tok, _) = resolve_home_ha(&st, &h).await;
    let _ = ha::delete_entry(&st.http, &url, &tok, &entry_id).await;
    let _ = st.db.delete_home_integration(&id, &entry_id);
    Ok(StatusCode::NO_CONTENT)
}


async fn api_update_home_member(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, old_email)): Path<(String, String)>,
    Json(req): Json<homes::HomeMemberUpdateReq>,
) -> Result<Json<Vec<homes::HomeMember>>, (StatusCode, Json<serde_json::Value>)> {
    let cur = current_user_email(&headers);
    let my_role = st.db.get_member_role(&id, cur.as_deref()).unwrap_or_default();
    if !homes::can_manage(&my_role) {
        return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Rôle owner ou admin requis."}))));
    }
    let clean_new = match req.new_email {
        Some(ref e) if !e.trim().is_empty() => {
            let em = e.trim().to_lowercase();
            if !em.contains('@') || !em.contains('.') {
                return Err((StatusCode::BAD_REQUEST, Json(serde_json::json!({"error": "Nouvelle adresse email invalide."}))));
            }
            Some(em)
        }
        _ => None,
    };
    let clean_role = req.role.as_deref().map(|r| homes::normalize_role(Some(r)));
    if cur.as_deref() == Some(old_email.trim().to_lowercase().as_str()) {
        if let Some(ref nr) = clean_role {
            if nr != "owner" {
                let owners = st.db.list_home_members(&id).iter().filter(|m| m.role == "owner").count();
                if owners <= 1 {
                    return Err((StatusCode::BAD_REQUEST, Json(serde_json::json!({"error": "Impossible de rétrograder le dernier Owner."}))));
                }
            }
        }
    }
    st.db
        .update_home_member(&id, &old_email, clean_new.as_deref(), clean_role.as_deref())
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({"error": format!("SQLite: {e}")}))))?;

    if let Some(ref em) = clean_new {
        if em != &old_email.trim().to_lowercase() {
            let sec = st.secrets.read().await.clone();
            let _ = access::add_email(&st.http, &sec, em, cur).await;
        }
    }
    Ok(Json(st.db.list_home_members(&id)))
}


/// Hashed bundles never change; the HTML shell is revalidated so a deploy shows up on the next load.
async fn static_cache_headers(req: axum::extract::Request, next: axum::middleware::Next) -> Response {
    let path = req.uri().path().to_owned();
    let mut res = next.run(req).await;
    if path.starts_with("/api/") {
        return res;
    }
    let is_html = res
        .headers()
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.starts_with("text/html"));
    let immutable = path.starts_with("/assets/") && res.status() == StatusCode::OK && !is_html;
    let policy = if immutable { "public, max-age=31536000, immutable" } else { "no-cache" };
    res.headers_mut().insert(axum::http::header::CACHE_CONTROL, axum::http::HeaderValue::from_static(policy));
    res
}

/* ── Energy history (per home; telemetry only exists for the primary home) ── */

#[derive(Deserialize)]
struct EnergySeriesQuery {
    from: Option<i64>,
    to: Option<i64>,
    step: Option<String>,
}

#[derive(Deserialize)]
struct EnergyCompareQuery {
    unit: Option<String>,
    a: Option<String>,
    #[serde(rename = "ref")]
    reference: Option<String>,
    b: Option<String>,
}

type ApiError = (StatusCode, Json<serde_json::Value>);

fn api_err(code: StatusCode, msg: &str) -> ApiError {
    (code, Json(serde_json::json!({ "error": msg })))
}

/// Ok(true) when the caller is a member of a home that owns energy telemetry.
fn energy_access(st: &AppState, headers: &HeaderMap, id: &str) -> Result<bool, ApiError> {
    let cur = current_user_email(headers);
    if st.db.get_member_role(id, cur.as_deref()).is_none() {
        return Err(api_err(StatusCode::FORBIDDEN, "Accès refusé à cette maison."));
    }
    if st.db.get_home(id).is_none() {
        return Err(api_err(StatusCode::NOT_FOUND, "Maison introuvable."));
    }
    Ok(id == "bulle")
}

/* ── Building model from the home address ── */

#[derive(Deserialize)]
struct ModelLookupReq {
    address: String,
}

#[derive(Deserialize)]
struct ModelSaveReq {
    address: String,
    #[serde(default)]
    city: String,
    lat: f64,
    lon: f64,
    building: Option<geo::Building>,
    #[serde(default)]
    buildings: Vec<geo::Building>,
}

fn manage_guard(st: &AppState, headers: &HeaderMap, id: &str) -> Result<homes::HomeRecord, ApiError> {
    let role = st.db.get_member_role(id, current_user_email(headers).as_deref()).unwrap_or_default();
    if !homes::can_manage(&role) {
        return Err(api_err(StatusCode::FORBIDDEN, "Rôle owner ou admin requis."));
    }
    st.db.get_home(id).ok_or_else(|| api_err(StatusCode::NOT_FOUND, "Maison introuvable."))
}

async fn api_lookup_home_model(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<ModelLookupReq>,
) -> Result<Json<geo::Lookup>, ApiError> {
    manage_guard(&st, &headers, &id)?;
    geo::lookup(&st.http, &req.address).await.map(Json).map_err(|e| api_err(StatusCode::BAD_GATEWAY, &e))
}

async fn api_save_home_model(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<ModelSaveReq>,
) -> Result<Json<homes::HomeRecord>, ApiError> {
    let mut h = manage_guard(&st, &headers, &id)?;
    let in_range = (-90.0..=90.0).contains(&req.lat) && (-180.0..=180.0).contains(&req.lon);
    if !in_range || req.address.trim().is_empty() || req.buildings.len() > 80 {
        return Err(api_err(StatusCode::BAD_REQUEST, "Adresse ou position invalide."));
    }
    for b in req.building.iter().chain(req.buildings.iter()) {
        geo::validate(b).map_err(|e| api_err(StatusCode::BAD_REQUEST, &e))?;
    }
    h.address = req.address.trim().to_string();
    h.lat = req.lat;
    h.lon = req.lon;
    if !req.city.trim().is_empty() {
        h.city = req.city.trim().to_string();
    }
    h.model = req.building.as_ref().map(|b| geo::model_from(b, &req.buildings));
    st.db
        .upsert_home(&h)
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, &format!("SQLite: {e}")))?;
    Ok(Json(h))
}

fn primary_role(st: &AppState, headers: &HeaderMap) -> Result<String, ApiError> {
    st.db
        .get_member_role("bulle", current_user_email(headers).as_deref())
        .ok_or_else(|| api_err(StatusCode::FORBIDDEN, "Accès réservé aux membres de Bulle."))
}

async fn primary_member_guard(
    State(st): State<Arc<AppState>>,
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> Result<Response, ApiError> {
    let role = primary_role(&st, req.headers())?;
    let read_only = matches!(*req.method(), axum::http::Method::GET | axum::http::Method::HEAD);
    if !read_only && !homes::can_manage(&role) {
        return Err(api_err(StatusCode::FORBIDDEN, "Rôle owner ou admin requis."));
    }
    Ok(next.run(req).await)
}

async fn primary_admin_guard(
    State(st): State<Arc<AppState>>,
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> Result<Response, ApiError> {
    if !homes::can_manage(&primary_role(&st, req.headers())?) {
        return Err(api_err(StatusCode::FORBIDDEN, "Rôle owner ou admin requis."));
    }
    Ok(next.run(req).await)
}

/// Daily outdoor temperatures at the primary home over the last two years and a half.
fn primary_temps(st: &AppState, now: i64) -> std::collections::HashMap<chrono::NaiveDate, f64> {
    let today = energy::today_paris(now);
    st.db.get_home("bulle").map_or_else(Default::default, |h| climate::temps(&st.db, h.lat, h.lon, today - chrono::Duration::days(900), today))
}

fn energy_unavailable() -> Response {
    Json(serde_json::json!({ "available": false })).into_response()
}

fn parse_day(s: &str) -> Result<chrono::NaiveDate, ApiError> {
    chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d").map_err(|_| api_err(StatusCode::BAD_REQUEST, "Date attendue au format AAAA-MM-JJ."))
}

async fn api_geg_periods(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Vec<geg::Period>>, ApiError> {
    let _ = energy_access(&st, &headers, &id)?;
    st.db.geg_periods(&id)
        .map(Json)
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Lecture des relevés impossible."))
}

async fn api_import_geg_periods(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<geg::ImportRequest>,
) -> Result<Json<Vec<geg::Period>>, ApiError> {
    manage_guard(&st, &headers, &id)?;
    let periods = req.into_periods().map_err(|err| api_err(StatusCode::BAD_REQUEST, &err))?;
    let imported = st.db.import_geg_periods(&id, &periods)
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Import des relevés impossible."))?;
    if !imported {
        return Err(api_err(StatusCode::CONFLICT, "Les périodes chevauchent des relevés existants ou le logement a été supprimé."));
    }
    st.db.geg_periods(&id)
        .map(Json)
        .map_err(|_| api_err(StatusCode::INTERNAL_SERVER_ERROR, "Lecture des relevés impossible."))
}

async fn api_energy_summary(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    if !energy_access(&st, &headers, &id)? {
        return Ok(energy_unavailable());
    }
    let set = st.settings.read().await.clone();
    let now = Utc::now().timestamp();
    Ok(Json(energy::summary(&st.db, &set, now, &primary_temps(&st, now))).into_response())
}

async fn api_energy_series(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(q): Query<EnergySeriesQuery>,
) -> Result<Response, ApiError> {
    if !energy_access(&st, &headers, &id)? {
        return Ok(energy_unavailable());
    }
    let now = Utc::now().timestamp();
    let to = q.to.unwrap_or(now);
    let from = q.from.unwrap_or(to - 86400);
    if from >= to || to - from > 6 * 366 * 86400 {
        return Err(api_err(StatusCode::BAD_REQUEST, "Fenêtre de temps invalide."));
    }
    let step = match q.step.as_deref() {
        None | Some("auto") => None,
        Some(s) => Some(energy::Step::parse(s).ok_or_else(|| api_err(StatusCode::BAD_REQUEST, "Pas inconnu (5m, 1h, 1d, 1mo, auto)."))?),
    };
    let set = st.settings.read().await.clone();
    Ok(Json(energy::series(&st.db, &set, from, to, step, now)).into_response())
}

async fn api_energy_compare(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(q): Query<EnergyCompareQuery>,
) -> Result<Response, ApiError> {
    if !energy_access(&st, &headers, &id)? {
        return Ok(energy_unavailable());
    }
    let now = Utc::now().timestamp();
    let unit = energy::Unit::parse(q.unit.as_deref().unwrap_or("month"))
        .ok_or_else(|| api_err(StatusCode::BAD_REQUEST, "Unité inconnue (day, week, month, year)."))?;
    let a_day = match q.a.as_deref() {
        Some(s) => parse_day(s)?,
        None => energy::today_paris(now),
    };
    let a_start = energy::period_start(unit, a_day);
    let reference = q.reference.as_deref().unwrap_or("yoy");
    let b_start = match reference {
        "yoy" => energy::reference_start(unit, a_start, energy::RefKind::Yoy),
        "prev" => energy::reference_start(unit, a_start, energy::RefKind::Prev),
        "custom" => {
            let b = q.b.as_deref().ok_or_else(|| api_err(StatusCode::BAD_REQUEST, "Paramètre b requis."))?;
            energy::period_start(unit, parse_day(b)?)
        }
        _ => return Err(api_err(StatusCode::BAD_REQUEST, "Référence inconnue (yoy, prev, custom).")),
    };
    let set = st.settings.read().await.clone();
    let temps = primary_temps(&st, now);
    Ok(Json(energy::comparison(&st.db, &set, unit, reference, a_start, b_start, now, &temps)).into_response())
}


fn gen_invite_token(home_id: &str, email: &str) -> String {
    use sha1::{Digest, Sha1};
    let mut h = Sha1::new();
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    h.update(format!("{home_id}:{email}:{nanos}:dari-inv"));
    let full = hex::encode(h.finalize());
    full[..16].to_string()
}

async fn api_create_invite(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<homes::HomeMemberReq>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let cur = current_user_email(&headers);
    let my_role = st.db.get_member_role(&id, cur.as_deref()).unwrap_or_default();
    if !homes::can_manage(&my_role) {
        return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Rôle owner ou admin requis."}))));
    }
    let email = req.email.trim().to_lowercase();
    if !email.contains('@') || !email.contains('.') {
        return Err((StatusCode::BAD_REQUEST, Json(serde_json::json!({"error": "Adresse email invalide."}))));
    }
    let h = st.db.get_home(&id).ok_or_else(|| {
        (StatusCode::NOT_FOUND, Json(serde_json::json!({"error": "Maison introuvable."})))
    })?;
    let role = homes::normalize_role(req.role.as_deref());

    // Ensure member is added to home & whitelisted in Cloudflare Access OTP
    let _ = st.db.upsert_home_member(&id, &email, &role);
    let sec = st.secrets.read().await.clone();
    let _ = access::add_email(&st.http, &sec, &email, cur.clone()).await;

    let inviter_email = cur.unwrap_or_else(|| {
        if sec.owner_email.trim().is_empty() {
            "owner@dari.local".to_string()
        } else {
            sec.owner_email.trim().to_lowercase()
        }
    });
    let inviter_name = homes::inviter_display_name(&inviter_email);
    let token = gen_invite_token(&id, &email);
    let inv = homes::HomeInvite {
        token: token.clone(),
        home_id: h.id.clone(),
        home_name: h.name.clone(),
        city: h.city.clone(),
        email: email.clone(),
        role: role.clone(),
        invited_by: inviter_email,
        inviter_name: inviter_name.clone(),
        created_at: Utc::now().timestamp(),
        accepted_at: None,
    };
    st.db.create_invite(&inv).map_err(|e| {
        (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({"error": format!("SQLite: {e}")})))
    })?;

    let default_host = sec
        .public_base_url
        .trim()
        .trim_start_matches("https://")
        .trim_start_matches("http://")
        .trim_end_matches('/');
    let host = headers
        .get("host")
        .and_then(|v| v.to_str().ok())
        .unwrap_or(if default_host.is_empty() { "localhost" } else { default_host });
    let scheme = if host.starts_with("127.") || host.starts_with("100.") { "http" } else { "https" };
    let invite_url = format!("{scheme}://{host}/?invite={token}");
    let share_text = format!(
        "{inviter_name} vous invite à rejoindre {} sur Dari : {invite_url} (connectez-vous avec votre email {email})",
        h.name
    );

    Ok(Json(serde_json::json!({
        "invite": inv,
        "invite_url": invite_url,
        "share_text": share_text,
        "members": st.db.list_home_members(&id),
    })))
}

async fn api_get_invite(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(token): Path<String>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    let inv = st.db.get_invite(&token).ok_or(StatusCode::NOT_FOUND)?;
    let cur = current_user_email(&headers);
    Ok(Json(serde_json::json!({
        "invite": inv,
        "current_user": cur,
    })))
}

async fn api_accept_invite(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(token): Path<String>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    let inv = st.db.get_invite(&token).ok_or(StatusCode::NOT_FOUND)?;
    let cur = current_user_email(&headers);
    let target_email = cur.unwrap_or_else(|| inv.email.clone());
    let _ = st.db.upsert_home_member(&inv.home_id, &target_email, &inv.role);
    let _ = st.db.accept_invite(&token);
    Ok(Json(serde_json::json!({
        "ok": true,
        "home_id": inv.home_id,
        "home_name": inv.home_name,
    })))
}


async fn api_home_ha_catalog(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Vec<ha::CatalogItem>>, (StatusCode, Json<serde_json::Value>)> {
    let cur = current_user_email(&headers);
    if st.db.get_member_role(&id, cur.as_deref()).is_none() {
        return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Accès refusé."}))));
    }
    let h = st.db.get_home(&id).ok_or_else(|| {
        (StatusCode::NOT_FOUND, Json(serde_json::json!({"error": "Maison introuvable."})))
    })?;
    let (url, tok, is_builtin) = resolve_home_ha(&st, &h).await;
    if is_builtin {
        if let Some(cached) = st.ha_catalog_cache.read().await.clone() {
            return Ok(Json(cached));
        }
    }
    match ha::fetch_catalog(&url, &tok).await {
        Ok(list) => {
            if is_builtin {
                *st.ha_catalog_cache.write().await = Some(list.clone());
            }
            Ok(Json(list))
        }
        Err(msg) => Err((StatusCode::BAD_GATEWAY, Json(serde_json::json!({"error": msg})))),
    }
}

async fn api_home_ha_translations(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, handler)): Path<(String, String)>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    let cur = current_user_email(&headers);
    if st.db.get_member_role(&id, cur.as_deref()).is_none() {
        return Err(StatusCode::FORBIDDEN);
    }
    let h = st.db.get_home(&id).ok_or(StatusCode::NOT_FOUND)?;
    let (url, tok, _) = resolve_home_ha(&st, &h).await;
    Ok(Json(ha::fetch_flow_translations(&url, &tok, &handler).await))
}

async fn api_home_ha_flow_poll(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, flow_id)): Path<(String, String)>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let cur = current_user_email(&headers);
    if st.db.get_member_role(&id, cur.as_deref()).is_none() {
        return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Accès refusé."}))));
    }
    let h = st.db.get_home(&id).ok_or_else(|| {
        (StatusCode::NOT_FOUND, Json(serde_json::json!({"error": "Maison introuvable."})))
    })?;
    let (url, tok, _) = resolve_home_ha(&st, &h).await;
    match ha::poll_flow(&st.http, &url, &tok, &flow_id).await {
        Ok(v) => {
            if v.get("type").and_then(|s| s.as_str()) == Some("create_entry") {
                if let Some(entry_id) = v.pointer("/result/entry_id").and_then(|s| s.as_str()) {
                    let domain = v.pointer("/result/domain").or_else(|| v.get("handler")).and_then(|s| s.as_str()).unwrap_or("integration").to_string();
                    let title = v.pointer("/result/title").or_else(|| v.get("title")).and_then(|s| s.as_str()).unwrap_or(&domain).to_string();
                    let _ = st.db.upsert_home_integration(&ha::HomeIntegration {
                        entry_id: entry_id.to_string(),
                        home_id: id,
                        domain,
                        title,
                        created_at: Utc::now().timestamp(),
                    });
                }
            }
            Ok(Json(v))
        }
        Err(msg) => Err((StatusCode::BAD_GATEWAY, Json(serde_json::json!({"error": msg})))),
    }
}


#[derive(Deserialize)]
struct HaImportApplyReq {
    import_id: Option<String>,
    entry_ids: Option<Vec<String>>,
    entries: Option<Vec<serde_json::Value>>,
}

async fn api_home_ha_import_preview(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: axum::body::Bytes,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let cur = current_user_email(&headers);
    let role = st.db.get_member_role(&id, cur.as_deref()).unwrap_or_default();
    if !homes::can_manage(&role) {
        return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Rôle owner ou admin requis."}))));
    }
    let h = st.db.get_home(&id).ok_or_else(|| {
        (StatusCode::NOT_FOUND, Json(serde_json::json!({"error": "Maison introuvable."})))
    })?;
    let (_, _, is_builtin) = resolve_home_ha(&st, &h).await;
    if !is_builtin {
        return Err((StatusCode::BAD_REQUEST, Json(serde_json::json!({"error": "L'import direct s'applique au moteur intégré Dari (videz d'abord l'URL HA externe si besoin)."}))));
    }

    let raw_bytes = body.to_vec();
    let parsed = tokio::task::spawn_blocking(move || ha::extract_importable_entries(&raw_bytes))
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({"error": format!("Tâche interrompue: {e}")}))))?
        .map_err(|msg| (StatusCode::BAD_REQUEST, Json(serde_json::json!({"error": msg}))))?;

    let (entries, skipped_count) = parsed;
    let preview = ha::build_import_preview(&entries);
    let now = Utc::now().timestamp();
    let import_id = format!("imp_{now}_{}", entries.len());

    {
        let mut staging = st.ha_import_staging.write().await;
        staging.retain(|_, (ts, _)| now - *ts < 1800);
        staging.insert(import_id.clone(), (now, entries));
    }

    Ok(Json(serde_json::json!({
        "import_id": import_id,
        "entries": preview,
        "skipped_count": skipped_count,
    })))
}

async fn api_home_ha_import_apply(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<HaImportApplyReq>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let cur = current_user_email(&headers);
    let role = st.db.get_member_role(&id, cur.as_deref()).unwrap_or_default();
    if !homes::can_manage(&role) {
        return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Rôle owner ou admin requis."}))));
    }
    let h = st.db.get_home(&id).ok_or_else(|| {
        (StatusCode::NOT_FOUND, Json(serde_json::json!({"error": "Maison introuvable."})))
    })?;
    let (url, tok, is_builtin) = resolve_home_ha(&st, &h).await;
    if !is_builtin {
        return Err((StatusCode::BAD_REQUEST, Json(serde_json::json!({"error": "L'import s'applique uniquement au moteur intégré Dari."}))));
    }

    let candidates = if let Some(direct) = req.entries {
        direct
    } else if let Some(ref iid) = req.import_id {
        let mut staging = st.ha_import_staging.write().await;
        staging
            .remove(iid)
            .map(|(_, v)| v)
            .ok_or_else(|| (StatusCode::GONE, Json(serde_json::json!({"error": "Prévisualisation expirée — rechargez le fichier."}))))?
    } else {
        return Err((StatusCode::BAD_REQUEST, Json(serde_json::json!({"error": "import_id ou entries requis."}))));
    };

    let selected: Option<std::collections::HashSet<String>> = req.entry_ids.map(|v| v.into_iter().collect());
    let imported = ha::apply_builtin_import(&st.http, &url, &tok, candidates, selected.as_ref())
        .await
        .map_err(|msg| (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({"error": msg}))))?;

    let now = Utc::now().timestamp();
    for item in &imported {
        let _ = st.db.upsert_home_integration(&ha::HomeIntegration {
            entry_id: item.entry_id.clone(),
            home_id: id.clone(),
            domain: item.domain.clone(),
            title: item.title.clone(),
            created_at: now,
        });
    }

    Ok(Json(serde_json::json!({
        "ok": true,
        "total_imported": imported.len(),
        "imported": imported,
    })))
}


async fn api_ha_oauth_callback(
    State(st): State<Arc<AppState>>,
    axum::extract::RawQuery(raw_q): axum::extract::RawQuery,
) -> impl IntoResponse {
    let sec = st.secrets.read().await.clone();
    let base = if sec.ha_internal_url.trim().is_empty() { "http://127.0.0.1:8123".to_string() } else { sec.ha_internal_url.trim().to_string() };
    let qs = raw_q.unwrap_or_default();
    let target = if qs.is_empty() {
        format!("{}/auth/external/callback", base.trim_end_matches('/'))
    } else {
        format!("{}/auth/external/callback?{qs}", base.trim_end_matches('/'))
    };
    let (ok, detail) = match st
        .http
        .get(&target)
        .timeout(std::time::Duration::from_secs(15))
        .send()
        .await
    {
        Ok(r) => {
            let st_code = r.status();
            let txt = r.text().await.unwrap_or_default();
            info!("HA OAuth callback proxied (qs_len={}) -> HTTP {}", qs.len(), st_code);
            (st_code.is_success(), txt)
        }
        Err(e) => {
            warn!("HA OAuth callback proxy error: {e}");
            (false, format!("{e}"))
        }
    };
    let _ = &detail;
    let html = if ok {
        r#"<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>Dari · Connexion réussie</title><style>body{background:#0c0c0d;color:#f3f2ee;font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;text-align:center}div{max-width:360px;padding:28px;border:1px solid #242427;border-radius:16px;background:#141416}h2{margin:0 0 8px;font-size:18px}p{margin:0;color:#b3b1aa;font-size:14px}</style></head><body><div><h2>Autorisation reçue ✓</h2><p>Vous pouvez fermer cet onglet et revenir sur Dari.</p></div><script>setTimeout(()=>window.close(),1400)</script></body></html>"#
    } else {
        r#"<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>Dari · Erreur OAuth</title><style>body{background:#0c0c0d;color:#f3f2ee;font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;text-align:center}div{max-width:380px;padding:28px;border:1px solid #242427;border-radius:16px;background:#141416}h2{margin:0 0 8px;font-size:18px;color:#ff6b3d}p{margin:0;color:#b3b1aa;font-size:14px}</style></head><body><div><h2>Callback OAuth incomplet</h2><p>Retournez sur Dari et réessayez la connexion.</p></div></body></html>"#
    };
    (StatusCode::OK, [(axum::http::header::CONTENT_TYPE, "text/html; charset=utf-8")], html)
}


#[derive(Deserialize)]
struct HaAppCredReq {
    domain: String,
    name: String,
    client_id: String,
    client_secret: String,
}

async fn api_home_ha_create_credentials(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<HaAppCredReq>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let cur = current_user_email(&headers);
    let role = st.db.get_member_role(&id, cur.as_deref()).unwrap_or_default();
    if !homes::can_manage(&role) {
        return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Rôle owner ou admin requis."}))));
    }
    if req.client_id.trim().is_empty() || req.client_secret.trim().is_empty() {
        return Err((StatusCode::BAD_REQUEST, Json(serde_json::json!({"error": "ID client et secret client requis."}))));
    }
    let h = st.db.get_home(&id).ok_or_else(|| {
        (StatusCode::NOT_FOUND, Json(serde_json::json!({"error": "Maison introuvable."})))
    })?;
    let (url, tok, _) = resolve_home_ha(&st, &h).await;
    match ha::create_app_credentials(
        &url,
        &tok,
        req.domain.trim(),
        if req.name.trim().is_empty() { req.domain.trim() } else { req.name.trim() },
        req.client_id.trim(),
        req.client_secret.trim(),
    )
    .await
    {
        Ok(v) => Ok(Json(serde_json::json!({"ok": true, "credential": v}))),
        Err(msg) => Err((StatusCode::BAD_GATEWAY, Json(serde_json::json!({"error": msg})))),
    }
}


async fn api_home_ha_camera_webrtc(
    ws: axum::extract::ws::WebSocketUpgrade,
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, entity_id)): Path<(String, String)>,
) -> Response {
    let cur = current_user_email(&headers);
    if st.db.get_member_role(&id, cur.as_deref()).is_none() {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Some(h) = st.db.get_home(&id) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let (url, tok, is_builtin) = resolve_home_ha(&st, &h).await;
    let integrations = st.db.list_home_integrations(&id);
    let assignments = st.db.list_entity_assignments();
    if !ha::entity_belongs_to_home(&st.http, &url, &tok, is_builtin, &id, &entity_id, &integrations, &assignments).await {
        return StatusCode::FORBIDDEN.into_response();
    }
    ws.on_upgrade(move |socket| ha::bridge_camera_webrtc(socket, url, tok, entity_id))
}


#[derive(Deserialize)]
struct AssignEntityReq {
    entity_id: String,
    target_home_id: String,
}

async fn api_home_ha_assign_entity(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<AssignEntityReq>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let cur = current_user_email(&headers);
    let role = st.db.get_member_role(&id, cur.as_deref()).unwrap_or_default();
    if role != "owner" {
        return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Rôle owner requis pour déplacer un appareil entre maisons."}))));
    }
    let target = req.target_home_id.trim();
    if target != "__hidden__" {
        let tgt_role = st.db.get_member_role(target, cur.as_deref()).unwrap_or_default();
        if !homes::can_manage(&tgt_role) {
            return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Vous devez aussi gérer la maison de destination."}))));
        }
    }
    let eid = req.entity_id.trim();
    if eid.is_empty() {
        return Err((StatusCode::BAD_REQUEST, Json(serde_json::json!({"error": "entity_id requis."}))));
    }
    st.db.set_entity_assignment(eid, target).map_err(|e| {
        (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({"error": format!("SQLite: {e}")})))
    })?;
    ha::invalidate_acl_cache();
    // If moving a camera, automatically move its paired motion/AI event entities too!
    if let Some(slug) = eid.strip_prefix("camera.") {
        let _ = st.db.set_entity_assignment(&format!("event.{slug}_mouvement"), target);
        let _ = st.db.set_entity_assignment(&format!("event.{slug}_motion"), target);
    }
    Ok(Json(serde_json::json!({"ok": true, "entity_id": eid, "target_home_id": target})))
}

#[derive(Deserialize)]
struct NotifQuery {
    category: Option<String>,
    q: Option<String>,
    days: Option<i64>,
    limit: Option<usize>,
}

async fn api_home_notifications(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(q): Query<NotifQuery>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    let cur = current_user_email(&headers);
    if st.db.get_member_role(&id, cur.as_deref()).is_none() {
        return Err(StatusCode::FORBIDDEN);
    }
    let lim = q.limit.unwrap_or(200).clamp(1, 1000);
    let (items, unread_count) = st.db.list_notifications_filtered(
        &id,
        q.category.as_deref(),
        q.q.as_deref(),
        q.days,
        lim,
    );
    Ok(Json(serde_json::json!({
        "items": items,
        "unread_count": unread_count,
        "retention_days": 90,
    })))
}

#[derive(Deserialize)]
struct ReadNotifReq {
    id: Option<i64>,
}

async fn api_home_notifications_read(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Option<Json<ReadNotifReq>>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    let cur = current_user_email(&headers);
    if st.db.get_member_role(&id, cur.as_deref()).is_none() {
        return Err(StatusCode::FORBIDDEN);
    }
    let nid = body.and_then(|Json(b)| b.id);
    let _ = st.db.mark_notifications_read(&id, nid);
    let (items, unread_count) = st.db.list_notifications(&id, 100);
    {
        let st_p = st.clone();
        let h_p = id.clone();
        tokio::spawn(async move {
            sync_push_badges_for_home(&st_p, &h_p).await;
        });
    }
    Ok(Json(serde_json::json!({
        "ok": true,
        "items": items,
        "unread_count": unread_count,
    })))
}

#[derive(Debug, Clone, Serialize)]
struct PresencePhone {
    mac: String,
    name: String,
    present: bool,
    active: bool,
    last_seen: i64,
    tracked: bool,
}

#[derive(Debug, Clone, Serialize)]
struct HomePresenceStatus {
    available: bool,
    occupied: bool,
    active_phones: Vec<String>,
    phones: Vec<PresencePhone>,
    night_active: bool,
    grace_sec: i64,
}

const PRESENCE_GRACE_SEC: i64 = 300;

fn is_candidate_smartphone(h: &freebox::FreeboxHost) -> bool {
    let ht = h.host_type.to_lowercase();
    let label = format!(
        "{} {}",
        h.custom_name.as_deref().unwrap_or(""),
        h.name
    )
    .to_lowercase();
    if label.contains("watch") || label.contains("ipad") || label.contains("macbook") || label.contains("mbp") {
        return false;
    }
    ht == "smartphone"
        || label.contains("iphone")
        || label.contains("pixel")
        || label.contains("galaxy")
        || label.contains("oneplus")
        || label.contains("xiaomi")
        || label.contains("smartphone")
}

async fn compute_home_presence(
    st: &AppState,
    home_id: &str,
    presence_macs: &[String],
    night_start: &str,
    night_end: &str,
) -> HomePresenceStatus {
    let night_active = in_paris_schedule(night_start, night_end);
    let is_primary = home_id == "bulle";
    if !is_primary {
        return HomePresenceStatus {
            available: false,
            occupied: false,
            active_phones: Vec::new(),
            phones: Vec::new(),
            night_active,
            grace_sec: PRESENCE_GRACE_SEC,
        };
    }
    let fb = {
        let snap = st.latest.read().await;
        snap.freebox.clone()
    };
    let now = Utc::now().timestamp();
    let selected: std::collections::HashSet<String> = presence_macs
        .iter()
        .map(|m| m.trim().to_uppercase())
        .filter(|m| !m.is_empty())
        .collect();
    let use_custom = !selected.is_empty();

    let mut phones: Vec<PresencePhone> = Vec::new();
    let mut active_phones: Vec<String> = Vec::new();
    for h in &fb.hosts {
        let mac_up = h.mac.trim().to_uppercase();
        if mac_up.is_empty() {
            continue;
        }
        let cand = is_candidate_smartphone(h);
        let explicitly = selected.contains(&mac_up);
        if !cand && !explicitly {
            continue;
        }
        let tracked = if use_custom { explicitly } else { cand };
        let recent_seen = h.last_seen > 1_700_000_000 && (now - h.last_seen) >= 0 && (now - h.last_seen) < PRESENCE_GRACE_SEC;
        let present = h.active || h.reachable || recent_seen;
        let disp = h
            .custom_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| if h.name.trim().is_empty() { &mac_up } else { h.name.trim() })
            .to_string();
        if tracked && present {
            active_phones.push(disp.clone());
        }
        phones.push(PresencePhone {
            mac: mac_up,
            name: disp,
            present,
            active: h.active,
            last_seen: h.last_seen,
            tracked,
        });
    }
    phones.sort_by(|a, b| b.present.cmp(&a.present).then(b.last_seen.cmp(&a.last_seen)).then(a.name.cmp(&b.name)));
    let tracked_count = phones.iter().filter(|p| p.tracked).count();
    let available = fb.paired && !fb.stale && tracked_count > 0;
    let occupied = !active_phones.is_empty();
    HomePresenceStatus {
        available,
        occupied,
        active_phones,
        phones,
        night_active,
        grace_sec: PRESENCE_GRACE_SEC,
    }
}

async fn api_home_presence_get(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<HomePresenceStatus>, StatusCode> {
    let cur = current_user_email(&headers);
    if st.db.get_member_role(&id, cur.as_deref()).is_none() {
        return Err(StatusCode::FORBIDDEN);
    }
    let email = cur.unwrap_or_else(|| "local@dari".to_string());
    let prefs = st.db.get_member_notif_prefs(&id, &email);
    let status = compute_home_presence(&st, &id, &prefs.presence_macs, &prefs.night_start, &prefs.night_end).await;
    Ok(Json(status))
}

fn member_prefs_allow(
    prefs: &db::MemberNotifPrefs,
    notif: &db::NotificationRecord,
    presence: &HomePresenceStatus,
) -> bool {
    if !prefs.push_enabled {
        return false;
    }
    if let Some(ref eid) = notif.entity_id {
        if prefs.muted_cameras.iter().any(|m| m == eid) {
            return false;
        }
    }
    let tl = notif.title.to_lowercase();
    let is_doorbell = notif.category == "doorbell" || tl.contains("sonnette");
    let is_battery = tl.contains("batterie");
    let is_vehicle = tl.contains("véhicule")
        || tl.contains("vehicule")
        || tl.contains("voiture")
        || tl.contains("camion")
        || tl.contains("moto")
        || tl.contains("vélo")
        || tl.contains("velo");
    let is_person_or_animal = tl.contains("personne")
        || tl.contains("animal")
        || tl.contains("colis")
        || tl.contains("chien")
        || tl.contains("chat");

    let cat_ok = if is_doorbell {
        prefs.doorbell
    } else if is_battery || notif.category == "energy" {
        prefs.energy
    } else if notif.category == "network" {
        prefs.network
    } else if notif.category == "camera" {
        if is_person_or_animal {
            prefs.camera_person
        } else if is_vehicle {
            prefs.camera_vehicles
        } else {
            prefs.camera_motion
        }
    } else {
        true
    };
    if !cat_ok {
        return false;
    }
    // Scenario B: Auto Wi-Fi Presence + Night Guard (22:30-07:00).
    // Clips still archive silently 24/7 in history, while iPhone push alerts pause during daytime
    // whenever a tracked household phone is home on Freebox Wi-Fi (except Doorbell which stays 24/7).
    if prefs.smart_presence && notif.category == "camera" && !is_doorbell && !is_battery {
        if !presence.night_active && presence.available && presence.occupied {
            return false;
        }
    }
    if prefs.quiet_enabled && in_paris_schedule(&prefs.quiet_start, &prefs.quiet_end) {
        if !(is_doorbell && prefs.quiet_allow_doorbell) {
            return false;
        }
    }
    true
}

async fn api_home_my_notif_prefs_get(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<db::MemberNotifPrefs>, StatusCode> {
    let cur = current_user_email(&headers);
    if st.db.get_member_role(&id, cur.as_deref()).is_none() {
        return Err(StatusCode::FORBIDDEN);
    }
    let email = cur.unwrap_or_else(|| "local@dari".to_string());
    Ok(Json(st.db.get_member_notif_prefs(&id, &email)))
}

async fn api_home_my_notif_prefs_put(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(mut prefs): Json<db::MemberNotifPrefs>,
) -> Result<Json<db::MemberNotifPrefs>, StatusCode> {
    let cur = current_user_email(&headers);
    if st.db.get_member_role(&id, cur.as_deref()).is_none() {
        return Err(StatusCode::FORBIDDEN);
    }
    let email = cur.unwrap_or_else(|| "local@dari".to_string());
    prefs.muted_cameras.retain(|s| s.starts_with("camera.") && s.len() <= 128);
    prefs.muted_cameras.sort();
    prefs.muted_cameras.dedup();
    prefs.presence_macs = prefs
        .presence_macs
        .into_iter()
        .map(|m| m.trim().to_uppercase())
        .filter(|m| m.len() == 17 && m.chars().all(|c| c.is_ascii_hexdigit() || c == ':'))
        .collect();
    prefs.presence_macs.sort();
    prefs.presence_macs.dedup();
    if prefs.night_start.len() != 5 { prefs.night_start = "22:30".to_string(); }
    if prefs.night_end.len() != 5 { prefs.night_end = "07:00".to_string(); }
    prefs.push_cooldown_sec = prefs.push_cooldown_sec.clamp(0, 1800);
    if prefs.quiet_start.len() != 5 { prefs.quiet_start = "23:00".to_string(); }
    if prefs.quiet_end.len() != 5 { prefs.quiet_end = "07:00".to_string(); }
    st.db.set_member_notif_prefs(&id, &email, &prefs).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(Json(prefs))
}

async fn analyze_blink_clip_and_upgrade(
    st: &Arc<AppState>,
    home_dir: &str,
    nid: i64,
    cam_eid: &str,
    cam_name: &str,
    keep_doorbell_title: bool,
    mp4_dest: &std::path::Path,
    jpg_dest: &std::path::Path,
) {
    clip::normalize_h264(mp4_dest).await;
    let _ = st.db.set_notification_video(nid, &mp4_dest.to_string_lossy());
    emit_cam_event(st, home_dir, serde_json::json!({ "kind": "media", "id": nid, "entity_id": cam_eid, "has_video": true }));
    info!("Archived Blink USB MP4 #{nid} -> {}", mp4_dest.display());

    // Sample multiple frames from the REAL Blink USB clip (never trust Blink's stale static camera_proxy thumbnail!)
    let frames = clip::sample_clip_frames(mp4_dest).await;
    let rank_det = |d: &frigate::YoloxDetection| -> (u8, i32) {
        let prio = match d.group.as_deref().unwrap_or("") {
            "person" => 3,
            "animal" => 2,
            "vehicle" => 1,
            _ => 0,
        };
        (prio, (d.score * 1000.0) as i32)
    };

    let allowed_groups = if keep_doorbell_title { Some("person,animal") } else { None };
    let mut best_yres: Option<frigate::YoloxResult> = None;
    let mut best_rank: (u8, i32) = (0, 0);
    let mut best_raw: Option<Vec<u8>> = None;

    for frame in &frames {
        if let Some(yres) = frigate::classify_snapshot_yolox_groups(&st.http, frame, 0.42, allowed_groups).await {
            if let Some(top) = yres.detections.iter().max_by_key(|d| rank_det(d)) {
                let r = rank_det(top);
                if r > best_rank {
                    best_rank = r;
                    best_yres = Some(yres);
                    best_raw = Some(frame.clone());
                }
            }
        }
    }

    let mut upgraded_to_ai = false;
    if let Some(mut yres) = best_yres {
        yres.detections.sort_by(|a, b| rank_det(b).cmp(&rank_det(a)));
        if let Some(ann) = yres.annotated_jpg.as_deref().or(best_raw.as_deref()) {
            let _ = std::fs::write(jpg_dest, ann);
            let _ = st.db.set_notification_image(nid, &jpg_dest.to_string_lossy());
        }
        if let Some(top) = yres.detections.first() {
            let summary = yres
                .detections
                .iter()
                .take(3)
                .map(|d| format!("{} {:.0} %", d.label_fr, d.score * 100.0))
                .collect::<Vec<_>>()
                .join(", ");
            let meta_s = frigate::build_notif_meta(&yres.detections, yres.frame_motion_pct, None, None);
            let _ = st.db.set_notification_meta(nid, &meta_s);
            if keep_doorbell_title {
                let new_detail = format!("{cam_name} · IA locale ({summary})");
                let _ = st.db.update_notification_summary(nid, "Sonnette · Quelqu’un à la porte", "alert", &new_detail);
            } else {
                let (new_title, new_sev) = frigate::format_yolox_hit_fr(top);
                let new_detail = format!("{cam_name} · IA locale ({summary})");
                let _ = st.db.update_notification_summary(nid, &new_title, new_sev, &new_detail);
                upgraded_to_ai = true;
                info!("YOLOX upgraded Blink clip #{nid} [{home_dir}] -> {new_title} ({summary}, {} ms)", yres.ms);
            }
            emit_cam_event(st, home_dir, serde_json::json!({ "kind": "media", "id": nid, "entity_id": cam_eid, "has_image": true }));
        }
    } else if let Some(mid) = frames.get(frames.len() / 2) {
        let _ = std::fs::write(jpg_dest, mid);
        let _ = st.db.set_notification_image(nid, &jpg_dest.to_string_lossy());
        emit_cam_event(st, home_dir, serde_json::json!({ "kind": "media", "id": nid, "entity_id": cam_eid, "has_image": true }));
    } else if clip::thumbnail_from_clip(mp4_dest, jpg_dest).await {
        let _ = st.db.set_notification_image(nid, &jpg_dest.to_string_lossy());
        emit_cam_event(st, home_dir, serde_json::json!({ "kind": "media", "id": nid, "entity_id": cam_eid, "has_image": true }));
    }

    // If upgraded from generic motion -> confirmed Person/Animal/Vehicle, push (with boxed photo!)
    // to members who disabled generic motion alerts and only want confirmed AI object alerts.
    if upgraded_to_ai {
        dispatch_push_for_upgraded_ai(st, home_dir, nid).await;
    }

    // Generate timed YOLOX tracking overlay for smooth 60fps person/animal boxes during video replay
    if let Some(tracks) = frigate::track_clip_yolox_groups(&st.http, mp4_dest, 0.42, allowed_groups).await {
        let _ = st.db.merge_notification_tracks(nid, &tracks);
        emit_cam_event(st, home_dir, serde_json::json!({ "kind": "media", "id": nid, "entity_id": cam_eid, "has_video": true }));
        info!("Attached YOLOX video tracks to Blink clip #{nid}");
    }
}

/// Sends a confirmed AI-object push ONLY to members who muted generic `camera_motion`
/// (so they never got the initial motion push, while members with `camera_motion=true` aren't double-notified).
/// Enforces per-camera anti-burst push cooldown (`push_cooldown_sec`, default 3 min) independently from
/// silent recordings so an unpushed motion clip never blocks a real Person alert seconds later.
async fn dispatch_push_for_upgraded_ai(st: &Arc<AppState>, home_id: &str, nid: i64) {
    let Some(notif) = st.db.get_notification_by_id(home_id, nid) else {
        return;
    };
    let sec = st.secrets.read().await.clone();
    let cfg_dir = st.config_path.parent().unwrap_or(std::path::Path::new("."));
    let Some(apns_cfg) = push::ApnsConfig::from_secrets(&sec, cfg_dir) else {
        return;
    };
    let tl = notif.title.to_lowercase();
    let is_doorbell = notif.category == "doorbell" || tl.contains("sonnette");
    let now = Utc::now().timestamp();
    let last_cam_push = if !is_doorbell {
        if let Some(ref eid) = notif.entity_id {
            st.last_push_by_cam
                .read()
                .await
                .get(&(home_id.to_string(), eid.clone()))
                .copied()
                .unwrap_or(0)
        } else {
            0
        }
    } else {
        0
    };

    let raw_devices = st.db.list_push_devices_for_home(home_id);
    let mut devices: Vec<(db::PushDevice, usize)> = Vec::new();
    for (dev, badge) in raw_devices {
        let prefs = st.db.get_member_notif_prefs(home_id, &dev.user_email);
        if prefs.camera_motion {
            continue;
        }
        if !is_doorbell && prefs.push_cooldown_sec > 0 && now - last_cam_push < prefs.push_cooldown_sec {
            continue;
        }
        let presence = compute_home_presence(st, home_id, &prefs.presence_macs, &prefs.night_start, &prefs.night_end).await;
        if member_prefs_allow(&prefs, &notif, &presence) {
            devices.push((dev, badge));
        }
    }
    if devices.is_empty() {
        return;
    }
    let home_name = st.db.get_home(home_id).map(|h| h.name).unwrap_or_else(|| home_id.to_string());
    let subtitle = if let Some(ref eid) = notif.entity_id {
        if eid.starts_with("camera.") {
            format!("{home_name} · {}", clean_cam_label(eid))
        } else {
            home_name.clone()
        }
    } else {
        home_name.clone()
    };
    let alert = push::PushAlert {
        home_id: home_id.to_string(),
        home_name,
        notification_id: notif.id,
        category: notif.category,
        severity: notif.severity,
        title: notif.title,
        subtitle,
        body: if notif.detail.is_empty() { "Objet détecté".into() } else { notif.detail },
        entity_id: notif.entity_id.clone(),
        has_image: notif.has_image,
    };
    let (rep, stale) = st.push_client.send_alert(&apns_cfg, &sec.push_media_secret, &devices, &alert).await;
    if rep.sent > 0 && !is_doorbell {
        if let Some(ref eid) = notif.entity_id {
            st.last_push_by_cam
                .write()
                .await
                .insert((home_id.to_string(), eid.clone()), Utc::now().timestamp());
        }
    }
    for (tok, env) in rep.env_fixes {
        let _ = st.db.update_push_device_env(&tok, &env);
    }
    for tok in stale {
        let _ = st.db.delete_push_device(&tok);
    }
}

async fn dispatch_push_for_notification(st: &Arc<AppState>, home_id: &str, nid: i64) {
    let Some(notif) = st.db.get_notification_by_id(home_id, nid) else {
        return;
    };
    let sec = st.secrets.read().await.clone();
    let cfg_dir = st.config_path.parent().unwrap_or(std::path::Path::new("."));
    let Some(apns_cfg) = push::ApnsConfig::from_secrets(&sec, cfg_dir) else {
        return;
    };
    let tl = notif.title.to_lowercase();
    let is_doorbell = notif.category == "doorbell" || tl.contains("sonnette");
    let now = Utc::now().timestamp();
    let last_cam_push = if !is_doorbell && notif.category == "camera" {
        if let Some(ref eid) = notif.entity_id {
            st.last_push_by_cam
                .read()
                .await
                .get(&(home_id.to_string(), eid.clone()))
                .copied()
                .unwrap_or(0)
        } else {
            0
        }
    } else {
        0
    };

    let raw_devices = st.db.list_push_devices_for_home(home_id);
    let mut devices: Vec<(db::PushDevice, usize)> = Vec::new();
    for (dev, badge) in raw_devices {
        let prefs = st.db.get_member_notif_prefs(home_id, &dev.user_email);
        if !is_doorbell && notif.category == "camera" && prefs.push_cooldown_sec > 0 && now - last_cam_push < prefs.push_cooldown_sec {
            continue;
        }
        let presence = compute_home_presence(st, home_id, &prefs.presence_macs, &prefs.night_start, &prefs.night_end).await;
        if member_prefs_allow(&prefs, &notif, &presence) {
            devices.push((dev, badge));
        }
    }
    if devices.is_empty() {
        return;
    }
    let home_name = st.db.get_home(home_id).map(|h| h.name).unwrap_or_else(|| home_id.to_string());
    let subtitle = if let Some(ref eid) = notif.entity_id {
        if eid.starts_with("camera.") {
            format!("{home_name} · {}", clean_cam_label(eid))
        } else {
            home_name.clone()
        }
    } else {
        home_name.clone()
    };
    let is_camera_cat = notif.category == "camera";
    let alert = push::PushAlert {
        home_id: home_id.to_string(),
        home_name,
        notification_id: notif.id,
        category: notif.category,
        severity: notif.severity,
        title: notif.title,
        subtitle,
        body: if notif.detail.is_empty() { "Nouvel événement".into() } else { notif.detail },
        entity_id: notif.entity_id.clone(),
        has_image: notif.has_image,
    };
    let (rep, stale) = st.push_client.send_alert(&apns_cfg, &sec.push_media_secret, &devices, &alert).await;
    if rep.sent > 0 && !is_doorbell && is_camera_cat {
        if let Some(ref eid) = notif.entity_id {
            st.last_push_by_cam
                .write()
                .await
                .insert((home_id.to_string(), eid.clone()), Utc::now().timestamp());
        }
    }
    for (tok, env) in rep.env_fixes {
        let _ = st.db.update_push_device_env(&tok, &env);
    }
    for tok in stale {
        let _ = st.db.delete_push_device(&tok);
    }
}

async fn sync_push_badges_for_home(st: &Arc<AppState>, home_id: &str) {
    let sec = st.secrets.read().await.clone();
    let cfg_dir = st.config_path.parent().unwrap_or(std::path::Path::new("."));
    let Some(apns_cfg) = push::ApnsConfig::from_secrets(&sec, cfg_dir) else {
        return;
    };
    let devices = st.db.list_push_devices_for_home(home_id);
    let stale = st.push_client.sync_badge(&apns_cfg, &devices).await;
    for tok in stale {
        let _ = st.db.delete_push_device(&tok);
    }
}

fn clean_cam_label(entity_id: &str) -> String {
    let raw = entity_id.trim_start_matches("camera.").replace('_', " ");
    let mut chars = raw.chars();
    match chars.next() {
        Some(c) => format!("{}{}", c.to_uppercase(), chars.as_str()),
        None => raw,
    }
}

fn resolve_push_user_email(st: &AppState, headers: &HeaderMap) -> Option<String> {
    if let Some(e) = current_user_email(headers) {
        return Some(e);
    }
    // Localhost dev fallback (no Cloudflare Access header): use primary home owner if present
    st.db
        .list_home_members("bulle")
        .into_iter()
        .find(|m| m.role == "owner")
        .map(|m| m.email)
}

async fn api_push_status(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, StatusCode> {
    let email = resolve_push_user_email(&st, &headers).ok_or(StatusCode::UNAUTHORIZED)?;
    let sec = st.secrets.read().await.clone();
    let cfg_dir = st.config_path.parent().unwrap_or(std::path::Path::new("."));
    let apns = push::ApnsConfig::from_secrets(&sec, cfg_dir);
    let devices = st.db.list_push_devices_for_user(&email);
    let unread = st.db.count_unread_for_user(&email);
    Ok(Json(serde_json::json!({
        "configured": apns.is_some(),
        "devices_count": devices.len(),
        "unread_total": unread,
        "bundle_id": apns.map(|a| a.bundle_id).unwrap_or_default(),
    })))
}

#[derive(Deserialize)]
struct PushRegisterReq {
    token: String,
    #[serde(default = "default_ios_platform")]
    platform: String,
    #[serde(default = "default_prod_env")]
    apns_env: String,
    #[serde(default)]
    device_name: String,
}

fn default_ios_platform() -> String { "ios".to_string() }
fn default_prod_env() -> String { "production".to_string() }

async fn api_push_register(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<PushRegisterReq>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let email = resolve_push_user_email(&st, &headers).ok_or((
        StatusCode::UNAUTHORIZED,
        Json(serde_json::json!({ "error": "Authentification requise" })),
    ))?;
    let Some(token) = push::normalize_device_token(&req.token) else {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "Token APNs invalide" })),
        ));
    };
    let platform = if req.platform == "android" { "android" } else { "ios" };
    let apns_env = if req.apns_env == "sandbox" { "sandbox" } else { "production" };
    st.db
        .upsert_push_device(&token, &email, platform, apns_env, &req.device_name)
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": format!("SQLite: {e}") })),
            )
        })?;
    let devices = st.db.list_push_devices_for_user(&email);
    info!("Registered push device ({platform}/{apns_env}) for {email} (total={})", devices.len());
    Ok(Json(serde_json::json!({ "ok": true, "devices_count": devices.len() })))
}

#[derive(Deserialize)]
struct PushUnregisterReq {
    token: String,
}

async fn api_push_unregister(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<PushUnregisterReq>,
) -> Result<StatusCode, StatusCode> {
    let email = resolve_push_user_email(&st, &headers).ok_or(StatusCode::UNAUTHORIZED)?;
    let Some(token) = push::normalize_device_token(&req.token) else {
        return Err(StatusCode::BAD_REQUEST);
    };
    let _ = st.db.delete_push_device_for_user(&token, &email);
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize, Default)]
struct PushTestReq {
    home_id: Option<String>,
}

async fn api_push_test(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Option<Json<PushTestReq>>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    let email = resolve_push_user_email(&st, &headers).ok_or(StatusCode::UNAUTHORIZED)?;
    let sec = st.secrets.read().await.clone();
    let cfg_dir = st.config_path.parent().unwrap_or(std::path::Path::new("."));
    let Some(apns_cfg) = push::ApnsConfig::from_secrets(&sec, cfg_dir) else {
        return Ok(Json(serde_json::json!({
            "ok": false,
            "configured": false,
            "detail": "Clé APNs (.p8) non configurée sur le serveur (voir apns_key_id / apns_team_id / apns_bundle_id).",
        })));
    };
    let home_id = body
        .and_then(|Json(b)| b.home_id)
        .filter(|h| st.db.get_member_role(h, Some(&email)).is_some())
        .unwrap_or_else(|| "bulle".to_string());
    let home_name = st.db.get_home(&home_id).map(|h| h.name).unwrap_or_else(|| home_id.clone());
    let unread = st.db.count_unread_for_user(&email);
    let devices: Vec<(db::PushDevice, usize)> = st
        .db
        .list_push_devices_for_user(&email)
        .into_iter()
        .map(|d| (d, unread))
        .collect();
    if devices.is_empty() {
        return Ok(Json(serde_json::json!({
            "ok": false,
            "configured": true,
            "attempted": 0,
            "detail": "Aucun iPhone enregistré pour ce compte — ouvrez l’app Dari sur votre iPhone et autorisez les notifications.",
        })));
    }
    let sample_nid = st.db.latest_image_notification_for_home(&home_id).unwrap_or(0);
    let alert = push::PushAlert {
        home_id: home_id.clone(),
        home_name: home_name.clone(),
        notification_id: sample_nid,
        category: "camera".to_string(),
        severity: "alert".to_string(),
        title: "Test notification Dari".to_string(),
        subtitle: format!("{home_name} · Push APNs actif"),
        body: "Les alertes instantanées et photos caméras fonctionnent sur cet iPhone.".to_string(),
        entity_id: None,
        has_image: sample_nid > 0,
    };
    let (rep, stale) = st.push_client.send_alert(&apns_cfg, &sec.push_media_secret, &devices, &alert).await;
    for (tok, env) in &rep.env_fixes {
        let _ = st.db.update_push_device_env(tok, env);
    }
    for tok in stale {
        let _ = st.db.delete_push_device(&tok);
    }
    Ok(Json(serde_json::json!({
        "ok": rep.sent > 0,
        "configured": true,
        "attempted": rep.attempted,
        "sent": rep.sent,
        "failed": rep.failed,
        "stale_removed": rep.stale_removed,
        "errors": rep.errors,
    })))
}

/// HMAC-SHA256 signed short-lived notification thumbnail endpoint for iOS UNNotificationServiceExtension.
/// Protected cryptographically (constant-time HMAC + 10 min TTL) so it can be served behind a scoped bypass.
async fn api_push_media(
    State(st): State<Arc<AppState>>,
    Path(token): Path<String>,
) -> Result<Response, StatusCode> {
    let secret = st.secrets.read().await.push_media_secret.clone();
    let now = Utc::now().timestamp();
    let (home_id, nid) = push::verify_media_token(&secret, &token, now).ok_or(StatusCode::UNAUTHORIZED)?;
    let path = st.db.get_notification_image(&home_id, nid).ok_or(StatusCode::NOT_FOUND)?;
    let bytes = tokio::fs::read(&path).await.map_err(|_| StatusCode::NOT_FOUND)?;
    let ctype = if bytes.starts_with(b"\x89PNG") { "image/png" } else { "image/jpeg" };
    Response::builder()
        .status(StatusCode::OK)
        .header(axum::http::header::CONTENT_TYPE, ctype)
        .header(axum::http::header::CACHE_CONTROL, "private, no-store")
        .body(axum::body::Body::from(bytes))
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}

async fn api_home_notification_delete(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, nid)): Path<(String, i64)>,
) -> Result<StatusCode, StatusCode> {
    let cur = current_user_email(&headers);
    let role = st.db.get_member_role(&id, cur.as_deref()).unwrap_or_default();
    if role.is_empty() {
        return Err(StatusCode::FORBIDDEN);
    }
    if let Some(p) = st.db.get_notification_image(&id, nid) { let _ = tokio::fs::remove_file(p).await; }
    if let Some(p) = st.db.get_notification_video(&id, nid) { let _ = tokio::fs::remove_file(p).await; }
    let _ = st.db.delete_notification(&id, nid);
    Ok(StatusCode::NO_CONTENT)
}


async fn api_home_notification_image(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, nid)): Path<(String, i64)>,
) -> Result<Response, StatusCode> {
    let cur = current_user_email(&headers);
    if st.db.get_member_role(&id, cur.as_deref()).is_none() {
        return Err(StatusCode::FORBIDDEN);
    }
    let path = st.db.get_notification_image(&id, nid).ok_or(StatusCode::NOT_FOUND)?;
    let bytes = tokio::fs::read(&path).await.map_err(|_| StatusCode::NOT_FOUND)?;
    let etag = ha::fast_etag(&bytes);
    if headers.get(axum::http::header::IF_NONE_MATCH).and_then(|v| v.to_str().ok()) == Some(etag.as_str()) {
        return Response::builder()
            .status(StatusCode::NOT_MODIFIED)
            .header(axum::http::header::ETAG, etag)
            .header(axum::http::header::CACHE_CONTROL, "private, max-age=86400")
            .body(axum::body::Body::empty())
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR);
    }
    let ctype = if bytes.starts_with(b"\x89PNG") { "image/png" } else { "image/jpeg" };
    Response::builder()
        .status(StatusCode::OK)
        .header(axum::http::header::CONTENT_TYPE, ctype)
        .header(axum::http::header::ETAG, etag)
        .header(axum::http::header::CACHE_CONTROL, "private, max-age=86400")
        .body(axum::body::Body::from(bytes))
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}



async fn api_home_notification_video(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, nid)): Path<(String, i64)>,
) -> Result<Response, StatusCode> {
    let cur = current_user_email(&headers);
    if st.db.get_member_role(&id, cur.as_deref()).is_none() {
        return Err(StatusCode::FORBIDDEN);
    }
    let path = st.db.get_notification_video(&id, nid).ok_or(StatusCode::NOT_FOUND)?;
    let bytes = tokio::fs::read(&path).await.map_err(|_| StatusCode::NOT_FOUND)?;
    let total = bytes.len();
    if total == 0 {
        return Err(StatusCode::NOT_FOUND);
    }
    if let Some(rng) = headers.get(axum::http::header::RANGE).and_then(|v| v.to_str().ok()) {
        if let Some(spec) = rng.strip_prefix("bytes=") {
            let mut parts = spec.split('-');
            let start: usize = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
            let end_opt: Option<usize> = parts.next().filter(|s| !s.is_empty()).and_then(|s| s.parse().ok());
            if start < total {
                let end = end_opt.unwrap_or(total - 1).min(total - 1);
                if end >= start {
                    let slice = bytes[start..=end].to_vec();
                    return Response::builder()
                        .status(StatusCode::PARTIAL_CONTENT)
                        .header(axum::http::header::CONTENT_TYPE, "video/mp4")
                        .header(axum::http::header::ACCEPT_RANGES, "bytes")
                        .header(axum::http::header::CONTENT_LENGTH, slice.len())
                        .header(axum::http::header::CONTENT_RANGE, format!("bytes {start}-{end}/{total}"))
                        .header(axum::http::header::CACHE_CONTROL, "private, max-age=86400")
                        .body(axum::body::Body::from(slice))
                        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR);
                }
            }
            return Err(StatusCode::RANGE_NOT_SATISFIABLE);
        }
    }
    Response::builder()
        .status(StatusCode::OK)
        .header(axum::http::header::CONTENT_TYPE, "video/mp4")
        .header(axum::http::header::ACCEPT_RANGES, "bytes")
        .header(axum::http::header::CONTENT_LENGTH, total)
        .header(axum::http::header::CACHE_CONTROL, "private, max-age=86400")
        .body(axum::body::Body::from(bytes))
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}

fn parse_hhmm(s: &str) -> Option<u32> {
    let mut parts = s.trim().split(':');
    let h: u32 = parts.next()?.parse().ok()?;
    let m: u32 = parts.next()?.parse().ok()?;
    if h < 24 && m < 60 { Some(h * 60 + m) } else { None }
}

fn in_paris_schedule(start_hhmm: &str, end_hhmm: &str) -> bool {
    let (Some(start), Some(end)) = (parse_hhmm(start_hhmm), parse_hhmm(end_hhmm)) else {
        return true;
    };
    let paris = Utc::now().with_timezone(&Paris);
    let now_min = paris.hour() * 60 + paris.minute();
    if start <= end {
        now_min >= start && now_min <= end
    } else {
        // Overnight window e.g. 22:00 -> 07:00
        now_min >= start || now_min <= end
    }
}

async fn execute_camera_trigger_actions(
    http: &reqwest::Client,
    ha_url: &str,
    ha_token: &str,
    home_id: &str,
    cfg: &db::CameraConfigRecord,
    title: &str,
    detail: &str,
) {
    // 1. Optional Home Assistant action (e.g. turn on exterior light or siren switch)
    let act_eid = cfg.ha_action_entity.trim();
    if !act_eid.is_empty() && act_eid.contains('.') && !ha_url.is_empty() && !ha_token.is_empty() {
        let dom = act_eid.split('.').next().unwrap_or("homeassistant").to_string();
        let req = ha::HaServiceReq {
            domain: dom,
            service: "turn_on".to_string(),
            entity_id: act_eid.to_string(),
            data: None,
        };
        let _ = ha::call_service(http, ha_url, ha_token, &req).await;
    }
    // 2. Optional external Webhook POST (ntfy.sh, Slack, Discord, Telegram relay, custom)
    let wh = cfg.webhook_url.trim();
    if wh.starts_with("https://") || wh.starts_with("http://") {
        let payload = serde_json::json!({
            "source": "dari",
            "home_id": home_id,
            "entity_id": cfg.entity_id,
            "title": title,
            "message": detail,
            "text": format!("[Dari · {home_id}] {title} — {detail}"),
            "content": format!("**Dari · {home_id}** — {title}\n{detail}"),
            "ts": Utc::now().timestamp(),
        });
        let _ = http
            .post(wh)
            .header("Title", format!("Dari · {title}"))
            .json(&payload)
            .timeout(std::time::Duration::from_secs(8))
            .send()
            .await;
    }
}

async fn api_home_camera_config_get(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, entity_id)): Path<(String, String)>,
) -> Result<Json<db::CameraConfigRecord>, StatusCode> {
    let cur = current_user_email(&headers);
    if st.db.get_member_role(&id, cur.as_deref()).is_none() {
        return Err(StatusCode::FORBIDDEN);
    }
    let h = st.db.get_home(&id).ok_or(StatusCode::NOT_FOUND)?;
    let (url, tok, is_builtin) = resolve_home_ha(&st, &h).await;
    if entity_id.starts_with("camera.") {
        let integrations = st.db.list_home_integrations(&id);
        let assignments = st.db.list_entity_assignments();
        if !ha::entity_belongs_to_home(&st.http, &url, &tok, is_builtin, &id, &entity_id, &integrations, &assignments).await {
            return Err(StatusCode::FORBIDDEN);
        }
    }
    Ok(Json(st.db.get_camera_config(&id, &entity_id)))
}

async fn api_home_camera_config_put(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, entity_id)): Path<(String, String)>,
    Json(mut cfg): Json<db::CameraConfigRecord>,
) -> Result<Json<db::CameraConfigRecord>, (StatusCode, Json<serde_json::Value>)> {
    let cur = current_user_email(&headers);
    let role = st.db.get_member_role(&id, cur.as_deref()).unwrap_or_default();
    if !homes::can_manage(&role) {
        return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Rôle owner ou admin requis."}))));
    }
    let h = st.db.get_home(&id).ok_or_else(|| {
        (StatusCode::NOT_FOUND, Json(serde_json::json!({"error": "Maison introuvable."})))
    })?;
    let (url, tok, is_builtin) = resolve_home_ha(&st, &h).await;
    if entity_id.starts_with("camera.") {
        let integrations = st.db.list_home_integrations(&id);
        let assignments = st.db.list_entity_assignments();
        if !ha::entity_belongs_to_home(&st.http, &url, &tok, is_builtin, &id, &entity_id, &integrations, &assignments).await {
            return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Caméra non rattachée à cette maison."}))));
        }
    }
    cfg.home_id = id.clone();
    cfg.entity_id = entity_id.clone();
    cfg.cooldown_sec = cfg.cooldown_sec.clamp(0, 3600);
    cfg.wake_duration_sec = cfg.wake_duration_sec.clamp(15, 300);
    cfg.min_confidence = cfg.min_confidence.clamp(30, 90);
    cfg.pre_roll_sec = cfg.pre_roll_sec.clamp(3, 18);
    cfg.post_roll_sec = cfg.post_roll_sec.clamp(2, 10);
    if !matches!(cfg.power_mode.as_str(), "battery_pir" | "always_on" | "manual") {
        cfg.power_mode = "battery_pir".to_string();
    }
    enforce_ha_power_mode(&st, &mut cfg).await;
    cfg.frigate_name = cfg.frigate_name.trim().to_string();
    cfg.wake_sensor_entity = cfg.wake_sensor_entity.trim().to_string();
    st.db.upsert_camera_config(&cfg).map_err(|e| {
        (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({"error": format!("SQLite: {e}")})))
    })?;
    // Sync Frigate runtime state when switching between always_on (wired/PoE) and battery_pir (deep sleep)
    let st_sync = st.clone();
    let cfg_sync = cfg.clone();
    tokio::spawn(async move {
        let cfgs = st_sync.db.list_all_camera_configs();
        let assigns = st_sync.db.list_entity_assignments();
        let def_home = st_sync.db.list_all_home_integrations().first().map(|i| i.home_id.clone()).unwrap_or_else(|| "bulle".to_string());
        if let Some(fname) = frigate::resolve_frigate_name_for_entity(&st_sync.http, &cfg_sync.entity_id, &cfg_sync, &cfgs, &assigns, &def_home).await {
            if cfg_sync.power_mode == "always_on" && cfg_sync.enabled {
                let _ = frigate::set_camera_enabled(&st_sync.http, &fname, true, None).await;
            } else if cfg_sync.power_mode == "battery_pir" && frigate::remaining_sleep_sec(&fname).is_none() {
                let _ = frigate::set_camera_enabled(&st_sync.http, &fname, false, None).await;
            }
        }
        let sec = st_sync.secrets.read().await.clone();
        sync_all_warm_blink(&st_sync, &sec.ha_internal_url, &sec.ha_internal_token).await;
    });
    Ok(Json(cfg))
}

async fn api_home_frigate_status(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<frigate::FrigateStatusResp>, StatusCode> {
    let cur = current_user_email(&headers);
    if st.db.get_member_role(&id, cur.as_deref()).is_none() {
        return Err(StatusCode::FORBIDDEN);
    }
    let assignments = st.db.list_entity_assignments();
    let default_home = st
        .db
        .list_all_home_integrations()
        .first()
        .map(|i| i.home_id.clone())
        .unwrap_or_else(|| "bulle".to_string());
    let cfgs = st.db.list_all_camera_configs();
    Ok(Json(frigate::get_home_status(&st.http, &id, &cfgs, &assignments, &default_home).await))
}

async fn api_home_frigate_camera_toggle(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, name)): Path<(String, String)>,
    Json(req): Json<frigate::FrigateToggleReq>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let cur = current_user_email(&headers);
    let role = st.db.get_member_role(&id, cur.as_deref()).unwrap_or_default();
    if !homes::can_manage(&role) {
        return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Rôle owner ou admin requis."}))));
    }
    if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
        return Err((StatusCode::BAD_REQUEST, Json(serde_json::json!({"error": "Nom de caméra Frigate invalide."}))));
    }
    let assignments = st.db.list_entity_assignments();
    let default_home = st
        .db
        .list_all_home_integrations()
        .first()
        .map(|i| i.home_id.clone())
        .unwrap_or_else(|| "bulle".to_string());
    let cfgs = st.db.list_all_camera_configs();
    let (mapped_home, _) = frigate::map_camera_with_configs(&name, &cfgs, &assignments, &default_home);
    if mapped_home != id {
        return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Caméra Frigate non rattachée à cette maison."}))));
    }
    frigate::set_camera_enabled(&st.http, &name, req.enabled, req.auto_sleep_min)
        .await
        .map_err(|e| (StatusCode::BAD_GATEWAY, Json(serde_json::json!({"error": e}))))?;
    Ok(Json(serde_json::json!({ "ok": true, "camera": name, "enabled": req.enabled, "auto_sleep_in_sec": frigate::remaining_sleep_sec(&name) })))
}

async fn api_home_frigate_camera_wake(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, name)): Path<(String, String)>,
    Json(req): Json<frigate::FrigateWakeReq>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let cur = current_user_email(&headers);
    let role = st.db.get_member_role(&id, cur.as_deref()).unwrap_or_default();
    if !homes::can_manage(&role) {
        return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Rôle owner ou admin requis."}))));
    }
    if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
        return Err((StatusCode::BAD_REQUEST, Json(serde_json::json!({"error": "Nom de caméra Frigate invalide."}))));
    }
    let cfgs = st.db.list_all_camera_configs();
    let assignments = st.db.list_entity_assignments();
    let default_home = st
        .db
        .list_all_home_integrations()
        .first()
        .map(|i| i.home_id.clone())
        .unwrap_or_else(|| "bulle".to_string());
    let (mapped_home, entity_id) = frigate::map_camera_with_configs(&name, &cfgs, &assignments, &default_home);
    if mapped_home != id {
        return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Caméra Frigate non rattachée à cette maison."}))));
    }
    let cam_cfg = st.db.get_camera_config(&id, &entity_id);
    let dur = req.duration_sec.unwrap_or(cam_cfg.wake_duration_sec).clamp(15, 300);
    let reason = req.reason.unwrap_or_else(|| "Réveil manuel".to_string());
    let active_sec = frigate::wake_camera_for_seconds(&st.http, &name, dur, &reason)
        .await
        .map_err(|e| (StatusCode::BAD_GATEWAY, Json(serde_json::json!({"error": e}))))?;
    Ok(Json(serde_json::json!({
        "ok": true,
        "camera": name,
        "wake_sec": active_sec,
        "auto_sleep_in_sec": frigate::remaining_sleep_sec(&name),
    })))
}

async fn api_home_frigate_provision(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<frigate::FrigateProvisionReq>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let cur = current_user_email(&headers);
    let role = st.db.get_member_role(&id, cur.as_deref()).unwrap_or_default();
    if !homes::can_manage(&role) {
        return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Rôle owner ou admin requis."}))));
    }
    let _ = st.db.get_home(&id).ok_or_else(|| {
        (StatusCode::NOT_FOUND, Json(serde_json::json!({"error": "Maison introuvable."})))
    })?;
    let slug = frigate::slugify_camera(&req.name);
    if slug.len() < 2 {
        return Err((StatusCode::BAD_REQUEST, Json(serde_json::json!({"error": "Donnez un nom de caméra d’au moins 2 caractères."}))));
    }
    let power_mode = match req.power_mode.as_deref() {
        Some("battery_pir") => "battery_pir".to_string(),
        Some("manual") => "manual".to_string(),
        _ => "always_on".to_string(),
    };
    frigate::provision_camera(&st.http, &slug, &req.source_url)
        .await
        .map_err(|e| (StatusCode::BAD_GATEWAY, Json(serde_json::json!({"error": e}))))?;
    let entity_id = req
        .entity_id
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("frigate.{slug}"));
    let _ = st.db.set_entity_assignment(&entity_id, &id);
    let mut cfg = st.db.get_camera_config(&id, &entity_id);
    cfg.power_mode = power_mode.clone();
    cfg.frigate_name = slug.clone();
    let _ = st.db.upsert_camera_config(&cfg);
    Ok(Json(serde_json::json!({
        "ok": true,
        "frigate_name": slug,
        "entity_id": entity_id,
        "power_mode": power_mode,
    })))
}

async fn api_home_camera_config_test(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, entity_id)): Path<(String, String)>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let cur = current_user_email(&headers);
    let role = st.db.get_member_role(&id, cur.as_deref()).unwrap_or_default();
    if !homes::can_manage(&role) {
        return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Rôle owner ou admin requis."}))));
    }
    let h = st.db.get_home(&id).ok_or_else(|| {
        (StatusCode::NOT_FOUND, Json(serde_json::json!({"error": "Maison introuvable."})))
    })?;
    let (url, tok, is_builtin) = resolve_home_ha(&st, &h).await;
    if entity_id.starts_with("camera.") {
        let integrations = st.db.list_home_integrations(&id);
        let assignments = st.db.list_entity_assignments();
        if !ha::entity_belongs_to_home(&st.http, &url, &tok, is_builtin, &id, &entity_id, &integrations, &assignments).await {
            return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Caméra non rattachée à cette maison."}))));
        }
    }
    let cfg = st.db.get_camera_config(&id, &entity_id);
    let title = "Test trigger · Personne détectée";
    let detail = format!("Test manuel depuis le cockpit caméra ({})", h.name);
    let nid = st.db.add_notification(&id, "camera", "alert", title, &detail, Some(&entity_id)).unwrap_or(0);
    execute_camera_trigger_actions(&st.http, &url, &tok, &id, &cfg, title, &detail).await;
    Ok(Json(serde_json::json!({
        "ok": true,
        "notification_id": nid,
        "webhook_sent": !cfg.webhook_url.trim().is_empty(),
        "ha_action_sent": !cfg.ha_action_entity.trim().is_empty(),
    })))
}

fn emit_cam_event(st: &AppState, home_id: &str, payload: serde_json::Value) {
    let _ = st.ev_tx.send((home_id.to_string(), payload.to_string()));
}

fn pretty_cam_slug(eid: &str) -> String {
    let raw = eid.trim_start_matches("camera.").replace('_', " ");
    let mut chs = raw.chars();
    match chs.next() {
        None => "Caméra".to_string(),
        Some(f) => f.to_uppercase().collect::<String>() + chs.as_str(),
    }
}

fn in_camera_schedule(cfg: &db::CameraConfigRecord) -> bool {
    if !cfg.schedule_enabled {
        return true;
    }
    use chrono::Datelike;
    let paris = Utc::now().with_timezone(&Paris);
    let dow = paris.weekday().number_from_monday() as u8; // 1=Mon .. 7=Sun
    if !cfg.schedule_windows.is_empty() {
        return cfg.schedule_windows.iter().any(|w| {
            let day_ok = w.days.is_empty() || w.days.contains(&dow);
            day_ok && in_paris_schedule(&w.start, &w.end)
        });
    }
    let day_ok = cfg.schedule_days.is_empty() || cfg.schedule_days.contains(&dow);
    day_ok && in_paris_schedule(&cfg.schedule_start, &cfg.schedule_end)
}

async fn sync_all_warm_blink(st: &AppState, ha_url: &str, ha_token: &str) {
    if ha_url.trim().is_empty() || ha_token.trim().is_empty() {
        return;
    }
    let cfgs = st.db.list_all_camera_configs();
    let assigns = st.db.list_entity_assignments();
    let def_home = st.db.list_all_home_integrations().first().map(|i| i.home_id.clone()).unwrap_or_else(|| "bulle".to_string());
    // Home Assistant knows which Blink cameras run on battery AND whether a wired Blink Mini
    // shares its network_id with a Sync Module / battery cameras. Keeping a Blink Mini warm 24/7
    // on the same Blink network locks Sync Module 2 (`code 307: System is busy`) and starves
    // local-storage motion manifest polling for every battery camera on that network.
    let power_info = ha::blink_camera_power_info(&st.http, ha_url, ha_token).await.unwrap_or_default();
    st.blink_wired.write().await.extend(power_info.iter().map(|(k, &(w, _))| (k.clone(), w)));
    for c in &cfgs {
        let Some(&(w, _)) = power_info.get(&c.entity_id) else { continue };
        let want = power_mode_for_wired(w);
        if c.power_mode == want {
            continue;
        }
        // Read again just before writing: a config saved while Home Assistant was answering stays intact.
        let mut fresh = st.db.get_camera_config(&c.home_id, &c.entity_id);
        if fresh.power_mode == want {
            continue;
        }
        fresh.power_mode = want.to_string();
        match st.db.upsert_camera_config(&fresh) {
            Ok(()) => info!("Camera {} power mode aligned on Home Assistant: {want}", c.entity_id),
            Err(e) => warn!("Camera {} power mode alignment failed: {e}", c.entity_id),
        }
    }
    let mut warm: Vec<String> = Vec::new();
    for c in &cfgs {
        match power_info.get(&c.entity_id) {
            Some(&(false, _)) => continue,
            Some(&(true, true)) => {
                // Wired Blink Mini sharing a Sync Module network: stream on demand when viewed,
                // never lock the network 24/7 so Blink PIR motion clips & thumbnails sync cleanly.
                continue;
            }
            Some(&(true, false)) => {
                warm.push(c.entity_id.clone());
                continue;
            }
            None => {}
        }
        if c.power_mode == "always_on" && c.entity_id.starts_with("camera.") {
            // Skip cameras already owned by Frigate (e.g. Nest / RTSP)
            if frigate::resolve_frigate_name_for_entity(&st.http, &c.entity_id, c, &cfgs, &assigns, &def_home).await.is_none() {
                warm.push(c.entity_id.clone());
            }
        }
    }
    ha::sync_blink_warm(&st.http, ha_url, ha_token, &warm).await;
}

fn power_mode_for_wired(wired: bool) -> &'static str {
    if wired { "always_on" } else { "battery_pir" }
}

/// A camera whose power source Home Assistant reports keeps the matching mode, whatever the client asked.
async fn enforce_ha_power_mode(st: &AppState, cfg: &mut db::CameraConfigRecord) {
    if let Some(&w) = st.blink_wired.read().await.get(&cfg.entity_id) {
        cfg.power_mode = power_mode_for_wired(w).to_string();
    }
}

/// Strictly per-home real-time SSE stream (`event: cam_event`, <50 ms delivery, zero cross-home leak).
async fn api_home_events_sse(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Sse<impl tokio_stream::Stream<Item = Result<Event, std::convert::Infallible>>>, StatusCode> {
    let cur = current_user_email(&headers);
    if st.db.get_member_role(&id, cur.as_deref()).is_none() {
        return Err(StatusCode::FORBIDDEN);
    }
    let rx = st.ev_tx.subscribe();
    let target = id.clone();
    let stream = tokio_stream::wrappers::BroadcastStream::new(rx).filter_map(move |msg| match msg {
        Ok((hid, json_data)) if hid == target => Some(Ok(Event::default().event("cam_event").data(json_data))),
        _ => None,
    });
    Ok(Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(20)).text("ping")))
}

/// Batch list of all saved CameraConfigRecord entries for a home (drives Vue d'ensemble IA ON/OFF pills in 1 call).
async fn api_home_camera_ai_stats(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<std::collections::HashMap<String, CamAiTelemetry>>, StatusCode> {
    let cur = current_user_email(&headers);
    if st.db.get_member_role(&id, cur.as_deref()).is_none() {
        return Err(StatusCode::FORBIDDEN);
    }
    let assigns = st.db.list_entity_assignments();
    let def_home = st
        .db
        .list_all_home_integrations()
        .first()
        .map(|i| i.home_id.clone())
        .unwrap_or_else(|| "bulle".to_string());
    let snap = st.ai_stats.read().await;
    let out = snap
        .iter()
        .filter(|(eid, _)| {
            let owner = assigns.get(*eid).map(|s| s.as_str()).unwrap_or(def_home.as_str());
            owner == id
        })
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    Ok(Json(out))
}

async fn api_home_camera_configs_list(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Vec<db::CameraConfigRecord>>, StatusCode> {
    let cur = current_user_email(&headers);
    if st.db.get_member_role(&id, cur.as_deref()).is_none() {
        return Err(StatusCode::FORBIDDEN);
    }
    let list: Vec<db::CameraConfigRecord> = st
        .db
        .list_all_camera_configs()
        .into_iter()
        .filter(|c| c.home_id == id)
        .collect();
    Ok(Json(list))
}

#[derive(Deserialize)]
struct ToggleAiReq {
    enabled: bool,
    #[serde(default)]
    power_mode: Option<String>,
}

/// 1-click detection ON/OFF (and optional power_mode switch) directly from Vue d'ensemble!
async fn api_home_ha_camera_toggle_ai(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, entity_id)): Path<(String, String)>,
    Json(req): Json<ToggleAiReq>,
) -> Result<Json<db::CameraConfigRecord>, (StatusCode, Json<serde_json::Value>)> {
    let cur = current_user_email(&headers);
    let role = st.db.get_member_role(&id, cur.as_deref()).unwrap_or_default();
    if !homes::can_manage(&role) {
        return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Rôle owner ou admin requis."}))));
    }
    let h = st.db.get_home(&id).ok_or_else(|| {
        (StatusCode::NOT_FOUND, Json(serde_json::json!({"error": "Maison introuvable."})))
    })?;
    let (url, tok, is_builtin) = resolve_home_ha(&st, &h).await;
    let integrations = st.db.list_home_integrations(&id);
    let assignments = st.db.list_entity_assignments();
    if !ha::entity_belongs_to_home(&st.http, &url, &tok, is_builtin, &id, &entity_id, &integrations, &assignments).await {
        return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Caméra non autorisée."}))));
    }
    let mut cfg = st.db.get_camera_config(&id, &entity_id);
    let prev_pm = cfg.power_mode.clone();
    cfg.enabled = req.enabled;
    if let Some(pm) = req.power_mode {
        if matches!(pm.as_str(), "battery_pir" | "always_on" | "manual") {
            cfg.power_mode = pm;
        }
    }
    enforce_ha_power_mode(&st, &mut cfg).await;
    let power_mode_changed = cfg.power_mode != prev_pm;
    st.db.upsert_camera_config(&cfg).map_err(|e| {
        (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({"error": format!("SQLite: {e}")})))
    })?;

    // Best-effort sync HA Blink camera motion switch + Frigate/Blink warm state
    let st_bg = st.clone();
    let cfg_bg = cfg.clone();
    let u_bg = url.clone();
    let t_bg = tok.clone();
    let eid_bg = entity_id.clone();
    tokio::spawn(async move {
        let slug = eid_bg.trim_start_matches("camera.");
        let sw_eid = format!("switch.{slug}_detection_de_mouvement_de_la_camera");
        let _ = ha::call_service(
            &st_bg.http,
            &u_bg,
            &t_bg,
            &ha::HaServiceReq {
                domain: "switch".to_string(),
                service: if cfg_bg.enabled { "turn_on" } else { "turn_off" }.to_string(),
                entity_id: sw_eid,
                data: None,
            },
        )
        .await;
        if power_mode_changed {
            let all_cfgs = st_bg.db.list_all_camera_configs();
            let assigns = st_bg.db.list_entity_assignments();
            let def_h = st_bg.db.list_all_home_integrations().first().map(|i| i.home_id.clone()).unwrap_or_else(|| "bulle".to_string());
            if let Some(fname) = frigate::resolve_frigate_name_for_entity(&st_bg.http, &eid_bg, &cfg_bg, &all_cfgs, &assigns, &def_h).await {
                let want_on = cfg_bg.power_mode == "always_on" && cfg_bg.enabled;
                let _ = frigate::set_camera_enabled(&st_bg.http, &fname, want_on, None).await;
            }
        }
        sync_all_warm_blink(&st_bg, &u_bg, &t_bg).await;
    });

    Ok(Json(cfg))
}

/// Tesla Sentry Dashcam: archive the EXACT last 15s already buffered in RAM (+ emerald-green YOLOX box JPEG)!
async fn api_home_ha_camera_save_clip(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, entity_id)): Path<(String, String)>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let cur = current_user_email(&headers);
    let role = st.db.get_member_role(&id, cur.as_deref()).unwrap_or_default();
    if !homes::can_manage(&role) {
        return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Rôle owner ou admin requis."}))));
    }
    let h = st.db.get_home(&id).ok_or_else(|| {
        (StatusCode::NOT_FOUND, Json(serde_json::json!({"error": "Maison introuvable."})))
    })?;
    let (url, tok, is_builtin) = resolve_home_ha(&st, &h).await;
    let integrations = st.db.list_home_integrations(&id);
    let assignments = st.db.list_entity_assignments();
    if !ha::entity_belongs_to_home(&st.http, &url, &tok, is_builtin, &id, &entity_id, &integrations, &assignments).await {
        return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Caméra non autorisée."}))));
    }
    let cfg = st.db.get_camera_config(&id, &entity_id);
    let clip_opt = ha::fetch_blink_preroll_clip_opts(&st.http, &url, &tok, &entity_id, cfg.pre_roll_sec.max(15), 2, 10, true).await;
    let (mp4_opt, trig_off, dur_s) = match clip_opt {
        Some((b, off, dur)) => (Some(b), off, dur),
        None => (None, None, None),
    };
    let jpg_opt = match ha::fetch_blink_live_frame(&st.http, &url, &tok, &entity_id).await {
        Some(b) => Some(b),
        None => ha::fetch_camera_snapshot_bytes(&st.http, &url, &tok, &entity_id).await,
    };
    if mp4_opt.is_none() && jpg_opt.is_none() {
        return Err((StatusCode::CONFLICT, Json(serde_json::json!({"error": "Flux vidéo indisponible ou caméra hors ligne — ouvrez le direct puis réessayez."}))));
    }
    let cam_lbl = pretty_cam_slug(&entity_id);
    let dur_tag = dur_s.map(|d| format!("{} s", d.round() as u32)).unwrap_or_else(|| "−15 s".to_string());
    let mut title = if mp4_opt.is_some() {
        format!("Clip sauvegardé ({dur_tag})")
    } else {
        "Photo sauvegardée".to_string()
    };
    let mut sev = "info";
    let mut detail = match dur_s {
        Some(d) => format!("{cam_lbl} · dashcam {d:.1} s"),
        None => format!("{cam_lbl} · capture instantanée (pas de tampon pré-roll sur cette caméra)"),
    };
    let mut final_jpg = jpg_opt.clone();
    let mut det_count = 0usize;
    let mut saved_dets: Vec<frigate::YoloxDetection> = Vec::new();
    if let Some(ref raw_j) = jpg_opt {
        let min_c = (cfg.min_confidence.clamp(30, 90) as f64) / 100.0;
        if let Some(yres) = frigate::classify_snapshot_yolox_ext(&st.http, raw_j, min_c, cfg.show_bbox).await {
            if !yres.detections.is_empty() {
                det_count = yres.detections.len();
                saved_dets = yres.detections.clone();
                if cfg.show_bbox {
                    if let Some(ann) = yres.annotated_jpg { final_jpg = Some(ann); }
                }
                let (nt, ns) = frigate::format_yolox_hit_fr(&yres.detections[0]);
                let sum = yres.detections.iter().take(3)
                    .map(|d| format!("{} {:.0} %", d.label_fr, d.score * 100.0))
                    .collect::<Vec<_>>()
                    .join(", ");
                title = nt;
                sev = ns;
                detail = format!("{cam_lbl} · dashcam + IA ({sum})");
            }
        }
    }
    let nid = st.db.add_notification(&id, "camera", sev, &title, &detail, Some(&entity_id)).map_err(|e| {
        (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({"error": format!("SQLite: {e}")})))
    })?;
    if !saved_dets.is_empty() || trig_off.is_some() {
        let ms = frigate::build_notif_meta(&saved_dets, None, trig_off, dur_s);
        let _ = st.db.set_notification_meta(nid, &ms);
    }
    let base_dir = st.config_path.parent().unwrap_or(std::path::Path::new(".")).join("events").join(&id);
    let _ = std::fs::create_dir_all(&base_dir);
    let mut has_img = false;
    let mut has_vid = false;
    if let Some(jb) = final_jpg {
        let jp = base_dir.join(format!("{nid}.jpg"));
        if std::fs::write(&jp, &jb).is_ok() {
            let _ = st.db.set_notification_image(nid, &jp.to_string_lossy());
            has_img = true;
        }
    }
    if let Some(mb) = mp4_opt {
        let mp = base_dir.join(format!("{nid}.mp4"));
        if std::fs::write(&mp, &mb).is_ok() {
            let _ = st.db.set_notification_video(nid, &mp.to_string_lossy());
            has_vid = true;
        }
    }
    emit_cam_event(&st, &id, serde_json::json!({
        "kind": "new",
        "id": nid,
        "entity_id": entity_id,
        "title": title,
        "detail": detail,
        "severity": sev,
        "has_image": has_img,
        "has_video": has_vid,
        "ts": Utc::now().timestamp(),
    }));
    Ok(Json(serde_json::json!({
        "ok": true,
        "id": nid,
        "title": title,
        "has_image": has_img,
        "has_video": has_vid,
        "detections": det_count,
        "duration_sec": dur_s,
    })))
}

/// Save a live HD camera photo directly into Dari's 90-day Event History (SQLite + disk + SSE),
/// instead of forcing a file download onto the user's computer. Accepts an optional browser-captured
/// JPEG body (instant frame from WebRTC/MSE `<video>`) or pulls directly from the server RAM ring.
async fn api_home_ha_camera_save_photo(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, entity_id)): Path<(String, String)>,
    body: axum::body::Bytes,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let cur = current_user_email(&headers);
    let role = st.db.get_member_role(&id, cur.as_deref()).unwrap_or_default();
    if !homes::can_manage(&role) {
        return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Rôle owner ou admin requis."}))));
    }
    let h = st.db.get_home(&id).ok_or_else(|| {
        (StatusCode::NOT_FOUND, Json(serde_json::json!({"error": "Maison introuvable."})))
    })?;
    let (url, tok, is_builtin) = resolve_home_ha(&st, &h).await;
    let integrations = st.db.list_home_integrations(&id);
    let assignments = st.db.list_entity_assignments();
    if !ha::entity_belongs_to_home(&st.http, &url, &tok, is_builtin, &id, &entity_id, &integrations, &assignments).await {
        return Err((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "Caméra non autorisée."}))));
    }
    let raw_jpg: Vec<u8> = if body.len() >= 2048 && body.starts_with(&[0xFF, 0xD8]) {
        body.to_vec()
    } else if let Some(b) = ha::fetch_blink_live_frame(&st.http, &url, &tok, &entity_id).await {
        b
    } else if let Some(b) = ha::fetch_camera_snapshot_bytes(&st.http, &url, &tok, &entity_id).await {
        b
    } else {
        return Err((StatusCode::CONFLICT, Json(serde_json::json!({"error": "Image indisponible — attendez l’affichage du direct puis réessayez."}))));
    };

    let cfg = st.db.get_camera_config(&id, &entity_id);
    let cam_lbl = pretty_cam_slug(&entity_id);
    let mut title = "Photo sauvegardée".to_string();
    let mut sev = "info";
    let mut detail = format!("{cam_lbl} · capture directe");
    let mut final_jpg = raw_jpg.clone();
    let mut saved_dets: Vec<frigate::YoloxDetection> = Vec::new();
    let min_c = (cfg.min_confidence.clamp(30, 90) as f64) / 100.0;
    if let Some(yres) = frigate::classify_snapshot_yolox_ext(&st.http, &raw_jpg, min_c, cfg.show_bbox).await {
        let matched = frigate::filter_detections_for_config(&yres.detections, &cfg);
        if !matched.is_empty() {
            saved_dets = matched;
            if cfg.show_bbox {
                if let Some(ann) = frigate::annotate_snapshot_yolox(&st.http, &raw_jpg, &saved_dets).await {
                    final_jpg = ann;
                }
            }
            let (nt, ns) = frigate::format_yolox_hit_fr(&saved_dets[0]);
            let sum = saved_dets.iter().take(3)
                .map(|d| format!("{} {:.0} %", d.label_fr, d.score * 100.0))
                .collect::<Vec<_>>()
                .join(", ");
            title = format!("Photo · {nt}");
            sev = ns;
            detail = format!("{cam_lbl} · capture + IA ({sum})");
        }
    }

    let nid = st.db.add_notification(&id, "camera", sev, &title, &detail, Some(&entity_id)).map_err(|e| {
        (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({"error": format!("SQLite: {e}")})))
    })?;
    if !saved_dets.is_empty() {
        let ms = frigate::build_notif_meta(&saved_dets, None, None, None);
        let _ = st.db.set_notification_meta(nid, &ms);
    }
    let base_dir = st.config_path.parent().unwrap_or(std::path::Path::new(".")).join("events").join(&id);
    let _ = std::fs::create_dir_all(&base_dir);
    let jp = base_dir.join(format!("{nid}.jpg"));
    if std::fs::write(&jp, &final_jpg).is_ok() {
        let _ = st.db.set_notification_image(nid, &jp.to_string_lossy());
    }
    emit_cam_event(&st, &id, serde_json::json!({
        "kind": "new",
        "id": nid,
        "entity_id": entity_id,
        "title": title,
        "detail": detail,
        "severity": sev,
        "has_image": true,
        "has_video": false,
        "ts": Utc::now().timestamp(),
    }));
    Ok(Json(serde_json::json!({
        "ok": true,
        "id": nid,
        "title": title,
        "detail": detail,
        "has_image": true,
        "detections": saved_dets.len(),
    })))
}
