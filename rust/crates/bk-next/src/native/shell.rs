//! The native loop approves a call before it gets here. Run the exact command once, in
//! the session folder, with the workspace's compute guard looking after its whole group.

use std::{
    collections::VecDeque,
    path::Path,
    sync::{Arc, Mutex},
};

use bk_compute::{Compute, Request, Supervise, host::aborted, runner::Env, session::Execution};
use bk_proto::session::Spec;
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use crate::{
    caps::{BASH_DEFAULT_MAX_BYTES, BASH_DEFAULT_MAX_LINES, Diagnostics, truncate_tail},
    config,
    failure::{Failure, Outcome},
    host::{Host, lock},
    session::Session,
};

pub(super) fn schema() -> Value {
    let shell = if cfg!(windows) { "cmd.exe" } else { "/bin/sh" };
    let mut schema = json!({
        "type": "function", "name": "shell", "strict": false,
        "description": format!("Run a command in a fresh {shell} in the session folder. Wait unless background is true."),
        "parameters": {
            "type": "object",
            "properties": {
                "command": {"type": "string"},
                "description": {"type": "string", "description": "Brief purpose."},
                "background": {"type":"boolean","description":"Let this command continue after the reply."}
            },
            "required": ["command"], "additionalProperties": false
        }
    });
    if bk_base::experiments::enabled("required-jobs") {
        schema["parameters"]["properties"]["requiredForAnswer"] = json!({"type":"boolean",
            "description":"For background commands only. True for checks that must finish before answering. False for a detached watcher. Omit when unsure."});
    }
    schema
}

fn command(args: &Value) -> Outcome<&str> {
    let invalid = || Failure::new("Provide a shell command, optionally a description and a background flag.");
    let fields = args.as_object().ok_or_else(invalid)?;
    for (name, value) in fields {
        if name == "requiredForAnswer" && args["background"] == true && value.is_boolean() && bk_base::experiments::enabled("required-jobs") {
            continue;
        }
        if name == "background" && value.is_boolean() {
            continue;
        }
        if !matches!(name.as_str(), "command" | "description") || !value.as_str().is_some_and(|text| !text.contains('\0')) {
            return Err(invalid());
        }
    }
    fields.get("command").and_then(Value::as_str).filter(|text| !crate::js_blank(text)).ok_or_else(invalid)
}

fn options(spec: &Spec, owner: Execution, id: &str, command: &str, base: &Env) -> Supervise {
    let env = config::shell_env(base, spec.bot_id.as_deref(), &spec.shell_home)
        .into_iter()
        .filter_map(|(name, value)| value.as_str().map(|text| (name, text.to_owned())))
        .collect();
    let (file, flags): (&str, &[&str]) = if cfg!(windows) { ("cmd.exe", &["/d", "/s", "/c"]) } else { ("/bin/sh", &["-c", "--"]) };
    Supervise {
        file: file.into(),
        args: flags.iter().map(|flag| (*flag).to_owned()).chain([command.to_owned()]).collect(),
        // The supervisor classifies the expression for admission and worker limits.
        command: Some(command.to_owned()),
        cwd: Some(spec.folder.clone().into()),
        env: Some(env),
        request: Request {
            bot: owner.bot,
            project: owner.project,
            run: owner.run,
            chat: owner.chat,
            interactive: owner.interactive,
            tool: Some(id.to_owned()),
            ..Request::default()
        },
        ..Supervise::default()
    }
}

/// Keep draining both pipes. Reserve room for early failure locations only
/// when the command failed and the normal rolling tail would omit them.
struct Output {
    bytes: VecDeque<u8>,
    clipped: bool,
    diagnostics: Option<Diagnostics>,
}

impl Default for Output {
    fn default() -> Self {
        Self { bytes: VecDeque::new(), clipped: false, diagnostics: bk_base::experiments::enabled("error-lines").then(Diagnostics::default) }
    }
}

