//! A file or picture pasted or dropped into the message box with no file behind it (a screenshot,
//! "Copy image" in a browser), and the files copied in Finder or Explorer when the window is not
//! handed them. Follows desktop/desktop/pasted-files.mjs.
//!
//! The bytes are kept where the app already keeps what a message attaches: the uploads folder of
//! the phone link, under the id of this window, so they get its checks and its clean-up. Nothing
//! here takes a path from the window: it sends a name, a type and the bytes, and the path is the
//! one the store made.

use std::{collections::HashSet, sync::Arc};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use bk_base::{Error, Json, Result, Value, js, json, refuse};
use bk_core::BoxFuture;
use percent_encoding::percent_decode_str;
use regex::Regex;

use crate::rx::pattern;

/// The "device" this window is in the uploads folder. A phone's id is random, so it never meets this one.
pub const WINDOW_UPLOADS: &str = "this-computer";
/// The most a pasted file may hold.
pub const MAX_PASTED_BYTES: usize = 25 * 1024 * 1024;
/// What one call of the uploads store takes.
const MAX_CALL: usize = 4 * 1024 * 1024;
/// The bytes of a part: their base64 fits one call.
const PART_BYTES: usize = MAX_CALL / 4 * 3 - 3;
const NAME_IN: usize = 300;
const TYPE_IN: usize = 120;
const CANT_ATTACH: &str = "That file can't be attached.";

/// The uploads folder of the phone link.
pub trait Uploads: Send + Sync {
    /// Keeps a file, or a part of one: `{ name, type, data (base64), last? }` to begin (`last`
    /// when it is all there is), `{ id, data, last }` to go on. Gives `{ id, name, path }`.
    fn put(&self, device: &str, request: Value) -> BoxFuture<Result<Value>>;
}

const EXTENSIONS: [(&str, &str); 31] = [
    ("image/png", "png"),
    ("image/jpeg", "jpg"),
    ("image/jpg", "jpg"),
    ("image/gif", "gif"),
    ("image/webp", "webp"),
    ("image/bmp", "bmp"),
    ("image/tiff", "tiff"),
    ("image/heic", "heic"),
    ("image/heif", "heif"),
    ("image/avif", "avif"),
    ("image/svg+xml", "svg"),
    ("video/mp4", "mp4"),
    ("video/quicktime", "mov"),
    ("video/webm", "webm"),
    ("video/x-matroska", "mkv"),
    ("video/x-msvideo", "avi"),
    ("audio/mpeg", "mp3"),
    ("audio/mp4", "m4a"),
    ("audio/x-m4a", "m4a"),
    ("audio/wav", "wav"),
    ("audio/x-wav", "wav"),
    ("audio/webm", "webm"),
    ("audio/ogg", "ogg"),
    ("audio/flac", "flac"),
    ("audio/aac", "aac"),
    ("application/pdf", "pdf"),
    ("application/zip", "zip"),
    ("application/json", "json"),
    ("text/plain", "txt"),
    ("text/csv", "csv"),
    ("text/markdown", "md"),
];

