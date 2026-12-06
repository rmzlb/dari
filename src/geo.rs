//! Address → building model, from French open data published on the IGN Géoplateforme:
//! the national address base for geocoding and BD TOPO for footprints and heights.

use serde::{Deserialize, Serialize};
use std::time::Duration;

const GEOCODE_URL: &str = "https://data.geopf.fr/geocodage/search";
const WFS_URL: &str = "https://data.geopf.fr/wfs/ows";
const SEARCH_RADIUS_M: f64 = 60.0;
const NEIGHBOR_RADIUS_M: f64 = 45.0;
const MAX_NEIGHBORS: usize = 24;
const MAX_RING_POINTS: usize = 300;
const M_PER_DEG_LAT: f64 = 110_574.0;
const M_PER_DEG_LON_EQ: f64 = 111_320.0;

#[derive(Debug, Clone, Serialize)]
pub struct AddressPoint {
    pub label: String,
    pub city: String,
    pub lat: f64,
    pub lon: f64,
    pub score: f64,
}

/// A building outline in metres east/north of a reference point, counter-clockwise.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Building {
    pub ring: Vec<[f64; 2]>,
    pub height_m: f64,
    #[serde(default)]
    pub levels: Option<u32>,
    #[serde(default)]
    pub usage: String,
    #[serde(default)]
    pub area_m2: f64,
    #[serde(default)]
    pub dist_m: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct Lookup {
    pub point: AddressPoint,
    pub buildings: Vec<Building>,
    pub suggested: Option<usize>,
}

/// What the twin draws: the home building centred on its centroid, plus nearby context.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct HomeModel {
    pub ring: Vec<[f64; 2]>,
    pub height_m: f64,
    #[serde(default)]
    pub levels: Option<u32>,
    #[serde(default)]
    pub usage: String,
    #[serde(default)]
    pub neighbors: Vec<Building>,
    pub source: String,
}

pub async fn geocode(http: &reqwest::Client, address: &str) -> Result<AddressPoint, String> {
    let q = address.trim();
    if q.len() < 5 {
        return Err("Adresse trop courte.".into());
    }
    let resp = http
        .get(GEOCODE_URL)
        .query(&[("q", q), ("limit", "1")])
        .timeout(Duration::from_secs(8))
        .send()
        .await
        .map_err(|_| "Service d’adresses injoignable.".to_string())?;
    if !resp.status().is_success() {
        return Err(format!("Service d’adresses : HTTP {}", resp.status().as_u16()));
    }
    let v: serde_json::Value = resp.json().await.map_err(|_| "Réponse d’adresse illisible.".to_string())?;
    let f = v.pointer("/features/0").ok_or("Adresse introuvable.")?;
    let score = f.pointer("/properties/score").and_then(|x| x.as_f64()).unwrap_or(0.0);
    if score < 0.4 {
        return Err("Adresse trop imprécise.".into());
    }
    let coords = f.pointer("/geometry/coordinates").and_then(|c| c.as_array()).ok_or("Adresse sans position.")?;
    let (lon, lat) = (
        coords.first().and_then(|x| x.as_f64()).ok_or("Adresse sans position.")?,
        coords.get(1).and_then(|x| x.as_f64()).ok_or("Adresse sans position.")?,
    );
    let prop = |k: &str| f.pointer(&format!("/properties/{k}")).and_then(|s| s.as_str()).unwrap_or("").to_string();
    if prop("type") == "municipality" {
        return Err("Adresse trop imprécise : indiquez le numéro et la rue.".into());
    }
    Ok(AddressPoint { label: prop("label"), city: prop("city"), lat, lon, score })
}

