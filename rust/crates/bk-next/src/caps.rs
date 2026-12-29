//! What the model reads of a file or a command's output: the cuts that keep one tool result from
//! filling the context (`providers/botkins/output-caps.mjs`, the parts the Next harness uses).
//!
//! The engine keeps up to 2,000 lines or 50 KB of a file per read and of a command's output. The
//! cut here is the default of Botkins' own harnesses: 500 lines or 20 KB. Sizes are bytes of UTF-8,
//! lines are cut at their ends, and every notice reads as in the JavaScript.

mod diagnostics;
pub(crate) use diagnostics::Diagnostics;

use bk_base::js;
use serde_json::Value;

use crate::jsre::js_re;

pub const READ_DEFAULT_MAX_LINES: usize = 500;
pub const READ_DEFAULT_MAX_BYTES: usize = 20 * 1024;
pub const READ_HARD_MAX_LINES: usize = 2000;
pub const READ_HARD_MAX_BYTES: usize = 50 * 1024;
pub const BASH_DEFAULT_MAX_LINES: usize = 500;
pub const BASH_DEFAULT_MAX_BYTES: usize = 20 * 1024;

/// How a text was cut (`truncateHeadText`, `truncateTailText`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cut {
    pub text: String,
    pub truncated: bool,
    pub first_line_exceeds_limit: bool,
    pub first_line_bytes: usize,
    pub output_lines: usize,
    pub total_lines: usize,
    pub total_bytes: usize,
    /// "lines" or "bytes", when it was cut.
    pub truncated_by: Option<&'static str>,
}

/// `1.5KB` the way the JavaScript writes a size.
fn size(bytes: usize) -> String {
    if bytes < 1024 {
        format!("{bytes}B")
    } else if bytes < 1024 * 1024 {
        format!("{}KB", js::fixed(bytes as f64 / 1024.0, 1))
    } else {
        format!("{}MB", js::fixed(bytes as f64 / (1024.0 * 1024.0), 1))
    }
}

/// The first lines of `text`, cut at a line boundary within `max_lines` and `max_bytes`.
pub fn truncate_head(text: &str, max_lines: usize, max_bytes: usize) -> Cut {
    let lines: Vec<&str> = text.split('\n').collect();
    let (total_lines, total_bytes) = (lines.len(), text.len());
    if total_lines <= max_lines && total_bytes <= max_bytes {
        return Cut {
            text: text.to_owned(),
            truncated: false,
            first_line_exceeds_limit: false,
            first_line_bytes: 0,
            output_lines: total_lines,
            total_lines,
            total_bytes,
            truncated_by: None,
        };
    }
    let first = lines[0].len();
    if first > max_bytes {
        return Cut {
            text: String::new(),
            truncated: true,
            first_line_exceeds_limit: true,
            first_line_bytes: first,
            output_lines: 0,
            total_lines,
            total_bytes,
            truncated_by: Some("bytes"),
        };
    }
    let mut kept: Vec<&str> = Vec::new();
    let mut bytes = 0;
    let mut by = "lines";
    for (index, line) in lines.iter().enumerate().take(max_lines) {
        let line_bytes = line.len() + usize::from(index > 0);
        if bytes + line_bytes > max_bytes {
            by = "bytes";
            break;
        }
        kept.push(line);
        bytes += line_bytes;
    }
    Cut {
        text: kept.join("\n"),
        truncated: true,
        first_line_exceeds_limit: false,
        first_line_bytes: 0,
        output_lines: kept.len(),
        total_lines,
        total_bytes,
        truncated_by: Some(by),
    }
}

/// The last lines of `text`, cut at a line boundary within `max_lines` and `max_bytes`. A single line
/// too long for the room keeps its end.
pub fn truncate_tail(text: &str, max_lines: usize, max_bytes: usize) -> Cut {
    let lines: Vec<&str> = text.split('\n').collect();
    let (total_lines, total_bytes) = (lines.len(), text.len());
    if total_lines <= max_lines && total_bytes <= max_bytes {
        return Cut {
            text: text.to_owned(),
            truncated: false,
            first_line_exceeds_limit: false,
            first_line_bytes: 0,
            output_lines: total_lines,
            total_lines,
            total_bytes,
            truncated_by: None,
        };
    }
    let mut kept: Vec<String> = Vec::new();
    let mut bytes = 0;
    let mut by = "lines";
    for line in lines.iter().rev() {
        if kept.len() >= max_lines {
            break;
        }
        let line_bytes = line.len() + usize::from(!kept.is_empty());
        if bytes + line_bytes > max_bytes {
            by = "bytes";
            if kept.is_empty() {
                let raw = line.as_bytes();
                let mut start = raw.len().saturating_sub(max_bytes);
                while start < raw.len() && (raw[start] & 0xc0) == 0x80 {
                    start += 1;
                }
                kept.push(String::from_utf8_lossy(&raw[start..]).into_owned());
            }
            break;
        }
        kept.push((*line).to_owned());
        bytes += line_bytes;
    }
    kept.reverse();
    Cut {
        text: kept.join("\n"),
        truncated: true,
        first_line_exceeds_limit: false,
        first_line_bytes: 0,
        output_lines: kept.len(),
        total_lines,
        total_bytes,
        truncated_by: Some(by),
    }
}

