//! A session's commands and the ledger that supervises them: what `providers/botkins/default/index.mjs`
//! does with `compute` (`shellVariables`, the token and `note`, `cancelSession`, and on Windows
//! `admitNative` / `endNative`). The workspace decides (`Spec.execution`), the harness enforces here.

use std::collections::HashMap;

use bk_compute::{
    Request,
    runner::{Command, Env},
    session::{Execution, Session as Tie, native_variables},
};
use serde_json::{Map, Value, json};
use tokio_util::sync::CancellationToken;

use crate::{host::Host, session::Session};

/// A command the engine's own shell runs, from its permission until its receipt.
pub(crate) struct NativeJob {
    cancel: CancellationToken,
    lease: Option<bk_compute::Lease>,
}

/// The jobs of a session by the engine's id for the call.
pub(crate) type NativeJobs = HashMap<String, NativeJob>;

const TOKEN: &str = "BOTKINS_EXEC_TOKEN";

impl Session {
    /// The environment the bot's shell commands start from (`shellVariables`): the person's own, and with
    /// the ledger a fresh token and the hashed ids of what the commands are for. Where the engine keeps
    /// its own shell there is no token, and the person's tools are held to one worker.
    pub(crate) fn shell_variables(&self, host: &Host, execution: Option<&Value>, env: Map<String, Value>) -> Map<String, Value> {
        let Some(compute) = host.compute() else { return env };
        let strings: Env = env.iter().filter_map(|(name, value)| value.as_str().map(|text| (name.clone(), text.to_owned()))).collect();
        let made = if host.native_admission() {
            native_variables(&strings)
        } else {
            let owner = execution.and_then(Execution::from_value).unwrap_or_default();
            Tie::new(compute.clone(), &owner).variables(&strings)
        };
        made.into_iter().map(|(name, value)| (name, Value::String(value))).collect()
    }

    /// The token of the variables the engine's shells were last given.
    fn exec_token(&self) -> Option<String> {
        let state = self.lock();
        let variables = state.engine.as_ref()?.variables.as_ref()?;
        variables.get(TOKEN).and_then(Value::as_str).filter(|token| !token.is_empty()).map(str::to_owned)
    }

    /// Ends what the session's shells started and have not finished (`cancelSession`).
    pub(crate) fn cancel_commands(&self) {
        let (Some(token), Ok(host)) = (self.exec_token(), self.host()) else { return };
        if let Some(compute) = host.compute() {
            compute.cancel_session(&token);
        }
    }

    /// What an engine event means for the commands. A shell call that has arrived is told to the ledger,
    /// which the shell helper claims it from by its text; a call that ends releases its capacity.
    pub(crate) fn commands_heard(&self, kind: &str, data: &Value) {
        let Some(id) = data.get("id").and_then(Value::as_str) else { return };
        match kind {
            "session.tool.called" => {
                if self.lock().live.calls.get(id).is_none_or(|call| call.name != "shell") {
                    return;
                }
                let (Some(token), Ok(host)) = (self.exec_token(), self.host()) else { return };
                if let Some(compute) = host.compute() {
                    let input = data.get("input");
                    compute.note(
                        &token,
                        id,
                        input.and_then(|input| input.get("command")).and_then(Value::as_str),
                        input.and_then(|input| input.get("background")).and_then(Value::as_bool).unwrap_or(false),
                    );
                }
            }
            "session.tool.failed" | "session.tool.success" => self.end_native(id),
            _ => {}
        }
    }

    /// Reserves capacity for a command of the engine's own shell, once every permission is given
    /// (`admitNative`). It says what the permission is to be answered: `once`, or a rejection.
    pub(crate) async fn admit_native(&self, host: &Host, id: Option<&str>) -> (&'static str, Option<&'static str>) {
        let rejected = ("reject", None);
        let Some(compute) = host.compute().cloned() else { return rejected };
        let epoch = self.epoch();
        let Some((call, spec)) = id.and_then(|id| self.lock().live.calls.get(id).cloned()).zip(self.spec()) else { return rejected };
        let Some(id) = id.filter(|id| call.complete && call.name == "shell" && !self.lock().native_jobs.contains_key(*id)) else { return rejected };
        let cancel = CancellationToken::new();
        self.lock().native_jobs.insert(id.to_owned(), NativeJob { cancel: cancel.clone(), lease: None });
        let input = &call.input;
        let command = Command::Text(input.get("command").and_then(Value::as_str).unwrap_or_default().to_owned());
        let mut request = Request::for_command(&command);
        if let Some(owner) = spec.execution.as_ref().and_then(Execution::from_value) {
            (request.bot, request.run, request.project, request.chat, request.interactive) =
                (owner.bot, owner.run, owner.project, owner.chat, owner.interactive);
        }
        request.tool = Some(id.to_owned());
        request.exclusive = true;
        request.background = input.get("background").and_then(Value::as_bool) == Some(true);
        request.cwd = Some(input.get("cwd").and_then(Value::as_str).map_or_else(|| spec.folder.clone(), str::to_owned));
        match compute.acquire(&request, Some(&cancel)).await {
            Ok(lease) => {
                if epoch != self.epoch() || cancel.is_cancelled() || lease.cancelled() {
                    lease.finish(false);
                    self.lock().native_jobs.remove(id);
                    return rejected;
                }
                lease.update(vec![("reason", Some(json!("Managed by the provider")))]);
                if let Some(job) = self.lock().native_jobs.get_mut(id) {
                    job.lease = Some(lease);
                }
                ("once", None)
            }
            Err(_) => {
                self.end_native(id);
                ("reject", Some("Could not reserve computer resources."))
            }
        }
    }

    /// Ends one command's job. A provider's receipt cannot certify that its descendants are gone.
    pub(crate) fn end_native(&self, id: &str) {
        let Some(job) = self.lock().native_jobs.remove(id) else { return };
        job.cancel.cancel();
        if let Some(lease) = job.lease {
            lease.finish(true);
        }
    }

    pub(crate) fn end_native_jobs(&self) {
        let ids: Vec<String> = self.lock().native_jobs.keys().cloned().collect();
        for id in ids {
            self.end_native(&id);
        }
    }
}
