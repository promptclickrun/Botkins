//! An opt-in sample of dense, repetitive logs. A dictionary preserves each
//! value from the original preview. Only rows beyond it may be omitted.
//! A change to anything except an opaque field creates a different pattern.
use std::collections::{HashMap, HashSet};

use super::check;
use crate::{
    caps::{READ_DEFAULT_MAX_BYTES as BYTES, READ_DEFAULT_MAX_LINES as ROWS},
    failure::Outcome,
};
use tokio_util::sync::CancellationToken;

const MIN_IDS: usize = 16;
const MAX_RARE: usize = 32;

#[derive(Clone, Copy, Eq, Hash, PartialEq)]
struct Pattern<'a> {
    prefix: &'a str,
    suffix: &'a str,
    width: usize,
}

fn split(line: &str) -> Option<(Pattern<'_>, &str)> {
    // A single standalone hex field, surrounded by literal text. Keep
    // punctuation, repeated spaces and numbers in the pattern verbatim.
    if line.len() > 256 || !line.chars().all(|c| c.is_alphanumeric() || " ._-=".contains(c)) {
        return None;
    }
    let mut at = 0;
    let mut found = None;
    for word in line.split(' ') {
        if (16..=128).contains(&word.len()) && word.bytes().all(|c| c.is_ascii_hexdigit()) {
            let prefix = &line[..at];
            let suffix = &line[at + word.len()..];
            if found.is_some()
                || !word.contains(|c: char| c.is_ascii_digit())
                || !word.contains(|c: char| c.is_ascii_alphabetic())
                || prefix.len() + suffix.len() < 12
                || !prefix.contains(char::is_alphabetic)
                || !suffix.contains(char::is_alphabetic)
            {
                return None;
            }
            found = Some((Pattern { prefix, suffix, width: word.len() }, word));
        }
        at += word.len() + 1;
    }
    found
}

struct Series<'a> {
    pattern: Pattern<'a>,
    distinct: HashSet<&'a str>,
    first: usize,
    last: usize,
    count: usize,
}

impl Series<'_> {
    fn frequent(&self) -> bool {
        self.count >= 24 && self.distinct.len() >= MIN_IDS
    }
}

