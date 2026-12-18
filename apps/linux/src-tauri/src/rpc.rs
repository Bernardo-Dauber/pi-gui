use serde::Deserialize;
use serde_json::{json, Value};
use std::fmt;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::Path;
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
    Rpc { code: i64, message: String },
}

impl fmt::Display for RpcError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(message) => write!(formatter, "I/O error: {message}"),
            Self::Protocol(message) => write!(formatter, "protocol error: {message}"),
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

pub struct PiCoreRpcClient {
    writer: UnixStream,
    reader: BufReader<UnixStream>,
    next_id: u64,
}

impl PiCoreRpcClient {
    pub fn connect(socket_path: &Path) -> Result<Self, RpcError> {
        let stream = UnixStream::connect(socket_path)?;
        stream.set_read_timeout(Some(RPC_TIMEOUT))?;
        stream.set_write_timeout(Some(RPC_TIMEOUT))?;
        let writer = stream.try_clone()?;
        Ok(Self {
            writer,
            reader: BufReader::new(stream),
            next_id: 1,
        })
    }

    pub fn request(&mut self, method: &str, params: Option<Value>) -> Result<Value, RpcError> {
        let id = self.next_id;
        self.next_id += 1;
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
        let mut frame = serde_json::to_string(&message)
            .map_err(|error| RpcError::Protocol(format!("failed to encode request: {error}")))?;
        frame.push('\n');
        if frame.len() > MAX_MESSAGE_BYTES {
            return Err(RpcError::Protocol(
                "request exceeds the pi-core message size limit".to_string(),
            ));
        }
        self.writer.write_all(frame.as_bytes())?;
        self.writer.flush()?;
        self.read_response(id)
    }

    fn read_response(&mut self, expected_id: u64) -> Result<Value, RpcError> {
        let mut line = String::new();
        let bytes = self.reader.read_line(&mut line)?;
        if bytes == 0 {
            return Err(RpcError::Protocol(
                "pi-core closed the connection before responding".to_string(),
            ));
        }
        if line.len() > MAX_MESSAGE_BYTES + 1 {
            return Err(RpcError::Protocol(
                "pi-core response exceeds the message size limit".to_string(),
            ));
        }
        let value: Value = serde_json::from_str(&line)
            .map_err(|error| RpcError::Protocol(format!("invalid JSON response: {error}")))?;
        let object = value
            .as_object()
            .ok_or_else(|| RpcError::Protocol("response must be a JSON object".to_string()))?;
        if object.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
            return Err(RpcError::Protocol(
                "response is missing jsonrpc 2.0".to_string(),
            ));
        }
        if object.get("id").and_then(Value::as_u64) != Some(expected_id) {
            return Err(RpcError::Protocol(format!(
                "response id does not match request id {expected_id}"
            )));
        }
        if let Some(error) = object.get("error") {
            let code = error
                .get("code")
                .and_then(Value::as_i64)
                .unwrap_or(-32000);
            let message = error
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("unknown error")
                .to_string();
            return Err(RpcError::Rpc { code, message });
        }
        object
            .get("result")
            .cloned()
            .ok_or_else(|| RpcError::Protocol("response is missing result".to_string()))
    }

    pub fn hello(&mut self, protocol_version: u32) -> Result<HelloInfo, RpcError> {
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

    pub fn ping(&mut self) -> Result<bool, RpcError> {
        let result = self.request("ping", None)?;
        let payload: PingPayload = serde_json::from_value(result)
            .map_err(|error| RpcError::Protocol(format!("invalid ping result: {error}")))?;
        Ok(payload.pong)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use std::env;
    use std::fs;
    use std::io::{BufRead, BufReader, Write};
    use std::os::unix::net::UnixListener;
    use std::process;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::thread;
    use std::time::{SystemTime, UNIX_EPOCH};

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

    #[test]
    fn hello_and_ping_use_ndjson_json_rpc_framing() {
        let (directory, socket_path) = temp_socket_path("rpc");
        let listener = UnixListener::bind(&socket_path).expect("bind fake socket");
        let server_socket = socket_path.clone();
        let server = thread::spawn(move || {
            let (stream, _) = listener.accept().expect("accept rpc client");
            let mut writer = stream.try_clone().expect("clone server socket");
            let reader = BufReader::new(stream);
            let mut methods = Vec::new();
            for line in reader.lines() {
                let line = line.expect("read rpc line");
                let request: Value = serde_json::from_str(&line).expect("decode rpc line");
                let method = request["method"]
                    .as_str()
                    .expect("request method")
                    .to_string();
                assert_eq!(request["jsonrpc"], "2.0");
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

        let mut client = PiCoreRpcClient::connect(&server_socket).expect("connect rpc client");
        let hello = client.hello(PROTOCOL_VERSION).expect("hello succeeds");
        assert_eq!(hello.protocol_version, PROTOCOL_VERSION);
        assert_eq!(hello.core_version, "0.0.0");
        assert_eq!(hello.max_message_bytes as usize, MAX_MESSAGE_BYTES);
        assert!(client.ping().expect("ping succeeds"));
        drop(client);

        server.join().expect("fake server exits cleanly");
        fs::remove_dir_all(directory).expect("remove temp directory");
    }
}
