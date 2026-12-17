//! Native Apple Push Notification service (APNs HTTP/2 + ES256 JWT) & signed short-lived media URLs.
//! Zero third-party push brokers (no Firebase / OneSignal): Dari pushes directly from Rust to Apple APNs.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use chrono::Utc;
use hmac::{Hmac, Mac};
use p256::ecdsa::{signature::Signer, Signature, SigningKey};
use p256::pkcs8::DecodePrivateKey;
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tracing::{info, warn};

use crate::config::SecretConfig;
use crate::db::PushDevice;

type HmacSha256 = Hmac<Sha256>;

const APNS_PROD_HOST: &str = "https://api.push.apple.com";
const APNS_SANDBOX_HOST: &str = "https://api.sandbox.push.apple.com";
const JWT_TTL_SECS: i64 = 45 * 60; // Apple allows up to 60 min; refresh every 45 min
const MEDIA_TOKEN_TTL_SECS: i64 = 10 * 60; // 10 min signed image link for iOS NotificationServiceExtension

#[derive(Debug, Clone)]
pub struct ApnsConfig {
    pub key_path: PathBuf,
    pub key_id: String,
    pub team_id: String,
    pub bundle_id: String,
    pub public_base_url: String,
}

impl ApnsConfig {
    pub fn from_secrets(sec: &SecretConfig, config_dir: &Path) -> Option<Self> {
        let key_id = std::env::var("DARI_APNS_KEY_ID")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| sec.apns_key_id.trim().to_string());
        let team_id = std::env::var("DARI_APNS_TEAM_ID")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| sec.apns_team_id.trim().to_string());
        let bundle_id = std::env::var("DARI_APNS_BUNDLE_ID")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| sec.apns_bundle_id.trim().to_string());
        let key_raw = std::env::var("DARI_APNS_KEY_PATH")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| sec.apns_key_path.trim().to_string());
        let public_base_url = std::env::var("DARI_PUBLIC_URL")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| sec.public_base_url.trim().to_string())
            .trim_end_matches('/')
            .to_string();

        if key_id.is_empty() || team_id.is_empty() || bundle_id.is_empty() {
            return None;
        }
        let key_path = if key_raw.is_empty() {
            config_dir.join("apns.p8")
        } else {
            let p = PathBuf::from(&key_raw);
            if p.is_absolute() { p } else { config_dir.join(p) }
        };
        if !key_path.exists() {
            return None;
        }
        Some(Self {
            key_path,
            key_id,
            team_id,
            bundle_id,
            public_base_url,
        })
    }
}

#[derive(Debug, Clone)]
pub struct PushAlert {
    pub home_id: String,
    pub home_name: String,
    pub notification_id: i64,
    pub category: String,
    pub severity: String,
    pub title: String,
    pub subtitle: String,
    pub body: String,
    pub entity_id: Option<String>,
    pub has_image: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct PushSendReport {
    pub configured: bool,
    pub attempted: usize,
    pub sent: usize,
    pub failed: usize,
    pub stale_removed: usize,
    pub errors: Vec<String>,
    #[serde(skip)]
    pub env_fixes: Vec<(String, String)>,
}

struct CachedJwt {
    fingerprint: String,
    token: String,
    issued_at: i64,
}

pub struct PushClient {
    http: reqwest::Client,
    jwt_cache: Mutex<Option<CachedJwt>>,
}

impl PushClient {
    pub fn new() -> Self {
        let http = reqwest::Client::builder()
            .http2_prior_knowledge()
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            http,
            jwt_cache: Mutex::new(None),
        }
    }

    fn bearer_jwt(&self, cfg: &ApnsConfig) -> Result<String, String> {
        let now = Utc::now().timestamp();
        let fp = format!("{}:{}:{}", cfg.team_id, cfg.key_id, cfg.key_path.display());
        if let Ok(guard) = self.jwt_cache.lock() {
            if let Some(ref c) = *guard {
                if c.fingerprint == fp && now - c.issued_at < JWT_TTL_SECS {
                    return Ok(c.token.clone());
                }
            }
        }
        let pem = std::fs::read_to_string(&cfg.key_path)
            .map_err(|e| format!("Lecture clé APNs {}: {e}", cfg.key_path.display()))?;
        let token = build_apns_jwt(&pem, &cfg.key_id, &cfg.team_id, now)?;
        if let Ok(mut guard) = self.jwt_cache.lock() {
            *guard = Some(CachedJwt {
                fingerprint: fp,
                token: token.clone(),
                issued_at: now,
            });
        }
        Ok(token)
    }

