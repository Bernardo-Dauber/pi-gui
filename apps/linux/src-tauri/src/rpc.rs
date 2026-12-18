use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fmt;
use std::io::{BufRead, BufReader, Write};
use std::net::Shutdown;
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, SyncSender};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

pub const PROTOCOL_VERSION: u32 = 1;
pub const MAX_MESSAGE_BYTES: usize = 8 * 1024 * 1024;
const RPC_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HelloInfo {
    pub protocol_version: u32,
    pub core_version: String,
    pub max_message_bytes: u64,
    pub capabilities: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RpcError {
    Io(String),
    Protocol(String),
    Timeout(String),
    Rpc { code: i64, message: String },
}

impl fmt::Display for RpcError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(message) => write!(formatter, "I/O error: {message}"),
            Self::Protocol(message) => write!(formatter, "protocol error: {message}"),
            Self::Timeout(message) => write!(formatter, "timeout: {message}"),
            Self::Rpc { code, message } => write!(formatter, "JSON-RPC error {code}: {message}"),
        }
    }
}

impl std::error::Error for RpcError {}

impl From<std::io::Error> for RpcError {
    fn from(error: std::io::Error) -> Self {
        Self::Io(error.to_string())
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HelloPayload {
    protocol_version: u32,
    core_version: String,
    max_message_bytes: u64,
    capabilities: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct PingPayload {
    pong: bool,
}

pub type NotificationHandler = Arc<dyn Fn(String, Value) + Send + Sync + 'static>;

type PendingRequests = Arc<Mutex<HashMap<u64, SyncSender<Result<Value, RpcError>>>>>;

fn fail_all_pending(pending: &PendingRequests, error: &RpcError) {
    let Ok(mut requests) = pending.lock() else {
        return;
    };
    for (_, sender) in requests.drain() {
        let _ = sender.send(Err(error.clone()));
    }
}

fn handle_incoming_line(line: &str, pending: &PendingRequests, notifications: &NotificationHandler) {
    let Ok(value) = serde_json::from_str::<Value>(line) else {
        return;
    };
    let Some(object) = value.as_object() else {
        return;
    };
    if object.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return;
    }

    let response_id = match object.get("id") {
        Some(Value::Number(number)) => number.as_u64(),
        Some(Value::String(text)) => text.parse::<u64>().ok(),
        _ => None,
    };
    if let Some(id) = response_id {
        let sender = pending.lock().ok().and_then(|mut map| map.remove(&id));
        let Some(sender) = sender else {
            return;
        };
        let result = if let Some(error) = object.get("error") {
            let code = error
                .get("code")
                .and_then(Value::as_i64)
                .unwrap_or(-32000);
            let message = error
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("unknown error")
                .to_string();
            Err(RpcError::Rpc { code, message })
        } else {
            Ok(object.get("result").cloned().unwrap_or(Value::Null))
        };
        let _ = sender.send(result);
        return;
    }
    if object.get("id").is_some() {
        // A nullable id is an invalid-request response, not a push notification.
        return;
    }
    let Some(method) = object.get("method").and_then(Value::as_str) else {
        return;
    };
    let method = method.to_string();
    let params = object.get("params").cloned().unwrap_or(Value::Null);
    let handler = notifications.clone();
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
        handler(method, params);
    }));
}

pub struct PiCoreRpcClient {
    writer: Mutex<UnixStream>,
    next_id: AtomicU64,
    pending: PendingRequests,
    closed: Arc<AtomicBool>,
    reader_thread: Option<JoinHandle<()>>,
}

impl PiCoreRpcClient {
    #[allow(dead_code)]
    pub fn connect(socket_path: &Path) -> Result<Self, RpcError> {
        Self::connect_with_notifications(socket_path, |_method, _params| {})
    }

