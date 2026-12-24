//! The boundary a plugin's local tool starts behind. It follows `plugin-mcp-launcher.mjs`.
//!
//! The runtime does not start a plugin's tool itself. It starts this launcher (the host program, called
//! with the spec as its last argument) and the launcher starts the tool. The environment of the
//! runtime can hold more than the tool should see, so the launcher passes on only the names a system
//! needs to start a program ([`HOST_ENV_KEYS`]) and the names the reviewed plan of the plugin lists.
//! What the tool writes to standard error is read and dropped: it may hold a credential that the
//! plugin was given.
//!
//! The spec is one text: base64url of `{"command", "args", "envKeys"}`.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::LazyLock;

use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD_NO_PAD, URL_SAFE_NO_PAD};
use bk_base::json::Json;
use bk_base::{Value, json};
use regex::Regex;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

/// The names of the host's environment that a tool gets whatever the plan says. All are the system's own.
pub const HOST_ENV_KEYS: [&str; 13] = [
    "PATH",
    "PATHEXT",
    "COMSPEC",
    "SYSTEMROOT",
    "WINDIR",
    "TEMP",
    "TMP",
    "TMPDIR",
    "SYSTEMDRIVE",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "PROGRAMW6432",
    "PROGRAMDATA",
];

/// The exit code of a spec that cannot be read.
pub const EXIT_BAD_SPEC: i32 = 64;

static ENV_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z_][A-Za-z0-9_]{0,127}$").expect("a fixed pattern"));

/// What the launcher is asked to start.
#[derive(Clone, Debug, PartialEq)]
pub struct Spec {
    pub command: String,
    pub args: Vec<String>,
    /// The names of the plan's environment: the tool gets those of them that the host has.
    pub env_keys: Vec<String>,
}

/// The spec as the one text the launcher takes.
pub fn encode_spec(command: &str, args: &[String], env_keys: &[String]) -> String {
    URL_SAFE_NO_PAD.encode(bk_base::js::stringify(&json!({ "command": command, "args": args, "envKeys": env_keys })))
}

/// The spec in a text, or nothing when it cannot be read or is not what the runtime writes.
pub fn decode_spec(encoded: &str) -> Option<Spec> {
    if encoded.is_empty() {
        return None;
    }
    // (Node reads both alphabets, and padding or not.)
    let plain: String = encoded
        .trim_end_matches('=')
        .chars()
        .map(|c| match c {
            '-' => '+',
            '_' => '/',
            other => other,
        })
        .collect();
    let bytes = STANDARD_NO_PAD.decode(plain).ok()?;
    let spec: Value = serde_json::from_str(&String::from_utf8_lossy(&bytes)).ok()?;
    let command = spec.at("command").as_str().filter(|command| !command.is_empty() && !command.contains('\0'))?.to_owned();
    let texts = |value: &Value, valid: &dyn Fn(&str) -> bool| -> Option<Vec<String>> {
        value.as_array()?.iter().map(|item| item.as_str().filter(|text| valid(text)).map(str::to_owned)).collect()
    };
    let args = texts(spec.at("args"), &|arg| !arg.contains('\0'))?;
    let env_keys = texts(spec.at("envKeys"), &|key| ENV_NAME.is_match(key))?;
    Some(Spec { command, args, env_keys })
}

/// What the tool is started with, from the host's environment: the system names, then the plan's names (which a system name is not
/// asked for twice), then the certificate files the person named, then `PYTHONDONTWRITEBYTECODE` unless one is set. A name is found whatever its case.
pub fn tool_environment(spec: &Spec, host: &[(String, String)]) -> Vec<(String, String)> {
    let value_for = |name: &str| -> Option<&String> {
        host.iter().find(|(key, _)| key == name).or_else(|| host.iter().find(|(key, _)| key.eq_ignore_ascii_case(name))).map(|(_, value)| value)
    };
    let mut environment: Vec<(String, String)> = Vec::new();
    let mut put = |key: &str, value: &String| {
        if let Some(found) = environment.iter_mut().find(|(name, _)| name == key) {
            found.1.clone_from(value);
        } else {
            environment.push((key.to_owned(), value.clone()));
        }
    };
    for key in HOST_ENV_KEYS {
        if let Some(value) = value_for(key) {
            put(key, value);
        }
    }
    for key in &spec.env_keys {
        if HOST_ENV_KEYS.contains(&key.to_uppercase().as_str()) {
            continue;
        }
        if let Some(value) = value_for(key) {
            put(key, value);
        }
    }
    // The certificate files named for the host. Where its own settings name one, what reached here is theirs.
    for (name, value) in bk_trust::named_certificates(|name| value_for(name).cloned()) {
        put(name, &value);
    }
    // The tool runs in the plugin's installed copy, which must stay the files that were reviewed: Python does not write its cache there.
    if !environment.iter().any(|(key, _)| key == "PYTHONDONTWRITEBYTECODE") {
        environment.push(("PYTHONDONTWRITEBYTECODE".to_owned(), "1".to_owned()));
    }
    environment
}

