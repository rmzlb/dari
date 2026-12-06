//! Insight endpoints: the hours × days heat map with habits, unusual episodes and the usage split of a
//! window; probable appliances right now; names for episodes; device placements and owners.

use super::{api_err, current_user_email, energy_access, energy_unavailable, manage_guard, ApiError, AppState};
use crate::climate::{self, DegreeModel};
use crate::db::{EnergyRow, Placement};
use crate::energy::{paris, today_paris};
use crate::habits::{self, Episode, Heatmap, Hourly, Usage, WeatherShare};
use crate::loads::{self, Seen};
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::{Duration, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

const DAY: i64 = 86400;

#[derive(Deserialize)]
pub(crate) struct RangeQuery {
    from: Option<i64>,
    to: Option<i64>,
}

/// Rows from 400 days before `from` (habits look a year back), the habit model and the weather model.
struct Context {
    rows: Vec<EnergyRow>,
    hourly: Hourly,
    temps: HashMap<NaiveDate, f64>,
    all_eps: Vec<Episode>,
    model: Option<DegreeModel>,
}

impl Context {
    fn load(st: &AppState, from: i64, to: i64, now: i64, set: &crate::config::AppSettings) -> Self {
        let start = from - 400 * DAY;
        let rows = st.db.hourly_rows(start, to);
        let hourly = Hourly::new(&rows);
        let temps = st.db.get_home("bulle").map_or_else(HashMap::new, |h| {
            climate::temps(&st.db, h.lat, h.lon, paris(start).date_naive() - Duration::days(370), paris(to).date_naive())
        });
        let all_eps = habits::episodes(&rows, &hourly, start, to, now, set);
        let model = climate::fit(&training_days(&rows, &temps, &all_eps, now));
        Self { rows, hourly, temps, all_eps, model }
    }

    fn weather_share(&self, from: NaiveDate, to: NaiveDate) -> WeatherShare {
        let Some(m) = self.model else { return WeatherShare::new() };
        self.temps.iter().filter(|(d, _)| **d >= from && **d <= to).map(|(d, t)| (*d, m.split(*t))).collect()
    }

    /// Mean outdoor temperature over the episode minus the same days 52 weeks earlier.
    fn temp_delta(&self, e: &Episode) -> Option<f64> {
        let (d0, d1) = (paris(e.start).date_naive(), paris(e.end - 1).date_naive());
        let days = (d1 - d0).num_days().max(0);
        let now = climate::mean_temp(&self.temps, (0..=days).map(|i| d0 + Duration::days(i)))?;
        let then = climate::mean_temp(&self.temps, (0..=days).map(|i| d0 - Duration::days(364) + Duration::days(i)))?;
        Some(((now - then) * 10.0).round() / 10.0)
    }
}

/// Complete days with a known temperature and no unusual episode: what weather alone explains.
fn training_days(rows: &[EnergyRow], temps: &HashMap<NaiveDate, f64>, eps: &[Episode], now: i64) -> Vec<(f64, f64)> {
    let today = today_paris(now);
    let mut days: BTreeMap<NaiveDate, (f64, u32)> = BTreeMap::new();
    let mut touched: HashSet<NaiveDate> = HashSet::new();
    for r in rows {
        let Ok(d) = NaiveDate::parse_from_str(&r.date, "%Y-%m-%d") else { continue };
        if eps.iter().any(|e| e.contains(r.ts)) {
            touched.insert(d);
        }
        let e = days.entry(d).or_default();
        e.0 += r.cons_w.max(0.0) / 1000.0;
        e.1 += 1;
    }
    days.into_iter()
        .filter(|(d, (_, n))| *n >= 22 && *d < today && !touched.contains(d))
        .filter_map(|(d, (kwh, n))| Some((kwh * 24.0 / n as f64, *temps.get(&d)?)))
        .collect()
}

fn window(q: &RangeQuery, now: i64, default_span: i64) -> Result<(i64, i64), ApiError> {
    let to = q.to.unwrap_or(now).min(now + 1);
    let from = q.from.unwrap_or(to - default_span);
    if from >= to || to - from > 6 * 366 * DAY {
        return Err(api_err(StatusCode::BAD_REQUEST, "Fenêtre de temps invalide."));
    }
    Ok((from, to))
}

#[derive(Serialize)]
struct Insights {
    available: bool,
    heatmap: Heatmap,
    episodes: Vec<Episode>,
    usage: Vec<Usage>,
    model: Option<DegreeModel>,
}

pub(crate) async fn insights(State(st): State<Arc<AppState>>, headers: HeaderMap, Path(id): Path<String>, Query(q): Query<RangeQuery>) -> Result<Response, ApiError> {
    if !energy_access(&st, &headers, &id)? {
        return Ok(energy_unavailable());
    }
    let now = Utc::now().timestamp();
    let (from, to) = window(&q, now, 7 * DAY)?;
    let set = st.settings.read().await.clone();
    let ctx = Context::load(&st, from, to, now, &set);
    let (d0, d1) = (paris(from).date_naive(), paris(to - 1).date_naive());
    let heatmap = habits::heatmap(&ctx.rows, &ctx.hourly, d0, d1, to - from > 400 * DAY, now, &set);
    let mut episodes: Vec<Episode> = ctx.all_eps.iter().filter(|e| e.end > from && e.start < to).cloned().collect();
    habits::attach_labels(&mut episodes, &st.db.energy_labels(&id));
    for e in episodes.iter_mut() {
        e.temp_delta = ctx.temp_delta(e);
    }
    let usage = habits::usage(&ctx.rows, &ctx.hourly, &episodes, &ctx.weather_share(d0, d1), from, to, now, &set);
    episodes.sort_by(|a, b| b.excess_kwh.partial_cmp(&a.excess_kwh).unwrap_or(std::cmp::Ordering::Equal));
    episodes.truncate(8);
    Ok(Json(Insights { available: true, heatmap, episodes, usage, model: ctx.model }).into_response())
}

#[derive(Serialize)]
struct LoadsReport {
    available: bool,
    from: i64,
    to: i64,
    seen: Vec<Seen>,
    episode: Option<Episode>,
    base_kw: Option<f64>,
}

/// Appliances seen in the last 48 hours of raw samples, the ongoing episode and the always-on draw.
pub(crate) async fn loads(State(st): State<Arc<AppState>>, headers: HeaderMap, Path(id): Path<String>) -> Result<Response, ApiError> {
    if !energy_access(&st, &headers, &id)? {
        return Ok(energy_unavailable());
    }
    let now = Utc::now().timestamp();
    let set = st.settings.read().await.clone();
    let from = now - 2 * DAY;
    let seen = loads::detect(&st.db.cons_samples(from, now + 1), now, &set);
    let ctx = Context::load(&st, now - 30 * DAY, now + 1, now, &set);
    let mut current: Vec<Episode> = ctx.all_eps.iter().filter(|e| e.ongoing).cloned().collect();
    habits::attach_labels(&mut current, &st.db.energy_labels(&id));
    let episode = current.pop().map(|mut e| {
        e.temp_delta = ctx.temp_delta(&e);
        e
    });
    let today = today_paris(now);
    let base_kw = ctx.hourly.night_normal(today - Duration::days(14), today).map(|v| (v * 100.0).round() / 100.0);
    Ok(Json(LoadsReport { available: true, from, to: now, seen, episode, base_kw }).into_response())
}

#[derive(Deserialize)]
pub(crate) struct LabelReq {
    label: String,
}

pub(crate) async fn label_episode(State(st): State<Arc<AppState>>, headers: HeaderMap, Path((id, start)): Path<(String, i64)>, Json(req): Json<LabelReq>) -> Result<Json<serde_json::Value>, ApiError> {
    manage_guard(&st, &headers, &id)?;
    let label: String = req.label.trim().chars().take(40).collect();
    st.db.set_energy_label(&id, start, &label).map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, &format!("SQLite: {e}")))?;
    Ok(Json(serde_json::json!({ "ok": true, "label": label })))
}

