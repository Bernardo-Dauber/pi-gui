//! Composer attachment limits and Linux clipboard image reading.
//!
//! Clipboard pixels are decoded by GTK on its main loop and then validated and
//! encoded to PNG on a blocking worker thread so the UI thread never waits.

use crate::util::random_id;
use base64::Engine;
use gtk::gdk;
use png::{BitDepth, ColorType};
use serde::Serialize;
use std::sync::mpsc;
use std::time::Duration;

pub const COMPOSER_IMAGE_MAX_BYTES: usize = 10 * 1024 * 1024;
pub const COMPOSER_IMAGE_MAX_DIMENSION: u32 = 8_192;

pub const IMAGE_BYTES_LIMIT_MESSAGE: &str = "Image is larger than 10 MB.";
pub const IMAGE_PIXELS_LIMIT_MESSAGE: &str = "Image is larger than 8192 pixels.";

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardImageAttachment {
    pub id: String,
    pub kind: &'static str,
    pub name: &'static str,
    pub mime_type: &'static str,
    pub data: String,
}

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(untagged)]
pub enum ClipboardImageRead {
    Ok {
        ok: bool,
        attachment: ClipboardImageAttachment,
    },
    Err {
        ok: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        message: Option<String>,
    },
}

impl ClipboardImageRead {
    pub fn empty() -> Self {
        Self::Err {
            ok: false,
            message: None,
        }
    }

    pub fn error(message: impl Into<String>) -> Self {
        Self::Err {
            ok: false,
            message: Some(message.into()),
        }
    }
}

pub fn validate_image_dimensions(width: u32, height: u32) -> Result<(), String> {
    if width > COMPOSER_IMAGE_MAX_DIMENSION || height > COMPOSER_IMAGE_MAX_DIMENSION {
        return Err(IMAGE_PIXELS_LIMIT_MESSAGE.to_string());
    }
    Ok(())
}

pub fn validate_image_bytes(byte_len: usize) -> Result<(), String> {
    if byte_len > COMPOSER_IMAGE_MAX_BYTES {
        return Err(IMAGE_BYTES_LIMIT_MESSAGE.to_string());
    }
    Ok(())
}

pub struct RawPixbuf {
    pub width: u32,
    pub height: u32,
    pub rowstride: u32,
    pub channels: u32,
    pub has_alpha: bool,
    pub pixels: Vec<u8>,
}

/// Encodes GTK's RGB/RGBA pixel rows as a PNG payload.
pub fn encode_raw_image_to_png(raw: &RawPixbuf) -> Result<Vec<u8>, String> {
    if raw.width == 0 || raw.height == 0 {
        return Err("Clipboard image is empty.".to_string());
    }
    let (color, bytes_per_pixel) = match (raw.channels, raw.has_alpha) {
        (4, true) => (ColorType::Rgba, 4usize),
        (4, false) => (ColorType::Rgb, 3usize),
        (3, _) => (ColorType::Rgb, 3usize),
        _ => return Err("Unsupported clipboard image channel layout.".to_string()),
    };
    let row_bytes = raw.width as usize * bytes_per_pixel;
    let rowstride = raw.rowstride as usize;
    if rowstride < row_bytes {
        return Err("Clipboard image row stride is invalid.".to_string());
    }
    let required = rowstride
        .checked_mul(raw.height as usize)
        .ok_or_else(|| "Clipboard image dimensions overflow.".to_string())?;
    if raw.pixels.len() < required {
        return Err("Clipboard image pixel buffer is truncated.".to_string());
    }
    let mut packed = Vec::with_capacity(row_bytes * raw.height as usize);
    for row in 0..raw.height as usize {
        let start = row * rowstride;
        let source = &raw.pixels[start..start + row_bytes];
        if color == ColorType::Rgb && raw.channels == 4 {
            for chunk in source.chunks_exact(4) {
                packed.extend_from_slice(&chunk[..3]);
            }
        } else {
            packed.extend_from_slice(source);
        }
    }

    let mut output = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut output, raw.width, raw.height);
        encoder.set_color(color);
        encoder.set_depth(BitDepth::Eight);
        let mut writer = encoder
            .write_header()
            .map_err(|error| format!("Failed to encode clipboard image: {error}"))?;
        writer
            .write_image_data(&packed)
            .map_err(|error| format!("Failed to encode clipboard image: {error}"))?;
    }
    Ok(output)
}