impl Output {
    fn push(&mut self, chunk: &[u8]) {
        if let Some(log) = &mut self.diagnostics {
            log.push(chunk);
        }
        let skip = (self.bytes.len() + chunk.len()).saturating_sub(BASH_DEFAULT_MAX_BYTES);
        self.clipped |= skip > 0;
        let old = self.bytes.len().min(skip);
        self.bytes.drain(..old);
        self.bytes.extend(&chunk[skip - old..]);
    }

    fn finish(&mut self, result: bk_compute::Outcome) -> Outcome<String> {
        let failed = result.code != Some(0) || result.signal.is_some();
        let status = if result.failed {
            return Err(Failure::new("The shell could not start."));
        } else if let Some(signal) = result.signal {
            format!("Command stopped by {signal}.")
        } else if let Some(code) = result.code {
            format!("Exit code: {code}")
        } else {
            return Err(Failure::new("The command supervisor stopped without reporting an exit status."));
        };
        let text = String::from_utf8_lossy(self.bytes.make_contiguous());
        let cut = truncate_tail(&text, BASH_DEFAULT_MAX_LINES, BASH_DEFAULT_MAX_BYTES);
        let notice = if self.clipped || cut.truncated { "[Earlier output truncated]\n" } else { "" };
        let shown = match &self.diagnostics {
            Some(log) if failed && !notice.is_empty() => log.add_missing(&text, cut),
            _ => cut.text,
        };
        let newline = if shown.is_empty() || shown.ends_with('\n') { "" } else { "\n" };
        Ok(format!("{notice}{shown}{newline}{status}"))
    }
}

async fn supervised(
    compute: &Arc<Compute>,
    mut options: Supervise,
    cancel: CancellationToken,
    movable: Option<(&Arc<Host>, &Arc<Session>, &str)>,
) -> Outcome<String> {
    let output = Arc::new(Mutex::new(Output::default()));
    let data = output.clone();
    options.on_data = Some(Box::new(move |chunk, _| lock(&data).push(chunk)));

    // The supervisor must finish draining the process group and release its lease even
    // if the turn is dropped mid-command. Dropping the caller signals just this command.
    let stop = cancel.child_token();
    let on_drop = stop.clone().drop_guard();
    options.cancel = Some(stop.clone());
    let compute = compute.clone();
    let mut task = tokio::spawn(async move { bk_compute::supervise(&compute, options).await });
    if let Some((host, session, id)) = movable {
        let active = {
            let mut state = session.lock();
            state.live.turn.as_mut().map(|turn| (turn.id.clone(), turn.shells.wake.get_or_insert_with(Default::default).clone()))
        };
        if let Some((turn, wake)) = active {
            loop {
                if cancel.is_cancelled() || task.is_finished() {
                    break;
                }
                if session.lock().native_inbox.as_ref().is_some_and(|q| !q.is_empty()) {
                    // A steer lets the bot answer beside this exact process.
                    // Never launch a replacement, even on a reserve collision.
                    let Ok(ticket) = host.native_shells.reserve(&session.id, session.owner, &turn, id) else { break };
                    tokio::spawn(async move {
                        let _on_drop = on_drop;
                        let finished = tokio::select! {
                            result = &mut task => result,
                            () = ticket.cancel.cancelled() => { stop.cancel(); task.await }
                        };
                        let result = finished.ok().and_then(Result::ok).unwrap_or_else(|| bk_compute::Outcome { failed: true, ..Default::default() });
                        let text = lock(&output).finish(result.clone()).unwrap_or_else(|e| e.message);
                        ticket.finish(&result, text);
                    });
                    return Ok("Command continuing in the background. Its exit status is not known yet.".into());
                }
                tokio::select! {
                    result = &mut task => {
                        let result = result.map_err(|_| Failure::new("The command supervisor stopped unexpectedly."))??;
                        if cancel.is_cancelled() { return Err(aborted().into()); }
                        return lock(&output).finish(result);
                    }
                    () = wake.notified() => {}
                }
            }
        }
    }
    let result = task.await.map_err(|_| Failure::new("The command supervisor stopped unexpectedly."))??;
    if cancel.is_cancelled() {
        return Err(aborted().into());
    }
    lock(&output).finish(result)
}

