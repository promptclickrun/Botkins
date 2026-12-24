//! What a guest never learns: the folders of this computer. Of every path only the name at its end is
//! left. Follows `withoutFolders` in desktop/desktop/guests.mjs step for step. It holds back nowhere,
//! unlike the detector that makes paths into links, and reads code and link targets too.

use std::sync::LazyLock;

use bk_base::js;
use regex::Regex;

use crate::view::{SPACE, pattern};

/// The spaces a folder's name can hold.
const GAPS: [char; 3] = [' ', '\u{a0}', '\u{202f}'];
/// What no name in a path holds.
const ENDS_A_NAME: [char; 15] = ['\\', '/', '"', '`', '<', '>', '|', '*', '?', '“', '”', '\t', '\r', '\n', ' '];

fn name_end(text: &str, from: usize) -> usize {
    text[from..].find(|c| ENDS_A_NAME.contains(&c) || GAPS.contains(&c)).map_or(text.len(), |at| from + at)
}

fn past(text: &str, from: usize, over: &[char]) -> usize {
    text.len() - text[from..].trim_start_matches(over).len()
}

/// What a "/" is joined to when it starts no path: "and/or", "3/4", "./src", "$/hour".
fn joined(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '\u{c0}'..='\u{24f}' | '\u{370}'..='\u{4ff}') || "._~/\\%+&#$)]}-".contains(c)
}

/// Whether the quote or bracket that opened before a path closes after a place, on the same line.
/// Looked for once.
struct Closer<'a> {
    text: &'a str,
    mark: Option<char>,
    close: Option<Option<usize>>,
    end_of_line: Option<Option<usize>>,
}

impl Closer<'_> {
    fn closes(&mut self, after: usize) -> bool {
        let Some(mark) = self.mark else { return false };
        let next = |found: &mut Option<Option<usize>>, what: char| {
            let stale = match found {
                None => true,
                Some(at) => at.is_some_and(|at| at < after),
            };
            if stale {
                *found = Some(self.text[after..].find(what).map(|at| after + at));
            }
            found.flatten()
        };
        let close = next(&mut self.close, mark);
        let end_of_line = next(&mut self.end_of_line, '\n');
        close.is_some_and(|close| end_of_line.is_none_or(|end| end > close))
    }
}

/// Which of `( [ {` a byte opens, and which it closes.
fn opens(byte: u8) -> Option<usize> {
    b"([{".iter().position(|open| *open == byte)
}

fn shuts(byte: u8) -> Option<usize> {
    b")]}".iter().position(|shut| *shut == byte)
}

/// A word without what ends the sentence or the bracket it stands in: "plan.md)," is "plan.md",
/// "(v1.2)" stays.
fn bare(word: &str) -> &str {
    let mut spare = [0_isize; 3];
    for byte in word.bytes() {
        if let Some(which) = opens(byte) {
            spare[which] -= 1;
        }
        if let Some(which) = shuts(byte) {
            spare[which] += 1;
        }
    }
    let mut end = word.len();
    for (at, c) in word.char_indices().rev() {
        if !",;:.!?>\"'`’”".contains(c) {
            match u8::try_from(c).ok().and_then(shuts) {
                Some(which) if spare[which] > 0 => spare[which] -= 1,
                _ => break,
            }
        }
        end = at;
    }
    &word[..end]
}

/// Counts in `open` the brackets that stand open after `text`, line by line. Says whether one closes
/// there that was not opened in it and stands open `around`.
fn count(open: &mut [usize; 3], text: &str, around: Option<&[usize; 3]>) -> bool {
    for byte in text.bytes() {
        if byte == b'\n' {
            *open = [0; 3];
        }
        if let Some(which) = opens(byte) {
            open[which] += 1;
        }
        let Some(which) = shuts(byte) else { continue };
        if open[which] > 0 {
            open[which] -= 1;
        } else if around.is_some_and(|around| around[which] > 0) {
            return true;
        }
    }
    false
}

