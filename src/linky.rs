use crate::db::{Db, ImportedHourlyBucket};
use chrono::{Datelike, Duration, NaiveDateTime, TimeZone, Timelike, Utc};
use chrono_tz::Europe::Paris;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use tracing::{info, warn};

const MED_BASE: &str = "https://www.myelectricaldata.fr";

#[derive(Debug, Clone, Deserialize)]
pub struct LinkyImportReq {
    pub prm: String,
    pub token: String,
    pub days: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LinkyImportSummary {
    pub prm_masked: String,
    pub imported_at: i64,
    pub days_requested: i64,
    pub hours_inserted: usize,
    pub hours_total_in_db: i64,
    pub points_cons: usize,
    pub points_prod: usize,
    pub date_from: String,
    pub date_to: String,
    pub note: String,
}

#[derive(Debug, Deserialize)]
struct MedResponse {
    meter_reading: Option<MeterReading>,
    detail: Option<String>,
    error: Option<String>,
    description: Option<String>,
}

#[derive(Debug, Deserialize)]
struct MeterReading {
    #[serde(default)]
    interval_reading: Vec<IntervalPoint>,
}

#[derive(Debug, Deserialize)]
struct IntervalPoint {
    value: serde_json::Value,
    date: String,
    #[serde(default)]
    interval_length: Option<String>,
}

fn parse_watts(v: &serde_json::Value) -> Option<f64> {
    if let Some(n) = v.as_f64() {
        Some(n)
    } else if let Some(s) = v.as_str() {
        s.trim().parse::<f64>().ok()
    } else {
        None
    }
}

fn interval_half_mins(len: Option<&str>) -> i64 {
    match len.unwrap_or("PT30M") {
        "PT15M" => 7,
        "PT10M" => 5,
        "PT60M" | "PT1H" => 30,
        _ => 15,
    }
}

fn parse_paris_bucket(date_str: &str, interval_len: Option<&str>) -> Option<(i64, String, i64, i64)> {
    // Handles "YYYY-MM-DD HH:MM:SS" or ISO "YYYY-MM-DDTHH:MM:SS..."
    let clean = date_str.trim().replace('T', " ");
    let prefix = if clean.len() >= 19 { &clean[..19] } else { return None };
    let naive = NaiveDateTime::parse_from_str(prefix, "%Y-%m-%d %H:%M:%S").ok()?;
    // Enedis timestamps represent the end of the interval; shift back half an interval into the owning hour
    let shifted = naive - Duration::minutes(interval_half_mins(interval_len));
    let dt_paris = Paris.from_local_datetime(&shifted).earliest()?;
    let ts_utc = dt_paris.with_timezone(&Utc).timestamp();
    let bucket_ts = (ts_utc / 3600) * 3600;
    let date_paris = dt_paris.format("%Y-%m-%d").to_string();
    let dow = dt_paris.weekday().num_days_from_sunday() as i64;
    let hour_paris = dt_paris.hour() as i64;
    Some((bucket_ts, date_paris, dow, hour_paris))
}

fn mask_prm(prm: &str) -> String {
    let clean: String = prm.chars().filter(|c| c.is_ascii_digit()).collect();
    if clean.len() >= 8 {
        format!("{}••••••{}", &clean[..4], &clean[clean.len() - 4..])
    } else {
        clean
    }
}

pub async fn import_myelectricaldata(db: &Db, req: LinkyImportReq) -> Result<LinkyImportSummary, String> {
    let prm: String = req.prm.chars().filter(|c| c.is_ascii_digit()).collect();
    if prm.len() != 14 {
        return Err("Le PRM / PDL Linky doit contenir exactement 14 chiffres.".into());
    }
    let token = req.token.trim().to_string();
    if token.len() < 8 {
        return Err("Token MyElectricalData invalide ou manquant.".into());
    }
    let days = req.days.unwrap_or(30).clamp(1, 365);

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .user_agent("maison-telemetry/1.0")
        .build()
        .map_err(|e| format!("Erreur client HTTP: {e}"))?;

    let today_paris = Utc::now().with_timezone(&Paris).date_naive();
    let start_all = today_paris - Duration::days(days);

    // Aggregate per hourly bucket: (date_paris, dow, hour_paris, cons_sum, cons_max, cons_n, prod_sum, prod_n)
    struct Agg {
        date_paris: String,
        dow: i64,
        hour_paris: i64,
        cons_sum: f64,
        cons_max: f64,
        cons_n: i64,
        prod_sum: f64,
        prod_n: i64,
    }
    let mut map: BTreeMap<i64, Agg> = BTreeMap::new();
    let mut points_cons = 0usize;
    let mut points_prod = 0usize;
    let mut chunks_ok = 0usize;
    let mut last_err: Option<String> = None;

    // Enedis load_curve API accepts max 7 days per call
    let mut cur_start = start_all;
    while cur_start < today_paris {
        let cur_end = (cur_start + Duration::days(7)).min(today_paris);
        let s_str = cur_start.format("%Y-%m-%d").to_string();
        let e_str = cur_end.format("%Y-%m-%d").to_string();

        let url_cons = format!("{MED_BASE}/consumption_load_curve/{prm}/start/{s_str}/end/{e_str}/");
        match client.get(&url_cons).header("Authorization", &token).send().await {
            Ok(resp) => {
                let status = resp.status();
                let body = resp.text().await.unwrap_or_default();
                if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
                    return Err(format!(
                        "Refus MyElectricalData (HTTP {status}). Vérifiez le token et le consentement Enedis sur myelectricaldata.fr."
                    ));
                }
                if status.is_success() {
                    if let Ok(parsed) = serde_json::from_str::<MedResponse>(&body) {
                        if let Some(mr) = parsed.meter_reading {
                            chunks_ok += 1;
                            for pt in mr.interval_reading {
                                if let (Some(w), Some((bts, dp, dow, hp))) = (
                                    parse_watts(&pt.value),
                                    parse_paris_bucket(&pt.date, pt.interval_length.as_deref()),
                                ) {
                                    points_cons += 1;
                                    let entry = map.entry(bts).or_insert(Agg {
                                        date_paris: dp,
                                        dow,
                                        hour_paris: hp,
                                        cons_sum: 0.0,
                                        cons_max: 0.0,
                                        cons_n: 0,
                                        prod_sum: 0.0,
                                        prod_n: 0,
                                    });
                                    entry.cons_sum += w;
                                    if w > entry.cons_max {
                                        entry.cons_max = w;
                                    }
                                    entry.cons_n += 1;
                                }
                            }
                        } else if let Some(msg) = parsed.detail.or(parsed.description).or(parsed.error) {
                            last_err = Some(msg);
                        }
                    }
                } else {
                    last_err = Some(format!("HTTP {status} sur {s_str}..{e_str}"));
                    warn!("MyElectricalData cons chunk {s_str}..{e_str}: HTTP {status}");
                }
            }
            Err(e) => {
                last_err = Some(format!("Erreur réseau: {e}"));
                warn!("MyElectricalData cons chunk error: {e}");
            }
        }

        // Optional solar production load curve (best-effort)
        let url_prod = format!("{MED_BASE}/production_load_curve/{prm}/start/{s_str}/end/{e_str}/");
        if let Ok(resp) = client.get(&url_prod).header("Authorization", &token).send().await {
            if resp.status().is_success() {
                if let Ok(parsed) = resp.json::<MedResponse>().await {
                    if let Some(mr) = parsed.meter_reading {
                        for pt in mr.interval_reading {
                            if let (Some(w), Some((bts, dp, dow, hp))) = (
                                parse_watts(&pt.value),
                                parse_paris_bucket(&pt.date, pt.interval_length.as_deref()),
                            ) {
                                points_prod += 1;
                                let entry = map.entry(bts).or_insert(Agg {
                                    date_paris: dp,
                                    dow,
                                    hour_paris: hp,
                                    cons_sum: 0.0,
                                    cons_max: 0.0,
                                    cons_n: 0,
                                    prod_sum: 0.0,
                                    prod_n: 0,
                                });
                                entry.prod_sum += w;
                                entry.prod_n += 1;
                            }
                        }
                    }
                }
            }
        }

        cur_start = cur_end;
        // Polite delay to avoid MyElectricalData rate limit
        tokio::time::sleep(std::time::Duration::from_millis(180)).await;
    }

