//! The calls the feature answers, asked the way the host asks them (through the registry), with the rest of the host replaced by spies.

mod common;

use std::{
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

use bk_base::{Error, Json, JsonMut, Result, Value, json};
use bk_core::{BoxFuture, Call, Caller, Host, Opening, Registry, Workspace};
use bk_prefs::{
    feature::{Setup, install},
    neighbours::{Alone, Neighbours},
};
use bk_state::Doc;
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

/// What the spies saw.
#[derive(Default)]
struct Spy {
    seen: Mutex<Vec<&'static str>>,
    busy: bool,
    closed_browsers: AtomicUsize,
}

impl Spy {
    fn note(&self, what: &'static str) {
        self.seen.lock().push(what);
    }
    fn saw(&self, what: &str) -> bool {
        self.seen.lock().contains(&what)
    }
}

impl Neighbours for Spy {
    fn computer_use_changed(&self, _ws: &Arc<Workspace>) {
        self.note("computer_use");
    }
    fn close_simulators(&self, _ws: &Arc<Workspace>) {
        self.note("simulators");
    }
    fn replies_changed(&self, _ws: &Arc<Workspace>) {
        self.note("replies");
    }
    fn native_browser_busy(&self) -> bool {
        self.busy
    }
    fn close_native_browser(&self, _ws: &Arc<Workspace>) {
        self.closed_browsers.fetch_add(1, Ordering::Relaxed);
    }
    fn refresh_background(&self) {
        self.note("refresh_background");
    }
    fn bots_changed(&self, _ws: &Arc<Workspace>) {
        self.note("bots");
    }
    fn check_decision_model(&self, _settings: &Value) -> Result<()> {
        self.note("decision_model");
        Ok(())
    }
}

/// A host that keeps the theme, can refuse what starts with the computer, and chooses the files it was given.
#[derive(Default)]
struct Window {
    theme: Mutex<String>,
    refuse_background: bool,
    save_to: Mutex<Option<PathBuf>>,
    open: Mutex<Option<PathBuf>>,
}

impl Host for Window {
    fn set_theme(&self, theme: &str) {
        *self.theme.lock() = theme.to_owned();
    }
    fn apply_background(&self, _setting: &Value) -> Result<()> {
        if self.refuse_background { Err(Error::new("Permission denied.")) } else { Ok(()) }
    }
    fn choose_save(&self, _options: Value) -> BoxFuture<Result<Option<PathBuf>>> {
        let path = self.save_to.lock().clone();
        Box::pin(async move { Ok(path) })
    }
    fn choose_open(&self, _options: Value) -> BoxFuture<Result<Option<Vec<PathBuf>>>> {
        let path = self.open.lock().clone();
        Box::pin(async move { Ok(path.map(|path| vec![path])) })
    }
}

struct World {
    ws: Arc<Workspace>,
    registry: Registry,
    host: Arc<Window>,
    spy: Arc<Spy>,
    dir: tempfile::TempDir,
}

fn world(spy: Spy, host: Window) -> World {
    let dir = tempfile::tempdir().expect("a temporary folder");
    let host = Arc::new(host);
    let ws =
        Workspace::open(Opening { dir: dir.path().join("data"), version: "test".into(), host: host.clone(), scrub: None, closing: CancellationToken::new() })
            .expect("a workspace");
    let spy = Arc::new(spy);
    let mut registry = Registry::default();
    install(&ws, &mut registry, Setup { neighbours: spy.clone(), native_browser_default: false, link_looks: json!({}) });
    // A workspace that was just made: the features bring its state up to date.
    for feature in ws.every_feature() {
        feature.migrate(&mut ws.write());
    }
    World { ws, registry, host, spy, dir }
}

impl World {
    async fn ask(&self, method: &str, args: Vec<Value>) -> Result<Value> {
        let call = Call { ws: self.ws.clone(), method: method.into(), args: args.into(), caller: Caller::local(), cancel: CancellationToken::new() };
        self.registry.dispatch(call).unwrap_or_else(|| panic!("{method} is not answered")).await
    }
}

#[tokio::test]
async fn preferences_change_the_state_and_reach_the_neighbours() {
    let w = world(Spy::default(), Window::default());
    w.ask("setPreferences", vec![json!({"computerUse": true})]).await.expect("saved");
    assert_eq!(w.ws.read().settings().at("computerUse"), &json!(true));
    assert!(w.spy.saw("computer_use"));
    for source in ["mail", "imessage"] {
        let sync = |choice: &str| vec![json!({"backgroundSync":{"mac":{source:choice}}})];
        assert!(w.ask("setPreferences", sync("allow")).await.is_err());
        w.ask("setPreferences", sync("deny")).await.expect("can withdraw background reads");
    }
    w.ask("setPreferences", vec![json!({"deviceSimulators": false, "repliesMax": 3})]).await.expect("saved");
    assert!(w.spy.saw("simulators") && w.spy.saw("replies"));
    w.ask("setPreferences", vec![json!({"appearance": {"theme": "dark"}})]).await.expect("saved");
    assert_eq!(*w.host.theme.lock(), w.ws.read().settings().at("appearance").text("theme").unwrap_or_default());
    // Which Home the window shows is kept once somebody chooses it, and only as one of the three.
    let home = || w.ws.read().settings().at("appearance").at("homeScreen").clone();
    assert_eq!(home(), Value::Null);
    w.ask("setPreferences", vec![json!({"appearance": {"homeScreen": "primary"}})]).await.expect("saved");
    assert_eq!(home(), json!("primary"));
    w.ask("setPreferences", vec![json!({"appearance": {"homeScreen": "bots"}})]).await.expect("saved");
    assert_eq!(home(), json!("bots"));
    assert!(w.ask("setPreferences", vec![json!({"appearance": {"homeScreen": "carousel"}})]).await.is_err());
    w.ask("setPreferences", vec![json!({"appearance": {"theme": "light"}})]).await.expect("saved");
    assert_eq!(home(), json!("bots"));
    // Turning computer use off turns live computer use off with it.
    w.ask("setPreferences", vec![json!({"computerUse": false})]).await.expect("saved");
    assert_eq!(w.ws.read().settings().at("realtimeComputerUse"), &json!(false));
}

#[tokio::test]
async fn live_computer_use_asks_for_what_it_needs() {
    let w = world(Spy::default(), Window::default());
    let said = w.ask("setPreferences", vec![json!({"realtimeComputerUse": true})]).await.expect_err("refused");
    assert_eq!(said.to_string(), "Turn on Computer use on this computer first.");
    w.ask("setPreferences", vec![json!({"computerUse": true})]).await.expect("saved");
    let said = w.ask("setPreferences", vec![json!({"realtimeComputerUse": true})]).await.expect_err("refused");
    assert_eq!(said.to_string(), "Choose a Decision model in Settings before turning on live computer use.");
    assert_eq!(w.ws.read().settings().at("realtimeComputerUse"), &json!(false));
}

#[tokio::test]
async fn a_background_the_system_refuses_goes_back() {
    let w = world(Spy::default(), Window { refuse_background: true, ..Window::default() });
    let before = w.ws.read().settings().at("background").clone();
    let said = w.ask("setPreferences", vec![json!({"background": {"runAtStartup": true}})]).await.expect_err("refused");
    assert_eq!(said.to_string(), "This computer wouldn't change what starts with it. Permission denied.");
    assert_eq!(w.ws.read().settings().at("background"), &before);
    assert!(w.spy.saw("refresh_background"));
}

#[tokio::test]
async fn the_native_browser_is_not_moved_while_it_is_busy() {
    let w = world(Spy { busy: true, ..Spy::default() }, Window::default());
    w.ask("setPreferences", vec![json!({"nativeBrowser": true})]).await.expect("saved");
    let said = w.ask("setPreferences", vec![json!({"nativeBrowserDisplay": "headless"})]).await.expect_err("refused");
    assert_eq!(said.to_string(), "Finish the current browser handoff or checkout before changing its display or profile.");
    // Turning it off is allowed, and closes it.
    w.ask("setPreferences", vec![json!({"nativeBrowser": false})]).await.expect("saved");
    assert_eq!(w.spy.closed_browsers.load(Ordering::Relaxed), 1);
}

#[tokio::test]
async fn settings_are_shown_with_the_harness_that_is_used() {
    let w = world(Spy::default(), Window::default());
    let shown = w.registry.shown();
    let settings = shown.iter().find(|shown| shown.name == "settings").expect("the settings field");
    let made = (settings.make)(&w.ws, &w.ws.read());
    assert_eq!(made.at("realtimeComputerUse"), &json!(false));
    assert_eq!((made.at("harness"), made.at("harnessEngine"), made.at("harnessOptions")), (&json!("botkins"), &json!("botkins"), &json!(["botkins"])));
}

/// The dock over other apps: a change names only what changes, and a wrong one saves nothing.
#[tokio::test]
async fn the_dock_is_kept_like_the_computers_other_settings() {
    let w = world(Spy::default(), Window::default());
    let dock = || w.ws.read().settings().at("dock").clone();
    w.ask("setPreferences", vec![json!({"dock": {"enabled": true, "style": "roster"}})]).await.expect("saved");
    assert_eq!(dock(), json!({"enabled": true, "style": "roster", "place": "top", "along": 0.5, "spot": null, "display": null}));
    w.ask("setPreferences", vec![json!({"dock": {"along": 0.25}})]).await.expect("saved");
    // Never the bottom center, where the system's own Dock is. What came with it isn't saved either.
    let refused = w.ask("setPreferences", vec![json!({"foldTools": false, "dock": {"place": "bottom"}})]).await.expect_err("refused");
    assert_eq!(refused.message(), "Choose where the dock sits: top, left, right, bottom left or bottom right.");
    assert_eq!((dock().at("along"), dock().at("place")), (&json!(0.25), &json!("top")));
    assert_ne!(w.ws.read().settings().at("foldTools"), &json!(false));
}

/// An app from before offers harnesses, and may send any of them, or one that is long gone.
#[tokio::test]
async fn a_harness_that_an_older_app_sends_is_heard_and_changes_nothing() {
    let w = world(Spy::default(), Window::default());
    // What an earlier version saved stays: it goes on with it when the person goes back.
    w.ws.write().settings_mut().put("harness", "pi");
    w.ws.write().settings_mut().put("harnessPicked", true);
    let before = w.ws.read().settings().clone();
    for value in [json!("botkins"), json!("pi"), json!("provider"), json!("copilot"), json!("omp"), json!("elsewhere"), json!(5), Value::Null] {
        w.ask("setPreferences", vec![json!({"harness": value})]).await.expect("a harmless answer");
        w.ask("setPreferences", vec![json!({"harnessEngine": value})]).await.expect("a harmless answer");
    }
    for engine in ["legacy", "standard", "next"] {
        w.ask("setPreferences", vec![json!({"harnessEngine": engine})]).await.expect("a harmless answer");
    }
    assert_eq!(w.ws.read().settings(), &before);
    // What comes with it is saved.
    w.ask("setPreferences", vec![json!({"harness": "copilot", "foldTools": false})]).await.expect("saved");
    assert_eq!(w.ws.read().settings().at("foldTools"), &json!(false));
    assert_eq!(w.ws.read().settings().at("harness"), &json!("pi"));
}

#[tokio::test]
async fn bots_are_added_duplicated_and_deleted() {
    let w = world(Spy::default(), Window::default());
    let id = w.ask("addBot", vec![json!({"name": "Scout", "role": "Researcher", "instructions": "Look things up."})]).await.expect("added");
    let id = id.as_str().expect("an id").to_owned();
    assert_eq!(w.ws.read().bot(&id).map(|bot| bot.name.clone()).as_deref(), Some("Scout"));
    let copy = w.ask("duplicateBot", vec![json!(id)]).await.expect("duplicated");
    let copy = copy.as_str().expect("an id").to_owned();
    assert_ne!(copy, id);
    assert!(w.ws.read().bot(&copy).is_some());
    w.ask("renameChat", vec![json!("nope"), json!("x")]).await.expect_err("an unknown chat");
    w.ask("deleteBot", vec![json!(copy)]).await.expect("deleted");
    assert!(w.ws.read().bot(&copy).is_none());
    let said = w.ask("updateBot", vec![json!("missing"), json!({"name": "x"})]).await.expect_err("unknown");
    assert_eq!(said.to_string(), "Unknown bot");
    w.ask("updateBot", vec![json!(id), json!({"name": "Scout 2"})]).await.expect("updated");
    assert_eq!(w.ws.read().bot(&id).map(|bot| bot.name.clone()).as_deref(), Some("Scout 2"));
    assert!(w.spy.saw("bots"));
}

#[tokio::test]
async fn a_bot_with_routines_is_refused_where_there_are_none() {
    let dir = tempfile::tempdir().expect("a folder");
    let ws = Workspace::open(Opening {
        dir: dir.path().join("data"),
        version: "test".into(),
        host: Arc::new(Window::default()),
        scrub: None,
        closing: CancellationToken::new(),
    })
    .expect("a workspace");
    let mut registry = Registry::default();
    install(&ws, &mut registry, Setup { neighbours: Arc::new(Alone), native_browser_default: false, link_looks: json!({}) });
    let call = |method: &str, args: Vec<Value>| Call {
        ws: ws.clone(),
        method: method.into(),
        args: args.into(),
        caller: Caller::local(),
        cancel: CancellationToken::new(),
    };
    let routine = json!({"name": "Friday notes", "instructions": "Write up the week.", "cadence": {"kind": "daily", "time": "09:00"}});
    let said = registry
        .dispatch(call("addBot", vec![json!({"name": "Planner", "role": "Planner", "instructions": "Plan.", "bundle": {"routines": [routine]}})]))
        .expect("answered")
        .await
        .expect_err("refused");
    assert_eq!(said.to_string(), "Routines are not available.");
    assert!(ws.read().bots().is_empty());
}

#[tokio::test]
async fn templates_are_kept_exported_and_imported() {
    let w = world(Spy::default(), Window::default());
    let bot = w.ask("addBot", vec![json!({"name": "Scout", "role": "Researcher", "instructions": "Look things up."})]).await.expect("added");
    let template = w.ask("saveTemplate", vec![bot.clone(), json!("My template")]).await.expect("saved");
    let template = template.as_str().expect("an id").to_owned();
    w.ask("renameTemplate", vec![json!(template), json!("Renamed")]).await.expect("renamed");
    let text = w.ask("exportTemplateText", vec![json!({"templateId": template})]).await.expect("exported");
    assert!(text.text("text").is_some_and(|text| text.contains("Renamed")));
    // To a file the person chooses.
    let path = w.dir.path().join("out.json");
    *w.host.save_to.lock() = Some(path.clone());
    assert_eq!(w.ask("exportTemplate", vec![json!({"templateId": template})]).await.expect("saved"), json!(true));
    assert!(std::fs::read_to_string(&path).expect("the file").contains("Renamed"));
    // A cancelled dialog changes nothing.
    *w.host.save_to.lock() = None;
    assert_eq!(w.ask("exportTemplate", vec![json!({"templateId": template})]).await.expect("cancelled"), json!(false));
    // And back in from that file.
    *w.host.open.lock() = Some(path);
    let imported = w.ask("importTemplate", vec![]).await.expect("imported");
    assert!(imported.is_string());
    w.ask("deleteTemplate", vec![json!(template)]).await.expect("deleted");
    let said = w.ask("renameTemplate", vec![json!(template), json!("x")]).await.expect_err("gone");
    assert!(!said.to_string().is_empty());
}

#[tokio::test]
async fn sections_and_chats_through_the_registry() {
    let w = world(Spy::default(), Window::default());
    let bot = w.ask("addBot", vec![json!({"name": "Scout", "role": "Researcher", "instructions": "Look things up."})]).await.expect("added");
    let section = w.ask("addSection", vec![json!("Work")]).await.expect("added");
    assert!(section.is_string());
    w.ask("renameSection", vec![section.clone(), json!("Home")]).await.expect("renamed");
    w.ask("orderSections", vec![json!([section])]).await.expect("ordered");
    w.ask("deleteSection", vec![section]).await.expect("deleted");
    let chat = w.ask("mainChat", vec![bot.clone()]).await.expect("a main chat");
    let chat = chat.as_str().expect("an id").to_owned();
    let said = w.ask("renameChat", vec![json!(chat), json!("Daily")]).await.expect_err("the Main chat keeps its name");
    assert_eq!(said.to_string(), "Main chat keeps its name.");
    let other = bk_state::Chat::from_map(json!({"id": "c2", "botId": bot.as_str().unwrap_or_default(), "time": 1}).as_object().cloned().unwrap_or_default());
    w.ws.write().push_chat(other);
    w.ask("renameChat", vec![json!("c2"), json!("Daily")]).await.expect("renamed");
    assert_eq!(w.ws.read().chat("c2").and_then(|chat| chat.title.clone()).as_deref(), Some("Daily"));
    w.ask("setChatFlags", vec![json!("c2"), json!({"pinned": true})]).await.expect("pinned");
    assert_eq!(w.ws.read().chat("c2").and_then(|chat| chat.pinned), Some(true));
    w.ask("markChatsRead", vec![json!(["c2"])]).await.expect("read");
    let said = w.ask("setChatFlags", vec![json!("missing"), json!({"pinned": true})]).await.expect_err("unknown");
    assert_eq!(said.to_string(), "Unknown chat");
}

#[tokio::test]
async fn a_new_workspace_is_made_by_the_feature() {
    let w = world(Spy::default(), Window::default());
    let feature = w.ws.every_feature().into_iter().next().expect("the feature");
    feature.migrate(&mut w.ws.write());
    assert!(w.ws.read().settings().is_object());
    // The same again changes nothing.
    let once = w.ws.read().settings().clone();
    feature.migrate(&mut w.ws.write());
    assert_eq!(w.ws.read().settings(), &once);
}
