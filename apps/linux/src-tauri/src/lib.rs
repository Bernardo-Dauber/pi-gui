mod clipboard;
mod close_handshake;
mod extension_protocol;
mod external_links;
mod navigation_guard;
mod dialogs;
mod editors;
mod files;
mod image_protocol;
mod notifications;
mod path_augment;
mod pi_core;
mod rpc;
mod theme;
mod updater;
mod util;

use close_handshake::{CloseHandshake, DRAFT_FLUSH_TIMEOUT, QUIT_FLUSH_TIMEOUT};
use navigation_guard::NavigationGuard;
use pi_core::{PiCoreSupervisor, SupervisorConfig};
use rpc::{HelloInfo, PiCoreRpcClient, PROTOCOL_VERSION};
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::webview::NewWindowResponse;
use tauri::{Emitter, Manager, RunEvent, WebviewWindowBuilder};

const EVENT_FLUSH_PENDING_COMPOSER_DRAFT: &str = "pi-gui:flush-pending-composer-draft";
const EVENT_WINDOW_MAXIMIZED_CHANGED: &str = "pi-gui:window-maximized-changed";
const EVENT_WINDOW_FOCUSED: &str = "pi-gui:window-focused";

struct AppState {
    supervisor: Mutex<PiCoreSupervisor>,
    client: Arc<PiCoreRpcClient>,
    hello: HelloInfo,
    socket_path: PathBuf,
    close_handshake: Arc<CloseHandshake>,
    window_maximized: AtomicBool,
    theme: Arc<theme::ThemeManager>,
    editors: Arc<editors::EditorService>,
    notifications: Arc<notifications::NotificationManager>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PingPiCoreResult {
    pong: bool,
    status: String,
    socket_path: String,
    core_version: String,
    protocol_version: u32,
    max_message_bytes: u64,
}

#[derive(Debug, Serialize)]
struct AppInfo {
    platform: &'static str,
    versions: BTreeMap<String, String>,
}

#[tauri::command]
fn ping_pi_core(state: tauri::State<'_, AppState>) -> Result<PingPiCoreResult, String> {
    let pong = state
        .client
        .ping()
        .map_err(|error| format!("pi-core ping failed: {error}"))?;
    Ok(PingPiCoreResult {
        pong,
        status: "ok".to_string(),
        socket_path: state.socket_path.display().to_string(),
        core_version: state.hello.core_version.clone(),
        protocol_version: state.hello.protocol_version,
        max_message_bytes: state.hello.max_message_bytes,
    })
}

#[tauri::command]
async fn pi_core_invoke(
    state: tauri::State<'_, AppState>,
    method: String,
    params: Option<Value>,
) -> Result<Value, String> {
    let client = state.client.clone();
    tauri::async_runtime::spawn_blocking(move || client.request(&method, params))
        .await
        .map_err(|error| format!("pi-core request task failed: {error}"))?
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn pi_core_notify(
    state: tauri::State<'_, AppState>,
    method: String,
    params: Option<Value>,
) -> Result<(), String> {
    state
        .client
        .notify(&method, params)
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn pending_composer_draft_flushed(state: tauri::State<'_, AppState>, request_id: u64) -> bool {
    state.close_handshake.acknowledge(request_id)
}

#[tauri::command]
fn app_info(app: tauri::AppHandle) -> AppInfo {
    let package = app.package_info();
    let mut versions = BTreeMap::new();
    versions.insert("app".to_string(), package.version.to_string());
    versions.insert("tauri".to_string(), tauri::VERSION.to_string());
    versions.insert("platform".to_string(), std::env::consts::OS.to_string());
    versions.insert("arch".to_string(), std::env::consts::ARCH.to_string());
    AppInfo {
        platform: "linux",
        versions,
    }
}

#[tauri::command]
fn relaunch_application(app: tauri::AppHandle, state: tauri::State<'_, AppState>) {
    shutdown_pi_core(&state);
    app.restart();
}

#[tauri::command]
fn open_external(url: String) -> Result<(), String> {
    external_links::open_external_url(&url)
}

fn shutdown_pi_core(state: &AppState) {
    match state.supervisor.lock() {
        Ok(mut supervisor) => {
            if let Err(error) = supervisor.stop() {
                eprintln!("[pi-gui-linux] pi-core shutdown failed: {error}");
            }
        }
        Err(_) => eprintln!("[pi-gui-linux] pi-core supervisor lock is poisoned"),
    }
}

pub fn run() {
    path_augment::apply_path_augmentation();
    let protocol_client: Arc<Mutex<Option<Arc<PiCoreRpcClient>>>> = Arc::new(Mutex::new(None));
    let protocol_client_for_handler = protocol_client.clone();
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .register_asynchronous_uri_scheme_protocol(
            extension_protocol::SCHEME,
            |ctx, request, responder| {
                let client = ctx
                    .app_handle()
                    .try_state::<AppState>()
                    .map(|state| state.client.clone());
                tauri::async_runtime::spawn_blocking(move || {
                    let response = extension_protocol::handle_request(&request, |method, params| {
                        match client.as_ref() {
                            Some(client) => client.request(method, Some(params)),
                            None => Err(rpc::RpcError::Protocol(
                                "pi-core is not ready".to_string(),
                            )),
                        }
                    });
                    responder.respond(response);
                });
            },
        )
        .register_asynchronous_uri_scheme_protocol(
            image_protocol::SCHEME,
            move |_context, request, responder| {
                let client = protocol_client_for_handler
                    .lock()
                    .ok()
                    .and_then(|guard| guard.clone());
                let uri = request.uri().to_string();
                std::thread::spawn(move || {
                    let response = image_protocol::handle_request(&uri, client.as_deref());
                    responder.respond(response);
                });
            },
        )
        .setup(move |app| {
            let config = SupervisorConfig::from_env().map_err(std::io::Error::other)?;
            let socket_path = config.socket_path.clone();
            let supervisor = PiCoreSupervisor::start(config).map_err(std::io::Error::other)?;
            let app_handle = app.handle().clone();
            let notification_manager = Arc::new(notifications::NotificationManager::new());
            let notifications_for_rpc = notification_manager.clone();
            let app_handle_for_rpc = app_handle.clone();
            let client = Arc::new(
                PiCoreRpcClient::connect_with_notifications(&socket_path, move |method, params| {
                    notifications_for_rpc.handle_pi_core_event(
                        &app_handle_for_rpc,
                        &method,
                        &params,
                    );
                    if let Err(error) = app_handle_for_rpc.emit(&method, params) {
                        eprintln!(
                            "[pi-gui-linux] failed to forward pi-core event {method}: {error}"
                        );
                    }
                })
                .map_err(std::io::Error::other)?,
            );
            let hello = client
                .hello(PROTOCOL_VERSION)
                .map_err(std::io::Error::other)?;
            if let Ok(mut slot) = protocol_client.lock() {
                *slot = Some(client.clone());
            }
            let initial_state = client.request("getState", None).unwrap_or(Value::Null);
            notification_manager.set_initial_state(initial_state.clone());
            notification_manager.start(&app_handle, client.clone());

            let theme_manager = Arc::new(theme::ThemeManager::from_initial_state(&initial_state));
            if let Some(window) = app.get_webview_window("main") {
                if let Ok(window_theme) = window.theme() {
                    match window_theme {
                        tauri::Theme::Dark => {
                            theme_manager.set_system_theme("dark");
                        }
                        tauri::Theme::Light => {
                            theme_manager.set_system_theme("light");
                        }
                        _ => {}
                    }
                }
            }
            theme_manager.start_monitor(app_handle.clone());

            let editor_service = Arc::new(editors::EditorService::new());

            let current_version = app.package_info().version.to_string();
            let notifications_for_updates = notification_manager.clone();
            let _update_stop = updater::init_update_checker(
                current_version,
                Arc::new(move |current, latest, release_url| {
                    notifications_for_updates.notify_release_available(
                        &current,
                        &latest,
                        &release_url,
                    );
                }),
            );

            app.manage(AppState {
                supervisor: Mutex::new(supervisor),
                client,
                hello,
                socket_path,
                close_handshake: Arc::new(CloseHandshake::new()),
                window_maximized: AtomicBool::new(false),
                theme: theme_manager,
                editors: editor_service,
                notifications: notification_manager,
            });
            let window_config = app
                .config()
                .app
                .windows
                .iter()
                .find(|window| window.label == "main")
                .cloned()
                .ok_or_else(|| {
                    std::io::Error::new(
                        std::io::ErrorKind::NotFound,
                        "main window configuration is missing",
                    )
                })?;
            let mut navigation_guard = NavigationGuard::default();
            if let Some(dev_url) = app.config().build.dev_url.as_ref() {
                navigation_guard.allow_app_url(dev_url);
            }
            let navigation_guard_for_window = navigation_guard.clone();
            let navigation_guard_for_popup = navigation_guard;
            WebviewWindowBuilder::from_config(app.handle(), &window_config)
                .map_err(std::io::Error::other)?
                .on_navigation(move |url| navigation_guard_for_window.allows(url))
                .on_new_window(move |url, _features| {
                    if matches!(url.scheme(), "http" | "https")
                        && !navigation_guard_for_popup.is_app_origin(&url)
                    {
                        if let Err(error) = external_links::open_external_url(url.as_str()) {
                            eprintln!("[pi-gui-linux] failed to open popup URL: {error}");
                        }
                    }
                    NewWindowResponse::Deny
                })
                .build()
                .map_err(std::io::Error::other)?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            ping_pi_core,
            pi_core_invoke,
            pi_core_notify,
            pending_composer_draft_flushed,
            app_info,
            relaunch_application,
            open_external,
            clipboard::read_clipboard_image,
            dialogs::pick_workspace,
            dialogs::pick_composer_attachments,
            editors::list_editors,
            editors::set_preferred_editor,
            editors::open_workspace_in_editor,
            editors::open_in_editor,
            editors::open_file_in_editor,
            files::open_external_url,
            files::reveal_path,
            files::open_workspace_in_finder,
            files::reveal_workspace_file,
            notifications::get_notification_permission_status,
            notifications::request_notification_permission,
            notifications::open_system_notification_settings,
            theme::get_theme_mode,
            theme::get_resolved_theme,
            theme::set_theme_mode,
            updater::check_for_update_command
        ])
        .build(tauri::generate_context!())
        .expect("error while building Pi Linux shell");

    app.run(|app_handle, event| match event {
        RunEvent::WindowEvent {
            label,
            event: tauri::WindowEvent::CloseRequested { api, .. },
            ..
        } if label == "main" => {
            api.prevent_close();
            let Some(state) = app_handle.try_state::<AppState>() else {
                return;
            };
            let Some((request_id, receiver)) = state
                .close_handshake
                .begin_close(QUIT_FLUSH_TIMEOUT)
            else {
                return;
            };
            let handshake = state.close_handshake.clone();
            if let Err(error) =
                app_handle.emit(EVENT_FLUSH_PENDING_COMPOSER_DRAFT, request_id)
            {
                eprintln!(
                    "[pi-gui-linux] failed to request composer draft flush: {error}"
                );
            }
            let close_handle = app_handle.clone();
            std::thread::spawn(move || {
                let outcome =
                    handshake.wait_for_ack(request_id, &receiver, DRAFT_FLUSH_TIMEOUT);
                if outcome != close_handshake::FlushOutcome::Acknowledged {
                    eprintln!(
                        "[pi-gui-linux] composer draft flush did not finish before close ({outcome:?})"
                    );
                }
                if let Some(window) = close_handle.get_webview_window("main") {
                    let _ = window.destroy();
                }
                close_handle.exit(0);
            });
        }
        RunEvent::WindowEvent {
            label,
            event: tauri::WindowEvent::Focused(true),
            ..
        } if label == "main" => {
            let _ = app_handle.emit(EVENT_WINDOW_FOCUSED, ());
        }
        RunEvent::WindowEvent {
            label,
            event: tauri::WindowEvent::ThemeChanged(theme),
            ..
        } if label == "main" => {
            if let Some(state) = app_handle.try_state::<AppState>() {
                state.theme.on_window_theme(app_handle, theme);
            }
        }
        RunEvent::WindowEvent {
            label,
            event: tauri::WindowEvent::Resized(_),
            ..
        } if label == "main" => {
            if let Some(window) = app_handle.get_webview_window(&label) {
                let maximized = window.is_maximized().unwrap_or(false);
                if let Some(state) = app_handle.try_state::<AppState>() {
                    let previous = state.window_maximized.swap(maximized, Ordering::SeqCst);
                    if previous != maximized {
                        let _ = app_handle.emit(EVENT_WINDOW_MAXIMIZED_CHANGED, maximized);
                    }
                }
            }
        }
        RunEvent::ExitRequested { .. } | RunEvent::Exit => {
            if let Some(state) = app_handle.try_state::<AppState>() {
                state.theme.shutdown();
                shutdown_pi_core(&state);
            }
        }
        _ => {}
    });
}
