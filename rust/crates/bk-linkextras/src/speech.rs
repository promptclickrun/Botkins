//! Text for a voice and a small screen, and the samples a gadget plays and records. It follows
//! `mobile/link-host/voice-citations.mjs` (citation links), the speech part of `gadget.mjs` (`speakable`,
//! `splitForSpeech`, `pcmFromWav`, `resample`) and `wavFromPcm` of `voice.mjs`.
//!
//! The patterns are the JavaScript's, translated once by [`pattern`]: `\s`, `\d`, `\w`, `\b` and `.` mean
//! what they mean in JavaScript (ASCII words, its own white space, a dot that stops at any line end).

use std::{collections::VecDeque, sync::LazyLock};

use bk_base::{Error, Result, js};
use fancy_regex::{Captures, Regex};

const MAX_SPEAKABLE: usize = 20_000;
const FIRST_PART_MIN: usize = 40;
const FIRST_PART_MAX: usize = 80;
/// A phone's later parts hold 400 characters; a gadget's hold less, so one part's samples stay small.
pub const LATER_PART_MAX: usize = 240;

/// JavaScript's white space, as the inside of a character class.
const SPACE: &str = "\t\n\u{b}\u{c}\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";
const WORD: &str = "A-Za-z0-9_";

/// A JavaScript pattern as the regex engine takes it, with the meanings of JavaScript's shorthands.
fn pattern(source: &str, flags: &str) -> Regex {
    let mut out = if flags.is_empty() { String::new() } else { format!("(?{flags})") };
    let mut in_class = false;
    // `(?s:.)` is "any character", the one place a dot is not JavaScript's.
    let source = source.replace("(?s:.)", "\u{e000}");
    let mut chars = source.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\\' => {
                let Some(next) = chars.next() else { break };
                match (next, in_class) {
                    ('s', false) => out.push_str(&format!("[{SPACE}]")),
                    ('S', false) => out.push_str(&format!("[^{SPACE}]")),
                    ('s', true) => out.push_str(SPACE),
                    ('d', false) => out.push_str("[0-9]"),
                    ('d', true) => out.push_str("0-9"),
                    ('w', false) => out.push_str(&format!("[{WORD}]")),
                    ('w', true) => out.push_str(WORD),
                    ('b', false) => out.push_str(&format!("(?:(?<![{WORD}])(?=[{WORD}])|(?<=[{WORD}])(?![{WORD}]))")),
                    _ => {
                        out.push('\\');
                        out.push(next);
                    }
                }
            }
            '[' if !in_class => {
                in_class = true;
                out.push('[');
                if chars.peek() == Some(&'^') {
                    out.push('^');
                    chars.next();
                }
            }
            ']' if in_class => {
                in_class = false;
                out.push(']');
            }
            '.' if !in_class => out.push_str("[^\n\r\u{2028}\u{2029}]"),
            _ => out.push(c),
        }
    }
    let out = out.replace('\u{e000}', "(?s:.)");
    fancy_regex::RegexBuilder::new(&out).backtrack_limit(usize::MAX).build().unwrap_or_else(|error| panic!("{source}: {error}"))
}

fn group<'a>(caps: &'a Captures, at: usize) -> &'a str {
    caps.get(at).map_or("", |found| found.as_str())
}

/// Replaces every match with what `with` makes of it.
fn each(re: &Regex, text: &str, with: impl Fn(&Captures) -> String) -> String {
    re.replace_all(text, |caps: &Captures| with(caps)).into_owned()
}

fn inline_link() -> String {
    r#"(?<!!)\[[^\]\n]+\]\((?:[^()\s]|\([^()\s]*\))+(?:[ \t]+"[^"\n]*")?\)"#.into()
}

fn ref_link() -> String {
    r"(?<!!)\[[^\]\n]+\]\[[^\]\n]*\]".into()
}

struct Citations {
    fence: Regex,
    paren: Regex,
    bracketed: Regex,
    numeric_link: Regex,
    numeric_ref: Regex,
    plain_numeric: Regex,
    trailing: Regex,
    space_before: Regex,
    restore: Regex,
}

