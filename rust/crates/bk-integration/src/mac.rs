//! What the tools of the Mac and the phone ask of the host's tool policy and of the sends it decided
//! (`desktop/desktop/mactools.mjs` and `phonetools.mjs`: `evaluateToolScopeDecision`, `isDeniedByTurn`
//! and `_recipientApproved`; the send branch of `interactions.mjs` `permission`).
//!
//! [`MacPolicy`] is the policy of `bk-tools` as it is installed, asked from the side of the tools
//! of `bk-mac`: it adds no rule of its own. Every question reads the workspace once, and the turn is
//! asked only after it, never the other way round. A question that cannot be answered, because the
//! chat or the turn is gone, is refused.

use std::sync::{Arc, OnceLock, Weak};

use bk_base::{Json, JsonMut, Map, Value, json};
use bk_core::{Turn, Workspace};
use bk_mac::{
    mac_tools::turn_live,
    seams::{Around, ScopedTool},
};
use bk_secure::{
    recipients::{Approved, SENDS},
    seams::{ScopeTool, ToolScope},
};
use bk_tools::{
    decide::{Ask, Task, evaluate, is_denied_by_turn},
    families::family_for_tool,
    prepare::with_scene,
    tools::{Reads, Tools},
};

const INACTIVE: &str = "This turn is no longer active";

/// The tool policy for the tools of Mac and phone, over the tools of the workspace.
pub struct MacPolicy {
    tools: Arc<Tools>,
}

impl MacPolicy {
    /// `tools` is the policy's own, as installed: `bk_tools::install(..).tools`.
    pub fn new(tools: Arc<Tools>) -> Arc<Self> {
        Arc::new(Self { tools })
    }

    /// Whether the tool policy lets this turn use the tool, as the tool says what it is: nothing
    /// when it does, else the sentence the bot is told.
    fn check(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, name: &str, family: &str, read_only: bool, connector: Option<&str>) -> Result<(), String> {
        if ws.is_closing() {
            return Err(INACTIVE.to_owned());
        }
        let refused = {
            let state = ws.read();
            if turn.view().is_none() && state.chat(&turn.chat_id).is_none() {
                return Err(INACTIVE.to_owned());
            }
            let task = Task::of(turn);
            let bot = turn.speaking();
            // What sends is never offered as a read, whatever the caller says.
            let shown = tool_view(name, family, read_only && !SENDS.contains(&name), connector);
            let decision = with_scene(ws, &state, turn, &task, |scene| {
                evaluate(
                    scene,
                    &Reads { data: self.tools.data(), state: &state },
                    &Ask { bot: &bot, tool_name: name, tool: Some(&shown), catalog: None, allow_multi_execute_outer: false, listing: None },
                )
            });
            (!decision.allowed)
                .then(|| decision.reason.filter(|reason| !reason.is_empty()).unwrap_or_else(|| format!("Tool \"{name}\" is not allowed in this turn.")))
        };
        if let Some(reason) = refused {
            return Err(reason);
        }
        // Whatever was decided is for a turn that can still act.
        if can_act(ws, turn) { Ok(()) } else { Err(INACTIVE.to_owned()) }
    }
}

/// Whether the turn has not been stopped or ended, the host is not closing, and the chat is still
/// the turn's (or the turn is a helper that still works for it).
fn can_act(ws: &Arc<Workspace>, turn: &Arc<Turn>) -> bool {
    !ws.is_closing() && turn.is_live() && turn_live(ws, turn)
}

/// The tool as the policy looks at it (`{ name, family, readOnly, sourceMeta }`).
fn tool_view(name: &str, family: &str, read_only: bool, connector: Option<&str>) -> Value {
    let connector = connector.or(if name.starts_with("mail_") {
        Some("mac_mail")
    } else if name.starts_with("imessage_") {
        Some("mac_imessage")
    } else {
        None
    });
    let mut meta = Map::new();
    meta.put("kind", family);
    if let Some(connector) = connector {
        meta.put("connector", connector);
    }
    meta.put("operation", name);
    meta.put("readOnly", read_only);
    json!({"name": name, "family": family, "readOnly": read_only, "sourceMeta": Value::Object(meta)})
}

