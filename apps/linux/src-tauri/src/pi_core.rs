use crate::rpc::{HelloInfo, PiCoreRpcClient, RpcError, PROTOCOL_VERSION};
use std::collections::HashMap;
use std::env;
use std::io::ErrorKind;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::thread;
use std::time::{Duration, Instant};

pub const DEFAULT_STARTUP_TIMEOUT: Duration = Duration::from_secs(20);
pub const DEFAULT_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SupervisorConfig {
    pub node_bin: PathBuf,
    pub entry_path: PathBuf,
    pub socket_path: PathBuf,
    pub data_dir: Option<PathBuf>,
}

fn env_value(env: &HashMap<String, String>, key: &str) -> Option<String> {
    env.get(key)
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
}

pub fn resolve_socket_path_from(env: &HashMap<String, String>) -> PathBuf {
    if let Some(override_path) = env_value(env, "PI_CORE_SOCKET") {
        return PathBuf::from(override_path);
    }
    if let Some(runtime_dir) = env_value(env, "XDG_RUNTIME_DIR") {
        let runtime_path = Path::new(&runtime_dir);
        if runtime_path.is_dir() {
            return runtime_path.join("pi-core").join("pi-core.sock");
        }
    }
    let uid = unsafe { libc::getuid() };
    PathBuf::from("/tmp")
        .join(format!("pi-core-{uid}"))
        .join("pi-core.sock")
}

pub fn resolve_data_dir_from(env: &HashMap<String, String>) -> Option<PathBuf> {
    env_value(env, "PI_CORE_DATA_DIR")
        .or_else(|| env_value(env, "PI_APP_USER_DATA_DIR"))
        .map(PathBuf::from)
}

fn bundled_root_candidates(executable_path: &Path) -> Vec<PathBuf> {
    let Some(exe_dir) = executable_path.parent() else {
        return Vec::new();
    };
    vec![
        exe_dir.join("resources"),
        exe_dir.join("..").join("lib").join("pi-gui"),
        exe_dir.join("..").join("share").join("pi-gui"),
    ]
}

pub fn resolve_node_bin_from(env: &HashMap<String, String>, executable_path: &Path) -> PathBuf {
    if let Some(explicit) = env_value(env, "PI_CORE_NODE_BIN") {
        return PathBuf::from(explicit);
    }
    for root in bundled_root_candidates(executable_path) {
        let candidate = root.join("bin").join("node");
        if candidate.is_file() {
            return candidate;
        }
    }
    PathBuf::from("node")
}

