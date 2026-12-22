//! What computer use asks of the host's tool policy and of private entry
//! (`bk_computer::neighbours::{Scope, Privacy}`; `evaluateToolScopeDecision` and `checkComputerPrivacy`
//! of `desktop/desktop/computer-tasks.mjs`).
//!
//! [`ComputerPolicy`] is the policy of `bk-tools` as it is installed, asked from the side of computer
//! use: it adds no rule of its own. A tool is decided on every call, from the workspace as it is then,
//! read once, and the turn is asked only after that, never the other way round. A question that cannot
//! be answered, because the chat or the turn is gone, or the host is closing, is refused.
//!
//! Private entry is read from what is live: the pending cards of the workspace, and the predicates the
//! host hands in for the browser's working tab and the payments, which this crate cannot see. None of
//! them is remembered, and a predicate that panics counts as a yes.

use std::{
    panic::{AssertUnwindSafe, catch_unwind},
    sync::Arc,
};

use bk_base::{Error, Json, Result, json};
use bk_computer::neighbours::{Privacy, Scope};
use bk_core::{Turn, Workspace};
use bk_tools::{
    decide::{Ask, Task, evaluate},
    prepare::with_scene,
    tools::{Reads, Tools},
};

const INACTIVE: &str = "This turn is no longer active";

/// One thing the host can say at once: whether it is so now.
pub type Predicate = Arc<dyn Fn() -> bool + Send + Sync>;

/// What stands between the person and computer control that only the browser and the payments know.
/// Each answers for the workspace this policy is made for, and is asked afresh every time.
#[derive(Clone)]
pub struct PrivateEntry {
    /// The working tab is paused (`workingTab.paused`).
    pub tab_paused: Predicate,
    /// A checkout is working in the browser (`engine.payments.busy`).
    pub payment_busy: Predicate,
    /// A checkout holds the browser, or the wallet is locked (`engine.payments.locked`).
    pub payment_locked: Predicate,
    /// A payment review is protecting the screen (`agentPayments.protectingScreen`).
    pub screen_protected: Predicate,
    /// A tab of the browser shows a secret that was filled in (`tab.secretLock.hasVisibleSecret`).
    pub secret_visible: Predicate,
}

impl PrivateEntry {
    /// Every question answered "yes": nothing may start. For a host that has not given its answers.
    pub fn blocked() -> Self {
        let yes: Predicate = Arc::new(|| true);
        Self { tab_paused: yes.clone(), payment_busy: yes.clone(), payment_locked: yes.clone(), screen_protected: yes.clone(), secret_visible: yes }
    }

    fn pending(&self) -> bool {
        [&self.tab_paused, &self.payment_busy, &self.payment_locked, &self.screen_protected, &self.secret_visible].into_iter().any(asked)
    }
}

/// A predicate that cannot answer is a yes.
fn asked(predicate: &Predicate) -> bool {
    catch_unwind(AssertUnwindSafe(|| predicate())).unwrap_or(true)
}

/// The tool policy and private entry for computer use, over the tools of the workspace.
pub struct ComputerPolicy {
    tools: Arc<Tools>,
    entry: PrivateEntry,
}

impl ComputerPolicy {
    /// `tools` is the policy's own, as installed: `bk_tools::install(..).tools`. Wire the result as
    /// both `Neighbours::scope` and `Neighbours::privacy`.
    pub fn new(tools: Arc<Tools>, entry: PrivateEntry) -> Arc<Self> {
        Arc::new(Self { tools, entry })
    }
}

/// Whether the turn has not been stopped or ended, the host is not closing, and the chat is still
/// the turn's (or the turn is a helper that still works for it).
fn can_act(ws: &Arc<Workspace>, turn: &Arc<Turn>) -> bool {
    !ws.is_closing() && turn.is_live() && turn_live(ws, turn)
}

fn turn_live(ws: &Arc<Workspace>, turn: &Arc<Turn>) -> bool {
    if ws.active.is(turn) {
        return true;
    }
    let state = turn.state();
    turn.child_id.as_deref().is_some_and(|id| ws.children().is_live(id)) && !state.stopped && !state.ended
}