    /// Sends an APNs alert to the provided iOS devices and returns (report, stale_tokens_to_delete).
    pub async fn send_alert(
        &self,
        cfg: &ApnsConfig,
        media_secret: &str,
        devices: &[(PushDevice, usize)],
        alert: &PushAlert,
    ) -> (PushSendReport, Vec<String>) {
        let mut report = PushSendReport {
            configured: true,
            attempted: devices.len(),
            sent: 0,
            failed: 0,
            stale_removed: 0,
            errors: Vec::new(),
            env_fixes: Vec::new(),
        };
        let mut stale = Vec::new();
        if devices.is_empty() {
            return (report, stale);
        }

        let jwt = match self.bearer_jwt(cfg) {
            Ok(t) => t,
            Err(e) => {
                report.failed = devices.len();
                report.errors.push(e);
                return (report, stale);
            }
        };

        let is_doorbell = alert.category == "doorbell"
            || alert.title.to_lowercase().contains("sonnette");
        let target_url = if is_doorbell {
            if let Some(ref eid) = alert.entity_id {
                let slug = eid.trim_start_matches("camera.");
                if !slug.is_empty() && alert.notification_id > 0 {
                    format!("/#cameras/{slug}?event={}", alert.notification_id)
                } else if !slug.is_empty() {
                    format!("/#cameras/{slug}")
                } else {
                    format!("/#cameras?event={}", alert.notification_id)
                }
            } else {
                "/#cameras".to_string()
            }
        } else if alert.category == "camera" && alert.notification_id > 0 {
            format!("/#cameras?event={}", alert.notification_id)
        } else if alert.category == "network" {
            "/#network".to_string()
        } else if alert.category == "energy" {
            "/#energy".to_string()
        } else {
            "/#notifs".to_string()
        };

        let image_url = if alert.has_image && !cfg.public_base_url.is_empty() && !media_secret.is_empty() {
            let tok = sign_media_token(
                media_secret,
                &alert.home_id,
                alert.notification_id,
                Utc::now().timestamp() + MEDIA_TOKEN_TTL_SECS,
            );
            Some(format!("{}/api/push-media/{tok}", cfg.public_base_url))
        } else {
            None
        };

        let thread_id = match &alert.entity_id {
            Some(eid) if !eid.is_empty() => format!("{}:{eid}", alert.home_id),
            _ => format!("{}:{}", alert.home_id, alert.category),
        };
        let collapse_id = if alert.notification_id > 0 {
            format!("dari-{}-{}", alert.home_id, alert.notification_id)
        } else {
            format!("dari-test-{}", Utc::now().timestamp())
        };
        let interruption = if is_doorbell || alert.severity == "alert" { "time-sensitive" } else { "active" };

        for (dev, badge) in devices {
            if dev.platform != "ios" {
                continue;
            }
            let host = if dev.apns_env == "sandbox" { APNS_SANDBOX_HOST } else { APNS_PROD_HOST };
            let url = format!("{host}/3/device/{}", dev.token);
            let mut dari_meta = serde_json::json!({
                "home_id": alert.home_id,
                "home_name": alert.home_name,
                "event_id": alert.notification_id,
                "category": alert.category,
                "url": target_url,
            });
            if let Some(ref img) = image_url {
                dari_meta["image_url"] = serde_json::Value::String(img.clone());
            }

            let payload = serde_json::json!({
                "aps": {
                    "alert": {
                        "title": clamp_str(&alert.title, 110),
                        "subtitle": clamp_str(&alert.subtitle, 90),
                        "body": clamp_str(&alert.body, 220),
                    },
                    "sound": "default",
                    "badge": (*badge).min(999),
                    "mutable-content": 1,
                    "thread-id": clamp_str(&thread_id, 64),
                    "interruption-level": interruption,
                    "category": if is_doorbell { "DARI_DOORBELL" } else if alert.category == "camera" { "DARI_CAMERA" } else { "DARI_ALERT" },
                },
                "dari": dari_meta,
            });

            let resp = self
                .http
                .post(&url)
                .header("authorization", format!("bearer {jwt}"))
                .header("apns-topic", &cfg.bundle_id)
                .header("apns-push-type", "alert")
                .header("apns-priority", "10")
                .header("apns-collapse-id", clamp_str(&collapse_id, 64))
                .json(&payload)
                .send()
                .await;

            match resp {
                Ok(r) if r.status().is_success() => {
                    report.sent += 1;
                }
                Ok(r) => {
                    let st = r.status().as_u16();
                    let body = r.text().await.unwrap_or_default();
                    let reason = serde_json::from_str::<ApnsErrorBody>(&body)
                        .ok()
                        .map(|e| e.reason)
                        .unwrap_or(body);

                    // Auto-fallback between sandbox & production on BadDeviceToken (e.g. dev-signed Release builds).
                    if st == 400 && (reason == "BadDeviceToken" || reason == "DeviceTokenNotForTopic") {
                        let (alt_env, alt_host) = if dev.apns_env == "sandbox" {
                            ("production", APNS_PROD_HOST)
                        } else {
                            ("sandbox", APNS_SANDBOX_HOST)
                        };
                        let alt_url = format!("{alt_host}/3/device/{}", dev.token);
                        if let Ok(r2) = self
                            .http
                            .post(&alt_url)
                            .header("authorization", format!("bearer {jwt}"))
                            .header("apns-topic", &cfg.bundle_id)
                            .header("apns-push-type", "alert")
                            .header("apns-priority", "10")
                            .header("apns-collapse-id", clamp_str(&collapse_id, 64))
                            .json(&payload)
                            .send()
                            .await
                        {
                            if r2.status().is_success() {
                                report.sent += 1;
                                report.env_fixes.push((dev.token.clone(), alt_env.to_string()));
                                info!(
                                    "APNs auto-switched env {} -> {} for device {}",
                                    dev.apns_env,
                                    alt_env,
                                    &dev.token[..dev.token.len().min(10)]
                                );
                                continue;
                            }
                        }
                    }

                    report.failed += 1;
                    warn!("APNs rejected ({st}) for env={}: {reason}", dev.apns_env);
                    if st == 410 || reason == "Unregistered" || reason == "BadDeviceToken" {
                        stale.push(dev.token.clone());
                    } else if report.errors.len() < 4 {
                        report.errors.push(format!("APNs {st}: {reason}"));
                    }
                }
                Err(e) => {
                    report.failed += 1;
                    warn!("APNs network error: {e}");
                    if report.errors.len() < 4 {
                        report.errors.push(format!("Réseau APNs: {e}"));
                    }
                }
            }
        }
        report.stale_removed = stale.len();
        if report.sent > 0 {
            info!(
                "APNs push sent ({}/{}) [{}] #{} {}",
                report.sent, report.attempted, alert.home_id, alert.notification_id, alert.title
            );
        }
        (report, stale)
    }

