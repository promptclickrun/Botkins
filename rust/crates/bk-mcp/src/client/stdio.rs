//! A server that is a program: messages are lines of JSON on its standard input and output.
//!
//! Its standard error is left alone (never printed: it may carry what the person typed). Closing ends its
//! input, gives it two seconds to exit, then asks it to stop, then two seconds more, then kills it.

use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use bk_base::Value;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::{Notify, mpsc, watch};

use super::error::{ClientError, ClientResult, Kind};
use super::http::{Inbound, Inbox};

/// How long a program is given to stop at each step of a close.
const GRACE: Duration = Duration::from_secs(2);
/// How many messages wait to be written to a program's input. A program that stops reading fills this and then
/// its requests fail, instead of the messages piling up in memory.
pub const WRITE_DEPTH: usize = 64;

/// What a program is started with.
#[derive(Clone, Debug, Default)]
pub struct Program {
    pub command: String,
    pub args: Vec<String>,
    /// The variables it has beside the basic ones (these win).
    pub env: Vec<(String, String)>,
    pub cwd: Option<PathBuf>,
    /// The folders it is looked for in, instead of this program's own `PATH` (the login shell's, for an app opened from Finder).
    pub path: Option<String>,
}

/// The variables a server program is given from this one: the SDK's default set.
fn default_environment(host: impl Fn(&str) -> Option<String>) -> Vec<(String, String)> {
    let names: &[&str] = if cfg!(windows) {
        &[
            "APPDATA",
            "HOMEDRIVE",
            "HOMEPATH",
            "LOCALAPPDATA",
            "PATH",
            "PROCESSOR_ARCHITECTURE",
            "SYSTEMDRIVE",
            "SYSTEMROOT",
            "TEMP",
            "USERNAME",
            "USERPROFILE",
            "PROGRAMFILES",
        ]
    } else {
        &["HOME", "LOGNAME", "PATH", "SHELL", "TERM", "USER"]
    };
    names.iter().filter_map(|name| host(name).filter(|value| !value.starts_with("()")).map(|value| ((*name).to_owned(), value))).collect()
}

/// What a server program is started with: those, the certificate files named for the host, the search path, and
/// over them what its own settings say.
fn environment(program: &Program, host: impl Fn(&str) -> Option<String>) -> Vec<(String, String)> {
    let mut env = default_environment(&host);
    env.extend(bk_trust::named_certificates(&host).map(|(name, value)| (name.to_owned(), value)));
    if let Some(path) = &program.path {
        env.retain(|(name, _)| name != "PATH");
        env.push(("PATH".to_owned(), path.clone()));
    }
    for (name, value) in &program.env {
        env.retain(|(held, _)| held != name);
        env.push((name.clone(), value.clone()));
    }
    env
}

/// The file a program's name leads to on Windows, which itself adds only `.exe`: `npx` and its like are scripts there,
/// found by the extensions of `PATHEXT`, as the JavaScript's spawn looks them up (cross-spawn). A name with a folder
/// stays as written.
#[cfg(any(windows, test))]
fn windows_program(command: &str, path: &str, extensions: &str) -> Option<PathBuf> {
    if command.contains(['/', '\\']) {
        return None;
    }
    let named = command.contains('.').then_some("");
    let extensions: Vec<&str> = named.into_iter().chain(extensions.split(';').filter(|extension| !extension.is_empty())).collect();
    path.split(';')
        .filter(|folder| !folder.is_empty())
        .flat_map(|folder| extensions.iter().map(move |extension| std::path::Path::new(folder).join(format!("{command}{extension}"))))
        .find(|file| file.is_file())
}

/// Reads the next line of `reader` into `line` (with its end). `Some(true)` is a whole line, `Some(false)` one that
/// was longer than `max` bytes and is dropped (nothing past `max` is kept, so memory stays bounded), `None` the end.
async fn next_line<R: tokio::io::AsyncBufRead + Unpin>(reader: &mut R, line: &mut Vec<u8>, max: usize) -> std::io::Result<Option<bool>> {
    line.clear();
    let mut limited = reader.take(max as u64 + 1);
    let read = limited.read_until(b'\n', line).await?;
    if read == 0 {
        return Ok(None);
    }
    if line.last() == Some(&b'\n') || read <= max {
        return Ok(Some(true));
    }
    // Too long: the rest of the line is read and thrown away.
    loop {
        line.clear();
        let mut limited = reader.take(max as u64 + 1);
        let read = limited.read_until(b'\n', line).await?;
        if read == 0 || line.last() == Some(&b'\n') {
            line.clear();
            return Ok(Some(false));
        }
    }
}

/// A running program.
pub struct Process {
    writer: parking_lot::Mutex<Option<mpsc::Sender<String>>>,
    close: std::sync::Arc<Notify>,
    exited: watch::Receiver<bool>,
}

