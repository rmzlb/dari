use axum::{
    body::Body,
    http::{header, StatusCode},
    response::Response,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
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
    pub battery_pct: Option<u8>,
    pub supports_webrtc: bool,
    pub supports_blink_live: bool,
    pub online: Option<bool>,
    pub wired: Option<bool>,
    pub brand: Option<String>,
    pub temperature_c: Option<f64>,
    pub wifi_dbm: Option<i64>,
    pub battery_low: Option<bool>,
    pub motion_enabled: Option<bool>,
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
    pub alarms: Vec<HaEntity>,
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
    home_id: &str,
    integrations: Vec<HomeIntegration>,
    assignments: &HashMap<String, String>,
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
            alarms: Vec::new(),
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
                alarms: Vec::new(),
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
                alarms: Vec::new(),
                trackers: Vec::new(),
                error: Some(format!("Moteur Home Assistant injoignable ({e})")),
            };
        }
    };

    let assigned_to_this: HashSet<String> = assignments
        .iter()
        .filter(|(_, hid)| hid.as_str() == home_id)
        .map(|(eid, _)| eid.clone())
        .collect();

    // On shared built-in hub, if this home has 0 integrations AND 0 assigned entities, return clean empty state
    if is_builtin_hub && integrations.is_empty() && assigned_to_this.is_empty() {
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
            alarms: Vec::new(),
            trackers: Vec::new(),
            error: None,
        };
    }

    let allowed: Option<HashSet<String>> = if is_builtin_hub {
        let mut set = if integrations.is_empty() {
            HashSet::new()
        } else {
            allowed_entities_for_entries(client, &base, tok, &integrations).await
        };
        // Remove entities explicitly reassigned to another home (or "__hidden__")
        set.retain(|eid| assignments.get(eid).map(|h| h.as_str() == home_id).unwrap_or(true));
        // Add entities explicitly assigned to this home
        for eid in assigned_to_this {
            set.insert(eid);
        }
        Some(set)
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

    // Pre-index battery sensors (e.g. Blink / Reolink / Ring / Tapo) by entity slug prefix
    let mut battery_by_slug: HashMap<String, u8> = HashMap::new();
    for st in &raw_states {
        let Some(eid) = st.get("entity_id").and_then(|s| s.as_str()) else { continue };
        let attrs = st.get("attributes").unwrap_or(&Value::Null);
        let dc = attrs.get("device_class").and_then(|s| s.as_str()).unwrap_or("");
        if eid.starts_with("sensor.") && (dc == "battery" || eid.ends_with("_battery") || eid.ends_with("_batterie")) {
            if let Ok(v) = st.get("state").and_then(|s| s.as_str()).unwrap_or("").parse::<f64>() {
                let pct = v.clamp(0.0, 100.0).round() as u8;
                let slug = eid.trim_start_matches("sensor.")
                    .trim_end_matches("_battery_level")
                    .trim_end_matches("_battery")
                    .trim_end_matches("_batterie")
                    .to_string();
                battery_by_slug.insert(slug, pct);
            }
        }
    }

    // Query optional `dari_blink_live` HA custom component for Blink live IMMIS capability & online status
    let has_any_blink = raw_states.iter().any(|st| {
        st.get("entity_id").and_then(|s| s.as_str()).map(|e| e.starts_with("camera.")).unwrap_or(false)
            && st.pointer("/attributes/brand").and_then(|s| s.as_str()).map(|b| b.eq_ignore_ascii_case("blink")).unwrap_or(false)
    });
    let mut blink_live_available = false;
    let mut blink_online_map: HashMap<String, bool> = HashMap::new();
    let mut blink_wired_map: HashMap<String, bool> = HashMap::new();
    if has_any_blink {
        if let Ok(r) = client
            .get(format!("{base}/api/dari_blink_live/status"))
            .bearer_auth(tok)
            .timeout(Duration::from_secs(2))
            .send()
            .await
        {
            if r.status().is_success() {
                if let Ok(v) = r.json::<Value>().await {
                    if v.get("ok").and_then(|b| b.as_bool()) == Some(true) {
                        blink_live_available = true;
                        if let Some(arr) = v.get("cameras").and_then(|a| a.as_array()) {
                            for c in arr {
                                if let Some(nm) = c.get("name").and_then(|s| s.as_str()) {
                                    let key = nm.trim().to_lowercase();
                                    if let Some(on) = c.get("online").and_then(|b| b.as_bool()) {
                                        blink_online_map.insert(key.clone(), on);
                                    }
                                    if let Some(wd) = c.get("wired").and_then(|b| b.as_bool()) {
                                        blink_wired_map.insert(key, wd);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    let mut matched_count = 0usize;
    let mut climates = Vec::new();
    let mut switches_lights = Vec::new();
    let mut locks = Vec::new();
    let mut sensors = Vec::new();
    let mut cameras = Vec::new();
    let mut alarms = Vec::new();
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
            .trim()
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

        let supported_features = attrs.get("supported_features").and_then(|x| x.as_u64()).unwrap_or(0);
        let brand = attrs.get("brand").and_then(|s| s.as_str()).map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        let is_blink = brand.as_deref().map(|b| b.eq_ignore_ascii_case("blink")).unwrap_or(false);
        let battery_str = attrs.get("battery").and_then(|s| s.as_str()).map(|s| s.to_lowercase());
        // Blink exposes battery_level on a 1..3 bar scale (NOT %) — never display "2%" when battery == "ok"!
        let battery_pct = attrs
            .get("battery_level")
            .or_else(|| attrs.get("battery"))
            .and_then(|x| x.as_f64())
            .filter(|v| !is_blink || *v > 5.0)
            .map(|v| v.clamp(0.0, 100.0).round() as u8)
            .or_else(|| {
                if domain == "camera" {
                    let slug = eid.trim_start_matches("camera.");
                    battery_by_slug.get(slug).copied()
                } else {
                    None
                }
            });
        // Wired Blink Mini ("owl") reports battery: null -> battery_low stays None (no false alarm)
        let battery_low = match battery_str.as_deref() {
            Some("ok") => Some(false),
            Some("low") | Some("critical") | Some("dead") => Some(true),
            _ => None,
        };
        let temperature_c = attrs
            .get("temperature_c")
            .and_then(|x| x.as_f64())
            .map(|v| (v * 10.0).round() / 10.0);
        let wifi_dbm = attrs.get("wifi_strength").and_then(|x| x.as_i64());
        let motion_enabled = attrs.get("motion_enabled").and_then(|x| x.as_bool());

        let item = HaEntity {
            entity_id: eid.to_string(),
            domain: domain.clone(),
            name: name.clone(),
            state: state.clone(),
            unit: unit.clone(),
            device_class: device_class.clone(),
            current_temp,
            target_temp,
            hvac_modes,
            brightness_pct,
            battery_pct,
            supports_webrtc: domain == "camera" && (supported_features & 2 != 0),
            supports_blink_live: domain == "camera" && is_blink && blink_live_available,
            online: if domain == "camera" && is_blink {
                blink_online_map.get(&name.to_lowercase()).copied()
            } else if domain == "camera" {
                Some(state != "unavailable" && state != "unknown")
            } else {
                None
            },
            wired: if domain == "camera" && is_blink {
                blink_wired_map.get(&name.to_lowercase()).copied()
            } else {
                None
            },
            brand,
            temperature_c,
            wifi_dbm,
            battery_low,
            motion_enabled,
            last_changed,
        };

        match domain.as_str() {
            "climate" => climates.push(item),
            "light" | "switch" => switches_lights.push(item),
            "lock" => locks.push(item),
            "camera" => cameras.push(item),
            "alarm_control_panel" => alarms.push(item),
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
    cameras.sort_by(|a, b| b.supports_webrtc.cmp(&a.supports_webrtc).then_with(|| a.name.cmp(&b.name)));
    alarms.sort_by(|a, b| a.name.cmp(&b.name));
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
        alarms,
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

pub async fn reload_entry(
    http: &reqwest::Client,
    ha_url: &str,
    token: &str,
    entry_id: &str,
) -> Result<(), String> {
    let base = ha_url.trim_end_matches('/');
    let resp = http
        .post(format!("{base}/api/config/config_entries/entry/{entry_id}/reload"))
        .bearer_auth(token)
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|e| format!("HA injoignable: {e}"))?;
    if resp.status().is_success() {
        Ok(())
    } else {
        let st = resp.status();
        let txt = resp.text().await.unwrap_or_default();
        Err(format!("HA reload HTTP {st}: {}", txt.chars().take(180).collect::<String>()))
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
    if !matches!(req.domain.as_str(), "light" | "switch" | "climate" | "lock" | "cover" | "fan" | "alarm_control_panel") {
        return Err("Domaine Home Assistant non autorisé.".into());
    }
    if req.domain == "alarm_control_panel"
        && !matches!(req.service.as_str(), "alarm_arm_away" | "alarm_arm_home" | "alarm_arm_night" | "alarm_disarm")
    {
        return Err("Service alarme non autorisé.".into());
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

/// Stream on-demand live Blink video (`mp4` zero-reencode H.264+AAC or `mjpeg` iOS fallback)
/// from the local `dari_blink_live` HA relay. Drops upstream cleanly on client disconnect.
pub async fn proxy_blink_live(
    client: &reqwest::Client,
    url: &str,
    token: &str,
    entity_id: &str,
    fmt: &str,
) -> Result<Response, StatusCode> {
    proxy_blink_live_q(client, url, token, entity_id, fmt, "hd").await
}

pub async fn proxy_blink_live_q(
    client: &reqwest::Client,
    url: &str,
    token: &str,
    entity_id: &str,
    fmt: &str,
    quality: &str,
) -> Result<Response, StatusCode> {
    if !matches!(fmt, "mp4" | "mjpeg" | "ts") || !entity_id.starts_with("camera.") {
        return Err(StatusCode::BAD_REQUEST);
    }
    let clean_eid: String = entity_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '.')
        .collect();
    if clean_eid != entity_id {
        return Err(StatusCode::BAD_REQUEST);
    }
    let base = clean_base(url);
    let tok = token.trim();
    if base.is_empty() || tok.is_empty() {
        return Err(StatusCode::SERVICE_UNAVAILABLE);
    }
    let q_clean = match quality { "sd" => "sd", "eco" => "eco", _ => "hd" };
    let upstream = format!("{base}/api/dari_blink_live/{clean_eid}.{fmt}?max_sec=180&q={q_clean}");
    // Only bound time-to-first-header (22s for Blink wake + IMMIS TLS), NOT total stream duration!
    let resp = tokio::time::timeout(
        Duration::from_secs(22),
        client.get(&upstream).bearer_auth(tok).send(),
    )
    .await
    .map_err(|_| StatusCode::GATEWAY_TIMEOUT)?
    .map_err(|_| StatusCode::BAD_GATEWAY)?;

    if !resp.status().is_success() {
        let code = StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
        return Err(code);
    }
    let default_ct = match fmt {
        "mp4" => "video/mp4",
        "mjpeg" => "multipart/x-mixed-replace; boundary=dari",
        _ => "video/mp2t",
    };
    let ct = resp
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or(default_ct)
        .to_string();

    let body = axum::body::Body::from_stream(resp.bytes_stream());
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, ct)
        .header(header::CACHE_CONTROL, "no-store, no-cache, must-revalidate")
        .header("X-Accel-Buffering", "no")
        .body(body)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}

fn snap_cache() -> &'static std::sync::Mutex<HashMap<String, (std::time::Instant, String, String, axum::body::Bytes)>> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<HashMap<String, (std::time::Instant, String, String, axum::body::Bytes)>>> = std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

pub fn fast_etag(bytes: &[u8]) -> String {
    let mut h: u64 = 0xcbf29ce484222325;
    for &b in bytes.iter().step_by(32.min(bytes.len().max(1))) {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("\"{}-{h:016x}\"", bytes.len())
}

pub fn invalidate_snap_cache(entity_id: &str) {
    if let Ok(mut g) = snap_cache().lock() {
        g.retain(|k, _| !k.ends_with(entity_id));
    }
}

pub async fn proxy_camera_snapshot(
    client: &reqwest::Client,
    url: &str,
    token: &str,
    entity_id: &str,
    if_none_match: Option<&str>,
) -> Result<Response, StatusCode> {
    let base = clean_base(url);
    let tok = token.trim();
    if base.is_empty() || tok.is_empty() || !entity_id.starts_with("camera.") {
        return Err(StatusCode::BAD_REQUEST);
    }
    let cache_key = format!("{base}|{entity_id}");
    if let Ok(g) = snap_cache().lock() {
        if let Some((at, ct, etag, data)) = g.get(&cache_key) {
            if at.elapsed() < Duration::from_secs(6) {
                if if_none_match == Some(etag.as_str()) {
                    return Response::builder()
                        .status(StatusCode::NOT_MODIFIED)
                        .header(header::ETAG, etag.as_str())
                        .header(header::CACHE_CONTROL, "private, no-cache")
                        .body(Body::empty())
                        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR);
                }
                return Response::builder()
                    .status(StatusCode::OK)
                    .header(header::CONTENT_TYPE, ct.as_str())
                    .header(header::ETAG, etag.as_str())
                    .header(header::CACHE_CONTROL, "private, no-cache")
                    .body(Body::from(data.clone()))
                    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR);
            }
        }
    }

    // Prefer fresh live frame extracted by dari_blink_live hub when a stream is warm/running
    let mut fetched: Option<(String, axum::body::Bytes)> = None;
    if let Ok(fr) = client
        .get(format!("{base}/api/dari_blink_live/{entity_id}.jpg"))
        .bearer_auth(tok)
        .timeout(Duration::from_millis(600))
        .send()
        .await
    {
        if fr.status().is_success() {
            if let Ok(jb) = fr.bytes().await {
                if jb.len() >= 4096 && jb.starts_with(&[0xFF, 0xD8]) {
                    fetched = Some(("image/jpeg".to_string(), jb));
                }
            }
        }
    }

    let (ct, bytes) = match fetched {
        Some(pair) => pair,
        None => {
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
            (ct, bytes)
        }
    };

    let etag = fast_etag(&bytes);
    if let Ok(mut g) = snap_cache().lock() {
        if g.len() > 64 {
            g.clear();
        }
        g.insert(cache_key, (std::time::Instant::now(), ct.clone(), etag.clone(), bytes.clone()));
    }
    if if_none_match == Some(etag.as_str()) {
        return Response::builder()
            .status(StatusCode::NOT_MODIFIED)
            .header(header::ETAG, etag)
            .header(header::CACHE_CONTROL, "private, no-cache")
            .body(Body::empty())
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR);
    }
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, ct)
        .header(header::ETAG, etag)
        .header(header::CACHE_CONTROL, "private, no-cache")
        .body(Body::from(bytes))
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}

/// Blink camera entity id -> wired (`true`) or battery-powered (`false`), as `dari_blink_live` reports it.
/// `None` when Home Assistant cannot be read, so callers keep their previous behaviour.
/// Returns `(wired, shares_sync_network)` per Blink camera entity.
/// A wired Blink Mini sharing its `network_id` with any battery camera must NOT be kept warm 24/7,
/// otherwise its continuous IMMIS liveview locks the Sync Module 2 (`code 307: System is busy`)
/// and blocks Home Assistant from polling local-storage motion clips for the battery cameras.
pub async fn blink_camera_power_info(
    client: &reqwest::Client,
    ha_url: &str,
    ha_token: &str,
) -> Option<HashMap<String, (bool, bool)>> {
    let base = clean_base(ha_url);
    let tok = ha_token.trim();
    if base.is_empty() || tok.is_empty() {
        return None;
    }
    let status: Value = client
        .get(format!("{base}/api/dari_blink_live/status"))
        .bearer_auth(tok)
        .timeout(Duration::from_secs(4))
        .send()
        .await
        .ok()?
        .json()
        .await
        .ok()?;
    let cams = status.get("cameras")?.as_array()?;
    let mut nets_with_battery: std::collections::HashSet<String> = std::collections::HashSet::new();
    for c in cams {
        let wired = c.get("wired").and_then(|v| v.as_bool()).unwrap_or(false);
        let net = c.get("network_id").and_then(|v| v.as_str()).unwrap_or("").trim();
        if !wired && !net.is_empty() {
            nets_with_battery.insert(net.to_string());
        }
    }
    let meta_by_name: HashMap<String, (bool, bool)> = cams
        .iter()
        .filter_map(|c| {
            let name = c.get("name")?.as_str()?.trim().to_lowercase();
            let wired = c.get("wired")?.as_bool()?;
            let net = c.get("network_id").and_then(|v| v.as_str()).unwrap_or("").trim();
            let shares_battery_net = !net.is_empty() && nets_with_battery.contains(net);
            Some((name, (wired, shares_battery_net)))
        })
        .collect();
    let states: Vec<Value> = client
        .get(format!("{base}/api/states"))
        .bearer_auth(tok)
        .timeout(Duration::from_secs(6))
        .send()
        .await
        .ok()?
        .json()
        .await
        .ok()?;
    Some(
        states
            .iter()
            .filter_map(|s| {
                let eid = s.get("entity_id")?.as_str()?;
                let name = s.pointer("/attributes/friendly_name")?.as_str()?.trim().to_lowercase();
                let info = *meta_by_name.get(&name)?;
                eid.starts_with("camera.").then(|| (eid.to_string(), info))
            })
            .collect(),
    )
}

/// Sync the set of wired `always_on` Blink cameras kept warm in `dari_blink_live` RAM for 0.2s live & AI.
pub async fn sync_blink_warm(
    client: &reqwest::Client,
    ha_url: &str,
    ha_token: &str,
    entities: &[String],
) {
    let base = clean_base(ha_url);
    let tok = ha_token.trim();
    if base.is_empty() || tok.is_empty() {
        return;
    }
    let _ = client
        .post(format!("{base}/api/dari_blink_live/warm"))
        .bearer_auth(tok)
        .json(&json!({ "entities": entities }))
        .timeout(Duration::from_secs(4))
        .send()
        .await;
}

/// Grab the latest decoded live JPEG frame straight from `dari_blink_live`'s RAM ring (~50 ms, zero Blink API call).
/// Reliably arm/disarm a Blink Sync Module via `dari_blink_live/arm` (pauses conflicting liveviews,
/// retries 307 System is busy, and verifies REAL Blink state instead of silently ignoring 307!).
pub async fn arm_blink_verified(
    client: &reqwest::Client,
    ha_url: &str,
    ha_token: &str,
    entity_id: &str,
    arm: bool,
) -> Result<bool, String> {
    let base = clean_base(ha_url);
    let tok = ha_token.trim();
    if base.is_empty() || tok.is_empty() {
        return Err("Home Assistant non configuré.".to_string());
    }
    let resp = client
        .post(format!("{base}/api/dari_blink_live/arm"))
        .bearer_auth(tok)
        .json(&serde_json::json!({ "entity_id": entity_id, "arm": arm }))
        .timeout(Duration::from_secs(34))
        .send()
        .await
        .map_err(|e| format!("Blink arm injoignable: {e}"))?;
    let status = resp.status();
    let val: serde_json::Value = resp.json().await.unwrap_or_default();
    if status.is_success() && val.get("ok").and_then(|x| x.as_bool()) == Some(true) {
        Ok(val.get("armed").and_then(|x| x.as_bool()).unwrap_or(arm))
    } else {
        let msg = val
            .get("error")
            .and_then(|x| x.as_str())
            .unwrap_or("Blink occupé (307) — réessayez dans quelques secondes.");
        Err(msg.to_string())
    }
}

pub async fn fetch_blink_live_frame(
    client: &reqwest::Client,
    ha_url: &str,
    ha_token: &str,
    entity_id: &str,
) -> Option<Vec<u8>> {
    let base = clean_base(ha_url);
    let tok = ha_token.trim();
    let resp = client
        .get(format!("{base}/api/dari_blink_live/{entity_id}.frame.jpg"))
        .bearer_auth(tok)
        .timeout(Duration::from_secs(6))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let bytes = resp.bytes().await.ok()?;
    if bytes.len() >= 4096 && bytes.starts_with(&[0xFF, 0xD8]) {
        Some(bytes.to_vec())
    } else {
        None
    }
}

/// Export an exact zero-reencode MP4 clip from `dari_blink_live`'s 30s RAM pre-roll buffer (+ optional post_sec tail).
/// Returns `(mp4_bytes, trigger_offset_sec, clip_duration_sec)`.
pub async fn fetch_blink_preroll_clip_meta(
    client: &reqwest::Client,
    ha_url: &str,
    ha_token: &str,
    entity_id: &str,
    pre_sec: u8,
    post_sec: u8,
) -> Option<(Vec<u8>, Option<f64>, Option<f64>)> {
    fetch_blink_preroll_clip_opts(client, ha_url, ha_token, entity_id, pre_sec, post_sec, 0, false).await
}

pub async fn fetch_blink_preroll_clip_opts(
    client: &reqwest::Client,
    ha_url: &str,
    ha_token: &str,
    entity_id: &str,
    pre_sec: u8,
    post_sec: u8,
    min_sec: u8,
    autostart: bool,
) -> Option<(Vec<u8>, Option<f64>, Option<f64>)> {
    let base = clean_base(ha_url);
    let tok = ha_token.trim();
    let pre = pre_sec.clamp(3, 25);
    let post = post_sec.clamp(0, 10);
    let min_s = min_sec.clamp(0, 15);
    let auto_q = if autostart { "&autostart=1" } else { "" };
    let wait_budget = (post.max(min_s) as u64) + if autostart { 28 } else { 18 };
    let resp = client
        .get(format!("{base}/api/dari_blink_live/{entity_id}.clip.mp4?pre_sec={pre}&post_sec={post}&min_sec={min_s}{auto_q}"))
        .bearer_auth(tok)
        .timeout(Duration::from_secs(wait_budget))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let trig_off = resp
        .headers()
        .get("x-trigger-offset-sec")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<f64>().ok())
        .filter(|x| x.is_finite() && *x >= 0.0);
    let dur_s = resp
        .headers()
        .get("x-clip-duration-sec")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<f64>().ok())
        .filter(|x| x.is_finite() && *x >= 0.0);
    let bytes = resp.bytes().await.ok()?;
    if bytes.len() >= 8192 && bytes.get(4..8).map(|m| m == b"ftyp").unwrap_or(false) {
        Some((bytes.to_vec(), trig_off, dur_s))
    } else {
        None
    }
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
    // Fetch EN as fallback then overlay FR for both config & selector categories!
    let mut merged = serde_json::Map::new();
    for lang in ["en", "fr"] {
        for cat in ["config", "selector", "application_credentials"] {
            if let Ok(res) = ha_ws_rpc(
                base,
                token,
                json!({
                    "type": "frontend/get_translations",
                    "language": lang,
                    "category": cat,
                    "integration": [clean],
                }),
            )
            .await
            {
                if let Some(obj) = res.get("resources").and_then(|v| v.as_object()) {
                    let prefix = format!("component.{clean}.{cat}.");
                    for (k, v) in obj {
                        if let Some(short) = k.strip_prefix(&prefix) {
                            let key = if cat == "selector" {
                                format!("selector.{short}")
                            } else if cat == "application_credentials" {
                                format!("app_cred.{short}")
                            } else {
                                short.to_string()
                            };
                            merged.insert(key, v.clone());
                        }
                    }
                }
            }
        }
    }
    if let Ok(cfg) = ha_ws_rpc(base, token, json!({ "type": "application_credentials/config" })).await {
        if let Some(ph) = cfg.pointer(&format!("/integrations/{clean}/description_placeholders")) {
            merged.insert("__app_cred_placeholders".to_string(), ph.clone());
        }
    }
    Value::Object(merged)
}

pub async fn create_app_credentials(
    base: &str,
    token: &str,
    domain: &str,
    name: &str,
    client_id: &str,
    client_secret: &str,
) -> Result<Value, String> {
    ha_ws_rpc(
        base,
        token,
        json!({
            "type": "application_credentials/create",
            "domain": domain,
            "name": name,
            "client_id": client_id,
            "client_secret": client_secret,
        }),
    )
    .await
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


// ─── One-Click Home Assistant Config Migration (.tar / .tar.gz / core.config_entries) ───

const SKIP_IMPORT_DOMAINS: &[&str] = &[
    "sun", "analytics", "backup", "go2rtc", "marketplace", "met",
    "radio_browser", "shopping_list", "google_translate", "hassio",
    "mobile_app", "onboarding", "cloud", "homeassistant",
];

#[derive(Debug, Clone, Serialize)]
pub struct ImportPreviewItem {
    pub entry_id: String,
    pub domain: String,
    pub title: String,
    pub source: String,
    pub already_present: bool,
    pub icon_url: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ImportedEntry {
    pub entry_id: String,
    pub domain: String,
    pub title: String,
}

pub fn ha_container_name() -> String {
    std::env::var("HA_CONTAINER_NAME").unwrap_or_else(|_| "maison-ha".to_string())
}

pub fn ha_config_dir() -> String {
    std::env::var("HA_CONFIG_DIR").unwrap_or_else(|_| "/var/lib/maison-ha".to_string())
}

fn read_entries_from_json(bytes: &[u8]) -> Result<Vec<Value>, String> {
    let v: Value = serde_json::from_slice(bytes)
        .map_err(|e| format!("JSON core.config_entries invalide: {e}"))?;
    if let Some(arr) = v.pointer("/data/entries").and_then(|x| x.as_array()) {
        return Ok(arr.clone());
    }
    if let Some(arr) = v.as_array() {
        return Ok(arr.clone());
    }
    Err("Format JSON non reconnu (attendu core.config_entries avec data.entries).".into())
}

fn find_in_tar<R: std::io::Read>(reader: R, depth: u8) -> Result<Option<Vec<u8>>, String> {
    use std::io::Read;
    if depth > 2 {
        return Ok(None);
    }
    let mut archive = tar::Archive::new(reader);
    let entries = archive.entries().map_err(|e| format!("Archive tar invalide: {e}"))?;
    for entry_res in entries {
        let entry = match entry_res {
            Ok(e) => e,
            Err(_) => continue,
        };
        let path_str = match entry.path() {
            Ok(p) => p.to_string_lossy().replace('\\', "/"),
            Err(_) => continue,
        };
        if path_str.ends_with(".storage/core.config_entries") || path_str == "core.config_entries" {
            let mut buf = Vec::new();
            entry.take(16 * 1024 * 1024).read_to_end(&mut buf)
                .map_err(|e| format!("Lecture core.config_entries: {e}"))?;
            return Ok(Some(buf));
        }
        // Standard HA backup wraps config inside homeassistant.tar.gz
        if depth == 0 && (path_str.ends_with("homeassistant.tar.gz") || path_str.ends_with("homeassistant.tar")) {
            let mut inner = Vec::new();
            entry.take(128 * 1024 * 1024).read_to_end(&mut inner)
                .map_err(|e| format!("Lecture {path_str}: {e}"))?;
            if path_str.ends_with(".gz") {
                let gz = flate2::read::GzDecoder::new(std::io::Cursor::new(&inner));
                if let Some(found) = find_in_tar(gz, depth + 1)? {
                    return Ok(Some(found));
                }
            } else if let Some(found) = find_in_tar(std::io::Cursor::new(&inner), depth + 1)? {
                return Ok(Some(found));
            }
        }
    }
    Ok(None)
}

/// Extract user-configured HA entries from raw JSON, `.tar.gz`, or HA `.tar` backup bytes.
pub fn extract_importable_entries(bytes: &[u8]) -> Result<(Vec<Value>, usize), String> {
    if bytes.is_empty() {
        return Err("Fichier vide.".into());
    }
    // 1. Direct JSON?
    let trimmed = bytes.iter().position(|b| !b.is_ascii_whitespace()).map(|i| &bytes[i..]).unwrap_or(&[]);
    let raw_json = if trimmed.starts_with(b"{") || trimmed.starts_with(b"[") {
        bytes.to_vec()
    } else if bytes.len() >= 2 && bytes[0] == 0x1f && bytes[1] == 0x8b {
        // 2. Gzipped tar (.tar.gz / homeassistant.tar.gz)
        let gz = flate2::read::GzDecoder::new(std::io::Cursor::new(bytes));
        find_in_tar(gz, 0)?
            .ok_or_else(|| "Aucun fichier .storage/core.config_entries trouvé dans cette archive .tar.gz.".to_string())?
    } else {
        // 3. Plain tar (standard HA backup .tar)
        find_in_tar(std::io::Cursor::new(bytes), 0)?
            .ok_or_else(|| "Aucun fichier .storage/core.config_entries trouvé dans cette sauvegarde HA (.tar).".to_string())?
    };

    let all = read_entries_from_json(&raw_json)?;
    let mut kept = Vec::new();
    let mut skipped = 0usize;
    for e in all {
        let domain = e.get("domain").and_then(|s| s.as_str()).unwrap_or("");
        let source = e.get("source").and_then(|s| s.as_str()).unwrap_or("");
        let entry_id = e.get("entry_id").and_then(|s| s.as_str()).unwrap_or("");
        let disabled = e.get("disabled_by").map(|v| !v.is_null()).unwrap_or(false);
        if entry_id.is_empty()
            || domain.is_empty()
            || SKIP_IMPORT_DOMAINS.contains(&domain)
            || source == "system"
            || disabled
        {
            skipped += 1;
            continue;
        }
        kept.push(e);
    }
    Ok((kept, skipped))
}

pub fn read_builtin_entry_ids() -> HashSet<String> {
    let p = format!("{}/.storage/core.config_entries", ha_config_dir());
    let Ok(bytes) = std::fs::read(&p) else { return HashSet::new(); };
    let Ok(entries) = read_entries_from_json(&bytes) else { return HashSet::new(); };
    entries
        .into_iter()
        .filter_map(|e| e.get("entry_id").and_then(|s| s.as_str()).map(String::from))
        .collect()
}

pub fn build_import_preview(entries: &[Value]) -> Vec<ImportPreviewItem> {
    let existing = read_builtin_entry_ids();
    entries
        .iter()
        .filter_map(|e| {
            let entry_id = e.get("entry_id")?.as_str()?.to_string();
            let domain = e.get("domain")?.as_str()?.to_string();
            let title = e
                .get("title")
                .and_then(|s| s.as_str())
                .filter(|s| !s.is_empty())
                .map(String::from)
                .unwrap_or_else(|| domain.clone());
            let source = e.get("source").and_then(|s| s.as_str()).unwrap_or("user").to_string();
            let already_present = existing.contains(&entry_id);
            Some(ImportPreviewItem {
                icon_url: format!("https://brands.home-assistant.io/_/{domain}/icon.png"),
                entry_id,
                domain,
                title,
                source,
                already_present,
            })
        })
        .collect()
}

/// Safely merge selected config_entries into the built-in Home Assistant container:
/// stop container (flushes memory to disk) -> backup -> merge -> docker cp -> start -> wait ready.
pub async fn apply_builtin_import(
    client: &reqwest::Client,
    ha_url: &str,
    ha_token: &str,
    candidates: Vec<Value>,
    selected_ids: Option<&HashSet<String>>,
) -> Result<Vec<ImportedEntry>, String> {
    let to_import: Vec<Value> = candidates
        .into_iter()
        .filter(|e| {
            let Some(eid) = e.get("entry_id").and_then(|s| s.as_str()) else { return false; };
            selected_ids.map(|set| set.contains(eid)).unwrap_or(true)
        })
        .collect();

    if to_import.is_empty() {
        return Err("Aucune intégration sélectionnée à importer.".into());
    }

    let container = ha_container_name();
    let cfg_path = format!("{}/.storage/core.config_entries", ha_config_dir());

    // 1. Gracefully stop HA container so in-memory config_entries flush cleanly to disk
    let stop = tokio::process::Command::new("docker")
        .args(["stop", "-t", "15", &container])
        .output()
        .await
        .map_err(|e| format!("Impossible d'arrêter {container}: {e}"))?;
    if !stop.status.success() {
        return Err(format!("docker stop {container} a échoué: {}", String::from_utf8_lossy(&stop.stderr)));
    }

    // Helper closure-style block so we ALWAYS restart the container even on error
    let merge_res: Result<Vec<ImportedEntry>, String> = async {
        let cur_bytes = std::fs::read(&cfg_path)
            .map_err(|e| format!("Lecture {cfg_path}: {e}"))?;
        let ts = chrono::Utc::now().timestamp();
        let bak_path = format!("/tmp/dari-ha-backup-{ts}.json");
        let _ = std::fs::write(&bak_path, &cur_bytes);

        let mut root: Value = serde_json::from_slice(&cur_bytes)
            .map_err(|e| format!("JSON {cfg_path} invalide: {e}"))?;
        let arr = root
            .pointer_mut("/data/entries")
            .and_then(|v| v.as_array_mut())
            .ok_or_else(|| "Structure core.config_entries inattendue.".to_string())?;

        let existing_ids: HashSet<String> = arr
            .iter()
            .filter_map(|e| e.get("entry_id").and_then(|s| s.as_str()).map(String::from))
            .collect();

        let mut imported = Vec::new();
        for entry in to_import {
            let eid = entry.get("entry_id").and_then(|s| s.as_str()).unwrap_or("").to_string();
            let domain = entry.get("domain").and_then(|s| s.as_str()).unwrap_or("").to_string();
            let title = entry
                .get("title")
                .and_then(|s| s.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or(&domain)
                .to_string();
            if eid.is_empty() || domain.is_empty() {
                continue;
            }
            if !existing_ids.contains(&eid) {
                arr.push(entry);
            }
            imported.push(ImportedEntry { entry_id: eid, domain, title });
        }

        let merged_bytes = serde_json::to_vec_pretty(&root)
            .map_err(|e| format!("Sérialisation JSON: {e}"))?;
        let tmp_path = format!("/tmp/dari-ha-merged-{ts}.json");
        std::fs::write(&tmp_path, &merged_bytes)
            .map_err(|e| format!("Écriture temporaire: {e}"))?;

        let cp = tokio::process::Command::new("docker")
            .args(["cp", &tmp_path, &format!("{container}:/config/.storage/core.config_entries")])
            .output()
            .await
            .map_err(|e| format!("docker cp: {e}"))?;
        let _ = std::fs::remove_file(&tmp_path);
        if !cp.status.success() {
            return Err(format!("docker cp a échoué: {}", String::from_utf8_lossy(&cp.stderr)));
        }
        Ok(imported)
    }
    .await;

    // 2. Always restart the container
    let start = tokio::process::Command::new("docker")
        .args(["start", &container])
        .output()
        .await
        .map_err(|e| format!("docker start {container}: {e}"))?;
    if !start.status.success() {
        return Err(format!("docker start {container} a échoué: {}", String::from_utf8_lossy(&start.stderr)));
    }

    let imported = merge_res?;

    // 3. Wait until Home Assistant HTTP API responds (up to 30s)
    let base = clean_base(ha_url);
    for _ in 0..30 {
        tokio::time::sleep(Duration::from_secs(1)).await;
        if let Ok(r) = client
            .get(format!("{base}/api/"))
            .bearer_auth(ha_token.trim())
            .timeout(Duration::from_secs(3))
            .send()
            .await
        {
            if r.status().is_success() {
                break;
            }
        }
    }

    Ok(imported)
}


/// Bidirectional WebSocket bridge between the browser and Home Assistant's
/// `camera/webrtc/*` signaling API. Closing the browser WS immediately drops
/// the HA WS, triggering `camera.close_webrtc_session` so streams ONLY run
/// while actively viewed on `#cameras`.
/// Bridge a browser MSE/WebRTC WebSocket transparently to local `go2rtc` (`ws://127.0.0.1:1984/api/ws?src=...`)
/// for Blink & MPEG-TS cameras (zero Safari Range bugs, sub-second live edge, iOS ManagedMediaSource ready).
pub async fn bridge_go2rtc_ws(
    client_ws: axum::extract::ws::WebSocket,
    http: reqwest::Client,
    stream_name: String,
    source_url: String,
) {
    use axum::extract::ws::Message as AxMsg;
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message as TgMsg;

    let (mut cli_tx, mut cli_rx) = client_ws.split();
    let go2rtc = std::env::var("MAISON_GO2RTC_URL")
        .ok()
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "http://127.0.0.1:1984".to_string());

    static REG_CACHE: std::sync::OnceLock<tokio::sync::RwLock<std::collections::HashMap<String, String>>> =
        std::sync::OnceLock::new();
    let cache = REG_CACHE.get_or_init(|| tokio::sync::RwLock::new(std::collections::HashMap::new()));
    let already_reg = {
        let r = cache.read().await;
        r.get(&stream_name).map(|v| v == &source_url).unwrap_or(false)
    };
    if !already_reg {
        let reg = http
            .put(format!("{go2rtc}/api/streams"))
            .query(&[("name", stream_name.as_str()), ("src", source_url.as_str())])
            .timeout(Duration::from_secs(4))
            .send()
            .await;
        if let Err(e) = reg {
            let _ = cli_tx.send(AxMsg::Text(json!({"type":"error","value":format!("go2rtc injoignable: {e}")}).to_string().into())).await;
            return;
        }
        cache.write().await.insert(stream_name.clone(), source_url.clone());
    }

    let ws_base = go2rtc
        .replacen("https://", "wss://", 1)
        .replacen("http://", "ws://", 1);
    let ws_url = format!("{ws_base}/api/ws?src={stream_name}");
    let up_stream = match tokio_tungstenite::connect_async(&ws_url).await {
        Ok((s, _)) => s,
        Err(_) if already_reg => {
            // go2rtc may have restarted; re-register once and retry immediately
            let _ = http
                .put(format!("{go2rtc}/api/streams"))
                .query(&[("name", stream_name.as_str()), ("src", source_url.as_str())])
                .timeout(Duration::from_secs(4))
                .send()
                .await;
            match tokio_tungstenite::connect_async(&ws_url).await {
                Ok((s, _)) => s,
                Err(e) => {
                    cache.write().await.remove(&stream_name);
                    let _ = cli_tx.send(AxMsg::Text(json!({"type":"error","value":format!("go2rtc WS: {e}")}).to_string().into())).await;
                    return;
                }
            }
        }
        Err(e) => {
            cache.write().await.remove(&stream_name);
            let _ = cli_tx.send(AxMsg::Text(json!({"type":"error","value":format!("go2rtc WS: {e}")}).to_string().into())).await;
            return;
        }
    };
    let (mut up_tx, mut up_rx) = up_stream.split();

    let c2u = tokio::spawn(async move {
        while let Some(Ok(msg)) = cli_rx.next().await {
            match msg {
                AxMsg::Text(t) => {
                    if up_tx.send(TgMsg::Text(t.to_string().into())).await.is_err() { break; }
                }
                AxMsg::Binary(b) => {
                    if up_tx.send(TgMsg::Binary(b.to_vec().into())).await.is_err() { break; }
                }
                AxMsg::Ping(p) => {
                    let _ = up_tx.send(TgMsg::Ping(p.to_vec().into())).await;
                }
                AxMsg::Close(_) => break,
                _ => {}
            }
        }
    });

    let u2c = tokio::spawn(async move {
        while let Some(Ok(msg)) = up_rx.next().await {
            match msg {
                TgMsg::Text(t) => {
                    if cli_tx.send(AxMsg::Text(t.to_string().into())).await.is_err() { break; }
                }
                TgMsg::Binary(b) => {
                    if cli_tx.send(AxMsg::Binary(b.to_vec().into())).await.is_err() { break; }
                }
                TgMsg::Ping(p) => {
                    let _ = cli_tx.send(AxMsg::Ping(p.to_vec().into())).await;
                }
                TgMsg::Close(_) => break,
                _ => {}
            }
        }
    });

    tokio::select! {
        _ = c2u => {},
        _ = u2c => {},
    }
}

pub async fn bridge_camera_webrtc(
    client_ws: axum::extract::ws::WebSocket,
    ha_base: String,
    ha_token: String,
    entity_id: String,
) {
    use axum::extract::ws::Message as AxMsg;
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message as TgMsg;

    let (mut cli_tx, mut cli_rx) = client_ws.split();
    let ws_url = format!(
        "{}/api/websocket",
        clean_base(&ha_base)
            .replacen("https://", "wss://", 1)
            .replacen("http://", "ws://", 1)
    );

    let (ha_stream, _) = match tokio_tungstenite::connect_async(&ws_url).await {
        Ok(x) => x,
        Err(e) => {
            let _ = cli_tx.send(AxMsg::Text(json!({"type":"error","message":format!("HA WS: {e}")}).to_string().into())).await;
            return;
        }
    };
    let (mut ha_tx, mut ha_rx) = ha_stream.split();

    // 1. Auth handshake with HA WS
    let _ = ha_rx.next().await; // auth_required
    if ha_tx
        .send(TgMsg::Text(json!({"type":"auth","access_token": ha_token.trim()}).to_string().into()))
        .await
        .is_err()
    {
        return;
    }
    match ha_rx.next().await {
        Some(Ok(TgMsg::Text(t))) => {
            let v: Value = serde_json::from_str(&t).unwrap_or_default();
            if v.get("type").and_then(|s| s.as_str()) != Some("auth_ok") {
                let _ = cli_tx.send(AxMsg::Text(json!({"type":"error","message":"Auth HA refusée"}).to_string().into())).await;
                return;
            }
        }
        _ => return,
    }

    // 2. Request WebRTC client configuration (ICE servers, dataChannel name, etc.)
    let mut next_id: u64 = 1;
    let cfg_id = next_id;
    next_id += 1;
    let _ = ha_tx
        .send(TgMsg::Text(
            json!({
                "id": cfg_id,
                "type": "camera/webrtc/get_client_config",
                "entity_id": entity_id,
            })
            .to_string()
            .into(),
        ))
        .await;

    // 3. Full-duplex signaling relay until either side closes
    loop {
        tokio::select! {
            c_msg = cli_rx.next() => {
                match c_msg {
                    Some(Ok(AxMsg::Text(txt))) => {
                        let Ok(v) = serde_json::from_str::<Value>(&txt) else { continue; };
                        let mtype = v.get("type").and_then(|s| s.as_str()).unwrap_or("");
                        if mtype == "offer" {
                            if let Some(offer) = v.get("offer").and_then(|s| s.as_str()) {
                                let mid = next_id;
                                next_id += 1;
                                let payload = json!({
                                    "id": mid,
                                    "type": "camera/webrtc/offer",
                                    "entity_id": entity_id,
                                    "offer": offer,
                                });
                                if ha_tx.send(TgMsg::Text(payload.to_string().into())).await.is_err() {
                                    break;
                                }
                            }
                        } else if mtype == "candidate" {
                            if let (Some(sid), Some(cand)) = (
                                v.get("session_id").and_then(|s| s.as_str()),
                                v.get("candidate"),
                            ) {
                                let mid = next_id;
                                next_id += 1;
                                let payload = json!({
                                    "id": mid,
                                    "type": "camera/webrtc/candidate",
                                    "entity_id": entity_id,
                                    "session_id": sid,
                                    "candidate": cand,
                                });
                                if ha_tx.send(TgMsg::Text(payload.to_string().into())).await.is_err() {
                                    break;
                                }
                            }
                        }
                    }
                    Some(Ok(AxMsg::Ping(p))) => {
                        let _ = cli_tx.send(AxMsg::Pong(p)).await;
                    }
                    Some(Ok(AxMsg::Close(_))) | None | Some(Err(_)) => {
                        break;
                    }
                    _ => {}
                }
            }
            h_msg = ha_rx.next() => {
                match h_msg {
                    Some(Ok(TgMsg::Text(txt))) => {
                        let Ok(v) = serde_json::from_str::<Value>(&txt) else { continue; };
                        let mtype = v.get("type").and_then(|s| s.as_str()).unwrap_or("");
                        if mtype == "result" {
                            let id = v.get("id").and_then(|n| n.as_u64()).unwrap_or(0);
                            if v.get("success").and_then(|b| b.as_bool()) == Some(false) {
                                let emsg = v.pointer("/error/message").and_then(|s| s.as_str()).unwrap_or("WebRTC non supporté");
                                let _ = cli_tx.send(AxMsg::Text(json!({"type":"error","code": v.pointer("/error/code"),"message": emsg}).to_string().into())).await;
                            } else if id == cfg_id {
                                let _ = cli_tx.send(AxMsg::Text(json!({"type":"config","config": v.get("result").cloned().unwrap_or(json!({}))}).to_string().into())).await;
                            }
                        } else if mtype == "event" {
                            if let Some(ev) = v.get("event") {
                                if cli_tx.send(AxMsg::Text(ev.to_string().into())).await.is_err() {
                                    break;
                                }
                            }
                        }
                    }
                    Some(Ok(TgMsg::Ping(p))) => {
                        let _ = ha_tx.send(TgMsg::Pong(p)).await;
                    }
                    Some(Ok(TgMsg::Close(_))) | None | Some(Err(_)) => {
                        break;
                    }
                    _ => {}
                }
            }
        }
    }
    let _ = ha_tx.close().await;
}


/// Strict server-side authorization check: verifies `entity_id` belongs to `home_id`.
/// Enforces HTTP 403 across snapshot proxy, WebRTC signaling, and HA service calls.
fn acl_cache() -> &'static std::sync::Mutex<HashMap<String, (std::time::Instant, HashSet<String>)>> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<HashMap<String, (std::time::Instant, HashSet<String>)>>> = std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

/// Immediately invalidate cached HA entity ACLs (called when assignments or integrations change).
pub fn invalidate_acl_cache() {
    if let Ok(mut g) = acl_cache().lock() {
        g.clear();
    }
}

/// Verify strict per-home entity ownership using a 20s in-RAM ACL cache (< 0.05 ms hot path vs ~50 ms HA WS RPC).
pub async fn entity_belongs_to_home(
    client: &reqwest::Client,
    url: &str,
    token: &str,
    is_builtin_hub: bool,
    home_id: &str,
    entity_id: &str,
    integrations: &[HomeIntegration],
    assignments: &HashMap<String, String>,
) -> bool {
    if !is_builtin_hub {
        return true;
    }
    if let Some(assigned_home) = assignments.get(entity_id) {
        return assigned_home == home_id;
    }
    if integrations.is_empty() {
        return false;
    }
    let base = clean_base(url);
    let mut ids: Vec<&str> = integrations.iter().map(|i| i.entry_id.as_str()).collect();
    ids.sort_unstable();
    let cache_key = format!("{base}|{home_id}|{}", ids.join(","));
    if let Ok(g) = acl_cache().lock() {
        if let Some((at, set)) = g.get(&cache_key) {
            if at.elapsed() < Duration::from_secs(20) {
                return set.contains(entity_id);
            }
        }
    }
    let allowed = allowed_entities_for_entries(client, &base, token.trim(), integrations).await;
    let ok = allowed.contains(entity_id);
    if let Ok(mut g) = acl_cache().lock() {
        if g.len() > 64 {
            g.clear();
        }
        g.insert(cache_key, (std::time::Instant::now(), allowed));
    }
    ok
}

fn format_camera_event_fr(ev_type: &str) -> Option<(&'static str, &'static str)> {
    match ev_type {
        "camera_person" | "person" => Some(("Personne détectée", "alert")),
        "doorbell_chime" | "ring" | "doorbell" => Some(("Sonnette déclenchée", "alert")),
        "camera_package" | "package" => Some(("Colis détecté", "info")),
        "camera_vehicle" | "vehicle" => Some(("Véhicule détecté", "info")),
        "camera_animal" | "animal" => Some(("Animal détecté", "info")),
        "camera_motion" | "motion" => Some(("Mouvement détecté", "info")),
        "camera_sound" | "sound" => Some(("Son détecté", "info")),
        _ => None,
    }
}

/// Long-running background subscriber on Home Assistant's `state_changed` bus.
/// Captures AI camera events (`event.*` from Google Nest Pub/Sub, Blink, Reolink, etc.)
/// and stores them strictly under the owning home's notifications feed.
#[derive(Debug, Clone)]
pub struct HaEventHit {
    pub category: String,
    pub entity_id: String,
    pub alt_entity_id: String,
    pub name: String,
    pub title: String,
    pub detail: String,
    pub severity: String,
    pub nest_device_id: Option<String>,
    pub nest_event_id: Option<String>,
    pub is_live_push: bool,
}

/// Fetches the real event thumbnail/image from Home Assistant (Nest event_media or camera_proxy)
/// and saves it permanently to `dest_path`. Retries once after 2.5s for Nest cloud transcoding.
pub async fn save_event_snapshot(
    client: &reqwest::Client,
    ha_url: &str,
    ha_token: &str,
    cam_entity_id: &str,
    nest_device_id: Option<&str>,
    nest_event_id: Option<&str>,
    dest_path: &std::path::Path,
) -> bool {
    let base = clean_base(ha_url);
    let tok = ha_token.trim();

    let mut urls: Vec<String> = Vec::new();
    if let (Some(did), Some(eid)) = (nest_device_id, nest_event_id) {
        if !did.is_empty() && !eid.is_empty() {
            urls.push(format!("{base}/api/nest/event_media/{did}/{eid}/thumbnail"));
            urls.push(format!("{base}/api/nest/event_media/{did}/{eid}"));
        }
    } else if cam_entity_id.starts_with("camera.") {
        urls.push(format!("{base}/api/camera_proxy/{cam_entity_id}"));
    }
    if urls.is_empty() {
        return false;
    }

    for attempt in 0..2 {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(2500)).await;
        }
        for u in &urls {
            if let Ok(resp) = client
                .get(u)
                .bearer_auth(tok)
                .timeout(Duration::from_secs(12))
                .send()
                .await
            {
                if resp.status().as_u16() == 400 { return false; }
                if resp.status().is_success() {
                    let ctype = resp
                        .headers()
                        .get(header::CONTENT_TYPE)
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("")
                        .to_lowercase();
                    if ctype.starts_with("image/") {
                        if let Ok(bytes) = resp.bytes().await {
                            // Ignore tiny (<4 KB) placeholder icons
                            if bytes.len() >= 4096 {
                                if let Some(parent) = dest_path.parent() {
                                    let _ = std::fs::create_dir_all(parent);
                                }
                                if std::fs::write(dest_path, &bytes).is_ok() {
                                    return true;
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    false
}

/// Download Google Nest native `CameraClipPreview` MP4 (if supported by the camera model, e.g. Nest Doorbell)
/// from Home Assistant's `/api/nest/event_media/{device_id}/{event_id}` endpoint.
/// Retries twice (0s, 3s, 6s) for Google cloud upload completion; aborts immediately on HTTP 400 (unsupported).
pub async fn save_nest_event_clip(
    client: &reqwest::Client,
    ha_url: &str,
    ha_token: &str,
    nest_device_id: &str,
    nest_event_id: &str,
    dest_mp4: &std::path::Path,
) -> bool {
    if nest_device_id.is_empty() || nest_event_id.is_empty() {
        return false;
    }
    let base = clean_base(ha_url);
    let tok = ha_token.trim();
    let url = format!("{base}/api/nest/event_media/{nest_device_id}/{nest_event_id}");
    for attempt in 0..3 {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_secs(3)).await;
        }
        if let Ok(resp) = client
            .get(&url)
            .bearer_auth(tok)
            .timeout(Duration::from_secs(12))
            .send()
            .await
        {
            if resp.status().as_u16() == 400 {
                return false;
            }
            if resp.status().is_success() {
                let ctype = resp
                    .headers()
                    .get(header::CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_lowercase();
                if ctype.starts_with("video/") || ctype.contains("mp4") {
                    if let Ok(bytes) = resp.bytes().await {
                        let is_mp4 = bytes.len() >= 4096
                            && bytes.get(4..8).map(|m| m == b"ftyp").unwrap_or(false);
                        if is_mp4 {
                            if let Some(parent) = dest_mp4.parent() {
                                let _ = std::fs::create_dir_all(parent);
                            }
                            if std::fs::write(dest_mp4, &bytes).is_ok() {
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

/// Ask Home Assistant to poll a specific entity (`homeassistant.update_entity`) so cached Blink clips refresh.
pub async fn update_entity(
    client: &reqwest::Client,
    ha_url: &str,
    ha_token: &str,
    entity_id: &str,
) {
    let base = clean_base(ha_url);
    let tok = ha_token.trim();
    let _ = client
        .post(format!("{base}/api/services/homeassistant/update_entity"))
        .bearer_auth(tok)
        .json(&json!({ "entity_id": entity_id }))
        .timeout(Duration::from_secs(12))
        .send()
        .await;
}

/// Trigger a fresh snapshot on a Blink (or snapshot-only) camera via Home Assistant.
pub async fn trigger_blink_camera(
    client: &reqwest::Client,
    ha_url: &str,
    ha_token: &str,
    entity_id: &str,
) -> Result<(), String> {
    let base = clean_base(ha_url);
    let tok = ha_token.trim();
    let resp = client
        .post(format!("{base}/api/services/blink/trigger_camera"))
        .bearer_auth(tok)
        .json(&json!({ "entity_id": entity_id }))
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|e| format!("Erreur Blink trigger_camera: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Blink trigger_camera HTTP {}", resp.status()));
    }
    Ok(())
}

/// Trigger a new short video clip recording on a Blink camera via Home Assistant.
pub async fn record_blink_camera(
    client: &reqwest::Client,
    ha_url: &str,
    ha_token: &str,
    entity_id: &str,
) -> Result<(), String> {
    let base = clean_base(ha_url);
    let tok = ha_token.trim();
    let resp = client
        .post(format!("{base}/api/services/blink/record"))
        .bearer_auth(tok)
        .json(&json!({ "entity_id": entity_id }))
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|e| format!("Erreur Blink record: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Blink record HTTP {}", resp.status()));
    }
    Ok(())
}

/// Fetch raw JPEG snapshot bytes from Home Assistant `camera_proxy`.
pub async fn fetch_camera_snapshot_bytes(
    client: &reqwest::Client,
    ha_url: &str,
    ha_token: &str,
    entity_id: &str,
) -> Option<Vec<u8>> {
    let base = clean_base(ha_url);
    let tok = ha_token.trim();
    let resp = client
        .get(format!("{base}/api/camera_proxy/{entity_id}"))
        .bearer_auth(tok)
        .timeout(Duration::from_secs(12))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let bytes = resp.bytes().await.ok()?;
    if bytes.len() >= 4096 && bytes.starts_with(&[0xFF, 0xD8]) {
        Some(bytes.to_vec())
    } else {
        None
    }
}

/// Fetch a Blink Sync Module 2 USB clip created at or after `since_ts` (Unix seconds),
/// triggering a throttled manifest refresh inside `dari_blink_live` so <1s FCM alerts
/// attach their REAL video + frame within ~20s instead of waiting for HA's 180s poll.
pub async fn save_blink_video_since(
    client: &reqwest::Client,
    ha_url: &str,
    ha_token: &str,
    entity_id: &str,
    since_ts: i64,
    dest_mp4: &std::path::Path,
) -> bool {
    let base = clean_base(ha_url);
    let tok = ha_token.trim();
    if let Ok(resp) = client
        .get(format!("{base}/api/dari_blink_live/{entity_id}.usb.mp4?refresh=1&since={since_ts}"))
        .bearer_auth(tok)
        .timeout(Duration::from_secs(35))
        .send()
        .await
    {
        if resp.status().is_success() {
            if let Ok(bytes) = resp.bytes().await {
                let is_mp4 = bytes.len() >= 8192
                    && bytes.get(4..8).map(|m| m == b"ftyp").unwrap_or(false);
                if is_mp4 {
                    if let Some(parent) = dest_mp4.parent() {
                        let _ = std::fs::create_dir_all(parent);
                    }
                    if std::fs::write(dest_mp4, &bytes).is_ok() {
                        return true;
                    }
                }
            }
        }
    }
    false
}

/// Export the latest Blink cloud event MP4 clip via `blink.save_video` into HA's rotating
/// `/config/www/dari_clips/latest_{slug}.mp4` buffer, verify MP4 `ftyp` header, and copy to `dest_mp4`.
pub async fn save_blink_video(
    client: &reqwest::Client,
    ha_url: &str,
    ha_token: &str,
    entity_id: &str,
    dest_mp4: &std::path::Path,
) -> bool {
    let base = clean_base(ha_url);
    let tok = ha_token.trim();
    let slug: String = entity_id
        .trim_start_matches("camera.")
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
        .collect();
    if slug.is_empty() {
        return false;
    }

    // Fast, zero-cloud-load path: pull the already-cached USB/Cloud MP4 straight from HA's blinkpy memory.
    if let Ok(resp) = client
        .get(format!("{base}/api/dari_blink_live/{entity_id}.usb.mp4"))
        .bearer_auth(tok)
        .timeout(Duration::from_secs(18))
        .send()
        .await
    {
        if resp.status().is_success() {
            if let Ok(bytes) = resp.bytes().await {
                let is_mp4 = bytes.len() >= 8192
                    && bytes.get(4..8).map(|m| m == b"ftyp").unwrap_or(false);
                if is_mp4 {
                    if let Some(parent) = dest_mp4.parent() {
                        let _ = std::fs::create_dir_all(parent);
                    }
                    if std::fs::write(dest_mp4, &bytes).is_ok() {
                        return true;
                    }
                }
            }
        }
    }

    let fname = format!("latest_{slug}.mp4");
    let ha_path = format!("/config/www/dari_clips/{fname}");
    let url = format!("{base}/local/dari_clips/{fname}");

    let prev_vec = match client
        .get(&url)
        .bearer_auth(tok)
        .timeout(Duration::from_secs(4))
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => r.bytes().await.map(|b| b.to_vec()).unwrap_or_default(),
        _ => Vec::new(),
    };

    for attempt in 0..2 {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_secs(8)).await;
            update_entity(client, ha_url, ha_token, entity_id).await;
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
        let ok = client
            .post(format!("{base}/api/services/blink/save_video"))
            .bearer_auth(tok)
            .json(&json!({ "entity_id": entity_id, "filename": ha_path }))
            .timeout(Duration::from_secs(20))
            .send()
            .await
            .map(|r| r.status().is_success())
            .unwrap_or(false);
        if !ok {
            continue;
        }
        tokio::time::sleep(Duration::from_millis(700)).await;
        if let Ok(resp) = client
            .get(&url)
            .bearer_auth(tok)
            .timeout(Duration::from_secs(15))
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(bytes) = resp.bytes().await {
                    let is_mp4 = bytes.len() >= 8192
                        && bytes.get(4..8).map(|m| m == b"ftyp").unwrap_or(false);
                    if is_mp4 && (attempt == 1 || prev_vec.is_empty() || bytes.as_ref() != prev_vec.as_slice()) {
                        if let Some(parent) = dest_mp4.parent() {
                            let _ = std::fs::create_dir_all(parent);
                        }
                        if std::fs::write(dest_mp4, &bytes).is_ok() {
                            return true;
                        }
                    }
                }
            }
        }
    }
    false
}

/// Long-running background subscriber on Home Assistant's event bus (`nest_event` + `state_changed`).
/// Captures AI camera detections (with Nest event_id for real snapshot archival) AND battery
/// threshold crossings (<=20% low, <=10% critical) for any device/camera exposing a battery sensor.
pub async fn run_event_listener(
    ha_url: String,
    ha_token: String,
    on_event: impl Fn(HaEventHit) + Send + Sync + 'static,
) {
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message as TgMsg;

    let ws_url = format!(
        "{}/api/websocket",
        clean_base(&ha_url)
            .replacen("https://", "wss://", 1)
            .replacen("http://", "ws://", 1)
    );

    // Track battery alert levels per entity: 0 = ok (>25%), 1 = low (<=20%), 2 = critical (<=10%)
    let mut batt_level: HashMap<String, u8> = HashMap::new();

    loop {
        if ha_url.trim().is_empty() || ha_token.trim().is_empty() {
            tokio::time::sleep(Duration::from_secs(30)).await;
            continue;
        }

        // Map HA device_id -> (camera_entity_id, friendly_name) for Nest event attribution
        let mut dev_to_cam: HashMap<String, (String, String)> = HashMap::new();
        if let Ok(ents) = ha_ws_rpc(&ha_url, &ha_token, json!({"type": "config/entity_registry/list"})).await {
            if let Some(arr) = ents.as_array() {
                for e in arr {
                    let eid = e.get("entity_id").and_then(|s| s.as_str()).unwrap_or("");
                    let did = e.get("device_id").and_then(|s| s.as_str()).unwrap_or("");
                    if eid.starts_with("camera.") && !did.is_empty() {
                        let nm = e.get("name").or_else(|| e.get("original_name"))
                            .and_then(|s| s.as_str())
                            .unwrap_or(eid)
                            .to_string();
                        dev_to_cam.insert(did.to_string(), (eid.to_string(), nm));
                    }
                }
            }
        }
        if let Ok(devs) = ha_ws_rpc(&ha_url, &ha_token, json!({"type": "config/device_registry/list"})).await {
            if let Some(arr) = devs.as_array() {
                for d in arr {
                    let did = d.get("id").and_then(|s| s.as_str()).unwrap_or("");
                    let nm = d.get("name_by_user").and_then(|s| s.as_str()).filter(|s| !s.trim().is_empty()).or_else(|| d.get("name").and_then(|s| s.as_str())).unwrap_or("");
                    if let Some(entry) = dev_to_cam.get_mut(did) {
                        if !nm.is_empty() {
                            entry.1 = nm.to_string();
                        }
                    }
                }
            }
        }

        // Also index Blink camera_id & normalized names from /api/states so <1s blink_live_events
        // pushes (button_press / motion) match camera.* entities even with French accents.
        let mut blink_id_to_cam: HashMap<String, (String, String)> = HashMap::new();
        let mut blink_name_to_cam: HashMap<String, (String, String)> = HashMap::new();
        let mut default_doorbell_cam: Option<(String, String)> = None;
        let fold_cam_key = |s: &str| -> String {
            s.chars()
                .filter(|c| c.is_ascii_alphanumeric())
                .map(|c| c.to_ascii_lowercase())
                .collect()
        };
        if let Ok(resp) = reqwest::Client::new()
            .get(format!("{}/api/states", clean_base(&ha_url)))
            .bearer_auth(ha_token.trim())
            .timeout(Duration::from_secs(6))
            .send()
            .await
        {
            if let Ok(arr) = resp.json::<Vec<Value>>().await {
                for st in arr {
                    let eid = st.get("entity_id").and_then(|s| s.as_str()).unwrap_or("");
                    if !eid.starts_with("camera.") {
                        continue;
                    }
                    let a = st.get("attributes");
                    let nm = a
                        .and_then(|x| x.get("friendly_name").or_else(|| x.get("name")))
                        .and_then(|s| s.as_str())
                        .unwrap_or(eid)
                        .trim()
                        .to_string();
                    let cam_id = a
                        .and_then(|x| x.get("camera_id"))
                        .and_then(|v| v.as_str().map(String::from).or_else(|| v.as_i64().map(|n| n.to_string())))
                        .unwrap_or_default();
                    let ctype = a
                        .and_then(|x| x.get("type"))
                        .and_then(|s| s.as_str())
                        .unwrap_or("")
                        .to_ascii_lowercase();
                    if !cam_id.is_empty() {
                        blink_id_to_cam.insert(cam_id, (eid.to_string(), nm.clone()));
                    }
                    let fk = fold_cam_key(&nm);
                    if !fk.is_empty() {
                        blink_name_to_cam.insert(fk, (eid.to_string(), nm.clone()));
                    }
                    let slug_k = fold_cam_key(eid.trim_start_matches("camera."));
                    if !slug_k.is_empty() {
                        blink_name_to_cam.entry(slug_k).or_insert_with(|| (eid.to_string(), nm.clone()));
                    }
                    if ctype == "lotus" || ctype == "doorbell" || eid.contains("sonnette") || eid.contains("doorbell") {
                        default_doorbell_cam = Some((eid.to_string(), nm));
                    }
                }
            }
        }

        let Ok((stream, _)) = tokio_tungstenite::connect_async(&ws_url).await else {
            tokio::time::sleep(Duration::from_secs(10)).await;
            continue;
        };
        let (mut tx, mut rx) = stream.split();
        let _ = rx.next().await; // auth_required
        if tx
            .send(TgMsg::Text(json!({"type":"auth","access_token": ha_token.trim()}).to_string().into()))
            .await
            .is_err()
        {
            tokio::time::sleep(Duration::from_secs(10)).await;
            continue;
        }
        match rx.next().await {
            Some(Ok(TgMsg::Text(t))) if t.contains("\"auth_ok\"") => {}
            _ => {
                tokio::time::sleep(Duration::from_secs(15)).await;
                continue;
            }
        }
        // Subscribe to nest_event (Google Pub/Sub), state_changed (HA sensors), and blink_live_events_event (<1s Blink FCM push!)
        let _ = tx.send(TgMsg::Text(json!({"id": 1, "type": "subscribe_events", "event_type": "nest_event"}).to_string().into())).await;
        let _ = tx.send(TgMsg::Text(json!({"id": 2, "type": "subscribe_events", "event_type": "state_changed"}).to_string().into())).await;
        let _ = tx.send(TgMsg::Text(json!({"id": 3, "type": "subscribe_events", "event_type": "blink_live_events_event"}).to_string().into())).await;
        info!("HA real-time event listener connected ({ws_url}, {} cameras indexed)", dev_to_cam.len());

        while let Some(Ok(msg)) = rx.next().await {
            let TgMsg::Text(txt) = msg else { continue };
            let Ok(v) = serde_json::from_str::<Value>(&txt) else { continue };
            if v.get("type").and_then(|s| s.as_str()) != Some("event") {
                continue;
            }
            let ev_bus_type = v.pointer("/event/event_type").and_then(|s| s.as_str()).unwrap_or("");

            // 1. Native Google Nest Pub/Sub AI event (with nest_event_id for real snapshot archival!)
            if ev_bus_type == "nest_event" {
                let Some(data) = v.pointer("/event/data") else { continue };
                let did = data.get("device_id").and_then(|s| s.as_str()).unwrap_or("");
                let ev_type = data.get("type").and_then(|s| s.as_str()).unwrap_or("");
                let nest_eid = data.get("nest_event_id").and_then(|s| s.as_str()).map(String::from);
                let Some((label_fr, sev)) = format_camera_event_fr(ev_type) else { continue };
                let (cam_eid, cam_name) = dev_to_cam
                    .get(did)
                    .cloned()
                    .unwrap_or_else(|| (format!("nest.{did}"), "Caméra Nest".to_string()));
                let zones: Vec<String> = data
                    .get("zones")
                    .and_then(|z| z.as_array())
                    .map(|a| {
                        a.iter()
                            .filter_map(|x| x.as_str().map(|s| s.trim()).filter(|s| !s.is_empty()).map(String::from))
                            .collect()
                    })
                    .unwrap_or_default();
                let detail = if zones.is_empty() {
                    format!("{cam_name} · détection IA")
                } else {
                    format!("{cam_name} · {}", zones.join(", "))
                };
                on_event(HaEventHit {
                    category: "camera".into(),
                    entity_id: cam_eid,
                    alt_entity_id: format!("nest.{did}"),
                    name: cam_name,
                    title: label_fr.into(),
                    detail,
                    severity: sev.into(),
                    nest_device_id: Some(did.to_string()),
                    nest_event_id: nest_eid,
                    is_live_push: true,
                });
                continue;
            }

            // 1b. Real-time Blink FCM push (<1s doorbell button_press & camera_motion via blink_live_events!)
            if ev_bus_type == "blink_live_events_event" {
                let Some(data) = v.pointer("/event/data") else { continue };
                let cls = data.get("classification").and_then(|s| s.as_str()).unwrap_or("");
                let ev_type = data.get("event_type").and_then(|s| s.as_str()).unwrap_or("");
                let cam_id = data.get("camera_id").and_then(|s| s.as_str()).unwrap_or("");
                let raw_name = data.get("camera_name").and_then(|s| s.as_str()).unwrap_or("").trim();

                let is_doorbell = cls == "doorbell_press" || ev_type == "button_press";
                let is_motion = cls == "camera_motion" || ev_type == "pir" || ev_type == "cam2sm_motion";
                if !is_doorbell && !is_motion {
                    continue;
                }

                let resolved = (!cam_id.is_empty()).then(|| blink_id_to_cam.get(cam_id).cloned()).flatten()
                    .or_else(|| {
                        let fk = fold_cam_key(raw_name);
                        if fk.is_empty() { None } else { blink_name_to_cam.get(&fk).cloned() }
                    })
                    .or_else(|| if is_doorbell { default_doorbell_cam.clone() } else { None });

                let (cam_eid, cam_name) = resolved.unwrap_or_else(|| {
                    let fallback_name = if raw_name.is_empty() {
                        if is_doorbell { "Sonnette".to_string() } else { "Caméra Blink".to_string() }
                    } else {
                        raw_name.to_string()
                    };
                    let slug = fold_cam_key(&fallback_name);
                    (format!("camera.{}", if slug.is_empty() { "blink" } else { &slug }), fallback_name)
                });

                let (title, severity, detail) = if is_doorbell {
                    (
                        "Sonnette · Quelqu’un à la porte".to_string(),
                        "alert".to_string(),
                        format!("{cam_name} · appel en direct"),
                    )
                } else {
                    (
                        "Mouvement détecté".to_string(),
                        "info".to_string(),
                        format!("{cam_name} · alerte temps réel"),
                    )
                };

                on_event(HaEventHit {
                    category: "camera".into(),
                    entity_id: cam_eid.clone(),
                    alt_entity_id: format!("blink_live.{cam_eid}"),
                    name: cam_name,
                    title,
                    detail,
                    severity,
                    nest_device_id: None,
                    nest_event_id: None,
                    is_live_push: true,
                });
                continue;
            }

            if ev_bus_type != "state_changed" {
                continue;
            }
            let Some(eid) = v.pointer("/event/data/entity_id").and_then(|s| s.as_str()) else { continue };
            let Some(new_state) = v.pointer("/event/data/new_state") else { continue };
            let state_str = new_state.get("state").and_then(|s| s.as_str()).unwrap_or("");
            if state_str.is_empty() || state_str == "unknown" || state_str == "unavailable" {
                continue;
            }

            // 2. Battery level threshold monitor (<=20% warning, <=10% critical) for any camera/device
            let dc = new_state.pointer("/attributes/device_class").and_then(|s| s.as_str()).unwrap_or("");
            if eid.starts_with("sensor.") && (dc == "battery" || eid.ends_with("_battery") || eid.ends_with("_batterie")) {
                if let Ok(pct) = state_str.parse::<f64>() {
                    let prev = *batt_level.get(eid).unwrap_or(&0);
                    let friendly = new_state.pointer("/attributes/friendly_name").and_then(|s| s.as_str()).unwrap_or(eid).to_string();
                    if pct > 25.0 {
                        batt_level.insert(eid.to_string(), 0);
                    } else if pct <= 10.0 && prev < 2 {
                        batt_level.insert(eid.to_string(), 2);
                        on_event(HaEventHit {
                            category: "camera".into(),
                            entity_id: eid.to_string(),
                            alt_entity_id: format!("camera.{}", eid.trim_start_matches("sensor.").trim_end_matches("_battery").trim_end_matches("_batterie")),
                            name: friendly.clone(),
                            title: format!("Batterie critique ({:.0} %)", pct),
                            detail: format!("{friendly} passe sous les 10 % — recharge recommandée"),
                            severity: "alert".into(),
                            nest_device_id: None,
                            nest_event_id: None,
                            is_live_push: false,
                        });
                    } else if pct <= 20.0 && prev < 1 {
                        batt_level.insert(eid.to_string(), 1);
                        on_event(HaEventHit {
                            category: "camera".into(),
                            entity_id: eid.to_string(),
                            alt_entity_id: format!("camera.{}", eid.trim_start_matches("sensor.").trim_end_matches("_battery").trim_end_matches("_batterie")),
                            name: friendly.clone(),
                            title: format!("Batterie faible ({:.0} %)", pct),
                            detail: format!("{friendly} passe sous les 20 %"),
                            severity: "info".into(),
                            nest_device_id: None,
                            nest_event_id: None,
                            is_live_push: false,
                        });
                    }
                }
                continue;
            }

            // 2b. Camera motion & battery binary_sensor.* (Blink, Reolink, Tapo, etc.) + external PIR sensors!
            if eid.starts_with("binary_sensor.") && state_str == "on" {
                let old_s = v.pointer("/event/data/old_state/state").and_then(|s| s.as_str()).unwrap_or("");
                if old_s == "off" {
                    let raw_slug = eid.trim_start_matches("binary_sensor.");
                    // Camera motion binary_sensor.{slug}_{mouvement|motion}
                    if dc == "motion" || raw_slug.ends_with("_mouvement") || raw_slug.ends_with("_motion") {
                        let slug = raw_slug
                            .trim_end_matches("_mouvement")
                            .trim_end_matches("_motion");
                        let cam_eid = format!("camera.{slug}");
                        if let Some((_, cam_name)) = dev_to_cam.values().find(|(c, _)| c == &cam_eid) {
                            let clean_name = cam_name.trim().to_string();
                            let is_doorbell_cam = cam_eid.contains("sonnette") || cam_eid.contains("doorbell");
                            on_event(HaEventHit {
                                category: "camera".into(),
                                entity_id: cam_eid,
                                alt_entity_id: eid.to_string(),
                                name: clean_name.clone(),
                                title: if is_doorbell_cam { "Sonnette déclenchée".into() } else { "Mouvement détecté".into() },
                                detail: format!("{clean_name} · détection caméra"),
                                severity: if is_doorbell_cam { "alert".into() } else { "info".into() },
                                nest_device_id: None,
                                nest_event_id: None,
                                is_live_push: false,
                            });
                            on_event(HaEventHit {
                                category: "pir_trigger".into(),
                                entity_id: eid.to_string(),
                                alt_entity_id: eid.to_string(),
                                name: clean_name.clone(),
                                title: "Capteur PIR activé".into(),
                                detail: clean_name,
                                severity: "info".into(),
                                nest_device_id: None,
                                nest_event_id: None,
                                is_live_push: false,
                            });
                            continue;
                        }
                    }
                    // Camera low-battery binary_sensor.{slug}_{batterie|battery} (only on real off -> on transition)
                    if dc == "battery" || raw_slug.ends_with("_batterie") || raw_slug.ends_with("_battery") {
                        let slug = raw_slug
                            .trim_end_matches("_batterie")
                            .trim_end_matches("_battery");
                        let cam_eid = format!("camera.{slug}");
                        if let Some((_, cam_name)) = dev_to_cam.values().find(|(c, _)| c == &cam_eid) {
                            let clean_name = cam_name.trim().to_string();
                            on_event(HaEventHit {
                                category: "camera".into(),
                                entity_id: cam_eid,
                                alt_entity_id: eid.to_string(),
                                name: clean_name.clone(),
                                title: "Batterie faible".into(),
                                detail: format!("{clean_name} signale une batterie faible"),
                                severity: "warn".into(),
                                nest_device_id: None,
                                nest_event_id: None,
                                is_live_push: false,
                            });
                            continue;
                        }
                    }
                    if matches!(
                        dc,
                        "motion" | "occupancy" | "presence" | "moving" | "door" | "opening" | "vibration" | "sound" | ""
                    ) {
                        let friendly = new_state
                            .pointer("/attributes/friendly_name")
                            .and_then(|s| s.as_str())
                            .unwrap_or(eid)
                            .trim()
                            .to_string();
                        on_event(HaEventHit {
                            category: "pir_trigger".into(),
                            entity_id: eid.to_string(),
                            alt_entity_id: eid.to_string(),
                            name: friendly.clone(),
                            title: "Capteur PIR activé".into(),
                            detail: friendly,
                            severity: "info".into(),
                            nest_device_id: None,
                            nest_event_id: None,
                            is_live_push: false,
                        });
                    }
                }
                continue;
            }

            // 3. Non-Nest camera event.* entities (Blink, Reolink, Tapo, Ring...)
            // Skip Nest event.* (handled by nest_event) and blink_live_events_* (handled by blink_live_events_event).
            if eid.starts_with("event.") {
                if eid.starts_with("event.blink_live_events_") {
                    continue;
                }
                let cam_slug = eid.trim_start_matches("event.").trim_end_matches("_mouvement").trim_end_matches("_motion");
                let cam_eid = format!("camera.{cam_slug}");
                if dev_to_cam.values().any(|(c, _)| c == &cam_eid) {
                    continue; // Already handled by nest_event with snapshot!
                }
                let old_state_str = v.pointer("/event/data/old_state/state").and_then(|s| s.as_str()).unwrap_or("");
                if old_state_str.is_empty() || old_state_str == state_str {
                    continue;
                }
                let ev_type = new_state.pointer("/attributes/event_type").and_then(|s| s.as_str()).unwrap_or("");
                let Some((label_fr, sev)) = format_camera_event_fr(ev_type) else { continue };
                let friendly = new_state
                    .pointer("/attributes/friendly_name")
                    .and_then(|s| s.as_str())
                    .unwrap_or(eid)
                    .trim_end_matches(" Mouvement")
                    .trim_end_matches(" Motion")
                    .to_string();
                on_event(HaEventHit {
                    category: "camera".into(),
                    entity_id: cam_eid,
                    alt_entity_id: eid.to_string(),
                    name: friendly.clone(),
                    title: label_fr.into(),
                    detail: format!("{friendly} · détection en temps réel"),
                    severity: sev.into(),
                    nest_device_id: None,
                    nest_event_id: None,
                    is_live_push: true,
                });
            }
        }
        tokio::time::sleep(Duration::from_secs(5)).await;
    }
}
