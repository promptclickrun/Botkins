//! `node:path`'s `win32` functions: how the JavaScript node host reads and writes paths on Windows. Either separator is
//! taken, `\` is written, a path starts with a drive or a network share, and letters compare without their case.

const SEPARATORS: [char; 2] = ['\\', '/'];

/// The device a path starts with (`C:` or `\\server\share`), whether it starts at a root, and what follows them.
fn split(path: &str) -> (String, bool, &str) {
    if let [letter, b':', ..] = path.as_bytes()
        && letter.is_ascii_alphabetic()
    {
        let rest = &path[2..];
        return (path[..2].to_owned(), rest.starts_with(SEPARATORS), rest.trim_start_matches(SEPARATORS));
    }
    if let Some(after) = path.strip_prefix(SEPARATORS).and_then(|rest| rest.strip_prefix(SEPARATORS))
        && let Some((server, rest)) = after.split_once(SEPARATORS)
    {
        let rest = rest.trim_start_matches(SEPARATORS);
        let end = rest.find(SEPARATORS).unwrap_or(rest.len());
        if !server.is_empty() && end > 0 {
            return (format!(r"\\{server}\{}", &rest[..end]), true, rest[end..].trim_start_matches(SEPARATORS));
        }
    }
    (String::new(), path.starts_with(SEPARATORS), path.trim_start_matches(SEPARATORS))
}

/// The names of a path with `.` and `..` taken away by the text alone.
fn segments(tail: &str, above_root: bool) -> Vec<&str> {
    let mut out: Vec<&str> = Vec::new();
    for part in tail.split(SEPARATORS) {
        match part {
            "" | "." => {}
            ".." => {
                if out.last().is_some_and(|last| *last != "..") {
                    out.pop();
                } else if above_root {
                    out.push("..");
                }
            }
            other => out.push(other),
        }
    }
    out
}

/// `path.isAbsolute`.
pub fn is_absolute(path: &str) -> bool {
    path.starts_with(SEPARATORS) || matches!(path.as_bytes(), [letter, b':', b'\\' | b'/', ..] if letter.is_ascii_alphabetic())
}

/// `path.resolve`: from the last part back to one that has a root and a device, then the folder the program runs in.
pub fn resolve(parts: &[&str]) -> String {
    let here = std::env::current_dir().map(|dir| dir.to_string_lossy().into_owned()).unwrap_or_default();
    let (mut device, mut tail, mut absolute) = (String::new(), String::new(), false);
    for part in parts.iter().rev().copied().chain([here.as_str()]) {
        if part.is_empty() {
            continue;
        }
        let (its_device, its_root, its_tail) = split(part);
        if !its_device.is_empty() {
            if device.is_empty() {
                device = its_device;
            } else if !device.eq_ignore_ascii_case(&its_device) {
                continue;
            }
        }
        if !absolute {
            tail = format!("{its_tail}\\{tail}");
            absolute = its_root;
        }
        if absolute && !device.is_empty() {
            break;
        }
    }
    // A drive that nothing gave a folder of starts at its root.
    absolute |= !device.is_empty();
    let kept = segments(&tail, !absolute).join("\\");
    match (absolute, device.is_empty() && kept.is_empty()) {
        (true, _) => format!("{device}\\{kept}"),
        (false, true) => ".".into(),
        (false, false) => format!("{device}{kept}"),
    }
}

/// `path.join`.
pub fn join(parts: &[&str]) -> String {
    let parts: Vec<&str> = parts.iter().filter(|part| !part.is_empty()).copied().collect();
    let Some(first) = parts.first() else { return ".".into() };
    let mut joined = parts.join("\\");
    // Only a first part that is written as a network path starts one.
    let network = first.strip_prefix(SEPARATORS).and_then(|rest| rest.strip_prefix(SEPARATORS)).is_some_and(|rest| !rest.starts_with(SEPARATORS));
    if !network && joined.starts_with(SEPARATORS) {
        joined = format!("\\{}", joined.trim_start_matches(SEPARATORS));
    }
    let (device, absolute, tail) = split(&joined);
    let mut kept = segments(tail, !absolute).join("\\");
    if kept.is_empty() && !absolute {
        kept = ".".into();
    }
    if !kept.is_empty() && !tail.is_empty() && joined.ends_with(SEPARATORS) {
        kept.push('\\');
    }
    if absolute { format!("{device}\\{kept}") } else { format!("{device}{kept}") }
}

