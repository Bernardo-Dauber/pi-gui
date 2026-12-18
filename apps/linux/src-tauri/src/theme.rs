//! Linux system theme detection and event-driven theme sync.
//!
//! Matches `apps/desktop/electron/platform/theme-manager.ts`: `system` resolves
//! to `light` or `dark`, and changes are pushed to the window through the
//! `pi-gui:theme-changed` event without polling.

use serde_json::Value;
use std::env;
use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter};

pub const EVENT_THEME_CHANGED: &str = "pi-gui:theme-changed";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ThemeMode {
    System,
    Light,
    Dark,
}

impl ThemeMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::System => "system",
            Self::Light => "light",
            Self::Dark => "dark",
        }
    }
}

pub fn parse_theme_mode(value: &str) -> Option<ThemeMode> {
    match value.trim() {
        "system" => Some(ThemeMode::System),
        "light" => Some(ThemeMode::Light),
        "dark" => Some(ThemeMode::Dark),
        _ => None,
    }
}

/// Resolves a theme mode against the current system appearance.
pub fn resolve_theme(mode: ThemeMode, system_theme: &str) -> &'static str {
    match mode {
        ThemeMode::Light => "light",
        ThemeMode::Dark => "dark",
        ThemeMode::System => {
            if system_theme.eq_ignore_ascii_case("dark") {
                "dark"
            } else {
                "light"
            }
        }
    }
}

/// Parses `gsettings get org.gnome.desktop.interface color-scheme`.
pub fn parse_color_scheme(output: &str) -> Option<&'static str> {
    let normalized = output.trim().trim_matches('\'').to_ascii_lowercase();
    if normalized.contains("prefer-dark") || normalized == "dark" {
        Some("dark")
    } else if normalized.contains("prefer-light") || normalized == "light" {
        Some("light")
    } else {
        None
    }
}

/// Parses a GTK theme name such as `Adwaita-dark` or `Yaru-dark`.
pub fn parse_gtk_theme(theme_name: &str) -> Option<&'static str> {
    let normalized = theme_name.trim().to_ascii_lowercase();
    if normalized.is_empty() {
        None
    } else if normalized.contains("dark") || normalized.contains("black") {
        Some("dark")
    } else {
        Some("light")
    }
}

fn command_stdout(command: &str, args: &[&str]) -> Option<String> {
    let output = Command::new(command)
        .args(args)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

/// Reads the desktop's current light/dark preference using event-backed settings,
/// falling back to `light` when no desktop preference source is available.
pub fn detect_system_theme() -> &'static str {
    if let Some(color_scheme) = command_stdout(
        "gsettings",
        &["get", "org.gnome.desktop.interface", "color-scheme"],
    ) {
        if let Some(theme) = parse_color_scheme(&color_scheme) {
            return theme;
        }
    }
    if let Some(gtk_theme) = command_stdout(
        "gsettings",
        &["get", "org.gnome.desktop.interface", "gtk-theme"],
    ) {
        if let Some(theme) = parse_gtk_theme(&gtk_theme) {
            return theme;
        }
    }
    if let Some(gtk_theme) = env::var("GTK_THEME").ok() {
        if let Some(theme) = parse_gtk_theme(&gtk_theme) {
            return theme;
        }
    }
    "light"
}

struct ThemeInner {
    mode: ThemeMode,
    system_theme: &'static str,
    resolved: &'static str,
    monitor: Option<Child>,
}

pub struct ThemeManager {
    inner: Mutex<ThemeInner>,
}

impl ThemeManager {
    pub fn new(mode: ThemeMode, system_theme: &'static str) -> Self {
        let resolved = resolve_theme(mode, system_theme);
        Self {
            inner: Mutex::new(ThemeInner {
                mode,
                system_theme,
                resolved,
                monitor: None,
            }),
        }
    }

    pub fn from_initial_state(state: &Value) -> Self {
        let mode = state
            .get("themeMode")
            .and_then(Value::as_str)
            .and_then(parse_theme_mode)
            .unwrap_or(ThemeMode::System);
        let system_theme = detect_system_theme();
        Self::new(mode, system_theme)
    }

    pub fn mode(&self) -> ThemeMode {
        self.inner.lock().map(|guard| guard.mode).unwrap_or(ThemeMode::System)
    }

