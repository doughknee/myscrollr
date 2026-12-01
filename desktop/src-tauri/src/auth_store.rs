//! OS-keyring-backed OAuth token storage and process-wide serialized refresh
//! (`SEC-4.1` / `M-P1-12` and `RES-M04` / `M-P1-18`).
//!
//! Design:
//! - Logto `access_token` and `refresh_token` are persisted in the OS secure
//!   credential store (`keyring`, service `"com.scrollr.desktop"`, entry
//!   `"oauth_tokens"`) and cached in a Rust `tokio::sync::RwLock`.
//! - Plaintext tokens are never written to `scrollr.json`. On first load, any
//!   legacy `scrollr:auth` entry containing `accessToken`/`refreshToken` is
//!   migrated into the keyring and scrubbed down to non-secret session metadata
//!   (`{ userSub, expiresAt, refreshedAt, signedIn: true, hasRefreshToken, tier }`).
//! - On headless Linux (where Secret Service is unavailable and `keyring`
//!   returns `NoStorageAccess` / `PlatformFailure`), we log a warning once and
//!   keep tokens in the in-memory `RwLock` so the session still runs without
//!   crashing or writing plaintext tokens back to disk.
//! - Refresh requests are serialized across ALL windows (`main`, `ticker`,
//!   `ticker-*`) by a single `tokio::sync::Mutex` in `AuthTokenStore`, and the
//!   `refresh_token` never crosses IPC back to any WebView.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
use tokio::sync::{Mutex, RwLock};

const KEYRING_SERVICE: &str = "com.scrollr.desktop";
const KEYRING_ENTRY: &str = "oauth_tokens";
const REFRESH_BUFFER_MS: i64 = 60_000;
const MIN_REFRESH_INTERVAL_MS: i64 = 5 * 60_000;
const FORCED_REFRESH_FLOOR_MS: i64 = 60_000;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StoredTokens {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub expires_at: i64,
    pub user_sub: Option<String>,
    pub refreshed_at: Option<i64>,
}

/// Safe session snapshot returned to WebViews. Deliberately omits `refresh_token`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionView {
    pub access_token: String,
    pub expires_at: i64,
    pub user_sub: Option<String>,
    pub refreshed_at: Option<i64>,
    pub has_refresh_token: bool,
}

