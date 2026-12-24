//! A channel's repository against real git, as in `desktop/test/channel-repo.test.mjs`: a bare "GitHub", the channel's
//! checkout and its worktrees, all in temporary folders. Where the JavaScript moves the base in the middle of a sync by
//! wrapping a method, here the remote's own end does it; a remote that refuses is a few lines of HTTP.

#![cfg(unix)]

mod common;

use std::{
    io::{BufRead, BufReader, Write as _},
    net::TcpListener,
    os::unix::fs::PermissionsExt as _,
    path::{Path, PathBuf},
    process::Command,
    sync::Arc,
};

use bk_base::{Json, JsonMut, Result, Value, json};
use bk_core::{BoxFuture, Event, rules};
use bk_projects::{
    channel_repo::ChannelRepos,
    others::{Gh, Hosting, Others},
};
use bk_state::Docs;
use common::{World, git};
use tempfile::TempDir;

const REPO: &str = "acme/site";

fn identity(dir: &Path) {
    git(dir, &["config", "user.name", "Test"]);
    git(dir, &["config", "user.email", "test@example.com"]);
    git(dir, &["config", "commit.gpgsign", "false"]);
}

/// Git that may refuse. Gives whether it did what it was asked.
fn tries(cwd: &Path, args: &[&str]) -> bool {
    let ran = Command::new("git").args(args).current_dir(cwd).env("GIT_CONFIG_NOSYSTEM", "1").env("GIT_EDITOR", "true").output().expect("git runs");
    ran.status.success()
}

fn write(dir: &Path, file: &str, text: &str) {
    std::fs::write(dir.join(file), text).expect("a file");
}

fn read(dir: &Path, file: &str) -> String {
    std::fs::read_to_string(dir.join(file)).expect("a file")
}

fn commit(dir: &Path, file: &str, text: &str) -> String {
    write(dir, file, text);
    git(dir, &["add", "-A"]);
    git(dir, &["commit", "-q", "-m", &format!("change {file}")]);
    git(dir, &["rev-parse", "HEAD"])
}

fn contains(cwd: &Path, sha: &str) -> bool {
    tries(cwd, &["merge-base", "--is-ancestor", sha, "HEAD"])
}

/// "GitHub" is the bare repository on this computer, and a clone of it is a plain `git clone`.
struct Local {
    remote: String,
}

impl Hosting for Local {
    fn identify(&self, url: &str) -> Option<String> {
        (!url.is_empty()).then(|| REPO.to_owned())
    }

    fn url_of(&self, _repository: &str) -> String {
        self.remote.clone()
    }

    fn checkout(&self, _repository: String, parent: PathBuf) -> BoxFuture<Result<PathBuf>> {
        let remote = self.remote.clone();
        Box::pin(async move {
            git(&parent, &["clone", "-q", &remote, "site"]);
            identity(&parent.join("site"));
            Ok(parent.join("site"))
        })
    }
}

struct NoGh;

impl Gh for NoGh {
    fn run(&self, _args: Vec<String>, _cwd: Option<PathBuf>) -> BoxFuture<bk_projects::others::GhRan> {
        Box::pin(async { bk_projects::others::GhRan { code: 1, stdout: String::new(), stderr: String::new() } })
    }
}

struct Site {
    world: World,
    project: String,
    dir: TempDir,
    upstream: PathBuf,
    remote: PathBuf,
    branch: &'static str,
}

impl Site {
    async fn new() -> Self {
        Self::on("main").await
    }

    async fn on(branch: &'static str) -> Self {
        Self::made(branch, false).await
    }

    /// `linked`: the data folder is reached through a symlink, and git names a checkout there by its real path.
    async fn made(branch: &'static str, linked: bool) -> Self {
        let dir = tempfile::tempdir().expect("a temporary folder");
        let upstream = dir.path().join("upstream");
        git(dir.path(), &["init", "-q", "-b", branch, "upstream"]);
        identity(&upstream);
        commit(&upstream, "shared.txt", "one\ntwo\nthree\n");
        let remote = dir.path().join("remote.git");
        git(dir.path(), &["clone", "-q", "--bare", "upstream", "remote.git"]);
        git(&upstream, &["remote", "add", "origin", &remote.to_string_lossy()]);
        let others = Others { hosting: Arc::new(Local { remote: remote.to_string_lossy().into_owned() }), gh: Some(Arc::new(NoGh)), ..Others::default() };
        let bots = [("lead", "Lead"), ("b2", "Orbit")];
        let world = if linked {
            let holds = tempfile::tempdir().expect("a temporary folder");
            let real = holds.path().canonicalize().expect("a real folder");
            std::fs::create_dir(real.join("real")).expect("a folder");
            std::os::unix::fs::symlink(real.join("real"), real.join("link")).expect("a link");
            World::at(&bots, others, holds, &real.join("link/data"))
        } else {
            World::with(&bots, others)
        };
        let made = world.call("createProject", vec![json!({ "name": "Site" })]).await.expect("a project");
        let project = made.as_str().expect("an id").to_owned();
        Self { world, project, dir, upstream, remote, branch }
    }

