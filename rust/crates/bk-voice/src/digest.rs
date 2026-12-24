//! The voice digest file of a bot: how it is read, written and removed without trusting the folder,
//! which lines of a source are left out, and how the file is laid out and read back.
//!
//! Follows the first half of `voice-context.mjs` (the file helpers, "Text hygiene & sensitive content
//! filtering" and "Frontmatter formatting, parsing, and strict UTF-8 truncation").

use std::{
    fs,
    io::{Read as _, Write as _},
    path::{Path, PathBuf},
    sync::LazyLock,
};

use bk_base::{Error, Result, Value, js, json::json, time, uuid};
use bk_learning::text::scrub;
use bk_memory::guard::is_precise_location_text;
use fancy_regex::Regex;
use sha2::{Digest as _, Sha256};

use crate::jsre::{re, replace_all, replace_with, test};

/// Bumped when the frontmatter contract or compiler layout changes incompatibly.
pub const VOICE_CONTEXT_FORMAT_VERSION: u64 = 1;
/// The most bytes of the whole file (frontmatter and body).
pub const MAX_DIGEST_BYTES: usize = 6 * 1024;
/// The most bytes a source file or the file being replaced may have.
pub const SOURCE_MAX_BYTES: u64 = 64 * 1024;

/// What a bot's voice digest says: the text and where it came from.
#[derive(Clone, Debug, PartialEq)]
pub struct Digest {
    pub format_version: u64,
    pub generated_at: String,
    /// The hash of each source it was made from, in the order they were read.
    pub source_hashes: Hashes,
    pub body: String,
    /// The size of the file.
    pub bytes: usize,
}

/// A hash for each source, by the source's key, in the order they were found.
pub type Hashes = Vec<(String, String)>;

/// Whether two sets of hashes have the same keys and the same hash for each (order is not compared).
pub fn hashes_equal(a: &Hashes, b: &Hashes) -> bool {
    fn sorted(hashes: &Hashes) -> Vec<&(String, String)> {
        let mut keys: Vec<&(String, String)> = hashes.iter().collect();
        keys.sort_by(|x, y| x.0.encode_utf16().cmp(y.0.encode_utf16()));
        keys
    }
    let (a, b) = (sorted(a), sorted(b));
    a.len() == b.len() && a.iter().zip(&b).all(|(x, y)| x == y)
}

/// The SHA-256 of bytes, in lower-case hex.
pub fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Whether the text can be a bot's id here (`/^[\w-]{1,80}$/`).
pub fn is_bot_id(id: &str) -> bool {
    (1..=80).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

/// The id of a bot, or the sentence for one that can't be.
pub fn assert_bot_id(id: &str) -> Result<()> {
    if is_bot_id(id) { Ok(()) } else { Err(Error::new("Unknown bot")) }
}

// ── Files ──

fn links(meta: &bk_base::os::Meta) -> u64 {
    bk_base::os::MetadataExt::nlink(meta)
}

fn make_private_dir(path: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt as _, PermissionsExt as _};
        fs::DirBuilder::new().mode(0o700).create(path)?;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o700));
        Ok(())
    }
    #[cfg(not(unix))]
    {
        Ok(fs::create_dir(path)?)
    }
}

/// The folder at the end of `segments` below `root`, when every one is a real folder (never a link)
/// that stays inside `root`. With `create`, missing folders are made private.
pub fn safe_chain(root: &Path, segments: &[&str], create: bool) -> Result<Option<PathBuf>> {
    let Ok(mut current) = bk_base::os::realpath(root) else { return Ok(None) };
    for segment in segments {
        let next = current.join(segment);
        let mut meta = match fs::symlink_metadata(&next) {
            Ok(meta) => Some(meta),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(_) => return Ok(None),
        };
        if meta.is_none() {
            if !create {
                return Ok(None);
            }
            make_private_dir(&next)?;
            meta = Some(fs::symlink_metadata(&next)?);
        }
        let Some(meta) = meta else { return Ok(None) };
        if !meta.is_dir() || meta.file_type().is_symlink() {
            return Ok(None);
        }
        match bk_base::os::realpath(&next) {
            Ok(real) if real == next => current = real,
            _ => return Ok(None),
        }
    }
    Ok(Some(current))
}

