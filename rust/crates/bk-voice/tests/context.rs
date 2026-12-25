//! The compiled voice digest of a bot, ported from `desktop/test/voice-context.test.mjs`: a fake home
//! stands in for the host (the data folder is a temporary one, the model a closure).

#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, PermissionsExt, symlink};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use bk_base::{Json, Result, Value, refuse};
use bk_core::BoxFuture;
use bk_voice::{
    context::{BotView, Home, Options, Outcome, Source, VoiceContext},
    digest::{
        MAX_DIGEST_BYTES, VOICE_CONTEXT_FORMAT_VERSION, digest_path, filter_sensitive_source, find_sensitive_match, format_voice_digest, read_voice_digest,
        sanitize_and_validate_digest_body, truncate_utf8_body,
    },
};
use parking_lot::Mutex;
use tokio::sync::Notify;

const GOOD_DIGEST: &str = "## Bot\nPip is a concise engineering partner who prefers direct answers.\n\n## Person\nAlex Example lives in Seattle and works on distributed build tools.\n\n## Active Projects\n- Migrating the cache pipeline to incremental builds.\n\n## Preferences & Communication\n- Keep voice answers under three sentences.\n\n## Standing Rules & Hard Silences\n- Never send notifications during sleep hours (10pm to 7am).\n- Never ping about stock prices or sports scores.\n\n## Recurring Commitments\n- Monday 9am roadmap check-in.";

type Run = Box<dyn Fn() -> Result<String> + Send + Sync>;

struct Fake {
    dir: PathBuf,
    prompts: Mutex<Vec<String>>,
    run: Mutex<Run>,
    /// A build waits here, when it is set.
    gate: Mutex<Option<Arc<Notify>>>,
    entered: Arc<Notify>,
}

impl Home for Fake {
    fn dir(&self) -> PathBuf {
        self.dir.clone()
    }

    fn bot(&self, id: &str) -> Option<BotView> {
        (id == "bot-1").then(|| BotView { id: id.to_owned(), name: Some("Pip".to_owned()), role: Some("Engineering partner".to_owned()) })
    }

    fn bot_ids(&self) -> Vec<String> {
        vec!["bot-1".to_owned()]
    }

    fn compile(&self, _bot: BotView, prompt: String) -> BoxFuture<Result<String>> {
        self.prompts.lock().push(prompt);
        let gate = self.gate.lock().clone();
        let entered = self.entered.clone();
        let answer = (self.run.lock())();
        Box::pin(async move {
            entered.notify_one();
            if let Some(gate) = gate {
                gate.notified().await;
            }
            answer
        })
    }
}

struct Setup {
    _tmp: tempfile::TempDir,
    dir: PathBuf,
    home: Arc<Fake>,
}

impl Setup {
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().to_path_buf();
        for (path, text) in [
            ("files/bot-1/IDENTITY.md", "# Pip\nDirect engineering partner.\n"),
            ("files/bot-1/USER.md", "Name: Alex Example\nLives in Seattle. Works on build tools.\n"),
            ("files/bot-1/PROACTIVE_PREFERENCES.md", "## Tell me about\n- Build breaks\n\n## Never tell me about\n- Stock prices\n"),
            ("memory/bot-1/MEMORY.md", "- Prefers three-sentence voice answers.\n- Monday 9am roadmap check-in.\n"),
        ] {
            put(&dir, path, text);
        }
        let home = Arc::new(Fake {
            dir: dir.clone(),
            prompts: Mutex::new(Vec::new()),
            run: Mutex::new(Box::new(|| Ok(GOOD_DIGEST.to_owned()))),
            gate: Mutex::new(None),
            entered: Arc::new(Notify::new()),
        });
        Self { _tmp: tmp, dir, home }
    }

    fn context(&self, debounce_ms: u64) -> Arc<VoiceContext> {
        let mut options = Options::new(self.home.clone());
        options.debounce_ms = debounce_ms;
        VoiceContext::new(options)
    }

    fn answer(&self, run: impl Fn() -> Result<String> + Send + Sync + 'static) {
        *self.home.run.lock() = Box::new(run);
    }

    fn calls(&self) -> usize {
        self.home.prompts.lock().len()
    }

    fn digest(&self) -> Option<bk_voice::digest::Digest> {
        read_voice_digest(&self.dir, "bot-1")
    }

    fn file(&self) -> PathBuf {
        digest_path(&self.dir, "bot-1").unwrap()
    }
}

