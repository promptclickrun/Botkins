//! The rules a review's edit of a profile file is held to, and how one of its lines is found and
//! taken back again.
//!
//! Follows the profile helpers of `hill-climber.mjs`: `profileDelta`, `profileRefusal`,
//! `profileUndoLine`, `profileUndoResult`, `netAddition`, `crossFileDuplicate`.

use std::{collections::HashMap, sync::LazyLock};

use bk_base::{Json, Value, js, json::json};
use fancy_regex::Regex;
use sha2::{Digest, Sha256};

use crate::{
    jsre::{re, test},
    scoring::target_key,
    text::{clip, display, fold, scrub},
};

/// Lines each file may hold when nobody watches. The files a review edits, in this order.
pub const BUDGET: [(&str, usize); 4] = [("AGENTS.md", 60), ("USER.md", 40), ("TOOLS.md", 40), ("PROACTIVE_PREFERENCES.md", 60)];

/// The files a review edits and reads to keep from duplicating a line: memory is read beside them.
pub const REVIEW_FILES: [&str; 4] = ["AGENTS.md", "USER.md", "TOOLS.md", "PROACTIVE_PREFERENCES.md"];

/// Why an owner's Undo can't go ahead, in plain words.
pub const UNDO_CHANGED: &str = "This was changed again since, so Botkins left it as it is. Edit it by hand if you still want it gone.";
pub const UNDO_UNVERIFIED: &str = "Botkins can't confirm exactly what this change added, so it won't remove anything for you.";
pub const UNDO_UNAVAILABLE: &str = "Learning history isn't available on this computer yet.";
pub const UNCERTAIN_UNDO: &str = "Cannot safely undo this profile change. Leave the file unchanged and use hill_verdict kept with a note explaining why.";

static PROACTIVE_RULE: LazyLock<Regex> = LazyLock::new(|| {
    re(
        r"\b(proactive(ly)?|notifications?|alerts? (about|for|on|when)|(stop|never|don'?t|do not|always|only) (tell|telling|alert|alerting|notify|notifying|ping|pinging|remind|reminding) me|tell me about|bring(ing)? (it |this |that |them )?up)\b",
        "i",
    )
});

/// Whether a line a review adds is a proactive rule (PROACTIVE_PREFERENCES.md's) rather than a
/// working habit: a rule about what the bot tells the person on its own.
pub fn proactive_rule(line: &str) -> bool {
    test(&PROACTIVE_RULE, &fold(line))
}

fn budget_of(file: &str) -> Option<usize> {
    BUDGET.iter().find(|(name, _)| *name == file).map(|(_, lines)| *lines)
}

/// `line.replace(/^[-*+]\s+/, "")`.
pub fn without_bullet(line: &str) -> &str {
    let mut chars = line.chars();
    if matches!(chars.next(), Some('-' | '*' | '+')) {
        let rest = &line[1..];
        let trimmed = js::trim_start(rest);
        if trimmed.len() < rest.len() {
            return trimmed;
        }
    }
    line
}

/// The lines of a file that say something. Markdown indentation and spacing are kept.
pub fn profile_lines(text: &str) -> Vec<String> {
    text.split('\n').map(|line| line.strip_suffix('\r').unwrap_or(line)).filter(|line| !js::trim(line).is_empty()).map(str::to_owned).collect()
}

/// `scrub(clip(text, 600))`.
pub fn display_change(text: &str) -> String {
    scrub(&clip(text, 600))
}

/// Normalized non-heading bullet/line text for cross-file duplicate checks.
pub fn entry_lines(text: &str) -> Vec<String> {
    text.split('\n')
        .map(js::trim)
        .filter(|line| !line.is_empty() && !is_heading(line))
        .map(|line| fold(strip_marker(line)))
        .filter(|line| !line.is_empty())
        .collect()
}

/// `/^#+\s/`.
fn is_heading(line: &str) -> bool {
    let rest = line.trim_start_matches('#');
    rest.len() < line.len() && rest.chars().next().is_some_and(js::is_space)
}

