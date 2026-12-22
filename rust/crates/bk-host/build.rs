//! The version this host says it is: the app's, which phones and other computers compare.

use std::{fs, path::Path};

fn main() {
    let manifest = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../desktop/package.json");
    println!("cargo::rerun-if-changed={}", manifest.display());
    println!("cargo::rerun-if-env-changed=BOTKINS_VERSION");
    let given = std::env::var("BOTKINS_VERSION").ok().filter(|version| !version.is_empty());
    let version = given.or_else(|| version_in(&fs::read_to_string(&manifest).ok()?)).unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_owned());
    println!("cargo::rustc-env=BOTKINS_VERSION={version}");
}

/// The first `"version": "…"` of a package.json.
fn version_in(text: &str) -> Option<String> {
    let rest = text.split_once("\"version\"")?.1.split_once('"')?.1;
    Some(rest.split_once('"')?.0.to_owned())
}
