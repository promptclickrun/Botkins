//! The limits of an import: what is accepted, how much is read, how long it may take.

/// The `memory-import-v1` capability the link names when the calls are there.
pub const CAPABILITY: &str = "memory-import-v1";

/// The most text of a pasted summary (UTF-16 units).
pub const MAX_SUMMARY_CHARS: usize = 256 * 1024;
/// The most bytes of one upload chunk, before its base 64.
pub const MAX_UPLOAD_CHUNK_BYTES: usize = 4 * 1024 * 1024;
/// How many archives may be staged at once.
pub const MAX_CONCURRENT_UPLOADS: usize = 2;
/// How many review sessions are kept.
pub const MAX_ACTIVE_SESSIONS: usize = 4;
/// How long a staged upload, a review or an answer is kept after it was last touched.
pub const SESSION_TTL_MS: i64 = 30 * 60 * 1000;
/// The size of what one model request reads (UTF-16 units).
pub const CHUNK_CHAR_LIMIT: usize = 12_000;
/// How many model requests one import makes.
pub const MAX_EXTRACTION_CHUNKS: usize = 20;
/// How many memories one import proposes.
pub const MAX_CANDIDATES: usize = 200;
/// How long one model request may take.
pub const EXTRACT_TIMEOUT_MS: u64 = 120_000;
/// The days of mail and calendar a scan reads, at most.
pub const CONNECTORS_MAX_DAYS: i64 = 30;
/// The items a connector call asks for.
pub const CONNECTORS_MAX_ITEMS: usize = 25;
/// The connector calls one scan makes.
pub const CONNECTORS_MAX_CALLS: usize = 6;
/// The bytes one connector's answers add up to.
pub const CONNECTORS_MAX_SOURCE_BYTES: usize = 64 * 1024;
/// The bytes of all connectors' answers.
pub const CONNECTORS_MAX_TOTAL_BYTES: usize = 128 * 1024;

/// An archive, as bytes (100 MiB).
pub const MAX_ZIP_BYTES: u64 = 100 * 1024 * 1024;
/// The entries of an archive.
pub const MAX_ZIP_ENTRIES: u64 = 20_000;
/// What one allowlisted file may inflate to (40 MiB).
pub const MAX_ENTRY_DECOMPRESSED_BYTES: u64 = 40 * 1024 * 1024;
/// What all files together may inflate to (64 MiB).
pub const MAX_TOTAL_DECOMPRESSED_BYTES: u64 = 64 * 1024 * 1024;
/// A file smaller than this inflated is not checked for its ratio.
pub const BOMB_RATIO_MIN_BYTES: u64 = 4 * 1024 * 1024;
/// How many times larger than its archived size a file may inflate.
pub const MAX_INFLATE_RATIO: f64 = 200.0;
/// The text of all segments kept from an archive (UTF-16 units).
pub const MAX_NORMALIZED_CHARS: usize = 240_000;
/// The segments held while an archive is read.
pub const MAX_BUFFERED_SEGMENTS: usize = 4_000;
/// The longest name of an entry (UTF-16 units).
pub const MAX_ENTRY_PATH_LENGTH: usize = 512;
/// The deepest folders of an entry's name.
pub const MAX_ENTRY_DEPTH: usize = 32;
/// How long an archive may be read before it is given up.
pub const ZIP_TIMEOUT_MS: u64 = 90_000;

/// The limits an archive is read by. The defaults are the constants above; a test makes them smaller.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ZipLimits {
    pub max_zip_bytes: u64,
    pub max_entries: u64,
    pub max_entry_bytes: u64,
    pub max_total_bytes: u64,
    pub bomb_ratio_min_bytes: u64,
    pub max_inflate_ratio: f64,
    pub max_normalized_chars: usize,
    pub max_buffered_segments: usize,
}

impl Default for ZipLimits {
    fn default() -> Self {
        Self {
            max_zip_bytes: MAX_ZIP_BYTES,
            max_entries: MAX_ZIP_ENTRIES,
            max_entry_bytes: MAX_ENTRY_DECOMPRESSED_BYTES,
            max_total_bytes: MAX_TOTAL_DECOMPRESSED_BYTES,
            bomb_ratio_min_bytes: BOMB_RATIO_MIN_BYTES,
            max_inflate_ratio: MAX_INFLATE_RATIO,
            max_normalized_chars: MAX_NORMALIZED_CHARS,
            max_buffered_segments: MAX_BUFFERED_SEGMENTS,
        }
    }
}
