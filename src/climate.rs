//! Outdoor temperature history from Open-Meteo (open data: ERA5 reanalysis, then the forecast model
//! for the last days) and the degree-day model that splits heating and cooling out of daily use.

use crate::db::Db;
use crate::energy::r2;
use chrono::{Duration, NaiveDate};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::time::Duration as StdDuration;

const HEAT_BASE_C: f64 = 18.0;
const COOL_BASE_C: f64 = 22.0;

pub fn hdd(t: f64) -> f64 {
    (HEAT_BASE_C - t).max(0.0)
}

pub fn cdd(t: f64) -> f64 {
    (t - COOL_BASE_C).max(0.0)
}

/// Storage key: city-level precision is enough for a daily mean.
pub fn location(lat: f64, lon: f64) -> String {
    format!("{lat:.2},{lon:.2}")
}

#[derive(Deserialize)]
struct Daily {
    time: Vec<String>,
    temperature_2m_mean: Vec<Option<f64>>,
}

#[derive(Deserialize)]
struct DailyResponse {
    daily: Daily,
}

async fn fetch(http: &reqwest::Client, url: &str) -> Vec<(String, f64)> {
    let Ok(resp) = http.get(url).timeout(StdDuration::from_secs(20)).send().await else { return Vec::new() };
    let Ok(body) = resp.json::<DailyResponse>().await else { return Vec::new() };
    body.daily.time.into_iter().zip(body.daily.temperature_2m_mean).filter_map(|(d, t)| Some((d, t?))).collect()
}

/// Fills the archive from `since` when days are missing, then refreshes the last ten days.
pub async fn refresh(db: &Db, http: &reqwest::Client, lat: f64, lon: f64, since: NaiveDate, today: NaiveDate) {
    let loc = location(lat, lon);
    let archive_end = today - Duration::days(6);
    let wanted = (archive_end - since).num_days().max(0) as usize;
    if wanted > 0 && db.weather_count(&loc, since, archive_end) < wanted * 95 / 100 {
        let url = format!(
            "https://archive-api.open-meteo.com/v1/archive?latitude={lat:.4}&longitude={lon:.4}&start_date={since}&end_date={archive_end}&daily=temperature_2m_mean&timezone=Europe%2FParis"
        );
        db.weather_upsert(&loc, &fetch(http, &url).await);
    }
    let url = format!(
        "https://api.open-meteo.com/v1/forecast?latitude={lat:.4}&longitude={lon:.4}&daily=temperature_2m_mean&past_days=10&forecast_days=1&timezone=Europe%2FParis"
    );
    db.weather_upsert(&loc, &fetch(http, &url).await);
}

pub fn temps(db: &Db, lat: f64, lon: f64, from: NaiveDate, to: NaiveDate) -> HashMap<NaiveDate, f64> {
    db.weather_range(&location(lat, lon), from, to)
        .into_iter()
        .filter_map(|(d, t)| Some((NaiveDate::parse_from_str(&d, "%Y-%m-%d").ok()?, t)))
        .collect()
}

/// Mean temperature over `days`, when at least half of them are known.
pub fn mean_temp(temps: &HashMap<NaiveDate, f64>, days: impl Iterator<Item = NaiveDate>) -> Option<f64> {
    let (mut s, mut n, mut total) = (0.0, 0usize, 0usize);
    for d in days {
        total += 1;
        if let Some(t) = temps.get(&d) {
            s += t;
            n += 1;
        }
    }
    (n > 0 && n * 2 >= total).then(|| r2(s / n as f64))
}

/// Daily kWh ≈ base + heat × HDD + cool × CDD, fitted on ordinary days (least squares).
#[derive(Debug, Clone, Copy, Serialize)]
pub struct DegreeModel {
    pub base_kwh: f64,
    pub heat: f64,
    pub cool: f64,
    pub days: usize,
}

impl DegreeModel {
    pub fn split(&self, t: f64) -> (f64, f64) {
        (self.heat * hdd(t), self.cool * cdd(t))
    }
}

/// `days` are (kWh, mean °C). Needs two months of data; a slope too small to matter counts as none.
pub fn fit(days: &[(f64, f64)]) -> Option<DegreeModel> {
    if days.len() < 60 {
        return None;
    }
    let with_cool = days.iter().filter(|(_, t)| cdd(*t) > 0.0).count() >= 15;
    let xs: Vec<[f64; 3]> = days.iter().map(|(_, t)| [1.0, hdd(*t), if with_cool { cdd(*t) } else { 0.0 }]).collect();
    let n = if with_cool { 3 } else { 2 };
    let mut a = [[0.0f64; 4]; 3];
    for (x, (y, _)) in xs.iter().zip(days) {
        for i in 0..n {
            for j in 0..n {
                a[i][j] += x[i] * x[j];
            }
            a[i][3] += x[i] * y;
        }
    }
    let beta = solve(a, n)?;
    let keep = |v: f64| if v >= 0.05 { r2(v) } else { 0.0 };
    Some(DegreeModel { base_kwh: r2(beta[0]), heat: keep(beta[1]), cool: if with_cool { keep(beta[2]) } else { 0.0 }, days: days.len() })
}

/// Gauss–Jordan elimination on an n × n augmented system (n ≤ 3).
fn solve(mut a: [[f64; 4]; 3], n: usize) -> Option<[f64; 3]> {
    for c in 0..n {
        let p = (c..n).max_by(|&i, &j| a[i][c].abs().partial_cmp(&a[j][c].abs()).unwrap_or(std::cmp::Ordering::Equal))?;
        if a[p][c].abs() < 1e-9 {
            return None;
        }
        a.swap(c, p);
        let pivot = a[c];
        for (r, row) in a.iter_mut().enumerate().take(n) {
            if r != c {
                let k = row[c] / pivot[c];
                row.iter_mut().zip(pivot.iter()).skip(c).for_each(|(x, pv)| *x -= k * pv);
            }
        }
    }
    let mut out = [0.0; 3];
    for (i, o) in out.iter_mut().enumerate().take(n) {
        *o = a[i][3] / a[i][i];
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fit_recovers_heating_and_cooling_slopes() {
        let mut days = Vec::new();
        for i in 0..200 {
            let t = -2.0 + (i as f64) * 0.15;
            days.push((8.0 + 0.6 * hdd(t) + 1.5 * cdd(t), t));
        }
        let m = fit(&days).expect("model");
        assert!((m.base_kwh - 8.0).abs() < 1e-6);
        assert!((m.heat - 0.6).abs() < 1e-6);
        assert!((m.cool - 1.5).abs() < 1e-6);
        assert_eq!(m.split(10.0), (0.6 * 8.0, 0.0));
    }

    #[test]
    fn flat_use_has_no_weather_part() {
        let days: Vec<(f64, f64)> = (0..90).map(|i| (12.0, (i % 30) as f64)).collect();
        let m = fit(&days).expect("model");
        assert_eq!(m.heat, 0.0);
        assert_eq!(m.cool, 0.0);
        assert!(fit(&days[..30]).is_none());
    }

    #[test]
    fn mean_temp_needs_half_the_days() {
        let d0 = NaiveDate::from_ymd_opt(2026, 12, 1).unwrap();
        let mut t = HashMap::new();
        t.insert(d0, 4.0);
        t.insert(d0 + Duration::days(1), 6.0);
        assert_eq!(mean_temp(&t, (0..4).map(|i| d0 + Duration::days(i))), Some(5.0));
        assert_eq!(mean_temp(&t, (0..5).map(|i| d0 + Duration::days(i))), None);
    }
}