#[cfg(unix)]
async fn signalled() -> Option<i32> {
    use tokio::signal::unix::{SignalKind, signal};
    let (Ok(mut term), Ok(mut int), Ok(mut hup)) = (signal(SignalKind::terminate()), signal(SignalKind::interrupt()), signal(SignalKind::hangup())) else {
        return std::future::pending().await;
    };
    tokio::select! {
        _ = term.recv() => Some(libc::SIGTERM),
        _ = int.recv() => Some(libc::SIGINT),
        _ = hup.recv() => Some(libc::SIGHUP),
    }
}

#[cfg(not(unix))]
async fn signalled() -> Option<i32> {
    let _ = tokio::signal::ctrl_c().await;
    Some(2)
}

#[cfg(unix)]
fn forward(child_id: Option<u32>, signal: i32) {
    if let Some(pid) = child_id {
        // SAFETY: `kill` takes two integers and touches no memory. The number is the tool's own process, started by this launcher.
        unsafe {
            libc::kill(pid as libc::pid_t, signal);
        }
    }
}

/// The tool ends with the launcher, however that ends, as a child does under Node on Windows.
#[cfg(windows)]
fn own_job(child: &tokio::process::Child) -> Option<bk_base::os::Job> {
    let job = bk_base::os::Job::new().ok()?;
    job.add(child.raw_handle()?).ok()?;
    Some(job)
}

/// Starts the tool of a spec text in the current folder, passes standard input and output between it and the runtime, and says the
/// exit code of the launcher: the tool's code, 1 when it was ended by a signal or could not be started, 64 when the spec cannot be read.
pub async fn run(encoded: Option<&str>, host: &[(String, String)]) -> i32 {
    let Some(spec) = encoded.and_then(decode_spec) else { return EXIT_BAD_SPEC };
    let mut command = Command::new(&spec.command);
    command.args(&spec.args).env_clear().envs(tool_environment(&spec, host)).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    bk_base::os::complete_environment(command.as_std_mut());
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    let Ok(mut child) = command.spawn() else { return 1 };
    #[cfg(unix)]
    let pid = child.id();
    #[cfg(windows)]
    let job = own_job(&child);
    let (Some(mut tool_in), Some(mut tool_out), Some(mut tool_err)) = (child.stdin.take(), child.stdout.take(), child.stderr.take()) else { return 1 };
    // Standard input is passed on until it ends or the tool stops listening; the launcher does not wait for it.
    let feeder = tokio::spawn(async move {
        let mut mine = tokio::io::stdin();
        let mut buffer = vec![0u8; 65_536];
        loop {
            match mine.read(&mut buffer).await {
                Ok(0) | Err(_) => break,
                Ok(count) => {
                    if tool_in.write_all(&buffer[..count]).await.is_err() {
                        break;
                    }
                }
            }
        }
        let _ = tool_in.shutdown().await;
    });
    let pass = async move {
        let mut mine = tokio::io::stdout();
        let _ = tokio::io::copy(&mut tool_out, &mut mine).await;
        let _ = mine.flush().await;
    };
    // The tool's error output is read so that it is never held up, and dropped.
    let drain = async move {
        let _ = tokio::io::copy(&mut tool_err, &mut tokio::io::sink()).await;
    };
    let work = async {
        let (status, ..) = tokio::join!(child.wait(), pass, drain);
        status
    };
    tokio::pin!(work);
    let mut stopping = false;
    let status = loop {
        tokio::select! {
            status = &mut work => break status,
            signal = signalled(), if !stopping => {
                stopping = true;
                #[cfg(unix)]
                if let Some(signal) = signal {
                    forward(pid, signal);
                }
                // Windows has no signal to pass on: the tool is ended, as Node's `child.kill` does there.
                #[cfg(windows)]
                if let (Some(_), Some(job)) = (signal, &job) {
                    job.end();
                }
            }
        }
    };
    feeder.abort();
    match status {
        Ok(status) => status.code().unwrap_or(1),
        Err(_) => 1,
    }
}

