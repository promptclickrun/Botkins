//! The native computer of the node host: what another computer's bot asks of this one (`computer.apps`, `computer.observe`,
//! `computer.act`, `computer.step`) goes through the one live [`ComputerUse`] of this host, so it shares its takeover gate, its
//! memory of what was observed and its driver (`desktop/desktop/node-host.mjs` with `computer-use.mjs`).
//!
//! It holds the computer weakly and nothing else: no copy of its settings and no list of jobs. What an approval was given for is
//! handed to the node host as the [`Bound`] it keeps with the job, and given back to [`act`](NativeComputer::act).

use std::sync::{Arc, Weak};

use bk_base::{Error, Result, Value};
use bk_computer::{
    Signal,
    computer::{Binding, ComputerUse, Context, Who},
};
use bk_core::BoxFuture;
use bk_node::ports::{Actor, Bound, NativeComputer};
use tokio_util::sync::CancellationToken;

/// What the person is told when the job no longer has what its approval was for (the node host was restarted, or another computer
/// answers now).
const GONE: &str = "The native job is no longer available. Observe again before retrying.";

/// What an approval was given for, and the computer it was given by.
struct Held {
    computer: Weak<ComputerUse>,
    binding: Binding,
}

/// Native computer use on this node, answered by the live [`ComputerUse`].
pub struct NodeComputer {
    computer: Weak<ComputerUse>,
}

impl NodeComputer {
    pub fn new(computer: &Arc<ComputerUse>) -> Arc<Self> {
        Arc::new(Self { computer: Arc::downgrade(computer) })
    }

    fn live(&self) -> Result<Arc<ComputerUse>> {
        self.computer.upgrade().ok_or_else(|| Error::new("Native computer use is off on this node."))
    }
}

fn who(actor: &Actor) -> Who {
    let named = |text: &str| (!text.is_empty()).then(|| text.to_owned());
    Who { bot_id: named(&actor.bot_id), bot_name: named(&actor.bot_name) }
}

impl NativeComputer for NodeComputer {
    /// Off while the person turned computer use off, and while a task of this computer holds it.
    fn enabled_in(&self, settings: &Value) -> bool {
        self.computer.upgrade().is_some_and(|computer| ComputerUse::enabled_in(settings) && !computer.sessions.is_running())
    }

    fn can_preflight(&self) -> bool {
        true
    }

    fn preflight_act(&self, params: Value, cancel: CancellationToken, step: bool) -> BoxFuture<Result<(Value, Option<Bound>)>> {
        let (computer, weak) = (self.live(), self.computer.clone());
        Box::pin(async move {
            let signal = Signal::of(&cancel);
            let (checked, binding) = computer?.preflight_act(&params, Some(&signal), step).await?;
            let held: Bound = Arc::new(Held { computer: weak, binding });
            Ok((checked, Some(held)))
        })
    }

    fn apps(&self, params: Value, actor: Actor) -> BoxFuture<Result<Value>> {
        let computer = self.live();
        Box::pin(async move {
            let computer = computer?;
            (actor.check_active)()?;
            let signal = Signal::of(&actor.cancel);
            computer.apps(Some(&params), Some(&signal)).await
        })
    }

    fn observe(&self, params: Value, actor: Actor) -> BoxFuture<Result<Value>> {
        let computer = self.live();
        Box::pin(async move {
            let computer = computer?;
            (actor.check_active)()?;
            let signal = Signal::of(&actor.cancel);
            computer.observe(&params, &who(&actor), Some(&signal)).await
        })
    }

    /// Only with what its own preflight gave back: an action whose approval is missing, is of another kind or was given by another
    /// computer is refused, and one that was approved before a pause, a takeover or a change of settings is refused by the computer's
    /// gate.
    fn act(&self, params: Value, bound: Option<Bound>, actor: Actor) -> BoxFuture<Result<Value>> {
        let (computer, weak) = (self.live(), self.computer.clone());
        Box::pin(async move {
            let computer = computer?;
            let held = bound.and_then(|bound| bound.downcast::<Held>().ok()).filter(|held| Weak::ptr_eq(&held.computer, &weak));
            let held = held.ok_or_else(|| Error::new(GONE))?;
            let signal = Signal::of(&actor.cancel);
            let context = Context { who: who(&actor), active: Some(actor.check_active.clone()), unasked: actor.unasked };
            computer.act(&params, Some(&held.binding), &context, Some(&signal)).await
        })
    }