fn put(dir: &Path, path: &str, text: &str) {
    let file = dir.join(path);
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(&file, text).unwrap();
    #[cfg(unix)]
    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600)).unwrap();
}

fn built(outcome: Outcome) -> bk_voice::digest::Digest {
    match outcome {
        Outcome::Built(digest) => digest,
        other => panic!("wanted a built digest, got {other:?}"),
    }
}

fn keys(digest: &bk_voice::digest::Digest) -> Vec<String> {
    let mut keys: Vec<String> = digest.source_hashes.iter().map(|(key, _)| key.clone()).collect();
    keys.sort();
    keys
}

#[tokio::test]
async fn writes_a_valid_file_with_private_permissions_and_skips_what_did_not_change() {
    let setup = Setup::new();
    let context = setup.context(5);
    let first = built(context.run_pass("bot-1", false).await.unwrap());
    assert_eq!(setup.calls(), 1);

    let file = setup.file();
    assert_eq!(file, setup.dir.join("memory/bot-1/derived/voice-context.md"));
    #[cfg(unix)]
    assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
    #[cfg(unix)]
    assert_eq!(std::fs::metadata(setup.dir.join("memory/bot-1/derived")).unwrap().permissions().mode() & 0o777, 0o700);
    let raw = std::fs::read_to_string(&file).unwrap();
    let parsed = setup.digest().unwrap();
    assert_eq!(parsed.format_version, VOICE_CONTEXT_FORMAT_VERSION);
    assert_eq!(keys(&parsed), ["IDENTITY.md", "MEMORY.md", "PROACTIVE_PREFERENCES.md", "USER.md"]);
    assert!(parsed.source_hashes.iter().all(|(_, hash)| hash.len() == 64 && hash.bytes().all(|byte| byte.is_ascii_hexdigit())));
    assert!(raw.len() <= MAX_DIGEST_BYTES);

    let view = context.view("bot-1").unwrap();
    assert_eq!(view.text("body"), Some(parsed.body.as_str()));
    assert_eq!(view.text("generatedAt"), Some(parsed.generated_at.as_str()));
    assert_eq!(view.at("bytes").as_u64(), Some(raw.len() as u64));
    assert_eq!(view.at("maxBytes").as_u64(), Some(MAX_DIGEST_BYTES as u64));
    assert_eq!(view.at("stale").as_bool(), Some(false));
    assert_eq!(view.at("building").as_bool(), Some(false));
    assert!(view.at("lastError").is_null());

    // The same sources: no second call.
    let second = context.run_pass("bot-1", false).await.unwrap();
    assert_eq!(second.status(), "skipped");
    assert_eq!(setup.calls(), 1);

    // A changed source is a new hash and a new build.
    put(&setup.dir, "files/bot-1/USER.md", "Name: Alex Example\nLives in Portland now.\n");
    assert_eq!(context.view("bot-1").unwrap().at("stale").as_bool(), Some(true));
    let third = built(context.run_pass("bot-1", false).await.unwrap());
    assert_eq!(setup.calls(), 2);
    let hash = |digest: &bk_voice::digest::Digest| digest.source_hashes.iter().find(|(key, _)| key == "USER.md").map(|(_, hash)| hash.clone());
    assert_ne!(hash(&third), hash(&first));
    assert_eq!(context.view("bot-1").unwrap().at("stale").as_bool(), Some(false));

    // A manual rebuild asks again even when nothing changed.
    let manual = context.rebuild("bot-1").await.unwrap();
    assert_eq!(manual.at("rebuilt").as_bool(), Some(true));
    assert_eq!(manual.at("stale").as_bool(), Some(false));
    assert_eq!(setup.calls(), 3);
    context.close();
}

