//! The tools a bot can use, as the features define them.

use std::sync::Arc;

use bk_base::{Error, Json, Map, Result, Value};
use parking_lot::Mutex;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

use crate::{Workspace, registry::BoxFuture, turns::Turn};

/// When a bot is told of a tool.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Defer {
    /// From the start.
    #[default]
    Never,
    /// When it looks for it, if that saves room.
    Auto,
}

/// What a tool answers.
#[derive(Clone, Debug, PartialEq)]
pub enum Answer {
    Text(String),
    /// JSON for the model, written out as text.
    Json(Value),
    /// A result with parts (text and pictures) or marked as failed, in the shape tools share:
    /// `{ content: [...], isError? }`.
    Whole(Value),
}

impl From<String> for Answer {
    fn from(text: String) -> Self {
        Self::Text(text)
    }
}

impl From<&str> for Answer {
    fn from(text: &str) -> Self {
        Self::Text(text.into())
    }
}

impl From<Value> for Answer {
    fn from(value: Value) -> Self {
        Self::Json(value)
    }
}

/// One use of a tool.
#[derive(Clone)]
pub struct Use {
    pub ws: Arc<Workspace>,
    pub turn: Arc<Turn>,
    pub call_id: String,
    pub args: Value,
    /// Ends when the turn is stopped.
    pub cancel: CancellationToken,
}

impl Use {
    pub fn text(&self, key: &str) -> Option<&str> {
        self.args.text(key)
    }
}

type Handler = Arc<dyn Fn(Use) -> BoxFuture<Result<Answer>> + Send + Sync>;
type Preparer = Arc<dyn Fn(Use) -> BoxFuture<Result<Prepared>> + Send + Sync>;
type Wrappers = Arc<dyn Fn(Handler) -> Handler + Send + Sync>;

/// One tool's part of a shared question or permission card, bound to the offered tool.
pub struct Prepared {
    pub permission: bool,
    pub request: Value,
    pub binding: Option<Value>,
    /// Rechecks the binding before the card is shown and again when answered.
    pub validate: Option<Arc<dyn Fn() -> Result<()> + Send + Sync>>,
    pub finish: Arc<dyn Fn(Value) -> BoxFuture<Result<Answer>> + Send + Sync>,
}

fn expired() -> Error {
    Error::new("This tool request is no longer active.")
}

/// Run the same wrappers once, suspending them where the tool would ask. The card owns
/// the continuation. No spawned task or detached handler survives a dropped request.
async fn stage(used: Use, prepare: Preparer, wrappers: Option<Wrappers>) -> Result<Prepared> {
    let cancel = used.cancel.clone();
    let stopped = used.turn.cancel.clone();
    let (ready, receive) = oneshot::channel();
    let ready = Mutex::new(Some(ready));
    let inner: Handler = Arc::new(move |used| {
        let send = ready.lock().take();
        let prepare = prepare.clone();
        Box::pin(async move {
            let send = send.ok_or_else(expired)?;
            let prepared = prepare(used).await?;
            let finish = prepared.finish.clone();
            let (answer, wait) = oneshot::channel();
            send.send((prepared, answer)).map_err(|_| expired())?;
            finish(wait.await.map_err(|_| expired())?).await
        })
    });
    let handler = match wrappers {
        Some(wrap) => wrap(inner),
        None => inner,
    };
    let mut call = handler(used);
    let (mut prepared, answer) = tokio::select! {
        biased;
        _ = cancel.cancelled() => return Err(expired()),
        _ = stopped.cancelled() => return Err(expired()),
        result = &mut call => return Err(result.err().unwrap_or_else(expired)),
        value = receive => value.map_err(|_| expired())?,
    };
    let pending = Mutex::new(Some((answer, call)));
    prepared.finish = Arc::new(move |decision| {
        let pending = pending.lock().take();
        let (cancel, stopped) = (cancel.clone(), stopped.clone());
        Box::pin(async move {
            let (answer, call) = pending.ok_or_else(expired)?;
            answer.send(decision).map_err(|_| expired())?;
            tokio::select! {
                biased;
                _ = cancel.cancelled() => Err(expired()),
                _ = stopped.cancelled() => Err(expired()),
                result = call => result,
            }
        })
    });
    Ok(prepared)
}