/// `line.replace(/^[-*]\s+/, "")`.
fn strip_marker(line: &str) -> &str {
    match line.chars().next() {
        Some('-' | '*') if line.len() > 1 && js::is_space(line[1..].chars().next().unwrap_or('x')) => js::trim_start(&line[1..]),
        _ => line,
    }
}

/// Where a line a review adds is already stored: the file and the line.
pub struct Duplicate {
    pub file: String,
    pub line: String,
}

/// Whether any newly added line for `target` already exists verbatim (after folding and stripping
/// list markers) in another file among memory and the profile files a review edits.
pub fn cross_file_duplicate(target: &str, new_lines: &str, existing: &[(String, String)]) -> Option<Duplicate> {
    let incoming = entry_lines(new_lines);
    if incoming.is_empty() {
        return None;
    }
    for (file, content) in existing {
        if file == target || content.is_empty() {
            continue;
        }
        let there: std::collections::HashSet<String> = entry_lines(content).into_iter().collect();
        if let Some(hit) = incoming.iter().find(|line| there.contains(*line)) {
            return Some(Duplicate { file: file.clone(), line: hit.clone() });
        }
    }
    None
}

/// Whether `change` is one line new from `base` to `last`: absent before, exactly once after.
pub fn net_addition(base: Option<&str>, last: Option<&str>, change: &str) -> bool {
    let (Some(base), Some(last)) = (base, last) else { return false };
    let body = without_bullet(js::trim(change));
    if body.is_empty() {
        return false;
    }
    let count = |text: &str| text.split('\n').filter(|line| without_bullet(js::trim(line)) == body).count();
    count(base) == 0 && count(last) == 1
}

