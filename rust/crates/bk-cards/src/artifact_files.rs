//! What the host checks before a chat shows or opens a file: which names are paths, what a name says
//! a file is, a file's details and version, reading it in parts, opening it with the system and its
//! thumbnail. Follows `desktop/desktop/artifact-files.mjs` and `artifact-download.mjs`.

use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::{Read as _, Seek as _, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use bk_base::os::{self, Meta, MetadataExt as _};
use bk_base::{Error, Json, Map, Result, Value, js, json, refuse};
use bk_core::Host;
use parking_lot::Mutex;
use tokio::io::AsyncReadExt as _;
use tokio::process::Command;

use crate::pattern;

/// The most bytes one part of a file holds.
pub const CHUNK_LIMIT: usize = 512 * 1024;
/// The most bytes a video's picture may take.
const VIDEO_THUMB_MAX_BYTES: usize = 512 * 1024;
const VIDEO_THUMB_TIMEOUT: Duration = Duration::from_millis(5000);

/// Extensions of text that has no type of its own in the table.
const SOURCE_TEXT: &[&str] = &["log", "ts", "tsx", "jsx", "go", "rs", "swift", "kt", "toml", "ini", "patch", "diff", "jsonl"];

/// Extensions the system may open. Anything else is shown in the file manager instead.
const DOCUMENTS: &[&str] = &[
    "txt", "log", "md", "csv", "tsv", "json", "jsonl", "xml", "css", "yaml", "yml", "toml", "ini", "h", "c", "cpp", "hpp", "rs", "go", "ts", "tsx", "jsx",
    "java", "swift", "kt", "sql", "diff", "patch", "rtf", "pdf", "docx", "pptx", "xlsx", "odt", "ods", "odp", "jpg", "jpeg", "png", "gif", "webp", "bmp",
    "avif", "heic", "tiff", "mp4", "mov", "webm", "mkv", "m4v", "avi", "ogv", "3gp", "mp3", "m4a", "aac", "ogg", "flac", "wav", "opus", "zip",
];

pattern!(APP_BUNDLE, r"(?i)\.(app|workflow|action|plugin|bundle|prefPane|service|saver|scptd|wdgt)$");
pattern!(EXECUTABLE_MAGIC, r"^(2321|4d5a|7f454c46|feedface|feedfacf|cefaedfe|cffaedfe|cafebabe|bebafeca|cafebabf|bfbafeca)");

fn types() -> &'static HashMap<String, String> {
    static TYPES: OnceLock<HashMap<String, String>> = OnceLock::new();
    TYPES.get_or_init(|| {
        let table: Value = serde_json::from_str(include_str!("../data/mime-types.json")).unwrap_or(Value::Null);
        table.as_object().map(|map| map.iter().filter_map(|(key, value)| Some((key.clone(), value.as_str()?.to_owned()))).collect()).unwrap_or_default()
    })
}

/// `mime.getType` of the `mime` package, version 2.
fn mime_of(path: &str) -> Option<&'static str> {
    let last = path.rsplit(['/', '\\']).next().unwrap_or(path).to_lowercase();
    let ext = last.rsplit('.').next().unwrap_or(&last).to_lowercase();
    let has_path = js::len(&last) < js::len(path);
    let has_dot = js::len(&ext) + 1 < js::len(&last);
    if has_dot || !has_path { types().get(&ext).map(String::as_str) } else { None }
}

/// The extension Node's `path.extname` finds, without its dot.
fn extension(name: &str) -> &str {
    let base = name.rsplit(std::path::is_separator).next().unwrap_or(name);
    match base.rfind('.') {
        Some(at) if at > 0 && base != ".." => &base[at + 1..],
        _ => "",
    }
}

/// A path as an absolute one with `.` steps and doubled slashes taken out. The `..` steps are refused before.
#[cfg(windows)]
fn resolve(path: &str) -> PathBuf {
    Path::new(path).components().collect()
}

#[cfg(unix)]
fn resolve(path: &str) -> PathBuf {
    let mut out = PathBuf::from("/");
    for part in path.split('/').filter(|part| !part.is_empty() && *part != ".") {
        out.push(part);
    }
    out
}

/// The home folder of this person.
fn home() -> PathBuf {
    PathBuf::from(std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).unwrap_or_default())
}