static CITATIONS: LazyLock<Citations> = LazyLock::new(|| {
    let any_link = format!("(?:{}|{})", inline_link(), ref_link());
    let bare_url = r"<?https?:\/\/[^\s<>()]+>?";
    let item = format!("(?:{any_link}|{bare_url})");
    let sep = r"[ \t]*(?:[,;·•|/]|[ \t]+(?:and|&)[ \t]+)[ \t]*";
    let lead = r"(?:(?:via|source|sources|from|per|see)[ \t]*:?[ \t]+)?";
    let paren = format!(r"(?<!\])[ \t]*\(\s*{lead}{item}(?:{sep}{item})*\s*\)");
    let double_link = r#"[ \t]*\[\[[^\]\n]+\]\]\((?:[^()\s]|\([^()\s]*\))+(?:[ \t]+"[^"\n]*")?\)"#;
    let double_ref = r"[ \t]*\[\[[^\]\n]+\]\]\[[^\]\n]*\]";
    let bracketed = format!(r"(?:{double_link}|{double_ref}|[ \t]*\[\s*{any_link}(?:{sep}{any_link})*\s*\])");
    Citations {
        fence: pattern(r"(^|\n)([ \t]*(```|~~~)[^\n]*\n(?s:.)*?(?:\n[ \t]*\3[ \t]*(?=\n|$)|$))", ""),
        paren: pattern(&paren, "i"),
        bracketed: pattern(&bracketed, "i"),
        numeric_link: pattern(r"[ \t]*\[(?:\d+(?:[ \t]*[,–-][ \t]*\d+)*)\]\((?:[^()\s]|\([^()\s]*\))+\)", ""),
        numeric_ref: pattern(r"[ \t]*\[(?:\d+(?:[ \t]*[,–-][ \t]*\d+)*)\]\[[^\]\n]*\]", ""),
        plain_numeric: pattern(r"(?<=\S)[ \t]*\[(?:\d+(?:[ \t]*[,–-][ \t]*\d+)*)\](?![(\[:])", ""),
        trailing: pattern(&format!(r#"([.!?…]["'”’]?)(?:[ \t]+{any_link})+(?=[ \t]*(?:\n|$))"#), ""),
        space_before: pattern(r"[ \t]+([,.;:!?])", ""),
        restore: pattern(r"\x00FENCE(\d+)\x00", ""),
    }
});

/// Markdown without its citation links, before it is read aloud: inline prose links and remarks that are not
/// citations stay; parenthetical sources, `[1]`-style notes and links after a full stop go. Fenced code is
/// left as it is.
pub fn strip_citation_links(markdown: &str) -> String {
    if markdown.is_empty() {
        return String::new();
    }
    let re = &*CITATIONS;
    let mut fences: Vec<String> = Vec::new();
    let mut text = re
        .fence
        .replace_all(markdown, |caps: &Captures| {
            let token = format!("\u{0}FENCE{}\u{0}", fences.len());
            fences.push(group(caps, 2).to_owned());
            format!("{}{token}", group(caps, 1))
        })
        .into_owned();
    for step in [&re.paren, &re.bracketed, &re.numeric_link, &re.numeric_ref, &re.plain_numeric] {
        text = step.replace_all(&text, "").into_owned();
    }
    text = each(&re.trailing, &text, |caps| group(caps, 1).to_owned());
    text = each(&re.space_before, &text, |caps| group(caps, 1).to_owned());
    if !fences.is_empty() {
        text = each(&re.restore, &text, |caps| group(caps, 1).parse::<usize>().ok().and_then(|index| fences.get(index)).cloned().unwrap_or_default());
    }
    text
}

struct Words {
    crlf: Regex,
    fence: Regex,
    indented: Regex,
    comment: Regex,
    tag: Regex,
    image: Regex,
    link: Regex,
    reference: Regex,
    definition: Regex,
    footnote: Regex,
    url: Regex,
    www: Regex,
    code: Regex,
    table_rule: Regex,
    table_row: Regex,
    rule: Regex,
    heading: Regex,
    quote: Regex,
    item: Regex,
    strong: Regex,
    emphasis: Regex,
    strike: Regex,
    marks: Regex,
    code_runs: Regex,
    space_before: Regex,
    spaces: Regex,
    site: Regex,
    angle: Regex,
}

static WORDS: LazyLock<Words> = LazyLock::new(|| Words {
    crlf: pattern(r"\r\n?", ""),
    fence: pattern(r"(^|\n)[ \t]*(```|~~~)[^\n]*\n(?s:.)*?(\n[ \t]*\2[ \t]*(?=\n|$)|$)", ""),
    indented: pattern(r"(^|\n\n)((?: {4}|\t)[^\n]*(?:\n(?: {4}|\t)[^\n]*)*)", ""),
    comment: pattern(r"<!--(?s:.)*?-->", ""),
    tag: pattern(r"<\/?[a-z][^>]*>", "i"),
    image: pattern(r"!\[([^\]]*)\]\([^)]*\)", ""),
    link: pattern(r"\[([^\]]+)\]\((?:[^()]|\([^)]*\))*\)", ""),
    reference: pattern(r"\[([^\]]+)\]\[[^\]]*\]", ""),
    definition: pattern(r"^[ \t]*\[[^\]]+\]:[ \t]*\S+.*$", "m"),
    footnote: pattern(r"\[\^[^\]]+\]", ""),
    url: pattern(r#"<?\b(?:https?|ftp):\/\/[^\s<>()]+[^\s<>().,;:!?'"]>?"#, "i"),
    www: pattern(r"\bwww\.[a-z0-9-]+(?:\.[a-z0-9-]+)+[^\s<>()]*", "i"),
    code: pattern(r"`+([^`\n]+)`+", ""),
    table_rule: pattern(r"^[ \t]*\|?[ \t]*:?-{2,}:?[ \t]*(\|[ \t]*:?-{2,}:?[ \t]*)*\|?[ \t]*$", "m"),
    table_row: pattern(r"^[ \t]*\|(.*)\|[ \t]*$", "m"),
    rule: pattern(r"^[ \t]*([-*_])([ \t]*\1){2,}[ \t]*$", "m"),
    heading: pattern(r"^[ \t]{0,3}#{1,6}[ \t]+(.*?)[ \t]*#*[ \t]*$", "m"),
    quote: pattern(r"^[ \t]*(>[ \t]?)+", "m"),
    item: pattern(r"^[ \t]*(?:[-*+]|\d{1,3}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?(.*)$", "m"),
    strong: pattern(r"(\*\*|__)(?=\S)((?s:.)*?\S)\1", ""),
    emphasis: pattern(r"(\*|_)(?=\S)([^*_\n]*?\S)\1", ""),
    strike: pattern(r"~~(.*?)~~", ""),
    marks: pattern(r"[*_~`|#]+", ""),
    code_runs: pattern(r"(Code block\.\s*){2,}", ""),
    space_before: pattern(r"\s+([,.;:!?])", ""),
    spaces: pattern(r"\s+", ""),
    site: pattern(r"^[a-z][a-z0-9+.-]*:\/\/(?:www\.)?([^/\s?#:]+)", "i"),
    angle: pattern(r"^<|>$", ""),
});

fn site_of(url: &str) -> String {
    match WORDS.site.captures(url).ok().flatten().and_then(|caps| caps.get(1)) {
        Some(host) => format!("a link to {}", host.as_str()),
        None => "a link".into(),
    }
}

/// A sentence that ends the way a voice should hear it: with a stop, unless it already has one.
fn end_sentence(text: &str) -> String {
    let trimmed = js::trim(text);
    if trimmed.is_empty() {
        return String::new();
    }
    let stops = |c: char| matches!(c, '.' | '!' | '?' | ':' | ';' | '…');
    let mut back = trimmed.chars().rev();
    let last = back.next().unwrap_or(' ');
    let ended = stops(last) || (matches!(last, '"' | '\'' | ')' | ']') && back.next().is_some_and(stops));
    if ended { trimmed.to_owned() } else { format!("{trimmed}.") }
}

/// Markdown to words a voice can read and a small screen can show.
pub fn speakable(markdown: &str) -> String {
    let re = &*WORDS;
    let mut text = re.crlf.replace_all(js::head(markdown, MAX_SPEAKABLE), "\n").into_owned();
    text = each(&re.fence, &text, |caps| format!("{}\nCode block.\n", group(caps, 1)));
    text = each(&re.indented, &text, |caps| format!("{}Code block.", group(caps, 1)));
    text = re.comment.replace_all(&text, " ").into_owned();
    text = re.tag.replace_all(&text, " ").into_owned();
    text = strip_citation_links(&text);
    text = each(&re.image, &text, |caps| {
        let alt = js::trim(group(caps, 1));
        if alt.is_empty() { String::new() } else { format!("Image: {alt}.") }
    });
    text = each(&re.link, &text, |caps| group(caps, 1).to_owned());
    text = each(&re.reference, &text, |caps| group(caps, 1).to_owned());
    text = re.definition.replace_all(&text, "").into_owned();
    text = re.footnote.replace_all(&text, "").into_owned();
    text = each(&re.url, &text, |caps| site_of(&re.angle.replace_all(group(caps, 0), "")));
    text = each(&re.www, &text, |caps| site_of(&format!("http://{}", group(caps, 0))));
    text = each(&re.code, &text, |caps| group(caps, 1).to_owned());
    text = re.table_rule.replace_all(&text, "").into_owned();
    text = each(&re.table_row, &text, |caps| {
        let cells: Vec<&str> = group(caps, 1).split('|').map(js::trim).filter(|cell| !cell.is_empty()).collect();
        end_sentence(&cells.join(", "))
    });
    text = re.rule.replace_all(&text, "").into_owned();
    text = each(&re.heading, &text, |caps| end_sentence(group(caps, 1)));
    text = re.quote.replace_all(&text, "").into_owned();
    text = each(&re.item, &text, |caps| end_sentence(group(caps, 1)));
    text = each(&re.strong, &text, |caps| group(caps, 2).to_owned());
    text = each(&re.emphasis, &text, |caps| group(caps, 2).to_owned());
    text = each(&re.strike, &text, |caps| group(caps, 1).to_owned());
    text = re.marks.replace_all(&text, " ").into_owned();
    let lines: Vec<&str> = text.split('\n').map(js::trim).filter(|part| !part.is_empty()).collect();
    let last = lines.len().saturating_sub(1);
    text = lines.iter().enumerate().map(|(index, part)| if index < last { end_sentence(part) } else { (*part).to_owned() }).collect::<Vec<_>>().join(" ");
    text = re.code_runs.replace_all(&text, "Code block. ").into_owned();
    text = each(&re.space_before, &text, |caps| group(caps, 1).to_owned());
    js::trim(&re.spaces.replace_all(&text, " ")).to_owned()
}

static SENTENCE: LazyLock<Regex> = LazyLock::new(|| pattern(r#"[^.!?…]+(?:[.!?…]+["'”’)\]]*|$)\s*"#, ""));

fn units(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

fn text_of(units: &[u16]) -> String {
    String::from_utf16_lossy(units)
}

fn last_index_of(haystack: &[u16], needle: &[u16]) -> Option<usize> {
    if needle.len() > haystack.len() {
        return None;
    }
    (0..=haystack.len() - needle.len()).rev().find(|&at| haystack[at..at + needle.len()] == *needle)
}

/// A piece of at most `max` units, cut at a comma, a dash or a space, and the rest.
fn cut(piece: &str, max: usize) -> (String, String) {
    let all = units(piece);
    if all.len() <= max {
        return (piece.to_owned(), String::new());
    }
    let window = &all[..(max + 1).min(all.len())];
    let marks: [Vec<u16>; 5] = [units(", "), units("; "), units(": "), units(" – "), units(" — ")];
    let best = marks.iter().filter_map(|mark| last_index_of(window, mark)).max();
    let mut at = best.map_or(-1, |at| at as i64);
    if (at as f64) < max as f64 * 0.4 {
        at = last_index_of(window, &units(" ")).map_or(-1, |at| at as i64);
    }
    if at <= 0 {
        at = max as i64;
    } else if all.get(at as usize).is_some_and(|unit| matches!(*unit, 0x2c | 0x3b | 0x3a)) {
        at += 1;
    }
    let at = (at as usize).min(all.len());
    (js::trim(&text_of(&all[..at])).to_owned(), js::trim(&text_of(&all[at..])).to_owned())
}

/// Speakable text in parts to say one after another. The first is short, so sound starts soon.
pub fn split_for_speech(text: &str, later_max: usize) -> Vec<String> {
    let clean = js::one_line(text);
    if clean.is_empty() {
        return Vec::new();
    }
    let mut queue: VecDeque<String> =
        SENTENCE.find_iter(&clean).filter_map(|found| found.ok()).map(|found| js::trim(found.as_str()).to_owned()).filter(|part| !part.is_empty()).collect();
    let mut parts: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut limit = FIRST_PART_MAX;
    fn flush(parts: &mut Vec<String>, current: &mut String, limit: &mut usize, later_max: usize) {
        if !current.is_empty() {
            parts.push(std::mem::take(current));
        }
        *limit = later_max.min((*limit * 2).max(160));
    }
    while let Some(sentence) = queue.pop_front() {
        let joined = if current.is_empty() { sentence.clone() } else { format!("{current} {sentence}") };
        if js::len(&joined) <= limit {
            current = joined;
            if parts.is_empty() && js::len(&current) >= FIRST_PART_MIN {
                flush(&mut parts, &mut current, &mut limit, later_max);
            }
            continue;
        }
        if !current.is_empty() {
            flush(&mut parts, &mut current, &mut limit, later_max);
            queue.push_front(sentence);
            continue;
        }
        let (head, rest) = cut(&sentence, limit);
        current = head;
        flush(&mut parts, &mut current, &mut limit, later_max);
        if !rest.is_empty() {
            queue.push_front(rest);
        }
    }
    flush(&mut parts, &mut current, &mut limit, later_max);
    parts
}

/// `Math.round`: halves go up.
fn round(value: f64) -> f64 {
    (value + 0.5).floor()
}

const NOT_WAV: &str = "not a WAV file";

fn le16(bytes: &[u8], at: usize) -> Option<u16> {
    Some(u16::from_le_bytes(bytes.get(at..at + 2)?.try_into().ok()?))
}

fn le32(bytes: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_le_bytes(bytes.get(at..at + 4)?.try_into().ok()?))
}

/// The samples of a WAV file as 16-bit mono, and their rate. Takes 8, 16, 24 and 32-bit integer samples and
/// 32-bit floats, any number of channels (they are averaged). Fails on anything else.
pub fn pcm_from_wav(wav: &[u8]) -> Result<(Vec<u8>, u32)> {
    if wav.len() < 44 || &wav[..4] != b"RIFF" || &wav[8..12] != b"WAVE" {
        return Err(Error::new(NOT_WAV));
    }
    // (tag, channels, rate, bits, sub-format)
    let mut format: Option<(u16, u16, u32, u16, u16)> = None;
    let mut data: Option<&[u8]> = None;
    let mut at = 12usize;
    while at + 8 <= wav.len() {
        let id = &wav[at..at + 4];
        let declared = le32(wav, at + 4).unwrap_or(0) as usize;
        // A stream's header may say 0 or 0xFFFFFFFF for a length nobody knew yet: the samples run to the end.
        let size = if id == b"data" && (declared == 0 || at + 8 + declared > wav.len()) { wav.len() - at - 8 } else { declared };
        if id == b"fmt " && size >= 16 {
            let read = (|| {
                Some((le16(wav, at + 8)?, le16(wav, at + 10)?, le32(wav, at + 12)?, le16(wav, at + 22)?, if size >= 26 { le16(wav, at + 32)? } else { 0 }))
            })();
            format = Some(read.ok_or_else(|| Error::new(NOT_WAV))?);
        }
        if id == b"data" {
            data = Some(&wav[(at + 8).min(wav.len())..(at + 8 + size).min(wav.len())]);
            break;
        }
        at += 8 + size + size % 2;
    }
    let (Some((tag, channels, rate, bits, sub)), Some(data)) = (format, data) else { return Err(Error::new(NOT_WAV)) };
    // 0xFFFE is "extensible": the real kind is the first two bytes of its sub-format.
    let tag = if tag == 0xfffe { sub } else { tag };
    if !(tag == 1 || (tag == 3 && bits == 32)) || ![8, 16, 24, 32].contains(&bits) || !(1..=8).contains(&channels) || !(4000..=192_000).contains(&rate) {
        return Err(Error::new("unsupported WAV"));
    }
    let bytes = usize::from(bits / 8);
    let channels = usize::from(channels);
    if tag == 1 && bits == 16 && channels == 1 {
        return Ok((data[..data.len() - data.len() % 2].to_vec(), rate));
    }
    let frames = data.len() / (bytes * channels);
    let sample = |at: usize| -> f64 {
        match (tag, bits) {
            (3, _) => f64::from(f32::from_le_bytes([data[at], data[at + 1], data[at + 2], data[at + 3]])).clamp(-1.0, 1.0) * 32767.0,
            (_, 8) => f64::from((i32::from(data[at]) - 128) << 8),
            (_, 16) => f64::from(i16::from_le_bytes([data[at], data[at + 1]])),
            (_, 24) => f64::from((i32::from_le_bytes([0, data[at], data[at + 1], data[at + 2]]) >> 8) >> 8),
            _ => f64::from(i32::from_le_bytes([data[at], data[at + 1], data[at + 2], data[at + 3]]) >> 16),
        }
    };
    let mut pcm = Vec::with_capacity(frames * 2);
    for frame in 0..frames {
        let sum: f64 = (0..channels).map(|channel| sample((frame * channels + channel) * bytes)).sum();
        // A NaN (from a float sample) is written as 0, as Node writes it.
        let value = round(sum / channels as f64);
        pcm.extend_from_slice(&(if value.is_nan() { 0 } else { value as i16 }).to_le_bytes());
    }
    Ok((pcm, rate))
}

/// 16-bit mono samples at another rate. Going down, each output sample is the mean of the input it covers
/// (which keeps the hiss of folded high tones out); going up, a straight line between two.
pub fn resample(pcm: &[u8], from: u32, to: u32) -> Vec<u8> {
    if from == to {
        return pcm.to_vec();
    }
    let input = pcm.len() >> 1;
    let at = |index: usize| f64::from(i16::from_le_bytes([pcm[index * 2], pcm[index * 2 + 1]]));
    let count = (input as f64 * f64::from(to) / f64::from(from)).floor() as usize;
    let step = f64::from(from) / f64::from(to);
    let mut out = Vec::with_capacity(count * 2);
    for i in 0..count {
        let start = i as f64 * step;
        let value = if step > 1.0 {
            let first = start.floor() as usize;
            let end = input.min((first + 1).max((start + step).floor() as usize));
            let sum: f64 = (first..end).map(at).sum();
            sum / (end - first) as f64
        } else {
            let index = start.floor() as usize;
            let a = at(index);
            let b = if index + 1 < input { at(index + 1) } else { a };
            a + (b - a) * (start - index as f64)
        };
        out.extend_from_slice(&(round(value) as i16).to_le_bytes());
    }
    out
}

/// 16-bit mono samples as a WAV file.
pub fn wav_from_pcm(pcm: &[u8], rate: u32) -> Vec<u8> {
    let mut out = Vec::with_capacity(44 + pcm.len());
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + pcm.len() as u32).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&rate.to_le_bytes());
    out.extend_from_slice(&(rate * 2).to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&(pcm.len() as u32).to_le_bytes());
    out.extend_from_slice(pcm);
    out
}
