//! Habits: what the home usually draws for a given weekday and hour, and where it departs from it.
//! Normal(day, hour) = median of the same weekday and hour within four weeks of the same date last
//! year; without a year of history, the median of the eight previous same weekdays.

use crate::config::AppSettings;
use crate::db::EnergyRow;
use crate::energy::{fmt_day, median, midnight_ts, paris, r2, slot_from_row, Totals, MONTHS_SHORT};
use chrono::{Datelike, Duration, NaiveDate, Timelike};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap};

/// An hour is unusual from +0.4 kW and +50 % above its normal.
const HOT_MIN_KW: f64 = 0.4;
const HOT_RATIO: f64 = 0.5;
/// Unusual hours closer than this belong to the same episode (a night off between two work days).
const EPISODE_GAP_S: i64 = 14 * 3600;

/// Mean power (kW) per local date and hour.
pub struct Hourly {
    kw: HashMap<(NaiveDate, u8), f64>,
}

impl Hourly {
    pub fn new(rows: &[EnergyRow]) -> Self {
        let mut kw = HashMap::with_capacity(rows.len());
        for r in rows {
            if let Ok(d) = NaiveDate::parse_from_str(&r.date, "%Y-%m-%d") {
                kw.insert((d, r.hour), r.cons_w.max(0.0) / 1000.0);
            }
        }
        Self { kw }
    }

    pub fn kw(&self, d: NaiveDate, h: u8) -> Option<f64> {
        self.kw.get(&(d, h)).copied()
    }

    pub fn normal(&self, d: NaiveDate, h: u8) -> Option<f64> {
        let ly = d - Duration::days(364);
        let year: Vec<f64> = (-4..=4).filter_map(|k| self.kw(ly + Duration::days(7 * k), h)).collect();
        if year.len() >= 4 {
            return median(year);
        }
        let recent: Vec<f64> = (1..=8).filter_map(|k| self.kw(d - Duration::days(7 * k), h)).collect();
        if recent.len() >= 3 {
            median(recent)
        } else {
            None
        }
    }

    /// Usual night draw over a range of days: the always-on part of the home.
    pub fn night_normal(&self, from: NaiveDate, to: NaiveDate) -> Option<f64> {
        let mut v = Vec::new();
        let mut d = from;
        while d <= to {
            v.extend([2u8, 3, 4].iter().filter_map(|h| self.normal(d, *h)));
            d += Duration::days(1);
        }
        median(v)
    }
}

/* ── Heat map: hours × days (or × months) ───────────────────────── */