/// A path as a person may name it: whole, from the top of the disk or from `~/`, at most 4096 units,
/// with no `..` step, no NUL, no line break and no network share.
pub fn absolute_file_path(raw: &str) -> Option<PathBuf> {
    if js::len(raw) > 4096
        || raw.contains(['\0', '\r', '\n'])
        || raw.starts_with("\\\\")
        || raw.starts_with("//")
        || raw.split(['\\', '/']).any(|part| part == "..")
    {
        return None;
    }
    let raw = match raw.strip_prefix("~/") {
        Some(rest) => home().join(rest).to_string_lossy().into_owned(),
        None => raw.to_owned(),
    };
    #[cfg(unix)]
    let whole = raw.starts_with('/');
    #[cfg(windows)]
    let whole = windows_file(&raw);
    whole.then(|| resolve(&raw))
}

/// What Windows may be asked to open: a path from a drive's top, with no stream name and no device's name in it.
#[cfg(any(windows, test))]
fn windows_file(raw: &str) -> bool {
    let mut start = raw.chars();
    let drive = start.next().is_some_and(|c| c.is_ascii_alphabetic()) && start.next() == Some(':') && matches!(start.next(), Some('\\' | '/'));
    let device = |part: &str| {
        let stem = part.split('.').next().unwrap_or("").to_ascii_lowercase();
        matches!(stem.as_str(), "con" | "prn" | "aux" | "nul")
            || (stem.len() == 4 && (stem.starts_with("com") || stem.starts_with("lpt")) && matches!(stem.as_bytes()[3], b'1'..=b'9'))
    };
    drive && !raw[2..].contains(':') && !raw.split(['\\', '/']).any(device)
}

/// What a file is by its name.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NameKind {
    /// "folder", "image", "audio", "video" or "file".
    pub kind: &'static str,
    /// Its media type.
    pub mime: String,
}

/// What a name says a file is, with no look at the disk.
pub fn name_kind(name: &str, folder: bool) -> NameKind {
    if folder {
        return NameKind { kind: "folder", mime: "inode/directory".into() };
    }
    let ext = extension(name).to_lowercase();
    let mime = if SOURCE_TEXT.contains(&ext.as_str()) { "text/plain".to_owned() } else { mime_of(name).unwrap_or("application/octet-stream").to_owned() };
    let group = mime.split('/').next().unwrap_or("");
    let kind = match group {
        "image" => "image",
        "audio" => "audio",
        "video" => "video",
        _ => "file",
    };
    NameKind { kind, mime }
}

/// One file or folder as the disk shows it.
#[derive(Clone, Debug, PartialEq)]
pub struct Details {
    /// Its real path, links resolved.
    pub path: String,
    /// Its name.
    pub name: String,
    /// "folder", "image", "audio", "video" or "file".
    pub kind: &'static str,
    /// Its media type.
    pub mime: String,
    /// Its size, none for a folder.
    pub size: Option<u64>,
    /// A token that changes when the file is replaced or written. None for a folder.
    pub version: Option<String>,
    /// The device and inode.
    pub identity: String,
    /// How many names it has.
    pub links: u64,
    /// Its mode with the type bits.
    pub mode: u32,
    /// When it was written, in milliseconds.
    pub mtime: i64,
}

impl Details {
    /// The fields an app may see.
    pub fn public(&self) -> Map {
        let mut out = Map::new();
        out.insert("path".into(), json!(self.path));
        out.insert("name".into(), json!(self.name));
        out.insert("kind".into(), json!(self.kind));
        out.insert("mime".into(), json!(self.mime));
        out.insert("size".into(), self.size.map_or(Value::Null, |size| json!(size)));
        if let Some(version) = &self.version {
            out.insert("version".into(), json!(version));
        }
        out
    }

    /// Whether this is a folder.
    pub fn is_folder(&self) -> bool {
        self.kind == "folder"
    }
}

fn nanos(seconds: i64, nanoseconds: i64) -> i128 {
    i128::from(seconds) * 1_000_000_000 + i128::from(nanoseconds)
}

