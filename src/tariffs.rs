use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::time::Duration;
use tracing::{info, warn};

const CRE_BASE_URL: &str = "https://www.cre.fr/fileadmin/Documents/Open_data/Marches_de_detail/Option_Base.csv";
const CRE_HPHC_URL: &str = "https://www.cre.fr/fileadmin/Documents/Open_data/Marches_de_detail/Option_HPHC.csv";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PowerTariff {
    pub kva: u32,
    pub base_ttc: f64,
    pub base_sub_year_ttc: f64,
    pub hp_ttc: f64,
    pub hc_ttc: f64,
    pub hphc_sub_year_ttc: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreTariffCatalog {
    pub source: String,
    pub effective_date: String,
    pub synced_at: i64,
    pub live_open_data: bool,
    pub powers: Vec<PowerTariff>,
}

fn parse_fr_f64(s: &str) -> Option<f64> {
    s.trim().replace(',', ".").parse::<f64>().ok()
}

pub fn default_catalog() -> CreTariffCatalog {
    // Official CRE TRV (GEG / GreenAlp / EDF) effective 01/08/2026 fallback
    let powers = [3u32, 6, 9, 12, 15]
        .into_iter()
        .map(|kva| {
            let (base_ttc, sub_b, sub_h) = match kva {
                3 => (0.2001, 145.76, 145.76),
                6 => (0.2001, 190.81, 193.00),
                9 => (0.1985, 239.84, 241.00),
                12 => (0.1985, 286.86, 288.00),
                _ => (0.1985, 330.57, 330.57),
            };
            PowerTariff {
                kva,
                base_ttc,
                base_sub_year_ttc: sub_b,
                hp_ttc: 0.2142,
                hc_ttc: 0.1589,
                hphc_sub_year_ttc: sub_h,
            }
        })
        .collect();

    CreTariffCatalog {
        source: "CRE Open Data · TRV (GEG / GreenAlp / EDF)".into(),
        effective_date: "01/08/2026".into(),
        synced_at: chrono::Utc::now().timestamp(),
        live_open_data: false,
        powers,
    }
}

pub async fn fetch_cre_tariffs(client: &reqwest::Client) -> CreTariffCatalog {
    let mut base_map: BTreeMap<u32, (f64, f64, String)> = BTreeMap::new();
    let mut hphc_map: BTreeMap<u32, (f64, f64, f64, String)> = BTreeMap::new();
    let mut effective_date = String::from("01/08/2026");

    if let Ok(resp) = client.get(CRE_BASE_URL).timeout(Duration::from_secs(10)).send().await {
        if resp.status().is_success() {
            if let Ok(text) = resp.text().await {
                for line in text.lines().skip(1) {
                    let cols: Vec<&str> = line.split(';').collect();
                    if cols.len() >= 7 && cols[1].trim().is_empty() {
                        if let (Ok(kva), Some(sub), Some(var)) = (
                            cols[2].trim().parse::<u32>(),
                            parse_fr_f64(cols[4]),
                            parse_fr_f64(cols[6]),
                        ) {
                            effective_date = cols[0].trim().to_string();
                            base_map.insert(kva, (var, (sub * 100.0).round() / 100.0, effective_date.clone()));
                        }
                    }
                }
            }
        }
    }

    if let Ok(resp) = client.get(CRE_HPHC_URL).timeout(Duration::from_secs(10)).send().await {
        if resp.status().is_success() {
            if let Ok(text) = resp.text().await {
                for line in text.lines().skip(1) {
                    let cols: Vec<&str> = line.split(';').collect();
                    if cols.len() >= 9 && cols[1].trim().is_empty() {
                        if let (Ok(kva), Some(sub), Some(hc), Some(hp)) = (
                            cols[2].trim().parse::<u32>(),
                            parse_fr_f64(cols[4]),
                            parse_fr_f64(cols[6]),
                            parse_fr_f64(cols[8]),
                        ) {
                            effective_date = cols[0].trim().to_string();
                            hphc_map.insert(kva, (hp, hc, (sub * 100.0).round() / 100.0, effective_date.clone()));
                        }
                    }
                }
            }
        }
    }

    if base_map.is_empty() && hphc_map.is_empty() {
        warn!("CRE Open Data CSV unreachable, using built-in 2026 TRV fallback");
        return default_catalog();
    }

    let mut powers = Vec::new();
    for kva in [3u32, 6, 9, 12, 15, 18, 24, 30, 36] {
        let b = base_map.get(&kva);
        let h = hphc_map.get(&kva);
        if b.is_none() && h.is_none() {
            continue;
        }
        let (base_ttc, base_sub) = b.map(|x| (x.0, x.1)).unwrap_or((0.1985, 190.81));
        let (hp_ttc, hc_ttc, hphc_sub) = h.map(|x| (x.0, x.1, x.2)).unwrap_or((0.2142, 0.1589, base_sub));
        powers.push(PowerTariff {
            kva,
            base_ttc,
            base_sub_year_ttc: base_sub,
            hp_ttc,
            hc_ttc,
            hphc_sub_year_ttc: hphc_sub,
        });
    }

    info!("CRE Open Data TRV synced: {} power tiers (effective {})", powers.len(), effective_date);
    CreTariffCatalog {
        source: "CRE Open Data · TRV officiel (GEG / GreenAlp / EDF)".into(),
        effective_date,
        synced_at: chrono::Utc::now().timestamp(),
        live_open_data: true,
        powers,
    }
}
