//! Runs of the stand-in that wait for a request, and the requests they are handed (ported from desktop/test/harness.test.mjs
//! and harness-ahead.test.mjs).

#![cfg(unix)]

mod support;

use std::{
    sync::Arc,
    time::{Duration, Instant},
};

use bk_base::{Value, json};
use bk_claude::{
    command::{RunFiles, cli_args},
    pool::{ClaudePool, Counts, PoolOptions, Where},
};
use support::*;
use tokio_util::sync::CancellationToken;

fn stand_in() -> Pooled {
    Pooled::new(9)
}

fn kinds(log: &Value) -> Vec<String> {
    log["controls"].as_array().unwrap().iter().map(|control| control["subtype"].as_str().unwrap().to_owned()).collect()
}

fn without_replay_mark(frames: &Value) -> Vec<Value> {
    frames
        .as_array()
        .unwrap()
        .iter()
        .map(|frame| {
            let mut frame = frame.clone();
            frame.as_object_mut().unwrap().remove("shouldQuery");
            frame
        })
        .collect()
}

#[tokio::test]
async fn a_waiting_run_is_started_with_no_request_in_it_no_files_only_the_model_and_the_switches() {
    let mut run = stand_in();
    run.set_env("CLAUDE_CODE_EXTRA_BODY", "{}");
    let wh = run.where_();
    run.pool.ensure(&wh, "claude-test");
    assert_eq!(run.starts(), 2, "two wait, so one has finished starting when a second request follows at once");
    let started = run.started.lock().unwrap().clone();
    // It keeps Claude Code's own log, in a folder of the pool's, which is how its startup is known to be over.
    let log_file = started[0].last().unwrap().clone();
    assert_eq!(started[0], cli_args("claude-test", &RunFiles::default(), Some(&log_file)));
    assert_eq!(std::path::Path::new(&log_file).parent().unwrap(), run.pool.logs_dir().unwrap());
    assert_ne!(&log_file, started[1].last().unwrap(), "each run has a log of its own");
    for flag in ["--system-prompt-file", "--mcp-config", "--session-id", "--settings"] {
        assert!(!started[0].contains(&flag.to_owned()), "{flag}");
    }
    for flag in ["-p", "--strict-mcp-config", "--no-session-persistence", "--include-partial-messages"] {
        assert!(started[0].contains(&flag.to_owned()), "{flag}");
    }
    let at = started[0].iter().position(|arg| arg == "--max-turns").unwrap();
    assert_eq!(started[0][at + 1], "1");
    assert!(wh.cwd.exists(), "its folder is made");
    run.pool.ensure(&wh, "claude-test");
    assert_eq!(run.starts(), 2, "asking again starts no more than wait already");
    run.pool.stop();
    until("the runs to be over", || run.running() == 0).await;
}

#[tokio::test]
async fn the_run_that_has_waited_longest_is_taken_and_only_for_the_same_program_and_sign_in() {
    let run = stand_in();
    let wh = run.where_();
    assert!(run.pool.take(&wh).is_none(), "none waits yet");
    run.pool.ensure(&wh, "m");
    let mut other_sign_in = wh.clone();
    other_sign_in.env.insert("ANTHROPIC_API_KEY".to_owned(), "other".to_owned());
    assert!(run.pool.take(&other_sign_in).is_none(), "another sign-in");
    assert!(run.pool.take(&Where { file: "other-claude".to_owned(), ..wh.clone() }).is_none(), "another program");
    let waiting = run.pool.runs();
    let first = run.pool.take(&wh).unwrap();
    assert!(Arc::ptr_eq(&first, &waiting[0]));
    assert_eq!(first.model(), "m");
    assert!(Arc::ptr_eq(&run.pool.take(&wh).unwrap(), &waiting[1]));
    assert!(run.pool.take(&wh).is_none());
    first.proc().kill();
    waiting[1].proc().kill();
    run.pool.stop();
    until("the runs to be over", || run.running() == 0).await;
}

#[tokio::test]
async fn a_run_that_ended_while_it_waited_is_not_handed_a_request() {
    let run = Pooled::with(9, &[], |options| options.size = 1);
    let wh = run.where_();
    run.pool.ensure(&wh, "m");
    let waiting = run.pool.runs();
    waiting[0].proc().kill();
    until("the run to be gone", || waiting[0].proc().exited()).await;
    let pool = run.pool.clone();
    until("the pool to forget it", || pool.waiting() == 0).await;
    assert!(run.pool.take(&wh).is_none());
    run.pool.ensure(&wh, "m");
    assert_eq!(run.starts(), 2, "and another is started when asked");
    run.pool.stop();
}

#[tokio::test]
async fn waiting_runs_are_ended_when_the_program_or_sign_in_changes_when_asked_and_after_a_quiet_while() {
    let run = Pooled::with(9, &[], |options| {
        options.size = 1;
        options.idle = Duration::from_millis(250);
    });
    let wh = run.where_();
    run.pool.ensure(&wh, "m");
    let first = run.pool.runs();
    let mut changed = wh.clone();
    changed.env.insert("X".to_owned(), "1".to_owned());
    run.pool.ensure(&changed, "m");
    until("the first run to be over", || first[0].proc().exited()).await;
    assert_eq!(run.starts(), 2, "one for the new environment");
    let second = run.pool.runs();
    until("the second run to be over", || second[0].proc().exited()).await;
    assert_eq!(run.pool.waiting(), 0, "no request came for a while: nothing is left waiting");
    run.pool.ensure(&wh, "m");
    let third = run.pool.runs();
    run.pool.stop();
    until("the third run to be over", || third[0].proc().exited()).await;
    let none = Pooled::with(9, &[], |options| options.size = 0);
    none.pool.ensure(&none.where_(), "m");
    assert_eq!(none.starts(), 0, "a pool of none starts nothing");
}