impl Scope for ComputerPolicy {
    fn allowed(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, tool: &str) -> Result<()> {
        if !can_act(ws, turn) {
            return Err(Error::new(INACTIVE));
        }
        let refused = {
            let state = ws.read();
            if turn.view().is_none() && state.chat(&turn.chat_id).is_none() {
                return Err(Error::new(INACTIVE));
            }
            let task = Task::of(turn);
            let bot = turn.speaking();
            let shown = json!({"name": tool, "family": self.tools.tool_family_for(tool, None), "readOnly": false});
            let decision = with_scene(ws, &state, turn, &task, |scene| {
                evaluate(
                    scene,
                    &Reads { data: self.tools.data(), state: &state },
                    &Ask { bot: &bot, tool_name: tool, tool: Some(&shown), catalog: None, allow_multi_execute_outer: false, listing: None },
                )
            });
            (!decision.allowed)
                .then(|| decision.reason.filter(|reason| !reason.is_empty()).unwrap_or_else(|| format!("Tool \"{tool}\" is not allowed in this turn.")))
        };
        if let Some(reason) = refused {
            return Err(Error::new(reason));
        }
        // Whatever was decided is for a turn that can still act.
        if can_act(ws, turn) { Ok(()) } else { Err(Error::new(INACTIVE)) }
    }
}

impl Privacy for ComputerPolicy {
    fn private_entry(&self, ws: &Arc<Workspace>) -> bool {
        ws.is_closing() || secure_card_open(ws) || self.entry.pending()
    }
}

