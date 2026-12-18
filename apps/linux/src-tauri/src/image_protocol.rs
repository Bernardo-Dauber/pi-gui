//! `pi-gui-image://` custom protocol handler.
//!
//! Supports the transcript image URLs produced by pi-core
//! (`pi-gui-image://image/<workspace>/<session>/<message>/<index>`) as well as
//! tightly validated local image files, returning exact content types and
//! status codes without exposing arbitrary filesystem reads.

use crate::rpc::PiCoreRpcClient;
use base64::Engine;
use percent_encoding::percent_decode_str;
use serde_json::{json, Value};
use std::fs;
use std::path::{Component, Path, PathBuf};
use tauri::http::{header, Response, StatusCode};
use url::Url;

pub const SCHEME: &str = "pi-gui-image";
pub const MAX_IMAGE_BYTES: usize = 10 * 1024 * 1024;
pub const SHOWN_IMAGE_MIME_TYPES: [&str; 4] =
    ["image/png", "image/jpeg", "image/gif", "image/webp"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ImageRequest {
    Tool {
        url: String,
        workspace_id: String,
        session_id: String,
        message_id: String,
        index: u32,
    },
    File {
        path: PathBuf,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProtocolError {
    BadRequest(String),
    Forbidden(String),
    NotFound(String),
}

impl ProtocolError {
    pub fn status(&self) -> StatusCode {
        match self {
            Self::BadRequest(_) => StatusCode::BAD_REQUEST,
            Self::Forbidden(_) => StatusCode::FORBIDDEN,
            Self::NotFound(_) => StatusCode::NOT_FOUND,
        }
    }

    pub fn message(&self) -> &str {
        match self {
            Self::BadRequest(message)
            | Self::Forbidden(message)
            | Self::NotFound(message) => message,
        }
    }
}

fn decode_segment(segment: &str) -> Result<String, ProtocolError> {
    percent_decode_str(segment)
        .decode_utf8()
        .map(|value| value.to_string())
        .map_err(|_| ProtocolError::BadRequest("Image URL is not valid UTF-8".to_string()))
}

fn raw_url_has_traversal(raw: &str) -> bool {
    let Some(scheme_end) = raw.find(':') else {
        return false;
    };
    let mut rest = &raw[scheme_end + 1..];
    if let Some(stripped) = rest.strip_prefix("//") {
        rest = match stripped.find(['/', '?', '#']) {
            Some(index) if stripped.as_bytes()[index] == b'/' => &stripped[index..],
            _ => "",
        };
    }
    let path = rest.split(['?', '#']).next().unwrap_or("");
    path.split('/').any(|segment| {
        percent_decode_str(segment)
            .decode_utf8()
            .map(|decoded| decoded == "..")
            .unwrap_or(false)
    })
}

pub fn parse_image_request(raw: &str) -> Result<ImageRequest, ProtocolError> {
    if raw_url_has_traversal(raw) {
        return Err(ProtocolError::Forbidden(
            "Image path traversal is not allowed".to_string(),
        ));
    }
    let parsed = Url::parse(raw)
        .map_err(|_| ProtocolError::BadRequest("Malformed image URL".to_string()))?;
    if !parsed.scheme().eq_ignore_ascii_case(SCHEME) {
        return Err(ProtocolError::BadRequest(
            "Unsupported image URL scheme".to_string(),
        ));
    }
    let host = parsed.host_str().unwrap_or("");
    if host == "image" {
        let encoded: Vec<&str> = parsed
            .path()
            .trim_start_matches('/')
            .split('/')
            .collect();
        if encoded.len() != 4 || encoded.iter().any(|segment| segment.is_empty()) {
            return Err(ProtocolError::BadRequest(
                "Image URL must name workspace, session, message and index".to_string(),
            ));
        }
        let mut decoded = Vec::with_capacity(4);
        for segment in encoded {
            let value = decode_segment(segment)?;
            if value.contains('\0') {
                return Err(ProtocolError::BadRequest(
                    "Image URL contains an invalid character".to_string(),
                ));
            }
            if value == ".." || value == "." {
                return Err(ProtocolError::Forbidden(
                    "Image URL path traversal is not allowed".to_string(),
                ));
            }
            decoded.push(value);
        }
        let index = decoded[3]
            .parse::<u32>()
            .map_err(|_| ProtocolError::BadRequest("Image index is invalid".to_string()))?;
        return Ok(ImageRequest::Tool {
            url: raw.to_string(),
            workspace_id: decoded.remove(0),
            session_id: decoded.remove(0),
            message_id: decoded.remove(0),
            index,
        });
    }
    if !matches!(host, "" | "localhost" | "file" | "local") {
        return Err(ProtocolError::BadRequest(
            "Unsupported image URL host".to_string(),
        ));
    }
    let decoded_path = percent_decode_str(parsed.path())
        .decode_utf8()
        .map_err(|_| ProtocolError::BadRequest("Image path is not valid UTF-8".to_string()))?
        .to_string();
    if decoded_path.is_empty() || !decoded_path.starts_with('/') {
        return Err(ProtocolError::BadRequest(
            "Image path must be absolute".to_string(),
        ));
    }
    if decoded_path.contains('\0') {
        return Err(ProtocolError::BadRequest(
            "Image path contains an invalid character".to_string(),
        ));
    }
    if decoded_path.split('/').any(|segment| segment == "..") {
        return Err(ProtocolError::Forbidden(
            "Image path traversal is not allowed".to_string(),
        ));
    }
    Ok(ImageRequest::File {
        path: PathBuf::from(decoded_path),
    })
}

pub fn sniff_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]) {
        Some("image/png")
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedImageFile {
    pub path: PathBuf,
    pub mime_type: &'static str,
    pub bytes: Vec<u8>,
}

pub fn resolve_image_file(path: &Path) -> Result<ResolvedImageFile, ProtocolError> {
    if !path.is_absolute() {
        return Err(ProtocolError::BadRequest(
            "Image path must be absolute".to_string(),
        ));
    }
    if path
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err(ProtocolError::Forbidden(
            "Image path traversal is not allowed".to_string(),
        ));
    }
    let metadata = fs::metadata(path).map_err(|error| match error.kind() {
        std::io::ErrorKind::NotFound => ProtocolError::NotFound("Image not found".to_string()),
        std::io::ErrorKind::PermissionDenied => {
            ProtocolError::Forbidden("Image is not readable".to_string())
        }
        _ => ProtocolError::BadRequest("Could not inspect image file".to_string()),
    })?;
    if metadata.is_dir() {
        return Err(ProtocolError::NotFound("Image not found".to_string()));
    }
    if !metadata.is_file() {
        return Err(ProtocolError::BadRequest(
            "Image path is not a regular file".to_string(),
        ));
    }
    if metadata.len() > MAX_IMAGE_BYTES as u64 {
        return Err(ProtocolError::BadRequest(
            "Image file exceeds the size limit".to_string(),
        ));
    }
    let canonical = fs::canonicalize(path).map_err(|error| match error.kind() {
        std::io::ErrorKind::NotFound => ProtocolError::NotFound("Image not found".to_string()),
        std::io::ErrorKind::PermissionDenied => {
            ProtocolError::Forbidden("Image is not readable".to_string())
        }
        _ => ProtocolError::BadRequest("Could not resolve image path".to_string()),
    })?;
    if !canonical.is_file() {
        return Err(ProtocolError::NotFound("Image not found".to_string()));
    }
    let bytes = fs::read(&canonical).map_err(|error| match error.kind() {
        std::io::ErrorKind::NotFound => ProtocolError::NotFound("Image not found".to_string()),
        std::io::ErrorKind::PermissionDenied => {
            ProtocolError::Forbidden("Image is not readable".to_string())
        }
        _ => ProtocolError::BadRequest("Could not read image file".to_string()),
    })?;
    if bytes.len() > MAX_IMAGE_BYTES {
        return Err(ProtocolError::BadRequest(
            "Image file exceeds the size limit".to_string(),
        ));
    }
    let Some(mime_type) = sniff_image_mime(&bytes) else {
        return Err(ProtocolError::BadRequest(
            "Unsupported image MIME type".to_string(),
        ));
    };
    Ok(ResolvedImageFile {
        path: canonical,
        mime_type,
        bytes,
    })
}

fn image_response(status: StatusCode, content_type: &str, body: Vec<u8>) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CACHE_CONTROL, "no-store")
        .body(body)
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