/// Where the folder name that starts at `from`, and has a space at `space`, ends: none when it goes
/// no further than that. `leaves` says whether a name runs on past the bracket the path stands in.
fn spaced_name(text: &str, from: usize, space: usize, windows: bool, closer: &mut Closer, folders: usize, leaves: &dyn Fn(usize) -> bool) -> Option<usize> {
    /// A folder's name with spaces in it: "Application Support", "Google Drive - Home".
    static TITLED: LazyLock<Regex> = LazyLock::new(|| pattern(r"^(?:[\p{Lu}\p{Lt}\p{N}(&+#_\[]|[-–—]$)"));
    /// What follows such a name ends in a file's name, so the words before it were a folder's.
    static FILE_NEXT: LazyLock<Regex> = LazyLock::new(|| {
        let part = r#"[^ \t\r\n\\/"`<>|*?]+"#;
        pattern(&format!(r"^[\\/](?:{part}(?: {part}){{0,2}}[\\/]){{0,6}}{part}\.[A-Za-z0-9]{{1,8}}(?:[^A-Za-z0-9]|\z)"))
    });
    // "run.sh input/data" is a file and what follows it, not a folder.
    let ext = bare(&text[from..space]).rsplit_once('.').map(|(_, ext)| ext);
    if !windows && ext.is_some_and(|ext| (1..=6).contains(&ext.len()) && ext.chars().all(|c| c.is_ascii_alphanumeric())) {
        return None;
    }
    let mut at = space;
    let mut titled = true;
    for words in 2..=8 {
        let start = past(text, at, &GAPS);
        let end = name_end(text, start);
        if start == at || end == start {
            return None;
        }
        titled &= TITLED.is_match(&text[start..end]);
        at = end;
        let separator = text[end..].chars().next().filter(|c| matches!(c, '/' | '\\'));
        let Some(separator) = separator else { continue };
        let name = &text[from..end];
        // No name runs on past the bracket that the whole path stands in.
        if leaves(end) {
            return None;
        }
        if windows || separator == '\\' {
            return Some(end);
        }
        // In quotes or code, below a folder or two, everything up to the next "/" is the folder's name.
        if folders >= 2 && !name.contains(" -") && !name.contains(" ~") && closer.closes(end) {
            return Some(end);
        }
        if [". ", ", ", "; ", ": ", "! ", "? "].iter().any(|stop| name.contains(stop)) {
            return None;
        }
        return (titled || (words <= 3 && FILE_NEXT.is_match(js::head(&text[end..], 300)))).then_some(end);
    }
    None
}

