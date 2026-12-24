//! The reviewer of Proactive's citation check, answered by the runner of upkeep (`upkeep.canAuditDelivery`,
//! `resolveModel` and `runPassModel` as `proactive-verifier.mjs` uses them).
//!
//! The runner is built after the agent that is given this, so [`Reviewer::connect`] joins it afterwards and only a
//! `Weak` of it is kept. Until then, and after the runner or the workspace is gone, the check is refused: nothing is
//! audited, no model is chosen and none is asked.
//!
//! This holds no model, switch or ledger of its own. Who may be audited is the runner's `can_audit_delivery`, the
//! model is its `resolve_model`, and a call is its `run_pass_model`, so the pass keeps its policy, its spend and its
//! run in the usage. The state is read only inside `can_audit_delivery` and is never held while waiting.

use std::{
    pin::pin,
    sync::{Arc, OnceLock, Weak},
    time::Duration,
};

use bk_base::{Error, Json, Result, Value};
use bk_core::Workspace;
use bk_proactive::{
    util::Fut,
    verifier::{PASS_ID, PassCall, PassReply, PassRequest, SCHEMA_UNSUPPORTED, Upkeep as Asked},
};
use bk_upkeep::{
    failure::{error_value, upkeep_failure},
    passes::{Cadence, Ctx, Fut as PassFut, Pass},
    runner::{ModelAsk, Upkeep},
};
use tokio_util::sync::CancellationToken;

const UNAVAILABLE: &str = "Upkeep isn't available on this host yet.";
const CANCELLED: &str = "Upkeep pass cancelled.";
/// How often a call that runs looks at whether the check was cut off.
const WATCH: Duration = Duration::from_millis(200);

/// Proactive's reviewer, over the runner of upkeep.
pub struct Reviewer {
    ws: Weak<Workspace>,
    upkeep: OnceLock<Weak<Upkeep>>,
}

impl Reviewer {
    /// Joined to nothing: [`Reviewer::connect`] gives it the runner once that is built.
    #[allow(clippy::new_ret_no_self)]
    pub fn new(ws: &Arc<Workspace>) -> Arc<Self> {
        Arc::new(Self { ws: Arc::downgrade(ws), upkeep: OnceLock::new() })
    }

    /// Joins the runner. Only a `Weak` is kept, because the runner holds Proactive's links. The first one stays.
    pub fn connect(&self, upkeep: &Arc<Upkeep>) {
        if self.upkeep.set(Arc::downgrade(upkeep)).is_err() {
            tracing::error!("the reviewer was joined to a runner already");
        }
    }

    fn runner(&self) -> Option<Arc<Upkeep>> {
        self.upkeep.get().and_then(Weak::upgrade)
    }
}

/// The pass of the check, which the runner asks for its model: a pass of the call may name one.
struct Audit {
    id: String,
    model: Option<Value>,
}

impl Audit {
    fn of(pass: &Value) -> Self {
        Self { id: pass.text("id").unwrap_or(PASS_ID).to_owned(), model: pass.get("model").filter(|model| bk_base::json::truthy(model)).cloned() }
    }
}

impl Pass for Audit {
    fn id(&self) -> &str {
        &self.id
    }
    fn scopes(&self) -> &[&'static str] {
        &["bot"]
    }
    fn cadence(&self) -> Cadence {
        Cadence::Other("delivery")
    }
    fn model(&self) -> Option<Value> {
        self.model.clone()
    }
    /// The check is asked for by a delivery, never run by the runner.
    fn run<'a>(&'a self, _ctx: &'a Ctx) -> PassFut<'a, Result<Option<Value>>> {
        Box::pin(async { Ok(None) })
    }
}

fn contains_any(text: &str, parts: &[String]) -> bool {
    parts.iter().any(|part| text.contains(part.as_str()))
}