/// Whether a card for a secret or a one-time code is waiting for the person (`kind` "secure" or `otpGrant`).
fn secure_card_open(ws: &Workspace) -> bool {
    ws.asks.views().iter().any(|view| view.text("kind") == Some("secure") || view.truthy("otpGrant"))
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};

    use bk_base::{Map, Value};
    use bk_core::{Begin, Headless, Opening, Registry};
    use bk_state::{Bot, Chat, Doc, Run};
    use tokio_util::sync::CancellationToken;

    use super::*;

    struct World {
        ws: Arc<Workspace>,
        tools: Arc<Tools>,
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
        ws.set_registry(registry);
        for feature in ws.every_feature() {
            feature.migrate(&mut ws.write());
            feature.start(&ws);
        }
        World { ws, tools: installed.tools.clone(), closing, _dir: dir }
    }

    fn open_entry() -> PrivateEntry {
        let no: Predicate = Arc::new(|| false);
        PrivateEntry { tab_paused: no.clone(), payment_busy: no.clone(), payment_locked: no.clone(), screen_protected: no.clone(), secret_visible: no }
    }

    fn policy(world: &World) -> Arc<ComputerPolicy> {
        ComputerPolicy::new(world.tools.clone(), open_entry())
    }

    fn active_turn(world: &World, chat: &str, run: &str) -> Arc<Turn> {
        let turn = Turn::new(&world.ws, Begin { chat_id: chat.into(), run_id: run.into(), bot_id: "pip".into(), ..Begin::default() });
        assert!(world.ws.active.begin(&mut world.ws.write(), &turn));
        turn
    }

    fn person() -> World {
        world(vec![chat(json!({"id": "c2"}))], vec![run_of(json!({"id": "r2", "chatId": "c2"}))])
    }

    fn refusal(policy: &ComputerPolicy, world: &World, turn: &Arc<Turn>, tool: &str) -> String {
        policy.allowed(&world.ws, turn, tool).expect_err("a refusal").message().to_owned()
    }

    #[test]
    fn a_turn_that_may_act_uses_the_computer_tools() {
        let world = person();
        let policy = policy(&world);
        let turn = active_turn(&world, "c2", "r2");
        for tool in ["computer_apps", "computer_observe", "computer_act", "computer_sequence", "computer_desktop"] {
            assert!(policy.allowed(&world.ws, &turn, tool).is_ok(), "{tool}");
        }
    }

    #[test]
    fn a_forbidden_tool_is_refused_as_the_policy_is_now() {
        let world = person();
        let policy = policy(&world);
        let turn = active_turn(&world, "c2", "r2");
        assert!(policy.allowed(&world.ws, &turn, "computer_act").is_ok(), "before the choice");

        let tool = json!({"scope": "tool"});
        world.tools.set_bot_tool_policy(&world.ws, "pip", &json!("computer_act"), &json!("off"), &tool).expect("the bot's own choice");
        let off = refusal(&policy, &world, &turn, "computer_act");
        assert_eq!(off, "Tool \"computer_act\" is turned off for this bot.");
        assert!(policy.allowed(&world.ws, &turn, "computer_observe").is_ok(), "only that tool");

        world.tools.set_bot_tool_policy(&world.ws, "pip", &json!("computer_act"), &json!("default"), &tool).expect("the choice is taken back");
        assert!(policy.allowed(&world.ws, &turn, "computer_act").is_ok(), "the same turn, asked again");

        let family = json!({"scope": "family"});
        world.tools.set_bot_tool_policy(&world.ws, "pip", &json!("computerUse"), &json!("off"), &family).expect("the whole family");
        for tool in ["computer_apps", "computer_observe", "computer_act"] {
            assert!(refusal(&policy, &world, &turn, tool).contains("turned off for this bot"), "{tool}");
        }
    }

    #[test]
    fn a_turn_whose_chat_is_gone_is_refused() {
        let world = person();
        let policy = policy(&world);
        let gone = Turn::new(&world.ws, Begin { chat_id: "nowhere".into(), run_id: "r9".into(), bot_id: "pip".into(), ..Begin::default() });
        assert_eq!(refusal(&policy, &world, &gone, "computer_observe"), INACTIVE);
    }

    #[test]
    fn a_turn_that_is_not_active_is_refused() {
        let world = person();
        let policy = policy(&world);
        let idle = Turn::new(&world.ws, Begin { chat_id: "c2".into(), run_id: "r2".into(), bot_id: "pip".into(), ..Begin::default() });
        assert_eq!(refusal(&policy, &world, &idle, "computer_act"), INACTIVE, "not the chat's turn");

        let turn = active_turn(&world, "c2", "r2");
        assert!(policy.allowed(&world.ws, &turn, "computer_act").is_ok());
        turn.state().stopped = true;
        assert_eq!(refusal(&policy, &world, &turn, "computer_act"), INACTIVE, "a turn that was stopped");
        turn.state().stopped = false;
        assert!(policy.allowed(&world.ws, &turn, "computer_act").is_ok());
        assert!(world.ws.active.end(&mut world.ws.write(), &turn));
        assert_eq!(refusal(&policy, &world, &turn, "computer_act"), INACTIVE, "a turn that ended");

        let successor = active_turn(&world, "c2", "r2");
        assert_eq!(refusal(&policy, &world, &turn, "computer_act"), INACTIVE, "a stale turn stays refused");
        assert!(policy.allowed(&world.ws, &successor, "computer_act").is_ok());
        world.closing.cancel();
        assert_eq!(refusal(&policy, &world, &successor, "computer_act"), INACTIVE, "the host is closing");
    }

    #[test]
    fn private_entry_is_asked_afresh_and_every_answer_stops_computer_control() {
        let world = person();
        let flags: Vec<Arc<AtomicBool>> = (0..5).map(|_| Arc::new(AtomicBool::new(false))).collect();
        let read = |flag: &Arc<AtomicBool>| -> Predicate {
            let flag = flag.clone();
            Arc::new(move || flag.load(Ordering::SeqCst))
        };
        let entry = PrivateEntry {
            tab_paused: read(&flags[0]),
            payment_busy: read(&flags[1]),
            payment_locked: read(&flags[2]),
            screen_protected: read(&flags[3]),
            secret_visible: read(&flags[4]),
        };
        let policy = ComputerPolicy::new(world.tools.clone(), entry);
        assert!(!policy.private_entry(&world.ws), "nothing in the way");
        for flag in &flags {
            flag.store(true, Ordering::SeqCst);
            assert!(policy.private_entry(&world.ws), "one thing in the way");
            flag.store(false, Ordering::SeqCst);
            assert!(!policy.private_entry(&world.ws), "and then it is gone");
        }
    }

    #[test]
    fn what_cannot_be_asked_or_is_closing_is_private() {
        let world = person();
        assert!(ComputerPolicy::new(world.tools.clone(), PrivateEntry::blocked()).private_entry(&world.ws), "a host with no answers");

        let mut broken = open_entry();
        broken.secret_visible = Arc::new(|| -> bool { panic!("the browser is gone") });
        let unavailable = ComputerPolicy::new(world.tools.clone(), broken);
        assert!(unavailable.private_entry(&world.ws), "a question that panics");

        let policy = policy(&world);
        assert!(!policy.private_entry(&world.ws));
        world.closing.cancel();
        assert!(policy.private_entry(&world.ws), "the host is closing");
    }
}
