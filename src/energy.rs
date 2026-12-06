//! Energy history: like-for-like period comparisons (day / week / month / year),
//! time series at an adaptive resolution and the night baseline ("talon").
//! Computations work on plain `EnergyRow`s so they stay testable without SQLite.

use crate::climate::mean_temp;
use crate::config::AppSettings;
use crate::db::{Db, EnergyRow};
use crate::habits::{forecast, Forecast, Hourly};
use chrono::{DateTime, Datelike, Duration, NaiveDate, TimeZone, Timelike, Utc};
use chrono_tz::{Europe::Paris, Tz};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap};

const MONTHS: [&str; 12] = [
    "janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août", "septembre", "octobre", "novembre", "décembre",
];
pub(crate) const MONTHS_SHORT: [&str; 12] = [
    "janv.", "févr.", "mars", "avr.", "mai", "juin", "juil.", "août", "sept.", "oct.", "nov.", "déc.",
];
const DAYS_SHORT: [&str; 7] = ["lun.", "mar.", "mer.", "jeu.", "ven.", "sam.", "dim."];
/// Local hours averaged to measure the night baseline (02:00–05:00).
const NIGHT_HOURS: [u8; 3] = [2, 3, 4];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Unit {
    Day,
    Week,
    Month,
    Year,
}

impl Unit {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "day" => Some(Self::Day),
            "week" => Some(Self::Week),
            "month" => Some(Self::Month),
            "year" => Some(Self::Year),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RefKind {
    /// Same period one year earlier (52 weeks earlier for days and weeks, to keep the weekday).
    Yoy,
    /// The period right before.
    Prev,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    M5,
    H1,
    D1,
    Mo1,
}

impl Step {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "5m" => Some(Self::M5),
            "1h" => Some(Self::H1),
            "1d" => Some(Self::D1),
            "1mo" => Some(Self::Mo1),
            _ => None,
        }
    }
    fn as_str(self) -> &'static str {
        match self {
            Self::M5 => "5m",
            Self::H1 => "1h",
            Self::D1 => "1d",
            Self::Mo1 => "1mo",
        }
    }
    fn hours(self) -> f64 {
        match self {
            Self::M5 => 5.0 / 60.0,
            Self::H1 => 1.0,
            Self::D1 => 24.0,
            Self::Mo1 => 730.0,
        }
    }
}

#[derive(Debug, Clone, Copy, Default, Serialize)]
pub struct Totals {
    pub cons_kwh: f64,
    pub prod_kwh: f64,
    pub import_kwh: f64,
    pub export_kwh: f64,
    pub self_kwh: f64,
    pub cost_eur: f64,
    pub saved_eur: f64,
    pub hours: f64,
}

/// Energy of one stored bucket (1 h or 5 min), scaled to the part of the bucket already elapsed.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Slot {
    pub(crate) date: NaiveDate,
    pub(crate) hour: u8,
    pub(crate) cons: f64,
    pub(crate) prod: f64,
    pub(crate) max_kw: f64,
    pub(crate) span_h: f64,
}

impl Slot {
    /// (self-consumed, imported, exported) within the bucket.
    pub(crate) fn split(&self) -> (f64, f64, f64) {
        let own = self.cons.min(self.prod);
        (own, self.cons - own, self.prod - own)
    }
    fn scaled(&self, f: f64) -> Slot {
        Slot { cons: self.cons * f, prod: self.prod * f, span_h: self.span_h * f, ..*self }
    }
}

impl Totals {
    fn add(&mut self, s: &Slot, set: &AppSettings) {
        let (own, imp, exp) = s.split();
        let price = set.current_price_for_hour(s.hour).0;
        self.cons_kwh += s.cons;
        self.prod_kwh += s.prod;
        self.import_kwh += imp;
        self.export_kwh += exp;
        self.self_kwh += own;
        self.cost_eur += imp * price;
        self.saved_eur += own * price;
        self.hours += s.span_h;
    }
    fn rounded(self) -> Self {
        Totals {
            cons_kwh: r3(self.cons_kwh),
            prod_kwh: r3(self.prod_kwh),
            import_kwh: r3(self.import_kwh),
            export_kwh: r3(self.export_kwh),
            self_kwh: r3(self.self_kwh),
            cost_eur: r2(self.cost_eur),
            saved_eur: r2(self.saved_eur),
            hours: r2(self.hours),
        }
    }
}

pub(crate) fn r2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}
pub(crate) fn r3(v: f64) -> f64 {
    (v * 1000.0).round() / 1000.0
}
fn r4(v: f64) -> f64 {
    (v * 10000.0).round() / 10000.0
}