#[tokio::test]
async fn a_request_is_handed_to_a_run_that_waits_started_then_when_none_did_and_another_takes_its_place() {
    let run = Pooled::with(9, &[("FAKE_CLAUDE", "text")], |_| {});
    run.turn(body()).await.0.unwrap();
    assert_eq!(run.starts(), 3, "two were started to wait, and one more in place of the one that answered");
    assert!(
        !run.session.ran().await["argv"].as_array().unwrap().contains(&json!("--system-prompt-file")),
        "even the first request is answered by a run that waited, never one started with the request in it"
    );
    let mut request = body();
    request["output_config"] = json!({ "effort": "high" });
    request["thinking"] = json!({ "type": "adaptive", "display": "summarized" });
    request["max_tokens"] = json!(64000);
    let (result, recorder) = run.turn(request).await;
    result.unwrap();
    let log = run.session.ran().await;
    assert!(!log["argv"].as_array().unwrap().contains(&json!("--system-prompt-file")), "this run was waiting: it has no files");
    assert_eq!(kinds(&log), ["initialize", "mcp_set_servers", "apply_flag_settings"]);
    assert_eq!(log["systemPrompt"], "Be brief.\n\nUse the tools.", "the system prompt, told by control message");
    assert_eq!(log["controls"][0]["systemPrompt"], json!(["Be brief.\n\nUse the tools."]));
    let server = &log["mcpConfig"]["mcpServers"]["botkins"];
    assert_eq!(server["type"], "http");
    assert_eq!(server["headers"]["x-secret"], "made-up");
    assert_eq!(log["tools"], json!(["lookup"]), "the tool server it was told of lists the runtime's tools");
    let env = &log["settings"]["env"];
    assert_eq!(env["CLAUDE_CODE_EFFORT_LEVEL"], "high");
    assert_eq!(env["CLAUDE_CODE_MAX_OUTPUT_TOKENS"], "64000");
    let extra: Value = serde_json::from_str(env["CLAUDE_CODE_EXTRA_BODY"].as_str().unwrap()).unwrap();
    assert_eq!(extra["thinking"], json!({ "type": "adaptive", "display": "summarized" }));
    assert_eq!(extra["tools"][0]["name"], "mcp__botkins__lookup");
    assert_eq!(log["frames"], json!(sent_frames(&body()["messages"])));
    let types: Vec<&str> = recorder.events.iter().map(|event| event["type"].as_str().unwrap()).collect();
    assert_eq!(types, ["message_start", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]);
    assert_eq!(run.starts(), 4, "and another was started in its place");
    let pid = log["pid"].as_u64().unwrap();
    until("the run that answered to be over", || !alive(pid)).await;
    assert_eq!(run.pool.waiting(), 2);
    assert_eq!(run.pool.counts(), Counts { ahead: 0, handed: 2, own: 0 });
    run.pool.stop();
}

#[tokio::test]
async fn a_waiting_run_is_told_the_model_only_when_the_request_names_another() {
    let run = Pooled::with(9, &[("FAKE_CLAUDE", "text")], |_| {});
    run.turn(body()).await.0.unwrap();
    run.turn(body()).await.0.unwrap();
    assert!(!kinds(&run.session.ran().await).contains(&"set_model".to_owned()), "it was started for this model");
    let mut other = body();
    other["model"] = json!("claude-other");
    run.turn(other).await.0.unwrap();
    let log = run.session.ran().await;
    assert_eq!(log["controls"].as_array().unwrap().last().unwrap(), &json!({ "subtype": "set_model", "model": "claude-other" }));
}

#[tokio::test]
async fn a_request_without_tools_tells_a_waiting_run_of_no_tool_server() {
    let run = Pooled::with(9, &[("FAKE_CLAUDE", "text")], |_| {});
    let mut plain = body();
    plain.as_object_mut().unwrap().remove("tools");
    run.turn(plain.clone()).await.0.unwrap();
    run.turn(plain).await.0.unwrap();
    assert_eq!(kinds(&run.session.ran().await), ["initialize", "apply_flag_settings"]);
}

#[tokio::test]
async fn a_waiting_run_that_refuses_or_doesnt_answer_is_ended_and_the_request_gets_a_run_of_its_own() {
    for how in ["refuse", "silent"] {
        let mut run = Pooled::with(9, &[("FAKE_CLAUDE", "text")], |_| {});
        run.session.options.handover = Duration::from_millis(400);
        run.turn(body()).await.0.unwrap();
        // The runs that wait now were started with this in their environment.
        run.pool.stop();
        run.set_env("FAKE_CLAUDE_CONTROL", how);
        run.ensure();
        let before = run.starts();
        let (result, recorder) = run.turn(body()).await;
        result.unwrap();
        let log = run.session.ran().await;
        assert!(log["argv"].as_array().unwrap().contains(&json!("--system-prompt-file")), "{how}: answered by a run started for the request");
        assert_eq!(recorder.events.last().unwrap()["type"], "message_stop", "{how}");
        assert!(run.starts() > before);
        run.pool.stop();
        until("every run to be over", || run.running() == 0).await;
    }
}

#[tokio::test]
async fn a_request_waits_for_a_run_that_is_still_starting_and_is_handed_over_once_the_runs_log_says_it_is_done() {
    let mut run = Pooled::with(9, &[("FAKE_CLAUDE", "text"), ("FAKE_CLAUDE_STARTUP", "silent:600")], |options| options.settle = Duration::from_secs(10));
    let began = Instant::now();
    // The request is the one that starts the pool, so it waits for the first run to finish starting: no more than the grace.
    let mut options = run.session.options.clone();
    options.handover = Duration::from_secs(10);
    run.ensure();
    tokio::time::sleep(Duration::from_millis(20)).await;
    let mut recorder = Recorder::default();
    bk_claude::turn::claude_turn(&body(), &options, &mut recorder).await.unwrap();
    let log = run.session.ran().await;
    // With the default grace of 1.5 s the 600 ms startup is waited for.
    assert!(!kinds(&log).is_empty(), "it was handed to the waiting run");
    assert!(log["frameTimes"][0].as_i64().unwrap() - epoch_ms(began.elapsed()) >= 550, "not before the run had finished starting");
    assert!(began.elapsed() < Duration::from_secs(5), "and not held for the longest time allowed");
    run.pool.stop();
    run.set_env("FAKE_CLAUDE_STARTUP", "ok");
    run.ensure();
    let pool = run.pool.clone();
    until("every run to have started", || pool.runs().iter().all(|each| pool.settled(each))).await;
    let again = Instant::now();
    run.turn(body()).await.0.unwrap();
    assert!(again.elapsed() < Duration::from_millis(1500));
    run.pool.stop();
}

/// The wall-clock time (ms) it was `ago` ago.
fn epoch_ms(ago: Duration) -> i64 {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis();
    i64::try_from(now.saturating_sub(ago.as_millis())).unwrap()
}

#[tokio::test]
async fn a_request_doesnt_wait_out_a_whole_startup_with_no_run_ready_soon_it_gets_a_run_of_its_own_and_the_waiting_ones_stay() {
    let run = Pooled::with(9, &[("FAKE_CLAUDE", "text"), ("FAKE_CLAUDE_STARTUP", "silent:8000")], |options| {
        options.settle = Duration::from_secs(60);
        options.grace = Duration::from_millis(300);
    });
    let began = Instant::now();
    let (result, recorder) = run.turn(body()).await;
    result.unwrap();
    assert!(run.session.ran().await["argv"].as_array().unwrap().contains(&json!("--system-prompt-file")), "answered by a run started for the request");
    assert!(began.elapsed() < Duration::from_secs(4), "after a short wait, not a whole startup");
    assert_eq!(run.pool.waiting(), 2, "the runs that are still starting keep waiting for a later request");
    assert_eq!(recorder.events.last().unwrap()["type"], "message_stop");
    assert_eq!(run.pool.counts(), Counts { ahead: 0, handed: 0, own: 1 });
    run.pool.stop();
}