#[tokio::test]
async fn sources_can_be_added_removed_and_registered() {
    let setup = Setup::new();
    let context = setup.context(5);
    context.run_pass("bot-1", false).await.unwrap();

    put(&setup.dir, "memory/bot-1/alignment/SYNTHESIS.md", "Alex values calm, concise updates.\n");
    let with_synthesis = built(context.run_pass("bot-1", false).await.unwrap());
    assert!(keys(&with_synthesis).contains(&"alignment/SYNTHESIS.md".to_owned()));
    assert!(setup.home.prompts.lock()[1].contains("alignment/SYNTHESIS.md"));

    put(&setup.dir, "memory/bot-1/people/INDEX.md", "- Jordan: engineering manager.\n");
    let with_people = built(context.run_pass("bot-1", false).await.unwrap());
    assert!(keys(&with_people).contains(&"people/INDEX.md".to_owned()));

    context
        .register_source(Source {
            key: "custom/NOTES.md".to_owned(),
            label: "Custom notes".to_owned(),
            read: Arc::new(|_, _| Some("Always verify builds.".to_owned())),
        })
        .unwrap();
    let with_custom = built(context.run_pass("bot-1", false).await.unwrap());
    assert!(keys(&with_custom).contains(&"custom/NOTES.md".to_owned()));
    assert_eq!(setup.calls(), 4);

    std::fs::remove_file(setup.dir.join("memory/bot-1/people/INDEX.md")).unwrap();
    let removed = built(context.run_pass("bot-1", false).await.unwrap());
    assert!(!keys(&removed).contains(&"people/INDEX.md".to_owned()));
    assert_eq!(setup.calls(), 5);
    context.close();
}

#[tokio::test]
async fn the_file_never_passes_six_kibibytes_and_a_bigger_one_on_disk_is_not_read() {
    let setup = Setup::new();
    let huge: String = (0..180).map(|i| format!("- Line {i}: 🌿 こんにちは testing multibyte truncation safely here.")).collect::<Vec<_>>().join("\n");
    setup.answer(move || Ok(huge.clone()));
    let context = setup.context(5);
    assert_eq!(context.run_pass("bot-1", false).await.unwrap().status(), "built");
    let raw = std::fs::read_to_string(setup.file()).unwrap();
    assert!(raw.len() <= MAX_DIGEST_BYTES, "{} bytes", raw.len());
    assert!(!raw.contains('\u{fffd}'));
    let parsed = setup.digest().unwrap();
    assert!(!parsed.body.is_empty());
    assert_eq!(parsed.format_version, VOICE_CONTEXT_FORMAT_VERSION);

    let cut = truncate_utf8_body(&"é".repeat(100), 15);
    assert!(cut.len() <= 15 && !cut.contains('\u{fffd}'));

    std::fs::write(setup.file(), format!("{raw}\n{}", "x".repeat(7000))).unwrap();
    assert!(setup.digest().is_none());
    context.close();
}

#[test]
fn hidden_characters_secrets_and_an_empty_brief_are_refused() {
    let dirty = "Bot: Pip\u{200b}\u{202e}\u{7}\nSecret key: sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789\nToken: ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890";
    assert!(sanitize_and_validate_digest_body(dirty).unwrap_err().message().to_lowercase().contains("sensitive"));
    assert!(sanitize_and_validate_digest_body("\u{200b}\u{200c}\u{202e}\u{7}   \n  ").unwrap_err().message().to_lowercase().contains("empty"));
    assert!(sanitize_and_validate_digest_body("---\nformat_version: 99\n---\nBody").unwrap_err().message().to_lowercase().contains("frontmatter"));
    assert_eq!(sanitize_and_validate_digest_body("Bot: Pip\u{200b} is\u{202e} concise\u{7}.").unwrap(), "Bot: Pip is concise.");
}

