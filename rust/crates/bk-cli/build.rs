//! Gives the program the version of Botkins it belongs to: the `desktop` package's, when this is built inside the
//! repository, else the crate's own.

fn main() {
    println!("cargo:rerun-if-changed=../../../desktop/package.json");
    println!("cargo:rerun-if-env-changed=BOTKINS_VERSION");
    if std::env::var_os("BOTKINS_VERSION").is_some() {
        return;
    }
    let Ok(text) = std::fs::read_to_string("../../../desktop/package.json") else { return };
    let Some(rest) = text.split("\"version\"").nth(1) else { return };
    let Some(version) = rest.split('"').nth(1) else { return };
    println!("cargo:rustc-env=BOTKINS_VERSION={version}");
}
