//! The standard loop with a scripted model and stand-in tools, step by step. Ported from desktop/test/computer-standard.test.mjs.

use std::sync::Arc;

use bk_base::{Error, Json, Value, json};
use bk_computer::{
    Abort,
    standard::{Ask, Planner, STANDARD_LIMITS, StandardLimits, StandardOutcome, StandardRun, StandardTool, parse_standard_command, run_standard_computer},
};
use bk_core::BoxFuture;
use indexmap::IndexMap;
use parking_lot::Mutex;

fn say(tool: &str, args: Option<Value>, reason: &str) -> String {
    let mut out = json!({"tool": tool});
    if let Some(args) = args {
        out["args"] = args;
    }
    out["reason"] = reason.into();
    out.to_string()
}

type Result<T> = std::result::Result<T, Error>;
type Step = Box<dyn Fn(&Value, &Ask) -> Result<Option<String>> + Send + Sync>;

/// A scripted model: each entry sees the parsed prompt and the request, and gives the reply text.
struct Model {
    script: Vec<Step>,
    requests: Mutex<Vec<Value>>,
    images: Mutex<usize>,
}

impl Model {
    fn new(script: Vec<Step>) -> Arc<Self> {
        Arc::new(Self { script, requests: Mutex::new(Vec::new()), images: Mutex::new(0) })
    }
}

fn reply(text: String) -> Step {
    Box::new(move |_, _| Ok(Some(text.clone())))
}

impl Planner for Model {
    fn ask(&self, ask: Ask) -> BoxFuture<Result<Option<String>>> {
        let prompt: Value = serde_json::from_str(&ask.prompt).expect("the prompt is JSON");
        let index = {
            let mut requests = self.requests.lock();
            requests.push(prompt.clone());
            requests.len() - 1
        };
        if ask.image.is_some() {
            *self.images.lock() += 1;
        }
        let answer = self.script.get(index).map(|step| step(&prompt, &ask)).unwrap_or_else(|| panic!("unexpected model request {}", index + 1));
        Box::pin(async move { answer })
    }
}

type Calls = Arc<Mutex<Vec<(String, Value)>>>;
type Handler = Arc<dyn Fn(&Value) -> Result<String> + Send + Sync>;

fn act_schema(remote: bool) -> Value {
    let mut properties = json!({
        "action": {"type": "string", "enum": ["click", "type_text"]}, "pid": {"type": "integer", "minimum": 1}, "window_id": {"type": "string"},
        "element_token": {"type": "string"}, "text": {"type": "string"}, "delivery_mode": {"type": "string", "enum": ["background", "foreground"]}
    });
    let mut required = vec!["action", "pid"];
    if remote {
        properties["host"] = json!({"type": "string"});
        required.insert(0, "host");
    }
    json!({"type": "object", "additionalProperties": false, "required": required, "properties": properties})
}

fn observe_schema(remote: bool) -> Value {
    let mut properties = json!({"pid": {"type": "integer", "minimum": 1}, "window_id": {"type": "string"}, "include_screenshot": {"type": "boolean"}});
    let mut required = vec!["pid"];
    if remote {
        properties["host"] = json!({"type": "string"});
        required.insert(0, "host");
    }
    json!({"type": "object", "additionalProperties": false, "required": required, "properties": properties})
}

struct Tools {
    tools: Vec<StandardTool>,
    calls: Calls,
}

impl Tools {
    fn count(&self, name: &str) -> usize {
        self.calls.lock().iter().filter(|(called, _)| called == name).count()
    }
}