#[tokio::test]
async fn a_run_that_has_finished_starting_is_taken_before_one_that_hasnt_and_a_runs_log_goes_when_the_run_does() {
    let run = Pooled::with(9, &[], |options| {
        options.settle = Duration::from_secs(10);
        options.size = 1;
    });
    let mut slow = run.where_();
    slow.env.insert("FAKE_CLAUDE_STARTUP".to_owned(), "silent:5000".to_owned());
    run.pool.ensure(&slow, "m");
    // A second, started with a startup that is over at once, counts as the same program and sign-in: the key is the same
    // when the environment is, so it is started by a pool of two over the same environment.
    let pool = ClaudePool::new({
        let mut options = PoolOptions::new(log());
        options.size = 2;
        options.settle = Duration::from_secs(10);
        options.launcher = Some(launcher_recording(&copy_fake(run.session.dir.path()), run.started.clone()));
        options
    });
    let mut quick = slow.clone();
    quick.env.insert("FAKE_CLAUDE_STARTUP".to_owned(), "ok".to_owned());
    pool.ensure(&quick, "m");
    let waiting = pool.runs();
    let pool_for_wait = pool.clone();
    until("a run to say it has started", || pool_for_wait.runs().iter().all(|each| pool_for_wait.settled(each))).await;
    let logs: Vec<std::path::PathBuf> =
        pool.logs_dir().into_iter().flat_map(|dir| std::fs::read_dir(dir).unwrap().map(|entry| entry.unwrap().path()).collect::<Vec<_>>()).collect();
    assert_eq!(logs.len(), 2);
    let taken = pool.take(&quick).unwrap();
    assert!(Arc::ptr_eq(&taken, &waiting[0]) || Arc::ptr_eq(&taken, &waiting[1]));
    let taken_log: Vec<_> = logs.iter().filter(|path| path.exists()).collect();
    assert_eq!(taken_log.len(), 2);
    taken.proc().kill();
    until("one log to go with its run", || logs.iter().filter(|path| path.exists()).count() == 1).await;
    let folder = pool.logs_dir().unwrap();
    pool.stop();
    until("the logs folder to go", || !folder.exists()).await;
    run.pool.stop();
}

#[tokio::test]
async fn a_run_that_only_just_started_is_given_its_startup_time_before_a_request_is_handed_to_it() {
    let run = Pooled::with(9, &[("FAKE_CLAUDE", "text")], |options| options.settle = Duration::from_millis(700));
    run.pool.ensure(&run.where_(), "claude-test");
    let born = run.pool.runs()[0].born();
    let mut options = run.session.options.clone();
    options.handover = Duration::from_secs(10);
    // The grace is shorter than the startup: a request that comes now is answered by a run of its own, so wait the grace out.
    tokio::time::sleep(Duration::from_millis(720)).await;
    let mut recorder = Recorder::default();
    bk_claude::turn::claude_turn(&body(), &options, &mut recorder).await.unwrap();
    let log = run.session.ran().await;
    assert!(!kinds(&log).is_empty(), "it was handed to the waiting run");
    assert!(log["frameTimes"][0].as_i64().unwrap() - epoch_ms(born.elapsed()) >= 690, "and not before the run had waited its time");
    run.pool.stop();
}

#[tokio::test]
async fn a_request_cancelled_while_it_is_handed_over_ends_the_waiting_run() {
    let mut run = Pooled::with(9, &[("FAKE_CLAUDE", "text")], |_| {});
    run.session.options.handover = Duration::from_secs(5);
    run.turn(body()).await.0.unwrap();
    run.pool.stop();
    run.set_env("FAKE_CLAUDE_CONTROL", "silent");
    run.ensure();
    let waiting = run.pool.runs();
    let gone = CancellationToken::new();
    let cancel = gone.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(100)).await;
        cancel.cancel();
    });
    let (result, _) = run.turn_with(body(), |options| options.signal = gone).await;
    assert_eq!(result.unwrap_err().status, 499);
    until("the waiting run to be over", || waiting[0].proc().exited() || waiting[1].proc().exited()).await;
    run.pool.stop();
}

// ---- A run is told the request that follows ahead of time ----

#[tokio::test]
async fn while_a_turn_calls_tools_each_request_finds_a_run_that_was_told_it_ahead_of_time_and_sends_only_the_turns_since() {
    let run = Pooled::new(3);
    run.turn(with_messages(talk(0))).await.0.unwrap();
    assert_eq!(run.told().len(), 0, "nothing is known yet of how this harness goes on from a request");
    assert_eq!(run.starts(), 3, "two waited, and one took the place of the one that answered");

    // The second request goes on from the first. It is handed over as it comes, and while it is answered a waiting run is told
    // the request that will follow it.
    let (result, recorder) = run.turn(with_messages(talk(1))).await;
    result.unwrap();
    assert_eq!(replied(&recorder.events).as_deref(), Some("tool_use"));
    assert_eq!(kinds(&run.session.ran().await), ["initialize", "mcp_set_servers", "apply_flag_settings"]);
    let ahead = run.ready().await;
    assert_eq!(ahead.told_count(), Some(3));
    assert_eq!(run.pool.waiting(), 2, "it is one of the two that wait, not one more");
    assert_eq!(run.starts(), 4);
    let open = run.session.bridge.open_endpoints();
    assert_eq!(open, 1, "it has a tool server address of its own");

    // The third request is that one with the reply and the tool's result added.
    let began = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64;
    let (result, recorder) = run.turn(with_messages(talk(2))).await;
    result.unwrap();
    let log = run.session.ran().await;
    assert!(!log["argv"].as_array().unwrap().contains(&json!("--system-prompt-file")));
    assert_eq!(kinds(&log), ["initialize", "mcp_set_servers", "apply_flag_settings"]);
    assert!(
        log["controlTimes"].as_array().unwrap().iter().all(|time| time.as_i64().unwrap() < began),
        "it was told the system prompt, the tools and the rest before the request came"
    );
    assert_eq!(log["systemPrompt"], "Be brief.\n\nUse the tools.");
    assert_eq!(log["tools"], json!(["lookup"]), "its tool server lists the runtime's tools");
    assert!(log["toolCall"]["content"][0]["text"].as_str().unwrap().contains("Denied"), "and refuses to run one");
    let sent = sent_frames(&talk(2));
    let mut first = sent[0].clone();
    first["shouldQuery"] = json!(false);
    let mut third = sent[2].clone();
    third["shouldQuery"] = json!(false);
    assert_eq!(
        log["frames"],
        json!([first, sent[1], third, sent[3], sent[4]]),
        "what it was sent in all is what a run handed the whole request is sent, in the same order"
    );
    let times: Vec<i64> = log["frameTimes"].as_array().unwrap().iter().map(|time| time.as_i64().unwrap()).collect();
    assert!(times[..3].iter().all(|time| *time < began), "the turns of the request before were replayed before this one came");
    assert!(times[3..].iter().all(|time| *time >= began), "only the reply and the tool's result were left to send");
    assert_eq!(log["ackTimes"].as_array().unwrap().len(), 2, "each replayed turn of the person's was acknowledged, as ever");
    assert_eq!(replied(&recorder.events).as_deref(), Some("tool_use"));
    assert_eq!(run.starts(), 5, "each request still starts one run and no more");

    // The fourth is answered in words by the run that was told while the third was answered. No request follows a reply that
    // calls no tool, so the run told ahead for one is let go, and the two that wait can be taken by any request.
    let last = run.ready().await;
    assert_eq!(last.told_count(), Some(5));
    let (result, recorder) = run.turn(with_messages(talk(3))).await;
    result.unwrap();
    assert_eq!(replied(&recorder.events).as_deref(), Some("text"));
    assert_eq!(run.told().len(), 0);
    assert_eq!(run.pool.waiting(), 2);
    until("two runs to be left", || run.running() == 2).await;
    until("no tool server address to be left open", || run.session.bridge.open_endpoints() == 0).await;
    assert_eq!(run.pool.counts(), Counts { ahead: 2, handed: 2, own: 0 }, "the pool keeps count of how each request was answered");
    run.pool.stop();
    until("every run to be over", || run.running() == 0).await;
}