#[tokio::test]
async fn sensitive_entries_never_reach_the_model_and_a_leaking_answer_fails_closed() {
    let setup = Setup::new();
    put(
        &setup.dir,
        "memory/bot-1/MEMORY.md",
        "- Prefers concise summaries in voice.\n- [sensitive] Private journal note about personal feelings.\n- <!-- sensitive --> Never surface this entry.\n- SSN 123-45-6789 for tax filing.\n- Prescribed metformin 500mg for blood sugar.\n- Routing number 021000021 for checking account.\n- Lives at 742 Evergreen Terrace, Apt 4B.\n- Child Sam attends Lincoln Elementary School.\n- Ongoing custody lawsuit with former partner.\n- Votes straight democrat in state elections.\n- Works on the distributed build cache project.",
    );
    put(&setup.dir, "memory/bot-1/alignment/SYNTHESIS.md", "---\nsensitive: true\n---\nPrivate alignment notes.\n");
    let context = setup.context(5);
    assert_eq!(context.run_pass("bot-1", false).await.unwrap().status(), "built");
    let sent = setup.home.prompts.lock()[0].clone();
    assert!(sent.contains("Prefers concise summaries in voice") && sent.contains("distributed build cache project"));
    for forbidden in [
        "Private journal note",
        "Never surface this entry",
        "123-45-6789",
        "metformin",
        "021000021",
        "742 Evergreen Terrace",
        "Lincoln Elementary",
        "custody lawsuit",
        "democrat",
        "Private alignment notes",
    ] {
        assert!(!sent.contains(forbidden), "the prompt holds {forbidden}");
    }

    // A model that leaks one: the pass fails and the file stays as it was.
    let before = std::fs::read_to_string(setup.file()).unwrap();
    setup.answer(|| Ok("## Person\nAlex takes metformin 500mg daily for diabetes.\n".to_owned()));
    match context.run_pass("bot-1", true).await.unwrap() {
        Outcome::Failed(error) => assert!(error.to_lowercase().contains("sensitive"), "{error}"),
        other => panic!("wanted a failure, got {other:?}"),
    }
    assert_eq!(std::fs::read_to_string(setup.file()).unwrap(), before);

    assert!(find_sensitive_match("API key: sk-ant-api03-abcdefgh1234567890").is_some());
    assert!(find_sensitive_match("Home address: 1600 Pennsylvania Ave").is_some());
    assert!(find_sensitive_match("Coordinates: 47.60621, -122.33207").is_some());
    assert!(find_sensitive_match("My child's pediatrician appointment").is_some());
    assert!(find_sensitive_match(GOOD_DIGEST).is_none());
    assert_eq!(filter_sensitive_source("---\nsensitive: true\n---\nsecret"), "");
    context.close();
}

#[cfg(unix)]
#[tokio::test]
async fn a_symlinked_or_hardlinked_digest_is_neither_read_nor_written() {
    let setup = Setup::new();
    let outside = setup.dir.join("outside.txt");
    std::fs::write(&outside, "DO NOT TOUCH").unwrap();
    let context = setup.context(5);

    // A symlinked derived folder.
    let derived = setup.dir.join("memory/bot-1/derived");
    let target = setup.dir.join("escape-dir");
    std::fs::create_dir_all(&target).unwrap();
    symlink(&target, &derived).unwrap();
    assert_eq!(context.run_pass("bot-1", false).await.unwrap().status(), "failed");
    assert!(!target.join("voice-context.md").exists());
    assert!(setup.digest().is_none());

    // A symlinked file.
    std::fs::remove_file(&derived).unwrap();
    std::fs::create_dir_all(&derived).unwrap();
    std::fs::set_permissions(&derived, std::fs::Permissions::from_mode(0o700)).unwrap();
    symlink(&outside, derived.join("voice-context.md")).unwrap();
    assert!(setup.digest().is_none());
    assert_eq!(context.run_pass("bot-1", false).await.unwrap().status(), "failed");
    assert_eq!(std::fs::read_to_string(&outside).unwrap(), "DO NOT TOUCH");

    // A file with another name for it (a hard link).
    std::fs::remove_file(derived.join("voice-context.md")).unwrap();
    let valid = format_voice_digest(VOICE_CONTEXT_FORMAT_VERSION, "2026-12-10T12:00:00.000Z", &vec![("IDENTITY.md".to_owned(), "a".repeat(64))], GOOD_DIGEST)
        .unwrap()
        .full;
    std::fs::write(&outside, &valid).unwrap();
    std::fs::set_permissions(&outside, std::fs::Permissions::from_mode(0o600)).unwrap();
    std::fs::hard_link(&outside, derived.join("voice-context.md")).unwrap();
    assert_eq!(std::fs::symlink_metadata(derived.join("voice-context.md")).unwrap().nlink(), 2);
    assert!(setup.digest().is_none());
    assert_eq!(context.run_pass("bot-1", false).await.unwrap().status(), "failed");
    assert_eq!(std::fs::read_to_string(&outside).unwrap(), valid);
    context.close();
}