/// A regular file below `root`, read without following a link, when it has one name and fits.
/// Nothing when the folder or the file is not there; an error for a file that must not be read.
pub fn read_bounded(root: &Path, segments: &[&str], name: &str, max: u64) -> Result<Option<Vec<u8>>> {
    let Some(dir) = safe_chain(root, segments, false)? else { return Ok(None) };
    let target = dir.join(name);
    let meta = match bk_base::os::lstat(&target) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    if !meta.is_file() || meta.file_type().is_symlink() {
        return Err(Error::new(format!("Refused unsafe file: {name}")));
    }
    if links(&meta) != 1 {
        return Err(Error::new(format!("Refused hardlinked file: {name}")));
    }
    if meta.len() > max {
        return Err(Error::new(format!("File exceeds size cap: {name}")));
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
    }
    let mut file = options.open(&target)?;
    let opened = bk_base::os::fstat(&file)?;
    if !opened.is_file() {
        return Err(Error::new(format!("Refused non-regular file: {name}")));
    }
    if links(&opened) != 1 {
        return Err(Error::new(format!("Refused hardlinked file: {name}")));
    }
    if opened.len() > max {
        return Err(Error::new(format!("File exceeds size cap: {name}")));
    }
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    Ok(Some(bytes))
}

/// The bytes of `memory/<bot>/derived/voice-context.md`, or nothing when it isn't there.
pub fn read_digest_bytes(dir: &Path, bot_id: &str) -> Result<Option<Vec<u8>>> {
    read_bounded(dir, &["memory", bot_id, "derived"], "voice-context.md", SOURCE_MAX_BYTES)
}

/// Where a bot's digest is kept.
pub fn digest_path(dir: &Path, bot_id: &str) -> Result<PathBuf> {
    assert_bot_id(bot_id)?;
    Ok(dir.join("memory").join(bot_id).join("derived").join("voice-context.md"))
}

/// Takes a bot's digest away, when it is a plain file with one name. Whether it did.
pub fn remove_digest(dir: &Path, bot_id: &str) -> bool {
    if !is_bot_id(bot_id) {
        return false;
    }
    let Ok(Some(chain)) = safe_chain(dir, &["memory", bot_id, "derived"], false) else { return false };
    let target = chain.join("voice-context.md");
    let Ok(meta) = bk_base::os::lstat(&target) else { return false };
    if !meta.is_file() || meta.file_type().is_symlink() || links(&meta) != 1 {
        return false;
    }
    fs::remove_file(&target).is_ok()
}

/// Writes a bot's digest through a private temporary file, so nobody reads half of it.
pub fn write_digest(dir: &Path, bot_id: &str, full: &str) -> Result<()> {
    assert_bot_id(bot_id)?;
    if full.is_empty() {
        return Err(Error::new("Voice digest is empty."));
    }
    if full.len() > MAX_DIGEST_BYTES {
        return Err(Error::new(format!("Voice digest exceeds the {MAX_DIGEST_BYTES}-byte size cap.")));
    }
    let Some(chain) = safe_chain(dir, &["memory", bot_id, "derived"], true)? else { return Err(Error::new("Refused unsafe directory for voice digest.")) };
    let target = chain.join("voice-context.md");
    match bk_base::os::lstat(&target) {
        Ok(meta) if !meta.is_file() || meta.file_type().is_symlink() || links(&meta) != 1 => {
            return Err(Error::new("Refused unsafe existing voice digest file."));
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    let temporary = chain.join(format!(".voice-context.{}.tmp", uuid()));
    let written = (|| -> Result<()> {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            options.mode(0o600);
        }
        let mut file = options.open(&temporary)?;
        file.write_all(full.as_bytes())?;
        drop(file);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let _ = fs::set_permissions(&temporary, fs::Permissions::from_mode(0o600));
        }
        Ok(fs::rename(&temporary, &target)?)
    })();
    let _ = fs::remove_file(&temporary);
    written
}

