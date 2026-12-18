//! Update checking matching `apps/desktop/electron/platform/update-checker.ts`.
//!
//! The automatic path is a delayed check followed by a long interval, runs on a
//! background thread and can be disabled through the environment. Manual checks
//! use the `check_for_update` command.

use serde_json::{json, Value};
use std::env;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::Duration;
use url::Url;

pub const RELEASES_URL: &str = "https://api.github.com/repos/minghinmatthewlam/pi-gui/releases/latest";
pub const RELEASES_PAGE: &str = "https://github.com/minghinmatthewlam/pi-gui/releases";
pub const CHECK_INTERVAL: Duration = Duration::from_secs(4 * 60 * 60);
pub const INITIAL_DELAY: Duration = Duration::from_secs(15);
pub const FETCH_TIMEOUT_SECS: u64 = 10;

/// Compares two semver strings like the desktop updater: a release outranks its
/// own prereleases, numeric identifiers rank lower than alphanumeric ones, and
/// unparseable inputs compare equal so an update is never claimed.
pub fn compare_semver(a: &str, b: &str) -> i32 {
    let Some(pa) = parse_semver(a) else {
        return 0;
    };
    let Some(pb) = parse_semver(b) else {
        return 0;
    };
    for index in 0..3 {
        if pa.nums[index] != pb.nums[index] {
            return if pa.nums[index] < pb.nums[index] { -1 } else { 1 };
        }
    }
    compare_prerelease(&pa.pre, &pb.pre)
}

struct ParsedSemver {
    nums: [u64; 3],
    pre: Vec<String>,
}

fn parse_semver(version: &str) -> Option<ParsedSemver> {
    let trimmed = version.trim();
    let mut chars = trimmed.char_indices().peekable();
    let mut numbers = [0u64; 3];
    for index in 0..3 {
        let mut digits = String::new();
        while let Some((_, ch)) = chars.peek().copied() {
            if ch.is_ascii_digit() {
                digits.push(ch);
                chars.next();
            } else {
                break;
            }
        }
        if digits.is_empty() {
            return None;
        }
        numbers[index] = digits.parse().ok()?;
        if index < 2 {
            match chars.next() {
                Some((_, '.')) => {}
                _ => return None,
            }
        }
    }
    let mut pre = Vec::new();
    if let Some((_, '-')) = chars.peek().copied() {
        chars.next();
        let rest: String = chars
            .map(|(_, ch)| ch)
            .take_while(|ch| ch.is_ascii_alphanumeric() || *ch == '.' || *ch == '-')
            .collect();
        if rest.is_empty() {
            return None;
        }
        pre = rest.split('.').map(ToOwned::to_owned).collect();
    }
    Some(ParsedSemver {
        nums: numbers,
        pre,
    })
}

fn compare_prerelease(a: &[String], b: &[String]) -> i32 {
    if a.is_empty() && b.is_empty() {
        return 0;
    }
    if a.is_empty() {
        return 1;
    }
    if b.is_empty() {
        return -1;
    }
    let length = a.len().min(b.len());
    for index in 0..length {
        let left = &a[index];
        let right = &b[index];
        let left_numeric = !left.is_empty() && left.chars().all(|ch| ch.is_ascii_digit());
        let right_numeric = !right.is_empty() && right.chars().all(|ch| ch.is_ascii_digit());
        if left_numeric && right_numeric {
            let left_num: u64 = left.parse().unwrap_or(0);
            let right_num: u64 = right.parse().unwrap_or(0);
            if left_num != right_num {
                return if left_num < right_num { -1 } else { 1 };
            }
        } else if left_numeric {
            return -1;
        } else if right_numeric {
            return 1;
        } else if left != right {
            return if left < right { -1 } else { 1 };
        }
    }
    if a.len() == b.len() {
        0
    } else if a.len() < b.len() {
        -1
    } else {
        1
    }
}

fn encode_uri_component(value: &str) -> String {
    let mut encoded = String::new();
    for byte in value.as_bytes() {
        let ch = *byte as char;
        if ch.is_ascii_alphanumeric() || "-_.!~*'()".contains(ch) {
            encoded.push(ch);
        } else {
            encoded.push_str(&format!("%{:02X}", byte));
        }
    }
    encoded
}