// On every system, Windows too: the file under another name may be one from outside the memory folder.
#[tokio::test]
async fn a_digest_with_another_name_is_left_alone() {
    let setup = Setup::new();
    let context = setup.context(5);
    let derived = setup.dir.join("memory/bot-1/derived");
    std::fs::create_dir_all(&derived).unwrap();
    let outside = setup.dir.join("outside.txt");
    let valid = format_voice_digest(VOICE_CONTEXT_FORMAT_VERSION, "2026-12-10T12:00:00.000Z", &vec![("IDENTITY.md".to_owned(), "a".repeat(64))], GOOD_DIGEST)
        .unwrap()
        .full;
    std::fs::write(&outside, &valid).unwrap();
    std::fs::hard_link(&outside, derived.join("voice-context.md")).unwrap();
    assert!(setup.digest().is_none());
    assert_eq!(context.run_pass("bot-1", false).await.unwrap().status(), "failed");
    assert_eq!(std::fs::read_to_string(&outside).unwrap(), valid);
    context.close();
}

#[tokio::test]
async fn edits_are_coalesced_and_a_failed_build_leaves_the_file_alone() {
    let setup = Setup::new();
    let context = setup.context(25);
    let first = built(context.run_pass("bot-1", false).await.unwrap());

    // A failing model: the old file stays and the view says why.
    setup.answer(|| refuse!("provider 503"));
    let before = std::fs::read_to_string(setup.file()).unwrap();
    let failed = context.rebuild("bot-1").await.unwrap();
    assert_eq!(failed.at("rebuilt").as_bool(), Some(false));
    assert!(failed.text("lastError").unwrap().contains("provider 503"));
    assert_eq!(failed.text("body"), Some(first.body.as_str()));
    assert_eq!(std::fs::read_to_string(setup.file()).unwrap(), before);
    setup.answer(|| Ok(GOOD_DIGEST.to_owned()));

    // Three edits close together are one build.
    put(&setup.dir, "files/bot-1/IDENTITY.md", "# Pip v2\n");
    context.schedule("bot-1", None);
    context.schedule("bot-1", None);
    context.schedule("bot-1", None);
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(setup.calls(), 3);

    // Two passes at once are one call to the model.
    put(&setup.dir, "files/bot-1/IDENTITY.md", "# Pip v2b\n");
    let gate = Arc::new(Notify::new());
    *setup.home.gate.lock() = Some(gate.clone());
    let one = tokio::spawn({
        let context = context.clone();
        async move { context.run_pass("bot-1", false).await.unwrap() }
    });
    setup.home.entered.notified().await;
    let two = tokio::spawn({
        let context = context.clone();
        async move { context.run_pass("bot-1", false).await.unwrap() }
    });
    tokio::time::sleep(Duration::from_millis(20)).await;
    gate.notify_one();
    assert_eq!(one.await.unwrap().status(), "built");
    assert_eq!(two.await.unwrap().status(), "built");
    assert_eq!(setup.calls(), 4);
    *setup.home.gate.lock() = None;

    // Closing stops what waits.
    context.schedule("bot-1", Some(60_000));
    context.close();
    assert_eq!(context.run_pass("bot-1", false).await.unwrap().status(), "skipped");
}