fn number(text: &str) -> f64 {
    js::parse_number(text)
}

/// A read's result cut to the default read caps (`capBotkinsRead`). A read that names its own `limit`
/// gets up to that many lines (at most 2,000) within 50 KB. Anything that isn't a file's numbered
/// lines (a folder, an image, an error) is left as it is.
pub fn cap_read(text: &str, input: &Value) -> String {
    let header_re = js_re!(r"^(Read file .+, lines )(\d+)-(\d+)$");
    let notice_re = js_re!(r"\n\[Output truncated\. Continue reading with offset: \d+\]$");
    let full = notice_re.find(text).map_or(text, |found| &text[..found.start()]);
    let Some(newline) = full.find('\n') else { return text.to_owned() };
    let Some(header) = header_re.captures(&full[..newline]) else { return text.to_owned() };
    let start = number(&header[2]);
    let start_text = js::number(start);
    let body = &full[newline + 1..];
    // Only a file's numbered lines are cut: anything else that starts the same way is left alone.
    if !body.starts_with(&format!("{start_text}: ")) {
        return text.to_owned();
    }
    let limit = input.get("limit").and_then(Value::as_f64).filter(|limit| limit.is_finite() && *limit > 0.0);
    let explicit = limit.is_some();
    let max_lines = limit.map_or(READ_DEFAULT_MAX_LINES, |limit| (limit.floor() as usize).min(READ_HARD_MAX_LINES));
    let max_bytes = if explicit { READ_HARD_MAX_BYTES } else { READ_DEFAULT_MAX_BYTES };
    let cut = truncate_head(body, max_lines, max_bytes);
    if !cut.truncated {
        return text.to_owned();
    }
    if cut.first_line_exceeds_limit {
        let larger = if !explicit && cut.first_line_bytes <= READ_HARD_MAX_BYTES {
            format!(" Pass limit: 1 with offset: {start_text} to read it whole (up to {}), or", size(READ_HARD_MAX_BYTES))
        } else {
            String::new()
        };
        let name = header[1].strip_suffix(", lines ").unwrap_or(&header[1]);
        return format!(
            "{name}\n[Line {start_text} is {}, over the {} limit.{larger} Read part of it with shell: sed -n '{start_text}p' <file> | head -c {max_bytes}]",
            size(cut.first_line_bytes),
            size(max_bytes)
        );
    }
    let last_line = cut.text.rfind('\n').map_or(cut.text.as_str(), |at| &cut.text[at + 1..]);
    let last = js_re!(r"^(\d+): ").captures(last_line).map_or(start + cut.output_lines as f64 - 1.0, |found| number(&found[1]));
    // A larger limit only helps when the default cut it, or when lines (not bytes) did under the hard cap.
    let larger = if !explicit || (cut.truncated_by == Some("lines") && max_lines < READ_HARD_MAX_LINES) {
        format!(" Pass a larger limit (up to {READ_HARD_MAX_LINES} lines) for a bigger slice.")
    } else {
        String::new()
    };
    format!(
        "{}{start_text}-{}\n{}\n[Output truncated. Continue reading with offset: {}.{larger}]",
        &header[1],
        js::number(last),
        cut.text,
        js::number(last + 1.0)
    )
}