pub(crate) fn paris(ts: i64) -> DateTime<Tz> {
    Utc.timestamp_opt(ts, 0).single().unwrap_or_else(Utc::now).with_timezone(&Paris)
}

pub fn today_paris(now: i64) -> NaiveDate {
    paris(now).date_naive()
}

pub(crate) fn midnight_ts(d: NaiveDate) -> i64 {
    let naive = d.and_hms_opt(0, 0, 0).expect("midnight exists");
    Paris
        .from_local_datetime(&naive)
        .earliest()
        .map(|t| t.timestamp())
        .unwrap_or_else(|| Utc.from_utc_datetime(&naive).timestamp())
}

pub(crate) fn add_months(first_of_month: NaiveDate, n: i32) -> NaiveDate {
    let m = first_of_month.year() * 12 + first_of_month.month0() as i32 + n;
    NaiveDate::from_ymd_opt(m.div_euclid(12), m.rem_euclid(12) as u32 + 1, 1).expect("valid month")
}

fn same_day_last_year(d: NaiveDate) -> NaiveDate {
    NaiveDate::from_ymd_opt(d.year() - 1, d.month(), d.day())
        .unwrap_or_else(|| NaiveDate::from_ymd_opt(d.year() - 1, d.month(), 28).expect("valid date"))
}

pub fn period_start(unit: Unit, d: NaiveDate) -> NaiveDate {
    match unit {
        Unit::Day => d,
        Unit::Week => d - Duration::days(d.weekday().num_days_from_monday() as i64),
        Unit::Month => d.with_day(1).expect("first day"),
        Unit::Year => NaiveDate::from_ymd_opt(d.year(), 1, 1).expect("first day"),
    }
}

pub fn period_end(unit: Unit, start: NaiveDate) -> NaiveDate {
    match unit {
        Unit::Day => start + Duration::days(1),
        Unit::Week => start + Duration::days(7),
        Unit::Month => add_months(start, 1),
        Unit::Year => NaiveDate::from_ymd_opt(start.year() + 1, 1, 1).expect("first day"),
    }
}

pub fn reference_start(unit: Unit, a_start: NaiveDate, kind: RefKind) -> NaiveDate {
    match (kind, unit) {
        (RefKind::Prev, Unit::Day) => a_start - Duration::days(1),
        (RefKind::Prev, Unit::Week) => a_start - Duration::days(7),
        (RefKind::Prev, Unit::Month) => add_months(a_start, -1),
        (_, Unit::Year) => NaiveDate::from_ymd_opt(a_start.year() - 1, 1, 1).expect("first day"),
        (RefKind::Yoy, Unit::Day | Unit::Week) => a_start - Duration::days(364),
        (RefKind::Yoy, Unit::Month) => add_months(a_start, -12),
    }
}

pub(crate) fn slot_from_row(r: &EnergyRow, now: i64) -> Option<Slot> {
    let date = NaiveDate::parse_from_str(&r.date, "%Y-%m-%d").ok()?;
    let frac = ((now - r.ts) as f64 / 3600.0).clamp(0.0, 1.0);
    if frac <= 0.0 {
        return None;
    }
    Some(Slot {
        date,
        hour: r.hour,
        cons: r.cons_w.max(0.0) / 1000.0 * frac,
        prod: r.prod_w.max(0.0) / 1000.0 * frac,
        max_kw: r.max_w.max(0.0) / 1000.0,
        span_h: frac,
    })
}

/* ── Labels ──────────────────────────────────────────────────────── */

pub(crate) fn fmt_dm(d: NaiveDate, year: bool) -> String {
    let y = if year { format!(" {}", d.year()) } else { String::new() };
    format!("{} {}{}", d.day(), MONTHS_SHORT[d.month0() as usize], y)
}

pub(crate) fn fmt_day(d: NaiveDate, year: bool) -> String {
    format!("{} {}", DAYS_SHORT[d.weekday().num_days_from_monday() as usize], fmt_dm(d, year))
}

fn side_label(unit: Unit, start: NaiveDate, this_year: i32) -> String {
    match unit {
        Unit::Day => fmt_day(start, start.year() != this_year),
        Unit::Week => {
            let end = start + Duration::days(6);
            format!("{} – {}", fmt_dm(start, start.year() != end.year()), fmt_dm(end, end.year() != this_year || start.year() != end.year()))
        }
        Unit::Month => format!("{} {}", MONTHS[start.month0() as usize], start.year()),
        Unit::Year => start.year().to_string(),
    }
}

