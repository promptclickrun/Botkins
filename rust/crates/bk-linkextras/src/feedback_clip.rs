//! A public screen clip on a bug report ("feedback-clips-v1"): what shape of MP4 is accepted, how its
//! metadata is stripped, and what a computer signs for a report that carries one. It follows
//! `mobile/link-host/feedback-clip.mjs`, which the relay runs too.
//!
//! Only one shape is accepted: an ISO MP4 with a single H.264 ("avc1") video track, no sound or other
//! tracks, no external data references, no fragments, no metadata boxes (udta, meta, uuid, free, skip),
//! creation and modification times of zero, within [`CLIP_LIMITS`]. A byte past the end of the file
//! reads as zero, as it does in the JavaScript, so a cut file is refused for the same reason there.

use std::sync::LazyLock;

use bk_base::{Json, Value, js};
use regex::Regex;

/// How big, long and heavy a clip may be.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ClipLimits {
    pub max_bytes: usize,
    pub min_seconds: f64,
    pub max_seconds: f64,
    pub max_width: u32,
    pub max_height: u32,
    pub max_pixels: u32,
    pub max_samples: u32,
}

/// The limits of a clip (`CLIP_LIMITS`).
pub const CLIP_LIMITS: ClipLimits = ClipLimits {
    max_bytes: 12 * 1024 * 1024,
    min_seconds: 0.5,
    max_seconds: 30.0,
    max_width: 1920,
    max_height: 1920,
    max_pixels: 1920 * 1080,
    max_samples: 30 * 120,
};
/// The codecs a clip may use.
pub const CLIP_CODECS: &[&str] = &["avc1"];
/// What the person agreed to, word for word in the signed request: this clip, public, on this report.
pub const CLIP_CONSENT_SCOPE: &str = "public-clip-v1";
/// What a signed report with a clip starts with.
pub const FEEDBACK_V2_PREFIX: &str = "botkins-feedback-v2:";
/// What a signed withdrawal starts with.
pub const FEEDBACK_WITHDRAW_PREFIX: &str = "botkins-feedback-withdraw-v2:";

/// A version 4 UUID, lowercase.
pub static UUID_V4: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$").expect("a fixed pattern"));
/// A SHA-256 as lowercase hex.
pub static SHA256_HEX: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9a-f]{64}$").expect("a fixed pattern"));

/// Each field as `[a, b].join(":")` writes it: nothing for an absent or null one.
fn joined(fields: &Value, keys: &[&str]) -> String {
    let parts: Vec<String> = keys
        .iter()
        .map(|key| match fields.at(key) {
            Value::Null => String::new(),
            value => js::string(value),
        })
        .collect();
    parts.join(":")
}

/// What a computer signs for a report with a clip: the exact report (by its SHA-256), the clip's SHA-256
/// and length, the submission id and the person's consent to publish this clip. `fields` holds `time`,
/// `submission`, `reportSha256`, `clipSha256`, `clipBytes`, `consentId` and `consentAt`.
pub fn feedback_v2_challenge(fields: &Value) -> String {
    let mut text = joined(fields, &["time", "submission", "reportSha256", "clipSha256", "clipBytes", "consentId", "consentAt"]);
    text.push(':');
    text.push_str(CLIP_CONSENT_SCOPE);
    format!("{FEEDBACK_V2_PREFIX}{text}")
}

/// What a computer signs to cancel a submission before it is published, or to remove its clip after.
pub fn feedback_withdraw_challenge(time: &Value, submission: &Value) -> String {
    let part = |value: &Value| match value {
        Value::Null => "null".to_owned(),
        other => js::string(other),
    };
    format!("{FEEDBACK_WITHDRAW_PREFIX}{}:{}", part(time), part(submission))
}

const BRANDS: &[&str] = &["isom", "iso2", "iso4", "iso5", "iso6", "mp41", "mp42", "avc1"];
// Boxes that hold only names, times, places, tags or padding: strip_clip removes them, inspect_clip refuses them.
const DROP: &[&str] = &["udta", "meta", "uuid", "free", "skip", "wide", "pdin", "XMP_"];
// Containers and the boxes each may hold. Anything else is refused.
const ALLOWED: &[(&str, &[&str])] = &[
    ("top", &["ftyp", "moov", "mdat"]),
    ("moov", &["mvhd", "trak", "iods"]),
    ("trak", &["tkhd", "edts", "mdia"]),
    ("edts", &["elst"]),
    ("mdia", &["mdhd", "hdlr", "minf"]),
    ("minf", &["vmhd", "dinf", "stbl"]),
    ("dinf", &["dref"]),
    ("stbl", &["stsd", "stts", "stss", "ctts", "stsc", "stsz", "stz2", "stco", "co64", "sdtp", "sgpd", "sbgp", "cslg", "stps"]),
];
const CONTAINERS: &[&str] = &["moov", "trak", "edts", "mdia", "minf", "dinf", "stbl"];