/// `path.dirname`, which keeps the separators as they were written.
pub fn dirname(path: &str) -> String {
    let (_, _, tail) = split(path);
    let root = path.len() - tail.len();
    let tail = tail.trim_end_matches(SEPARATORS);
    match tail.rfind(SEPARATORS) {
        Some(at) => path[..root + tail[..at].trim_end_matches(SEPARATORS).len()].to_owned(),
        None if root == 0 => ".".into(),
        None => path[..root].to_owned(),
    }
}

/// `path.basename`.
pub fn basename(path: &str) -> String {
    let path = match path.as_bytes() {
        [letter, b':', ..] if letter.is_ascii_alphabetic() => &path[2..],
        _ => path,
    };
    path.trim_end_matches(SEPARATORS).rsplit(SEPARATORS).next().unwrap_or_default().to_owned()
}

/// `path.relative(from, to)`.
pub fn relative(from: &str, to: &str) -> String {
    let (from, to) = (resolve(&[from]), resolve(&[to]));
    if from.to_lowercase() == to.to_lowercase() {
        return String::new();
    }
    let ((from_device, _, from_tail), (to_device, _, to_tail)) = (split(&from), split(&to));
    if !from_device.eq_ignore_ascii_case(&to_device) {
        return to;
    }
    let (a, b) = (segments(from_tail, false), segments(to_tail, false));
    let common = a.iter().zip(&b).take_while(|(x, y)| x.to_lowercase() == y.to_lowercase()).count();
    let mut out: Vec<&str> = vec![".."; a.len() - common];
    out.extend(&b[common..]);
    out.join("\\")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_and_relates_like_node_on_windows() {
        assert_eq!(resolve(&[r"C:\a\b", r"..\c"]), r"C:\a\c");
        assert_eq!(resolve(&[r"C:\a", "/b", "c"]), r"C:\b\c");
        assert_eq!(resolve(&["C:/a/b/"]), r"C:\a\b");
        assert_eq!(resolve(&[r"C:\.."]), r"C:\");
        assert_eq!(resolve(&[r"\\server\share", "x"]), r"\\server\share\x");
        assert_eq!(join(&[r"C:\Users\me", "docs/./y"]), r"C:\Users\me\docs\y");
        assert_eq!(join(&[r"C:\", "a"]), r"C:\a");
        assert_eq!(join(&["/", "/a"]), r"\a");
        assert_eq!(dirname(r"C:\a\b"), r"C:\a");
        assert_eq!(dirname(r"C:\a"), r"C:\");
        assert_eq!(dirname(r"C:\"), r"C:\");
        assert_eq!(dirname(r"\\server\share\a"), r"\\server\share\");
        assert_eq!(dirname("a"), ".");
        assert_eq!(basename(r"C:\a\b.txt"), "b.txt");
        assert_eq!(basename(r"C:\"), "");
        assert_eq!(relative(r"C:\a\b", r"c:\A\B\c\d"), r"c\d");
        assert_eq!(relative(r"C:\a\b", r"C:\a\c"), r"..\c");
        assert_eq!(relative(r"C:\a", r"C:\A\"), "");
        assert_eq!(relative(r"C:\a", r"D:\b"), r"D:\b");
        assert!(is_absolute(r"C:\x") && is_absolute(r"\x") && is_absolute("d:/x"));
        assert!(!is_absolute("C:x") && !is_absolute("x"));
    }
}