#[derive(Debug, Clone, Serialize)]
pub struct HeatCol {
    pub key: String,
    pub ts: i64,
    pub label: String,
    pub kw: Vec<Option<f64>>,
    pub normal: Vec<Option<f64>>,
    pub kwh: f64,
    pub normal_kwh: Option<f64>,
    pub cost_eur: f64,
    /// Grid cost of what was drawn above normal.
    pub extra_eur: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct Heatmap {
    pub unit: &'static str,
    pub cols: Vec<HeatCol>,
    /// 98th percentile of hourly power: top of the absolute colour ramp.
    pub scale_kw: f64,
    /// 95th percentile of the distance to normal: top of the deviation ramp.
    pub dev_kw: f64,
}

#[derive(Default)]
struct DayAcc {
    kw: [Option<f64>; 24],
    normal: [Option<f64>; 24],
    kwh: f64,
    normal_kwh: f64,
    has_normal: bool,
    cost: f64,
    extra: f64,
}

fn day_accumulators(rows: &[EnergyRow], hourly: &Hourly, from: NaiveDate, to: NaiveDate, now: i64, set: &AppSettings) -> BTreeMap<NaiveDate, DayAcc> {
    let mut out: BTreeMap<NaiveDate, DayAcc> = BTreeMap::new();
    for r in rows {
        let Some(s) = slot_from_row(r, now) else { continue };
        if s.date < from || s.date > to {
            continue;
        }
        let a = out.entry(s.date).or_default();
        let h = (s.hour as usize).min(23);
        let (_, imp, _) = s.split();
        let price = set.current_price_for_hour(s.hour).0;
        a.kw[h] = Some(r2(r.cons_w.max(0.0) / 1000.0));
        a.kwh += s.cons;
        a.cost += imp * price;
        if let Some(n) = hourly.normal(s.date, s.hour) {
            let share = if s.cons > 1e-9 { imp / s.cons } else { 0.0 };
            a.normal[h] = Some(r2(n));
            a.normal_kwh += n * s.span_h;
            a.has_normal = true;
            a.extra += (s.cons - n * s.span_h).max(0.0) * price * share;
        }
    }
    out
}

fn percentile(mut v: Vec<f64>, p: f64) -> Option<f64> {
    if v.is_empty() {
        return None;
    }
    v.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    Some(v[((v.len() - 1) as f64 * p).round() as usize])
}

fn mean_of(vals: impl Iterator<Item = Option<f64>>) -> Option<f64> {
    let (s, n) = vals.flatten().fold((0.0, 0u32), |(s, n), v| (s + v, n + 1));
    (n > 0).then(|| r2(s / n as f64))
}

fn col(key: String, ts: i64, label: String, kw: Vec<Option<f64>>, normal: Vec<Option<f64>>, days: &[&DayAcc]) -> HeatCol {
    let has_normal = days.iter().any(|a| a.has_normal);
    HeatCol {
        key,
        ts,
        label,
        kw,
        normal,
        kwh: r2(days.iter().map(|a| a.kwh).sum()),
        normal_kwh: has_normal.then(|| r2(days.iter().map(|a| a.normal_kwh).sum())),
        cost_eur: r2(days.iter().map(|a| a.cost).sum()),
        extra_eur: r2(days.iter().map(|a| a.extra).sum()),
    }
}

/// One column per day of [from, to], or per month when `monthly` (the mean profile of each month).
pub fn heatmap(rows: &[EnergyRow], hourly: &Hourly, from: NaiveDate, to: NaiveDate, monthly: bool, now: i64, set: &AppSettings) -> Heatmap {
    let acc = day_accumulators(rows, hourly, from, to, now, set);
    let this_year = paris(now).year();
    let empty = DayAcc::default();
    let mut cols = Vec::new();
    if monthly {
        let mut months: BTreeMap<NaiveDate, Vec<&DayAcc>> = BTreeMap::new();
        for (d, a) in &acc {
            months.entry(d.with_day(1).expect("first day")).or_default().push(a);
        }
        for (m, days) in months {
            let kw = (0..24).map(|h| mean_of(days.iter().map(|a| a.kw[h]))).collect();
            let normal = (0..24).map(|h| mean_of(days.iter().map(|a| a.normal[h]))).collect();
            let label = format!("{} {}", MONTHS_SHORT[m.month0() as usize], m.year());
            cols.push(col(m.format("%Y-%m").to_string(), midnight_ts(m), label, kw, normal, &days));
        }
    } else {
        let mut d = from;
        while d <= to {
            let a = acc.get(&d).unwrap_or(&empty);
            cols.push(col(d.to_string(), midnight_ts(d), fmt_day(d, d.year() != this_year), a.kw.to_vec(), a.normal.to_vec(), &[a]));
            d += Duration::days(1);
        }
    }
    let values: Vec<f64> = cols.iter().flat_map(|c| c.kw.iter().flatten().copied()).collect();
    let devs: Vec<f64> = cols
        .iter()
        .flat_map(|c| c.kw.iter().zip(&c.normal).filter_map(|(k, n)| Some((k.as_ref()? - n.as_ref()?).abs())))
        .collect();
    Heatmap {
        unit: if monthly { "month" } else { "day" },
        cols,
        scale_kw: r2(percentile(values, 0.98).unwrap_or(1.0).max(0.5)),
        dev_kw: r2(percentile(devs, 0.95).unwrap_or(0.5).max(0.3)),
    }
}

/* ── Episodes: sustained draw above habits ──────────────────────── */

#[derive(Debug, Clone, Serialize)]
pub struct Episode {
    pub start: i64,
    pub end: i64,
    pub ongoing: bool,
    pub excess_kwh: f64,
    pub excess_eur: f64,
    /// Mean power above normal over the episode.
    pub mean_kw: f64,
    pub night_share: f64,
    /// "heating" (continuous, cold season), "continuous", "ev" (short heavy night block) or "unusual".
    pub probable: &'static str,
    pub label: Option<String>,
    /// Mean outdoor temperature over the episode minus the same days last year (°C).
    pub temp_delta: Option<f64>,
}

impl Episode {
    pub fn contains(&self, ts: i64) -> bool {
        ts >= self.start && ts < self.end
    }
}

#[derive(Default)]
struct Run {
    start: i64,
    last_hot: i64,
    hot: u32,
    kwh: f64,
    eur: f64,
    night: f64,
    pending: (f64, f64, f64),
}

pub fn episodes(rows: &[EnergyRow], hourly: &Hourly, from: i64, to: i64, now: i64, set: &AppSettings) -> Vec<Episode> {
    let mut out = Vec::new();
    let mut run: Option<Run> = None;
    for r in rows.iter().filter(|r| r.ts >= from && r.ts < to) {
        let Some(s) = slot_from_row(r, now) else { continue };
        let Some(n) = hourly.normal(s.date, s.hour) else { continue };
        if run.as_ref().is_some_and(|x| r.ts - x.last_hot > EPISODE_GAP_S) {
            close_run(&mut out, run.take(), now);
        }
        let e = r.cons_w.max(0.0) / 1000.0 - n;
        let (_, imp, _) = s.split();
        let share = if s.cons > 1e-9 { imp / s.cons } else { 0.0 };
        let ex = e.max(0.0) * s.span_h;
        let add = (ex, ex * set.current_price_for_hour(s.hour).0 * share, if s.hour < 6 { ex } else { 0.0 });
        if e >= HOT_MIN_KW.max(HOT_RATIO * n) {
            let x = run.get_or_insert(Run { start: r.ts, ..Default::default() });
            x.last_hot = r.ts;
            x.hot += 1;
            x.kwh += x.pending.0 + add.0;
            x.eur += x.pending.1 + add.1;
            x.night += x.pending.2 + add.2;
            x.pending = (0.0, 0.0, 0.0);
        } else if let Some(x) = run.as_mut() {
            x.pending = (x.pending.0 + add.0, x.pending.1 + add.1, x.pending.2 + add.2);
        }
    }
    close_run(&mut out, run, now);
    out
}

fn close_run(out: &mut Vec<Episode>, run: Option<Run>, now: i64) {
    let Some(x) = run else { return };
    if x.hot < 6 || x.kwh < 4.0 {
        return;
    }
    let end = (x.last_hot + 3600).min(now.max(x.last_hot + 1));
    let span_h = ((end - x.start) as f64 / 3600.0).max(1.0);
    let mean_kw = x.kwh / span_h;
    let night_share = x.night / x.kwh;
    let month = paris(x.start).month();
    let probable = if mean_kw >= 2.5 && span_h <= 12.0 && night_share >= 0.5 {
        "ev"
    } else if span_h >= 20.0 && x.hot as f64 / span_h >= 0.6 {
        if month >= 10 || month <= 4 {
            "heating"
        } else {
            "continuous"
        }
    } else {
        "unusual"
    };
    out.push(Episode {
        start: x.start,
        end,
        ongoing: x.last_hot >= now - 2 * 3600,
        excess_kwh: r2(x.kwh),
        excess_eur: r2(x.eur),
        mean_kw: r2(mean_kw),
        night_share: r2(night_share),
        probable,
        label: None,
        temp_delta: None,
    });
}

/// Names given by the user stick to the episode that starts within twelve hours of them.
pub fn attach_labels(eps: &mut [Episode], labels: &[(i64, String)]) {
    for e in eps.iter_mut() {
        e.label = labels.iter().find(|(ts, _)| (ts - e.start).abs() <= 12 * 3600).map(|(_, l)| l.clone());
    }
}

/* ── Forecast: end-of-period totals at the current pace ─────────── */

#[derive(Debug, Clone, Copy, Serialize)]
pub struct Forecast {
    pub cons_kwh: f64,
    pub cost_eur: f64,
}

/// What is done plus the remaining hours at the pace of the last seven days, hour of day by hour of day.
pub fn forecast(done: &Totals, recent: &[EnergyRow], now: i64, end: i64, set: &AppSettings) -> Option<Forecast> {
    let cur_hour = now - now.rem_euclid(3600);
    let mut prof = [(0.0f64, 0.0f64, 0u32); 24];
    for r in recent.iter().filter(|r| r.ts < cur_hour && r.ts >= now - 7 * 86400) {
        let cons = r.cons_w.max(0.0) / 1000.0;
        let p = &mut prof[(r.hour as usize).min(23)];
        p.0 += cons;
        p.1 += cons - cons.min(r.prod_w.max(0.0) / 1000.0);
        p.2 += 1;
    }
    if prof.iter().any(|p| p.2 < 3) {
        return None;
    }
    let (mut cons, mut cost, mut t) = (done.cons_kwh, done.cost_eur, now);
    while t < end {
        let next = (t - t.rem_euclid(3600) + 3600).min(end);
        let h = paris(t).hour() as u8;
        let p = prof[h as usize];
        let f = (next - t) as f64 / 3600.0 / p.2 as f64;
        cons += p.0 * f;
        cost += p.1 * f * set.current_price_for_hour(h).0;
        t = next;
    }
    Some(Forecast { cons_kwh: r2(cons), cost_eur: r2(cost) })
}

/* ── Usage split of a window ────────────────────────────────────── */

#[derive(Debug, Clone, Serialize)]
pub struct Usage {
    /// "base" (always on), "heating" and "cooling" (weather-driven), "unusual", "rest".
    pub key: &'static str,
    pub kwh: f64,
    pub eur: f64,
}

/// Heating and cooling energy per day from the weather model, in kWh.
pub type WeatherShare = HashMap<NaiveDate, (f64, f64)>;

/// Splits every hour into always-on, episode excess, weather-driven and the rest, so parts add up to the total.
#[allow(clippy::too_many_arguments)]
pub fn usage(rows: &[EnergyRow], hourly: &Hourly, eps: &[Episode], weather: &WeatherShare, from: i64, to: i64, now: i64, set: &AppSettings) -> Vec<Usage> {
    let (d0, d1) = (paris(from).date_naive(), paris(to - 1).date_naive());
    let base_kw = hourly.night_normal(d0, d1).unwrap_or(0.0);
    let mut parts = [("base", 0.0, 0.0), ("unusual", 0.0, 0.0), ("heating", 0.0, 0.0), ("cooling", 0.0, 0.0), ("rest", 0.0, 0.0)];
    for r in rows.iter().filter(|r| r.ts >= from && r.ts < to) {
        let Some(s) = slot_from_row(r, now) else { continue };
        let (_, imp, _) = s.split();
        let unit_eur = if s.cons > 1e-9 { imp / s.cons * set.current_price_for_hour(s.hour).0 } else { 0.0 };
        let (heat_day, cool_day) = weather.get(&s.date).copied().unwrap_or((0.0, 0.0));
        let mut left = s.cons;
        let mut take = |i: usize, want: f64| {
            let v = want.max(0.0).min(left);
            left -= v;
            parts[i].1 += v;
            parts[i].2 += v * unit_eur;
        };
        take(0, base_kw * s.span_h);
        if eps.iter().any(|e| e.contains(r.ts)) {
            take(1, hourly.normal(s.date, s.hour).map_or(0.0, |n| s.cons - n * s.span_h));
        }
        take(2, heat_day / 24.0 * s.span_h);
        take(3, cool_day / 24.0 * s.span_h);
        take(4, f64::INFINITY);
    }
    parts
        .iter()
        .filter(|p| p.1 >= 0.05)
        .map(|p| Usage { key: p.0, kwh: r2(p.1), eur: r2(p.2) })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;
    use chrono_tz::Europe::Paris;

    fn row(date: NaiveDate, hour: u8, kw: f64) -> EnergyRow {
        let ts = Paris.from_local_datetime(&date.and_hms_opt(hour as u32, 0, 0).unwrap()).earliest().unwrap().timestamp();
        EnergyRow { ts, date: date.to_string(), hour, cons_w: kw * 1000.0, prod_w: 0.0, max_w: kw * 1000.0 }
    }

    fn d(s: &str) -> NaiveDate {
        NaiveDate::parse_from_str(s, "%Y-%m-%d").unwrap()
    }

    /// Last winter at 0.5 kW every hour, then this winter at 0.5 kW until a 3 kW heater starts on the 2nd.
    fn winter() -> Vec<EnergyRow> {
        let mut rows = Vec::new();
        for i in 0..70 {
            let day = d("2025-11-01") + Duration::days(i);
            rows.extend((0..24).map(|h| row(day, h, 0.5)));
        }
        for i in 0..6 {
            let day = d("2026-11-28") + Duration::days(i);
            let kw = if day >= d("2026-12-02") { 3.5 } else { 0.5 };
            rows.extend((0..24).map(|h| row(day, h, kw)));
        }
        rows
    }

    #[test]
    fn normal_uses_last_year_then_recent_weeks() {
        let rows = winter();
        let h = Hourly::new(&rows);
        assert_eq!(h.normal(d("2026-12-03"), 3), Some(0.5));
        assert_eq!(h.normal(d("2025-12-20"), 3), Some(0.5));
        assert_eq!(h.normal(d("2025-11-02"), 3), None);
    }

    #[test]
    fn a_continuous_heater_is_one_heating_episode() {
        let rows = winter();
        let h = Hourly::new(&rows);
        let now = row(d("2026-12-03"), 23, 0.0).ts + 3600;
        let set = AppSettings::default();
        let eps = episodes(&rows, &h, row(d("2026-11-28"), 0, 0.0).ts, now + 1, now, &set);
        assert_eq!(eps.len(), 1);
        let e = &eps[0];
        assert_eq!(e.start, row(d("2026-12-02"), 0, 0.0).ts);
        assert!(e.ongoing);
        assert_eq!(e.probable, "heating");
        assert!((e.excess_kwh - 48.0 * 3.0).abs() < 1e-6, "{}", e.excess_kwh);
        assert!((e.mean_kw - 3.0).abs() < 1e-6);
    }

    #[test]
    fn short_spikes_are_not_episodes() {
        let mut rows = winter();
        rows.retain(|r| r.date.as_str() < "2026-12-02");
        let day = d("2026-12-01");
        for r in rows.iter_mut().filter(|r| r.date == day.to_string() && (19..22).contains(&r.hour)) {
            r.cons_w = 4000.0;
        }
        let h = Hourly::new(&rows);
        let now = row(day, 23, 0.0).ts + 3600;
        assert!(episodes(&rows, &h, row(day, 0, 0.0).ts, now, now, &AppSettings::default()).is_empty());
    }

    #[test]
    fn forecast_extends_the_recent_hourly_pace() {
        let rows = winter();
        let now = row(d("2026-12-04"), 0, 0.0).ts;
        let set = AppSettings { tariff_mode: "base".into(), price_hp_eur: 0.2, ..Default::default() };
        let done = Totals { cons_kwh: 10.0, cost_eur: 2.0, ..Default::default() };
        let f = forecast(&done, &rows, now, now + 24 * 3600, &set).expect("forecast");
        let per_day: f64 = (0..24).map(|h| rows.iter().filter(|r| r.hour == h && r.ts < now && r.ts >= now - 7 * 86400).map(|r| r.cons_w / 1000.0).sum::<f64>() / rows.iter().filter(|r| r.hour == h && r.ts < now && r.ts >= now - 7 * 86400).count() as f64).sum();
        assert!((f.cons_kwh - (10.0 + per_day)).abs() < 0.01, "{} vs {}", f.cons_kwh, 10.0 + per_day);
        assert!((f.cost_eur - (2.0 + per_day * 0.2)).abs() < 0.01);
    }

    #[test]
    fn usage_parts_add_up_to_the_total() {
        let rows = winter();
        let h = Hourly::new(&rows);
        let now = row(d("2026-12-03"), 23, 0.0).ts + 3600;
        let set = AppSettings::default();
        let from = row(d("2026-12-01"), 0, 0.0).ts;
        let eps = episodes(&rows, &h, from - 5 * 86400, now, now, &set);
        let mut w = WeatherShare::new();
        w.insert(d("2026-12-01"), (2.4, 0.0));
        let parts = usage(&rows, &h, &eps, &w, from, now, now, &set);
        let total: f64 = parts.iter().map(|p| p.kwh).sum();
        assert!((total - (12.0 + 2.0 * 84.0)).abs() < 0.05, "total {total}");
        let get = |k: &str| parts.iter().find(|p| p.key == k).map_or(0.0, |p| p.kwh);
        assert!((get("base") - 36.0).abs() < 0.05);
        assert!((get("unusual") - 144.0).abs() < 0.05);
        assert!(get("heating") < 0.05, "no room left for heating on a day already at its base");
    }

    #[test]
    fn heatmap_months_average_the_daily_profile() {
        let rows = winter();
        let h = Hourly::new(&rows);
        let now = row(d("2026-12-03"), 23, 0.0).ts + 3600;
        let hm = heatmap(&rows, &h, d("2026-11-28"), d("2026-12-03"), true, now, &AppSettings::default());
        assert_eq!(hm.cols.len(), 2);
        assert_eq!(hm.cols[1].key, "2026-12");
        assert_eq!(hm.cols[1].kw[5], Some(r2((0.5 + 3.5 + 3.5) / 3.0)));
        let days = heatmap(&rows, &h, d("2026-11-28"), d("2026-12-03"), false, now, &AppSettings::default());
        assert_eq!(days.cols.len(), 6);
        assert_eq!(days.cols[4].normal[3], Some(0.5));
    }
}
