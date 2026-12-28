//! Every client Botkins starts trusts what the computer trusts: a company's proxy signs with a certificate of
//! its own, and nothing gets through it otherwise. This reads the sources, so a new client that leaves that out
//! is noticed here and not by the person behind such a proxy.

use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};

/// What starts a client, or settles whom one believes. `connect_async` and `client_async` have longer forms, so
/// they also count as the beginning of a longer name.
const STARTS: &[&str] = &[
    "Client::builder",
    "Client::new",
    "Client::default",
    "ClientBuilder::new",
    "ClientBuilder::default",
    "ClientConfig::builder",
    "TlsConnector",
    "reqwest::get",
    "reqwest::blocking",
    "Client as",
    "connect_async",
    "client_async",
];

/// The ones that may stay: the file under `crates`, what it says, how often, and why.
const ALLOWED: &[(&str, &str, usize, &str)] = &[
    ("bk-integration/src/mcp.rs", "Client::default", 1, "an OAuth app's own `Client`, not a connection"),
    ("bk-integration/src/plugin_extras.rs", "Client::default", 1, "an OAuth app's own `Client`, not a connection"),
    ("bk-mcp/src/oauth/mod.rs", "Client::default", 2, "an OAuth app's own `Client`, not a connection"),
    ("bk-next/src/api.rs", "Client::builder", 1, "the local engine and model gateway over plain HTTP"),
    ("bk-plans/src/opencode_server.rs", "Client::builder", 1, "OpenCode's server on this computer, over plain HTTP"),
];

/// The lines of a source file that ship: comments and test modules are left out.
fn shipped(source: &str) -> Vec<(usize, &str)> {
    let lines: Vec<&str> = source.lines().collect();
    let mut kept = Vec::new();
    let mut at = 0;
    while at < lines.len() {
        let trimmed = lines[at].trim_start();
        if trimmed.starts_with("#[cfg(test)]") || trimmed.starts_with("#[cfg(all(test") {
            let mut next = at + 1;
            while next < lines.len() && lines[next].trim_start().starts_with("#[") {
                next += 1;
            }
            let guarded = lines.get(next).map_or("", |line| line.trim_start());
            let module = ["mod ", "pub mod ", "pub(crate) mod "].iter().any(|start| guarded.starts_with(start));
            if module && guarded.ends_with('{') {
                // Formatted code closes a block with a brace as far in as the line that opened it.
                let close = format!("{}}}", &lines[next][..lines[next].len() - guarded.len()]);
                while next < lines.len() && lines[next] != close {
                    next += 1;
                }
                at = next + 1;
                continue;
            }
        }
        if !trimmed.starts_with("//") {
            kept.push((at + 1, lines[at]));
        }
        at += 1;
    }
    kept
}

/// Whether the line says `start` as a name of its own, not as part of a longer one.
fn says(line: &str, start: &str) -> usize {
    let part = |found: Option<char>| found.is_some_and(|c| c.is_alphanumeric() || c == '_');
    let longer_forms = start.ends_with("_async");
    line.match_indices(start)
        .filter(|(at, _)| !part(line[..*at].chars().next_back()) && (longer_forms || !part(line[at + start.len()..].chars().next())))
        .count()
}

fn sources(folder: &Path, found: &mut Vec<PathBuf>) {
    for entry in fs::read_dir(folder).expect("a source folder") {
        let path = entry.expect("an entry").path();
        let name = path.file_name().and_then(|name| name.to_str()).unwrap_or_default();
        if path.is_dir() {
            if name != "tests" {
                sources(&path, found);
            }
        } else if name.ends_with(".rs") && name != "tests.rs" {
            found.push(path);
        }
    }
}

#[test]
fn every_client_trusts_what_the_computer_trusts() {
    let crates = Path::new(env!("CARGO_MANIFEST_DIR")).parent().expect("the folder of the crates");
    let mut files = Vec::new();
    for entry in fs::read_dir(crates).expect("the folder of the crates") {
        let folder = entry.expect("a crate").path();
        // This crate is where the trusting is done.
        if folder.file_name().is_some_and(|name| name != "bk-trust") && folder.join("src").is_dir() {
            sources(&folder.join("src"), &mut files);
        }
    }
    assert!(files.len() > 500, "the sources weren't found: {} files", files.len());
    let mut found: BTreeMap<(String, &str), Vec<usize>> = BTreeMap::new();
    for path in files {
        let file =
            path.strip_prefix(crates).expect("under the crates").components().map(|part| part.as_os_str().to_string_lossy()).collect::<Vec<_>>().join("/");
        let source = fs::read_to_string(&path).expect("a source file");
        for (number, line) in shipped(&source) {
            for &start in STARTS {
                for _ in 0..says(line, start) {
                    found.entry((file.clone(), start)).or_default().push(number);
                }
            }
        }
    }
    let mut wrong = Vec::new();
    for ((file, start), lines) in &found {
        let allowed = ALLOWED.iter().find(|allowed| allowed.0 == file && allowed.1 == *start).map_or(0, |allowed| allowed.2);
        if lines.len() != allowed {
            wrong.push(format!("{file}: `{start}` on lines {lines:?}; {allowed} may stay"));
        }
    }
    for &(file, start, count, why) in ALLOWED {
        if !found.contains_key(&(file.to_owned(), start)) {
            wrong.push(format!("{file}: `{start}` may stay {count} times ({why}), and isn't there: take it off the list"));
        }
    }
    assert!(
        wrong.is_empty(),
        "A client that doesn't begin with `bk_trust` fails behind a company's proxy. Begin with `bk_trust::client()` or \
         `bk_trust::websocket()`, or add it to ALLOWED in this file with the reason it needs no certificates.\n{}",
        wrong.join("\n")
    );
}

#[test]
fn the_scan_skips_test_modules_and_nothing_else() {
    let source =
        "fn one() {}\n// Client::new\n#[cfg(test)]\nmod tests {\n    fn t() {\n        Client::new();\n    }\n}\nfn two() {}\n#[cfg(test)]\nfn three() {}\n";
    let lines: Vec<usize> = shipped(source).iter().map(|(number, _)| *number).collect();
    assert_eq!(lines, [1, 9, 10, 11]);
    assert_eq!(says("let a = reqwest::Client::new();", "Client::new"), 1);
    assert_eq!(says("let a = HttpClient::new();", "Client::new"), 0);
    assert_eq!(says("let a = Client::new_with(x);", "Client::new"), 0);
    assert_eq!(says("tokio_tungstenite::connect_async_with_config(request)", "connect_async"), 1);
}