pub(super) async fn run(spec: &Spec, host: &Arc<Host>, session: &Arc<Session>, id: &str, args: &Value, cancel: CancellationToken) -> Outcome<String> {
    let (compute, options) = prepare(spec, host.compute(), id, args, &cancel).await?;
    if options.request.background {
        let (turn, revision) =
            session.lock().live.turn.as_ref().map(|t| (t.id.clone(), t.steers.revision)).ok_or_else(|| Failure::new("This turn is no longer active."))?;
        let ticket = host.native_shells.reserve(&session.id, session.owner, &turn, id)?;
        let text = background(compute, options, ticket, cancel).await?;
        if let Some(required) = args["requiredForAnswer"].as_bool()
            && let Some(t) = session.lock().live.turn.as_mut().filter(|t| t.id == turn && t.steers.revision == revision)
        {
            if required {
                t.shells.required.push(id.into());
            } else {
                t.shells.detached.insert(id.into());
            }
        }
        return Ok(text);
    }
    let movable = (!spec.temporary && options.request.run.is_some() && options.request.chat.is_some()).then_some((host, session, id));
    supervised(compute, options, cancel, movable).await
}

// Wait for admission, not for command exit. An independent token takes over
// when the tool returns: the ordinary end of a turn cancels its own token.
async fn background(compute: &Arc<Compute>, mut options: Supervise, ticket: crate::session::jobs::Ticket, cancel: CancellationToken) -> Outcome<String> {
    let (admitted, ready) = tokio::sync::oneshot::channel();
    let pending = cancel.clone();
    options.before_launch = Some(Box::pin(async move {
        // A Stop may have arrived just before the job was registered.
        if pending.is_cancelled() {
            return Err(aborted());
        }
        admitted.send(()).map_err(|_| aborted())?;
        Ok(())
    }));
    let guard = ticket.cancel.clone().drop_guard();
    options.cancel = Some(ticket.cancel.clone());
    let output = Arc::new(Mutex::new(Output::default()));
    let data = output.clone();
    options.on_data = Some(Box::new(move |chunk, _| lock(&data).push(chunk)));
    let compute = compute.clone();
    tokio::spawn(async move {
        let result = bk_compute::supervise(&compute, options).await.unwrap_or_else(|_| bk_compute::Outcome { failed: true, ..Default::default() });
        let text = lock(&output).finish(result.clone()).unwrap_or_else(|e| e.message);
        ticket.finish(&result, text);
    });
    tokio::select! {
        biased;
        () = cancel.cancelled() => Err(aborted().into()),
        admitted = ready => {
            admitted.map_err(|_| Failure::new("The command supervisor could not admit the background command."))?;
            guard.disarm();
            Ok("Command accepted in the background. Its exit status is not known yet.".into())
        }
    }
}

