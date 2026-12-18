mod pi_core;
mod rpc;

use pi_core::{PiCoreSupervisor, SupervisorConfig};
use serde::Serialize;
use std::sync::Mutex;
use tauri::{Manager, RunEvent};

struct AppState {
    supervisor: Mutex<PiCoreSupervisor>,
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

#[tauri::command]
fn ping_pi_core(state: tauri::State<'_, AppState>) -> Result<PingPiCoreResult, String> {
    let supervisor = state
        .supervisor
        .lock()
        .map_err(|_| "pi-core supervisor lock is poisoned".to_string())?;
    let socket_path = supervisor.config().socket_path.clone();
    let (hello, pong) = supervisor
        .hello_and_ping()
        .map_err(|error| format!("pi-core handshake and ping failed: {error}"))?;
    Ok(PingPiCoreResult {
        pong,
        status: "ok".to_string(),
        socket_path: socket_path.display().to_string(),
        core_version: hello.core_version,
        protocol_version: hello.protocol_version,
        max_message_bytes: hello.max_message_bytes,
    })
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
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .setup(|app| {
            let config = SupervisorConfig::from_env().map_err(std::io::Error::other)?;
            let supervisor = PiCoreSupervisor::start(config).map_err(std::io::Error::other)?;
            app.manage(AppState {
                supervisor: Mutex::new(supervisor),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![ping_pi_core])
        .build(tauri::generate_context!())
        .expect("error while building Pi Linux shell");

    app.run(|app_handle, event| match event {
        RunEvent::ExitRequested { .. } | RunEvent::Exit => {
            if let Some(state) = app_handle.try_state::<AppState>() {
                shutdown_pi_core(&state);
            }
        }
        _ => {}
    });
}
