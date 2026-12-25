//! The Botkins harness sessions the gateway serves, by the engine's own session id. Follows
//! `desktop/desktop/harness/botkins-sessions.mjs`.
//!
//! The engine's config holds one provider per connection and one agent whose system text is
//! `PROMPT_PLACEHOLDER`, so it changes only when connections do and is never rewritten per chat or
//! per turn (each write makes the engine reload every folder it serves, seconds each). The engine
//! sends `x-opencode-session-id` on every model request, in every format; the gateway looks the
//! session up here to put its own prompt in place of the placeholder and to send the request on to
//! its own address (its Claude session, its speed). A request from no known session is refused.

use std::{
    collections::{BTreeMap, HashMap},
    fmt,
    sync::{Arc, LazyLock, Mutex, RwLock, Weak},
    task::{Poll, Waker},
};

use bk_base::{Json, Value, json::truthy};
use regex::Regex;

use crate::{cache_writes::WarmUsage, request_prompt::Api};

/// The header the engine names its session in, on every model request.
pub const SESSION_HEADER: &str = "x-opencode-session-id";

/// The stable agent's system text in the engine's config; the gateway puts the session's prompt in its place.
pub const PROMPT_PLACEHOLDER: &str = "<<botkins-session-prompt>>";

/// The native warmer appends this transient user message in all three protocols. The engine has no
/// separate request-kind header for a keep-alive.
pub const WARMING_PROMPT: &str = "Botkins cache keep-alive. Do no work and use no tools. Reply only with OK.";

/// Whether a request is a cache keep-alive: its last turn is the warmer's message.
pub fn is_warming_request(body: &Value, api: Api) -> bool {
    let history = if api == Api::Responses { body.at("input") } else { body.at("messages") };
    let Some(last) = history.as_array().and_then(|items| items.last()) else { return false };
    if last.text("role") != Some("user") {
        return false;
    }
    match last.at("content") {
        Value::String(text) => text == WARMING_PROMPT,
        Value::Array(parts) => {
            parts.len() == 1 && matches!(parts[0].text("type"), Some("text" | "input_text")) && parts[0].text("text") == Some(WARMING_PROMPT)
        }
        _ => false,
    }
}

static CONNECTION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^/c/([A-Za-z0-9_.-]+)(/.*)?$").expect("a fixed pattern"));

/// A connection's route under `/botkins`: `/c/<name><rest>`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConnectionRoute {
    pub connection: String,
    pub rest: String,
}

/// The gateway route a connection's provider entry points at: `/c/<name>` and what follows.
pub fn connection_route(path: &str) -> Option<ConnectionRoute> {
    let found = CONNECTION.captures(path)?;
    Some(ConnectionRoute { connection: found[1].to_owned(), rest: found.get(2).map_or_else(String::new, |rest| rest.as_str().to_owned()) })
}

/// A callback a session gives the gateway. Cloned with the session.
pub struct Callback<F: ?Sized>(pub Arc<F>);

impl<F: ?Sized> Clone for Callback<F> {
    fn clone(&self) -> Self {
        Self(self.0.clone())
    }
}

impl<F: ?Sized> fmt::Debug for Callback<F> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Callback")
    }
}

/// How the gateway answers one engine session.
#[derive(Clone, Debug, Default)]
pub struct SessionRoute {
    /// The connection id this session's model belongs to.
    pub connection: String,
    /// The session's system prompt. It replaces all system content of each of the session's requests.
    pub prompt: String,
    /// The engine's compaction prompt as its config has it. A request that leads with it keeps it.
    pub compaction_prompt: Option<String>,
    /// The session's bridge name (`botkins-` and 16 hex digits) when it has Botkins' tools. The model
    /// sees [`STABLE_BRIDGE`](crate::STABLE_BRIDGE) in its place.
    pub bridge: Option<String>,
    /// In plan mode: the only tools offered.
    pub plan_tools: Option<Vec<String>>,
    /// Tools the session never offers.
    pub denied_tools: Vec<String>,
    /// The most a reply may be, when the session caps it.
    pub max_output_tokens: Option<u64>,
    /// Each connection's name → the session's own gateway path for it (`/claude/s/<chat>`,
    /// `/key/openrouter`). Without any, the session's own connection goes to its usual path.
    pub routes: BTreeMap<String, String>,
    /// The session's tools reach the model as `execute` (code mode).
    pub code_mode: bool,
    /// A structured answer the session asks for.
    pub output_schema: Option<Value>,
    /// Who registered the session: a newer session of the same engine id may take its place, and
    /// only the owner removes it (`BotkinsSessions::delete`).
    pub owner: Option<u64>,
    /// Whether a cache keep-alive may be sent for this session now.
    pub can_warm: Option<Callback<dyn Fn() -> bool + Send + Sync>>,
    /// Told what a keep-alive request used.
    pub on_warm: Option<Callback<dyn Fn(WarmReport) + Send + Sync>>,
    /// Says what a compacted conversation starts with. Without it, that is what the engine wrote.
    pub history: Option<Callback<crate::history::HistoryHook>>,
}

