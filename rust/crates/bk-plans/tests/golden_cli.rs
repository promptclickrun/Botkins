//! Replays the golden vectors of how tools are found and started (`providers/cli.mjs`, `providers/cli-search.mjs`).
mod common;

use std::collections::BTreeMap;

use bk_plans::{
    cli::{binary_names, cli_launch, posix, usual_folders, win32},
    search::probe_env,
};
use common::{golden, recorded, same};
use serde_json::{Value, json};

fn strings(value: &Value) -> Vec<String> {
    value.as_array().into_iter().flatten().map(|item| item.as_str().unwrap_or("").to_owned()).collect()
}

fn map(value: &Value) -> BTreeMap<String, String> {
    value.as_object().into_iter().flatten().map(|(key, item)| (key.clone(), item.as_str().unwrap_or("").to_owned())).collect()
}

/// A path that the JavaScript joined itself, recorded on a Mac or on Linux, as it says it on this system.
fn as_here(path: &mut Value, begins: &str) {
    if cfg!(windows)
        && let Some(text) = path.as_str().filter(|text| text.starts_with(begins))
    {
        *path = json!(text.replace('/', "\\"));
    }
}

#[test]
fn joined() {
    for (name, join) in [("cli-join", posix::join as fn(&[&str]) -> String), ("cli-join-win32", win32::join)] {
        for case in golden(name) {
            let parts = strings(&case["i"]);
            let got = join(&parts.iter().map(String::as_str).collect::<Vec<_>>());
            same(&case, &json!({"ok": got}), &case["o"]);
        }
    }
}

#[test]
fn paths() {
    for case in golden("cli-path") {
        let path = case["i"].as_str().unwrap_or("");
        assert_eq!(posix::normalize(path), case["n"].as_str().unwrap_or(""), "normalize {path:?}");
        assert_eq!(posix::dirname(path), case["d"].as_str().unwrap_or(""), "dirname {path:?}");
        assert_eq!(posix::is_absolute(path), case["a"].as_bool().unwrap_or(false), "isAbsolute {path:?}");
    }
    for case in golden("cli-path-win32") {
        let path = case["i"].as_str().unwrap_or("");
        assert_eq!(win32::normalize(path), case["n"].as_str().unwrap_or(""), "normalize {path:?}");
        assert_eq!(win32::dirname(path), case["d"].as_str().unwrap_or(""), "dirname {path:?}");
        assert_eq!(win32::is_absolute(path), case["a"].as_bool().unwrap_or(false), "isAbsolute {path:?}");
    }
}

#[test]
fn folders() {
    for case in golden("cli-folders") {
        let i = &case["i"];
        let system = recorded(&i["systemDirs"]);
        let system: Option<Vec<String>> = system.is_array().then(|| strings(&system));
        let got = usual_folders(i["home"].as_str().unwrap_or(""), &map(&i["env"]), i["platform"].as_str().unwrap_or(""), system.as_deref());
        let mut want = case["o"].clone();
        // The ones in the home folder are joined; the folders of the system are taken as they are written.
        want["ok"].as_array_mut().into_iter().flatten().for_each(|dir| as_here(dir, "/home/me/"));
        same(&case, &json!({"ok": got}), &want);
    }
}

#[test]
fn names() {
    for case in golden("cli-names") {
        let i = &case["i"];
        same(&case, &json!({"ok": binary_names(i["name"].as_str().unwrap_or(""), i["platform"].as_str().unwrap_or(""))}), &case["o"]);
    }
}

#[test]
fn launches() {
    for case in golden("cli-launch") {
        let i = &case["i"];
        let got = match cli_launch(i["file"].as_str().unwrap_or(""), &strings(&i["args"]), &map(&i["env"]), i["platform"].as_str().unwrap_or("")) {
            Ok(launch) if launch.verbatim => json!({"ok": {"file": launch.file, "args": launch.args, "windowsVerbatimArguments": true}}),
            Ok(launch) => json!({"ok": {"file": launch.file, "args": launch.args}}),
            Err(message) => json!({"error": message}),
        };
        let mut want = case["o"].clone();
        if want["ok"]["file"].is_string() {
            as_here(&mut want["ok"]["file"], "C:\\Windows");
        }
        same(&case, &got, &want);
    }
}

#[test]
fn probes() {
    for case in golden("cli-probe") {
        // The order of a child's variables means nothing, so both sides are put in order.
        let want: BTreeMap<String, String> = map(&case["o"]["ok"]);
        assert_eq!(probe_env(&map(&case["i"]), "/home/me", "/usr/bin:/bin"), want, "case {}", case["i"]);
    }
}
