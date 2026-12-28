//! The table of control calls, and what a call is given.
//!
//! A control call is `"<area>.<verb>"([...args], { signal })` in JavaScript. Here it is a function of a
//! [`Req`]: the arguments by place, the workspace, the host's own parts (the [`Terminal`]) and the
//! token that ends when the caller goes away. Nearly every call looks a thing up by the words a
//! person typed and then makes one of the workspace's calls ([`Req::handler`]).

use std::{
    collections::BTreeMap,
    future::Future,
    panic::Location,
    sync::Arc,
    time::{Duration, Instant},
};

use bk_base::{Error, Json, Result, Value, js, json};
use bk_core::{Args, BoxFuture, Call, Caller, Workspace};
use tokio_util::sync::CancellationToken;

use crate::terminal::Terminal;

/// What every call is given.
#[derive(Clone)]
pub struct Req {
    pub ws: Arc<Workspace>,
    pub terminal: Arc<dyn Terminal>,
    pub args: Args,
    /// Ends when the caller goes away.
    pub cancel: CancellationToken,
    /// Every control call there is, in order of name (what `methods` lists).
    pub names: Arc<Vec<String>>,
    /// The change counter, for the calls that wait.
    pub counter: Arc<crate::control::Counter>,
    /// What the calls keep about the person's other computers.
    pub(crate) elsewhere: Arc<crate::remote::Elsewhere>,
}

static NOTHING: Value = Value::Null;

/// How long a field may take to make before the log says which one, and who asked for it.
const LONG_FIELD: Duration = Duration::from_millis(250);

impl Req {
    /// The argument at this place; null when there is none.
    pub fn arg(&self, index: usize) -> &Value {
        self.args.at(index)
    }

    /// `argument ?? {}`: the argument, or an empty object when there is none or it is null.
    pub fn object(&self, index: usize) -> Value {
        if self.arg(index).is_null() { json!({}) } else { self.arg(index).clone() }
    }

    /// Whether the caller gave an argument at this place at all (a null is one).
    pub fn has(&self, index: usize) -> bool {
        index < self.args.0.len()
    }

    /// The argument, or `{}` when there is none (`= {}` of a destructuring).
    pub fn options(&self, index: usize) -> &Value {
        static EMPTY: std::sync::LazyLock<Value> = std::sync::LazyLock::new(|| json!({}));
        if self.has(index) { self.arg(index) } else { &EMPTY }
    }

    /// Whether the last argument carries the mark `{ agreed: true }` of a caller that got a yes.
    pub fn agreed(&self, index: usize) -> bool {
        self.arg(index).get("agreed") == Some(&json!(true))
    }

    /// One of the workspace's own calls, made as the owner at this computer.
    pub async fn handler(&self, method: &str, args: Vec<Value>) -> Result<Value> {
        self.ws.call(Call { ws: self.ws.clone(), method: method.into(), args: Args(args), caller: Caller::local(), cancel: self.cancel.clone() }).await
    }

    /// One of the workspace's own calls, made for a person that the command line names (`--as`), still at this computer.
    pub async fn handler_as(&self, person: &str, method: &str, args: Vec<Value>) -> Result<Value> {
        let caller = Caller { person: person.to_owned(), device: None };
        self.ws.call(Call { ws: self.ws.clone(), method: method.into(), args: Args(args), caller, cancel: self.cancel.clone() }).await
    }

    /// What the app shows under this name (`snapshot().<name>` of the JavaScript host), when a feature shows it.
    ///
    /// It is made as the window and the Link make it: what changes with every word of a turn with the state held, beside
    /// those turns, and everything else while others go on. A list of workers can take seconds: it reads steps from disk.
    #[track_caller]
    pub fn shown(&self, name: &str) -> Option<Value> {
        let field = self.ws.registry().shown().iter().find(|shown| shown.name == name)?;
        if field.from.iter().any(|from| matches!(*from, "live" | "stream")) {
            return Some((field.make)(&self.ws, &self.ws.read()));
        }
        let began = Instant::now();
        let made = match &field.asked {
            Some(asked) => asked(&self.ws),
            None => (field.make)(&self.ws, &self.ws.snapshot()),
        };
        let took = began.elapsed();
        if took >= LONG_FIELD {
            let at = Location::caller();
            tracing::warn!("[slow] {name} took {} ms to make for {}:{}, with the state free", took.as_millis(), at.file(), at.line());
        }
        Some(made)
    }

    /// Whether a call of this name is there to make.
    pub fn answers(&self, method: &str) -> bool {
        self.ws.registry().has(method)
    }
}

/// A call's work.
pub type Handler = Arc<dyn Fn(Req) -> BoxFuture<Result<Value>> + Send + Sync>;