/* ── Placements ─────────────────────────────────────────────────── */

pub(crate) async fn list_placements(State(st): State<Arc<AppState>>, headers: HeaderMap, Path(id): Path<String>) -> Result<Json<Vec<Placement>>, ApiError> {
    if st.db.get_member_role(&id, current_user_email(&headers).as_deref()).is_none() {
        return Err(api_err(StatusCode::FORBIDDEN, "Accès refusé à cette maison."));
    }
    Ok(Json(st.db.list_placements(&id)))
}

#[derive(Deserialize)]
pub(crate) struct PlacementReq {
    #[serde(default)]
    level: i64,
    x: Option<f64>,
    y: Option<f64>,
    angle: Option<f64>,
    #[serde(default)]
    owner: String,
}

fn validate_placement(st: &AppState, id: &str, kind: &str, key: &str, r: &PlacementReq) -> Result<(), String> {
    if !matches!(kind, "lan" | "camera" | "ha") || key.is_empty() || key.len() > 120 {
        return Err("Appareil inconnu.".into());
    }
    let finite = |v: Option<f64>, lim: f64| v.is_none_or(|x| x.is_finite() && x.abs() <= lim);
    if !(0..=60).contains(&r.level) || !finite(r.x, 2000.0) || !finite(r.y, 2000.0) || !finite(r.angle, 360.0) || r.x.is_some() != r.y.is_some() {
        return Err("Position invalide.".into());
    }
    let owner = r.owner.trim().to_lowercase();
    if !owner.is_empty() && !st.db.list_home_members(id).iter().any(|m| m.email.to_lowercase() == owner) {
        return Err("Ce propriétaire n’est pas membre de la maison.".into());
    }
    Ok(())
}

