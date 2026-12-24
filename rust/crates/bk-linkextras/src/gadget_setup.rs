//! Setting a gadget up over its USB port (`gadget/docs/contract.md`, "Setup over USB"): read its key, name
//! it to this computer, and hand it the answer with the Wi-Fi network. This is the introducer's half, for
//! the computer's own app (its Gadgets page, `botkins gadgets add`). It follows
//! `mobile/link-host/gadget-setup.mjs`.
//!
//! The gadget's lines are found among its boot log by their mark. Nothing here keeps or prints a Wi-Fi
//! password: it goes to the gadget and nowhere else.

#[cfg(unix)]
use std::sync::atomic::AtomicBool;
use std::{future::Future, sync::Arc, time::Duration};

use bk_base::{Json, Map, Result, Value, js, json};
use bk_methods::access::failure;
use parking_lot::Mutex;
use tokio::{sync::oneshot, time::Instant};

const MARK: &str = "@botkins ";
const NO_ANSWER: &str = "The gadget didn't answer. Check the cable, and that it runs the Botkins firmware.";

/// A pair of line streams: what is written to the gadget and the lines it prints.
pub trait Lines: Send + Sync {
    /// Sends one line.
    fn write(&self, line: &str);
    /// Calls `listener` with every line that arrives, until the returned function is called.
    fn on_line(&self, listener: Arc<dyn Fn(&str) + Send + Sync>) -> Box<dyn FnOnce() + Send>;
}

struct Waiter {
    id: u64,
    question: String,
    tx: oneshot::Sender<Value>,
}

/// The kind of answer each question that changes nothing waits for.
fn fits(question: &str, answer: &Value) -> bool {
    if answer.has("error") {
        return true;
    }
    match question {
        "hello" => answer.has("hello"),
        "status" => answer.has("status"),
        "view" => answer.has("view"),
        _ => answer.has("ok"),
    }
}

/// How the setup protocol is spoken over any pair of line streams.
pub struct SetupChannel {
    io: Arc<dyn Lines>,
    waiting: Arc<Mutex<Vec<Waiter>>>,
    next: Mutex<u64>,
    stop: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

impl SetupChannel {
    /// Starts listening on `io`.
    pub fn new(io: Arc<dyn Lines>) -> Self {
        let waiting: Arc<Mutex<Vec<Waiter>>> = Arc::new(Mutex::new(Vec::new()));
        let heard = waiting.clone();
        let stop = io.on_line(Arc::new(move |line: &str| {
            let Some(at) = line.find(MARK) else { return };
            let Ok(answer) = serde_json::from_str::<Value>(&line[at + MARK.len()..]) else { return };
            // A gadget prints only answers. An object with "do" is this side's own line coming back from a port that echoes.
            if !answer.is_object() || answer.has("do") {
                return;
            }
            // An answer goes to the question it fits: a question is asked again while it waits, so a late second
            // answer to an earlier one may still arrive, and must not be taken for this one's.
            let mut waiting = heard.lock();
            if let Some(at) = waiting.iter().position(|waiter| fits(&waiter.question, &answer)) {
                let _ = waiting.remove(at).tx.send(answer);
            }
        }));
        Self { io, waiting, next: Mutex::new(0), stop: Mutex::new(Some(stop)) }
    }

    /// One line of the protocol and its answer. A question that changes nothing is asked again every
    /// `every` ms, because a gadget that just restarted misses the first; `setup` is sent once.
    pub async fn ask(&self, object: &Value, timeout: Duration, every: Duration) -> Result<Value> {
        let question = object.text("do").unwrap_or_default().to_owned();
        let repeats = matches!(question.as_str(), "hello" | "status" | "view");
        let line = format!("{MARK}{}", js::stringify(object));
        let (tx, mut rx) = oneshot::channel();
        let id = {
            let mut next = self.next.lock();
            *next += 1;
            *next
        };
        self.waiting.lock().push(Waiter { id, question, tx });
        self.io.write(&line);
        let deadline = Instant::now() + timeout;
        let mut again = tokio::time::interval_at(Instant::now() + every, every);
        let answer = loop {
            tokio::select! {
                answer = &mut rx => break answer.ok(),
                () = tokio::time::sleep_until(deadline) => break None,
                _ = again.tick(), if repeats => self.io.write(&line),
            }
        };
        self.waiting.lock().retain(|waiter| waiter.id != id);
        answer.ok_or_else(|| failure(NO_ANSWER))
    }