/// Validates a clipboard image and turns it into the `ClipboardImageRead` contract.
pub fn clipboard_read_from_png(
    width: u32,
    height: u32,
    png_bytes: Vec<u8>,
) -> ClipboardImageRead {
    if let Err(message) = validate_image_dimensions(width, height) {
        return ClipboardImageRead::error(message);
    }
    if png_bytes.is_empty() {
        return ClipboardImageRead::empty();
    }
    if let Err(message) = validate_image_bytes(png_bytes.len()) {
        return ClipboardImageRead::error(message);
    }
    let data = base64::engine::general_purpose::STANDARD.encode(&png_bytes);
    ClipboardImageRead::Ok {
        ok: true,
        attachment: ClipboardImageAttachment {
            id: random_id("image"),
            kind: "image",
            name: "pasted-image.png",
            mime_type: "image/png",
            data,
        },
    }
}

fn read_raw_clipboard_image(app: &tauri::AppHandle) -> Result<Option<RawPixbuf>, String> {
    let (sender, receiver) = mpsc::sync_channel::<Option<RawPixbuf>>(1);
    let app_handle = app.clone();
    app_handle
        .run_on_main_thread(move || {
            let clipboard = gtk::Clipboard::get(&gdk::SELECTION_CLIPBOARD);
            clipboard.request_image(move |_clipboard, pixbuf| {
                let raw = pixbuf.and_then(|pixbuf| {
                    let width = pixbuf.width();
                    let height = pixbuf.height();
                    let rowstride = pixbuf.rowstride();
                    let channels = pixbuf.n_channels();
                    if width <= 0 || height <= 0 || rowstride <= 0 || channels <= 0 {
                        return None;
                    }
                    let bytes = pixbuf.pixel_bytes()?;
                    Some(RawPixbuf {
                        width: width as u32,
                        height: height as u32,
                        rowstride: rowstride as u32,
                        channels: channels as u32,
                        has_alpha: pixbuf.has_alpha(),
                        pixels: bytes.as_ref().to_vec(),
                    })
                });
                let _ = sender.send(raw);
            });
        })
        .map_err(|error| format!("Failed to query clipboard on main thread: {error}"))?;

    match receiver.recv_timeout(Duration::from_secs(3)) {
        Ok(raw) => Ok(raw),
        Err(_) => Ok(None),
    }
}

pub fn read_clipboard_image_blocking(app: &tauri::AppHandle) -> ClipboardImageRead {
    let raw = match read_raw_clipboard_image(app) {
        Ok(Some(raw)) => raw,
        Ok(None) => return ClipboardImageRead::empty(),
        Err(message) => return ClipboardImageRead::error(message),
    };
    if let Err(message) = validate_image_dimensions(raw.width, raw.height) {
        return ClipboardImageRead::error(message);
    }
    let png_bytes = match encode_raw_image_to_png(&raw) {
        Ok(bytes) => bytes,
        Err(message) => return ClipboardImageRead::error(message),
    };
    clipboard_read_from_png(raw.width, raw.height, png_bytes)
}

#[tauri::command]
pub async fn read_clipboard_image(app: tauri::AppHandle) -> ClipboardImageRead {
    let result = tauri::async_runtime::spawn_blocking(move || read_clipboard_image_blocking(&app))
        .await
        .unwrap_or_else(|error| ClipboardImageRead::error(format!("Clipboard read failed: {error}")));
    result
}

