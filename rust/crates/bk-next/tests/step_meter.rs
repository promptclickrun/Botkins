//! The per-step meter and its line against JavaScript's `onStepUsage` and `meterLine` (`node`,
//! local only, an empty home, no connection).

use std::{path::PathBuf, process::Command};

use bk_next::meter::Meter;
use serde_json::{Value, json};

const T0: u64 = 1_796_472_000_000;
const MIN: u64 = 60_000;

fn step(tokens: Value, hour: u64, now: u64) -> Value {
    json!({ "tokens": tokens, "hour": hour, "now": now })
}

fn tokens(input: u64, output: u64, read: u64, write: u64) -> Value {
    json!({ "input": input, "output": output, "reasoning": 0, "cache": { "read": read, "write": write } })
}

fn claude() -> Value {
    json!({ "provider": "anthropic", "model": "claude-sonnet-4-5", "source": "anthropic" })
}

/// A turn on Claude over the Messages API: `retention` and `spec` are what the session and the message say.
fn scenario(name: &str, spec: Value, retention: &str, steps: Vec<Value>) -> Value {
    json!({ "name": name, "spec": spec, "model": claude(), "api": "anthropic-messages", "retention": retention, "window": 200_000, "started": T0 - 5_000, "steps": steps })
}

fn node(scenarios: &[Value]) -> Vec<Value> {
    let script = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../tests/integration_astra/step-meter.mjs");
    let home = tempfile::tempdir().expect("home");
    let mut command = Command::new(std::env::var("NODE").unwrap_or_else(|_| "node".into()));
    command
        .arg("--no-warnings")
        .arg(&script)
        .env_clear()
        .env("PATH", std::env::var("PATH").unwrap_or_default())
        .env("HOME", home.path())
        .env("USERPROFILE", home.path())
        .env("TMPDIR", home.path())
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    // Node doesn't start on Windows without `SystemRoot`.
    bk_base::os::complete_environment(&mut command);
    let mut child = command.spawn().expect("node starts");
    std::io::Write::write_all(&mut child.stdin.take().expect("stdin"), serde_json::to_string(scenarios).expect("json").as_bytes()).expect("scenarios sent");
    let done = child.wait_with_output().expect("node ends");
    assert!(done.status.success(), "node failed: {}", String::from_utf8_lossy(&done.stderr));
    serde_json::from_slice(&done.stdout).expect("answers")
}

/// What the Rust meter says of a scenario: the cache state after each step, the turn, and its lines.
fn rust(scenario: &Value) -> (Vec<Value>, Value, Vec<Option<String>>) {
    let mut meter = Meter::new(
        &scenario["spec"],
        &scenario["model"],
        scenario["api"].as_str().unwrap_or_default(),
        scenario["retention"].as_str().unwrap_or_default(),
        scenario["window"].as_u64(),
        scenario["started"].as_u64().unwrap_or_default(),
    );
    let steps = scenario["steps"].as_array().expect("steps");
    let caches =
        steps.iter().map(|each| meter.step(&each["tokens"], each["hour"].as_u64().unwrap_or_default(), each["now"].as_u64().unwrap_or_default())).collect();
    let default_time = [steps.last().map_or_else(|| scenario["started"].clone(), |step| step["now"].clone())];
    let times = scenario["lineAt"].as_array().map_or(default_time.as_slice(), Vec::as_slice);
    let lines = times.iter().map(|time| meter.line(time.as_u64().expect("line time"))).collect();
    let turn = if steps.is_empty() { Value::Null } else { meter.turn() };
    (caches, turn, lines)
}

type Answer = (Vec<Value>, Value, Vec<Option<String>>);

/// Runs every scenario on both sides and asks them to agree; gives what they said.
fn same(scenarios: &[Value]) -> Vec<Answer> {
    let said = node(scenarios);
    assert_eq!(said.len(), scenarios.len());
    scenarios
        .iter()
        .zip(said)
        .map(|(each, js)| {
            let (caches, turn, lines) = rust(each);
            assert_eq!(Value::Array(caches.clone()), js["caches"], "cache states of {}", each["name"]);
            assert_eq!(turn, js["turn"], "turn of {}", each["name"]);
            assert_eq!(json!(lines), js["lines"], "meter lines of {}", each["name"]);
            (caches, turn, lines)
        })
        .collect()
}

