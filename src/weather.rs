use serde::{Deserialize, Serialize};
use std::time::Duration;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct WeatherData {
    pub city: String,
    pub lat: f64,
    pub lon: f64,
    pub temp_c: Option<f64>,
    pub feels_like_c: Option<f64>,
    pub humidity_pct: Option<f64>,
    pub wind_kmh: Option<f64>,
    pub cloud_pct: Option<f64>,
    pub solar_wm2: Option<f64>,
    pub weather_code: Option<i64>,
    pub condition: String,
    pub is_day: bool,
    pub min_c: Option<f64>,
    pub max_c: Option<f64>,
    pub precip_mm: Option<f64>,
    pub model: String,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GeoResult {
    pub name: String,
    pub lat: f64,
    pub lon: f64,
    pub admin1: Option<String>,
    pub country: Option<String>,
}

pub fn wmo_label_fr(code: i64) -> &'static str {
    match code {
        0 => "Ciel dégagé",
        1 => "Peu nuageux",
        2 => "Partiellement nuageux",
        3 => "Couvert",
        45 | 48 => "Brouillard",
        51 | 53 | 55 => "Bruine",
        56 | 57 => "Bruine verglaçante",
        61 => "Pluie faible",
        63 => "Pluie modérée",
        65 => "Pluie forte",
        66 | 67 => "Pluie verglaçante",
        71 | 73 | 75 | 77 => "Neige",
        80 | 81 | 82 => "Averses",
        85 | 86 => "Averses de neige",
        95 | 96 | 99 => "Orage",
        _ => "Variable",
    }
}

pub async fn fetch_weather(client: &reqwest::Client, city: &str, lat: f64, lon: f64) -> Option<WeatherData> {
    let url = format!(
        "https://api.open-meteo.com/v1/forecast?latitude={lat:.4}&longitude={lon:.4}&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,cloud_cover,shortwave_radiation,is_day&daily=temperature_2m_max,temperature_2m_min,precipitation_sum&models=meteofrance_seamless&timezone=Europe/Paris&forecast_days=1"
    );
    let resp = client
        .get(&url)
        .timeout(Duration::from_secs(8))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let v: serde_json::Value = resp.json().await.ok()?;
    let cur = v.get("current")?;
    let code = cur.get("weather_code").and_then(|x| x.as_i64()).unwrap_or(0);
    let daily = v.get("daily");

    Some(WeatherData {
        city: city.to_string(),
        lat,
        lon,
        temp_c: cur.get("temperature_2m").and_then(|x| x.as_f64()),
        feels_like_c: cur.get("apparent_temperature").and_then(|x| x.as_f64()),
        humidity_pct: cur.get("relative_humidity_2m").and_then(|x| x.as_f64()),
        wind_kmh: cur.get("wind_speed_10m").and_then(|x| x.as_f64()),
        cloud_pct: cur.get("cloud_cover").and_then(|x| x.as_f64()),
        solar_wm2: cur.get("shortwave_radiation").and_then(|x| x.as_f64()),
        weather_code: Some(code),
        condition: wmo_label_fr(code).to_string(),
        is_day: cur.get("is_day").and_then(|x| x.as_i64()).unwrap_or(1) == 1,
        min_c: daily.and_then(|d| d.pointer("/temperature_2m_min/0")).and_then(|x| x.as_f64()),
        max_c: daily.and_then(|d| d.pointer("/temperature_2m_max/0")).and_then(|x| x.as_f64()),
        precip_mm: daily.and_then(|d| d.pointer("/precipitation_sum/0")).and_then(|x| x.as_f64()),
        model: "Météo-France AROME".into(),
        updated_at: chrono::Utc::now().timestamp(),
    })
}

pub async fn geocode_city(client: &reqwest::Client, query: &str) -> Option<GeoResult> {
    let q = query.trim();
    if q.is_empty() {
        return None;
    }
    let resp = client
        .get("https://geocoding-api.open-meteo.com/v1/search")
        .query(&[("name", q), ("count", "1"), ("language", "fr"), ("format", "json")])
        .timeout(Duration::from_secs(6))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let v: serde_json::Value = resp.json().await.ok()?;
    let first = v.pointer("/results/0")?;
    Some(GeoResult {
        name: first.get("name").and_then(|s| s.as_str()).unwrap_or(q).to_string(),
        lat: first.get("latitude").and_then(|x| x.as_f64())?,
        lon: first.get("longitude").and_then(|x| x.as_f64())?,
        admin1: first.get("admin1").and_then(|s| s.as_str()).map(String::from),
        country: first.get("country").and_then(|s| s.as_str()).map(String::from),
    })
}
