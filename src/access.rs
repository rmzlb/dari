use crate::config::SecretConfig;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::Duration;
use tracing::info;

#[derive(Debug, Clone, Serialize)]
pub struct AccessEmailsResponse {
    pub configured: bool,
    pub policy_name: String,
    pub session_duration: String,
    pub current_user: Option<String>,
    pub emails: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct EmailAddReq {
    pub email: String,
}

fn policy_url(sec: &SecretConfig) -> Result<String, String> {
    if sec.cf_api_token.trim().is_empty()
        || sec.cf_account_id.trim().is_empty()
        || sec.cf_access_app_id.trim().is_empty()
        || sec.cf_access_policy_id.trim().is_empty()
    {
        return Err("Cloudflare Access API non configurée sur le serveur.".into());
    }
    Ok(format!(
        "https://api.cloudflare.com/client/v4/accounts/{}/access/apps/{}/policies/{}",
        sec.cf_account_id.trim(),
        sec.cf_access_app_id.trim(),
        sec.cf_access_policy_id.trim()
    ))
}

fn normalize_email(raw: &str) -> Result<String, String> {
    let e = raw.trim().to_lowercase();
    let parts: Vec<&str> = e.split('@').collect();
    if parts.len() != 2
        || parts[0].is_empty()
        || parts[1].len() < 4
        || !parts[1].contains('.')
        || e.chars().any(|c| c.is_whitespace())
    {
        return Err("Adresse email invalide.".into());
    }
    Ok(e)
}

async fn fetch_raw_policy(client: &reqwest::Client, sec: &SecretConfig) -> Result<Value, String> {
    let url = policy_url(sec)?;
    let resp = client
        .get(&url)
        .bearer_auth(sec.cf_api_token.trim())
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map_err(|e| format!("Erreur réseau Cloudflare: {e}"))?;

    let status = resp.status();
    let v: Value = resp
        .json()
        .await
        .map_err(|e| format!("Réponse Cloudflare invalide: {e}"))?;

    if !status.is_success() || v.get("success").and_then(|b| b.as_bool()) != Some(true) {
        let msg = v
            .pointer("/errors/0/message")
            .and_then(|s| s.as_str())
            .unwrap_or("Erreur API Cloudflare Access");
        return Err(format!("Cloudflare ({status}): {msg}"));
    }
    v.get("result")
        .cloned()
        .ok_or_else(|| "Réponse Cloudflare sans résultat.".into())
}

fn extract_emails(policy: &Value) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(arr) = policy.get("include").and_then(|v| v.as_array()) {
        for rule in arr {
            if let Some(em) = rule.pointer("/email/email").and_then(|s| s.as_str()) {
                let norm = em.trim().to_lowercase();
                if !norm.is_empty() && !out.contains(&norm) {
                    out.push(norm);
                }
            }
        }
    }
    out.sort();
    out
}

fn build_response(policy: &Value, current_user: Option<String>) -> AccessEmailsResponse {
    AccessEmailsResponse {
        configured: true,
        policy_name: policy
            .get("name")
            .and_then(|s| s.as_str())
            .unwrap_or("Famille Maison")
            .to_string(),
        session_duration: policy
            .get("session_duration")
            .and_then(|s| s.as_str())
            .unwrap_or("720h")
            .to_string(),
        current_user,
        emails: extract_emails(policy),
    }
}

async fn update_policy_emails(
    client: &reqwest::Client,
    sec: &SecretConfig,
    existing: &Value,
    new_emails: &[String],
) -> Result<Value, String> {
    let url = policy_url(sec)?;

    // Keep any non-email include rules untouched, then add all email rules
    let mut include_rules: Vec<Value> = existing
        .get("include")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter(|r| r.pointer("/email/email").is_none())
                .cloned()
                .collect()
        })
        .unwrap_or_default();

    for em in new_emails {
        include_rules.push(json!({ "email": { "email": em } }));
    }

    let mut body = json!({
        "name": existing.get("name").and_then(|s| s.as_str()).unwrap_or("Famille Maison"),
        "decision": existing.get("decision").and_then(|s| s.as_str()).unwrap_or("allow"),
        "precedence": existing.get("precedence").and_then(|n| n.as_i64()).unwrap_or(1),
        "include": include_rules,
        "exclude": existing.get("exclude").cloned().unwrap_or_else(|| json!([])),
        "require": existing.get("require").cloned().unwrap_or_else(|| json!([])),
    });

    if let Some(sd) = existing.get("session_duration").and_then(|s| s.as_str()) {
        body["session_duration"] = json!(sd);
    }

    let resp = client
        .put(&url)
        .bearer_auth(sec.cf_api_token.trim())
        .json(&body)
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map_err(|e| format!("Erreur réseau Cloudflare: {e}"))?;

    let status = resp.status();
    let v: Value = resp
        .json()
        .await
        .map_err(|e| format!("Réponse Cloudflare invalide: {e}"))?;

    if !status.is_success() || v.get("success").and_then(|b| b.as_bool()) != Some(true) {
        let msg = v
            .pointer("/errors/0/message")
            .and_then(|s| s.as_str())
            .unwrap_or("Impossible de mettre à jour la politique Cloudflare");
        return Err(format!("Cloudflare ({status}): {msg}"));
    }

    v.get("result")
        .cloned()
        .ok_or_else(|| "Réponse Cloudflare sans résultat.".into())
}

pub async fn list_emails(
    client: &reqwest::Client,
    sec: &SecretConfig,
    current_user: Option<String>,
) -> Result<AccessEmailsResponse, String> {
    if policy_url(sec).is_err() {
        return Ok(AccessEmailsResponse {
            configured: false,
            policy_name: String::new(),
            session_duration: "720h".into(),
            current_user,
            emails: Vec::new(),
        });
    }
    let policy = fetch_raw_policy(client, sec).await?;
    Ok(build_response(&policy, current_user))
}

pub async fn add_email(
    client: &reqwest::Client,
    sec: &SecretConfig,
    raw_email: &str,
    current_user: Option<String>,
) -> Result<AccessEmailsResponse, String> {
    let email = normalize_email(raw_email)?;
    let policy = fetch_raw_policy(client, sec).await?;
    let mut emails = extract_emails(&policy);
    if emails.contains(&email) {
        return Ok(build_response(&policy, current_user));
    }
    emails.push(email.clone());
    emails.sort();
    let updated = update_policy_emails(client, sec, &policy, &emails).await?;
    info!("Cloudflare Access email added: {}", email);
    Ok(build_response(&updated, current_user))
}

pub async fn remove_email(
    client: &reqwest::Client,
    sec: &SecretConfig,
    raw_email: &str,
    current_user: Option<String>,
) -> Result<AccessEmailsResponse, String> {
    let email = normalize_email(raw_email)?;
    if let Some(ref cur) = current_user {
        if cur.trim().to_lowercase() == email {
            return Err("Impossible de retirer votre propre email actif (protection anti-verrouillage).".into());
        }
    }
    let policy = fetch_raw_policy(client, sec).await?;
    let mut emails = extract_emails(&policy);
    if !emails.contains(&email) {
        return Ok(build_response(&policy, current_user));
    }
    if emails.len() <= 1 {
        return Err("Impossible de supprimer le dernier email autorisé.".into());
    }
    emails.retain(|e| e != &email);
    let updated = update_policy_emails(client, sec, &policy, &emails).await?;
    info!("Cloudflare Access email removed: {}", email);
    Ok(build_response(&updated, current_user))
}