/// The stat we already need, not a hash of the whole file. Sub-millisecond time and the birth time
/// tell apart a replacement that kept its modification time.
fn version_of(meta: &Meta) -> String {
    let birth = meta.created().ok().and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |time| time.as_nanos());
    format!("{}:{}:{}", nanos(meta.mtime(), meta.mtime_nsec()), birth, meta.size())
}

fn identity_of(meta: &Meta) -> String {
    format!("{}:{}", meta.dev(), meta.ino())
}

/// A file or folder, or nothing when the path is none, is a link at its last step, or is gone.
pub fn file_details(raw: &str) -> Option<Details> {
    let absolute = absolute_file_path(raw)?;
    let meta = os::lstat(&absolute).ok()?;
    let (is_file, is_dir) = (meta.is_file(), meta.is_dir());
    if !is_file && !is_dir {
        return None;
    }
    let real = os::realpath(&absolute).ok()?;
    let path = real.to_string_lossy().into_owned();
    let found = name_kind(&path, is_dir);
    let name = real.file_name().map_or_else(|| path.clone(), |name| name.to_string_lossy().into_owned());
    Some(Details {
        name: if name.is_empty() { path.clone() } else { name },
        kind: found.kind,
        mime: found.mime,
        size: (!is_dir).then(|| meta.size()),
        version: is_file.then(|| version_of(&meta)),
        identity: identity_of(&meta),
        links: meta.nlink(),
        mode: meta.mode(),
        mtime: meta.mtime() * 1000 + meta.mtime_nsec() / 1_000_000,
        path,
    })
}

/// Opens the file the details name, only when it is still that file.
fn with_file<T>(info: &Details, work: impl FnOnce(&mut File, u64) -> Result<T>) -> Result<T> {
    let changed = || Error::new("The file changed. Open it again.");
    let mut options = OpenOptions::new();
    options.read(true);
    // Windows has neither flag, and Node opens without them there.
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::custom_flags(&mut options, libc::O_NOFOLLOW | libc::O_NONBLOCK);
    let mut file = options.open(&info.path).map_err(Error::from)?;
    let meta = os::fstat(&file).map_err(Error::from)?;
    let same = meta.is_file() && identity_of(&meta) == info.identity && Some(version_of(&meta)) == info.version;
    if !same || os::realpath(&info.path).ok().as_deref() != Some(Path::new(&info.path)) {
        return Err(changed());
    }
    work(&mut file, meta.size())
}

/// Reads one part of a file: `{ artifact, encoding, data, offset, nextOffset }`. `options` may hold
/// `offset` and `length`.
pub fn chunk(info: &Details, artifact: &Value, options: Option<&Value>) -> Result<Value> {
    let option = |key: &str| options.and_then(|options| options.get(key));
    let offset = match option("offset") {
        None => Some(0.0),
        Some(value) => value.as_f64(),
    };
    let length = match option("length") {
        None => Some(CHUNK_LIMIT as f64),
        Some(value) => value.as_f64(),
    };
    let safe = |value: f64| value.fract() == 0.0 && value.abs() <= 9_007_199_254_740_991.0;
    let (Some(offset), Some(length)) =
        (offset.filter(|value| safe(*value) && *value >= 0.0), length.filter(|value| value.fract() == 0.0 && *value >= 1.0 && *value <= CHUNK_LIMIT as f64))
    else {
        refuse!("Invalid file range.");
    };
    let (offset, length) = (offset as u64, length as usize);
    if info.is_folder() {
        return Ok(json!({"artifact": artifact, "data": "", "encoding": "base64", "offset": 0, "nextOffset": null}));
    }
    with_file(info, |file, size| {
        if offset > size {
            refuse!("That position is past the end of the file.");
        }
        let mut buffer = vec![0u8; length.min((size - offset) as usize)];
        let mut count = 0;
        if !buffer.is_empty() {
            file.seek(SeekFrom::Start(offset)).map_err(Error::from)?;
            count = file.read(&mut buffer).map_err(Error::from)?;
        }
        let mut described = artifact.clone();
        if let Some(map) = described.as_object_mut() {
            map.insert("size".into(), json!(size));
        }
        let next = (count > 0 && offset + (count as u64) < size).then(|| offset + count as u64);
        Ok(json!({"artifact": described, "encoding": "base64", "data": STANDARD.encode(&buffer[..count]), "offset": offset, "nextOffset": next}))
    })
}