    /// Stops listening.
    pub fn close(&self) {
        if let Some(stop) = self.stop.lock().take() {
            stop();
        }
    }
}

impl Drop for SetupChannel {
    fn drop(&mut self) {
        self.close();
    }
}

/// What `introduce` is given.
pub struct Introduction<'a, A> {
    /// The gadget's lines.
    pub io: Arc<dyn Lines>,
    /// Names the gadget to the computer (`link.addGadget`, or the call "link.gadgets.add" from an owner
    /// device) and answers the introduction: `{ deviceId, … }`.
    pub add: A,
    /// `{ ssid, password }`, or nothing for a gadget that has a network already.
    pub wifi: Option<&'a Value>,
    pub name: Option<&'a str>,
    pub bot_id: Option<&'a str>,
    /// Hears each status on the way.
    pub on_status: &'a (dyn Fn(&Value) + Send + Sync),
    /// How long the gadget has to come online.
    pub wait: Duration,
}

/// The whole of setup. Resolves with `{ deviceId, board, firmware, mac, status }` once the gadget is online,
/// and rejects with a sentence when it isn't after `wait`.
pub async fn introduce<A, F>(setup: Introduction<'_, A>) -> Result<Value>
where
    A: FnOnce(Value) -> F,
    F: Future<Output = Result<Value>>,
{
    let channel = SetupChannel::new(setup.io.clone());
    let (timeout, every) = (Duration::from_millis(8000), Duration::from_millis(1500));
    let not_a_gadget = || failure("That isn't a Botkins gadget.");
    let hello = channel.ask(&json!({ "do": "hello" }), timeout, every).await?;
    if hello.has("error") || hello.at("hello").as_f64() != Some(1.0) || !hello.at("publicKey").is_string() {
        return Err(not_a_gadget());
    }
    if setup.wifi.is_none() && !bk_base::json::truthy(hello.at("wifi")) {
        return Err(failure("This gadget has no Wi-Fi network yet. Give it one."));
    }
    let mut asked = Map::new();
    asked.insert("publicKey".into(), hello.at("publicKey").clone());
    if hello.has("board") {
        asked.insert("board".into(), hello.at("board").clone());
    }
    if let Some(name) = setup.name.filter(|name| !name.is_empty()) {
        asked.insert("name".into(), json!(name));
    }
    if let Some(bot) = setup.bot_id.filter(|bot| !bot.is_empty()) {
        asked.insert("botId".into(), json!(bot));
    }
    let introduction = (setup.add)(Value::Object(asked)).await?;
    let mut order = Map::new();
    order.insert("do".into(), json!("setup"));
    if let Some(wifi) = setup.wifi {
        let password = match wifi.at("password") {
            Value::Null => String::new(),
            other => js::string(other),
        };
        order.insert("wifi".into(), json!({ "ssid": js::string(wifi.at("ssid")), "password": password }));
    }
    order.insert("link".into(), introduction.clone());
    let set = channel.ask(&Value::Object(order), timeout, every).await?;
    if set.has("error") {
        return Err(failure(js::head(&js::string(set.at("error")), 200)));
    }
    let end = Instant::now() + setup.wait;
    let status = loop {
        let answered = channel.ask(&json!({ "do": "status" }), timeout, every).await?;
        let status = match answered.at("status") {
            Value::Object(_) => answered.at("status").clone(),
            _ => json!({}),
        };
        (setup.on_status)(&status);
        if status.text("link") == Some("online") {
            break status;
        }
        if status.text("wifi") == Some("failed") {
            return Err(failure("The gadget couldn't join that Wi-Fi network. Check the name and the password."));
        }
        if Instant::now() > end {
            return Err(failure(if status.text("wifi") == Some("on") {
                "The gadget joined the Wi-Fi network but can't reach this computer. They need to be on the same network."
            } else {
                "The gadget is still joining the Wi-Fi network. Check that it is in range."
            }));
        }
        tokio::time::sleep(Duration::from_millis(1000)).await;
    };
    let mut done = Map::new();
    done.insert("deviceId".into(), introduction.at("deviceId").clone());
    for key in ["board", "firmware", "mac"] {
        if hello.has(key) {
            done.insert(key.into(), hello.at(key).clone());
        }
    }
    done.insert("status".into(), status);
    Ok(Value::Object(done))
}

/// Who listens to the lines, by the number they were given.
#[cfg(unix)]
type Listeners = Vec<(u64, Arc<dyn Fn(&str) + Send + Sync>)>;

/// A serial port as lines, with what the system has (macOS and Linux): `stty` sets the port raw, then it is
/// read and written as a file. Dropping it ends it.
#[cfg(unix)]
pub struct SerialLines {
    output: Mutex<std::fs::File>,
    listeners: Arc<Mutex<Listeners>>,
    next: Mutex<u64>,
    done: Arc<AtomicBool>,
}

#[cfg(unix)]
mod serial {
    use std::{
        fs::OpenOptions,
        io::{Read, Write},
        os::unix::fs::OpenOptionsExt,
        path::Path,
        process::{Command, Stdio},
        sync::atomic::Ordering,
        time::Instant,
    };

    use super::*;

    const CANT_OPEN: &str = "That serial port can't be opened. Check the cable, and that nothing else is using the port.";

    impl SerialLines {
        /// Opens the port at `path`: 115200 baud, raw, no echo, no hangup.
        pub fn open(path: &Path) -> Result<Self> {
            let flag = if cfg!(target_os = "macos") { "-f" } else { "-F" };
            // `min 0 time 1` lets the reading thread look up every tenth of a second, so closing ends it.
            let mut stty = Command::new("stty")
                .arg(flag)
                .arg(path)
                .args(["115200", "raw", "-echo", "-hupcl", "min", "0", "time", "1"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|_| failure(CANT_OPEN))?;
            let started = Instant::now();
            let status = loop {
                match stty.try_wait() {
                    Ok(Some(status)) => break status.success(),
                    Ok(None) if started.elapsed() < Duration::from_secs(5) => std::thread::sleep(Duration::from_millis(10)),
                    _ => {
                        let _ = stty.kill();
                        break false;
                    }
                }
            };
            if !status {
                return Err(failure(CANT_OPEN));
            }
            // O_NOCTTY: never this process's terminal. A service runs in a session with no terminal, and on Linux a
            // terminal it opens without the flag becomes its controlling one: the port's hangup would then send the
            // whole service SIGHUP, which ends it.
            let noctty = rustix::fs::OFlags::NOCTTY.bits() as i32;
            let mut input = OpenOptions::new().read(true).custom_flags(noctty).open(path).map_err(|_| failure(CANT_OPEN))?;
            let output = OpenOptions::new().write(true).custom_flags(noctty).open(path).map_err(|_| failure(CANT_OPEN))?;
            let listeners: Arc<Mutex<Listeners>> = Arc::new(Mutex::new(Vec::new()));
            let done = Arc::new(AtomicBool::new(false));
            let (heard, stop) = (listeners.clone(), done.clone());
            std::thread::spawn(move || {
                let mut held: Vec<u8> = Vec::new();
                let mut chunk = [0u8; 1024];
                while !stop.load(Ordering::SeqCst) {
                    match input.read(&mut chunk) {
                        Ok(0) => {}
                        Ok(count) => held.extend_from_slice(&chunk[..count]),
                        Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
                        Err(_) => break,
                    }
                    while let Some(at) = held.iter().position(|byte| *byte == b'\n') {
                        let rest = held.split_off(at + 1);
                        let line = String::from_utf8_lossy(&held[..at]).trim_end_matches('\r').to_owned();
                        held = rest;
                        let current: Vec<_> = heard.lock().iter().map(|(_, listener)| listener.clone()).collect();
                        for listener in current {
                            listener(&line);
                        }
                    }
                    if held.len() > 8192 {
                        held.drain(..held.len() - 4096);
                    }
                }
            });
            Ok(Self { output: Mutex::new(output), listeners, next: Mutex::new(0), done })
        }

        /// Ends the port: its reading thread stops within a tenth of a second.
        pub fn close(&self) {
            self.done.store(true, Ordering::SeqCst);
        }
    }

    impl Lines for SerialLines {
        fn write(&self, line: &str) {
            let mut output = self.output.lock();
            let _ = output.write_all(format!("{line}\n").as_bytes());
        }

        fn on_line(&self, listener: Arc<dyn Fn(&str) + Send + Sync>) -> Box<dyn FnOnce() + Send> {
            let id = {
                let mut next = self.next.lock();
                *next += 1;
                *next
            };
            self.listeners.lock().push((id, listener));
            let listeners = self.listeners.clone();
            Box::new(move || listeners.lock().retain(|(held, _)| *held != id))
        }
    }

    impl Drop for SerialLines {
        fn drop(&mut self) {
            self.close();
        }
    }
}

/// A serial port as lines; there is no such thing built for Windows.
#[cfg(not(unix))]
pub fn serial_lines_unavailable() -> bk_base::Error {
    failure("Setting up a gadget from here isn't built for Windows yet.")
}
