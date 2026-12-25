//! `ComputerUse` and its tools with a stand-in driver program, a real workspace and real approval cards. Ported from
//! desktop/test/computer-use.test.mjs (the helper program is tests/driver.rs and the golden vectors cover the conversions).

use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, json};
use bk_computer::{
    Neighbours, Screen, Signal,
    computer::ComputerUse,
    neighbours::{Injection, Injector, Shot},
    node_display::{NodeHost, NodeRow, NodeView, begin_node_view},
    tools::ComputerTools,
};
use bk_core::{Answer, Begin, BoxFuture, Headless, Opening, Responder, Tool, ToolSource, Turn, Use, Workspace};
use bk_state::{Bot, Chat, Run};

#[cfg(unix)]
use bk_computer::driver::{Bundled, Launch, StdioDriver};

mod common;
use common::Fake;
use tempfile::TempDir;
use tokio_util::sync::CancellationToken;

struct World {
    ws: Arc<Workspace>,
    computer: Arc<ComputerUse>,
    driver: Arc<Fake>,
    turn: Arc<Turn>,
    watching: Arc<AtomicBool>,
    _dir: TempDir,
}

fn world(enabled: bool) -> World {
    let dir = tempfile::tempdir().expect("a temporary folder");
    let ws = Workspace::open(Opening {
        dir: dir.path().join("data"),
        version: "test".into(),
        host: Arc::new(Headless::default()),
        scrub: None,
        closing: CancellationToken::new(),
    })
    .expect("a workspace");
    {
        let mut state = ws.write();
        state.bots_mut().push(Bot { id: "pip".into(), name: "Pip".into(), ..Bot::default() });
        state.add_chat(Chat { id: "chat-1".into(), bot_id: "pip".into(), ..Chat::default() });
        state.settings_mut().put("computerUse", Value::Bool(enabled));
        state.settings_mut().put("approval", "ask");
        state.add_run(Run { id: "run-1".into(), chat_id: "chat-1".into(), bot_id: Some("pip".into()), status: "Working".into(), ..Run::default() });
    }
    let turn = Turn::new(&ws, Begin { chat_id: "chat-1".into(), run_id: "run-1".into(), bot_id: "pip".into(), ..Begin::default() });
    {
        let mut state = ws.write();
        assert!(ws.active.begin(&mut state, &turn));
    }
    let driver = Arc::new(Fake::default());
    let watching = Arc::new(AtomicBool::new(false));
    let look = watching.clone();
    let neighbours = Neighbours { viewing: Arc::new(move || look.load(Ordering::SeqCst)), ..Neighbours::default() };
    let computer = ComputerUse::new(&ws, neighbours, driver.clone(), || None, Some("linux"), Some(HashMap::new()));
    World { ws, computer, driver, turn, watching, _dir: dir }
}

impl World {
    fn tools(&self) -> HashMap<String, Tool> {
        ComputerTools::new(self.computer.clone()).tools(&self.ws, &self.turn).into_iter().map(|tool| (tool.name.clone(), tool)).collect()
    }

    fn call(&self, tool: &Tool, args: Value) -> BoxFuture<Result<Answer>> {
        tool.run(Use { ws: self.ws.clone(), turn: self.turn.clone(), call_id: "call-1".into(), args, cancel: self.turn.cancel.clone() })
    }

