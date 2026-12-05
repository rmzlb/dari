use crate::db::CameraRecord;
use crate::freebox::FreeboxHost;
use axum::{
    body::Body,
    http::{header, StatusCode},
    response::Response,
};
use serde::{Deserialize, Serialize};
use std::net::{IpAddr, SocketAddr};
use std::time::Duration;
use tokio::net::TcpStream;
use tracing::{info, warn};

pub const GO2RTC_BASE: &str = "http://127.0.0.1:1984";

#[derive(Debug, Clone, Serialize)]
pub struct CameraPublic {
    pub id: String,
    pub name: String,
    pub location: String,
    pub kind: String,
    pub source_masked: String,
    pub enabled: bool,
    pub created_at: i64,
    pub stream_mp4: String,
    pub stream_mjpeg: String,
    pub snapshot_url: String,
    pub local_direct: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CameraCreateReq {
    pub id: Option<String>,
    pub name: String,
    pub location: Option<String>,
    pub kind: Option<String>,
    pub source_url: String,
    pub enabled: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
pub struct CamerasOverview {
    pub go2rtc_online: bool,
    pub go2rtc_version: Option<String>,
    pub cameras: Vec<CameraPublic>,
}

#[derive(Debug, Clone, Serialize)]
pub struct LanScanFinding {
    pub ip: String,
    pub name: String,
    pub vendor: String,
    pub mac: String,
    pub open_ports: Vec<u16>,
    pub detected_role: String,
    pub direct_stream_possible: bool,
    pub suggested_kind: String,
    pub suggested_url: String,
    pub note: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct LanScanResponse {
    pub scanned_hosts: usize,
    pub subnet: String,
    pub deco_nat_warning: bool,
    pub findings: Vec<LanScanFinding>,
}

pub fn mask_source_url(url: &str) -> String {
    if let Some(scheme_idx) = url.find("://") {
        let rest = &url[scheme_idx + 3..];
        if let Some(at_idx) = rest.find('@') {
            let creds = &rest[..at_idx];
            let host_part = &rest[at_idx + 1..];
            if let Some(colon_idx) = creds.find(':') {
                let user = &creds[..colon_idx];
                return format!("{}://{}:••••@{}", &url[..scheme_idx], user, host_part);
            }
            return format!("{}://••••@{}", &url[..scheme_idx], host_part);
        }
    }
    url.to_string()
}

pub fn to_public(c: &CameraRecord) -> CameraPublic {
    let lower = c.source_url.to_lowercase();
    let local_direct = lower.starts_with("rtsp://")
        || lower.starts_with("rtsps://")
        || lower.starts_with("tapo://")
        || lower.starts_with("onvif://")
        || lower.starts_with("homekit://")
        || lower.contains("192.168.")
        || lower.contains("10.");

    CameraPublic {
        id: c.id.clone(),
        name: c.name.clone(),
        location: c.location.clone(),
        kind: c.kind.clone(),
        source_masked: mask_source_url(&c.source_url),
        enabled: c.enabled,
        created_at: c.created_at,
        stream_mp4: format!("/api/cameras/{}/mp4", c.id),
        stream_mjpeg: format!("/api/cameras/{}/mjpeg", c.id),
        snapshot_url: format!("/api/cameras/{}/snapshot", c.id),
        local_direct,
    }
}

pub fn stream_key(id: &str) -> String {
    let clean: String = id
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || *ch == '_' || *ch == '-')
        .collect();
    format!("cam_{clean}")
}

pub fn make_cam_id(name: &str) -> String {
    let mut slug: String = name
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    while slug.contains("--") {
        slug = slug.replace("--", "-");
    }
    slug = slug.trim_matches('-').to_string();
    if slug.is_empty() {
        slug = "camera".to_string();
    }
    let suffix = chrono::Utc::now().timestamp() % 10000;
    format!("{slug}-{suffix}")
}

pub async fn go2rtc_info(client: &reqwest::Client) -> (bool, Option<String>) {
    let url = format!("{GO2RTC_BASE}/api");
    match client.get(&url).timeout(Duration::from_secs(2)).send().await {
        Ok(resp) if resp.status().is_success() => {
            if let Ok(v) = resp.json::<serde_json::Value>().await {
                let ver = v.get("version").and_then(|s| s.as_str()).map(String::from);
                return (true, ver);
            }
            (true, None)
        }
        _ => (false, None),
    }
}

pub async fn sync_camera_to_go2rtc(client: &reqwest::Client, cam: &CameraRecord) -> Result<(), String> {
    let key = stream_key(&cam.id);
    if !cam.enabled {
        let _ = delete_camera_from_go2rtc(client, &cam.id).await;
        return Ok(());
    }
    let resp = client
        .put(format!("{GO2RTC_BASE}/api/streams"))
        .query(&[("name", key.as_str()), ("src", cam.source_url.as_str())])
        .timeout(Duration::from_secs(4))
        .send()
        .await
        .map_err(|e| format!("go2rtc injoignable: {e}"))?;
    if !resp.status().is_success() {
        let st = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!("go2rtc HTTP {st}: {body}"));
    }
    info!("Synced camera {} -> go2rtc stream {}", cam.id, key);
    Ok(())
}

pub async fn delete_camera_from_go2rtc(client: &reqwest::Client, id: &str) -> Result<(), String> {
    let key = stream_key(id);
    let _ = client
        .delete(format!("{GO2RTC_BASE}/api/streams"))
        .query(&[("src", key.as_str())])
        .timeout(Duration::from_secs(3))
        .send()
        .await;
    Ok(())
}

pub async fn sync_all_cameras(client: &reqwest::Client, cams: &[CameraRecord]) {
    for c in cams {
        if let Err(e) = sync_camera_to_go2rtc(client, c).await {
            warn!("go2rtc sync failed for {}: {e}", c.id);
        }
    }
}

pub async fn proxy_snapshot(client: &reqwest::Client, id: &str) -> Result<Response, StatusCode> {
    let key = stream_key(id);
    let resp = client
        .get(format!("{GO2RTC_BASE}/api/frame.jpeg"))
        .query(&[("src", key.as_str())])
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)?;