pub fn error_response(error: &ProtocolError) -> Response<Vec<u8>> {
    image_response(
        error.status(),
        "text/plain; charset=utf-8",
        error.message().as_bytes().to_vec(),
    )
}

pub fn file_response(resolved: &ResolvedImageFile) -> Response<Vec<u8>> {
    image_response(StatusCode::OK, resolved.mime_type, resolved.bytes.clone())
}

pub fn tool_image_response(payload: &Value) -> Result<Response<Vec<u8>>, ProtocolError> {
    let mime_type = payload
        .get("mimeType")
        .and_then(Value::as_str)
        .ok_or_else(|| ProtocolError::NotFound("Image not found".to_string()))?;
    if !SHOWN_IMAGE_MIME_TYPES.contains(&mime_type) {
        return Err(ProtocolError::BadRequest(
            "Unsupported image MIME type".to_string(),
        ));
    }
    let data = payload
        .get("data")
        .and_then(Value::as_str)
        .ok_or_else(|| ProtocolError::NotFound("Image not found".to_string()))?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data.trim())
        .map_err(|_| ProtocolError::BadRequest("Image data is not valid base64".to_string()))?;
    if bytes.len() > MAX_IMAGE_BYTES {
        return Err(ProtocolError::BadRequest(
            "Image data exceeds the size limit".to_string(),
        ));
    }
    match sniff_image_mime(&bytes) {
        Some(sniffed) if sniffed == mime_type => {}
        _ => {
            return Err(ProtocolError::BadRequest(
                "Image data does not match its MIME type".to_string(),
            ))
        }
    }
    Ok(image_response(StatusCode::OK, mime_type, bytes))
}

