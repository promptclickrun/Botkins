//! Finding Claude Code, against small shell scripts that answer `--version` and `--help` like it does.
//! Every folder is a temporary one; the real PATH, login shell and home are never read.
#![cfg(unix)]

use std::{
    fs,
    os::unix::fs::{PermissionsExt, symlink},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use bk_claude::{
    command::{Env, run_environment},
    finder::{Context, Finder, FinderOptions, Platform, State, older},
};
use sha2::{Digest, Sha256};

const HELP: &str = "Usage: claude [options]\n  -p, --print  Print and exit\n  --output-format <format>  text, json or stream-json";

fn executable(path: &Path, text: &str) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    // Written by a process of its own. While this one had it open for writing, a program that another test starts would have
    // it open too for a moment, and Linux starts no file that is ("Text file busy").
    let written = std::process::Command::new("/bin/sh").args(["-c", "printf '%s' \"$1\" > \"$0\" && chmod 755 \"$0\""]).arg(path).arg(text).status();
    assert!(written.expect("a shell").success());
}

/// A Claude Code stand-in that counts its runs in `<name>.runs` beside it and records its environment in `<name>.env`.
fn fake(dir: &Path, name: &str, version: &str, help: &str) -> PathBuf {
    let file = dir.join(name);
    let (runs, env) = (dir.join(format!("{name}.runs")), dir.join(format!("{name}.env")));
    // Only shell built-ins: the probe's PATH holds the search folders and nothing else.
    let text = format!(
        "#!/bin/sh\necho \"$1\" >> '{runs}'\ncase \"$1\" in\n  --version) export -p > '{env}'; echo '{version} (Claude Code)';;\n  --help) printf '%s\\n' '{help}';;\nesac\n",
        runs = runs.display(),
        env = env.display(),
    );
    executable(&file, &text);
    file
}

fn runs(file: &Path) -> usize {
    fs::read_to_string(format!("{}.runs", file.display())).map_or(0, |text| text.lines().filter(|line| *line == "--version").count())
}

fn context(home: &Path, path: &str) -> Context {
    let env: Env = [("PATH", path), ("HOME", &home.to_string_lossy())].into_iter().map(|(k, v)| (k.to_owned(), v.to_owned())).collect();
    Context {
        env,
        home: home.to_string_lossy().into_owned(),
        platform: Platform::current(),
        system_dirs: Some(Vec::new()),
        login_path: Some(String::new()),
        aliases: Some(String::new()),
        shell: false,
        npm_package: None,
    }
}

fn finder(context: Context) -> Finder {
    let mut options = FinderOptions::host(None);
    options.context = context;
    Finder::new(options)
}

fn in_home() -> (tempfile::TempDir, PathBuf) {
    let root = tempfile::tempdir().unwrap();
    let home = fs::canonicalize(root.path()).unwrap().join("home");
    fs::create_dir_all(&home).unwrap();
    (root, home)
}

#[tokio::test]
async fn finds_claude_on_the_service_path() {
    let (root, home) = in_home();
    let bin = root.path().join("bin");
    let claude = fake(&bin, "claude", "2.1.5", HELP);
    let finder = finder(context(&home, &bin.to_string_lossy()));
    let scan = finder.scan(true).await.unwrap();
    let selected = scan.selected.as_ref().unwrap();
    assert_eq!((selected.path.as_str(), selected.version.as_str(), selected.state), (claude.to_str().unwrap(), "2.1.5", State::Ready));
    assert_eq!(selected.source, "Service PATH");
    assert_eq!(finder.locate().await.unwrap().as_deref(), claude.to_str());
}

#[tokio::test]
async fn a_missing_path_entry_is_not_a_missing_install() {
    let (root, home) = in_home();
    let claude = fake(&home.join(".local/bin"), "claude", "2.1.5", HELP);
    let finder = finder(context(&home, &root.path().join("nothing").to_string_lossy()));
    assert_eq!(finder.locate().await.unwrap().as_deref(), claude.to_str());

    let other = fake(&root.path().join("login"), "claude", "2.2.0", HELP);
    let mut with_login = context(&home, "");
    with_login.login_path = Some(root.path().join("login").to_string_lossy().into_owned());
    let found = Finder::new({
        let mut options = FinderOptions::host(None);
        options.context = with_login;
        options
    });
    assert_eq!(found.scan(true).await.unwrap().selected.as_ref().unwrap().source, "Login PATH");
    assert!(found.locate().await.unwrap().is_some_and(|path| path == other.to_string_lossy()));
}

