use hmac::{Hmac, Mac};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use sha1::Sha1;
use std::collections::HashMap;
use std::time::{Duration, Instant};

type HmacSha1 = Hmac<Sha1>;

const APP_ID: &str = "fr.maison.dashboard";
const APP_VERSION: &str = "1.0.0";

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct FreeboxInfo {
    pub reachable: bool,
    pub box_model_name: Option<String>,
    pub api_version: Option<String>,
    pub api_major: String,
    pub api_domain: Option<String>,
    pub https_port: Option<u16>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FreeboxHost {
    pub name: String,
    pub custom_name: Option<String>,
    pub ip: String,
    pub mac: String,
    pub vendor: String,
    pub host_type: String,
    pub active: bool,
    pub reachable: bool,
    pub last_seen: i64,
    pub trusted: bool,
    pub is_private_mac: bool,
    pub note: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct FreeboxConnection {
    pub state: Option<String>,
    pub ipv4: Option<String>,
    pub rate_down_mbps: f64,
    pub rate_up_mbps: f64,
    pub bw_down_mbps: f64,
    pub bw_up_mbps: f64,
    pub bytes_down_gb: f64,
    pub bytes_up_gb: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct FreeboxSystem {
    pub firmware: Option<String>,
    pub uptime: Option<String>,
    pub temp_cpu: Option<f64>,
    pub temp_box: Option<f64>,
    pub fan_rpm: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct FreeboxData {
    pub info: FreeboxInfo,
    pub paired: bool,
    pub stale: bool,
    pub hosts: Vec<FreeboxHost>,
    pub connection: Option<FreeboxConnection>,
    pub system: Option<FreeboxSystem>,
    pub error: Option<String>,
}

pub struct FreeboxClient {
    http: Client,
    session_token: Option<(Instant, String)>,
    info_cache: Option<(Instant, FreeboxInfo)>,
    last_good: Option<FreeboxData>,
}

impl FreeboxClient {
    pub fn new() -> Self {
        let http = Client::builder()
            .timeout(Duration::from_secs(5))
            .pool_idle_timeout(Duration::from_secs(30))
            .user_agent("MaisonTelemetry/1.0")
            .build()
            .expect("reqwest freebox client");
        Self {
            http,
            session_token: None,
            info_cache: None,
            last_good: None,
        }
    }

    async fn fetch_info(&mut self, host: &str) -> FreeboxInfo {
        if let Some((ts, ref cached)) = self.info_cache {
            if ts.elapsed() < Duration::from_secs(300) && cached.reachable {
                return cached.clone();
            }
        }
        let mut info = FreeboxInfo {
            reachable: false,
            api_major: "v16".into(),
            ..Default::default()
        };
        if let Ok(resp) = self.http.get(format!("{host}/api_version")).send().await {
            if resp.status().is_success() {
                if let Ok(v) = resp.json::<serde_json::Value>().await {
                    info.reachable = true;
                    info.box_model_name = v.get("box_model_name").and_then(|s| s.as_str()).map(String::from);
                    info.api_version = v.get("api_version").and_then(|s| s.as_str()).map(String::from);
                    if let Some(ref av) = info.api_version {
                        let major = av.split('.').next().unwrap_or("16");
                        info.api_major = format!("v{major}");
                    }
                    info.api_domain = v.get("api_domain").and_then(|s| s.as_str()).map(String::from);
                    info.https_port = v.get("https_port").and_then(|n| n.as_u64()).map(|n| n as u16);
                    self.info_cache = Some((Instant::now(), info.clone()));
                    return info;
                }
            }
        }
        if let Some((_, ref cached)) = self.info_cache {
            return cached.clone();
        }
        info
    }

    async fn ensure_session(&mut self, host: &str, api_major: &str, app_token: &str) -> Result<String, String> {
        if let Some((ts, ref tok)) = self.session_token {
            if ts.elapsed() < Duration::from_secs(600) {
                return Ok(tok.clone());
            }
        }
        let base = format!("{host}/api/{api_major}");
        let r1 = self.http.get(format!("{base}/login/")).send().await.map_err(|e| e.to_string())?;
        let d1: serde_json::Value = r1.json().await.map_err(|e| e.to_string())?;
        if !d1.get("success").and_then(|b| b.as_bool()).unwrap_or(false) {
            return Err(format!("login failed: {d1}"));
        }
        let challenge = d1.pointer("/result/challenge").and_then(|s| s.as_str()).ok_or("missing challenge")?;
        let mut mac = HmacSha1::new_from_slice(app_token.as_bytes()).map_err(|e| e.to_string())?;
        mac.update(challenge.as_bytes());
        let password = hex::encode(mac.finalize().into_bytes());

        let r2 = self.http
            .post(format!("{base}/login/session/"))
            .json(&serde_json::json!({
                "app_id": APP_ID,
                "app_version": APP_VERSION,
                "password": password,
            }))
            .send()
            .await
            .map_err(|e| e.to_string())?;
        let d2: serde_json::Value = r2.json().await.map_err(|e| e.to_string())?;
        if !d2.get("success").and_then(|b| b.as_bool()).unwrap_or(false) {
            return Err(format!("session failed: {d2}"));
        }
        let st = d2.pointer("/result/session_token").and_then(|s| s.as_str()).ok_or("missing session_token")?.to_string();
        self.session_token = Some((Instant::now(), st.clone()));
        Ok(st)
    }

    pub async fn poll(&mut self, host: &str, app_token: &str) -> FreeboxData {
        let info = self.fetch_info(host).await;
        let app_token = app_token.trim();
        let paired = !app_token.is_empty();
        if !paired || !info.reachable {
            if let Some(mut cached) = self.last_good.clone() {
                cached.stale = true;
                cached.error = Some("Freebox temporairement injoignable".into());
                return cached;
            }
            return FreeboxData {
                info,
                paired,
                error: if !paired { Some("Freebox non appairée".into()) } else { Some("Freebox injoignable".into()) },
                ..Default::default()
            };
        }

        let api_major = info.api_major.clone();
        let mut session_token = match self.ensure_session(host, &api_major, app_token).await {
            Ok(t) => t,
            Err(e) => {
                self.session_token = None;
                if let Some(mut cached) = self.last_good.clone() {
                    cached.stale = true;
                    cached.error = Some(e);
                    return cached;
                }
                return FreeboxData { info, paired, error: Some(e), ..Default::default() };
            }
        };

        let base = format!("{host}/api/{api_major}");
        // Try LAN first; if auth expired (403), refresh session once
        let lan_resp = self.http.get(format!("{base}/lan/browser/pub/")).header("X-Fbx-App-Auth", &session_token).send().await;
        let need_reauth = match &lan_resp {
            Ok(r) => r.status().as_u16() == 403,
            Err(_) => false,
        };
        if need_reauth {
            self.session_token = None;
            if let Ok(t) = self.ensure_session(host, &api_major, app_token).await {
                session_token = t;
            }
        }

        let f_lan = self.http.get(format!("{base}/lan/browser/pub/")).header("X-Fbx-App-Auth", &session_token).send();
        let f_conn = self.http.get(format!("{base}/connection/")).header("X-Fbx-App-Auth", &session_token).send();
        let f_sys = self.http.get(format!("{base}/system/")).header("X-Fbx-App-Auth", &session_token).send();
        let (r_lan, r_conn, r_sys) = tokio::join!(f_lan, f_conn, f_sys);

        let mut hosts = Vec::new();
        let mut err_msg: Option<String> = None;

        if let Ok(r) = r_lan {
            if let Ok(v) = r.json::<serde_json::Value>().await {
                if v.get("success").and_then(|b| b.as_bool()).unwrap_or(false) {
                    if let Some(arr) = v.get("result").and_then(|a| a.as_array()) {
                        for h in arr {
                            let mut ipv4 = String::new();
                            if let Some(l3s) = h.get("l3connectivities").and_then(|a| a.as_array()) {
                                for l3 in l3s {
                                    if l3.get("af").and_then(|s| s.as_str()) == Some("ipv4")
                                        && l3.get("active").and_then(|b| b.as_bool()).unwrap_or(false)
                                    {
                                        ipv4 = l3.get("addr").and_then(|s| s.as_str()).unwrap_or("").to_string();
                                        break;
                                    }
                                }
                                if ipv4.is_empty() {
                                    for l3 in l3s {
                                        if l3.get("af").and_then(|s| s.as_str()) == Some("ipv4") {
                                            ipv4 = l3.get("addr").and_then(|s| s.as_str()).unwrap_or("").to_string();
                                            break;
                                        }
                                    }
                                }
                            }
                            let mac = h.pointer("/l2ident/id").and_then(|s| s.as_str()).unwrap_or("").to_uppercase();
                            let is_priv = mac.len() >= 2 && u8::from_str_radix(&mac[0..2], 16).map(|b| (b & 2) == 2).unwrap_or(false);
                            let name = h.get("primary_name").and_then(|s| s.as_str()).filter(|s| !s.is_empty()).unwrap_or("(Sans nom)").to_string();
                            let vendor = h.get("vendor_name").and_then(|s| s.as_str()).unwrap_or("").to_string();
                            let note = if ipv4 == "192.168.1.2" || name.to_lowercase().contains("deco") {
                                "NAT 192.168.x.x".to_string()
                            } else {
                                String::new()
                            };
                            hosts.push(FreeboxHost {
                                name,
                                custom_name: None,
                                ip: ipv4,
                                mac,
                                vendor,
                                host_type: h.get("host_type").and_then(|s| s.as_str()).unwrap_or("").to_string(),
                                active: h.get("active").and_then(|b| b.as_bool()).unwrap_or(false),
                                reachable: h.get("reachable").and_then(|b| b.as_bool()).unwrap_or(false),
                                last_seen: h.get("last_time_reachable").and_then(|n| n.as_i64()).unwrap_or(0),
                                trusted: true,
                                is_private_mac: is_priv,
                                note,
                            });
                        }
                        hosts.sort_by(|a, b| b.active.cmp(&a.active).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
                    }
                } else {
                    self.session_token = None;
                    err_msg = Some(format!("LAN API: {}", v.get("msg").and_then(|s| s.as_str()).unwrap_or("error")));
                }
            }
        }

        let mut connection = None;
        if let Ok(r) = r_conn {
            if let Ok(v) = r.json::<serde_json::Value>().await {
                if let Some(res) = v.get("result") {
                    connection = Some(FreeboxConnection {
                        state: res.get("state").and_then(|s| s.as_str()).map(String::from),
                        ipv4: res.get("ipv4").and_then(|s| s.as_str()).map(String::from),
                        rate_down_mbps: ((res.get("rate_down").and_then(|n| n.as_f64()).unwrap_or(0.0) * 8.0 / 1_000_000.0) * 100.0).round() / 100.0,
                        rate_up_mbps: ((res.get("rate_up").and_then(|n| n.as_f64()).unwrap_or(0.0) * 8.0 / 1_000_000.0) * 100.0).round() / 100.0,
                        bw_down_mbps: (res.get("bandwidth_down").and_then(|n| n.as_f64()).unwrap_or(0.0) / 1_000_000.0).round(),
                        bw_up_mbps: (res.get("bandwidth_up").and_then(|n| n.as_f64()).unwrap_or(0.0) / 1_000_000.0).round(),
                        bytes_down_gb: ((res.get("bytes_down").and_then(|n| n.as_f64()).unwrap_or(0.0) / 1_000_000_000.0) * 10.0).round() / 10.0,
                        bytes_up_gb: ((res.get("bytes_up").and_then(|n| n.as_f64()).unwrap_or(0.0) / 1_000_000_000.0) * 10.0).round() / 10.0,
                    });
                }
            }
        }

        let mut system = None;
        if let Ok(r) = r_sys {
            if let Ok(v) = r.json::<serde_json::Value>().await {
                if let Some(res) = v.get("result") {
                    let mut sensors: HashMap<String, f64> = HashMap::new();
                    if let Some(arr) = res.get("sensors").and_then(|a| a.as_array()) {
                        for s in arr {
                            if let (Some(id), Some(val)) = (s.get("id").and_then(|x| x.as_str()), s.get("value").and_then(|x| x.as_f64())) {
                                sensors.insert(id.to_string(), val);
                            }
                        }
                    }
                    let mut fans: HashMap<String, i64> = HashMap::new();
                    if let Some(arr) = res.get("fans").and_then(|a| a.as_array()) {
                        for f in arr {
                            if let (Some(id), Some(val)) = (f.get("id").and_then(|x| x.as_str()), f.get("value").and_then(|x| x.as_i64())) {
                                fans.insert(id.to_string(), val);
                            }
                        }
                    }
                    system = Some(FreeboxSystem {
                        firmware: res.get("firmware_version").and_then(|s| s.as_str()).map(String::from),
                        uptime: res.get("uptime").and_then(|s| s.as_str()).map(String::from),
                        temp_cpu: sensors.get("temp_cpu0").copied(),
                        temp_box: sensors.get("temp_t1").copied(),
                        fan_rpm: fans.get("fan0_speed").copied(),
                    });
                }
            }
        }

        if hosts.is_empty() && connection.is_none() {
            if let Some(mut cached) = self.last_good.clone() {
                cached.stale = true;
                cached.error = err_msg;
                return cached;
            }
        }

        let data = FreeboxData {
            info,
            paired,
            stale: false,
            hosts,
            connection,
            system,
            error: err_msg,
        };
        if !data.hosts.is_empty() {
            self.last_good = Some(data.clone());
        }
        data
    }
}
