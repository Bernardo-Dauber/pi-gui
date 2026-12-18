//! Linux desktop notifications and notification permission helpers.
//!
//! Notifications are delivered over the freedesktop D-Bus notification service
//! with a default click action that focuses the main window and selects the
//! originating thread. The pure helpers (event selection, settings command
//! selection) are kept testable without a display server.

use crate::rpc::PiCoreRpcClient;
use crate::util::spawn_detached;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::env;
use std::fs::OpenOptions;
use std::io::Write;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};

pub const EVENT_NOTIFICATION_PERMISSION_CHANGED: &str =
    "pi-gui:notification-permission-status-changed";

const MAX_COMPLETED_RUN_KEYS: usize = 500;
const REPEATED_NOTICE_WINDOW_MS: u64 = 30_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NotificationAction {
    OpenSession {
        workspace_id: String,
        session_id: String,
    },
    OpenUrl(String),
}

struct OutgoingNotification {
    title: String,
    body: String,
    action: NotificationAction,
}

#[derive(Clone)]
struct ClickContext {
    app: AppHandle,
    client: Arc<PiCoreRpcClient>,
}

struct ManagerState {
    latest_state: Option<Value>,
    permission_status: &'static str,
    permission_overridden: bool,
    completed_run_keys: HashSet<String>,
    completed_run_order: VecDeque<String>,
    last_notice_by_session: HashMap<String, (String, u64)>,
}

pub struct NotificationManager {
    state: Mutex<ManagerState>,
    actions: Arc<Mutex<HashMap<u32, NotificationAction>>>,
    context: Mutex<Option<ClickContext>>,
    outgoing: Mutex<Option<mpsc::Sender<OutgoingNotification>>>,
    started: AtomicBool,
}

impl Default for NotificationManager {
    fn default() -> Self {
        Self::new()
    }
}

