//! Reading an export archive without trusting it. Follows `memory-import-zip-worker.mjs`.
//!
//! Every entry of the directory is checked, also the ones that are skipped: names that climb out of
//! a folder, links, devices, encryption, DOS volume marks. Only a short list of files that the
//! assistants' exports are known to hold is ever inflated, one at a time, as a stream, with caps on
//! its size, on what all files add up to and on how far it grows against what was archived. Nothing
//! is written to disk. The work runs on a thread of its own that can be stopped between two pieces.

use std::{
    fs::{File, OpenOptions},
    path::{Path, PathBuf},
    sync::{
        Arc, LazyLock,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use bk_base::js;
use bk_memory::guard::IMPORT_PROVIDERS;
use regex::Regex;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

use crate::{
    export::{self, Collector, Pending, Segment, Signals},
    limits::{MAX_ENTRY_DEPTH, MAX_ENTRY_PATH_LENGTH, ZIP_TIMEOUT_MS, ZipLimits},
    posix,
    zip::{Archive, Entry, EntryStream},
};

/// The longest line of a `.jsonl` file that is read (UTF-16 units).
const MAX_LINE_CHARS: usize = 4 * 1024 * 1024;

static RESERVED_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i-u)^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)").expect("a fixed pattern"));
static DRIVE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z]:").expect("a fixed pattern"));
static GEMINI_TAKEOUT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^(?:[^/]+/)?(?:takeout/)?my activity/(?:gemini apps|bard)/myactivity\.(?:json|html)$").expect("a fixed pattern"));

/// The files of a ChatGPT or Claude export that may be read.
const JSON_FILES: [&str; 10] = [
    "conversations.json",
    "conversations.jsonl",
    "memories.json",
    "memories.jsonl",
    "projects.json",
    "shared_conversations.json",
    "user.json",
    "users.json",
    "model_comparisons.json",
    "message_feedback.json",
];

/// An entry that passed the checks of the directory.
#[derive(Clone, Debug, PartialEq)]
pub struct Checked {
    pub name: String,
    pub segments: Vec<String>,
    pub is_dir: bool,
    /// A folder, or what macOS adds: it is neither read nor an error.
    pub skip: bool,
}

/// The name of an entry as text: UTF-8, or Latin 1 when the archive doesn't say it is UTF-8.
fn decode_name(raw: &[u8], flags: u16) -> Result<String, String> {
    match std::str::from_utf8(raw) {
        // The decoder of the JavaScript host drops a byte order mark.
        Ok(text) => Ok(text.strip_prefix('\u{feff}').unwrap_or(text).to_owned()),
        Err(_) if flags & 0x800 != 0 => Err("ZIP archive contains an invalid UTF-8 filename.".into()),
        Err(_) => Ok(raw.iter().map(|byte| char::from(*byte)).collect()),
    }
}

/// Checks one entry of the directory against traversal, links, special files, encryption and DOS marks.
pub fn validate_entry(entry: &Entry) -> Result<Checked, String> {
    if entry.flags & 1 != 0 {
        return Err("Encrypted ZIP archives are not supported.".into());
    }
    let name = decode_name(&entry.name, entry.flags)?;
    if name.is_empty() || js::len(&name) > MAX_ENTRY_PATH_LENGTH {
        return Err("ZIP archive contains an empty or overly long entry path.".into());
    }
    if name.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}') {
        return Err("ZIP archive contains control characters in an entry path.".into());
    }
    if name.contains('\\') {
        return Err("ZIP archive contains backslashes in an entry path.".into());
    }
    if name.starts_with('/') || DRIVE.is_match(&name) {
        return Err("ZIP archive contains an absolute or drive-prefixed path.".into());
    }
    let trailing_slash = name.ends_with('/');
    let trimmed = if trailing_slash { &name[..name.len() - 1] } else { name.as_str() };
    let segments: Vec<String> = trimmed.split('/').map(str::to_owned).collect();
    if segments.len() > MAX_ENTRY_DEPTH {
        return Err("ZIP archive entry path exceeds maximum nesting depth.".into());
    }
    for segment in &segments {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err("ZIP archive contains path traversal.".into());
        }
        if RESERVED_NAME.is_match(segment) {
            return Err("ZIP archive contains a reserved filename.".into());
        }
    }
    let external = entry.external_attributes;
    let unix_mode = (external >> 16) & 0xffff;
    let file_type = unix_mode & 0o170_000;
    let dos = external & 0xff;
    let made_by = (u32::from(entry.version_made_by) >> 8) & 0xff;
    if file_type == 0o120_000 {
        return Err("ZIP archive contains symbolic links, which are not allowed.".into());
    }
    if file_type != 0 && file_type != 0o100_000 && file_type != 0o040_000 {
        return Err("ZIP archive contains special files (FIFO, device, or socket), which are not allowed.".into());
    }
    if dos & 0x08 != 0 {
        return Err("ZIP archive contains disallowed volume label entries.".into());
    }
    let dos_creator = matches!(made_by, 0 | 10 | 11 | 14);
    if external & 0x400 != 0 && (unix_mode == 0 || dos_creator) {
        return Err("ZIP archive contains symbolic links or reparse points, which are not allowed.".into());
    }
    let is_dir = trailing_slash || file_type == 0o040_000 || (dos & 0x10 != 0 && unix_mode == 0);
    let first = segments.first().map(String::as_str).unwrap_or_default();
    let leaf = segments.last().map(String::as_str).unwrap_or_default();
    let mac_meta = first == "__MACOSX" || leaf == ".DS_Store" || leaf.starts_with("._");
    Ok(Checked { name, segments, is_dir, skip: is_dir || mac_meta })
}