// ── Text hygiene and sensitive content ──

fn pattern(source: &str, flags: &str) -> Regex {
    re(source, flags)
}

// `\p{Cs}` (a lone surrogate) is left out of the class: a Rust text can't hold one.
static HIDDEN: LazyLock<Regex> = LazyLock::new(|| pattern(r"[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]", ""));
static LINE_ENDS: LazyLock<Regex> = LazyLock::new(|| pattern(r"\r\n?", ""));
static THREE_LINES: LazyLock<Regex> = LazyLock::new(|| pattern(r"\n{3,}", ""));

/// Text with its line ends as `\n`, tabs as two spaces and invisible and control characters gone.
pub fn strip_hidden_chars(text: &str) -> String {
    let lines = replace_all(&LINE_ENDS, text, "\n").replace('\t', "  ");
    replace_with(&HIDDEN, &lines, |found| if found.get(0).is_some_and(|whole| whole.as_str() == "\n") { "\n".to_owned() } else { String::new() })
}

/// The frontmatter of a document, when it has one, and the rest.
pub fn split_frontmatter(raw: &str) -> (Option<String>, String) {
    let normalized = replace_all(&LINE_ENDS, raw, "\n");
    if !normalized.starts_with("---\n") {
        return (None, normalized);
    }
    if let Some(at) = normalized[4..].find("\n---\n") {
        let close = at + 4;
        return (Some(normalized[4..close].to_owned()), normalized[close + 5..].to_owned());
    }
    if normalized.ends_with("\n---") {
        let end = normalized.len() - 4;
        return (Some(normalized.get(4..end).unwrap_or("").to_owned()), String::new());
    }
    (None, normalized)
}