#[tokio::test]
async fn finds_installs_that_version_managers_and_the_installer_make() {
    let (_root, home) = in_home();
    let managed = fake(&home.join(".nvm/versions/node/v20.1.0/bin"), "claude", "2.0.9", HELP);
    let standalone = fake(&home.join(".local/share/claude/versions"), "2.1.7", "2.1.7", HELP);
    let scan = finder(context(&home, "")).scan(true).await.unwrap();
    let paths: Vec<&str> = scan.candidates.iter().map(|item| item.path.as_str()).collect();
    assert!(paths.contains(&managed.to_str().unwrap()) && paths.contains(&standalone.to_str().unwrap()), "{paths:?}");
}

#[tokio::test]
async fn nothing_installed_is_missing_not_an_error() {
    let (root, home) = in_home();
    let finder = finder(context(&home, &root.path().join("empty").to_string_lossy()));
    let scan = finder.scan(true).await.unwrap();
    assert_eq!((scan.state, scan.selected.is_none(), scan.candidates.len()), (State::Missing, true, 0));
    assert_eq!(finder.locate().await.unwrap(), None);
}

#[tokio::test]
async fn a_copy_that_cannot_work_says_why() {
    let (root, home) = in_home();
    let bin = root.path().join("bin");
    // Another program called claude: no --print.
    fake(&bin, "claude", "1.0.0", "Usage: claude [options]");
    let finder = finder(context(&home, &bin.to_string_lossy()));
    let scan = finder.scan(true).await.unwrap();
    assert_eq!(scan.state, State::Incompatible);
    assert_eq!(finder.locate().await.unwrap_err(), "This copy does not support the claude features Botkins needs.");

    let (root, home) = in_home();
    let bin = root.path().join("bin");
    executable(&bin.join("claude"), "#!/bin/sh\nexit 1\n");
    let finder = self::finder(context(&home, &bin.to_string_lossy()));
    assert_eq!(finder.locate().await.unwrap_err(), "The command failed to start. Check its runtime and rescan.");

    let (root, home) = in_home();
    let bin = root.path().join("bin");
    let file = bin.join("claude");
    executable(&file, "#!/bin/sh\n");
    fs::set_permissions(&file, fs::Permissions::from_mode(0o644)).unwrap();
    let finder = self::finder(context(&home, &bin.to_string_lossy()));
    assert_eq!(finder.locate().await.unwrap_err(), "The command is missing or not executable. Check the path and permissions.");
}

#[tokio::test]
async fn a_version_without_digits_is_incompatible() {
    let (root, home) = in_home();
    let bin = root.path().join("bin");
    executable(&bin.join("claude"), "#!/bin/sh\necho hello\n");
    let scan = finder(context(&home, &bin.to_string_lossy())).scan(true).await.unwrap();
    assert_eq!(scan.state, State::Incompatible);
    assert_eq!(scan.candidates[0].version, "");
}

#[tokio::test]
async fn the_probe_never_gets_the_services_secrets() {
    let (root, home) = in_home();
    let bin = root.path().join("bin");
    let claude = fake(&bin, "claude", "2.1.5", HELP);
    let mut context = context(&home, &bin.to_string_lossy());
    context.env.insert("ANTHROPIC_API_KEY".to_owned(), "sk-made-up".to_owned());
    context.env.insert("BOTKINS_KEY_FILE".to_owned(), "/made/up".to_owned());
    context.env.insert("TMPDIR".to_owned(), "/made/tmp".to_owned());
    finder(context).scan(true).await.unwrap();
    // Some shells quote with one mark, some with two.
    let seen = fs::read_to_string(format!("{}.env", claude.display())).unwrap().replace('\'', "\"");
    assert!(!seen.contains("sk-made-up") && !seen.contains("BOTKINS_KEY_FILE"), "{seen}");
    assert!(seen.contains("TMPDIR=\"/made/tmp\"") && seen.contains("DISABLE_AUTOUPDATER=\"1\"") && seen.contains("TERM=\"dumb\""), "{seen}");
}