/// Sniffs the dimensions of a supported image payload (PNG/JPEG/GIF/WebP).
pub fn image_dimensions_from_bytes(bytes: &[u8], mime_type: &str) -> Option<(u32, u32)> {
    match mime_type {
        "image/png" => png_dimensions(bytes),
        "image/jpeg" => jpeg_dimensions(bytes),
        "image/gif" => gif_dimensions(bytes),
        "image/webp" => webp_dimensions(bytes),
        _ => None,
    }
}

fn png_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    const SIGNATURE: &[u8] = &[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
    if bytes.len() < 24 || &bytes[..8] != SIGNATURE {
        return None;
    }
    let width = u32::from_be_bytes(bytes[16..20].try_into().ok()?);
    let height = u32::from_be_bytes(bytes[20..24].try_into().ok()?);
    Some((width, height))
}

fn gif_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 10 || (&bytes[..6] != b"GIF87a" && &bytes[..6] != b"GIF89a") {
        return None;
    }
    let width = u16::from_le_bytes(bytes[6..8].try_into().ok()?) as u32;
    let height = u16::from_le_bytes(bytes[8..10].try_into().ok()?) as u32;
    Some((width, height))
}

fn jpeg_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 4 || bytes[0] != 0xff || bytes[1] != 0xd8 {
        return None;
    }
    let mut index = 2usize;
    while index + 4 <= bytes.len() {
        if bytes[index] != 0xff {
            index += 1;
            continue;
        }
        let mut marker_index = index + 1;
        while marker_index < bytes.len() && bytes[marker_index] == 0xff {
            marker_index += 1;
        }
        let marker = *bytes.get(marker_index)?;
        index = marker_index + 1;
        if matches!(marker, 0xd8 | 0xd9) || (0xd0..=0xd7).contains(&marker) {
            continue;
        }
        if marker == 0xda || marker == 0xed {
            break;
        }
        let length = u16::from_be_bytes(bytes.get(index..index + 2)?.try_into().ok()?) as usize;
        if length < 2 || index + length > bytes.len() {
            break;
        }
        let is_sof = matches!(marker, 0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf);
        if is_sof && length >= 7 {
            let height = u16::from_be_bytes(bytes[index + 3..index + 5].try_into().ok()?) as u32;
            let width = u16::from_be_bytes(bytes[index + 5..index + 7].try_into().ok()?) as u32;
            return Some((width, height));
        }
        index += length;
    }
    None
}