#[tokio::test]
async fn no_model_is_a_failure_and_writes_nothing() {
    let setup = Setup::new();
    setup.answer(|| refuse!("No model provider is available for this bot."));
    let context = setup.context(5);
    match context.run_pass("bot-1", false).await.unwrap() {
        Outcome::Failed(error) => assert!(error.contains("No model provider")),
        other => panic!("{other:?}"),
    }
    assert!(setup.digest().is_none());
    context.close();
}

#[tokio::test]
async fn clearing_every_source_takes_the_digest_away_without_asking_the_model() {
    let setup = Setup::new();
    let context = setup.context(5_000);
    built(context.run_pass("bot-1", false).await.unwrap());
    let file = setup.file();
    assert!(file.exists());
    assert!(!context.is_stale("bot-1").unwrap());

    for name in ["IDENTITY.md", "USER.md", "PROACTIVE_PREFERENCES.md"] {
        put(&setup.dir, &format!("files/bot-1/{name}"), "   \n");
    }
    std::fs::remove_file(setup.dir.join("memory/bot-1/MEMORY.md")).unwrap();
    assert!(context.is_stale("bot-1").unwrap());
    assert_eq!(context.view("bot-1").unwrap().at("stale").as_bool(), Some(true));
    assert!(context.check_drift_and_schedule("bot-1"));

    assert_eq!(context.run_pass("bot-1", false).await.unwrap().status(), "empty");
    assert_eq!(setup.calls(), 1);
    assert!(!file.exists());
    assert!(!context.is_stale("bot-1").unwrap());
    assert!(!context.check_drift_and_schedule("bot-1"));

    // A symlink in its place is left alone: what it points at is never deleted.
    #[cfg(unix)]
    {
        let outside = setup.dir.join("outside.txt");
        std::fs::write(&outside, "KEEP ME").unwrap();
        symlink(&outside, &file).unwrap();
        assert_eq!(context.run_pass("bot-1", false).await.unwrap().status(), "empty");
        assert_eq!(std::fs::read_to_string(&outside).unwrap(), "KEEP ME");
        assert!(std::fs::symlink_metadata(&file).unwrap().file_type().is_symlink());
    }
    context.close();
}

#[tokio::test]
async fn sources_that_are_all_sensitive_take_the_digest_away() {
    let setup = Setup::new();
    let context = setup.context(5_000);
    built(context.run_pass("bot-1", false).await.unwrap());
    put(&setup.dir, "files/bot-1/IDENTITY.md", "---\nsensitive: true\n---\nPrivate identity.\n");
    put(&setup.dir, "files/bot-1/USER.md", "- [sensitive] Private user detail.\n");
    put(&setup.dir, "files/bot-1/PROACTIVE_PREFERENCES.md", "## Private [sensitive]\n- Do not share.\n");
    put(&setup.dir, "memory/bot-1/MEMORY.md", "- [sensitive] Secret note.\n");
    assert!(context.is_stale("bot-1").unwrap());
    match context.run_pass("bot-1", false).await.unwrap() {
        Outcome::Failed(error) => assert!(error.contains("No non-sensitive context"), "{error}"),
        other => panic!("{other:?}"),
    }
    assert_eq!(setup.calls(), 1);
    assert!(!setup.file().exists());
    assert!(!context.is_stale("bot-1").unwrap());
    context.close();
}

