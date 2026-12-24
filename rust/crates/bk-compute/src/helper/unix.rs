//! What the scripts of [`crate::launch`] run on macOS and Linux.

use std::{os::unix::process::CommandExt, path::Path, sync::Arc};

use bk_base::{Json, Value};
use tokio_util::sync::CancellationToken;

use crate::{
    host::{Claimed, Compute, Options, Request},
    launch::{Helper, delimiter, resolve_tool},
    runner::{self, Env, classify},
    supervise::{Supervise, file_url, supervise},
};

/// Runs `shell`, `node` or `provider`.
pub(super) fn scripted(helper: Helper, name: &str, rest: &[String]) -> i32 {
    if name == "node" {
        return node(rest);
    }
    let Ok(runtime) = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build() else { return 1 };
    match name {
        "shell" => runtime.block_on(shell(helper, rest)),
        "provider" => runtime.block_on(provider(helper, rest)),
        _ => {
            eprintln!("Unknown subcommand.");
            2
        }
    }
}

/// The saved `NODE_OPTIONS` goes back: the person's own settings are for the command, never for a helper.
fn restore_node_options(env: &mut Env) {
    if let Some(saved) = env.remove("BOTKINS_SAVED_NODE_OPTIONS") {
        env.insert("NODE_OPTIONS".into(), saved);
    }
}

/// A token that ends when the command's own process is told to stop.
fn stop_on_signal() -> CancellationToken {
    let cancel = CancellationToken::new();
    for kind in [tokio::signal::unix::SignalKind::terminate(), tokio::signal::unix::SignalKind::hangup(), tokio::signal::unix::SignalKind::interrupt()] {
        if let Ok(mut signal) = tokio::signal::unix::signal(kind) {
            let cancel = cancel.clone();
            tokio::spawn(async move {
                signal.recv().await;
                cancel.cancel();
            });
        }
    }
    cancel
}

/// The shell the engine launches (both its persistent terminal and its fallback): the approved
/// shell, with the arguments and the streams it was given, under a lease.
async fn shell(helper: Helper, args: &[String]) -> i32 {
    let [dir, file, rest @ ..] = args else { return 2 };
    let mut env: Env = std::env::vars().collect();
    let token = env.remove("BOTKINS_EXEC_TOKEN");
    let owner = env.remove("BOTKINS_EXEC_OWNER");
    env.remove("ELECTRON_RUN_AS_NODE");
    restore_node_options(&mut env);
    let command = rest.last().cloned().unwrap_or_default();
    let cancel = stop_on_signal();
    let work = async {
        let host = Compute::open(dir, Options { helper, ..Options::default() })?;
        let refs = match owner.as_deref().filter(|owner| !owner.is_empty()) {
            Some(owner) => Some(serde_json::from_str::<Value>(owner)?),
            None => None,
        };
        let claim: Option<Claimed> = token.as_deref().filter(|token| !token.is_empty()).and_then(|token| host.claim(token, &command));
        let request = Request {
            token: token.clone(),
            interactive: refs.as_ref().is_some_and(|refs| refs.truthy("interactive")),
            refs: refs.as_ref().and_then(|refs| refs.as_object().cloned()),
            claim,
            ..Request::default()
        };
        let done = supervise(
            &host,
            Supervise {
                file: file.clone(),
                args: rest.to_vec(),
                command: Some(command.clone()),
                cwd: std::env::current_dir().ok(),
                env: Some(env),
                inherit: true,
                cancel: Some(cancel.clone()),
                request,
                ..Supervise::default()
            },
        )
        .await;
        host.close();
        done
    };
    match work.await {
        Ok(result) => result.code.unwrap_or(if result.signal.is_some() { 128 } else { 1 }),
        Err(_) => {
            if !cancel.is_cancelled() {
                eprintln!("Botkins could not start or supervise this command.");
            }
            1
        }
    }
}

/// Stands in for `node` on a command's `PATH`: the shell resolves the command, and this sees the real
/// argument vector, after expansion. It keeps the project's Node version and holds a test run to its budget.
fn node(args: &[String]) -> i32 {
    let [bin, rest @ ..] = args else { return 2 };
    let mut env: Env = std::env::vars().collect();
    restore_node_options(&mut env);
    env.remove("ELECTRON_RUN_AS_NODE");
    let Some(original) = resolve_tool(env.get("PATH").map_or("", String::as_str), "node", Path::new(bin)) else { return 127 };
    let progress = Path::new(bin).parent().map(|compute| file_url(&compute.join("file-progress.mjs"))).unwrap_or_default();
    let adjusted = runner::node_args(rest, &mut env, &progress);
    let error = std::process::Command::new(&original).arg0(&original).args(adjusted).env_clear().envs(env).exec();
    eprintln!("{error}");
    126
}

/// Stands in for a tool a provider starts by itself (`cargo`, `npm`, `make`…): a job that is heavy
/// takes a lease; anything else, such as a probe or a model process, never waits.
async fn provider(helper: Helper, args: &[String]) -> i32 {
    let [dir, bin, name, rest @ ..] = args else { return 2 };
    let mut env: Env = std::env::vars().collect();
    restore_node_options(&mut env);
    env.remove("ELECTRON_RUN_AS_NODE");
    let Some(file) = resolve_tool(env.get("PATH").map_or("", String::as_str), name, Path::new(bin)) else { return 127 };
    let command = runner::Command::Argv(std::iter::once(name.clone()).chain(rest.iter().cloned()).collect());
    let job = classify(&command);
    if job.kind == "unknown" {
        // The adapter stays in its PATH so that later tools still see it.
        let error = std::process::Command::new(&file).arg0(&file).args(rest).env_clear().envs(env).exec();
        eprintln!("{error}");
        return 126;
    }
    let path = env.get("PATH").cloned().unwrap_or_default();
    let kept: Vec<&str> = path.split(delimiter()).filter(|part| *part != bin).collect();
    env.insert("PATH".into(), kept.join(&delimiter().to_string()));
    let cancel = stop_on_signal();
    let work = async {
        let host: Arc<Compute> = Compute::open(dir, Options { helper, ..Options::default() })?;
        let request = Request {
            kind: job.kind.to_owned(),
            requested: job.requested,
            bot: env.get("BOTKINS_BOT_ID").cloned(),
            tool: Some(name.clone()),
            ..Request::default()
        };
        let done = supervise(
            &host,
            Supervise {
                file: file.to_string_lossy().into_owned(),
                args: rest.to_vec(),
                cwd: std::env::current_dir().ok(),
                env: Some(env),
                inherit: true,
                cancel: Some(cancel.clone()),
                request,
                ..Supervise::default()
            },
        )
        .await;
        host.close();
        done
    };
    match work.await {
        Ok(result) => result.code.unwrap_or(1),
        Err(_) => {
            if !cancel.is_cancelled() {
                eprintln!("Botkins could not supervise the command.");
            }
            1
        }
    }
}
