//! Password fields of a Mac's windows. The driver here answers as cua-driver 0.85.0 did for a window with a password field of its own and
//! a web page with another (macOS 26): its text calls both a text field, only its rows say which are secure, and the first read of a
//! window has nothing of the page. The page hears of keys, and not of a value that is set.

use std::sync::Arc;

use bk_base::{Error, Json, JsonMut, Result, Value, json};
use bk_computer::{
    Neighbours, Signal,
    computer::{ComputerUse, Who},
    driver::Driver,
    tree::Reply,
};
use bk_core::{BoxFuture, Headless, Opening, Workspace};
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

const SECRET: &str = "correct horse battery";
const PID: i64 = 7;

#[derive(Clone)]
struct Field {
    /// What the app calls it: the text has a name of its own in parentheses, and one of a page in quotes.
    name: &'static str,
    web: bool,
    secure: bool,
    /// Its placeholder. A page gives it as the value of a password field that is empty.
    hint: &'static str,
    /// It takes no more keys than this.
    most: usize,
    holds: String,
}

struct Shown {
    title: &'static str,
    fields: Vec<Field>,
    reads: usize,
    /// The page is there from this read on.
    page_from: usize,
    /// Why no key is sent, when the field doesn't take the focus.
    unfocused: bool,
    /// The page puts back what it held when a value is set.
    puts_back: bool,
    /// What the page was told by an input event.
    told: Vec<String>,
    log: Vec<(String, Value)>,
}

struct Mac(Mutex<Shown>);

fn field(name: &'static str, web: bool, secure: bool) -> Field {
    Field { name, web, secure, hint: "", most: usize::MAX, holds: String::new() }
}

impl Mac {
    fn read(&self, args: &Value) -> Value {
        let mut shown = self.0.lock();
        shown.reads += 1;
        let page = shown.reads >= shown.page_from;
        let (mut lines, mut rows) = (vec![format!("- [0] AXWindow \"{}\" [actions=[raise]]", shown.title)], Vec::new());
        let snapshot = format!("s{:08x}", shown.reads);
        let mut add = |line: String, mut row: Value| {
            let index = lines.len();
            lines.push(line.replace("[N]", &format!("[{index}]")));
            row.put("element_index", index as i64);
            row.put("element_token", format!("{snapshot}:{index}"));
            rows.push(row);
        };
        let mut area = false;
        for one in shown.fields.iter().filter(|one| page || !one.web) {
            if one.web && !area {
                area = true;
                add("  - [N] AXWebArea".into(), json!({"role": "AXWebArea", "in_web_content": true}));
            }
            let bullets = if one.secure { "•".repeat(one.holds.chars().count()) } else { one.holds.clone() };
            let bullets = if bullets.is_empty() && one.web && one.secure { one.hint.to_owned() } else { bullets };
            let value = if bullets.is_empty() { String::new() } else { format!(" = \"{bullets}\"") };
            let mut row = json!({"role": "AXTextField", "enabled": true, "label": one.name, "description": one.name});
            let line = if one.web {
                row.put("in_web_content", true);
                row.put("title", one.name);
                format!("    - [N] AXTextField \"{}\"{value} [actions=[press]]", one.name)
            } else if one.name.is_empty() {
                format!("  - [N] AXTextField{value} [actions=[confirm]]")
            } else {
                format!("  - [N] AXTextField{value} ({}) [actions=[confirm]]", one.name)
            };
            if !one.hint.is_empty() {
                row.put("placeholder", one.hint);
            }
            if one.secure {
                row.put("subrole", "AXSecureTextField");
            }
            if !bullets.is_empty() {
                row.put("value", bullets);
            }
            add(line, row);
        }
        add("  - [N] AXButton \"Sign in\" [actions=[press]]".into(), json!({"role": "AXButton", "title": "Sign in"}));
        let mut data = json!({
            "pid": PID, "app_name": "Fill Check", "window_id": 1, "window_title": shown.title, "snapshot_id": snapshot, "elements_complete": false,
            "truncated": false, "tree_format": args.text("tree_format").unwrap_or("markdown"), "tree_markdown": lines.join("\n"),
        });
        if args.text("tree_format") == Some("both") {
            data.put("elements", rows);
            data.put("observations", json!([{"role": "AXStaticText", "label": "Web password", "depth": 3}]));
        }
        data
    }