pub async fn buildings_near(http: &reqwest::Client, lat: f64, lon: f64) -> Result<Vec<Building>, String> {
    let dlat = SEARCH_RADIUS_M / M_PER_DEG_LAT;
    let dlon = SEARCH_RADIUS_M / (M_PER_DEG_LON_EQ * lat.to_radians().cos());
    let bbox = format!("{},{},{},{},urn:ogc:def:crs:EPSG::4326", lat - dlat, lon - dlon, lat + dlat, lon + dlon);
    let resp = http
        .get(WFS_URL)
        .query(&[
            ("SERVICE", "WFS"),
            ("VERSION", "2.0.0"),
            ("REQUEST", "GetFeature"),
            ("TYPENAMES", "BDTOPO_V3:batiment"),
            ("OUTPUTFORMAT", "application/json"),
            ("COUNT", "80"),
            ("BBOX", bbox.as_str()),
        ])
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|_| "Base des bâtiments IGN injoignable.".to_string())?;
    if !resp.status().is_success() {
        return Err(format!("Base des bâtiments IGN : HTTP {}", resp.status().as_u16()));
    }
    let v: serde_json::Value = resp.json().await.map_err(|_| "Réponse IGN illisible.".to_string())?;
    let feats = v.get("features").and_then(|f| f.as_array()).cloned().unwrap_or_default();
    let mut out: Vec<Building> = feats.iter().filter_map(|f| parse_feature(f, lat, lon)).collect();
    out.sort_by(|a, b| a.dist_m.total_cmp(&b.dist_m).then(b.area_m2.total_cmp(&a.area_m2)));
    Ok(out)
}

pub async fn lookup(http: &reqwest::Client, address: &str) -> Result<Lookup, String> {
    let point = geocode(http, address).await?;
    let buildings = buildings_near(http, point.lat, point.lon).await?;
    let suggested = suggest(&buildings);
    Ok(Lookup { point, buildings, suggested })
}

/// Footprints below this are sheds, kiosks or substations, never the home itself.
const MIN_HOME_AREA_M2: f64 = 20.0;

/// The building containing the address point, else the closest residential one, else the closest.
pub fn suggest(buildings: &[Building]) -> Option<usize> {
    let main = |b: &Building| b.area_m2 >= MIN_HOME_AREA_M2;
    let near = |b: &Building| main(b) && b.dist_m <= 30.0;
    let residential = |b: &Building| b.usage.contains("Résidentiel");
    buildings
        .iter()
        .position(|b| main(b) && b.dist_m == 0.0)
        .or_else(|| buildings.iter().position(|b| near(b) && residential(b)))
        .or_else(|| buildings.iter().position(near))
}

/// Re-centres the chosen building on its centroid and keeps nearby buildings as context.
pub fn model_from(chosen: &Building, all: &[Building]) -> HomeModel {
    let (cx, cy) = centroid(&chosen.ring);
    let shift = |ring: &[[f64; 2]]| ring.iter().map(|p| [round2(p[0] - cx), round2(p[1] - cy)]).collect::<Vec<_>>();
    let neighbors = all
        .iter()
        .filter(|b| *b != chosen)
        .filter(|b| {
            let (x, y) = centroid(&b.ring);
            (x - cx).hypot(y - cy) <= NEIGHBOR_RADIUS_M
        })
        .take(MAX_NEIGHBORS)
        .map(|b| Building { ring: shift(&b.ring), height_m: b.height_m, levels: b.levels, usage: b.usage.clone(), area_m2: b.area_m2, dist_m: 0.0 })
        .collect();
    HomeModel {
        ring: shift(&chosen.ring),
        height_m: chosen.height_m,
        levels: chosen.levels,
        usage: chosen.usage.clone(),
        neighbors,
        source: "IGN BD TOPO".into(),
    }
}

/// Bounds-checks geometry sent back by the client before it is stored.
pub fn validate(b: &Building) -> Result<(), String> {
    let ok_ring = (3..=MAX_RING_POINTS).contains(&b.ring.len())
        && b.ring.iter().all(|p| p[0].is_finite() && p[1].is_finite() && p[0].abs() <= 400.0 && p[1].abs() <= 400.0);
    if !ok_ring || !(1.0..=350.0).contains(&b.height_m) {
        return Err("Géométrie du bâtiment invalide.".into());
    }
    Ok(())
}

