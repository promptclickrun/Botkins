//! A script command runs on this computer under a compute lease, as its other commands do (`runScript` of
//! `routine-script.mjs`, as `runScriptCommand` calls it): in the person's shell as a login shell, with no time
//! limit (the person can press Stop), the words after the name on standard input.
use std::sync::Arc;

use async_trait::async_trait;
use bk_base::{Result, Value, js, json};
use bk_compute::{
    host::{Compute, Request},
    supervise::{Supervise, supervise},
};
use bk_core::Workspace;
use bk_plugins::{
    feature::services::{ScriptOptions, ScriptRunner},
    script_commands::SCRIPT_OUTPUT,
};
use bk_routines::script::{Remote, RemoteEnd, RemoteRun, Takes};
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

/// Bytes kept while it runs: three a character is the most JavaScript's text takes.
const KEPT_BYTES: usize = SCRIPT_OUTPUT * 3 + 8;

pub struct Scripts {
    compute: Arc<Compute>,
}

impl Scripts {
    pub fn new(compute: Arc<Compute>) -> Self {
        Self { compute }
    }
}

#[async_trait]
impl ScriptRunner for Scripts {
    async fn run(&self, _ws: &Arc<Workspace>, script: &str, options: ScriptOptions) -> Value {
        let ScriptOptions { cwd, input, env, owner, cancel } = options;
        let env: std::collections::BTreeMap<String, String> = env.into_iter().collect();
        let (file, args) = bk_routines::script::shell_for(script, bk_core::platform(), env.get("SHELL").map(String::as_str));
        let output = Arc::new(Mutex::new(Vec::<u8>::new()));
        let kept = output.clone();
        let of = |key: &str| owner.get(key).and_then(Value::as_str).map(str::to_owned);
        let request = Request {
            run: of("run"),
            chat: of("chat"),
            bot: of("bot"),
            project: of("project"),
            tool: of("tool"),
            interactive: owner.get("interactive").and_then(Value::as_bool).unwrap_or(false),
            ..Request::default()
        };
        let done = supervise(
            &self.compute,
            Supervise {
                file,
                args,
                command: Some(script.to_owned()),
                cwd: Some(cwd),
                env: Some(env),
                input: Some(input.into_bytes()),
                cancel: Some(cancel.clone()),
                request,
                on_data: Some(Box::new(move |chunk, _| {
                    let mut kept = kept.lock();
                    kept.extend_from_slice(chunk);
                    if kept.len() > KEPT_BYTES * 2 {
                        let cut = kept.len() - KEPT_BYTES;
                        kept.drain(..cut);
                    }
                })),
                ..Supervise::default()
            },
        )
        .await;
        let stopped = cancel.is_cancelled();
        let printed = js::tail(&String::from_utf8_lossy(&output.lock()), SCRIPT_OUTPUT).to_owned();
        let mut out = match &done {
            Ok(end) => json!({"exitCode": end.code, "signal": end.signal, "output": printed, "timedOut": false, "stopped": stopped}),
            Err(_) => json!({"exitCode": null, "signal": null, "output": printed, "timedOut": false, "stopped": stopped}),
        };
        let error = match done {
            Ok(end) if end.failed => Some("The shell could not start."),
            Err(error) if !stopped => {
                tracing::warn!("A script command could not start: {error}");
                Some("The script could not start.")
            }
            _ => None,
        };
        if let Some(error) = error {
            out["error"] = error.into();
        }
        out
    }
}

/// A routine's script under a lease of its run (`runScriptRoutine` of `routines.mjs`), so it counts and can be
/// stopped like other commands.
pub struct RoutineScript {
    compute: Arc<Compute>,
    /// Which run of which bot it is.
    owner: Mutex<Option<Request>>,
}

impl RoutineScript {
    pub fn new(compute: Arc<Compute>, owner: Request) -> Self {
        Self { compute, owner: Mutex::new(Some(owner)) }
    }
}

#[async_trait]
impl Remote for RoutineScript {
    async fn supervise(&self, run: RemoteRun, on_data: Takes, on_timeout: Arc<dyn Fn() + Send + Sync>, cancel: CancellationToken) -> Result<RemoteEnd> {
        let owner = self.owner.lock().take().unwrap_or_default();
        let env = std::env::vars_os().filter_map(|(key, value)| Some((key.into_string().ok()?, value.into_string().ok()?))).chain(run.env).collect();
        let end = supervise(
            &self.compute,
            Supervise {
                file: run.file,
                args: run.args,
                command: Some(run.command),
                cwd: Some(run.cwd),
                env: Some(env),
                input: run.input.map(String::into_bytes),
                timeout: run.timeout,
                cancel: Some(cancel),
                request: owner,
                on_data: Some(Box::new(move |chunk, _| on_data(&String::from_utf8_lossy(chunk)))),
                on_timeout: Some(Box::new(move || on_timeout())),
                ..Supervise::default()
            },
        )
        .await?;
        Ok(RemoteEnd { code: end.code, signal: end.signal, failed: end.failed })
    }
}
