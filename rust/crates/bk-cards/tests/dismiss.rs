//! Closing a card that waits for an answer, with the control the apps put on it (`bk_cards::dismiss`).

use std::path::Path;
use std::sync::Arc;

use bk_a2ui::decisions::pending_a2ui_decisions;
use bk_base::{Error, Json, Map, Result, Value, json};
use bk_cards::a2ui_host::{A2ui, ApplyExtra, Who};
use bk_cards::dismiss::{CONTROL, told};
use bk_cards::seams::{Seams, Workflows};
use bk_cards::surfaces;
use bk_core::{Engine, Headless, Opening, Sent, Workspace};
use bk_state::{Bot, Chat, Message, Run};
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

/// Counts the turns that are started.
#[derive(Default)]
struct Turns(Mutex<Vec<String>>);

impl Engine for Turns {
    fn submit(&self, _ws: &Arc<Workspace>, _chat: &str, text: &str, _options: Map) -> Result<Sent> {
        self.0.lock().push(text.to_owned());
        Ok(Sent::default())
    }
}

/// One workflow run that waits, and what it was answered.
struct Flow {
    status: Mutex<&'static str>,
    decided: Mutex<Vec<String>>,
}

impl Workflows for Flow {
    fn available(&self) -> bool {
        true
    }
    fn find_run(&self, _ws: &Arc<Workspace>, id: &str) -> Option<Value> {
        Some(json!({"id": id, "status": *self.status.lock(), "pendingApproval": {"nodeId": "gate"}}))
    }
    fn respond_approval(&self, _ws: &Arc<Workspace>, run: &str, node: Option<&str>, decision: &str, note: &str) -> Result<()> {
        if *self.status.lock() != "waiting_approval" {
            return Err(Error::new("This run is not waiting for approval."));
        }
        *self.status.lock() = "cancelled";
        self.decided.lock().push(format!("{run}/{}: {decision} {note}", node.unwrap_or_default()));
        Ok(())
    }
}

struct World {
    ws: Arc<Workspace>,
    cards: A2ui,
    turns: Arc<Turns>,
    flow: Arc<Flow>,
}

fn open(dir: &Path) -> World {
    let opening = Opening { dir: dir.into(), version: "test".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() };
    let ws = Workspace::open(opening).expect("a workspace");
    let turns = Arc::new(Turns::default());
    ws.put_engine(turns.clone());
    ws.set_team(json!({"people": [{"id": "mia", "name": "Mia", "role": "collaborator"}]}));
    let flow = Arc::new(Flow { status: Mutex::new("waiting_approval"), decided: Mutex::default() });
    let cards = A2ui::new(Seams { workflows: Some(flow.clone()), ..Seams::default() });
    World { ws, cards, turns, flow }
}

/// A chat of Ada's whose last reply holds these cards.
fn world(dir: &Path, cards: Vec<Value>) -> World {
    let world = open(dir);
    let mut state = world.ws.write();
    for id in ["ada", "bo"] {
        state.bots_mut().push(Bot { id: id.into(), name: id.into(), ..Bot::default() });
    }
    let mut message = Message { role: "assistant".into(), text: Some("Here.".into()), time: Some(6), ..Message::default() };
    message.extra.insert("a2uiSurfaces".into(), Value::Array(cards));
    let mut chat = Chat { id: "c".into(), bot_id: "ada".into(), title: Some("Talk".into()), time: 1, ..Chat::default() };
    chat.messages.push(message);
    state.push_chat(chat);
    drop(state);
    world
}

impl World {
    fn act(&self, card: &str, source: &str, name: &str, actor: &str) -> Result<Value> {
        self.cards.action(&self.ws, "c", &json!({"surfaceId": card, "sourceComponentId": source, "name": name}), actor).map(|done| done.answer)
    }
    fn close(&self, card: &str) -> Value {
        self.act(card, CONTROL, "dismiss", "owner").expect("a card that is closed")
    }
    fn card(&self, id: &str) -> Value {
        let state = self.ws.read();
        surfaces::find(&state, state.chat("c").expect("the chat"), id).expect("the card").surface
    }
    fn waits(&self, id: &str) -> bool {
        !pending_a2ui_decisions(&self.card(id), None).is_empty()
    }
    fn sent(&self) -> usize {
        self.turns.0.lock().len()
    }
}

fn card(id: &str, more: Value, components: Value) -> Value {
    let mut card = json!({"surfaceId": id, "version": "1.0", "ownerBotId": "ada", "createdAt": 5, "updatedAt": 5, "dataModel": {}, "components": components});
    card.as_object_mut().expect("an object").extend(more.as_object().expect("an object").clone());
    card
}

fn event(name: &str) -> Value {
    json!({"event": {"name": name}})
}