    pub fn connect_with_notifications<F>(socket_path: &Path, on_notification: F) -> Result<Self, RpcError>
    where
        F: Fn(String, Value) + Send + Sync + 'static,
    {
        let stream = UnixStream::connect(socket_path)?;
        stream.set_write_timeout(Some(RPC_TIMEOUT))?;
        let writer = stream.try_clone()?;
        let pending: PendingRequests = Arc::new(Mutex::new(HashMap::new()));
        let closed = Arc::new(AtomicBool::new(false));
        let notifications: NotificationHandler = Arc::new(on_notification);

        let reader_pending = pending.clone();
        let reader_closed = closed.clone();
        let reader_thread = thread::spawn(move || {
            let mut reader = BufReader::new(stream);
            let mut line = String::new();
            loop {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) => break,
                    Ok(_) => {
                        if line.len() > MAX_MESSAGE_BYTES + 1 {
                            fail_all_pending(
                                &reader_pending,
                                &RpcError::Protocol(
                                    "pi-core response exceeds the message size limit".to_string(),
                                ),
                            );
                            break;
                        }
                        handle_incoming_line(&line, &reader_pending, &notifications);
                    }
                    Err(error) => {
                        fail_all_pending(&reader_pending, &RpcError::Io(error.to_string()));
                        break;
                    }
                }
            }
            reader_closed.store(true, Ordering::SeqCst);
            fail_all_pending(
                &reader_pending,
                &RpcError::Protocol("pi-core connection closed".to_string()),
            );
        });

        Ok(Self {
            writer: Mutex::new(writer),
            next_id: AtomicU64::new(1),
            pending,
            closed,
            reader_thread: Some(reader_thread),
        })
    }

    fn encode_message(&self, message: &Value, method: &str) -> Result<String, RpcError> {
        let mut frame = serde_json::to_string(message)
            .map_err(|error| RpcError::Protocol(format!("failed to encode request: {error}")))?;
        frame.push('\n');
        if frame.len() > MAX_MESSAGE_BYTES {
            return Err(RpcError::Protocol(format!(
                "request '{method}' exceeds the pi-core message size limit"
            )));
        }
        Ok(frame)
    }

    fn write_frame(&self, frame: &str) -> Result<(), RpcError> {
        let mut writer = self
            .writer
            .lock()
            .map_err(|_| RpcError::Protocol("pi-core writer lock is poisoned".to_string()))?;
        writer.write_all(frame.as_bytes())?;
        writer.flush()?;
        Ok(())
    }

    pub fn request(&self, method: &str, params: Option<Value>) -> Result<Value, RpcError> {
        if self.closed.load(Ordering::SeqCst) {
            return Err(RpcError::Protocol(
                "pi-core connection closed".to_string(),
            ));
        }
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let mut message = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
        });
        if let Some(params) = params {
            if let Some(object) = message.as_object_mut() {
                object.insert("params".to_string(), params);
            }
        }
        let frame = self.encode_message(&message, method)?;
        let (sender, receiver) = mpsc::sync_channel(1);
        {
            let mut pending = self
                .pending
                .lock()
                .map_err(|_| RpcError::Protocol("pending requests lock is poisoned".to_string()))?;
            pending.insert(id, sender);
        }
        if let Err(error) = self.write_frame(&frame) {
            if let Ok(mut pending) = self.pending.lock() {
                pending.remove(&id);
            }
            return Err(error);
        }
        match receiver.recv_timeout(RPC_TIMEOUT) {
            Ok(result) => result,
            Err(RecvTimeoutError::Timeout) => {
                if let Ok(mut pending) = self.pending.lock() {
                    pending.remove(&id);
                }
                Err(RpcError::Timeout(format!(
                    "request '{method}' timed out after {}s",
                    RPC_TIMEOUT.as_secs()
                )))
            }
            Err(RecvTimeoutError::Disconnected) => {
                if let Ok(mut pending) = self.pending.lock() {
                    pending.remove(&id);
                }
                Err(RpcError::Protocol(
                    "pi-core connection closed".to_string(),
                ))
            }
        }
    }

    pub fn notify(&self, method: &str, params: Option<Value>) -> Result<(), RpcError> {
        if self.closed.load(Ordering::SeqCst) {
            return Err(RpcError::Protocol(
                "pi-core connection closed".to_string(),
            ));
        }
        let mut message = json!({
            "jsonrpc": "2.0",
            "method": method,
        });
        if let Some(params) = params {
            if let Some(object) = message.as_object_mut() {
                object.insert("params".to_string(), params);
            }
        }
        let frame = self.encode_message(&message, method)?;
        self.write_frame(&frame)
    }

    pub fn hello(&self, protocol_version: u32) -> Result<HelloInfo, RpcError> {
        let result = self.request(
            "hello",
            Some(json!({ "protocolVersion": protocol_version })),
        )?;
        let payload: HelloPayload = serde_json::from_value(result)
            .map_err(|error| RpcError::Protocol(format!("invalid hello result: {error}")))?;
        if payload.protocol_version != protocol_version {
            return Err(RpcError::Protocol(format!(
                "pi-core negotiated protocol version {}, expected {protocol_version}",
                payload.protocol_version
            )));
        }
        Ok(HelloInfo {
            protocol_version: payload.protocol_version,
            core_version: payload.core_version,
            max_message_bytes: payload.max_message_bytes,
            capabilities: payload.capabilities,
        })
    }

    pub fn ping(&self) -> Result<bool, RpcError> {
        let result = self.request("ping", None)?;
        let payload: PingPayload = serde_json::from_value(result)
            .map_err(|error| RpcError::Protocol(format!("invalid ping result: {error}")))?;
        Ok(payload.pong)
    }

    #[allow(dead_code)]
    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }
}