/// Identifies a line of a change, and nothing a clipped display label could stand for.
pub fn profile_line_hash(change: &Value, line: &str) -> String {
    let key = json!([change.at("bot"), change.at("id"), target_key(change.at("target")), line]);
    hex(&Sha256::digest(js::stringify(&key).as_bytes()))
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// A line of a file as it was read, with how many times: the highest count seen in any one read.
#[derive(Clone, Debug, Default)]
pub struct Seen(Vec<(String, usize)>);

impl Seen {
    pub fn get(&self, line: &str) -> Option<usize> {
        self.0.iter().find(|(seen, _)| seen == line).map(|(_, count)| *count)
    }

    pub fn has(&self, line: &str) -> bool {
        self.get(line).is_some()
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// Keeps the highest count observed.
    pub fn note(&mut self, line: &str, count: usize) {
        match self.0.iter_mut().find(|(seen, _)| seen == line) {
            Some((_, kept)) => *kept = (*kept).max(count),
            None => self.0.push((line.to_owned(), count)),
        }
    }

    pub fn keys(&self) -> impl Iterator<Item = &str> {
        self.0.iter().map(|(line, _)| line.as_str())
    }
}

/// How many times each line is there.
pub fn line_counts(lines: &[String]) -> HashMap<String, usize> {
    let mut counts = HashMap::new();
    for line in lines {
        *counts.entry(line.clone()).or_insert(0) += 1;
    }
    counts
}

/// `lines` that `against` doesn't hold: by count, so one logged undo cannot remove two identical lines.
fn unmatched(lines: &[String], against: &[String]) -> Vec<String> {
    let mut counts = line_counts(against);
    lines
        .iter()
        .filter(|line| match counts.get_mut(*line) {
            Some(n) if *n > 0 => {
                *n -= 1;
                false
            }
            _ => true,
        })
        .cloned()
        .collect()
}

/// What a replacement of a file's text adds and takes away.
#[derive(Clone, Debug)]
pub struct Delta {
    pub before: String,
    pub after: String,
    pub current: Vec<String>,
    pub proposed: Vec<String>,
    pub added: Vec<String>,
    pub removed: Vec<String>,
}

pub fn profile_delta(before: &str, after: &str) -> Delta {
    let current = profile_lines(before);
    let proposed = profile_lines(after);
    Delta {
        before: before.to_owned(),
        after: after.to_owned(),
        added: unmatched(&proposed, &current),
        removed: unmatched(&current, &proposed),
        current,
        proposed,
    }
}

/// Deleting any matching occurrence must leave the same document. Only an uninterrupted run of
/// identical rows qualifies. Blank lines and line endings are kept.
pub fn profile_undo_result(before: &str, line: &str) -> Option<String> {
    let mut rows: Vec<&str> = before.split_inclusive('\n').collect();
    let bare = |row: &str| row.strip_suffix('\n').map(|row| row.strip_suffix('\r').unwrap_or(row)).unwrap_or(row).to_owned();
    let mut first: Option<usize> = None;
    for (at, row) in rows.iter().enumerate() {
        if bare(row) != line {
            continue;
        }
        let Some(start) = first else {
            first = Some(at);
            continue;
        };
        // A gap creates two different survivors.
        if rows[at - 1] != rows[start] {
            return None;
        }
        // Mixed line endings.
        if *row != rows[start] && *row != line {
            return None;
        }
    }
    rows.remove(first?);
    Some(rows.concat())
}

/// Resolves the trial text, not its position. Nothing means the owner already removed it; an error
/// is the uncertain case, with its sentence.
pub fn profile_undo_line(change: &Value, lines: &[String], ledger: &[Value], seen: Option<&Seen>) -> Result<Option<String>, &'static str> {
    if change.has("profileIdentity") {
        let identity = change.at("profileIdentity");
        let hash = identity.at("hash");
        let copies = bk_base::json::whole(identity.at("copies")).filter(|copies| *copies >= 1);
        let is_hash = |value: &Value| value.as_str().is_some_and(|hash| hash.len() == 64 && hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));
        if !is_hash(hash) || copies.is_none() {
            return Err(UNCERTAIN_UNDO);
        }
        let (hash, copies) = (hash.as_str().unwrap_or_default(), copies.unwrap_or(1) as usize);
        let matched: Vec<&String> = lines.iter().filter(|line| profile_line_hash(change, line) == hash).collect();
        // If a copy disappeared, the remaining identical lines could all belong to the owner.
        if let Some(first) = matched.first()
            && matched.len() < copies.max(seen.and_then(|seen| seen.get(first)).unwrap_or(0))
        {
            return Err(UNCERTAIN_UNDO);
        }
        // A marker-only edit can veto an absence verdict. It never authorizes a removal.
        let body_hash = identity.text("bodyHash").unwrap_or(hash);
        if matched.is_empty() && lines.iter().any(|line| profile_line_hash(change, without_bullet(line)) == body_hash) {
            return Err(UNCERTAIN_UNDO);
        }
        return Ok(matched.first().map(|line| (*line).clone()));
    }
    let label = match change.at("change") {
        Value::String(label) if !label.is_empty() => label.as_str(),
        _ => return Err(UNCERTAIN_UNDO),
    };
    if js::len(label) >= 600 || label.contains("[redacted]") {
        return Err(UNCERTAIN_UNDO);
    }
    // Normalization can rule out a legacy undo, but can never authorize one. Compare the body
    // before clipping so a missing list marker doesn't consume two characters of the old label.
    let body = without_bullet(label);
    let resembles = |line: &str| display_change(without_bullet(js::trim(line))) == body;
    let candidates: Vec<&String> = lines.iter().filter(|line| resembles(line)).collect();
    let Some(candidate) = candidates.first().copied() else { return Ok(None) };
    let literal = candidates.iter().all(|line| line.as_str() == label);
    let missing_bullet = body == label && candidates.len() == 1 && *candidate == format!("- {label}");
    if !literal && !missing_bullet {
        return Err(UNCERTAIN_UNDO);
    }
    // A lone match is still unsafe if it was kept or if we saw the person replace the original.
    let file = target_key(change.at("target"));
    if ledger.iter().any(|kept| {
        kept.text("verdict") == Some("kept") && target_key(kept.at("target")) == file && kept.text("change").is_some_and(|text| without_bullet(text) == body)
    }) {
        return Err(UNCERTAIN_UNDO);
    }
    if let Some(seen) = seen {
        if (missing_bullet && !seen.has(candidate)) || seen.get(candidate).is_some_and(|count| count > candidates.len()) {
            return Err(UNCERTAIN_UNDO);
        }
        if seen.keys().any(|line| line != candidate && resembles(line)) {
            return Err(UNCERTAIN_UNDO);
        }
    }
    Ok(Some(candidate.clone()))
}

