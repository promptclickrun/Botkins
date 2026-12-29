//! Project disjoint line selections, without concatenating distant lines as
//! if they were adjacent. The file is opened once by the confined reader.
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fmt::Write;
use tokio_util::sync::CancellationToken;

use super::check;
use crate::{
    caps::{READ_HARD_MAX_BYTES, READ_HARD_MAX_LINES},
    failure::{Failure, Outcome},
};

const MAX_RANGES: usize = 12;
pub(super) type Selection = Vec<(usize, usize)>;

pub(super) fn schema() -> Value {
    let line = json!({"type":"integer","minimum":1});
    json!({"type":"array","minItems":1,"maxItems":MAX_RANGES,"description":"Inclusive line ranges. Omit offset and limit. Up to 2000 distinct lines.",
        "items":{"type":"object","properties":{"start":line,"end":line},"required":["start","end"],"additionalProperties":false}})
}

pub(super) fn parse(args: &Value, max: usize) -> Outcome<Selection> {
    let bad = || Failure::new("Use one to twelve ranges of positive line numbers with start <= end. Omit offset and limit.");
    let values = args["ranges"].as_array().ok_or_else(bad)?;
    if values.is_empty() || values.len() > MAX_RANGES || args.get("offset").is_some() || args.get("limit").is_some() {
        return Err(bad());
    }
    let mut ranges = Vec::with_capacity(values.len());
    for row in values {
        let line = |key: &str| row[key].as_u64().filter(|n| *n > 0 && *n <= max as u64).map(|n| n as usize).ok_or_else(bad);
        let (start, end) = (line("start")?, line("end")?);
        if start > end || row.as_object().is_none_or(|o| o.len() != 2) {
            return Err(bad());
        }
        ranges.push((start, end));
    }
    ranges.sort_unstable();
    let mut merged = Selection::new();
    for (start, end) in ranges {
        if let Some(last) = merged.last_mut()
            && start <= last.1 + 1
        {
            last.1 = last.1.max(end)
        } else {
            merged.push((start, end))
        }
    }
    if merged.iter().map(|(a, b)| b - a + 1).sum::<usize>() > READ_HARD_MAX_LINES {
        return Err(Failure::new("Select at most 2000 distinct lines per read."));
    }
    Ok(merged)
}

pub(super) fn project(path: &str, content: &str, requested: &Selection, stop: &CancellationToken) -> Outcome<String> {
    let mut groups = vec![Vec::new(); requested.len()];
    let mut total = 0;
    let mut index = 0;
    for line in content.lines() {
        if total % 256 == 0 {
            check(stop)?
        }
        total += 1;
        while index < requested.len() && total > requested[index].1 {
            index += 1
        }
        if index < requested.len() && total >= requested[index].0 {
            groups[index].push((total, line))
        }
    }
    let mut out = String::new();
    // Give the later regions a share even when the first one is huge.
    let mut budget = READ_HARD_MAX_BYTES.saturating_sub(2304 + path.len() * 2);
    let mut shown = Selection::new();
    let mut omitted = Selection::new();
    let mut truncated = false;
    let mut cursor = 1;
    for (at, lines) in groups.iter().enumerate() {
        check(stop)?;
        let mut room = budget / (groups.len() - at);
        let mut kept = 0;
        for &(n, line) in lines {
            let cost = line.len() + n.ilog10() as usize + 4;
            if cost > room {
                truncated = true;
                break;
            }
            writeln!(out, "{n}: {line}").unwrap();
            room -= cost;
            budget -= cost;
            kept += 1;
        }
        if kept > 0 {
            let first = lines[0].0;
            let last = lines[kept - 1].0;
            if cursor < first {
                omitted.push((cursor, first - 1))
            }
            shown.push((first, last));
            cursor = last + 1;
        }
    }
    if cursor <= total {
        omitted.push((cursor, total))
    }
    let git_header = format!("blob {}\0", content.len());
    let mut header = json!({"path":path,"lineCount":total,"shown":shown,"omitted":omitted,"truncated":truncated,
        "sourceVersion":hex::encode(Sha256::digest(content.as_bytes())),
        "_blob1":hex::encode(sha1::Sha1::new().chain_update(&git_header).chain_update(content).finalize()),
        "_blob256":hex::encode(Sha256::new().chain_update(&git_header).chain_update(content).finalize())});
    if requested.last().is_some_and(|range| range.1 > total) {
        header["pastEnd"] = true.into()
    }
    if !omitted.is_empty() {
        header["expand"] = json!("Read the omitted line ranges with ranges or offset and limit.")
    }
    if truncated {
        header["truncation"] = json!("A requested region exceeded the byte limit. Request fewer lines.")
    }
    Ok(format!("{header}\n{out}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn intervals_merge_without_repeating_a_line_or_hiding_a_gap() {
        let selected = parse(&json!({"ranges":[{"start":6,"end":6},{"start":2,"end":3},{"start":3,"end":4}]}), 100).unwrap();
        assert_eq!(selected, vec![(2, 4), (6, 6)]);
        let result = project("src/lib.rs", "a\nb\nc\nd\ne\nf\ng", &selected, &CancellationToken::new()).unwrap();
        let (meta, lines) = result.split_once('\n').unwrap();
        assert_eq!(lines, "2: b\n3: c\n4: d\n6: f\n");
        assert_eq!(serde_json::from_str::<Value>(meta).unwrap()["omitted"], json!([[1, 1], [5, 5], [7, 7]]));
    }
}
