//! Trusted Scrollr Core API origin allowlist (`SEC-2.2` / `SCROLLR-498`).
//!
//! Native Rust HTTP callers (`start_sse`, `configure_presence`,
//! `auth_refresh_tokens`) run `reqwest` directly and therefore bypass WebView
//! CSP and `@tauri-apps/plugin-http` scopes. Every `api_base` supplied from
//! JavaScript MUST pass `validate_api_base` before any request carrying a
//! Scrollr Bearer token or refresh token is issued.

use url::{Host, Url};

const PRODUCTION_API_HOST: &str = "api.myscrollr.com";

/// Validate and canonicalize a Scrollr Core API base URL.
///
/// - Release builds (`!cfg!(debug_assertions)`): only `https://api.myscrollr.com`
///   (default HTTPS port, no userinfo, no query/fragment, empty or `/` path).
/// - Debug builds (`cfg!(debug_assertions)`): also allows `http://localhost[:port]`
///   and `http://127.0.0.1[:port]` with no userinfo, query, fragment, or path.
pub fn validate_api_base(api_base: &str) -> Result<String, String> {
    validate_api_base_with_mode(api_base, cfg!(debug_assertions))
}

pub(crate) fn validate_api_base_with_mode(
    api_base: &str,
    allow_local_http: bool,
) -> Result<String, String> {
    if api_base.is_empty() || api_base.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("invalid api_base: empty or contains illegal characters".into());
    }

    let parsed = Url::parse(api_base).map_err(|_| "invalid api_base: malformed URL".to_string())?;

    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("invalid api_base: userinfo is not allowed".into());
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("invalid api_base: query and fragment are not allowed".into());
    }
    if !matches!(parsed.path(), "" | "/") {
        return Err("invalid api_base: path must be empty".into());
    }

    match parsed.scheme() {
        "https" => {
            if parsed.port().is_some() {
                return Err("invalid api_base: non-default HTTPS port is not allowed".into());
            }
            match parsed.host() {
                Some(Host::Domain(domain)) if domain == PRODUCTION_API_HOST => {
                    Ok(parsed.origin().ascii_serialization())
                }
                _ => Err("invalid api_base: untrusted HTTPS host".into()),
            }
        }
        "http" if allow_local_http => match parsed.host() {
            Some(Host::Domain(domain)) if domain == "localhost" => {
                Ok(parsed.origin().ascii_serialization())
            }
            Some(Host::Ipv4(ip)) if ip.is_loopback() && ip == std::net::Ipv4Addr::LOCALHOST => {
                Ok(parsed.origin().ascii_serialization())
            }
            _ => Err("invalid api_base: HTTP is only allowed for localhost in debug builds".into()),
        },
        _ => Err("invalid api_base: scheme is not allowed".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::validate_api_base_with_mode;

    #[test]
    fn release_mode_allows_only_production_https_origin() {
        assert_eq!(
            validate_api_base_with_mode("https://api.myscrollr.com", false).unwrap(),
            "https://api.myscrollr.com"
        );
        assert_eq!(
            validate_api_base_with_mode("https://api.myscrollr.com/", false).unwrap(),
            "https://api.myscrollr.com"
        );
        assert_eq!(
            validate_api_base_with_mode("HTTPS://API.MYSCROLLR.COM:443", false).unwrap(),
            "https://api.myscrollr.com"
        );

        for bad in [
            "http://api.myscrollr.com",
            "http://localhost:8080",
            "http://localhost:18080",
            "http://127.0.0.1:18080",
            "https://localhost:8080",
            "https://evil.com",
            "https://api.myscrollr.com.evil.com",
            "https://api.myscrollr.com@evil.com",
            "https://user:pass@api.myscrollr.com",
            "https://api.myscrollr.com:8443",
            "https://api.myscrollr.com/v1",
            "https://api.myscrollr.com/?a=1",
            "https://api.myscrollr.com/#frag",
            "https://api.myscrollr.com ",
            "https://api.myscrollr.com\n",
            "file:///etc/passwd",
            "",
        ] {
            assert!(
                validate_api_base_with_mode(bad, false).is_err(),
                "expected release rejection for {bad:?}"
            );
        }
    }

    #[test]
    fn debug_mode_allows_localhost_and_loopback_http_but_blocks_attackers() {
        assert_eq!(
            validate_api_base_with_mode("https://api.myscrollr.com", true).unwrap(),
            "https://api.myscrollr.com"
        );
        assert_eq!(
            validate_api_base_with_mode("http://localhost:8080", true).unwrap(),
            "http://localhost:8080"
        );
        assert_eq!(
            validate_api_base_with_mode("http://localhost:18080/", true).unwrap(),
            "http://localhost:18080"
        );
        assert_eq!(
            validate_api_base_with_mode("http://127.0.0.1:18080", true).unwrap(),
            "http://127.0.0.1:18080"
        );

        for bad in [
            "http://evil.com:8080",
            "http://169.254.169.254/latest",
            "http://localhost@evil.com:8080",
            "http://user:pass@localhost:8080",
            "http://127.0.0.1:18080/api",
            "http://localhost:18080?x=1",
            "http://localhost:18080#x",
            "http://127.0.0.2:18080",
            "https://evil.com",
        ] {
            assert!(
                validate_api_base_with_mode(bad, true).is_err(),
                "expected debug rejection for {bad:?}"
            );
        }
    }
}
