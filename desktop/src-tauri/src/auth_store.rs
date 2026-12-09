//! OS-keyring-backed OAuth token storage and process-wide serialized refresh
//! (`SEC-4.1` / `M-P1-12` and `RES-M04` / `M-P1-18`).
//!
//! Design:
//! - Logto `access_token` and `refresh_token` are persisted in the OS secure
//!   credential store (`keyring`, service `"com.scrollr.desktop"`) and cached in
//!   a Rust `tokio::sync::RwLock`. Windows Credential Manager caps a secret at
//!   2,560 bytes, so they live in two entries: `"oauth_refresh"` (refresh token
//!   + metadata, always tiny) and `"oauth_access"` (the raw access token, kept
//!   in memory only when it is too big). The old single `"oauth_tokens"` entry
//!   is read as a fallback and removed on the next write.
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
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager};
use tokio::sync::{Mutex, RwLock};

const KEYRING_SERVICE: &str = "com.scrollr.desktop";
const ENTRY_REFRESH: &str = "oauth_refresh";
const ENTRY_ACCESS: &str = "oauth_access";
const ENTRY_LEGACY: &str = "oauth_tokens";
/// Longest access token written to its own entry (Windows: 2,560 bytes of UTF-16).
const MAX_ACCESS_CHARS: usize = 1200;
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

/// Named secret slots; `OsSlots` is the OS keyring, tests use a map.
trait Slots: Send + Sync {
    fn get(&self, name: &str) -> Result<Option<String>, String>;
    fn set(&self, name: &str, value: &str) -> Result<(), String>;
    fn remove(&self, name: &str) -> Result<(), String>;
}

struct OsSlots;

impl OsSlots {
    fn entry(name: &str) -> Result<keyring::Entry, String> {
        keyring::Entry::new(KEYRING_SERVICE, name).map_err(|e| e.to_string())
    }
}