impl Around for MacPolicy {
    fn scope(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, tool: &ScopedTool) -> Result<(), String> {
        self.check(ws, turn, &tool.name, tool.family, tool.read_only, None)
    }

    fn denied(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, tool: &str) -> bool {
        let state = ws.read();
        if turn.view().is_none() && state.chat(&turn.chat_id).is_none() {
            return true;
        }
        let task = Task::of(turn);
        let family = family_for_tool(Some(tool), None, None);
        with_scene(ws, &state, turn, &task, |scene| is_denied_by_turn(scene, tool, &family))
    }

    /// Takes it whether or not the turn can still use it, so it is never given twice.
    fn take_send_decision(&self, turn: &Arc<Turn>, tool: &str, args: &Value) -> Option<bk_core::SendConsent> {
        let decision = turn.parts.get::<Approved>()?.take_consent(tool, args).filter(|saved| saved.decision.yes("allow"))?;
        // The person may have answered after the turn was over, or after another took the chat.
        let ws = turn.workspace()?;
        can_act(&ws, turn).then_some(decision)
    }
}

/// The same policy for a send that the harness is about to decide (`bk_secure::recipients::Gate`).
impl ToolScope for MacPolicy {
    fn allowed(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, tool: &ScopeTool) -> bool {
        self.check(ws, turn, &tool.name, tool.family, tool.read_only, tool.connector.as_deref()).is_ok()
    }
}

/// Secure lookups use the same Mac tools, levels and launcher as an ordinary call.
pub struct MacReads {
    ws: Weak<Workspace>,
    tools: OnceLock<Weak<bk_mac::mac::MacTools>>,
}

impl MacReads {
    pub fn new(ws: &Arc<Workspace>) -> Arc<Self> {
        Arc::new(Self { ws: Arc::downgrade(ws), tools: OnceLock::new() })
    }

    pub fn connect(&self, tools: &Arc<bk_mac::mac::MacTools>) {
        self.tools.set(Arc::downgrade(tools)).expect("Mac tools are installed once");
    }

    fn live(&self) -> Option<(Arc<Workspace>, Arc<bk_mac::mac::MacTools>)> {
        let ws = self.ws.upgrade().filter(|ws| !ws.is_closing())?;
        Some((ws, self.tools.get()?.upgrade()?))
    }
}

type Lookup = bk_core::BoxFuture<bk_base::Result<Value>>;

impl bk_secure::seams::Mac for MacReads {
    fn available(&self) -> bool {
        self.live().is_some_and(|(_, mac)| mac.available())
    }

    fn level(&self, which: &str) -> String {
        self.live().map_or_else(|| "off".into(), |(ws, mac)| mac.level(&ws, which))
    }

    fn imessage_search(&self, query: &str, limit: u32) -> Lookup {
        let args = json!({"query": query, "limit": limit});
        let live = self.live();
        Box::pin(async move {
            let (ws, mac) = live.ok_or_else(unavailable)?;
            mac.search(&ws, &args).await
        })
    }

    fn mail_search(&self, subject: &str, since_iso: &str, limit: u32) -> Lookup {
        let args = json!({"subject":subject, "since":since_iso, "limit":limit});
        let live = self.live();
        Box::pin(async move {
            let (ws, mac) = live.ok_or_else(unavailable)?;
            mac.mail_search(&ws, &args).await
        })
    }

    fn mail_read(&self, input: Value) -> Lookup {
        let live = self.live();
        Box::pin(async move {
            let (ws, mac) = live.ok_or_else(unavailable)?;
            mac.mail_read(&ws, &input).await
        })
    }