#[tokio::test]
async fn the_chosen_program_wins_and_a_bad_choice_is_refused() {
    let (root, home) = in_home();
    let bin = root.path().join("bin");
    fake(&bin, "claude", "2.1.5", HELP);
    let chosen = fake(&root.path().join("mine"), "claude", "2.0.0", HELP);
    let mut options = FinderOptions::host(None);
    options.context = context(&home, &bin.to_string_lossy());
    let path = chosen.to_string_lossy().into_owned();
    options.override_path = Arc::new(move || Some(path.clone()));
    let finder = Finder::new(options);
    let scan = finder.scan(true).await.unwrap();
    assert_eq!((scan.selected.as_ref().unwrap().path.as_str(), scan.explicit), (chosen.to_str().unwrap(), true));
    assert_eq!(scan.selected.as_ref().unwrap().source, "Selected path");

    for bad in ["claude", "/a\nb", &format!("/{}", "x".repeat(5000))] {
        let mut options = FinderOptions::host(None);
        options.context = context(&home, "");
        let bad = bad.to_owned();
        options.override_path = Arc::new(move || Some(bad.clone()));
        assert_eq!(Finder::new(options).scan(true).await.unwrap_err(), "Enter the absolute path to the command on this computer.");
    }

    // A chosen program that does not work is not replaced by another.
    let mut options = FinderOptions::host(None);
    options.context = context(&home, &bin.to_string_lossy());
    let missing = root.path().join("gone/claude").to_string_lossy().into_owned();
    options.override_path = Arc::new(move || Some(missing.clone()));
    let scan = Finder::new(options).scan(true).await.unwrap();
    assert!(scan.selected.is_none());
    assert_eq!(scan.state, State::Broken);
}

#[tokio::test]
async fn the_environment_names_a_program_too() {
    let (root, home) = in_home();
    let chosen = fake(&root.path().join("mine"), "claude", "2.0.0", HELP);
    for name in ["BOTKINS_CLAUDE_BINARY", "COMMANDER_CLAUDE_BINARY"] {
        let mut context = context(&home, "");
        context.env.insert(name.to_owned(), chosen.to_string_lossy().into_owned());
        assert_eq!(finder(context).choice().unwrap().as_deref(), chosen.to_str());
    }
    // An empty new spelling never hides the old one.
    let mut context = context(&home, "");
    context.env.insert("BOTKINS_CLAUDE_BINARY".to_owned(), String::new());
    context.env.insert("COMMANDER_CLAUDE_BINARY".to_owned(), chosen.to_string_lossy().into_owned());
    assert_eq!(finder(context).choice().unwrap().as_deref(), chosen.to_str());
}

