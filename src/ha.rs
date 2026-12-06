use axum::{
    body::Body,
    http::{header, StatusCode},
    response::Response,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::time::Duration;
use tracing::info;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HomeIntegration {
    pub entry_id: String,
    pub home_id: String,
    pub domain: String,
    pub title: String,
    pub created_at: i64,
}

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
    pub is_builtin_hub: bool,
    pub ha_url: String,
    pub version: Option<String>,
    pub total_entities: usize,
    pub power_w: Option<f64>,
    pub integrations: Vec<HomeIntegration>,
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

#[derive(Debug, Clone, Deserialize)]
pub struct HaFlowStartReq {
    pub handler: String,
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
            message: "URL Home Assistant et token requis.".into(),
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

/// Resolves exact entity_ids belonging to a specific home's HA config entries (strict per-home isolation!).
async fn allowed_entities_for_entries(
    client: &reqwest::Client,
    base: &str,
    tok: &str,
    integrations: &[HomeIntegration],
) -> HashSet<String> {
    if integrations.is_empty() {
        return HashSet::new();
    }
    let ids_json = serde_json::to_string(
        &integrations.iter().map(|i| i.entry_id.as_str()).collect::<Vec<_>>(),
    )
    .unwrap_or_else(|_| "[]".into());
    let tpl = format!(
        "{{% set ids = {ids_json} %}}{{% set ns = namespace(out=[]) %}}{{% for s in states %}}{{% if config_entry_id(s.entity_id) in ids %}}{{% set ns.out = ns.out + [s.entity_id] %}}{{% endif %}}{{% endfor %}}{{{{ ns.out | tojson }}}}"
    );
    if let Ok(resp) = client
        .post(format!("{base}/api/template"))
        .bearer_auth(tok)
        .json(&json!({ "template": tpl }))
        .timeout(Duration::from_secs(6))
        .send()
        .await
    {
        if resp.status().is_success() {
            if let Ok(txt) = resp.text().await {
                if let Ok(list) = serde_json::from_str::<Vec<String>>(txt.trim()) {
                    return list.into_iter().collect();
                }
            }
        }
    }
    HashSet::new()
}

pub async fn fetch_overview(
    client: &reqwest::Client,
    url: &str,
    token: &str,
    is_builtin_hub: bool,
    integrations: Vec<HomeIntegration>,
) -> HaOverview {
    let base = clean_base(url);
    let tok = token.trim();
    if base.is_empty() || tok.is_empty() {
        return HaOverview {
            configured: false,
            reachable: false,
            is_builtin_hub,
            ha_url: base,
            version: None,
            total_entities: 0,
            power_w: None,
            integrations,
            climates: Vec::new(),
            switches_lights: Vec::new(),
            locks: Vec::new(),
            sensors: Vec::new(),
            cameras: Vec::new(),
            trackers: Vec::new(),
            error: None,
        };
    }

    let version = match client
        .get(format!("{base}/api/config"))
        .bearer_auth(tok)
        .timeout(Duration::from_secs(5))
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => r
            .json::<Value>()
            .await
            .ok()
            .and_then(|v| v.get("version").and_then(|s| s.as_str()).map(String::from)),
        Ok(r) => {
            return HaOverview {
                configured: true,
                reachable: false,
                is_builtin_hub,
                ha_url: base,
                version: None,
                total_entities: 0,
                power_w: None,
                integrations,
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
                is_builtin_hub,
                ha_url: base,
                version: None,
                total_entities: 0,
                power_w: None,
                integrations,
                climates: Vec::new(),
                switches_lights: Vec::new(),
                locks: Vec::new(),
                sensors: Vec::new(),
                cameras: Vec::new(),
                trackers: Vec::new(),
                error: Some(format!("Moteur Home Assistant injoignable ({e})")),
            };
        }
    };

    // On shared built-in hub, if this home has 0 integrations linked yet, return clean empty state (no noise!)
    if is_builtin_hub && integrations.is_empty() {
        return HaOverview {
            configured: true,
            reachable: true,
            is_builtin_hub: true,
            ha_url: base,
            version,
            total_entities: 0,
            power_w: None,
            integrations,
            climates: Vec::new(),
            switches_lights: Vec::new(),
            locks: Vec::new(),
            sensors: Vec::new(),
            cameras: Vec::new(),
            trackers: Vec::new(),
            error: None,
        };
    }

    let allowed: Option<HashSet<String>> = if is_builtin_hub {
        Some(allowed_entities_for_entries(client, &base, tok, &integrations).await)
    } else {
        None
    };

    let raw_states: Vec<Value> = match client
        .get(format!("{base}/api/states"))
        .bearer_auth(tok)
        .timeout(Duration::from_secs(8))
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => r.json::<Vec<Value>>().await.unwrap_or_default(),
        _ => Vec::new(),
    };

    let mut matched_count = 0usize;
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
        if let Some(ref set) = allowed {
            if !set.contains(eid) {
                continue;
            }
        }
        matched_count += 1;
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
        is_builtin_hub,
        ha_url: base,
        version,
        total_entities: matched_count,
        power_w: if has_power { Some((power_sum * 10.0).round() / 10.0) } else { None },
        integrations,
        climates,
        switches_lights,
        locks,
        sensors,
        cameras,
        trackers,
        error: None,
    }
}