/// What a keep-alive request used, with when and for which model.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WarmReport {
    pub usage: WarmUsage,
    /// When the request was made, in ms.
    pub at: i64,
    pub model: Option<String>,
}

impl SessionRoute {
    /// The gateway path of a connection for this session.
    pub fn route_for(&self, connection: &str) -> Option<String> {
        if !self.routes.is_empty() {
            return self.routes.get(connection).cloned();
        }
        (connection == self.connection).then(|| default_route(connection)).flatten()
    }

    pub(crate) fn can_warm(&self) -> bool {
        self.can_warm.as_ref().is_some_and(|can| (can.0)())
    }
}

/// The usual gateway path of a connection.
pub fn default_route(connection: &str) -> Option<String> {
    match connection {
        "chatgpt" | "claude" | "copilot" | "opencode" => Some(format!("/{connection}")),
        "openrouter" | "foundry" | "openai-api" => Some(format!("/key/{connection}")),
        _ => None,
    }
}

/// One registered session and the response being given to it now.
pub struct Session {
    pub route: SessionRoute,
    generation: Mutex<Option<Arc<Generation>>>,
}

impl Session {
    fn new(route: SessionRoute) -> Arc<Self> {
        Arc::new(Self { route, generation: Mutex::new(None) })
    }

    /// Holds the session's response back (see [`Generation::hold`]), when there is one open to steering.
    pub fn hold(&self) -> Option<Hold> {
        self.current()?.hold()
    }

    pub(crate) fn current(&self) -> Option<Arc<Generation>> {
        self.generation.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone()
    }

    fn set_current(&self, generation: Option<Arc<Generation>>) {
        *self.generation.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = generation;
    }

    /// Takes the current generation away, if it is `generation`.
    fn clear(&self, generation: &Arc<Generation>) {
        let mut current = self.generation.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if current.as_ref().is_some_and(|own| Arc::ptr_eq(own, generation)) {
            *current = None;
        }
    }
}

#[derive(Default)]
struct GenerationState {
    held: bool,
    interrupted: bool,
    /// The response ended or its connection closed.
    over: bool,
    waker: Option<Waker>,
}

/// The response being given to a session, open to steering until a tool or terminal frame goes through.
pub struct Generation {
    session: Weak<Session>,
    state: Mutex<GenerationState>,
}

/// The response held back, from `Generation::hold`.
pub struct Hold {
    generation: Arc<Generation>,
}

impl Hold {
    /// Lets the response go on, or, when `interrupted`, closes it.
    pub fn release(self, interrupted: bool) {
        let mut state = self.generation.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        state.held = false;
        if state.over {
            return;
        }
        state.interrupted = interrupted;
        if let Some(waker) = state.waker.take() {
            waker.wake();
        }
    }
}

impl Generation {
    /// Holds the response back so a tool call racing the interrupt can't reach the engine before
    /// the interrupt is acknowledged. None once a tool or terminal frame went through.
    pub fn hold(self: &Arc<Self>) -> Option<Hold> {
        let session = self.session.upgrade()?;
        if !session.current().is_some_and(|own| Arc::ptr_eq(&own, self)) {
            return None;
        }
        let mut state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if state.over {
            return None;
        }
        session.clear(self);
        state.held = true;
        Some(Hold { generation: self.clone() })
    }

    fn clear(self: &Arc<Self>) {
        if let Some(session) = self.session.upgrade() {
            session.clear(self);
        }
    }

    /// The response's body is asked for its next piece: not while held, never after an interrupt.
    pub(crate) fn gate(self: &Arc<Self>, waker: &Waker) -> Poll<Result<(), ()>> {
        let mut state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if state.interrupted {
            state.over = true;
            return Poll::Ready(Err(()));
        }
        if state.held {
            state.waker = Some(waker.clone());
            return Poll::Pending;
        }
        Poll::Ready(Ok(()))
    }

    /// The response is finished or its connection closed.
    pub(crate) fn finish(self: &Arc<Self>) {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).over = true;
        self.clear();
    }
}

// Once a call reaches the engine it may start immediately, before its tool event reaches the host.
const ENDINGS: [&str; 6] = ["error", "message_stop", "message_delta", "response.completed", "response.incomplete", "response.failed"];

/// What a frame of the answer says about steering: the response stays open to steering until a tool
/// or terminal frame goes through.
fn ends_generation(event: Option<&Value>) -> bool {
    let Some(event) = event else { return true };
    let kind = event.text("type");
    truthy(event.at("error"))
        || kind.is_some_and(|kind| ENDINGS.contains(&kind) || kind.contains("call"))
        || event.at("content_block").text("type").is_some_and(|kind| kind.contains("tool"))
        || event.at("item").text("type").is_some_and(|kind| kind.contains("call"))
        || event.at("choices").as_array().is_some_and(|choices| {
            choices.iter().any(|choice| {
                truthy(choice.at("finish_reason")) || truthy(choice.at("delta").at("tool_calls")) || truthy(choice.at("delta").at("function_call"))
            })
        })
}

