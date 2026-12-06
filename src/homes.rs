use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HomeRecord {
    pub id: String,
    pub name: String,
    pub city: String,
    pub lat: f64,
    pub lon: f64,
    pub tariff_provider: String, // "trv_greenalp" | "trv_edf" | "custom"
    pub power_kva: u32,
    pub enphase_ip: String,
    pub freebox_host: String,
    #[serde(default)]
    pub ha_url: String,
    #[serde(default, skip_serializing)]
    pub ha_token: String,
    pub created_at: i64,
    #[serde(default)]
    pub address: String,
    #[serde(default)]
    pub model: Option<crate::geo::HomeModel>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HomeMember {
    pub home_id: String,
    pub email: String,
    pub role: String, // "owner" | "admin" | "member"
    pub added_at: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct HomePublic {
    #[serde(flatten)]
    pub home: HomeRecord,
    pub my_role: String,
    pub members_count: usize,
    pub is_primary: bool,
    pub ha_configured: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct HomeCreateReq {
    pub name: String,
    pub city: Option<String>,
    #[serde(default)]
    pub address: Option<String>,
    pub tariff_provider: Option<String>,
    pub power_kva: Option<u32>,
    pub enphase_ip: Option<String>,
    pub freebox_host: Option<String>,
    pub ha_url: Option<String>,
    pub ha_token: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct HomeUpdateReq {
    pub name: Option<String>,
    pub city: Option<String>,
    pub tariff_provider: Option<String>,
    pub power_kva: Option<u32>,
    pub enphase_ip: Option<String>,
    pub freebox_host: Option<String>,
    pub ha_url: Option<String>,
    pub ha_token: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct HomeMemberUpdateReq {
    pub new_email: Option<String>,
    pub role: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct HomeMemberReq {
    pub email: String,
    pub role: Option<String>,
}

pub fn make_home_slug(name: &str) -> String {
    let mut slug: String = name
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    while slug.contains("--") {
        slug = slug.replace("--", "-");
    }
    slug = slug.trim_matches('-').to_string();
    if slug.is_empty() {
        slug = "maison".into();
    }
    slug
}

pub fn normalize_role(role: Option<&str>) -> String {
    match role.unwrap_or("member").trim().to_lowercase().as_str() {
        "owner" => "owner".into(),
        "admin" => "admin".into(),
        _ => "member".into(),
    }
}

pub fn can_manage(role: &str) -> bool {
    matches!(role, "owner" | "admin")
}


#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HomeInvite {
    pub token: String,
    pub home_id: String,
    pub home_name: String,
    pub city: String,
    pub email: String,
    pub role: String,
    pub invited_by: String,
    pub inviter_name: String,
    pub created_at: i64,
    pub accepted_at: Option<i64>,
}

pub fn inviter_display_name(email: &str) -> String {
    let local = email.split('@').next().unwrap_or("Propriétaire");
    let first = local.split(|c| c == '.' || c == '_' || c == '-').next().unwrap_or(local);
    let mut chars = first.chars();
    match chars.next() {
        Some(c) => c.to_uppercase().collect::<String>() + chars.as_str(),
        None => "Propriétaire".into(),
    }
}