fn webp_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 30 || &bytes[..4] != b"RIFF" || &bytes[8..12] != b"WEBP" {
        return None;
    }
    match &bytes[12..16] {
        b"VP8 " => {
            if &bytes[23..26] != [0x9d, 0x01, 0x2a] {
                return None;
            }
            let width = u16::from_le_bytes(bytes[26..28].try_into().ok()?) as u32 & 0x3fff;
            let height = u16::from_le_bytes(bytes[28..30].try_into().ok()?) as u32 & 0x3fff;
            Some((width, height))
        }
        b"VP8L" => {
            if bytes[20] != 0x2f {
                return None;
            }
            let bits = u32::from_le_bytes(bytes[21..25].try_into().ok()?);
            let width = (bits & 0x3fff) + 1;
            let height = ((bits >> 14) & 0x3fff) + 1;
            Some((width, height))
        }
        b"VP8X" => {
            let width = 1
                + (bytes[24] as u32
                    | ((bytes[25] as u32) << 8)
                    | ((bytes[26] as u32) << 16));
            let height = 1
                + (bytes[27] as u32
                    | ((bytes[28] as u32) << 8)
                    | ((bytes[29] as u32) << 16));
            Some((width, height))
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tiny_png() -> Vec<u8> {
        let raw = RawPixbuf {
            width: 1,
            height: 1,
            rowstride: 4,
            channels: 4,
            has_alpha: true,
            pixels: vec![0x11, 0x22, 0x33, 0xff],
        };
        encode_raw_image_to_png(&raw).expect("encode png")
    }

    #[test]
    fn byte_limit_accepts_exact_bound_and_rejects_over() {
        assert!(validate_image_bytes(COMPOSER_IMAGE_MAX_BYTES).is_ok());
        assert_eq!(
            validate_image_bytes(COMPOSER_IMAGE_MAX_BYTES + 1),
            Err(IMAGE_BYTES_LIMIT_MESSAGE.to_string())
        );
    }

    #[test]
    fn dimension_limit_accepts_exact_bound_and_rejects_over() {
        assert!(validate_image_dimensions(
            COMPOSER_IMAGE_MAX_DIMENSION,
            COMPOSER_IMAGE_MAX_DIMENSION
        )
        .is_ok());
        assert_eq!(
            validate_image_dimensions(COMPOSER_IMAGE_MAX_DIMENSION + 1, 1),
            Err(IMAGE_PIXELS_LIMIT_MESSAGE.to_string())
        );
        assert_eq!(
            validate_image_dimensions(1, COMPOSER_IMAGE_MAX_DIMENSION + 1),
            Err(IMAGE_PIXELS_LIMIT_MESSAGE.to_string())
        );
    }

    #[test]
    fn clipboard_read_rejects_oversized_dimensions_before_bytes() {
        let result = clipboard_read_from_png(9_000, 1, vec![1; 10]);
        assert!(matches!(
            result,
            ClipboardImageRead::Err {
                ok: false,
                message: Some(ref message)
            } if message == IMAGE_PIXELS_LIMIT_MESSAGE
        ));

        let result = clipboard_read_from_png(
            1,
            1,
            vec![0; COMPOSER_IMAGE_MAX_BYTES + 1],
        );
        assert!(matches!(
            result,
            ClipboardImageRead::Err {
                ok: false,
                message: Some(ref message)
            } if message == IMAGE_BYTES_LIMIT_MESSAGE
        ));
    }

    #[test]
    fn encodes_rgba_rows_as_png_and_reports_dimensions() {
        let png = tiny_png();
        assert!(png.starts_with(&[0x89, b'P', b'N', b'G']));
        assert_eq!(image_dimensions_from_bytes(&png, "image/png"), Some((1, 1)));
        let result = clipboard_read_from_png(1, 1, png);
        match result {
            ClipboardImageRead::Ok { ok, attachment } => {
                assert!(ok);
                assert_eq!(attachment.kind, "image");
                assert_eq!(attachment.name, "pasted-image.png");
                assert_eq!(attachment.mime_type, "image/png");
                assert!(!attachment.data.is_empty());
            }
            other => panic!("expected successful clipboard read, got {other:?}"),
        }
    }

    #[test]
    fn respects_rowstride_padding_when_encoding() {
        let raw = RawPixbuf {
            width: 1,
            height: 2,
            rowstride: 8,
            channels: 3,
            has_alpha: false,
            pixels: vec![
                1, 2, 3, 0, 0, 4, 5, 6, // first row with padding
                7, 8, 9, 0, 0, 10, 11, 12,
            ],
        };
        let png = encode_raw_image_to_png(&raw).expect("encode padded png");
        assert_eq!(image_dimensions_from_bytes(&png, "image/png"), Some((1, 2)));
    }

    #[test]
    fn parses_gif_and_webp_dimensions() {
        let gif = b"GIF89a\x40\x00\x20\x00".to_vec();
        assert_eq!(image_dimensions_from_bytes(&gif, "image/gif"), Some((64, 32)));

        let mut webp = vec![0u8; 30];
        webp[..4].copy_from_slice(b"RIFF");
        webp[8..12].copy_from_slice(b"WEBP");
        webp[12..16].copy_from_slice(b"VP8X");
        webp[24..27].copy_from_slice(&[0x3f, 0x00, 0x00]); // width 64
        webp[27..30].copy_from_slice(&[0x1f, 0x00, 0x00]); // height 32
        assert_eq!(image_dimensions_from_bytes(&webp, "image/webp"), Some((64, 32)));
    }
}
