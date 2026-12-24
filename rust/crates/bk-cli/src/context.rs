//! Everything a command needs, in one place (`context` of `main.mjs`): its words and options, where
//! to print, where input comes from, and the service. A test gives a command its own of each.

use std::{
    collections::HashMap,
    io,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use bk_base::{Value, js};

use crate::{
    args::Values,
    output::{Paint, Result},
    paths::Paths,
    text::{screen_text, screen_value},
};

/// The environment variables a command reads.
#[derive(Clone, Debug, Default)]
pub struct Env(pub HashMap<String, String>);

impl Env {
    /// The process's own environment.
    pub fn process() -> Self {
        Self(std::env::vars_os().filter_map(|(key, value)| Some((key.into_string().ok()?, value.into_string().ok()?))).collect())
    }

    /// A variable for a test.
    pub fn with(mut self, key: &str, value: &str) -> Self {
        self.0.insert(key.to_owned(), value.to_owned());
        self
    }

    pub fn get(&self, key: &str) -> Option<&str> {
        self.0.get(key).map(String::as_str)
    }

    /// The variable when it has something in it (`env.X || …`).
    pub fn get_nonempty(&self, key: &str) -> Option<&str> {
        self.get(key).filter(|value| !value.is_empty())
    }

    pub fn set(&mut self, key: &str, value: &str) {
        self.0.insert(key.to_owned(), value.to_owned());
    }
}

/// Where text goes: standard output, standard error, or a buffer a test reads back.
pub trait Output: Send {
    fn write(&mut self, text: &str);
    /// Whether this is a terminal.
    fn is_tty(&self) -> bool {
        false
    }
    /// Columns and rows of the terminal.
    fn size(&self) -> Option<(usize, usize)> {
        None
    }
}

/// A terminal, given only what it can show (`screen_text`), whatever a command writes to it.
pub(crate) struct Screen {
    pub to: Box<dyn Output>,
    /// Whether the program's own colours are on.
    pub colors: bool,
}

impl Output for Screen {
    fn write(&mut self, text: &str) {
        self.to.write(&screen_text(text, self.colors));
    }
    fn is_tty(&self) -> bool {
        true
    }
    fn size(&self) -> Option<(usize, usize)> {
        self.to.size()
    }
}

/// What a question got.
#[derive(Debug, PartialEq)]
pub enum Line {
    Answer(String),
    /// Ctrl-D, the end of a pipe, or Ctrl-C.
    Ended,
}

/// Where a person's answers come from.
pub trait Input: Send {
    /// Whether this is a terminal.
    fn is_tty(&self) -> bool;
    /// Everything that is left.
    fn read_all(&mut self) -> io::Result<String>;
    /// One line typed or piped, asked with `question` on `err`.
    fn read_line(&mut self, question: &str, err: &mut dyn Output) -> io::Result<Line>;
    /// One line typed without showing it.
    fn read_hidden(&mut self, question: &str, err: &mut dyn Output) -> io::Result<Line>;
}

/// The output a test reads back.
#[derive(Clone, Default)]
pub struct Capture {
    text: Arc<Mutex<String>>,
    tty: bool,
}

impl Capture {
    pub fn new() -> Self {
        Self::default()
    }

    /// One that says it is a terminal.
    pub fn terminal() -> Self {
        Self { tty: true, ..Self::default() }
    }

    /// What was written.
    pub fn text(&self) -> String {
        self.text.lock().map(|text| text.clone()).unwrap_or_default()
    }
}

impl Output for Capture {
    fn write(&mut self, text: &str) {
        if let Ok(mut held) = self.text.lock() {
            held.push_str(text);
        }
    }
    fn is_tty(&self) -> bool {
        self.tty
    }
    fn size(&self) -> Option<(usize, usize)> {
        self.tty.then_some((80, 24))
    }
}

/// The service a command talks to.
pub trait Client: Send + Sync {
    /// The control socket.
    fn socket(&self) -> &Path;
    /// What `/v1/hello` says.
    fn hello(&self) -> Result<Value>;
    /// One call: the value, or the service's own sentence with its code.
    fn call(&self, method: &str, args: &[Value]) -> Result<Value>;
    /// Whether a Botkins service answers.
    fn running(&self) -> bool {
        self.hello().is_ok_and(|hello| hello.get("app") == Some(&Value::from("botkins")))
    }
}

/// What a command is run with.
pub struct Context {
    /// The words after the command's own.
    pub args: Vec<String>,
    pub options: Values,
    /// The words that named the command.
    pub path: Vec<String>,
    pub json: bool,
    pub paths: Paths,
    pub env: Env,
    pub stdin: Box<dyn Input>,
    pub stdout: Box<dyn Output>,
    pub stderr: Box<dyn Output>,
    /// The folder a command writes a file to when it is given none.
    pub cwd: PathBuf,
    pub version: String,
    pub color: Paint,
    pub client: Arc<dyn Client>,
}

/// What `print` shows for a person.
pub struct Shown(pub Option<String>);

impl From<String> for Shown {
    fn from(text: String) -> Self {
        Self(Some(text))
    }
}
impl From<&str> for Shown {
    fn from(text: &str) -> Self {
        Self(Some(text.to_owned()))
    }
}
impl From<Option<String>> for Shown {
    fn from(text: Option<String>) -> Self {
        Self(text)
    }
}

impl Context {
    /// A call to the service: `ctx.call("bots.list", [])`.
    pub fn call<const N: usize>(&self, method: &str, args: [Value; N]) -> Result<Value> {
        self.client.call(method, &args)
    }

    /// A call whose arguments are built as a list.
    pub fn call_with(&self, method: &str, args: Vec<Value>) -> Result<Value> {
        self.client.call(method, &args)
    }

    /// A switch of the command (`options.x === true`).
    pub fn flag(&self, name: &str) -> bool {
        self.options.flag(name)
    }

    /// An option's word.
    pub fn opt(&self, name: &str) -> Option<&str> {
        self.options.text(name)
    }

    /// Prints the value as JSON with --json; otherwise `text` (nothing when it is empty).
    pub fn print(&mut self, value: &Value, text: impl Into<Shown>) {
        if self.json {
            self.stdout.write(&(js::stringify(value) + "\n"));
        } else if let Some(shown) = text.into().0.filter(|text| !text.is_empty()) {
            self.stdout.write(&(shown + "\n"));
        }
    }

    /// Like `print`, with the text made only when it is shown.
    pub fn print_with(&mut self, value: &Value, text: impl FnOnce(&Value) -> String) {
        if self.json {
            self.stdout.write(&(js::stringify(value) + "\n"));
        } else {
            // At a terminal the text is made from values that cannot take the screen, colours included.
            let shown = if self.stdout.is_tty() { text(&screen_value(value)) } else { text(value) };
            if !shown.is_empty() {
                self.stdout.write(&(shown + "\n"));
            }
        }
    }

    /// One line of a stream: a JSON line with --json, the text otherwise.
    pub fn line(&mut self, value: &Value, text: &str) {
        let line = if self.json { js::stringify(value) } else { text.to_owned() };
        self.stdout.write(&(line + "\n"));
    }

    /// A note on standard error, unless a program reads the output.
    pub fn note(&mut self, text: &str) {
        if !self.json {
            self.stderr.write(&(text.to_owned() + "\n"));
        }
    }

    /// A line on standard output.
    pub fn out(&mut self, text: &str) {
        self.stdout.write(&(text.to_owned() + "\n"));
    }

    /// A line on standard error.
    pub fn err(&mut self, text: &str) {
        self.stderr.write(&(text.to_owned() + "\n"));
    }
}