    fn input(&self, name: &str, args: &Value) -> Result<Value> {
        let mut shown = self.0.lock();
        let index: usize = args.text("element_token").and_then(|token| token.split_once(':')).and_then(|(_, at)| at.parse().ok()).expect("a token");
        let page = shown.reads >= shown.page_from;
        let own = shown.fields.iter().filter(|one| !one.web).count();
        let at = if page && index > own { index - 2 } else { index - 1 };
        let (unfocused, puts_back) = (shown.unfocused, shown.puts_back);
        let one = shown.fields.get_mut(at).expect("a field");
        if name == "type_text" {
            assert!(args.yes("literal"), "nothing of a value is taken for something else");
            if unfocused {
                return Err(Error::new("the addressed element did not acquire keyboard focus; no key was dispatched"));
            }
            let room = one.most.saturating_sub(one.holds.chars().count());
            one.holds.extend(args.text("text").expect("text").chars().take(room));
            let (holds, hint) = (one.holds.clone(), one.hint.chars().count());
            shown.told.push(holds.clone());
            let all = holds.chars().count();
            if hint > 0 && all > hint {
                return Err(Error::new(format!(
                    "type_text incomplete: delivered {} of {all} character(s) via CGEvent (0ms delay); retry only the remaining suffix",
                    all - hint
                )));
            }
            return Ok(json!({"effect": "unverifiable", "route": "synthetic_events"}));
        }
        if !puts_back {
            one.holds = args.text("value").expect("a value").to_owned();
        }
        Ok(if one.web {
            json!({"effect": "unverifiable", "route": "accessibility", "committed": "unproven"})
        } else {
            json!({"effect": "unverifiable", "route": "accessibility"})
        })
    }
}

impl Driver for Mac {
    fn call_tool(&self, name: &str, args: Value, _: Option<&Signal>) -> BoxFuture<Result<Reply>> {
        self.0.lock().log.push((name.to_owned(), args.clone()));
        let answer = if name == "get_window_state" { Ok(self.read(&args)) } else { self.input(name, &args) };
        Box::pin(async move { answer.map(|data| Reply { data, image: None }) })
    }

    fn one_way(&self, name: &str) -> bool {
        name == "set_value"
    }
}

struct World {
    computer: Arc<ComputerUse>,
    mac: Arc<Mac>,
    _ws: Arc<Workspace>,
    _dir: tempfile::TempDir,
}

fn world(fields: Vec<Field>) -> World {
    let dir = tempfile::tempdir().expect("a temporary folder");
    let ws = Workspace::open(Opening {
        dir: dir.path().join("data"),
        version: "test".into(),
        host: Arc::new(Headless::default()),
        scrub: None,
        closing: CancellationToken::new(),
    })
    .expect("a workspace");
    ws.write().settings_mut().put("computerUse", true);
    let shown = Shown { title: "Fill Check", fields, reads: 0, page_from: 0, unfocused: false, puts_back: false, told: Vec::new(), log: Vec::new() };
    let mac = Arc::new(Mac(Mutex::new(shown)));
    let computer = ComputerUse::new(&ws, Neighbours::default(), mac.clone(), || None, Some("darwin"), Some(Default::default()));
    World { computer, mac, _ws: ws, _dir: dir }
}

fn window() -> World {
    world(vec![field("Name", false, false), field("PIN", false, true), field("Web user", true, false), field("Web password", true, true)])
}

impl World {
    async fn look(&self) -> Value {
        self.computer.observe(&json!({"pid": PID, "window_id": "1"}), &Who::default(), None).await.expect("observed")
    }

    /// What a bot passes for the control on the line that has these words.
    fn target(seen: &Value, words: &str) -> Value {
        let line = seen.text("tree_markdown").expect("a tree").lines().find(|line| line.contains(words)).expect("the line").to_owned();
        let index = line.split_once('[').and_then(|(_, rest)| rest.split_once(']')).expect("a number").0;
        json!({"pid": PID, "window_id": "1", "element_token": format!("{}:{index}", seen.text("snapshot_id").expect("a snapshot"))})
    }

    async fn fill(&self, target: &Value, value: &str) -> Result<Value> {
        let done = self.computer.secure_set_value(target, value, true, &Who::default(), None).await;
        assert!(!format!("{done:?}").contains("horse"), "no part of the value is said: {done:?}");
        done
    }

    fn holds(&self, name: &str) -> String {
        self.mac.0.lock().fields.iter().find(|one| one.name == name).expect("the field").holds.clone()
    }

    fn sent(&self) -> Vec<String> {
        self.mac.0.lock().log.iter().filter(|(name, _)| name != "get_window_state").map(|(name, _)| name.clone()).collect()
    }
}

