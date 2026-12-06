//! Probable appliances from power steps. Rising and falling edges are paired into activations,
//! activations of the same power close in time form a session (a cycling hob, a thermostat), and each
//! session is matched against typical power, duration and time-of-day signatures.

use crate::config::AppSettings;
use crate::energy::{paris, r2};
use chrono::{Datelike, Timelike};
use serde::Serialize;

/// Steps below this are noise for a whole-home meter.
const MIN_STEP_W: f64 = 250.0;
/// Activations of the same power closer than this belong to one session.
const SESSION_GAP_S: i64 = 10 * 60;
/// An unmatched rising edge older than this is not believed to still be on.
const MAX_OPEN_S: i64 = 6 * 3600;

#[derive(Debug, Clone, Copy, PartialEq)]
struct Edge {
    ts: i64,
    dw: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct Activation {
    start: i64,
    end: Option<i64>,
    kw: f64,
}

#[derive(Debug, Clone)]
struct Session {
    start: i64,
    end: i64,
    kw: f64,
    on_s: f64,
    count: u32,
    open: bool,
}

/// One kind of appliance seen in the window.
#[derive(Debug, Clone, Serialize)]
pub struct Seen {
    /// ev, water, kettle, microwave, cooking, washing, dryer, heater, ac or unknown.
    pub key: &'static str,
    pub count: u32,
    pub kwh: f64,
    pub eur: f64,
    pub kw: f64,
    pub last: i64,
    pub active: bool,
}

fn edges(points: &[(i64, f64)], max_dt: i64) -> Vec<Edge> {
    let mut out: Vec<Edge> = Vec::new();
    let mut prev_i = usize::MAX;
    for i in 1..points.len() {
        let (t0, w0) = points[i - 1];
        let (t1, w1) = points[i];
        let dw = w1 - w0;
        if t1 - t0 > max_dt || dw.abs() < MIN_STEP_W {
            continue;
        }
        match out.last_mut() {
            Some(last) if prev_i + 1 == i && last.dw.signum() == dw.signum() => last.dw += dw,
            _ => out.push(Edge { ts: t1, dw }),
        }
        prev_i = i;
    }
    out
}

/// Each falling edge closes the most recent rising edge of similar size.
fn pair(edges: &[Edge], points: &[(i64, f64)], now: i64) -> Vec<Activation> {
    let mut open: Vec<Edge> = Vec::new();
    let mut out = Vec::new();
    for e in edges {
        if e.dw > 0.0 {
            open.push(*e);
            continue;
        }
        let m = -e.dw;
        if let Some(i) = open.iter().rposition(|o| (o.dw - m).abs() <= (0.25 * m).max(200.0)) {
            let o = open.remove(i);
            out.push(Activation { start: o.ts, end: Some(e.ts), kw: (o.dw + m) / 2000.0 });
        }
    }
    let last_w = points.last().map_or(0.0, |p| p.1);
    for o in open.into_iter().filter(|o| now - o.ts <= MAX_OPEN_S) {
        let floor = points.iter().filter(|p| p.0 >= o.ts).map(|p| p.1).fold(f64::INFINITY, f64::min);
        let before = points.iter().rev().find(|p| p.0 < o.ts).map_or(floor, |p| p.1);
        if floor - before >= 0.7 * o.dw && last_w - before >= 0.7 * o.dw {
            out.push(Activation { start: o.ts, end: None, kw: o.dw / 1000.0 });
        }
    }
    out.sort_by_key(|a| a.start);
    out
}

fn sessions(acts: &[Activation], now: i64) -> Vec<Session> {
    let mut out: Vec<Session> = Vec::new();
    for a in acts {
        let end = a.end.unwrap_or(now);
        let on = (end - a.start).max(1) as f64;
        let similar = |s: &Session| (s.kw - a.kw).abs() <= 0.2 * s.kw.max(a.kw) && a.start - s.end <= SESSION_GAP_S;
        match out.iter_mut().rev().take(6).find(|s| similar(s)) {
            Some(s) => {
                s.kw = (s.kw * s.on_s + a.kw * on) / (s.on_s + on);
                s.on_s += on;
                s.end = s.end.max(end);
                s.count += 1;
                s.open |= a.end.is_none();
            }
            None => out.push(Session { start: a.start, end, kw: a.kw, on_s: on, count: 1, open: a.end.is_none() }),
        }
    }
    out
}

/// Typical power, duration and timing of household appliances, most specific first.
fn classify(s: &Session, set: &AppSettings) -> &'static str {
    let t = paris(s.start);
    let (h, month) = (t.hour(), t.month());
    let span = (s.end - s.start).max(1) as f64 / 60.0;
    let on = s.on_s / 60.0;
    let duty = (on / span).min(1.0);
    let kw = s.kw;
    let meal = (11..=14).contains(&h) || (18..=21).contains(&h);
    let cycling = s.count >= 3 && (0.1..=0.9).contains(&duty) && span <= 180.0;
    let winter = month >= 10 || month <= 4;
    let hc_start = set.tariff_mode != "base" && h as u8 == set.hc_start_hour;
    if (3.0..=11.5).contains(&kw) && on >= 40.0 && duty >= 0.8 {
        "ev"
    } else if hc_start && (1.2..=3.5).contains(&kw) && on >= 30.0 && duty >= 0.85 {
        "water"
    } else if s.count == 1 && (1.7..=3.2).contains(&kw) && (1.0..=6.0).contains(&on) {
        "kettle"
    } else if s.count == 1 && (0.6..1.7).contains(&kw) && (0.5..=15.0).contains(&on) {
        "microwave"
    } else if (0.9..=3.6).contains(&kw) && cycling && meal {
        "cooking"
    } else if s.count <= 3 && (1.6..=2.8).contains(&kw) && (6.0..=40.0).contains(&on) {
        "washing"
    } else if s.count <= 2 && (1.8..=3.0).contains(&kw) && on > 40.0 && on <= 150.0 && duty >= 0.7 {
        "dryer"
    } else if winter && (0.5..=2.6).contains(&kw) && s.count >= 4 && span >= 45.0 {
        "heater"
    } else if (6..=9).contains(&month) && (0.5..=3.0).contains(&kw) && span >= 30.0 && (11..=22).contains(&h) {
        "ac"
    } else if (0.9..=3.6).contains(&kw) && cycling {
        "cooking"
    } else {
        "unknown"
    }
}