static FRONT_SENSITIVE: LazyLock<[Regex; 3]> = LazyLock::new(|| {
    [
        pattern(r"^\s*sensitive\s*:\s*(?:true|yes|1)\s*$", "im"),
        pattern(r##"^\s*(?:sensitivity|classification|privacy|kind|category)\s*:\s*["']?sensitive["']?\s*$"##, "im"),
        pattern(r"^\s*tags\s*:\s*\[[^\]]*\bsensitive\b[^\]]*\]", "im"),
    ]
});

/// Whether the frontmatter marks the whole file as sensitive.
pub fn is_frontmatter_sensitive(frontmatter: Option<&str>) -> bool {
    frontmatter.is_some_and(|text| !text.is_empty() && FRONT_SENSITIVE.iter().any(|regex| test(regex, text)))
}

static SENSITIVE_MARKER: LazyLock<Regex> = LazyLock::new(|| {
    pattern(
        r##"(?:\[sensitive\]|\(sensitive\)|#sensitive\b|<!--\s*sensitive\b|<sensitive\b|\bsensitive\s*:\s*(?:true|yes)\b|\bsensitivity\s*:\s*["']?sensitive["']?\b)"##,
        "i",
    )
});

static SENSITIVE_HEADING: LazyLock<Regex> = LazyLock::new(|| {
    pattern(
        r"\b(sensitive|credentials?|passwords?|secrets?|api\s*keys?|medical|health|diagnos(?:is|es)|medications?|allergies|personal\s+finances?|financial\s+accounts?|bank(?:ing)?\s+details?|legal\s+matters?|litigation|immigration|religion|political\s+views?|sexual\s+orientation|home\s+address)\b",
        "i",
    )
});

/// Secrets that must never be in a voice digest.
static HARD_SECRETS: LazyLock<Vec<(&'static str, Regex)>> = LazyLock::new(|| {
    [
        (r"\bsk[-_][A-Za-z0-9_.-]{12,}", ""),
        (r"\b(?:pk|rk)[-_](?:live|test)[-_][A-Za-z0-9_.-]{12,}", ""),
        (r"\b(?:gh[pousr]|github_pat|npm|hf|shpat|whsec)_[A-Za-z0-9_.-]{12,}", ""),
        (r"\b(?:glpat|xox[abprs])-[A-Za-z0-9_.-]{12,}", ""),
        (r"\bya29\.[A-Za-z0-9_.-]{12,}", ""),
        (r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b", ""),
        (r"\bAIza[0-9A-Za-z_-]{35}\b", ""),
        (r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}", ""),
        (r"-----BEGIN [A-Z ]*PRIVATE KEY-----", ""),
        (r"\bhttps?:\/\/[^\s/:@]+:[^\s/@]+@", "i"),
        (
            r"\b(?:password|passwd|pwd|api[_-]?key|access[_-]?key|client[_-]?secret|auth[_-]?token|bearer[_-]?token|refresh[_-]?token|recovery\s+code|backup\s+code|door\s+code|alarm\s+code|gate\s+code|garage\s+code|pin\s+code|passcode|seed\s+phrase|totp\s+secret)\s*[:=]\s*\S+",
            "i",
        ),
        (r"\b(?:pin|passcode|door\s+code|alarm\s+code|gate\s+code|garage\s+code)\s+(?:is\s+)?#?\d{4,8}\b", "i"),
        (r"\b\d{3}-\d{2}-\d{4}\b", ""),
        (r"\b(?:4\d{3}|5[1-5]\d{2}|3[47]\d{2}|6(?:011|5\d{2}))[- ]?\d{4}[- ]?\d{4}[- ]?\d{3,4}\b", ""),
        (
            r"\b(?:ssn|social\s+security(?:\s+number)?|passport\s+(?:number|no\.?|#)|driver'?s?\s+license(?:\s+number|\s+#)?|routing\s+number|iban|swift\s+code|cvv|cvc|tax\s+id|ein)\b",
            "i",
        ),
    ]
    .into_iter()
    .map(|(source, flags)| ("credentials", pattern(source, flags)))
    .collect()
});

/// The sensitive categories of the spec, checked line by line before and after compiling.
static CATEGORIES: LazyLock<Vec<(&'static str, Regex)>> = LazyLock::new(|| {
    [
        (
            "health",
            r"\b(?:diagnos(?:ed|is|es)|medication|prescription|prescribed|dosage|\d+\s?mg\b|blood\s+pressure|cholesterol|a1c|allerg(?:y|ic|ies)|celiac|gluten[- ]free|asthma|diabetes|diabetic|insulin|migraine|epilepsy|seizure|hypertension|depression|anxiety\s+disorder|bipolar|adhd|autism|autistic|ptsd|cancer|tumor|chemo(?:therapy)?|biopsy|surgery|hospitaliz(?:ed|ation)|therapist|psychiatrist|psychologist|medical\s+(?:history|record|condition|visit)|health\s+condition|doctor'?s?\s+appointment|oncologist|cardiologist|dermatologist|pediatrician|lab\s+results?|mri\s+scan|ct\s+scan|x-ray|patient\s+id|health\s+insurance)\b",
        ),
        (
            "finance",
            r"\b(?:salary|annual\s+income|household\s+income|net\s+worth|paycheck|compensation\s+package|bank\s+account|checking\s+account|savings\s+account|brokerage\s+account|investment\s+account|retirement\s+account|account\s+number|account\s+balance|routing\s+number|wire\s+transfer|401\s*\(?k\)?|roth\s+ira|traditional\s+ira|credit\s+score|fico\s+score|credit\s+limit|credit\s+card\s+(?:number|balance|debt)|mortgage\s+(?:rate|balance|payment)|student\s+loan|loan\s+balance|personal\s+debt|tax\s+return|irs\s+audit|w-?2\s+income)\b",
        ),
        (
            "finance",
            r"(?:\$|€|£)\s*\d[\d,]*(?:\.\d{1,2})?\s*(?:k|m|million|thousand)?\s*(?:\/(?:yr|year|mo|month|hr|hour)|a\s+(?:year|month)|per\s+(?:year|month)|salary|income|bonus|balance|debt|mortgage|rent|owe|owed|net\s+worth|savings|in\s+(?:checking|savings|brokerage|debt|the\s+bank))\b",
        ),
        ("finance", r"\b(?:salary|income|bonus|balance|debt|mortgage|rent|net\s+worth|savings|owed?)\s*(?:is|of|:|=)\s*(?:\$|€|£)\s*\d[\d,]*"),
        (
            "identity_protected",
            r"\b(?:sexual\s+orientation|gay|lesbian|bisexual|queer|transgender|non-?binary|heterosexual|lgbtq\+?|religion|religious|christian(?:ity)?|catholic|protestant|evangelical|muslim|islam(?:ic)?|jewish|judaism|hindu(?:ism)?|buddhis[mt]|sikh(?:ism)?|atheist|agnostic|attends?\s+(?:church|mosque|synagogue|temple)|political\s+(?:party|views?|affiliation|beliefs?)|democrat(?:ic)?\s+party|republican\s+party|libertarian|votes?\s+(?:straight\s+)?(?:democrat|republican|conservative|liberal|green|libertarian|for\b)|voted\s+for|campaign\s+donation|ethnicity|ethnic\s+background|racial\s+background|immigration\s+status|visa\s+status|green\s+card|h-?1b|daca|asylum\s+seeker|undocumented|naturalization)\b",
        ),
        (
            "legal",
            r"\b(?:lawsuit|litigation|sued|suing|plaintiff|defendant|subpoena|deposition|divorce\s+(?:attorney|proceedings?|settlement|decree)|child\s+custody|custody\s+(?:battle|dispute|agreement)|restraining\s+order|court\s+(?:date|hearing|order|case)|criminal\s+(?:record|charge|case)|arrest(?:ed)?|conviction|indictment|probation|parole|bankruptcy|legal\s+(?:dispute|matter|counsel|claim|settlement)|settlement\s+agreement|retainer\s+with\s+(?:lawyer|attorney)|my\s+(?:lawyer|attorney))\b",
        ),
        (
            "location_precise",
            r"\b\d{1,6}\s+(?:[NSEW]\.?\s+)?[A-Za-z0-9.'-]+(?:\s+[A-Za-z0-9.'-]+){0,2}\s+(?:St\.?|Street|Ave\.?|Avenue|Rd\.?|Road|Blvd\.?|Boulevard|Dr\.?|Drive|Ln\.?|Lane|Ct\.?|Court|Pl\.?|Place|Way|Cir\.?|Circle|Pkwy\.?|Parkway|Ter\.?|Terrace|Trl\.?|Trail)\b(?:\s*(?:,|\b(?:Apt|Unit|Suite|Ste|#)\b)|\s*$)",
        ),
        ("location_precise", r"\b(?:home\s+address|street\s+address|residential\s+address|lives\s+at\s+\d+)\b"),
        ("location_precise", r"(?:^|[\s(,])(?:lat(?:itude)?\s*[:=]\s*)?-?\d{1,2}\.\d{3,}\s*,\s*(?:lon(?:gitude)?\s*[:=]\s*)?-?\d{1,3}\.\d{3,}\b"),
    ]
    .into_iter()
    .map(|(category, source)| (category, pattern(source, "i")))
    .collect()
});