#[tokio::test]
async fn a_run_that_was_told_one_conversation_ahead_is_never_handed_another_request() {
    let run = stand_in();
    run.turn(with_messages(talk(0))).await.0.unwrap();
    run.turn(with_messages(talk(1))).await.0.unwrap();
    let ahead = run.ready().await;
    let mut long_system = with_messages(talk(2));
    long_system["system"] = json!([{ "type": "text", "text": "Be long." }]);
    let mut other_tool = with_messages(talk(2));
    other_tool["tools"][0]["description"] = json!("Looks something else up.");
    let mut other_model = with_messages(talk(2));
    other_model["model"] = json!("claude-other");
    let mut other_room = with_messages(talk(2));
    other_room["max_tokens"] = json!(100);
    let mut rewritten = talk(2).as_array().unwrap().clone();
    rewritten[2] = result("not what it was told");
    // Each of these differs from what the run was told: in the conversation, in an earlier turn of it, or in what else the
    // request says. Each is answered by a run that was told nothing before.
    let others = [
        with_messages(talk_from("another chat", 0)),
        with_messages(talk_from("another chat", 2)),
        with_messages(json!(rewritten)),
        long_system,
        other_tool,
        other_model,
        other_room,
        // The same request again is not the one that follows it.
        with_messages(talk(1)),
    ];
    for (index, request) in others.iter().enumerate() {
        let began = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64;
        run.turn(request.clone()).await.0.unwrap();
        let log = run.session.ran().await;
        assert!(
            log["controlTimes"].as_array().unwrap().iter().all(|time| time.as_i64().unwrap() >= began),
            "request {index}: the run was told its request when it came"
        );
        let names = bk_claude::tools::ToolNames::new(&request["tools"]).unwrap();
        let expected = bk_claude::frames::frames(&request["messages"], &names, None, false).unwrap();
        assert_eq!(without_replay_mark(&log["frames"]), expected, "request {index}: it was sent that request's turns and no others");
        let system: Vec<&str> = request["system"].as_array().unwrap().iter().map(|block| block["text"].as_str().unwrap()).collect();
        assert_eq!(log["systemPrompt"], system.join("\n\n"), "request {index}");
        assert!(run.pool.runs().iter().any(|each| Arc::ptr_eq(each, &ahead)), "request {index}: the run told ahead still waits for its own");
    }
    // Its own conversation's next request takes it.
    run.turn(with_messages(talk(2))).await.0.unwrap();
    assert!(!run.pool.runs().iter().any(|each| Arc::ptr_eq(each, &ahead)), "it was taken");
    assert!(ahead.proc().exited() || run.session.ran().await["pid"].is_u64());
    run.pool.stop();
}

#[tokio::test]
async fn a_harness_that_rewrites_its_conversation_from_request_to_request_has_no_run_told_ahead() {
    let run = stand_in();
    for rounds in 0..4 {
        // The first turn says something else each time, as when a harness puts the time in it.
        run.turn(with_messages(talk_from(&format!("hi at {rounds}"), rounds))).await.0.unwrap();
        assert_eq!(run.told().len(), 0);
        assert_eq!(run.starts(), 3 + rounds, "one run for each request, as before");
    }
    run.pool.stop();
}

#[tokio::test]
async fn a_request_that_brings_no_tool_result_has_the_next_one_told_when_its_reply_calls_a_tool_and_not_when_it_doesnt() {
    let mut more = talk(0).as_array().unwrap().clone();
    more.push(json!({ "role": "assistant", "content": "Done." }));
    more.push(json!({ "role": "user", "content": "and now?" }));
    let calls = stand_in();
    calls.turn(with_messages(talk(0))).await.0.unwrap();
    let (result, recorder) = calls.turn(with_messages(json!(more))).await;
    result.unwrap();
    assert_eq!(replied(&recorder.events).as_deref(), Some("tool_use"));
    assert_eq!(calls.ready().await.told_count(), Some(3), "told once the reply began to call a tool");
    calls.pool.stop();

    let words = Pooled::new(0);
    words.turn(with_messages(talk(0))).await.0.unwrap();
    let (result, recorder) = words.turn(with_messages(json!(more))).await;
    result.unwrap();
    assert_eq!(replied(&recorder.events).as_deref(), Some("text"));
    assert_eq!(words.told().len(), 0);
    assert_eq!(words.starts(), 4, "no run was started that nothing will take");
    words.pool.stop();
}