pub async fn start_flow(
    client: &reqwest::Client,
    url: &str,
    token: &str,
    handler: &str,
) -> Result<Value, String> {
    let base = clean_base(url);
    let tok = token.trim();
    let clean_handler: String = handler
        .trim()
        .to_lowercase()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
        .collect();
    if clean_handler.is_empty() {
        return Err("Nom d'intégration invalide.".into());
    }
    let resp = client
        .post(format!("{base}/api/config/config_entries/flow"))
        .bearer_auth(tok)
        .json(&json!({ "handler": clean_handler, "show_advanced_options": false }))
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(|e| format!("Moteur HA injoignable: {e}"))?;

    let status = resp.status();
    let v: Value = resp
        .json()
        .await
        .map_err(|e| format!("Réponse HA invalide (HTTP {status}): {e}"))?;
    if !status.is_success() {
        let msg = v.get("message").and_then(|s| s.as_str()).unwrap_or("Intégration indisponible ou erreur HA");
        return Err(format!("HA ({status}): {msg}"));
    }
    Ok(v)
}

pub async fn submit_flow(
    client: &reqwest::Client,
    url: &str,
    token: &str,
    flow_id: &str,
    data: Value,
) -> Result<Value, String> {
    let base = clean_base(url);
    let tok = token.trim();
    let resp = client
        .post(format!("{base}/api/config/config_entries/flow/{flow_id}"))
        .bearer_auth(tok)
        .json(&data)
        .timeout(Duration::from_secs(25))
        .send()
        .await
        .map_err(|e| format!("Erreur soumission HA: {e}"))?;

    let status = resp.status();
    let v: Value = resp
        .json()
        .await
        .map_err(|e| format!("Réponse HA invalide (HTTP {status}): {e}"))?;
    if !status.is_success() && v.get("errors").is_none() {
        let msg = v.get("message").and_then(|s| s.as_str()).unwrap_or("Erreur validation formulaire");
        return Err(format!("HA ({status}): {msg}"));
    }
    Ok(v)
}

pub async fn abort_flow(client: &reqwest::Client, url: &str, token: &str, flow_id: &str) {
    let base = clean_base(url);
    let tok = token.trim();
    let _ = client
        .delete(format!("{base}/api/config/config_entries/flow/{flow_id}"))
        .bearer_auth(tok)
        .timeout(Duration::from_secs(5))
        .send()
        .await;
}

