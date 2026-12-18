//! Native Linux file/folder dialogs and composer attachment conversion.

use crate::clipboard::{
    image_dimensions_from_bytes, validate_image_bytes, validate_image_dimensions,
};
use crate::rpc::PiCoreRpcClient;
use crate::util::random_id;
use base64::Engine;
use gtk::prelude::*;
use serde::Serialize;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc};
use std::time::Duration;
use tauri::{Emitter, Manager};

const EVENT_WORKSPACE_PICKED: &str = "pi-gui:workspace-picked";

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "kind")]
pub enum ComposerAttachment {
    #[serde(rename = "image")]
    Image {
        id: String,
        name: String,
        #[serde(rename = "mimeType")]
        mime_type: String,
        data: String,
    },
    #[serde(rename = "file")]
    File {
        id: String,
        name: String,
        #[serde(rename = "mimeType")]
        mime_type: String,
        #[serde(rename = "fsPath")]
        fs_path: String,
        #[serde(rename = "sizeBytes", skip_serializing_if = "Option::is_none")]
        size_bytes: Option<u64>,
    },
}

pub fn mime_type_for_path(file_path: &str) -> &'static str {
    let extension = Path::new(file_path)
        .extension()
        .and_then(|value| value.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    match extension.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        _ => "application/octet-stream",
    }
}

pub fn composer_attachment_from_path(path: &Path) -> Result<ComposerAttachment, String> {
    let metadata = std::fs::metadata(path)
        .map_err(|error| format!("Failed to read {}: {error}", path.display()))?;
    if metadata.is_dir() {
        return Err(format!("Cannot attach a directory: {}", path.display()));
    }
    let fs_path = path.to_string_lossy().to_string();
    let name = path
        .file_name()
        .and_then(|value| value.to_str())
        .filter(|value| !value.is_empty())
        .unwrap_or("attached-file")
        .to_string();
    let mime_type = mime_type_for_path(&fs_path);
    if mime_type.starts_with("image/") {
        let file_size = metadata.len() as usize;
        validate_image_bytes(file_size)?;
        let bytes = std::fs::read(path)
            .map_err(|error| format!("Failed to read {}: {error}", path.display()))?;
        validate_image_bytes(bytes.len())?;
        if let Some((width, height)) = image_dimensions_from_bytes(&bytes, mime_type) {
            validate_image_dimensions(width, height)?;
        }
        let data = base64::engine::general_purpose::STANDARD.encode(&bytes);
        return Ok(ComposerAttachment::Image {
            id: random_id("attachment"),
            name,
            mime_type: mime_type.to_string(),
            data,
        });
    }
    Ok(ComposerAttachment::File {
        id: random_id("attachment"),
        name,
        mime_type: mime_type.to_string(),
        fs_path,
        size_bytes: Some(metadata.len()),
    })
}

pub fn read_composer_attachments_from_paths(
    paths: &[PathBuf],
) -> Result<Vec<ComposerAttachment>, String> {
    let mut attachments = Vec::with_capacity(paths.len());
    for path in paths {
        attachments.push(composer_attachment_from_path(path)?);
    }
    Ok(attachments)
}

async fn show_native_chooser(
    app: &tauri::AppHandle,
    action: gtk::FileChooserAction,
    multiple: bool,
    title: &'static str,
) -> Result<Vec<PathBuf>, String> {
    let (sender, receiver) = mpsc::sync_channel::<Vec<PathBuf>>(1);
    let app_handle = app.clone();
    let app_handle_for_dialog = app_handle.clone();
    app_handle
        .run_on_main_thread(move || {
            let parent = app_handle_for_dialog
                .get_webview_window("main")
                .and_then(|window| window.gtk_window().ok());
            let dialog = gtk::FileChooserNative::new(
                Some(title),
                None::<&gtk::Window>,
                action,
                Some("Select"),
                Some("Cancel"),
            );
            if let Some(parent) = parent.as_ref() {
                dialog.set_transient_for(Some(parent));
            }
            dialog.set_modal(true);
            if multiple {
                dialog.set_select_multiple(true);
            }
            let response = dialog.run();
            let paths = if response == gtk::ResponseType::Accept {
                dialog.filenames()
            } else {
                Vec::new()
            };
            let _ = sender.send(paths);
        })
        .map_err(|error| format!("Failed to open native dialog: {error}"))?;

    tauri::async_runtime::spawn_blocking(move || {
        receiver
            .recv_timeout(Duration::from_secs(60 * 60))
            .map_err(|_| "File dialog did not return a selection.".to_string())
    })
    .await
    .map_err(|error| format!("File dialog task failed: {error}"))?
}