#[tokio::test]
async fn token_prefixes_block_real_secrets_and_leave_ordinary_names_alone() {
    let real = [
        "sk-ant-api03-abcdefghijkl1234",
        "sk_live_abcdefghijkl1234",
        "pk_live_abcdefghijkl1234",
        "pk-test-abcdefghijkl1234",
        "rk_live_abcdefghijkl1234",
        "rk-test-abcdefghijkl1234",
        "ghp_abcdefghijkl1234",
        "gho_abcdefghijkl1234",
        "github_pat_abcdefghijkl1234",
        "npm_abcdefghijkl1234",
        "hf_abcdefghijkl1234",
        "shpat_abcdefghijkl1234",
        "whsec_abcdefghijkl1234",
        "glpat-abcdefghijkl1234",
        "xoxb-abcdefghijkl1234",
        "ya29.abcdefghijkl1234",
        "AKIAIOSFODNN7EXAMPLE",
        "ASIAIOSFODNN7EXAMPLE",
        "AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe",
    ];
    for token in real {
        assert_eq!(find_sensitive_match(&format!("Token {token}")), Some("credentials"), "{token}");
        assert!(sanitize_and_validate_digest_body(&format!("## Notes\n- {token}")).unwrap_err().message().to_lowercase().contains("sensitive"), "{token}");
    }
    let benign = [
        "Maintains the skill-marketplace catalog.",
        "Works on skills-catalog-v1.",
        "Uses npm-run-typecheck before pushing.",
        "Checks pk-config-loader and hf-cache-warmup during CI.",
    ];
    for line in benign {
        assert_eq!(find_sensitive_match(line), None, "{line}");
    }
    let doc = format!("## Active Projects\n{}", benign.iter().map(|line| format!("- {line}")).collect::<Vec<_>>().join("\n"));
    assert_eq!(filter_sensitive_source(&doc), doc);
    assert_eq!(sanitize_and_validate_digest_body(&doc).unwrap(), doc);

    let setup = Setup::new();
    let answer = doc.clone();
    setup.answer(move || Ok(answer.clone()));
    put(&setup.dir, "files/bot-1/USER.md", &format!("# Alex\n{}\n", benign.join("\n")));
    let context = setup.context(5);
    let digest = built(context.run_pass("bot-1", false).await.unwrap());
    for line in benign {
        assert!(digest.body.contains(line), "{line}");
    }
    let again = setup.digest().unwrap();
    assert_eq!(again.body, doc);
    assert!(!again.body.contains("[redacted]"));
    context.close();
}

#[tokio::test]
async fn memory_calls_schedule_and_remove() {
    let setup = Setup::new();
    let context = setup.context(10);
    built(context.run_pass("bot-1", false).await.unwrap());
    put(&setup.dir, "files/bot-1/IDENTITY.md", "# Pip v3\n");
    context.schedule_voice_context("bot-1");
    tokio::time::sleep(Duration::from_millis(120)).await;
    assert_eq!(setup.calls(), 2);
    context.remove_voice_context("bot-1");
    assert!(!setup.file().exists());
    assert!(context.view("nobody").is_err());
    let _: Value = context.view("bot-1").unwrap();
    context.close();
}

/// The files of a bot can be long, and every line is looked at. That is done at the start, for every bot, when everything else asks as well.
#[tokio::test(flavor = "multi_thread", worker_threads = 1)]
async fn others_are_answered_while_the_sources_are_read() {
    let setup = Setup::new();
    let context = setup.context(5);
    let (begins, mut began) = tokio::sync::mpsc::unbounded_channel();
    let (answered, answers) = std::sync::mpsc::channel();
    let answers = Mutex::new(answers);
    let read = Arc::new(move |_: &dyn Home, _: &str| {
        let _ = begins.send(());
        Some(if answers.lock().recv_timeout(Duration::from_secs(5)).is_ok() { "Somebody was answered." } else { "Nobody was." }.to_owned())
    });
    context.register_source(Source { key: "custom/SLOW.md".to_owned(), label: "Slow".to_owned(), read }).unwrap();
    let reading = tokio::spawn({
        let context = context.clone();
        async move { context.collect_sources("bot-1").unwrap() }
    });
    began.recv().await.unwrap();
    // A single thread answers, and it is the one the files are read on.
    tokio::spawn(async move { answered.send(()) }).await.unwrap().unwrap();
    let read = reading.await.unwrap().filtered.into_iter().find(|source| source.key == "custom/SLOW.md").unwrap();
    assert_eq!(read.filtered.trim(), "Somebody was answered.");
    context.close();
}