pub fn release_url_for(tag_name: Option<&str>, html_url: Option<&str>) -> String {
    let Some(tag) = tag_name.filter(|tag| !tag.is_empty()) else {
        return RELEASES_PAGE.to_string();
    };
    let canonical = format!("{RELEASES_PAGE}/tag/{}", encode_uri_component(tag));
    let Some(candidate_text) = html_url else {
        return canonical;
    };
    let (Ok(candidate), Ok(expected)) = (Url::parse(candidate_text), Url::parse(&canonical)) else {
        return canonical;
    };
    if candidate.scheme() == expected.scheme()
        && candidate.host_str() == expected.host_str()
        && candidate.port() == expected.port()
        && candidate.path() == expected.path()
        && candidate.username().is_empty()
        && candidate.password().is_none()
        && candidate.query().is_none()
        && candidate.fragment().is_none()
    {
        return candidate.to_string();
    }
    canonical
}

fn error_result(message: impl Into<String>) -> Value {
    json!({ "status": "error", "message": message.into() })
}

/// Performs the update check without touching UI. Returns the same JSON shape
/// as `UpdateCheckResult` in the desktop updater.
pub fn check_for_update(current_version: &str) -> Value {
    let output = match Command::new("curl")
        .args([
            "-sS",
            "--max-time",
            &FETCH_TIMEOUT_SECS.to_string(),
            "-H",
            "Accept: application/vnd.github.v3+json",
            "-w",
            "\n%{http_code}",
            RELEASES_URL,
        ])
        .stdin(Stdio::null())
        .stderr(Stdio::piped())
        .output()
    {
        Ok(output) => output,
        Err(_) => return error_result("The update check could not reach GitHub."),
    };

    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();
    let (body, status_text) = match stdout.rsplit_once('\n') {
        Some((body, status)) => (body, status.trim()),
        None => ("", stdout.trim()),
    };
    let status: u16 = status_text.parse().unwrap_or(0);
    if status == 0 {
        if stderr.to_ascii_lowercase().contains("timed out") {
            return error_result("The update check timed out.");
        }
        return error_result("The update check could not reach GitHub.");
    }
    if status == 404 {
        return error_result("No stable pi-gui release has been published yet.");
    }
    if !(200..300).contains(&status) {
        return error_result(format!("GitHub Releases returned {status}."));
    }

    let release: Value = match serde_json::from_str(body) {
        Ok(value) => value,
        Err(_) => return error_result("GitHub Releases returned an unreadable response."),
    };
    let Some(tag_name) = release
        .get("tag_name")
        .and_then(Value::as_str)
        .filter(|tag| !tag.is_empty())
    else {
        return error_result("GitHub Releases did not return any published versions.");
    };
    let latest = tag_name.strip_prefix('v').unwrap_or(tag_name);
    if compare_semver(latest, current_version) > 0 {
        return json!({
            "status": "update-available",
            "currentVersion": current_version,
            "latestVersion": latest,
            "releaseUrl": release_url_for(Some(tag_name), release.get("html_url").and_then(Value::as_str)),
        });
    }
    json!({
        "status": "up-to-date",
        "currentVersion": current_version,
        "latestVersion": latest,
    })
}

pub fn update_checks_disabled() -> bool {
    for key in [
        "PI_GUI_DISABLE_UPDATE_CHECK",
        "PI_APP_DISABLE_UPDATE_CHECK",
        "PI_CORE_DISABLE_UPDATE_CHECK",
    ] {
        if let Ok(value) = env::var(key) {
            let normalized = value.trim().to_ascii_lowercase();
            if matches!(normalized.as_str(), "1" | "true" | "yes" | "on") {
                return true;
            }
        }
    }
    false
}