#[tokio::test]
async fn with_a_run_told_ahead_for_one_conversation_another_has_none_until_the_first_has_left_its_own_alone_a_while() {
    let run = Pooled::with(9, &[], |options| options.stale = Duration::from_millis(1500));
    run.turn(with_messages(talk(0))).await.0.unwrap();
    run.turn(with_messages(talk(1))).await.0.unwrap();
    let first = run.ready().await;
    run.turn(with_messages(talk_from("another chat", 0))).await.0.unwrap();
    run.turn(with_messages(talk_from("another chat", 1))).await.0.unwrap();
    let told = run.told();
    assert!(told.len() == 1 && Arc::ptr_eq(&told[0], &first), "the one run that may be told ahead is the first conversation's still");
    assert_eq!(run.pool.waiting(), 2);
    assert_eq!(run.pool.runs().iter().filter(|each| !each.was_told()).count(), 1, "and one waits for whichever request comes");
    // Nothing took it for as long as it is left alone: the other conversation's next request is told instead.
    tokio::time::sleep(Duration::from_millis(1600)).await;
    run.turn(with_messages(talk_from("another chat", 2))).await.0.unwrap();
    let second = run.ready().await;
    assert!(!Arc::ptr_eq(&second, &first));
    assert_eq!(second.told_count(), Some(5));
    until("the first run to be over", || first.proc().exited()).await;
    until("only the second's tool server address to be open", || run.session.bridge.open_endpoints() == 1).await;
    run.turn(with_messages(talk_from("another chat", 3))).await.0.unwrap();
    assert!(!run.pool.runs().iter().any(|each| Arc::ptr_eq(each, &second)), "the second was taken");
    run.pool.stop();
}

#[tokio::test]
async fn a_pool_of_one_keeps_its_run_for_whichever_request_comes() {
    let run = Pooled::with(9, &[], |options| options.size = 1);
    for rounds in 0..3 {
        run.turn(with_messages(talk(rounds))).await.0.unwrap();
    }
    assert_eq!(run.told().len(), 0);
    assert!(!kinds(&run.session.ran().await).is_empty(), "each request was handed to the run that waited");
    run.pool.stop();
}

#[tokio::test]
async fn a_run_that_cant_be_told_ahead_costs_the_request_nothing_and_none_is_told_for_a_while() {
    let run = Pooled::with(9, &[("FAKE_CLAUDE_CONTROL", "refuse")], |_| {});
    run.turn(with_messages(talk(0))).await.0.unwrap();
    run.turn(with_messages(talk(1))).await.0.unwrap();
    assert!(
        run.session.ran().await["argv"].as_array().unwrap().contains(&json!("--system-prompt-file")),
        "a run that refuses a hand-over leaves the request a run of its own, as before"
    );
    let pool = run.pool.clone();
    until("the pool to rest", || pool.resting()).await;
    assert!(run.lines.lock().unwrap().join("\n").contains("couldn't be told a request ahead"));
    assert_eq!(run.told().len(), 0, "the run that refused was ended");
    until("its tool server address to be closed", || run.session.bridge.open_endpoints() == 0).await;
    let before = run.starts();
    let (result, recorder) = run.turn(with_messages(talk(2))).await;
    result.unwrap();
    assert_eq!(recorder.events.last().unwrap()["type"], "message_stop");
    assert_eq!(run.told().len(), 0);
    assert_eq!(run.starts(), before + 2, "the request's own run and the one that took the place of the run it tried: none to be told ahead");
    run.pool.stop();
}

#[tokio::test]
async fn a_run_still_being_told_when_its_request_comes_is_waited_for_no_longer_than_a_hand_over_then_the_request_gets_a_run_of_its_own() {
    let mut run = stand_in();
    run.session.options.handover = Duration::from_millis(300);
    run.turn(with_messages(talk(0))).await.0.unwrap();
    // The runs that wait from now on take a control message and never answer it.
    run.pool.stop();
    run.set_env("FAKE_CLAUDE_CONTROL", "silent");
    run.turn(with_messages(talk(1))).await.0.unwrap();
    let pool = run.pool.clone();
    until("a run to be told", || pool.runs().iter().any(|each| each.was_told())).await;
    let ahead = run.told().remove(0);
    let began = Instant::now();
    let (result, recorder) = run.turn(with_messages(talk(2))).await;
    result.unwrap();
    assert!(began.elapsed() >= Duration::from_millis(290), "it was waited for");
    assert!(began.elapsed() < Duration::from_secs(3), "and not for long");
    let log = run.session.ran().await;
    assert!(log["argv"].as_array().unwrap().contains(&json!("--system-prompt-file")), "answered by a run started for the request");
    assert_eq!(without_replay_mark(&log["frames"]), sent_frames(&talk(2)), "which was sent the whole conversation");
    assert_eq!(recorder.events.last().unwrap()["type"], "message_stop");
    until("the run told ahead to be over", || ahead.proc().exited()).await;
    assert!(run.pool.resting(), "no other run is told ahead for a while");
    until("no tool server address to be left open", || run.session.bridge.open_endpoints() == 0).await;
    run.pool.stop();
}

#[tokio::test]
async fn a_request_cancelled_while_its_run_is_still_being_told_ends_that_run_and_closes_its_tool_server_address() {
    let mut run = stand_in();
    run.session.options.handover = Duration::from_secs(5);
    run.turn(with_messages(talk(0))).await.0.unwrap();
    run.pool.stop();
    run.set_env("FAKE_CLAUDE_CONTROL", "silent");
    // This request is handed to a run that doesn't answer, and is given up for a run of its own.
    run.turn_with(with_messages(talk(1)), |options| options.handover = Duration::from_millis(200)).await.0.unwrap();
    let pool = run.pool.clone();
    until("a run to be told", || pool.runs().iter().any(|each| each.was_told())).await;
    let ahead = run.told().remove(0);
    let gone = CancellationToken::new();
    let cancel = gone.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(100)).await;
        cancel.cancel();
    });
    let (result, _) = run.turn_with(with_messages(talk(2)), |options| options.signal = gone).await;
    assert_eq!(result.unwrap_err().status, 499);
    until("the run to be over", || ahead.proc().exited()).await;
    until("no tool server address to be left open", || run.session.bridge.open_endpoints() == 0).await;
    assert!(!run.pool.resting(), "a cancelled request is not a run that couldn't be told");
    run.pool.stop();
}

#[tokio::test]
async fn a_request_cancelled_in_the_middle_of_a_reply_from_a_run_told_ahead_ends_the_run() {
    let run = stand_in();
    run.turn(with_messages(talk(0))).await.0.unwrap();
    run.turn(with_messages(talk(1))).await.0.unwrap();
    let ahead = run.ready().await;
    let gone = CancellationToken::new();
    // The request is given up at the reply's first event.
    struct Stops(CancellationToken);
    impl bk_claude::turn::TurnSink for Stops {
        fn emit(&mut self, _event: Value) {
            self.0.cancel();
        }
    }
    let mut options = run.session.options.clone();
    options.signal = gone.clone();
    let result = bk_claude::turn::claude_turn(&with_messages(talk(2)), &options, &mut Stops(gone)).await;
    assert_eq!(result.unwrap_err().status, 499);
    until("the run to be over", || ahead.proc().exited()).await;
    run.pool.stop();
}