/// Opens a file or folder with the system, or shows it in the file manager: an unknown format, a
/// program, a shortcut or an installer is never run.
pub async fn open_chat_path(host: &dyn Host, path: &str, action: &str) -> Result<()> {
    if !["open", "reveal"].contains(&action) {
        refuse!("Unknown file action.");
    }
    let Some(info) = file_details(path) else { refuse!("This file or folder is unavailable.") };
    let mut reveal = action == "reveal";
    if info.is_folder() {
        reveal =
            reveal || APP_BUNDLE.is_match(&info.path) || (cfg!(target_os = "macos") && file_details(&format!("{}/Contents/Info.plist", info.path)).is_some());
    } else {
        reveal = reveal || !DOCUMENTS.contains(&extension(&info.path).to_lowercase().as_str()) || (info.mode & 0o111) != 0;
        if !reveal {
            reveal = with_file(&info, |file, _| {
                let mut bytes = [0u8; 4];
                let count = file.read(&mut bytes).map_err(Error::from)?;
                let hex: String = bytes[..count].iter().map(|byte| format!("{byte:02x}")).collect();
                Ok(EXECUTABLE_MAGIC.is_match(&hex))
            })?;
        }
    }
    if reveal {
        return host.show_in_folder(&info.path);
    }
    host.open_path(&info.path).await
}

/// Whether the file is still the one the details were read from.
fn still_current(info: &Details) -> bool {
    file_details(&info.path).is_some_and(|now| now.identity == info.identity && now.version == info.version)
}

fn ffmpeg() -> Option<&'static str> {
    static FOUND: OnceLock<Mutex<Option<Option<&'static str>>>> = OnceLock::new();
    let cell = FOUND.get_or_init(|| Mutex::new(None));
    let mut found = cell.lock();
    *found.get_or_insert_with(|| {
        let candidates: &[&str] =
            if cfg!(windows) { &["ffmpeg.exe"] } else { &["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg", "ffmpeg"] };
        candidates.iter().copied().find(|candidate| !candidate.contains('/') || Path::new(candidate).exists())
    })
}

/// One frame of a video as a JPEG, or nothing: ffmpeg is missing, took more than 5 seconds, gave more
/// than 512 KiB or gave no picture.
async fn ffmpeg_frame(bin: &str, path: &str, size: u32, seek: f64) -> Option<Vec<u8>> {
    let scale = format!("scale='if(gte(iw,ih),min(iw,{size}),-2)':'if(gte(iw,ih),-2,min(ih,{size}))'");
    let mut command = Command::new(bin);
    command.args(["-v", "error", "-nostdin"]);
    if seek > 0.0 {
        command.args(["-ss", &js::number(seek)]);
    }
    command.args(["-i", path, "-frames:v", "1", "-vf", &scale, "-f", "image2pipe", "-vcodec", "mjpeg", "-q:v", "6", "pipe:1"]);
    command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true);
    let mut child = command.spawn().ok()?;
    let mut out = child.stdout.take()?;
    let read = async {
        let mut bytes = Vec::new();
        let mut buffer = [0u8; 16 * 1024];
        loop {
            let count = out.read(&mut buffer).await.ok()?;
            if count == 0 {
                break;
            }
            bytes.extend_from_slice(&buffer[..count]);
            if bytes.len() > VIDEO_THUMB_MAX_BYTES {
                return None;
            }
        }
        let status = child.wait().await.ok()?;
        (status.success() && bytes.len() >= 4 && bytes[0] == 0xff && bytes[1] == 0xd8).then_some(bytes)
    };
    tokio::time::timeout(VIDEO_THUMB_TIMEOUT, read).await.ok().flatten()
}

async fn video_thumbnail(info: &Details, size: u32) -> Option<Value> {
    let bin = ffmpeg()?;
    if !still_current(info) {
        return None;
    }
    let frame = match ffmpeg_frame(bin, &info.path, size, 0.5).await {
        Some(frame) => frame,
        None => ffmpeg_frame(bin, &info.path, size, 0.0).await?,
    };
    still_current(info).then(|| json!({"data": STANDARD.encode(frame), "mime": "image/jpeg"}))
}