static CHILD_REF: LazyLock<Regex> = LazyLock::new(|| {
    pattern(r"\b(?:child|children|kid|kids|son|daughter|toddler|infant|baby|stepchild|stepson|stepdaughter|grandchild|grandson|granddaughter|minor)\b", "i")
});
static CHILD_DETAIL: LazyLock<Regex> = LazyLock::new(|| {
    pattern(
        r"\b(?:school|elementary|middle\s+school|high\s+school|preschool|daycare|kindergarten|grade\b|\d+(?:st|nd|rd|th)\s+grade|teacher|classroom|bus\s+(?:stop|route|#)|pickup|drop-?off|carpool|soccer\s+practice|piano\s+lesson|birthday|born\s+(?:in|on)|age\s+\d+|\d+\s*(?:years?|yrs?|months?)\s+old|turned\s+\d+|pediatrician|allerg(?:y|ic)|iep|504\s+plan)\b",
        "i",
    )
});

/// The category of what a line holds that a voice digest must not carry, or nothing when it is clean.
pub fn find_sensitive_match(line: &str) -> Option<&'static str> {
    if js::trim(line).is_empty() {
        return None;
    }
    if test(&SENSITIVE_MARKER, line) {
        return Some("sensitive_marker");
    }
    if let Some((category, _)) = HARD_SECRETS.iter().find(|(_, regex)| test(regex, line)) {
        return Some(category);
    }
    if let Some((category, _)) = CATEGORIES.iter().find(|(_, regex)| test(regex, line)) {
        return Some(category);
    }
    if is_precise_location_text(line) {
        return Some("location_precise");
    }
    if test(&CHILD_REF, line) && test(&CHILD_DETAIL, line) {
        return Some("children_details");
    }
    None
}

