//! Voice digests run through the same per-bot upkeep queue, accounting and review as memory.
use std::{
    path::PathBuf,
    sync::{Arc, Weak},
    time::Duration,
};

use bk_base::{Result, Value, json};
use bk_core::{BoxFuture, Workspace};
use bk_upkeep::{
    passes::{Cadence, Ctx, DueCtx, Fut, Pass},
    runner::{ModelAsk, Upkeep},
};
use bk_voice::context::{Asker, BotView, Home, Staged, VoiceContext, WorkspaceHome};

const PASS: &str = "voice-digest";

#[derive(Clone)]
pub struct LiveNotes {
    workspace: Weak<Workspace>,
    context: std::sync::OnceLock<Weak<VoiceContext>>,
    reads: Arc<tokio::sync::Semaphore>,
}

impl LiveNotes {
    pub fn new(ws: &Arc<Workspace>) -> Arc<Self> {
        Arc::new(Self { workspace: Arc::downgrade(ws), context: std::sync::OnceLock::new(), reads: Arc::new(tokio::sync::Semaphore::new(4)) })
    }

    pub fn connect(&self, context: &Arc<VoiceContext>) {
        let _ = self.context.set(Arc::downgrade(context));
    }
}

impl bk_computer::neighbours::Profiles for LiveNotes {
    fn profile(&self, ws: &Arc<Workspace>, bot: &str, file: &str) -> String {
        bk_memory::profile_files::read_known_profile(ws.dir(), bot, file).map(|s| s.trim().to_owned()).unwrap_or_default()
    }

    fn strip_precise_location(&self, text: &str) -> String {
        bk_memory::guard::strip_precise_location_lines(text)
    }

    fn voice_digest(&self, _ws: &Arc<Workspace>, bot: &str) -> Option<String> {
        let voice = self.context.get()?.upgrade()?;
        let existing = voice.read(bot);
        voice.check_drift_and_schedule_with(bot, &existing);
        existing.map(|digest| digest.body)
    }
}

impl bk_voice::desk::NotesSource for LiveNotes {
    fn notes(&self, chat: String, bot: String, member: Option<String>) -> BoxFuture<Result<Value>> {
        // Desk bounds the wait for optional notes. A slow profile folder must
        // neither block the async worker nor build up a queue of abandoned reads.
        let notes = self.clone();
        Box::pin(async move {
            let Ok(permit) = notes.reads.clone().try_acquire_owned() else { return Ok(Value::Null) };
            Ok(tokio::task::spawn_blocking(move || {
                let _permit = permit;
                notes
                    .workspace
                    .upgrade()
                    .filter(|ws| !ws.closing().is_cancelled())
                    .map(|ws| bk_computer::live_context::with_profiles(&ws, &notes, &chat, &bot, member.as_deref()))
                    .unwrap_or_default()
            })
            .await
            .unwrap_or_default())
        })
    }
}

struct Routed {
    local: WorkspaceHome,
    upkeep: Weak<Upkeep>,
}

pub fn home(ws: &Arc<Workspace>, upkeep: &Arc<Upkeep>) -> Arc<dyn Home> {
    Arc::new(Routed { local: WorkspaceHome(Arc::downgrade(ws)), upkeep: Arc::downgrade(upkeep) })
}

impl Home for Routed {
    fn dir(&self) -> PathBuf {
        self.local.dir()
    }

    fn bot(&self, id: &str) -> Option<BotView> {
        self.local.bot(id)
    }

    fn bot_ids(&self) -> Vec<String> {
        self.local.bot_ids()
    }

    // Explicit rebuilds still use the owner's chosen workspace model.
    fn compile(&self, bot: BotView, prompt: String) -> BoxFuture<Result<String>> {
        self.local.compile(bot, prompt)
    }

    fn enabled(&self, id: &str) -> bool {
        self.upkeep.upgrade().is_some_and(|runner| runner.can_debounce(PASS, Some(id)))
    }

    fn routed(&self) -> bool {
        true
    }

    fn building(&self, id: &str) -> bool {
        self.upkeep.upgrade().is_some_and(|runner| runner.running_for(PASS, id))
    }

    fn schedule_debounced(&self, bot: &str, delay_ms: u64, window: &str) {
        if let Some(runner) = self.upkeep.upgrade() {
            runner.schedule_debounced(PASS, Some(bot), delay_ms.min(i64::MAX as u64) as i64, Some(window.to_owned()));
        }
    }
}

struct Ask<'a>(&'a Ctx);