/// A small JPEG of a picture, a video or a PDF: `{ data, mime }`, or null. The host's own thumbnailer
/// goes first; a video it can't draw falls back to ffmpeg.
pub async fn thumbnail(info: &Details, size: &Value, host: &dyn Host) -> Result<Value> {
    let size = match size.as_f64() {
        Some(size) if size.fract() == 0.0 && (16.0..=512.0).contains(&size) => size as u32,
        _ => refuse!("Invalid thumbnail size."),
    };
    if !["image", "video"].contains(&info.kind) && info.mime != "application/pdf" {
        return Ok(Value::Null);
    }
    if let Ok(native) = host.thumbnail(&info.path, size).await
        && native.truthy("data")
        && still_current(info)
    {
        return Ok(native);
    }
    if info.kind == "video" {
        return Ok(video_thumbnail(info, size).await.unwrap_or(Value::Null));
    }
    Ok(Value::Null)
}

/// A file name from another computer, safe as the last part of a path here.
pub fn safe_file_name(name: &str) -> String {
    let last = name.rsplit(['\\', '/']).next().unwrap_or("");
    let cleaned: String = last.chars().map(|c| if matches!(c, '\0'..='\u{1f}' | '<' | '>' | ':' | '"' | '|' | '?' | '*') { '_' } else { c }).collect();
    let trimmed = cleaned.trim_start_matches(|c: char| c == '.' || js::is_space(c));
    let trimmed = trimmed.trim_end_matches(|c: char| c == '.' || js::is_space(c));
    let cut = js::head(trimmed, 200);
    // A cut in the middle of a surrogate pair leaves half of one; `head` never splits a character.
    if cut.is_empty() { "artifact".into() } else { cut.to_owned() }
}

/// Where an artifact's bytes come from: `read(offset, length)` gives a part as `chunk` does.
pub trait PartReader {
    /// One part of the file.
    fn part(&mut self, offset: u64, length: usize) -> impl Future<Output = Result<Value>>;
}

/// Writes the whole artifact to `destination`, read part by part. Gives the artifact `read` described.
pub async fn copy_artifact(reader: &mut impl PartReader, destination: &Path) -> Result<Value> {
    use tokio::io::AsyncWriteExt as _;
    const PART: usize = 512 * 1024;
    let changed = || Error::new("The file changed. Try again.");
    let mut reply = reader.part(0, PART).await?;
    let artifact = reply.at("artifact").clone();
    if artifact.text("kind") == Some("folder") {
        refuse!("A folder can't be copied here. Open a file inside it.");
    }
    let mut file = tokio::fs::File::create(destination).await.map_err(Error::from)?;
    let mut offset = 0u64;
    loop {
        let same = reply.whole("offset") == Some(offset as i64)
            && reply.at("artifact").at("size") == artifact.at("size")
            && reply.at("artifact").at("version") == artifact.at("version");
        if !same {
            return Err(changed());
        }
        let bytes = STANDARD.decode(reply.text("data").unwrap_or("")).unwrap_or_default();
        if !bytes.is_empty() {
            file.write_all(&bytes).await.map_err(Error::from)?;
        }
        offset += bytes.len() as u64;
        if bytes.is_empty() || reply.at("nextOffset").is_null() {
            break;
        }
        if reply.whole("nextOffset") != Some(offset as i64) {
            return Err(changed());
        }
        reply = reader.part(offset, PART).await?;
    }
    file.flush().await.map_err(Error::from)?;
    if let Some(size) = artifact.whole("size")
        && offset != size as u64
    {
        return Err(changed());
    }
    Ok(artifact)
}

/// A part of a file by byte range, for a player: the range header's answer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ByteRange {
    /// The first byte.
    pub start: u64,
    /// The last byte.
    pub end: u64,
    /// Whether the person asked for a range.
    pub partial: bool,
}

