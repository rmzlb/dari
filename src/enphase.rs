use reqwest::Client;
use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};
use tracing::info;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct EnvoyInfo {
    pub ip: String,
    pub reachable: bool,
    pub serial: String,
    pub software: Option<String>,
    pub has_meter: bool,
    pub web_tokens: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Inverter {
    pub sn: String,
    pub full_sn: String,
    pub watts: i64,
    pub max_watts: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct EnphaseData {
    pub info: EnvoyInfo,
    pub authenticated: bool,
    pub stale: bool,
    pub production_w: Option<f64>,
    pub consumption_w: Option<f64>,
    pub net_w: Option<f64>,
    pub apparent_va: Option<f64>,
    pub power_factor: Option<f64>,
    pub voltage_v: Option<f64>,
    pub current_a: Option<f64>,
    pub freq_hz: Option<f64>,
    pub self_consumption_pct: Option<f64>,
    pub prod_today_kwh: Option<f64>,
    pub prod_7d_kwh: Option<f64>,
    pub prod_lifetime_kwh: Option<f64>,
    pub cons_lifetime_kwh: Option<f64>,
    pub inverters: Vec<Inverter>,
    pub error: Option<String>,
}

#[derive(Debug, Clone)]
struct MeterMap {
    prod_eid: Option<i64>,
    cons_eid: Option<i64>,
    cons_is_net: bool,
    fetched_at: Instant,
}

pub struct EnphaseClient {
    http: Client,
    session_cookie: Option<(Instant, String, String)>, // (ts, ip, "sessionId=...")
    meter_map: Option<MeterMap>,
    info_cache: Option<(Instant, EnvoyInfo)>,
    extra_cache: Option<(Instant, Option<f64>, Option<f64>, Vec<Inverter>)>,
    last_good: Option<EnphaseData>,
    consecutive_failures: u32,
    last_attempt: Option<Instant>,
}

impl EnphaseClient {
    pub fn new() -> Self {
        let http = Client::builder()
            .danger_accept_invalid_certs(true)
            .timeout(Duration::from_secs(10))
            .pool_max_idle_per_host(1)
            .pool_idle_timeout(Duration::from_secs(90))
            .user_agent("MaisonTelemetry/1.0")
            .build()
            .expect("reqwest enphase client");
        Self {
            http,
            session_cookie: None,
            meter_map: None,
            info_cache: None,
            extra_cache: None,
            last_good: None,
            consecutive_failures: 0,
            last_attempt: None,
        }
    }

    /// Exchanges the JWT once for an Envoy `sessionId` cookie (pyenphase / Home Assistant best practice).
    /// Avoids RS256 cryptographic JWT verification on Envoy's tiny CPU on every poll.
    async fn ensure_session(&mut self, ip: &str, token: &str) -> Result<String, u16> {
        if let Some((ts, ref cached_ip, ref cookie)) = self.session_cookie {
            if cached_ip == ip && ts.elapsed() < Duration::from_secs(12 * 3600) {
                return Ok(cookie.clone());
            }
        }
        let resp = self
            .http
            .get(format!("https://{ip}/auth/check_jwt"))
            .header("Authorization", format!("Bearer {token}"))
            .send()
            .await
            .map_err(|_| 0u16)?;

        let status = resp.status().as_u16();
        if status == 401 || status == 403 {
            return Err(401);
        }
        if !resp.status().is_success() {
            return Err(status);
        }

        for val in resp.headers().get_all(reqwest::header::SET_COOKIE) {
            if let Ok(s) = val.to_str() {
                if let Some(part) = s.split(';').next() {
                    if part.trim().starts_with("sessionId=") {
                        let cookie = part.trim().to_string();
                        self.session_cookie = Some((Instant::now(), ip.to_string(), cookie.clone()));
                        info!("Enphase sessionId cookie acquired for {ip}");
                        return Ok(cookie);
                    }
                }
            }
        }
        // Fallback if firmware didn't emit Set-Cookie
        Ok(String::new())
    }

    async fn authed_get(&self, url: String, cookie: &str, token: &str) -> Result<reqwest::Response, reqwest::Error> {
        let req = self.http.get(url);
        if !cookie.is_empty() {
            req.header("Cookie", cookie).send().await
        } else {
            req.header("Authorization", format!("Bearer {token}")).send().await
        }
    }

    async fn fetch_info(&mut self, ip: &str) -> EnvoyInfo {
        if let Some((ts, ref cached)) = self.info_cache {
            if ts.elapsed() < Duration::from_secs(1800) && cached.ip == ip {
                return cached.clone();
            }
        }
        let mut info = EnvoyInfo {
            ip: ip.to_string(),
            reachable: false,
            serial: "122338074958".into(),
            software: None,
            has_meter: true,
            web_tokens: true,
        };
        if let Ok(resp) = self.http.get(format!("https://{ip}/info.xml")).send().await {
            if let Ok(xml) = resp.text().await {
                info.reachable = true;
                if let Some(v) = extract_xml(&xml, "sn") { info.serial = v; }
                if let Some(v) = extract_xml(&xml, "software") { info.software = Some(v); }
                if let Some(v) = extract_xml(&xml, "imeter") { info.has_meter = v.eq_ignore_ascii_case("true"); }
                if let Some(v) = extract_xml(&xml, "web-tokens") { info.web_tokens = v.eq_ignore_ascii_case("true"); }
                self.info_cache = Some((Instant::now(), info.clone()));
                return info;
            }
        }
        info
    }

    async fn ensure_meter_map(&mut self, ip: &str, cookie: &str, token: &str) {
        if let Some(ref mm) = self.meter_map {
            if mm.fetched_at.elapsed() < Duration::from_secs(1800) && (mm.prod_eid.is_some() || mm.cons_eid.is_some()) {
                return;
            }
        }
        if let Ok(resp) = self.authed_get(format!("https://{ip}/ivp/meters"), cookie, token).await {
            if resp.status().is_success() {
                if let Ok(arr) = resp.json::<Vec<serde_json::Value>>().await {
                    let mut prod_eid = None;
                    let mut cons_eid = None;
                    let mut cons_is_net = true;
                    for m in arr {
                        let enabled = m.get("state").and_then(|s| s.as_str()) == Some("enabled");
                        if !enabled { continue; }
                        let eid = m.get("eid").and_then(|x| x.as_i64());
                        let mtype = m.get("measurementType").and_then(|s| s.as_str()).unwrap_or("");
                        match mtype {
                            "production" => prod_eid = eid,
                            "net-consumption" => { cons_eid = eid; cons_is_net = true; }
                            "total-consumption" => { cons_eid = eid; cons_is_net = false; }
                            _ => {}
                        }
                    }
                    self.meter_map = Some(MeterMap {
                        prod_eid,
                        cons_eid,
                        cons_is_net,
                        fetched_at: Instant::now(),
                    });
                }
            }
        }
    }

    pub async fn poll(&mut self, ip: &str, token: &str) -> EnphaseData {
        // Gentle backoff when Envoy is offline so its Wi-Fi chip can re-associate cleanly
        if self.consecutive_failures >= 2 {
            if let Some(ts) = self.last_attempt {
                if ts.elapsed() < Duration::from_secs(25) {
                    return self.offline_response(ip, 0);
                }
            }
        }
        self.last_attempt = Some(Instant::now());

        let token = token.trim();
        if token.is_empty() {
            let info = self.fetch_info(ip).await;
            self.last_good = None;
            return EnphaseData {
                info,
                error: Some("Token Enphase non configuré.".into()),
                ..Default::default()
            };
        }

        let cookie = match self.ensure_session(ip, token).await {
            Ok(c) => c,
            Err(401) => {
                self.session_cookie = None;
                let info = self.fetch_info(ip).await;
                return EnphaseData {
                    info,
                    authenticated: false,
                    error: Some("Token JWT Enphase expiré ou invalide (HTTP 401).".into()),
                    ..Default::default()
                };
            }
            Err(code) => {
                self.consecutive_failures = self.consecutive_failures.saturating_add(1);
                return self.offline_response(ip, code);
            }
        };

        self.ensure_meter_map(ip, &cookie, token).await;

        // SINGLE lightweight request for ALL real-time power, voltage, current, frequency & lifetime kWh!
        let r_read = self
            .authed_get(format!("https://{ip}/ivp/meters/readings"), &cookie, token)
            .await;

        let status = r_read.as_ref().map(|r| r.status().as_u16()).unwrap_or(0);
        if status == 401 {
            // Session cookie expired -> clear and retry once on next tick
            self.session_cookie = None;
            return self.offline_response(ip, 401);
        }

        if let Ok(resp) = r_read {
            if resp.status().is_success() {
                if let Ok(items) = resp.json::<Vec<serde_json::Value>>().await {
                    self.consecutive_failures = 0;
                    let mut info = self.fetch_info(ip).await;
                    info.reachable = true;

                    // Extra metadata (today/7d solar kWh + 9 micro-inverters) only every 120s
                    let need_extra = match &self.extra_cache {
                        Some((ts, t, _, invs)) => ts.elapsed() > Duration::from_secs(120) || invs.is_empty() || t.is_none(),
                        None => true,
                    };
                    if need_extra {
                        let mut prod_today = self.extra_cache.as_ref().and_then(|c| c.1);
                        let mut prod_7d = self.extra_cache.as_ref().and_then(|c| c.2);
                        let mut inverters = self.extra_cache.as_ref().map(|c| c.3.clone()).unwrap_or_default();

                        if let Ok(r) = self.authed_get(format!("https://{ip}/ivp/pdm/energy"), &cookie, token).await {
                            if let Ok(v) = r.json::<serde_json::Value>().await {
                                if let Some(wh) = v.pointer("/production/pcu/wattHoursToday").and_then(|x| x.as_f64()) {
                                    prod_today = Some((wh / 10.0).round() / 100.0);
                                }
                                if let Some(wh) = v.pointer("/production/pcu/wattHoursSevenDays").and_then(|x| x.as_f64()) {
                                    prod_7d = Some((wh / 10.0).round() / 100.0);
                                }
                            }
                        }

                        if let Ok(r) = self.authed_get(format!("https://{ip}/api/v1/production/inverters"), &cookie, token).await {
                            if let Ok(arr) = r.json::<Vec<serde_json::Value>>().await {
                                inverters = arr
                                    .into_iter()
                                    .map(|inv| {
                                        let full = inv.get("serialNumber").and_then(|s| s.as_str()).unwrap_or("").to_string();
                                        let short = if full.len() >= 4 { full[full.len() - 4..].to_string() } else { full.clone() };
                                        Inverter {
                                            sn: short,
                                            full_sn: full,
                                            watts: inv.get("lastReportWatts").and_then(|x| x.as_i64()).unwrap_or(0),
                                            max_watts: inv.get("maxReportWatts").and_then(|x| x.as_i64()).unwrap_or(0),
                                        }
                                    })
                                    .collect();
                            }
                        }
                        self.extra_cache = Some((Instant::now(), prod_today, prod_7d, inverters));
                    }

                    let (prod_eid, cons_eid, cons_is_net) = match &self.meter_map {
                        Some(mm) => (mm.prod_eid, mm.cons_eid, mm.cons_is_net),
                        None => (Some(704643328), Some(704643584), true),
                    };

                    let prod_m = items.iter().find(|x| x.get("eid").and_then(|v| v.as_i64()) == prod_eid)
                        .or_else(|| items.first());
                    let cons_m = items.iter().find(|x| x.get("eid").and_then(|v| v.as_i64()) == cons_eid)
                        .or_else(|| items.get(1));

                    let prod_w = prod_m
                        .and_then(|m| m.get("activePower"))
                        .and_then(|x| x.as_f64())
                        .unwrap_or(0.0)
                        .max(0.0);
                    let prod_life_wh = prod_m
                        .and_then(|m| m.get("actEnergyDlvd"))
                        .and_then(|x| x.as_f64())
                        .unwrap_or(0.0);

                    let cons_raw_w = cons_m.and_then(|m| m.get("activePower")).and_then(|x| x.as_f64());
                    let (cons_w, net_w) = match cons_raw_w {
                        Some(raw) if cons_is_net => (Some((raw + prod_w).max(0.0)), Some(raw)),
                        Some(raw) => (Some(raw.max(0.0)), Some(raw.max(0.0) - prod_w)),
                        None => (None, None),
                    };

                    let cons_life_wh = cons_m.and_then(|m| {
                        let dlvd = m.get("actEnergyDlvd").and_then(|x| x.as_f64())?;
                        let rcvd = m.get("actEnergyRcvd").and_then(|x| x.as_f64()).unwrap_or(0.0);
                        if cons_is_net {
                            Some((dlvd + prod_life_wh - rcvd).max(0.0))
                        } else {
                            Some(dlvd)
                        }
                    });

                    // Prefer primary phase-1 RMS voltage if present, otherwise meter average
                    let voltage_v = cons_m
                        .and_then(|m| {
                            m.pointer("/channels/0/voltage").and_then(|x| x.as_f64())
                                .filter(|v| *v > 100.0)
                                .or_else(|| m.get("voltage").and_then(|x| x.as_f64()))
                        })
                        .map(|v| (v * 10.0).round() / 10.0);
                    let current_a = cons_m
                        .and_then(|m| m.get("current").and_then(|x| x.as_f64()))
                        .map(|v| (v.abs() * 10.0).round() / 10.0);
                    let freq_hz = cons_m
                        .and_then(|m| m.get("freq").and_then(|x| x.as_f64()))
                        .map(|v| (v * 100.0).round() / 100.0);
                    let apparent_va = cons_m
                        .and_then(|m| m.get("apparentPower").and_then(|x| x.as_f64()))
                        .map(|v| (v.abs() * 10.0).round() / 10.0);
                    let power_factor = cons_m
                        .and_then(|m| m.get("pwrFactor").and_then(|x| x.as_f64()))
                        .map(|v| (v.abs().min(1.0) * 100.0).round() / 100.0);

                    let self_pct = cons_w.map(|c| {
                        if c > 0.0 {
                            ((prod_w / c * 100.0).min(100.0) * 10.0).round() / 10.0
                        } else {
                            0.0
                        }
                    });

                    let (prod_today, prod_7d, inverters) = match &self.extra_cache {
                        Some((_, t, d7, inv)) => (*t, *d7, inv.clone()),
                        None => (None, None, Vec::new()),
                    };

                    let data = EnphaseData {
                        info,
                        authenticated: true,
                        stale: false,
                        production_w: Some((prod_w * 10.0).round() / 10.0),
                        consumption_w: cons_w.map(|v| (v * 10.0).round() / 10.0),
                        net_w: net_w.map(|v| (v * 10.0).round() / 10.0),
                        apparent_va,
                        power_factor,
                        voltage_v,
                        current_a,
                        freq_hz,
                        self_consumption_pct: self_pct,
                        prod_today_kwh: prod_today,
                        prod_7d_kwh: prod_7d,
                        prod_lifetime_kwh: Some((prod_life_wh / 100.0).round() / 10.0),
                        cons_lifetime_kwh: cons_life_wh.map(|v| (v / 100.0).round() / 10.0),
                        inverters,
                        error: None,
                    };
                    self.last_good = Some(data.clone());
                    return data;
                }
            }
        }

        self.consecutive_failures = self.consecutive_failures.saturating_add(1);
        self.offline_response(ip, status)
    }

    fn offline_response(&self, ip: &str, status: u16) -> EnphaseData {
        if self.consecutive_failures <= 3 {
            if let Some(mut cached) = self.last_good.clone() {
                cached.stale = true;
                cached.error = Some(format!("Micro-coupure Envoy (HTTP {status})"));
                return cached;
            }
        }
        EnphaseData {
            info: EnvoyInfo {
                ip: ip.to_string(),
                reachable: false,
                serial: "122338074958".into(),
                software: None,
                has_meter: false,
                web_tokens: true,
            },
            authenticated: false,
            stale: true,
            error: Some(format!("Passerelle Enphase ({ip}) hors ligne sur le Wi-Fi — reconnexion auto dès retour.")),
            ..Default::default()
        }
    }
}

fn extract_xml(xml: &str, tag: &str) -> Option<String> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start = xml.find(&open)? + open.len();
    let end = xml[start..].find(&close)? + start;
    Some(xml[start..end].trim().to_string())
}