impl From<&StoredTokens> for SessionView {
    fn from(t: &StoredTokens) -> Self {
        Self {
            access_token: t.access_token.clone(),
            expires_at: t.expires_at,
            user_sub: t.user_sub.clone(),
            refreshed_at: t.refreshed_at,
            has_refresh_token: t.refresh_token.as_deref().is_some_and(|s| !s.is_empty()),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum AuthRefreshResult {
    Ok { session: SessionView },
    InvalidGrant,
    TransientError { message: String },
    SignedOut,
}

#[derive(Debug)]
enum BackendError {
    NotFound,
    Unavailable(String),
}

trait TokenBackend: Send + Sync {
    fn read(&self) -> Result<StoredTokens, BackendError>;
    fn write(&self, tokens: &StoredTokens) -> Result<(), BackendError>;
    fn delete(&self) -> Result<(), BackendError>;
}

struct KeyringBackend;

impl TokenBackend for KeyringBackend {
    fn read(&self) -> Result<StoredTokens, BackendError> {
        let entry = keyring::Entry::new(KEYRING_SERVICE, KEYRING_ENTRY)
            .map_err(|e| BackendError::Unavailable(e.to_string()))?;
        match entry.get_password() {
            Ok(raw) => serde_json::from_str(&raw)
                .map_err(|e| BackendError::Unavailable(format!("corrupt keyring payload: {e}"))),
            Err(keyring::Error::NoEntry) => Err(BackendError::NotFound),
            Err(e) => Err(BackendError::Unavailable(e.to_string())),
        }
    }

    fn write(&self, tokens: &StoredTokens) -> Result<(), BackendError> {
        let entry = keyring::Entry::new(KEYRING_SERVICE, KEYRING_ENTRY)
            .map_err(|e| BackendError::Unavailable(e.to_string()))?;
        let raw = serde_json::to_string(tokens)
            .map_err(|e| BackendError::Unavailable(format!("serialize tokens: {e}")))?;
        entry
            .set_password(&raw)
            .map_err(|e| BackendError::Unavailable(e.to_string()))
    }

    fn delete(&self) -> Result<(), BackendError> {
        let entry = keyring::Entry::new(KEYRING_SERVICE, KEYRING_ENTRY)
            .map_err(|e| BackendError::Unavailable(e.to_string()))?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(BackendError::Unavailable(e.to_string())),
        }
    }
}

/// Process-wide managed state for OAuth tokens and refresh serialization.
pub struct AuthTokenStore {
    tokens: RwLock<Option<StoredTokens>>,
    loaded: Mutex<bool>,
    refresh_lock: Mutex<()>,
    generation: AtomicU64,
    keyring_warned: AtomicBool,
    backend: Arc<dyn TokenBackend>,
}

impl AuthTokenStore {
    pub fn new() -> Self {
        Self::with_backend(Arc::new(KeyringBackend))
    }

    fn with_backend(backend: Arc<dyn TokenBackend>) -> Self {
        Self {
            tokens: RwLock::new(None),
            loaded: Mutex::new(false),
            refresh_lock: Mutex::new(()),
            generation: AtomicU64::new(0),
            keyring_warned: AtomicBool::new(false),
            backend,
        }
    }

    fn warn_keyring_once(&self, action: &str, err: &str) {
        if !self.keyring_warned.swap(true, Ordering::Relaxed) {
            log::warn!(
                "[auth] OS keyring unavailable during {action} ({err}); falling back to in-memory session storage"
            );
        }
    }

    /// Ensure the in-memory cache has been hydrated from the OS keyring (or
    /// migrated from a legacy plaintext `scrollr.json` entry).
    pub async fn ensure_loaded(&self, app: Option<&AppHandle>) {
        let mut loaded = self.loaded.lock().await;
        if *loaded {
            return;
        }
        let backend = self.backend.clone();
        let read_result = tokio::task::spawn_blocking(move || backend.read()).await;
        match read_result {
            Ok(Ok(tokens)) => {
                *self.tokens.write().await = Some(tokens);
                if let Some(app) = app {
                    scrub_legacy_store_secrets(app);
                }
            }
            Ok(Err(BackendError::NotFound)) => {
                if let Some(app) = app {
                    if let Some(legacy) = migrate_legacy_store_tokens(app) {
                        let backend_write = self.backend.clone();
                        let legacy_clone = legacy.clone();
                        match tokio::task::spawn_blocking(move || backend_write.write(&legacy_clone))
                            .await
                        {
                            Ok(Ok(())) => {
                                log::info!("[auth] migrated legacy OAuth tokens to OS keyring");
                            }
                            Ok(Err(BackendError::Unavailable(e))) => {
                                self.warn_keyring_once("migration", &e);
                            }
                            Ok(Err(BackendError::NotFound)) => {}
                            Err(e) => self.warn_keyring_once("migration", &e.to_string()),
                        }
                        *self.tokens.write().await = Some(legacy);
                    }
                }
            }
            Ok(Err(BackendError::Unavailable(e))) => {
                self.warn_keyring_once("load", &e);
                if let Some(app) = app {
                    if let Some(legacy) = migrate_legacy_store_tokens(app) {
                        *self.tokens.write().await = Some(legacy);
                    }
                }
            }
            Err(e) => {
                self.warn_keyring_once("load", &e.to_string());
            }
        }
        *loaded = true;
    }

    pub async fn save(&self, tokens: StoredTokens) {
        let mut loaded = self.loaded.lock().await;
        *loaded = true;
        drop(loaded);

        self.generation.fetch_add(1, Ordering::SeqCst);
        let backend = self.backend.clone();
        let to_store = tokens.clone();
        match tokio::task::spawn_blocking(move || backend.write(&to_store)).await {
            Ok(Ok(())) => {}
            Ok(Err(BackendError::Unavailable(e))) => self.warn_keyring_once("save", &e),
            Ok(Err(BackendError::NotFound)) => {}
            Err(e) => self.warn_keyring_once("save", &e.to_string()),
        }
        *self.tokens.write().await = Some(tokens);
    }

    pub async fn clear(&self) {
        let mut loaded = self.loaded.lock().await;
        *loaded = true;
        drop(loaded);

        self.generation.fetch_add(1, Ordering::SeqCst);
        *self.tokens.write().await = None;
        let backend = self.backend.clone();
        match tokio::task::spawn_blocking(move || backend.delete()).await {
            Ok(Ok(())) => {}
            Ok(Err(BackendError::Unavailable(e))) => self.warn_keyring_once("clear", &e),
            Ok(Err(BackendError::NotFound)) => {}
            Err(e) => self.warn_keyring_once("clear", &e.to_string()),
        }
    }

    pub async fn get_session(&self, app: Option<&AppHandle>) -> Option<SessionView> {
        self.ensure_loaded(app).await;
        let guard = self.tokens.read().await;
        guard.as_ref().map(SessionView::from)
    }

    /// Process-wide serialized refresh. Only one caller may refresh at a time;
    /// concurrent callers wait on `refresh_lock` and immediately receive the
    /// rotated token without spending a second refresh call.
    pub async fn refresh_tokens_inner(
        &self,
        app: Option<&AppHandle>,
        validated_api_base: &str,
        refused_token: Option<&str>,
        force_refresh: bool,
    ) -> AuthRefreshResult {
        self.ensure_loaded(app).await;
        let _guard = self.refresh_lock.lock().await;

        let gen = self.generation.load(Ordering::SeqCst);
        let current = match self.tokens.read().await.clone() {
            Some(t) => t,
            None => return AuthRefreshResult::SignedOut,
        };

        let now = now_ms();
        let mut effective_force = force_refresh;
        if effective_force {
            if let Some(refused) = refused_token {
                if current.access_token != refused {
                    // Another window already rotated past the refused token.
                    effective_force = false;
                } else if let Some(refreshed_at) = current.refreshed_at {
                    let age = now - refreshed_at;
                    if (0..FORCED_REFRESH_FLOOR_MS).contains(&age) {
                        return AuthRefreshResult::Ok {
                            session: SessionView::from(&current),
                        };
                    }
                }
            }
        }

        if !effective_force && looks_fresh(&current, now) {
            return AuthRefreshResult::Ok {
                session: SessionView::from(&current),
            };
        }

        let Some(refresh_token) = current
            .refresh_token
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(String::from)
        else {
            self.clear().await;
            return AuthRefreshResult::InvalidGrant;
        };

        let client = match reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(15))
            .build()
        {
            Ok(c) => c,
            Err(e) => {
                return AuthRefreshResult::TransientError {
                    message: format!("http client: {e}"),
                };
            }
        };

        let url = format!("{validated_api_base}/extension/token/refresh");
        let payload = serde_json::json!({ "refresh_token": refresh_token });
        let body_bytes = match serde_json::to_vec(&payload) {
            Ok(b) => b,
            Err(e) => {
                return AuthRefreshResult::TransientError {
                    message: format!("encode refresh payload: {e}"),
                };
            }
        };

        let response = match client
            .post(&url)
            .header("Content-Type", "application/json")
            .header("User-Agent", user_agent())
            .body(body_bytes)
            .send()
            .await
        {
            Ok(res) => res,
            Err(e) => {
                return AuthRefreshResult::TransientError {
                    message: format!("network error: {e}"),
                };
            }
        };

        // Re-check whether a sign-out or new sign-in occurred while the request was in flight.
        if self.generation.load(Ordering::SeqCst) != gen {
            return AuthRefreshResult::SignedOut;
        }

        let status = response.status();
        let text = response.text().await.unwrap_or_default();

        if !status.is_success() {
            let capped = if text.chars().count() > 400 {
                let prefix: String = text.chars().take(400).collect();
                format!("{prefix}…")
            } else {
                text
            };
            if matches!(status.as_u16(), 400 | 401) && capped.contains("invalid_grant") {
                if self.generation.load(Ordering::SeqCst) == gen {
                    self.clear().await;
                }
                return AuthRefreshResult::InvalidGrant;
            }
            return AuthRefreshResult::TransientError {
                message: if capped.is_empty() {
                    format!("Token refresh failed: {}", status.as_u16())
                } else {
                    format!("Token refresh failed: {} {}", status.as_u16(), capped)
                },
            };
        }

        #[derive(Deserialize)]
        struct TokenResponse {
            access_token: String,
            refresh_token: Option<String>,
            #[serde(default = "default_expires_in")]
            expires_in: i64,
        }
        fn default_expires_in() -> i64 {
            3600
        }

        let token_res = match serde_json::from_str::<TokenResponse>(&text) {
            Ok(r) if !r.access_token.is_empty() => r,
            Ok(_) => {
                return AuthRefreshResult::TransientError {
                    message: "empty access_token in refresh response".into(),
                };
            }
            Err(e) => {
                return AuthRefreshResult::TransientError {
                    message: format!("invalid refresh JSON: {e}"),
                };
            }
        };

        // Final generation check before persisting rotated tokens.
        if self.generation.load(Ordering::SeqCst) != gen {
            return AuthRefreshResult::SignedOut;
        }

        let refreshed_at = now_ms();
        let claims = decode_jwt_payload(&token_res.access_token);
        let expires_at = claims
            .as_ref()
            .and_then(|c| c.get("exp").and_then(|v| v.as_i64()))
            .map(|exp| exp * 1000)
            .unwrap_or_else(|| refreshed_at + token_res.expires_in * 1000);
        let user_sub = claims
            .as_ref()
            .and_then(|c| c.get("sub").and_then(|v| v.as_str()).map(String::from))
            .or(current.user_sub);

        let updated = StoredTokens {
            access_token: token_res.access_token,
            refresh_token: token_res.refresh_token,
            expires_at,
            user_sub,
            refreshed_at: Some(refreshed_at),
        };

        let backend = self.backend.clone();
        let to_store = updated.clone();
        match tokio::task::spawn_blocking(move || backend.write(&to_store)).await {
            Ok(Ok(())) => {}
            Ok(Err(BackendError::Unavailable(e))) => self.warn_keyring_once("refresh save", &e),
            Ok(Err(BackendError::NotFound)) => {}
            Err(e) => self.warn_keyring_once("refresh save", &e.to_string()),
        }
        *self.tokens.write().await = Some(updated.clone());

        AuthRefreshResult::Ok {
            session: SessionView::from(&updated),
        }
    }
}

fn just_refreshed(tokens: &StoredTokens, now: i64) -> bool {
    let Some(refreshed_at) = tokens.refreshed_at else {
        return false;
    };
    let age = now - refreshed_at;
    (0..MIN_REFRESH_INTERVAL_MS).contains(&age)
}

fn looks_fresh(tokens: &StoredTokens, now: i64) -> bool {
    tokens.expires_at - now > REFRESH_BUFFER_MS || just_refreshed(tokens, now)
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn user_agent() -> String {
    let os = match std::env::consts::OS {
        "macos" => "macos",
        "windows" => "windows",
        _ => "linux",
    };
    format!("Scrollr/{} ({os})", env!("CARGO_PKG_VERSION"))
}

/// Read an access token and expiry for internal Rust consumers (`sse.rs`, `presence.rs`).
pub(crate) async fn get_internal_session(app: &AppHandle) -> Option<SessionView> {
    if let Some(store) = app.try_state::<AuthTokenStore>() {
        return store.get_session(Some(app)).await;
    }
    None
}

/// Extract non-secret tier string from JWT `roles` claim for metadata hydration.
fn extract_tier_from_jwt(jwt: &str) -> &'static str {
    let Some(payload) = decode_jwt_payload(jwt) else {
        return "free";
    };
    let Some(roles) = payload.get("roles").and_then(|v| v.as_array()) else {
        return "free";
    };
    let has = |name: &str| roles.iter().any(|r| r.as_str() == Some(name));
    if has("super_user") {
        "super_user"
    } else if has("uplink_ultimate") {
        "uplink_ultimate"
    } else if has("uplink_pro") {
        "uplink_pro"
    } else if has("uplink") {
        "uplink"
    } else {
        "free"
    }
}

/// Build the token-free metadata JSON kept in `scrollr.json` under `scrollr:auth`.
pub(crate) fn metadata_json(tokens: &StoredTokens) -> serde_json::Value {
    let mut obj = serde_json::Map::new();
    obj.insert("userSub".into(), serde_json::json!(tokens.user_sub));
    obj.insert("expiresAt".into(), serde_json::json!(tokens.expires_at));
    if let Some(r) = tokens.refreshed_at {
        obj.insert("refreshedAt".into(), serde_json::json!(r));
    }
    obj.insert("signedIn".into(), serde_json::json!(true));
    obj.insert(
        "hasRefreshToken".into(),
        serde_json::json!(tokens
            .refresh_token
            .as_deref()
            .is_some_and(|s| !s.is_empty())),
    );
    obj.insert(
        "tier".into(),
        serde_json::json!(extract_tier_from_jwt(&tokens.access_token)),
    );
    serde_json::Value::Object(obj)
}

/// Migrate legacy plaintext `scrollr:auth` tokens from `scrollr.json`, replacing
/// the store entry with token-free session metadata.
fn migrate_legacy_store_tokens(app: &AppHandle) -> Option<StoredTokens> {
    use tauri_plugin_store::StoreExt;
    let store = app.store("scrollr.json").ok()?;
    let auth = store.get("scrollr:auth")?;
    let access_token = auth
        .get("accessToken")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(String::from)?;
    let refresh_token = auth
        .get("refreshToken")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(String::from);
    let expires_at = auth.get("expiresAt").and_then(|v| v.as_i64()).unwrap_or(0);
    let user_sub = auth
        .get("userSub")
        .and_then(|v| v.as_str())
        .map(String::from);
    let refreshed_at = auth.get("refreshedAt").and_then(|v| v.as_i64());

    let tokens = StoredTokens {
        access_token,
        refresh_token,
        expires_at,
        user_sub,
        refreshed_at,
    };

    // Scrub plaintext secrets from scrollr.json while preserving non-secret metadata.
    store.set("scrollr:auth", metadata_json(&tokens));
    let _ = store.save();
    Some(tokens)
}

/// If the keyring already holds tokens, ensure any leftover plaintext fields
/// in `scrollr.json` are scrubbed too.
fn scrub_legacy_store_secrets(app: &AppHandle) {
    use tauri_plugin_store::StoreExt;
    let Ok(store) = app.store("scrollr.json") else {
        return;
    };
    let Some(mut auth) = store.get("scrollr:auth") else {
        return;
    };
    if let Some(obj) = auth.as_object_mut() {
        let had_access = obj.remove("accessToken").is_some();
        let had_refresh = obj.remove("refreshToken").is_some();
        if had_access || had_refresh {
            obj.entry("signedIn".to_string())
                .or_insert(serde_json::json!(true));
            store.set("scrollr:auth", auth);
            let _ = store.save();
        }
    }
}

/// Decode a base64url-encoded JWT payload segment into a JSON Value without
/// pulling in an extra crate dependency.
fn decode_jwt_payload(jwt: &str) -> Option<serde_json::Value> {
    let payload_b64 = jwt.split('.').nth(1)?;
    let bytes = decode_base64url(payload_b64)?;
    serde_json::from_slice(&bytes).ok()
}

fn decode_base64url(input: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(input.len() * 3 / 4);
    let mut buf: u32 = 0;
    let mut bits: u8 = 0;
    for b in input.bytes() {
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'-' | b'+' => 62,
            b'_' | b'/' => 63,
            b'=' => break,
            _ => return None,
        };
        buf = (buf << 6) | u32::from(val);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xff) as u8);
        }
    }
    Some(out)
}

