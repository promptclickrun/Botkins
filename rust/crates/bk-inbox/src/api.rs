//! The API an outside agent calls, the same for every way in (HTTP, MCP, A2A, the command line).
//! Follows `external-agents/inbox-api.mjs`. A call is bound to a caller that signed in, never to a
//! principal id from the wire, and every call goes through the service again, which reads the
//! principal's current policy each time.

use std::sync::{Arc, LazyLock};

use base64::{Engine, engine::general_purpose::STANDARD};
use bk_base::{Json, Value, json};

use crate::{
    bindings::{Binding, Round},
    contract::{self, OPERATIONS},
    fault::{Done, Fault},
    policy::Decision,
    principals::{Caller, Principals},
    service::{Attachment, External, Host, Listening},
};

/// The tools list, as the JavaScript makes it from the schemas (`tests/generate.mjs` writes it).
static TOOLS: LazyLock<Vec<Value>> = LazyLock::new(|| serde_json::from_str(include_str!("inbox_tools.json")).unwrap_or_default());

/// `{ name, description, inputSchema }` of every tool, in order.
pub fn tools() -> &'static [Value] {
    &TOOLS
}

/// What a call of the API needs from the service behind it.
pub trait Calls {
    fn bots(&self) -> Done<Value>;
    fn read(&self, bot_id: &str, options: &Value) -> Done<Value>;
    fn available(&self, bot_id: &str, options: &Value) -> Done<Vec<Value>>;
    fn get(&self, bot_id: &str, request_id: &str) -> Done<Value>;
    fn upload(&self, bot_id: &str, bytes: &[u8]) -> Done<(String, i64)>;
    fn attachment(&self, bot_id: &str, event_id: &str, attachment_id: &str) -> Done<Attachment>;
    fn mutate(&self, bot_id: &str, input: &Value) -> Done<Value>;
}

fn bad(message: &str) -> Fault {
    Fault::inbox("INVALID_INPUT", message)
}

/// Runs one operation by name with its arguments, checked as the schema says.
pub fn invoke(api: &dyn Calls, name: &str, args: &Value) -> Done<Value> {
    if !OPERATIONS.contains(&name) {
        return Err(bad("Unknown operation."));
    }
    let operation = contract::operation(name, args)?;
    let bot = operation.bot_id.as_deref().unwrap_or_default();
    let fields = &operation.fields;
    match name {
        "bots" => api.bots(),
        "read" => api.read(bot, fields),
        "available" => Ok(json!({"requests": api.available(bot, fields)?})),
        "get" => api.get(bot, fields.text("requestId").unwrap_or_default()),
        "upload" => {
            let text = fields.text("base64").unwrap_or_default();
            let bytes = STANDARD.decode(text).ok().filter(|bytes| STANDARD.encode(bytes) == text).ok_or_else(|| bad("Use padded base64."))?;
            let (sha256, size) = api.upload(bot, &bytes)?;
            Ok(json!({"sha256": sha256, "sizeBytes": size}))
        }
        "attachment" => {
            let file = api.attachment(bot, fields.text("eventId").unwrap_or_default(), fields.text("attachmentId").unwrap_or_default())?;
            Ok(json!({"name": file.name, "mediaType": file.media_type, "base64": STANDARD.encode(&file.bytes)}))
        }
        command => {
            let mut input = bk_base::Map::new();
            input.insert("type".into(), json!(command));
            if let Some(map) = fields.as_object() {
                input.extend(map.iter().map(|(key, value)| (key.clone(), value.clone())));
            }
            api.mutate(bot, &Value::Object(input))
        }
    }
}

/// What the transport answers for an error: its code, and whether the caller may try again.
pub fn failure(error: &Fault) -> (&'static str, bool) {
    let code = match error {
        Fault::Inbox { code, .. } => code,
        Fault::Agent { code, .. } if code == "BAD_REQUEST" => "INVALID_INPUT",
        Fault::Agent { .. } => "FORBIDDEN",
        Fault::Busy => "UNAVAILABLE",
        Fault::Internal(_) => {
            tracing::error!("External Inbox operation failed: INTERNAL");
            "INTERNAL"
        }
    };
    (code, code == "CLAIMED" || code == "UNAVAILABLE")
}

/// `{ error: { code, retryable } }`.
pub fn failure_body(error: &Fault) -> Value {
    let (code, retryable) = failure(error);
    json!({"error": {"code": code, "retryable": retryable}})
}

/// The bots of this host: `(id, name)`.
pub type Bots = Arc<dyn Fn() -> Vec<(String, String)> + Send + Sync>;