pub(crate) async fn save_placement(State(st): State<Arc<AppState>>, headers: HeaderMap, Path((id, kind, key)): Path<(String, String, String)>, Json(req): Json<PlacementReq>) -> Result<Json<Placement>, ApiError> {
    manage_guard(&st, &headers, &id)?;
    validate_placement(&st, &id, &kind, &key, &req).map_err(|e| api_err(StatusCode::BAD_REQUEST, &e))?;
    let p = Placement { kind, key, level: req.level, x: req.x, y: req.y, angle: req.angle, owner: req.owner.trim().to_lowercase() };
    st.db.save_placement(&id, &p, Utc::now().timestamp()).map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, &format!("SQLite: {e}")))?;
    Ok(Json(p))
}

pub(crate) async fn delete_placement(State(st): State<Arc<AppState>>, headers: HeaderMap, Path((id, kind, key)): Path<(String, String, String)>) -> Result<StatusCode, ApiError> {
    manage_guard(&st, &headers, &id)?;
    st.db.delete_placement(&id, &kind, &key).map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, &format!("SQLite: {e}")))?;
    Ok(StatusCode::NO_CONTENT)
}

/// Keeps the primary home's temperature history current (archive since the first energy data).
pub(crate) async fn climate_loop(st: Arc<AppState>) {
    loop {
        if let Some(h) = st.db.get_home("bulle").filter(|h| h.lat != 0.0 || h.lon != 0.0) {
            let now = Utc::now().timestamp();
            let today = today_paris(now);
            let since = st.db.energy_bounds().map_or(today - Duration::days(730), |(a, _)| today_paris(a)) - Duration::days(370);
            climate::refresh(&st.db, &st.http, h.lat, h.lon, since, today).await;
        }
        tokio::time::sleep(std::time::Duration::from_secs(6 * 3600)).await;
    }
}