fn question(id: &str) -> Value {
    card(
        id,
        json!({}),
        json!([{"id": "root", "component": "QuestionCard", "questions": [{"id": "q", "prompt": "Which color?", "options": [{"id": "r", "label": "Red"}, {"id": "b", "label": "Blue"}]}]}]),
    )
}

fn form(id: &str) -> Value {
    card(
        id,
        json!({"sendDataModel": true}),
        json!([
            {"id": "root", "component": "Column", "children": ["title", "name", "send"]},
            {"id": "title", "component": "Text", "variant": "h3", "text": "Your details"},
            {"id": "name", "component": "TextField", "label": "Name", "value": {"@path": "/name"}},
            {"id": "send", "component": "Button", "child": "word", "action": event("send_details")},
            {"id": "word", "component": "Text", "text": "Send"},
        ]),
    )
}

fn approval(id: &str, more: Value) -> Value {
    card(id, more, json!([{"id": "root", "component": "ApprovalCard", "title": "Send the invoice", "approveAction": event("approve")}]))
}

fn choice(id: &str) -> Value {
    card(
        id,
        json!({}),
        json!([{"id": "root", "component": "ActionRow", "title": "Move the call?", "actions": [{"id": "move", "label": "Move it", "action": event("move_call")}]}]),
    )
}

/// A picker that asks for nothing by itself, so it never waited in Inbox.
fn picker(id: &str) -> Value {
    card(
        id,
        json!({}),
        json!([{"id": "root", "component": "SlotGrid", "title": "Pick a time", "days": [{"label": "Mon", "slots": [{"id": "s", "label": "9:00"}]}], "action": event("book_slot")}]),
    )
}

