//! What the features offer: the calls they answer, the tools they give a bot, and what they show.

use std::{
    collections::{BTreeSet, HashMap},
    future::Future,
    pin::Pin,
    sync::Arc,
};

use bk_base::{Error, Result, Value};
use bk_state::{Bot, Chat, State};

use crate::{Call, Sender, Turn, Workspace, tools::ToolSource};

pub type BoxFuture<T> = Pin<Box<dyn Future<Output = T> + Send>>;
type Handler = Arc<dyn Fn(Call) -> BoxFuture<Result<Value>> + Send + Sync>;
type Shows = Arc<dyn Fn(&Arc<Workspace>, &State) -> Value + Send + Sync>;
type Readies = Arc<dyn Fn(&Arc<Workspace>) + Send + Sync>;
type Asked = Arc<dyn Fn(&Arc<Workspace>) -> Value + Send + Sync>;
type Says = Arc<dyn Fn(&Prompting) -> String + Send + Sync>;
type Adds = Arc<dyn Fn(&Sending) -> String + Send + Sync>;

/// For whom a prompt is written.
pub struct Prompting<'a> {
    pub ws: &'a Arc<Workspace>,
    pub state: &'a State,
    /// The chat as the session has it: a helper's view of it, too.
    pub chat: &'a Chat,
    pub bot: &'a Bot,
    /// The turn, or nothing for a session that is opened ahead of one.
    pub turn: Option<&'a Arc<Turn>>,
    /// Who the message is from.
    pub sender: &'a Sender,
    /// Whether only the owner reads the chat, and no outside agent asked.
    pub owner_only: bool,
    /// Whether a person is there: no helper, and no panel's own chat.
    pub interactive: bool,
    /// Whether an outside agent asked.
    pub external: bool,
    /// Whether the routine asked for little context.
    pub light: bool,
    /// How much the model can read, when that is known.
    pub window: Option<u64>,
}

/// A request that is about to go to a bot's session. The state is free: what is added may read it, and change it.
pub struct Sending<'a> {
    pub ws: &'a Arc<Workspace>,
    pub turn: &'a Arc<Turn>,
    /// The bot that is asked.
    pub bot: &'a str,
    /// The request, without anything that was added to it.
    pub request: &'a str,
    /// What the person wrote.
    pub said: &'a str,
    /// Which session it goes to. One that begins anew has another name.
    pub session: &'a str,
}

/// A field of the workspace as the apps see it (`Workspace.snapshot` in the JavaScript host).
#[derive(Clone)]
pub struct Shown {
    pub name: &'static str,
    /// What it is made of: names of collections and keys of the state, or marks a feature makes.
    pub from: &'static [&'static str],
    pub make: Shows,
    /// Called before it is made for the first time, while the state is free.
    pub ready: Option<Readies>,
    /// Makes it for one who asks once and doesn't hold the state, when a snapshot of the state isn't enough for that:
    /// what is read of the turns that run has to be of the same moment.
    pub asked: Option<Asked>,
}

/// Filled once, when the host starts.
#[derive(Default)]
pub struct Registry {
    calls: HashMap<&'static str, Handler>,
    replaced: BTreeSet<&'static str>,
    shown: Vec<Shown>,
    tools: Vec<Arc<dyn ToolSource>>,
    says: HashMap<&'static str, Says>,
    adds: HashMap<&'static str, Adds>,
}