impl NotificationManager {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(ManagerState {
                latest_state: None,
                permission_status: "unknown",
                permission_overridden: false,
                completed_run_keys: HashSet::new(),
                completed_run_order: VecDeque::new(),
                last_notice_by_session: HashMap::new(),
            }),
            actions: Arc::new(Mutex::new(HashMap::new())),
            context: Mutex::new(None),
            outgoing: Mutex::new(None),
            started: AtomicBool::new(false),
        }
    }

    pub fn set_initial_state(&self, state: Value) {
        if let Ok(mut guard) = self.state.lock() {
            guard.latest_state = Some(state);
        }
    }

    pub fn start(self: &Arc<Self>, app: &AppHandle, client: Arc<PiCoreRpcClient>) {
        if self.started.swap(true, Ordering::SeqCst) {
            return;
        }
        if let Ok(mut guard) = self.context.lock() {
            *guard = Some(ClickContext {
                app: app.clone(),
                client,
            });
        }
        let (sender, receiver) = mpsc::channel::<OutgoingNotification>();
        if let Ok(mut guard) = self.outgoing.lock() {
            *guard = Some(sender);
        }
        let actions = self.actions.clone();
        thread::spawn(move || notification_sender_worker(receiver, actions));
        let manager = self.clone();
        let app_handle = app.clone();
        thread::spawn(move || notification_action_worker(manager, app_handle));
    }

    /// Consumes a pi-core JSON-RPC push notification and triggers desktop
    /// notifications for run completions, failures and attention requests.
    pub fn handle_pi_core_event(
        self: &Arc<Self>,
        app: &AppHandle,
        method: &str,
        params: &Value,
    ) {
        match method {
            "pi-gui:state-changed" => {
                if let Ok(mut guard) = self.state.lock() {
                    guard.latest_state = Some(params.clone());
                }
                return;
            }
            "pi-gui:session-event" => {}
            _ => return,
        }

        let Some((workspace_id, session_id)) = session_ref(params) else {
            return;
        };
        let session_key = format!("{workspace_id}:{session_id}");

        if params.get("type").and_then(Value::as_str) == Some("sessionClosed") {
            if let Ok(mut guard) = self.state.lock() {
                guard.last_notice_by_session.remove(&session_key);
            }
            return;
        }
        let trigger = match notification_trigger(params) {
            Some(trigger) => trigger,
            None => return,
        };

        if !self.should_notify(app, params, &trigger) {
            return;
        }

        match &trigger {
            NotificationTrigger::Completed { run_id, .. } => {
                let dedupe_key = format!(
                    "{session_key}:{}",
                    run_id.as_deref().unwrap_or("completed")
                );
                if let Ok(mut guard) = self.state.lock() {
                    if !guard.completed_run_keys.insert(dedupe_key.clone()) {
                        return;
                    }
                    guard.completed_run_order.push_back(dedupe_key);
                    while guard.completed_run_order.len() > MAX_COMPLETED_RUN_KEYS {
                        if let Some(oldest) = guard.completed_run_order.pop_front() {
                            guard.completed_run_keys.remove(&oldest);
                        }
                    }
                }
            }
            NotificationTrigger::Attention { notice_key, .. } => {
                let now = now_millis();
                if let Ok(mut guard) = self.state.lock() {
                    if has_pending_dialog(guard.latest_state.as_ref(), &session_key) {
                        return;
                    }
                    if let Some(key) = notice_key {
                        if let Some((last_notice, at)) =
                            guard.last_notice_by_session.get(&session_key)
                        {
                            if last_notice == key
                                && now.saturating_sub(*at) < REPEATED_NOTICE_WINDOW_MS
                            {
                                return;
                            }
                        }
                        guard
                            .last_notice_by_session
                            .insert(session_key.clone(), (key.clone(), now));
                    }
                }
            }
            NotificationTrigger::Failed { .. } => {}
        }
        let (title, body) = resolve_title_body(self, params, &trigger);
        self.show_notification(
            app,
            Some(json!({
                "workspaceId": workspace_id,
                "sessionId": session_id,
            })),
            title,
            body,
            NotificationAction::OpenSession {
                workspace_id,
                session_id,
            },
        );
    }

    fn should_notify(
        &self,
        app: &AppHandle,
        params: &Value,
        trigger: &NotificationTrigger,
    ) -> bool {
        let state = self
            .state
            .lock()
            .ok()
            .and_then(|guard| guard.latest_state.clone());
        if let Some(preferences) = state
            .as_ref()
            .and_then(|state| state.get("notificationPreferences"))
        {
            let enabled = match trigger {
                NotificationTrigger::Completed { .. } => {
                    preferences.get("backgroundCompletion")
                }
                NotificationTrigger::Failed { .. } => preferences.get("backgroundFailure"),
                NotificationTrigger::Attention { .. } => preferences.get("attentionNeeded"),
            };
            if enabled.and_then(Value::as_bool) == Some(false) {
                return false;
            }
        }

        let workspace_id = params
            .pointer("/sessionRef/workspaceId")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let session_id = params
            .pointer("/sessionRef/sessionId")
            .and_then(Value::as_str)
            .unwrap_or_default();
        !is_session_actively_viewed(state.as_ref(), workspace_id, session_id, app)
    }

    fn show_notification(
        self: &Arc<Self>,
        app: &AppHandle,
        log_session_ref: Option<Value>,
        title: String,
        body: String,
        action: NotificationAction,
    ) {
        let outgoing = self
            .outgoing
            .lock()
            .ok()
            .and_then(|guard| guard.as_ref().cloned());
        let log_path = env::var("PI_APP_NOTIFICATION_LOG_PATH")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let test_mode = env::var("PI_APP_TEST_MODE").is_ok();
        let app_for_log = app.clone();
        thread::spawn(move || {
            if let Some(path) = log_path {
                if let Some(parent) = std::path::Path::new(&path).parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
                    let record = json!({
                        "sessionRef": log_session_ref,
                        "title": title,
                        "body": body,
                        "timestamp": iso_timestamp_now(),
                    });
                    let _ = writeln!(file, "{record}");
                }
            }
            let _ = app_for_log;
            if test_mode {
                return;
            }
            if let Some(sender) = outgoing {
                let _ = sender.send(OutgoingNotification {
                    title,
                    body,
                    action,
                });
            }
        });
    }

    pub fn notify_release_available(
        self: &Arc<Self>,
        current_version: &str,
        latest_version: &str,
        release_url: &str,
    ) {
        let Some(app) = self
            .context
            .lock()
            .ok()
            .and_then(|guard| guard.as_ref().map(|context| context.app.clone()))
        else {
            return;
        };
        let title = "pi-gui Release Available".to_string();
        let body = format!(
            "Version {latest_version} is available (you have {current_version}). Click to view the release."
        );
        self.show_notification(
            &app,
            None,
            title,
            body,
            NotificationAction::OpenUrl(release_url.to_string()),
        );
    }

    fn handle_action(self: &Arc<Self>, app: &AppHandle, action: NotificationAction) {
        match action {
            NotificationAction::OpenSession {
                workspace_id,
                session_id,
            } => {
                let client = self
                    .context
                    .lock()
                    .ok()
                    .and_then(|guard| guard.as_ref().map(|context| context.client.clone()));
                let app = app.clone();
                thread::spawn(move || {
                    if let Some(client) = client {
                        let _ = client.request(
                            "selectSession",
                            Some(json!({
                                "target": {
                                    "workspaceId": workspace_id,
                                    "sessionId": session_id,
                                }
                            })),
                        );
                    }
                    focus_main_window(&app);
                });
            }
            NotificationAction::OpenUrl(url) => {
                let _ = crate::files::open_url_detached(&url);
            }
        }
    }

    pub fn current_permission_status(&self) -> &'static str {
        if let Some(status) = env_permission_status("PI_APP_TEST_NOTIFICATION_PERMISSION_STATUS") {
            return status;
        }
        if let Ok(guard) = self.state.lock() {
            if guard.permission_overridden {
                return guard.permission_status;
            }
        }
        let status = probe_notification_service_status();
        if let Ok(mut guard) = self.state.lock() {
            guard.permission_status = status;
        }
        status
    }

    pub fn request_permission(self: &Arc<Self>, app: &AppHandle) -> &'static str {
        log_permission_line("PI_APP_TEST_NOTIFICATION_PERMISSION_REQUEST_LOG_PATH");
        if let Some(override_status) =
            env_permission_status("PI_APP_TEST_NOTIFICATION_PERMISSION_REQUEST_RESULT")
        {
            return self.publish_permission_status(app, override_status, true);
        }
        let status = self.current_permission_status();
        self.publish_permission_status(app, status, false)
    }

    fn publish_permission_status(
        &self,
        app: &AppHandle,
        status: &'static str,
        override_status: bool,
    ) -> &'static str {
        let mut changed = false;
        if let Ok(mut guard) = self.state.lock() {
            if guard.permission_status != status {
                guard.permission_status = status;
                changed = true;
            }
            if override_status {
                guard.permission_overridden = true;
            }
        }
        if changed || override_status {
            let _ = app.emit(EVENT_NOTIFICATION_PERMISSION_CHANGED, status);
        }
        status
    }

    pub fn open_system_settings(&self) -> Result<(), String> {
        if let Some(log_path) = env::var("PI_APP_TEST_NOTIFICATION_SETTINGS_LOG_PATH")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
        {
            if let Some(parent) = std::path::Path::new(&log_path).parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            let _ = OpenOptions::new()
                .create(true)
                .append(true)
                .open(log_path)
                .and_then(|mut file| writeln!(file, "{}", iso_timestamp_now()));
            return Ok(());
        }
        open_notification_settings_blocking()
    }
}

