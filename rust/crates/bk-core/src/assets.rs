//! What ships with Botkins beside its programs: pictures, skills, and the small programs of others.
//!
//! A package has them in its `Resources`, laid out as the app is in the repository: `app/desktop/skills`,
//! `app/design/botkins-kit`, and `cua-driver`, `ptts`, `sherpa`, `simulator-touch` beside `app`. The
//! host program is in `Resources/host` there. A program that was built from the sources, and only
//! that, finds them in the checkout.

use std::path::{Path, PathBuf};

fn program_folder() -> Option<PathBuf> {
    let program = std::env::current_exe().ok()?;
    bk_base::os::realpath(&program).unwrap_or(program).parent().map(Path::to_path_buf)
}

/// The package's `Resources`, wherever this program is in it. Nothing when it is in none.
pub fn resources() -> Option<PathBuf> {
    if let Some(named) = std::env::var_os("BOTKINS_RESOURCES").filter(|named| !named.is_empty()) {
        return Some(named.into());
    }
    resources_of(&program_folder()?)
}

fn resources_of(folder: &Path) -> Option<PathBuf> {
    let up = folder.parent()?;
    let found = match folder.file_name()?.to_str()? {
        "host" => up.to_path_buf(),
        "MacOS" => up.join("Resources"),
        "bin" => up.join("share/botkins"),
        _ => return None,
    };
    found.is_dir().then_some(found)
}

/// The folders laid out as the app itself, the package's first.
fn app_folders() -> Vec<PathBuf> {
    let mut folders: Vec<PathBuf> = resources().into_iter().flat_map(|resources| [resources.join("app"), resources]).collect();
    // A developer can have Cargo's folder outside the checkout. An installed program never looks at
    // the sources of the computer it was built on.
    #[cfg(debug_assertions)]
    folders.extend(Path::new(env!("CARGO_MANIFEST_DIR")).ancestors().nth(3).map(|repository| repository.join("desktop")));
    // Linked in release and run where it was built.
    if let Some(folder) = program_folder().filter(|folder| folder.ends_with("target/release")) {
        folders.extend(folder.ancestors().nth(3).map(|repository| repository.join("desktop")));
    }
    folders
}

/// Something of the app by its path there, such as "design/botkins-kit" or "desktop/skills". The
/// parts are joined one by one, so that what is found is spelled as this system spells a path.
pub fn find(path: &str) -> Option<PathBuf> {
    app_folders().into_iter().map(|folder| path.split('/').fold(folder, |found, part| found.join(part))).find(|found| found.exists())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_package_has_its_resources_beside_the_host() {
        let package = tempfile::tempdir().unwrap();
        let resources = package.path().join("Botkins.app/Contents/Resources");
        std::fs::create_dir_all(resources.join("host")).unwrap();
        std::fs::create_dir_all(package.path().join("Botkins.app/Contents/MacOS")).unwrap();
        assert_eq!(resources_of(&resources.join("host")), Some(resources.clone()));
        assert_eq!(resources_of(&package.path().join("Botkins.app/Contents/MacOS")), Some(resources));
        assert_eq!(resources_of(&package.path().join("somewhere")), None);
        assert_eq!(resources_of(&package.path().join("bin")), None, "a folder that isn't there is none");
    }

    #[test]
    fn a_development_build_finds_the_checkout() {
        let skills = find("desktop/skills").expect("the built-in skills");
        assert!(skills.join("browser-shopping").is_dir());
        // Spelled as this system spells a path, so that it can be compared with one that was read back. (What is before
        // these two parts is the builder's spelling, which may be another system's.)
        let end = ["desktop", "skills"].join(std::path::MAIN_SEPARATOR_STR);
        assert!(skills.to_string_lossy().ends_with(&end), "{}", skills.display());
        assert!(find("no/such/thing").is_none());
    }
}