pub async fn delete_entry(client: &reqwest::Client, url: &str, token: &str, entry_id: &str) -> Result<(), String> {
    let base = clean_base(url);
    let tok = token.trim();
    let resp = client
        .delete(format!("{base}/api/config/config_entries/entry/{entry_id}"))
        .bearer_auth(tok)
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map_err(|e| format!("Erreur suppression HA: {e}"))?;
    if !resp.status().is_success() && resp.status().as_u16() != 404 {
        return Err(format!("HA HTTP {}", resp.status()));
    }
    Ok(())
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

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CatalogItem {
    pub domain: String,
    pub handler: String,
    pub name: String,
    pub categories: Vec<String>,
    pub iot_class: String,
    pub is_local: bool,
    pub icon_url: String,
}

fn ws_url_from_http(base: &str) -> String {
    let b = clean_base(base);
    if let Some(rest) = b.strip_prefix("https://") {
        format!("wss://{rest}/api/websocket")
    } else if let Some(rest) = b.strip_prefix("http://") {
        format!("ws://{rest}/api/websocket")
    } else {
        format!("ws://{b}/api/websocket")
    }
}

async fn ha_ws_rpc(base: &str, token: &str, mut cmd: Value) -> Result<Value, String> {
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::{connect_async, tungstenite::Message};

    let url = ws_url_from_http(base);
    let (mut ws, _) = tokio::time::timeout(Duration::from_secs(8), connect_async(&url))
        .await
        .map_err(|_| "Timeout connexion WebSocket HA".to_string())?
        .map_err(|e| format!("Erreur WebSocket HA: {e}"))?;

    // Expect auth_required
    let _ = ws.next().await;

    // Authenticate
    ws.send(Message::Text(json!({ "type": "auth", "access_token": token.trim() }).to_string().into()))
        .await
        .map_err(|e| format!("WS auth send: {e}"))?;

    let auth_msg = tokio::time::timeout(Duration::from_secs(6), ws.next())
        .await
        .map_err(|_| "Timeout auth WS HA".to_string())?
        .ok_or_else(|| "WS fermé pendant auth".to_string())?
        .map_err(|e| format!("WS auth recv: {e}"))?;

    let auth_v: Value = serde_json::from_str(&auth_msg.to_string()).unwrap_or(Value::Null);
    if auth_v.get("type").and_then(|s| s.as_str()) != Some("auth_ok") {
        return Err("Authentification WebSocket HA refusée".into());
    }

    cmd["id"] = json!(1);
    ws.send(Message::Text(cmd.to_string().into()))
        .await
        .map_err(|e| format!("WS cmd send: {e}"))?;

    while let Some(msg) = tokio::time::timeout(Duration::from_secs(12), ws.next())
        .await
        .map_err(|_| "Timeout réponse WS HA".to_string())?
    {
        let m = msg.map_err(|e| format!("WS recv: {e}"))?;
        if let Message::Text(txt) = m {
            if let Ok(v) = serde_json::from_str::<Value>(&txt) {
                if v.get("id").and_then(|x| x.as_i64()) == Some(1) {
                    let _ = ws.close(None).await;
                    if v.get("success").and_then(|b| b.as_bool()) == Some(true) {
                        return Ok(v.get("result").cloned().unwrap_or(Value::Null));
                    }
                    let err = v
                        .pointer("/error/message")
                        .and_then(|s| s.as_str())
                        .unwrap_or("Erreur RPC HA");
                    return Err(err.to_string());
                }
            }
        }
    }
    Err("WS fermé sans réponse".into())
}

pub async fn fetch_catalog(base: &str, token: &str) -> Result<Vec<CatalogItem>, String> {
    let res = ha_ws_rpc(base, token, json!({ "type": "integration/descriptions" })).await?;

    // Collect every runnable integration object: (domain, parent_brand_name, info)
    let mut raw_entries: Vec<(String, Option<String>, &Value)> = Vec::new();
    let mut flow_domains: HashSet<String> = HashSet::new();

    for bucket in ["core", "custom"] {
        if let Some(map) = res.pointer(&format!("/{bucket}/integration")).and_then(|v| v.as_object()) {
            for (key, info) in map {
                let parent_name = info.get("name").and_then(|s| s.as_str()).map(String::from);
                // Brand group with nested `integrations: { domain: { ... } }` (e.g. philips -> hue, google -> nest, mitsubishi -> melcloud, tplink -> tplink)
                if let Some(sub_map) = info.get("integrations").and_then(|v| v.as_object()) {
                    for (sub_dom, sub_info) in sub_map {
                        if sub_info.get("config_flow").and_then(|b| b.as_bool()) == Some(true) {
                            flow_domains.insert(sub_dom.clone());
                        }
                        raw_entries.push((sub_dom.clone(), parent_name.clone(), sub_info));
                    }
                }
                // Direct integration or virtual brand at top-level
                if info.get("config_flow").and_then(|b| b.as_bool()) == Some(true) {
                    flow_domains.insert(key.clone());
                }
                if info.get("config_flow").is_some() || info.get("supported_by").is_some() {
                    raw_entries.push((key.clone(), None, info));
                }
            }
        }
    }

    // Also pull REST flow_handlers so zero runnable core/custom integrations can ever be missed
    let client = reqwest::Client::builder().timeout(std::time::Duration::from_secs(10)).build().unwrap_or_default();
    let rest_handlers: Vec<String> = match client
        .get(format!("{}/api/config/config_entries/flow_handlers", base.trim_end_matches('/')))
        .bearer_auth(token)
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => r.json::<Vec<String>>().await.unwrap_or_default(),
        _ => Vec::new(),
    };
    for h in &rest_handlers {
        flow_domains.insert(h.clone());
    }

    let mut seen: HashSet<String> = HashSet::new();
    let mut items = Vec::new();

    for (domain, parent_brand, info) in raw_entries {
        if seen.contains(&domain) {
            continue;
        }
        let is_flow = info.get("config_flow").and_then(|b| b.as_bool()) == Some(true)
            || flow_domains.contains(&domain);
        let supported_by = info.get("supported_by").and_then(|s| s.as_str()).map(String::from);
        let handler = if is_flow {
            domain.clone()
        } else if let Some(ref sup) = supported_by {
            if flow_domains.contains(sup) {
                sup.clone()
            } else {
                continue;
            }
        } else {
            continue;
        };

        let mut name = info
            .get("name")
            .and_then(|s| s.as_str())
            .map(String::from)
            .unwrap_or_else(|| {
                let mut c = domain.replace('_', " ");
                if let Some(first) = c.get_mut(0..1) { first.make_ascii_uppercase(); }
                c
            });

        // If nested under a parent brand (e.g. Mitsubishi -> MELCloud, Google -> Nest) and the name doesn't mention it, enrich so both search terms match!
        if let Some(ref brand) = parent_brand {
            let nl = name.to_lowercase();
            let bl = brand.to_lowercase();
            if !bl.is_empty() && !nl.contains(&bl) && bl != domain.to_lowercase() {
                name = format!("{name} ({brand})");
            }
        }

        let categories: Vec<String> = info
            .get("categories")
            .and_then(|a| a.as_array())
            .map(|arr| arr.iter().filter_map(|x| x.as_str().map(String::from)).collect())
            .unwrap_or_default();
        let iot_class = info
            .get("iot_class")
            .and_then(|s| s.as_str())
            .unwrap_or("")
            .to_string();
        let is_local = iot_class.starts_with("local");

        seen.insert(domain.clone());
        items.push(CatalogItem {
            icon_url: format!("https://brands.home-assistant.io/_/{domain}/icon.png"),
            domain,
            handler,
            name,
            categories,
            iot_class,
            is_local,
        });
    }

    // Fallback for any flow_handler absent from integration/descriptions
    for h in rest_handlers {
        if !seen.contains(&h) {
            let mut name = h.replace('_', " ");
            if let Some(first) = name.get_mut(0..1) { first.make_ascii_uppercase(); }
            seen.insert(h.clone());
            items.push(CatalogItem {
                icon_url: format!("https://brands.home-assistant.io/_/{h}/icon.png"),
                domain: h.clone(),
                handler: h,
                name,
                categories: Vec::new(),
                iot_class: String::new(),
                is_local: false,
            });
        }
    }

    items.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(items)
}
pub async fn fetch_flow_translations(base: &str, token: &str, handler: &str) -> Value {
    let clean: String = handler
        .trim()
        .to_lowercase()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
        .collect();
    if clean.is_empty() {
        return json!({});
    }
    // Fetch EN as fallback then overlay FR so every single step/field/error is translated!
    let mut merged = serde_json::Map::new();
    for lang in ["en", "fr"] {
        if let Ok(res) = ha_ws_rpc(
            base,
            token,
            json!({
                "type": "frontend/get_translations",
                "language": lang,
                "category": "config",
                "integration": [clean],
            }),
        )
        .await
        {
            if let Some(obj) = res.get("resources").and_then(|v| v.as_object()) {
                let prefix = format!("component.{clean}.config.");
                for (k, v) in obj {
                    if let Some(short) = k.strip_prefix(&prefix) {
                        merged.insert(short.to_string(), v.clone());
                    }
                }
            }
        }
    }
    Value::Object(merged)
}

pub async fn poll_flow(
    client: &reqwest::Client,
    url: &str,
    token: &str,
    flow_id: &str,
) -> Result<Value, String> {
    let base = clean_base(url);
    let tok = token.trim();
    let resp = client
        .get(format!("{base}/api/config/config_entries/flow/{flow_id}"))
        .bearer_auth(tok)
        .timeout(Duration::from_secs(12))
        .send()
        .await
        .map_err(|e| format!("Erreur poll HA: {e}"))?;
    let status = resp.status();
    let v: Value = resp
        .json()
        .await
        .map_err(|e| format!("Réponse HA invalide (HTTP {status}): {e}"))?;
    Ok(v)
}