pub fn handle_request(uri: &str, client: Option<&PiCoreRpcClient>) -> Response<Vec<u8>> {
    let request = match parse_image_request(uri) {
        Ok(request) => request,
        Err(error) => return error_response(&error),
    };
    match request {
        ImageRequest::File { path } => match resolve_image_file(&path) {
            Ok(resolved) => file_response(&resolved),
            Err(error) => error_response(&error),
        },
        ImageRequest::Tool { url, .. } => {
            let Some(client) = client else {
                return error_response(&ProtocolError::NotFound("Image not found".to_string()));
            };
            let result = client.request("getToolOutputImage", Some(json!({ "url": url })));
            let payload = match result {
                Ok(payload) => payload,
                Err(_) => {
                    return error_response(&ProtocolError::NotFound("Image not found".to_string()))
                }
            };
            match tool_image_response(&payload) {
                Ok(response) => response,
                Err(error) => error_response(&error),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::util::random_id;
    use std::io::Write;

    const PNG_HEADER: &[u8] = &[
        0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, b'I', b'H',
        b'D', b'R',
    ];

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("pi-gui-{label}-{}", random_id("t")));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn parses_transcript_image_urls_with_encoded_ids() {
        let parsed = parse_image_request("pi-gui-image://image/w%20s/s%2F1/call%201/1")
            .expect("parse transcript url");
        assert_eq!(
            parsed,
            ImageRequest::Tool {
                url: "pi-gui-image://image/w%20s/s%2F1/call%201/1".to_string(),
                workspace_id: "w s".to_string(),
                session_id: "s/1".to_string(),
                message_id: "call 1".to_string(),
                index: 1,
            }
        );
        assert!(matches!(
            parse_image_request("pi-gui-image://image/only/three/parts"),
            Err(ProtocolError::BadRequest(_))
        ));
    }

    #[test]
    fn parses_local_file_urls_and_rejects_bad_shapes() {
        assert_eq!(
            parse_image_request("pi-gui-image:///tmp/shot%201.png").expect("parse file url"),
            ImageRequest::File {
                path: PathBuf::from("/tmp/shot 1.png")
            }
        );
        assert_eq!(
            parse_image_request("pi-gui-image://localhost/tmp/shot.png").expect("localhost"),
            ImageRequest::File {
                path: PathBuf::from("/tmp/shot.png")
            }
        );
        assert!(matches!(
            parse_image_request("pi-gui-image:relative/path.png"),
            Err(ProtocolError::BadRequest(_))
        ));
        assert!(matches!(
            parse_image_request("pi-gui-image://evil/tmp/shot.png"),
            Err(ProtocolError::BadRequest(_))
        ));
        assert!(matches!(
            parse_image_request("pi-gui-image:///tmp/../etc/passwd"),
            Err(ProtocolError::Forbidden(_))
        ));
        assert!(matches!(
            parse_image_request("pi-gui-image://image/../../x/y/0"),
            Err(ProtocolError::Forbidden(_)) | Err(ProtocolError::BadRequest(_))
        ));
    }

    #[test]
    fn serves_valid_image_with_exact_content_type() {
        let dir = temp_dir("image-protocol");
        let image_path = dir.join("pixel.png");
        let mut file = fs::File::create(&image_path).expect("create image");
        file.write_all(PNG_HEADER).expect("write png header");
        let url = Url::from_file_path(&image_path).expect("file url");
        let raw_url = format!("pi-gui-image://{}", url.path());
        let response = handle_request(&raw_url, None);
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok()),
            Some("image/png")
        );

        let symlink = dir.join("link.png");
        std::os::unix::fs::symlink(&image_path, &symlink).expect("symlink");
        let resolved = resolve_image_file(&symlink).expect("canonicalize symlink");
        assert_eq!(resolved.path, fs::canonicalize(&image_path).expect("canonical image"));
        fs::remove_dir_all(dir).expect("remove temp dir");
    }

    #[test]
    fn rejects_missing_directory_unsupported_and_oversized_files() {
        let dir = temp_dir("image-errors");
        let missing = dir.join("missing.png");
        assert_eq!(
            resolve_image_file(&missing).expect_err("missing").status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            resolve_image_file(&dir).expect_err("directory").status(),
            StatusCode::NOT_FOUND
        );

        let text = dir.join("notes.txt");
        fs::write(&text, b"not an image").expect("write text");
        assert_eq!(
            resolve_image_file(&text).expect_err("unsupported").status(),
            StatusCode::BAD_REQUEST
        );

        let oversized = dir.join("huge.png");
        let file = fs::File::create(&oversized).expect("create huge file");
        file.set_len((MAX_IMAGE_BYTES + 1) as u64).expect("extend");
        assert_eq!(
            resolve_image_file(&oversized).expect_err("oversized").status(),
            StatusCode::BAD_REQUEST
        );

        let traversal = Path::new("/tmp/../etc/passwd");
        assert_eq!(
            resolve_image_file(traversal).expect_err("traversal").status(),
            StatusCode::FORBIDDEN
        );
        let relative = Path::new("relative/image.png");
        assert_eq!(
            resolve_image_file(relative).expect_err("relative").status(),
            StatusCode::BAD_REQUEST
        );
        fs::remove_dir_all(dir).expect("remove temp dir");
    }

    #[test]
    fn builds_tool_image_responses_from_ref_json() {
        let data = base64::engine::general_purpose::STANDARD.encode(PNG_HEADER);
        let response = tool_image_response(&json!({
            "mimeType": "image/png",
            "data": data,
        }))
        .expect("tool response");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok()),
            Some("image/png")
        );
        assert_eq!(response.body(), PNG_HEADER);

        let unsupported = tool_image_response(&json!({
            "mimeType": "image/svg+xml",
            "data": data,
        }))
        .expect_err("unsupported mime");
        assert_eq!(unsupported.status(), StatusCode::BAD_REQUEST);

        let mismatch = tool_image_response(&json!({
            "mimeType": "image/png",
            "data": base64::engine::general_purpose::STANDARD.encode(b"plain text"),
        }));
        assert!(mismatch.is_err());
    }
}