/// A command's result cut to the default bash cap, the last 500 lines or 20 KB (`capBotkinsShell`).
/// The engine's own notes after the output (exit code, timeout, its saved file) stay as they were.
pub fn cap_shell(text: &str) -> String {
    let exit_re = js_re!(r"\n(?:Exit code: [^\n]*|Command timed out[^\n]*)$");
    let stopped_re = js_re!(r"\n\[output file [^\n]* stopped early: [^\n]*\]$");
    let notice_re = js_re!(
        r"\n\n?\[showing (?:lines \d+-(\d+) of (\d+)|the last \d+ lines|the last [^\n]*? of (?:the last line|line \d+) \([^\n]*\))(?:; full output saved to ([^\n\]]+))?\]$"
    );
    let mut body = text;
    // A timeout line can come with an exit code after it: every such line is kept, in order.
    let mut after = String::new();
    while let Some(found) = exit_re.find(body) {
        after = format!("{}{after}", found.as_str());
        body = &body[..found.start()];
    }
    let stopped = stopped_re.find(body).map(|found| (found.start(), found.as_str().to_owned()));
    if let Some((at, _)) = &stopped {
        body = &body[..*at];
    }
    let notice = notice_re.captures(body);
    let (notice_start, notice_text) =
        notice.as_ref().map_or((None, ""), |found| (found.get(0).map(|whole| whole.start()), found.get(0).map_or("", |whole| whole.as_str())));
    if let Some(at) = notice_start {
        body = &body[..at];
    }
    // The engine puts a blank line before its notice when the output ended in a newline: kept as it was.
    let gap = if notice_text.starts_with("\n\n") { "\n" } else { "" };
    let cut = truncate_tail(body, BASH_DEFAULT_MAX_LINES, BASH_DEFAULT_MAX_BYTES);
    if !cut.truncated {
        return text.to_owned();
    }
    let last_line = body.rfind('\n').map_or(body, |at| &body[at + 1..]);
    let partial = cut.output_lines == 1 && cut.text.len() < last_line.len();
    let group = |index: usize| notice.as_ref().and_then(|found| found.get(index)).map(|found| found.as_str()).filter(|found| !found.is_empty());
    let total = group(2).map(number);
    let end = group(1).map(number).or(total);
    let shown = if partial {
        format!("the last {} of the last line ({})", size(cut.text.len()), size(last_line.len()))
    } else if let Some(end) = end {
        let first = (end - cut.output_lines as f64 + 1.0).max(1.0);
        format!("lines {}-{} of {}", js::number(first), js::number(end), total.map_or_else(|| "null".to_owned(), js::number))
    } else {
        format!("the last {} lines", cut.output_lines)
    };
    let saved = group(3).map(|file| format!("; full output saved to {file}")).unwrap_or_default();
    format!("{}\n{gap}[showing {shown}{saved}]{}{after}", cut.text, stopped.map(|(_, text)| text).unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn numbered(count: usize) -> String {
        (1..=count).map(|line| format!("{line}: line {line}")).collect::<Vec<_>>().join("\n")
    }

    #[test]
    fn a_long_read_is_cut_and_says_where_to_go_on() {
        let text = format!("Read file /a.txt, lines 1-900\n{}", numbered(900));
        let out = cap_read(&text, &json!({}));
        assert!(out.starts_with("Read file /a.txt, lines 1-500\n1: line 1\n"), "{}", &out[..60]);
        assert!(out.ends_with("[Output truncated. Continue reading with offset: 501. Pass a larger limit (up to 2000 lines) for a bigger slice.]"));
        // A short read, and one that is no file's lines, stay as they were.
        assert_eq!(cap_read("Read file /a.txt, lines 1-2\n1: a\n2: b", &json!({})), "Read file /a.txt, lines 1-2\n1: a\n2: b");
        assert_eq!(cap_read("a folder", &json!({})), "a folder");
    }

    #[test]
    fn a_line_longer_than_the_room_is_named_not_shown() {
        let text = format!("Read file /a.txt, lines 1-1\n1: {}", "x".repeat(30_000));
        let out = cap_read(&text, &json!({}));
        assert!(
            out.contains("[Line 1 is 29.3KB, over the 20.0KB limit. Pass limit: 1 with offset: 1 to read it whole (up to 50.0KB), or Read part of it"),
            "{out}"
        );
    }

    #[test]
    fn a_command_keeps_its_last_lines_and_the_engines_notes() {
        let output: String = (1..=700).map(|line| format!("out {line}\n")).collect();
        let text = format!("{output}\nExit code: 2");
        let out = cap_shell(&text);
        assert!(out.contains("out 700"), "{out}");
        assert!(!out.contains("out 1\n"));
        assert!(out.ends_with("\nExit code: 2"), "{out}");
        assert!(out.contains("[showing the last 500 lines]"), "{out}");
        assert_eq!(cap_shell("short"), "short");
    }

    #[test]
    fn the_tail_of_one_huge_line_is_kept_on_a_character_boundary() {
        let cut = truncate_tail(&"é".repeat(30_000), 500, 20 * 1024);
        assert!(cut.truncated && cut.text.len() <= 20 * 1024 && cut.text.chars().all(|c| c == 'é'));
    }
}
