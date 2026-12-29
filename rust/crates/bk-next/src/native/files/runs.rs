//! Optional preview for long, repetitive logs. Only collapse a run after
//! checking every line. Never infer an unseen suffix, join across a gap,
//! or compact an explicitly requested offset, limit or range.
use super::check;
use crate::{
    caps::{READ_DEFAULT_MAX_BYTES as BYTES, READ_DEFAULT_MAX_LINES as ROWS},
    failure::Outcome,
};
use tokio_util::sync::CancellationToken;

enum Pattern<'a> {
    Same(&'a str),
    Counter { prefix: &'a str, suffix: &'a str, width: usize, base: u32 },
}

impl<'a> Pattern<'a> {
    fn start(first: &'a str, second: &str) -> Option<Self> {
        if first == second {
            return Some(Self::Same(first));
        }
        if first.len() != second.len() {
            return None;
        }
        let at = first.bytes().zip(second.bytes()).position(|(a, b)| a != b)?;
        if !first.as_bytes()[at].is_ascii_digit() {
            return None;
        }
        let mut from = at;
        while from > 0 && first.as_bytes()[from - 1].is_ascii_digit() {
            from -= 1;
        }
        let end = at + first[at..].bytes().take_while(u8::is_ascii_digit).count();
        // Only a separate, fixed-width decimal field. Do not group words,
        // version numbers, signed values, timestamps, IDs or fractions.
        let (prefix, suffix) = (&first[..from], &first[end..]);
        let width = end - from;
        if width > 9 || !prefix.ends_with(char::is_whitespace) || !suffix.starts_with(char::is_whitespace) {
            return None;
        }
        let base = first[from..end].parse().ok()?;
        let pattern = Self::Counter { prefix, suffix, width, base };
        pattern.matches(second, 1).then_some(pattern)
    }

    fn matches(&self, next: &str, delta: usize) -> bool {
        match self {
            Self::Same(text) => next == *text,
            Self::Counter { prefix, suffix, width, base } => next
                .strip_prefix(prefix)
                .and_then(|s| s.strip_suffix(suffix))
                .is_some_and(|s| s.len() == *width && s.bytes().all(|b| b.is_ascii_digit()) && s.parse::<u32>().ok() == base.checked_add(delta as u32)),
        }
    }
}

/// Return only a preview covering more source than a normal bounded read.
/// The caller has already established the same file's first unseen line.
pub(super) fn preview(content: &str, unseen: usize, stop: &CancellationToken) -> Outcome<Option<String>> {
    const RESERVE: usize = 80;
    let mut lines = content.lines().enumerate().peekable();
    let mut rows = 0;
    let mut out = String::new();
    let mut saved = false;
    while let Some((index, first)) = lines.next() {
        check(stop)?;
        let start = index + 1;
        let head = format!("{start}: {first}\n");
        if rows == ROWS || out.len() + head.len() + RESERVE > BYTES {
            if !saved || start <= unseen {
                return Ok(None);
            }
            out.push_str(&format!("[Output truncated. Continue reading with offset {start}.]"));
            return Ok(Some(out));
        }
        out.push_str(&head);
        rows += 1;
        if rows + 2 > ROWS {
            continue;
        }
        let Some(pattern) = lines.peek().and_then(|(_, next)| Pattern::start(first, next)) else { continue };
        let mut probe = lines.clone();
        let mut count = 1;
        let mut last = first;
        while let Some((_, next)) = probe.next_if(|(_, next)| pattern.matches(next, count)) {
            if count.is_multiple_of(256) {
                check(stop)?;
            }
            count += 1;
            last = next;
        }
        if count < 8 {
            continue;
        }
        let end = index + count;
        let rule = match pattern {
            Pattern::Same(_) => "identical",
            Pattern::Counter { .. } => "identical except for one decimal counter increasing by 1 per line",
        };
        let block = format!("[Lines {}–{} omitted, {rule}. Read with offset {} and limit to expand.]\n{end}: {last}\n", start + 1, end - 1, start + 1);
        // Keep the exact prefix if this would cost more or run out of room.
        if block.len() >= (count - 1) * head.len() || out.len() + block.len() + RESERVE > BYTES {
            // A near-full buffer may be followed by a very long run. Do
            // not scan it repeatedly if its compressed block cannot fit.
            if out.len() + block.len() + RESERVE > BYTES && count >= 32 {
                return Ok(None);
            }
            continue;
        }
        rows += 2;
        out.push_str(&block);
        saved = true;
        lines = probe;
    }
    Ok(saved.then_some(out))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn one_fixed_width_field_only() {
        let counter = Pattern::start("🍉 job 01 item 0099 ok", "🍉 job 01 item 0100 ok").unwrap();
        assert!(counter.matches("🍉 job 01 item 0101 ok", 2));
        for line in [
            "🍉 job 01 item 0102 ok",
            "🍉 job 02 item 0101 ok",
            "🍉 job 01 item 101 ok",
            "🍉 job 01 item +101 ok",
            "🍉 job 01 item 0101 OK",
            "🍉 job 01 item 0101  ok",
            "🍉 job 01 item 0101 fail",
        ] {
            assert!(!counter.matches(line, 2), "{line}");
        }
        for (a, b) in [
            ("x 1.22 ok", "x 1.23 ok"),
            ("v1 ok", "v2 ok"),
            ("x 42 ok", "x 44 ok"),
            ("x 42 ok", "x 41 ok"),
            ("A 42 d", "B 43 d"),
            ("x -42 ok", "x -43 ok"),
            ("x ９ x", "x ０ x"),
        ] {
            assert!(Pattern::start(a, b).is_none(), "{a}");
        }
    }

    #[test]
    fn an_irregular_log_keeps_continuation_and_stop_boundaries() {
        let stop = CancellationToken::new();
        let tail = (1..=4000).map(|i| format!("Record {} with timestamp {}\n", i * 9, i * 19)).collect::<String>();
        assert!(preview(&tail, 500, &stop).unwrap().is_none());
        let log = "ready\n".repeat(1000) + &tail;
        let shown = preview(&log, 501, &stop).unwrap().unwrap();
        assert!(shown.len() <= BYTES && shown.lines().count() <= ROWS + 1);
        let next = shown
            .lines()
            .last()
            .unwrap()
            .strip_prefix("[Output truncated. Continue reading with offset ")
            .unwrap()
            .strip_suffix(".]")
            .unwrap()
            .parse::<usize>()
            .unwrap();
        assert!(next > 1001);
        assert!(shown.contains(&format!("{}: Record {} with timestamp {}\n", next - 1, (next - 1001) * 9, (next - 1001) * 19)));
        stop.cancel();
        assert!(preview(&log, 501, &stop).is_err());
    }
}