fn focus_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn env_permission_status(key: &str) -> Option<&'static str> {
    let raw = env::var(key).ok()?;
    match raw.trim() {
        "granted" => Some("granted"),
        "denied" => Some("denied"),
        "default" => Some("default"),
        "unsupported" => Some("unsupported"),
        "unknown" => Some("unknown"),
        _ => None,
    }
}

fn log_permission_line(key: &str) {
    if let Some(path) = env::var(key)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
    {
        if let Some(parent) = std::path::Path::new(&path).parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .and_then(|mut file| writeln!(file, "{}", iso_timestamp_now()));
    }
}

fn probe_notification_service_status() -> &'static str {
    let Ok(connection) = zbus::blocking::Connection::session() else {
        return "unsupported";
    };
    let Ok(reply) = connection.call_method(
        Some("org.freedesktop.DBus"),
        "/org/freedesktop/DBus",
        Some("org.freedesktop.DBus"),
        "NameHasOwner",
        &("org.freedesktop.Notifications",),
    ) else {
        return "unknown";
    };
    match reply.body().deserialize::<bool>() {
        Ok(true) => "granted",
        Ok(false) => "unsupported",
        Err(_) => "unknown",
    }
}

/// Candidate desktop notification settings launchers, in preference order.
/// Linux only: desktop settings launchers, never macOS preference URLs.
pub fn notification_settings_commands() -> Vec<(&'static str, Vec<&'static str>)> {
    vec![
        ("gnome-control-center", vec!["notifications"]),
        ("systemsettings", vec!["kcm_notifications"]),
        ("systemsettings5", vec!["kcm_notifications"]),
        ("xfce4-notifyd-config", vec![]),
    ]
}