#[tokio::test]
async fn the_runs_told_ahead_end_with_the_pool_and_their_tool_server_addresses_with_them() {
    let run = stand_in();
    run.turn(with_messages(talk(0))).await.0.unwrap();
    run.turn(with_messages(talk(1))).await.0.unwrap();
    let ahead = run.ready().await;
    assert_eq!(run.session.bridge.open_endpoints(), 1);
    run.pool.stop();
    until("the run to be over", || ahead.proc().exited()).await;
    assert_eq!(run.session.bridge.open_endpoints(), 0);
    assert_eq!(run.pool.waiting(), 0);
    // And when the program or the sign-in changes, as every waiting run is.
    run.turn(with_messages(talk(1))).await.0.unwrap();
    run.turn(with_messages(talk(2))).await.0.unwrap();
    let next = run.ready().await;
    let mut changed = run.where_();
    changed.env.insert("ANTHROPIC_API_KEY".to_owned(), "other".to_owned());
    run.pool.ensure(&changed, "claude-test");
    until("the run to be over", || next.proc().exited()).await;
    assert_eq!(run.told().len(), 0);
    until("no tool server address to be left open", || run.session.bridge.open_endpoints() == 0).await;
    run.pool.stop();
}

#[tokio::test]
async fn a_pool_that_is_stopped_while_a_run_is_being_told_ahead_starts_nothing_in_its_place() {
    let mut run = stand_in();
    run.session.options.handover = Duration::from_millis(200);
    run.turn(with_messages(talk(0))).await.0.unwrap();
    run.pool.stop();
    run.set_env("FAKE_CLAUDE_CONTROL", "silent");
    run.turn(with_messages(talk(1))).await.0.unwrap();
    let pool = run.pool.clone();
    until("a run to be told", || pool.runs().iter().any(|each| each.was_told())).await;
    let ahead = run.told().remove(0);
    let before = run.starts();
    run.pool.stop();
    until("the run to be over", || ahead.proc().exited()).await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(run.starts(), before, "no run was started after the pool stopped");
    assert_eq!(run.pool.waiting(), 0);
    assert_eq!(run.session.bridge.open_endpoints(), 0);
    assert!(!run.pool.resting(), "and a run that was ended is not one that couldn't be told");
    until("every run this pool started to be over", || run.running() == 0).await;
}

#[tokio::test]
async fn stopping_the_pool_never_fails_and_the_logs_folder_goes_even_when_a_run_is_still_writing_in_it() {
    use std::os::unix::fs::PermissionsExt;
    if std::env::var("USER").is_ok_and(|user| user == "root") {
        return;
    }
    let run = stand_in();
    run.ensure();
    let folder = run.pool.logs_dir().unwrap();
    // As when a run that was just started makes its log while the folder is removed: something in it can't be removed yet.
    let held = folder.join("held");
    std::fs::create_dir(&held).unwrap();
    std::fs::write(held.join("1.log"), "x").unwrap();
    std::fs::set_permissions(&held, std::fs::Permissions::from_mode(0o500)).unwrap();
    run.pool.stop();
    assert_eq!(run.pool.waiting(), 0);
    assert!(run.pool.logs_dir().is_none());
    until("every run to be over", || run.running() == 0).await;
    assert!(folder.exists());
    std::fs::set_permissions(&held, std::fs::Permissions::from_mode(0o700)).unwrap();
    until("the folder to go", || !folder.exists()).await;
}

#[tokio::test]
async fn a_run_told_ahead_that_ends_by_itself_is_not_handed_the_request_and_its_tool_server_address_is_closed() {
    let run = stand_in();
    run.turn(with_messages(talk(0))).await.0.unwrap();
    run.turn(with_messages(talk(1))).await.0.unwrap();
    let ahead = run.ready().await;
    ahead.proc().kill();
    let pool = run.pool.clone();
    let probe = ahead.clone();
    until("the run to be forgotten", || probe.proc().exited() && !pool.runs().iter().any(|each| Arc::ptr_eq(each, &probe))).await;
    until("no tool server address to be left open", || run.session.bridge.open_endpoints() == 0).await;
    let (result, recorder) = run.turn(with_messages(talk(2))).await;
    result.unwrap();
    assert_eq!(run.session.ran().await["frames"].as_array().unwrap().len(), 5, "the request was handed over whole");
    assert_eq!(recorder.events.last().unwrap()["type"], "message_stop");
    run.pool.stop();
}

#[tokio::test]
async fn a_run_told_ahead_is_handed_its_request_only_once_its_startup_is_over() {
    // Each run's log says 400 ms after it starts that its startup is over.
    let run = Pooled::with(9, &[("FAKE_CLAUDE_STARTUP", "silent:400")], |options| options.settle = Duration::from_secs(10));
    run.turn(with_messages(talk(0))).await.0.unwrap();
    run.turn(with_messages(talk(1))).await.0.unwrap();
    let ahead = run.ready().await;
    run.turn(with_messages(talk(2))).await.0.unwrap();
    let log = run.session.ran().await;
    let told = log["frameTimes"][3].as_i64().unwrap() - epoch_ms(ahead.born().elapsed());
    assert!(told >= 350, "not before its log said so: {told}");
    run.pool.stop();
}

#[tokio::test]
async fn a_run_told_ahead_that_hasnt_finished_starting_is_passed_over_told_the_turns_since_and_taken_once_it_has() {
    let run = Pooled::with(9, &[("FAKE_CLAUDE_STARTUP", "silent:20000")], |options| {
        options.settle = Duration::from_millis(2500);
        options.grace = Duration::from_millis(100);
    });
    for rounds in 0..2 {
        run.turn(with_messages(talk(rounds))).await.0.unwrap();
    }
    let pool = run.pool.clone();
    until("a run to be told", || pool.runs().iter().any(|each| each.was_told())).await;
    let ahead = run.told().remove(0);
    assert_eq!(ahead.told_count(), Some(3));
    run.turn(with_messages(talk(2))).await.0.unwrap();
    assert!(
        run.session.ran().await["argv"].as_array().unwrap().contains(&json!("--system-prompt-file")),
        "the request got a run of its own after a short wait, as before"
    );
    // The run is not ended for having been passed over: it is told how the conversation stands now.
    let told = run.told();
    assert!(told.len() == 1 && Arc::ptr_eq(&told[0], &ahead));
    assert_eq!(ahead.told_count(), Some(5));
    assert!(ahead.told(Duration::from_secs(10)).await.unwrap().taken_in);
    assert!(!ahead.proc().exited());
    assert_eq!(run.pool.waiting(), 2);
    assert_eq!(run.session.bridge.open_endpoints(), 1, "with the tool server address it was given at first");
    // Its startup is over by the next request (its longest time has passed), which it answers with only the newest turns to be sent.
    until("its startup to be over", || ahead.born().elapsed() >= Duration::from_millis(2600)).await;
    let began = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64;
    run.turn(with_messages(talk(3))).await.0.unwrap();
    let log = run.session.ran().await;
    assert_eq!(without_replay_mark(&log["frames"]), sent_frames(&talk(3)), "every turn, once, in order");
    let marks: Vec<Value> = log["frames"].as_array().unwrap().iter().map(|frame| frame.get("shouldQuery").cloned().unwrap_or(Value::Null)).collect();
    assert_eq!(marks, [json!(false), Value::Null, json!(false), Value::Null, json!(false), Value::Null, Value::Null]);
    assert_eq!(log["controls"].as_array().unwrap().len(), 3, "and it was told the system prompt and the tools once");
    let times: Vec<i64> = log["frameTimes"].as_array().unwrap().iter().map(|time| time.as_i64().unwrap()).collect();
    assert!(times[..5].iter().all(|time| *time < began));
    assert!(times[5..].iter().all(|time| *time >= began));
    run.pool.stop();
}