impl Process {
    /// Starts the program. A line of its output longer than `max_line` bytes is dropped.
    pub fn start(program: &Program, inbox: Inbox, max_line: usize) -> ClientResult<Self> {
        let env = environment(program, |name| std::env::var(name).ok());
        #[cfg(unix)]
        let file = PathBuf::from(&program.command);
        #[cfg(windows)]
        let file = {
            let path = env.iter().find(|(name, _)| name.eq_ignore_ascii_case("PATH")).map_or("", |(_, value)| value);
            let extensions = std::env::var("PATHEXT").unwrap_or_else(|_| ".EXE;.CMD;.BAT;.COM".to_owned());
            windows_program(&program.command, path, &extensions).unwrap_or_else(|| PathBuf::from(&program.command))
        };
        let mut command = Command::new(file);
        command.args(&program.args).env_clear().stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true);
        command.envs(env);
        bk_base::os::complete_environment(command.as_std_mut());
        if let Some(cwd) = &program.cwd {
            command.current_dir(cwd);
        }
        let mut child = command.spawn().map_err(|error| ClientError::other(format!("spawn {} {}", program.command, error)))?;
        let (Some(mut stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
            return Err(ClientError::other("The program has no input or output."));
        };
        let (writer, mut lines) = mpsc::channel::<String>(WRITE_DEPTH);
        let (exited_tx, exited) = watch::channel(false);
        let close = std::sync::Arc::new(Notify::new());
        let ended = inbox.clone();
        tokio::spawn(async move {
            while let Some(line) = lines.recv().await {
                if stdin.write_all(line.as_bytes()).await.is_err() || stdin.flush().await.is_err() {
                    break;
                }
            }
            drop(stdin);
        });
        let read_inbox = inbox;
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout);
            let mut line: Vec<u8> = Vec::new();
            while let Ok(Some(complete)) = next_line(&mut reader, &mut line, max_line).await {
                if complete
                    && let Ok(text) = std::str::from_utf8(&line)
                    && let Ok(message) = serde_json::from_str::<Value>(text.trim_end_matches(['\r', '\n']))
                    && read_inbox.send(Inbound::Message(message)).await.is_err()
                {
                    return;
                }
            }
            let _ = read_inbox.send(Inbound::Closed).await;
        });
        let stop = close.clone();
        tokio::spawn(async move {
            let id = child.id();
            tokio::select! {
                _ = child.wait() => {}
                () = stop.notified() => {
                    if tokio::time::timeout(GRACE, child.wait()).await.is_err() {
                        // Windows has no polite signal: the program is ended here, as Node's `child.kill` does there.
                        if let Some(id) = id.filter(|_| cfg!(unix)) {
                            let _ = Command::new("kill").args(["-TERM", &id.to_string()]).stdout(Stdio::null()).stderr(Stdio::null()).status().await;
                            let _ = tokio::time::timeout(GRACE, child.wait()).await;
                        }
                        let _ = child.kill().await;
                    }
                }
            }
            let _ = ended.send(Inbound::Closed).await;
            let _ = exited_tx.send(true);
        });
        Ok(Self { writer: parking_lot::Mutex::new(Some(writer)), close, exited })
    }

    pub fn send(&self, message: &Value) -> ClientResult<()> {
        let guard = self.writer.lock();
        let Some(writer) = guard.as_ref() else { return Err(ClientError::not_connected()) };
        writer.try_send(format!("{message}\n")).map_err(|error| match error {
            mpsc::error::TrySendError::Full(_) => ClientError::new(Kind::SendFailed, "The program is not reading its input."),
            mpsc::error::TrySendError::Closed(_) => ClientError::not_connected(),
        })
    }

    /// Ends the program and waits until it has gone.
    pub async fn close(&self) {
        drop(self.writer.lock().take());
        self.close.notify_one();
        let mut exited = self.exited.clone();
        let _ = exited.wait_for(|gone| *gone).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_server_is_given_the_certificate_files_named_for_the_host_unless_its_settings_say_otherwise() {
        let host = |name: &str| match name {
            "NODE_EXTRA_CA_CERTS" => Some("/company/extra.pem".to_owned()),
            "SSL_CERT_FILE" => Some("/company/store.pem".to_owned()),
            "SSL_CERT_DIR" => Some("/company/certs".to_owned()),
            _ => None,
        };
        let program = |env: &[(&str, &str)]| Program {
            command: "server".into(),
            args: Vec::new(),
            env: env.iter().map(|&(name, value)| (name.to_owned(), value.to_owned())).collect(),
            cwd: None,
            path: None,
        };
        let named = |env: Vec<(String, String)>| {
            let mut env: Vec<String> = env.into_iter().filter(|(name, _)| name.contains("CERT")).map(|(name, value)| format!("{name}={value}")).collect();
            env.sort();
            env
        };
        assert_eq!(
            named(environment(&program(&[]), host)),
            ["NODE_EXTRA_CA_CERTS=/company/extra.pem", "SSL_CERT_DIR=/company/certs", "SSL_CERT_FILE=/company/store.pem"]
        );
        assert_eq!(
            named(environment(&program(&[("SSL_CERT_FILE", "/its/own.pem"), ("NODE_EXTRA_CA_CERTS", "")]), host)),
            ["NODE_EXTRA_CA_CERTS=", "SSL_CERT_DIR=/company/certs", "SSL_CERT_FILE=/its/own.pem"]
        );
        // Not set, or set to nothing: nothing is added.
        assert!(named(environment(&program(&[]), |_| None)).is_empty());
        assert!(named(environment(&program(&[]), |name| name.contains("CERT").then(String::new))).is_empty());
    }

    #[test]
    fn a_name_finds_its_script_as_on_windows() {
        let folder = tempfile::tempdir().expect("a folder");
        for name in ["npx.cmd", "node.exe", "py.3.cmd"] {
            std::fs::write(folder.path().join(name), "").expect("a file");
        }
        let path = format!("{};{}", folder.path().join("none").display(), folder.path().display());
        let found = |command: &str| windows_program(command, &path, ".exe;.cmd").map(|file| file.file_name().map(|name| name.to_string_lossy().into_owned()));
        assert_eq!(found("npx"), Some(Some("npx.cmd".to_owned())));
        assert_eq!(found("node"), Some(Some("node.exe".to_owned())));
        assert_eq!(found("node.exe"), Some(Some("node.exe".to_owned())));
        assert_eq!(found("py.3"), Some(Some("py.3.cmd".to_owned())));
        assert_eq!(found("missing"), None);
        assert_eq!(found("./npx"), None);
    }
}
