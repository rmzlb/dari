use crate::db::{Db, ImportedHourlyBucket};
use chrono::{Datelike, NaiveDateTime, TimeZone, Timelike, Utc};
use chrono_tz::Europe::Paris;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use tracing::info;

#[derive(Debug, Clone, Deserialize)]
pub struct EnphaseCsvReq {
    pub filename: Option<String>,
    pub csv: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EnphaseCsvSummary {
    pub filename: String,
    pub imported_at: i64,
    pub rows_parsed: usize,
    pub hours_inserted: usize,
    pub hours_total_in_db: i64,
    pub total_cons_kwh: f64,
    pub total_prod_kwh: f64,
    pub date_from: String,
    pub date_to: String,
    pub interval_minutes: i64,
}

fn split_csv_line(line: &str, sep: char) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    let mut chars = line.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '"' {
            if in_quotes && chars.peek() == Some(&'"') {
                chars.next();
                cur.push('"');
            } else {
                in_quotes = !in_quotes;
            }
        } else if ch == sep && !in_quotes {
            out.push(cur.trim().to_string());
            cur.clear();
        } else {
            cur.push(ch);
        }
    }
    out.push(cur.trim().to_string());
    out
}

fn parse_num(raw: &str) -> Option<f64> {
    let clean = raw
        .trim()
        .replace('\u{a0}', "")
        .replace(' ', "")
        .replace(',', ".");
    if clean.is_empty() || clean == "-" || clean.eq_ignore_ascii_case("n/a") {
        return None;
    }
    clean.parse::<f64>().ok()
}

fn strip_tz_suffix(s: &str) -> String {
    let t = s.trim().replace('T', " ");
    // Strip trailing timezone like " +0100", " +02:00", " CET", " CEST", " Z"
    let parts: Vec<&str> = t.split_whitespace().collect();
    if parts.len() >= 2 {
        format!("{} {}", parts[0], parts[1])
    } else {
        t
    }
}

fn parse_timestamp_paris(raw: &str, prefer_mdy: bool) -> Option<i64> {
    let clean = strip_tz_suffix(raw);
    let fmts: &[&str] = if prefer_mdy {
        &[
            "%Y-%m-%d %H:%M:%S",
            "%Y-%m-%d %H:%M",
            "%m/%d/%Y %H:%M:%S",
            "%m/%d/%Y %H:%M",
            "%d/%m/%Y %H:%M:%S",
            "%d/%m/%Y %H:%M",
            "%Y/%m/%d %H:%M:%S",
            "%Y/%m/%d %H:%M",
        ]
    } else {
        &[
            "%Y-%m-%d %H:%M:%S",
            "%Y-%m-%d %H:%M",
            "%d/%m/%Y %H:%M:%S",
            "%d/%m/%Y %H:%M",
            "%m/%d/%Y %H:%M:%S",
            "%m/%d/%Y %H:%M",
            "%Y/%m/%d %H:%M:%S",
            "%Y/%m/%d %H:%M",
        ]
    };

    for f in fmts {
        if let Ok(naive) = NaiveDateTime::parse_from_str(&clean, f) {
            if let Some(dt_paris) = Paris.from_local_datetime(&naive).earliest() {
                return Some(dt_paris.with_timezone(&Utc).timestamp());
            }
        }
    }
    None
}

fn detect_mdy(lines: &[&str], sep: char, date_col: usize) -> bool {
    let mut first_gt_12 = false;
    let mut second_gt_12 = false;
    for l in lines.iter().take(400) {
        let cols = split_csv_line(l, sep);
        let Some(raw) = cols.get(date_col) else { continue };
        let first_tok = raw.trim().split_whitespace().next().unwrap_or("");
        let parts: Vec<&str> = first_tok.split('/').collect();
        if parts.len() == 3 {
            if let (Ok(a), Ok(b)) = (parts[0].parse::<u32>(), parts[1].parse::<u32>()) {
                if a > 12 && a <= 31 { first_gt_12 = true; }
                if b > 12 && b <= 31 { second_gt_12 = true; }
            }
        }
    }
    // Enphase Enlighten US exports use MM/DD/YYYY; French exports use YYYY-MM-DD or DD/MM/YYYY
    second_gt_12 && !first_gt_12
}