/* ── Comparisons ─────────────────────────────────────────────────── */

#[derive(Debug, Clone, Serialize)]
pub struct PeriodSide {
    pub start: String,
    pub end: String,
    pub label: String,
    pub totals: Totals,
}

#[derive(Debug, Clone, Serialize)]
pub struct CompareBucket {
    pub label: String,
    pub a_cons: Option<f64>,
    pub a_prod: Option<f64>,
    pub b_cons: Option<f64>,
    pub b_prod: Option<f64>,
}

/// Like-for-like sums: only hours present on both sides (B cut at the same point as A).
#[derive(Debug, Clone, Default, Serialize)]
pub struct Matched {
    pub a_cons: f64,
    pub b_cons: f64,
    pub a_prod: f64,
    pub b_prod: f64,
    pub coverage: f64,
    pub since: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Comparison {
    pub available: bool,
    pub unit: Unit,
    pub reference: String,
    pub in_progress: bool,
    pub a: PeriodSide,
    pub b: PeriodSide,
    pub b_full: Totals,
    pub cmp: Matched,
    pub buckets: Vec<CompareBucket>,
    /// End-of-period totals at the pace of the last seven days (periods in progress).
    pub forecast: Option<Forecast>,
    /// Mean outdoor temperature of the days of A, and of as many days from the start of B.
    pub temp_a: Option<f64>,
    pub temp_b: Option<f64>,
}

fn align_key(unit: Unit, start: NaiveDate, date: NaiveDate, hour: u8) -> (u32, u8) {
    let idx = match unit {
        Unit::Day => 0,
        Unit::Week => (date - start).num_days().max(0) as u32,
        Unit::Month => date.day0(),
        Unit::Year => date.month0() * 31 + date.day0(),
    };
    (idx, hour)
}

fn bucket_index(unit: Unit, start: NaiveDate, s: &Slot) -> usize {
    match unit {
        Unit::Day => s.hour as usize,
        Unit::Week => (s.date - start).num_days().max(0) as usize,
        Unit::Month => s.date.day0() as usize,
        Unit::Year => s.date.month0() as usize,
    }
}

fn bucket_labels(unit: Unit, a_start: NaiveDate, b_start: NaiveDate) -> Vec<String> {
    match unit {
        Unit::Day => (0..24).map(|h| format!("{h:02}")).collect(),
        Unit::Week => DAYS_SHORT.iter().map(|d| d.to_string()).collect(),
        Unit::Month => {
            let days = |s: NaiveDate| (period_end(Unit::Month, s) - s).num_days();
            (1..=days(a_start).max(days(b_start))).map(|d| d.to_string()).collect()
        }
        Unit::Year => MONTHS_SHORT.iter().map(|m| m.to_string()).collect(),
    }
}

fn add_opt(v: &mut Option<f64>, x: f64) {
    *v = Some(v.unwrap_or(0.0) + x);
}

#[allow(clippy::too_many_arguments)]
pub fn compare_rows(
    unit: Unit,
    reference: &str,
    a_start: NaiveDate,
    b_start: NaiveDate,
    rows_a: &[EnergyRow],
    rows_b: &[EnergyRow],
    now: i64,
    set: &AppSettings,
) -> Comparison {
    let a_end = period_end(unit, a_start);
    let b_end = period_end(unit, b_start);
    let in_progress = now >= midnight_ts(a_start) && now < midnight_ts(a_end);
    let slots_a: Vec<Slot> = rows_a
        .iter()
        .filter_map(|r| slot_from_row(r, now))
        .filter(|s| s.date >= a_start && s.date < a_end)
        .collect();
    let slots_b: Vec<Slot> = rows_b
        .iter()
        .filter_map(|r| slot_from_row(r, now))
        .filter(|s| s.date >= b_start && s.date < b_end)
        .collect();

    let mut ta = Totals::default();
    let mut map_a: BTreeMap<(u32, u8), (f64, f64, NaiveDate)> = BTreeMap::new();
    for s in &slots_a {
        ta.add(s, set);
        let e = map_a.entry(align_key(unit, a_start, s.date, s.hour)).or_insert((0.0, 0.0, s.date));
        e.0 += s.cons;
        e.1 += s.prod;
    }

    let now_local = paris(now);
    let now_key = in_progress.then(|| align_key(unit, a_start, now_local.date_naive(), now_local.hour() as u8));
    let now_frac = (now_local.minute() as f64 * 60.0 + now_local.second() as f64) / 3600.0;

    let mut tb = Totals::default();
    let mut tb_full = Totals::default();
    let mut map_b: BTreeMap<(u32, u8), (f64, f64)> = BTreeMap::new();
    for s in &slots_b {
        tb_full.add(s, set);
        let k = align_key(unit, b_start, s.date, s.hour);
        let f = match now_key {
            Some(nk) if k > nk => continue,
            Some(nk) if k == nk => now_frac,
            _ => 1.0,
        };
        let sc = s.scaled(f);
        tb.add(&sc, set);
        let e = map_b.entry(k).or_insert((0.0, 0.0));
        e.0 += sc.cons;
        e.1 += sc.prod;
    }

    let mut m = Matched::default();
    let mut matched = 0usize;
    let mut first: Option<NaiveDate> = None;
    for (k, (ac, ap, d)) in &map_a {
        if let Some((bc, bp)) = map_b.get(k) {
            m.a_cons += ac;
            m.a_prod += ap;
            m.b_cons += bc;
            m.b_prod += bp;
            matched += 1;
            first = first.or(Some(*d));
        }
    }
    m.coverage = if map_a.is_empty() { 0.0 } else { r3(matched as f64 / map_a.len() as f64) };
    if m.coverage < 0.9 && matched > 0 {
        m.since = first.map(|d| fmt_dm(d, false));
    }
    m.a_cons = r3(m.a_cons);
    m.b_cons = r3(m.b_cons);
    m.a_prod = r3(m.a_prod);
    m.b_prod = r3(m.b_prod);

    let labels = bucket_labels(unit, a_start, b_start);
    let mut buckets: Vec<CompareBucket> = labels
        .into_iter()
        .map(|label| CompareBucket { label, a_cons: None, a_prod: None, b_cons: None, b_prod: None })
        .collect();
    for s in &slots_a {
        if let Some(b) = buckets.get_mut(bucket_index(unit, a_start, s)) {
            add_opt(&mut b.a_cons, s.cons);
            add_opt(&mut b.a_prod, s.prod);
        }
    }
    for s in &slots_b {
        if let Some(b) = buckets.get_mut(bucket_index(unit, b_start, s)) {
            add_opt(&mut b.b_cons, s.cons);
            add_opt(&mut b.b_prod, s.prod);
        }
    }
    for b in &mut buckets {
        for v in [&mut b.a_cons, &mut b.a_prod, &mut b.b_cons, &mut b.b_prod] {
            *v = v.map(r3);
        }
    }

    let this_year = now_local.year();
    Comparison {
        available: true,
        unit,
        reference: reference.to_string(),
        in_progress,
        a: PeriodSide {
            start: a_start.to_string(),
            end: (a_end - Duration::days(1)).to_string(),
            label: side_label(unit, a_start, this_year),
            totals: ta.rounded(),
        },
        b: PeriodSide {
            start: b_start.to_string(),
            end: (b_end - Duration::days(1)).to_string(),
            label: side_label(unit, b_start, this_year),
            totals: tb.rounded(),
        },
        b_full: tb_full.rounded(),
        cmp: m,
        buckets,
        forecast: None,
        temp_a: None,
        temp_b: None,
    }
}

/// Outdoor temperatures of the elapsed days of A and the same number of days of B.
pub fn add_temps(c: &mut Comparison, temps: &HashMap<NaiveDate, f64>, now: i64) {
    let (Ok(a0), Ok(a1), Ok(b0)) = (NaiveDate::parse_from_str(&c.a.start, "%Y-%m-%d"), NaiveDate::parse_from_str(&c.a.end, "%Y-%m-%d"), NaiveDate::parse_from_str(&c.b.start, "%Y-%m-%d")) else {
        return;
    };
    let days = (a1.min(today_paris(now)) - a0).num_days();
    if days < 0 {
        return;
    }
    c.temp_a = mean_temp(temps, (0..=days).map(|i| a0 + Duration::days(i)));
    c.temp_b = mean_temp(temps, (0..=days).map(|i| b0 + Duration::days(i)));
}

#[allow(clippy::too_many_arguments)]
pub fn comparison(db: &Db, set: &AppSettings, unit: Unit, reference: &str, a_start: NaiveDate, b_start: NaiveDate, now: i64, temps: &HashMap<NaiveDate, f64>) -> Comparison {
    let a_to = midnight_ts(period_end(unit, a_start)).min(now + 1);
    let rows_a = db.hourly_rows(midnight_ts(a_start), a_to);
    let rows_b = db.hourly_rows(midnight_ts(b_start), midnight_ts(period_end(unit, b_start)));
    let mut c = compare_rows(unit, reference, a_start, b_start, &rows_a, &rows_b, now, set);
    add_temps(&mut c, temps, now);
    c
}

/* ── Night baseline & reference hour ─────────────────────────────── */

#[derive(Debug, Clone, Serialize)]
pub struct Talon {
    pub now_kw: Option<f64>,
    pub ref_kw: Option<f64>,
    pub nights: usize,
}

pub(crate) fn median(mut v: Vec<f64>) -> Option<f64> {
    if v.is_empty() {
        return None;
    }
    v.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let n = v.len();
    Some(if n % 2 == 1 { v[n / 2] } else { (v[n / 2 - 1] + v[n / 2]) / 2.0 })
}

/// Mean night power per date (needs at least 2 of the 3 night hours).
fn nightly_means(rows: &[EnergyRow]) -> Vec<(String, f64)> {
    let mut by_date: BTreeMap<&str, (f64, u32)> = BTreeMap::new();
    for r in rows.iter().filter(|r| NIGHT_HOURS.contains(&r.hour)) {
        let e = by_date.entry(r.date.as_str()).or_insert((0.0, 0));
        e.0 += r.cons_w.max(0.0);
        e.1 += 1;
    }
    by_date
        .into_iter()
        .filter(|(_, (_, n))| *n >= 2)
        .map(|(d, (s, n))| (d.to_string(), s / n as f64 / 1000.0))
        .collect()
}

pub fn talon_from_rows(recent: &[EnergyRow], last_year: &[EnergyRow]) -> Talon {
    let nights = nightly_means(recent);
    let last7: Vec<f64> = nights.iter().rev().take(7).map(|(_, v)| *v).collect();
    let ref_nights: Vec<f64> = nightly_means(last_year).into_iter().map(|(_, v)| v).collect();
    Talon {
        nights: last7.len(),
        now_kw: median(last7).map(r3),
        ref_kw: if ref_nights.len() >= 5 { median(ref_nights).map(r3) } else { None },
    }
}

fn ref_hour_from_rows(last_year: &[EnergyRow], hour: u8) -> Option<f64> {
    let vals: Vec<f64> = last_year.iter().filter(|r| r.hour == hour).map(|r| r.cons_w.max(0.0) / 1000.0).collect();
    if vals.len() >= 7 {
        median(vals).map(r3)
    } else {
        None
    }
}

/* ── Summary (tiles) ─────────────────────────────────────────────── */

#[derive(Debug, Clone, Serialize)]
pub struct Summary {
    pub available: bool,
    pub now: i64,
    pub data_start: Option<String>,
    pub periods: Vec<Comparison>,
    pub talon: Talon,
    /// Median power at this local hour, ±14 days around the same date last year.
    pub ref_hour_kw: Option<f64>,
}

pub fn summary(db: &Db, set: &AppSettings, now: i64, temps: &HashMap<NaiveDate, f64>) -> Summary {
    let today = today_paris(now);
    let recent = db.hourly_rows(midnight_ts(today - Duration::days(8)), now + 1);
    let periods = [Unit::Day, Unit::Week, Unit::Month, Unit::Year]
        .into_iter()
        .map(|u| {
            let a = period_start(u, today);
            let mut c = comparison(db, set, u, "yoy", a, reference_start(u, a, RefKind::Yoy), now, temps);
            if c.in_progress {
                c.forecast = forecast(&c.a.totals, &recent, now, midnight_ts(period_end(u, a)), set);
            }
            c
        })
        .collect();
    let ly = same_day_last_year(today);
    let last_year = db.hourly_rows(midnight_ts(ly - Duration::days(14)), midnight_ts(ly + Duration::days(15)));
    Summary {
        available: true,
        now,
        data_start: db.energy_bounds().map(|(a, _)| today_paris(a).to_string()),
        periods,
        talon: talon_from_rows(&recent, &last_year),
        ref_hour_kw: ref_hour_from_rows(&last_year, paris(now).hour() as u8),
    }
}

/* ── Series (explorer) ───────────────────────────────────────────── */

#[derive(Debug, Clone, Serialize)]
pub struct SeriesPoint {
    pub ts: i64,
    pub label: String,
    pub cons_kwh: f64,
    pub prod_kwh: f64,
    pub import_kwh: f64,
    pub export_kwh: f64,
    pub max_kw: f64,
    pub cost_eur: f64,
    pub saved_eur: f64,
    /// Measured duration of the bucket in hours (1/12 for 5 min, up to 24 for a day).
    pub hours: f64,
    /// What habits would have drawn over the same measured hours.
    pub normal_kwh: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Series {
    pub available: bool,
    pub step: &'static str,
    pub step_hours: f64,
    pub from: i64,
    pub to: i64,
    pub points: Vec<SeriesPoint>,
    pub totals: Totals,
    /// The same window 52 weeks earlier (same weekdays), when the data covers all of it.
    pub last_year: Option<Totals>,
    pub data_start: Option<i64>,
    pub data_end: Option<i64>,
}

const WEEKS_52: i64 = 364 * 86400;

/// Totals of [from, to) shifted 52 weeks back, from rows already loaded; None when that window is not
/// covered at 90 % or more, so a partial year never passes for a real comparison.
fn last_year_totals(rows: &[EnergyRow], set: &AppSettings, from: i64, to: i64, now: i64) -> Option<Totals> {
    let (a, b) = (from - WEEKS_52, to - WEEKS_52);
    let mut t = Totals::default();
    for r in rows.iter().filter(|r| r.ts >= a && r.ts < b) {
        if let Some(s) = slot_from_row(r, now) {
            t.add(&s, set);
        }
    }
    (t.hours >= 0.9 * (b - a) as f64 / 3600.0).then(|| t.rounded())
}

pub fn auto_step(from: i64, to: i64, now: i64) -> Step {
    let span = to - from;
    if span <= 60 * 3600 && from >= now - 34 * 86400 {
        Step::M5
    } else if span <= 62 * 86400 {
        Step::H1
    } else if span <= 3 * 366 * 86400 {
        Step::D1
    } else {
        Step::Mo1
    }
}

fn point(ts: i64, label: String, s: &Slot, set: &AppSettings, normal_kw: Option<f64>) -> SeriesPoint {
    let (own, imp, exp) = s.split();
    let price = set.current_price_for_hour(s.hour).0;
    SeriesPoint {
        normal_kwh: normal_kw.map(|n| r4(n * s.span_h)),
        ts,
        label,
        cons_kwh: r4(s.cons),
        prod_kwh: r4(s.prod),
        import_kwh: r4(imp),
        export_kwh: r4(exp),
        max_kw: r3(s.max_kw),
        cost_eur: r4(imp * price),
        saved_eur: r4(own * price),
        hours: r4(s.span_h),
    }
}

pub fn series(db: &Db, set: &AppSettings, from: i64, to: i64, step: Option<Step>, now: i64) -> Series {
    let step = step.unwrap_or_else(|| auto_step(from, to, now));
    let to_eff = to.min(now + 1);
    let history = db.hourly_rows(from - 400 * 86400, to_eff);
    let habits = Hourly::new(&history);
    let normal = |s: &Slot| habits.normal(s.date, s.hour);
    let mut totals = Totals::default();
    let mut points = Vec::new();
    match step {
        Step::M5 => {
            // 5-minute buckets for well-covered hours, hourly rows elsewhere (before live
            // collection started or across collector gaps), so totals stay complete.
            let rows = db.rows_5m(from, to_eff);
            let mut per_hour: BTreeMap<i64, usize> = BTreeMap::new();
            for r in &rows {
                *per_hour.entry(r.0 / 3600).or_default() += 1;
            }
            let current_hour = now / 3600;
            let fine = |h: i64| per_hour.get(&h).is_some_and(|n| *n >= 10 || (h == current_hour && *n >= 1));
            let mut merged: Vec<(i64, SeriesPoint)> = Vec::new();
            for r in db.hourly_rows(from, to_eff) {
                if fine(r.ts / 3600) {
                    continue;
                }
                if let Some(s) = slot_from_row(&r, now) {
                    totals.add(&s, set);
                    merged.push((r.ts, point(r.ts, format!("{} · {:02} h", fmt_day(s.date, false), s.hour), &s, set, normal(&s))));
                }
            }
            let hourly_hours: std::collections::BTreeSet<i64> = merged.iter().map(|(ts, _)| ts / 3600).collect();
            for (ts, c, p, mx) in rows {
                if hourly_hours.contains(&(ts / 3600)) {
                    continue;
                }
                let frac = ((now - ts) as f64 / 300.0).clamp(0.0, 1.0);
                if frac <= 0.0 {
                    continue;
                }
                let t = paris(ts);
                let s = Slot {
                    date: t.date_naive(),
                    hour: t.hour() as u8,
                    cons: c.max(0.0) / 1000.0 / 12.0 * frac,
                    prod: p.max(0.0) / 1000.0 / 12.0 * frac,
                    max_kw: mx.max(0.0) / 1000.0,
                    span_h: frac / 12.0,
                };
                totals.add(&s, set);
                merged.push((ts, point(ts, format!("{} {}", fmt_day(s.date, false), t.format("%H:%M")), &s, set, normal(&s))));
            }
            merged.sort_by_key(|(ts, _)| *ts);
            points.extend(merged.into_iter().map(|(_, p)| p));
        }
        Step::H1 => {
            for r in db.hourly_rows(from, to_eff) {
                if let Some(s) = slot_from_row(&r, now) {
                    totals.add(&s, set);
                    points.push(point(r.ts, format!("{} · {:02} h", fmt_day(s.date, true), s.hour), &s, set, normal(&s)));
                }
            }
        }
        Step::D1 | Step::Mo1 => {
            // Self-consumption is split per hour, then summed, so daily netting never overstates it.
            #[derive(Default)]
            struct Agg {
                cons: f64,
                prod: f64,
                own: f64,
                max_kw: f64,
                hours: f64,
                cost: f64,
                saved: f64,
                normal: Option<f64>,
            }
            let mut groups: BTreeMap<NaiveDate, Agg> = BTreeMap::new();
            for r in db.hourly_rows(from, to_eff) {
                let Some(s) = slot_from_row(&r, now) else { continue };
                totals.add(&s, set);
                let key = if step == Step::D1 { s.date } else { s.date.with_day(1).expect("first day") };
                let g = groups.entry(key).or_default();
                g.cons += s.cons;
                g.prod += s.prod;
                let (own, imp, _) = s.split();
                let price = set.current_price_for_hour(s.hour).0;
                g.own += own;
                g.cost += imp * price;
                g.saved += own * price;
                g.max_kw = g.max_kw.max(s.max_kw);
                g.hours += s.span_h;
                if let Some(n) = normal(&s) {
                    g.normal = Some(g.normal.unwrap_or(0.0) + n * s.span_h);
                }
            }
            for (d, g) in groups {
                let label = if step == Step::D1 { fmt_day(d, true) } else { format!("{} {}", MONTHS_SHORT[d.month0() as usize], d.year()) };
                points.push(SeriesPoint {
                    ts: midnight_ts(d),
                    label,
                    cons_kwh: r4(g.cons),
                    prod_kwh: r4(g.prod),
                    import_kwh: r4(g.cons - g.own),
                    export_kwh: r4(g.prod - g.own),
                    max_kw: r3(g.max_kw),
                    cost_eur: r4(g.cost),
                    saved_eur: r4(g.saved),
                    hours: r2(g.hours),
                    normal_kwh: g.normal.map(r4),
                });
            }
        }
    }
    let bounds = db.energy_bounds();
    Series {
        available: true,
        step: step.as_str(),
        step_hours: step.hours(),
        from,
        to,
        points,
        totals: totals.rounded(),
        last_year: last_year_totals(&history, set, from, to_eff, now),
        data_start: bounds.map(|b| b.0),
        data_end: bounds.map(|b| b.1),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn d(s: &str) -> NaiveDate {
        NaiveDate::parse_from_str(s, "%Y-%m-%d").unwrap()
    }

    fn row(date: &str, hour: u8, cons_w: f64, prod_w: f64) -> EnergyRow {
        let day = d(date);
        let naive = day.and_hms_opt(hour as u32, 0, 0).unwrap();
        let ts = Paris.from_local_datetime(&naive).earliest().unwrap().timestamp();
        EnergyRow { ts, date: date.to_string(), hour, cons_w, prod_w, max_w: cons_w }
    }

    fn ts_at(date: &str, hour: u32, minute: u32) -> i64 {
        Paris.from_local_datetime(&d(date).and_hms_opt(hour, minute, 0).unwrap()).earliest().unwrap().timestamp()
    }

    #[test]
    fn periods_and_references() {
        assert_eq!(period_start(Unit::Week, d("2026-12-06")), d("2026-11-30"));
        assert_eq!(period_end(Unit::Month, d("2026-12-01")), d("2027-01-01"));
        assert_eq!(reference_start(Unit::Week, d("2026-11-30"), RefKind::Yoy), d("2025-12-01"));
        assert_eq!(reference_start(Unit::Week, d("2026-11-30"), RefKind::Yoy).weekday(), chrono::Weekday::Mon);
        assert_eq!(reference_start(Unit::Month, d("2026-01-01"), RefKind::Prev), d("2025-12-01"));
        assert_eq!(reference_start(Unit::Month, d("2026-12-01"), RefKind::Yoy), d("2025-12-01"));
        assert_eq!(reference_start(Unit::Year, d("2026-01-01"), RefKind::Prev), d("2025-01-01"));
    }

    #[test]
    fn last_year_needs_the_whole_shifted_window() {
        let set = AppSettings::default();
        let now = ts_at("2026-12-06", 12, 0);
        let (from, to) = (ts_at("2026-12-02", 0, 0), ts_at("2026-12-04", 0, 0));
        // 52 weeks earlier: Wed 3 and Thu 4 Dec 2025, the same weekdays.
        let full: Vec<EnergyRow> = ["2025-12-03", "2025-12-04"].iter().flat_map(|day| (0..24).map(move |h| row(day, h, 1500.0, 0.0))).collect();
        let t = last_year_totals(&full, &set, from, to, now).expect("covered");
        assert!((t.cons_kwh - 72.0).abs() < 1e-6);
        assert!(last_year_totals(&full[..30], &set, from, to, now).is_none());
    }

    #[test]
    fn in_progress_month_is_cut_at_the_same_point_last_year() {
        let set = AppSettings::default();
        let now = ts_at("2026-12-02", 10, 30);
        let mut a = Vec::new();
        let mut b = Vec::new();
        for day in ["2026-12-01", "2026-12-02"] {
            for h in 0..24 {
                a.push(row(day, h, 2000.0, 0.0));
            }
        }
        for day in ["2025-12-01", "2025-12-02", "2025-12-03"] {
            for h in 0..24 {
                b.push(row(day, h, 1000.0, 0.0));
            }
        }
        let c = compare_rows(Unit::Month, "yoy", d("2026-12-01"), d("2025-12-01"), &a, &b, now, &set);
        assert!(c.in_progress);
        // A: 24 h + 10.5 h at 2 kW = 69 kWh; B cut at the same point: 34.5 kWh.
        assert!((c.a.totals.cons_kwh - 69.0).abs() < 1e-6, "a={}", c.a.totals.cons_kwh);
        assert!((c.b.totals.cons_kwh - 34.5).abs() < 1e-6, "b={}", c.b.totals.cons_kwh);
        assert!((c.b_full.cons_kwh - 72.0).abs() < 1e-6);
        assert!((c.cmp.a_cons / c.cmp.b_cons - 2.0).abs() < 1e-6);
        assert_eq!(c.cmp.coverage, 1.0);
        assert_eq!(c.buckets.len(), 31);
        assert_eq!(c.buckets[2].a_cons, None);
        assert_eq!(c.buckets[2].b_cons, Some(24.0));
    }

    #[test]
    fn partial_reference_compares_only_shared_hours() {
        let set = AppSettings::default();
        let now = ts_at("2027-01-01", 12, 0);
        let a = vec![row("2026-03-01", 3, 1000.0, 0.0), row("2026-05-01", 3, 3000.0, 0.0)];
        let b = vec![row("2025-05-01", 3, 1000.0, 0.0)];
        let c = compare_rows(Unit::Year, "yoy", d("2026-01-01"), d("2025-01-01"), &a, &b, now, &set);
        assert!(!c.in_progress);
        assert_eq!(c.cmp.a_cons, 3.0);
        assert_eq!(c.cmp.b_cons, 1.0);
        assert_eq!(c.cmp.coverage, 0.5);
        assert_eq!(c.cmp.since.as_deref(), Some("1 mai"));
    }

    #[test]
    fn self_consumption_is_split_per_hour() {
        let s = Slot { date: d("2026-06-01"), hour: 12, cons: 1.0, prod: 3.0, max_kw: 1.0, span_h: 1.0 };
        assert_eq!(s.split(), (1.0, 0.0, 2.0));
    }

    #[test]
    fn talon_uses_night_hours_median() {
        let recent: Vec<EnergyRow> = (1..=7)
            .flat_map(|i| {
                let date = format!("2026-12-0{i}");
                NIGHT_HOURS.iter().map(move |h| row(&date, *h, 3000.0, 0.0)).collect::<Vec<_>>()
            })
            .collect();
        let last_year: Vec<EnergyRow> = (10..=16)
            .flat_map(|i| {
                let date = format!("2025-12-{i}");
                NIGHT_HOURS.iter().map(move |h| row(&date, *h, 400.0, 0.0)).collect::<Vec<_>>()
            })
            .collect();
        let t = talon_from_rows(&recent, &last_year);
        assert_eq!(t.now_kw, Some(3.0));
        assert_eq!(t.ref_kw, Some(0.4));
        assert_eq!(t.nights, 7);
    }
}