/// What a `Range` header asks of a file of this size, or nothing when it can't be met.
pub fn byte_range(header: Option<&str>, size: u64) -> Option<ByteRange> {
    let Some(header) = header.filter(|header| !header.is_empty()) else {
        return Some(ByteRange { start: 0, end: size.wrapping_sub(1), partial: false });
    };
    let rest = header.strip_prefix("bytes=")?;
    let (first, second) = rest.split_once('-')?;
    let digits = |text: &str| text.bytes().all(|byte| byte.is_ascii_digit());
    if !digits(first) || !digits(second) || (first.is_empty() && second.is_empty()) || size == 0 {
        return None;
    }
    let number = |text: &str| text.parse::<f64>().unwrap_or(f64::INFINITY);
    let start = if first.is_empty() { (size as f64 - number(second)).max(0.0) } else { number(first) };
    let end = if !first.is_empty() && !second.is_empty() { number(second).min((size - 1) as f64) } else { (size - 1) as f64 };
    let safe = |value: f64| value <= 9_007_199_254_740_991.0;
    (safe(start) && safe(end) && start >= 0.0 && start < size as f64 && end >= start).then_some(ByteRange {
        start: start as u64,
        end: end as u64,
        partial: true,
    })
}

/// The media type a player may be given: audio or video only, `video/x-m4v` as MP4.
pub fn media_mime(raw: &str) -> Option<String> {
    let base = js::trim(raw.split(';').next().unwrap_or("")).to_lowercase();
    let base = if base == "video/x-m4v" { "video/mp4".to_owned() } else { base };
    let (group, subtype) = base.split_once('/')?;
    let fits = ["audio", "video"].contains(&group) && !subtype.is_empty() && subtype.bytes().all(|byte| byte.is_ascii_alphanumeric() || b".+-".contains(&byte));
    fits.then_some(base)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_windows_may_be_asked_to_open() {
        for good in [r"C:\Users\me\report.md", "d:/work/a.txt", r"C:\console\com10.txt"] {
            assert!(windows_file(good), "{good}");
        }
        for bad in ["/home/me/a.txt", r"\a.txt", "C:a.txt", r"C:\a.txt:hidden", r"C:\work\NUL", r"C:\work\com1.log", "relative"] {
            assert!(!windows_file(bad), "{bad}");
        }
    }

    #[test]
    fn names_kinds_and_ranges() {
        assert_eq!(name_kind("a/b.PNG", false).kind, "image");
        assert_eq!(name_kind("run.log", false).mime, "text/plain");
        assert_eq!(name_kind("noext", false).mime, "application/octet-stream");
        assert_eq!(name_kind("x", true).mime, "inode/directory");
        assert_eq!(byte_range(Some("bytes=2-"), 10), Some(ByteRange { start: 2, end: 9, partial: true }));
        assert_eq!(byte_range(Some("bytes=-3"), 10), Some(ByteRange { start: 7, end: 9, partial: true }));
        assert_eq!(byte_range(Some("bytes=20-"), 10), None);
        assert_eq!(byte_range(None, 10), Some(ByteRange { start: 0, end: 9, partial: false }));
        assert_eq!(media_mime("Video/X-M4V; codecs=x").as_deref(), Some("video/mp4"));
        assert_eq!(media_mime("image/png"), None);
    }

    #[test]
    fn refuses_odd_paths() {
        for bad in ["relative", "//share/x", "\\\\share\\x", "/a/../b", "/a\nb", "/a\0b"] {
            assert!(absolute_file_path(bad).is_none(), "{bad}");
        }
        #[cfg(unix)]
        assert_eq!(absolute_file_path("/a//b/./c/"), Some(PathBuf::from("/a/b/c")));
        // Windows has no whole path without a drive, and takes `/` and `\` alike.
        #[cfg(windows)]
        {
            for good in [r"C:\a\b\c", "C:/a//b/./c/", r"C:/a\b\.\c\"] {
                assert_eq!(absolute_file_path(good), Some(PathBuf::from(r"C:\a\b\c")), "{good}");
            }
            for bad in ["/a/b", r"\a\b", "C:a", r"C:\a\..\b", r"C:\a/..\b", r"\\?\C:\a", r"\\.\pipe\a", "//?/C:/a"] {
                assert!(absolute_file_path(bad).is_none(), "{bad}");
            }
        }
    }

    #[test]
    fn file_names_are_made_safe() {
        assert_eq!(safe_file_name("../../etc/pa:ss?.txt"), "pa_ss_.txt");
        assert_eq!(safe_file_name("..."), "artifact");
        assert_eq!(safe_file_name(""), "artifact");
    }
}