pub fn import_enphase_csv(db: &Db, req: EnphaseCsvReq) -> Result<EnphaseCsvSummary, String> {
    let raw_csv = req.csv.trim_start_matches('\u{feff}');
    let lines: Vec<&str> = raw_csv
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();

    if lines.len() < 2 {
        return Err("Fichier CSV vide ou incomplet.".into());
    }

    // Find the header line (Enphase CSVs sometimes have 1-2 metadata lines before the header)
    let mut header_idx = None;
    let mut sep = ',';
    for (i, line) in lines.iter().take(10).enumerate() {
        let low = line.to_lowercase();
        if (low.contains("date") || low.contains("heure") || low.contains("time"))
            && (low.contains("prod") || low.contains("cons") || low.contains("import") || low.contains("energy") || low.contains("énergie") || low.contains("energie"))
        {
            header_idx = Some(i);
            let semis = line.matches(';').count();
            let commas = line.matches(',').count();
            sep = if semis > commas { ';' } else { ',' };
            break;
        }
    }

    let h_idx = header_idx.ok_or_else(|| {
        "En-tête CSV Enphase non reconnue. Exportez le rapport 'Énergie produite et consommée (intervalles 15 min)' depuis enlighten.enphaseenergy.com.".to_string()
    })?;

    let headers = split_csv_line(lines[h_idx], sep);
    let headers_low: Vec<String> = headers.iter().map(|h| h.to_lowercase()).collect();

    let date_col = headers_low
        .iter()
        .position(|h| h.contains("date") || h.contains("heure") || h.contains("time"))
        .unwrap_or(0);

    let prod_col = headers_low
        .iter()
        .position(|h| h.contains("prod"));
    let cons_col = headers_low
        .iter()
        .position(|h| h.contains("cons"));
    let imp_col = headers_low
        .iter()
        .position(|h| h.contains("import"));
    let exp_col = headers_low
        .iter()
        .position(|h| h.contains("export"));

    if prod_col.is_none() && cons_col.is_none() && imp_col.is_none() {
        return Err("Colonnes Production / Consommation introuvables dans le CSV.".into());
    }

    let col_is_kwh = |idx: Option<usize>| -> bool {
        idx.and_then(|i| headers_low.get(i))
            .map(|h| h.contains("kwh"))
            .unwrap_or(false)
    };
    let prod_mult = if col_is_kwh(prod_col) { 1000.0 } else { 1.0 };
    let cons_mult = if col_is_kwh(cons_col) { 1000.0 } else { 1.0 };
    let imp_mult = if col_is_kwh(imp_col) { 1000.0 } else { 1.0 };
    let exp_mult = if col_is_kwh(exp_col) { 1000.0 } else { 1.0 };

    let data_lines = &lines[h_idx + 1..];
    let prefer_mdy = detect_mdy(data_lines, sep, date_col);

    // First pass: parse all valid rows (ts_utc, cons_wh, prod_wh)
    let mut parsed_rows: Vec<(i64, f64, f64)> = Vec::new();
    for line in data_lines {
        let low = line.to_lowercase();
        if low.starts_with("total") {
            continue;
        }
        let cols = split_csv_line(line, sep);
        let Some(date_raw) = cols.get(date_col) else { continue };
        let Some(ts) = parse_timestamp_paris(date_raw, prefer_mdy) else { continue };

        let prod_wh = prod_col
            .and_then(|i| cols.get(i))
            .and_then(|v| parse_num(v))
            .map(|v| (v * prod_mult).max(0.0))
            .unwrap_or(0.0);

        let cons_wh = if let Some(c_val) = cons_col.and_then(|i| cols.get(i)).and_then(|v| parse_num(v)) {
            (c_val * cons_mult).max(0.0)
        } else if let Some(imp_val) = imp_col.and_then(|i| cols.get(i)).and_then(|v| parse_num(v)) {
            let exp_val = exp_col
                .and_then(|i| cols.get(i))
                .and_then(|v| parse_num(v))
                .map(|v| v * exp_mult)
                .unwrap_or(0.0);
            ((imp_val * imp_mult) + prod_wh - exp_val).max(0.0)
        } else {
            0.0
        };

        parsed_rows.push((ts, cons_wh, prod_wh));
    }

    if parsed_rows.is_empty() {
        return Err("Aucune ligne datée valide trouvée dans le CSV Enphase.".into());
    }

    parsed_rows.sort_by_key(|r| r.0);

    // Detect median interval between consecutive timestamps (15 min = 900s, 30 min = 1800s, 60 min = 3600s)
    let mut diffs: Vec<i64> = parsed_rows
        .windows(2)
        .map(|w| w[1].0 - w[0].0)
        .filter(|&d| d >= 60 && d <= 7200)
        .collect();
    diffs.sort();
    let interval_secs = if diffs.is_empty() {
        900
    } else {
        diffs[diffs.len() / 2]
    };
    let interval_minutes = (interval_secs / 60).max(1);
    // Wh during an interval of `interval_secs` -> average Power in Watts = Wh * (3600 / interval_secs)
    let wh_to_w = 3600.0 / (interval_secs as f64);

    struct Agg {
        date_paris: String,
        dow: i64,
        hour_paris: i64,
        cons_sum_w: f64,
        cons_max_w: f64,
        prod_sum_w: f64,
        n: i64,
    }
    let mut hourly: BTreeMap<i64, Agg> = BTreeMap::new();
    let mut total_cons_wh = 0.0f64;
    let mut total_prod_wh = 0.0f64;

    for &(ts, cons_wh, prod_wh) in &parsed_rows {
        total_cons_wh += cons_wh;
        total_prod_wh += prod_wh;

        let cons_w = cons_wh * wh_to_w;
        let prod_w = prod_wh * wh_to_w;
        let bucket_ts = (ts / 3600) * 3600;
        let dt_paris = Utc
            .timestamp_opt(bucket_ts, 0)
            .single()
            .unwrap_or_else(Utc::now)
            .with_timezone(&Paris);

        let entry = hourly.entry(bucket_ts).or_insert(Agg {
            date_paris: dt_paris.format("%Y-%m-%d").to_string(),
            dow: dt_paris.weekday().num_days_from_sunday() as i64,
            hour_paris: dt_paris.hour() as i64,
            cons_sum_w: 0.0,
            cons_max_w: 0.0,
            prod_sum_w: 0.0,
            n: 0,
        });
        entry.cons_sum_w += cons_w;
        if cons_w > entry.cons_max_w {
            entry.cons_max_w = cons_w;
        }
        entry.prod_sum_w += prod_w;
        entry.n += 1;
    }

    let mut buckets = Vec::with_capacity(hourly.len());
    for (bucket_ts, a) in &hourly {
        buckets.push(ImportedHourlyBucket {
            bucket_ts: *bucket_ts,
            date_paris: a.date_paris.clone(),
            dow: a.dow,
            hour_paris: a.hour_paris,
            cons_sum: a.cons_sum_w,
            cons_max: a.cons_max_w,
            prod_sum: a.prod_sum_w,
            net_sum: a.cons_sum_w - a.prod_sum_w,
            n: a.n.max(1),
        });
    }

    let hours_inserted = db
        .import_hourly_rollups(&buckets)
        .map_err(|e| format!("Erreur SQLite: {e}"))?;
    let hours_total_in_db = db.count_rollup_hours();

    let first_date = hourly.values().next().map(|a| a.date_paris.clone()).unwrap_or_default();
    let last_date = hourly.values().last().map(|a| a.date_paris.clone()).unwrap_or_default();

    let summary = EnphaseCsvSummary {
        filename: req.filename.unwrap_or_else(|| "enphase.csv".into()),
        imported_at: Utc::now().timestamp(),
        rows_parsed: parsed_rows.len(),
        hours_inserted,
        hours_total_in_db,
        total_cons_kwh: (total_cons_wh / 100.0).round() / 10.0,
        total_prod_kwh: (total_prod_wh / 100.0).round() / 10.0,
        date_from: first_date,
        date_to: last_date,
        interval_minutes,
    };

    if let Ok(raw) = serde_json::to_string(&summary) {
        let _ = db.set_kv("enphase_csv_last_import", &raw);
    }

    info!(
        "Enphase CSV imported ({}): {} rows -> {} new hours ({}..{}, {:.1} kWh cons, {:.1} kWh prod)",
        summary.filename,
        summary.rows_parsed,
        summary.hours_inserted,
        summary.date_from,
        summary.date_to,
        summary.total_cons_kwh,
        summary.total_prod_kwh
    );

    Ok(summary)
}