impl Drop for PiCoreRpcClient {
    fn drop(&mut self) {
        self.closed.store(true, Ordering::SeqCst);
        if let Ok(writer) = self.writer.lock() {
            let _ = writer.shutdown(Shutdown::Both);
        }
        // The reader owns a cloned socket and exits on the shutdown above.
        self.reader_thread.take();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::env;
    use std::fs;
    use std::io::{BufRead, BufReader, Write};
    use std::os::unix::net::UnixListener;
    use std::process;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Mutex;
    use std::thread;
    use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

    static NEXT_ID: AtomicU64 = AtomicU64::new(1);

    fn temp_socket_path(label: &str) -> (std::path::PathBuf, std::path::PathBuf) {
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
        let socket_path = directory.join("pi-core.sock");
        (directory, socket_path)
    }

    fn read_request(reader: &mut BufReader<UnixStream>) -> (Value, Value) {
        let mut line = String::new();
        let bytes = reader.read_line(&mut line).expect("read request line");
        assert!(bytes > 0, "client closed before sending request");
        let request: Value = serde_json::from_str(&line).expect("decode request");
        assert_eq!(request["jsonrpc"], "2.0");
        (request["id"].clone(), request)
    }

    #[test]
    fn hello_and_ping_use_a_persistent_connection() {
        let (directory, socket_path) = temp_socket_path("rpc");
        let listener = UnixListener::bind(&socket_path).expect("bind fake socket");
        let server_socket = socket_path.clone();
        let server = thread::spawn(move || {
            let (stream, _) = listener.accept().expect("accept rpc client");
            let mut writer = stream.try_clone().expect("clone server socket");
            let mut reader = BufReader::new(stream);
            let mut methods = Vec::new();
            loop {
                let mut line = String::new();
                let bytes = reader.read_line(&mut line).expect("read rpc line");
                if bytes == 0 {
                    break;
                }
                let request: Value = serde_json::from_str(&line).expect("decode rpc line");
                let method = request["method"]
                    .as_str()
                    .expect("request method")
                    .to_string();
                let id = request["id"].clone();
                let result = match method.as_str() {
                    "hello" => {
                        assert_eq!(request["params"]["protocolVersion"], PROTOCOL_VERSION);
                        json!({
                            "protocolVersion": PROTOCOL_VERSION,
                            "coreVersion": "0.0.0",
                            "maxMessageBytes": MAX_MESSAGE_BYTES,
                            "capabilities": [],
                        })
                    }
                    "ping" => json!({ "pong": true }),
                    other => panic!("unexpected method {other}"),
                };
                let response = json!({ "jsonrpc": "2.0", "id": id, "result": result });
                writeln!(writer, "{response}").expect("write rpc response");
                writer.flush().expect("flush rpc response");
                methods.push(method);
            }
            assert_eq!(methods, ["hello", "ping"]);
        });

        let client = PiCoreRpcClient::connect(&server_socket).expect("connect rpc client");
        let hello = client.hello(PROTOCOL_VERSION).expect("hello succeeds");
        assert_eq!(hello.protocol_version, PROTOCOL_VERSION);
        assert_eq!(hello.core_version, "0.0.0");
        assert_eq!(hello.max_message_bytes as usize, MAX_MESSAGE_BYTES);
        assert!(client.ping().expect("ping succeeds"));
        drop(client);

        server.join().expect("fake server exits cleanly");
        fs::remove_dir_all(directory).expect("remove temp directory");
    }

    #[test]
    fn concurrent_requests_are_correlated_by_id() {
        let (directory, socket_path) = temp_socket_path("concurrent");
        let listener = UnixListener::bind(&socket_path).expect("bind fake socket");
        let server = thread::spawn(move || {
            let (stream, _) = listener.accept().expect("accept rpc client");
            let mut writer = stream.try_clone().expect("clone server socket");
            let mut reader = BufReader::new(stream);
            let (first_id, first) = read_request(&mut reader);
            let (second_id, second) = read_request(&mut reader);
            assert_ne!(first_id, second_id);
            for (id, request) in [(second_id, second), (first_id, first)] {
                let method = request["method"].as_str().expect("method");
                let response = json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": { "echo": method },
                });
                writeln!(writer, "{response}").expect("write response");
            }
            writer.flush().expect("flush responses");
        });