static HEADING: LazyLock<Regex> = LazyLock::new(|| pattern(r"^(#{1,6})\s+(.+)$", ""));

/// A source document without its sensitive file, sections, lines and secrets, as the compiler may read it.
pub fn filter_sensitive_source(raw: &str) -> String {
    if js::trim(raw).is_empty() {
        return String::new();
    }
    let cleaned = strip_hidden_chars(raw);
    let (frontmatter, body) = split_frontmatter(&cleaned);
    if is_frontmatter_sensitive(frontmatter.as_deref()) {
        return String::new();
    }
    let mut kept: Vec<String> = Vec::new();
    let mut skip_level = 0;
    for line in body.split('\n') {
        if let Ok(Some(found)) = HEADING.captures(line) {
            let level = found.get(1).map_or(0, |hashes| hashes.as_str().len());
            let title = found.get(2).map_or("", |title| title.as_str());
            if skip_level > 0 && level <= skip_level {
                skip_level = 0;
            }
            if skip_level == 0 && (test(&SENSITIVE_MARKER, line) || test(&SENSITIVE_HEADING, title)) {
                skip_level = level;
                continue;
            }
        }
        if skip_level > 0 {
            continue;
        }
        if find_sensitive_match(line).is_some() {
            continue;
        }
        kept.push(scrub(line));
    }
    js::trim(&replace_all(&THREE_LINES, &kept.join("\n"), "\n\n")).to_owned()
}

static FENCED: LazyLock<Regex> = LazyLock::new(|| pattern(r"^```(?:markdown|md|text)?\s*\n([\s\S]*?)\n```$", "i"));
static FRONT_START: LazyLock<Regex> = LazyLock::new(|| pattern(r"^---\s*(?:\n|$)", ""));