async fn rpc_call(
    client: Arc<PiCoreRpcClient>,
    method: &'static str,
    params: Option<Value>,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || client.request(method, params))
        .await
        .map_err(|error| format!("pi-core request task failed: {error}"))?
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn pick_workspace(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::AppState>,
) -> Result<Value, String> {
    let paths = show_native_chooser(
        &app,
        gtk::FileChooserAction::SelectFolder,
        false,
        "Open workspace folder",
    )
    .await?;
    let client = state.client.clone();
    let Some(path) = paths.first() else {
        return rpc_call(client, "getState", None).await;
    };
    let path_string = path.to_string_lossy().to_string();
    let mut next_state = rpc_call(
        client.clone(),
        "addWorkspace",
        Some(json!({ "path": path_string })),
    )
    .await?;
    let workspace_id = next_state
        .get("selectedWorkspaceId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if !workspace_id.is_empty() {
        let _ = app.emit(EVENT_WORKSPACE_PICKED, workspace_id);
        if next_state.get("activeView").and_then(Value::as_str) != Some("new-thread") {
            next_state = rpc_call(
                client,
                "setActiveView",
                Some(json!({ "view": "new-thread" })),
            )
            .await?;
        }
    }
    Ok(next_state)
}

#[tauri::command]
pub async fn pick_composer_attachments(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::AppState>,
) -> Result<Value, String> {
    let paths = show_native_chooser(
        &app,
        gtk::FileChooserAction::Open,
        true,
        "Attach files",
    )
    .await?;
    let client = state.client.clone();
    if paths.is_empty() {
        return rpc_call(client, "getState", None).await;
    }
    let attachments = tauri::async_runtime::spawn_blocking(move || {
        read_composer_attachments_from_paths(&paths)
    })
    .await
    .map_err(|error| format!("attachment read task failed: {error}"))??;
    if attachments.is_empty() {
        return rpc_call(client, "getState", None).await;
    }
    rpc_call(
        client,
        "addComposerAttachments",
        Some(json!({ "attachments": attachments })),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::clipboard::{
        encode_raw_image_to_png, RawPixbuf, IMAGE_BYTES_LIMIT_MESSAGE, IMAGE_PIXELS_LIMIT_MESSAGE,
    };
    use std::fs;

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("pi-gui-{label}-{}", random_id("t")));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn maps_supported_image_extensions_and_other_files() {
        assert_eq!(mime_type_for_path("/tmp/a.png"), "image/png");
        assert_eq!(mime_type_for_path("/tmp/a.JPG"), "image/jpeg");
        assert_eq!(mime_type_for_path("/tmp/a.jpeg"), "image/jpeg");
        assert_eq!(mime_type_for_path("/tmp/a.gif"), "image/gif");
        assert_eq!(mime_type_for_path("/tmp/a.webp"), "image/webp");
        assert_eq!(mime_type_for_path("/tmp/notes.txt"), "application/octet-stream");
    }

    #[test]
    fn converts_image_and_file_paths_to_attachments() {
        let dir = temp_dir("attachments");
        let png_path = dir.join("pixel.png");
        let png = encode_raw_image_to_png(&RawPixbuf {
            width: 2,
            height: 2,
            rowstride: 8,
            channels: 4,
            has_alpha: true,
            pixels: vec![0; 2 * 8],
        })
        .expect("encode png");
        fs::write(&png_path, &png).expect("write png");
        let note_path = dir.join("notes.txt");
        fs::write(&note_path, "hello").expect("write note");

        match composer_attachment_from_path(&png_path).expect("image attachment") {
            ComposerAttachment::Image {
                name,
                mime_type,
                data,
                ..
            } => {
                assert_eq!(name, "pixel.png");
                assert_eq!(mime_type, "image/png");
                assert_eq!(
                    base64::engine::general_purpose::STANDARD
                        .decode(data)
                        .expect("decode base64"),
                    png
                );
            }
            other => panic!("expected image attachment, got {other:?}"),
        }
        match composer_attachment_from_path(&note_path).expect("file attachment") {
            ComposerAttachment::File {
                name,
                mime_type,
                fs_path,
                size_bytes,
                ..
            } => {
                assert_eq!(name, "notes.txt");
                assert_eq!(mime_type, "application/octet-stream");
                assert_eq!(fs_path, note_path.to_string_lossy());
                assert_eq!(size_bytes, Some(5));
            }
            other => panic!("expected file attachment, got {other:?}"),
        }
        fs::remove_dir_all(dir).expect("remove temp dir");
    }

    #[test]
    fn rejects_oversized_image_dimensions_and_bytes() {
        let dir = temp_dir("oversized");
        let huge_dimensions = dir.join("huge.png");
        let mut png = encode_raw_image_to_png(&RawPixbuf {
            width: 1,
            height: 1,
            rowstride: 4,
            channels: 4,
            has_alpha: true,
            pixels: vec![0; 4],
        })
        .expect("encode png");
        // Patch PNG IHDR width to 8193.
        png[16..20].copy_from_slice(&8_193u32.to_be_bytes());
        fs::write(&huge_dimensions, &png).expect("write png");
        assert_eq!(
            composer_attachment_from_path(&huge_dimensions).expect_err("pixels limit"),
            IMAGE_PIXELS_LIMIT_MESSAGE
        );

        let huge_bytes = dir.join("huge-bytes.png");
        let file = fs::File::create(&huge_bytes).expect("create file");
        file.set_len((crate::clipboard::COMPOSER_IMAGE_MAX_BYTES + 1) as u64)
            .expect("sparse file");
        assert_eq!(
            composer_attachment_from_path(&huge_bytes).expect_err("bytes limit"),
            IMAGE_BYTES_LIMIT_MESSAGE
        );
        fs::remove_dir_all(dir).expect("remove temp dir");
    }
}