/// Starts the delayed initial check and long interval on a background thread.
/// Returns a stop flag callers may set during shutdown.
pub fn init_update_checker(
    current_version: String,
    show_notification: Arc<dyn Fn(String, String, String) + Send + Sync>,
) -> Arc<AtomicBool> {
    let stopped = Arc::new(AtomicBool::new(false));
    if update_checks_disabled() || env::var("PI_APP_TEST_MODE").is_ok() {
        return stopped;
    }
    let stop_flag = stopped.clone();
    thread::spawn(move || {
        let mut last_notified_version: Option<String> = None;
        let mut delay = INITIAL_DELAY;
        loop {
            // A single blocking sleep keeps idle CPU usage at zero; the process
            // exits long before a 4-hour schedule needs cancellation.
            thread::sleep(delay);
            if stop_flag.load(Ordering::SeqCst) {
                return;
            }
            let result = check_for_update(&current_version);
            match result.get("status").and_then(Value::as_str) {
                Some("update-available") => {
                    let latest = result
                        .get("latestVersion")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string();
                    if last_notified_version.as_deref() != Some(latest.as_str()) {
                        let release_url = result
                            .get("releaseUrl")
                            .and_then(Value::as_str)
                            .unwrap_or(RELEASES_PAGE)
                            .to_string();
                        last_notified_version = Some(latest.clone());
                        (show_notification)(current_version.clone(), latest, release_url);
                    }
                }
                Some("error") => {
                    if let Some(message) = result.get("message").and_then(Value::as_str) {
                        eprintln!("[update-checker] Update check failed: {message}");
                    }
                }
                _ => {}
            }
            delay = CHECK_INTERVAL;
        }
    });
    stopped
}

#[tauri::command]
pub async fn check_for_update_command(app: tauri::AppHandle) -> Result<Value, String> {
    let current_version = app.package_info().version.to_string();
    tauri::async_runtime::spawn_blocking(move || check_for_update(&current_version))
        .await
        .map_err(|error| format!("update check task failed: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sign(value: i32) -> i32 {
        value.signum()
    }

    #[test]
    fn orders_released_versions() {
        assert_eq!(sign(compare_semver("0.80.4", "0.80.3")), 1);
        assert_eq!(sign(compare_semver("0.80.3", "0.80.4")), -1);
        assert_eq!(compare_semver("0.80.3", "0.80.3"), 0);
        assert_eq!(sign(compare_semver("1.0.0", "0.99.99")), 1);
        assert_eq!(sign(compare_semver("0.9.0", "0.10.0")), -1);
    }

    #[test]
    fn release_outranks_own_prereleases() {
        assert_eq!(sign(compare_semver("0.81.0", "0.81.0-beta.1")), 1);
        assert_eq!(sign(compare_semver("0.81.0-beta.1", "0.81.0")), -1);
        assert_eq!(sign(compare_semver("0.81.0-beta.2", "0.81.0-beta.1")), 1);
        assert_eq!(sign(compare_semver("0.81.0-beta.1", "0.81.0-beta.10")), -1);
    }

    #[test]
    fn unparseable_inputs_compare_equal() {
        assert_eq!(compare_semver("weird", "0.80.3"), 0);
        assert_eq!(compare_semver("0.80.3", "also-weird"), 0);
    }

    #[test]
    fn keeps_selected_repository_release_url() {
        assert_eq!(
            release_url_for(
                Some("v0.1.0-beta.34"),
                Some("https://github.com/minghinmatthewlam/pi-gui/releases/tag/v0.1.0-beta.34"),
            ),
            "https://github.com/minghinmatthewlam/pi-gui/releases/tag/v0.1.0-beta.34"
        );
    }

    #[test]
    fn falls_back_to_exact_tag_url() {
        assert_eq!(
            release_url_for(Some("v0.1.0-beta.34"), None),
            "https://github.com/minghinmatthewlam/pi-gui/releases/tag/v0.1.0-beta.34"
        );
        assert_eq!(
            release_url_for(
                Some("v0.1.0-beta.34"),
                Some("https://example.com/releases/tag/v0.1.0-beta.34")
            ),
            "https://github.com/minghinmatthewlam/pi-gui/releases/tag/v0.1.0-beta.34"
        );
    }
}