/// What the model wrote as a digest body, cleaned and checked. Fails closed.
pub fn sanitize_and_validate_digest_body(raw: &str) -> Result<String> {
    let stripped = strip_hidden_chars(raw);
    let mut text = js::trim(&stripped).to_owned();
    // One outer fence is taken off, if the model wrote one.
    let inner = FENCED.captures(&text).ok().flatten().and_then(|found| found.get(1)).map(|inner| js::trim(inner.as_str()).to_owned());
    if let Some(inner) = inner {
        text = inner;
    }
    if text.is_empty() {
        return Err(Error::new("Voice digest compiler returned an empty digest."));
    }
    if test(&FRONT_START, &text) {
        return Err(Error::new("Voice digest output must not include frontmatter."));
    }
    for line in text.split('\n') {
        if let Some(found) = find_sensitive_match(line) {
            return Err(Error::new(format!("Voice digest output rejected: contained sensitive content ({found}).")));
        }
    }
    let scrubbed = js::trim(&replace_all(&THREE_LINES, &scrub(&text), "\n\n")).to_owned();
    if scrubbed.is_empty() {
        return Err(Error::new("Voice digest output was empty after sanitization."));
    }
    for line in scrubbed.split('\n') {
        if let Some(found) = find_sensitive_match(line) {
            return Err(Error::new(format!("Voice digest output rejected after scrubbing ({found}).")));
        }
    }
    Ok(scrubbed)
}

// ── Layout ──

/// The text cut to `max_bytes` of UTF-8, by whole lines when it can be, else by whole characters.
pub fn truncate_utf8_body(body: &str, max_bytes: usize) -> String {
    if max_bytes == 0 {
        return String::new();
    }
    if body.len() <= max_bytes {
        return body.to_owned();
    }
    let mut kept: Vec<&str> = Vec::new();
    let mut used = 0;
    for line in body.split('\n') {
        let add = usize::from(!kept.is_empty()) + line.len();
        if used + add > max_bytes {
            break;
        }
        kept.push(line);
        used += add;
    }
    let by_lines = js::trim_end(&kept.join("\n")).to_owned();
    if !by_lines.is_empty() {
        return by_lines;
    }
    let mut out = String::new();
    for ch in body.chars() {
        if out.len() + ch.len_utf8() > max_bytes {
            break;
        }
        out.push(ch);
    }
    js::trim_end(&out).to_owned()
}

static PLAIN_KEY: LazyLock<Regex> = LazyLock::new(|| pattern(r"^[A-Za-z0-9._/-]+$", ""));

fn yaml_key(key: &str) -> String {
    if test(&PLAIN_KEY, key) { key.to_owned() } else { js::stringify(&json!(key)) }
}

/// The whole file of a digest: its text and size, with the body cut so that the file fits.
pub struct Formatted {
    pub full: String,
    pub body: String,
    pub bytes: usize,
}

/// A digest's file, which never goes over [`MAX_DIGEST_BYTES`].
pub fn format_voice_digest(format_version: u64, generated_at: &str, source_hashes: &Hashes, body: &str) -> Result<Formatted> {
    let mut keys: Vec<&(String, String)> = source_hashes.iter().collect();
    keys.sort_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
    let mut lines = vec![
        "---".to_owned(),
        format!("format_version: {format_version}"),
        format!("generated_at: {}", js::stringify(&json!(generated_at))),
        "source_hashes:".to_owned(),
    ];
    lines.extend(keys.iter().map(|(key, hash)| format!("  {}: {}", yaml_key(key), js::stringify(&json!(hash)))));
    lines.push("---".to_owned());
    lines.push(String::new());
    let frontmatter = lines.join("\n");
    // One byte is kept for the newline at the end.
    let Some(budget) = MAX_DIGEST_BYTES.checked_sub(frontmatter.len() + 1).filter(|budget| *budget > 0) else {
        return Err(Error::new("Voice digest frontmatter exceeds size budget."));
    };
    let fitted = truncate_utf8_body(js::trim(body), budget);
    if fitted.is_empty() {
        return Err(Error::new("Voice digest body did not fit within size budget."));
    }
    let full = format!("{frontmatter}{fitted}\n");
    if full.len() > MAX_DIGEST_BYTES {
        return Err(Error::new("Formatted voice digest exceeded hard byte cap."));
    }
    let bytes = full.len();
    Ok(Formatted { full, body: fitted, bytes })
}

