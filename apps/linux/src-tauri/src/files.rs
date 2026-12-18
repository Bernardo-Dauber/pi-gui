//! External URL opening, file reveal and workspace path safety helpers.

use crate::rpc::PiCoreRpcClient;
use crate::util::spawn_detached;
use serde_json::Value;
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use url::Url;

/// Matches Electron's `parseExternalWebUrl`: only http and https are opened externally.
pub fn validate_external_url(raw: &str) -> Result<String, String> {
    let parsed = Url::parse(raw).map_err(|_| format!("Refusing to open unsupported URL: {raw}"))?;
    match parsed.scheme() {
        "http" | "https" => Ok(parsed.to_string()),
        _ => Err(format!("Refusing to open unsupported URL: {raw}")),
    }
}

pub fn open_url_detached(url: &str) -> Result<(), String> {
    let mut xdg = Command::new("xdg-open");
    xdg.arg(url);
    if spawn_detached(&mut xdg).is_ok() {
        return Ok(());
    }
    let mut gio = Command::new("gio");
    gio.args(["open", url]);
    spawn_detached(&mut gio)
}

pub fn open_path_detached(path: &Path) -> Result<(), String> {
    let target = path.to_string_lossy().to_string();
    let mut xdg = Command::new("xdg-open");
    xdg.arg(&target);
    if spawn_detached(&mut xdg).is_ok() {
        return Ok(());
    }
    let mut gio = Command::new("gio");
    gio.args(["open", &target]);
    spawn_detached(&mut gio)
}

/// Directory xdg-open should show when FileManager1 is unavailable.
pub fn reveal_fallback_target(path: &Path, is_directory: bool) -> Result<PathBuf, String> {
    if is_directory {
        Ok(path.to_path_buf())
    } else {
        path.parent()
            .map(Path::to_path_buf)
            .ok_or_else(|| format!("Cannot reveal path without a parent directory: {}", path.display()))
    }
}

fn try_file_manager_show_items(path: &Path) -> Result<(), String> {
    let url = Url::from_file_path(path)
        .map_err(|_| format!("Cannot build file URL for: {}", path.display()))?;
    let uri = url.to_string();
    let connection = zbus::blocking::Connection::session()
        .map_err(|error| format!("No D-Bus session bus: {error}"))?;
    connection
        .call_method(
            Some("org.freedesktop.FileManager1"),
            "/org/freedesktop/FileManager1",
            Some("org.freedesktop.FileManager1"),
            "ShowItems",
            &(vec![uri], ""),
        )
        .map_err(|error| format!("FileManager1 ShowItems failed: {error}"))?;
    Ok(())
}

/// Reveals a path: D-Bus FileManager1 selection first, then xdg-open parent directory.
pub fn reveal_path_blocking(path: &Path) -> Result<(), String> {
    let metadata = std::fs::metadata(path)
        .map_err(|error| format!("Path does not exist: {} ({error})", path.display()))?;
    if try_file_manager_show_items(path).is_ok() {
        return Ok(());
    }
    let target = reveal_fallback_target(path, metadata.is_dir())?;
    open_path_detached(&target)
}

pub fn normalize_lexical(path: &Path) -> PathBuf {
    let mut result = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if !result.pop() {
                    result.push("..");
                }
            }
            other => result.push(other.as_os_str()),
        }
    }
    if result.as_os_str().is_empty() {
        PathBuf::from(".")
    } else {
        result
    }
}

pub fn resolve_workspace_path(workspace_path: &str, file_path: &str) -> Result<PathBuf, String> {
    let root = normalize_lexical(Path::new(workspace_path));
    let candidate = if Path::new(file_path).is_absolute() {
        normalize_lexical(Path::new(file_path))
    } else {
        normalize_lexical(&root.join(file_path))
    };
    if !candidate.starts_with(&root) {
        return Err("Path escapes workspace".to_string());
    }
    Ok(candidate)
}

pub fn resolve_existing_workspace_path(
    workspace_path: &str,
    file_path: &str,
) -> Result<PathBuf, String> {
    let resolved = resolve_workspace_path(workspace_path, file_path)?;
    let real_root = std::fs::canonicalize(workspace_path)
        .map_err(|error| format!("Workspace is unavailable: {error}"))?;
    let real_target = std::fs::canonicalize(&resolved)
        .map_err(|error| format!("File does not exist: {error}"))?;
    if !real_target.starts_with(&real_root) {
        return Err("Path escapes workspace".to_string());
    }
    Ok(real_target)
}

pub fn workspace_path_from_state(state: &Value, workspace_id: &str) -> Option<PathBuf> {
    let workspaces = state.get("workspaces")?.as_array()?;
    workspaces.iter().find_map(|workspace| {
        if workspace.get("id").and_then(Value::as_str) != Some(workspace_id) {
            return None;
        }
        workspace
            .get("path")
            .and_then(Value::as_str)
            .map(PathBuf::from)
    })
}