#[derive(Clone)]
pub struct Tool {
    pub name: String,
    pub description: String,
    /// JSON Schema of what it takes.
    pub parameters: Value,
    /// The family its policy goes by ("tasks", "wiki").
    pub family: Option<&'static str>,
    pub defer: Defer,
    /// Whether it runs without asking the person.
    pub skip_permission: bool,
    pub read_only: Option<bool>,
    /// Anything else other parts of the host know about it (`shortDescription`, `searchHint`,
    /// `mcpServer`, `annotations`, `sourceMeta`).
    pub about: Map,
    handler: Handler,
    prepare: Option<Preparer>,
    wrappers: Option<Wrappers>,
}

impl Tool {
    pub fn new<F: Future<Output = Result<Answer>> + Send + 'static>(
        name: impl Into<String>,
        description: impl Into<String>,
        parameters: Value,
        handler: impl Fn(Use) -> F + Send + Sync + 'static,
    ) -> Self {
        Self {
            name: name.into(),
            description: description.into(),
            parameters,
            family: None,
            defer: Defer::Never,
            skip_permission: true,
            read_only: None,
            about: Map::new(),
            handler: Arc::new(move |used| Box::pin(handler(used))),
            prepare: None,
            wrappers: None,
        }
    }

    pub fn family(mut self, family: &'static str) -> Self {
        self.family = Some(family);
        self
    }

    pub fn deferred(mut self) -> Self {
        self.defer = Defer::Auto;
        self
    }

    pub fn reads(mut self) -> Self {
        self.read_only = Some(true);
        self
    }

    pub fn writes(mut self) -> Self {
        self.read_only = Some(false);
        self
    }

    pub fn asks(mut self) -> Self {
        self.skip_permission = false;
        self
    }

    pub fn about(mut self, key: &str, value: impl Into<Value>) -> Self {
        self.about.insert(key.into(), value.into());
        self
    }

    pub fn run(&self, used: Use) -> BoxFuture<Result<Answer>> {
        (self.handler)(used)
    }

    pub fn preparing<F: Future<Output = Result<Prepared>> + Send + 'static>(mut self, prepare: impl Fn(Use) -> F + Send + Sync + 'static) -> Self {
        self.prepare = Some(Arc::new(move |used| Box::pin(prepare(used))));
        self
    }

    /// Staged tools can open a shared approval and must retain their order.
    pub fn staged(&self) -> bool {
        self.prepare.is_some()
    }

    pub fn prepare(&self, used: Use) -> Option<BoxFuture<Result<Prepared>>> {
        Some(Box::pin(stage(used, self.prepare.clone()?, self.wrappers.clone())))
    }

    /// The same tool with something done around its handler.
    pub fn wrap(mut self, around: impl Fn(Use, Handler) -> BoxFuture<Result<Answer>> + Send + Sync + 'static) -> Self {
        let around = Arc::new(around);
        let wrap = move |inner: Handler| -> Handler {
            let around = around.clone();
            Arc::new(move |used| around(used, inner.clone()))
        };
        self.handler = wrap(self.handler);
        let previous = self.wrappers.take();
        self.wrappers = Some(Arc::new(move |inner| {
            wrap(match &previous {
                Some(earlier) => earlier(inner),
                None => inner,
            })
        }));
        self
    }
}

/// A feature that gives bots tools.
pub trait ToolSource: Send + Sync {
    /// The tools for this turn. Which ones there are can depend on the chat, the bot and who asks.
    fn tools(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Vec<Tool>;

    /// What has to be found out before a turn's tools are listed, when this source has any of that.
    /// A session is opened only after it.
    fn ready(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>) -> Option<BoxFuture<()>> {
        None
    }
}