fn unquote_yaml(value: &str) -> Option<String> {
    let trimmed = js::trim(value);
    if trimmed.starts_with('"') && trimmed.ends_with('"') {
        return serde_json::from_str::<Value>(trimmed).ok().and_then(|parsed| parsed.as_str().map(str::to_owned));
    }
    if trimmed.starts_with('\'') && trimmed.ends_with('\'') {
        let inner = trimmed.get(1..trimmed.len().saturating_sub(1)).unwrap_or("");
        return Some(inner.replace("''", "'"));
    }
    Some(trimmed.to_owned())
}

static HASH_ENTRY: LazyLock<Regex> = LazyLock::new(|| pattern(r"^ {2,}([^:]+):\s*(.+)$", ""));
static KEY_VALUE: LazyLock<Regex> = LazyLock::new(|| pattern(r"^([a-z_]+):\s*(.*)$", ""));
static DIGITS: LazyLock<Regex> = LazyLock::new(|| pattern(r"^\d+$", ""));

fn is_sha256_hex(text: &str) -> bool {
    text.len() == 64 && text.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// A digest file read back. Nothing when it is malformed, too big or fails the safety checks.
pub fn parse_voice_digest(raw: &str) -> Option<Digest> {
    if raw.is_empty() || raw.len() > MAX_DIGEST_BYTES {
        return None;
    }
    let (frontmatter, body) = split_frontmatter(raw);
    let frontmatter = frontmatter?;
    let mut format_version: Option<u64> = None;
    let mut generated_at: Option<String> = None;
    let mut source_hashes: Option<Hashes> = None;
    let mut in_hashes = false;
    for line in frontmatter.split('\n') {
        let trimmed = js::trim(line);
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if in_hashes {
            if let Ok(Some(entry)) = HASH_ENTRY.captures(line) {
                let key = unquote_yaml(entry.get(1)?.as_str()).filter(|key| !key.is_empty())?;
                let value = unquote_yaml(entry.get(2)?.as_str()).filter(|value| is_sha256_hex(value))?;
                let hashes = source_hashes.as_mut()?;
                match hashes.iter_mut().find(|(name, _)| *name == key) {
                    Some(slot) => slot.1 = value,
                    None => hashes.push((key, value)),
                }
                continue;
            }
            in_hashes = false;
        }
        let found = KEY_VALUE.captures(line).ok().flatten()?;
        let (key, rest) = (found.get(1)?.as_str(), found.get(2)?.as_str());
        match key {
            "format_version" => {
                let digits = js::trim(rest);
                if !test(&DIGITS, digits) {
                    return None;
                }
                format_version = Some(digits.parse().ok()?);
            }
            "generated_at" => {
                let value = unquote_yaml(rest)?;
                time::parse(&value)?;
                generated_at = Some(value);
            }
            "source_hashes" => match js::trim(rest) {
                "{}" => source_hashes = Some(Vec::new()),
                "" => {
                    source_hashes = Some(Vec::new());
                    in_hashes = true;
                }
                _ => return None,
            },
            _ => return None,
        }
    }
    let format_version = format_version.filter(|version| *version >= 1)?;
    let generated_at = generated_at.filter(|at| !at.is_empty())?;
    let source_hashes = source_hashes?;
    let stripped = strip_hidden_chars(&body);
    let trimmed = js::trim(&stripped);
    if trimmed.is_empty() || trimmed.split('\n').any(|line| find_sensitive_match(line).is_some()) {
        return None;
    }
    Some(Digest { format_version, generated_at, source_hashes, body: scrub(trimmed), bytes: raw.len() })
}

/// A bot's digest from its file, when there is a valid one.
pub fn read_voice_digest(dir: &Path, bot_id: &str) -> Option<Digest> {
    if !is_bot_id(bot_id) {
        return None;
    }
    let bytes = read_bounded(dir, &["memory", bot_id, "derived"], "voice-context.md", MAX_DIGEST_BYTES as u64).ok()??;
    parse_voice_digest(&String::from_utf8_lossy(&bytes))
}