impl Slots for OsSlots {
    fn get(&self, name: &str) -> Result<Option<String>, String> {
        match Self::entry(name)?.get_password() {
            Ok(v) => Ok(Some(v)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }

    fn set(&self, name: &str, value: &str) -> Result<(), String> {
        Self::entry(name)?.set_password(value).map_err(|e| e.to_string())
    }

    fn remove(&self, name: &str) -> Result<(), String> {
        match Self::entry(name)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }
}

/// The small half of the session: everything except the access token.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RefreshBlob {
    refresh_token: Option<String>,
    user_sub: Option<String>,
    expires_at: i64,
    refreshed_at: Option<i64>,
    /// Short SHA-256 hex digest binding `ENTRY_ACCESS` to this `RefreshBlob`
    /// so a stale or mismatched access slot is detected and discarded on read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    access_hash: Option<String>,
}

/// 128-bit (32 hex char) SHA-256 prefix of an access token for `RefreshBlob` binding.
fn access_token_hash(token: &str) -> String {
    use std::fmt::Write as _;
    let digest = Sha256::digest(token.as_bytes());
    let mut hex = String::with_capacity(32);
    for b in &digest[..16] {
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

struct SplitBackend<S: Slots> {
    slots: S,
}

type KeyringBackend = SplitBackend<OsSlots>;

impl<S: Slots> SplitBackend<S> {
    fn unavailable(e: impl std::fmt::Display) -> BackendError {
        BackendError::Unavailable(e.to_string())
    }
}

impl<S: Slots> TokenBackend for SplitBackend<S> {
    fn read(&self) -> Result<StoredTokens, BackendError> {
        let Some(raw) = self.slots.get(ENTRY_REFRESH).map_err(Self::unavailable)? else {
            // Fall back to the single-entry layout and migrate it.
            let Some(raw) = self.slots.get(ENTRY_LEGACY).map_err(Self::unavailable)? else {
                return Err(BackendError::NotFound);
            };
            let tokens: StoredTokens = serde_json::from_str(&raw)
                .map_err(|e| Self::unavailable(format!("corrupt keyring payload: {e}")))?;
            let _ = self.write(&tokens); // write() drops the legacy entry on success
            return Ok(tokens);
        };
        let blob: RefreshBlob = serde_json::from_str(&raw)
            .map_err(|e| Self::unavailable(format!("corrupt keyring payload: {e}")))?;
        let mut access = self
            .slots
            .get(ENTRY_ACCESS)
            .ok()
            .flatten()
            .unwrap_or_default();
        if !access.is_empty() {
            if let Some(expected) = blob.access_hash.as_deref() {
                if access_token_hash(&access) != expected {
                    log::warn!(
                        "[auth] discarding mismatched keyring access token; forcing refresh"
                    );
                    access.clear();
                }
            }
        }
        // No stored (or matching) access token: report it expired so the first caller refreshes.
        let have_access = !access.is_empty();
        Ok(StoredTokens {
            access_token: access,
            refresh_token: blob.refresh_token,
            expires_at: if have_access { blob.expires_at } else { 0 },
            user_sub: blob.user_sub,
            refreshed_at: if have_access { blob.refreshed_at } else { None },
        })
    }

    fn write(&self, tokens: &StoredTokens) -> Result<(), BackendError> {
        let access_hash =
            (!tokens.access_token.is_empty()).then(|| access_token_hash(&tokens.access_token));
        let blob = serde_json::to_string(&RefreshBlob {
            refresh_token: tokens.refresh_token.clone(),
            user_sub: tokens.user_sub.clone(),
            expires_at: tokens.expires_at,
            refreshed_at: tokens.refreshed_at,
            access_hash,
        })
        .map_err(|e| Self::unavailable(format!("serialize tokens: {e}")))?;
        self.slots.set(ENTRY_REFRESH, &blob).map_err(Self::unavailable)?;
        // An oversized or unwritable access token stays in memory only; the
        // refresh token above is what keeps the user signed in across restarts.
        let stored = tokens.access_token.chars().count() <= MAX_ACCESS_CHARS
            && self.slots.set(ENTRY_ACCESS, &tokens.access_token).is_ok();
        if !stored {
            let _ = self.slots.remove(ENTRY_ACCESS);
        }
        let _ = self.slots.remove(ENTRY_LEGACY);
        Ok(())
    }

    fn delete(&self) -> Result<(), BackendError> {
        let mut result = Ok(());
        for name in [ENTRY_REFRESH, ENTRY_ACCESS, ENTRY_LEGACY] {
            if let Err(e) = self.slots.remove(name) {
                result = Err(Self::unavailable(e));
            }
        }
        result
    }
}

/// Process-wide managed state for OAuth tokens and refresh serialization.
pub struct AuthTokenStore {
    tokens: RwLock<Option<StoredTokens>>,
    loaded: Mutex<bool>,
    refresh_lock: Mutex<()>,
    /// Serializes every write to the keyring and `tokens`. Lock order is
    /// always `refresh_lock` -> `mutation_lock`.
    mutation_lock: Mutex<()>,
    generation: AtomicU64,
    keyring_warned: AtomicBool,
    backend: Arc<dyn TokenBackend>,
}

impl AuthTokenStore {
    pub fn new() -> Self {
        Self::with_backend(Arc::new(KeyringBackend { slots: OsSlots }))
    }

    fn with_backend(backend: Arc<dyn TokenBackend>) -> Self {
        Self {
            tokens: RwLock::new(None),
            loaded: Mutex::new(false),
            refresh_lock: Mutex::new(()),
            mutation_lock: Mutex::new(()),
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
                                scrub_legacy_store_secrets(app);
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

    pub async fn save(&self, tokens: StoredTokens, app: Option<&AppHandle>) {
        let mut loaded = self.loaded.lock().await;
        *loaded = true;
        drop(loaded);

        let _m = self.mutation_lock.lock().await;
        self.generation.fetch_add(1, Ordering::SeqCst);
        self.persist_locked(&tokens, app, "save").await;
        *self.tokens.write().await = Some(tokens);
    }

    pub async fn clear(&self, app: Option<&AppHandle>) {
        let mut loaded = self.loaded.lock().await;
        *loaded = true;
        drop(loaded);

        let _m = self.mutation_lock.lock().await;
        self.clear_locked(app).await;
    }

    /// Clear only if no sign-in/out happened since `gen` was read.
    async fn clear_if_generation(&self, gen: u64, app: Option<&AppHandle>) {
        let _m = self.mutation_lock.lock().await;
        if self.generation.load(Ordering::SeqCst) == gen {
            self.clear_locked(app).await;
        }
    }

    /// Caller holds `mutation_lock`.
    async fn clear_locked(&self, app: Option<&AppHandle>) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        *self.tokens.write().await = None;
        let backend = self.backend.clone();
        match tokio::task::spawn_blocking(move || backend.delete()).await {
            Ok(Ok(())) => {}
            Ok(Err(BackendError::Unavailable(e))) => self.warn_keyring_once("clear", &e),
            Ok(Err(BackendError::NotFound)) => {}
            Err(e) => self.warn_keyring_once("clear", &e.to_string()),
        }
        if let Some(app) = app {
            scrub_legacy_store_secrets(app);
        }
    }

    /// Write to the backend; scrub legacy plaintext only if that succeeded.
    /// Caller holds `mutation_lock`.
    async fn persist_locked(&self, tokens: &StoredTokens, app: Option<&AppHandle>, action: &str) {
        let backend = self.backend.clone();
        let to_store = tokens.clone();
        match tokio::task::spawn_blocking(move || backend.write(&to_store)).await {
            Ok(Ok(())) => {
                if let Some(app) = app {
                    scrub_legacy_store_secrets(app);
                }
            }
            Ok(Err(BackendError::Unavailable(e))) => self.warn_keyring_once(action, &e),
            Ok(Err(BackendError::NotFound)) => {}
            Err(e) => self.warn_keyring_once(action, &e.to_string()),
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
            self.clear_if_generation(gen, app).await;
            return AuthRefreshResult::InvalidGrant;
        };

        let client = match reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(15))
            .redirect(reqwest::redirect::Policy::none())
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
                self.clear_if_generation(gen, app).await;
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
            // Keep the old refresh token when the server does not rotate it.
            refresh_token: token_res.refresh_token.or_else(|| current.refresh_token.clone()),
            expires_at,
            user_sub,
            refreshed_at: Some(refreshed_at),
        };

        // Commit under `mutation_lock` and re-check the generation INSIDE it, so a
        // completed clear() or newer save() can never be undone by this refresh.
        let _m = self.mutation_lock.lock().await;
        if self.generation.load(Ordering::SeqCst) != gen {
            return AuthRefreshResult::SignedOut;
        }
        self.persist_locked(&updated, app, "refresh save").await;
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

#[cfg(test)]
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

#[cfg(test)]
/// Build the token-free metadata JSON kept in `scrollr.json` under `scrollr:auth`.
fn metadata_json(tokens: &StoredTokens) -> serde_json::Value {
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

/// Read legacy plaintext `scrollr:auth` tokens from `scrollr.json`. Does not
/// scrub them: callers do that only once the keyring write succeeded.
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
    state.save(tokens, Some(window.app_handle())).await;
    Ok(())
}

#[tauri::command]
pub async fn auth_clear_tokens(
    app: AppHandle,
    state: tauri::State<'_, AuthTokenStore>,
) -> Result<(), String> {
    state.clear(Some(&app)).await;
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
            store.save(tokens, None).await;
            let session = store.get_session(None).await.unwrap();
            assert_eq!(session.access_token, "tok-1");
            assert!(session.has_refresh_token);

            store.clear(None).await;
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
                }, None)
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
                }, None)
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
                }, None)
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

    /// Slots that reject anything over the Windows Credential Manager limit
    /// (2,560 bytes = 1,280 UTF-16 units).
    struct CappedSlots(std::sync::Mutex<std::collections::HashMap<String, String>>);

    impl Slots for CappedSlots {
        fn get(&self, name: &str) -> Result<Option<String>, String> {
            Ok(self.0.lock().unwrap().get(name).cloned())
        }
        fn set(&self, name: &str, value: &str) -> Result<(), String> {
            if value.encode_utf16().count() > 1280 {
                return Err("credential too large".into());
            }
            self.0.lock().unwrap().insert(name.into(), value.into());
            Ok(())
        }
        fn remove(&self, name: &str) -> Result<(), String> {
            self.0.lock().unwrap().remove(name);
            Ok(())
        }
    }

    fn big_tokens(access_len: usize) -> StoredTokens {
        StoredTokens {
            access_token: "a".repeat(access_len),
            refresh_token: Some("r".repeat(500)),
            expires_at: now_ms() + 3_600_000,
            user_sub: Some("u-1".into()),
            refreshed_at: Some(now_ms()),
        }
    }

    #[test]
    fn split_backend_round_trips_within_the_credential_size_limit() {
        let b = SplitBackend { slots: CappedSlots(Default::default()) };
        let t = big_tokens(1200);
        b.write(&t).unwrap();
        assert_eq!(b.read().unwrap(), t);

        // A 1,500-char JWT does not fit: the refresh token still persists and
        // the session comes back expired so the first caller refreshes.
        let t = big_tokens(1500);
        b.write(&t).unwrap();
        let back = b.read().unwrap();
        assert_eq!(back.refresh_token, t.refresh_token);
        assert_eq!(back.user_sub, t.user_sub);
        assert!(back.access_token.is_empty());
        assert_eq!(back.expires_at, 0);
    }

    #[test]
    fn split_backend_migrates_and_clears_the_legacy_entry() {
        let b = SplitBackend { slots: CappedSlots(Default::default()) };
        let t = big_tokens(300);
        b.slots.set(ENTRY_LEGACY, &serde_json::to_string(&t).unwrap()).unwrap();
        assert_eq!(b.read().unwrap(), t);
        assert!(b.slots.get(ENTRY_LEGACY).unwrap().is_none());
        assert!(b.slots.get(ENTRY_REFRESH).unwrap().is_some());
        b.delete().unwrap();
        assert!(matches!(b.read(), Err(BackendError::NotFound)));
    }

    #[test]
    fn split_backend_discards_stale_or_mismatched_access_token() {
        let b = SplitBackend { slots: CappedSlots(Default::default()) };
        let session_a = StoredTokens {
            access_token: "access-for-user-a".into(),
            refresh_token: Some("refresh-a".into()),
            expires_at: now_ms() + 3_600_000,
            user_sub: Some("user-a".into()),
            refreshed_at: Some(now_ms()),
        };
        let session_b = StoredTokens {
            access_token: "access-for-user-b".into(),
            refresh_token: Some("refresh-b".into()),
            expires_at: now_ms() + 7_200_000,
            user_sub: Some("user-b".into()),
            refreshed_at: Some(now_ms()),
        };

        b.write(&session_b).unwrap();
        // Simulate a partial write / crash where ENTRY_ACCESS still holds an
        // older session's token while ENTRY_REFRESH moved to session_b.
        b.slots.set(ENTRY_ACCESS, &session_a.access_token).unwrap();

        let read_back = b.read().unwrap();
        assert!(read_back.access_token.is_empty(), "mismatched access token must be discarded");
        assert_eq!(read_back.expires_at, 0, "mismatched access token must report expired");
        assert_eq!(read_back.refreshed_at, None);
        assert_eq!(read_back.refresh_token, session_b.refresh_token);
        assert_eq!(read_back.user_sub, session_b.user_sub);
    }

    #[test]
    fn split_backend_accepts_legacy_refresh_blob_without_access_hash() {
        let b = SplitBackend { slots: CappedSlots(Default::default()) };
        let expires = now_ms() + 3_600_000;
        let legacy_blob = serde_json::json!({
            "refreshToken": "rt-legacy",
            "userSub": "u-legacy",
            "expiresAt": expires,
            "refreshedAt": null
        })
        .to_string();
        b.slots.set(ENTRY_REFRESH, &legacy_blob).unwrap();
        b.slots.set(ENTRY_ACCESS, "tok-legacy").unwrap();

        let read_back = b.read().unwrap();
        assert_eq!(read_back.access_token, "tok-legacy");
        assert_eq!(read_back.refresh_token.as_deref(), Some("rt-legacy"));
        assert_eq!(read_back.expires_at, expires);
        assert_eq!(read_back.user_sub.as_deref(), Some("u-legacy"));
    }

    fn serve_once(body: String, delay_ms: u64) -> (String, std::thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf);
            std::thread::sleep(Duration::from_millis(delay_ms));
            let resp = format!(
                "HTTP/1.1 200 OK
Content-Type: application/json
Content-Length: {}
Connection: close

{}",
                body.len(),
                body
            );
            let _ = stream.write_all(resp.as_bytes());
        });
        (format!("http://{addr}"), handle)
    }

    fn expired(access: &str, refresh: &str) -> StoredTokens {
        StoredTokens {
            access_token: access.into(),
            refresh_token: Some(refresh.into()),
            expires_at: now_ms() - 10_000,
            user_sub: Some("u-1".into()),
            refreshed_at: None,
        }
    }

    #[test]
    fn refresh_response_without_refresh_token_keeps_the_existing_one() {
        let (url, srv) = serve_once(r#"{"access_token":"new-tok","expires_in":3600}"#.into(), 0);
        tauri::async_runtime::block_on(async {
            let backend = Arc::new(MemoryBackend::new());
            let store = AuthTokenStore::with_backend(backend.clone());
            store.save(expired("old-tok", "rt-1"), None).await;

            let res = store.refresh_tokens_inner(None, &url, None, true).await;
            assert!(matches!(res, AuthRefreshResult::Ok { .. }), "{res:?}");
            let saved = backend.slot.lock().unwrap().clone().unwrap();
            assert_eq!(saved.access_token, "new-tok");
            assert_eq!(saved.refresh_token.as_deref(), Some("rt-1"));
        });
        srv.join().unwrap();
    }

    #[test]
    fn clear_during_an_in_flight_refresh_is_never_undone() {
        let (url, srv) = serve_once(
            r#"{"access_token":"new-tok","refresh_token":"rt-2","expires_in":3600}"#.into(),
            300,
        );
        tauri::async_runtime::block_on(async {
            let backend = Arc::new(MemoryBackend::new());
            let store = Arc::new(AuthTokenStore::with_backend(backend.clone()));
            store.save(expired("old-tok", "rt-1"), None).await;

            let s = store.clone();
            let refresh =
                tokio::spawn(async move { s.refresh_tokens_inner(None, &url, None, true).await });
            tokio::time::sleep(Duration::from_millis(100)).await;
            store.clear(None).await;

            assert_eq!(refresh.await.unwrap(), AuthRefreshResult::SignedOut);
            assert!(store.get_session(None).await.is_none());
            assert!(backend.slot.lock().unwrap().is_none());
        });
        srv.join().unwrap();
    }
}