    /// Silent badge update when notifications are read on another device.
    pub async fn sync_badge(&self, cfg: &ApnsConfig, devices: &[(PushDevice, usize)]) -> Vec<String> {
        let mut stale = Vec::new();
        if devices.is_empty() {
            return stale;
        }
        let Ok(jwt) = self.bearer_jwt(cfg) else {
            return stale;
        };
        for (dev, badge) in devices {
            if dev.platform != "ios" {
                continue;
            }
            let host = if dev.apns_env == "sandbox" { APNS_SANDBOX_HOST } else { APNS_PROD_HOST };
            let url = format!("{host}/3/device/{}", dev.token);
            let payload = serde_json::json!({
                "aps": {
                    "badge": (*badge).min(999),
                    "content-available": 1,
                }
            });
            if let Ok(r) = self
                .http
                .post(&url)
                .header("authorization", format!("bearer {jwt}"))
                .header("apns-topic", &cfg.bundle_id)
                .header("apns-push-type", "background")
                .header("apns-priority", "5")
                .json(&payload)
                .send()
                .await
            {
                if r.status().as_u16() == 410 {
                    stale.push(dev.token.clone());
                }
            }
        }
        stale
    }
}

#[derive(Deserialize)]
struct ApnsErrorBody {
    reason: String,
}

fn clamp_str(s: &str, max_chars: usize) -> String {
    let trimmed = s.trim();
    if trimmed.chars().count() <= max_chars {
        trimmed.to_string()
    } else {
        let mut out: String = trimmed.chars().take(max_chars.saturating_sub(1)).collect();
        out.push('…');
        out
    }
}

/// Builds a valid Apple APNs ES256 JWT (IEEE P1363 64-byte raw `r || s` signature).
pub fn build_apns_jwt(pkcs8_pem: &str, key_id: &str, team_id: &str, iat: i64) -> Result<String, String> {
    let signing_key = SigningKey::from_pkcs8_pem(pkcs8_pem.trim())
        .map_err(|e| format!("Clé privée APNs .p8 invalide (PKCS#8 ES256 attendu): {e}"))?;
    let header = serde_json::json!({ "alg": "ES256", "kid": key_id });
    let claims = serde_json::json!({ "iss": team_id, "iat": iat });
    let h_b64 = URL_SAFE_NO_PAD.encode(header.to_string().as_bytes());
    let c_b64 = URL_SAFE_NO_PAD.encode(claims.to_string().as_bytes());
    let signing_input = format!("{h_b64}.{c_b64}");
    let sig: Signature = signing_key.sign(signing_input.as_bytes());
    let s_b64 = URL_SAFE_NO_PAD.encode(sig.to_bytes());
    Ok(format!("{signing_input}.{s_b64}"))
}

