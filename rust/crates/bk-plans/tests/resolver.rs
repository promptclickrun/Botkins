//! Finding the person's own copy of a provider's command. Ported from desktop/test/cli-resolver.test.mjs: every case
//! runs scripted programs in a temporary home, so nothing of the real computer is looked at.
#![cfg(unix)]

use std::{
    collections::BTreeMap,
    os::unix::fs::{PermissionsExt, symlink},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use bk_base::json;
use bk_plans::{
    cli::{Login, Machine},
    resolver::{Candidate, CliOptions, Prefer, ProviderCli},
};
use tempfile::TempDir;

struct Fixture {
    home: PathBuf,
    bin: PathBuf,
    _dir: TempDir,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().expect("a folder");
        let home = std::fs::canonicalize(dir.path()).expect("its real path");
        let bin = home.join("service");
        Self { home, bin, _dir: dir }
    }

    fn options(&self, command: &str, login: Option<&Login>, aliases: &str, env: &[(&str, &str)]) -> CliOptions {
        let mut options = CliOptions::new(command, Some(&self.home.join("data")));
        let mut vars = BTreeMap::from([("HOME".to_owned(), self.home.display().to_string()), ("PATH".to_owned(), self.bin.display().to_string())]);
        vars.extend(env.iter().map(|(name, value)| ((*name).to_owned(), (*value).to_owned())));
        options.machine = Machine {
            env: vars,
            home: self.home.display().to_string(),
            platform: bk_core::platform().to_owned(),
            system_dirs: Some(Vec::new()),
            login: Some(login.cloned().unwrap_or_else(|| Login { path: String::new(), aliases: aliases.to_owned() })),
        };
        options
    }

    fn file(&self, path: &Path, text: &str) -> String {
        std::fs::create_dir_all(path.parent().expect("a folder")).expect("a folder");
        std::fs::write(path, text).expect("a file");
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).expect("its mode");
        path.display().to_string()
    }

    fn cli(&self, path: &Path, version: &str, help: &str) -> String {
        self.file(path, &format!("#!/bin/sh\nif [ \"$1\" = --version ]; then echo '{version} (Claude Code)'; else echo '{help}'; fi\n"))
    }

    fn good(&self, path: &Path) -> String {
        self.cli(path, "1.2.3", "--print --output-format stream-json")
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn split_npm_prefixes_login_path_and_repeated_links_keep_one_package() {
    let fixture = Fixture::new();
    let login = fixture.home.join("login");
    let prefix = fixture.home.join("custom npm");
    // The command on PATH is some other utility; npm of the login shell names the real prefix.
    fixture.cli(&fixture.bin.join("claude"), "9.1.2", "some other utility");
    fixture.file(&fixture.bin.join("npm"), &format!("#!/bin/sh\necho '{}/empty'", fixture.home.display()));
    fixture.file(&login.join("npm"), &format!("#!/bin/sh\n[ \"$*\" = 'prefix -g' ] && echo '{}'", prefix.display()));
    let target = fixture.good(&prefix.join("lib/node_modules/@anthropic-ai/claude-code/cli.js"));
    let alias = prefix.join("bin/claude");
    std::fs::create_dir_all(alias.parent().expect("a folder")).expect("a folder");
    symlink(&target, &alias).expect("a link");
    let resolver = ProviderCli::new(fixture.options("claude", Some(&Login { path: login.display().to_string(), aliases: String::new() }), "", &[]));
    assert_eq!(resolver.locate().await.expect("a scan"), Some(alias.display().to_string()));
    symlink(&target, login.join("claude")).expect("a link");
    let result = resolver.scan(true).await.expect("a scan");
    assert_eq!(result.candidates.len(), 2);
    assert_eq!(result.candidates[0].state, "incompatible");
    let selected = result.selected.as_ref().expect("a selection");
    assert_eq!(selected.real_path, target);
    assert_eq!(selected.version, "1.2.3");
    assert!(selected.source.to_lowercase().contains("npm"), "{}", selected.source);
}

#[tokio::test(flavor = "multi_thread")]
async fn discovery_continues_past_a_full_batch_of_incompatible_commands() {
    let fixture = Fixture::new();
    let dirs: Vec<PathBuf> = (0..13).map(|i| fixture.home.join(format!(".nvm/versions/node/v24.{}.0/bin", 12 - i))).collect();
    for dir in &dirs[..12] {
        fixture.cli(&dir.join("claude"), "1.0.0", "unrelated program");
    }
    let good = fixture.good(&dirs[12].join("claude"));
    let result = ProviderCli::new(fixture.options("claude", None, "", &[])).scan(true).await.expect("a scan");
    assert_eq!(result.selected.as_ref().map(|each| each.path.clone()), Some(good));
    assert_eq!(result.candidates.iter().filter(|each| each.state == "incompatible").count(), 12);
}

#[tokio::test(flavor = "multi_thread")]
async fn simple_login_aliases_resolve_and_the_environment_override_wins() {
    let fixture = Fixture::new();
    let alias = fixture.good(&fixture.home.join("custom tools/agent"));
    let aliases = format!("alias claude='{alias}'");
    let resolver = ProviderCli::new(fixture.options("claude", None, &aliases, &[]));
    assert_eq!(resolver.locate().await.expect("located"), Some(alias.clone()));
    let env_path = fixture.cli(&fixture.home.join("fixed/claude"), "2.4.1", "--print --output-format stream-json");
    let resolver = ProviderCli::new(fixture.options("claude", None, &aliases, &[("BOTKINS_CLAUDE_BINARY", &env_path)]));
    assert_eq!(resolver.locate().await.expect("located"), Some(env_path.clone()));
    let refused = resolver.select(Some(&alias), || async { Ok(()) }).await.expect_err("the environment decides");
    assert!(refused.message().contains("override"), "{}", refused.message());
    std::fs::remove_file(&env_path).expect("removed");
    let missing = resolver.locate().await.expect_err("the chosen file is gone");
    assert!(missing.message().contains("missing"), "{}", missing.message());
}

#[tokio::test(flavor = "multi_thread")]
async fn an_explicit_choice_survives_upgrades_and_removals() {
    let fixture = Fixture::new();
    let first = fixture.good(&fixture.home.join(".nvm/versions/node/v24.9.0/bin/claude"));
    let other = fixture.cli(&fixture.home.join("private/claude"), "2.1.0", "--print --output-format stream-json");
    let resolver = ProviderCli::new(fixture.options("claude", None, "", &[]));
    resolver.select(Some(&other), || async { Ok(()) }).await.expect("selected");
    // A new resolver over the same data folder finds the choice again.
    let restarted = ProviderCli::new(fixture.options("claude", None, "", &[]));
    assert_eq!(restarted.locate().await.expect("located"), Some(other.clone()));
    fixture.cli(Path::new(&other), "2.2.0", "--print --output-format stream-json");
    assert_eq!(restarted.scan(true).await.expect("a scan").selected.as_ref().map(|each| each.version.clone()), Some("2.2.0".to_owned()));
    // The chosen copy is removed: the scan is broken, and still lists the copy that works.
    std::fs::remove_file(&other).expect("removed");
    let gone = restarted.scan(true).await.expect("a scan");
    assert_eq!(gone.state, "broken");
    assert!(gone.selected.is_none());
    assert!(gone.candidates.iter().any(|each| each.path == first && each.state == "ready"));
    // A relative path is refused; no path goes back to finding one.
    let relative = restarted.select(Some("relative/path"), || async { Ok(()) }).await.expect_err("refused");
    assert!(relative.message().to_lowercase().contains("absolute"), "{}", relative.message());
    restarted.select(None, || async { Ok(()) }).await.expect("cleared");
    assert_eq!(restarted.locate().await.expect("located"), Some(first.clone()));
    // A copy that can't be run any more is broken.
    std::fs::set_permissions(&first, std::fs::Permissions::from_mode(0o600)).expect("its mode");
    assert_eq!(restarted.scan(true).await.expect("a scan").state, "broken");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_choice_another_process_made_is_followed_without_a_restart() {
    let fixture = Fixture::new();
    let first = fixture.good(&fixture.home.join(".nvm/versions/node/v24.9.0/bin/claude"));
    let other = fixture.cli(&fixture.home.join("private/claude"), "2.1.0", "--print --output-format stream-json");
    // Two resolvers over one data folder stand for the workspace's process and the harness's.
    let mine = ProviderCli::new(fixture.options("claude", None, "", &[]));
    let theirs = ProviderCli::new(fixture.options("claude", None, "", &[]));
    assert_eq!(mine.locate().await.expect("located"), Some(first.clone()));
    theirs.select(Some(&other), || async { Ok(()) }).await.expect("selected by the other");
    assert_eq!(mine.locate().await.expect("located"), Some(other.clone()), "the new choice is seen at once");
    theirs.select(None, || async { Ok(()) }).await.expect("cleared by the other");
    assert_eq!(mine.locate().await.expect("located"), Some(first));
}

const HELP: &str = "--print --output-format stream-json";

impl Fixture {
    /// A stand-in that notes each time it is asked its version in `<path>.started`, answers after `seconds`,
    /// and then notes `<path>.answered`. A copy that was given up on never gets that far.
    fn slow(&self, path: &Path, seconds: u32, version: &str) -> String {
        let note = path.display();
        self.file(
            path,
            &format!(
                "#!/bin/sh\nif [ \"$1\" = --version ]; then echo x >> '{note}.started'; /bin/sleep {seconds}; echo x >> '{note}.answered'; \
                 echo '{version} (Claude Code)'; else echo '{HELP}'; fi\n"
            ),
        )
    }

    /// Folders in the home, searched in the order given.
    fn path(&self, names: &[&str]) -> String {
        names.iter().map(|name| self.home.join(name).display().to_string()).collect::<Vec<_>>().join(":")
    }
}

fn noted(path: &str, what: &str) -> usize {
    std::fs::read_to_string(format!("{path}.{what}")).map_or(0, |text| text.lines().count())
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

/// The copy the resolver holds as the one in use.
fn held(resolver: &ProviderCli) -> Option<String> {
    resolver.selected().map(|each| each.path)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_turn_takes_the_first_copy_that_works_without_waiting_for_a_stale_one() {
    let fixture = Fixture::new();
    fixture.file(&fixture.home.join("one/claude"), "#!/bin/sh\nexit 2\n");
    // The second copy answers after the third: the order of the search decides, not who is fastest.
    let second = fixture.slow(&fixture.home.join("two/claude"), 1, "1.0.0");
    fixture.cli(&fixture.home.join("three/claude"), "2.0.0", HELP);
    let stale = fixture.slow(&fixture.home.join("four/claude"), 4, "3.0.0");
    let path = fixture.path(&["one", "two", "three", "four"]);
    let resolver = ProviderCli::new(fixture.options("claude", None, "", &[("PATH", &path)]));
    assert_eq!(resolver.locate().await.expect("located"), Some(second.clone()));
    assert_eq!(noted(&stale, "answered"), 0, "the turn waited for a stale copy");
    assert_eq!(held(&resolver), Some(second.clone()), "the copy is known as soon as it is located");
    let all = resolver.scan(true).await.expect("a scan");
    assert_eq!(all.selected.as_ref().map(|each| each.path.clone()), Some(second), "a whole scan chooses the same copy");
    assert_eq!(all.candidates.len(), 4);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_chosen_copy_is_checked_alone() {
    let fixture = Fixture::new();
    let chosen = fixture.good(&fixture.home.join("private/claude"));
    let other = fixture.slow(&fixture.bin.join("claude"), 4, "1.0.0");
    for prefer in [false, true] {
        let mut options = fixture.options("claude", None, "", &[("BOTKINS_CLAUDE_BINARY", &chosen)]);
        options.prefer = prefer.then(|| Arc::new(|ready: &[Candidate]| ready.last().cloned()) as Prefer);
        assert_eq!(ProviderCli::new(options).locate().await.expect("located"), Some(chosen.clone()));
        assert_eq!(noted(&other, "started"), 0, "a chosen copy starts no other (prefer rule: {prefer})");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_turn_does_not_wait_for_a_settings_scan() {
    let fixture = Fixture::new();
    let good = fixture.good(&fixture.home.join("one/claude"));
    let stale = fixture.slow(&fixture.home.join("two/claude"), 4, "1.0.0");
    let path = fixture.path(&["one", "two"]);
    let resolver = ProviderCli::new(fixture.options("claude", None, "", &[("PATH", &path)]));
    let settings = tokio::spawn({
        let resolver = resolver.clone();
        async move { resolver.scan(true).await }
    });
    until(&stale, "started").await;
    assert_eq!(resolver.locate().await.expect("located"), Some(good.clone()));
    assert_eq!(noted(&stale, "answered"), 0, "the turn waited with Settings");
    let all = settings.await.expect("joined").expect("a scan");
    assert_eq!(all.selected.as_ref().map(|each| each.path.clone()), Some(good));
    assert_eq!(all.candidates.len(), 2, "Settings still lists every copy");
}

#[tokio::test(flavor = "multi_thread")]
async fn what_a_turn_looked_at_is_not_taken_for_the_whole_list() {
    let fixture = Fixture::new();
    let first = fixture.slow(&fixture.home.join("one/claude"), 0, "1.0.0");
    fixture.good(&fixture.home.join("two/claude"));
    let path = fixture.path(&["one", "two"]);
    let resolver = ProviderCli::new(fixture.options("claude", None, "", &[("PATH", &path)]));
    assert_eq!(resolver.locate().await.expect("located"), Some(first.clone()));
    assert_eq!(resolver.locate().await.expect("located"), Some(first.clone()));
    assert_eq!(noted(&first, "started"), 1, "a recent answer is used again");
    assert_eq!(resolver.scan(false).await.expect("a scan").candidates.len(), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_prefer_rule_still_picks_its_copy() {
    let fixture = Fixture::new();
    fixture.cli(&fixture.home.join("one/claude"), "1.0.0", HELP);
    let newer = fixture.slow(&fixture.home.join("two/claude"), 1, "2.0.0");
    let path = fixture.path(&["one", "two"]);
    let mut options = fixture.options("claude", None, "", &[("PATH", &path)]);
    options.prefer = Some(Arc::new(|ready: &[Candidate]| ready.iter().find(|each| each.version == "2.0.0").cloned()));
    assert_eq!(ProviderCli::new(options).locate().await.expect("located"), Some(newer));
}

#[tokio::test(flavor = "multi_thread")]
async fn turns_that_ask_together_share_one_look() {
    let fixture = Fixture::new();
    let broken = fixture.home.join("private/claude").display().to_string();
    fixture.file(Path::new(&broken), &format!("#!/bin/sh\necho x >> '{broken}.started'\nexit 2\n"));
    let resolver = ProviderCli::new(fixture.options("claude", None, "", &[("BOTKINS_CLAUDE_BINARY", &broken)]));
    let (one, other) = tokio::join!(resolver.locate(), resolver.locate());
    let one = one.expect_err("broken");
    assert_eq!(one.message(), "The command failed to start. Check its runtime and rescan.");
    assert_eq!(other.expect_err("broken").message(), one.message());
    assert_eq!(noted(&broken, "started"), 1);
    // A look that found nothing to run is not kept.
    resolver.locate().await.expect_err("still broken");
    assert_eq!(noted(&broken, "started"), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn saving_a_different_copy_drops_the_look_under_way() {
    let fixture = Fixture::new();
    let before = fixture.slow(&fixture.home.join("private/before"), 2, "1.0.0");
    let after = fixture.good(&fixture.home.join("private/after"));
    fixture.file(&fixture.home.join("data/cli-path.json"), &json!({ "path": before }).to_string());
    let resolver = ProviderCli::new(fixture.options("claude", None, "", &[]));
    let turn = tokio::spawn({
        let resolver = resolver.clone();
        async move { resolver.locate().await }
    });
    until(&before, "started").await;
    resolver.select(Some(&after), || async { Ok(()) }).await.expect("selected");
    assert_eq!(resolver.locate().await.expect("located"), Some(after.clone()));
    assert_eq!(noted(&before, "answered"), 0, "the next turn joined the old look");
    assert_eq!(turn.await.expect("joined").expect("located"), Some(before), "the turn that asked has its answer");
    assert_eq!(held(&resolver), Some(after), "the old answer is not kept");
}

/// A copy checked ahead of its turn is given up on once an earlier one works. Codex's probe keeps its
/// program open to talk to it, so it has to be ended then too.
#[tokio::test(flavor = "multi_thread")]
async fn a_copy_checked_ahead_is_not_left_running() {
    let fixture = Fixture::new();
    let works =
        fixture.file(&fixture.home.join("one/codex"), "#!/bin/sh\nread line\n/bin/sleep 1\necho '{\"id\":1,\"result\":{\"userAgent\":\"codex/1.2.3\"}}'\n");
    let hangs = fixture.home.join("two/codex").display().to_string();
    fixture.file(Path::new(&hangs), &format!("#!/bin/sh\necho $$ >> '{hangs}.started'\nexec /bin/sleep 30\n"));
    let path = fixture.path(&["one", "two"]);
    let resolver = ProviderCli::new(fixture.options("codex", None, "", &[("PATH", &path)]));
    assert_eq!(resolver.locate().await.expect("located"), Some(works));
    let pid = std::fs::read_to_string(format!("{hangs}.started")).expect("it was started").trim().to_owned();
    let running = || std::process::Command::new("/bin/kill").args(["-0", &pid]).stderr(std::process::Stdio::null()).status().expect("kill").success();
    for _ in 0..300 {
        if !running() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("the copy checked ahead is still running");
}