pub fn resolve_entry_path_from(
    env: &HashMap<String, String>,
    executable_path: &Path,
    current_dir: &Path,
) -> Result<PathBuf, String> {
    if let Some(explicit) = env_value(env, "PI_CORE_ENTRY") {
        let path = PathBuf::from(explicit);
        if path.is_file() {
            return Ok(path);
        }
        return Err(format!(
            "PI_CORE_ENTRY points to a missing file: {}",
            path.display()
        ));
    }

    for root in bundled_root_candidates(executable_path) {
        let candidate = root
            .join("pi-core")
            .join("dist")
            .join("cli.js");
        if candidate.is_file() {
            return Ok(candidate);
        }
    }

    let relative = Path::new("packages").join("pi-core").join("dist").join("cli.js");
    let mut starts = vec![current_dir];
    if let Some(parent) = executable_path.parent() {
        starts.push(parent);
    }
    for start in starts {
        for ancestor in start.ancestors() {
            let candidate = ancestor.join(&relative);
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
    }
    Err(format!(
        "could not locate {} from {} or {}; build pi-core with `pnpm --filter @pi-gui/pi-core build` or set PI_CORE_ENTRY",
        relative.display(),
        executable_path.display(),
        current_dir.display()
    ))
}

impl SupervisorConfig {
    pub fn from_env() -> Result<Self, String> {
        let env: HashMap<String, String> = env::vars().collect();
        let executable_path =
            env::current_exe().map_err(|error| format!("failed to resolve executable: {error}"))?;
        let current_dir =
            env::current_dir().map_err(|error| format!("failed to resolve working directory: {error}"))?;
        let entry_path = resolve_entry_path_from(&env, &executable_path, &current_dir)?;
        Ok(Self {
            node_bin: resolve_node_bin_from(&env, &executable_path),
            entry_path,
            socket_path: resolve_socket_path_from(&env),
            data_dir: resolve_data_dir_from(&env),
        })
    }
}

pub struct PiCoreSupervisor {
    #[allow(dead_code)]
    config: SupervisorConfig,
    child: Option<Child>,
}

impl PiCoreSupervisor {
    pub fn start(config: SupervisorConfig) -> Result<Self, String> {
        Self::start_with_timeout(config, DEFAULT_STARTUP_TIMEOUT)
    }

    pub fn start_with_timeout(
        config: SupervisorConfig,
        startup_timeout: Duration,
    ) -> Result<Self, String> {
        Self::start_with_env_overrides(config, startup_timeout, HashMap::new())
    }

    /// Starts pi-core with extra environment overrides while inheriting the rest of the
    /// shell's environment, so scripted providers and test data-dir variables reach pi-core.
    pub fn start_with_env_overrides(
        config: SupervisorConfig,
        startup_timeout: Duration,
        env_overrides: HashMap<String, String>,
    ) -> Result<Self, String> {
        if !config.entry_path.is_file() {
            return Err(format!(
                "pi-core entry does not exist: {}; build it with `pnpm --filter @pi-gui/pi-core build` or set PI_CORE_ENTRY",
                config.entry_path.display()
            ));
        }

        let has_node_use_system_ca = env::var_os("NODE_USE_SYSTEM_CA").is_some()
            || env_overrides.contains_key("NODE_USE_SYSTEM_CA");
        let mut command = Command::new(&config.node_bin);
        command
            .arg(&config.entry_path)
            .arg("--socket")
            .arg(&config.socket_path);
        if let Some(data_dir) = &config.data_dir {
            command.arg("--data-dir").arg(data_dir);
        }
        if !env_overrides.is_empty() {
            command.envs(env_overrides);
        }
        if !has_node_use_system_ca {
            command.env("NODE_USE_SYSTEM_CA", "1");
        }
        command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::inherit());

        let mut child = command.spawn().map_err(|error| {
            format!(
                "failed to spawn pi-core ({} {}): {error}",
                config.node_bin.display(),
                config.entry_path.display()
            )
        })?;

        let deadline = Instant::now() + startup_timeout;
        loop {
            match child.try_wait() {
                Ok(Some(status)) => {
                    return Err(format!(
                        "pi-core exited before accepting connections on {}: {status}",
                        config.socket_path.display()
                    ));
                }
                Ok(None) => {}
                Err(error) => {
                    let _ = terminate_child(&mut child, DEFAULT_SHUTDOWN_TIMEOUT);
                    return Err(format!("failed to check pi-core startup: {error}"));
                }
            }
            match UnixStream::connect(&config.socket_path) {
                Ok(stream) => {
                    drop(stream);
                    return Ok(Self {
                        config,
                        child: Some(child),
                    });
                }
                Err(error)
                    if matches!(
                        error.kind(),
                        ErrorKind::NotFound | ErrorKind::ConnectionRefused
                    ) => {}
                Err(error) => {
                    let _ = terminate_child(&mut child, DEFAULT_SHUTDOWN_TIMEOUT);
                    return Err(format!(
                        "failed to connect to pi-core at {}: {error}",
                        config.socket_path.display()
                    ));
                }
            }
            if Instant::now() >= deadline {
                let status = terminate_child(&mut child, DEFAULT_SHUTDOWN_TIMEOUT);
                return Err(format!(
                    "timed out after {}s waiting for pi-core at {} ({})",
                    startup_timeout.as_secs(),
                    config.socket_path.display(),
                    match status {
                        Ok(status) => format!("child exited with {status}"),
                        Err(error) => error,
                    }
                ));
            }
            thread::sleep(Duration::from_millis(25));
        }
    }

    #[allow(dead_code)]
    pub fn config(&self) -> &SupervisorConfig {
        &self.config
    }

    #[cfg(test)]
    pub fn pid(&self) -> Option<u32> {
        self.child.as_ref().map(Child::id)
    }

    #[allow(dead_code)]
    pub fn hello_and_ping(&self) -> Result<(HelloInfo, bool), RpcError> {
        let client = PiCoreRpcClient::connect(&self.config.socket_path)?;
        let hello = client.hello(PROTOCOL_VERSION)?;
        let pong = client.ping()?;
        if !pong {
            return Err(RpcError::Protocol(
                "pi-core ping returned pong=false".to_string(),
            ));
        }
        Ok((hello, pong))
    }

    pub fn stop(&mut self) -> Result<Option<ExitStatus>, String> {
        self.stop_with_timeout(DEFAULT_SHUTDOWN_TIMEOUT)
    }

    pub fn stop_with_timeout(&mut self, timeout: Duration) -> Result<Option<ExitStatus>, String> {
        match self.child.take() {
            Some(mut child) => terminate_child(&mut child, timeout).map(Some),
            None => Ok(None),
        }
    }
}