#[test]
fn a_seeded_cache_is_continued_as_the_javascript_continues_it() {
    let warm = json!({ "on": true, "provider": "anthropic", "cache": { "status": "warm", "provider": "anthropic", "model": "claude-sonnet-4-5", "ttlRequestedMs": 3_600_000, "ttlObserved": "1h", "expiresAt": T0 + 30 * MIN, "estimated": false } });
    let broken = json!({ "on": true, "cache": { "status": "broken", "brokenReason": "compaction", "provider": "anthropic", "model": "claude-sonnet-4-5" } });
    let unknown = json!({ "on": true, "cache": { "status": "unknown", "ttlObserved": "unknown", "expiresAt": null } });
    let estimated =
        json!({ "on": true, "cache": { "status": "estimated", "ttlObserved": "auto", "estimated": true, "expiresAt": T0 + MIN, "ttlMismatch": true } });
    let read = || vec![step(tokens(120, 40, 9_000, 0), 0, T0), step(tokens(80, 10, 9_500, 0), 0, T0 + MIN)];
    let all = same(&[
        scenario("warm", warm.clone(), "long", read()),
        scenario("warm and past its end", warm, "long", vec![step(tokens(120, 40, 0, 0), 0, T0 + 40 * MIN)]),
        scenario("broken", broken, "long", read()),
        scenario("unknown", unknown, "long", read()),
        scenario("estimated", estimated, "short", read()),
    ]);
    let (warm, ..) = &all[0];
    assert_eq!((warm[0]["status"].as_str(), warm[0]["ttlObserved"].as_str()), (Some("warm"), Some("1h")));
    assert_eq!(warm[1]["expiresAt"], json!(T0 + MIN + 60 * MIN));
    assert_eq!(all[1].0[0]["status"], "expired");
}

#[test]
fn the_retention_sets_the_window_the_cache_is_held_for() {
    let long = scenario("1h", json!({ "on": true }), "long", vec![step(tokens(100, 20, 0, 4_000), 4_000, T0)]);
    let short = scenario("5m", json!({ "on": true }), "short", vec![step(tokens(100, 20, 0, 4_000), 0, T0)]);
    let denied = scenario("asked for 1h, got 5m", json!({ "on": true }), "long", vec![step(tokens(100, 20, 0, 4_000), 0, T0)]);
    let spec_only = scenario("the message's own", json!({ "on": true, "cacheRetention": "long" }), "", vec![step(tokens(100, 20, 0, 4_000), 4_000, T0)]);
    let all = same(&[long, short, denied, spec_only]);
    assert_eq!(all[0].0[0]["ttlObserved"], "1h");
    assert_eq!(all[0].0[0]["expiresAt"], json!(T0 + 60 * MIN));
    assert_eq!(all[1].0[0]["ttlObserved"], "5m");
    assert_eq!(all[1].0[0]["expiresAt"], json!(T0 + 5 * MIN));
    assert_eq!(all[2].0[0]["ttlMismatch"], true);
    assert_eq!(all[3].0[0]["ttlRequestedMs"], json!(60 * MIN));
}

#[test]
fn a_turn_goes_on_from_one_step_to_the_next() {
    let steps = vec![
        step(tokens(300, 80, 0, 12_000), 12_000, T0),
        step(tokens(150, 60, 12_000, 800), 800, T0 + 20_000),
        step(json!({ "input": 90, "output": 30, "reasoning": 400, "cache": { "read": 12_800, "write": 0 } }), 0, T0 + 50 * MIN),
        step(tokens(90, 30, 0, 0), 0, T0 + 120 * MIN),
    ];
    let all = same(&[scenario("continuation", json!({ "on": true }), "long", steps)]);
    let (caches, turn, _) = &all[0];
    assert_eq!(caches.iter().map(|cache| cache["status"].as_str().unwrap_or_default()).collect::<Vec<_>>(), ["warm", "warm", "warm", "expired"]);
    assert_eq!((turn["requests"].clone(), turn["output"].clone()), (json!(4), json!(80 + 60 + 430 + 30)));
    assert_eq!(turn["context"], json!({ "current": 90 + 30, "limit": 200_000 }));
}

#[test]
fn a_priced_and_an_unpriced_model_are_added_up_as_the_javascript_adds_them() {
    let steps = || vec![step(tokens(1_000, 500, 20_000, 3_000), 1_000, T0), step(tokens(2_000, 700, 23_000, 0), 0, T0 + 30_000)];
    let local = json!({ "provider": "local", "model": "no-such-model-xyz", "source": "local" });
    let with_model = |name: &str, model: Value, spec: Value, steps: Vec<Value>| {
        let mut each = scenario(name, spec, "long", steps);
        each["model"] = model;
        each
    };
    let all = same(&[
        scenario("priced", json!({ "on": true }), "long", steps()),
        with_model("unpriced", local.clone(), json!({ "on": true }), steps()),
        with_model("fast", claude(), json!({ "on": true, "speed": "fast" }), steps()),
        with_model("no model", Value::Null, json!({ "on": true }), steps()),
    ]);
    assert_eq!(all[0].1["priced"], true);
    assert!(all[0].1["apiCost"].as_f64().is_some_and(|cost| cost > 0.0), "{}", all[0].1);
    assert_eq!(all[1].1["priced"], false);
    assert_eq!(all[1].1["apiCost"], json!(0));
    assert_eq!(all[1].0[1]["provider"], "local");
}

