//! The scripted MCP server of the tests, as a program: lines of JSON on its input, answers on its output.
//! `scripted_server <legacy|modern|calendar|tasks> [tools]`.

#[path = "../tests/support/scripted.rs"]
mod scripted;

use std::io::{BufRead, Write};

use scripted::{Mode, Reply, Script};
use serde_json::{Value, json};

fn main() {
    let mut args = std::env::args().skip(1);
    let mode = match args.next().as_deref() {
        Some("calendar") => Mode::Calendar,
        Some("tasks") => Mode::TaskCapable,
        Some("modern") => Mode::Modern,
        _ => Mode::Legacy,
    };
    let many = args.next().and_then(|count| count.parse().ok()).unwrap_or(0);
    let script = Script { mode, many };
    let stdout = std::io::stdout();
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { return };
        let Ok(message) = serde_json::from_str::<Value>(&line) else { continue };
        match script.handle(&message) {
            Reply::Answer(answer) => {
                let mut out = stdout.lock();
                let _ = writeln!(out, "{answer}");
                let _ = out.flush();
            }
            Reply::Slow { ms, progress, token, answer } => {
                if progress {
                    for _ in 0..3 {
                        std::thread::sleep(std::time::Duration::from_millis(ms / 3));
                        let mut out = stdout.lock();
                        let _ = writeln!(out, "{}", json!({"jsonrpc":"2.0","method":"notifications/progress","params":{"progressToken":token,"progress":1}}));
                        let _ = out.flush();
                    }
                } else {
                    std::thread::sleep(std::time::Duration::from_millis(ms));
                }
                let mut out = stdout.lock();
                let _ = writeln!(out, "{answer}");
                let _ = out.flush();
            }
            Reply::Die => std::process::exit(3),
            Reply::Nothing => {}
        }
    }
}
