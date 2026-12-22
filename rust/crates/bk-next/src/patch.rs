//! What a text patch may touch.
//!
//! The engine's patch tool computes a diff even for a deletion. A binary backup must never be read
//! as text for that, so each target and the patch as a whole are bounded before it runs.

use std::path::Path;

use serde_json::Value;
use tokio::io::AsyncReadExt;

const BINARY: &str = "This is a binary file. Patch is for text only. For authorized archive cleanup use a file operation that does not read the contents.";
const LARGE: &str = "This change is too large for a text patch. Split the work or use a bounded file operation.";
const UNVERIFIED: &str = "Cannot verify this patch's targets.";
const BINARY_EXTENSIONS: [&str; 13] = ["zip", "enc", "7z", "gz", "bz2", "xz", "zst", "tar", "rar", "dmg", "sqlite", "sqlite3", "db"];
const FILE_BYTES: u64 = 2 * 1024 * 1024;
const PATCH_BYTES: u64 = 4 * 1024 * 1024;
const TARGETS: usize = 256;

/// Why this patch can't run, or `None`. `inspect` is false while the person has not allowed the
/// patch yet: nothing is read on behalf of a tool that is still waiting for permission.
pub async fn patch_problem(input: &Value, folder: &Path, inspect: bool) -> Option<&'static str> {
    let Some(text) = input.get("patchText").and_then(Value::as_str) else {
        return Some(UNVERIFIED);
    };
    let Some(mut left) = PATCH_BYTES.checked_sub(text.len() as u64) else {
        return Some(LARGE);
    };
    for (count, name) in targets(text).enumerate() {
        if count >= TARGETS {
            return Some(LARGE);
        }
        let path = folder.join(name);
        let extension = path.extension().map(|extension| extension.to_string_lossy().to_ascii_lowercase());
        if extension.is_some_and(|extension| BINARY_EXTENSIONS.contains(&extension.as_str())) {
            return Some(BINARY);
        }
        if !inspect {
            continue;
        }
        let meta = match tokio::fs::metadata(&path).await {
            Ok(meta) => meta,
            // The engine reports a missing path itself, and applies its own path rules.
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return Some(UNVERIFIED),
        };
        if !meta.is_file() {
            return Some(BINARY);
        }
        left = match left.checked_sub(meta.len()) {
            Some(left) if meta.len() <= FILE_BYTES => left,
            _ => return Some(LARGE),
        };
        let Ok(file) = tokio::fs::File::open(&path).await else {
            return Some(UNVERIFIED);
        };
        let mut sample = Vec::with_capacity(4096);
        if file.take(4096).read_to_end(&mut sample).await.is_err() {
            return Some(UNVERIFIED);
        }
        if sample.contains(&0) {
            return Some(BINARY);
        }
    }
    None
}

/// The files a patch updates or deletes, as it names them.
pub fn targets(text: &str) -> impl Iterator<Item = &str> {
    text.lines()
        .filter_map(|line| line.strip_prefix("*** Update File: ").or_else(|| line.strip_prefix("*** Delete File: ")))
        .map(str::trim)
        .filter(|name| !name.is_empty())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn patch(names: &[&str]) -> Value {
        json!({"patchText": names.iter().map(|name| format!("*** Update File: {name}\n@@\n-a\n+b\n")).collect::<String>()})
    }

    #[tokio::test]
    async fn a_patch_touches_only_text_files_within_its_bounds() {
        let folder = tempfile::tempdir().unwrap();
        let at = folder.path();
        std::fs::write(at.join("a.txt"), "hello").unwrap();
        std::fs::write(at.join("raw"), [1, 0, 2]).unwrap();
        std::fs::write(at.join("big.txt"), vec![b'x'; FILE_BYTES as usize + 1]).unwrap();
        std::fs::create_dir(at.join("dir")).unwrap();
        assert_eq!(patch_problem(&patch(&["a.txt", "missing.txt"]), at, true).await, None);
        assert_eq!(patch_problem(&patch(&["raw"]), at, true).await, Some(BINARY));
        assert_eq!(patch_problem(&patch(&["dir"]), at, true).await, Some(BINARY));
        assert_eq!(patch_problem(&patch(&["big.txt"]), at, true).await, Some(LARGE));
        assert_eq!(patch_problem(&patch(&["backup.TAR"]), at, false).await, Some(BINARY));
        assert_eq!(patch_problem(&patch(&["raw"]), at, false).await, None, "nothing is read before the person allows it");
        assert_eq!(patch_problem(&json!({"patchText": "x".repeat(PATCH_BYTES as usize + 1)}), at, false).await, Some(LARGE));
        assert_eq!(patch_problem(&json!({}), at, true).await, Some(UNVERIFIED));
        let many = (0..=TARGETS).map(|index| format!("{index}.txt")).collect::<Vec<_>>();
        assert_eq!(patch_problem(&patch(&many.iter().map(String::as_str).collect::<Vec<_>>()), at, false).await, Some(LARGE));
    }
}