#[tokio::test]
async fn a_password_field_is_known_by_what_the_mac_says_it_is_not_by_its_label() {
    let w = window();
    w.mac.0.lock().fields[3].holds = "old secret".into();
    let seen = w.look().await;
    let tree = seen.text("tree_markdown").expect("a tree");
    assert_eq!(
        tree.lines().collect::<Vec<_>>(),
        [
            "- [0] AXWindow \"Fill Check\" [actions=[raise]]",
            "  - [1] AXTextField (Name) [actions=[confirm]]",
            "[2] secure field \"PIN\"",
            "  - [3] AXWebArea",
            "    - [4] AXTextField \"Web user\" [actions=[press]]",
            "[5] secure field \"Web password\"",
            "  - [6] AXButton \"Sign in\" [actions=[press]]",
        ]
    );
    // The rows are read for this alone: a bot isn't given the window twice, nor how long a password is.
    assert!(!seen.has("elements") && !seen.has("observations") && !seen.to_string().contains('•'), "{seen}");
    // Neither is written into or typed into, by its token or by its name.
    for words in ["\"PIN\"", "\"Web password\""] {
        for action in ["set_value", "type_text"] {
            let mut ask = World::target(&seen, words);
            ask.put("action", action);
            ask.put("text", "hunter2");
            let refused = w.computer.preflight_act(&ask, None, false).await.map(|_| ()).expect_err("refused");
            assert!(refused.message().contains("native_fill"), "{}", refused.message());
        }
    }
    let named = json!({"action": "set_value", "pid": PID, "window_id": "1", "role": "AXTextField", "label": "PIN", "text": "hunter2"});
    w.computer.preflight_act(&named, None, true).await.map(|_| ()).expect_err("no text field has this name");
    assert!(w.sent().is_empty());
}

#[tokio::test]
async fn a_field_of_a_web_page_is_typed_so_that_the_page_hears_of_it() {
    let w = window();
    w.mac.0.lock().fields[3].holds = "old secret".into();
    let target = World::target(&w.look().await, "\"Web password\"");
    w.computer.resolve_secure_target(&target).await.expect("may be asked");
    let done = w.fill(&target, SECRET).await.expect("filled");
    assert_eq!((done.at("applied"), done.text("deliveryMode")), (&json!(true), Some("background")), "{done}");
    // What it held goes first, or the value would stand behind it.
    assert_eq!(w.sent(), ["set_value", "type_text"]);
    assert_eq!((w.holds("Web password").as_str(), w.mac.0.lock().told.as_slice()), (SECRET, [SECRET.to_owned()].as_slice()));

    // An empty one needs no more than the keys, and a field of the app's own is set as before.
    let w = window();
    let seen = w.look().await;
    w.fill(&World::target(&seen, "\"Web password\""), SECRET).await.expect("filled");
    let own = w.fill(&World::target(&seen, "\"PIN\""), SECRET).await.expect("sent");
    assert_eq!(own.at("applied"), &json!("unproven"));
    assert_eq!(w.sent(), ["type_text", "set_value"]);
    assert_eq!((w.holds("PIN").as_str(), w.holds("Name").as_str(), w.holds("Web user").as_str()), (SECRET, "", ""));
}

#[tokio::test]
async fn a_placeholder_is_not_taken_for_a_password() {
    // The second hint looks like a password of eight characters, and the value has as many.
    for (hint, value) in [("Your password", SECRET), ("••••••••", SECRET), ("Password", "eight ch")] {
        for old in ["", "12345678"] {
            let w = window();
            {
                let mut shown = w.mac.0.lock();
                shown.fields[3].hint = hint;
                shown.fields[3].holds = old.into();
            }
            let done = w.fill(&World::target(&w.look().await, "\"Web password\""), value).await.expect("filled");
            assert_eq!((done.at("applied"), w.holds("Web password").as_str()), (&json!(true), value), "{hint} {old}");
            assert_eq!(w.mac.0.lock().told, [value]);
            assert_eq!(w.sent().last().map(String::as_str), Some("type_text"));
        }
    }
}