/// Why a clip is refused: one of too_large, malformed, not_mp4, fragmented, tracks, audio, codec,
/// external_data, metadata, too_short, too_long, dimensions, samples.
pub type Reason = &'static str;

fn byte(b: &[u8], at: usize) -> u64 {
    b.get(at).copied().unwrap_or(0) as u64
}
fn u32_at(b: &[u8], at: usize) -> u64 {
    (byte(b, at) << 24) + (byte(b, at + 1) << 16) + (byte(b, at + 2) << 8) + byte(b, at + 3)
}
fn u16_at(b: &[u8], at: usize) -> u64 {
    (byte(b, at) << 8) + byte(b, at + 1)
}
/// Eight bytes as a number, as JavaScript adds them: exact up to 2^53.
fn u64_at(b: &[u8], at: usize) -> f64 {
    u32_at(b, at) as f64 * 4_294_967_296.0 + u32_at(b, at + 4) as f64
}
fn fourcc(b: &[u8], at: usize) -> String {
    (0..4).map(|n| char::from(byte(b, at + n) as u8)).collect()
}
/// `value >>> 0`, and what `setUint32` keeps of a number.
fn to_u32(value: f64) -> u32 {
    value.rem_euclid(4_294_967_296.0) as u32
}
fn put_u32(b: &mut [u8], at: usize, value: u32) {
    if let Some(slot) = b.get_mut(at..at + 4) {
        slot.copy_from_slice(&value.to_be_bytes());
    }
}

#[derive(Clone)]
struct BoxAt {
    kind: String,
    start: usize,
    header: usize,
    end: usize,
    parent: String,
}

impl BoxAt {
    fn body(&self) -> usize {
        self.start + self.header
    }
    fn is(&self, kinds: &[&str]) -> bool {
        kinds.contains(&self.kind.as_str())
    }
    fn within(&self, outer: &BoxAt) -> bool {
        self.start >= outer.start && self.end <= outer.end
    }
}

/// The boxes in bytes `[start, end)`. A box that runs past `end` is malformed.
fn boxes(b: &[u8], start: usize, end: usize, parent: &str) -> Result<Vec<BoxAt>, Reason> {
    let mut out = Vec::new();
    let mut at = start;
    while at < end {
        if end - at < 8 {
            return Err("malformed");
        }
        let mut size = u32_at(b, at) as f64;
        let kind = fourcc(b, at + 4);
        let mut header = 8;
        if size == 1.0 {
            if end - at < 16 {
                return Err("malformed");
            }
            size = u64_at(b, at + 8);
            header = 16;
        } else if size == 0.0 {
            size = (end - at) as f64;
        }
        if size < header as f64 || at as f64 + size > end as f64 || size > 9_007_199_254_740_991.0 {
            return Err("malformed");
        }
        let size = size as usize;
        out.push(BoxAt { kind, start: at, header, end: at + size, parent: parent.to_owned() });
        at += size;
    }
    Ok(out)
}

/// Every box of the tree, depth first, with its parent's name. Containers are walked; leaves are not.
fn tree(b: &[u8]) -> Result<Vec<BoxAt>, Reason> {
    fn walk(b: &[u8], parent: &str, start: usize, end: usize, depth: usize, all: &mut Vec<BoxAt>) -> Result<(), Reason> {
        if depth > 8 {
            return Err("malformed");
        }
        for found in boxes(b, start, end, parent)? {
            let descend = found.is(CONTAINERS).then(|| (found.kind.clone(), found.body(), found.end));
            all.push(found);
            if let Some((kind, from, to)) = descend {
                walk(b, &kind, from, to, depth + 1, all)?;
            }
        }
        Ok(())
    }
    let mut all = Vec::new();
    walk(b, "top", 0, b.len(), 0, &mut all)?;
    Ok(all)
}

/// Offsets of the creation and modification times in mvhd, tkhd and mdhd (version 0: 4 bytes, 1: 8).
fn time_fields(b: &[u8], found: &BoxAt) -> Result<[(usize, usize); 2], Reason> {
    let body = found.body();
    if found.end - body < 4 {
        return Err("malformed");
    }
    let width = if byte(b, body) == 1 { 8 } else { 4 };
    if found.end - body < 4 + 2 * width {
        return Err("malformed");
    }
    Ok([(body + 4, width), (body + 4 + width, width)])
}

