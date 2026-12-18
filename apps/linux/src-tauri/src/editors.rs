//! Linux editor catalog, detection and launch support.
//!
//! Mirrors `apps/desktop/electron/platform/editors/`: PATH executables win over
//! `.desktop` entries, entries without a POSIX command fall back to
//! `gtk-launch` or `gio`, and launches are detached from the shell.

use crate::files;
use crate::util::spawn_detached;
use serde::Serialize;
use std::collections::HashSet;
use std::env;
use std::ffi::OsString;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EditorDefinition {
    pub id: &'static str,
    pub label: &'static str,
    pub short_label: &'static str,
    pub posix_commands: &'static [&'static str],
    pub linux_desktop_ids: &'static [&'static str],
}

pub const EDITOR_CATALOG: &[EditorDefinition] = &[
    EditorDefinition {
        id: "vscode",
        label: "Visual Studio Code",
        short_label: "vscode",
        posix_commands: &["code"],
        linux_desktop_ids: &[
            "code.desktop",
            "com.microsoft.VSCode.desktop",
            "com.visualstudio.code.desktop",
            "code_code.desktop",
        ],
    },
    EditorDefinition {
        id: "cursor",
        label: "Cursor",
        short_label: "Cursor",
        posix_commands: &["cursor"],
        linux_desktop_ids: &["cursor.desktop", "com.cursor.Cursor.desktop"],
    },
    EditorDefinition {
        id: "zed",
        label: "Zed",
        short_label: "Zed",
        posix_commands: &["zed"],
        linux_desktop_ids: &["dev.zed.Zed.desktop"],
    },
    EditorDefinition {
        id: "windsurf",
        label: "Windsurf",
        short_label: "Windsurf",
        posix_commands: &["windsurf"],
        linux_desktop_ids: &["windsurf.desktop"],
    },
    EditorDefinition {
        id: "vscode-insiders",
        label: "Visual Studio Code Insiders",
        short_label: "vscode insiders",
        posix_commands: &["code-insiders"],
        linux_desktop_ids: &["code-insiders.desktop"],
    },
    EditorDefinition {
        id: "sublime",
        label: "Sublime Text",
        short_label: "Sublime",
        posix_commands: &["subl"],
        linux_desktop_ids: &["sublime_text.desktop"],
    },
    EditorDefinition {
        id: "webstorm",
        label: "WebStorm",
        short_label: "WebStorm",
        posix_commands: &["webstorm"],
        linux_desktop_ids: &["jetbrains-webstorm.desktop"],
    },
    EditorDefinition {
        id: "intellij",
        label: "IntelliJ IDEA",
        short_label: "IntelliJ",
        posix_commands: &["idea"],
        linux_desktop_ids: &["jetbrains-idea.desktop", "jetbrains-idea-ce.desktop"],
    },
    EditorDefinition {
        id: "pycharm",
        label: "PyCharm",
        short_label: "PyCharm",
        posix_commands: &["pycharm"],
        linux_desktop_ids: &["jetbrains-pycharm.desktop", "jetbrains-pycharm-ce.desktop"],
    },
    EditorDefinition {
        id: "android-studio",
        label: "Android Studio",
        short_label: "Android Studio",
        posix_commands: &["studio"],
        linux_desktop_ids: &["android-studio.desktop", "android-studio_android-studio.desktop"],
    },
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DetectedEditorLaunch {
    Command {
        command_path: PathBuf,
    },
    DesktopEntry {
        desktop_id: String,
        desktop_path: PathBuf,
        launcher: DesktopLauncher,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DesktopLauncher {
    GtkLaunch,
    Gio,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DetectedEditor {
    pub id: String,
    pub label: String,
    pub short_label: String,
    pub launch: DetectedEditorLaunch,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EditorLaunchCommand {
    pub command: OsString,
    pub args: Vec<OsString>,
    pub wait_for_exit: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopEditorDescriptor {
    pub id: String,
    pub label: String,
    pub short_label: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopEditorList {
    pub editors: Vec<DesktopEditorDescriptor>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preferred_editor_id: Option<String>,
}

pub trait EditorDetectionHost: Send + Sync {
    fn home_dir(&self) -> Option<PathBuf>;
    fn path_env(&self) -> String;
    fn is_executable(&self, path: &Path) -> bool;
    fn exists(&self, path: &Path) -> bool;
    fn list_directory(&self, path: &Path) -> Vec<String>;
    fn run_command(&self, command: &str, args: &[&str]) -> Option<String>;
}

pub struct SystemEditorHost;

impl EditorDetectionHost for SystemEditorHost {
    fn home_dir(&self) -> Option<PathBuf> {
        env::var_os("HOME").map(PathBuf::from)
    }

    fn path_env(&self) -> String {
        env::var("PATH").unwrap_or_default()
    }

    fn is_executable(&self, path: &Path) -> bool {
        fs::metadata(path)
            .map(|metadata| metadata.is_file() && metadata.permissions().mode() & 0o111 != 0)
            .unwrap_or(false)
    }

    fn exists(&self, path: &Path) -> bool {
        path.exists()
    }

    fn list_directory(&self, path: &Path) -> Vec<String> {
        let Ok(entries) = fs::read_dir(path) else {
            return Vec::new();
        };
        entries
            .filter_map(Result::ok)
            .filter_map(|entry| entry.file_name().into_string().ok())
            .collect()
    }

    fn run_command(&self, command: &str, args: &[&str]) -> Option<String> {
        let output = Command::new(command)
            .args(args)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        String::from_utf8(output.stdout).ok()
    }
}

fn application_directories(home_dir: Option<&Path>) -> Vec<PathBuf> {
    let mut directories = vec![
        PathBuf::from("/usr/share/applications"),
        PathBuf::from("/usr/local/share/applications"),
    ];
    if let Some(home) = home_dir {
        directories.push(home.join(".local/share/applications"));
    }
    directories.push(PathBuf::from(
        "/var/lib/flatpak/exports/share/applications",
    ));
    if let Some(home) = home_dir {
        directories.push(home.join(".local/share/flatpak/exports/share/applications"));
    }
    directories.push(PathBuf::from("/var/lib/snapd/desktop/applications"));
    directories
}

pub fn resolve_posix_command(host: &dyn EditorDetectionHost, command: &str) -> Option<PathBuf> {
    for directory in host.path_env().split(':').filter(|entry| !entry.is_empty()) {
        let candidate = Path::new(directory).join(command);
        if host.is_executable(&candidate) {
            return Some(candidate);
        }
    }
    None
}

pub fn detect_linux_editors(host: &dyn EditorDetectionHost) -> Vec<DetectedEditor> {
    let home_dir = host.home_dir();
    let directories = application_directories(home_dir.as_deref());
    let mut available = HashSet::new();
    for directory in &directories {
        for entry in host.list_directory(directory) {
            available.insert(entry);
        }
    }
    let has_gtk_launch = resolve_posix_command(host, "gtk-launch").is_some();

    let mut detected = Vec::new();
    for definition in EDITOR_CATALOG {
        let command_path = definition
            .posix_commands
            .iter()
            .find_map(|command| resolve_posix_command(host, command));
        if let Some(command_path) = command_path {
            detected.push(to_detected_editor(
                definition,
                DetectedEditorLaunch::Command { command_path },
            ));
            continue;
        }
        let Some(desktop_id) = definition
            .linux_desktop_ids
            .iter()
            .find(|id| available.contains(**id))
            .map(|id| (*id).to_string())
        else {
            continue;
        };
        let desktop_path = directories
            .iter()
            .map(|directory| directory.join(&desktop_id))
            .find(|candidate| host.exists(candidate))
            .unwrap_or_else(|| PathBuf::from("/usr/share/applications").join(&desktop_id));
        detected.push(to_detected_editor(
            definition,
            DetectedEditorLaunch::DesktopEntry {
                desktop_id,
                desktop_path,
                launcher: if has_gtk_launch {
                    DesktopLauncher::GtkLaunch
                } else {
                    DesktopLauncher::Gio
                },
            },
        ));
    }
    detected
}

fn to_detected_editor(
    definition: &EditorDefinition,
    launch: DetectedEditorLaunch,
) -> DetectedEditor {
    DetectedEditor {
        id: definition.id.to_string(),
        label: definition.label.to_string(),
        short_label: definition.short_label.to_string(),
        launch,
    }
}

pub fn detect_default_editor_id(
    host: &dyn EditorDetectionHost,
    editors: &[DetectedEditor],
) -> Option<String> {
    if editors.is_empty() {
        return None;
    }
    let desktop_id = host
        .run_command("xdg-mime", &["query", "default", "inode/directory"])?
        .trim()
        .to_string();
    if desktop_id.is_empty() {
        return None;
    }
    let file_name = desktop_id.rsplit('/').next().unwrap_or(&desktop_id);
    let definition = EDITOR_CATALOG
        .iter()
        .find(|entry| entry.linux_desktop_ids.contains(&file_name))?;
    editors
        .iter()
        .any(|editor| editor.id == definition.id)
        .then(|| definition.id.to_string())
}

pub fn build_editor_launch_command(
    editor: &DetectedEditor,
    workspace_path: &str,
) -> EditorLaunchCommand {
    match &editor.launch {
        DetectedEditorLaunch::Command { command_path } => EditorLaunchCommand {
            command: command_path.clone().into_os_string(),
            args: vec![OsString::from(workspace_path)],
            wait_for_exit: false,
        },
        DetectedEditorLaunch::DesktopEntry {
            desktop_id,
            desktop_path,
            launcher,
        } => match launcher {
            DesktopLauncher::GtkLaunch => EditorLaunchCommand {
                command: OsString::from("gtk-launch"),
                args: vec![OsString::from(desktop_id), OsString::from(workspace_path)],
                wait_for_exit: true,
            },
            DesktopLauncher::Gio => EditorLaunchCommand {
                command: OsString::from("gio"),
                args: vec![
                    OsString::from("launch"),
                    desktop_path.clone().into_os_string(),
                    OsString::from(workspace_path),
                ],
                wait_for_exit: true,
            },
        },
    }
}

pub fn launch_editor_command(command: &EditorLaunchCommand) -> Result<(), String> {
    let mut process = Command::new(&command.command);
    process.args(&command.args);
    if command.wait_for_exit {
        process
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut child = process
            .spawn()
            .map_err(|error| format!("failed to launch {}: {error}", command.command.to_string_lossy()))?;
        let status = child
            .wait()
            .map_err(|error| format!("failed waiting for editor launcher: {error}"))?;
        if status.success() {
            return Ok(());
        }
        return Err(format!(
            "{} failed with {}",
            command.command.to_string_lossy(),
            status
        ));
    }
    spawn_detached(&mut process)
}

#[derive(Debug, Clone)]
struct EditorDetection {
    editors: Vec<DetectedEditor>,
    os_default_editor_id: Option<String>,
}

pub struct EditorService {
    detection: std::sync::Mutex<Option<EditorDetection>>,
    preferred_editor_id: std::sync::Mutex<Option<String>>,
}

impl Default for EditorService {
    fn default() -> Self {
        Self::new()
    }
}

impl EditorService {
    pub fn new() -> Self {
        Self {
            detection: std::sync::Mutex::new(None),
            preferred_editor_id: std::sync::Mutex::new(None),
        }
    }

    pub fn list(&self) -> Result<DesktopEditorList, String> {
        self.list_with_host(&SystemEditorHost)
    }

    pub fn select(&self, editor_id: &str) -> Result<DesktopEditorList, String> {
        self.select_with_host(&SystemEditorHost, editor_id)
    }

    pub fn open(
        &self,
        workspace_path: &str,
        editor_id: &str,
    ) -> Result<DesktopEditorList, String> {
        self.open_with_host(&SystemEditorHost, workspace_path, editor_id)
    }

    pub fn list_with_host(
        &self,
        host: &dyn EditorDetectionHost,
    ) -> Result<DesktopEditorList, String> {
        let detection = self.detection(host);
        Ok(self.describe(&detection))
    }

    pub fn select_with_host(
        &self,
        host: &dyn EditorDetectionHost,
        editor_id: &str,
    ) -> Result<DesktopEditorList, String> {
        let _ = self.require_editor(host, editor_id)?;
        self.set_preferred(editor_id);
        Ok(self.describe(&self.detection(host)))
    }

    pub fn open_with_host(
        &self,
        host: &dyn EditorDetectionHost,
        workspace_path: &str,
        editor_id: &str,
    ) -> Result<DesktopEditorList, String> {
        let (editor, _) = self.require_editor(host, editor_id)?;
        let command = build_editor_launch_command(&editor, workspace_path);
        if let Err(error) = launch_editor_command(&command) {
            self.invalidate();
            return Err(error);
        }
        self.set_preferred(editor_id);
        Ok(self.describe(&self.detection(host)))
    }

    fn detection(&self, host: &dyn EditorDetectionHost) -> EditorDetection {
        if let Ok(guard) = self.detection.lock() {
            if let Some(detection) = guard.as_ref() {
                return detection.clone();
            }
        }
        let editors = detect_linux_editors(host);
        let os_default_editor_id = detect_default_editor_id(host, &editors);
        let detection = EditorDetection {
            editors,
            os_default_editor_id,
        };
        if let Ok(mut guard) = self.detection.lock() {
            *guard = Some(detection.clone());
        }
        detection
    }

    fn invalidate(&self) {
        if let Ok(mut guard) = self.detection.lock() {
            *guard = None;
        }
    }

    fn set_preferred(&self, editor_id: &str) {
        if let Ok(mut guard) = self.preferred_editor_id.lock() {
            *guard = Some(editor_id.to_string());
        }
    }

    fn preferred(&self) -> Option<String> {
        self.preferred_editor_id
            .lock()
            .ok()
            .and_then(|guard| guard.clone())
    }

    fn describe(&self, detection: &EditorDetection) -> DesktopEditorList {
        let installed = |id: &Option<String>| {
            id.as_ref()
                .map(|candidate| detection.editors.iter().any(|editor| &editor.id == candidate))
                .unwrap_or(false)
        };
        let preferred = self.preferred();
        let preferred_editor_id = if installed(&preferred) {
            preferred
        } else if installed(&detection.os_default_editor_id) {
            detection.os_default_editor_id.clone()
        } else {
            None
        };
        DesktopEditorList {
            editors: detection
                .editors
                .iter()
                .map(|editor| DesktopEditorDescriptor {
                    id: editor.id.clone(),
                    label: editor.label.clone(),
                    short_label: editor.short_label.clone(),
                })
                .collect(),
            preferred_editor_id,
        }
    }

    fn require_editor(
        &self,
        host: &dyn EditorDetectionHost,
        editor_id: &str,
    ) -> Result<(DetectedEditor, EditorDetection), String> {
        for _ in 0..2 {
            let detection = self.detection(host);
            if let Some(editor) = detection
                .editors
                .iter()
                .find(|editor| editor.id == editor_id)
            {
                return Ok((editor.clone(), detection));
            }
            self.invalidate();
        }
        Err(format!("Unknown editor: {editor_id}"))
    }
}

#[tauri::command]
pub async fn list_editors(
    state: tauri::State<'_, crate::AppState>,
) -> Result<DesktopEditorList, String> {
    let service = state.editors.clone();
    tauri::async_runtime::spawn_blocking(move || service.list())
        .await
        .map_err(|error| format!("editor detection task failed: {error}"))?
}

#[tauri::command]
pub async fn set_preferred_editor(
    state: tauri::State<'_, crate::AppState>,
    editor_id: String,
) -> Result<DesktopEditorList, String> {
    let service = state.editors.clone();
    tauri::async_runtime::spawn_blocking(move || service.select(&editor_id))
        .await
        .map_err(|error| format!("editor selection task failed: {error}"))?
}

async fn open_path_in_editor(
    state: tauri::State<'_, crate::AppState>,
    workspace_id: String,
    file_path: Option<String>,
    editor_id: String,
) -> Result<DesktopEditorList, String> {
    let workspace_path = files::workspace_path_for_id(state.client.clone(), workspace_id).await?;
    let target = match file_path {
        Some(file_path) => files::resolve_existing_workspace_path(
            &workspace_path.to_string_lossy(),
            &file_path,
        )?
        .to_string_lossy()
        .to_string(),
        None => workspace_path.to_string_lossy().to_string(),
    };
    let service = state.editors.clone();
    tauri::async_runtime::spawn_blocking(move || service.open(&target, &editor_id))
        .await
        .map_err(|error| format!("editor launch task failed: {error}"))?
}

#[tauri::command]
pub async fn open_workspace_in_editor(
    state: tauri::State<'_, crate::AppState>,
    workspace_id: String,
    editor_id: String,
) -> Result<DesktopEditorList, String> {
    open_path_in_editor(state, workspace_id, None, editor_id).await
}

#[tauri::command]
pub async fn open_in_editor(
    state: tauri::State<'_, crate::AppState>,
    workspace_id: String,
    editor_id: String,
) -> Result<DesktopEditorList, String> {
    open_path_in_editor(state, workspace_id, None, editor_id).await
}

#[tauri::command]
pub async fn open_file_in_editor(
    state: tauri::State<'_, crate::AppState>,
    workspace_id: String,
    file_path: String,
    editor_id: String,
) -> Result<DesktopEditorList, String> {
    open_path_in_editor(state, workspace_id, Some(file_path), editor_id).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    struct FakeHost {
        home: PathBuf,
        path_env: String,
        executables: HashSet<PathBuf>,
        existing: HashSet<PathBuf>,
        listings: HashMap<PathBuf, Vec<String>>,
        xdg_default: Option<String>,
    }

    impl EditorDetectionHost for FakeHost {
        fn home_dir(&self) -> Option<PathBuf> {
            Some(self.home.clone())
        }

        fn path_env(&self) -> String {
            self.path_env.clone()
        }

        fn is_executable(&self, path: &Path) -> bool {
            self.executables.contains(path)
        }

        fn exists(&self, path: &Path) -> bool {
            self.existing.contains(path)
        }

        fn list_directory(&self, path: &Path) -> Vec<String> {
            self.listings.get(path).cloned().unwrap_or_default()
        }

        fn run_command(&self, command: &str, args: &[&str]) -> Option<String> {
            (command == "xdg-mime" && args == ["query", "default", "inode/directory"])
                .then(|| self.xdg_default.clone())
                .flatten()
        }
    }

    fn empty_host() -> FakeHost {
        FakeHost {
            home: PathBuf::from("/home/dev"),
            path_env: "/usr/bin".to_string(),
            executables: HashSet::new(),
            existing: HashSet::new(),
            listings: HashMap::new(),
            xdg_default: None,
        }
    }

    #[test]
    fn catalog_matches_linux_editor_ids() {
        let vscode = EDITOR_CATALOG
            .iter()
            .find(|entry| entry.id == "vscode")
            .expect("vscode entry");
        assert_eq!(vscode.posix_commands, &["code"]);
        assert!(vscode.linux_desktop_ids.contains(&"com.microsoft.VSCode.desktop"));
        assert!(EDITOR_CATALOG.iter().any(|entry| entry.id == "android-studio"));
    }

    #[test]
    fn path_executable_wins_over_desktop_entry() {
        let mut host = empty_host();
        host.path_env = "/usr/local/bin:/usr/bin".to_string();
        host.executables.insert(PathBuf::from("/usr/local/bin/studio"));
        host.listings.insert(
            PathBuf::from("/usr/share/applications"),
            vec!["android-studio.desktop".to_string()],
        );
        host.existing.insert(PathBuf::from(
            "/usr/share/applications/android-studio.desktop",
        ));
        let editors = detect_linux_editors(&host);
        assert_eq!(editors.len(), 1);
        assert_eq!(editors[0].id, "android-studio");
        assert_eq!(
            editors[0].launch,
            DetectedEditorLaunch::Command {
                command_path: PathBuf::from("/usr/local/bin/studio")
            }
        );
    }

    #[test]
    fn desktop_entry_prefers_gtk_launch_then_gio() {
        let mut host = empty_host();
        host.listings.insert(
            PathBuf::from("/usr/share/applications"),
            vec!["com.microsoft.VSCode.desktop".to_string()],
        );
        host.existing.insert(PathBuf::from(
            "/usr/share/applications/com.microsoft.VSCode.desktop",
        ));
        host.executables.insert(PathBuf::from("/usr/bin/gtk-launch"));

        let editors = detect_linux_editors(&host);
        assert_eq!(editors.len(), 1);
        assert!(matches!(
            &editors[0].launch,
            DetectedEditorLaunch::DesktopEntry {
                desktop_id,
                launcher: DesktopLauncher::GtkLaunch,
                ..
            } if desktop_id == "com.microsoft.VSCode.desktop"
        ));

        let mut without_gtk = empty_host();
        without_gtk.listings.insert(
            PathBuf::from("/home/dev/.local/share/applications"),
            vec!["cursor.desktop".to_string()],
        );
        without_gtk.existing.insert(PathBuf::from(
            "/home/dev/.local/share/applications/cursor.desktop",
        ));
        let editors = detect_linux_editors(&without_gtk);
        assert_eq!(editors.len(), 1);
        assert!(matches!(
            &editors[0].launch,
            DetectedEditorLaunch::DesktopEntry {
                launcher: DesktopLauncher::Gio,
                ..
            }
        ));
    }

    #[test]
    fn builds_launch_commands_for_commands_and_launchers() {
        let command_editor = DetectedEditor {
            id: "vscode".to_string(),
            label: "Visual Studio Code".to_string(),
            short_label: "vscode".to_string(),
            launch: DetectedEditorLaunch::Command {
                command_path: PathBuf::from("/usr/bin/code"),
            },
        };
        let command = build_editor_launch_command(&command_editor, "/tmp/ws");
        assert_eq!(command.command, OsString::from("/usr/bin/code"));
        assert_eq!(command.args, vec![OsString::from("/tmp/ws")]);
        assert!(!command.wait_for_exit);

        let desktop_editor = DetectedEditor {
            id: "vscode".to_string(),
            label: "Visual Studio Code".to_string(),
            short_label: "vscode".to_string(),
            launch: DetectedEditorLaunch::DesktopEntry {
                desktop_id: "code.desktop".to_string(),
                desktop_path: PathBuf::from("/usr/share/applications/code.desktop"),
                launcher: DesktopLauncher::GtkLaunch,
            },
        };
        let launch = build_editor_launch_command(&desktop_editor, "/tmp/ws");
        assert_eq!(launch.command, OsString::from("gtk-launch"));
        assert_eq!(
            launch.args,
            vec![OsString::from("code.desktop"), OsString::from("/tmp/ws")]
        );
        assert!(launch.wait_for_exit);

        let gio_launch = build_editor_launch_command(
            &DetectedEditor {
                launch: DetectedEditorLaunch::DesktopEntry {
                    desktop_id: "code.desktop".to_string(),
                    desktop_path: PathBuf::from("/usr/share/applications/code.desktop"),
                    launcher: DesktopLauncher::Gio,
                },
                ..desktop_editor
            },
            "/tmp/ws",
        );
        assert_eq!(gio_launch.command, OsString::from("gio"));
        assert_eq!(
            gio_launch.args,
            vec![
                OsString::from("launch"),
                OsString::from("/usr/share/applications/code.desktop"),
                OsString::from("/tmp/ws")
            ]
        );
    }

    #[test]
    fn detects_os_default_and_prefers_session_selection() {
        let mut host = empty_host();
        host.listings.insert(
            PathBuf::from("/usr/share/applications"),
            vec!["code.desktop".to_string(), "cursor.desktop".to_string()],
        );
        host.existing.insert(PathBuf::from("/usr/share/applications/code.desktop"));
        host.existing.insert(PathBuf::from("/usr/share/applications/cursor.desktop"));
        host.xdg_default = Some("code.desktop\n".to_string());

        let service = EditorService::new();
        let list = service.list_with_host(&host).expect("list editors");
        assert_eq!(list.preferred_editor_id.as_deref(), Some("vscode"));
        let selected = service
            .select_with_host(&host, "cursor")
            .expect("select cursor");
        assert_eq!(selected.preferred_editor_id.as_deref(), Some("cursor"));
        assert!(service.select_with_host(&host, "missing").is_err());
    }
}