#[tokio::test]
async fn a_choice_is_kept_in_the_settings_folder() {
    let (root, home) = in_home();
    let bin = root.path().join("bin");
    fake(&bin, "claude", "2.1.5", HELP);
    let chosen = fake(&root.path().join("mine"), "claude", "2.0.0", HELP);
    let data = root.path().join("data/settings");
    let mut options = FinderOptions::host(Some(data.clone()));
    options.context = context(&home, &bin.to_string_lossy());
    let finder = Finder::new(options.clone());

    let stopped = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let flag = stopped.clone();
    let scan = finder
        .select(chosen.to_str(), async move {
            flag.store(true, std::sync::atomic::Ordering::SeqCst);
            Ok(())
        })
        .await
        .unwrap();
    assert!(stopped.load(std::sync::atomic::Ordering::SeqCst));
    assert_eq!(scan.selected.as_ref().unwrap().path, chosen.to_string_lossy());
    let saved = fs::read_to_string(data.join("cli-path.json")).unwrap();
    assert_eq!(serde_json::from_str::<serde_json::Value>(&saved).unwrap()["path"], chosen.to_str().unwrap());
    assert_eq!(fs::metadata(data.join("cli-path.json")).unwrap().permissions().mode() & 0o777, 0o600);
    assert_eq!(fs::metadata(&data).unwrap().permissions().mode() & 0o777, 0o700);
    // A new finder reads the choice back.
    assert_eq!(Finder::new(options.clone()).choice().unwrap().as_deref(), chosen.to_str());
    assert_eq!(finder.locate().await.unwrap().as_deref(), chosen.to_str());

    finder.select(None, async { Ok(()) }).await.unwrap();
    assert_eq!(Finder::new(options.clone()).choice().unwrap(), None);
    assert_eq!(fs::read_to_string(data.join("cli-path.json")).unwrap(), r#"{"path":null}"#);

    // A program that does not work is not saved, and nothing is stopped for it.
    let broken = root.path().join("broken/claude");
    executable(&broken, "#!/bin/sh\nexit 2\n");
    let error = finder.select(broken.to_str(), async { panic!("stopped for nothing") }).await.unwrap_err();
    assert_eq!(error, "The command failed to start. Check its runtime and rescan.");
    assert_eq!(Finder::new(options).choice().unwrap(), None);
}

#[tokio::test]
async fn a_choice_cannot_be_saved_against_an_override_or_without_a_folder() {
    let (root, home) = in_home();
    let chosen = fake(&root.path().join("mine"), "claude", "2.0.0", HELP);
    let mut with_env = context(&home, "");
    with_env.env.insert("BOTKINS_CLAUDE_BINARY".to_owned(), chosen.to_string_lossy().into_owned());
    let mut options = FinderOptions::host(Some(root.path().join("data")));
    options.context = with_env;
    let error = Finder::new(options).select(None, async { Ok(()) }).await.unwrap_err();
    assert_eq!(error, "This computer sets the command path in its environment. Clear that override before choosing a different copy.");
    assert_eq!(finder(context(&home, "")).select(None, async { Ok(()) }).await.unwrap_err(), "This provider has no settings folder.");
    let mut options = FinderOptions::host(Some(root.path().join("data")));
    options.context = context(&home, "");
    assert_eq!(
        Finder::new(options).select(Some("relative/claude"), async { Ok(()) }).await.unwrap_err(),
        "Enter the absolute path to the command on this computer."
    );
}

fn shortcut(command: &str, body: &str) -> String {
    let digest: String = Sha256::digest(body.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect();
    format!("#!/bin/sh\n# Botkins command access: {command} {digest}\n{body}")
}

#[tokio::test]
async fn a_shortcut_botkins_added_is_not_a_candidate() {
    let (root, home) = in_home();
    let original = fake(&root.path().join("real"), "claude", "2.1.5", HELP);
    let bin = root.path().join("bin");
    let body = format!("exec '{}' \"$@\"\n", original.display());
    executable(&bin.join("claude"), &shortcut("claude", &body));
    let finder = finder(context(&home, &format!("{}:{}", bin.display(), original.parent().unwrap().display())));
    let scan = finder.scan(true).await.unwrap();
    assert_eq!(scan.candidates.len(), 1);
    assert_eq!(scan.selected.as_ref().unwrap().path, original.to_string_lossy());

    let mut options = FinderOptions::host(None);
    options.context = context(&home, "");
    let path = bin.join("claude").to_string_lossy().into_owned();
    options.override_path = Arc::new(move || Some(path.clone()));
    assert_eq!(Finder::new(options).scan(true).await.unwrap_err(), "Choose the original command, not the shortcut Botkins added.");
}

#[tokio::test]
async fn one_install_reached_two_ways_is_one_candidate() {
    let (root, home) = in_home();
    let real = fake(&root.path().join("real"), "claude", "2.1.5", HELP);
    let (one, two) = (root.path().join("one"), root.path().join("two"));
    fs::create_dir_all(&one).unwrap();
    fs::create_dir_all(&two).unwrap();
    symlink(&real, one.join("claude")).unwrap();
    symlink(&real, two.join("claude")).unwrap();
    let scan = finder(context(&home, &format!("{}:{}", one.display(), two.display()))).scan(true).await.unwrap();
    assert_eq!(scan.candidates.len(), 1);
    assert_eq!(scan.candidates[0].path, one.join("claude").to_string_lossy());
}

#[tokio::test]
async fn an_alias_in_the_login_shell_points_at_a_program() {
    let (root, home) = in_home();
    let aliased = fake(&root.path().join("elsewhere"), "claude-real", "2.1.5", HELP);
    let mut context = context(&home, "");
    context.aliases = Some(format!("claude={}\nother=/bin/ls\n", aliased.display()));
    let scan = finder(context.clone()).scan(true).await.unwrap();
    assert_eq!(scan.selected.as_ref().unwrap().source, "Login alias");
    assert!(scan.alias);

    // A name is looked for in the search folders; anything compound is ignored.
    context.env.insert("PATH".to_owned(), aliased.parent().unwrap().to_string_lossy().into_owned());
    context.aliases = Some("alias claude='claude-real'".to_owned());
    assert_eq!(finder(context.clone()).scan(true).await.unwrap().selected.clone().unwrap().path, aliased.to_string_lossy());
    context.aliases = Some("claude=claude-real --flag".to_owned());
    context.env.insert("PATH".to_owned(), String::new());
    assert_eq!(finder(context).scan(true).await.unwrap().state, State::Missing);
}

#[tokio::test]
async fn the_sdk_copy_is_the_last_choice_unless_the_installed_one_is_too_old() {
    let (root, home) = in_home();
    let installed = fake(&root.path().join("bin"), "claude", "2.1.3", HELP);
    let sdk = fake(&root.path().join("sdk"), "claude", "2.1.9", HELP);
    let build = |wanted: &str| {
        let mut options = FinderOptions::host(None);
        options.context = context(&home, &root.path().join("bin").to_string_lossy());
        options.bundled = Some(sdk.to_string_lossy().into_owned());
        options.wanted = Some(wanted.to_owned());
        Finder::new(options)
    };
    let current = build("2.1.3");
    let scan = current.scan(true).await.unwrap();
    assert_eq!(scan.selected.as_ref().unwrap().path, installed.to_string_lossy());
    assert!(current.is_current());
    assert_eq!(scan.candidates.len(), 2);

    let old = build("2.1.5");
    let scan = old.scan(true).await.unwrap();
    let selected = scan.selected.as_ref().unwrap();
    assert_eq!((selected.path.as_str(), selected.bundled, selected.source.as_str()), (sdk.to_str().unwrap(), true, "Bundled with Botkins"));
    assert!(old.is_current());
    // A bundled program never updates itself.
    let env = old.environment(&Env::new()).await;
    assert_eq!(env.get("DISABLE_AUTOUPDATER").map(String::as_str), Some("1"));
}

#[tokio::test]
async fn a_script_for_node_needs_a_node_beside_it_or_on_the_path() {
    let (root, home) = in_home();
    let bin = root.path().join("bin");
    executable(&bin.join("claude"), &format!("#!/usr/bin/env node\n{}", "echo\n"));
    let without = finder(context(&home, &bin.to_string_lossy()));
    assert_eq!(without.locate().await.unwrap_err(), "This command needs Node.js. Install Node.js or choose a standalone copy.");

    // A stand-in node that runs the script as a shell script.
    let tools = root.path().join("tools");
    executable(&tools.join("node"), "#!/bin/sh\nexec /bin/sh \"$@\"\n");
    let script = format!(
        "#!/usr/bin/env node\ncase \"$1\" in\n  --version) echo '2.1.5 (Claude Code)';;\n  --help) printf '%s\\n' '{}';;\nesac\n",
        HELP.replace('\n', "' '")
    );
    executable(&bin.join("claude"), &script);
    let with = finder(context(&home, &format!("{}:{}", bin.display(), tools.display())));
    let scan = with.scan(true).await.unwrap();
    let selected = scan.selected.as_ref().unwrap();
    assert_eq!(selected.node.as_deref(), tools.join("node").to_str());
    // A child of that program finds the same Node.
    let env = with.environment(&Env::new()).await;
    assert!(env["PATH"].starts_with(&format!("{}:", tools.display())), "{}", env["PATH"]);
}

#[tokio::test]
async fn a_scan_is_kept_until_a_file_changes_or_it_is_asked_again() {
    let (root, home) = in_home();
    let bin = root.path().join("bin");
    let claude = fake(&bin, "claude", "2.1.5", HELP);
    let finder = finder(context(&home, &bin.to_string_lossy()));
    let first = finder.scan(false).await.unwrap();
    assert_eq!(runs(&claude), 1);
    let second = finder.scan(false).await.unwrap();
    assert!(Arc::ptr_eq(&first, &second));
    assert_eq!(runs(&claude), 1);
    assert_eq!(finder.locate().await.unwrap().as_deref(), claude.to_str());
    assert_eq!(runs(&claude), 1);

    let fresh = finder.scan(true).await.unwrap();
    assert!(!Arc::ptr_eq(&first, &fresh));
    assert_eq!(runs(&claude), 2);

    // The program was replaced: the next lookup looks again.
    let text = fs::read_to_string(&claude).unwrap();
    fs::write(&claude, format!("{text}# newer\n")).unwrap();
    let again = finder.scan(false).await.unwrap();
    assert!(!Arc::ptr_eq(&fresh, &again));
    assert_eq!(runs(&claude), 3);
}

#[tokio::test]
async fn scans_that_start_together_share_one() {
    let (root, home) = in_home();
    let bin = root.path().join("bin");
    let claude = fake(&bin, "claude", "2.1.5", HELP);
    let finder = finder(context(&home, &bin.to_string_lossy()));
    let (a, b, c) = tokio::join!(finder.scan(false), finder.scan(false), finder.scan(false));
    let (a, b, c) = (a.unwrap(), b.unwrap(), c.unwrap());
    assert!(Arc::ptr_eq(&a, &b) && Arc::ptr_eq(&b, &c));
    assert_eq!(runs(&claude), 1);
}

#[tokio::test]
async fn a_scan_that_found_nothing_is_not_kept() {
    let (root, home) = in_home();
    let bin = root.path().join("bin");
    let finder = finder(context(&home, &bin.to_string_lossy()));
    assert_eq!(finder.locate().await.unwrap(), None);
    // Installed a moment later: the next lookup sees it.
    let claude = fake(&bin, "claude", "2.1.5", HELP);
    assert_eq!(finder.locate().await.unwrap().as_deref(), claude.to_str());
}

#[tokio::test]
async fn broken_installs_do_not_hide_a_working_one_further_down() {
    let (root, home) = in_home();
    let mut folders = Vec::new();
    for index in 0..14 {
        let dir = root.path().join(format!("broken{index:02}"));
        executable(&dir.join("claude"), "#!/bin/sh\nexit 1\n");
        folders.push(dir.to_string_lossy().into_owned());
    }
    let good = fake(&root.path().join("good"), "claude", "2.1.5", HELP);
    folders.push(good.parent().unwrap().to_string_lossy().into_owned());
    let scan = finder(context(&home, &folders.join(":"))).scan(true).await.unwrap();
    assert_eq!(scan.selected.as_ref().unwrap().path, good.to_string_lossy());
    assert_eq!(scan.candidates.len(), 15);
}

#[tokio::test]
async fn the_environment_for_claude_code() {
    let (root, home) = in_home();
    let bin = root.path().join("bin");
    let mut context = context(&home, &format!("{0}:{0}:relative/bin:{1}", bin.display(), root.path().join("two").display()));
    for (key, value) in [
        ("ELECTRON_RUN_AS_NODE", "1"),
        ("BOTKINS_KEY_FILE", "/k"),
        ("BOTKINS_KEY_SOURCE", "file"),
        ("CLAUDECODE", "1"),
        ("CLAUDE_CODE_SESSION_ID", "s"),
        ("KEEP", "yes"),
    ] {
        context.env.insert(key.to_owned(), value.to_owned());
    }
    let finder = finder(context);
    let env = finder.claude_environment().await;
    let path: Vec<&str> = env["PATH"].split(':').collect();
    assert_eq!(&path[..2], [bin.to_str().unwrap(), root.path().join("two").to_str().unwrap()]);
    assert!(path.iter().all(|dir| Path::new(dir).is_absolute()) && path.iter().filter(|dir| **dir == bin.to_str().unwrap()).count() == 1);
    assert!(path.contains(&home.join(".local/bin").to_str().unwrap()));
    for gone in ["ELECTRON_RUN_AS_NODE", "BOTKINS_KEY_FILE", "BOTKINS_KEY_SOURCE", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID"] {
        assert!(!env.contains_key(gone), "{gone}");
    }
    assert_eq!(env["KEEP"], "yes");
    assert_eq!(env["CLAUDE_CODE_ENTRYPOINT"], "botkins");
    assert_eq!(env["ENABLE_CLAUDEAI_MCP_SERVERS"], "false");
    assert_eq!(env["MCP_TOOL_TIMEOUT"], "900000");
    assert_eq!(env["CLAUDE_CODE_AUTO_CONNECT_IDE"], "0");
    assert_eq!(env["CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL"], "1");
}

#[test]
fn an_unknown_version_counts_as_older() {
    assert!(older("", "1.0.0"));
    assert!(older("2.1.325", "2.1.327"));
    assert!(!older("2.1.327", "2.1.327"));
    assert!(!older("2.2.0", "2.1.327"));
    assert!(older("1.9.9", "2.0.0"));
    assert!(!older("2.1", "2.1.0"));
    assert!(older("2.1.x", "2.1.1"));
}

struct NoTools;

impl bk_claude::bridge::ToolBridge for NoTools {
    fn open<'a>(
        &'a self,
        _: &'a [bk_claude::tools::ListedTool],
    ) -> futures_util::future::BoxFuture<'a, Result<Arc<dyn bk_claude::bridge::Endpoint>, bk_claude::error::PlanError>> {
        Box::pin(async { Err(bk_claude::error::PlanError::api("no tools here")) })
    }
}