/// The API bound to one caller.
#[derive(Clone)]
pub struct Scoped {
    caller: Caller,
    principals: Arc<Principals>,
    external: External,
    host: Host,
    bots: Bots,
}

impl Scoped {
    /// Binds the API to a caller that signed in.
    pub fn new(caller: Caller, principals: Arc<Principals>, external: External, host: Host, bots: Bots) -> Self {
        Self { caller, principals, external, host, bots }
    }

    pub fn principal_id(&self) -> &str {
        self.caller.principal_id()
    }

    pub fn authorize(&self, action: &str, context: &Value) -> Done<Decision> {
        self.principals.authorize(&self.caller, action, context)
    }

    /// The bots this caller may see.
    pub fn bot_list(&self) -> Done<Vec<(String, String)>> {
        let list = (self.bots)();
        let ids: Vec<String> = list.iter().map(|(id, _)| id.clone()).collect();
        let visible = self.principals.bots_for(&self.caller, "view", &ids)?;
        Ok(list.into_iter().filter(|(id, _)| visible.contains(id)).collect())
    }

    /// Calls `wake` when something happens in this bot's Inbox that this caller may see.
    pub fn subscribe(&self, bot_id: &str, wake: impl Fn() + Send + Sync + 'static) -> Done<Listening> {
        self.read(bot_id, &json!({"limit": 1}))?;
        let (principal, bot) = (self.caller.principal_id().to_owned(), bot_id.to_owned());
        let this = self.clone();
        Ok(self.host.subscribe(move |notice| {
            if notice.principal_id != principal || notice.bot_id != bot {
                return;
            }
            let seen = this.authorize("bot.view", &json!({"botId": bot})).is_ok_and(|view| view.ok)
                && this.authorize("bot.receive", &json!({"botId": bot})).is_ok_and(|receive| receive.ok);
            if seen {
                wake();
            }
        }))
    }

    /// Calls `wake` when anyone's access changed.
    pub fn on_access_change(&self, wake: impl Fn() + Send + Sync + 'static) -> Listening {
        self.host.on_access_change(move |_| wake())
    }

    pub fn rounds(&self, bot_id: &str, task_id: &str) -> Done<Vec<Round>> {
        self.external.rounds(&self.caller, bot_id, task_id)
    }

    pub fn a2a_request(&self, bot_id: &str, input: &Value, binding: &Binding) -> Done<String> {
        self.external.a2a_request(&self.caller, bot_id, input, binding)
    }

    pub fn cancel_input(&self, bot_id: &str, request_id: &str) -> Done<()> {
        self.external.cancel_input(&self.caller, bot_id, request_id)
    }

    pub fn end_remote(&self, bot_id: &str, request_id: &str, lease_id: &str, outcome: &str) -> Done<()> {
        self.external.end_remote(&self.caller, bot_id, request_id, lease_id, outcome)
    }

    pub fn subscribe_webhook(&self, bot_id: &str, options: &Value, target: &str) -> Done<String> {
        self.external.subscribe_webhook(&self.caller, bot_id, options, target)
    }

    pub fn unsubscribe_webhook(&self, subscription_id: &str) -> Done<()> {
        self.external.unsubscribe_webhook(&self.caller, subscription_id)
    }
}

impl Calls for Scoped {
    fn bots(&self) -> Done<Value> {
        let list = self.bot_list()?;
        Ok(json!({"bots": list.into_iter().map(|(id, name)| json!({"id": id, "name": name})).collect::<Vec<_>>()}))
    }

    fn read(&self, bot_id: &str, options: &Value) -> Done<Value> {
        self.external.read(&self.caller, bot_id, options)
    }

    fn available(&self, bot_id: &str, options: &Value) -> Done<Vec<Value>> {
        self.external.available(&self.caller, bot_id, options)
    }

    fn get(&self, bot_id: &str, request_id: &str) -> Done<Value> {
        self.external.get(&self.caller, bot_id, request_id)
    }

    fn upload(&self, bot_id: &str, bytes: &[u8]) -> Done<(String, i64)> {
        self.external.upload(&self.caller, bot_id, bytes)
    }

    fn attachment(&self, bot_id: &str, event_id: &str, attachment_id: &str) -> Done<Attachment> {
        self.external.attachment(&self.caller, bot_id, event_id, attachment_id)
    }

    fn mutate(&self, bot_id: &str, input: &Value) -> Done<Value> {
        self.external.mutate(&self.caller, bot_id, input)
    }
}