/// `text` with every path on this computer said by the name at its end.
pub(crate) fn without_folders(text: &str) -> String {
    static WEB: LazyLock<Regex> = LazyLock::new(|| {
        let rest = format!(r#"[^{SPACE}<>"'`]*"#);
        // A domain is looked for only where a word starts.
        pattern(&format!(
            r"(?i-u:https?|wss?|ftp|mailto|tel):{rest}|(?i-u:www)\.{rest}|(?:^|[^A-Za-z0-9.-])([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?::[0-9]+)?/{rest})"
        ))
    });
    /// Where a path starts: a file address (an editor's links too), a drive, a network share, a home
    /// folder, or the root.
    static ROOT: LazyLock<Regex> = LazyLock::new(|| {
        pattern(concat!(
            r"(?:(?i-u:file):|(?i-u:vscode(?:-insiders)?|vscodium|cursor|windsurf|zed)://(?i-u:file))[\\/]+",
            r"|(?:\$\{?(?i-u:HOME)\}?|%(?i-u:USERPROFILE)%)[\\/]+|(?i-u:[a-z]):[\\/]+|\\{2,}|~[\\/]+|/"
        ))
    });
    static MEDIA: LazyLock<Regex> = LazyLock::new(|| pattern(r#"MEDIA: ?["'`]?\z"#));
    let web: Vec<(usize, usize)> =
        WEB.captures_iter(text).filter_map(|found| found.get(1).or_else(|| found.get(0))).map(|found| (found.start(), found.end())).collect();
    let (mut out, mut done, mut next, mut seen) = (String::new(), 0, 0, 0);
    // The brackets that stand open before a path, on its line.
    let (mut around, mut counted) = ([0; 3], 0);
    while let Some(found) = ROOT.find_at(text, next) {
        let (at, root) = (found.start(), found.as_str());
        let before = text[..at].chars().next_back();
        let posix = root == "/";
        let share = root.starts_with('\\');
        // A candidate turned down takes nothing with it: the "A:/" in "MEDIA:/" still leaves the "/" to
        // be found. Nothing starts inside a run of backslashes, so a long one is passed over whole.
        next = at + if share { root.len() } else { 1 };
        while web.get(seen).is_some_and(|(_, to)| *to <= at) {
            seen += 1;
        }
        if web.get(seen).is_some_and(|(from, _)| *from <= at) {
            continue;
        }
        if posix {
            let lead = text[..at].trim_end_matches(['*', '_']).chars().next_back();
            // A compiler's "-I/usr/include" is a path all the same.
            let mut back = text[..at].chars().rev();
            let flag = back.next().is_some_and(|c| c.is_ascii_alphabetic())
                && back.next() == Some('-')
                && back.next().is_none_or(|c| !(c.is_ascii_alphanumeric() || c == '-'));
            let named = text[at + 1..].chars().next().is_some_and(|c| !js::is_space(c) && !"\\/\"'`<>|*?".contains(c));
            if (!flag && lead.is_some_and(joined)) || !named {
                continue;
            }
        } else if share {
            let rest = &text[at + root.len()..];
            let host = rest.find(|c: char| !(c.is_ascii_alphanumeric() || "._$-".contains(c))).unwrap_or(rest.len());
            if before.is_some_and(|c| c.is_ascii_alphanumeric() || c == '\\') || !(1..260).contains(&host) || !rest[host..].starts_with('\\') {
                continue;
            }
        } else if before.is_some_and(|c| c.is_ascii_alphanumeric()) {
            continue;
        }
        let drive = root.as_bytes().get(1) == Some(&b':');
        let windows = share || root.contains('\\') || drive;
        let mark = before.and_then(|c| match c {
            '"' | '\'' | '`' => Some(c),
            '<' => Some('>'),
            '“' => Some('”'),
            '‘' => Some('’'),
            _ => None,
        });
        let mut closer = Closer { text, mark, close: None, end_of_line: None };
        count(&mut around, &text[counted..at], None);
        counted = at;
        // And those opened in the path itself.
        let (mut inside, mut scanned) = ([0; 3], at);
        let mut from = at + root.len();
        let (mut folders, mut first, mut last) = (0, "", from..from);
        let end = loop {
            let end = name_end(text, from);
            if end == from {
                break end;
            }
            let mut stop = end;
            if text[stop..].starts_with(GAPS) {
                count(&mut inside, &text[scanned..from], None);
                scanned = from;
                let leaves = |to| count(&mut inside.clone(), &text[from..to], Some(&around));
                match spaced_name(text, from, end, windows, &mut closer, folders, &leaves) {
                    Some(further) => stop = further,
                    None => break end,
                }
            }
            if !text[stop..].starts_with(['/', '\\']) {
                break end;
            }
            if folders == 0 {
                first = &text[from..stop];
            }
            folders += 1;
            last = from..stop;
            from = past(text, stop, &['/', '\\']);
        };
        // Punctuation alone is no name: the path ended with its last folder.
        let named = !text[from..end].chars().all(|c| ".,;:!?)]}>'’".contains(c));
        next = end.max(at + root.len());
        let parts = folders + usize::from(named);
        if parts < if posix || share { 2 } else { 1 } {
            continue;
        }
        // "MEDIA:" before a path says to show the file, and goes with its folder.
        let lead = &text[done..at];
        let lead = &lead[lead.char_indices().rev().nth(8).map_or(0, |(index, _)| index)..];
        let media = MEDIA.find(lead).map_or("", |found| found.as_str());
        // A home folder's own name is the name of the person's account.
        let home = parts == 2 && (first.eq_ignore_ascii_case("users") || first.eq_ignore_ascii_case("home"));
        out.push_str(&text[done..at - media.len()]);
        let name = &text[from..end];
        if home {
            out.push('~');
            out.push_str(&name[bare(name).len()..]);
        } else {
            out.push_str(if named { name } else { &text[last.clone()] });
        }
        // "Work/*" keeps its "/"; a path that merely ends in one loses it.
        done = if named {
            end
        } else if text[from..].starts_with(['*', '?', '<']) {
            last.end
        } else {
            from
        };
        if let Some(quote) = media.chars().next_back().filter(|c| matches!(c, '"' | '\'' | '`'))
            && let Some(closed) = text[done..].find(quote)
            && !text[done..done + closed].contains('\n')
        {
            out.push_str(&text[done..done + closed]);
            done += closed + 1;
        }
        next = next.max(done);
    }
    out.push_str(&text[done..]);
    out
}