#[tokio::test]
async fn a_request_that_waits_for_a_run_to_finish_starting_goes_on_the_moment_the_runs_log_says_so() {
    let mut run = Pooled::with(9, &[("FAKE_CLAUDE_STARTUP", "silent:300")], |options| options.settle = Duration::from_secs(10));
    run.ensure();
    let first = run.pool.runs().remove(0);
    assert!(!first.is_settled());
    assert!(run.pool.watching(), "the logs of runs that are starting are looked at");
    let began = Instant::now();
    let pool = run.pool.clone();
    until("the run's log to say it has started", || pool.settled(&first)).await;
    assert!(began.elapsed() >= Duration::from_millis(250) && began.elapsed() < Duration::from_secs(3), "{:?}", began.elapsed());
    let pool = run.pool.clone();
    until("nothing to be looked at once every run has started", || !pool.watching()).await;
    // A run that ends before it has started ends the wait of whoever waits for it, too.
    run.pool.stop();
    run.set_env("FAKE_CLAUDE_STARTUP", "silent:20000");
    let pool = ClaudePool::new({
        let mut options = PoolOptions::new(log());
        options.settle = Duration::from_secs(10);
        options.grace = Duration::from_secs(5);
        options.launcher = run.session.options.launcher.clone();
        options
    });
    let wh = run.where_();
    pool.ensure(&wh, "claude-test");
    let waiting = pool.runs();
    let taking = {
        let pool = pool.clone();
        let wh = wh.clone();
        let shape = bk_claude::outline::Outline { lines: vec![], kinds: vec![], marks: vec![] };
        tokio::spawn(async move { pool.take_ready(&wh, &CancellationToken::new(), &shape).await })
    };
    let again = Instant::now();
    for each in &waiting {
        each.proc().kill();
    }
    assert!(taking.await.unwrap().unwrap().is_none());
    assert!(again.elapsed() < Duration::from_secs(2), "it didn't wait out the whole grace");
    pool.stop();
}

#[tokio::test]
async fn conversations_that_go_on_at_the_same_time_some_of_their_requests_cancelled_are_each_answered_from_their_own_turns_alone() {
    for size in [2usize, 3] {
        let run = Pooled::with(99, &[("FAKE_CLAUDE_HEARD", "1"), ("FAKE_CLAUDE_ACK_MS", "2")], |options| {
            options.size = size;
            options.stale = Duration::from_millis(40);
        });
        // Three chats: two with the same bot (the same system prompt and tools), one with another.
        let chats = [("alpha", "Be brief."), ("beta", "Be brief."), ("gamma", "Be long.")];
        let mut tasks = Vec::new();
        for (chat, (name, system)) in chats.iter().enumerate() {
            let options = run.session.options.clone();
            let (name, system) = (name.to_string(), system.to_string());
            tasks.push(tokio::spawn(async move {
                let mut answered = Vec::new();
                for rounds in 0..4 {
                    let mut request = with_messages(talk_from(&format!("hi from {name}"), rounds));
                    request["system"] = json!([{ "type": "text", "text": system }]);
                    let gone = CancellationToken::new();
                    let mut options = options.clone();
                    options.signal = gone.clone();
                    // Some requests are given up at once.
                    if (rounds + chat) % 4 == 3 {
                        gone.cancel();
                    }
                    let mut recorder = Recorder::default();
                    let result = bk_claude::turn::claude_turn(&request, &options, &mut recorder).await;
                    if gone.is_cancelled() {
                        // Given up at once: it ended, or was answered before the hang-up was seen. Either way nothing else is touched.
                        continue;
                    }
                    result.unwrap();
                    let heard = recorder.events[0]["message"]["id"].as_str().unwrap().to_owned();
                    let names = bk_claude::tools::ToolNames::new(&request["tools"]).unwrap();
                    let turns = bk_claude::frames::frames(&request["messages"], &names, None, false).unwrap();
                    let digest = bk_claude::wire::sha256_hex(&[bk_claude::wire::stringify(&json!([system, turns])).as_bytes()]);
                    answered.push((heard, format!("msg_{}", &digest[..24])));
                }
                answered
            }));
        }
        for task in tasks {
            for (heard, expected) in task.await.unwrap() {
                assert_eq!(heard, expected, "pool of {size}: a reply was written by a run that was told other turns than its request's");
            }
        }
        run.pool.stop();
        until("every run to be over", || run.running() == 0).await;
    }
}

// ---- Many threads at once ------------------------------------------------------------------------------------------------------
//
// These run on several threads, so that requests really do look at the pool at the same instant. Each test is repeated many times,
// each time with a new pool, because a race shows only in some of the runs.

use bk_claude::{outline::Outline, pool::Run};
use tokio::sync::Barrier;

const ROUNDS: usize = 30;

fn nothing_told() -> Outline {
    Outline { lines: vec![], kinds: vec![], marks: vec![] }
}

/// A conversation of one turn, to be told a run ahead.
fn one_turn(mark: &str) -> Outline {
    let frame = json!({ "type": "user", "message": { "role": "user", "content": [{ "type": "text", "text": "Hello" }] }, "parent_tool_use_id": null });
    Outline { lines: vec![frame.to_string()], kinds: vec!["user".to_owned()], marks: vec![mark.to_owned()] }
}

fn told(pool: &Pooled, shape: Outline) -> Arc<bk_claude::pool::TellRequest> {
    Arc::new(bk_claude::pool::TellRequest {
        system: "You are a test.".to_owned(),
        tools: vec![],
        extra: json!({}),
        effort: None,
        max_tokens: 1000,
        model: "claude-test".to_owned(),
        fast_mode: false,
        bridge: pool.session.options.bridge.clone(),
        shape,
    })
}