/// The calls, by name.
#[derive(Default)]
pub struct Api {
    calls: BTreeMap<String, Handler>,
}

impl Api {
    /// A call that waits.
    pub fn add<F, Fut>(&mut self, name: &'static str, call: F)
    where
        F: Fn(Req) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<Value>> + Send + 'static,
    {
        self.add_named(name.to_owned(), call);
    }

    /// A call whose name is known only now (one of the workspace's own, passed through).
    pub fn add_named<F, Fut>(&mut self, name: String, call: F)
    where
        F: Fn(Req) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<Value>> + Send + 'static,
    {
        assert!(!self.calls.contains_key(&name), "Two control calls have the name {name}.");
        self.calls.insert(name, Arc::new(move |req| Box::pin(call(req))));
    }

    /// A call that is answered at once.
    pub fn now(&mut self, name: &'static str, call: impl Fn(&Req) -> Result<Value> + Send + Sync + 'static) {
        self.add(name, move |req| {
            let answered = call(&req);
            async move { answered }
        });
    }

    /// A call that hands its arguments to a call of the workspace once they are checked.
    pub fn thin(&mut self, name: &'static str, handler: &'static str, args: impl Fn(&Req) -> Result<Vec<Value>> + Send + Sync + 'static) {
        self.add(name, move |req| {
            let given = args(&req);
            async move { req.handler(handler, given?).await }
        });
    }

    pub fn get(&self, name: &str) -> Option<&Handler> {
        self.calls.get(name)
    }

    pub fn has(&self, name: &str) -> bool {
        self.calls.contains_key(name)
    }

    /// Every call, in order of name.
    pub fn names(&self) -> Vec<String> {
        self.calls.keys().cloned().collect()
    }
}

/// A refusal of what a caller gave, with the code a script can test.
pub fn bad(message: impl Into<String>) -> Error {
    Error::coded("BAD_ARGUMENT", message)
}

/// A call that loses something refuses without the mark `{ agreed: true }` (`needsYesToLose`).
pub fn needs_yes_to_lose(options: &Value, what: &str, command: &str) -> Result<()> {
    if options.get("agreed") == Some(&json!(true)) {
        return Ok(());
    }
    Err(coded(
        "NEEDS_YES",
        format!(
            "{what} needs a yes, because it cannot be got back. Show that to the person, and give `{{ \"agreed\": true }}` as the last argument (on the command line, `{command} --yes`)."
        ),
    ))
}

/// A refusal with its own code.
pub fn coded(code: &str, message: impl Into<String>) -> Error {
    Error::coded(code, message)
}

/// Text that has to be there: not empty, not blank, no longer than `max` characters. The answer is
/// trimmed. `what` finishes "Give …".
pub fn text(value: &Value, max: usize, what: &str) -> Result<String> {
    match value.as_str() {
        Some(given) if !js::trim(given).is_empty() && js::len(given) <= max => Ok(js::trim(given).to_owned()),
        _ => Err(bad(format!("Give {what}."))),
    }
}

/// `String(value ?? "").trim()` for a reference a caller typed: what `ref` is when it isn't text.
pub fn typed(value: &Value) -> String {
    if value.is_null() { String::new() } else { js::trim(&js::string(value)).to_owned() }
}

/// An object's fields, when a value is one (not an array).
pub fn plain(value: &Value) -> bool {
    value.is_object()
}

/// A time as the command line shows it: ISO text, or null when there is none (`value ? new Date(value).toISOString() : null`).
pub fn when(value: &Value) -> Value {
    match value.as_f64() {
        Some(ms) if ms != 0.0 => json!(bk_base::time::iso(ms as i64)),
        _ => Value::Null,
    }
}

/// An object made of the fields that are there.
pub fn view<const N: usize>(fields: [(&str, Option<Value>); N]) -> Value {
    let mut map = bk_base::Map::new();
    for (key, value) in fields {
        if let Some(value) = value {
            map.insert(key.to_owned(), value);
        }
    }
    Value::Object(map)
}

/// `...(value && { key: value })`: the field when the value counts as true.
pub fn when_set(value: &Value) -> Option<Value> {
    bk_base::json::truthy(value).then(|| value.clone())
}

/// A field of an object, or null.
pub fn field<'a>(value: &'a Value, key: &str) -> &'a Value {
    value.get(key).unwrap_or(&NOTHING)
}

/// The text of a field, or "".
pub fn words<'a>(value: &'a Value, key: &str) -> &'a str {
    value.text(key).unwrap_or("")
}

/// JavaScript's idea of true: not null, false, 0, NaN or "".
pub fn truth(value: &Value) -> bool {
    bk_base::json::truthy(value)
}