/// What kind of export file an entry is, when it is one that may be read: the names of the
/// assistants' own files, at the top or in one folder, and Takeout's Gemini activity.
pub fn classify_entry(name: &str, segments: &[String], requested: &str) -> Option<&'static str> {
    let lower = name.to_lowercase();
    let base = posix::basename(&lower);
    let shallow = segments.len() <= 2;
    let want_chatgpt = requested == "auto" || requested == "chatgpt";
    let want_claude = requested == "auto" || requested == "claude";
    let want_gemini = requested == "auto" || requested == "gemini";
    if shallow && base == "chat.html" && want_chatgpt {
        return Some("chatgpt-html");
    }
    if shallow && JSON_FILES.contains(&base) {
        if base == "projects.json" || base == "users.json" {
            return want_claude.then_some("claude-json");
        }
        if matches!(base, "user.json" | "shared_conversations.json" | "model_comparisons.json" | "message_feedback.json") {
            return want_chatgpt.then_some("chatgpt-json");
        }
        return (want_chatgpt || want_claude).then_some("shared-json");
    }
    if want_gemini {
        let html = posix::extname(base) == ".html";
        if GEMINI_TAKEOUT.is_match(&lower) || (shallow && (base == "myactivity.json" || base == "myactivity.html")) {
            return Some(if html { "gemini-html" } else { "gemini-json" });
        }
    }
    None
}

/// What reading an archive gave.
#[derive(Clone, Debug, PartialEq)]
pub struct Parsed {
    pub detected_provider: &'static str,
    pub ambiguous_provider: bool,
    pub provider: String,
    pub entries_scanned: u64,
    pub bytes_read: u64,
    pub segments: Vec<Segment>,
}

struct Reading<'a> {
    limits: &'a ZipLimits,
    stop: &'a AtomicBool,
    total: u64,
}

impl Reading<'_> {
    fn check_stopped(&self) -> Result<(), String> {
        if self.stop.load(Ordering::Relaxed) { Err("Import cancelled.".into()) } else { Ok(()) }
    }

    /// Counts the bytes of a piece and refuses what grew too large or too fast.
    fn count(&mut self, entry: &Entry, entry_bytes: &mut u64, piece: usize) -> Result<(), String> {
        *entry_bytes += piece as u64;
        self.total += piece as u64;
        if *entry_bytes > self.limits.max_entry_bytes {
            return Err("ZIP entry exceeds decompressed size limit (possible ZIP bomb).".into());
        }
        if self.total > self.limits.max_total_bytes {
            return Err("ZIP archive exceeds total decompressed size limit (possible ZIP bomb).".into());
        }
        if *entry_bytes > self.limits.bomb_ratio_min_bytes && *entry_bytes as f64 / entry.compressed_size.max(1) as f64 > self.limits.max_inflate_ratio {
            return Err("ZIP entry compression ratio exceeds safety limit (possible ZIP bomb).".into());
        }
        Ok(())
    }

    /// The whole of an entry, within the limits.
    fn read_entry(&mut self, archive: &mut Archive, entry: &Entry) -> Result<Vec<u8>, String> {
        if entry.uncompressed_size > self.limits.max_entry_bytes {
            return Err("ZIP entry exceeds decompressed size limit (possible ZIP bomb).".into());
        }
        let mut stream = archive.open_stream(entry)?;
        let mut bytes = Vec::new();
        let mut entry_bytes = 0;
        while let Some(piece) = self.next(&mut stream)? {
            self.count(entry, &mut entry_bytes, piece.len())?;
            bytes.extend_from_slice(&piece);
        }
        Ok(bytes)
    }

    fn next(&self, stream: &mut EntryStream<'_>) -> Result<Option<Vec<u8>>, String> {
        self.check_stopped()?;
        stream.next_piece()
    }

    /// A `.jsonl` entry, line by line, as it inflates.
    fn read_lines(&mut self, archive: &mut Archive, entry: &Entry, on_line: &mut dyn FnMut(&str, u64) -> Result<(), String>) -> Result<(), String> {
        let mut stream = archive.open_stream(entry)?;
        let mut decoder = Utf8Stream::default();
        let mut entry_bytes = 0;
        let mut checked_binary = false;
        let mut binary = false;
        let mut carry = String::new();
        let mut line_no = 0u64;
        while let Some(piece) = self.next(&mut stream)? {
            self.count(entry, &mut entry_bytes, piece.len())?;
            if !checked_binary {
                checked_binary = true;
                binary = is_probably_binary(&piece);
            }
            if binary {
                continue;
            }
            carry.push_str(&decoder.write(&piece));
            let mut start = 0;
            while let Some(at) = carry[start..].find('\n') {
                let line = &carry[start..start + at];
                line_no += 1;
                if line.len() <= MAX_LINE_CHARS || js::len(line) <= MAX_LINE_CHARS {
                    on_line(line, line_no)?;
                }
                start += at + 1;
            }
            carry.drain(..start);
            // One line that never ends is not kept in memory.
            if carry.len() > MAX_LINE_CHARS && js::len(&carry) > MAX_LINE_CHARS {
                carry.clear();
            }
        }
        if !binary {
            carry.push_str(&decoder.end());
            if !js::trim(&carry).is_empty() && (carry.len() <= MAX_LINE_CHARS || js::len(&carry) <= MAX_LINE_CHARS) {
                on_line(&carry, line_no + 1)?;
            }
        }
        Ok(())
    }
}