fn parse_feature(f: &serde_json::Value, lat0: f64, lon0: f64) -> Option<Building> {
    let geom = f.get("geometry")?;
    let polys: Vec<&serde_json::Value> = match geom.get("type")?.as_str()? {
        "Polygon" => vec![geom.get("coordinates")?],
        "MultiPolygon" => geom.get("coordinates")?.as_array()?.iter().collect(),
        _ => return None,
    };
    let kx = M_PER_DEG_LON_EQ * lat0.to_radians().cos();
    let ring = polys
        .iter()
        .filter_map(|poly| {
            let outer = poly.as_array()?.first()?.as_array()?;
            let pts: Vec<[f64; 2]> = outer
                .iter()
                .filter_map(|c| {
                    let c = c.as_array()?;
                    Some([(c.first()?.as_f64()? - lon0) * kx, (c.get(1)?.as_f64()? - lat0) * M_PER_DEG_LAT])
                })
                .collect();
            Some(pts)
        })
        .max_by(|a, b| area(a).abs().total_cmp(&area(b).abs()))?;
    let ring = normalize_ring(ring)?;
    let p = f.get("properties")?;
    let levels = p.get("nombre_d_etages").and_then(|x| x.as_u64()).map(|x| x as u32).filter(|x| *x > 0);
    let height_m = p
        .get("hauteur")
        .and_then(|x| x.as_f64())
        .filter(|h| *h > 0.5)
        .or(levels.map(|l| l as f64 * 3.0))
        .unwrap_or(6.0);
    Some(Building {
        area_m2: round2(area(&ring)),
        dist_m: round2(distance_to_ring(&ring, 0.0, 0.0)),
        ring: ring.iter().map(|p| [round2(p[0]), round2(p[1])]).collect(),
        height_m: round2(height_m),
        levels,
        usage: p.get("usage_1").and_then(|s| s.as_str()).unwrap_or("").to_string(),
    })
}

/// Drops the closing point, simplifies, caps the size and orients counter-clockwise.
fn normalize_ring(mut ring: Vec<[f64; 2]>) -> Option<Vec<[f64; 2]>> {
    if ring.len() > 1 && ring.first() == ring.last() {
        ring.pop();
    }
    let mut closed = ring.clone();
    closed.push(ring[0]);
    let mut simple = douglas_peucker(&closed, 0.3);
    simple.pop();
    let mut ring = if simple.len() >= 3 { simple } else { ring };
    if ring.len() < 3 || ring.len() > MAX_RING_POINTS {
        return None;
    }
    if area(&ring) < 0.0 {
        ring.reverse();
    }
    Some(ring)
}

fn douglas_peucker(pts: &[[f64; 2]], tol: f64) -> Vec<[f64; 2]> {
    if pts.len() < 3 {
        return pts.to_vec();
    }
    let (a, b) = (pts[0], pts[pts.len() - 1]);
    let (mut idx, mut dmax) = (0, 0.0);
    for (i, p) in pts.iter().enumerate().take(pts.len() - 1).skip(1) {
        let d = segment_distance(*p, a, b);
        if d > dmax {
            idx = i;
            dmax = d;
        }
    }
    if dmax <= tol {
        return vec![a, b];
    }
    let mut left = douglas_peucker(&pts[..=idx], tol);
    left.pop();
    left.extend(douglas_peucker(&pts[idx..], tol));
    left
}

/// Signed shoelace area: positive when counter-clockwise.
fn area(ring: &[[f64; 2]]) -> f64 {
    let n = ring.len();
    (0..n).map(|i| {
        let (p, q) = (ring[i], ring[(i + 1) % n]);
        p[0] * q[1] - q[0] * p[1]
    }).sum::<f64>() / 2.0
}

fn centroid(ring: &[[f64; 2]]) -> (f64, f64) {
    let a = area(ring);
    if a.abs() < 1e-9 {
        let n = ring.len().max(1) as f64;
        return (ring.iter().map(|p| p[0]).sum::<f64>() / n, ring.iter().map(|p| p[1]).sum::<f64>() / n);
    }
    let n = ring.len();
    let (mut cx, mut cy) = (0.0, 0.0);
    for i in 0..n {
        let (p, q) = (ring[i], ring[(i + 1) % n]);
        let cross = p[0] * q[1] - q[0] * p[1];
        cx += (p[0] + q[0]) * cross;
        cy += (p[1] + q[1]) * cross;
    }
    (cx / (6.0 * a), cy / (6.0 * a))
}

fn contains(ring: &[[f64; 2]], x: f64, y: f64) -> bool {
    let n = ring.len();
    let mut inside = false;
    for i in 0..n {
        let (a, b) = (ring[i], ring[(i + n - 1) % n]);
        if (a[1] > y) != (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0] {
            inside = !inside;
        }
    }
    inside
}

