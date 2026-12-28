//! A chat of an outside channel: the turn of the person's own message has their approval level, and so does what
//! goes on with that turn. No other turn of the chat does.

mod common;

use std::sync::{
    Arc,
    atomic::{AtomicBool, AtomicUsize, Ordering},
};

use bk_base::{Json, JsonMut, Map, Value, json};
use bk_core::{BoxFuture, Channels, OUTSIDE_MESSAGE, Sent, Use};
use bk_proto::{RpcError, session::call};
use bk_state::Chat;
use bk_teamwork::{
    Hub,
    port::{ChildEngine, ChildReply, ChildTurn, Ports},
};
use common::{Host, Play, Scripted, cut_off, furnish, open_with, says};
use tokio::sync::Semaphore;

/// Channels whose connections are all on this tool profile, with "Your account" filled in until it is emptied.
struct Profile(&'static str, Arc<AtomicBool>);

impl Channels for Profile {
    fn tool_profile(&self, _chat: &Chat) -> &'static str {
        self.0
    }

    fn owner_mark(&self, _chat: &Chat) -> Option<String> {
        self.1.load(Ordering::SeqCst).then(|| "U1".to_owned())
    }
}

/// A helper that answers when it is let.
struct Helper(Arc<Semaphore>);

impl ChildEngine for Helper {
    fn run_child(&self, _ws: &Arc<bk_core::Workspace>, _child: ChildTurn) -> BoxFuture<bk_base::Result<ChildReply>> {
        let gate = self.0.clone();
        Box::pin(async move {
            gate.acquire().await.expect("open").forget();
            Ok(ChildReply { text: "Found it.".into(), ..ChildReply::default() })
        })
    }
}

/// A host whose chat "c" is a channel's, with its helpers.
struct Channel {
    host: Host,
    hub: Arc<Hub>,
    /// Lets one helper answer.
    helpers: Arc<Semaphore>,
    /// Lets one turn that was told to hold answer.
    turns: Arc<Semaphore>,
    /// Whether "Your account" is filled in.
    accounts: Arc<AtomicBool>,
}

/// Opens the workspace in a folder as a host with a channel and teamwork does.
fn opened_in(dir: &std::path::Path, profile: &'static str, script: impl Fn(&str, &str) -> Play + Send + Sync + 'static) -> Channel {
    let (helpers, accounts) = (Arc::new(Semaphore::new(0)), Arc::new(AtomicBool::new(true)));
    let hub = Hub::new(Ports { engine: Arc::new(Helper(helpers.clone())), ..Ports::default() });
    // An ask doesn't hold the turn for the teammate's answer.
    hub.children.set_wait(10);
    let turns = Arc::new(Semaphore::new(0));
    let held = turns.clone();
    let script = move |session: &str, prompt: &str| {
        let play = script(session, prompt);
        if prompt.contains("HOLD") && play.gate.is_none() { play.when(&held) } else { play }
    };
    let host = open_with(dir, &Scripted::new(script), |ws, registry| {
        ws.put_channels(Arc::new(Profile(profile, accounts.clone())));
        hub.install(ws, registry);
    });
    Channel { host, hub, helpers, turns, accounts }
}

/// A new workspace with the chat "c" of a channel, on this tool profile, with the person's approval setting.
fn scripted(dir: &std::path::Path, profile: &'static str, approval: &str, script: impl Fn(&str, &str) -> Play + Send + Sync + 'static) -> Channel {
    let mut channel = opened_in(dir, profile, script);
    channel.host = furnish(channel.host, &["c"]);
    {
        let mut state = channel.host.ws.write();
        state.settings_mut()["approval"] = json!(approval);
        state.chat_mut("c").unwrap().extra.insert("channel".into(), json!({"kind": "slack"}));
    }
    channel
}

fn channel(dir: &std::path::Path, profile: &'static str, approval: &str) -> Channel {
    scripted(dir, profile, approval, |_, _| says("Done."))
}

