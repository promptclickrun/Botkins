//! What the golden tests share: the vectors, and how an outcome is compared.

#![allow(dead_code)]

use bk_base::{Error, Json, Map, Value};

/// The golden file `name`: `{ cases: [...], ...}`.
pub fn golden(name: &str) -> Value {
    let file = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/golden").join(format!("{name}.json"));
    serde_json::from_slice(&std::fs::read(&file).unwrap_or_else(|error| panic!("{}: {error}", file.display()))).expect("the golden file is JSON")
}

/// The words that are checked: what the JavaScript answered `{ ok }` or `{ error, code? }`.
pub fn same(case: &Value, got: Result<Value, Error>) {
    let out = case.at("out");
    match got {
        Ok(value) => {
            let want = out.get("ok").unwrap_or_else(|| panic!("{case}: JavaScript refused ({}), Rust answered {value}", out.at("error")));
            assert_eq!(&value, want, "{case}");
        }
        Err(error) => {
            assert_eq!(Some(error.message()), out.text("error"), "{case}: Rust refused ({error}) where JavaScript answered {}", out.at("ok"));
            assert_eq!(error.code(), out.text("code"), "{case}: the code of the refusal");
        }
    }
}

/// Where each name in an object sits: `{ a: 1 }` → the field or null.
pub fn field<'a>(value: &'a Value, name: &str) -> &'a Value {
    value.at(name)
}

pub fn strings(value: &Value) -> Vec<String> {
    value.as_array().map_or_else(Vec::new, |list| list.iter().filter_map(Value::as_str).map(str::to_owned).collect())
}

pub fn map_pairs(value: &Value) -> Vec<(String, String)> {
    value
        .as_object()
        .map_or_else(Vec::new, |map: &Map| map.iter().filter_map(|(name, value)| value.as_str().map(|value| (name.clone(), value.to_owned()))).collect())
}

pub fn sha(text: &str) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(text.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// The inode of what is at `path` itself: a link is not followed.
#[cfg(unix)]
pub fn inode(path: &std::path::Path) -> u64 {
    std::os::unix::fs::MetadataExt::ino(&std::fs::symlink_metadata(path).expect("it is there"))
}

/// The links that updates replaced and gave a second name in `folder`.
#[cfg(unix)]
pub fn kept_links(folder: &std::path::Path) -> Vec<u64> {
    std::fs::read_dir(folder)
        .expect("a folder")
        .map(|entry| entry.expect("an entry"))
        .filter(|entry| entry.file_name().to_string_lossy().starts_with(".replaced-"))
        .map(|entry| inode(&entry.path()))
        .collect()
}

/// Whether `folder` takes new names. (Root is never refused.)
#[cfg(unix)]
pub fn takes_names(folder: &std::path::Path, on: bool) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(folder, std::fs::Permissions::from_mode(if on { 0o755 } else { 0o555 })).expect("a mode");
}

/// Makes the folders and files a recipe names inside `base` (`["dir"|"file"|"exe"|"link", path, text-or-target]`);
/// a link target that starts with `@/` is inside `base`.
pub fn build_tree(base: &std::path::Path, ops: &Value) {
    use std::os::unix::fs::PermissionsExt;
    for op in ops.as_array().expect("a list of steps") {
        let at_ = |n: usize| op.get(n).unwrap_or(&Value::Null).clone();
        let (kind, path, extra) = (at_(0).as_str().unwrap_or("").to_owned(), at_(1).as_str().unwrap_or("").to_owned(), at_(2));
        let at = base.join(&path);
        if kind != "dir" {
            std::fs::create_dir_all(at.parent().expect("a parent")).expect("a folder");
        }
        match kind.as_str() {
            "dir" => std::fs::create_dir_all(&at).expect("a folder"),
            "file" => std::fs::write(&at, extra.as_str().unwrap_or("x")).expect("a file"),
            "exe" => {
                std::fs::write(&at, "#!/bin/sh\n").expect("a file");
                std::fs::set_permissions(&at, std::fs::Permissions::from_mode(0o755)).expect("a mode");
            }
            "link" => {
                let target = extra.as_str().unwrap_or("");
                let target = target.strip_prefix("@/").map_or_else(|| target.to_owned(), |inside| format!("{}/{inside}", base.display()));
                std::os::unix::fs::symlink(target, &at).expect("a link");
            }
            other => panic!("a step of kind {other}"),
        }
    }
}

/// The names in a folder, sorted, with `/` for a folder and `@` for a link, as the generator lists them.
pub fn listing(dir: &std::path::Path) -> Vec<String> {
    let mut names: Vec<String> =
        std::fs::read_dir(dir).expect("a folder").map(|entry| entry.expect("an entry").file_name().to_string_lossy().into_owned()).collect();
    // Sorted by name first, then marked, as the generator does.
    names.sort();
    names
        .into_iter()
        .map(|name| {
            let meta = std::fs::symlink_metadata(dir.join(&name)).expect("a look");
            name + if meta.file_type().is_symlink() {
                "@"
            } else if meta.is_dir() {
                "/"
            } else {
                ""
            }
        })
        .collect()
}

/// A path with the folder it was made in taken off, as the generator writes it.
pub fn relative(base: &std::path::Path, text: &str) -> String {
    let base = base.to_string_lossy();
    text.replace(&format!("{base}/"), "").replace(base.as_ref(), ".")
}

/// A folder of its own, with its real name (a temporary folder on macOS is a link).
pub fn scratch() -> (tempfile::TempDir, std::path::PathBuf) {
    let dir = tempfile::tempdir().expect("a temporary folder");
    let real = std::fs::canonicalize(dir.path()).expect("a real path");
    (dir, real)
}
pub mod flow;
