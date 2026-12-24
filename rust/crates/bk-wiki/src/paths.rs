//! How a find ranks paths, and how a folder's entries are put in order. Follows
//! mobile/link-host/workspace-paths.mjs, which the phone's demo computer shares.
//!
//! The ranking is after T3 Code's project file picker (MIT): a name or path that holds the query,
//! else its letters in order.

use std::{cmp::Ordering, collections::HashSet, sync::OnceLock};

use icu_collator::{
    Collator, CollatorBorrowed, CollatorPreferences,
    options::{CollatorOptions, Strength},
    preferences::CollationNumericOrdering,
};

/// The most entries one folder lists; `omitted` counts the rest.
pub const MAX_LIST_ENTRIES: usize = 2000;
/// The results of a find when the caller names no limit, and the most it may ask for.
pub const DEFAULT_FIND_RESULTS: usize = 50;
pub const MAX_FIND_RESULTS: usize = 200;
/// The most files one find looks at, and how many folders deep its walk goes.
pub const MAX_FIND_SCAN: usize = 50_000;
pub const MAX_FIND_DEPTH: usize = 12;

/// `a.localeCompare(b)` of `new Intl.Collator(undefined, { numeric: true, sensitivity: "base" })`.
fn natural(a: &str, b: &str) -> Ordering {
    static COLLATOR: OnceLock<CollatorBorrowed<'static>> = OnceLock::new();
    COLLATOR
        .get_or_init(|| {
            let mut preferences = CollatorPreferences::default();
            preferences.numeric_ordering = Some(CollationNumericOrdering::True);
            let mut options = CollatorOptions::default();
            options.strength = Some(Strength::Primary);
            Collator::try_new(preferences, options).expect("the compiled-in collation data loads")
        })
        .compare(a, b)
}

/// JavaScript's `<` on two strings: by UTF-16 code units.
pub fn units(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// Folders first, then names in natural order ("a2" before "a10"), case aside.
pub fn by_folder_then_name(a: (bool, &str), b: (bool, &str)) -> Ordering {
    let kind = match (a.0, b.0) {
        (true, false) => Ordering::Less,
        (false, true) => Ordering::Greater,
        _ => Ordering::Equal,
    };
    kind.then_with(|| natural(a.1, b.1)).then_with(|| units(a.1, b.1))
}

/// Where a page that starts after `after` begins in rows sorted by [`by_folder_then_name`]: the
/// first row past it, whether or not `after` is still there.
pub fn first_after(rows: &[(bool, &str)], after: (bool, &str)) -> usize {
    rows.partition_point(|row| by_folder_then_name(*row, after) != Ordering::Greater)
}

fn last_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

fn index_of(text: &[u16], needle: &[u16], from: usize) -> Option<usize> {
    if needle.is_empty() {
        return Some(from.min(text.len()));
    }
    (from..text.len().saturating_sub(needle.len() - 1)).find(|at| text[*at..].starts_with(needle))
}

/// How many letters lie between the query's letters, in order, in `text`; none when they aren't all there.
fn gaps(query: &str, text: &[u16]) -> Option<usize> {
    let mut at: Option<usize> = None;
    let mut gap = 0;
    for letter in query.chars() {
        let mut unit = [0u16; 2];
        let letter: &[u16] = letter.encode_utf16(&mut unit);
        let next = index_of(text, letter, at.map_or(0, |at| at + 1))?;
        if let Some(at) = at {
            gap += next - at - 1;
        }
        at = Some(next);
    }
    Some(gap)
}

fn utf16(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

/// How well a query names a path, higher is better, or none for no match. Case and spaces aside:
/// the name itself, then a name that starts with it, then a name that holds it, then a path that
/// holds it (a query with "/" in it is matched against the path), then the name's letters in order,
/// then the path's. Shorter wins within each.
pub fn name_score(query: &str, path: &str) -> Option<i64> {
    let lowered = query.to_lowercase();
    let squeezed: String = lowered.chars().filter(|letter| !bk_base::js::is_space(*letter)).collect();
    let q = squeezed.strip_prefix("./").unwrap_or(&squeezed);
    if q.is_empty() || path.is_empty() {
        return None;
    }
    let lower = path.to_lowercase();
    let name = last_name(&lower);
    let (qu, pu, nu) = (utf16(q), utf16(&lower), utf16(name));
    let bounded = |value: usize, most: usize| value.min(most) as i64;
    if !q.contains('/') {
        if nu == qu {
            return Some(10_000);
        }
        if nu.starts_with(&qu) {
            return Some(8000 - bounded(nu.len(), 999));
        }
        if let Some(in_name) = index_of(&nu, &qu, 0) {
            return Some(6000 - bounded(in_name * 10 + nu.len(), 1999));
        }
    }
    if index_of(&pu, &qu, 0).is_some() {
        return Some(4000 - bounded(pu.len(), 1999));
    }
    if !q.contains('/')
        && let Some(gap) = gaps(q, &nu)
    {
        return Some(2000 - bounded(gap * 10 + nu.len(), 999));
    }
    let gap = gaps(q, &pu)?;
    Some(1000 - bounded(gap + pu.len() / 10, 999))
}

/// A match: its name, the path it was found by and whether it is a folder.
pub struct Match {
    pub name: String,
    pub path: String,
    pub folder: bool,
}

/// The candidates (path, is a folder) that match, best first, at most `limit`, and whether more
/// matched. Ties go to the shorter path, then to the path in order.
pub fn rank_found(query: &str, candidates: &[(String, bool)], limit: usize) -> (Vec<Match>, bool) {
    let mut scored: Vec<(i64, &(String, bool))> =
        candidates.iter().filter_map(|candidate| name_score(query, &candidate.0).map(|score| (score, candidate))).collect();
    scored.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| a.1.0.encode_utf16().count().cmp(&b.1.0.encode_utf16().count()))
            .then_with(|| if a.1.0 == b.1.0 { Ordering::Equal } else { units(&a.1.0, &b.1.0) })
    });
    let more = scored.len() > limit;
    let items =
        scored.into_iter().take(limit).map(|(_, (path, folder))| Match { name: last_name(path).to_owned(), path: path.clone(), folder: *folder }).collect();
    (items, more)
}

/// The folders on the way to each path ("a/b/c.ts" gives "a" and "a/b"), each once, so a find names folders too.
pub fn folders_of(paths: &[String]) -> Vec<String> {
    let mut seen: HashSet<&str> = HashSet::new();
    let mut out = Vec::new();
    for path in paths {
        for (at, _) in path.match_indices('/') {
            if at == 0 {
                break;
            }
            if seen.insert(&path[..at]) {
                out.push(path[..at].to_owned());
            }
        }
    }
    out
}