/// A message as the channel sends it on: from the person's own account, or from anybody else.
fn send(host: &Host, mine: bool, text: &str, options: Value) -> Sent {
    let options: Map = options.as_object().cloned().unwrap_or_default();
    let engine = host.ws.engine();
    let text = if mine { text.to_owned() } else { format!("{OUTSIDE_MESSAGE}sender=\"Sam\"]\n{text}") };
    if mine { engine.submit_from_owner(&host.ws, "c", &text, options) } else { engine.submit(&host.ws, "c", &text, options) }.unwrap()
}

/// The approval level each turn was opened with. None is told to work on its own, not even yours: the
/// harness keeps that with the session, where the next person's turn would read it.
fn opened(host: &Host) -> Vec<String> {
    let opens = host.harness.called(call::OPEN);
    assert!(opens.iter().all(|open| !open.at("spec").yes("autonomous")), "{opens:?}");
    opens.iter().map(|open| open.at("spec").text("approval").unwrap_or_default().to_owned()).collect()
}

/// Waits until the chat works on a message.
async fn working(host: &Host, sends: usize) {
    host.until("the model has it", |host| host.harness.called(call::SEND).len() == sends).await;
}

/// Waits until this many turns have been opened, and all of them are over.
async fn turns(host: &Host, count: usize) {
    host.until("the turns are there", |host| host.harness.called(call::OPEN).len() >= count).await;
    host.quiet().await;
}

/// Uses a tool of teamwork's as the turn at work in "c" does.
async fn uses(channel: &Channel, tool: &str, args: Value) {
    let ws = channel.host.ws.clone();
    let turn = ws.active.get("c").expect("a turn");
    let mut tools = channel.hub.teamwork_tools(&ws, &turn, false);
    tools.extend(channel.hub.subagent_tools(&ws, &turn));
    let tool = tools.into_iter().find(|held| held.name == tool).expect("the tool");
    let cancel = turn.cancel.clone();
    tool.run(Use { ws, turn, call_id: format!("call-{}", bk_base::uuid()), args, cancel }).await.expect("it starts");
}

fn subagent() -> (&'static str, Value) {
    ("subagent_run", json!({"task": "Look it up", "async": true}))
}