fn segment_distance(p: [f64; 2], a: [f64; 2], b: [f64; 2]) -> f64 {
    let (dx, dy) = (b[0] - a[0], b[1] - a[1]);
    let len2 = dx * dx + dy * dy;
    let t = if len2 > 0.0 { (((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2).clamp(0.0, 1.0) } else { 0.0 };
    (p[0] - a[0] - t * dx).hypot(p[1] - a[1] - t * dy)
}

fn distance_to_ring(ring: &[[f64; 2]], x: f64, y: f64) -> f64 {
    if contains(ring, x, y) {
        return 0.0;
    }
    let n = ring.len();
    (0..n).map(|i| segment_distance([x, y], ring[i], ring[(i + 1) % n])).fold(f64::INFINITY, f64::min)
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rect(x0: f64, y0: f64, x1: f64, y1: f64, usage: &str) -> Building {
        let ring = vec![[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
        Building { area_m2: area(&ring), dist_m: distance_to_ring(&ring, 0.0, 0.0), ring, height_m: 6.0, levels: Some(2), usage: usage.into() }
    }

    #[test]
    fn ring_is_closed_simplified_and_counter_clockwise() {
        let cw = vec![[0.0, 0.0], [0.0, 5.0], [5.0, 5.05], [10.0, 5.0], [10.0, 0.0], [0.0, 0.0]];
        let r = normalize_ring(cw).unwrap();
        assert_eq!(r.len(), 4, "the nearly collinear point and the closing point are dropped");
        assert!(area(&r) > 0.0);
        assert!((area(&r) - 50.0).abs() < 0.5);
    }

    #[test]
    fn distance_is_zero_inside_and_positive_outside() {
        let r = vec![[-2.0, -2.0], [2.0, -2.0], [2.0, 2.0], [-2.0, 2.0]];
        assert_eq!(distance_to_ring(&r, 0.0, 0.0), 0.0);
        assert!((distance_to_ring(&r, 5.0, 0.0) - 3.0).abs() < 1e-9);
    }

    #[test]
    fn suggestion_prefers_containing_then_near_residential() {
        let shop = rect(3.0, -1.0, 8.0, 4.0, "Commercial et services");
        let house = rect(-12.0, -3.0, -6.0, 3.0, "Résidentiel");
        assert_eq!(suggest(&[shop.clone(), house.clone()]), Some(1), "near residential wins over a closer shop");
        let around = rect(-3.0, -3.0, 4.0, 4.0, "Indifférencié");
        assert_eq!(suggest(&[house.clone(), around]), Some(1), "the building containing the point wins");
        let shed = rect(1.0, 1.0, 3.0, 3.0, "Indifférencié");
        let block = rect(6.0, -10.0, 30.0, 10.0, "Indifférencié");
        assert_eq!(suggest(&[shed, block]), Some(1), "a tiny shed next to the point is never suggested");
        let far = rect(40.0, 40.0, 50.0, 50.0, "Résidentiel");
        assert_eq!(suggest(&[far]), None);
    }

    #[test]
    fn model_is_centred_and_keeps_close_neighbors_only() {
        let home = rect(10.0, 10.0, 20.0, 16.0, "Résidentiel");
        let close = rect(22.0, 10.0, 28.0, 16.0, "Résidentiel");
        let far = rect(120.0, 120.0, 130.0, 130.0, "Résidentiel");
        let m = model_from(&home, &[home.clone(), close, far]);
        let (cx, cy) = centroid(&m.ring);
        assert!(cx.abs() < 1e-6 && cy.abs() < 1e-6);
        assert_eq!(m.neighbors.len(), 1);
        assert!((m.neighbors[0].ring[0][0] - 7.0).abs() < 1e-9);
    }

    #[test]
    fn validation_rejects_out_of_range_geometry() {
        let mut b = rect(0.0, 0.0, 10.0, 10.0, "Résidentiel");
        assert!(validate(&b).is_ok());
        b.ring[0] = [f64::NAN, 0.0];
        assert!(validate(&b).is_err());
        let mut tall = rect(0.0, 0.0, 10.0, 10.0, "Résidentiel");
        tall.height_m = 9000.0;
        assert!(validate(&tall).is_err());
    }
}