impl Asker for Ask<'_> {
    fn ask(&self, instructions: &'static str, prompt: String, timeout: Duration) -> Fut<'_, Result<String>> {
        Box::pin(async move {
            self.0.check()?;
            let answer = self
                .0
                .ask_model(ModelAsk { instructions: instructions.into(), prompt, timeout_ms: Some(timeout.as_millis() as i64), ..Default::default() })
                .await?;
            self.0.check()?;
            Ok(answer.text)
        })
    }
}

struct Digest(Weak<VoiceContext>);

pub fn register(upkeep: &Arc<Upkeep>, voice: &Arc<VoiceContext>) -> Result<()> {
    upkeep.register_pass(Arc::new(Digest(Arc::downgrade(voice))))
}

fn change_set(item: Staged) -> Value {
    json!({"summary":item.summary,"targets":[{
        "path":item.path,"op":"replace","created":item.created,"baseHash":item.base_hash,
        "content":item.content,"summary":item.summary.replace("voice context digest","voice-context.md")
    }]})
}

impl Pass for Digest {
    fn id(&self) -> &str {
        PASS
    }
    fn scopes(&self) -> &[&'static str] {
        &["bot"]
    }
    fn cadence(&self) -> Cadence {
        Cadence::Other("debounced")
    }

    fn due<'a>(&'a self, ctx: &'a DueCtx<'a>) -> Fut<'a, Result<bool>> {
        Box::pin(async move { Ok(self.0.upgrade().zip(ctx.bot_id).is_some_and(|(voice, id)| voice.pass_due(id))) })
    }

    fn run<'a>(&'a self, ctx: &'a Ctx) -> Fut<'a, Result<Option<Value>>> {
        Box::pin(async move {
            let Some((voice, bot)) = self.0.upgrade().zip(ctx.bot_id.as_deref()) else { return Ok(None) };
            let item = voice.pass_run(bot, &Ask(ctx), &|| ctx.cancel.is_cancelled()).await?;
            Ok(item.map(change_set))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bk_base::Json;
    use bk_core::{Engine, Headless, Opening, Reply};
    use bk_state::Bot;
    use std::{
        fs,
        sync::atomic::{AtomicUsize, Ordering},
    };
    use tokio_util::sync::CancellationToken;

    const BOT: &str = "bot_abcd1234";
    const NOW: i64 = 1_800_000_000_000;
    const DIGEST: &str = "## Bot\nRobin keeps a field notebook and helps organize observations.\n\n## Person\nJess enjoys local walks.\n\n## Active Projects\n- Mapping a woodland trail.\n\n## Preferences & Communication\n- Ask short questions.\n\n## Standing Rules & Hard Silences\n- Leave the evening quiet.\n\n## Recurring Commitments\n- Saturday morning trail walk.";

    struct Script {
        calls: AtomicUsize,
        edit: bool,
    }

    impl Engine for Script {
        fn ask(&self, ws: &Arc<Workspace>, ask: bk_core::Ask) -> BoxFuture<Result<Reply>> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            assert!(ask.prompt.contains("field notebook"));
            assert_eq!(ask.session.get("sourcesOnly"), Some(&Value::Bool(true)));
            assert!(ask.tools.is_empty());
            assert!(ask.timeout.is_some());
            if self.edit {
                fs::write(ws.dir().join("files").join(BOT).join("IDENTITY.md"), "Robin now keeps a sketchbook.").unwrap();
            }
            Box::pin(async { Ok(Reply { text: DIGEST.into(), usage: Vec::new() }) })
        }
    }

    struct Setup {
        _dir: tempfile::TempDir,
        _ws: Arc<Workspace>,
        script: Arc<Script>,
        runner: Arc<Upkeep>,
        voice: Arc<VoiceContext>,
    }

    fn setup(edit: bool) -> Setup {
        let dir = tempfile::tempdir().unwrap();
        let ws = Workspace::open(Opening {
            dir: dir.path().join("data"),
            version: "test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .unwrap();
        let script = Arc::new(Script { calls: AtomicUsize::new(0), edit });
        ws.put_engine(script.clone());
        ws.write().bots_mut().push(Bot { id: BOT.into(), name: "Robin".into(), ..Default::default() });
        let files = ws.dir().join("files").join(BOT);
        fs::create_dir_all(&files).unwrap();
        fs::write(files.join("IDENTITY.md"), "Robin keeps a field notebook and maps local trails.").unwrap();
        let runner = Upkeep::new(
            &ws,
            Default::default(),
            bk_upkeep::runner::Options { now: Some(Arc::new(|| NOW)), timer: false, battery: Some(Arc::new(|| false)), ..Default::default() },
        );
        let voice = VoiceContext::new(bk_voice::context::Options::new(home(&ws, &runner)));
        register(&runner, &voice).unwrap();
        Setup { _dir: dir, _ws: ws, script, runner, voice }
    }

    #[tokio::test]
    async fn only_an_owner_gets_the_person_or_the_digest() {
        use bk_voice::desk::NotesSource;
        let s = setup(false);
        let ws = &s._ws;
        ws.write().push_chat(bk_state::Chat { id: "talk".into(), bot_id: BOT.into(), ..Default::default() });
        let files = ws.dir().join("files").join(BOT);
        fs::write(files.join("USER.md"), "Name: Jess\nPrivate preferences.").unwrap();
        fs::write(files.join("PERSONALITY.md"), "Speak quietly.").unwrap();
        let notes = LiveNotes::new(ws);
        notes.connect(&s.voice);
        let read = |member| notes.notes("talk".into(), BOT.into(), member);
        let member = read(Some("guest".into())).await.unwrap();
        assert_eq!(member, json!({"identity":"Robin keeps a field notebook and maps local trails.", "personality":"Speak quietly."}));
        assert_eq!(s.runner.next_due(), None);
        let owner = read(None).await.unwrap();
        assert_eq!(owner.text("userName"), Some("Jess"));
        assert!(owner.text("user").unwrap().contains("Private preferences"));
        assert!(s.runner.next_due().is_some());
        let stage = run(&s, CancellationToken::new()).await.unwrap().unwrap();
        let target = &stage.at("targets").as_array().unwrap()[0];
        let path = ws.dir().join(target.text("path").unwrap());
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, target.text("content").unwrap()).unwrap();
        assert!(read(None).await.unwrap().text("digest").unwrap().contains("woodland trail"));
        assert_eq!(read(Some("guest".into())).await.unwrap(), member);
        assert_eq!(notes.notes("gone".into(), BOT.into(), None).await.unwrap(), json!({}));
    }

    #[tokio::test]
    async fn a_single_debounce_per_bot_ends_with_upkeep() {
        let s = setup(false);
        assert_eq!(s.runner.next_due(), None);
        s.voice.schedule(BOT, Some(60_000));
        assert_eq!(s.runner.next_due(), Some(NOW + 60_000));
        s.voice.schedule(BOT, Some(120_000));
        assert_eq!(s.runner.next_due(), Some(NOW + 120_000));
        s.runner.close();
        s.voice.schedule(BOT, Some(1));
        assert_eq!(s.runner.next_due(), None);
        assert_eq!(s.script.calls.load(Ordering::SeqCst), 0);
    }

    async fn run(s: &Setup, cancel: CancellationToken) -> Result<Option<Value>> {
        let ctx = Ctx::for_call(&s.runner, PASS, Some(BOT), Some(json!({"model":"fixture","provider":"fixture"})), cancel);
        Digest(Arc::downgrade(&s.voice)).run(&ctx).await
    }

    #[tokio::test]
    async fn the_accounted_model_stages_one_replace_and_never_writes_directly() {
        let s = setup(false);
        let change = run(&s, CancellationToken::new()).await.unwrap().unwrap();
        let targets = change.at("targets").as_array().unwrap();
        assert_eq!(targets.len(), 1);
        let target = &targets[0];
        assert_eq!(target.at("path"), &json!(format!("memory/{BOT}/derived/voice-context.md")));
        assert_eq!(target.text("op"), Some("replace"));
        assert!(target.yes("created") && target.at("baseHash").is_null());
        assert!(target.text("content").unwrap().contains("woodland trail"));
        assert!(target.text("summary").unwrap().contains("voice-context.md"));
        assert!(s.voice.read(BOT).is_none());
        assert_eq!(s.script.calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn cancellation_or_changed_sources_cannot_stage_a_stale_digest() {
        let s = setup(true);
        let cancel = CancellationToken::new();
        cancel.cancel();
        assert!(run(&s, cancel).await.unwrap().is_none());
        assert_eq!(s.script.calls.load(Ordering::SeqCst), 0);
        assert!(run(&s, CancellationToken::new()).await.unwrap().is_none());
        assert_eq!(s.script.calls.load(Ordering::SeqCst), 1);
        assert!(s.runner.next_due().is_some());
        assert!(s.voice.read(BOT).is_none());
    }
}
