//! `pi-extension://<connectionId>/` custom protocol for desktop extension views.
//!
//! Every request is validated here before it reaches `pi-core`, then the document or asset is
//! returned with the same containment headers Electron's `DesktopExtensionViewOwner` uses.
//! The frame is opaque-origin (`sandbox allow-scripts`), so responses also allow the module
//! imports it needs while denying network, frames, workers and storage.

use base64::Engine as _;
use percent_encoding::percent_decode_str;
use serde::Deserialize;
use serde_json::{json, Value};
use std::fmt;
use tauri::http::{header, Method, Request, Response, StatusCode};
use tauri::Url;

use crate::rpc::RpcError;

pub const SCHEME: &str = "pi-extension";
pub const RPC_GET_VIEW_DOCUMENT: &str = "pi-gui:get-extension-view-document";
pub const RPC_GET_VIEW_ASSET: &str = "pi-gui:get-extension-view-asset";

const FALLBACK_CSP: &str = "default-src 'none'; connect-src 'none'; object-src 'none'; frame-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'; sandbox allow-scripts";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Route {
    Document,
    Asset { rpc_path: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtensionRequest {
    pub connection_id: String,
    pub route: Route,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProtocolError {
    MethodNotAllowed,
    BadRequest(String),
    Forbidden(String),
    NotFound(String),
    UnsupportedMediaType(String),
    BadGateway(String),
    GatewayTimeout(String),
}

impl ProtocolError {
    pub fn status(&self) -> StatusCode {
        match self {
            Self::MethodNotAllowed => StatusCode::METHOD_NOT_ALLOWED,
            Self::BadRequest(_) => StatusCode::BAD_REQUEST,
            Self::Forbidden(_) => StatusCode::FORBIDDEN,
            Self::NotFound(_) => StatusCode::NOT_FOUND,
            Self::UnsupportedMediaType(_) => StatusCode::UNSUPPORTED_MEDIA_TYPE,
            Self::BadGateway(_) => StatusCode::BAD_GATEWAY,
            Self::GatewayTimeout(_) => StatusCode::GATEWAY_TIMEOUT,
        }
    }

    pub fn message(&self) -> &str {
        match self {
            Self::MethodNotAllowed => "Method not allowed",
            Self::BadRequest(message)
            | Self::Forbidden(message)
            | Self::NotFound(message)
            | Self::UnsupportedMediaType(message)
            | Self::BadGateway(message)
            | Self::GatewayTimeout(message) => message,
        }
    }
}

impl fmt::Display for ProtocolError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{} ({})", self.message(), self.status())
    }
}

/// A canonical lowercase hyphenated UUID, or `None` for anything else.
pub fn normalize_connection_id(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    if bytes.len() != 36 {
        return None;
    }
    for (index, byte) in bytes.iter().enumerate() {
        let is_hyphen = matches!(index, 8 | 13 | 18 | 23);
        if is_hyphen {
            if *byte != b'-' {
                return None;
            }
        } else if !byte.is_ascii_hexdigit() {
            return None;
        }
    }
    Some(value.to_ascii_lowercase())
}

/// Parse and validate a protocol request without touching `pi-core`.
pub fn parse_request(method: &str, raw_uri: &str) -> Result<ExtensionRequest, ProtocolError> {
    if method != Method::GET.as_str() {
        return Err(ProtocolError::MethodNotAllowed);
    }
    if raw_uri.is_empty() {
        return Err(ProtocolError::BadRequest("Request URI is required".into()));
    }
    if raw_uri
        .chars()
        .any(|character| matches!(character, '\0' | '\r' | '\n'))
    {
        return Err(ProtocolError::BadRequest(
            "Request URI contains control characters".into(),
        ));
    }
    let Some(scheme_end) = raw_uri.find("://") else {
        return Err(ProtocolError::BadRequest("Request URI is invalid".into()));
    };
    let scheme = &raw_uri[..scheme_end];
    if !scheme.eq_ignore_ascii_case(SCHEME) {
        return Err(ProtocolError::BadRequest(
            "Request scheme is not supported".into(),
        ));
    }
    let after_scheme = &raw_uri[scheme_end + 3..];
    let authority_end = after_scheme
        .find(['/', '?', '#'])
        .unwrap_or(after_scheme.len());
    let authority = &after_scheme[..authority_end];
    let remainder = &after_scheme[authority_end..];

    if authority.is_empty() {
        return Err(ProtocolError::BadRequest(
            "A connection ID is required".into(),
        ));
    }
    if authority
        .chars()
        .any(|character| matches!(character, '@' | ':' | '[' | ']' | '%' | '\\'))
    {
        return Err(ProtocolError::BadRequest(
            "The connection ID is invalid".into(),
        ));
    }
    let connection_id = normalize_connection_id(authority).ok_or_else(|| {
        ProtocolError::BadRequest("The connection ID is invalid".into())
    })?;

    if remainder.is_empty() {
        return Err(ProtocolError::BadRequest("The request path is required".into()));
    }
    if remainder.contains('?') || remainder.contains('#') {
        return Err(ProtocolError::BadRequest(
            "Query strings and fragments are not allowed".into(),
        ));
    }
    if !remainder.starts_with('/') {
        return Err(ProtocolError::BadRequest("The request path is invalid".into()));
    }
    if remainder == "/" {
        return Ok(ExtensionRequest {
            connection_id,
            route: Route::Document,
        });
    }

    let asset_path = &remainder[1..];
    let rpc_path = validate_asset_path(asset_path)?;
    Ok(ExtensionRequest {
        connection_id,
        route: Route::Asset { rpc_path },
    })
}

/// Validate an asset path while keeping its percent-encoding for `pi-core`, which decodes it.
fn validate_asset_path(raw_path: &str) -> Result<String, ProtocolError> {
    if raw_path.is_empty() {
        return Err(ProtocolError::BadRequest(
            "An asset path is required".into(),
        ));
    }
    if raw_path.contains('\0') || raw_path.contains('\\') || raw_path.contains('\r') || raw_path.contains('\n') {
        return Err(ProtocolError::BadRequest(
            "The asset path contains invalid characters".into(),
        ));
    }
    let lower = raw_path.to_ascii_lowercase();
    if raw_path.contains("..")
        || lower.contains("%2e")
        || lower.contains("%2f")
        || lower.contains("%5c")
        || lower.contains("%00")
    {
        return Err(ProtocolError::Forbidden(
            "The asset path is outside its browser build".into(),
        ));
    }
    if raw_path.starts_with('/') || has_drive_prefix(raw_path) {
        return Err(ProtocolError::Forbidden(
            "The asset path must be relative".into(),
        ));
    }
    if raw_path
        .split('/')
        .any(|segment| segment.is_empty() || segment == "." || segment == "..")
    {
        return Err(ProtocolError::Forbidden(
            "The asset path is outside its browser build".into(),
        ));
    }

    if !has_valid_percent_escapes(raw_path) {
        return Err(ProtocolError::BadRequest(
            "The asset path has malformed percent encoding".into(),
        ));
    }
    let decoded = percent_decode_str(raw_path)
        .decode_utf8()
        .map_err(|_| ProtocolError::BadRequest("The asset path is not valid UTF-8".into()))?;
    if decoded.is_empty()
        || decoded.contains('\0')
        || decoded.contains('\\')
        || decoded.contains("..")
        || decoded.starts_with('/')
        || has_drive_prefix(&decoded)
        || decoded
            .split('/')
            .any(|segment| segment.is_empty() || segment == "." || segment == "..")
    {
        return Err(ProtocolError::Forbidden(
            "The asset path is outside its browser build".into(),
        ));
    }

    // The document references `/assets/<file>` and `/_host/frame-bridge.js`; pi-core's RPC
    // expects the path below its validated asset root (with `_host/` kept for host assets).
    let rpc_path = match raw_path.strip_prefix("assets/") {
        Some(rest) if !rest.is_empty() => rest,
        Some(_) => {
            return Err(ProtocolError::BadRequest(
                "An asset path is required".into(),
            ))
        }
        None => raw_path,
    };
    Ok(rpc_path.to_string())
}

fn has_drive_prefix(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

fn has_valid_percent_escapes(value: &str) -> bool {
    let bytes = value.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            if index + 2 >= bytes.len()
                || !bytes[index + 1].is_ascii_hexdigit()
                || !bytes[index + 2].is_ascii_hexdigit()
            {
                return false;
            }
            index += 3;
        } else {
            index += 1;
        }
    }
    true
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DocumentResult {
    connection_id: String,
    mime_type: String,
    content: String,
    content_security_policy: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AssetResult {
    connection_id: String,
    mime_type: String,
    bytes: String,
}

fn response_builder(status: StatusCode, csp: &str) -> tauri::http::response::Builder {
    Response::builder()
        .status(status)
        .header("Cache-Control", "no-store")
        .header("Access-Control-Allow-Origin", "*")
        .header("Cross-Origin-Resource-Policy", "cross-origin")
        .header("X-Content-Type-Options", "nosniff")
        .header("Referrer-Policy", "no-referrer")
        .header("Content-Security-Policy", csp)
}

fn error_response(error: ProtocolError) -> Response<Vec<u8>> {
    let status = error.status();
    let body = error.message().to_string();
    let mut builder = response_builder(status, FALLBACK_CSP)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8");
    if status == StatusCode::METHOD_NOT_ALLOWED {
        builder = builder.header(header::ALLOW, "GET");
    }
    builder
        .body(body.into_bytes())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

fn rpc_error_response(error: RpcError) -> Response<Vec<u8>> {
    match error {
        RpcError::Timeout(message) => {
            error_response(ProtocolError::GatewayTimeout(message))
        }
        RpcError::Io(message) | RpcError::Protocol(message) => {
            error_response(ProtocolError::BadGateway(message))
        }
        RpcError::Rpc { code: _, message } => {
            let lower = message.to_ascii_lowercase();
            if lower.contains("unsupported") {
                error_response(ProtocolError::UnsupportedMediaType(message))
            } else if lower.contains("outside") || lower.contains("belongs to another") {
                error_response(ProtocolError::Forbidden(message))
            } else if lower.contains("unavailable")
                || lower.contains("not found")
                || lower.contains("no such file")
                || lower.contains("enoent")
            {
                error_response(ProtocolError::NotFound(message))
            } else if lower.contains("malformed")
                || lower.contains("required")
                || lower.contains("invalid")
            {
                error_response(ProtocolError::BadRequest(message))
            } else {
                error_response(ProtocolError::BadGateway(message))
            }
        }
    }
}

fn document_response(
    value: Value,
    expected_connection_id: &str,
) -> Result<Response<Vec<u8>>, ProtocolError> {
    let result: DocumentResult = serde_json::from_value(value)
        .map_err(|error| ProtocolError::BadGateway(format!("Invalid extension document: {error}")))?;
    if result.connection_id != expected_connection_id {
        return Err(ProtocolError::Forbidden(
            "The extension document belongs to another connection".into(),
        ));
    }
    let content_type = if result.mime_type.trim().is_empty() {
        "text/html; charset=utf-8"
    } else {
        result.mime_type.as_str()
    };
    let csp = if result.content_security_policy.trim().is_empty() {
        FALLBACK_CSP
    } else {
        result.content_security_policy.as_str()
    };
    response_builder(StatusCode::OK, csp)
        .header(header::CONTENT_TYPE, content_type)
        .body(result.content.into_bytes())
        .map_err(|error| ProtocolError::BadGateway(format!("Invalid response: {error}")))
}

fn asset_response(
    value: Value,
    expected_connection_id: &str,
) -> Result<Response<Vec<u8>>, ProtocolError> {
    let result: AssetResult = serde_json::from_value(value)
        .map_err(|error| ProtocolError::BadGateway(format!("Invalid extension asset: {error}")))?;
    if result.connection_id != expected_connection_id {
        return Err(ProtocolError::Forbidden(
            "The extension asset belongs to another connection".into(),
        ));
    }
    let body = base64::engine::general_purpose::STANDARD
        .decode(result.bytes.as_bytes())
        .map_err(|error| ProtocolError::BadGateway(format!("Invalid extension asset bytes: {error}")))?;
    let content_type = if result.mime_type.trim().is_empty() {
        "application/octet-stream"
    } else {
        result.mime_type.as_str()
    };
    response_builder(StatusCode::OK, FALLBACK_CSP)
        .header(header::CONTENT_TYPE, content_type)
        .body(body)
        .map_err(|error| ProtocolError::BadGateway(format!("Invalid response: {error}")))
}

pub fn route_extension_url(url: &Url) -> Result<Route, ProtocolError> {
    parse_request(Method::GET.as_str(), url.as_str()).map(|request| request.route)
}

/// Validate the request, call the pi-core RPC, and build the strict response.
///
/// The RPC callback is never invoked for an invalid request.
pub fn handle_request<F>(request: &Request<Vec<u8>>, call_rpc: F) -> Response<Vec<u8>>
where
    F: FnOnce(&str, Value) -> Result<Value, RpcError>,
{
    let raw_uri = request.uri().to_string();
    let parsed = match parse_request(request.method().as_str(), &raw_uri) {
        Ok(parsed) => parsed,
        Err(error) => return error_response(error),
    };
    match parsed.route {
        Route::Document => {
            let params = json!({ "connectionId": parsed.connection_id });
            match call_rpc(RPC_GET_VIEW_DOCUMENT, params) {
                Ok(value) => match document_response(value, &parsed.connection_id) {
                    Ok(response) => response,
                    Err(error) => error_response(error),
                },
                Err(error) => rpc_error_response(error),
            }
        }
        Route::Asset { rpc_path } => {
            let params = json!({
                "connectionId": parsed.connection_id,
                "path": rpc_path,
            });
            match call_rpc(RPC_GET_VIEW_ASSET, params) {
                Ok(value) => match asset_response(value, &parsed.connection_id) {
                    Ok(response) => response,
                    Err(error) => error_response(error),
                },
                Err(error) => rpc_error_response(error),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::http::Request;

    const CONNECTION_ID: &str = "123e4567-e89b-12d3-a456-426614174000";

    fn request(method: &str, uri: &str) -> Request<Vec<u8>> {
        Request::builder()
            .method(method)
            .uri(uri)
            .body(Vec::new())
            .expect("valid fixture request")
    }

    fn assert_security_headers(response: &Response<Vec<u8>>) {
        let headers = response.headers();
        assert_eq!(
            headers.get("Cache-Control").and_then(|value| value.to_str().ok()),
            Some("no-store")
        );
        assert_eq!(
            headers
                .get("Access-Control-Allow-Origin")
                .and_then(|value| value.to_str().ok()),
            Some("*")
        );
        assert_eq!(
            headers
                .get("Cross-Origin-Resource-Policy")
                .and_then(|value| value.to_str().ok()),
            Some("cross-origin")
        );
        assert_eq!(
            headers
                .get("X-Content-Type-Options")
                .and_then(|value| value.to_str().ok()),
            Some("nosniff")
        );
        assert_eq!(
            headers
                .get("Referrer-Policy")
                .and_then(|value| value.to_str().ok()),
            Some("no-referrer")
        );
        let csp = headers
            .get("Content-Security-Policy")
            .and_then(|value| value.to_str().ok())
            .expect("CSP header");
        assert!(csp.contains("default-src 'none'"), "CSP was {csp}");
        assert!(csp.contains("sandbox allow-scripts"), "CSP was {csp}");
        assert!(!csp.contains("allow-same-origin"), "CSP was {csp}");
    }

    #[test]
    fn parses_document_and_asset_routes() {
        assert_eq!(
            parse_request("GET", &format!("pi-extension://{CONNECTION_ID}/")).expect("document"),
            ExtensionRequest {
                connection_id: CONNECTION_ID.to_string(),
                route: Route::Document,
            }
        );
        assert_eq!(
            parse_request("GET", &format!("pi-extension://{CONNECTION_ID}/assets/desktop.js"))
                .expect("asset"),
            ExtensionRequest {
                connection_id: CONNECTION_ID.to_string(),
                route: Route::Asset {
                    rpc_path: "desktop.js".to_string(),
                },
            }
        );
        assert_eq!(
            parse_request(
                "GET",
                &format!("pi-extension://{CONNECTION_ID}/_host/frame-bridge.js")
            )
            .expect("host asset"),
            ExtensionRequest {
                connection_id: CONNECTION_ID.to_string(),
                route: Route::Asset {
                    rpc_path: "_host/frame-bridge.js".to_string(),
                },
            }
        );
        assert_eq!(
            parse_request("GET", &format!("pi-extension://{CONNECTION_ID}/desktop.js"))
                .expect("direct asset"),
            ExtensionRequest {
                connection_id: CONNECTION_ID.to_string(),
                route: Route::Asset {
                    rpc_path: "desktop.js".to_string(),
                },
            }
        );
        assert_eq!(
            parse_request(
                "GET",
                &format!("pi-extension://{}/", CONNECTION_ID.to_ascii_uppercase())
            )
            .expect("uppercase UUID")
            .connection_id,
            CONNECTION_ID
        );
    }

    #[test]
    fn rejects_non_get_methods() {
        for method in ["POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] {
            let error = parse_request(method, &format!("pi-extension://{CONNECTION_ID}/"))
                .expect_err("non-GET must fail");
            assert_eq!(error.status(), StatusCode::METHOD_NOT_ALLOWED, "{method}");
        }
        let response = handle_request(
            &request("POST", &format!("pi-extension://{CONNECTION_ID}/")),
            |_method, _params| panic!("RPC must not run for invalid methods"),
        );
        assert_eq!(response.status(), StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(response.headers().get("Allow").unwrap(), "GET");
        assert_security_headers(&response);
    }

    #[test]
    fn rejects_invalid_connection_ids_and_authority_shapes() {
        let uris = [
            "pi-extension:///".to_string(),
            "pi-extension:///assets/desktop.js".to_string(),
            "pi-extension://not-a-uuid/".to_string(),
            "pi-extension://123e4567-e89b-12d3-a456-42661417400/".to_string(),
            format!("pi-extension://{CONNECTION_ID}x/"),
            format!("pi-extension://user@{CONNECTION_ID}/"),
            format!("pi-extension://{CONNECTION_ID}@evil.test/"),
            format!("pi-extension://{CONNECTION_ID}:8080/"),
            format!("pi-extension://[::1]/"),
            format!("https://{CONNECTION_ID}/"),
            "pi-extension://".to_string(),
            format!("pi-extension://{CONNECTION_ID}"),
            format!("pi-extension://{CONNECTION_ID}/assets/desktop.js?x=1"),
            format!("pi-extension://{CONNECTION_ID}/?x=1"),
            format!("pi-extension://{CONNECTION_ID}/#hash"),
            format!("pi-extension://{CONNECTION_ID}/assets/desktop.js#hash"),
            format!("pi-extension://{CONNECTION_ID}/?"),
            format!("pi-extension://{CONNECTION_ID}/#"),
        ];
        for uri in uris {
            assert!(
                parse_request("GET", &uri).is_err(),
                "URI should be rejected: {uri}"
            );
        }
        let error = parse_request("GET", &format!("pi-extension://{CONNECTION_ID}?x=1/"))
            .expect_err("query after authority must fail");
        assert!(error.status().is_client_error());
    }

    #[test]
    fn rejects_path_traversal_and_malformed_asset_paths_before_rpc() {
        let bad_paths = [
            "../secret.js",
            "..%2fsecret.js",
            "assets/../secret.js",
            "assets/%2e%2e/secret.js",
            "assets/%2e%2e%2fsecret.js",
            "assets/%2E%2E%2Fsecret.js",
            "assets/..%5csecret.js",
            "assets/foo%5cbar.js",
            "assets/foo\\bar.js",
            "assets/foo%00bar.js",
            "assets/foo\0bar.js",
            "assets//secret.js",
            "assets/./desktop.js",
            "assets/",
            "//etc/passwd",
            "/etc/passwd",
            "C:/secret.js",
            "assets/%zz.js",
            "assets/%ff.js",
            "assets/..",
            "assets/foo..bar.js",
        ];
        for path in bad_paths {
            let uri = format!("pi-extension://{CONNECTION_ID}/{path}");
            let result = parse_request("GET", &uri);
            assert!(result.is_err(), "asset path should be rejected: {path}");
            let error = result.expect_err("invalid path");
            assert!(
                matches!(
                    error.status(),
                    StatusCode::BAD_REQUEST | StatusCode::FORBIDDEN | StatusCode::NOT_FOUND
                ),
                "unexpected status for {path}: {}",
                error.status()
            );
        }
    }

    #[test]
    fn validation_prevents_any_rpc_call() {
        let mut calls = 0;
        for uri in [
            format!("pi-extension://{CONNECTION_ID}/assets/%2e%2e/secret.js"),
            format!("pi-extension://{CONNECTION_ID}/assets/desktop.js?x=1"),
            "pi-extension://invalid/".to_string(),
        ] {
            let response = handle_request(&request("GET", &uri), |_method, _params| {
                calls += 1;
                Err(RpcError::Rpc {
                    code: -32000,
                    message: "unexpected".into(),
                })
            });
            assert!(response.status().is_client_error());
            assert_security_headers(&response);
        }
        assert_eq!(calls, 0);
    }

    #[test]
    fn document_response_uses_pi_core_content_and_strict_headers() {
        let mut called = None;
        let response = handle_request(
            &request("GET", &format!("pi-extension://{CONNECTION_ID}/")),
            |method, params| {
                called = Some((method.to_string(), params));
                Ok(json!({
                    "connectionId": CONNECTION_ID,
                    "frameUrl": format!("pi-extension://{CONNECTION_ID}/"),
                    "mimeType": "text/html; charset=utf-8",
                    "content": "<!doctype html><p>héllo</p>",
                    "contentSecurityPolicy": "default-src 'none'; script-src 'nonce-test' pi-extension://123; sandbox allow-scripts",
                }))
            },
        );
        let (method, params) = called.expect("RPC called");
        assert_eq!(method, RPC_GET_VIEW_DOCUMENT);
        assert_eq!(params["connectionId"], CONNECTION_ID);
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.headers().get("Content-Type").unwrap(),
            "text/html; charset=utf-8"
        );
        assert_eq!(
            response.headers().get("Content-Security-Policy").unwrap(),
            "default-src 'none'; script-src 'nonce-test' pi-extension://123; sandbox allow-scripts"
        );
        assert_eq!(
            String::from_utf8(response.body().clone()).expect("UTF-8 document"),
            "<!doctype html><p>héllo</p>"
        );
        assert_security_headers(&response);
    }

    #[test]
    fn asset_response_decodes_base64_bytes_and_preserves_binary_content() {
        let bytes = vec![0, 1, 2, 0xff, 0xfe, b'<', b'/', b'>'];
        let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
        let mut called = None;
        let response = handle_request(
            &request(
                "GET",
                &format!("pi-extension://{CONNECTION_ID}/assets/desktop.js"),
            ),
            |method, params| {
                called = Some((method.to_string(), params));
                Ok(json!({
                    "connectionId": CONNECTION_ID,
                    "path": "desktop.js",
                    "mimeType": "text/javascript; charset=utf-8",
                    "bytes": encoded,
                    "content": "ignored convenience text",
                }))
            },
        );
        let (method, params) = called.expect("RPC called");
        assert_eq!(method, RPC_GET_VIEW_ASSET);
        assert_eq!(params["connectionId"], CONNECTION_ID);
        assert_eq!(params["path"], "desktop.js");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.headers().get("Content-Type").unwrap(),
            "text/javascript; charset=utf-8"
        );
        assert_eq!(response.body(), &bytes);
        assert_security_headers(&response);
    }

    #[test]
    fn host_asset_path_is_passed_through_with_host_prefix() {
        let mut called = None;
        let response = handle_request(
            &request(
                "GET",
                &format!("pi-extension://{CONNECTION_ID}/_host/frame-bridge.js"),
            ),
            |_method, params| {
                called = Some(params);
                Ok(json!({
                    "connectionId": CONNECTION_ID,
                    "path": "_host/frame-bridge.js",
                    "mimeType": "text/javascript; charset=utf-8",
                    "bytes": base64::engine::general_purpose::STANDARD.encode(b"export {};"),
                    "content": "export {};",
                }))
            },
        );
        assert_eq!(called.expect("RPC called")["path"], "_host/frame-bridge.js");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.body(), b"export {};");
        assert_security_headers(&response);
    }

    #[test]
    fn rpc_failures_and_bad_results_return_safe_error_responses() {
        let cases = [
            (
                RpcError::Rpc {
                    code: -32000,
                    message: "Desktop view connection is unavailable".into(),
                },
                StatusCode::NOT_FOUND,
            ),
            (
                RpcError::Rpc {
                    code: -32000,
                    message: "Desktop asset path is outside its browser build".into(),
                },
                StatusCode::FORBIDDEN,
            ),
            (
                RpcError::Rpc {
                    code: -32000,
                    message: "Unsupported desktop asset type".into(),
                },
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
            ),
            (
                RpcError::Timeout("timed out".into()),
                StatusCode::GATEWAY_TIMEOUT,
            ),
        ];
        for (error, expected_status) in cases {
            let response = handle_request(
                &request("GET", &format!("pi-extension://{CONNECTION_ID}/assets/desktop.js")),
                |_method, _params| Err(error),
            );
            assert_eq!(response.status(), expected_status);
            assert_eq!(
                response.headers().get("Content-Type").unwrap(),
                "text/plain; charset=utf-8"
            );
            assert_security_headers(&response);
        }

        let invalid_result = handle_request(
            &request("GET", &format!("pi-extension://{CONNECTION_ID}/")),
            |_method, _params| Ok(json!({ "connectionId": CONNECTION_ID })),
        );
        assert_eq!(invalid_result.status(), StatusCode::BAD_GATEWAY);
        assert_security_headers(&invalid_result);

        let mismatch = handle_request(
            &request("GET", &format!("pi-extension://{CONNECTION_ID}/")),
            |_method, _params| {
                Ok(json!({
                    "connectionId": "00000000-0000-0000-0000-000000000000",
                    "mimeType": "text/html; charset=utf-8",
                    "content": "<p>wrong</p>",
                    "contentSecurityPolicy": FALLBACK_CSP,
                }))
            },
        );
        assert_eq!(mismatch.status(), StatusCode::FORBIDDEN);
        assert_security_headers(&mismatch);
    }

    #[test]
    fn route_extension_url_matches_request_parsing() {
        let url = Url::parse(&format!("pi-extension://{CONNECTION_ID}/")).expect("url");
        assert_eq!(route_extension_url(&url), Ok(Route::Document));
        let url = Url::parse(&format!(
            "pi-extension://{CONNECTION_ID}/assets/desktop.js"
        ))
        .expect("url");
        assert_eq!(
            route_extension_url(&url),
            Ok(Route::Asset {
                rpc_path: "desktop.js".to_string()
            })
        );
    }
}