    /// Someone else's commit on the base, on "GitHub".
    fn moved(&self, file: &str, text: &str) -> String {
        let sha = commit(&self.upstream, file, text);
        git(&self.upstream, &["push", "-q", "origin", self.branch]);
        sha
    }

    fn repos(&self) -> Arc<ChannelRepos> {
        self.world.feature.channels.repos.clone()
    }

    async fn attach(&self, repository: &str, base: Option<&str>) -> Value {
        let mut input = json!({ "repository": repository });
        if let Some(base) = base {
            input.put("base", base);
        }
        self.repos().attach(&self.world.ws, &self.project, &input, true).await.expect("attached")
    }

    async fn sync(&self) -> Value {
        self.repos().sync(&self.world.ws, &self.project, None, false).await.expect("a sync")
    }

    /// A bot's thread in a worktree of its own.
    async fn thread(&self, prompt: &str) -> String {
        let made = self.world.call("startProjectJob", vec![json!(self.project), json!({ "botIds": ["b2"], "prompt": prompt })]).await.expect("a thread");
        made[0].as_str().expect("a chat").to_owned()
    }

    fn path(&self, chat: &str) -> PathBuf {
        PathBuf::from(self.world.chat(chat).at("job").text("path").expect("a worktree"))
    }

    fn entry(&self, chat: &str) -> Value {
        let view = self.repos().view(&self.world.ws.read(), &self.project);
        view.list("branches").iter().find(|branch| branch.text("chatId") == Some(chat)).expect("the branch").clone()
    }

    fn held(&self) -> Value {
        self.world.ws.read().doc(Docs::Projects, &self.project).cloned().expect("the project")
    }

    fn root(&self) -> PathBuf {
        PathBuf::from(self.held().at("repo").text("root").expect("a checkout"))
    }

    /// Has the remote's end commit on the base after it has answered a fetch: once, or after every one.
    fn moves_after_a_fetch(&self, always: bool) {
        let script = self.dir.path().join("upload-pack.sh");
        let guard = if always { "true".to_owned() } else { format!("[ ! -e '{}' ]", self.dir.path().join("moved").display()) };
        let text = format!(
            "#!/bin/sh\ngit-upload-pack \"$@\"\nif {guard}; then\n  (cd '{}' && date +%s%N >> later.txt && echo x >> later.txt && git add -A && git commit -q -m later && git push -q origin {}) >/dev/null 2>&1\n  : > '{}'\nfi\n",
            self.upstream.display(),
            self.branch,
            self.dir.path().join("moved").display(),
        );
        std::fs::write(&script, text).expect("a script");
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).expect("a program");
        git(&self.root(), &["config", "remote.origin.uploadpack", &script.to_string_lossy()]);
    }

    fn reads_from(&self, url: &str) {
        git(&self.root(), &["remote", "set-url", "origin", url]);
    }
}

/// A server that only refuses, and the URL of the repository it says it has.
fn refusing(status: &'static str, header: &'static str) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").expect("a port");
    let url = format!("http://{}/remote.git", listener.local_addr().expect("an address"));
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let mut lines = BufReader::new(&stream);
            let mut line = String::new();
            while lines.read_line(&mut line).is_ok_and(|read| read > 2) {
                line.clear();
            }
            let _ = (&stream).write_all(format!("HTTP/1.1 {status}\r\n{header}Content-Length: 0\r\nConnection: close\r\n\r\n").as_bytes());
        }
    });
    url
}

/// A port nobody listens on.
fn nobody() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").expect("a port");
    format!("http://{}/remote.git", listener.local_addr().expect("an address"))
}