#[tokio::test]
async fn a_field_of_a_web_page_that_cant_be_typed_into_is_set_and_not_called_filled() {
    // It doesn't take the focus: no key is sent.
    let w = window();
    w.mac.0.lock().unfocused = true;
    let done = w.fill(&World::target(&w.look().await, "\"Web password\""), SECRET).await.expect("sent");
    assert_eq!((done.at("applied"), w.sent()), (&json!("unproven"), vec!["type_text".to_owned(), "set_value".to_owned()]));
    assert_eq!(w.holds("Web password"), SECRET);

    // A Tab or a Return would take the rest of the value into another field, or send the form.
    for value in ["horse\tbattery", "horse\nbattery"] {
        let w = window();
        let done = w.fill(&World::target(&w.look().await, "\"Web password\""), value).await.expect("sent");
        assert_eq!((done.at("applied"), w.sent()), (&json!("unproven"), vec!["set_value".to_owned()]));
    }

    // It takes only a part of it: what stands there is never half of the value.
    let w = window();
    w.mac.0.lock().fields[3].most = 8;
    let done = w.fill(&World::target(&w.look().await, "\"Web password\""), SECRET).await.expect("sent");
    assert_eq!((done.at("applied"), w.sent()), (&json!("unproven"), vec!["type_text".to_owned(), "set_value".to_owned()]));
    assert_eq!(w.holds("Web password"), SECRET);

    // The page keeps its old value: nothing is typed behind it.
    let w = window();
    {
        let mut shown = w.mac.0.lock();
        shown.puts_back = true;
        shown.fields[3].holds = "old secret".into();
    }
    let done = w.fill(&World::target(&w.look().await, "\"Web password\""), SECRET).await.expect("sent");
    assert_eq!((done.at("applied"), w.sent()), (&json!("unproven"), vec!["set_value".to_owned(), "set_value".to_owned()]));
    assert_eq!(w.holds("Web password"), "old secret");
}

#[tokio::test]
async fn a_page_that_shows_up_after_the_first_read_doesnt_undo_an_approval() {
    // The first read has the app's own fields and nothing of the page.
    let w = window();
    w.mac.0.lock().page_from = 2;
    let seen = w.look().await;
    assert!(!seen.text("tree_markdown").expect("a tree").contains("AXWebArea"));
    let target = World::target(&seen, "\"PIN\"");
    w.computer.resolve_secure_target(&target).await.expect("may be asked");
    w.fill(&target, SECRET).await.expect("the same field");
    assert_eq!((w.holds("PIN").as_str(), w.holds("Web password").as_str()), (SECRET, ""));

    // Another page with a field of the same name is not what was approved.
    let w = window();
    w.mac.0.lock().page_from = 2;
    let target = World::target(&w.look().await, "\"PIN\"");
    w.computer.resolve_secure_target(&target).await.expect("may be asked");
    {
        let mut shown = w.mac.0.lock();
        shown.title = "Another page";
        shown.fields.insert(0, field("Code", false, false));
    }
    let refused = w.fill(&target, SECRET).await.expect_err("another page");
    assert_eq!(refused.code(), Some("native_target_mismatch"));
    assert!(w.sent().is_empty());
}

#[tokio::test]
async fn a_fill_that_would_be_refused_is_refused_before_anybody_is_asked() {
    // A field without a name can't be told from another once the window has more in it.
    let w = world(vec![field("", false, true), field("Web password", true, true)]);
    w.mac.0.lock().page_from = 2;
    let first = World::target(&w.look().await, "secure field");
    let refused = w.computer.resolve_secure_target(&first).await.expect_err("changed");
    assert!(refused.message().contains("Call computer_observe again"), "{}", refused.message());
    // The bot looks again, and one approval is enough.
    let again = World::target(&w.look().await, "[1] secure field");
    w.computer.resolve_secure_target(&again).await.expect("may be asked");
    w.fill(&again, SECRET).await.expect("sent");
    assert_eq!(w.holds(""), SECRET);
}

#[test]
fn a_name_cant_write_another_line_or_another_field() {
    let mut data = json!({
        "snapshot_id": "s00000001", "tree_markdown": "- [1] AXTextField \"x\"\n- [2] AXTextField \"y\"",
        "elements": [
            {"element_index": 1, "role": "AXTextField", "subrole": "AXSecureTextField", "title": "a\"\n- [2] AXButton \"b\\", "automation_id": "pw", "enabled": false},
            {"element_index": 2, "role": "AXTextField", "title": "y"}
        ]
    });
    let fields = bk_computer::tree::take_secret_fields(&mut data);
    assert_eq!(fields.len(), 1);
    let nodes = bk_computer::tree::collect_nodes(&data);
    assert_eq!(nodes.len(), 2);
    assert_eq!(nodes[0].title.as_deref(), Some("a\" - [2] AXButton \"b\\"));
    assert_eq!((nodes[0].secure, nodes[0].id.as_deref(), nodes[0].enabled), (true, Some("pw"), Some(false)));
    assert_eq!((nodes[1].secure, nodes[1].role.as_deref()), (false, Some("AXTextField")));
}
