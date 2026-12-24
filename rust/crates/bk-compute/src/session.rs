//! The token that ties an engine session's shells to its leases (`shellVariables` of
//! `providers/botkins/default/index.mjs`).
//!
//! Each session of the engine is given a fresh token and the hashed ids of what it works for, as variables
//! of its shells. The shell helper takes them out of the environment before it starts the command, so
//! no command ever sees the token. The ledger keeps only a hash of it, and tokens are compared in
//! constant time (`Compute::claim`). Ending the session ends everything it started (`Compute::cancel_session`).

use std::sync::Arc;

use bk_base::{Json, Value, json};

use crate::{
    host::{Compute, key},
    runner::{Env, environment},
};

/// What a session works for, as the workspace's `execution` says: `{ dir, bot, run, project, chat, interactive }`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Execution {
    pub dir: String,
    pub bot: Option<String>,
    pub run: Option<String>,
    pub project: Option<String>,
    pub chat: Option<String>,
    pub interactive: bool,
}

impl Execution {
    /// Reads the field of a session's spec.
    pub fn from_value(value: &Value) -> Option<Self> {
        let dir = value.text("dir").filter(|dir| !dir.is_empty())?.to_owned();
        let text = |name: &str| value.text(name).map(str::to_owned);
        Some(Self { dir, bot: text("bot"), run: text("run"), project: text("project"), chat: text("chat"), interactive: value.truthy("interactive") })
    }
}

/// One session's tie to the leases. [`Session::end`] stops what the session started.
pub struct Session {
    compute: Arc<Compute>,
    token: String,
    owner: String,
}

impl Session {
    /// A fresh token for a session that works for `execution`.
    pub fn new(compute: Arc<Compute>, execution: &Execution) -> Self {
        let hashed = |value: &Option<String>| value.as_deref().and_then(key).map_or(Value::Null, Value::String);
        let owner = json!({
            "bot": hashed(&execution.bot), "run": hashed(&execution.run), "project": hashed(&execution.project),
            "chat": hashed(&execution.chat), "interactive": execution.interactive,
        });
        Self { compute, token: bk_base::uuid(), owner: bk_base::js::stringify(&owner) }
    }

    /// The variables the session's shells are given, over the person's own.
    pub fn variables(&self, base: &Env) -> Env {
        let mut env = base.clone();
        env.insert("BOTKINS_EXEC_TOKEN".into(), self.token.clone());
        env.insert("BOTKINS_EXEC_OWNER".into(), self.owner.clone());
        env
    }

    /// Says that the engine's shell is about to run `command` as the call `tool` (`session.tool.called`).
    pub fn note(&self, tool: &str, command: Option<&str>, background: bool) {
        self.compute.note(&self.token, tool, command, background);
    }

    /// Ends everything the session started and has not finished.
    pub fn end(&self) {
        self.compute.cancel_session(&self.token);
    }
}

/// The variables of a session on a system where the engine keeps its own shell: no token, but the
/// tools of the person are held to one worker.
pub fn native_variables(base: &Env) -> Env {
    environment(base, 1.0)
}