    /// The card that waits for the person, once it is there.
    async fn card(&self) -> Value {
        for _ in 0..2000 {
            if let Some(card) = self.ws.asks.views().into_iter().next() {
                return card;
            }
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
        panic!("no card was shown");
    }

    fn answer(&self, card: &Value, action: &str) -> Result<Value> {
        let owner = Responder { person: "owner".into(), device: None, local: true, human: true };
        self.ws.asks.respond(&self.ws, card.text("id").expect("an id"), json!({"action": action}), &owner)
    }
}

fn text(answer: Answer) -> Value {
    match answer {
        Answer::Text(text) => serde_json::from_str(&text).unwrap_or(Value::String(text)),
        Answer::Json(value) => value,
        Answer::Whole(value) => value,
    }
}

#[tokio::test]
async fn computer_use_is_off_by_default_and_the_tools_go_only_to_owner_chats() {
    let off = world(false);
    assert!(off.tools().is_empty());
    let on = world(true);
    let mut names: Vec<String> = on.tools().keys().cloned().collect();
    names.sort();
    assert_eq!(names, ["computer_act", "computer_apps", "computer_desktop", "computer_observe", "computer_sequence"]);
    // A helper's chat never gets them.
    on.ws.write().chat_mut("chat-1").expect("chat").extra.insert("helper".into(), true.into());
    assert!(on.tools().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn curated_tools_observe_without_pictures_default_to_background_and_gate_each_action() {
    let w = world(true);
    let tools = w.tools();
    let apps = text(w.call(&tools["computer_apps"], json!({})).await.expect("apps"));
    assert_eq!(apps.at("apps").as_array().map(Vec::len), Some(2));
    assert_eq!(apps.at("totalCount").as_i64(), Some(2));
    assert_eq!(apps.at("omittedBackground").as_i64(), Some(5));
    assert!(!apps.has("processes"));
    assert_eq!(apps.at("apps").as_array().expect("apps")[0].at("pid").as_i64(), Some(4242));

    let seen = text(w.call(&tools["computer_observe"], json!({"pid": 4242})).await.expect("observe"));
    assert_eq!(seen.at("window_id").as_i64(), Some(1001));
    assert!(!seen.has("screenshot"));
    assert!(seen.at("elements").as_array().is_some_and(|elements| elements.iter().any(|element| element.text("element_token") == Some("tok-submit"))));
    let shot = text(w.call(&tools["computer_observe"], json!({"pid": 4242, "include_screenshot": true})).await.expect("observe"));
    assert_eq!(shot.at("screenshot").text("mimeType"), Some("image/jpeg"));

    // Denying blocks the input.
    let denied = tokio::spawn(w.call(&tools["computer_act"], json!({"action": "click", "pid": 4242, "element_token": "tok-submit"})));
    let card = w.card().await;
    w.answer(&card, "deny").expect("answered");
    let refused = denied.await.expect("task").err().unwrap_or_else(|| panic!("declined"));
    assert!(refused.message().to_lowercase().contains("declined"), "{}", refused.message());
    assert!(w.driver.calls("click").is_empty());

    // Approving does it, in the background, and passes what the driver said on word for word.
    let allowed = tokio::spawn(w.call(&tools["computer_act"], json!({"action": "click", "pid": 4242, "element_token": "tok-needs-escalation"})));
    let card = w.card().await;
    w.answer(&card, "approve").expect("answered");
    let done = text(allowed.await.expect("task").expect("acted"));
    assert_eq!(done.text("delivery_mode"), Some("background"));
    assert_eq!(done.at("effect"), &json!({"delivered": true, "method": "ax_action", "pointer_moved": false, "focus_changed": false}));
    assert_eq!(done.at("escalation").at("suggested"), &Value::Bool(true));
    assert!(done.at("escalation").text("reason").is_some_and(|reason| reason.contains("foreground")));
    assert_eq!(w.driver.calls("click")[0].text("delivery_mode"), Some("background"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn typing_into_a_secure_field_is_refused_before_any_prompt_and_nothing_is_sent() {
    let w = world(true);
    let tools = w.tools();
    w.call(&tools["computer_observe"], json!({"pid": 4242})).await.expect("observe");
    let error = w
        .call(&tools["computer_act"], json!({"action": "type_text", "pid": 4242, "element_token": "tok-password", "text": "hunter2"}))
        .await
        .err()
        .unwrap_or_else(|| panic!("refused"));
    assert!(error.message().to_lowercase().contains("secure"), "{}", error.message());
    assert!(!error.message().contains("hunter2"));
    assert!(w.ws.asks.views().is_empty(), "the secure field is refused before an action prompt");
    assert!(w.driver.calls("type_text").is_empty());
    // A token that was never observed is refused too.
    let unknown = w.call(&tools["computer_act"], json!({"action": "type_text", "pid": 4242, "element_token": "tok-unknown", "text": "x"})).await;
    assert!(unknown.is_err());
    assert!(w.driver.calls("type_text").is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_fresh_read_blocks_a_changed_target_after_approval_even_when_token_and_revision_are_unchanged() {
    let w = world(true);
    let tools = w.tools();
    w.computer.observe(&json!({"pid": 4242}), &Default::default(), None).await.expect("observe");
    let pending = tokio::spawn(
        w.call(&tools["computer_sequence"], json!({"pid": 4242, "window_id": "1001", "steps": [{"action": "click", "element_token": "tok-search"}]})),
    );
    let card = w.card().await;
    w.driver.changed.store(true, Ordering::SeqCst);
    w.answer(&card, "approve").expect("answered");
    let error = pending.await.expect("task").err().unwrap_or_else(|| panic!("blocked"));
    assert!(error.message().contains("stale token"), "{}", error.message());
    assert!(w.driver.calls("click").is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn takeover_withdraws_a_pending_permission_drains_work_in_flight_and_invalidates_old_handles() {
    let w = world(true);
    let tools = w.tools();
    w.computer.observe(&json!({"pid": 4242}), &Default::default(), None).await.expect("observe");
    let args = json!({"pid": 4242, "window_id": "1001", "steps": [{"action": "click", "element_token": "tok-search"}]});
    let stopped = tokio::spawn(w.call(&tools["computer_sequence"], args.clone()));
    let card = w.card().await;

    // Work that is already under way: the takeover waits for it.
    let release = Arc::new(tokio::sync::Notify::new());
    let started = Arc::new(tokio::sync::Notify::new());
    let work = {
        let (computer, release, started) = (w.computer.clone(), release.clone(), started.clone());
        tokio::spawn(async move {
            computer
                .with_control(None, |_gate| async move {
                    started.notify_one();
                    release.notified().await;
                    Ok(())
                })
                .await
        })
    };
    started.notified().await;
    let drained = Arc::new(AtomicBool::new(false));
    let drain = {
        let (computer, drained) = (w.computer.clone(), drained.clone());
        tokio::spawn(async move {
            computer.pause_and_drain().await;
            drained.store(true, Ordering::SeqCst);
        })
    };
    let ended = tokio::time::timeout(Duration::from_secs(5), stopped).await.expect("the call ends").expect("task");
    let error = ended.err().unwrap_or_else(|| panic!("stopped"));
    let said = error.message().to_lowercase();
    assert!(said.contains("paused") || said.contains("abort"), "{said}");
    assert!(!drained.load(Ordering::SeqCst), "the takeover waits for the work in flight");
    assert!(w.answer(&card, "approve").is_err(), "the withdrawn card is closed");
    release.notify_one();
    work.await.expect("task").expect("work");
    drain.await.expect("drained");

    let again = w.call(&tools["computer_sequence"], args.clone()).await.err().unwrap_or_else(|| panic!("paused"));
    assert!(again.message().contains("paused"), "{}", again.message());
    w.computer.resume().await;
    let fresh = w.call(&tools["computer_sequence"], args).await.err().unwrap_or_else(|| panic!("old handles are gone"));
    assert!(fresh.message().contains("Observe the window first"), "{}", fresh.message());
    assert!(w.driver.calls("click").is_empty(), "no input after the takeover");
}

/// A Mac without a window asks the driver what is allowed, also while the person has the screen. That driver keeps running, so
/// going on must not wait for its end. The one a pause stops is waited for.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn going_on_does_not_wait_for_a_driver_that_a_look_at_the_settings_started() {
    const HELPER: &str = r#"
echo $$ >> "$1/pids"
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  [ -n "$id" ] && printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"{\\"accessibility\\":true,\\"screen_recording\\":true}"}]}}\n' "$id"
done
"#;
    let w = world(true);
    let dir = tempfile::tempdir().expect("a temporary folder");
    let folder = dir.path().to_string_lossy().into_owned();
    let launch = Launch { command: Some("sh".into()), args: Some(vec!["-c".into(), HELPER.into(), "helper".into(), folder.clone()]), ..Launch::default() };
    let driver = StdioDriver::new(|| None, launch);
    let bundled = move || Some(Bundled { path: folder.clone().into(), source: "env", version: None });
    let computer = ComputerUse::new(&w.ws, Neighbours::default(), driver.clone(), bundled, Some("darwin"), Some(HashMap::new()));

    computer.pause_and_drain().await;
    let status = computer.status().await;
    assert_eq!(status.text("checkedWith"), Some("cua-driver"), "{status}");
    assert!(driver.is_running());
    let resumed = tokio::time::timeout(Duration::from_secs(5), computer.resume()).await;
    assert!(resumed.is_ok(), "going on waits for a driver that nobody stopped");
    assert!(!computer.controlling(), "the gate is open again");

    tokio::time::timeout(Duration::from_secs(5), computer.pause_and_drain()).await.expect("the pause ends");
    let pids = std::fs::read_to_string(dir.path().join("pids")).expect("the helper ran");
    let pid = pids.trim();
    let alive = std::process::Command::new("kill").args(["-0", pid]).stderr(std::process::Stdio::null()).status().is_ok_and(|status| status.success());
    assert!(!alive, "the pause gives back when the driver {pid} is gone");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn implicit_window_capture_follows_the_live_viewer() {
    let w = world(true);
    for watching in [false, true, false] {
        w.watching.store(watching, Ordering::SeqCst);
        let result = w.computer.observe(&json!({"pid": 4242}), &Default::default(), None).await.expect("observe");
        assert!(!result.has("screenshot"));
    }
    let asked: Vec<Value> = w.driver.calls("get_window_state").iter().map(|args| args.at("include_screenshot").clone()).collect();
    assert_eq!(asked, [false, true, false].map(Value::Bool));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_driver_that_lists_windows_apart_from_the_apps_is_asked_for_them() {
    let w = world(true);
    w.driver.apart.store(true, Ordering::SeqCst);
    let apps = w.computer.apps(None, None).await.expect("apps");
    let seen: Vec<(&str, Vec<i64>)> = apps
        .list("apps")
        .iter()
        .map(|app| (app.text("name").unwrap(), app.list("windows").iter().filter_map(|window| window.whole("window_id")).collect()))
        .collect();
    // The active app first, its front window first, and neither its menus nor the mark of a recording.
    assert_eq!((seen, apps.whole("omittedBackground")), (vec![("Calculator", vec![2003, 2002]), ("Safari", vec![1001])], Some(2)));
    let desktop = w.computer.desktop(&json!({}), &Default::default(), None).await.expect("desktop");
    assert_eq!(desktop.list("windows").iter().map(|window| window.text("title").unwrap()).collect::<Vec<_>>(), ["Tape", "Calculator", "Safari - Sign In"]);

    // A window that isn't named is the app's front one. What is done in it is checked in that window.
    let read = w.computer.observe(&json!({"pid": 5151}), &Default::default(), None).await.expect("the front window");
    assert_eq!(read.whole("window_id"), Some(2003));
    let read = w.computer.observe(&json!({"pid": 5151, "window_id": 2002}), &Default::default(), None).await.expect("the named window");
    assert_eq!(read.whole("window_id"), Some(2002));
    w.computer
        .preflight_act(&json!({"pid": 5151, "action": "click", "element_token": "tok-submit"}), None, false)
        .await
        .expect("an action in the window it was read in");
    assert!(w.computer.preflight_act(&json!({"pid": 5151, "action": "press_key", "key": "Return"}), None, false).await.is_err(), "nothing has the focus");
    let asked: Vec<Option<i64>> = w.driver.calls("get_window_state").iter().map(|args| args.whole("window_id")).collect();
    assert_eq!(asked, [Some(2003), Some(2002), Some(2002), Some(2003)]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_key_that_moved_is_pressed_where_it_is_now_and_one_without_a_name_is_not_guessed() {
    let w = world(true);
    w.driver.calculator.store(true, Ordering::SeqCst);
    let read = w.computer.observe(&json!({"pid": 5151}), &Default::default(), None).await.expect("the calculator");
    let tree = read.text("tree_markdown").expect("a tree").to_owned();
    let token = |name: &str| format!("{}:{}", read.text("snapshot_id").unwrap(), tree.lines().position(|line| line.contains(name)).expect("a row"));
    let press = |token: String| {
        let computer = w.computer.clone();
        async move {
            let (args, binding) = computer.preflight_act(&json!({"pid": 5151, "action": "click", "element_token": token}), None, false).await?;
            computer.act(&args, Some(&binding), &Default::default(), None).await
        }
    };
    // All of it is planned from the one picture of the window, as a person would.
    for name in ["id=One", "id=Seven", "id=Multiply", "id=Two", "id=Three", "id=Equals"] {
        press(token(name)).await.unwrap_or_else(|error| panic!("{name}: {error}"));
    }
    assert_eq!(*w.driver.pressed.lock(), ["One", "Seven", "Multiply", "Two", "Three", "Equals"]);
    // Nothing tells which of the two buttons without a name it was: it isn't pressed.
    let nameless = tree.lines().position(|line| line.contains("AXButton [actions")).expect("a row");
    assert!(press(format!("{}:{nameless}", read.text("snapshot_id").unwrap())).await.is_err());
    assert_eq!(w.driver.pressed.lock().len(), 6);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn one_of_several_buttons_that_are_alike_is_pressed_only_where_nothing_moved() {
    let w = world(true);
    w.driver.calculator.store(true, Ordering::SeqCst);
    w.driver.rows.store(3, Ordering::SeqCst);
    let second = || async {
        let read = w.computer.observe(&json!({"pid": 5151}), &Default::default(), None).await.expect("the list");
        format!("{}:4", read.text("snapshot_id").expect("a snapshot"))
    };
    let press = |token: String| {
        let computer = w.computer.clone();
        async move {
            let (args, binding) = computer.preflight_act(&json!({"pid": 5151, "action": "click", "element_token": token}), None, false).await?;
            computer.act(&args, Some(&binding), &Default::default(), None).await
        }
    };
    let token = second().await;
    press(token).await.expect("nothing moved");
    assert_eq!(*w.driver.pressed.lock(), ["AXButton (Delete) at 4"]);
    // A row arrives between the look and the click: another row's button is where this one was.
    let token = second().await;
    w.driver.rows.store(4, Ordering::SeqCst);
    assert!(press(token).await.is_err());
    // And between the approval and the click.
    let token = second().await;
    let (args, binding) =
        w.computer.preflight_act(&json!({"pid": 5151, "action": "click", "element_token": token}), None, false).await.expect("nothing moved yet");
    w.driver.rows.store(3, Ordering::SeqCst);
    assert!(w.computer.act(&args, Some(&binding), &Default::default(), None).await.is_err());
    assert_eq!(w.driver.pressed.lock().len(), 1);

    // Of two rows the first goes away: the one button that is left is the other row's, however unique it is now.
    let first = |token: String| format!("{}:2", token.split_once(':').expect("a token").0);
    for rows in [2, 1] {
        w.driver.rows.store(2, Ordering::SeqCst);
        let token = first(second().await);
        w.driver.rows.store(rows, Ordering::SeqCst);
        assert_eq!(press(token).await.is_ok(), rows == 2, "{rows} rows");
    }
    w.driver.rows.store(2, Ordering::SeqCst);
    let token = first(second().await);
    let (args, binding) =
        w.computer.preflight_act(&json!({"pid": 5151, "action": "click", "element_token": token}), None, false).await.expect("nothing moved yet");
    w.driver.rows.store(1, Ordering::SeqCst);
    assert!(w.computer.act(&args, Some(&binding), &Default::default(), None).await.is_err());
    assert_eq!(*w.driver.pressed.lock(), ["AXButton (Delete) at 4", "AXButton (Delete) at 2"]);
}

#[tokio::test]
async fn closing_stops_the_driver_and_the_gate() {
    let w = world(true);
    w.computer.close();
    assert!(w.driver.stopped.load(Ordering::SeqCst) >= 1);
    let _: Map = Map::new();
}

/// A screen that only says it has one display, and input that goes nowhere.
struct Glass;

impl Screen for Glass {
    fn platform(&self) -> String {
        "darwin".into()
    }
    fn displays(&self) -> BoxFuture<Result<Vec<Value>>> {
        Box::pin(async { Ok(vec![json!({"id": "1", "width": 1440, "height": 900, "primary": true})]) })
    }
    fn capture(&self, _display: &str, _max_width: u32, _quality: u8) -> BoxFuture<Result<Shot>> {
        Box::pin(async { Err(Error::new("no picture is taken here")) })
    }
    fn permissions(&self) -> Option<BoxFuture<Result<Value>>> {
        Some(Box::pin(async { Ok(json!({"screenRecording": true, "accessibility": true})) }))
    }
}

impl Injector for Glass {
    fn inject(&self, _request: Injection) -> BoxFuture<Result<()>> {
        Box::pin(async { Ok(()) })
    }
}

struct Looked {
    computer: Arc<ComputerUse>,
    view: Mutex<Option<Arc<NodeView>>>,
}

impl NodeHost for Looked {
    fn computer(&self) -> Arc<ComputerUse> {
        self.computer.clone()
    }
    fn enabled(&self) -> bool {
        true
    }
    fn paused(&self) -> bool {
        false
    }
    fn screen(&self) -> Option<Arc<dyn Screen>> {
        Some(Arc::new(Glass))
    }
    fn injector(&self) -> Option<Arc<dyn Injector>> {
        Some(Arc::new(Glass))
    }
    fn current(&self) -> Option<Arc<NodeView>> {
        self.view.lock().unwrap().clone()
    }
    fn set_current(&self, view: Option<Arc<NodeView>>) {
        *self.view.lock().unwrap() = view;
    }
}

/// What a paired computer's live view means here (`nodeHost.computerView`): the person's own tasks wait, and a takeover ends it.
#[tokio::test]
async fn a_paired_view_holds_the_display_until_a_takeover_ends_it() {
    let w = world(true);
    let host = Arc::new(Looked { computer: w.computer.clone(), view: Mutex::default() });
    let row = NodeRow { host: "other".into(), source_bot_id: "pip".into(), display: None };
    let (_view, shown) = begin_node_view(host.clone(), row, Signal::never()).await.expect("opened");
    assert_eq!(shown.at("display"), &Value::from("1"));

    let tools = w.tools();
    let refused = w.call(&tools["computer_apps"], json!({})).await.err().unwrap_or_else(|| panic!("viewed"));
    assert_eq!(refused.message(), "A paired live session owns this display.");

    w.computer.pause_and_drain().await;
    assert!(host.current().is_none(), "the view ended with the takeover");
}
