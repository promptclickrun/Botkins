//! The control calls of a host, and the dispatcher that answers the socket with them.
//!
//! This follows `control.mjs` (`dispatcher`, the refusal of references to saved credentials, the
//! unknown-call sentence) and `control-start.mjs` (`changeCounter`, `ownFolder`, what the app's
//! socket refuses).

use std::{collections::HashMap, path::Path, sync::Arc, time::Duration};

use bk_base::{Error, Result, Value, js, json};
use bk_core::{Args, BoxFuture, Workspace};
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

use crate::{
    api::{Api, Req},
    coverage,
    remote::Elsewhere,
    socket::{self, Dispatch, Info, Listening},
    terminal::Terminal,
};

/// How long a call that waits for a change waits.
pub const WAIT: Duration = Duration::from_millis(25_000);

/// `false`: a caller on the socket gives the value it has, and cannot use a saved credential by
/// reference. The owner agreed to this on 2026-11-21: nothing that reaches a saved secret runs from
/// the command line.
pub const CREDENTIAL_REFERENCES_ON_THE_SOCKET: bool = false;

/// The calls that refuse a `$credential` reference anywhere in what they are given.
const WITHOUT_REFERENCES: [&str; 3] = ["plugins.install", "plugins.configure", "chat.respond"];

const CHOSEN_IN_THE_APP: &str = "A saved credential is chosen in the app's window or on a paired phone. From the command line, give the value itself";

fn no_references(name: &str) -> String {
    format!("{CHOSEN_IN_THE_APP}{}", if name.starts_with("plugins.") { " (`--settings`, or the hidden question)." } else { "." })
}

/// Whether a value holds a reference to a saved credential, `{ "$credential": id }`, at any depth to 8.
pub(crate) fn holds_reference(value: &Value, depth: usize) -> bool {
    if depth > 8 {
        return false;
    }
    match value {
        Value::Object(map) => map.contains_key("$credential") || map.values().any(|inner| holds_reference(inner, depth + 1)),
        Value::Array(items) => items.iter().any(|inner| holds_reference(inner, depth + 1)),
        _ => false,
    }
}

/// What the desktop app's own socket refuses, and what each says (`NOT_IN_THE_APP`).
pub const NOT_IN_THE_APP: [(&str, &str); 8] = [
    ("stop", "`stop` ends the terminal host's service. The desktop app is closed from its own window or its menu."),
    ("config.get", "The desktop app has no config file (`botkins config`). Its settings are in the app's window."),
    ("config.describe", "The desktop app has no config file (`botkins config`). Its settings are in the app's window."),
    ("config.set", "The desktop app has no config file (`botkins config`). Its settings are in the app's window."),
    ("config.replace", "The desktop app has no config file (`botkins config`). Its settings are in the app's window."),
    ("relay.set", "The relay of the desktop app is switched in the app's window (`botkins relay on` and `off` change the terminal host's config file)."),
    ("update.install", "The desktop app installs its updates from its own window, because the install restarts it."),
    ("update.back", "The desktop app goes back from a preview in its own window (Settings › About), because the install restarts it."),
];

/// The number of changes, and a wait for the next one (the dashboard, a chat that is read as it streams).
pub struct Counter {
    changes: watch::Sender<u64>,
}

impl Default for Counter {
    fn default() -> Self {
        Self { changes: watch::channel(0).0 }
    }
}

impl Counter {
    pub fn revision(&self) -> u64 {
        *self.changes.borrow()
    }

    pub fn bump(&self) {
        self.changes.send_modify(|count| *count += 1);
    }

    /// Answers at once when the revision is not `after`, else when it changes, after `wait`, or when `gone` ends.
    pub async fn wait_for_change(&self, after: u64, wait: Duration, gone: &CancellationToken) -> u64 {
        let mut changes = self.changes.subscribe();
        if *changes.borrow_and_update() != after || gone.is_cancelled() {
            return self.revision();
        }
        tokio::select! {
            _ = changes.changed() => {}
            _ = tokio::time::sleep(wait) => {}
            _ = gone.cancelled() => {}
        }
        self.revision()
    }
}

/// What a host gives when it installs the control calls.
pub struct Options {
    pub terminal: Arc<dyn Terminal>,
    /// `{ call name: the sentence that refuses it }`, for calls this host cannot do (`NOT_IN_THE_APP`).
    pub refuse: HashMap<&'static str, &'static str>,
}

impl Options {
    pub fn new(terminal: Arc<dyn Terminal>) -> Self {
        Self { terminal, refuse: HashMap::new() }
    }

    /// The desktop app's socket: it leaves out what only makes sense for a service.
    pub fn in_app(mut self) -> Self {
        self.refuse = NOT_IN_THE_APP.iter().copied().collect();
        self
    }
}

/// The control calls of one host.
pub struct Control {
    ws: Arc<Workspace>,
    terminal: Arc<dyn Terminal>,
    api: Api,
    names: Arc<Vec<String>>,
    refuse: HashMap<&'static str, &'static str>,
    counter: Arc<Counter>,
    elsewhere: Arc<Elsewhere>,
    stopping: CancellationToken,
}

