//! The guard: the process that stands between the supervisor and a command (`compute/guard.mjs`).
//!
//! It has a private channel to the supervisor and ends the command itself: on macOS and Linux it leads
//! a group of its own and only it signals that live group, with no stored negative process numbers, no
//! tree-killing helpers and no pid files; on Windows it is in a job with the command. When the
//! supervisor goes away, so does the command, unless the command was handed off on purpose as
//! background work.

use std::{process::ExitStatus, time::Duration};

use bk_base::{Json, Map, Value, js, json};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, Command},
};

use crate::{
    platform::{self, Group, Terminate, Writer},
    runner::Env,
    system::Identity,
};

struct Guard {
    writer: Writer,
    child: Option<Child>,
    group: Group,
    stopping: bool,
    background: bool,
    connected: bool,
}

impl Guard {
    async fn send(&mut self, message: Value) {
        if self.connected {
            let mut line = js::stringify(&message);
            line.push('\n');
            if self.writer.write_all(line.as_bytes()).await.is_err() {
                self.connected = false;
            }
        }
    }

    /// Ends the command, every process it started, and the guard with them.
    fn stop(&mut self) {
        self.stopping = true;
        self.group.end(self.child.as_mut());
    }

    async fn start(&mut self, message: &Map) {
        if self.child.is_some() || !message.truthy("start") {
            return;
        }
        let Some(root) = self.group.lead().await else { std::process::exit(1) };
        if self.stopping {
            return;
        }
        self.background = message.truthy("background");
        let scope = self.group.enter_scope(message.text("id").unwrap_or_default());
        let env: Env = message
            .object("env")
            .map(|env| env.iter().filter_map(|(name, value)| value.as_str().map(|value| (name.clone(), value.to_owned()))).collect())
            .unwrap_or_default();
        let file = message.text("file").unwrap_or_default();
        let args: Vec<&str> = message.list("args").iter().filter_map(Value::as_str).collect();
        let mut command = Command::new(file);
        bk_base::os::arguments(command.as_std_mut(), file, &args);
        command.env_clear().envs(env);
        bk_base::os::complete_environment(command.as_std_mut());
        match command.spawn() {
            Ok(child) => {
                let pid = child.id();
                self.child = Some(child);
                self.send(json!({"pid": pid, "root": root.as_ref().map(Identity::to_value), "scope": scope})).await;
            }
            Err(_) if self.connected => self.send(json!({"failed": true})).await,
            Err(_) => self.stop(),
        }
    }

    /// Tells the supervisor how the command ended.
    async fn report(&mut self, status: ExitStatus) {
        if !self.connected {
            return self.stop();
        }
        let (code, signal) = platform::ended(status);
        self.send(json!({"exited": true, "code": code, "signal": signal})).await;
    }
}

/// Runs the guard until it ends itself. Never returns while there is a command.
pub fn main(args: &[String]) -> i32 {
    let Ok(runtime) = tokio::runtime::Builder::new_current_thread().enable_all().build() else { return 1 };
    runtime.block_on(run(args))
}

async fn run(args: &[String]) -> i32 {
    let Some((reader, writer)) = platform::channel(args) else { return 1 };
    let mut lines = BufReader::new(reader).lines();
    let Ok(mut terminate) = Terminate::new() else { return 1 };
    let mut guard = Guard { writer, child: None, group: Group::default(), stopping: false, background: false, connected: true };
    let mut open = true;
    // The command's end, held back while a service it handed off is still in the group.
    let mut ended: Option<ExitStatus> = None;
    let mut check_at: Option<tokio::time::Instant> = None;
    loop {
        tokio::select! {
            line = lines.next_line(), if open => match line {
                Ok(Some(text)) => {
                    let Ok(Value::Object(message)) = serde_json::from_str::<Value>(&text) else { continue };
                    if message.truthy("stop") {
                        guard.stop();
                    } else {
                        guard.start(&message).await;
                    }
                }
                _ => {
                    open = false;
                    guard.connected = false;
                    if !guard.background {
                        guard.stop();
                    }
                }
            },
            () = terminate.recv() => guard.stop(),
            status = async { match guard.child.as_mut() { Some(child) => child.wait().await, None => std::future::pending().await } } => {
                if let Ok(status) = status {
                    guard.child = None;
                    ended = Some(status);
                    check_at = Some(tokio::time::Instant::now());
                }
            },
            () = async { match check_at { Some(at) => tokio::time::sleep_until(at).await, None => std::future::pending().await } } => {
                check_at = None;
                let status = ended.take();
                let waiting = guard.background && status.is_some_and(|status| status.code() == Some(0)) && guard.group.waits_for_service().await;
                if waiting {
                    ended = status;
                    check_at = Some(tokio::time::Instant::now() + Duration::from_millis(500));
                } else if let Some(status) = status {
                    guard.report(status).await;
                }
            }
        }
    }
}