/// "Pasted image 2026-12-09 at 22.41.07.png": a name for data that had none. Local time, so it
/// matches the person's clock. `now` is in milliseconds.
pub fn pasted_name(name: &Value, kind: &Value, now: i64) -> String {
    pattern!(NO_NAME, r"(?i)^(image|blob|untitled|unknown|file|pasted)(@s*\([0-9]+\))?(\.[a-z0-9]{1,5})?$");
    pattern!(ENDING, r"\.([A-Za-z0-9]{1,8})$");
    let given: String = name
        .as_str()
        .map(|name| js::trim(js::head(&name.chars().filter(|c| !matches!(*c, '\0'..='\u{1f}' | '\u{7f}')).collect::<String>(), NAME_IN)).to_owned())
        .unwrap_or_default();
    let kind =
        kind.as_str().map(|kind| js::trim(js::head(js::trim(kind.to_lowercase().split(';').next().unwrap_or("")), TYPE_IN)).to_owned()).unwrap_or_default();
    let extension = EXTENSIONS.iter().find(|(known, _)| *known == kind).map_or("", |(_, extension)| extension);
    if !given.is_empty() && !NO_NAME.is_match(&given) {
        // A real name from the web page or the app. A missing ending is filled in from the type.
        return if ENDING.is_match(&given) || extension.is_empty() { given } else { format!("{given}.{extension}") };
    }
    let what = if kind.starts_with("image/") {
        "Pasted image"
    } else if kind.starts_with("video/") {
        "Pasted video"
    } else if kind.starts_with("audio/") {
        "Pasted audio"
    } else {
        "Pasted file"
    };
    let at = bk_base::time::in_zone(now, None);
    let two = |n: i32| format!("{n:02}");
    let stamp = format!(
        "{}-{}-{} at {}.{}.{}",
        at.year(),
        two(i32::from(at.month())),
        two(i32::from(at.day())),
        two(i32::from(at.hour())),
        two(i32::from(at.minute())),
        two(i32::from(at.second()))
    );
    let ending = if extension.is_empty() { ENDING.captures(&given).map(|found| found[1].to_lowercase()) } else { Some(extension.to_owned()) };
    format!("{what} {stamp}{}", ending.map_or(String::new(), |ending| format!(".{ending}")))
}

/// The bytes a window sent: base64 text, or a list of numbers.
fn bytes_of(value: &Value) -> Option<Vec<u8>> {
    match value {
        Value::String(text) => STANDARD.decode(text.trim_end_matches('=')).ok().or_else(|| STANDARD.decode(text).ok()),
        Value::Array(list) => list.iter().map(|byte| byte.as_u64().filter(|byte| *byte < 256).map(|byte| byte as u8)).collect(),
        _ => None,
    }
}

/// Keeps pasted data and answers the file to attach: `{ name, path }`. `input` is what the window
/// sent, `{ name, type, bytes }`, all of it checked here; `now` is the time in milliseconds.
pub async fn save_pasted_file(uploads: Option<&Arc<dyn Uploads>>, input: &Value, now: i64) -> Result<Value> {
    let Some(uploads) = uploads else { refuse!("Pasting a file isn't ready yet. Try again in a moment.") };
    if !input.is_object() {
        refuse!("{CANT_ATTACH}");
    }
    let Some(bytes) = bytes_of(input.at("bytes")) else { refuse!("{CANT_ATTACH}") };
    if bytes.is_empty() {
        refuse!("That file is empty, so there is nothing to attach.");
    }
    if bytes.len() > MAX_PASTED_BYTES {
        refuse!("A pasted file can be up to 25 MB. Save it as a file and attach it with the paperclip.");
    }
    let kind = input.at("type").as_str().map(|kind| js::head(kind, TYPE_IN).to_owned()).unwrap_or_default();
    let name = pasted_name(input.at("name"), input.at("type"), now);
    let mut saved = Value::Null;
    let kept = async {
        if bytes.len() <= PART_BYTES {
            saved = uploads.put(WINDOW_UPLOADS, json!({"name": name, "type": kind, "data": STANDARD.encode(&bytes)})).await?;
        } else {
            // In parts, as a phone sends a large file: the store counts them against its limits as they arrive.
            let mut id: Option<Value> = None;
            for (at, part) in bytes.chunks(PART_BYTES).enumerate() {
                let last = (at + 1) * PART_BYTES >= bytes.len();
                let data = STANDARD.encode(part);
                let request = match &id {
                    None => json!({"name": name, "type": kind, "data": data, "last": last}),
                    Some(id) => json!({"id": id, "data": data, "last": last}),
                };
                let answer = uploads.put(WINDOW_UPLOADS, request).await?;
                id = Some(answer.at("id").clone());
                if last {
                    saved = answer;
                }
            }
        }
        Ok::<(), Error>(())
    };
    if let Err(error) = kept.await {
        let said = error.message();
        return Err(Error::new(if said.is_empty() { "That file couldn't be saved on your computer." } else { said }));
    }
    Ok(json!({"name": saved.at("name"), "path": saved.at("path")}))
}