    /// Ends what was approved and is under way for the other computer: the computer's gate is replaced, so an approval given before it
    /// is refused, and its driver is stopped. A task of this computer is left alone: while it runs, this node does not answer.
    fn cancel_sessions(&self) {
        let Some(computer) = self.computer.upgrade() else { return };
        if computer.sessions.is_running() || tokio::runtime::Handle::try_current().is_err() {
            return;
        }
        computer.cancel_sessions();
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use bk_base::{Json, JsonMut, json};
    use bk_computer::{Neighbours, driver::Driver, tree::Reply};
    use bk_core::{Headless, Opening, Workspace};
    use parking_lot::Mutex;
    use tempfile::TempDir;

    use super::*;

    /// A driver program made of nothing: one window of one app, and an input that always arrives.
    #[derive(Default)]
    struct Quiet {
        log: Mutex<Vec<String>>,
    }

    impl Quiet {
        fn calls(&self, name: &str) -> usize {
            self.log.lock().iter().filter(|called| called.as_str() == name).count()
        }
    }

    impl Driver for Quiet {
        fn call_tool(&self, name: &str, args: Value, signal: Option<&Signal>) -> BoxFuture<Result<Reply>> {
            let aborted = signal.and_then(Signal::reason);
            self.log.lock().push(name.to_owned());
            let answer = match (aborted, name) {
                (Some(reason), _) => Err(reason),
                (None, "list_apps") => Ok(json!({"apps": [
                    {"pid": 4242, "name": "Safari", "bundle_id": "com.apple.Safari", "kind": "window", "active": true, "running": true,
                     "windows": [{"window_id": 1001, "title": "Safari - Sign In", "visible": true}]}
                ]})),
                (None, "get_window_state") => Ok(json!({
                    "pid": args.at("pid"), "app": "Safari", "window_id": 1001, "window_title": "Safari - Sign In", "ui_tree_revision": 1,
                    "elements": [{"element_token": "tok-submit", "role": "AXButton", "label": "Sign In", "secure": false}]
                })),
                (None, "click") => Ok(json!({
                    "ok": true, "pid": 4242, "window_id": 1001, "delivery_mode": "background",
                    "effect": {"delivered": true}, "escalation": {"suggested": false}
                })),
                (None, other) => Err(Error::new(format!("unknown tool: {other}"))),
            };
            Box::pin(async move { answer.map(|data| Reply { data, image: None }) })
        }
    }

    impl NodeComputer {
        /// As a node asks: it has the state.
        fn on(&self, ws: &Arc<Workspace>) -> bool {
            self.enabled_in(ws.read().settings())
        }
    }

    struct World {
        ws: Arc<Workspace>,
        computer: Arc<ComputerUse>,
        node: Arc<NodeComputer>,
        driver: Arc<Quiet>,
        _dir: TempDir,
    }

    fn world() -> World {
        let dir = tempfile::tempdir().expect("a temporary folder");
        let ws = Workspace::open(Opening {
            dir: dir.path().join("data"),
            version: "test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .expect("a workspace");
        ws.write().settings_mut().put("computerUse", Value::Bool(true));
        let driver = Arc::new(Quiet::default());
        let computer = ComputerUse::new(&ws, Neighbours::default(), driver.clone(), || None, Some("linux"), Some(HashMap::new()));
        let node = NodeComputer::new(&computer);
        World { ws, computer, node, driver, _dir: dir }
    }

    fn actor(cancel: &CancellationToken) -> Actor {
        Actor { bot_id: "pip".into(), bot_name: "Pip".into(), cancel: cancel.clone(), check_active: Arc::new(|| -> Result<()> { Ok(()) }), unasked: false }
    }

    fn click() -> Value {
        json!({"action": "click", "pid": 4242, "element_token": "tok-submit"})
    }

    /// A click that was observed and checked, with what its approval was given for.
    async fn approved(w: &World) -> (Value, Option<Bound>) {
        let observed = w.node.observe(json!({"pid": 4242}), actor(&CancellationToken::new())).await.expect("observed");
        assert!(observed.is_object());
        w.node.preflight_act(click(), CancellationToken::new(), false).await.expect("checked")
    }

    fn refusal(result: Result<Value>) -> String {
        result.err().unwrap_or_else(|| panic!("it was refused")).message().to_owned()
    }

    #[tokio::test]
    async fn answers_through_the_one_computer_and_follows_its_settings() {
        let w = world();
        assert!(w.node.on(&w.ws) && w.node.can_preflight());
        let apps = w.node.apps(json!({}), actor(&CancellationToken::new())).await.expect("apps");
        assert_eq!(apps.at("apps").as_array().map(Vec::len), Some(1));
        w.ws.write().settings_mut().put("computerUse", Value::Bool(false));
        assert!(!w.node.on(&w.ws));
        let off = refusal(w.node.apps(json!({}), actor(&CancellationToken::new())).await);
        assert!(off.contains("turned off"), "{off}");
    }

    #[tokio::test]
    async fn is_refused_before_the_screen_is_read_when_the_job_is_no_longer_active() {
        let w = world();
        let mut stopped = actor(&CancellationToken::new());
        stopped.check_active = Arc::new(|| -> Result<()> { Err(Error::new("Native computer access was revoked.")) });
        let said = refusal(w.node.observe(json!({"pid": 4242}), stopped.clone()).await);
        assert_eq!(said, "Native computer access was revoked.");
        assert_eq!(refusal(w.node.apps(json!({}), stopped).await), said);
        let cancel = CancellationToken::new();
        cancel.cancel();
        assert!(w.node.apps(json!({}), actor(&cancel)).await.is_err());
        assert_eq!(w.driver.calls("list_apps") + w.driver.calls("get_window_state"), 0);
    }

    #[tokio::test]
    async fn acts_only_with_the_approval_its_own_check_gave() {
        let w = world();
        let (checked, bound) = approved(&w).await;
        assert!(!checked.at("window_id").is_null());
        let done = w.node.act(checked.clone(), bound, actor(&CancellationToken::new())).await.expect("acted");
        assert_eq!(done.at("ok"), &Value::Bool(true));
        assert_eq!(w.driver.calls("click"), 1);

        let none = refusal(w.node.act(checked.clone(), None, actor(&CancellationToken::new())).await);
        assert_eq!(none, GONE);
        let other: Bound = Arc::new(7_u8);
        assert_eq!(refusal(w.node.act(checked.clone(), Some(other), actor(&CancellationToken::new())).await), GONE);

        // An approval given by another computer is not this one's.
        let elsewhere = ComputerUse::new(&w.ws, Neighbours::default(), w.driver.clone(), || None, Some("linux"), Some(HashMap::new()));
        let foreign = NodeComputer::new(&elsewhere);
        let (_, held) = w.node.preflight_act(click(), CancellationToken::new(), false).await.expect("checked");
        assert_eq!(refusal(foreign.act(checked, held, actor(&CancellationToken::new())).await), GONE);
        assert_eq!(w.driver.calls("click"), 1);
    }

    #[tokio::test]
    async fn a_takeover_ends_what_was_approved() {
        let w = world();
        let (checked, bound) = approved(&w).await;
        let draining = w.computer.pause_and_drain();
        let paused = refusal(w.node.act(checked.clone(), bound.clone(), actor(&CancellationToken::new())).await);
        assert!(paused.contains("paused for takeover"), "{paused}");
        assert!(w.node.apps(json!({}), actor(&CancellationToken::new())).await.is_err());
        draining.await;
        w.computer.resume().await;
        // The gate is open again, but the approval given before the takeover stays refused.
        assert!(w.node.apps(json!({}), actor(&CancellationToken::new())).await.is_ok());
        let old = refusal(w.node.act(checked, bound, actor(&CancellationToken::new())).await);
        assert!(old.contains("paused for takeover"), "{old}");
        assert_eq!(w.driver.calls("click"), 0);
    }

    #[tokio::test]
    async fn cancelling_the_sessions_ends_an_approval_and_stops_the_driver() {
        let w = world();
        let (checked, bound) = approved(&w).await;
        w.node.cancel_sessions();
        let said = refusal(w.node.act(checked, bound, actor(&CancellationToken::new())).await);
        assert!(said.contains("settings changed"), "{said}");
        assert_eq!(w.driver.calls("click"), 0);
    }

    #[tokio::test]
    async fn gives_nothing_once_the_computer_is_gone() {
        let w = world();
        let World { node, computer, ws, driver, _dir } = w;
        let settings = ws.read().settings().clone();
        drop((computer, ws, driver));
        assert!(!node.enabled_in(&settings));
        assert!(node.apps(json!({}), actor(&CancellationToken::new())).await.is_err());
        let said = refusal(node.act(click(), None, actor(&CancellationToken::new())).await);
        assert!(said.contains("off on this node"), "{said}");
        node.cancel_sessions();
    }
}
