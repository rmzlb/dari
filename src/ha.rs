use axum::{
    body::Body,
    http::{header, StatusCode},
    response::Response,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::Duration;
use tracing::info;

#[derive(Debug, Clone, Serialize)]
pub struct HaEntity {
    pub entity_id: String,
    pub domain: String,
    pub name: String,
    pub state: String,
    pub unit: Option<String>,
    pub device_class: Option<String>,
    pub current_temp: Option<f64>,
    pub target_temp: Option<f64>,
    pub hvac_modes: Vec<String>,
    pub brightness_pct: Option<u8>,
    pub last_changed: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct HaOverview {
    pub configured: bool,
    pub reachable: bool,
    pub ha_url: String,
    pub version: Option<String>,
    pub total_entities: usize,
    pub power_w: Option<f64>,
    pub climates: Vec<HaEntity>,
    pub switches_lights: Vec<HaEntity>,
    pub locks: Vec<HaEntity>,
    pub sensors: Vec<HaEntity>,
    pub cameras: Vec<HaEntity>,
    pub trackers: Vec<HaEntity>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct HaConfigReq {
    pub ha_url: String,
    pub ha_token: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct HaServiceReq {
    pub domain: String,
    pub service: String,
    pub entity_id: String,
    #[serde(default)]
    pub data: Option<Value>,
}

#[derive(Debug, Clone, Serialize)]
pub struct HaTestResult {
    pub ok: bool,
    pub version: Option<String>,
    pub entity_count: usize,
    pub message: String,
}

fn clean_base(url: &str) -> String {
    url.trim().trim_end_matches('/').to_string()
}

pub async fn test_connection(client: &reqwest::Client, url: &str, token: &str) -> HaTestResult {
    let base = clean_base(url);
    let tok = token.trim();
    if base.is_empty() || tok.is_empty() {
        return HaTestResult {
            ok: false,
            version: None,
            entity_count: 0,
            message: "URL Home Assistant et token longue durée requis.".into(),
        };
    }

    let cfg_resp = client
        .get(format!("{base}/api/config"))
        .bearer_auth(tok)
        .timeout(Duration::from_secs(6))
        .send()
        .await;

    let version = match cfg_resp {
        Ok(r) if r.status().is_success() => r
            .json::<Value>()
            .await
            .ok()
            .and_then(|v| v.get("version").and_then(|s| s.as_str()).map(String::from)),
        Ok(r) if r.status().as_u16() == 401 => {
            return HaTestResult {
                ok: false,
                version: None,
                entity_count: 0,
                message: "Token Home Assistant refusé (HTTP 401).".into(),
            };
        }
        Ok(r) => {
            return HaTestResult {
                ok: false,
                version: None,
                entity_count: 0,
                message: format!("Home Assistant a répondu HTTP {}.", r.status()),
            };
        }
        Err(e) => {
            return HaTestResult {
                ok: false,
                version: None,
                entity_count: 0,
                message: format!("Home Assistant injoignable ({e})."),
            };
        }
    };

    let count = match client
        .get(format!("{base}/api/states"))
        .bearer_auth(tok)
        .timeout(Duration::from_secs(8))
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => r
            .json::<Vec<Value>>()
            .await
            .map(|v| v.len())
            .unwrap_or(0),
        _ => 0,
    };

    HaTestResult {
        ok: true,
        version: version.clone(),
        entity_count: count,
        message: format!(
            "Connecté à Home Assistant {} · {} entités détectées.",
            version.unwrap_or_default(),
            count
        ),
    }
}

pub async fn fetch_overview(client: &reqwest::Client, url: &str, token: &str) -> HaOverview {
    let base = clean_base(url);
    let tok = token.trim();
    if base.is_empty() || tok.is_empty() {
        return HaOverview {
            configured: false,
            reachable: false,
            ha_url: base,
            version: None,
            total_entities: 0,
            power_w: None,
            climates: Vec::new(),
            switches_lights: Vec::new(),
            locks: Vec::new(),
            sensors: Vec::new(),
            cameras: Vec::new(),
            trackers: Vec::new(),
            error: None,
        };
    }

    let states_resp = client
        .get(format!("{base}/api/states"))
        .bearer_auth(tok)
        .timeout(Duration::from_secs(8))
        .send()
        .await;

    let raw_states: Vec<Value> = match states_resp {
        Ok(r) if r.status().is_success() => match r.json::<Vec<Value>>().await {
            Ok(v) => v,
            Err(e) => {
                return HaOverview {
                    configured: true,
                    reachable: false,
                    ha_url: base,
                    version: None,
                    total_entities: 0,
                    power_w: None,
                    climates: Vec::new(),
                    switches_lights: Vec::new(),
                    locks: Vec::new(),
                    sensors: Vec::new(),
                    cameras: Vec::new(),
                    trackers: Vec::new(),
                    error: Some(format!("JSON HA invalide: {e}")),
                };
            }
        },
        Ok(r) => {
            return HaOverview {
                configured: true,
                reachable: false,
                ha_url: base,
                version: None,
                total_entities: 0,
                power_w: None,
                climates: Vec::new(),
                switches_lights: Vec::new(),
                locks: Vec::new(),
                sensors: Vec::new(),
                cameras: Vec::new(),
                trackers: Vec::new(),
                error: Some(format!("Home Assistant HTTP {}", r.status())),
            };
        }
        Err(e) => {
            return HaOverview {
                configured: true,
                reachable: false,
                ha_url: base,
                version: None,
                total_entities: 0,
                power_w: None,
                climates: Vec::new(),
                switches_lights: Vec::new(),
                locks: Vec::new(),
                sensors: Vec::new(),
                cameras: Vec::new(),
                trackers: Vec::new(),
                error: Some(format!("Home Assistant injoignable ({e})")),
            };
        }
    };

    let version = client
        .get(format!("{base}/api/config"))
        .bearer_auth(tok)
        .timeout(Duration::from_secs(3))
        .send()
        .await
        .ok()
        .and_then(|r| if r.status().is_success() { Some(r) } else { None });
    let version = match version {
        Some(r) => r
            .json::<Value>()
            .await
            .ok()
            .and_then(|v| v.get("version").and_then(|s| s.as_str()).map(String::from)),
        None => None,
    };

    let total_entities = raw_states.len();
    let mut climates = Vec::new();
    let mut switches_lights = Vec::new();
    let mut locks = Vec::new();
    let mut sensors = Vec::new();
    let mut cameras = Vec::new();
    let mut trackers = Vec::new();
    let mut power_sum = 0.0f64;
    let mut has_power = false;

    for st in raw_states {
        let Some(eid) = st.get("entity_id").and_then(|s| s.as_str()) else { continue };
        let domain = eid.split('.').next().unwrap_or("").to_string();
        let state = st.get("state").and_then(|s| s.as_str()).unwrap_or("unknown").to_string();
        let attrs = st.get("attributes").unwrap_or(&Value::Null);
        let name = attrs
            .get("friendly_name")
            .and_then(|s| s.as_str())
            .unwrap_or(eid)
            .to_string();
        let unit = attrs.get("unit_of_measurement").and_then(|s| s.as_str()).map(String::from);
        let device_class = attrs.get("device_class").and_then(|s| s.as_str()).map(String::from);
        let current_temp = attrs.get("current_temperature").and_then(|x| x.as_f64());
        let target_temp = attrs.get("temperature").and_then(|x| x.as_f64());
        let hvac_modes = attrs
            .get("hvac_modes")
            .and_then(|a| a.as_array())
            .map(|arr| arr.iter().filter_map(|x| x.as_str().map(String::from)).collect())
            .unwrap_or_default();
        let brightness_pct = attrs
            .get("brightness")
            .and_then(|x| x.as_f64())
            .map(|b| ((b / 255.0) * 100.0).round() as u8);
        let last_changed = st
            .get("last_changed")
            .and_then(|s| s.as_str())
            .unwrap_or("")
            .to_string();

        let item = HaEntity {
            entity_id: eid.to_string(),
            domain: domain.clone(),
            name,
            state: state.clone(),
            unit: unit.clone(),
            device_class: device_class.clone(),
            current_temp,
            target_temp,
            hvac_modes,
            brightness_pct,
            last_changed,
        };

        match domain.as_str() {
            "climate" => climates.push(item),
            "light" | "switch" => switches_lights.push(item),
            "lock" => locks.push(item),
            "camera" => cameras.push(item),
            "device_tracker" | "person" => trackers.push(item),
            "sensor" => {
                let dc = device_class.as_deref().unwrap_or("");
                let u = unit.as_deref().unwrap_or("");
                if dc == "power" || u == "W" || u == "kW" {
                    if let Ok(val) = state.parse::<f64>() {
                        let w = if u == "kW" { val * 1000.0 } else { val };
                        if w >= 0.0 && w < 30000.0 {
                            power_sum += w;
                            has_power = true;
                        }
                    }
                }
                if matches!(dc, "temperature" | "humidity" | "power" | "energy" | "battery" | "illuminance" | "carbon_dioxide")
                    || matches!(u, "°C" | "%" | "W" | "kW" | "kWh")
                {
                    sensors.push(item);
                }
            }
            "binary_sensor" => {
                let dc = device_class.as_deref().unwrap_or("");
                if matches!(dc, "door" | "window" | "motion" | "occupancy" | "moisture" | "smoke" | "lock" | "opening") {
                    sensors.push(item);
                }
            }
            _ => {}
        }
    }

    climates.sort_by(|a, b| a.name.cmp(&b.name));
    switches_lights.sort_by(|a, b| a.name.cmp(&b.name));
    locks.sort_by(|a, b| a.name.cmp(&b.name));
    sensors.sort_by(|a, b| a.name.cmp(&b.name));
    cameras.sort_by(|a, b| a.name.cmp(&b.name));
    trackers.sort_by(|a, b| a.name.cmp(&b.name));

    HaOverview {
        configured: true,
        reachable: true,
        ha_url: base,
        version,
        total_entities,
        power_w: if has_power { Some((power_sum * 10.0).round() / 10.0) } else { None },
        climates,
        switches_lights,
        locks,
        sensors,
        cameras,
        trackers,
        error: None,
    }
}

pub async fn call_service(
    client: &reqwest::Client,
    url: &str,
    token: &str,
    req: &HaServiceReq,
) -> Result<(), String> {
    let base = clean_base(url);
    let tok = token.trim();
    if base.is_empty() || tok.is_empty() {
        return Err("Home Assistant non configuré pour cette maison.".into());
    }
    // Whitelist safe interactive domains only
    if !matches!(req.domain.as_str(), "light" | "switch" | "climate" | "lock" | "cover" | "fan") {
        return Err("Domaine Home Assistant non autorisé.".into());
    }
    let mut payload = match &req.data {
        Some(Value::Object(map)) => Value::Object(map.clone()),
        _ => json!({}),
    };
    payload["entity_id"] = json!(req.entity_id);

    let resp = client
        .post(format!("{base}/api/services/{}/{}", req.domain, req.service))
        .bearer_auth(tok)
        .json(&payload)
        .timeout(Duration::from_secs(8))
        .send()
        .await
        .map_err(|e| format!("Erreur HA: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!("HA service HTTP {}", resp.status()));
    }
    info!("HA service {}.{} executed on {}", req.domain, req.service, req.entity_id);
    Ok(())
}

pub async fn proxy_camera_snapshot(
    client: &reqwest::Client,
    url: &str,
    token: &str,
    entity_id: &str,
) -> Result<Response, StatusCode> {
    let base = clean_base(url);
    let tok = token.trim();
    if base.is_empty() || tok.is_empty() || !entity_id.starts_with("camera.") {
        return Err(StatusCode::BAD_REQUEST);
    }
    let resp = client
        .get(format!("{base}/api/camera_proxy/{entity_id}"))
        .bearer_auth(tok)
        .timeout(Duration::from_secs(10))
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
        .unwrap_or("image/jpeg")
        .to_string();
    let bytes = resp.bytes().await.map_err(|_| StatusCode::BAD_GATEWAY)?;
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, ct)
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::from(bytes))
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}
