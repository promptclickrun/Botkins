//! The dashboard on a real terminal: its own screen, raw keys, and the way out that gives the terminal back as it was.

use std::sync::{Arc, Mutex};

use bk_base::Value;

use super::{
    app::{App, ExecFn, Options, ReadFn, ReadResult},
    keys::Parser,
    menu::{Key, is_plain},
};
use crate::{
    Io,
    context::{Capture, Client, Context, Env, Input, Line, Output},
    output::Result,
    terminal::{self, Raw, Stdin, Stream, Watch},
    text::plain_text,
};

const CSI: &str = "\u{1b}[";

/// An input with nothing in it: a command that the dashboard runs to read a list has no one to ask.
struct Nothing;

impl Input for Nothing {
    fn is_tty(&self) -> bool {
        false
    }
    fn read_all(&mut self) -> std::io::Result<String> {
        Ok(String::new())
    }
    fn read_line(&mut self, _: &str, _: &mut dyn Output) -> std::io::Result<Line> {
        Ok(Line::Ended)
    }
    fn read_hidden(&mut self, _: &str, _: &mut dyn Output) -> std::io::Result<Line> {
        Ok(Line::Ended)
    }
}

/// The terminal, as the dashboard has it: raw keys on the screen of its own, or given back to a command.
struct Term {
    raw: Mutex<Option<Raw>>,
}

impl Term {
    fn write(text: &str) {
        Stream::stdout().write(text);
    }

    /// Keys one by one, not shown, until [`Term::cooked`].
    fn raw(&self) {
        let mut raw = self.raw.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if raw.is_none() {
            *raw = Raw::enter().ok();
        }
    }

    fn cooked(&self) {
        *self.raw.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
    }

    /// Its own screen, with no cursor; the one before comes back on the way out.
    fn enter(&self) {
        Self::write(&format!("{CSI}?1049h{CSI}?25l{CSI}2J"));
        self.raw();
    }

    fn step(&self) {
        self.cooked();
        Self::write(&format!("{CSI}?25h{CSI}?1049l"));
    }
}

/// The words of a command as one line to run.
fn spoken(words: &[String], quote: impl Fn(&str) -> String) -> String {
    words.iter().map(|word| if !word.is_empty() && word.chars().all(is_plain) { word.clone() } else { quote(word) }).collect::<Vec<_>>().join(" ")
}

fn run_with(flags: &[String], words: &[String], io: Io) -> i32 {
    let mut all = flags.to_vec();
    all.extend_from_slice(words);
    crate::run(&all, io)
}

/// Runs the dashboard until the person quits. The exit code.
pub fn dashboard(context: &mut Context) -> Result<i32> {
    let colors = context.env.get_nonempty("NO_COLOR").is_none() && context.env.get("TERM") != Some("dumb");
    // A command that the dashboard runs is the real one, with the same service and data folder as this one.
    let mut flags: Vec<String> = Vec::new();
    for name in ["data-dir", "socket"] {
        if let Some(value) = context.opt(name).filter(|value| !value.is_empty()) {
            flags.extend([format!("--{name}"), value.to_owned()]);
        }
    }
    let client: Arc<dyn Client> = context.client.clone();
    let env: Env = context.env.clone();
    let cwd = context.cwd.clone();
    let io = {
        let (client, env, cwd) = (client.clone(), env.clone(), cwd.clone());
        move |stdin: Box<dyn Input>, stdout: Box<dyn Output>, stderr: Box<dyn Output>| Io {
            stdin,
            stdout,
            stderr,
            env: env.clone(),
            client: Some(client.clone()),
            cwd: Some(cwd.clone()),
            machine: None,
        }
    };
    // A list: the command runs with no terminal, and what it prints is kept.
    let read: ReadFn = {
        let (flags, io) = (flags.clone(), io.clone());
        Arc::new(move |words: &[String]| {
            let (out, err) = (Capture::new(), Capture::new());
            let exit = run_with(&flags, words, io(Box::new(Nothing), Box::new(out.clone()), Box::new(err.clone())));
            ReadResult { exit, out: out.text(), err: err.text() }
        })
    };
    let term = Arc::new(Term { raw: Mutex::new(None) });
    // A command of the commands screen. The dashboard steps aside: the command has the terminal, as if it were typed in the
    // shell, so a question is asked and a hidden answer stays hidden. The dashboard answers nothing and adds no flag. When
    // the command ends, a key brings the dashboard back.
    let exec: ExecFn = {
        let (flags, io, term) = (flags.clone(), io.clone(), term.clone());
        Arc::new(move |words: &[String]| {
            term.step();
            Term::write(&format!("$ botkins {}\n", spoken(words, |word| bk_base::js::stringify(&Value::from(plain_text(word))))));
            let code = run_with(&flags, words, io(Box::new(Stdin::new()), Box::new(Stream::stdout()), Box::new(Stream::stderr())));
            Term::write(&format!("\nThe command ended with exit code {code}. Press a key to go back to the dashboard.\n"));
            term.raw();
            let mut key = [0u8; 16];
            let _ = terminal::read_some(&mut key);
            term.cooked();
            // A dashboard that is ending does not take the screen again.
            if !terminal::asked_to_end() {
                term.enter();
            }
            code
        })
    };
    let app = App::new(Options {
        client,
        write: Box::new(Term::write),
        size: Box::new(|| terminal::window_size(1).unwrap_or((80, 24))),
        colors,
        now: Box::new(bk_base::now_ms),
        commands: crate::commands::tree(),
        read: Some(read),
        exec: Some(exec),
    });
    let watch = Watch::start();
    term.enter();
    app.start();
    let mut parser = Parser::new();
    let mut buffer = [0u8; 4096];
    let mut quit = false;
    while !quit && !terminal::asked_to_end() {
        if app.is_away() {
            std::thread::sleep(std::time::Duration::from_millis(20));
            continue;
        }
        if watch.resized() {
            Term::write(&format!("{CSI}2J"));
            app.forget();
            app.draw();
        }
        let mut keys: Vec<Key> = Vec::new();
        if terminal::wait_readable(if parser.waiting() { 100 } else { 50 }) {
            match terminal::read_some(&mut buffer) {
                Ok(0) => quit = true,
                Ok(count) => keys = parser.feed(&buffer[..count]),
                Err(_) => {}
            }
        } else if let Some(key) = parser.give_up() {
            keys.push(key);
        }
        for key in keys {
            if app.key(key) {
                quit = true;
                break;
            }
            // What was typed after the line was run is not for the dashboard.
            if app.is_away() {
                break;
            }
        }
    }
    app.stop();
    term.step();
    drop(watch);
    Ok(0)
}