fn fake(remote: bool, act: Option<Handler>, observe: Option<Handler>) -> Tools {
    let prefix = if remote { "node_computer_" } else { "computer_" };
    let calls: Calls = Arc::default();
    let make = |name: &'static str, parameters: Value, handler: Handler| {
        let calls = calls.clone();
        StandardTool {
            name: format!("{prefix}{name}"),
            parameters,
            call: Arc::new(move |args, _signal| {
                calls.lock().push((name.to_owned(), args.clone()));
                let answer = handler(&args).map(Value::String);
                Box::pin(async move { answer })
            }),
        }
    };
    let observe = observe.unwrap_or_else(|| {
        Arc::new(move |_| {
            Ok(if remote {
                json!({"host": {"serverId": "node-1", "name": "Mac"}, "pid": 7, "elements": [{"element_token": "t1", "role": "AXButton"}]})
            } else {
                json!({"pid": 7, "elements": [{"element_token": "t1", "role": "AXButton"}]})
            }
            .to_string())
        })
    });
    let act = act.unwrap_or_else(|| {
        Arc::new(|_| Ok(json!({"ok": true, "delivery_mode": "background", "effect": {"delivered": true}, "escalation": {"suggested": false}}).to_string()))
    });
    Tools { tools: vec![make("observe", observe_schema(remote), observe), make("act", act_schema(remote), act)], calls }
}

struct Run {
    abort: Abort,
    checks: Arc<Mutex<Vec<String>>>,
    reports: Arc<Mutex<Vec<Value>>>,
}

fn start(
    tools: Vec<StandardTool>,
    planner: Arc<dyn Planner>,
    host: Option<&str>,
    steering: Option<Arc<dyn Fn() -> (i64, String) + Send + Sync>>,
    limits: StandardLimits,
) -> (Run, StandardRun) {
    let abort = Abort::new();
    let checks: Arc<Mutex<Vec<String>>> = Arc::default();
    let reports: Arc<Mutex<Vec<Value>>> = Arc::default();
    let (seen, told) = (checks.clone(), reports.clone());
    let run = StandardRun {
        goal: "Press OK".into(),
        signal: abort.signal(),
        tools,
        planner,
        check: Arc::new(move |name| {
            if let Some(name) = name {
                seen.lock().push(name.to_owned());
            }
            Ok(())
        }),
        host: host.map(str::to_owned),
        report: Arc::new(move |report| told.lock().push(report)),
        steering: steering.unwrap_or_else(|| Arc::new(|| (0, String::new()))),
        limits,
    };
    (Run { abort, checks, reports }, run)
}

async fn go(tools: &Tools, planner: Arc<dyn Planner>) -> Result<StandardOutcome> {
    run_standard_computer(start(tools.tools.clone(), planner, None, None, STANDARD_LIMITS).1).await
}

fn outcome(status: &'static str, summary: &str, actions: usize, observations: usize) -> StandardOutcome {
    StandardOutcome { status, summary: summary.into(), actions, observations }
}

#[test]
fn the_protocol_accepts_one_schema_bound_command_and_rejects_the_rest() {
    let available: IndexMap<String, Value> =
        [("observe".to_owned(), json!({"type": "object", "properties": {"pid": {"type": "integer", "minimum": 1}}, "required": ["pid"]}))].into();
    let fenced = format!("```json\n{}\n```", say("observe", Some(json!({"pid": 7})), "Next step"));
    let command = parse_standard_command(Some(&fenced), &available).expect("a command");
    assert_eq!((command.tool.as_str(), command.args, command.reason.as_str()), ("observe", Some(json!({"pid": 7})), "Next step"));
    let done = parse_standard_command(Some(&say("done", None, "Saw it")), &available).expect("done");
    assert_eq!((done.tool.as_str(), done.args, done.reason.as_str()), ("done", None, "Saw it"));
    let twice = format!("{}{}", say("observe", Some(json!({"pid": 7})), "Next step"), say("done", None, "Next step"));
    let bad = [
        say("observe", Some(json!({"pid": 7, "host": "other"})), "Next step"),
        say("observe", Some(json!({"pid": 0})), "Next step"),
        say("observe", Some(json!({"pid": 7})), "a\nb"),
        say("shell", Some(json!({})), "Next step"),
        say("done", Some(json!({})), "Next step"),
        json!({"tool": "observe", "args": {"pid": 7}, "reason": "x", "extra": 1}).to_string(),
        twice,
        "[]".to_owned(),
        "OK".to_owned(),
    ];
    for text in bad {
        let refused = parse_standard_command(Some(&text), &available).expect_err(&text);
        assert!(refused.0.contains("invalid command"), "{text}");
    }
}