/// The two halves of the JavaScript test for a model that rejects the schema before it generates: the message names
/// the format, and says it is not accepted.
fn rejects_schema(message: &str) -> bool {
    let text = message.to_lowercase();
    let spaced = |a: &str, b: &str| ["", " ", "_", "."].iter().map(|sep| format!("{a}{sep}{b}")).collect::<Vec<_>>();
    let named: Vec<String> = [("output", "schema"), ("output", "config"), ("json", "schema"), ("response", "format")]
        .iter()
        .flat_map(|(a, b)| spaced(a, b))
        .chain(["text.format".to_owned(), "structured output".to_owned()])
        .collect();
    let refused: Vec<String> = ["not supported", "unsupported", "does not support"]
        .iter()
        .map(|part| (*part).to_owned())
        .chain(["unknown", "unrecognized"].iter().flat_map(|word| ["field", "parameter", "request argument"].iter().map(move |what| format!("{word} {what}"))))
        .chain(["extra input", "extra inputs"].iter().flat_map(|noun| ["", " are", " is"].iter().map(move |verb| format!("{noun}{verb} not permitted"))))
        .collect();
    contains_any(&text, &named) && contains_any(&text, &refused)
}

/// Waits for the work, and cuts it off when the check is: the work is stopped, not dropped, so the run it leaves is still recorded.
async fn until_done<T>(upkeep: &Upkeep, aborted: &(dyn Fn() -> bool + Send + Sync), cancel: &CancellationToken, work: impl Future<Output = T>) -> T {
    let mut work = pin!(work);
    loop {
        tokio::select! {
            done = &mut work => return done,
            () = tokio::time::sleep(WATCH) => {
                if !cancel.is_cancelled() && (aborted() || upkeep.is_closed()) {
                    cancel.cancel();
                }
            }
        }
    }
}

impl Asked for Reviewer {
    /// Reads the state itself, once and without waiting for anything: it is called from the check's own future, which
    /// can hold no state across a wait. Refused when there is no runner.
    fn can_audit_delivery(&self, bot_id: &str) -> Option<bool> {
        let (Some(ws), Some(upkeep)) = (self.ws.upgrade(), self.runner()) else { return Some(false) };
        let state = ws.read();
        Some(upkeep.can_audit_delivery(&state, bot_id))
    }