pub(super) fn preview(content: &str, unseen: usize, stop: &CancellationToken) -> Outcome<Option<String>> {
    check(stop)?;
    let mut keys = HashMap::new();
    let mut groups = Vec::new();
    let mut rows = Vec::new();
    let mut rare = 0;
    for (at, line) in content.lines().enumerate() {
        if at % 64 == 0 {
            check(stop)?;
        }
        // Bound index memory independently of the input byte cap and
        // decline ambiguous rows that could look like dictionary entries.
        if at >= 32768 || line.len() > 2048 || line.starts_with('@') || line.contains(char::is_control) {
            return Ok(None);
        }
        let key = if let Some((pattern, id)) = split(line) {
            let index = *keys.entry(pattern).or_insert_with(|| {
                groups.push(Series { pattern, distinct: HashSet::new(), first: at, last: at, count: 0 });
                groups.len() - 1
            });
            if groups.len() > 64 {
                return Ok(None);
            }
            let group = &mut groups[index];
            group.count += 1;
            group.last = at;
            if group.distinct.len() < MIN_IDS {
                group.distinct.insert(id);
            }
            Some(index)
        } else {
            rare += 1;
            if rare > MAX_RARE {
                return Ok(None);
            }
            None
        };
        rows.push((line, key));
    }
    rare += groups.iter().filter(|g| !g.frequent()).map(|g| g.count).sum::<usize>();
    if rare == 0 || rare > MAX_RARE || rare * 20 > rows.len() || groups.iter().filter(|g| g.frequent()).count() > 32 {
        return Ok(None);
    }

    let mut out =
        String::from("[Output truncated. Partial log. For @N ID rows, replace {id} in template @N with ID. Read with offset and limit for exact lines.]\n");
    for (key, group) in groups.iter().enumerate().filter(|(_, g)| g.frequent()) {
        let Pattern { prefix, suffix, .. } = group.pattern;
        out.push_str(&format!("[@{key}: {prefix}{{id}}{suffix}]\n"));
    }
    let mut next = 1;
    let mut extra = false;
    for (at, (line, key)) in rows.iter().enumerate() {
        if at % 64 == 0 {
            check(stop)?;
        }
        let number = at + 1;
        let series = key.filter(|&index| groups[index].frequent());
        if let Some(index) = series {
            let group = &groups[index];
            if at != group.first && at != group.last {
                if number >= unseen {
                    continue;
                }
                let start = group.pattern.prefix.len();
                let id = &line[start..start + group.pattern.width];
                out.push_str(&format!("{number}: @{index} {id}\n"));
                next = number + 1;
                continue;
            }
        } else if number >= unseen {
            extra = true;
        }
        if number > next {
            out.push_str(&format!("[Lines {next}–{} omitted. Read with offset {next}.]\n", number - 1));
        }
        out.push_str(&format!("{number}: {line}\n"));
        next = number + 1;
        if out.len() > BYTES {
            return Ok(None);
        }
    }
    check(stop)?;
    Ok((extra && out.len() <= BYTES && out.lines().count() <= ROWS).then_some(out))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn transcript() -> Vec<String> {
        let mut log = (0..3000).map(|i| format!("Request  aab2{i:022x} queued on host {}", i % 7)).collect::<Vec<_>>();
        log[31] = "cache update".into();
        log[1501] = "请求超时 😟".into();
        log[2404] = "Request  aab20000000000000000000032 failed on host 4".into();
        log
    }

    #[test]
    fn every_original_value_survives_and_gaps_are_explicit() {
        let stop = CancellationToken::new();
        let log = transcript();
        let shown = preview(&log.join("\r\n"), 312, &stop).unwrap().unwrap();
        assert!(shown.len() <= BYTES && shown.lines().count() <= ROWS && shown.starts_with("[Output truncated."));
        let mut patterns = HashMap::new();
        let mut next = 1usize;
        for row in shown.lines().skip(1) {
            if let Some(template) = row.strip_prefix("[@") {
                let (key, text) = template.strip_suffix(']').unwrap().split_once(": ").unwrap();
                assert!(patterns.insert(key, text).is_none());
            } else if let Some(skip) = row.strip_prefix("[Lines ") {
                let (first, last) = skip.split_once(' ').unwrap().0.split_once('–').unwrap();
                assert_eq!(first, next.to_string());
                assert!(next >= 312 && skip.ends_with(&format!("Read with offset {first}.]")));
                next = last.parse::<usize>().unwrap() + 1;
            } else {
                let (n, text) = row.split_once(": ").unwrap();
                assert_eq!(n, next.to_string());
                let expanded = match text.strip_prefix('@') {
                    Some(short) => {
                        let (key, id) = short.split_once(' ').unwrap();
                        patterns[key].replace("{id}", id)
                    }
                    None => text.to_owned(),
                };
                assert_eq!(expanded, log[next - 1]);
                next += 1;
            }
        }
        assert_eq!(next, log.len() + 1);
        assert!(shown.contains("32: cache update\n"));
        assert!(shown.contains("1502: 请求超时 😟\n"));
        assert!(shown.contains(&format!("2405: {}\n", log[2404])));
        stop.cancel();
        assert!(preview(&log.join("\n"), 312, &stop).is_err());
    }

    #[test]
    fn decline_if_dense_sampling_would_not_gain_evidence_or_remain_unambiguous() {
        let stop = CancellationToken::new();
        let mut log = transcript();
        assert!(preview(&log.join("\n"), 501, &stop).unwrap().is_none());
        for noise in ["@0 something", "oops\u{7}", &"x".repeat(2049)] {
            log[31] = noise.to_owned();
            assert!(preview(&log.join("\n"), 312, &stop).unwrap().is_none());
        }
        let mut log = transcript();
        for row in [1501, 2404] {
            log[row] = log[row - 7].clone();
        }
        assert!(preview(&log.join("\n"), 312, &stop).unwrap().is_none());
        for row in log.iter_mut().take(35) {
            *row = "trouble".into();
        }
        assert!(preview(&log.join("\n"), 2, &stop).unwrap().is_none());
        let mut uniform = "Request abcdef0011223344 done on host 5\n".repeat(2000);
        uniform.push_str("rare");
        assert!(preview(&uniform, 312, &stop).unwrap().is_none());
    }

    #[test]
    fn do_not_interpret_source_or_multiple_fields_as_a_log_template() {
        for row in [
            "return 1234567890abcdef + 1;",
            "let id = 1234567890abcdef as u32;",
            "Request 1234567890abcdef sent to 1234567890abcdef end",
            "Request abcdefabcdefabcd sent to service",
            "Request 1234567890012345 sent to service",
            "Request 12345678 done on host 5",
            "Request 1234567890abcdef",
            "Request 1234567890abcdef 3",
        ] {
            assert!(split(row).is_none(), "{row}");
        }
        let (pattern, id) = split("请求  abcde12345abcde12345 已通过").unwrap();
        assert_eq!(id, "abcde12345abcde12345");
        assert_eq!((pattern.prefix, pattern.suffix), ("请求  ", " 已通过"));
    }
}