#[tokio::test]
async fn an_action_is_verified_by_a_fresh_observation_before_done_is_accepted() {
    let tools = fake(false, None, None);
    let model = Model::new(vec![
        reply(say("done", None, "Too early")),
        Box::new(|prompt, _| {
            assert!(prompt.text("notice").unwrap_or_default().contains("Observe the window"), "{prompt}");
            Ok(Some(say("observe", Some(json!({"pid": 7, "window_id": "w1"})), "Next step")))
        }),
        reply(say("act", Some(json!({"action": "click", "pid": 7, "window_id": "w1", "element_token": "t1"})), "Next step")),
        Box::new(|prompt, _| {
            assert!(prompt.at("history").as_array().and_then(|history| history.last()).is_some_and(|last| last.has("after")), "{prompt}");
            Ok(Some(say("done", None, "OK pressed")))
        }),
    ]);
    let (run, config) = start(tools.tools.clone(), model.clone(), None, None, STANDARD_LIMITS);
    assert_eq!(run_standard_computer(config).await.expect("completes"), outcome("completed", "OK pressed", 1, 2));
    let calls = tools.calls.lock().clone();
    assert_eq!(
        calls,
        vec![
            ("observe".to_owned(), json!({"pid": 7, "window_id": "w1"})),
            ("act".to_owned(), json!({"action": "click", "pid": 7, "window_id": "w1", "element_token": "t1"})),
            ("observe".to_owned(), json!({"pid": 7, "window_id": "w1"})),
        ]
    );
    let checks = run.checks.lock().clone();
    assert!(checks.contains(&"computer_act".to_owned()) && checks.contains(&"computer_observe".to_owned()));
    let reports = run.reports.lock().clone();
    assert_eq!(reports.len(), 1);
    assert_eq!((reports[0].text("action"), reports[0].at("step").as_u64()), (Some("click"), Some(1)));
    assert_eq!(*model.images.lock(), 0);
}

#[tokio::test]
async fn remote_tools_get_only_the_pinned_host_and_a_result_from_another_computer_stops_the_task() {
    let tools = fake(true, None, None);
    let model = Model::new(vec![reply(say("observe", Some(json!({"pid": 7})), "Next step")), reply(say("done", None, "Seen"))]);
    let done = run_standard_computer(start(tools.tools.clone(), model, Some(" node-1 "), None, STANDARD_LIMITS).1).await.expect("runs");
    assert_eq!(done.status, "completed");
    assert_eq!(tools.calls.lock()[0].1, json!({"host": "node-1", "pid": 7}));

    let empty = Model::new(vec![]);
    let error = run_standard_computer(start(tools.tools.clone(), empty.clone(), None, None, STANDARD_LIMITS).1).await.expect_err("no host");
    assert!(error.message().contains("Choose one computer"));
    let local = fake(false, None, None);
    let error = run_standard_computer(start(local.tools.clone(), empty, Some("node-1"), None, STANDARD_LIMITS).1).await.expect_err("a local task has no host");
    assert!(error.message().contains("Choose one computer"));

    let moved = fake(true, None, Some(Arc::new(|_| Ok(json!({"host": {"serverId": "node-2"}, "pid": 7}).to_string()))));
    let observe = || reply(say("observe", Some(json!({"pid": 7})), "Next step"));
    let model = Model::new(vec![observe(), observe(), observe(), observe(), reply(say("pause", None, "x"))]);
    let result = run_standard_computer(start(moved.tools.clone(), model, Some("node-1"), None, STANDARD_LIMITS).1).await.expect("pauses");
    assert_eq!((result.status, result.observations), ("paused", 0));
}

