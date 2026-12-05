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
    pub first_activity: i64,
    pub trusted: bool,
    pub is_private_mac: bool,
    pub note: String,
    /// Enriched from Wi-Fi / Switch endpoints
    pub link_type: String,       // "Wi-Fi 5G" | "Wi-Fi 2.4G" | "Ethernet 1" | ""
    pub signal_dbm: Option<i64>, // Wi-Fi RSSI in dBm
    pub rx_bytes: Option<u64>,
    pub tx_bytes: Option<u64>,
    pub conn_duration: Option<i64>,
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

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WifiStation {
    pub mac: String,
    pub hostname: String,
    pub band: String,
    pub signal_dbm: i64,
    pub conn_duration: i64,
    pub rx_bytes: u64,
    pub tx_bytes: u64,
    pub rx_rate: u64,
    pub tx_rate: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SwitchPort {
    pub id: i64,
    pub name: String,
    pub link: String,
    pub speed: String,
    pub mode: String,
    pub devices: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct SecurityAudit {
    pub score: u8,
    pub dmz_enabled: bool,
    pub dmz_ip: String,
    pub port_forwards_count: usize,
    pub untrusted_active: usize,
    pub weak_signal_unknown: usize,
    pub private_mac_active: usize,
    pub double_nat_detected: bool,
    pub checks: Vec<SecurityCheck>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SecurityCheck {
    pub label: String,
    pub status: String, // "ok" | "warn" | "alert"
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConnectionLog {
    pub date: i64,
    pub state: String,
    pub link: String,
    pub bw_down_mbps: f64,
    pub bw_up_mbps: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct FreeboxData {
    pub info: FreeboxInfo,
    pub paired: bool,
    pub stale: bool,
    pub hosts: Vec<FreeboxHost>,
    pub wifi_stations: Vec<WifiStation>,
    pub switch_ports: Vec<SwitchPort>,
    pub connection: Option<FreeboxConnection>,
    pub system: Option<FreeboxSystem>,
    pub security: SecurityAudit,
    pub connection_logs: Vec<ConnectionLog>,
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

    async fn get_json(&self, url: String, token: &str) -> Option<serde_json::Value> {
        let r = self.http.get(&url).header("X-Fbx-App-Auth", token).send().await.ok()?;
        if !r.status().is_success() {
            return None;
        }
        r.json::<serde_json::Value>().await.ok()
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
        // Quick auth check on /connection/
        let test_r = self.http.get(format!("{base}/connection/")).header("X-Fbx-App-Auth", &session_token).send().await;
        if matches!(&test_r, Ok(r) if r.status().as_u16() == 403) {
            self.session_token = None;
            if let Ok(t) = self.ensure_session(host, &api_major, app_token).await {
                session_token = t;
            }
        }

        let (v_lan, v_conn, v_sys, v_aps, v_sw, v_dmz, v_redir, v_logs) = tokio::join!(
            self.get_json(format!("{base}/lan/browser/pub/"), &session_token),
            self.get_json(format!("{base}/connection/"), &session_token),
            self.get_json(format!("{base}/system/"), &session_token),
            self.get_json(format!("{base}/wifi/ap/"), &session_token),
            self.get_json(format!("{base}/switch/status/"), &session_token),
            self.get_json(format!("{base}/fw/dmz/"), &session_token),
            self.get_json(format!("{base}/fw/redir/"), &session_token),
            self.get_json(format!("{base}/connection/logs/"), &session_token),
        );

        // Fetch Wi-Fi stations for each AP (2.4G / 5G)
        let mut wifi_stations: Vec<WifiStation> = Vec::new();
        let mut wifi_by_mac: HashMap<String, WifiStation> = HashMap::new();
        if let Some(aps) = v_aps.as_ref().and_then(|v| v.get("result")).and_then(|a| a.as_array()) {
            for ap in aps {
                let ap_id = ap.get("id").and_then(|n| n.as_i64()).unwrap_or(0);
                let band_raw = ap.pointer("/config/band").and_then(|s| s.as_str()).unwrap_or("");
                let band = match band_raw {
                    "5g" => "Wi-Fi 5 GHz",
                    "6g" => "Wi-Fi 6 GHz",
                    _ => "Wi-Fi 2.4 GHz",
                }.to_string();
                if let Some(st_val) = self.get_json(format!("{base}/wifi/ap/{ap_id}/stations/"), &session_token).await {
                    if let Some(arr) = st_val.get("result").and_then(|a| a.as_array()) {
                        for s in arr {
                            let mac = s.get("mac").and_then(|x| x.as_str()).unwrap_or("").to_uppercase();
                            let ws = WifiStation {
                                mac: mac.clone(),
                                hostname: s.get("hostname").and_then(|x| x.as_str()).unwrap_or("(Sans nom)").to_string(),
                                band: band.clone(),
                                signal_dbm: s.get("signal").and_then(|x| x.as_i64()).unwrap_or(0),
                                conn_duration: s.get("conn_duration").and_then(|x| x.as_i64()).unwrap_or(0),
                                rx_bytes: s.get("rx_bytes").and_then(|x| x.as_u64()).unwrap_or(0),
                                tx_bytes: s.get("tx_bytes").and_then(|x| x.as_u64()).unwrap_or(0),
                                rx_rate: s.get("rx_rate").and_then(|x| x.as_u64()).unwrap_or(0),
                                tx_rate: s.get("tx_rate").and_then(|x| x.as_u64()).unwrap_or(0),
                            };
                            wifi_by_mac.insert(mac, ws.clone());
                            wifi_stations.push(ws);
                        }
                    }
                }
            }
        }

        // Parse Switch ports & MAC -> Ethernet port map
        let mut switch_ports: Vec<SwitchPort> = Vec::new();
        let mut eth_by_mac: HashMap<String, String> = HashMap::new();
        if let Some(arr) = v_sw.as_ref().and_then(|v| v.get("result")).and_then(|a| a.as_array()) {
            for p in arr {
                let name = p.get("name").and_then(|s| s.as_str()).unwrap_or("Ethernet").to_string();
                let mut devs = Vec::new();
                if let Some(ml) = p.get("mac_list").and_then(|a| a.as_array()) {
                    for m in ml {
                        let mac = m.get("mac").and_then(|s| s.as_str()).unwrap_or("").to_uppercase();
                        let hn = m.get("hostname").and_then(|s| s.as_str()).unwrap_or(&mac).to_string();
                        if !mac.is_empty() {
                            eth_by_mac.insert(mac, name.clone());
                        }
                        devs.push(hn);
                    }
                }
                switch_ports.push(SwitchPort {
                    id: p.get("id").and_then(|n| n.as_i64()).unwrap_or(0),
                    name,
                    link: p.get("link").and_then(|s| s.as_str()).unwrap_or("down").to_string(),
                    speed: p.get("speed").and_then(|s| s.as_str()).unwrap_or("").to_string(),
                    mode: p.get("mode").and_then(|s| s.as_str()).unwrap_or("").to_string(),
                    devices: devs,
                });
            }
            switch_ports.sort_by_key(|p| p.id);
        }

        // Parse LAN hosts enriched with Wi-Fi & Switch metadata
        let mut hosts = Vec::new();
        if let Some(arr) = v_lan.as_ref().and_then(|v| v.get("result")).and_then(|a| a.as_array()) {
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

                let (link_type, signal_dbm, rx_bytes, tx_bytes, conn_duration) = if let Some(ws) = wifi_by_mac.get(&mac) {
                    (ws.band.clone(), Some(ws.signal_dbm), Some(ws.rx_bytes), Some(ws.tx_bytes), Some(ws.conn_duration))
                } else if let Some(ep) = eth_by_mac.get(&mac) {
                    (ep.clone(), None, None, None, None)
                } else {
                    (String::new(), None, None, None, None)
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
                    first_activity: h.get("first_activity").and_then(|n| n.as_i64()).unwrap_or(0),
                    trusted: true,
                    is_private_mac: is_priv,
                    note,
                    link_type,
                    signal_dbm,
                    rx_bytes,
                    tx_bytes,
                    conn_duration,
                });
            }
            hosts.sort_by(|a, b| b.active.cmp(&a.active).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
        }

        let connection = v_conn.as_ref().and_then(|v| v.get("result")).map(|res| FreeboxConnection {
            state: res.get("state").and_then(|s| s.as_str()).map(String::from),
            ipv4: res.get("ipv4").and_then(|s| s.as_str()).map(String::from),
            rate_down_mbps: ((res.get("rate_down").and_then(|n| n.as_f64()).unwrap_or(0.0) * 8.0 / 1_000_000.0) * 100.0).round() / 100.0,
            rate_up_mbps: ((res.get("rate_up").and_then(|n| n.as_f64()).unwrap_or(0.0) * 8.0 / 1_000_000.0) * 100.0).round() / 100.0,
            bw_down_mbps: (res.get("bandwidth_down").and_then(|n| n.as_f64()).unwrap_or(0.0) / 1_000_000.0).round(),
            bw_up_mbps: (res.get("bandwidth_up").and_then(|n| n.as_f64()).unwrap_or(0.0) / 1_000_000.0).round(),
            bytes_down_gb: ((res.get("bytes_down").and_then(|n| n.as_f64()).unwrap_or(0.0) / 1_000_000_000.0) * 10.0).round() / 10.0,
            bytes_up_gb: ((res.get("bytes_up").and_then(|n| n.as_f64()).unwrap_or(0.0) / 1_000_000_000.0) * 10.0).round() / 10.0,
        });

        let system = v_sys.as_ref().and_then(|v| v.get("result")).map(|res| {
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
            FreeboxSystem {
                firmware: res.get("firmware_version").and_then(|s| s.as_str()).map(String::from),
                uptime: res.get("uptime").and_then(|s| s.as_str()).map(String::from),
                temp_cpu: sensors.get("temp_cpu0").copied(),
                temp_box: sensors.get("temp_t1").copied(),
                fan_rpm: fans.get("fan0_speed").copied(),
            }
        });

        let dmz_enabled = v_dmz.as_ref().and_then(|v| v.pointer("/result/enabled")).and_then(|b| b.as_bool()).unwrap_or(false);
        let dmz_ip = v_dmz.as_ref().and_then(|v| v.pointer("/result/ip")).and_then(|s| s.as_str()).unwrap_or("").to_string();
        let port_forwards_count = v_redir.as_ref().and_then(|v| v.get("result")).and_then(|a| a.as_array()).map(|a| a.len()).unwrap_or(0);

        let mut connection_logs = Vec::new();
        if let Some(arr) = v_logs.as_ref().and_then(|v| v.get("result")).and_then(|a| a.as_array()) {
            for item in arr.iter().take(10) {
                connection_logs.push(ConnectionLog {
                    date: item.get("date").and_then(|n| n.as_i64()).unwrap_or(0),
                    state: item.get("state").and_then(|s| s.as_str()).unwrap_or("").to_string(),
                    link: item.get("link").and_then(|s| s.as_str()).unwrap_or("").to_string(),
                    bw_down_mbps: (item.get("bw_down").and_then(|n| n.as_f64()).unwrap_or(0.0) / 1_000_000.0).round(),
                    bw_up_mbps: (item.get("bw_up").and_then(|n| n.as_f64()).unwrap_or(0.0) / 1_000_000.0).round(),
                });
            }
        }

        if hosts.is_empty() && connection.is_none() {
            if let Some(mut cached) = self.last_good.clone() {
                cached.stale = true;
                return cached;
            }
        }

        let security = SecurityAudit {
            score: 100,
            dmz_enabled,
            dmz_ip,
            port_forwards_count,
            ..Default::default()
        };

        let data = FreeboxData {
            info,
            paired,
            stale: false,
            hosts,
            wifi_stations,
            switch_ports,
            connection,
            system,
            security,
            connection_logs,
            error: None,
        };
        if !data.hosts.is_empty() {
            self.last_good = Some(data.clone());
        }
        data
    }
}

pub fn compute_security_audit(fbx: &mut FreeboxData) {
    let untrusted_active = fbx.hosts.iter().filter(|h| h.active && !h.trusted).count();
    let weak_signal_unknown = fbx
        .hosts
        .iter()
        .filter(|h| h.active && !h.trusted && h.signal_dbm.map(|s| s <= -78).unwrap_or(false))
        .count();
    let private_mac_active = fbx.hosts.iter().filter(|h| h.active && h.is_private_mac && h.custom_name.is_none()).count();
    let double_nat = fbx.hosts.iter().any(|h| h.active && !h.note.is_empty());

    let mut score: i32 = 100;
    if untrusted_active > 0 { score -= (untrusted_active as i32 * 25).min(50); }
    if weak_signal_unknown > 0 { score -= 15; }
    if fbx.security.dmz_enabled { score -= 20; }
    if fbx.security.port_forwards_count > 0 { score -= (fbx.security.port_forwards_count as i32 * 5).min(15); }
    if double_nat { score -= 4; }

    let mut checks = Vec::new();
    checks.push(SecurityCheck {
        label: "Intrus / appareils inconnus".into(),
        status: if untrusted_active > 0 { "alert".into() } else { "ok".into() },
        detail: if untrusted_active > 0 {
            format!("{untrusted_active} appareil(s) actif(s) non marqué(s) fiable")
        } else {
            format!("0 intrus · {} appareils connus", fbx.hosts.len())
        },
    });
    checks.push(SecurityCheck {
        label: "Signal Wi-Fi suspect (< -78 dBm)".into(),
        status: if weak_signal_unknown > 0 { "alert".into() } else { "ok".into() },
        detail: if weak_signal_unknown > 0 {
            format!("{weak_signal_unknown} station(s) inconnue(s) à faible signal (extérieur ?)")
        } else {
            format!("{} stations Wi-Fi dans la plage normale", fbx.wifi_stations.len())
        },
    });
    checks.push(SecurityCheck {
        label: "Pare-feu Freebox (DMZ & Ports)".into(),
        status: if fbx.security.dmz_enabled || fbx.security.port_forwards_count > 0 { "warn".into() } else { "ok".into() },
        detail: format!(
            "DMZ {} · {} redirection(s) de port",
            if fbx.security.dmz_enabled { "ACTIVE" } else { "désactivée" },
            fbx.security.port_forwards_count
        ),
    });
    checks.push(SecurityCheck {
        label: "Sous-réseau mesh TP-Link Deco".into(),
        status: if double_nat { "warn".into() } else { "ok".into() },
        detail: if double_nat {
            "192.168.1.2 masque les clients IoT derrière NAT 192.168.x.x".into()
        } else {
            "Aucun double NAT actif".into()
        },
    });

    fbx.security.score = score.clamp(0, 100) as u8;
    fbx.security.untrusted_active = untrusted_active;
    fbx.security.weak_signal_unknown = weak_signal_unknown;
    fbx.security.private_mac_active = private_mac_active;
    fbx.security.double_nat_detected = double_nat;
    fbx.security.checks = checks;
}
