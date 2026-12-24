//! Setting a gadget up over its USB port, ported from `desktop/test/gadget-serial.test.mjs` and the protocol
//! of `gadget-setup.mjs`: a fake gadget answers on the other end of a pseudo-terminal or of a pair of lines.

#[cfg(unix)]
use std::io::{Read, Write};
use std::{sync::Arc, time::Duration};

use bk_base::{Json, Value, json};
use bk_linkextras::{Introduction, Lines, SetupChannel, introduce};
use parking_lot::Mutex;

type Listener = Arc<dyn Fn(&str) + Send + Sync>;
type Reply = Box<dyn Fn(&str, &Pipe) + Send + Sync>;

/// Two ends of a pair of lines in memory: what one writes the other hears.
struct Pipe {
    heard: Mutex<Vec<Listener>>,
    written: Arc<Mutex<Vec<String>>>,
    on_write: Reply,
}

impl Lines for Pipe {
    fn write(&self, line: &str) {
        self.written.lock().push(line.to_owned());
        (self.on_write)(line, self);
    }
    fn on_line(&self, listener: Arc<dyn Fn(&str) + Send + Sync>) -> Box<dyn FnOnce() + Send> {
        self.heard.lock().push(listener);
        Box::new(|| {})
    }
}

impl Pipe {
    fn say(&self, line: &str) {
        let listeners: Vec<_> = self.heard.lock().clone();
        for listener in listeners {
            listener(line);
        }
    }
}

fn pipe(on_write: impl Fn(&str, &Pipe) + Send + Sync + 'static) -> Arc<Pipe> {
    Arc::new(Pipe { heard: Mutex::new(Vec::new()), written: Arc::new(Mutex::new(Vec::new())), on_write: Box::new(on_write) })
}

fn order(line: &str) -> Value {
    serde_json::from_str(line.strip_prefix("@botkins ").expect("a line of the protocol")).expect("JSON")
}

const NOT_ANSWERED: &str = "The gadget didn't answer. Check the cable, and that it runs the Botkins firmware.";

#[tokio::test(start_paused = true)]
async fn a_question_is_asked_again_until_answered_and_an_echo_is_not_an_answer() {
    let gadget = pipe(|line, pipe| {
        // The port echoes every line back; the gadget only answers the third time it is asked.
        pipe.say(&format!("boot noise {line}"));
        if pipe.written.lock().len() == 3 {
            pipe.say("@botkins {\"hello\":1,\"publicKey\":\"k\"}");
        }
    });
    let channel = SetupChannel::new(gadget.clone());
    let answer = channel.ask(&json!({ "do": "hello" }), Duration::from_secs(8), Duration::from_millis(1500)).await.expect("answered");
    assert_eq!(answer, json!({ "hello": 1, "publicKey": "k" }));
    assert_eq!(gadget.written.lock().len(), 3);

    // A question that changes something is sent once, and times out when nothing answers.
    let silent = pipe(|_, _| {});
    let channel = SetupChannel::new(silent.clone());
    let failed = channel.ask(&json!({ "do": "setup" }), Duration::from_secs(8), Duration::from_millis(1500)).await.expect_err("no answer");
    assert_eq!(failed.message(), NOT_ANSWERED);
    assert_eq!(silent.written.lock().len(), 1);

    // An answer fits its question: a status is not taken for a setup's `ok`, an error is taken by any.
    let talker = pipe(|line, pipe| {
        if order(line).text("do") == Some("setup") {
            pipe.say("@botkins {\"status\":{\"x\":1}}");
            pipe.say("@botkins not json");
            pipe.say("@botkins [1]");
            pipe.say("@botkins {\"ok\":true}");
        }
    });
    let channel = SetupChannel::new(talker);
    assert_eq!(channel.ask(&json!({ "do": "setup" }), Duration::from_secs(8), Duration::from_millis(1500)).await.expect("ok"), json!({ "ok": true }));
}

async fn gadget_run(
    wifi_state: &'static [&'static str],
    wifi_known: bool,
    setup_error: Option<&'static str>,
    with_wifi: bool,
    wait: u64,
) -> bk_base::Result<(Value, Vec<String>, Vec<Value>)> {
    let statuses = Arc::new(Mutex::new(wifi_state.iter().map(|state| state.to_string()).collect::<Vec<_>>()));
    let gadget = pipe(move |line, pipe| match order(line).text("do").unwrap_or_default() {
        "hello" => pipe.say(&format!(
            "boot log @botkins {{\"hello\":1,\"publicKey\":\"pub\",\"board\":\"esp32\",\"firmware\":\"1.2\",\"mac\":\"aa:bb\",\"wifi\":{wifi_known}}}"
        )),
        "setup" => match setup_error {
            Some(error) => pipe.say(&format!("@botkins {{\"error\":\"{error}\"}}")),
            None => pipe.say("@botkins {\"ok\":true}"),
        },
        "status" => {
            let mut left = statuses.lock();
            let state = if left.len() > 1 { left.remove(0) } else { left[0].clone() };
            let status = match state.as_str() {
                "online" => json!({ "wifi": "on", "link": "online" }),
                other => json!({ "wifi": other, "link": "offline" }),
            };
            pipe.say(&format!("@botkins {}", json!({ "status": status })));
        }
        _ => {}
    });
    let seen = Arc::new(Mutex::new(Vec::new()));
    let added = Arc::new(Mutex::new(Vec::new()));
    let (log, asked) = (seen.clone(), added.clone());
    let wifi = json!({ "ssid": "Home", "password": null });
    let result = introduce(Introduction {
        io: gadget.clone(),
        add: move |request: Value| async move {
            asked.lock().push(request);
            Ok(json!({ "deviceId": "g1", "key": "srv" }))
        },
        wifi: with_wifi.then_some(&wifi),
        name: Some("Desk"),
        bot_id: Some(""),
        on_status: &move |status: &Value| log.lock().push(status.clone()),
        wait: Duration::from_millis(wait),
    })
    .await?;
    let written = gadget.written.lock().clone();
    let (statuses, added) = (seen.lock().clone(), added.lock().clone());
    Ok((result, written, [statuses, added].concat()))
}

