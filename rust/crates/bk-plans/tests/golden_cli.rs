//! Replays the golden vectors of how tools are found and started (`providers/cli.mjs`, `providers/cli-search.mjs`).
mod common;

use std::collections::BTreeMap;

use bk_plans::{
    cli::{binary_names, cli_launch, dirname, is_absolute, join, normalize, usual_folders},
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

#[test]
fn joined() {
    for case in golden("cli-join") {
        let parts = strings(&case["i"]);
        let got = join(&parts.iter().map(String::as_str).collect::<Vec<_>>());
        same(&case, &json!({"ok": got}), &case["o"]);
    }
}

#[test]
fn paths() {
    for case in golden("cli-path") {
        let path = case["i"].as_str().unwrap_or("");
        assert_eq!(normalize(path), case["n"].as_str().unwrap_or(""), "normalize {path:?}");
        assert_eq!(dirname(path), case["d"].as_str().unwrap_or(""), "dirname {path:?}");
        assert_eq!(is_absolute(path), case["a"].as_bool().unwrap_or(false), "isAbsolute {path:?}");
    }
}

#[test]
fn folders() {
    for case in golden("cli-folders") {
        let i = &case["i"];
        let system = recorded(&i["systemDirs"]);
        let system: Option<Vec<String>> = system.is_array().then(|| strings(&system));
        let got = usual_folders(i["home"].as_str().unwrap_or(""), &map(&i["env"]), i["platform"].as_str().unwrap_or(""), system.as_deref());
        same(&case, &json!({"ok": got}), &case["o"]);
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
        same(&case, &got, &case["o"]);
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