/// Whether the first bytes of a file hold a NUL: it is not text.
fn is_probably_binary(bytes: &[u8]) -> bool {
    bytes.iter().take(4096).any(|byte| *byte == 0)
}

/// Text from bytes that arrive in pieces, a character split between two of them kept for the next. What isn't UTF-8 is
/// replaced, as the decoder of the JavaScript host does.
#[derive(Default)]
struct Utf8Stream {
    pending: Vec<u8>,
}

impl Utf8Stream {
    fn write(&mut self, piece: &[u8]) -> String {
        let mut bytes = std::mem::take(&mut self.pending);
        bytes.extend_from_slice(piece);
        let mut out = String::with_capacity(bytes.len());
        let mut rest = bytes.as_slice();
        loop {
            match std::str::from_utf8(rest) {
                Ok(text) => {
                    out.push_str(text);
                    break;
                }
                Err(error) => {
                    let (valid, after) = rest.split_at(error.valid_up_to());
                    out.push_str(std::str::from_utf8(valid).unwrap_or_default());
                    match error.error_len() {
                        Some(bad) => {
                            out.push('\u{fffd}');
                            rest = &after[bad..];
                        }
                        None => {
                            self.pending = after.to_vec();
                            break;
                        }
                    }
                }
            }
        }
        out
    }

    fn end(&mut self) -> String {
        if std::mem::take(&mut self.pending).is_empty() { String::new() } else { "\u{fffd}".into() }
    }
}

#[cfg(unix)]
fn open_regular(path: &Path) -> Result<File, String> {
    use std::os::unix::fs::OpenOptionsExt;
    // A link is refused by the system itself when the file is opened, so it can't be swapped in between a check and the open;
    // a pipe is not waited for.
    match OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK).open(path) {
        Ok(file) => Ok(file),
        Err(error) => {
            let link = error.raw_os_error() == Some(libc::ELOOP) || std::fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_symlink());
            Err(if link { "ZIP archive must be a regular file." } else { "ZIP archive could not be opened." }.into())
        }
    }
}

#[cfg(not(unix))]
fn open_regular(path: &Path) -> Result<File, String> {
    if std::fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_symlink()) {
        return Err("ZIP archive must be a regular file.".into());
    }
    OpenOptions::new().read(true).open(path).map_err(|_| "ZIP archive could not be opened.".to_owned())
}