#[tokio::test(start_paused = true)]
async fn a_gadget_is_introduced_and_comes_online() {
    let (result, written, extra) = gadget_run(&["connecting", "connecting", "online"], false, None, true, 45_000).await.expect("online");
    assert_eq!(result, json!({ "deviceId": "g1", "board": "esp32", "firmware": "1.2", "mac": "aa:bb", "status": { "wifi": "on", "link": "online" } }));
    let setup = written.iter().map(|line| order(line)).find(|line| line.text("do") == Some("setup")).expect("a setup line");
    assert_eq!(setup, json!({ "do": "setup", "wifi": { "ssid": "Home", "password": "" }, "link": { "deviceId": "g1", "key": "srv" } }));
    // The introduction names the gadget: its key, board and name (no bot id, as none was given).
    assert_eq!(extra.last(), Some(&json!({ "publicKey": "pub", "board": "esp32", "name": "Desk" })));
    assert_eq!(extra.len(), 4, "three statuses and one introduction");
    // A gadget that has a network already needs none.
    assert!(gadget_run(&["online"], true, None, false, 45_000).await.is_ok());
}

#[tokio::test(start_paused = true)]
async fn each_way_setup_fails_says_so_in_words() {
    let said = |result: bk_base::Result<(Value, Vec<String>, Vec<Value>)>| result.expect_err("refused").message().to_owned();
    assert_eq!(said(gadget_run(&["online"], false, None, false, 45_000).await), "This gadget has no Wi-Fi network yet. Give it one.");
    assert_eq!(said(gadget_run(&["online"], true, Some("x".repeat(250).leak()), true, 45_000).await), "x".repeat(200));
    assert_eq!(
        said(gadget_run(&["connecting", "failed"], true, None, true, 45_000).await),
        "The gadget couldn't join that Wi-Fi network. Check the name and the password."
    );
    assert_eq!(said(gadget_run(&["connecting"], true, None, true, 3_000).await), "The gadget is still joining the Wi-Fi network. Check that it is in range.");
    assert_eq!(
        said(gadget_run(&["on"], true, None, true, 3_000).await),
        "The gadget joined the Wi-Fi network but can't reach this computer. They need to be on the same network."
    );
}

#[cfg(unix)]
#[test]
fn a_serial_port_carries_lines_both_ways_and_ends_when_closed() {
    use std::os::unix::fs::OpenOptionsExt;

    use bk_linkextras::SerialLines;
    use rustix::{
        fs::OFlags,
        pty::{OpenptFlags, grantpt, openpt, ptsname, unlockpt},
    };

    let master = openpt(OpenptFlags::RDWR | OpenptFlags::NOCTTY).expect("a pty");
    grantpt(&master).expect("granted");
    unlockpt(&master).expect("unlocked");
    let path = std::path::PathBuf::from(ptsname(&master, Vec::new()).expect("a name").to_str().expect("text").to_owned());
    // Some systems forget a terminal's settings when its last user closes it; a real port keeps them.
    let _held = std::fs::OpenOptions::new().read(true).write(true).custom_flags(OFlags::NOCTTY.bits() as i32).open(&path).expect("the slave");

    let port = SerialLines::open(&path).expect("opened");
    let (tx, rx) = std::sync::mpsc::channel();
    let stop = port.on_line(Arc::new(move |line: &str| {
        let _ = tx.send(line.to_owned());
    }));
    let mut master = std::fs::File::from(master);
    master.write_all(b"boot noise\r\n@botkins {\"hello\":1}\n").expect("written");
    assert_eq!(rx.recv_timeout(Duration::from_secs(5)).expect("a line"), "boot noise");
    assert_eq!(rx.recv_timeout(Duration::from_secs(5)).expect("a line"), "@botkins {\"hello\":1}");
    port.write("@botkins {\"do\":\"status\"}");
    let mut heard = String::new();
    let mut buffer = [0u8; 256];
    while !heard.contains("status") {
        let count = master.read(&mut buffer).expect("read");
        heard.push_str(&String::from_utf8_lossy(&buffer[..count]));
    }
    assert!(heard.contains("@botkins {\"do\":\"status\"}"));
    stop();
    master.write_all(b"after stop\n").expect("written");
    assert!(rx.recv_timeout(Duration::from_millis(400)).is_err(), "a stopped listener hears nothing");
    port.close();
    assert!(SerialLines::open(std::path::Path::new("/dev/null/nothing")).is_err());
}