/// Reads each frame of an answer for [`track_generation`]: `None` is a frame with nothing in it.
pub type Observer = Box<dyn FnMut(Option<&Value>) + Send>;

/// Exposes the current response of a session to steering. The returned observer reads each frame of
/// the answer; the generation is told when the response ends.
pub fn track_generation(session: &Arc<Session>) -> (Arc<Generation>, Observer) {
    let generation = Arc::new(Generation { session: Arc::downgrade(session), state: Mutex::new(GenerationState::default()) });
    session.set_current(Some(generation.clone()));
    let (watched, own) = (session.clone(), generation.clone());
    let observe = move |event: Option<&Value>| {
        if !watched.current().is_some_and(|current| Arc::ptr_eq(&current, &own)) {
            return;
        }
        if ends_generation(event) {
            watched.clear(&own);
        }
    };
    (generation, Box::new(observe))
}

/// The sessions the gateway serves.
#[derive(Default)]
pub struct BotkinsSessions {
    by_engine_id: RwLock<HashMap<String, Arc<Session>>>,
}

impl BotkinsSessions {
    /// Registers (or updates) one engine session.
    pub fn set(&self, engine_id: &str, route: SessionRoute) {
        if !engine_id.is_empty() {
            self.by_engine_id.write().unwrap_or_else(|poisoned| poisoned.into_inner()).insert(engine_id.to_owned(), Session::new(route));
        }
    }

    /// Gives a session another system prompt ([`crate::history::HistoryAnswer::prompt`]).
    pub(crate) fn renew(&self, engine_id: &str, prompt: &str) -> Option<Arc<Session>> {
        let mut held = self.by_engine_id.write().unwrap_or_else(|poisoned| poisoned.into_inner());
        let session = held.get_mut(engine_id)?;
        *session = Session::new(SessionRoute { prompt: prompt.to_owned(), ..session.route.clone() });
        Some(session.clone())
    }

    /// The session registered under an engine session id.
    pub fn get(&self, engine_id: &str) -> Option<Arc<Session>> {
        self.by_engine_id.read().unwrap_or_else(|poisoned| poisoned.into_inner()).get(engine_id).cloned()
    }

    /// Removes a session's entry; given `owner`, only while that session still owns it (a newer one may have taken it).
    pub fn delete(&self, engine_id: &str, owner: Option<u64>) {
        let mut held = self.by_engine_id.write().unwrap_or_else(|poisoned| poisoned.into_inner());
        if held.get(engine_id).is_some_and(|entry| owner.is_none() || entry.route.owner == owner) {
            held.remove(engine_id);
        }
    }

    /// Forgets every session.
    pub fn clear(&self) {
        self.by_engine_id.write().unwrap_or_else(|poisoned| poisoned.into_inner()).clear();
    }
}

#[cfg(test)]
mod tests {
    use std::{future::poll_fn, time::Duration};

    use futures_util::task::noop_waker_ref;

    use super::*;

    fn open() -> (Arc<Session>, Arc<Generation>, Observer) {
        let sessions = BotkinsSessions::default();
        sessions.set("s", SessionRoute::default());
        let session = sessions.get("s").expect("the session");
        let (generation, observe) = track_generation(&session);
        (session, generation, observe)
    }

    #[test]
    fn nothing_is_open_before_a_response() {
        let sessions = BotkinsSessions::default();
        sessions.set("s", SessionRoute::default());
        assert!(sessions.get("s").expect("the session").hold().is_none());
    }

    #[tokio::test]
    async fn a_held_response_waits_until_released() {
        let (session, generation, mut observe) = open();
        let hold = session.hold().expect("a response open to steering");
        assert!(session.hold().is_none(), "held once");
        let waiting = tokio::spawn({
            let generation = generation.clone();
            async move { poll_fn(|context| generation.gate(context.waker())).await }
        });
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert!(!waiting.is_finished(), "the body is not asked for more while held");
        hold.release(false);
        assert_eq!(waiting.await.expect("joined"), Ok(()));
        observe(Some(&serde_json::json!({"type": "message_stop"})));
        assert!(session.hold().is_none());
    }

    #[test]
    fn an_interrupt_closes_the_response() {
        let (session, generation, _observe) = open();
        session.hold().expect("open").release(true);
        assert_eq!(generation.gate(noop_waker_ref()), Poll::Ready(Err(())));
    }

    #[test]
    fn a_finished_response_cannot_be_held() {
        let (session, generation, _observe) = open();
        generation.finish();
        assert!(session.hold().is_none());
        assert!(generation.hold().is_none());
    }

    #[test]
    fn a_response_that_ended_ignores_a_late_release() {
        let (session, generation, _observe) = open();
        let hold = session.hold().expect("open");
        generation.finish();
        hold.release(true);
        assert_eq!(generation.gate(noop_waker_ref()), Poll::Ready(Ok(())), "an ended response is not closed again");
    }
}