async fn prepare<'a>(
    spec: &Spec,
    compute: Option<&'a Arc<Compute>>,
    id: &str,
    args: &Value,
    cancel: &CancellationToken,
) -> Outcome<(&'a Arc<Compute>, Supervise)> {
    let command = command(args)?;
    if spec.native_plan || spec.sources_only || spec.profile_tools.as_ref().is_some_and(|tools| !tools.iter().any(|tool| tool == "shell")) {
        return Err(Failure::new("Shell commands aren't available in this session."));
    }
    let unavailable = || Failure::new("Botkins can't supervise a shell command in this workspace.");
    let compute = compute.ok_or_else(unavailable)?;
    let owner = spec.execution.as_ref().and_then(Execution::from_value).ok_or_else(unavailable)?;
    if Path::new(&owner.dir) != compute.dir() || !Path::new(&spec.folder).is_absolute() || id.is_empty() {
        return Err(unavailable());
    }
    let base = tokio::select! {
        biased;
        () = cancel.cancelled() => return Err(aborted().into()),
        base = bk_rt::env::shell_env() => base,
    };
    let mut options = options(spec, owner, id, command, &base);
    if args["background"] == true {
        if spec.temporary || options.request.run.as_deref().is_none_or(str::is_empty) || options.request.chat.as_deref().is_none_or(str::is_empty) {
            return Err(Failure::new("A background command needs an active chat and run."));
        }
        options.request.background = true;
    }
    Ok((compute, options))
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    #[test]
    fn only_the_approved_command_is_executable() {
        assert_eq!(schema()["name"], "shell");
        let text = "  printf '%s' 'a b'\n";
        assert_eq!(command(&json!({"command": text, "description": "Run step"})).unwrap(), text);
        assert_eq!(command(&json!({"command": text})).unwrap(), text);
        assert_eq!(command(&json!({"command": text, "background": true})).unwrap(), text);
        assert_eq!(command(&json!({"command": text, "background": false})).unwrap(), text);
        for args in [
            json!(null),
            json!({}),
            json!({"command": 3}),
            json!({"command": " "}),
            json!({"command": "ok\0other"}),
            json!({"command": text, "description": {}}),
            json!({"command": text, "cwd": ".."}),
            json!({"command": text, "env": {"PATH": "/tmp"}}),
            json!({"command": text, "background": "yes"}),
        ] {
            assert!(command(&args).is_err(), "{args}");
        }
    }

    #[test]
    fn the_guard_gets_only_shell_variables_and_the_session_owner() {
        let base = Env::from([
            ("PATH".into(), "/usr/bin".into()),
            ("HOME".into(), "/owner".into()),
            ("BOTKINS_SOCKET".into(), "owner-socket".into()),
            ("BOTKINS_EXEC_TOKEN".into(), "token".into()),
            ("OPENAI_API_KEY".into(), "key".into()),
        ]);
        let spec = Spec { folder: "/work".into(), shell_home: json!({"HOME": "/member"}), ..Spec::default() };
        let owner = Execution { run: Some("run".into()), chat: Some("chat".into()), interactive: true, ..Execution::default() };
        let opts = options(&spec, owner, "call", "cargo test", &base);
        let env = opts.env.unwrap();
        assert_eq!(env, Env::from([("PATH".into(), "/usr/bin".into()), ("HOME".into(), "/member".into())]));
        assert_eq!(opts.cwd.as_deref(), Some(Path::new("/work")));
        assert_eq!(opts.command.as_deref(), Some("cargo test"));
        assert_eq!(opts.args.last(), opts.command.as_ref());
        assert_eq!(opts.request.run.as_deref(), Some("run"));
        assert_eq!(opts.request.chat.as_deref(), Some("chat"));
        assert_eq!(opts.request.tool.as_deref(), Some("call"));
        assert!(opts.request.interactive && !opts.request.background && !opts.inherit);
    }

    #[test]
    fn failed_test_keeps_the_early_diagnostic_and_location_within_the_same_budget() {
        let mut output = Output::default();
        for chunk in "error[E0425]: no such value é\n --> crates/check.rs:4801:19\n".as_bytes().chunks(3) {
            output.push(chunk);
        }
        output.push("successful test\n".repeat(4000).as_bytes());
        output.push(b"last message");
        let text = output.finish(bk_compute::Outcome { code: Some(101), ..Default::default() }).unwrap();
        assert_eq!(text.contains("error[E0425]: no such value é"), bk_base::experiments::enabled("error-lines"));
        assert_eq!(text.contains("crates/check.rs:4801:19"), bk_base::experiments::enabled("error-lines"));
        assert!(text.ends_with("last message\nExit code: 101"));
        assert!(text.len() <= BASH_DEFAULT_MAX_BYTES + 64);
        assert!(text.lines().count() <= BASH_DEFAULT_MAX_LINES + 2);
        let ok = output.finish(bk_compute::Outcome { code: Some(0), ..Default::default() }).unwrap();
        assert!(!ok.contains("crates/check.rs:4801"));
    }

    #[test]
    fn verbose_and_binary_output_is_bounded_and_preserves_status() {
        let mut output = Output::default();
        output.push(&vec![b'a'; BASH_DEFAULT_MAX_BYTES + 100]);
        output.push(&[255, b'\n']);
        output.push(b"last message");
        assert_eq!(output.bytes.len(), BASH_DEFAULT_MAX_BYTES);
        let text = output.finish(bk_compute::Outcome { code: Some(17), ..Default::default() }).unwrap();
        assert!(text.starts_with("[Earlier output truncated]"));
        assert!(text.ends_with("last message\nExit code: 17"));
        assert!(text.len() <= BASH_DEFAULT_MAX_BYTES + 64);

        let mut output = Output::default();
        output.push("x\n".repeat(1000).as_bytes());
        let text = output.finish(bk_compute::Outcome { signal: Some("SIGKILL".into()), ..Default::default() }).unwrap();
        assert!(text.lines().count() <= BASH_DEFAULT_MAX_LINES + 2);
        assert!(text.ends_with("Command stopped by SIGKILL."));
        assert!(Output::default().finish(Default::default()).is_err());
    }

    #[tokio::test]
    async fn refused_calls_and_an_early_stop_never_get_a_lease() {
        let dir = tempfile::tempdir().unwrap();
        let compute = Compute::open(dir.path(), Default::default()).unwrap();
        let spec = Spec { folder: dir.path().to_string_lossy().into_owned(), execution: Some(json!({"dir": dir.path(), "run": "run"})), ..Spec::default() };
        let args = json!({"command": "echo test"});
        assert!(prepare(&spec, None, "call", &args, &CancellationToken::new()).await.is_err());
        for blocked in [
            Spec { native_plan: true, ..spec.clone() },
            Spec { sources_only: true, ..spec.clone() },
            Spec { profile_tools: Some(vec!["read".into()]), ..spec.clone() },
            Spec { folder: ".".into(), ..spec.clone() },
            Spec { execution: None, ..spec.clone() },
            Spec { execution: Some(json!({"dir": "other"})), ..spec.clone() },
        ] {
            assert!(prepare(&blocked, Some(&compute), "call", &args, &CancellationToken::new()).await.is_err());
        }
        let stop = CancellationToken::new();
        stop.cancel();
        let error = prepare(&spec, Some(&compute), "call", &args, &stop).await.err().unwrap();
        assert_eq!(error.code.as_deref(), Some("AbortError"));
        assert_eq!(compute.rows("jobs"), 0);
    }

    #[tokio::test]
    async fn dropping_a_turn_cancels_just_its_job_and_releases_the_lease() {
        let dir = tempfile::tempdir().unwrap();
        let compute = Compute::open(dir.path(), Default::default()).unwrap();
        let turn = CancellationToken::new();
        let owner = Execution { run: Some("run".into()), ..Execution::default() };
        let mut opts = options(&Spec::default(), owner, "call", "echo test", &Env::new());
        // Stop after admission but before the guard is launched. No installed helper is required.
        let (ready, entered) = tokio::sync::oneshot::channel();
        let (resume, wait) = tokio::sync::oneshot::channel();
        opts.before_launch = Some(Box::pin(async move {
            let _ = ready.send(());
            let _ = wait.await;
            Ok(())
        }));
        let mut call = Box::pin(supervised(&compute, opts, turn.clone(), None));
        tokio::select! {
            ready = entered => ready.unwrap(),
            result = &mut call => panic!("command finished before admission: {result:?}"),
        }
        assert!(compute.owns("run", "call"));
        drop(call);
        assert!(!turn.is_cancelled());
        resume.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            while compute.owns("run", "call") {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
    }
}