/// Why this replacement of a file is refused, or nothing.
pub fn profile_refusal(file: &str, delta: &Delta, undo_lines: &[String], existing: Option<&[(String, String)]>, seen: Option<&Seen>) -> Option<String> {
    let Some(budget) = budget_of(file) else {
        let names: Vec<&str> = BUDGET.iter().map(|(name, _)| *name).collect();
        return Some(format!("Only {} may change with nobody watching. Propose {file} changes to the person (hill_propose).", names.join(", ")));
    };
    if delta.proposed.len() > budget {
        return Some(format!(
            "{file} would have {} lines, over its budget of {budget}. Merge or cut first, with the person (hill_propose).",
            delta.proposed.len()
        ));
    }
    if file == "AGENTS.md" && delta.added.iter().any(|line| !is_heading(js::trim(line)) && proactive_rule(line)) {
        return Some("That is a rule about what you tell the person on your own: it goes in PROACTIVE_PREFERENCES.md (under Tell me about, Never tell me about, When or How), not AGENTS.md.".into());
    }
    if !unmatched(&delta.removed, undo_lines).is_empty() {
        return Some("That would remove lines Hill Climber did not add or is not reverting. Propose it to the person instead (hill_propose).".into());
    }
    if let Some(first) = delta.removed.first() {
        let Some(expected) = profile_undo_result(&delta.before, first) else { return Some(UNCERTAIN_UNDO.into()) };
        if delta.after != expected {
            return Some(format!("Only undo the scored line in {file}. Leave all other lines in place."));
        }
    }
    if let Some(seen) = seen.filter(|seen| !seen.is_empty())
        && !delta.added.is_empty()
    {
        let counts = line_counts(&delta.current);
        if delta.added.iter().any(|line| counts.get(line).copied().unwrap_or(0) < seen.get(line).unwrap_or(0)) {
            return Some("That would restore a line removed since profile_read. Leave it out of the full file text.".into());
        }
    }
    if let Some(existing) = existing {
        let before: std::collections::HashSet<String> = entry_lines(&delta.current.join("\n")).into_iter().collect();
        let fresh: Vec<String> = delta.added.iter().filter(|line| !before.contains(&fold(without_bullet(js::trim(line))))).cloned().collect();
        if let Some(dup) = cross_file_duplicate(file, &fresh.join("\n"), existing) {
            return Some(format!("That line is already stored in {}. Do not duplicate entries across memory and your profile files.", dup.file));
        }
    }
    None
}

/// The tool and promotion both check the actual replacement, never the caller's `previous`.
pub fn unattended_write(file: &str, before: &str, after: &str, undo_lines: &[String], existing: Option<&[(String, String)]>) -> Option<String> {
    profile_refusal(file, &profile_delta(before, after), undo_lines, existing, None)
}

/// The line a review added, among those it added, for a change that names it.
pub fn added_profile_line(additions: Option<&[String]>, change: &str) -> Option<String> {
    let additions = additions?;
    let exact = change.strip_suffix('\n').map(|rest| rest.strip_suffix('\r').unwrap_or(rest)).unwrap_or(change);
    if additions.iter().any(|line| line == exact) {
        return Some(exact.to_owned());
    }
    // Older callers can omit a list marker. Bind the actual addition only if there is one possible line.
    let label = js::trim(change);
    let found: Vec<&String> = additions.iter().filter(|line| js::trim(line) == label || without_bullet(js::trim(line)) == label).collect();
    (found.len() == 1).then(|| found[0].clone())
}

/// `display` of a change's own text, for callers that hold a value.
pub fn change_text(change: &Value) -> String {
    display(change.at("change"))
}