    fn resolve_model<'a>(&'a self, bot_id: &'a str, pass: &'a Value) -> Fut<'a, Result<Option<Value>>> {
        Box::pin(async move {
            let upkeep = self.runner().ok_or_else(|| Error::new(UNAVAILABLE))?;
            Ok(upkeep.resolve_model(Some(bot_id).filter(|id| !id.is_empty()), &Audit::of(pass)).await)
        })
    }

    /// The words of the runner's own categories, so a failure is told as the pass would tell it.
    fn failure(&self, error: &Error) -> &'static str {
        upkeep_failure(&error_value(error), false)
    }

    fn run_pass<'a>(&'a self, call: &'a PassCall<'a>, request: &'a PassRequest) -> Fut<'a, Result<PassReply>> {
        Box::pin(async move {
            let upkeep = self.runner().ok_or_else(|| Error::coded("UPKEEP_SETUP_FAILED", UNAVAILABLE))?;
            if (call.aborted)() || upkeep.is_closed() {
                return Err(Error::new(CANCELLED));
            }
            let id = call.pass.text("id").unwrap_or(PASS_ID);
            let cancel = CancellationToken::new();
            let model = Some(call.model.clone()).filter(|model| !model.is_null());
            let ctx = Ctx::for_call(&upkeep, id, Some(call.bot_id).filter(|id| !id.is_empty()), model, cancel.clone());
            let routine = call.pass.text("tools") == Some("routine");
            let ask = ModelAsk {
                instructions: request.instructions.to_owned(),
                prompt: request.prompt.clone(),
                output_schema: request.output_schema.clone(),
                max_output_tokens: Some(request.max_output_tokens),
                routine,
                ..ModelAsk::default()
            };
            let reply = until_done(&upkeep, call.aborted, &cancel, upkeep.run_pass_model(&ctx, ask)).await;
            match reply {
                Ok(answer) => Ok(PassReply { text: Some(answer.text), stop_reason: None }),
                // Only a format that was rejected before anything was generated may fall back to plain text.
                Err(error)
                    if request.output_schema.is_some()
                        && !routine
                        && !(call.aborted)()
                        && upkeep_failure(&error_value(&error), false) == "provider_failed"
                        && rejects_schema(error.message()) =>
                {
                    Err(Error::coded(SCHEMA_UNSUPPORTED, "The model does not support structured output."))
                }
                Err(error) => Err(error),
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use std::{
        collections::{HashMap, VecDeque},
        sync::atomic::{AtomicBool, Ordering},
    };

    use bk_base::{JsonMut, json};
    use bk_core::{Ask, BoxFuture, Engine, Headless, Opening, Reply};
    use bk_proactive::verifier::{Verify, verify_suggestions};
    use bk_state::Bot;
    use bk_upkeep::{
        links::{Links, Policy},
        runner::Options,
    };
    use parking_lot::Mutex;

    use super::*;

    const BOT: &str = "bot_abcd1234";
    const FACT: &str = "memory-cccccccccccccccccccc";
    const NOW: i64 = 1_800_000_000_000;

    /// What the scripted model was asked.
    #[derive(Debug)]
    struct Asking {
        purpose: &'static str,
        model: Value,
        instructions: String,
        schema: bool,
        max_output: Option<i64>,
        cancelled: bool,
    }

    /// The model of the test: it answers what it was given, in order, and refuses what it does not know.
    #[derive(Default)]
    struct Scripted {
        replies: Mutex<VecDeque<Result<String>>>,
        asked: Arc<Mutex<Vec<Asking>>>,
        /// Waits to be stopped instead of answering.
        hold: AtomicBool,
    }

    impl Scripted {
        fn say(&self, reply: Result<String>) {
            self.replies.lock().push_back(reply);
        }
    }

    impl Engine for Scripted {
        fn ask(&self, _ws: &Arc<Workspace>, ask: Ask) -> BoxFuture<Result<Reply>> {
            let known = ask.model.text("model") == Some("scripted-model");
            self.asked.lock().push(Asking {
                purpose: ask.purpose,
                model: ask.model.clone(),
                instructions: ask.instructions.clone(),
                schema: ask.session.contains_key("outputSchema"),
                max_output: ask.session.get("maxOutputTokens").and_then(Value::as_i64),
                cancelled: false,
            });
            let (asked, at) = (self.asked.clone(), self.asked.lock().len() - 1);
            let next = self.replies.lock().pop_front();
            let hold = self.hold.load(Ordering::SeqCst);
            let cancel = ask.cancel.clone();
            // As the turn engine does when the prompt goes out: a failure from here on is the model's.
            if let Some(heard) = &ask.heard {
                heard.sending();
            }
            Box::pin(async move {
                if !known {
                    return Err(Error::new("Unknown model."));
                }
                if hold {
                    cancel.cancelled().await;
                    asked.lock()[at].cancelled = true;
                    return Err(Error::coded("ABORT_ERR", "stopped"));
                }
                next.unwrap_or_else(|| Err(Error::new("No scripted reply."))).map(|text| Reply { text, usage: Vec::new() })
            })
        }
    }

    struct World {
        _dir: tempfile::TempDir,
        ws: Arc<Workspace>,
        engine: Arc<Scripted>,
        upkeep: Arc<Upkeep>,
        reviewer: Arc<Reviewer>,
    }

    fn world(links: Links) -> World {
        let dir = tempfile::tempdir().expect("a temporary folder");
        let ws = Workspace::open(Opening {
            dir: dir.path().join("data"),
            version: "test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .expect("a workspace");
        let engine = Arc::new(Scripted::default());
        ws.put_engine(engine.clone());
        {
            let mut state = ws.write();
            state.bots_mut().push(Bot { id: BOT.into(), name: "Ada".into(), ..Bot::default() });
            state.settings_mut().put("upkeepModel", json!({"id": "scripted-model", "model": "scripted-model", "provider": "scripted"}));
        }
        let options = Options { now: Some(Arc::new(|| NOW)), battery: Some(Arc::new(|| false)), timer: false, ..Options::default() };
        let upkeep = Upkeep::new(&ws, links, options);
        let reviewer = Reviewer::new(&ws);
        reviewer.connect(&upkeep);
        World { _dir: dir, ws, engine, upkeep, reviewer }
    }

    fn candidate() -> Value {
        json!({"id": "c1", "fields": {"title": "Keep it short"}, "refs": [FACT]})
    }

    fn facts() -> HashMap<String, Value> {
        HashMap::from([(FACT.to_owned(), json!({"id": FACT, "kind": "memory", "at": NOW - 86_400_000, "text": "Prefers short messages"}))])
    }

    fn verdict() -> String {
        json!({"verdicts": [{
            "id": "c1",
            "sources": [{"id": FACT, "record": []}],
            "claims": [{"field": "title", "text": "$field", "verdict": "derived", "evidenceId": FACT, "quote": "Prefers short messages"}],
        }]})
        .to_string()
    }

    async fn audit(w: &World, aborted: &(dyn Fn() -> bool + Send + Sync)) -> Value {
        let by_id = facts();
        let options = Verify {
            reads: None,
            upkeep: Some(&*w.reviewer),
            bot_id: BOT,
            preferences: None,
            feed_brief: None,
            context: None,
            time_zone: Some("UTC"),
            now: NOW,
            aborted,
            current: None,
        };
        let mut decisions = verify_suggestions(&[candidate()], &by_id, &options).await;
        decisions.remove("c1").expect("a decision")
    }

    fn runs(w: &World) -> Vec<(String, Option<String>, Option<String>)> {
        let state = w.ws.read();
        state
            .runs()
            .iter()
            .map(|run| {
                (
                    run.status.clone(),
                    run.extra.get("upkeep").and_then(Value::as_str).map(str::to_owned),
                    run.extra.get("reason").and_then(Value::as_str).map(str::to_owned),
                )
            })
            .collect()
    }

    struct Closed;
    impl Policy for Closed {
        fn enabled(&self) -> bool {
            true
        }
        fn allows(&self, _state: &bk_state::State, _bot: &str) -> bool {
            false
        }
    }

    #[tokio::test]
    async fn a_check_is_answered_by_the_model_of_upkeep_and_leaves_a_run() {
        let w = world(Links::default());
        w.engine.say(Ok(verdict()));
        let decision = audit(&w, &|| false).await;
        assert_eq!(decision, json!({"evidenceId": FACT, "bindings": []}));

        let asked = w.engine.asked.lock();
        assert_eq!(asked.len(), 1, "{asked:?}");
        assert_eq!(asked[0].purpose, "upkeep");
        assert_eq!(asked[0].model.text("model"), Some("scripted-model"));
        assert!(asked[0].instructions.starts_with("Audit citations"), "{}", asked[0].instructions);
        assert!(asked[0].schema, "the verdict schema is asked for");
        assert_eq!(asked[0].max_output, Some(8192));
        assert_eq!(runs(&w), vec![("Done".to_owned(), Some(PASS_ID.to_owned()), None)]);
    }

    #[tokio::test]
    async fn the_model_of_the_pass_wins_and_a_model_of_nobody_is_none() {
        let w = world(Links::default());
        let own = json!({"id": PASS_ID, "tools": "none", "model": {"model": "own-model", "provider": "scripted"}});
        let chosen = w.reviewer.resolve_model(BOT, &own).await.expect("answered");
        assert_eq!(chosen.as_ref().and_then(|model| model.text("model")), Some("own-model"));
        let pass = json!({"id": PASS_ID, "tools": "none"});
        let chosen = w.reviewer.resolve_model(BOT, &pass).await.expect("answered");
        assert_eq!(chosen.as_ref().and_then(|model| model.text("model")), Some("scripted-model"));

        w.ws.write().settings_mut().put("upkeepModel", Value::Null);
        assert_eq!(w.reviewer.resolve_model(BOT, &pass).await.expect("answered"), None);
        let decision = audit(&w, &|| false).await;
        assert_eq!(decision, json!({"error": "verifier_unavailable", "detailCode": "no_model"}));
        assert!(w.engine.asked.lock().is_empty(), "nothing is asked of no model");
    }

    #[tokio::test]
    async fn a_model_that_rejects_the_schema_is_asked_again_in_plain_text() {
        let w = world(Links::default());
        w.engine.say(Err(Error::new("400: output_schema is not supported by this model")));
        w.engine.say(Ok(verdict()));
        let decision = audit(&w, &|| false).await;
        assert_eq!(decision, json!({"evidenceId": FACT, "bindings": []}));

        let asked = w.engine.asked.lock();
        assert_eq!(asked.iter().map(|asking| asking.schema).collect::<Vec<_>>(), vec![true, false]);
        assert_eq!(runs(&w).iter().map(|run| run.0.as_str()).collect::<Vec<_>>(), vec!["Done", "Failed"], "the newest run is first");
    }

    #[tokio::test]
    async fn another_failure_is_not_taken_for_a_schema_and_is_told_in_the_words_of_upkeep() {
        let w = world(Links::default());
        w.engine.say(Err(Error::new("The provider is down.")));
        let decision = audit(&w, &|| false).await;
        assert_eq!(decision, json!({"error": "verifier_unavailable", "detailCode": "provider_failed"}));
        assert_eq!(w.engine.asked.lock().len(), 1, "no second try");

        let me = &w.reviewer;
        assert_eq!(me.failure(&Error::coded("BOTKINS_TURN_TIMEOUT", "late")), "provider_timeout");
        assert_eq!(me.failure(&Error::coded("UPKEEP_SETUP_FAILED", "no")), "provider_setup");
        assert_eq!(me.failure(&Error::coded("ABORT_ERR", "stopped")), "cancelled");
        assert!(!rejects_schema("The provider is down."));
        assert!(!rejects_schema("response_format: unknown error"));
        assert!(rejects_schema("Unrecognized request argument supplied: text.format"));
        assert!(rejects_schema("Extra inputs are not permitted: output_config"));
    }

    #[tokio::test]
    async fn a_model_the_engine_does_not_know_is_refused_and_recorded() {
        let w = world(Links::default());
        w.ws.write().settings_mut().put("upkeepModel", json!({"id": "nope", "model": "nope", "provider": "scripted"}));
        let pass = json!({"id": PASS_ID, "tools": "none"});
        let model = w.reviewer.resolve_model(BOT, &pass).await.expect("answered").expect("a model");
        let aborted = || false;
        let call = PassCall { bot_id: BOT, pass: &pass, model: &model, aborted: &aborted };
        let request = PassRequest { instructions: "Audit", prompt: "{}".into(), output_schema: None, max_output_tokens: 100 };
        let error = w.reviewer.run_pass(&call, &request).await.map(|_| ()).expect_err("refused");
        assert_eq!(error.message(), "Unknown model.");
        assert_eq!(w.reviewer.failure(&error), "provider_failed");
        assert_eq!(runs(&w), vec![("Failed".to_owned(), Some(PASS_ID.to_owned()), Some("provider_failed".to_owned()))]);

        // A call with no model at all never reaches the engine.
        let none = Value::Null;
        let call = PassCall { model: &none, ..call };
        let error = w.reviewer.run_pass(&call, &request).await.map(|_| ()).expect_err("refused");
        assert_eq!(error.message(), "No model configured for upkeep pass.");
        assert_eq!(w.engine.asked.lock().len(), 1);
    }

    #[tokio::test]
    async fn a_check_that_is_off_or_without_a_runner_is_refused_before_a_model_is_asked() {
        let w = world(Links::default());
        assert_eq!(w.reviewer.can_audit_delivery(BOT), Some(true));
        // The bot's own switch, and then the person's.
        w.ws.write().bots_mut()[0].extra.insert("learning".into(), json!({"upkeep": false}));
        assert_eq!(w.reviewer.can_audit_delivery(BOT), Some(false));
        assert_eq!(audit(&w, &|| false).await, json!({"error": "verifier_unavailable", "detailCode": "upkeep_disabled"}));
        w.ws.write().bots_mut()[0].extra.remove("learning");
        w.ws.write().settings_mut().put("upkeep", false);
        assert_eq!(w.reviewer.can_audit_delivery(BOT), Some(false));
        assert!(w.engine.asked.lock().is_empty());

        let alone = Reviewer::new(&w.ws);
        let pass = json!({"id": PASS_ID, "tools": "none"});
        let model = json!({"model": "scripted-model"});
        let aborted = || false;
        let call = PassCall { bot_id: BOT, pass: &pass, model: &model, aborted: &aborted };
        let request = PassRequest { instructions: "Audit", prompt: "{}".into(), output_schema: None, max_output_tokens: 100 };
        assert_eq!(alone.can_audit_delivery(BOT), Some(false));
        assert!(alone.resolve_model(BOT, &pass).await.is_err());
        let error = alone.run_pass(&call, &request).await.map(|_| ()).expect_err("no runner");
        assert_eq!(alone.failure(&error), "provider_setup");

        let World { _dir, ws, engine, upkeep, reviewer } = world(Links::default());
        drop(upkeep);
        assert_eq!(reviewer.can_audit_delivery(BOT), Some(false));
        assert!(reviewer.run_pass(&call, &request).await.is_err(), "the runner is gone");
        assert!(engine.asked.lock().is_empty());

        // The first runner stays.
        let other = world(Links::default());
        reviewer.connect(&other.upkeep);
        assert_eq!(reviewer.can_audit_delivery(BOT), Some(false));
        drop(ws);
    }

    #[tokio::test]
    async fn the_policy_of_the_pass_still_decides_what_is_sent() {
        let w = world(Links { policy: Arc::new(Closed), ..Links::default() });
        w.engine.say(Ok(verdict()));
        let pass = json!({"id": PASS_ID, "tools": "none"});
        let model = json!({"model": "scripted-model"});
        let aborted = || false;
        let call = PassCall { bot_id: BOT, pass: &pass, model: &model, aborted: &aborted };
        let request = PassRequest { instructions: "Audit", prompt: "{}".into(), output_schema: None, max_output_tokens: 100 };
        let error = w.reviewer.run_pass(&call, &request).await.map(|_| ()).expect_err("the policy closed it");
        assert_eq!(error.message(), CANCELLED);
        assert!(w.engine.asked.lock().is_empty(), "nothing is sent to a model when the policy says no");
    }

    #[tokio::test]
    async fn a_check_that_is_cut_off_stops_the_model_and_records_it_stopped() {
        let w = world(Links::default());
        assert_eq!(audit(&w, &|| true).await, json!({"error": "verifier_unavailable", "detailCode": "cancelled"}));
        assert!(w.engine.asked.lock().is_empty(), "a check cut off before it starts asks nothing");

        w.engine.hold.store(true, Ordering::SeqCst);
        let cut = Arc::new(AtomicBool::new(false));
        let flag = cut.clone();
        let stop = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(100)).await;
            flag.store(true, Ordering::SeqCst);
        });
        let seen = cut.clone();
        let decision = tokio::time::timeout(Duration::from_secs(10), audit(&w, &move || seen.load(Ordering::SeqCst))).await.expect("stopped");
        stop.await.expect("joined");
        assert_eq!(decision, json!({"error": "verifier_unavailable", "detailCode": "cancelled"}));
        assert!(w.engine.asked.lock()[0].cancelled, "the model was told to stop");
        assert_eq!(runs(&w), vec![("Stopped".to_owned(), Some(PASS_ID.to_owned()), Some("cancelled".to_owned()))]);
    }

    #[tokio::test]
    async fn the_runner_closing_stops_a_call_that_runs() {
        let w = world(Links::default());
        w.engine.hold.store(true, Ordering::SeqCst);
        let pass = json!({"id": PASS_ID, "tools": "none"});
        let model = json!({"model": "scripted-model"});
        let aborted = || false;
        let call = PassCall { bot_id: BOT, pass: &pass, model: &model, aborted: &aborted };
        let request = PassRequest { instructions: "Audit", prompt: "{}".into(), output_schema: None, max_output_tokens: 100 };
        let running = w.reviewer.run_pass(&call, &request);
        let closing = async {
            tokio::time::sleep(Duration::from_millis(100)).await;
            w.upkeep.close();
        };
        let (done, ()) = tokio::time::timeout(Duration::from_secs(10), async { tokio::join!(running, closing) }).await.expect("stopped");
        assert!(done.is_err());
        assert!(w.engine.asked.lock()[0].cancelled);
    }
}