    pub fn mode_str(&self) -> &'static str {
        self.mode().as_str()
    }

    pub fn resolved(&self) -> &'static str {
        self.inner
            .lock()
            .map(|guard| guard.resolved)
            .unwrap_or("light")
    }

    /// Updates the mode and returns the new resolved theme.
    pub fn set_mode(&self, mode: ThemeMode) -> &'static str {
        let mut guard = match self.inner.lock() {
            Ok(guard) => guard,
            Err(_) => return "light",
        };
        guard.mode = mode;
        guard.resolved = resolve_theme(mode, guard.system_theme);
        guard.resolved
    }

    /// Updates the system appearance and returns the resolved theme when it changed.
    pub fn set_system_theme(&self, system_theme: &'static str) -> Option<&'static str> {
        let mut guard = self.inner.lock().ok()?;
        guard.system_theme = system_theme;
        let next = resolve_theme(guard.mode, system_theme);
        if next == guard.resolved {
            return None;
        }
        guard.resolved = next;
        Some(next)
    }

    pub fn on_window_theme(&self, app: &AppHandle, theme: tauri::Theme) -> Option<&'static str> {
        let system_theme = match theme {
            tauri::Theme::Dark => "dark",
            tauri::Theme::Light => "light",
            _ => return None,
        };
        let changed = self.set_system_theme(system_theme);
        if let Some(resolved) = changed {
            let _ = app.emit(EVENT_THEME_CHANGED, resolved);
        }
        changed
    }

    fn store_monitor(&self, child: Child) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.monitor = Some(child);
        }
    }

    pub fn start_monitor(self: &Arc<Self>, app: AppHandle) {
        let manager = Arc::downgrade(self);
        let mut child = match Command::new("gsettings")
            .args(["monitor", "org.gnome.desktop.interface"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
        {
            Ok(child) => child,
            Err(_) => return,
        };
        let Some(stdout) = child.stdout.take() else {
            return;
        };
        let _ = manager.upgrade().map(|strong| strong.store_monitor(child));
        std::thread::spawn(move || {
            let reader = BufReader::new(stdout);
            for line in reader.lines().map_while(Result::ok) {
                if line.trim().is_empty() {
                    continue;
                }
                let Some(manager) = manager.upgrade() else {
                    return;
                };
                let next_system = detect_system_theme();
                if let Some(resolved) = manager.set_system_theme(next_system) {
                    let _ = app.emit(EVENT_THEME_CHANGED, resolved);
                }
            }
        });
    }

    pub fn shutdown(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            if let Some(mut child) = guard.monitor.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

#[tauri::command]
pub fn get_theme_mode(state: tauri::State<'_, crate::AppState>) -> &'static str {
    state.theme.mode_str()
}

#[tauri::command]
pub fn get_resolved_theme(state: tauri::State<'_, crate::AppState>) -> &'static str {
    state.theme.resolved()
}

/// Applies the native theme mode on the shell side. Persistence stays in pi-core
/// via the existing `setThemeMode` RPC; this updates native resolution and events.
#[tauri::command]
pub async fn set_theme_mode(
    app: AppHandle,
    state: tauri::State<'_, crate::AppState>,
    mode: String,
) -> Result<&'static str, String> {
    let mode = parse_theme_mode(&mode).ok_or_else(|| format!("Unsupported theme mode: {mode}"))?;
    let resolved = state.theme.set_mode(mode);
    let _ = app.emit(EVENT_THEME_CHANGED, resolved);
    Ok(resolved)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_theme_modes() {
        assert_eq!(parse_theme_mode("system"), Some(ThemeMode::System));
        assert_eq!(parse_theme_mode("light"), Some(ThemeMode::Light));
        assert_eq!(parse_theme_mode("dark"), Some(ThemeMode::Dark));
        assert_eq!(parse_theme_mode("neon"), None);
    }

    #[test]
    fn resolves_explicit_and_system_modes() {
        assert_eq!(resolve_theme(ThemeMode::Light, "dark"), "light");
        assert_eq!(resolve_theme(ThemeMode::Dark, "light"), "dark");
        assert_eq!(resolve_theme(ThemeMode::System, "dark"), "dark");
        assert_eq!(resolve_theme(ThemeMode::System, "light"), "light");
        assert_eq!(resolve_theme(ThemeMode::System, "unknown"), "light");
    }

    #[test]
    fn parses_gnome_color_scheme_and_gtk_theme_names() {
        assert_eq!(parse_color_scheme("'prefer-dark'\n"), Some("dark"));
        assert_eq!(parse_color_scheme("'prefer-light'\n"), Some("light"));
        assert_eq!(parse_color_scheme("'default'\n"), None);
        assert_eq!(parse_gtk_theme("Adwaita-dark"), Some("dark"));
        assert_eq!(parse_gtk_theme("Yaru"), Some("light"));
        assert_eq!(parse_gtk_theme(""), None);
    }

    #[test]
    fn manager_tracks_mode_and_system_changes() {
        let manager = ThemeManager::new(ThemeMode::System, "light");
        assert_eq!(manager.resolved(), "light");
        assert_eq!(manager.set_system_theme("dark"), Some("dark"));
        assert_eq!(manager.set_system_theme("dark"), None);
        assert_eq!(manager.set_mode(ThemeMode::Light), "light");
        assert_eq!(manager.set_system_theme("dark"), None);
        assert_eq!(manager.set_mode(ThemeMode::Dark), "dark");
        assert_eq!(manager.mode_str(), "dark");
    }
}