/// The clip without its metadata: metadata boxes removed (and the chunk offsets that point past them
/// moved back), and creation and modification times set to zero. Returns new bytes; the input is kept.
/// Bytes that are not a clip come back unchanged, for [`inspect_clip`] to refuse. A header too short to
/// hold its times is refused (`"malformed"`), as the JavaScript throws.
pub fn strip_clip(b: &[u8]) -> Result<Vec<u8>, Reason> {
    let Ok(all) = tree(b) else { return Ok(b.to_vec()) };
    // Only boxes not already inside a dropped one.
    let mut dropped: Vec<&BoxAt> = Vec::new();
    for found in &all {
        if found.is(DROP) && !dropped.iter().any(|outer| found.within(outer)) {
            dropped.push(found);
        }
    }
    let removed_before = |offset: f64| dropped.iter().filter(|found| found.end as f64 <= offset).map(|found| (found.end - found.start) as f64).sum::<f64>();
    let mut out = b.to_vec();
    for found in &all {
        if dropped.iter().any(|outer| found.within(outer)) {
            continue;
        }
        if found.is(&["mvhd", "tkhd", "mdhd"]) {
            for (at, width) in time_fields(&out, found)? {
                if let Some(slot) = out.get_mut(at..at + width) {
                    slot.fill(0);
                }
            }
        }
        // Chunk offsets are from the file's start: moved back by what was removed before them.
        if found.is(&["stco", "co64"]) {
            let body = found.body();
            let count = u32_at(&out, body + 4) as usize;
            let width = if found.kind == "stco" { 4 } else { 8 };
            if body + 8 + count * width > found.end {
                return Ok(b.to_vec());
            }
            for n in 0..count {
                let at = body + 8 + n * width;
                let offset = if width == 4 { u32_at(&out, at) as f64 } else { u64_at(&out, at) };
                let moved = offset - removed_before(offset);
                if width == 4 {
                    put_u32(&mut out, at, to_u32(moved));
                } else {
                    put_u32(&mut out, at, to_u32((moved / 4_294_967_296.0).floor()));
                    put_u32(&mut out, at + 4, to_u32(moved));
                }
            }
        }
    }
    if dropped.is_empty() {
        return Ok(out);
    }
    // Remove the dropped ranges, then shrink every container that held one.
    let mut order = dropped.clone();
    order.sort_by_key(|found| found.start);
    let mut result = Vec::with_capacity(out.len());
    let mut at = 0;
    for found in order {
        result.extend_from_slice(out.get(at..found.start).unwrap_or_default());
        at = found.end;
    }
    result.extend_from_slice(out.get(at..).unwrap_or_default());
    for found in &all {
        if !found.is(CONTAINERS) || dropped.iter().any(|outer| found.within(outer)) {
            continue;
        }
        let inside: usize = dropped.iter().filter(|d| d.within(found)).map(|d| d.end - d.start).sum();
        if inside == 0 {
            continue;
        }
        let start = found.start - removed_before(found.start as f64 + 1.0) as usize;
        let size = (found.end - found.start - inside) as f64;
        if found.header == 16 {
            put_u32(&mut result, start + 8, to_u32((size / 4_294_967_296.0).floor()));
            put_u32(&mut result, start + 12, to_u32(size));
        } else {
            put_u32(&mut result, start, to_u32(size));
        }
    }
    Ok(result)
}

/// What a clip that is accepted holds.
#[derive(Debug, Clone, PartialEq)]
pub struct Clip {
    pub seconds: f64,
    pub width: u32,
    pub height: u32,
    pub codec: String,
    pub samples: u32,
}

/// Whether `b` is an accepted clip: how long and large the video is, or why it is refused.
pub fn inspect_clip(b: &[u8], limits: &ClipLimits) -> Result<Clip, Reason> {
    if b.len() > limits.max_bytes {
        return Err("too_large");
    }
    check(b, limits)
}