#[tokio::test(flavor = "multi_thread")]
async fn attach_follows_main_and_says_synced_only_after_the_check() {
    let site = Site::new().await;
    let view = site.attach("https://github.com/acme/site.git", None).await;
    assert_eq!((view.text("state"), view.text("base")), (Some("synced"), Some("main")), "{view}");
    assert_eq!(view.text("tip"), Some(git(&site.upstream, &["rev-parse", "HEAD"]).as_str()));
    assert!(view.truthy("syncedAt"));
    assert!(!view.has("root"), "no path on this computer leaves the host: {view}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_repository_without_main_attaches_nothing_until_a_branch_is_chosen() {
    let site = Site::on("trunk").await;
    assert_eq!(site.attach(REPO, None).await, json!({ "needsBase": true, "branches": ["trunk"] }));
    assert!(!site.held().has("repo"));
    assert!(site.held().list("folders").is_empty());
    let view = site.attach(REPO, Some("trunk")).await;
    assert_eq!((view.text("state"), view.text("base")), (Some("synced"), Some("trunk")), "{view}");
}

#[tokio::test(flavor = "multi_thread")]
async fn new_work_starts_at_the_latest_base_not_at_an_old_checkout() {
    let site = Site::new().await;
    site.attach(REPO, None).await;
    let tip = site.moved("new.txt", "new\n");
    let chat = site.thread("Fix the header").await;
    assert_eq!(git(&site.path(&chat), &["rev-parse", "HEAD"]), tip);
    assert_eq!(site.world.chat(&chat).at("job").text("baseSha"), Some(tip.as_str()));
}

#[tokio::test(flavor = "multi_thread")]
async fn through_a_linked_folder_new_work_starts_at_the_latest_base_and_its_branch_syncs() {
    let site = Site::made("main", true).await;
    site.attach(REPO, None).await;
    let tip = site.moved("new.txt", "new\n");
    let chat = site.thread("Fix the header").await;
    assert_eq!(git(&site.path(&chat), &["rev-parse", "HEAD"]), tip);
    let next = site.moved("later.txt", "later\n");
    site.sync().await;
    assert_eq!(site.entry(&chat).text("state"), Some("synced"), "the channel lists the thread's worktree");
    assert!(contains(&site.path(&chat), &next));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_clean_branch_rebases_follows_a_second_move_and_only_then_is_synced() {
    let site = Site::new().await;
    site.attach(REPO, None).await;
    let chat = site.thread("Fix the header").await;
    let path = site.path(&chat);
    let mine = commit(&path, "mine.txt", "mine\n");
    let first = site.moved("a.txt", "a\n");
    // The base moves again while the branch is brought onto it: the first result is already stale.
    site.moves_after_a_fetch(false);
    let view = site.sync().await;
    let second = git(&site.upstream, &["rev-parse", "HEAD"]);
    assert_ne!(second, first);
    assert_eq!((view.text("state"), view.text("tip")), (Some("synced"), Some(second.as_str())), "{view}");
    assert!(contains(&path, &second));
    assert_eq!(read(&path, "mine.txt"), "mine\n");
    assert_eq!(site.entry(&chat).at("recheck"), &json!(true), "its checks ran against the old base");
    assert_eq!(git(&path, &["rev-parse", &format!("refs/botkins/before-sync/{chat}")]).len(), 40);
    assert_ne!(git(&path, &["rev-parse", "HEAD"]), mine);
    let base = site.world.chat(&chat).at("job").text("baseSha").expect("a base").to_owned();
    assert_eq!(git(&path, &["rev-list", "--count", &format!("{base}..HEAD")]), "1", "its own work is one commit after the base");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_base_that_never_stops_moving_is_not_called_synced() {
    let site = Site::new().await;
    site.attach(REPO, None).await;
    let chat = site.thread("Fix the header").await;
    commit(&site.path(&chat), "mine.txt", "mine\n");
    site.moved("start.txt", "x\n");
    site.moves_after_a_fetch(true);
    let view = site.sync().await;
    assert_eq!(view.text("state"), Some("waiting"), "{view}");
    assert_ne!(view.list("branches")[0].text("state"), Some("synced"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_dirty_tree_is_left_exactly_as_it_is() {
    let site = Site::new().await;
    site.attach(REPO, None).await;
    let chat = site.thread("Fix the header").await;
    let path = site.path(&chat);
    let head = commit(&path, "mine.txt", "mine\n");
    write(&path, "mine.txt", "half an edit\n");
    write(&path, "notes.txt", "not added\n");
    site.moved("a.txt", "a\n");
    assert_eq!(site.sync().await.text("state"), Some("paused"));
    let pause = site.entry(&chat).at("pause").clone();
    assert_eq!(pause.text("reason"), Some("dirty"), "{pause}");
    let mut files = pause.texts("files");
    files.sort_unstable();
    assert_eq!(files, ["mine.txt", "notes.txt"]);
    assert_eq!(git(&path, &["rev-parse", "HEAD"]), head);
    assert_eq!(read(&path, "mine.txt"), "half an edit\n");
    assert_eq!(read(&path, "notes.txt"), "not added\n");
    assert_eq!(git(&path, &["stash", "list"]), "");
    git(&path, &["add", "-A"]);
    git(&path, &["commit", "-q", "-m", "done"]);
    assert_eq!(site.sync().await.text("state"), Some("synced"), "it goes on once the work is committed");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_file_git_ignores_is_not_written_over_by_one_the_base_adds() {
    let site = Site::new().await;
    site.moved(".gitignore", ".env\n");
    site.attach(REPO, None).await;
    let chat = site.thread("Fix the header").await;
    let path = site.path(&chat);
    write(&path, ".env", "MINE=1\n");
    write(&site.upstream, ".env", "THEIRS=1\n");
    git(&site.upstream, &["add", "-f", ".env"]);
    git(&site.upstream, &["commit", "-q", "-m", "env"]);
    git(&site.upstream, &["push", "-q", "origin", "main"]);
    site.sync().await;
    assert_eq!(site.entry(&chat).at("pause").text("reason"), Some("dirty"), "{}", site.entry(&chat));
    assert_eq!(read(&path, ".env"), "MINE=1\n");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_conflict_is_undone_named_and_handed_to_the_lead_while_the_other_branch_syncs() {
    let site = Site::new().await;
    site.attach(REPO, None).await;
    let clash = site.thread("Change the text").await;
    let fine = site.thread("Add a page").await;
    let path = site.path(&clash);
    let head = commit(&path, "shared.txt", "one\nMINE\nthree\n");
    commit(&site.path(&fine), "page.txt", "page\n");
    let tip = site.moved("shared.txt", "one\nTHEIRS\nthree\n");
    let view = site.sync().await;
    assert_eq!(view.text("state"), Some("paused"), "{view}");
    assert!(!view.has("pause"), "the repository itself is fine: {view}");
    assert_eq!(site.entry(&clash).at("pause").text("reason"), Some("conflict"));
    assert_eq!(site.entry(&clash).at("pause").at("files"), &json!(["shared.txt"]));
    assert_eq!(git(&path, &["rev-parse", "HEAD"]), head);
    assert_eq!(git(&path, &["status", "--porcelain"]), "");
    let branch = site.world.chat(&clash).at("job").text("branch").expect("a branch").to_owned();
    assert_eq!(git(&path, &["symbolic-ref", "--short", "HEAD"]), branch);
    assert_eq!(site.entry(&fine).text("state"), Some("synced"));

    let helper = site.repos().ask_lead(&site.world.ws, &site.project, &clash, "lead").expect("the Lead is asked");
    {
        let state = site.world.ws.read();
        let chat = state.chat(&helper).expect("a chat");
        assert_eq!(chat.bot_id, "lead");
        assert_eq!(rules::folder_for(&state, chat), Some(path.clone()), "the Lead works in the branch's own worktree");
    }
    assert!(site.world.engine.sent.lock().last().expect("a message").text.contains("shared.txt"));
    // While the Lead works there nothing else moves the branch.
    let turn = site.world.turn(&helper, "lead", None);
    site.sync().await;
    assert_eq!(site.entry(&clash).text("state"), Some("waiting"));
    // The Lead merges the base by hand. Its turn's end is what makes Botkins look again.
    assert!(!tries(&path, &["merge", &tip]));
    write(&path, "shared.txt", "one\nBOTH\nthree\n");
    git(&path, &["commit", "-qam", "resolve"]);
    site.world.finish(&turn);
    site.world.ws.tell(Event::Turn { chat: helper, run: "r".into() });
    for _ in 0..400 {
        if site.entry(&clash).text("state") == Some("synced") {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    assert_eq!(site.entry(&clash).text("state"), Some("synced"), "{}", site.entry(&clash));
}

#[tokio::test(flavor = "multi_thread")]
async fn worktrees_sync_together_and_one_whose_bot_is_working_waits() {
    let site = Site::new().await;
    site.attach(REPO, None).await;
    let chats = [site.thread("One").await, site.thread("Two").await, site.thread("Three").await];
    for (i, chat) in chats.iter().enumerate() {
        commit(&site.path(chat), &format!("own{i}.txt"), "x\n");
    }
    let head = git(&site.path(&chats[2]), &["rev-parse", "HEAD"]);
    let _turn = site.world.turn(&chats[2], "b2", None);
    let tip = site.moved("a.txt", "a\n");
    let (one, two) = tokio::join!(site.sync(), site.sync());
    // The channel lists its newest chat first.
    assert_eq!(one.list("branches")[0].text("chatId"), Some(chats[2].as_str()), "{one}");
    assert_eq!(one.list("branches")[0].text("state"), Some("waiting"), "{one}");
    assert_eq!(two.text("state"), Some("waiting"), "{two}");
    for chat in &chats[..2] {
        assert_eq!(site.entry(chat).text("state"), Some("synced"));
        assert!(contains(&site.path(chat), &tip));
    }
    assert_eq!(git(&site.path(&chats[2]), &["rev-parse", "HEAD"]), head);
    assert!(!chats.iter().any(|chat| site.world.feature.jobs.is_busy(chat)));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_pushed_branch_is_merged_never_rewritten_so_no_push_needs_force() {
    let site = Site::new().await;
    site.attach(REPO, None).await;
    let chat = site.thread("Fix the header").await;
    let path = site.path(&chat);
    let pushed = commit(&path, "mine.txt", "mine\n");
    let branch = site.world.chat(&chat).at("job").text("branch").expect("a branch").to_owned();
    git(&path, &["push", "-q", "origin", &branch]);
    let tip = site.moved("a.txt", "a\n");
    site.sync().await;
    assert_eq!(site.entry(&chat).text("state"), Some("synced"), "{}", site.entry(&chat));
    assert!(contains(&path, &pushed));
    assert!(contains(&path, &tip));
    git(&path, &["push", "-q", "origin", &branch]);
}

#[tokio::test(flavor = "multi_thread")]
async fn shipping_syncs_first_refuses_a_conflict_and_keeps_the_work_on_its_branch() {
    let site = Site::new().await;
    site.attach(REPO, None).await;
    let chat = site.thread("Fix the header").await;
    let path = site.path(&chat);
    write(&path, "shared.txt", "one\nMINE\nthree\n");
    site.moved("shared.txt", "one\nTHEIRS\nthree\n");
    let refused = site.world.refused("bringInJob", vec![json!(chat)]).await;
    assert!(refused.contains("changed the same lines. Ask the Lead"), "{refused}");
    assert_eq!(site.world.chat(&chat).at("job").text("state"), Some("open"));
    assert_eq!(read(&path, "shared.txt"), "one\nMINE\nthree\n");
    let base = site.world.chat(&chat).at("job").text("baseSha").expect("a base").to_owned();
    assert_eq!(git(&path, &["rev-list", "--count", &format!("{base}..HEAD")]), "1");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_rewritten_main_pauses_until_it_is_accepted_then_only_the_channels_commits_move() {
    let site = Site::new().await;
    site.attach(REPO, None).await;
    let chat = site.thread("Fix the header").await;
    let path = site.path(&chat);
    commit(&path, "mine.txt", "mine\n");
    git(&site.upstream, &["commit", "-q", "--amend", "-m", "first, rewritten"]);
    git(&site.upstream, &["push", "-q", "--force", "origin", "main"]);
    assert_eq!(site.sync().await.at("pause").text("reason"), Some("rewritten"));
    assert_eq!(site.sync().await.at("pause").text("reason"), Some("rewritten"), "looking again doesn't accept it");
    let view = site.repos().sync(&site.world.ws, &site.project, None, true).await.expect("a sync");
    assert_eq!(view.text("state"), Some("synced"), "{view}");
    assert_eq!(site.entry(&chat).text("state"), Some("synced"));
    assert_eq!(git(&path, &["rev-list", "--count", "origin/main..HEAD"]), "1");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_sync_cut_off_by_a_restart_is_undone_and_tried_again() {
    let site = Site::new().await;
    site.attach(REPO, None).await;
    let chat = site.thread("Fix the header").await;
    let path = site.path(&chat);
    let head = commit(&path, "shared.txt", "one\nMINE\nthree\n");
    let tip = site.moved("shared.txt", "one\nTHEIRS\nthree\n");
    git(&path, &["fetch", "-q", "origin"]);
    site.world.ws.write().chat_mut(&chat).expect("the chat").extra["job"].put("syncing", json!({ "before": head, "how": "rebase" }));
    assert!(!tries(&path, &["rebase", &tip]));
    site.sync().await;
    assert_eq!(site.entry(&chat).at("pause").text("reason"), Some("conflict"), "{}", site.entry(&chat));
    assert_eq!(git(&path, &["rev-parse", "HEAD"]), head);
    assert!(!site.world.chat(&chat).at("job").has("syncing"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_merge_the_person_began_is_theirs_to_finish() {
    let site = Site::new().await;
    site.attach(REPO, None).await;
    let chat = site.thread("Fix the header").await;
    let path = site.path(&chat);
    commit(&path, "shared.txt", "one\nMINE\nthree\n");
    let tip = site.moved("shared.txt", "one\nTHEIRS\nthree\n");
    git(&path, &["fetch", "-q", "origin"]);
    assert!(!tries(&path, &["merge", &tip]));
    site.sync().await;
    assert_eq!(site.entry(&chat).at("pause").text("reason"), Some("unfinished"), "{}", site.entry(&chat));
    assert!(Path::new(&git(&path, &["rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD"])).exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_lost_network_pauses_and_keeps_everything_and_the_next_look_goes_on() {
    let site = Site::new().await;
    site.attach(REPO, None).await;
    let chat = site.thread("Fix the header").await;
    let path = site.path(&chat);
    let head = commit(&path, "mine.txt", "mine\n");
    let tip = site.moved("a.txt", "a\n");
    site.reads_from(&nobody());
    let paused = site.sync().await;
    assert_eq!(paused.text("state"), Some("paused"), "{paused}");
    assert_eq!(paused.at("pause").text("reason"), Some("offline"), "{paused}");
    assert_ne!(site.entry(&chat).text("state"), Some("synced"), "nothing claims to be synced without a confirmed tip");
    assert_eq!(git(&path, &["rev-parse", "HEAD"]), head);
    let count = site.world.ws.read().chats().len();
    let refused = site.world.refused("startProjectJob", vec![json!(site.project), json!({ "botIds": ["b2"], "prompt": "Another" })]).await;
    assert!(refused.contains("Couldn't reach GitHub"), "{refused}");
    assert_eq!(site.world.ws.read().chats().len(), count, "no half-started thread is left");
    site.reads_from(&site.remote.to_string_lossy());
    let view = site.sync().await;
    assert_eq!(view.text("state"), Some("synced"), "{view}");
    assert!(!view.has("pause"));
    assert!(contains(&path, &tip));
}

#[tokio::test(flavor = "multi_thread")]
async fn revoked_access_pauses_with_who_has_to_sign_in_and_the_work_stays() {
    let site = Site::new().await;
    site.attach(REPO, None).await;
    let chat = site.thread("Fix the header").await;
    let path = site.path(&chat);
    let head = commit(&path, "mine.txt", "mine\n");
    site.moved("a.txt", "a\n");
    for url in [refusing("403 Forbidden", ""), refusing("401 Unauthorized", "WWW-Authenticate: Basic\r\n")] {
        site.reads_from(&url);
        let pause = site.sync().await.at("pause").clone();
        assert_eq!(pause.text("reason"), Some("access"), "{pause}");
        assert!(pause.text("fix").expect("a fix").contains("Sign in to GitHub"));
        assert_eq!(git(&path, &["rev-parse", "HEAD"]), head);
    }
    site.reads_from(&site.remote.to_string_lossy());
    assert_eq!(site.sync().await.text("state"), Some("synced"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_checkout_of_the_persons_own_is_fetched_into_and_never_moved() {
    let site = Site::new().await;
    let own = site.dir.path().join("own");
    git(site.dir.path(), &["clone", "-q", "remote.git", "own"]);
    identity(&own);
    site.world.call("editProjectFolder", vec![json!(site.project), json!("add"), json!(own)]).await.expect("a folder");
    write(&own, "shared.txt", "my edit\n");
    let head = git(&own, &["rev-parse", "HEAD"]);
    site.moved("a.txt", "a\n");
    let view = site.attach(REPO, None).await;
    assert!(!view.has("managed"), "{view}");
    assert_eq!(git(&own, &["rev-parse", "HEAD"]), head);
    assert_eq!(read(&own, "shared.txt"), "my edit\n");
    site.repos().detach(&site.world.ws, &site.project).expect("detached");
    assert!(own.exists());
}