pub fn open_notification_settings_blocking() -> Result<(), String> {
    let commands = notification_settings_commands();
    for (program, args) in &commands {
        let mut command = Command::new(program);
        command.args(args);
        if spawn_detached(&mut command).is_ok() {
            return Ok(());
        }
    }
    // No matching desktop settings app: return gracefully.
    Ok(())
}

fn session_ref(params: &Value) -> Option<(String, String)> {
    let session = params.get("sessionRef")?;
    let workspace_id = session.get("workspaceId")?.as_str()?.to_string();
    let session_id = session.get("sessionId")?.as_str()?.to_string();
    Some((workspace_id, session_id))
}

#[derive(Debug)]
enum NotificationTrigger {
    Completed {
        run_id: Option<String>,
    },
    Failed {
        message: String,
    },
    Attention {
        notice_key: Option<String>,
    },
}

fn notification_trigger(params: &Value) -> Option<NotificationTrigger> {
    match params.get("type").and_then(Value::as_str)? {
        "runCompleted" => Some(NotificationTrigger::Completed {
            run_id: params
                .get("runId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
        }),
        "runFailed" => Some(NotificationTrigger::Failed {
            message: params
                .pointer("/error/message")
                .and_then(Value::as_str)
                .unwrap_or("The run failed")
                .to_string(),
        }),
        "hostUiRequest" => {
            let request = params.get("request")?;
            let kind = request.get("kind").and_then(Value::as_str)?;
            let level = request.get("level").and_then(Value::as_str).unwrap_or("info");
            let requires_attention = matches!(kind, "confirm" | "input" | "select")
                || (kind == "notify" && matches!(level, "warning" | "error"));
            if !requires_attention {
                return None;
            }
            let notice_key = (kind == "notify").then(|| {
                format!(
                    "{level}:{}",
                    request
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                )
            });
            Some(NotificationTrigger::Attention { notice_key })
        }
        _ => None,
    }
}

fn has_pending_dialog(state: Option<&Value>, session_key: &str) -> bool {
    let Some(state) = state else {
        return false;
    };
    state
        .get("sessionExtensionUiBySession")
        .and_then(|map| map.get(session_key))
        .and_then(|ui| ui.get("pendingDialogs"))
        .and_then(Value::as_array)
        .map(|dialogs| !dialogs.is_empty())
        .unwrap_or(false)
}

fn session_title(state: Option<&Value>, workspace_id: &str, session_id: &str) -> Option<String> {
    let workspaces = state?.get("workspaces")?.as_array()?;
    for workspace in workspaces {
        if workspace.get("id").and_then(Value::as_str) != Some(workspace_id) {
            continue;
        }
        let sessions = workspace.get("sessions")?.as_array()?;
        for session in sessions {
            if session.get("id").and_then(Value::as_str) == Some(session_id) {
                return session
                    .get("title")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
            }
        }
    }
    None
}

fn resolve_title_body(
    manager: &NotificationManager,
    params: &Value,
    trigger: &NotificationTrigger,
) -> (String, String) {
    let state = manager
        .state
        .lock()
        .ok()
        .and_then(|guard| guard.latest_state.clone());
    let workspace_id = params
        .pointer("/sessionRef/workspaceId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let session_id = params
        .pointer("/sessionRef/sessionId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let fallback_title = || {
        session_title(state.as_ref(), workspace_id, session_id)
            .unwrap_or_else(|| "pi session".to_string())
    };
    match trigger {
        NotificationTrigger::Completed { .. } => {
            let title = params
                .pointer("/snapshot/title")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
                .unwrap_or_else(fallback_title);
            (title, "Agent finished responding".to_string())
        }
        NotificationTrigger::Failed { message } => (fallback_title(), message.clone()),
        NotificationTrigger::Attention { .. } => {
            let request = params.get("request");
            let kind = request
                .and_then(|request| request.get("kind"))
                .and_then(Value::as_str)
                .unwrap_or_default();
            let body = if kind == "notify" {
                let level = request
                    .and_then(|request| request.get("level"))
                    .and_then(Value::as_str)
                    .unwrap_or("info");
                let message = request
                    .and_then(|request| request.get("message"))
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                format!(
                    "{}: {message}",
                    if level == "error" { "Error" } else { "Warning" }
                )
            } else if matches!(kind, "confirm" | "input" | "select") {
                request
                    .and_then(|request| request.get("title"))
                    .and_then(Value::as_str)
                    .unwrap_or("Needs your input")
                    .to_string()
            } else {
                "Needs your input".to_string()
            };
            (fallback_title(), body)
        }
    }
}

pub fn is_session_actively_viewed(
    state: Option<&Value>,
    workspace_id: &str,
    session_id: &str,
    app: &AppHandle,
) -> bool {
    let Some(state) = state else {
        return false;
    };
    if state.get("activeView").and_then(Value::as_str) != Some("threads") {
        return false;
    }
    if state.get("selectedWorkspaceId").and_then(Value::as_str) != Some(workspace_id)
        || state.get("selectedSessionId").and_then(Value::as_str) != Some(session_id)
    {
        return false;
    }
    let Some(window) = app.get_webview_window("main") else {
        return false;
    };
    if window.is_minimized().unwrap_or(false) {
        return false;
    }
    if !window.is_visible().unwrap_or(false) {
        return false;
    }
    window.is_focused().unwrap_or(false)
}

/// Actions for the freedesktop Notify call. The spec types actions as "as"
/// (flat list of key/label strings); pairs "(ss)" make the daemon reject the call.
pub fn notification_actions() -> Vec<&'static str> {
    vec!["default", "Open"]
}

fn notification_sender_worker(
    receiver: mpsc::Receiver<OutgoingNotification>,
    actions: Arc<Mutex<HashMap<u32, NotificationAction>>>,
) {
    let Ok(connection) = zbus::blocking::Connection::session() else {
        return;
    };
    let Ok(proxy) = zbus::blocking::Proxy::new(
        &connection,
        "org.freedesktop.Notifications",
        "/org/freedesktop/Notifications",
        "org.freedesktop.Notifications",
    ) else {
        return;
    };
    while let Ok(notification) = receiver.recv() {
        let actions_list = notification_actions();
        let hints: HashMap<String, zbus::zvariant::Value<'static>> = HashMap::new();
        let body = (
            "Pi",
            0u32,
            "dialog-information",
            notification.title.as_str(),
            notification.body.as_str(),
            actions_list,
            hints,
            -1i32,
        );
        match proxy.call::<_, _, u32>("Notify", &body) {
            Ok(id) => {
                if let Ok(mut map) = actions.lock() {
                    map.insert(id, notification.action);
                }
            }
            Err(error) => {
                eprintln!("[notifications] failed to show desktop notification: {error}");
            }
        }
    }
}

fn notification_action_worker(manager: Arc<NotificationManager>, app: AppHandle) {
    let Ok(connection) = zbus::blocking::Connection::session() else {
        return;
    };
    let Ok(proxy) = zbus::blocking::Proxy::new(
        &connection,
        "org.freedesktop.Notifications",
        "/org/freedesktop/Notifications",
        "org.freedesktop.Notifications",
    ) else {
        return;
    };
    let Ok(signals) = proxy.receive_signal("ActionInvoked") else {
        return;
    };
    for signal in signals {
        let Ok((id, action_key)) = signal.body().deserialize::<(u32, String)>() else {
            continue;
        };
        if action_key != "default" && action_key != "Open" {
            continue;
        }
        let action = manager
            .actions
            .lock()
            .ok()
            .and_then(|mut map| map.remove(&id));
        if let Some(action) = action {
            manager.handle_action(&app, action);
        }
    }
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or_default()
}

fn iso_timestamp_now() -> String {
    let seconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or_default() as i64;
    let days = seconds.div_euclid(86_400);
    let secs_of_day = seconds.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    let second = secs_of_day % 60;
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.000Z")
}

fn civil_from_days(days_since_epoch: i64) -> (i64, u32, u32) {
    let z = days_since_epoch + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    (year, m as u32, d as u32)
}

#[tauri::command]
pub async fn get_notification_permission_status(
    state: tauri::State<'_, crate::AppState>,
) -> Result<&'static str, String> {
    Ok(state.notifications.current_permission_status())
}

