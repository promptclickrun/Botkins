//! Byte-range media served only to the app's own window. The address is an opaque short-lived handle, so
//! a path in a bot's HTML confers no file access. Follows `desktop/desktop/artifact-media.mjs`.

use std::collections::VecDeque;
use std::sync::Arc;

use base64::Engine as _;
use bk_base::{Error, Json, Result, Value, refuse, uuid};
use bk_core::BoxFuture;
use parking_lot::Mutex;

use crate::artifact_files::{byte_range, media_mime};

/// The most handles kept; the oldest unused one goes first.
const MAX_MEDIA_ENTRIES: usize = 64;
/// The most bytes read for one piece of a body.
const PIECE: u64 = 512 * 1024;

/// Reads one part of the file: `(offset, length)` gives what `artifacts.read` gives.
pub type Reader = Arc<dyn Fn(u64, u64) -> BoxFuture<Result<Value>> + Send + Sync>;

#[derive(Clone)]
struct Entry {
    url: String,
    mime: String,
    size: u64,
    read: Reader,
    version: Value,
}

/// A request for a media address.
#[derive(Clone, Debug, Default)]
pub struct MediaRequest {
    /// The address.
    pub url: String,
    /// "GET" or "HEAD".
    pub method: String,
    /// The `Range` header, if there is one.
    pub range: Option<String>,
}

/// The answer to a request: status and headers, and what to read for the body.
pub struct MediaReply {
    /// The HTTP status.
    pub status: u16,
    /// The headers, by lower-case name and in order of name.
    pub headers: Vec<(String, String)>,
    /// What gives the body. None for an answer without one.
    pub body: Option<MediaBody>,
}

/// A body read part by part.
pub struct MediaBody {
    entry: Entry,
    entries: Arc<Mutex<VecDeque<Entry>>>,
    offset: u64,
    end: u64,
}

impl MediaBody {
    /// The next bytes, or none at the end. Refuses when the preview was closed or the file changed.
    pub async fn next(&mut self) -> Result<Option<Vec<u8>>> {
        if self.offset > self.end {
            return Ok(None);
        }
        if !self.entries.lock().iter().any(|held| held.url == self.entry.url) {
            refuse!("This preview was closed.");
        }
        let length = PIECE.min(self.end - self.offset + 1);
        let reply = (self.entry.read)(self.offset, length).await?;
        let bytes = base64::engine::general_purpose::STANDARD.decode(reply.text("data").unwrap_or("")).unwrap_or_default();
        let artifact = reply.at("artifact");
        let same = reply.whole("offset") == Some(self.offset as i64)
            && !bytes.is_empty()
            && bytes.len() as u64 <= length
            && artifact.whole("size") == Some(self.entry.size as i64)
            && artifact.at("version") == &self.entry.version;
        if !same {
            return Err(Error::new("The file changed. Open the preview again."));
        }
        self.offset += bytes.len() as u64;
        Ok(Some(bytes))
    }
}

/// The handles of the media the window may play.
pub struct ArtifactMedia {
    scheme: String,
    entries: Arc<Mutex<VecDeque<Entry>>>,
}

impl ArtifactMedia {
    /// Handles under this scheme.
    pub fn new(scheme: &str) -> Self {
        Self { scheme: scheme.to_owned(), entries: Arc::default() }
    }

    /// A handle for a file of this type and size, read through `read`.
    pub fn add(&self, mime: &str, size: i64, read: Reader, version: Value) -> Result<String> {
        let Some(mime) = media_mime(mime) else { refuse!("This file cannot be played.") };
        if !(0..=9_007_199_254_740_991).contains(&size) {
            refuse!("This file cannot be played.");
        }
        let mut entries = self.entries.lock();
        while entries.len() >= MAX_MEDIA_ENTRIES {
            entries.pop_front();
        }
        let url = format!("{}://media-{}/", self.scheme, uuid());
        entries.push_back(Entry { url: url.clone(), mime, size: size as u64, read, version });
        Ok(url)
    }

    /// Takes a handle away.
    pub fn close(&self, url: &str) {
        self.entries.lock().retain(|entry| entry.url != url);
    }

    /// The answer to a request. A handle in use moves to the end, so a player on screen is not evicted
    /// while older ones are scrolled past.
    pub fn response(&self, request: &MediaRequest) -> MediaReply {
        let nothing = |status: u16, headers: Vec<(String, String)>| MediaReply { status, headers, body: None };
        let found = {
            let mut entries = self.entries.lock();
            let Some(at) = entries.iter().position(|entry| entry.url == request.url).filter(|_| ["HEAD", "GET"].contains(&request.method.as_str())) else {
                return nothing(404, Vec::new());
            };
            let entry = entries.remove(at);
            if let Some(entry) = &entry {
                entries.push_back(entry.clone());
            }
            entry
        };
        let Some(entry) = found else { return nothing(404, Vec::new()) };
        let Some(range) = byte_range(request.range.as_deref(), entry.size) else {
            return nothing(416, vec![("content-range".into(), format!("bytes */{}", entry.size))]);
        };
        let mut headers = vec![
            ("accept-ranges".to_owned(), "bytes".to_owned()),
            ("cache-control".to_owned(), "no-store".to_owned()),
            ("content-length".to_owned(), (range.end.wrapping_sub(range.start).wrapping_add(1)).to_string()),
            ("content-type".to_owned(), entry.mime.clone()),
            ("x-content-type-options".to_owned(), "nosniff".to_owned()),
        ];
        if range.partial {
            headers.push(("content-range".to_owned(), format!("bytes {}-{}/{}", range.start, range.end, entry.size)));
            headers.sort();
        }
        let body = (request.method != "HEAD").then(|| MediaBody { entry, entries: self.entries.clone(), offset: range.start, end: range.end });
        MediaReply { status: if range.partial { 206 } else { 200 }, headers, body }
    }
}
