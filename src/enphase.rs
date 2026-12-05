use reqwest::Client;
use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};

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

pub struct EnphaseClient {
    http: Client,
    info_cache: Option<(Instant, EnvoyInfo)>,
    extra_cache: Option<(Instant, Option<f64>, Option<f64>, Vec<Inverter>)>,
    last_good: Option<EnphaseData>,
}

impl EnphaseClient {
    pub fn new() -> Self {
        let http = Client::builder()
            .danger_accept_invalid_certs(true)
            .timeout(Duration::from_secs(6))
            .pool_idle_timeout(Duration::from_secs(30))
            .user_agent("MaisonTelemetry/1.0")
            .build()
            .expect("reqwest enphase client");
        Self {
            http,
            info_cache: None,
            extra_cache: None,
            last_good: None,
        }
    }

    async fn fetch_info(&mut self, ip: &str) -> EnvoyInfo {
        if let Some((ts, ref cached)) = self.info_cache {
            if ts.elapsed() < Duration::from_secs(120) && cached.ip == ip {
                return cached.clone();
            }
        }
        let mut info = EnvoyInfo {
            ip: ip.to_string(),
            reachable: false,
            serial: "122338074958".into(),
            software: None,
            has_meter: false,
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
        if let Some((_, ref cached)) = self.info_cache {
            return cached.clone();
        }
        info
    }

    pub async fn poll(&mut self, ip: &str, token: &str) -> EnphaseData {
        let info = self.fetch_info(ip).await;
        let token = token.trim();
        if token.is_empty() {
            self.last_good = None;
            return EnphaseData {
                info,
                error: Some("Token Enphase non configuré.".into()),
                ..Default::default()
            };
        }

        let auth = format!("Bearer {token}");
        let need_extra = match &self.extra_cache {
            Some((ts, _, _, invs)) => ts.elapsed() > Duration::from_secs(20) || invs.is_empty(),
            None => true,
        };

        let f_cons = self.http.get(format!("https://{ip}/ivp/meters/reports/consumption")).header("Authorization", &auth).send();
        let f_prod = self.http.get(format!("https://{ip}/ivp/meters/reports/production")).header("Authorization", &auth).send();

        let (r_cons, r_prod) = tokio::join!(f_cons, f_prod);

        if need_extra {
            let f_pdm = self.http.get(format!("https://{ip}/ivp/pdm/energy")).header("Authorization", &auth).send();
            let f_inv = self.http.get(format!("https://{ip}/api/v1/production/inverters")).header("Authorization", &auth).send();
            let (r_pdm, r_inv) = tokio::join!(f_pdm, f_inv);

            let mut prod_today = self.extra_cache.as_ref().and_then(|c| c.1);
            let mut prod_7d = self.extra_cache.as_ref().and_then(|c| c.2);
            let mut inverters = self.extra_cache.as_ref().map(|c| c.3.clone()).unwrap_or_default();

            if let Ok(resp) = r_pdm {
                if resp.status().is_success() {
                    if let Ok(v) = resp.json::<serde_json::Value>().await {
                        if let Some(pcu) = v.pointer("/production/pcu") {
                            if let Some(wh) = pcu.get("wattHoursToday").and_then(|x| x.as_f64()) {
                                prod_today = Some((wh / 1000.0 * 100.0).round() / 100.0);
                            }
                            if let Some(wh7) = pcu.get("wattHoursSevenDays").and_then(|x| x.as_f64()) {
                                prod_7d = Some((wh7 / 1000.0 * 100.0).round() / 100.0);
                            }
                        }
                    }
                }
            }
            if let Ok(resp) = r_inv {
                if resp.status().is_success() {
                    if let Ok(arr) = resp.json::<Vec<serde_json::Value>>().await {
                        let mut parsed: Vec<Inverter> = arr.into_iter().map(|x| {
                            let full = x.get("serialNumber").and_then(|s| s.as_str()).unwrap_or("").to_string();
                            let sn = if full.len() >= 4 { full[full.len()-4..].to_string() } else { full.clone() };
                            Inverter {
                                sn,
                                full_sn: full,
                                watts: x.get("lastReportWatts").and_then(|n| n.as_i64()).unwrap_or(0),
                                max_watts: x.get("maxReportWatts").and_then(|n| n.as_i64()).unwrap_or(0),
                            }
                        }).collect();
                        parsed.sort_by(|a, b| a.sn.cmp(&b.sn));
                        if !parsed.is_empty() {
                            inverters = parsed;
                        }
                    }
                }
            }
            self.extra_cache = Some((Instant::now(), prod_today, prod_7d, inverters));
        }

        let cons_status = r_cons.as_ref().map(|r| r.status().as_u16()).unwrap_or(0);
        let prod_status = r_prod.as_ref().map(|r| r.status().as_u16()).unwrap_or(0);

        if cons_status == 401 || prod_status == 401 {
            self.last_good = None;
            return EnphaseData {
                info,
                error: Some("Token Enphase expiré ou invalide (HTTP 401).".into()),
                ..Default::default()
            };
        }

        if let (Ok(rc), Ok(rp)) = (r_cons, r_prod) {
            if rc.status().is_success() && rp.status().is_success() {
                if let (Ok(dc), Ok(dp)) = (rc.json::<serde_json::Value>().await, rp.json::<serde_json::Value>().await) {
                    let prod_cum = dp.get("cumulative").cloned().unwrap_or(serde_json::Value::Null);
                    let prod_w = prod_cum.get("currW").and_then(|x| x.as_f64()).unwrap_or(0.0).max(0.0);
                    let prod_life_wh = prod_cum.get("whDlvdCum").and_then(|x| x.as_f64()).unwrap_or(0.0);

                    let mut cons_w: Option<f64> = None;
                    let mut net_w: Option<f64> = None;
                    let mut cons_life_wh: Option<f64> = None;
                    let mut apparent_va: Option<f64> = None;
                    let mut power_factor: Option<f64> = None;
                    let mut voltage_v: Option<f64> = None;
                    let mut current_a: Option<f64> = None;
                    let mut freq_hz: Option<f64> = None;

                    if let Some(items) = dc.as_array() {
                        for item in items {
                            let rtype = item.get("reportType").and_then(|s| s.as_str()).unwrap_or("");
                            let cum = item.get("cumulative");
                            let line0 = item.get("lines").and_then(|l| l.as_array()).and_then(|a| a.first());
                            if rtype == "total-consumption" {
                                if let Some(c) = cum {
                                    cons_w = Some(c.get("currW").and_then(|x| x.as_f64()).unwrap_or(0.0).max(0.0));
                                    cons_life_wh = c.get("whDlvdCum").and_then(|x| x.as_f64());
                                    freq_hz = c.get("freqHz").and_then(|x| x.as_f64()).map(|v| (v * 100.0).round() / 100.0);
                                }
                                let pick = |k: &str| {
                                    line0.and_then(|l| l.get(k)).and_then(|x| x.as_f64())
                                        .or_else(|| cum.and_then(|c| c.get(k)).and_then(|x| x.as_f64()))
                                };
                                apparent_va = pick("apprntPwr").map(|v| (v * 10.0).round() / 10.0);
                                power_factor = pick("pwrFactor").map(|v| (v * 100.0).round() / 100.0);
                                voltage_v = pick("rmsVoltage").map(|v| (v * 10.0).round() / 10.0);
                                current_a = pick("rmsCurrent").map(|v| (v * 100.0).round() / 100.0);
                            } else if rtype == "net-consumption" {
                                if let Some(c) = cum {
                                    net_w = c.get("currW").and_then(|x| x.as_f64());
                                }
                            }
                        }
                    }

                    if net_w.is_none() {
                        net_w = cons_w.map(|c| c - prod_w);
                    }
                    let self_pct = cons_w.and_then(|c| {
                        if c > 0.0 {
                            Some(((prod_w / c * 100.0).min(100.0) * 10.0).round() / 10.0)
                        } else {
                            Some(0.0)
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

        if let Some(mut cached) = self.last_good.clone() {
            cached.stale = true;
            cached.error = Some(format!("Micro-coupure Envoy (conso:{cons_status}, prod:{prod_status})"));
            return cached;
        }

        EnphaseData {
            info,
            error: Some(format!("Erreur Envoy (conso:{cons_status}, prod:{prod_status})")),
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