/// Appliances seen in `points` (timestamp, W), most energy first. Unknown sessions are grouped by power.
pub fn detect(points: &[(i64, f64)], now: i64, set: &AppSettings) -> Vec<Seen> {
    let mut gaps: Vec<i64> = points.windows(2).map(|w| w[1].0 - w[0].0).collect();
    gaps.sort_unstable();
    let max_dt = gaps.get(gaps.len() / 2).copied().unwrap_or(15) * 3;
    let acts = pair(&edges(points, max_dt), points, now);
    let mut out: Vec<Seen> = Vec::new();
    for s in sessions(&acts, now) {
        let key = classify(&s, set);
        let kwh = s.kw * s.on_s / 3600.0;
        let eur = kwh * set.current_price_for_hour(paris(s.start).hour() as u8).0;
        let active = s.open || now - s.end <= 120;
        let same = |x: &Seen| x.key == key && (key != "unknown" || (x.kw - s.kw).abs() <= 0.25 * x.kw.max(s.kw));
        match out.iter_mut().find(|x| same(x)) {
            Some(x) => {
                x.kw = (x.kw * x.kwh + s.kw * kwh) / (x.kwh + kwh).max(1e-9);
                x.count += 1;
                x.kwh += kwh;
                x.eur += eur;
                x.last = x.last.max(s.end);
                x.active |= active;
            }
            None => out.push(Seen { key, count: 1, kwh, eur, kw: s.kw, last: s.end, active }),
        }
    }
    for x in &mut out {
        x.kwh = r2(x.kwh);
        x.eur = r2(x.eur);
        x.kw = r2(x.kw);
    }
    out.retain(|x| x.kwh >= 0.02 || x.active);
    out.sort_by(|a, b| b.kwh.partial_cmp(&a.kwh).unwrap_or(std::cmp::Ordering::Equal));
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;
    use chrono_tz::Europe::Paris;

    fn at(h: u32, m: u32) -> i64 {
        Paris.with_ymd_and_hms(2026, 12, 3, h, m, 0).unwrap().timestamp()
    }

    /// 12.5 s samples of a 400 W base plus `loads` (start, end, W).
    fn trace(from: i64, to: i64, loads: &[(i64, i64, f64)]) -> Vec<(i64, f64)> {
        let mut out = Vec::new();
        let mut t = from;
        while t < to {
            let w = 400.0 + loads.iter().filter(|(a, b, _)| t >= *a && t < *b).map(|l| l.2).sum::<f64>();
            out.push((t, w));
            t += 12;
        }
        out
    }

    fn set() -> AppSettings {
        AppSettings::default()
    }

    #[test]
    fn a_kettle_and_a_cycling_hob_at_lunch() {
        let mut loads = vec![(at(8, 0), at(8, 3), 2000.0)];
        let mut t = at(12, 30);
        for _ in 0..10 {
            loads.push((t, t + 40, 1900.0));
            t += 100;
        }
        let pts = trace(at(7, 0), at(14, 0), &loads);
        let seen = detect(&pts, at(14, 0), &set());
        let get = |k: &str| seen.iter().find(|s| s.key == k).cloned();
        let kettle = get("kettle").expect("kettle");
        assert_eq!(kettle.count, 1);
        assert!((kettle.kw - 2.0).abs() < 0.05);
        let hob = get("cooking").expect("cooking");
        assert_eq!(hob.count, 1);
        assert!(!hob.active);
    }

    #[test]
    fn a_car_charging_now_is_active() {
        let pts = trace(at(18, 0), at(21, 0), &[(at(19, 0), at(23, 0), 7400.0)]);
        let seen = detect(&pts, at(21, 0), &set());
        let ev = seen.iter().find(|s| s.key == "ev").expect("ev");
        assert!(ev.active);
        assert!((ev.kw - 7.4).abs() < 0.05);
        assert!((ev.kwh - 7.4 * 2.0).abs() < 0.2, "{}", ev.kwh);
    }

    #[test]
    fn a_thermostat_cycling_all_afternoon_is_a_heater() {
        let mut loads = Vec::new();
        let mut t = at(13, 0);
        while t < at(17, 0) {
            loads.push((t, t + 30, 1300.0));
            t += 420;
        }
        let pts = trace(at(12, 0), at(17, 30), &loads);
        let seen = detect(&pts, at(17, 30), &set());
        assert_eq!(seen.len(), 1, "{seen:?}");
        assert_eq!(seen[0].key, "heater");
        assert_eq!(seen[0].count, 1, "35 pulses form one session");
        // Each 30 s pulse spans three 12 s samples, so it is measured as 36 s.
        assert!((seen[0].kwh - 35.0 * 36.0 / 3600.0 * 1.3).abs() < 0.02, "{}", seen[0].kwh);
    }

    #[test]
    fn a_stale_rising_edge_is_not_active() {
        let mut pts = trace(at(9, 0), at(12, 0), &[(at(10, 0), at(10, 30), 1500.0)]);
        for p in pts.iter_mut().filter(|p| p.0 >= at(10, 30)) {
            p.1 = 900.0;
        }
        let seen = detect(&pts, at(12, 0), &set());
        assert!(seen.iter().all(|s| !s.active), "{seen:?}");
    }
}