/// Signs a short-lived token authorizing `GET /api/push-media/{token}` for one notification image.
pub fn sign_media_token(secret: &str, home_id: &str, notification_id: i64, exp: i64) -> String {
    let payload = format!("{home_id}:{notification_id}:{exp}");
    let payload_b64 = URL_SAFE_NO_PAD.encode(payload.as_bytes());
    let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).expect("HMAC accepts any key length");
    mac.update(payload_b64.as_bytes());
    let sig = URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
    format!("{payload_b64}.{sig}")
}

/// Verifies a signed media token in constant time and checks expiry. Returns `(home_id, notification_id)`.
pub fn verify_media_token(secret: &str, token: &str, now_ts: i64) -> Option<(String, i64)> {
    if secret.is_empty() {
        return None;
    }
    let (payload_b64, sig_b64) = token.split_once('.')?;
    let sig_bytes = URL_SAFE_NO_PAD.decode(sig_b64).ok()?;
    let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).ok()?;
    mac.update(payload_b64.as_bytes());
    mac.verify_slice(&sig_bytes).ok()?;

    let payload_raw = URL_SAFE_NO_PAD.decode(payload_b64).ok()?;
    let payload = std::str::from_utf8(&payload_raw).ok()?;
    let mut parts = payload.splitn(3, ':');
    let home_id = parts.next()?.to_string();
    let nid: i64 = parts.next()?.parse().ok()?;
    let exp: i64 = parts.next()?.parse().ok()?;
    if home_id.is_empty() || nid <= 0 || exp < now_ts {
        return None;
    }
    Some((home_id, nid))
}

/// Ensures `push_media_secret` exists in `SecretConfig` (generates 32 random hex bytes once if empty).
pub fn ensure_media_secret(sec: &mut SecretConfig) -> bool {
    if sec.push_media_secret.len() >= 32 {
        return false;
    }
    let mut bytes = [0u8; 32];
    if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
        use std::io::Read;
        let _ = f.read_exact(&mut bytes);
    } else {
        // Portable fallback using system time + pid entropy
        let seed = format!("{:?}-{}", std::time::SystemTime::now(), std::process::id());
        let mut mac = HmacSha256::new_from_slice(b"dari-push-media-seed").expect("hmac");
        mac.update(seed.as_bytes());
        bytes.copy_from_slice(&mac.finalize().into_bytes());
    }
    sec.push_media_secret = hex::encode(bytes);
    true
}

/// Validates an Apple APNs hex device token (64..256 lowercase/uppercase hex chars).
pub fn normalize_device_token(raw: &str) -> Option<String> {
    let clean: String = raw
        .trim()
        .chars()
        .filter(|c| !matches!(c, ' ' | '<' | '>' | '-'))
        .collect();
    if clean.len() < 32 || clean.len() > 256 || !clean.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    Some(clean.to_lowercase())
}

#[cfg(test)]
mod tests {
    use super::*;
    use p256::ecdsa::{signature::Verifier, VerifyingKey};
    use p256::pkcs8::EncodePrivateKey;

    #[test]
    fn media_token_roundtrip_and_tamper_rejection() {
        let secret = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let now = 1_800_000_000;
        let tok = sign_media_token(secret, "bulle", 42, now + 600);
        assert_eq!(verify_media_token(secret, &tok, now), Some(("bulle".to_string(), 42)));
        assert_eq!(verify_media_token(secret, &tok, now + 601), None);
        assert_eq!(verify_media_token("wrong-secret", &tok, now), None);
        let tampered = format!("{tok}x");
        assert_eq!(verify_media_token(secret, &tampered, now), None);
    }

    #[test]
    fn apns_jwt_es256_verifies_raw_64b_signature() {
        // Deterministic test key (never used in production)
        let sk = SigningKey::from_slice(&[7u8; 32]).unwrap();
        let pem = sk.to_pkcs8_pem(p256::pkcs8::LineEnding::LF).unwrap();
        let jwt = build_apns_jwt(&pem, "KEY1234567", "TEAM123456", 1_800_000_000).unwrap();
        let parts: Vec<&str> = jwt.split('.').collect();
        assert_eq!(parts.len(), 3);
        let sig_bytes = URL_SAFE_NO_PAD.decode(parts[2]).unwrap();
        assert_eq!(sig_bytes.len(), 64);
        let sig = Signature::from_slice(&sig_bytes).unwrap();
        let vk = VerifyingKey::from(&sk);
        vk.verify(format!("{}.{}", parts[0], parts[1]).as_bytes(), &sig).unwrap();
    }

    #[test]
    fn device_token_validation() {
        let valid = "0123456789abcdef".repeat(4);
        assert_eq!(normalize_device_token(&format!("<{}>", valid.to_uppercase())), Some(valid));
        assert_eq!(normalize_device_token("not-hex!"), None);
        assert_eq!(normalize_device_token("abcd"), None);
    }
}