#[tauri::command]
pub async fn request_notification_permission(
    app: AppHandle,
    state: tauri::State<'_, crate::AppState>,
) -> Result<&'static str, String> {
    Ok(state.notifications.request_permission(&app))
}

#[tauri::command]
pub async fn open_system_notification_settings(
    state: tauri::State<'_, crate::AppState>,
) -> Result<(), String> {
    let manager = state.notifications.clone();
    tauri::async_runtime::spawn_blocking(move || manager.open_system_settings())
        .await
        .map_err(|error| format!("notification settings task failed: {error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use zbus::zvariant::{serialized::Context, to_bytes, Endian, Type};

    #[test]
    fn notify_actions_use_freedesktop_string_array_signature() {
        let actions = notification_actions();
        assert_eq!(actions, ["default", "Open"]);
        assert_eq!(<Vec<&str> as Type>::SIGNATURE.to_string(), "as");
        let hints: HashMap<String, zbus::zvariant::Value<'static>> = HashMap::new();
        let body = ("Pi", 0u32, "dialog-information", "t", "b", actions, hints, -1i32);
        assert_eq!(<(&str, u32, &str, &str, &str, Vec<&str>, HashMap<String, zbus::zvariant::Value<'static>>, i32) as Type>::SIGNATURE.to_string(), "(susssasa{sv}i)");
        let ctxt = Context::new_dbus(Endian::Little, 0);
        assert!(to_bytes(ctxt, &body).is_ok());
    }

    #[test]
    fn linux_settings_commands_never_open_apple_urls() {
        let commands = notification_settings_commands();
        assert!(!commands.is_empty());
        for (program, args) in &commands {
            let joined = format!("{program} {}", args.join(" "));
            assert!(!joined.contains("x-apple"));
            assert!(!joined.contains("apple.com"));
            assert!(!joined.contains("open "));
        }
        assert!(commands
            .iter()
            .any(|(program, args)| *program == "gnome-control-center" && *args == ["notifications"]));
        assert!(commands.iter().any(|(program, args)| {
            *program == "systemsettings" && *args == ["kcm_notifications"]
        }));
        assert!(commands
            .iter()
            .any(|(program, _)| *program == "xfce4-notifyd-config"));
    }

    #[test]
    fn only_attention_requests_trigger_notifications() {
        let confirm = json!({
            "type": "hostUiRequest",
            "request": { "kind": "confirm", "title": "Proceed?" }
        });
        assert!(matches!(
            notification_trigger(&confirm),
            Some(NotificationTrigger::Attention { .. })
        ));
        let info_notice = json!({
            "type": "hostUiRequest",
            "request": { "kind": "notify", "level": "info", "message": "hello" }
        });
        assert!(notification_trigger(&info_notice).is_none());
        let warning = json!({
            "type": "hostUiRequest",
            "request": { "kind": "notify", "level": "warning", "message": "watch out" }
        });
        assert!(matches!(
            notification_trigger(&warning),
            Some(NotificationTrigger::Attention { notice_key: Some(_) })
        ));
    }

    #[test]
    fn parses_run_events() {
        let completed = json!({
            "type": "runCompleted",
            "sessionRef": { "workspaceId": "w", "sessionId": "s" },
            "runId": "r1",
            "snapshot": { "title": "My thread" }
        });
        assert!(matches!(
            notification_trigger(&completed),
            Some(NotificationTrigger::Completed { run_id: Some(_) })
        ));
        let failed = json!({
            "type": "runFailed",
            "error": { "message": "boom" }
        });
        match notification_trigger(&failed) {
            Some(NotificationTrigger::Failed { message }) => assert_eq!(message, "boom"),
            other => panic!("expected failed trigger, got {other:?}"),
        }
    }

    #[test]
    fn timestamp_is_iso_like() {
        let timestamp = iso_timestamp_now();
        assert_eq!(timestamp.len(), 24);
        assert!(timestamp.ends_with('Z'));
        assert!(timestamp.contains('T'));
    }
}