#[tokio::test(flavor = "multi_thread")]
async fn every_kind_of_card_is_closed_for_good_and_its_bot_hears_once() {
    let dir = tempfile::tempdir().unwrap();
    let kinds = [question("question"), form("form"), approval("approval", json!({})), choice("choice"), picker("picker")];
    let ids = ["question", "form", "approval", "choice", "picker"];
    {
        let world = world(dir.path(), kinds.to_vec());
        for id in ids {
            assert_eq!(world.waits(id), id != "picker", "{id}");
            let done = world.close(id);
            assert_eq!((done.text("state"), done.at("idempotent")), (Some("dismissed"), &json!(false)), "{id}");
            // A second device presses it too.
            assert_eq!(world.close(id).at("idempotent"), &json!(true), "{id}");
            assert!(!world.waits(id), "{id}");
        }
        assert_eq!(world.sent(), 0, "closing a card starts no turn");
        world.ws.store().flush().await.unwrap();
    }
    let world = open(dir.path());
    for id in ids {
        assert_eq!(world.card(id).text("state"), Some("dismissed"), "{id} after a restart");
        assert_eq!(world.card(id).yes("declined"), id == "approval", "{id}");
        // An answer that comes late, from a phone that was offline, isn't one.
        assert_eq!(world.act(id, "root", "approve", "owner").unwrap_err().message(), "This surface has already been dismissed.");
    }
    assert_eq!(told(&world.ws, "bo", "c"), "", "another bot isn't told of them");
    let said = told(&world.ws, "ada", "c");
    assert!(said.starts_with("\n\n[Botkins cards] The person closed these cards of yours without answering. A declined card is a no."), "{said}");
    let list: Value = serde_json::from_str(said.lines().last().unwrap()).unwrap();
    let list: Vec<(&str, &str)> = list.as_array().unwrap().iter().map(|card| (card.text("title").unwrap(), card.text("closed").unwrap())).collect();
    assert_eq!(list.iter().map(|(_, closed)| *closed).collect::<Vec<_>>(), ["dismissed", "dismissed", "declined", "dismissed", "dismissed"]);
    assert!(list[0].0.contains("Which color?") && list[1].0.contains("Your details") && list[2].0.contains("Send the invoice"), "{list:?}");
    assert_eq!(told(&world.ws, "ada", "c"), "", "once");
    assert_eq!(world.sent(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn what_was_typed_goes_nowhere() {
    let dir = tempfile::tempdir().unwrap();
    let world = world(dir.path(), vec![form("form")]);
    let payload = json!({"surfaceId": "form", "sourceComponentId": CONTROL, "name": "dismiss", "dataModel": {"name": "Secret"}, "context": {"note": "Secret"}});
    let done = world.cards.action(&world.ws, "c", &payload, "owner").unwrap();
    assert!(done.sent.is_none());
    assert!(!world.card("form").to_string().contains("Secret"));
    assert!(!told(&world.ws, "ada", "c").contains("Secret"));
}

#[tokio::test(flavor = "multi_thread")]
async fn the_first_of_an_answer_and_a_dismissal_decides() {
    let dir = tempfile::tempdir().unwrap();
    let ids: Vec<String> = (0..40).map(|at| format!("q{at}")).collect();
    let world = world(dir.path(), ids.iter().map(|id| question(id)).collect());
    world.act("q0", "root", "question_card.submit", "owner").unwrap();
    let late = world.close("q0");
    assert_eq!((late.text("state"), late.at("idempotent")), (Some("answered"), &json!(true)));
    assert_eq!((world.card("q0").at("state"), world.sent()), (&Value::Null, 1), "the answer stands");
    assert_eq!(told(&world.ws, "ada", "c"), "");
    // At the same moment, from two devices.
    for id in &ids[1..] {
        let before = world.sent();
        let answered = std::thread::scope(|both| {
            let answer = both.spawn(|| world.act(id, "root", "question_card.submit", "owner").is_ok());
            both.spawn(|| world.close(id));
            answer.join().unwrap()
        });
        assert_eq!(world.card(id).text("state") == Some("dismissed"), !answered, "{id} was both answered and closed, or neither");
        assert_eq!(world.sent() - before, usize::from(answered));
        assert!(!world.waits(id));
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_workflow_that_waits_for_the_card_is_rejected() {
    let waits = json!({"workflow": {"workflowId": "w", "runId": "r", "onAction": "resume", "decision": "approved"}});
    // Whatever the card's buttons mean, closing it is a no. So is a Dismiss button that the bot made.
    for source in [CONTROL, "later"] {
        let dir = tempfile::tempdir().unwrap();
        let world = world(dir.path(), vec![approval("a", waits.clone())]);
        world.act("a", source, "dismiss", "owner").unwrap();
        assert_eq!(*world.flow.decided.lock(), ["r/gate: rejected "], "{source}");
        assert!(world.card("a").yes("declined"));
        assert!(told(&world.ws, "ada", "c").contains("\"declined\""));
    }
    // One that was answered in Workflows is only closed. One that starts another workflow starts nothing.
    let dir = tempfile::tempdir().unwrap();
    let starts = json!({"workflow": {"workflowId": "w", "runId": "r", "onAction": "trigger"}});
    let world = world(dir.path(), vec![approval("a", waits), approval("b", starts)]);
    *world.flow.status.lock() = "completed";
    world.close("a");
    world.close("b");
    assert!(world.flow.decided.lock().is_empty());
    assert_eq!((world.card("a").text("state"), world.card("b").text("state")), (Some("dismissed"), Some("dismissed")));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_member_closes_only_what_a_member_may_answer() {
    let dir = tempfile::tempdir().unwrap();
    let start = json!({"allowMembers": true, "dispatch": {"prompt": "Go"}});
    let starts = card("starts", start, json!([{"id": "root", "component": "ApprovalCard", "title": "Start?", "approveAction": event("dispatch")}]));
    let flow = json!({"allowMembers": true, "workflow": {"workflowId": "w", "runId": "r", "onAction": "resume"}});
    let world = world(dir.path(), vec![approval("own", json!({})), approval("shared", json!({"allowMembers": true})), starts, approval("flow", flow)]);
    for id in ["own", "starts"] {
        assert_eq!(world.act(id, CONTROL, "dismiss", "member:mia").unwrap_err().message(), "Only the host owner can dispatch or dismiss this card.");
        assert!(world.waits(id), "{id}");
    }
    // Mia's role doesn't run workflows, so it can't stop one.
    assert!(world.act("flow", CONTROL, "dismiss", "member:stranger").is_err());
    assert!(world.flow.decided.lock().is_empty());
    // A Dismiss button of the bot's own stays the owner's.
    assert!(world.act("shared", "root", "dismiss", "member:mia").is_err());
    assert_eq!(world.act("shared", CONTROL, "dismiss", "member:mia").unwrap().text("state"), Some("dismissed"));
    assert_eq!(world.card("shared").text("actedBy"), Some("member:mia"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_bot_that_changes_a_closed_card_is_told_that_it_stays_closed() {
    let dir = tempfile::tempdir().unwrap();
    let world = world(dir.path(), vec![question("q"), question("open")]);
    world.ws.write().add_run(Run { id: "r".into(), chat_id: "c".into(), status: "Working".into(), ..Run::default() });
    world.close("q");
    let who = Who { bot: "ada".into(), chat: "c".into(), run: "r".into(), turn: None };
    let change = |id: &str| {
        let messages = json!([{"version": "1.0", "updateDataModel": {"surfaceId": id, "path": "/x", "value": 1}}]);
        world.cards.apply_messages(&world.ws, &who, &messages, &ApplyExtra::default()).unwrap()
    };
    assert_eq!(change("q").at("dismissed"), &json!(["q"]));
    assert_eq!(world.card("q").text("state"), Some("dismissed"));
    assert!(change("open").at("dismissed").is_null());
}
