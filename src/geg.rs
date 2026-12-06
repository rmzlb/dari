use chrono::NaiveDate;
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
pub struct ImportRequest {
    pub csv: Option<String>,
    pub periods: Option<Vec<Period>>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Period {
    pub start_date: String,
    pub end_date: String,
    pub consumption_kwh: f64,
}

impl ImportRequest {
    pub fn into_periods(self) -> Result<Vec<Period>, String> {
        let mut periods = match (self.csv, self.periods) {
            (Some(csv), None) => parse_csv(&csv)?,
            (None, Some(periods)) => periods,
            _ => return Err("Indiquez un seul format : csv ou periods.".into()),
        };
        if periods.is_empty() {
            return Err("Aucun relevé à importer.".into());
        }
        for (index, period) in periods.iter().enumerate() {
            if !valid_date(&period.start_date)
                || !valid_date(&period.end_date)
                || period.start_date >= period.end_date
                || !period.consumption_kwh.is_finite()
                || period.consumption_kwh < 0.0
            {
                return Err(format!("Relevé {} invalide. Dates AAAA-MM-JJ croissantes et consommation positive ou nulle attendues.", index + 1));
            }
        }
        periods.sort_by(|a, b| a.start_date.cmp(&b.start_date));
        if periods.windows(2).any(|p| p[0].end_date > p[1].start_date) {
            return Err("Les périodes fournies se chevauchent.".into());
        }
        Ok(periods)
    }
}

fn valid_date(value: &str) -> bool {
    value.len() == 10 && NaiveDate::parse_from_str(value, "%Y-%m-%d")
        .is_ok_and(|date| date.to_string() == value)
}

fn parse_csv(csv: &str) -> Result<Vec<Period>, String> {
    let mut lines = csv.trim_start_matches('\u{feff}').lines().enumerate();
    let header = "Date de relève début;Date de relève fin;Consommation période (kWh)";
    if lines.next().map(|(_, line)| line.trim()) != Some(header) {
        return Err("En-tête inattendu. Utilisez le CSV des relevés GEG par période.".into());
    }

    let mut periods = Vec::new();
    for (index, line) in lines.filter(|(_, line)| !line.trim().is_empty()) {
        let invalid = || format!("Ligne {} invalide. Deux dates et une consommation en kWh attendues.", index + 1);
        let columns: Vec<_> = line.split(';').map(str::trim).collect();
        let [start, end, consumption] = columns.as_slice() else {
            return Err(invalid());
        };
        let kwh = consumption.replace(',', ".").parse::<f64>().map_err(|_| invalid())?;
        periods.push(Period {
            start_date: start.to_string(),
            end_date: end.to_string(),
            consumption_kwh: kwh,
        });
    }
    Ok(periods)
}