fn decode_xml(text: &str) -> String {
    text.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&apos;", "'").replace("&amp;", "&")
}

/// The paths in lines of `file://` addresses (a text/uri-list, a public.file-url, a GNOME copy list).
pub fn paths_from_file_urls(text: &str) -> Vec<String> {
    pattern!(LINES, r"[\r\n\x00]+");
    LINES
        .split(text)
        .map(js::trim)
        .filter(|address| address.len() >= 7 && address[..7].eq_ignore_ascii_case("file://"))
        .filter_map(|address| file_path(&url::Url::parse(address).ok()?))
        .collect()
}

/// The path of a `file://` address, as Node's `fileURLToPath` reads it: on this computer or at
/// "localhost", with no escaped "/", and every escape well formed.
fn file_path(address: &url::Url) -> Option<String> {
    pattern!(BAD_ESCAPE, r"%(?:[^0-9A-Fa-f]|[0-9A-Fa-f][^0-9A-Fa-f]|[0-9A-Fa-f]?$)");
    if address.scheme() != "file" || !matches!(address.host_str(), None | Some("" | "localhost")) {
        return None;
    }
    let path = address.path();
    if BAD_ESCAPE.is_match(path) || path.to_ascii_lowercase().contains("%2f") {
        return None;
    }
    percent_decode_str(path).decode_utf8().ok().map(|decoded| decoded.into_owned())
}

/// The paths in macOS's NSFilenamesPboardType, a property list of strings.
pub fn paths_from_plist(xml: &str) -> Vec<String> {
    pattern!(STRING, r"<string>([^<]*)</string>");
    STRING.captures_iter(xml).map(|found| decode_xml(&found[1])).collect()
}

/// The absolute paths of the files copied in Finder, Explorer or a Linux file manager, up to
/// `limit`. `read` gives a clipboard format's bytes. Anything that cannot be read leaves that
/// format out. `platform` is "darwin", "win32" or another.
pub fn read_clipboard_file_paths(read: &dyn Fn(&str) -> Option<Vec<u8>>, platform: &str, limit: usize) -> Vec<String> {
    let get = |format: &str| read(format).filter(|bytes| !bytes.is_empty());
    let mut found: Vec<String> = Vec::new();
    if platform == "darwin" {
        // The list of all copied files first, then the first one's address.
        if let Some(plist) = get("NSFilenamesPboardType") {
            found = paths_from_plist(&String::from_utf8_lossy(&plist));
        }
        if found.is_empty()
            && let Some(one) = get("public.file-url")
        {
            found = paths_from_file_urls(&String::from_utf8_lossy(&one));
        }
    } else if platform == "win32" {
        if let Some(name) = get("FileNameW") {
            let units: Vec<u16> = name.as_chunks::<2>().0.iter().map(|pair| u16::from_le_bytes([pair[0], pair[1]])).collect();
            let text = String::from_utf16_lossy(&units);
            found = vec![text.trim_end_matches('\0').split('\0').next().unwrap_or("").to_owned()];
        }
    } else {
        for format in ["text/uri-list", "x-special/gnome-copied-files"] {
            if let Some(list) = get(format) {
                found = paths_from_file_urls(&String::from_utf8_lossy(&list));
            }
            if !found.is_empty() {
                break;
            }
        }
    }
    let mut seen = HashSet::new();
    found
        .into_iter()
        .filter(|path| !path.is_empty() && js::len(path) <= 4096 && is_absolute(path))
        .filter(|path| seen.insert(path.clone()))
        .take(limit)
        .collect()
}

fn is_absolute(path: &str) -> bool {
    if cfg!(windows) { Regex::new(r"^([A-Za-z]:[\\/]|[\\/])").is_ok_and(|absolute| absolute.is_match(path)) } else { path.starts_with('/') }
}