// ── Tauri IPC commands ────────────────────────────────────────────────────

#[tauri::command]
pub async fn auth_save_tokens(
    window: tauri::Window,
    state: tauri::State<'_, AuthTokenStore>,
    tokens: StoredTokens,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("auth_save_tokens is only available in the main window".into());
    }
    if tokens.access_token.is_empty() {
        return Err("access_token must not be empty".into());
    }
    state.save(tokens).await;
    Ok(())
}

#[tauri::command]
pub async fn auth_clear_tokens(state: tauri::State<'_, AuthTokenStore>) -> Result<(), String> {
    state.clear().await;
    Ok(())
}

#[tauri::command]
pub async fn auth_get_session(
    app: AppHandle,
    state: tauri::State<'_, AuthTokenStore>,
) -> Result<Option<SessionView>, String> {
    Ok(state.get_session(Some(&app)).await)
}

#[tauri::command]
pub async fn auth_refresh_tokens(
    app: AppHandle,
    state: tauri::State<'_, AuthTokenStore>,
    api_base: String,
    refused_token: Option<String>,
    force_refresh: bool,
) -> Result<AuthRefreshResult, String> {
    let validated = crate::api_origin::validate_api_base(&api_base)?;
    Ok(state
        .refresh_tokens_inner(
            Some(&app),
            &validated,
            refused_token.as_deref(),
            force_refresh,
        )
        .await)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::atomic::AtomicUsize;

    struct MemoryBackend {
        slot: std::sync::Mutex<Option<StoredTokens>>,
        fail_unavailable: AtomicBool,
    }

    impl MemoryBackend {
        fn new() -> Self {
            Self {
                slot: std::sync::Mutex::new(None),
                fail_unavailable: AtomicBool::new(false),
            }
        }
    }

    impl TokenBackend for MemoryBackend {
        fn read(&self) -> Result<StoredTokens, BackendError> {
            if self.fail_unavailable.load(Ordering::Relaxed) {
                return Err(BackendError::Unavailable("headless linux".into()));
            }
            self.slot
                .lock()
                .unwrap()
                .clone()
                .ok_or(BackendError::NotFound)
        }

        fn write(&self, tokens: &StoredTokens) -> Result<(), BackendError> {
            if self.fail_unavailable.load(Ordering::Relaxed) {
                return Err(BackendError::Unavailable("headless linux".into()));
            }
            *self.slot.lock().unwrap() = Some(tokens.clone());
            Ok(())
        }

        fn delete(&self) -> Result<(), BackendError> {
            if self.fail_unavailable.load(Ordering::Relaxed) {
                return Err(BackendError::Unavailable("headless linux".into()));
            }
            *self.slot.lock().unwrap() = None;
            Ok(())
        }
    }

    fn make_jwt(payload_json: &str) -> String {
        fn b64url(data: &[u8]) -> String {
            const TABLE: &[u8] =
                b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
            let mut out = String::new();
            let mut i = 0;
            while i < data.len() {
                let b0 = data[i];
                let b1 = if i + 1 < data.len() { data[i + 1] } else { 0 };
                let b2 = if i + 2 < data.len() { data[i + 2] } else { 0 };
                out.push(TABLE[(b0 >> 2) as usize] as char);
                out.push(TABLE[(((b0 & 3) << 4) | (b1 >> 4)) as usize] as char);
                if i + 1 < data.len() {
                    out.push(TABLE[(((b1 & 0x0f) << 2) | (b2 >> 6)) as usize] as char);
                }
                if i + 2 < data.len() {
                    out.push(TABLE[(b2 & 0x3f) as usize] as char);
                }
                i += 3;
            }
            out
        }
        format!(
            "{}.{}.sig",
            b64url(br#"{"alg":"none"}"#),
            b64url(payload_json.as_bytes())
        )
    }

    #[test]
    fn session_view_and_metadata_never_expose_refresh_token() {
        let jwt = make_jwt(r#"{"sub":"u-1","roles":["uplink_pro"]}"#);
        let tokens = StoredTokens {
            access_token: jwt.clone(),
            refresh_token: Some("super-secret-refresh-token".into()),
            expires_at: now_ms() + 3_600_000,
            user_sub: Some("u-1".into()),
            refreshed_at: Some(now_ms()),
        };

        let view = SessionView::from(&tokens);
        let view_json = serde_json::to_string(&view).unwrap();
        assert!(!view_json.contains("super-secret-refresh-token"));
        assert!(!view_json.contains("refreshToken"));
        assert!(view.has_refresh_token);

        let meta = metadata_json(&tokens);
        let meta_str = meta.to_string();
        assert!(!meta_str.contains("super-secret-refresh-token"));
        assert!(!meta_str.contains(&jwt));
        assert_eq!(meta["signedIn"], true);
        assert_eq!(meta["tier"], "uplink_pro");
        assert_eq!(meta["hasRefreshToken"], true);
    }

    #[test]
    fn headless_keyring_failure_falls_back_to_memory_without_crashing() {
        tauri::async_runtime::block_on(async {
            let backend = Arc::new(MemoryBackend::new());
            backend.fail_unavailable.store(true, Ordering::Relaxed);
            let store = AuthTokenStore::with_backend(backend);

            let tokens = StoredTokens {
                access_token: "tok-1".into(),
                refresh_token: Some("rt-1".into()),
                expires_at: now_ms() + 3_600_000,
                user_sub: Some("u-1".into()),
                refreshed_at: Some(now_ms()),
            };
            store.save(tokens).await;
            let session = store.get_session(None).await.unwrap();
            assert_eq!(session.access_token, "tok-1");
            assert!(session.has_refresh_token);

            store.clear().await;
            assert!(store.get_session(None).await.is_none());
        });
    }

    #[test]
    fn concurrent_refreshes_are_serialized_by_mutex_and_only_hit_server_once() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_clone = hits.clone();
        let fresh_exp = (now_ms() / 1000) + 3600;
        let fresh_jwt = make_jwt(&format!(r#"{{"sub":"u-1","exp":{fresh_exp}}}"#));
        let fresh_jwt_srv = fresh_jwt.clone();

        let srv = std::thread::spawn(move || {
            listener.set_nonblocking(false).unwrap();
            let (mut stream, _) = listener.accept().unwrap();
            hits_clone.fetch_add(1, Ordering::SeqCst);
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf);
            std::thread::sleep(Duration::from_millis(80));
            let body = serde_json::json!({
                "access_token": fresh_jwt_srv,
                "refresh_token": "rt-2",
                "expires_in": 3600,
                "token_type": "Bearer"
            })
            .to_string();
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = stream.write_all(resp.as_bytes());
        });

        tauri::async_runtime::block_on(async {
            let backend = Arc::new(MemoryBackend::new());
            let store = Arc::new(AuthTokenStore::with_backend(backend));
            store
                .save(StoredTokens {
                    access_token: "expired-tok".into(),
                    refresh_token: Some("rt-1".into()),
                    expires_at: now_ms() - 10_000,
                    user_sub: Some("u-1".into()),
                    refreshed_at: None,
                })
                .await;

            let base = format!("http://{addr}");
            let mut tasks = Vec::new();
            for _ in 0..5 {
                let s = store.clone();
                let b = base.clone();
                tasks.push(tokio::spawn(async move {
                    s.refresh_tokens_inner(None, &b, Some("expired-tok"), true)
                        .await
                }));
            }

            for t in tasks {
                let res = t.await.unwrap();
                match res {
                    AuthRefreshResult::Ok { session } => {
                        assert_eq!(session.access_token, fresh_jwt);
                    }
                    other => panic!("expected Ok, got {other:?}"),
                }
            }

            assert_eq!(hits.load(Ordering::SeqCst), 1);
        });
        srv.join().unwrap();
    }

    #[test]
    fn invalid_grant_clears_tokens_but_429_preserves_them() {
        let spawn_responder = |status: u16, body: &'static str| {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = listener.local_addr().unwrap();
            let handle = std::thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                let mut buf = [0u8; 4096];
                let _ = stream.read(&mut buf);
                let resp = format!(
                    "HTTP/1.1 {status} ERR\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
            });
            (format!("http://{addr}"), handle)
        };

        tauri::async_runtime::block_on(async {
            let backend = Arc::new(MemoryBackend::new());
            let store = AuthTokenStore::with_backend(backend);
            store
                .save(StoredTokens {
                    access_token: "tok".into(),
                    refresh_token: Some("rt".into()),
                    expires_at: now_ms() - 10_000,
                    user_sub: Some("u-1".into()),
                    refreshed_at: None,
                })
                .await;

            // 429 must keep tokens intact
            let (url_429, h1) = spawn_responder(429, r#"{"error":"too_many_requests"}"#);
            let res = store.refresh_tokens_inner(None, &url_429, None, true).await;
            assert!(matches!(res, AuthRefreshResult::TransientError { .. }));
            assert!(store.get_session(None).await.is_some());
            h1.join().unwrap();

            // 400 invalid_grant must clear tokens
            let (url_400, h2) =
                spawn_responder(400, r#"{"error":"invalid_grant","error_description":"revoked"}"#);
            let res = store.refresh_tokens_inner(None, &url_400, None, true).await;
            assert_eq!(res, AuthRefreshResult::InvalidGrant);
            assert!(store.get_session(None).await.is_none());
            h2.join().unwrap();
        });
    }

    #[test]
    fn forced_refresh_floor_skips_logto_when_recently_refreshed() {
        tauri::async_runtime::block_on(async {
            let backend = Arc::new(MemoryBackend::new());
            let store = AuthTokenStore::with_backend(backend);
            store
                .save(StoredTokens {
                    access_token: "just-issued".into(),
                    refresh_token: Some("rt".into()),
                    expires_at: now_ms() + 3_600_000,
                    user_sub: Some("u-1".into()),
                    refreshed_at: Some(now_ms()),
                })
                .await;

            // Unreachable URL proves no HTTP call is attempted when within the 60s floor.
            let res = store
                .refresh_tokens_inner(None, "http://127.0.0.1:1", Some("just-issued"), true)
                .await;
            match res {
                AuthRefreshResult::Ok { session } => {
                    assert_eq!(session.access_token, "just-issued");
                }
                other => panic!("expected floor short-circuit, got {other:?}"),
            }
        });
    }
}