#[test]
fn the_saved_prices_and_the_overrides_are_the_ones_used() {
    let dir = tempfile::tempdir().expect("prices");
    let table = json!({ "pinned-model": { "input_cost_per_token": 2e-6, "output_cost_per_token": 1e-5, "cache_read_input_token_cost": 2e-7 } });
    std::fs::write(dir.path().join("prices.json"), table.to_string()).expect("write");
    let empty = tempfile::tempdir().expect("none");
    let model = |name: &str| json!({ "provider": "openai", "model": name, "source": "openai" });
    let turn = |name: &str, model_name: &str, spec: Value| {
        let mut each = scenario(name, spec, "", vec![step(tokens(1_000, 400, 5_000, 0), 0, T0), step(tokens(1_000, 400, 6_000, 0), 0, T0 + MIN)]);
        each["model"] = model(model_name);
        each["api"] = json!("openai-responses");
        each["window"] = Value::Null;
        each
    };
    let saved = dir.path().to_string_lossy().into_owned();
    let none = empty.path().to_string_lossy().into_owned();
    let all = same(&[
        turn("saved", "pinned-model", json!({ "on": true, "pricesDir": saved })),
        turn("saved lacks the model", "claude-sonnet-4-5", json!({ "on": true, "pricesDir": saved })),
        turn("no saved file", "claude-sonnet-4-5", json!({ "on": true, "pricesDir": none })),
        turn("override", "my-own-model", json!({ "on": true, "overrides": { "my-own-model": { "input": 1.5, "output": 6 } } })),
        turn("limit from the message", "claude-sonnet-4-5", json!({ "on": true, "contextLimit": 64_000 })),
    ]);
    assert_eq!(all[0].1["priced"], true);
    assert_eq!(all[1].1["priced"], false);
    assert_eq!(all[2].1["priced"], true);
    assert_eq!(all[3].1["priced"], true);
    assert_eq!(all[4].1["context"]["limit"], 64_000);
    assert!(all[0].1.get("context").is_none());
}

#[test]
fn a_meter_with_nothing_given_is_one_the_javascript_has_no_spec_for() {
    let steps = vec![step(tokens(500, 100, 0, 2_000), 0, T0), step(tokens(500, 100, 2_000, 0), 0, T0 + MIN)];
    let blank = json!({ "name": "blank", "spec": null, "model": null, "api": "", "retention": "", "window": null, "started": 0, "steps": steps });
    let js = node(std::slice::from_ref(&blank)).remove(0);
    let mut meter = Meter::default();
    let caches: Vec<Value> = steps.iter().map(|each| meter.step(&each["tokens"], 0, each["now"].as_u64().unwrap_or_default())).collect();
    assert_eq!(Value::Array(caches), js["caches"]);
    assert_eq!(meter.turn(), js["turn"]);
    assert_eq!(json!([meter.line(T0 + MIN)]), js["lines"]);
}

#[test]
fn a_line_requires_an_enabled_meter_with_a_step() {
    let steps = || vec![step(tokens(10, 4, 0, 0), 0, T0)];
    let all = same(&[
        scenario("meter off", json!({ "on": false }), "short", steps()),
        scenario("meter setting absent", json!({ "chatApi": 1 }), "short", steps()),
        scenario("meter on but no steps", json!({ "on": true }), "short", vec![]),
    ]);
    assert!(all.iter().all(|(_, _, lines)| lines == &[None]));
}

#[test]
fn line_bytes_include_context_cache_usage_and_only_the_prices_known() {
    let usage = || vec![step(tokens(4_000, 1_250, 625, 375), 0, T0)];
    let mut unpriced = scenario("unpriced turn with priced chat history", json!({ "on": true, "chatApi": 1.5 }), "short", usage());
    unpriced["model"]["model"] = json!("no-such-model-xyz");
    let all = same(&[
        scenario("priced chat and turn", json!({ "on": true, "chatApi": 1.5 }), "short", usage()),
        scenario("unpriced chat with priced turn", json!({ "on": true, "chatApi": 1.5, "chatPriced": false }), "short", usage()),
        unpriced,
    ]);
    let line = |index: usize| all[index].2[0].as_deref().expect("meter line");
    assert_eq!(
        line(0).as_bytes(),
        "[meter] context 6.3k/200k (3%) · cache 5m left · turn 1 request · 5.0k in (13% cached) · 1.3k out · $0.03 API · chat $1.53 · 5s".as_bytes()
    );
    assert!(line(1).ends_with(" · $0.03 API · 5s"));
    assert!(line(2).ends_with(" · – API · 5s"));
}