/// Reads an archive on this thread: the segments of text it holds that are the person's own, and which assistant it is from.
/// `stop` ends the reading between two pieces.
pub fn parse_zip_archive(path: &Path, provider: &str, limits: &ZipLimits, stop: &AtomicBool) -> Result<Parsed, String> {
    let file = open_regular(path)?;
    let meta = file.metadata().map_err(|_| "ZIP archive could not be opened.".to_owned())?;
    if !meta.is_file() {
        return Err("ZIP archive must be a regular file.".into());
    }
    if meta.len() == 0 {
        return Err("ZIP archive is empty.".into());
    }
    if meta.len() > limits.max_zip_bytes {
        return Err(format!("ZIP archive exceeds the {} MiB limit.", js::round(limits.max_zip_bytes as f64 / (1024.0 * 1024.0))));
    }
    let mut archive = Archive::open(file, meta.len())
        .map_err(|message| format!("Could not read ZIP archive: {}", if message.is_empty() { "malformed archive" } else { &message }))?;
    let too_many = || format!("ZIP archive has too many entries (maximum {}).", js::grouped(limits.max_entries as f64));
    if archive.entry_count() > limits.max_entries {
        return Err(too_many());
    }
    let mut signals = Signals::default();
    let mut collector = Collector::new(limits.max_buffered_segments, limits.max_normalized_chars);
    let mut reading = Reading { limits, stop, total: 0 };
    let mut scanned = 0u64;
    let mut has_conversations = false;
    let mut deferred: Option<(Entry, String)> = None;
    loop {
        reading.check_stopped()?;
        let Some(entry) = archive.next_entry().map_err(|message| format!("Malformed ZIP archive: {message}"))? else { break };
        scanned += 1;
        if scanned > limits.max_entries {
            return Err(too_many());
        }
        let checked = validate_entry(&entry)?;
        if checked.skip {
            continue;
        }
        let Some(kind) = classify_entry(&checked.name, &checked.segments, provider) else { continue };
        let lower = checked.name.to_lowercase();
        let base = posix::basename(&lower).to_owned();
        if kind == "chatgpt-html" {
            signals.chatgpt += 2;
            if !has_conversations && deferred.is_none() {
                deferred = Some((entry, checked.name));
            }
            continue;
        }
        let extension = posix::extname(&lower);
        let mut push = |segment: Pending| collector.push(segment);
        if extension == ".jsonl" {
            if base == "conversations.jsonl" {
                has_conversations = true;
            }
            reading.read_lines(&mut archive, &entry, &mut |line, line_no| {
                export::jsonl_line(&checked.name, kind, &base, line, line_no, &mut signals, &mut push)
            })?;
            continue;
        }
        let bytes = reading.read_entry(&mut archive, &entry)?;
        if bytes.is_empty() || is_probably_binary(&bytes) {
            continue;
        }
        let text = String::from_utf8_lossy(&bytes);
        if extension == ".json" {
            if base == "conversations.json" {
                has_conversations = true;
            }
            export::json_file(&checked.name, kind, &text, &mut signals, &mut push)?;
        } else if kind == "gemini-html" && export::gemini_html(&text, &checked.name, &mut push) {
            signals.gemini += 3;
        }
    }
    // A page of the chat is read only when the archive has no `conversations.json`.
    if let Some((entry, name)) = deferred.filter(|_| !has_conversations) {
        let bytes = reading.read_entry(&mut archive, &entry)?;
        if !bytes.is_empty() && !is_probably_binary(&bytes) {
            export::chat_html_fallback(&String::from_utf8_lossy(&bytes), &name, &mut |segment| collector.push(segment));
        }
    }
    let found = export::resolve_detected_provider(&signals, provider);
    Ok(Parsed {
        detected_provider: found.detected,
        ambiguous_provider: found.ambiguous,
        provider: found.provider,
        entries_scanned: scanned,
        bytes_read: reading.total,
        segments: collector.finish(),
    })
}

/// Reads an archive on a thread of its own. `cancel` or the time running out ends the wait at once and stops the thread at its next piece.
/// `before` is called on that thread before it reads.
pub async fn parse_export_zip(
    path: PathBuf,
    provider: String,
    limits: ZipLimits,
    cancel: CancellationToken,
    timeout: Option<Duration>,
    before: Option<Arc<dyn Fn() + Send + Sync>>,
) -> Result<Parsed, String> {
    if cancel.is_cancelled() {
        return Err("Import cancelled.".into());
    }
    let stop = Arc::new(AtomicBool::new(false));
    let (send, receive) = oneshot::channel();
    let work = {
        let stop = stop.clone();
        move || {
            if let Some(before) = before {
                before();
            }
            let _ = send.send(parse_zip_archive(&path, &provider, &limits, &stop));
        }
    };
    if std::thread::Builder::new().name("memory-import-zip".into()).spawn(work).is_err() {
        return Err("Failed to parse ZIP archive.".into());
    }
    let timeout = timeout.unwrap_or(Duration::from_millis(ZIP_TIMEOUT_MS));
    let stopping = |words: &str| {
        stop.store(true, Ordering::Relaxed);
        Err(words.to_owned())
    };
    tokio::select! {
        result = receive => result.unwrap_or_else(|_| Err("ZIP worker exited without a result.".into())),
        () = cancel.cancelled() => stopping("Import cancelled."),
        () = tokio::time::sleep(timeout) => stopping("ZIP parsing timed out."),
    }
}

/// Whether a provider is one the extraction knows.
pub fn is_import_provider(provider: &str) -> bool {
    IMPORT_PROVIDERS.contains(&provider)
}
