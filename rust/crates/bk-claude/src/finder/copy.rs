//! Which installation a program file belongs to, and whether a file is Botkins' own shortcut
//! (`detectBinaryCopy` in providers/cli-updates.mjs, `isAccessShim` in providers/cli-access.mjs).

use std::{fs, path::Path, sync::LazyLock};

use regex::Regex;
use sha2::{Digest, Sha256};

/// How the copy was installed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Source {
    /// Inside an app, or the SDK's own folder.
    Bundled,
    Homebrew,
    Npm,
    /// A standalone file.
    Native,
}

/// What is known of a program file's installation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Copy {
    /// The file with its links followed; the path itself when that fails.
    pub real_path: String,
    pub source: Source,
    pub npm_prefix: Option<String>,
    pub npm_package: Option<String>,
}

static BUNDLED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:\.app[/\\]Contents|[/\\]resources|[/\\]node_modules[/\\]@anthropic-ai[/\\]claude-agent-sdk[^/\\]*|[/\\]WindowsApps)[/\\]")
        .expect("a fixed pattern")
});
static CELLAR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[/\\]Cellar[/\\]([^/\\]+)[/\\]").expect("a fixed pattern"));
static NPM_LIB: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(.*)[/\\]lib[/\\]node_modules[/\\]((?:@[^/\\]+[/\\])?[^/\\]+)(?:[/\\]|\z)").expect("a fixed pattern"));
static NPM_PLAIN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(.*)[/\\]node_modules[/\\]((?:@[^/\\]+[/\\])?[^/\\]+)(?:[/\\]|\z)").expect("a fixed pattern"));
static WINDOWS_SHIM: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\.(?:cmd|ps1|bat)\z").expect("a fixed pattern"));
static SHIM_PACKAGE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)node_modules[/\\]((?:@[^/\\\s"']+[/\\])?[^/\\\s"']+)[/\\]"#).expect("a fixed pattern"));

/// `base` joined with `parts`, with the separator the base already uses.
fn join_like(base: &str, parts: &[&str]) -> String {
    let separator = if base.contains('\\') && !base.contains('/') { "\\" } else { "/" };
    let trimmed = base.trim_end_matches(['/', '\\']);
    let mut all = vec![trimmed.to_owned()];
    for part in parts {
        all.extend(part.split(['/', '\\']).filter(|piece| !piece.is_empty()).map(str::to_owned));
    }
    all.join(separator)
}

fn parent_of(file: &str) -> &str {
    match file.rfind(['/', '\\']) {
        Some(0) => &file[..1],
        Some(index) => &file[..index],
        None => "",
    }
}

/// The `name` of the `package.json` at `file`, when it has a usable one.
fn package_name(file: &str) -> Option<String> {
    let text = fs::read_to_string(file).ok()?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    let name = bk_base::js::trim(value.get("name")?.as_str()?);
    (!name.is_empty()).then(|| name.to_owned())
}

/// Looks at the file and its real place to tell npm, Homebrew, bundled and standalone copies apart.
pub fn detect(path: &str) -> Copy {
    let real_path = bk_base::os::realpath(path).map_or_else(|_| path.to_owned(), |real| real.to_string_lossy().into_owned());
    let plain = |source| Copy { real_path: real_path.clone(), source, npm_prefix: None, npm_package: None };
    if BUNDLED.is_match(path) || BUNDLED.is_match(&real_path) {
        return plain(Source::Bundled);
    }
    // Homebrew first: some of its packages carry their own node_modules.
    if CELLAR.is_match(&real_path) {
        return plain(Source::Homebrew);
    }
    if let Some(found) = NPM_LIB.captures(&real_path).or_else(|| NPM_PLAIN.captures(&real_path)) {
        let whole = found.get(0).map_or("", |m| m.as_str());
        let prefix = found.get(1).map_or("", |m| m.as_str());
        let mut package = found.get(2).map_or("", |m| m.as_str()).replace('\\', "/");
        let base = whole.trim_end_matches(['/', '\\']);
        let manifest = join_like(base, &["package.json"]);
        if let Some(name) = package_name(&manifest) {
            package = name;
        }
        return Copy {
            real_path: real_path.clone(),
            source: Source::Npm,
            npm_prefix: Some(if prefix.is_empty() { "/".to_owned() } else { prefix.to_owned() }),
            npm_package: Some(package),
        };
    }
    // Windows npm installs write shims that are not links, beside <prefix>\node_modules\<package>\package.json.
    let shim_dir = parent_of(&real_path);
    if !shim_dir.is_empty() && WINDOWS_SHIM.is_match(&real_path) && Path::new(&real_path).exists() {
        let text = fs::read(&real_path).map(|bytes| String::from_utf8_lossy(&bytes).into_owned()).unwrap_or_default();
        let named = SHIM_PACKAGE.captures(&text).and_then(|found| found.get(1)).map(|m| m.as_str().replace('\\', "/"));
        if let Some(candidate) = named {
            let manifest = join_like(shim_dir, &["node_modules", &candidate, "package.json"]);
            if Path::new(&manifest).exists() {
                return Copy {
                    real_path: real_path.clone(),
                    source: Source::Npm,
                    npm_prefix: Some(shim_dir.to_owned()),
                    npm_package: Some(package_name(&manifest).unwrap_or(candidate)),
                };
            }
        }
    }
    plain(Source::Native)
}

/// The most a shortcut file holds.
const MAX_SHIM: u64 = 4096;

fn header(command: &str, windows: bool, body: &str) -> String {
    let digest: String = Sha256::digest(body.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect();
    let mark = format!("Botkins command access: {command} {digest}");
    if windows { format!("@echo off\r\nrem {mark}\r\n") } else { format!("#!/bin/sh\n# {mark}\n") }
}

/// Whether `content` is a shortcut Botkins wrote: two marker lines whose digest matches the rest.
fn owns(command: &str, windows: bool, content: &str) -> bool {
    // The JavaScript looks for the second line break from just after the first, or from the start when there is none.
    let start = content.find('\n').map_or(0, |first| first + 1);
    let body_at = content[start..].find('\n').map_or(0, |second| start + second + 1);
    let body = &content[body_at..];
    !body.is_empty() && content == format!("{}{body}", header(command, windows, body))
}

/// A shortcut is an output of setup, not another candidate or an update target.
pub fn is_access_shim(file: &str, command: &str, windows: bool) -> bool {
    let Ok(meta) = fs::metadata(file) else { return false };
    if !meta.is_file() || meta.len() > MAX_SHIM {
        return false;
    }
    fs::read(file).is_ok_and(|bytes| owns(command, windows, &String::from_utf8_lossy(&bytes)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognises_each_kind_of_copy_by_its_place() {
        assert_eq!(detect("/Applications/Claude.app/Contents/Resources/claude").source, Source::Bundled);
        assert_eq!(detect("/x/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude").source, Source::Bundled);
        assert_eq!(detect("/opt/homebrew/Cellar/claude-code/2.1.0/bin/claude").source, Source::Homebrew);
        let npm = detect("/home/a/.npm-global/lib/node_modules/@anthropic-ai/claude-code/cli.js");
        assert_eq!(
            (npm.source, npm.npm_prefix.as_deref(), npm.npm_package.as_deref()),
            (Source::Npm, Some("/home/a/.npm-global"), Some("@anthropic-ai/claude-code"))
        );
        let plain = detect("/home/a/.local/bin/claude");
        assert_eq!((plain.source, plain.npm_package), (Source::Native, None));
    }

    #[test]
    fn the_package_json_name_wins_over_the_folder_name() {
        let dir = tempfile::tempdir().unwrap();
        let package = dir.path().join("lib/node_modules/odd-name");
        fs::create_dir_all(&package).unwrap();
        fs::write(package.join("package.json"), r#"{"name":" real-name ","version":"1.0.0"}"#).unwrap();
        fs::write(package.join("cli.js"), "").unwrap();
        let found = detect(&package.join("cli.js").to_string_lossy());
        assert_eq!(found.npm_package.as_deref(), Some("real-name"));
    }

    #[test]
    fn follows_links_to_the_real_file() {
        let dir = tempfile::tempdir().unwrap();
        let real = dir.path().join("lib/node_modules/pkg/bin.js");
        fs::create_dir_all(real.parent().unwrap()).unwrap();
        fs::write(&real, "").unwrap();
        #[cfg(unix)]
        {
            let link = dir.path().join("claude");
            std::os::unix::fs::symlink(&real, &link).unwrap();
            let found = detect(&link.to_string_lossy());
            assert_eq!(found.source, Source::Npm);
            assert_eq!(found.real_path, fs::canonicalize(&real).unwrap().to_string_lossy());
        }
    }

    #[test]
    fn a_file_with_the_right_digest_is_a_shortcut() {
        let dir = tempfile::tempdir().unwrap();
        let body = "exec '/bin/claude' \"$@\"\n";
        let text = format!("{}{body}", header("claude", false, body));
        let file = dir.path().join("claude");
        fs::write(&file, &text).unwrap();
        assert!(is_access_shim(&file.to_string_lossy(), "claude", false));
        assert!(!is_access_shim(&file.to_string_lossy(), "codex", false));
        fs::write(&file, text.replace("/bin/claude", "/bin/other")).unwrap();
        assert!(!is_access_shim(&file.to_string_lossy(), "claude", false));
        assert!(!is_access_shim(&dir.path().join("none").to_string_lossy(), "claude", false));
        fs::write(&file, "#!/bin/sh\n# only a marker\n").unwrap();
        assert!(!is_access_shim(&file.to_string_lossy(), "claude", false));
    }

    #[test]
    fn join_like_keeps_the_separator_the_base_uses() {
        assert_eq!(join_like("C:\\a\\b\\", &["node_modules", "@x/y", "package.json"]), "C:\\a\\b\\node_modules\\@x\\y\\package.json");
        assert_eq!(join_like("/a/b/", &["c"]), "/a/b/c");
    }
}