pub async fn workspace_path_for_id(
    client: Arc<PiCoreRpcClient>,
    workspace_id: String,
) -> Result<PathBuf, String> {
    let state = tauri::async_runtime::spawn_blocking(move || client.request("getState", None))
        .await
        .map_err(|error| format!("workspace lookup task failed: {error}"))?
        .map_err(|error| error.to_string())?;
    workspace_path_from_state(&state, &workspace_id)
        .ok_or_else(|| format!("Unknown workspace: {workspace_id}"))
}

#[tauri::command]
pub async fn open_external_url(url: String) -> Result<(), String> {
    let parsed = validate_external_url(&url)?;
    tauri::async_runtime::spawn_blocking(move || open_url_detached(&parsed))
        .await
        .map_err(|error| format!("open external task failed: {error}"))?
}

#[tauri::command]
pub async fn reveal_path(path: String) -> Result<(), String> {
    let path = PathBuf::from(path);
    tauri::async_runtime::spawn_blocking(move || reveal_path_blocking(&path))
        .await
        .map_err(|error| format!("reveal path task failed: {error}"))?
}

#[tauri::command]
pub async fn open_workspace_in_finder(
    state: tauri::State<'_, crate::AppState>,
    workspace_id: String,
) -> Result<(), String> {
    let path = workspace_path_for_id(state.client.clone(), workspace_id).await?;
    tauri::async_runtime::spawn_blocking(move || open_path_detached(&path))
        .await
        .map_err(|error| format!("open folder task failed: {error}"))?
}

#[tauri::command]
pub async fn reveal_workspace_file(
    state: tauri::State<'_, crate::AppState>,
    workspace_id: String,
    file_path: String,
) -> Result<(), String> {
    let workspace_path = workspace_path_for_id(state.client.clone(), workspace_id).await?;
    tauri::async_runtime::spawn_blocking(move || {
        let target = resolve_existing_workspace_path(
            &workspace_path.to_string_lossy(),
            &file_path,
        )?;
        reveal_path_blocking(&target)
    })
    .await
    .map_err(|error| format!("reveal workspace file task failed: {error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::util::random_id;
    use serde_json::json;
    use std::fs;

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("pi-gui-{label}-{}", random_id("t")));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn only_http_and_https_urls_are_allowed() {
        assert!(validate_external_url("https://example.com/path").is_ok());
        assert!(validate_external_url("http://localhost:3000").is_ok());
        assert!(validate_external_url("file:///etc/passwd").is_err());
        assert!(validate_external_url("javascript:alert(1)").is_err());
        assert!(validate_external_url("not a url").is_err());
    }

    #[test]
    fn workspace_paths_reject_traversal_before_and_after_symlinks() {
        let dir = temp_dir("workspace");
        let outside = temp_dir("outside");
        let inside_file = dir.join("file.txt");
        fs::write(&inside_file, "hello").expect("write file");
        let outside_file = outside.join("secret.txt");
        fs::write(&outside_file, "secret").expect("write file");

        assert!(resolve_existing_workspace_path(
            dir.to_str().expect("utf8"),
            "file.txt"
        )
        .is_ok());
        assert!(resolve_existing_workspace_path(
            dir.to_str().expect("utf8"),
            "../outside/secret.txt"
        )
        .is_err());
        assert!(resolve_existing_workspace_path(
            dir.to_str().expect("utf8"),
            outside_file.to_str().expect("utf8")
        )
        .is_err());

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside_file, dir.join("link.txt")).expect("symlink");
            assert!(resolve_existing_workspace_path(
                dir.to_str().expect("utf8"),
                "link.txt"
            )
            .is_err());
        }

        fs::remove_dir_all(dir).expect("remove temp dir");
        fs::remove_dir_all(outside).expect("remove temp dir");
    }

    #[test]
    fn reveal_fallback_opens_parent_for_files() {
        let file = Path::new("/tmp/workspace/file.txt");
        assert_eq!(
            reveal_fallback_target(file, false).expect("parent"),
            PathBuf::from("/tmp/workspace")
        );
        assert_eq!(
            reveal_fallback_target(Path::new("/tmp/workspace"), true).expect("dir"),
            PathBuf::from("/tmp/workspace")
        );
    }

    #[test]
    fn finds_workspace_path_in_state() {
        let state = json!({
            "workspaces": [
                { "id": "one", "path": "/tmp/one" },
                { "id": "two", "path": "/tmp/two" }
            ]
        });
        assert_eq!(
            workspace_path_from_state(&state, "two"),
            Some(PathBuf::from("/tmp/two"))
        );
        assert_eq!(workspace_path_from_state(&state, "missing"), None);
    }
}
