//! The version this host says it is: the app's, which phones and other computers compare.

use std::{env, fs, path::Path};

fn main() {
    // The signed host that calls EventKit runs as a separate executable inside the Mac app.
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        let info = Path::new(&env::var_os("CARGO_MANIFEST_DIR").unwrap()).join("Info.plist");
        println!("cargo::rerun-if-changed={}", info.display());
        println!("cargo::rustc-link-arg-bin=botkins-host=-Wl,-sectcreate,__TEXT,__info_plist,{}", info.display());
    }
    // Asked as it runs: this program may have been built in another checkout that shares its target folder.
    let manifest = Path::new(&env::var_os("CARGO_MANIFEST_DIR").expect("Cargo names the folder")).join("../../../desktop/package.json");
    println!("cargo::rerun-if-changed={}", manifest.display());
    println!("cargo::rerun-if-env-changed=BOTKINS_VERSION");
    let given = env::var("BOTKINS_VERSION").ok().filter(|version| !version.is_empty());
    let version = given.or_else(|| version_in(&fs::read_to_string(&manifest).ok()?)).unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_owned());
    println!("cargo::rustc-env=BOTKINS_VERSION={version}");
}

/// The first `"version": "…"` of a package.json.
fn version_in(text: &str) -> Option<String> {
    let rest = text.split_once("\"version\"")?.1.split_once('"')?.1;
    Some(rest.split_once('"')?.0.to_owned())
}