#[tokio::test]
async fn uncertain_failed_or_unverified_actions_pause_without_replaying_the_input() {
    type Case = (&'static str, Option<Handler>, Option<Handler>);
    let seen = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let after = seen.clone();
    let cases: Vec<Case> = vec![
        ("undelivered", Some(Arc::new(|_| Ok(json!({"ok": true, "effect": {"delivered": false}}).to_string()))), None),
        ("thrown", Some(Arc::new(|_| Err(Error::new("Native input failed. Observe before retrying.")))), None),
        (
            "unobserved",
            None,
            Some(Arc::new(move |_| {
                if after.fetch_add(1, std::sync::atomic::Ordering::SeqCst) > 0 { Err(Error::new("gone")) } else { Ok(json!({"pid": 7}).to_string()) }
            })),
        ),
        ("declined", Some(Arc::new(|_| Err(Error::new("The person declined this computer action.")))), None),
    ];
    for (name, act, observe) in cases {
        let tools = fake(false, act, observe);
        let model = Model::new(vec![
            reply(say("observe", Some(json!({"pid": 7})), "Next step")),
            reply(say("act", Some(json!({"action": "click", "pid": 7, "element_token": "t1"})), "Next step")),
        ]);
        let result = go(&tools, model).await.expect(name);
        assert_eq!(result.status, "paused", "{name}");
        assert_eq!(result.actions, 1, "{name}");
        assert_eq!(tools.count("act"), 1, "{name}");
    }
}

#[tokio::test]
async fn foreground_delivery_needs_an_escalation_hint_and_repeated_invalid_replies_pause() {
    let n = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let tools = fake(
        false,
        Some(Arc::new(move |_| {
            Ok(json!({"ok": true, "effect": {"delivered": true}, "escalation": {"suggested": n.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0}})
                .to_string())
        })),
        None,
    );
    let foreground = json!({"action": "click", "pid": 7, "element_token": "t1", "delivery_mode": "foreground"});
    let mut background = foreground.clone();
    background["delivery_mode"] = "background".into();
    let model = Model::new(vec![
        reply(say("observe", Some(json!({"pid": 7})), "Next step")),
        reply(say("act", Some(foreground.clone()), "Next step")),
        Box::new(move |prompt, _| {
            assert!(prompt.text("notice").unwrap_or_default().contains("background delivery"), "{prompt}");
            Ok(Some(say("act", Some(background.clone()), "Next step")))
        }),
        reply(say("act", Some(foreground), "Next step")),
        reply(say("done", None, "Pressed")),
    ]);
    assert_eq!(go(&tools, model).await.expect("completes").status, "completed");
    let modes: Vec<Value> = tools.calls.lock().iter().filter(|(name, _)| name == "act").map(|(_, args)| args.at("delivery_mode").clone()).collect();
    assert_eq!(modes, vec![json!("background"), json!("foreground")]);

    let model =
        Model::new(vec![reply("no".into()), reply("{}".into()), reply(say("act", Some(json!({"action": "click", "pid": 7, "host": "x"})), "Next step"))]);
    let bad = go(&tools, model).await.expect("pauses");
    assert_eq!(bad, outcome("paused", "The computer model sent an invalid command. Check the screen before continuing.", 0, 0));
}

#[tokio::test]
async fn steering_discards_a_reply_planned_for_old_instructions_and_model_failures_fail_closed() {
    let owner: Arc<Mutex<(i64, String)>> = Arc::default();
    let tools = fake(false, None, None);
    let told = owner.clone();
    let model = Model::new(vec![
        Box::new(move |_, _| {
            *told.lock() = (1, "Press Cancel instead".to_owned());
            Ok(Some(say("act", Some(json!({"action": "click", "pid": 7, "element_token": "ok"})), "Next step")))
        }),
        Box::new(|prompt, _| {
            assert_eq!(prompt.text("correction"), Some("Press Cancel instead"));
            Ok(Some(say("observe", Some(json!({"pid": 7})), "Next step")))
        }),
        reply(say("pause", None, "Needs the owner")),
    ]);
    let seen = owner.clone();
    let steering: Arc<dyn Fn() -> (i64, String) + Send + Sync> = Arc::new(move || seen.lock().clone());
    let result = run_standard_computer(start(tools.tools.clone(), model.clone(), None, Some(steering), STANDARD_LIMITS).1).await.expect("pauses");
    assert_eq!(result.status, "paused");
    assert_eq!(model.requests.lock().len(), 3);
    assert_eq!(tools.count("act"), 0, "a reply planned for old instructions is not acted on");

    // A correction during an approval cancels it; the next action must wait for a fresh observation.
    let steered: Arc<Mutex<(i64, String)>> = Arc::default();
    let moved = steered.clone();
    let interrupted = fake(
        false,
        Some(Arc::new(move |_| {
            *moved.lock() = (1, "Use Cancel".to_owned());
            Err(Error::new("aborted"))
        })),
        None,
    );
    let replan = Model::new(vec![
        reply(say("observe", Some(json!({"pid": 7})), "Next step")),
        reply(say("act", Some(json!({"action": "click", "pid": 7, "element_token": "ok"})), "Next step")),
        Box::new(|prompt, _| {
            assert_eq!(prompt.text("correction"), Some("Use Cancel"));
            Ok(Some(say("act", Some(json!({"action": "click", "pid": 7, "element_token": "cancel"})), "Next step")))
        }),
        Box::new(|prompt, _| {
            assert!(prompt.text("notice").unwrap_or_default().contains("may or may not have happened"), "{prompt}");
            Ok(Some(say("pause", None, "Re-check first")))
        }),
    ]);
    let seen = steered.clone();
    let steering: Arc<dyn Fn() -> (i64, String) + Send + Sync> = Arc::new(move || seen.lock().clone());
    let paused = run_standard_computer(start(interrupted.tools.clone(), replan, None, Some(steering), STANDARD_LIMITS).1).await.expect("pauses");
    assert_eq!(paused.status, "paused");
    assert_eq!(interrupted.count("act"), 1);

    let broken: Step = Box::new(|_, _| Err(Error::new("The computer-use model stream failed.")));
    let error = go(&tools, Model::new(vec![broken])).await.expect_err("fails closed");
    assert!(error.message().contains("model stream failed"));
    let huge: Step = Box::new(|_, _| Ok(None));
    let limits = StandardLimits { invalid: 0, ..STANDARD_LIMITS };
    let result = run_standard_computer(start(tools.tools.clone(), Model::new(vec![huge]), None, None, limits).1).await.expect("pauses");
    assert_eq!(result.status, "paused");
}

#[tokio::test]
async fn stop_aborts_a_pending_approval_and_a_lost_turn_wins_over_the_handlers_error() {
    let entered = Arc::new(tokio::sync::Notify::new());
    let told = entered.clone();
    let stuck = {
        let calls: Calls = Arc::default();
        let observe = StandardTool {
            name: "computer_observe".into(),
            parameters: observe_schema(false),
            call: Arc::new(|_, _| Box::pin(async { Ok(Value::String(json!({"pid": 7}).to_string())) })),
        };
        let act = StandardTool {
            name: "computer_act".into(),
            parameters: act_schema(false),
            call: Arc::new(move |_, signal| {
                let told = told.clone();
                Box::pin(async move {
                    told.notify_one();
                    signal.stopped().await;
                    Err(Error::new("aborted"))
                })
            }),
        };
        Tools { tools: vec![observe, act], calls }
    };
    let model = Model::new(vec![
        reply(say("observe", Some(json!({"pid": 7})), "Next step")),
        reply(say("act", Some(json!({"action": "click", "pid": 7, "element_token": "t1"})), "Next step")),
    ]);
    let (run, config) = start(stuck.tools.clone(), model, None, None, STANDARD_LIMITS);
    let task = tokio::spawn(run_standard_computer(config));
    entered.notified().await;
    run.abort.abort(Error::new("The operation was aborted."));
    let error = task.await.expect("the task").expect_err("stopped");
    assert!(error.message().contains("aborted"));

    // The turn is lost while the handler runs: its own words win over the handler's error.
    let live = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let lost = {
        let live = live.clone();
        fake(
            false,
            Some(Arc::new(move |_| {
                live.store(false, std::sync::atomic::Ordering::SeqCst);
                Err(Error::new("This turn is no longer active."))
            })),
            None,
        )
    };
    let model = Model::new(vec![
        reply(say("observe", Some(json!({"pid": 7})), "Next step")),
        reply(say("act", Some(json!({"action": "click", "pid": 7, "element_token": "t1"})), "Next step")),
    ]);
    let (_, mut config) = start(lost.tools.clone(), model, None, None, STANDARD_LIMITS);
    let alive = live.clone();
    config.check =
        Arc::new(
            move |_| {
                if alive.load(std::sync::atomic::Ordering::SeqCst) { Ok(()) } else { Err(Error::new("Computer use is no longer available in this turn.")) }
            },
        );
    let error = run_standard_computer(config).await.expect_err("lost");
    assert!(error.message().contains("no longer available"));
}