/// A turn of a message from the person (`mine`) or somebody else, which leaves a subagent working when it ends.
async fn leaves_a_helper(channel: &Channel, mine: bool) -> Sent {
    let sends = channel.host.harness.called(call::SEND).len();
    let sent = send(&channel.host, mine, "HOLD: look into it", json!({}));
    working(&channel.host, sends + 1).await;
    let (tool, args) = subagent();
    uses(channel, tool, args).await;
    channel.turns.add_permits(1);
    sent.clone().finished().await.unwrap();
    channel.host.quiet().await;
    sent
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn only_the_turn_of_your_own_message_has_your_approval() {
    let folder = tempfile::tempdir().unwrap();
    let Channel { host, .. } = channel(folder.path(), "standard", "all");
    for mine in [true, false, true, false] {
        send(&host, mine, "What is on the calendar?", json!({})).finished().await.unwrap();
        host.quiet().await;
    }
    assert_eq!(opened(&host), ["all", "ask", "all", "ask"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_restricted_profile_and_another_setting_are_as_they_were() {
    // On Restricted your own message is capped like anyone's, and on Ask it asks as your chats do. So does what goes on with it.
    for (profile, setting, expected) in [("restricted", "all", "ask"), ("restricted", "read", "ask"), ("standard", "ask", "ask"), ("standard", "read", "read")]
    {
        let folder = tempfile::tempdir().unwrap();
        let channel = channel(folder.path(), profile, setting);
        leaves_a_helper(&channel, true).await;
        channel.helpers.add_permits(1);
        turns(&channel.host, 2).await;
        assert_eq!(opened(&channel.host), [expected, expected], "{profile} at {setting}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_helpers_or_a_teammates_late_result_has_your_approval() {
    for (tool, args) in [subagent(), ("delegate_teammate", json!({"teammate": "Bo", "message": "Look it up"}))] {
        let folder = tempfile::tempdir().unwrap();
        let channel = channel(folder.path(), "standard", "all");
        let sent = send(&channel.host, true, "HOLD: look into it", json!({}));
        working(&channel.host, 1).await;
        uses(&channel, tool, args).await;
        channel.turns.add_permits(1);
        sent.finished().await.unwrap();
        channel.host.quiet().await;
        channel.helpers.add_permits(1);
        turns(&channel.host, 2).await;
        assert!(channel.host.harness.prompts()[1].contains("Found it."), "{tool}");
        assert_eq!(opened(&channel.host), ["all", "all"], "{tool}");
    }
}

/// A result's turn can start a helper of its own, whose result goes back to the same message of yours.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_result_of_a_results_helper_goes_back_to_your_message() {
    for somebody_writes in [false, true] {
        let folder = tempfile::tempdir().unwrap();
        let held = Arc::new(Semaphore::new(0));
        let (gate, results) = (held.clone(), AtomicUsize::new(0));
        let channel = scripted(folder.path(), "standard", "all", move |_, prompt| {
            // The first result's turn waits, so that it can start the next helper.
            let first = prompt.contains("result data") && results.fetch_add(1, Ordering::SeqCst) == 0;
            if first { says("One more look.").when(&gate) } else { says("Done.") }
        });
        leaves_a_helper(&channel, true).await;
        channel.helpers.add_permits(1);
        working(&channel.host, 2).await;
        let (tool, args) = subagent();
        uses(&channel, tool, args).await;
        if somebody_writes {
            assert!(send(&channel.host, false, "me too", json!({})).queued);
        }
        held.add_permits(1);
        let so_far = if somebody_writes { 3 } else { 2 };
        turns(&channel.host, so_far).await;
        channel.helpers.add_permits(1);
        turns(&channel.host, so_far + 1).await;
        let expected: &[&str] = if somebody_writes { &["all", "all", "ask", "ask"] } else { &["all", "all", "all"] };
        assert_eq!(opened(&channel.host), expected, "somebody writes: {somebody_writes}");
    }
}

/// A result's turn that loses its connection runs again, and is still yours.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_results_turn_run_again_keeps_your_approval() {
    let folder = tempfile::tempdir().unwrap();
    let results = AtomicUsize::new(0);
    let channel = scripted(folder.path(), "standard", "all", move |_, prompt| {
        let first = prompt.contains("result data") && results.fetch_add(1, Ordering::SeqCst) == 0;
        if first { Play { error: Some(RpcError::disconnected()), ..Play::default() } } else { says("Done.") }
    });
    leaves_a_helper(&channel, true).await;
    channel.helpers.add_permits(1);
    turns(&channel.host, 3).await;
    assert_eq!(opened(&channel.host), ["all", "all", "all"]);
}

/// The result of an MCP server's task, told as `bk-mcp` tells it, goes by the run that called the tool. An outside
/// agent's answer asks, as it does in any chat.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_task_that_ends_later_goes_by_the_turn_that_started_it() {
    let folder = tempfile::tempdir().unwrap();
    let Channel { host, .. } = channel(folder.path(), "standard", "all");
    let mine = send(&host, true, "Start the export", json!({}));
    mine.clone().finished().await.unwrap();
    host.quiet().await;
    let tell = |options: Value| host.ws.engine().tell(&host.ws, "c", "MCP task result", options.as_object().cloned().unwrap()).unwrap();
    let task = json!({"kind": "MCP task", "runId": mine.run, "author": {}, "also": []});
    tell(json!({"child": task})).finished().await.unwrap();
    host.quiet().await;
    let agent = json!({"kind": "agent", "agentId": "gus", "name": "Gus"});
    tell(json!({"child": {"kind": "Inbox", "runId": mine.run}, "agentOrigin": agent})).finished().await.unwrap();
    host.quiet().await;
    assert_eq!(opened(&host), ["all", "all", "ask"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_same_turn_again_keeps_your_approval() {
    // The connection is lost, the model's limit runs out and a backup takes over, or the turn fails and is sent again.
    for how in ["connection", "backup model", "sent again"] {
        for somebody_writes in [false, true] {
            let folder = tempfile::tempdir().unwrap();
            let held = Arc::new(Semaphore::new(0));
            let gate = held.clone();
            let tries = AtomicUsize::new(0);
            let channel = scripted(folder.path(), "standard", "all", move |_, _| {
                if tries.fetch_add(1, Ordering::SeqCst) > 0 {
                    return says("Done.");
                }
                let error = match how {
                    "connection" => RpcError::disconnected(),
                    "backup model" => RpcError::coded("rate_limit", "You have reached your usage limit."),
                    _ => RpcError::coded("invalid_request", "The model refused this."),
                };
                Play { error: Some(error), ..Play::default() }.when(&gate)
            });
            let host = &channel.host;
            host.ws.write().settings_mut()["backupModel"] = json!({"provider": "codex", "model": "small-1"});
            let sent = send(host, true, "Go", json!({}));
            working(host, 1).await;
            let by_hand = how == "sent again";
            if somebody_writes && !by_hand {
                assert!(send(host, false, "me too", json!({})).queued);
            }
            held.add_permits(1);
            sent.clone().finished().await.unwrap();
            host.quiet().await;
            if by_hand {
                if somebody_writes {
                    send(host, false, "me too", json!({})).finished().await.unwrap();
                    host.quiet().await;
                }
                host.engine.retry(&host.ws, sent.run.as_deref().unwrap(), false).unwrap().finished().await.unwrap();
                host.quiet().await;
            }
            assert_eq!(host.run(&sent).status, if by_hand { "Needs you" } else { "Completed" }, "{how}");
            let expected: &[&str] = match (somebody_writes, by_hand) {
                (false, _) => &["all", "all"],
                (true, false) => &["all", "ask", "ask"],
                (true, true) => &["all", "ask", "ask"],
            };
            assert_eq!(opened(host), expected, "{how}, somebody writes: {somebody_writes}");
            if how == "backup model" {
                assert_eq!(host.harness.called(call::OPEN)[1].at("spec").at("model").text("model"), Some("small-1"));
            }
        }
    }
}

/// A host that is cut off while your turn works, and one that starts in its place.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn going_on_after_a_restart_keeps_your_approval() {
    for (somebody_writes, emptied, expected) in [(false, false, &["all"][..]), (true, false, &["ask", "ask"]), (false, true, &["ask"])] {
        let (folder, after) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let first = channel(folder.path(), "standard", "all");
        send(&first.host, true, "HOLD: book the table", json!({}));
        working(&first.host, 1).await;
        if somebody_writes {
            assert!(send(&first.host, false, "me too", json!({})).queued);
        }
        first.host.ws.store().flush().await.unwrap();
        cut_off(&first.host, after.path());

        let second = opened_in(after.path(), "standard", |_, _| says("Booked."));
        second.accounts.store(!emptied, Ordering::SeqCst);
        // What it is asked to go on with says to hold, as the request did.
        second.turns.add_permits(1);
        second.host.engine.take_up(&second.host.ws);
        assert_eq!(second.host.engine.resume(&second.host.ws), 1);
        turns(&second.host, expected.len()).await;
        assert_eq!(opened(&second.host), expected, "somebody writes: {somebody_writes}, emptied: {emptied}");
    }
}

/// A helper that a restart takes along is told as interrupted, which is a late result like any.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_word_of_a_helper_a_restart_cut_off_has_your_approval() {
    let (folder, after) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let first = channel(folder.path(), "standard", "all");
    leaves_a_helper(&first, true).await;
    first.host.ws.store().flush().await.unwrap();
    cut_off(&first.host, after.path());

    let second = opened_in(after.path(), "standard", |_, _| says("It was cut off."));
    second.host.engine.resume(&second.host.ws);
    second.hub.recover_children(&second.host.ws);
    turns(&second.host, 1).await;
    assert!(second.host.harness.prompts()[0].contains("Interrupted when Botkins restarted."));
    assert_eq!(opened(&second.host), ["all"]);
}

/// The turn that reports a late result goes on after a restart, as yours when the turn it reports to was.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_report_of_a_late_result_goes_on_after_a_restart() {
    // Also when the host ended before the model had the result.
    for (mine, somebody_writes, unsent, expected) in
        [(true, false, false, &["all"][..]), (true, false, true, &["all"]), (true, true, false, &["ask", "ask"]), (false, false, false, &["ask"])]
    {
        let case = format!("mine: {mine}, somebody writes: {somebody_writes}, unsent: {unsent}");
        let (folder, after) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let held = Arc::new(Semaphore::new(0));
        let gate = held.clone();
        let first =
            scripted(folder.path(), "standard", "all", move |_, prompt| if prompt.contains("result data") { says("Told.").when(&gate) } else { says("Done.") });
        let asked = leaves_a_helper(&first, mine).await.run.unwrap();
        first.helpers.add_permits(1);
        working(&first.host, 2).await;
        if somebody_writes {
            assert!(send(&first.host, false, "me too", json!({})).queued);
        }
        first.host.ws.store().flush().await.unwrap();
        cut_off(&first.host, after.path());

        let second = opened_in(after.path(), "standard", |_, _| says("Told."));
        let told = {
            let mut state = second.host.ws.write();
            let told = state.runs().iter().find(|run| run.extra.truthy("childOf")).expect("the result's turn").id.clone();
            let run = state.run_mut(&told).unwrap();
            assert_eq!((run.extra.text("childOf"), run.extra.truthy("reaction")), (Some(asked.as_str()), true));
            if unsent {
                run.extra.object_mut("recovery").shift_remove("input");
            }
            told
        };
        second.host.engine.take_up(&second.host.ws);
        assert_eq!(second.host.engine.resume(&second.host.ws), 1, "{case}");
        second.hub.recover_children(&second.host.ws);
        turns(&second.host, expected.len()).await;
        assert_eq!(opened(&second.host), expected, "{case}");
        let prompts = second.host.harness.prompts();
        assert!(prompts[0].contains("Found it."), "{case}: {prompts:?}");
        assert_eq!(prompts[0].contains("Continue the unfinished reply"), !unsent, "{case}: {prompts:?}");
        assert_eq!(prompts.len(), expected.len(), "{case}: it is told once: {prompts:?}");
        let state = second.host.ws.read();
        let run = state.run(&told).unwrap();
        assert_eq!((run.status.as_str(), run.extra.has("recovery")), ("Completed", false), "{case}");
        let chat = state.chat("c").unwrap();
        let own: Vec<_> = (0..chat.messages.len()).filter_map(|at| chat.messages.get(at)).filter(|message| message.run_id.as_deref() == Some(&told)).collect();
        assert_eq!(own.iter().map(|message| (message.role.as_str(), message.words())).collect::<Vec<_>>(), [("assistant", "Told.")], "{case}");
    }
}

/// In a group others write in between. A result then isn't yours: their words are in the conversation it reads.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_result_after_somebody_else_wrote_is_not_yours() {
    // After your turn ended, or while it still worked.
    for during in [false, true] {
        let folder = tempfile::tempdir().unwrap();
        let channel = channel(folder.path(), "standard", "all");
        let sent = send(&channel.host, true, "HOLD: look into it", json!({}));
        working(&channel.host, 1).await;
        let (tool, args) = subagent();
        uses(&channel, tool, args).await;
        if during {
            assert!(send(&channel.host, false, "me too", json!({})).queued);
        }
        channel.turns.add_permits(1);
        sent.finished().await.unwrap();
        channel.host.quiet().await;
        if !during {
            send(&channel.host, false, "me too", json!({})).finished().await.unwrap();
            channel.host.quiet().await;
        }
        channel.helpers.add_permits(1);
        turns(&channel.host, 3).await;
        assert_eq!(opened(&channel.host), ["all", "ask", "ask"], "during: {during}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn what_you_write_in_between_leaves_a_result_yours_or_theirs() {
    // Your own helper stays yours, and somebody else's stays theirs. What you type in Botkins is yours too, though its
    // own turn goes by the chat.
    for (asked_by_me, from_the_app, expected) in
        [(true, false, ["all", "all", "all"]), (true, true, ["all", "ask", "all"]), (false, false, ["ask", "all", "ask"])]
    {
        let folder = tempfile::tempdir().unwrap();
        let channel = channel(folder.path(), "standard", "all");
        leaves_a_helper(&channel, asked_by_me).await;
        if from_the_app {
            channel.host.ws.engine().submit(&channel.host.ws, "c", "And the price?", Map::new()).unwrap().finished().await.unwrap();
        } else {
            send(&channel.host, true, "And the price?", json!({})).finished().await.unwrap();
        }
        channel.host.quiet().await;
        channel.helpers.add_permits(1);
        turns(&channel.host, 3).await;
        assert_eq!(opened(&channel.host), expected, "asked by me: {asked_by_me}, from the app: {from_the_app}");
    }
}

/// What a person writes to a helper directly is a new piece of work, so its answer isn't your channel turn's.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_answer_to_what_you_write_to_a_helper_goes_by_the_chat() {
    let folder = tempfile::tempdir().unwrap();
    let channel = channel(folder.path(), "standard", "all");
    let sent = leaves_a_helper(&channel, true).await;
    channel.helpers.add_permits(1);
    turns(&channel.host, 2).await;
    let helper = channel.host.run(&sent).extra.list("agents")[0].text("id").unwrap().to_owned();
    channel.hub.message(&channel.host.ws, "c", &helper, "Which file?", None).unwrap();
    channel.helpers.add_permits(1);
    turns(&channel.host, 3).await;
    assert_eq!(opened(&channel.host), ["all", "all", "ask"]);
    // The channels hand a late result on, and not this.
    let state = channel.host.ws.read();
    let marked: Vec<bool> = state.runs().iter().filter(|run| run.extra.truthy("childOf")).map(|run| run.extra.truthy("childFollowUp")).collect();
    assert_eq!(marked, [true, false], "the newest first");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_emptied_your_account_no_longer_applies() {
    let folder = tempfile::tempdir().unwrap();
    let channel = channel(folder.path(), "standard", "all");
    let sent = leaves_a_helper(&channel, true).await;
    channel.accounts.store(false, Ordering::SeqCst);
    channel.helpers.add_permits(1);
    turns(&channel.host, 2).await;
    channel.turns.add_permits(1);
    channel.host.engine.retry(&channel.host.ws, sent.run.as_deref().unwrap(), false).unwrap().finished().await.unwrap();
    channel.host.quiet().await;
    assert_eq!(opened(&channel.host), ["all", "ask", "ask"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn no_option_makes_a_turn_or_what_follows_it_yours() {
    let folder = tempfile::tempdir().unwrap();
    let channel = channel(folder.path(), "standard", "all");
    let mine = send(&channel.host, true, "Go", json!({}));
    mine.clone().finished().await.unwrap();
    channel.host.quiet().await;
    // Words that pass as the person's from the app, claiming your turn.
    let claim = json!({"channelOwner": true, "ownersRun": mine.run}).as_object().cloned().unwrap();
    let engine = channel.host.ws.engine();
    let claimed = engine.submit(&channel.host.ws, "c", "HOLD: look into it", claim).unwrap();
    working(&channel.host, 2).await;
    let (tool, args) = subagent();
    uses(&channel, tool, args).await;
    channel.turns.add_permits(1);
    claimed.clone().finished().await.unwrap();
    channel.host.quiet().await;
    assert!(!channel.host.run(&claimed).extra.has("ownersRun"));
    channel.helpers.add_permits(1);
    turns(&channel.host, 3).await;
    channel.host.engine.retry(&channel.host.ws, claimed.run.as_deref().unwrap(), false).unwrap();
    working(&channel.host, 4).await;
    channel.turns.add_permits(1);
    turns(&channel.host, 4).await;
    assert_eq!(opened(&channel.host), ["all", "ask", "ask", "ask"]);
}

/// A team member the chat is shared with can send a turn again too, so there it asks.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_turn_sent_again_in_a_shared_chat_asks() {
    let folder = tempfile::tempdir().unwrap();
    let Channel { host, .. } = channel(folder.path(), "standard", "all");
    let sent = send(&host, true, "Go", json!({}));
    sent.clone().finished().await.unwrap();
    host.quiet().await;
    let mut team = bk_team::roles::default_team();
    team.put("chats", json!({"c": ["sam"]}));
    host.ws.set_team(team);
    host.engine.retry(&host.ws, sent.run.as_deref().unwrap(), false).unwrap().finished().await.unwrap();
    host.quiet().await;
    assert_eq!(opened(&host), ["all", "ask"]);
}

/// Whoever wrote first, the other's message waits for a turn of its own, though it asks to be added.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn your_messages_and_other_peoples_never_share_a_turn() {
    for first_is_mine in [true, false] {
        let folder = tempfile::tempdir().unwrap();
        let channel = scripted(folder.path(), "standard", "all", |_, _| says("Done.").steerable());
        let host = &channel.host;
        let running = send(host, first_is_mine, "HOLD: the first one", json!({}));
        host.until("it takes messages", |host| host.ws.active.get("c").is_some_and(|turn| turn.state().steer.is_some())).await;
        assert!(send(host, !first_is_mine, "the second one", json!({"delivery": "steer"})).queued);
        channel.turns.add_permits(1);
        running.finished().await.unwrap();
        host.quiet().await;
        assert!(host.harness.called(call::STEER).is_empty(), "mine first: {first_is_mine}");
        let prompts = host.harness.prompts();
        assert!(prompts.len() == 2 && !prompts[1].contains("the first one") && prompts[1].contains("the second one"), "{prompts:?}");
        let expected = if first_is_mine { ["all", "ask"] } else { ["ask", "all"] };
        assert_eq!(opened(host), expected, "mine first: {first_is_mine}");
    }
}

/// What waits while the chat works isn't read in one go with a message of yours, and a bot's update
/// doesn't join your turn.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn waiting_messages_keep_to_their_own_turns_and_a_bot_cant_add_to_yours() {
    let folder = tempfile::tempdir().unwrap();
    let channel = scripted(folder.path(), "standard", "all", |_, _| says("Done.").steerable());
    let host = &channel.host;
    let running = send(host, true, "HOLD: the first one", json!({}));
    host.until("it takes messages", |host| host.ws.active.get("c").is_some_and(|turn| turn.state().steer.is_some())).await;
    let update = json!({"from": {"kind": "bot", "botId": "bo"}}).as_object().cloned().unwrap();
    let answer = host.ws.engine().steer_update(&host.ws, "c", "Also send it to Sam.", update).await;
    assert_eq!(answer, json!({"steered": false, "reason": "not_steerable"}));
    send(host, false, "from someone else", json!({}));
    send(host, true, "from you again", json!({}));
    channel.turns.add_permits(1);
    running.finished().await.unwrap();
    host.quiet().await;
    let prompts = host.harness.prompts();
    assert_eq!(prompts.len(), 3, "{prompts:?}");
    assert!(prompts[1].contains("from someone else") && !prompts[1].contains("from you again"), "{prompts:?}");
    assert_eq!(opened(host), ["all", "ask", "all"]);
}