impl Drop for PiCoreSupervisor {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = terminate_child(&mut child, DEFAULT_SHUTDOWN_TIMEOUT);
        }
    }
}

fn terminate_child(child: &mut Child, timeout: Duration) -> Result<ExitStatus, String> {
    let pid = child.id() as libc::pid_t;
    unsafe {
        libc::kill(pid, libc::SIGTERM);
    }
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Ok(status),
            Ok(None) => {}
            Err(error) => return Err(format!("failed to wait for pi-core: {error}")),
        }
        if Instant::now() >= deadline {
            break;
        }
        thread::sleep(Duration::from_millis(25));
    }
    let kill_error = child.kill().err();
    match child.wait() {
        Ok(status) => {
            if let Some(error) = kill_error {
                if error.raw_os_error() != Some(libc::ESRCH) {
                    return Err(format!("failed to SIGKILL pi-core: {error}"));
                }
            }
            Ok(status)
        }
        Err(error) => Err(format!("failed to reap pi-core after SIGKILL: {error}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::process;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static NEXT_ID: AtomicU64 = AtomicU64::new(1);

    fn temp_directory(label: &str) -> PathBuf {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock is after epoch")
            .as_nanos();
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let directory = env::temp_dir().join(format!(
            "pi-gui-linux-{label}-{}-{nonce}-{id}",
            process::id()
        ));
        fs::create_dir_all(&directory).expect("create temp directory");
        directory
    }

    fn repo_pi_core_entry() -> PathBuf {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        manifest_dir
            .join("..")
            .join("..")
            .join("..")
            .join("packages")
            .join("pi-core")
            .join("dist")
            .join("cli.js")
    }

    fn env_map(entries: &[(&str, &str)]) -> HashMap<String, String> {
        entries
            .iter()
            .map(|(key, value)| ((*key).to_string(), (*value).to_string()))
            .collect()
    }

    #[test]
    fn socket_path_prefers_pi_core_socket_override() {
        let env = env_map(&[
            ("PI_CORE_SOCKET", "/custom/pi-core.sock"),
            ("XDG_RUNTIME_DIR", "/tmp"),
        ]);
        assert_eq!(
            resolve_socket_path_from(&env),
            PathBuf::from("/custom/pi-core.sock")
        );
    }

    #[test]
    fn socket_path_uses_existing_xdg_runtime_directory() {
        let runtime_dir = temp_directory("xdg-runtime");
        let env = env_map(&[("XDG_RUNTIME_DIR", runtime_dir.to_str().expect("utf-8 path"))]);
        assert_eq!(
            resolve_socket_path_from(&env),
            runtime_dir.join("pi-core").join("pi-core.sock")
        );
        fs::remove_dir_all(runtime_dir).expect("remove temp directory");
    }

    #[test]
    fn socket_path_falls_back_to_tmp_for_missing_xdg_directory() {
        let base = temp_directory("missing-xdg");
        let missing = base.join("does-not-exist");
        let env = env_map(&[("XDG_RUNTIME_DIR", missing.to_str().expect("utf-8 path"))]);
        let uid = unsafe { libc::getuid() };
        assert_eq!(
            resolve_socket_path_from(&env),
            PathBuf::from(format!("/tmp/pi-core-{uid}/pi-core.sock"))
        );
        fs::remove_dir_all(base).expect("remove temp directory");
    }

    #[test]
    fn entry_path_honors_override_and_rejects_missing_file() {
        let directory = temp_directory("entry");
        let entry = directory.join("cli.js");
        fs::write(&entry, "// fixture\n").expect("write fixture entry");
        let env = env_map(&[("PI_CORE_ENTRY", entry.to_str().expect("utf-8 path"))]);
        assert_eq!(
            resolve_entry_path_from(&env, &directory.join("app"), &directory)
                .expect("explicit entry resolves"),
            entry
        );
        let missing_env = env_map(&[("PI_CORE_ENTRY", "/missing/pi-core-cli.js")]);
        assert!(resolve_entry_path_from(&missing_env, &directory.join("app"), &directory).is_err());
        fs::remove_dir_all(directory).expect("remove temp directory");
    }

    #[test]
    fn data_dir_prefers_pi_core_override_then_app_user_data() {
        let env = env_map(&[
            ("PI_CORE_DATA_DIR", "/tmp/core-data"),
            ("PI_APP_USER_DATA_DIR", "/tmp/app-data"),
        ]);
        assert_eq!(
            resolve_data_dir_from(&env),
            Some(PathBuf::from("/tmp/core-data"))
        );
        let env = env_map(&[("PI_APP_USER_DATA_DIR", "/tmp/app-data")]);
        assert_eq!(
            resolve_data_dir_from(&env),
            Some(PathBuf::from("/tmp/app-data"))
        );
        assert_eq!(resolve_data_dir_from(&HashMap::new()), None);
    }

    fn write_file(path: &Path, contents: &str) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create fixture parent directory");
        }
        fs::write(path, contents).expect("write fixture file");
    }

    #[test]
    fn resolves_bundled_node_and_pi_core_from_exe_resources() {
        let directory = temp_directory("bundled");
        let exe_dir = directory.join("opt").join("pi-gui");
        let exe_path = exe_dir.join("pi-gui");
        let node_path = exe_dir.join("resources").join("bin").join("node");
        let entry_path = exe_dir
            .join("resources")
            .join("pi-core")
            .join("dist")
            .join("cli.js");
        write_file(&exe_path, "");
        write_file(&node_path, "");
        write_file(&entry_path, "// bundled entry\n");

        let env = HashMap::new();
        assert_eq!(
            resolve_node_bin_from(&env, &exe_path),
            node_path
        );
        assert_eq!(
            resolve_entry_path_from(&env, &exe_path, &directory)
                .expect("bundled entry resolves"),
            entry_path
        );
        fs::remove_dir_all(directory).expect("remove temp directory");
    }

    #[test]
    fn env_overrides_take_priority_over_bundled_resources() {
        let directory = temp_directory("overrides");
        let exe_dir = directory.join("opt").join("pi-gui");
        let exe_path = exe_dir.join("pi-gui");
        write_file(
            &exe_dir.join("resources").join("bin").join("node"),
            "",
        );
        write_file(
            &exe_dir
                .join("resources")
                .join("pi-core")
                .join("dist")
                .join("cli.js"),
            "// bundled entry\n",
        );
        let override_node = directory.join("custom-node");
        let override_entry = directory.join("custom-cli.js");
        write_file(&override_node, "");
        write_file(&override_entry, "// override entry\n");
        let env = env_map(&[
            ("PI_CORE_NODE_BIN", override_node.to_str().expect("utf-8 path")),
            ("PI_CORE_ENTRY", override_entry.to_str().expect("utf-8 path")),
        ]);

        assert_eq!(resolve_node_bin_from(&env, &exe_path), override_node);
        assert_eq!(
            resolve_entry_path_from(&env, &exe_path, &directory)
                .expect("override entry resolves"),
            override_entry
        );
        fs::remove_dir_all(directory).expect("remove temp directory");
    }

    #[test]
    fn falls_back_to_dev_checkout_and_path_node_without_bundled_resources() {
        let directory = temp_directory("dev-fallback");
        let exe_dir = directory.join("bin");
        let exe_path = exe_dir.join("pi-gui-linux");
        fs::create_dir_all(exe_dir).expect("create exe dir");
        let dev_entry = directory
            .join("packages")
            .join("pi-core")
            .join("dist")
            .join("cli.js");
        write_file(&dev_entry, "// dev entry\n");

        let env = HashMap::new();
        assert_eq!(resolve_node_bin_from(&env, &exe_path), PathBuf::from("node"));
        assert_eq!(
            resolve_entry_path_from(&env, &exe_path, &directory)
                .expect("dev checkout entry resolves"),
            dev_entry
        );
        fs::remove_dir_all(directory).expect("remove temp directory");
    }

    #[test]
    fn supervisor_starts_real_pi_core_round_trips_and_shuts_down_cleanly() {
        let entry = repo_pi_core_entry();
        assert!(
            entry.is_file(),
            "missing pi-core build at {}; run `pnpm --filter @pi-gui/pi-core build` before cargo test",
            entry.display()
        );
        let directory = temp_directory("supervisor");
        let config = SupervisorConfig {
            node_bin: PathBuf::from("node"),
            entry_path: entry,
            socket_path: directory.join("run").join("pi-core.sock"),
            data_dir: Some(directory.join("data")),
        };
        let mut supervisor = PiCoreSupervisor::start(config).expect("start real pi-core");
        let pid = supervisor.pid().expect("pi-core child pid");
        let (hello, pong) = supervisor.hello_and_ping().expect("hello and ping");
        assert_eq!(hello.protocol_version, PROTOCOL_VERSION);
        assert_eq!(hello.core_version, "0.0.0");
        assert!(pong);
        assert!(supervisor.config().socket_path.exists());

        let status = supervisor
            .stop()
            .expect("stop pi-core")
            .expect("child was running");
        assert!(
            status.success(),
            "pi-core should exit cleanly on SIGTERM, got {status}"
        );
        assert!(
            !supervisor.config().socket_path.exists(),
            "pi-core should remove its socket on shutdown"
        );
        assert!(
            !process_is_alive(pid),
            "pi-core child {pid} must not remain after shutdown"
        );
        assert!(supervisor.stop().expect("second stop is safe").is_none());
        fs::remove_dir_all(directory).expect("remove temp directory");
    }

    #[test]
    fn supervisor_passes_environment_to_pi_core() {
        let directory = temp_directory("env");
        let entry = directory.join("fake-core.js");
        let probe_file = directory.join("env-probe.json");
        fs::write(
            &entry,
            r#"
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const argv = process.argv.slice(2);
const socket = argv[argv.indexOf("--socket") + 1];
fs.mkdirSync(path.dirname(socket), { recursive: true });
fs.writeFileSync(process.env.ENV_PROBE_FILE, JSON.stringify({
  marker: process.env.PI_SCRIPTED_PROVIDER_MARKER,
  dataDir: process.env.PI_CORE_DATA_DIR,
}));
const server = net.createServer((connection) => connection.end());
server.listen(socket);
process.on("SIGTERM", () => server.close(() => process.exit(0)));
"#,
        )
        .expect("write fake pi-core entry");
        let config = SupervisorConfig {
            node_bin: PathBuf::from("node"),
            entry_path: entry,
            socket_path: directory.join("run").join("pi-core.sock"),
            data_dir: Some(directory.join("data")),
        };
        let mut env = HashMap::new();
        env.insert(
            "ENV_PROBE_FILE".to_string(),
            probe_file.to_string_lossy().to_string(),
        );
        env.insert(
            "PI_SCRIPTED_PROVIDER_MARKER".to_string(),
            "scripted-provider".to_string(),
        );
        env.insert(
            "PI_CORE_DATA_DIR".to_string(),
            directory.join("data").to_string_lossy().to_string(),
        );
        let mut supervisor = PiCoreSupervisor::start_with_env_overrides(
            config,
            DEFAULT_STARTUP_TIMEOUT,
            env,
        )
        .expect("start fake pi-core");
        let probe = fs::read_to_string(&probe_file).expect("read env probe");
        assert!(probe.contains("scripted-provider"), "env probe: {probe}");
        let data_dir = directory.join("data").to_string_lossy().to_string();
        assert!(probe.contains(&data_dir), "missing data dir: {probe}");
        let status = supervisor
            .stop()
            .expect("stop fake pi-core")
            .expect("child was running");
        assert!(status.success());
        fs::remove_dir_all(directory).expect("remove temp directory");
    }

    fn process_is_alive(pid: u32) -> bool {
        let result = unsafe { libc::kill(pid as libc::pid_t, 0) };
        if result == 0 {
            return true;
        }
        std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
    }
}
