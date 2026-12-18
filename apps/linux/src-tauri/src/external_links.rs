//! Opens validated external http(s) links without involving a shell.

use std::process::{Command, Stdio};
use tauri::Url;

const DRY_RUN_ENV: &str = "PI_CORE_OPEN_EXTERNAL_DRY_RUN";
const BIN_ENV: &str = "PI_CORE_OPEN_EXTERNAL_BIN";

/// Strictly accept an absolute `http:` or `https:` URL, matching Electron's allowlist.
pub fn parse_external_web_url(raw: &str) -> Option<String> {
    let parsed = Url::parse(raw).ok()?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return None;
    }
    if parsed.host_str().map(str::is_empty).unwrap_or(true) {
        return None;
    }
    Some(parsed.to_string())
}

fn open_external_command() -> String {
    if let Ok(override_command) = std::env::var(BIN_ENV) {
        let trimmed = override_command.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    if cfg!(target_os = "macos") {
        "open".to_string()
    } else {
        "xdg-open".to_string()
    }
}

pub fn open_external_url(raw: &str) -> Result<(), String> {
    let url = parse_external_web_url(raw)
        .ok_or_else(|| format!("Refusing to open unsupported URL: {raw}"))?;
    if std::env::var(DRY_RUN_ENV).map(|value| value == "1").unwrap_or(false) {
        return Ok(());
    }
    let command = open_external_command();
    let mut child = Command::new(&command)
        .arg(&url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| format!("failed to launch {command}: {error}"))?;
    // Reap the launcher without waiting for the browser process to exit.
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_http_and_https_urls() {
        assert_eq!(
            parse_external_web_url("https://example.com/a?b=1#c").as_deref(),
            Some("https://example.com/a?b=1#c")
        );
        assert_eq!(
            parse_external_web_url("http://localhost:8080/sign-in").as_deref(),
            Some("http://localhost:8080/sign-in")
        );
        for bad in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,hi",
            "ftp://example.com/file",
            "chrome://settings",
            "pi-extension://123e4567-e89b-12d3-a456-426614174000/",
            "not a url",
            "",
        ] {
            assert_eq!(parse_external_web_url(bad), None, "{bad}");
        }
    }

    #[test]
    fn rejects_unsupported_urls_before_spawning() {
        assert!(open_external_url("file:///etc/passwd").is_err());
        assert!(open_external_url("javascript:alert(1)").is_err());
    }
}