    if !resp.status().is_success() {
        return Err(StatusCode::BAD_GATEWAY);
    }
    let bytes = resp.bytes().await.map_err(|_| StatusCode::BAD_GATEWAY)?;
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "image/jpeg")
        .header(header::CACHE_CONTROL, "no-store, no-cache")
        .body(Body::from(bytes))
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}

pub async fn proxy_stream(client: &reqwest::Client, id: &str, format: &str) -> Result<Response, StatusCode> {
    let key = stream_key(id);
    let (endpoint, default_ct) = match format {
        "mjpeg" => ("/api/stream.mjpeg", "multipart/x-mixed-replace; boundary=frame"),
        _ => ("/api/stream.mp4", "video/mp4"),
    };

    let resp = client
        .get(format!("{GO2RTC_BASE}{endpoint}"))
        .query(&[("src", key.as_str())])
        .send()
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)?;

    if !resp.status().is_success() {
        return Err(StatusCode::BAD_GATEWAY);
    }

    let ct = resp
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or(default_ct)
        .to_string();

    let body = Body::from_stream(resp.bytes_stream());
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, ct)
        .header(header::CACHE_CONTROL, "no-store")
        .body(body)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}

/// Scans active Freebox LAN hosts (over WireGuard) for local camera & domotique ports.
pub async fn scan_lan_devices(hosts: &[FreeboxHost]) -> LanScanResponse {
    let ports: &[u16] = &[554, 8554, 2020, 8800, 8000, 9000, 80, 8080, 6668, 1883, 502];

    let active_hosts: Vec<FreeboxHost> = hosts
        .iter()
        .filter(|h| h.active && !h.ip.is_empty() && h.ip != "192.168.1.254")
        .cloned()
        .collect();

    let deco_nat_warning = active_hosts.iter().any(|h| {
        h.name.to_lowercase().contains("deco")
            || h.vendor.to_lowercase().contains("tp-link")
    });

    let mut handles = Vec::new();
    for h in active_hosts.iter().cloned() {
        handles.push(tokio::spawn(async move {
            let ip_addr: IpAddr = match h.ip.parse() {
                Ok(ip) => ip,
                Err(_) => return None,
            };
            let mut port_tasks = Vec::new();
            for &p in ports {
                port_tasks.push(tokio::spawn(async move {
                    let addr = SocketAddr::new(ip_addr, p);
                    match tokio::time::timeout(Duration::from_millis(550), TcpStream::connect(addr)).await {
                        Ok(Ok(_)) => Some(p),
                        _ => None,
                    }
                }));
            }
            let mut open = Vec::new();
            for t in port_tasks {
                if let Ok(Some(p)) = t.await {
                    open.push(p);
                }
            }
            open.sort();

            let lower_vendor = h.vendor.to_lowercase();
            let lower_name = h.name.to_lowercase();

            let has_cam_port = open.iter().any(|p| matches!(p, 554 | 8554 | 2020 | 8800 | 8000 | 9000));
            let has_iot_port = open.iter().any(|p| matches!(p, 6668 | 1883 | 502));
            let is_cam_brand = lower_vendor.contains("reolink")
                || lower_vendor.contains("hikvision")
                || lower_vendor.contains("dahua")
                || lower_vendor.contains("tapo")
                || lower_vendor.contains("amcrest")
                || lower_vendor.contains("ubiquiti")
                || lower_vendor.contains("imou")
                || lower_vendor.contains("ezviz")
                || lower_vendor.contains("blink")
                || lower_vendor.contains("amazon")
                || lower_vendor.contains("nest")
                || lower_vendor.contains("google")
                || lower_name.contains("cam")
                || lower_name.contains("tapo")
                || lower_name.contains("blink")
                || lower_name.contains("nest")
                || lower_name.contains("reolink")
                || lower_name.contains("doorbell")
                || lower_name.contains("sonnette");

            let is_ac_brand = lower_vendor.contains("daikin")
                || lower_vendor.contains("mitsubishi")
                || lower_vendor.contains("midea")
                || lower_vendor.contains("tuya")
                || lower_vendor.contains("espressif")
                || lower_vendor.contains("shelly")
                || lower_vendor.contains("netatmo")
                || lower_name.contains("clim")
                || lower_name.contains("ac-")
                || lower_name.contains("thermostat")
                || lower_name.contains("shelly");

            if !has_cam_port && !has_iot_port && !is_cam_brand && !is_ac_brand {
                return None;
            }

            let (role, direct, kind, url, note) = if lower_vendor.contains("blink") || lower_name.contains("blink") {
                (
                    "Caméra / Sync Blink".into(),
                    false,
                    "blink".into(),
                    "".into(),
                    "Blink n'expose pas de RTSP local — nécessite le connecteur Blink (compte + 2FA)".into(),
                )
            } else if lower_vendor.contains("nest") || lower_name.contains("nest") {
                (
                    "Google Nest".into(),
                    false,
                    "nest".into(),
                    "".into(),
                    "Nest n'expose pas de RTSP local — passe par Google SDM API (5 $ unique)".into(),
                )
            } else if open.contains(&2020) || lower_name.contains("tapo") {
                (
                    "Caméra TP-Link Tapo (direct local)".into(),
                    true,
                    "tapo".into(),
                    format!("rtsp://USER:PASS@{}:554/stream1", h.ip),
                    "Flux RTSP/ONVIF 100% local détecté (port 2020/554) — zéro cloud !".into(),
                )
            } else if open.contains(&554) || open.contains(&8554) {
                let p = if open.contains(&554) { 554 } else { 8554 };
                (
                    "Caméra IP RTSP (direct local)".into(),
                    true,
                    "rtsp".into(),
                    format!("rtsp://USER:PASS@{}:{}/stream1", h.ip, p),
                    format!("Port RTSP {p} ouvert en local — flux direct via go2rtc sans cloud !"),
                )
            } else if open.contains(&9000) || open.contains(&8000) {
                (
                    "Caméra IP / NVR (local)".into(),
                    true,
                    "onvif".into(),
                    format!("rtsp://USER:PASS@{}:554/h264Preview_01_main", h.ip),
                    "Port Reolink/Hikvision détecté — activer RTSP dans l'app pour flux local direct".into(),
                )
            } else if open.contains(&6668) || is_ac_brand {
                (
                    "Domotique / Clim / Capteur local".into(),
                    true,
                    "iot".into(),
                    format!("http://{}", h.ip),
                    "Appareil domotique détecté sur le LAN (Tuya/Shelly/Clim) — pilotable localement".into(),
                )
            } else {
                (
                    "Appareil connecté potentiel".into(),
                    false,
                    "rtsp".into(),
                    format!("http://{}", h.ip),
                    "Détecté par nom/fabricant — vérifier si RTSP ou API locale activable".into(),
                )
            };

            Some(LanScanFinding {
                ip: h.ip,
                name: h.name,
                vendor: h.vendor,
                mac: h.mac,
                open_ports: open,
                detected_role: role,
                direct_stream_possible: direct,
                suggested_kind: kind,
                suggested_url: url,
                note,
            })
        }));
    }

    let mut findings = Vec::new();
    for handle in handles {
        if let Ok(Some(f)) = handle.await {
            findings.push(f);
        }
    }

    LanScanResponse {
        scanned_hosts: active_hosts.len(),
        subnet: "192.168.1.0/24".into(),
        deco_nat_warning,
        findings,
    }
}
