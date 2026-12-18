//! URL allowlist for Tauri webview navigations, matching Electron's
//! `will-frame-navigate` and `setWindowOpenHandler` containment.

use std::collections::HashSet;
use tauri::Url;

use crate::extension_protocol::{route_extension_url, Route, SCHEME as EXTENSION_SCHEME};

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct OriginKey {
    scheme: String,
    host: String,
    port: Option<u16>,
}

impl OriginKey {
    fn from_url(url: &Url) -> Option<Self> {
        if !url.username().is_empty() || url.password().is_some() {
            return None;
        }
        let scheme = url.scheme().to_ascii_lowercase();
        let host = url.host_str()?.to_ascii_lowercase();
        Some(Self {
            scheme,
            host,
            port: url.port(),
        })
    }
}

#[derive(Debug, Clone)]
pub struct NavigationGuard {
    app_origins: HashSet<OriginKey>,
}

impl Default for NavigationGuard {
    fn default() -> Self {
        Self::new()
    }
}

impl NavigationGuard {
    pub fn new() -> Self {
        let mut guard = Self {
            app_origins: HashSet::new(),
        };
        for origin in ["tauri://localhost/", "https://tauri.localhost/"] {
            if let Ok(url) = Url::parse(origin) {
                guard.allow_app_url(&url);
            }
        }
        guard
    }

    /// Add a main-frame app origin (for example a configured dev server URL).
    pub fn allow_app_url(&mut self, url: &Url) {
        if let Some(key) = OriginKey::from_url(url) {
            self.app_origins.insert(key);
        }
    }

    pub fn is_app_origin(&self, url: &Url) -> bool {
        OriginKey::from_url(url)
            .map(|key| self.app_origins.contains(&key))
            .unwrap_or(false)
    }

    pub fn is_extension_document(&self, url: &Url) -> bool {
        if !url.scheme().eq_ignore_ascii_case(EXTENSION_SCHEME) {
            return false;
        }
        // Reuse the protocol parser so query strings/fragments (including a bare
        // trailing `?` or `#`), path shape and connection IDs stay in lockstep.
        matches!(route_extension_url(url), Ok(Route::Document))
    }

    pub fn allows(&self, url: &Url) -> bool {
        self.is_app_origin(url) || self.is_extension_document(url)
    }

    #[cfg(test)]
    pub fn allows_raw(&self, raw_url: &str) -> bool {
        Url::parse(raw_url)
            .map(|url| self.allows(&url))
            .unwrap_or(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const CONNECTION_ID: &str = "123e4567-e89b-12d3-a456-426614174000";

    fn allowed(raw: &str) -> bool {
        let guard = NavigationGuard::default();
        guard.allows_raw(raw)
    }

    #[test]
    fn allows_main_frame_app_origins_and_live_extension_documents() {
        for raw in [
            "tauri://localhost/",
            "tauri://localhost/index.html",
            "tauri://localhost/deep/link?theme=dark#section",
            "https://tauri.localhost/",
            "https://tauri.localhost/index.html",
            &format!("pi-extension://{CONNECTION_ID}/"),
            &format!("pi-extension://{}/", CONNECTION_ID.to_ascii_uppercase()),
        ] {
            assert!(allowed(raw), "should allow {raw}");
        }
    }

    #[test]
    fn blocks_external_schemes_other_paths_queries_and_invalid_connections() {
        for raw in [
            "https://example.com/",
            "http://example.com/",
            "https://github.com/minghinmatthewlam/pi-gui/pull/1",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "blob:https://example.com/id",
            "ftp://example.com/file",
            "about:blank",
            "tauri://evil.test/",
            "https://tauri.localhost.evil.test/",
            "https://evil.tauri.localhost/",
            "https://tauri.localhost:444/",
            "https://user@tauri.localhost/",
            "http://tauri.localhost/",
            "http://tauri.localhost/index.html",
            &format!("pi-extension://{CONNECTION_ID}/other"),
            &format!("pi-extension://{CONNECTION_ID}/assets/desktop.js"),
            &format!("pi-extension://{CONNECTION_ID}/_host/frame-bridge.js"),
            &format!("pi-extension://{CONNECTION_ID}/?x=1"),
            &format!("pi-extension://{CONNECTION_ID}/#h"),
            &format!("pi-extension://{CONNECTION_ID}/?"),
            &format!("pi-extension://{CONNECTION_ID}/#"),
            &format!("pi-extension://{CONNECTION_ID}"),
            "pi-extension://",
            "pi-extension:///",
            "pi-extension://not-a-uuid/",
            "pi-extension://123e4567-e89b-12d3-a456-42661417400/",
            &format!("pi-extension://user@{CONNECTION_ID}/"),
            &format!("pi-extension://{CONNECTION_ID}:99/"),
            &format!("https://{CONNECTION_ID}/"),
            "not a url",
            "",
        ] {
            assert!(!allowed(raw), "should block {raw}");
        }
    }

    #[test]
    fn configured_dev_origin_is_allowed_without_opening_other_localhost_ports() {
        let mut guard = NavigationGuard::default();
        let dev = Url::parse("http://localhost:1420/").expect("dev url");
        guard.allow_app_url(&dev);
        assert!(guard.allows_raw("http://localhost:1420/index.html"));
        assert!(guard.allows_raw("http://localhost:1420/route?x=1#y"));
        assert!(!guard.allows_raw("http://localhost:1421/index.html"));
        assert!(!guard.allows_raw("http://127.0.0.1:1420/index.html"));
        assert!(!guard.allows_raw("https://localhost:1420/index.html"));
        assert!(guard.is_app_origin(&Url::parse("http://localhost:1420/").unwrap()));
        assert!(!guard.is_app_origin(
            &Url::parse(&format!("pi-extension://{CONNECTION_ID}/")).unwrap()
        ));
    }

    #[test]
    fn default_guard_allows_only_its_origin_and_extension_documents() {
        let guard = NavigationGuard::default();
        let url = Url::parse(&format!("pi-extension://{CONNECTION_ID}/")).unwrap();
        assert!(guard.allows(&url));
        let external = Url::parse("https://example.com").unwrap();
        assert!(!guard.allows(&external));
    }
}
