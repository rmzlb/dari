//! Storage behind the insights: raw power samples, daily outdoor temperatures, names given to
//! consumption episodes and where devices sit on the plan of a home.

use super::Db;
use chrono::NaiveDate;
use rusqlite::params;
use serde::{Deserialize, Serialize};

/// A device on the plan (metres in the building frame, level 0 = ground floor) and who it belongs to.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Placement {
    /// "lan" (MAC), "camera" (camera id) or "ha" (entity id).
    pub kind: String,
    pub key: String,
    #[serde(default)]
    pub level: i64,
    pub x: Option<f64>,
    pub y: Option<f64>,
    /// Direction faced, in degrees counter-clockwise from the +x axis (cameras).
    pub angle: Option<f64>,
    #[serde(default)]
    pub owner: String,
}

impl Db {
    /// Consumption samples (timestamp, W) in [from, to), kept 48 hours.
    pub fn cons_samples(&self, from: i64, to: i64) -> Vec<(i64, f64)> {
        let c = self.conn.lock().unwrap();
        let Ok(mut stmt) = c.prepare("SELECT ts, cons_w FROM samples WHERE ts >= ?1 AND ts < ?2 AND cons_w IS NOT NULL ORDER BY ts ASC") else {
            return Vec::new();
        };
        stmt.query_map(params![from, to], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, f64>(1)?)))
            .map(|rows| rows.filter_map(Result::ok).collect())
            .unwrap_or_default()
    }

    pub fn weather_count(&self, loc: &str, from: NaiveDate, to: NaiveDate) -> usize {
        let c = self.conn.lock().unwrap();
        c.query_row(
            "SELECT COUNT(*) FROM weather_daily WHERE loc = ?1 AND date >= ?2 AND date <= ?3",
            params![loc, from.to_string(), to.to_string()],
            |r| r.get::<_, i64>(0),
        )
        .map(|n| n.max(0) as usize)
        .unwrap_or(0)
    }

    pub fn weather_upsert(&self, loc: &str, days: &[(String, f64)]) {
        let mut c = self.conn.lock().unwrap();
        let Ok(tx) = c.transaction() else { return };
        for (d, t) in days {
            let _ = tx.execute(
                "INSERT INTO weather_daily (loc, date, tmean) VALUES (?1, ?2, ?3) ON CONFLICT(loc, date) DO UPDATE SET tmean = excluded.tmean",
                params![loc, d, t],
            );
        }
        let _ = tx.commit();
    }

    pub fn weather_range(&self, loc: &str, from: NaiveDate, to: NaiveDate) -> Vec<(String, f64)> {
        let c = self.conn.lock().unwrap();
        let Ok(mut stmt) = c.prepare("SELECT date, tmean FROM weather_daily WHERE loc = ?1 AND date >= ?2 AND date <= ?3 ORDER BY date") else {
            return Vec::new();
        };
        stmt.query_map(params![loc, from.to_string(), to.to_string()], |r| Ok((r.get(0)?, r.get(1)?)))
            .map(|rows| rows.filter_map(Result::ok).collect())
            .unwrap_or_default()
    }

    pub fn energy_labels(&self, home: &str) -> Vec<(i64, String)> {
        let c = self.conn.lock().unwrap();
        let Ok(mut stmt) = c.prepare("SELECT start_ts, label FROM energy_labels WHERE home_id = ?1") else {
            return Vec::new();
        };
        stmt.query_map(params![home], |r| Ok((r.get(0)?, r.get(1)?)))
            .map(|rows| rows.filter_map(Result::ok).collect())
            .unwrap_or_default()
    }

    /// An empty label removes the name.
    pub fn set_energy_label(&self, home: &str, start: i64, label: &str) -> rusqlite::Result<()> {
        let c = self.conn.lock().unwrap();
        c.execute("DELETE FROM energy_labels WHERE home_id = ?1 AND ABS(start_ts - ?2) <= 43200", params![home, start])?;
        if !label.is_empty() {
            c.execute("INSERT INTO energy_labels (home_id, start_ts, label) VALUES (?1, ?2, ?3)", params![home, start, label])?;
        }
        Ok(())
    }

    pub fn list_placements(&self, home: &str) -> Vec<Placement> {
        let c = self.conn.lock().unwrap();
        let Ok(mut stmt) = c.prepare("SELECT kind, key, level, x, y, angle, owner FROM placements WHERE home_id = ?1 ORDER BY kind, key") else {
            return Vec::new();
        };
        stmt.query_map(params![home], |r| {
            Ok(Placement { kind: r.get(0)?, key: r.get(1)?, level: r.get(2)?, x: r.get(3)?, y: r.get(4)?, angle: r.get(5)?, owner: r.get(6)? })
        })
        .map(|rows| rows.filter_map(Result::ok).collect())
        .unwrap_or_default()
    }

    pub fn save_placement(&self, home: &str, p: &Placement, now: i64) -> rusqlite::Result<()> {
        let c = self.conn.lock().unwrap();
        c.execute(
            "INSERT INTO placements (home_id, kind, key, level, x, y, angle, owner, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(home_id, kind, key) DO UPDATE SET level = excluded.level, x = excluded.x, y = excluded.y,
               angle = excluded.angle, owner = excluded.owner, updated_at = excluded.updated_at",
            params![home, p.kind, p.key, p.level, p.x, p.y, p.angle, p.owner, now],
        )?;
        Ok(())
    }

    pub fn delete_placement(&self, home: &str, kind: &str, key: &str) -> rusqlite::Result<()> {
        let c = self.conn.lock().unwrap();
        c.execute("DELETE FROM placements WHERE home_id = ?1 AND kind = ?2 AND key = ?3", params![home, kind, key])?;
        Ok(())
    }
}