#[tokio::test]
async fn the_service_is_given_the_program_the_environment_and_its_folders() {
    let (root, home) = in_home();
    let bin = root.path().join("bin");
    let claude = fake(&bin, "claude", "2.1.5", HELP);
    let finder = finder(context(&home, &bin.to_string_lossy()));
    let data = root.path().join("data");
    let provider = finder.provider(&data, Arc::new(NoTools), None);
    let run = provider().await.unwrap();
    assert_eq!(run.file.as_deref(), claude.to_str());
    assert_eq!((run.cwd, run.tmp), (data.join("harness/claude"), Some(data.join("harness/claude-tmp"))));
    assert_eq!(run.env["CLAUDE_CODE_ENTRYPOINT"], "botkins");

    // Nothing installed: no file, and the turn says so. A copy that cannot work: the reason.
    let empty = self::finder(context(&home, &root.path().join("none").to_string_lossy())).provider(&data, Arc::new(NoTools), None);
    assert_eq!(empty().await.unwrap().file, None);
    let other = root.path().join("other");
    fake(&other, "claude", "1.0.0", "no flags here");
    let bad = self::finder(context(&home, &other.to_string_lossy())).provider(&data, Arc::new(NoTools), None);
    assert_eq!(bad().await.err().unwrap().message, "This copy does not support the claude features Botkins needs.");
}

