//! Asking the person at the terminal: a line, a hidden line (a token), a yes or no, and a file in
//! their editor (`cli/commands/input.mjs`).

use std::{fs, os::unix::fs::PermissionsExt, process::Command};

use bk_base::{Value, js, json};
use regex::Regex;

use crate::{
    context::{Context, Line},
    output::{CliError, Result, usage},
};

/// The end of an exchange the person cancelled: Ctrl-C, Ctrl-D or a pipe that ended.
fn cancelled() -> CliError {
    CliError::exit("Cancelled.", 130, Some("CANCELLED"))
}

/// One line typed at the terminal. `hidden` shows nothing of it (a token, a key).
pub fn ask(context: &mut Context, question: &str, hidden: bool) -> Result<String> {
    let tty = context.stdin.is_tty();
    let line =
        if hidden && tty { context.stdin.read_hidden(question, &mut *context.stderr)? } else { context.stdin.read_line(question, &mut *context.stderr)? };
    match line {
        Line::Answer(answer) => {
            if hidden && tty {
                context.stderr.write("\n");
            }
            Ok(answer)
        }
        Line::Ended => Err(cancelled()),
    }
}

/// A secret: typed without showing at a terminal, or read from a pipe. Never taken from the command line, where a
/// process list shows it.
pub fn secret(context: &mut Context, question: &str) -> Result<String> {
    let value = if context.stdin.is_tty() { ask(context, question, true)? } else { context.stdin.read_all()? };
    let trimmed = js::trim(&value);
    if trimmed.is_empty() {
        return Err(usage("Nothing was entered."));
    }
    Ok(trimmed.to_owned())
}

/// Everything on standard input, for a value piped in.
pub fn read_all(context: &mut Context) -> Result<String> {
    Ok(context.stdin.read_all()?)
}

/// True for yes. Without a terminal to ask at, `--yes` has to say it.
pub fn confirm(context: &mut Context, question: &str) -> Result<bool> {
    if context.flag("yes") {
        return Ok(true);
    }
    if !context.stdin.is_tty() || context.json {
        return Err(usage("This needs a yes. Run it again with --yes."));
    }
    let answer = ask(context, &format!("{question} [y/N] "), false)?;
    Ok(Regex::new(r"(?i)^y(es)?$").expect("a fixed pattern").is_match(js::trim(&answer)))
}

/// Opens text in the person's editor ($VISUAL, $EDITOR, else vi) and returns what they saved. The file is in a folder
/// only they can read and is removed afterwards.
pub fn edit(context: &Context, text: &str, name: &str) -> Result<String> {
    let command = context.env.get_nonempty("VISUAL").or_else(|| context.env.get_nonempty("EDITOR")).unwrap_or("vi").to_owned();
    let base = context.env.get_nonempty("TMPDIR").unwrap_or("/tmp").trim_end_matches('/').to_owned();
    let dir = make_dir(&format!("{base}/botkins-edit-"))?;
    let file = dir.join(name);
    let outcome = (|| {
        fs::write(&file, text)?;
        fs::set_permissions(&file, fs::Permissions::from_mode(0o600))?;
        let mut words = command.split(js::is_space).filter(|word| !word.is_empty());
        let program = words.next().unwrap_or("vi");
        let status = Command::new(program).args(words).arg(&file).status();
        match status {
            Err(error) => {
                let reason = if error.kind() == std::io::ErrorKind::NotFound { format!("spawnSync {program} ENOENT") } else { error.to_string() };
                Err(CliError::new(format!("The editor `{command}` couldn't be started: {reason}. Set EDITOR to the one you use.")))
            }
            Ok(status) if !status.success() => Err(CliError::new("The editor ended with an error, so nothing was changed.")),
            Ok(_) => Ok(fs::read_to_string(&file)?),
        }
    })();
    let _ = fs::remove_dir_all(&dir);
    outcome
}

fn make_dir(prefix: &str) -> Result<std::path::PathBuf> {
    let mut template = format!("{prefix}XXXXXX").into_bytes();
    template.push(0);
    // SAFETY: the template is a NUL-ended buffer that mkdtemp fills in place.
    let made = unsafe { libc::mkdtemp(template.as_mut_ptr().cast()) };
    if made.is_null() {
        return Err(std::io::Error::last_os_error().into());
    }
    template.pop();
    Ok(std::path::PathBuf::from(String::from_utf8_lossy(&template).into_owned()))
}

/// Makes a call that the service may refuse with NEEDS_SCRIPT_YES: the routine or task it saves, moves or starts is a
/// script command. The text that came with the refusal is shown on standard error, and the person is asked (--yes
/// agrees, when there is no terminal); then the call is made again with the mark. `send(marks)` makes the call with
/// `marks` after its arguments. Returns what the call returned, or `None` when the person said no.
pub fn with_script_yes(context: &mut Context, send: impl Fn(&Context, Vec<Value>) -> Result<Value>) -> Result<Option<Value>> {
    match send(context, Vec::new()) {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.is("NEEDS_SCRIPT_YES") => {
            // (The last two lines are for a program that makes the call itself.)
            let lines: Vec<&str> = error.message.split('\n').collect();
            context.err(&lines[..lines.len().saturating_sub(2)].join("\n"));
            if !confirm(context, "Go on?")? {
                context.note("Nothing was changed.");
                return Ok(None);
            }
            Ok(Some(send(context, vec![json!({"agreed": true})])?))
        }
        Err(error) => Err(error),
    }
}

/// A file's text, or standard input for "-". A file that can't be read ends the command in Node's words.
pub fn file_text(context: &mut Context, path: &str, what: &str) -> Result<String> {
    if path == "-" {
        return read_all(context);
    }
    crate::shared::read_text(path).map_err(|why| CliError::new(format!("The {what} {path} can't be read: {why}")))
}