fn check(b: &[u8], limits: &ClipLimits) -> Result<Clip, Reason> {
    if b.len() < 16 || fourcc(b, 4) != "ftyp" {
        return Err("not_mp4");
    }
    let all = tree(b)?;
    let top: Vec<&BoxAt> = all.iter().filter(|found| found.parent == "top").collect();
    let Some(ftyp) = top.first().filter(|found| found.kind == "ftyp") else { return Err("not_mp4") };
    if !BRANDS.contains(&fourcc(b, ftyp.body()).as_str()) {
        return Err("not_mp4");
    }
    for found in &all {
        if found.is(&["moof", "mvex", "sidx", "mfra"]) {
            return Err("fragmented");
        }
        if found.is(DROP) {
            return Err("metadata");
        }
        if found.is(&["trak", "stsd", "hdlr"]) {
            continue;
        }
        if let Some((_, allowed)) = ALLOWED.iter().find(|(parent, _)| *parent == found.parent)
            && !allowed.contains(&found.kind.as_str())
        {
            return Err(if found.parent == "top" || found.kind != "smhd" { "malformed" } else { "audio" });
        }
    }
    let count = |kind: &str, parent: Option<&str>| all.iter().filter(|found| found.kind == kind && parent.is_none_or(|p| found.parent == p)).count();
    if count("moov", Some("top")) != 1 || count("mdat", Some("top")) != 1 || count("mvhd", None) != 1 {
        return Err("malformed");
    }
    if count("trak", None) != 1 {
        return Err("tracks");
    }
    for name in ["tkhd", "mdhd", "hdlr", "stsd", "stsz", "stsc", "stts"] {
        if count(name, None) != 1 {
            return Err("malformed");
        }
    }
    if count("stco", None) + count("co64", None) != 1 {
        return Err("malformed");
    }
    let one = |kind: &str| all.iter().find(|found| found.kind == kind).ok_or("malformed");

    // Times are zero: stripped.
    for kind in ["mvhd", "tkhd", "mdhd"] {
        for (at, width) in time_fields(b, one(kind)?)? {
            if (0..width).any(|n| byte(b, at + n) != 0) {
                return Err("metadata");
            }
        }
    }
    // The one track is video.
    let hdlr = one("hdlr")?;
    if hdlr.end - hdlr.body() < 12 {
        return Err("malformed");
    }
    match fourcc(b, hdlr.body() + 8).as_str() {
        "soun" => return Err("audio"),
        "vide" => {}
        _ => return Err("tracks"),
    }
    if count("vmhd", None) != 1 {
        return Err("malformed");
    }
    // Every data reference is this file itself.
    if let Ok(dref) = one("dref") {
        let entries = boxes(b, dref.body() + 8, dref.end, "dref")?;
        if entries.len() as u64 != u32_at(b, dref.body() + 4) {
            return Err("malformed");
        }
        for entry in &entries {
            if entry.kind != "url " || (u32_at(b, entry.body()) & 1) != 1 {
                return Err("external_data");
            }
        }
    }
    // One H.264 sample description.
    let stsd = one("stsd")?;
    if u32_at(b, stsd.body() + 4) != 1 {
        return Err("codec");
    }
    let entries = boxes(b, stsd.body() + 8, stsd.end, "stsd")?;
    let Some(entry) = entries.first().filter(|entry| CLIP_CODECS.contains(&entry.kind.as_str())) else { return Err("codec") };
    // VisualSampleEntry: 6 reserved, 2 index, 16 predefined, then width and height, then 50 more bytes.
    let visual = entry.body();
    if entry.end - visual < 78 {
        return Err("malformed");
    }
    let width = u16_at(b, visual + 24) as u32;
    let height = u16_at(b, visual + 26) as u32;
    let children = boxes(b, visual + 78, entry.end, "avc1")?;
    if !children.iter().any(|child| child.kind == "avcC") {
        return Err("codec");
    }
    if children.iter().any(|child| child.is(DROP)) {
        return Err("metadata");
    }
    if width == 0 || height == 0 || width > limits.max_width || height > limits.max_height || width as u64 * height as u64 > limits.max_pixels as u64 {
        return Err("dimensions");
    }
    // Duration from the movie header.
    let mvhd = one("mvhd")?;
    let body = mvhd.body();
    let v1 = byte(b, body) == 1;
    let timescale = u32_at(b, body + if v1 { 20 } else { 12 });
    let duration = if v1 { u64_at(b, body + 24) } else { u32_at(b, body + 16) as f64 };
    if timescale == 0 {
        return Err("malformed");
    }
    let seconds = duration / timescale as f64;
    if seconds < limits.min_seconds {
        return Err("too_short");
    }
    if seconds > limits.max_seconds {
        return Err("too_long");
    }
    // Samples: a bounded count whose chunks lie inside the one mdat.
    let samples = u32_at(b, one("stsz")?.body() + 8);
    if samples == 0 || samples > limits.max_samples as u64 {
        return Err("samples");
    }
    let mdat = top.iter().find(|found| found.kind == "mdat").ok_or("malformed")?;
    let chunks = one("stco").or_else(|_| one("co64"))?;
    let chunk_width = if chunks.kind == "co64" { 8 } else { 4 };
    let chunk_count = u32_at(b, chunks.body() + 4) as usize;
    if chunk_count == 0 || chunks.body() + 8 + chunk_count * chunk_width > chunks.end {
        return Err("malformed");
    }
    for n in 0..chunk_count {
        let at = chunks.body() + 8 + n * chunk_width;
        let offset = if chunk_width == 4 { u32_at(b, at) as f64 } else { u64_at(b, at) };
        if offset < mdat.body() as f64 || offset >= mdat.end as f64 {
            return Err("malformed");
        }
    }
    Ok(Clip { seconds: js::round(seconds * 100.0) / 100.0, width, height, codec: entry.kind.clone(), samples: samples as u32 })
}