fn distinct(owners: &[Arc<Run>]) -> bool {
    owners.iter().enumerate().all(|(index, each)| owners[index + 1..].iter().all(|other| !Arc::ptr_eq(each, other)))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn many_requests_for_one_waiting_run_leave_it_to_exactly_one_and_the_rest_are_their_own() {
    const TAKERS: usize = 16;
    for round in 0..ROUNDS {
        let run = Pooled::with(9, &[], |options| {
            options.size = 1;
            options.grace = Duration::from_millis(30);
        });
        run.ensure();
        assert_eq!(run.pool.waiting(), 1, "round {round}");
        let (pool, wh) = (run.pool.clone(), run.where_());
        let barrier = Arc::new(Barrier::new(TAKERS));
        let mut takers = Vec::new();
        for number in 0..TAKERS {
            let (pool, wh, barrier) = (pool.clone(), wh.clone(), barrier.clone());
            takers.push(tokio::spawn(async move {
                // Every other request was cancelled by the person: that is its own answer, whoever else takes the run.
                let signal = CancellationToken::new();
                if number % 2 == 1 {
                    signal.cancel();
                }
                barrier.wait().await;
                pool.take_ready(&wh, &signal, &nothing_told()).await
            }));
        }
        let mut owners = Vec::new();
        for (number, taker) in takers.into_iter().enumerate() {
            match taker.await.unwrap() {
                Ok(Some(run)) => {
                    assert_eq!(number % 2, 0, "round {round}: a cancelled request was given the run");
                    owners.push(run);
                }
                Ok(None) => assert_eq!(number % 2, 0, "round {round}: a cancelled request was answered as if it had not been"),
                Err(error) => assert_eq!((number % 2, error.status), (1, 499), "round {round}"),
            }
        }
        assert_eq!(owners.len(), 1, "round {round}: exactly one request owns the run");
        assert!(distinct(&owners));
        assert_eq!((run.pool.waiting(), run.started.lock().unwrap().len()), (0, 1), "round {round}: nothing was started in its place");
        assert!(!owners[0].proc().exited(), "the owner's run is untouched by the others");
        run.pool.stop();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn requests_that_take_and_requests_that_take_ready_never_get_the_same_run() {
    const TAKERS: usize = 12;
    for round in 0..ROUNDS / 2 {
        let run = Pooled::with(9, &[], |options| {
            options.size = 3;
            options.grace = Duration::from_millis(20);
        });
        run.ensure();
        let (pool, wh) = (run.pool.clone(), run.where_());
        let barrier = Arc::new(Barrier::new(TAKERS));
        let mut takers = Vec::new();
        for number in 0..TAKERS {
            let (pool, wh, barrier) = (pool.clone(), wh.clone(), barrier.clone());
            takers.push(tokio::spawn(async move {
                barrier.wait().await;
                if number % 2 == 0 { pool.take(&wh) } else { pool.take_ready(&wh, &CancellationToken::new(), &nothing_told()).await.unwrap() }
            }));
        }
        let mut owners = Vec::new();
        for taker in takers {
            owners.extend(taker.await.unwrap());
        }
        assert_eq!(owners.len(), 3, "round {round}: each of the three runs has an owner");
        assert!(distinct(&owners), "round {round}: two requests were given the same run");
        assert_eq!(run.pool.waiting(), 0);
        run.pool.stop();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn refills_that_start_at_the_same_time_never_fill_more_places_than_there_are() {
    for size in [1usize, 2, 3] {
        for round in 0..ROUNDS / 3 {
            const CALLERS: usize = 16;
            let run = Pooled::with(9, &[], |options| options.size = size);
            let (pool, wh) = (run.pool.clone(), run.where_());
            let barrier = Arc::new(Barrier::new(CALLERS));
            let mut callers = Vec::new();
            for _ in 0..CALLERS {
                let (pool, wh, barrier) = (pool.clone(), wh.clone(), barrier.clone());
                callers.push(tokio::spawn(async move {
                    barrier.wait().await;
                    pool.ensure(&wh, "claude-test");
                    pool.top_up();
                }));
            }
            for caller in callers {
                caller.await.unwrap();
            }
            assert_eq!(run.pool.waiting(), size, "size {size}, round {round}");
            assert_eq!(run.started.lock().unwrap().len(), size, "size {size}, round {round}: more children were started than places");
            run.pool.stop();
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn telling_a_run_ahead_while_requests_take_runs_gives_each_run_one_owner_and_never_overfills() {
    const TAKERS: usize = 6;
    for round in 0..ROUNDS {
        let run = Pooled::with(9, &[("FAKE_CLAUDE_ACK_MS", "2")], |options| {
            options.size = 2;
            options.grace = Duration::from_millis(20);
        });
        run.ensure();
        let (pool, wh) = (run.pool.clone(), run.where_());
        let barrier = Arc::new(Barrier::new(TAKERS * 2));
        let overfilled = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let watcher = {
            let (pool, overfilled) = (pool.clone(), overfilled.clone());
            tokio::task::spawn_blocking(move || {
                for _ in 0..2000 {
                    if pool.waiting() > 2 {
                        overfilled.store(true, std::sync::atomic::Ordering::SeqCst);
                    }
                    std::thread::sleep(Duration::from_micros(100));
                }
            })
        };
        let mut tellers = Vec::new();
        let mut takers = Vec::new();
        for number in 0..TAKERS {
            let (tell_pool, tell_wh, barrier_one) = (pool.clone(), wh.clone(), barrier.clone());
            let request = told(&run, one_turn(&format!("mark-{}", number % 2)));
            tellers.push(tokio::spawn(async move {
                barrier_one.wait().await;
                tell_pool.tell_ahead(&tell_wh, request);
            }));
            let (take_pool, take_wh, barrier_two) = (pool.clone(), wh.clone(), barrier.clone());
            takers.push(tokio::spawn(async move {
                barrier_two.wait().await;
                take_pool.take_ready(&take_wh, &CancellationToken::new(), &nothing_told()).await.unwrap()
            }));
        }
        for teller in tellers {
            teller.await.unwrap();
        }
        let mut owners = Vec::new();
        for taker in takers {
            owners.extend(taker.await.unwrap());
        }
        watcher.await.unwrap();
        assert!(distinct(&owners), "round {round}: two requests were given the same run");
        assert!(!overfilled.load(std::sync::atomic::Ordering::SeqCst), "round {round}: more runs waited than places");
        assert!(run.pool.waiting() <= 2);
        // A run that a request owns is not ended by the pool's own work, and is not told a request after it was taken.
        for owner in &owners {
            assert!(!owner.proc().exited(), "round {round}: a run that a request owns was ended");
        }
        run.pool.stop();
    }
}