    if points_cons == 0 {
        let extra = last_err.unwrap_or_else(|| "Aucune courbe de charge renvoyée par Enedis.".into());
        return Err(format!(
            "Import Linky vide (0 point). Vérifiez que la courbe de charge (pas 30 min) est activée dans votre espace Enedis. Détail : {extra}"
        ));
    }

    let mut buckets = Vec::with_capacity(map.len());
    for (bucket_ts, a) in map {
        let n = a.cons_n.max(1);
        let prod_avg = if a.prod_n > 0 { a.prod_sum / a.prod_n as f64 } else { 0.0 };
        let prod_sum_scaled = prod_avg * n as f64;
        let net_sum = a.cons_sum - prod_sum_scaled;
        buckets.push(ImportedHourlyBucket {
            bucket_ts,
            date_paris: a.date_paris,
            dow: a.dow,
            hour_paris: a.hour_paris,
            cons_sum: a.cons_sum,
            cons_max: a.cons_max,
            prod_sum: prod_sum_scaled,
            net_sum,
            n,
        });
    }

    let hours_inserted = db
        .import_hourly_rollups(&buckets)
        .map_err(|e| format!("Erreur SQLite lors de l'import: {e}"))?;
    let hours_total_in_db = db.count_rollup_hours();

    let summary = LinkyImportSummary {
        prm_masked: mask_prm(&prm),
        imported_at: Utc::now().timestamp(),
        days_requested: days,
        hours_inserted,
        hours_total_in_db,
        points_cons,
        points_prod,
        date_from: start_all.format("%Y-%m-%d").to_string(),
        date_to: today_paris.format("%Y-%m-%d").to_string(),
        note: format!(
            "{hours_inserted} nouvelles heures importées ({chunks_ok} semaines Enedis). Baseline habitudes & heatmap immédiatement actives."
        ),
    };

    if let Ok(raw) = serde_json::to_string(&summary) {
        let _ = db.set_kv("linky_last_import", &raw);
    }

    info!(
        "MyElectricalData import done: {} inserted ({} cons pts, {} prod pts, {} total hours in DB)",
        hours_inserted, points_cons, points_prod, hours_total_in_db
    );
    Ok(summary)
}