#[test]
fn elapsed_time_and_cache_text_are_rendered_at_the_supplied_clock() {
    let mut timed = scenario("elapsed seconds and minutes", json!({ "on": true }), "short", vec![step(tokens(100, 0, 0, 4_000), 0, T0)]);
    timed["started"] = json!(T0);
    timed["lineAt"] = json!([T0 - 1_000, T0 + 499, T0 + 500, T0 + 59_499, T0 + 59_500, T0 + 60_500, T0 + 69_500, T0 + 5 * MIN - 1, T0 + 5 * MIN]);
    let all = same(&[timed]);
    let lines: Vec<_> = all[0].2.iter().map(|line| line.as_deref().expect("meter line")).collect();
    let times: Vec<_> = lines.iter().map(|line| line.rsplit_once(" · ").expect("time segment").1).collect();
    assert_eq!(times, ["0s", "0s", "1s", "59s", "1m00s", "1m01s", "1m10s", "5m00s", "5m00s"]);
    assert!(lines[7].contains(" · cache <1m left · "));
    assert!(lines[8].contains(" · cache expired · "));
}

#[test]
fn token_units_and_dollars_follow_javascript_rounding() {
    let with_usage = |name, chat_api, usage| {
        let mut each = scenario(name, json!({ "on": true, "chatApi": chat_api }), "short", vec![step(usage, 0, T0)]);
        each["window"] = Value::Null;
        each
    };
    let all = same(&[
        with_usage("k and M thresholds", 0.125, tokens(10_000, 1_125_000, 0, 0)),
        with_usage("k and M precision changes", 0.0, tokens(100_500, 10_250_000, 0, 0)),
        with_usage("sub-cent API and chat", 0.0, tokens(1_000, 2, 0, 0)),
        with_usage("dollar tie with no input", 100.5, tokens(0, 0, 0, 0)),
        with_usage("cent tie with no input", 0.125, tokens(0, 0, 0, 0)),
    ]);
    let line = |index: usize| all[index].2[0].as_deref().expect("meter line");
    assert!(line(0).contains(" · 10k in (0% cached) · 1.13M out · "));
    assert!(line(1).contains(" · 101k in (0% cached) · 10.3M out · "));
    assert!(line(2).ends_with(" · $0.003 API · chat $0.003 · 5s"));
    assert!(line(3).ends_with(" · 0 in · 0 out · $0.000 API · chat $101 · 5s"));
    assert!(line(4).ends_with(" · 0 in · 0 out · $0.000 API · chat $0.13 · 5s"));
}

#[test]
fn astra_charge_survives_1001_requests_with_fresh_read_write_and_output() {
    use bk_next::{
        scrub::Scrubber,
        turn::{Ctx, Live, Turn},
        workspace::testing::Scripted,
    };
    use std::sync::Arc;
    let workspace = Arc::new(Scripted::default());
    let ctx = Ctx {
        session: "test".into(),
        bridge: "bridge".into(),
        workspace: workspace.clone(),
        scrubber: Arc::new(Scrubber::new::<String>(&[])),
        model: "gpt-6.2-astra".into(),
        window: None,
        mcp_servers: vec![],
        plan_rows: json!([]),
        sources_only: false,
    };
    let (tx, _rx) = tokio::sync::oneshot::channel();
    let mut turn = Turn::new("turn", tokio_util::sync::CancellationToken::new(), T0, tx);
    turn.meter = Some(Meter::new(&json!({"on":true}), &json!({"model":ctx.model,"provider":"openai"}), "openai-responses", "", None, T0));
    let mut live = Live { turn: Some(turn), ..Default::default() };
    let mut after = Vec::new();
    for i in 0..1001 {
        let data = json!({"tokens":tokens(if i==1000 {40} else {20},10,8,2)});
        live.hear(&ctx, "session.step.ended", &data, false, &mut after);
    }
    live.emit_usage(&ctx);
    live.emit_usage(&ctx);
    let events = workspace.events("assistant.usage");
    assert_eq!(events.len(), 2);
    assert_eq!(events[0].data["requests"].as_array().unwrap().len(), 1000);
    assert_eq!(events[1].data["requests"].as_array().unwrap().len(), 1);
    assert_eq!(events[1].data["requestOffset"], 1000);
    let total = |key: &str| events.iter().map(|event| event.data[key].as_u64().unwrap()).sum::<u64>();
    assert_eq!((total("inputTokens"), total("cacheReadTokens"), total("cacheWriteTokens"), total("outputTokens")), (20040, 8008, 2002, 10010));
    let cost = live.turn.unwrap().meter.unwrap().turn()["apiCost"].as_f64().unwrap();
    let expected = (20_040. * 8. + 8008. * 0.40 + 2002. * 10. + 10_010. * 40.) / 1_000_000.;
    assert!((cost - expected).abs() < 0.000001, "{cost} vs {expected}");
}
