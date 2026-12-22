//! Finding the person's own copy of a provider's command. Ported from desktop/test/cli-resolver.test.mjs: every case
//! runs scripted programs in a temporary home, so nothing of the real computer is looked at.
#![cfg(unix)]

use std::{
    collections::BTreeMap,
    os::unix::fs::{PermissionsExt, symlink},
    path::{Path, PathBuf},
};

use bk_plans::{
    cli::{Login, Machine},
    resolver::{CliOptions, ProviderCli},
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