/// The Node that hooks and tools of plugins find on `PATH`, the way a person's shell does, and then in the places a program is
/// installed to when the app was started from a window (which has a short `PATH`). Nothing when there is none: a command that
/// needs Node then fails in the words of the shell, and the plugin's own text says what it needs.
pub fn find_node() -> Option<PathBuf> {
    let name = if cfg!(windows) { "node.exe" } else { "node" };
    let path = std::env::var_os("PATH").unwrap_or_default();
    let mut folders: Vec<PathBuf> = std::env::split_paths(&path).collect();
    if !cfg!(windows) {
        folders.extend(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].map(PathBuf::from));
    }
    folders.into_iter().filter(|folder| folder.is_absolute()).map(|folder| folder.join(name)).find(|file| runnable(file))
}

fn runnable(file: &Path) -> bool {
    let Ok(info) = std::fs::metadata(file) else { return false };
    if !info.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        info.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_spec_goes_round() {
        let text = encode_spec("node", &["a.js".into(), "é".into()], &["TOKEN".into()]);
        assert_eq!(decode_spec(&text), Some(Spec { command: "node".into(), args: vec!["a.js".into(), "é".into()], env_keys: vec!["TOKEN".into()] }));
        assert_eq!(decode_spec(""), None);
        assert_eq!(decode_spec(&URL_SAFE_NO_PAD.encode(r#"{"command":"x","args":[1],"envKeys":[]}"#)), None);
        assert_eq!(decode_spec(&URL_SAFE_NO_PAD.encode(r#"{"command":"x","args":[],"envKeys":["1A"]}"#)), None);
    }

    #[test]
    fn a_tool_is_given_the_certificate_files_named_for_the_host() {
        let spec = Spec { command: "x".into(), args: vec![], env_keys: vec![] };
        let pairs = |all: &[(&str, &str)]| all.iter().map(|&(name, value)| (name.to_owned(), value.to_owned())).collect::<Vec<_>>();
        let host = pairs(&[("NODE_EXTRA_CA_CERTS", "/company/extra.pem"), ("SSL_CERT_FILE", "/company/store.pem"), ("SSL_CERT_DIR", ""), ("SECRET", "s")]);
        assert_eq!(
            tool_environment(&spec, &host),
            pairs(&[("NODE_EXTRA_CA_CERTS", "/company/extra.pem"), ("SSL_CERT_FILE", "/company/store.pem"), ("PYTHONDONTWRITEBYTECODE", "1")])
        );
        assert_eq!(tool_environment(&spec, &[]), pairs(&[("PYTHONDONTWRITEBYTECODE", "1")]));
        // Its own settings reach the launcher over the host's, and are kept as they are, empty too.
        let named = Spec { env_keys: vec!["SSL_CERT_DIR".into()], ..spec };
        assert_eq!(tool_environment(&named, &pairs(&[("SSL_CERT_DIR", "")])), pairs(&[("SSL_CERT_DIR", ""), ("PYTHONDONTWRITEBYTECODE", "1")]));
    }

    #[test]
    fn a_tool_gets_only_what_the_plan_names() {
        let spec = Spec { command: "x".into(), args: vec![], env_keys: vec!["TOKEN".into(), "path".into(), "MISSING".into()] };
        let host = vec![
            ("PATH".to_owned(), "/bin".to_owned()),
            ("TOKEN".to_owned(), "t".to_owned()),
            ("SECRET".to_owned(), "s".to_owned()),
            ("Tmp".to_owned(), "/t".to_owned()),
        ];
        let got = tool_environment(&spec, &host);
        assert_eq!(
            got,
            vec![
                ("PATH".to_owned(), "/bin".to_owned()),
                ("TMP".to_owned(), "/t".to_owned()),
                ("TOKEN".to_owned(), "t".to_owned()),
                ("PYTHONDONTWRITEBYTECODE".to_owned(), "1".to_owned())
            ]
        );
    }
}