impl Registry {
    /// Answers a call that has to wait for something.
    pub fn call<F: Future<Output = Result<Value>> + Send + 'static>(&mut self, method: &'static str, answer: impl Fn(Call) -> F + Send + Sync + 'static) {
        self.put(method, Arc::new(move |call| Box::pin(answer(call))));
    }

    /// Answers a call at once.
    pub fn answer(&mut self, method: &'static str, answer: impl Fn(&Call) -> Result<Value> + Send + Sync + 'static) {
        self.put(
            method,
            Arc::new(move |call| {
                let answered = answer(&call);
                Box::pin(async move { answered })
            }),
        );
    }

    /// Answers a call that reads or works on files for longer than a moment, off the threads that
    /// answer the others.
    pub fn work(&mut self, method: &'static str, answer: impl Fn(&Call) -> Result<Value> + Send + Sync + 'static) {
        let answer = Arc::new(answer);
        self.put(
            method,
            Arc::new(move |call| {
                let answer = answer.clone();
                Box::pin(async move {
                    tokio::task::spawn_blocking(move || answer(&call)).await.unwrap_or_else(|_| Err(Error::system("a call ended without an answer")))
                })
            }),
        );
    }

    /// Shows a field to the apps, made again when something in `from` changes.
    pub fn show(&mut self, name: &'static str, from: &'static [&'static str], make: impl Fn(&Arc<Workspace>, &State) -> Value + Send + Sync + 'static) {
        self.shown.retain(|shown| shown.name != name);
        self.shown.push(Shown { name, from, make: Arc::new(make), ready: None, asked: None });
    }

    /// Gives a field its [`Shown::asked`].
    pub fn asked(&mut self, name: &'static str, make: impl Fn(&Arc<Workspace>) -> Value + Send + Sync + 'static) {
        if let Some(shown) = self.shown.iter_mut().find(|shown| shown.name == name) {
            shown.asked = Some(Arc::new(make));
        }
    }

    /// Reads what a field needs of the disk before the state is held to make it for the first time: everyone waits meanwhile.
    pub fn ready(&mut self, name: &'static str, read: impl Fn(&Arc<Workspace>) + Send + Sync + 'static) {
        if let Some(shown) = self.shown.iter_mut().find(|shown| shown.name == name) {
            shown.ready = Some(Arc::new(read));
        }
    }

    /// Says a part of what a bot is told at the start of a conversation, by its name in
    /// `instructionParts` of the JavaScript host ("wiki", "project", "notes"). What it says must
    /// stay the same while nothing changed: a session is told of every difference.
    pub fn says(&mut self, part: &'static str, say: impl Fn(&Prompting) -> String + Send + Sync + 'static) {
        self.says.insert(part, Arc::new(say));
    }

    /// The part of a prompt by this name, or nothing when no feature says it.
    pub fn part(&self, name: &str, prompting: &Prompting) -> String {
        self.says.get(name).map(|say| say(prompting)).unwrap_or_default()
    }

    /// Adds something to a request when it is sent, to be told once: teammates at work, the notes of a
    /// project. It is never kept for a restart, nor part of what the session was told when it began.
    pub fn adds(&mut self, name: &'static str, add: impl Fn(&Sending) -> String + Send + Sync + 'static) {
        self.adds.insert(name, Arc::new(add));
    }

    /// What the feature of this name adds to a request. The engine says when each is asked
    /// (`bk_engine::ADDED`).
    pub fn added(&self, name: &str, sending: &Sending) -> String {
        self.adds.get(name).map(|add| add(sending)).unwrap_or_default()
    }

    /// Every part of a prompt and every addition to a request that a feature says, in order of name.
    pub fn said(&self) -> Vec<&'static str> {
        let mut names: Vec<&'static str> = self.says.keys().chain(self.adds.keys()).copied().collect();
        names.sort_unstable();
        names
    }

    pub fn tools(&mut self, source: Arc<dyn ToolSource>) {
        self.tools.push(source);
    }

    fn put(&mut self, method: &'static str, answer: Handler) {
        if self.calls.insert(method, answer).is_some() {
            self.replaced.insert(method);
        }
    }

    /// The calls that two parts of the host answer, in order of name: the later one's answer is the one given.
    pub fn replaced(&self) -> Vec<&'static str> {
        self.replaced.iter().copied().collect()
    }

    pub fn has(&self, method: &str) -> bool {
        self.calls.contains_key(method)
    }

    /// Every call that is answered, in order of name.
    pub fn methods(&self) -> Vec<&'static str> {
        let mut methods: Vec<&'static str> = self.calls.keys().copied().collect();
        methods.sort_unstable();
        methods
    }

    pub fn shown(&self) -> &[Shown] {
        &self.shown
    }

    pub fn tool_sources(&self) -> &[Arc<dyn ToolSource>] {
        &self.tools
    }

    /// Makes the call, or gives nothing when no feature answers it.
    pub fn dispatch(&self, call: Call) -> Option<BoxFuture<Result<Value>>> {
        self.calls.get(&*call.method).map(|handler| handler(call))
    }
}