    fn chats(&self, limit: u32) -> Lookup {
        let live = self.live();
        Box::pin(async move {
            let (ws, mac) = live.ok_or_else(unavailable)?;
            mac.chats(&ws, &json!({"limit":limit})).await
        })
    }
}

fn unavailable() -> bk_base::Error {
    bk_base::Error::new("Mac tools aren't available on this computer.")
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use bk_core::{Begin, Headless, Opening, Recipients, Registry};
    use bk_credentials::recipients::RecipientGrants;
    use bk_secure::{inputs::SecureInputs, recipients::Gate, tools::Hub};
    use bk_state::{Bot, Chat, Doc, Run};
    use tokio_util::sync::CancellationToken;

    use super::*;

    struct World {
        ws: Arc<Workspace>,
        tools: Arc<Tools>,
        policy: Arc<MacPolicy>,
        closing: CancellationToken,
        _dir: tempfile::TempDir,
    }

    fn chat(fields: Value) -> Chat {
        let mut map: Map = json!({"id": "c1", "botId": "pip", "title": "Chat", "time": 1}).as_object().cloned().unwrap_or_default();
        map.extend(fields.as_object().cloned().unwrap_or_default());
        Chat::from_map(map)
    }

    fn run_of(fields: Value) -> Run {
        let mut map: Map = json!({"id": "r1", "chatId": "c1", "botId": "pip", "time": 10, "status": "Working"}).as_object().cloned().unwrap_or_default();
        map.extend(fields.as_object().cloned().unwrap_or_default());
        Run::from_map(map)
    }

    fn world(chats: Vec<Chat>, runs: Vec<Run>) -> World {
        let dir = tempfile::tempdir().expect("a folder");
        let closing = CancellationToken::new();
        let opening = Opening { dir: dir.path().into(), version: "1.0.0".into(), host: Arc::new(Headless::default()), scrub: None, closing: closing.clone() };
        let ws = Workspace::open(opening).expect("a workspace");
        {
            let mut state = ws.write();
            state.bots_mut().push(Bot { id: "pip".into(), name: "Pip".into(), ..Bot::default() });
            for chat in chats {
                state.push_chat(chat);
            }
            for run in runs {
                state.add_run(run);
            }
        }
        let mut registry = Registry::default();
        let installed = bk_tools::install(&ws, &mut registry);
        installed.tools.set_catalog_extras(|_| bk_mac::mac_tools::catalog_tools(None).iter().map(|tool| tool.to_value(None)).collect());
        ws.set_registry(registry);
        for feature in ws.every_feature() {
            feature.migrate(&mut ws.write());
            feature.start(&ws);
        }
        let policy = MacPolicy::new(installed.tools.clone());
        World { ws, tools: installed.tools.clone(), policy, closing, _dir: dir }
    }

    /// The turn of a run, which the chat has as its own.
    fn active_turn(world: &World, chat: &str, run: &str) -> Arc<Turn> {
        let turn = Turn::new(&world.ws, Begin { chat_id: chat.into(), run_id: run.into(), bot_id: "pip".into(), ..Begin::default() });
        assert!(world.ws.active.begin(&mut world.ws.write(), &turn));
        turn
    }

    fn routine_chat() -> Chat {
        chat(json!({"schedules": [{"id": "s1", "routine": true, "name": "Daily", "enabled": true}]}))
    }

    fn scoped(name: &str, read_only: bool) -> ScopedTool {
        ScopedTool { name: name.into(), family: "mac", read_only }
    }

    fn set_scope(world: &World, target: &str, level: &str) {
        world.tools.set_routine_tool_scope(&world.ws, &json!("s1"), &json!(target), &json!(level)).expect("the scope is set");
    }

    #[test]
    fn a_scope_only_narrows_what_the_bot_has() {
        // The person can talk in the routine's chat. Its scope applies even to those
        // interactive turns. An unattended run already forbids sends before checking scope.
        let world = world(
            vec![routine_chat(), chat(json!({"id": "c2"})), chat(json!({"id":"c3"}))],
            vec![run_of(json!({})), run_of(json!({"id": "r2", "chatId": "c2"})), run_of(json!({"id":"r3","chatId":"c3","scheduleId":"s1"}))],
        );
        let routine = active_turn(&world, "c1", "r1");
        let person = active_turn(&world, "c2", "r2");
        let (read, send) = (scoped("mail_search", true), scoped("mail_send", false));
        let background = active_turn(&world, "c3", "r3");
        assert!(world.policy.scope(&world.ws, &background, &send).unwrap_err().contains("not allowed in this turn"));
        assert_eq!(world.policy.scope(&world.ws, &routine, &send), Ok(()), "no scope yet");

        set_scope(&world, "mac_mail", "read");
        assert_eq!(world.policy.scope(&world.ws, &routine, &read), Ok(()), "a read under a read scope");
        let refused = world.policy.scope(&world.ws, &routine, &send).expect_err("a send under a read scope");
        assert!(refused.contains("requires Write access"), "{refused}");
        let lying = world.policy.scope(&world.ws, &routine, &scoped("mail_send", true)).expect_err("a send is never a read");
        assert!(lying.contains("requires Write access"), "{lying}");
        assert_eq!(world.policy.scope(&world.ws, &routine, &scoped("imessage_send", false)), Ok(()), "another connector");
        assert_eq!(world.policy.scope(&world.ws, &person, &send), Ok(()), "a chat the routine does not govern");

        set_scope(&world, "mac_mail", "off");
        let off = world.policy.scope(&world.ws, &routine, &read).expect_err("a read under an off scope");
        assert!(off.contains("disabled by this routine's connector scope"), "{off}");

        set_scope(&world, "mac_mail", "write");
        world.tools.set_bot_tool_policy(&world.ws, "pip", &json!("mail_send"), &json!("off"), &json!({})).expect("the bot's own choice");
        let narrowed = world.policy.scope(&world.ws, &routine, &send).expect_err("a scope does not widen the bot's own choice");
        assert!(narrowed.contains("turned off for this bot"), "{narrowed}");
        assert_eq!(world.policy.scope(&world.ws, &person, &send).as_ref().map_err(String::as_str), Err(narrowed.as_str()), "for every turn of the bot");
    }

    #[test]
    fn the_turn_decides_what_is_denied_and_a_missing_chat_denies_all() {
        let world =
            world(vec![routine_chat(), chat(json!({"id": "c2"}))], vec![run_of(json!({"scheduleId": "s1"})), run_of(json!({"id": "r2", "chatId": "c2"}))]);
        let routine = active_turn(&world, "c1", "r1");
        let person = active_turn(&world, "c2", "r2");
        assert!(!world.policy.denied(&world.ws, &person, "phone_alarm_list"), "a chat the person is in");
        assert!(world.policy.denied(&world.ws, &routine, "phone_alarm_list"), "a routine nobody watches");
        assert!(!world.policy.denied(&world.ws, &routine, "mail_search"), "not a thing a routine is kept from");
        let gone = Turn::new(&world.ws, Begin { chat_id: "nowhere".into(), run_id: "r9".into(), bot_id: "pip".into(), ..Begin::default() });
        assert!(world.policy.denied(&world.ws, &gone, "mail_search"));
        assert!(world.policy.scope(&world.ws, &gone, &scoped("mail_search", true)).is_err());
    }

    #[test]
    fn a_turn_that_is_not_active_is_refused() {
        let world = world(vec![chat(json!({"id": "c2"}))], vec![run_of(json!({"id": "r2", "chatId": "c2"}))]);
        let read = scoped("mail_search", true);
        let idle = Turn::new(&world.ws, Begin { chat_id: "c2".into(), run_id: "r2".into(), bot_id: "pip".into(), ..Begin::default() });
        assert_eq!(world.policy.scope(&world.ws, &idle, &read), Err(INACTIVE.to_owned()), "not the chat's turn");

        let turn = active_turn(&world, "c2", "r2");
        assert_eq!(world.policy.scope(&world.ws, &turn, &read), Ok(()));
        turn.state().stopped = true;
        assert_eq!(world.policy.scope(&world.ws, &turn, &read), Err(INACTIVE.to_owned()), "a turn that was stopped");
        turn.state().stopped = false;
        assert_eq!(world.policy.scope(&world.ws, &turn, &read), Ok(()));
        assert!(world.ws.active.end(&mut world.ws.write(), &turn));
        assert_eq!(world.policy.scope(&world.ws, &turn, &read), Err(INACTIVE.to_owned()), "a turn that ended");

        let other = active_turn(&world, "c2", "r2");
        assert_eq!(world.policy.scope(&world.ws, &other, &read), Ok(()));
        world.closing.cancel();
        assert_eq!(world.policy.scope(&world.ws, &other, &read), Err(INACTIVE.to_owned()), "the host is closing");
    }

    /// What the harness decides for a send, on the real gate with this policy as its scope.
    async fn decided(world: &World, turn: &Arc<Turn>, tool: &str, args: Value) -> Value {
        let mut hub = Hub::new(Arc::new(SecureInputs::new()));
        hub.seams.scope = Some(world.policy.clone());
        let gate = Gate { hub: Arc::new(hub), grants: Arc::new(Mutex::new(RecipientGrants::new(None, None, None))) };
        let request = json!({"toolName": tool, "toolArgs": args});
        gate.decide(&world.ws, turn, &request).expect("a send").await.expect("a decision")
    }

    fn approving() -> Chat {
        chat(json!({"id": "c2", "approval": "all"}))
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_decided_send_is_given_once_and_only_for_its_own_arguments() {
        let world = world(vec![approving()], vec![run_of(json!({"id": "r2", "chatId": "c2"}))]);
        let turn = active_turn(&world, "c2", "r2");
        let args = json!({"to": "a@example.com", "subject": "Hi", "body": "Hello"});
        assert!(world.policy.take_send_decision(&turn, "mail_send", &args).is_none(), "nothing was decided");

        let decision = decided(&world, &turn, "mail_send", args.clone()).await;
        assert_eq!(decision.at("allow"), true);
        let other = json!({"to": "a@example.com", "subject": "Hi", "body": "Hello, and more"});
        assert!(world.policy.take_send_decision(&turn, "mail_send", &other).is_none(), "other arguments");
        assert!(world.policy.take_send_decision(&turn, "imessage_send", &args).is_none(), "another tool");
        let reordered = json!({"body": "Hello", "subject": "Hi", "to": "a@example.com"});
        assert_eq!(world.policy.take_send_decision(&turn, "mail_send", &reordered).map(|saved| saved.decision), Some(decision), "the same send");
        assert!(world.policy.take_send_decision(&turn, "mail_send", &args).is_none(), "a replay");
    }

    #[tokio::test]
    async fn a_decision_cannot_cross_a_correction_even_if_the_turn_and_arguments_are_unchanged() {
        let world = world(vec![approving()], vec![run_of(json!({"id":"r2","chatId":"c2"}))]);
        let turn = active_turn(&world, "c2", "r2");
        let args = json!({"to":["a@example.com"],"subject":"Hi","body":"Hello"});
        let mut hub = Hub::new(Arc::new(SecureInputs::new()));
        hub.seams.scope = Some(world.policy.clone());
        let gate = Gate { hub: Arc::new(hub), grants: Arc::new(Mutex::new(RecipientGrants::new(None, None, None))) };
        let request = json!({"toolName":"mail_send","toolArgs":args});
        let delayed = gate.decide(&world.ws, &turn, &request).unwrap();
        assert_eq!(decided(&world, &turn, "mail_send", args.clone()).await.at("allow"), true);
        let rules = turn.instructions();
        {
            let _order = rules.order.lock().await;
            rules.advance();
        }
        assert!(world.policy.take_send_decision(&turn, "mail_send", &args).is_none());
        assert_eq!(delayed.await.unwrap().at("allow"), false);
        assert!(world.policy.take_send_decision(&turn, "mail_send", &args).is_none());
        assert_eq!(decided(&world, &turn, "mail_send", args.clone()).await.at("allow"), true);
        let fresh = world.policy.take_send_decision(&turn, "mail_send", &args).unwrap();
        assert!((fresh.current)());
        let _order = rules.order.lock().await;
        rules.advance();
        assert!(!(fresh.current)(), "already consumed consent also expires");
    }

    #[tokio::test]
    async fn a_revoked_recipient_grant_expires_before_dispatch_even_after_it_was_taken() {
        for (tool, channel, connector, args) in [
            ("mail_send", "email", "mac_mail", json!({"to":["a@example.com"],"subject":"Hi","body":"Hello"})),
            ("imessage_send", "imessage", "mac_imessage", json!({"to":"a@example.com","text":"Hi"})),
        ] {
            let world = world(vec![chat(json!({"approval":"ask"}))], vec![run_of(json!({}))]);
            let turn = active_turn(&world, "c1", "r1");
            let mut hub = Hub::new(Arc::new(SecureInputs::new()));
            hub.seams.scope = Some(world.policy.clone());
            let gate = Gate { hub: Arc::new(hub), grants: Arc::new(Mutex::new(RecipientGrants::new(None, None, None))) };
            let grant = gate.grants.lock().unwrap().set(&json!({"botId":"pip","channel":channel,"connector":connector,"recipient":"a@example.com"})).unwrap();
            let request = json!({"toolName":tool,"toolArgs":args});
            let approved = tokio::time::timeout(std::time::Duration::from_secs(5), gate.decide(&world.ws, &turn, &request).unwrap())
                .await
                .expect("standing grant")
                .unwrap();
            assert!(approved.yes("standing") && approved.yes("allow"), "{tool}: {approved}");
            let saved = world.policy.take_send_decision(&turn, tool, &args).expect("decision");
            assert!((saved.current)());
            assert!(gate.grants.lock().unwrap().revoke(&Value::from(grant.id)).unwrap());
            assert!(!(saved.current)(), "{tool} retained a revoked grant");
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_decided_send_is_lost_with_the_turn_that_it_was_decided_for() {
        let world = world(vec![approving()], vec![run_of(json!({"id": "r2", "chatId": "c2"}))]);
        let turn = active_turn(&world, "c2", "r2");
        let args = json!({"to": "a@example.com", "subject": "Hi", "body": "Hello"});

        decided(&world, &turn, "mail_send", args.clone()).await;
        turn.state().stopped = true;
        assert!(world.ws.active.end(&mut world.ws.write(), &turn));
        let successor = active_turn(&world, "c2", "r2");
        assert!(world.policy.take_send_decision(&turn, "mail_send", &args).is_none(), "the turn is over");
        assert!(world.policy.take_send_decision(&successor, "mail_send", &args).is_none(), "and it was not carried to another");

        decided(&world, &successor, "mail_send", args.clone()).await;
        world.closing.cancel();
        assert!(world.policy.take_send_decision(&successor, "mail_send", &args).is_none(), "the host is closing");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_send_the_scope_refuses_is_not_decided() {
        let world = world(vec![routine_chat()], vec![run_of(json!({"scheduleId": "s1"}))]);
        let turn = active_turn(&world, "c1", "r1");
        set_scope(&world, "mac_mail", "read");
        let args = json!({"to": "a@example.com", "subject": "Hi", "body": "Hello"});
        let decision = decided(&world, &turn, "mail_send", args.clone()).await;
        assert_eq!(decision.at("allow"), false);
        assert!(world.policy.take_send_decision(&turn, "mail_send", &args).is_none());
    }
}