        let client = Arc::new(PiCoreRpcClient::connect(&socket_path).expect("connect rpc client"));
        let first_client = client.clone();
        let first = thread::spawn(move || {
            first_client
                .request("first", Some(json!({ "n": 1 })))
                .expect("first response")
        });
        let second_client = client.clone();
        let second = thread::spawn(move || {
            second_client
                .request("second", Some(json!({ "n": 2 })))
                .expect("second response")
        });

        let first_result = first.join().expect("first thread");
        let second_result = second.join().expect("second thread");
        let first_method = first_result["echo"].as_str().expect("first echo");
        let second_method = second_result["echo"].as_str().expect("second echo");
        assert_eq!(first_method, "first");
        assert_eq!(second_method, "second");
        drop(client);

        server.join().expect("fake server exits cleanly");
        fs::remove_dir_all(directory).expect("remove temp directory");
    }

    #[test]
    fn notifications_are_forwarded_in_order_without_blocking_responses() {
        let (directory, socket_path) = temp_socket_path("notifications");
        let listener = UnixListener::bind(&socket_path).expect("bind fake socket");
        let server = thread::spawn(move || {
            let (stream, _) = listener.accept().expect("accept rpc client");
            let mut writer = stream.try_clone().expect("clone server socket");
            let mut reader = BufReader::new(stream);
            let (id, _) = read_request(&mut reader);
            let first = json!({
                "jsonrpc": "2.0",
                "method": "pi-gui:state-changed",
                "params": { "revision": 1 },
            });
            let second = json!({
                "jsonrpc": "2.0",
                "method": "pi-gui:state-changed",
                "params": { "revision": 2 },
            });
            let terminal = json!({
                "jsonrpc": "2.0",
                "method": "pi-gui:terminal-data",
                "params": { "terminalId": "t1", "data": "ready" },
            });
            writeln!(writer, "{first}\n{second}\n{terminal}").expect("write notifications");
            let response = json!({ "jsonrpc": "2.0", "id": id, "result": { "ok": true } });
            writeln!(writer, "{response}").expect("write response");
            writer.flush().expect("flush frames");
        });

        let received: Arc<Mutex<Vec<(String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
        let sink = received.clone();
        let client = PiCoreRpcClient::connect_with_notifications(&socket_path, move |method, params| {
            sink.lock().expect("notification sink").push((method, params));
        })
        .expect("connect rpc client");
        let result = client
            .request("waitForNotifications", None)
            .expect("request response");
        assert_eq!(result["ok"], true);

        let deadline = Instant::now() + Duration::from_secs(1);
        while received.lock().expect("notification sink").len() < 3 && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(5));
        }
        let notifications = received.lock().expect("notification sink").clone();
        assert_eq!(notifications.len(), 3);
        assert_eq!(notifications[0].0, "pi-gui:state-changed");
        assert_eq!(notifications[0].1["revision"], 1);
        assert_eq!(notifications[1].0, "pi-gui:state-changed");
        assert_eq!(notifications[1].1["revision"], 2);
        assert_eq!(notifications[2].0, "pi-gui:terminal-data");
        assert_eq!(notifications[2].1["data"], "ready");
        drop(client);

        server.join().expect("fake server exits cleanly");
        fs::remove_dir_all(directory).expect("remove temp directory");
    }

    #[test]
    fn responses_without_result_decode_as_null_and_errors_preserve_code() {
        let (directory, socket_path) = temp_socket_path("result-shapes");
        let listener = UnixListener::bind(&socket_path).expect("bind fake socket");
        let server = thread::spawn(move || {
            let (stream, _) = listener.accept().expect("accept rpc client");
            let mut writer = stream.try_clone().expect("clone server socket");
            let mut reader = BufReader::new(stream);
            let (void_id, _) = read_request(&mut reader);
            writeln!(
                writer,
                "{}",
                json!({ "jsonrpc": "2.0", "id": void_id })
            )
            .expect("write void response");
            let (error_id, _) = read_request(&mut reader);
            writeln!(
                writer,
                "{}",
                json!({
                    "jsonrpc": "2.0",
                    "id": error_id,
                    "error": { "code": -32601, "message": "Method not found" },
                })
            )
            .expect("write error response");
            writer.flush().expect("flush responses");
        });

        let client = PiCoreRpcClient::connect(&socket_path).expect("connect rpc client");
        assert_eq!(
            client.request("writeTerminal", None).expect("void result"),
            Value::Null
        );
        assert_eq!(
            client.request("missing", None),
            Err(RpcError::Rpc {
                code: -32601,
                message: "Method not found".to_string(),
            })
        );
        drop(client);

        server.join().expect("fake server exits cleanly");
        fs::remove_dir_all(directory).expect("remove temp directory");
    }

    #[test]
    fn notify_sends_a_json_rpc_notification_without_an_id() {
        let (directory, socket_path) = temp_socket_path("notify");
        let listener = UnixListener::bind(&socket_path).expect("bind fake socket");
        let server = thread::spawn(move || {
            let (stream, _) = listener.accept().expect("accept rpc client");
            let mut reader = BufReader::new(stream);
            let mut line = String::new();
            reader.read_line(&mut line).expect("read notification");
            let request: Value = serde_json::from_str(&line).expect("decode notification");
            assert_eq!(request["jsonrpc"], "2.0");
            assert_eq!(request["method"], "pi-gui:selected-transcript-resend");
            assert!(request.get("id").is_none());
        });

        let client = PiCoreRpcClient::connect(&socket_path).expect("connect rpc client");
        client
            .notify("pi-gui:selected-transcript-resend", None)
            .expect("send notification");
        drop(client);

        server.join().expect("fake server exits cleanly");
        fs::remove_dir_all(directory).expect("remove temp directory");
    }
}