/// A stand-in that notes each time it is asked its version in `<path>.started`, answers after `seconds`, and then
/// notes `<path>.answered`. A copy that was given up on never gets that far.
fn slow(file: &Path, seconds: u32, version: &str) -> String {
    let note = file.display().to_string();
    executable(
        file,
        &format!(
            "#!/bin/sh\nif [ \"$1\" = --version ]; then echo x >> '{note}.started'; /bin/sleep {seconds}; echo x >> '{note}.answered'; \
             echo '{version} (Claude Code)'; else printf '%s\\n' '{HELP}'; fi\n"
        ),
    );
    note
}

fn noted(path: &str, what: &str) -> usize {
    fs::read_to_string(format!("{path}.{what}")).map_or(0, |text| text.lines().count())
}

async fn until(path: &str, what: &str) {
    for _ in 0..400 {
        if noted(path, what) > 0 {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("{path} never noted {what}");
}

/// A finder that looks on `path` and keeps the person's choice in `data`.
fn keeping(home: &Path, path: &Path, data: &Path) -> Finder {
    let mut options = FinderOptions::host(Some(data.to_path_buf()));
    options.context = context(home, &path.to_string_lossy());
    Finder::new(options)
}

fn chose(data: &Path, path: &str) {
    fs::create_dir_all(data).unwrap();
    fs::write(data.join("cli-path.json"), serde_json::json!({ "path": path }).to_string()).unwrap();
}

#[tokio::test]
async fn a_chosen_copy_is_checked_alone() {
    let (root, home) = in_home();
    let other = slow(&root.path().join("bin/claude"), 4, "2.1.5");
    let chosen = fake(&root.path().join("mine"), "claude", "2.0.0", HELP);
    let data = root.path().join("data");
    chose(&data, chosen.to_str().unwrap());
    let finder = keeping(&home, &root.path().join("bin"), &data);
    assert_eq!(finder.locate().await.unwrap().as_deref(), chosen.to_str());
    assert_eq!(noted(&other, "started"), 0, "a chosen copy starts no other");
    // Settings still gets every copy, not the one a turn looked at.
    assert_eq!(finder.scan(false).await.unwrap().candidates.len(), 2);
}

#[tokio::test]
async fn a_turn_does_not_wait_for_a_settings_scan() {
    let (root, home) = in_home();
    let other = slow(&root.path().join("bin/claude"), 4, "2.1.5");
    let chosen = fake(&root.path().join("mine"), "claude", "2.0.0", HELP);
    let data = root.path().join("data");
    chose(&data, chosen.to_str().unwrap());
    let finder = keeping(&home, &root.path().join("bin"), &data);
    let settings = tokio::spawn({
        let finder = finder.clone();
        async move { finder.scan(true).await }
    });
    until(&other, "started").await;
    assert_eq!(finder.locate().await.unwrap().as_deref(), chosen.to_str());
    assert_eq!(noted(&other, "answered"), 0, "the turn waited with Settings");
    assert_eq!(finder.selected().unwrap().path, chosen.to_string_lossy(), "the copy is known as soon as it is located");
    let all = settings.await.unwrap().unwrap();
    assert_eq!(all.selected.as_ref().unwrap().path, chosen.to_string_lossy());
    assert_eq!(all.candidates.len(), 2, "Settings still lists every copy");
}

#[tokio::test]
async fn a_preferred_copy_still_wins_for_a_turn() {
    let (root, home) = in_home();
    fake(&root.path().join("bin"), "claude", "2.1.3", HELP);
    let sdk = slow(&root.path().join("sdk/claude"), 1, "2.1.9");
    let mut options = FinderOptions::host(None);
    options.context = context(&home, &root.path().join("bin").to_string_lossy());
    options.bundled = Some(sdk.clone());
    options.wanted = Some("2.1.5".to_owned());
    assert_eq!(Finder::new(options).locate().await.unwrap(), Some(sdk));
}

#[tokio::test]
async fn turns_that_ask_together_share_one_look() {
    let (root, home) = in_home();
    let broken = root.path().join("mine/claude").display().to_string();
    executable(Path::new(&broken), &format!("#!/bin/sh\necho x >> '{broken}.started'\nexit 2\n"));
    let data = root.path().join("data");
    chose(&data, &broken);
    let finder = keeping(&home, &root.path().join("bin"), &data);
    let (one, other) = tokio::join!(finder.locate(), finder.locate());
    assert_eq!(one.unwrap_err(), "The command failed to start. Check its runtime and rescan.");
    assert_eq!(other.unwrap_err(), "The command failed to start. Check its runtime and rescan.");
    assert_eq!(noted(&broken, "started"), 1);
    // A look that found nothing to run is not kept.
    finder.locate().await.unwrap_err();
    assert_eq!(noted(&broken, "started"), 2);
}

#[tokio::test]
async fn saving_a_different_copy_drops_the_look_under_way() {
    let (root, home) = in_home();
    let before = slow(&root.path().join("mine/before"), 2, "2.1.5");
    let after = fake(&root.path().join("mine"), "after", "2.1.5", HELP).display().to_string();
    let data = root.path().join("data");
    chose(&data, &before);
    let finder = keeping(&home, &root.path().join("bin"), &data);
    let turn = tokio::spawn({
        let finder = finder.clone();
        async move { finder.locate().await }
    });
    until(&before, "started").await;
    finder.select(Some(&after), async { Ok(()) }).await.unwrap();
    assert_eq!(finder.locate().await.unwrap().as_deref(), Some(after.as_str()));
    assert_eq!(noted(&before, "answered"), 0, "the next turn joined the old look");
    assert_eq!(turn.await.unwrap().unwrap(), Some(before), "the turn that asked has its answer");
    assert_eq!(finder.selected().unwrap().path, after, "the old answer is not kept");
}

#[tokio::test]
async fn the_certificate_files_a_person_names_reach_claude_code() {
    let (_root, home) = in_home();
    let named = [("NODE_EXTRA_CA_CERTS", "/company/extra.pem"), ("SSL_CERT_FILE", "/company/store.pem"), ("SSL_CERT_DIR", "/company/certs")];
    let mut context = context(&home, "");
    context.env.extend(named.map(|(name, value)| (name.to_owned(), value.to_owned())));
    // As a run is started: the provider's environment, then the run's own changes to it.
    let given = run_environment(&finder(context).claude_environment().await, None, false);
    for (name, value) in named {
        assert_eq!(given.get(name).map(String::as_str), Some(value), "{name}");
    }
}