/// Sets the control calls up over a workspace.
pub fn install(ws: &Arc<Workspace>, options: Options) -> Arc<Control> {
    let Options { terminal, refuse } = options;
    let api = crate::areas::build(ws, &terminal);
    let names = Arc::new(api.names());
    let counter = Arc::new(Counter::default());
    let elsewhere = Arc::new(Elsewhere::default());
    if let Some(fleet) = terminal.remote().and_then(|remote| remote.fleet()) {
        elsewhere.follow_changes(&fleet, &counter);
    }
    let stopping = CancellationToken::new();
    // Any change of the workspace wakes a command line that waits.
    let weak = Arc::downgrade(&counter);
    let mut changes = ws.notices.changes();
    let (closing, ended) = (ws.closing().clone(), stopping.clone());
    tokio::spawn(async move {
        loop {
            tokio::select! {
                changed = changes.changed() => {
                    let Some(counter) = weak.upgrade().filter(|_| changed.is_ok()) else { break };
                    counter.bump();
                }
                _ = closing.cancelled() => break,
                _ = ended.cancelled() => break,
            }
        }
    });
    Arc::new(Control { ws: ws.clone(), terminal, api, names, refuse, counter, elsewhere, stopping })
}

struct Answering(Arc<Control>);

impl Dispatch for Answering {
    fn call(&self, method: String, args: Vec<Value>, cancel: CancellationToken) -> BoxFuture<Result<Value>> {
        let control = self.0.clone();
        Box::pin(async move { control.call(&method, args, cancel).await })
    }
}

impl Control {
    /// Every control call there is, in order of name.
    pub fn names(&self) -> &[String] {
        &self.names
    }

    pub fn counter(&self) -> &Arc<Counter> {
        &self.counter
    }

    /// Says that something changed outside the workspace.
    pub fn changed(&self) {
        self.counter.bump();
    }

    /// Stops watching the workspace.
    pub fn stop(&self) {
        self.stopping.cancel();
        self.elsewhere.stop();
    }

    /// Listens on the control socket.
    pub async fn listen(self: &Arc<Self>, path: &Path) -> Result<Listening> {
        let terminal = self.terminal.clone();
        let info: Info = Arc::new(move || {
            let mut map = bk_base::Map::new();
            map.insert("version".into(), json!(terminal.version()));
            map.insert("pid".into(), json!(std::process::id()));
            map
        });
        socket::listen(path, Arc::new(Answering(self.clone())), info).await
    }

    /// One call: its value, with a line in the log for what it changed (`dispatcher`).
    pub async fn call(&self, method: &str, args: Vec<Value>, cancel: CancellationToken) -> Result<Value> {
        let Some(handler) = self.api.get(method) else {
            return Err(Error::coded(
                "UNKNOWN_METHOD",
                format!("The service has no call named {method}. Is the command line newer than the service? Run `botkins status`."),
            ));
        };
        let log = self.terminal.log();
        let answered = match self.refuse.get(method) {
            Some(sentence) => Err(Error::coded("NOT_IN_THE_APP", *sentence)),
            None if !CREDENTIAL_REFERENCES_ON_THE_SOCKET && WITHOUT_REFERENCES.contains(&method) && args.iter().any(|arg| holds_reference(arg, 0)) => {
                Err(Error::coded("BAD_ARGUMENT", no_references(method)))
            }
            None => {
                let req = Req {
                    ws: self.ws.clone(),
                    terminal: self.terminal.clone(),
                    args: Args(args.clone()),
                    cancel,
                    names: self.names.clone(),
                    counter: self.counter.clone(),
                    elsewhere: self.elsewhere.clone(),
                };
                handler(req).await
            }
        };
        match answered {
            Ok(value) => {
                // `value` is `undefined` in JavaScript for a call that answers nothing: null here, and the same lines.
                if let Some(line) = coverage::change_line(method, &args, Some(&value)) {
                    log.info(&format!("Changed from the command line: {line}"));
                }
                Ok(value)
            }
            Err(error) => {
                // A change that fails can still have done a part of its work, so it leaves a line too: no value, no error text.
                if let Some(line) = coverage::change_line(method, &args, None) {
                    log.info(&format!("Tried from the command line: {line} (it failed)"));
                }
                Err(error)
            }
        }
    }
}

/// Makes a folder the host's own: there, and closed to everyone else (`ownFolder`).
pub fn own_folder(dir: &Path) -> std::io::Result<()> {
    use bk_base::os::{self, DirBuilderExt, MetadataExt};
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)?;
    // Somebody else's folder (a mount): its permissions are theirs to set, and `botkins doctor` says so.
    if let Ok(meta) = os::stat(dir)
        && meta.mode() & 0o077 != 0
    {
        let _ = os::chmod(dir, 0o700);
    }
    Ok(())
}

/// A number as `Number(value) || 0` gives it, whole.
pub fn count(value: &Value) -> u64 {
    let number = js::to_number(value);
    if number.is_finite() && number >= 1.0 { number as u64 } else { 0 }
}
