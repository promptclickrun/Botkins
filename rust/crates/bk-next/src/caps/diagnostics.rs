//! A small streaming prefix of likely failure locations for noisy test logs.
//! This text is untrusted command output. Only the supervisor supplies status.
use super::{BASH_DEFAULT_MAX_BYTES, BASH_DEFAULT_MAX_LINES, Cut, truncate_tail};

const MAX_LINES: usize = 12;
const MAX_BYTES: usize = 3072;
const MAX_LINE: usize = 768;

#[derive(Default)]
pub(crate) struct Diagnostics {
    pending: Vec<u8>,
    kept: Vec<String>,
    bytes: usize,
}

fn location(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    ["error:", "error[", "error ts", "panicked at", "assertionerror", "fatal:", "test failed", "failed:", "exception:"].iter().any(|part| lower.contains(part))
        || lower.starts_with("failed ")
        || lower.starts_with("fail ")
        || lower.starts_with("-->")
        || lower.starts_with("file \"") && lower.contains(", line ")
        || lower.split_once(':').is_some_and(|(name, pos)| name.contains('.') && pos.as_bytes().first().is_some_and(u8::is_ascii_digit))
}

impl Diagnostics {
    pub(crate) fn push(&mut self, chunk: &[u8]) {
        for fragment in chunk.split_inclusive(|c| *c == b'\n') {
            if self.kept.len() == MAX_LINES || self.bytes >= MAX_BYTES {
                return;
            }
            let room = MAX_LINE.saturating_sub(self.pending.len());
            self.pending.extend_from_slice(&fragment[..fragment.len().min(room)]);
            if !fragment.ends_with(b"\n") {
                continue;
            }
            let line = String::from_utf8_lossy(&self.pending);
            let line = line.trim();
            if location(line) && !self.kept.iter().any(|s| s == line) {
                let max = (MAX_BYTES - self.bytes - 1).min(MAX_LINE);
                let line = &line[..line.floor_char_boundary(max.min(line.len()))];
                self.bytes += line.len() + 1;
                self.kept.push(line.to_owned());
            }
            self.pending.clear();
        }
    }

    pub(crate) fn add_missing(&self, text: &str, original: Cut) -> String {
        if self.kept.iter().all(|line| original.text.contains(line)) {
            return original.text;
        }
        const HEADER: &str = "[Earlier failure excerpts]\n";
        let tail = truncate_tail(text, BASH_DEFAULT_MAX_LINES - self.kept.len() - 1, BASH_DEFAULT_MAX_BYTES - self.bytes - HEADER.len());
        let mut kept = HEADER.to_owned();
        for line in &self.kept {
            if !tail.text.contains(line) {
                kept.push_str(line);
                kept.push('\n');
            }
        }
        kept.push_str(&tail.text);
        kept
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn huge_and_binary_lines_are_bounded_and_a_visible_diagnostic_is_not_repeated() {
        let mut data = Diagnostics::default();
        data.push(b"src/test.py:12: error: bad input\n");
        data.push(&vec![0xff; 100_000]);
        assert!(data.pending.len() <= MAX_LINE);
        data.push(b"\n");
        let text = format!("{}src/test.py:12: error: bad input\n", "ok\n".repeat(800));
        let tail = truncate_tail(&text, BASH_DEFAULT_MAX_LINES, BASH_DEFAULT_MAX_BYTES);
        assert_eq!(data.add_missing(&text, tail).matches("src/test.py:12").count(), 1);
        for n in 0..200 {
            data.push(format!("error: {n} {}\n", "é".repeat(400)).as_bytes());
        }
        assert!(data.kept.len() <= MAX_LINES && data.bytes <= MAX_BYTES);
    }
}
