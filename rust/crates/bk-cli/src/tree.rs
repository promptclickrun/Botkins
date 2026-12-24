//! Every command, as a tree: `botkins devices rename` is `devices` → `rename`. A command is its summary,
//! its usage line, its options, its details and the function that runs it; a group has commands. Also the
//! help text, and `help --json`, which describes the whole tree for a program (`cli/commands/index.mjs`).

use std::sync::OnceLock;

use bk_base::{Value, js, json};
use regex::Regex;

use crate::{
    args::{Kind, Opt},
    context::Context,
    output::{CliError, Exit, Result, pad_end},
};

/// What runs a command: its exit code, or why it failed.
pub type RunFn = fn(&mut Context) -> Result<i32>;

/// One command, or a group of them.
#[derive(Clone)]
pub struct Node {
    pub summary: &'static str,
    pub usage: Option<&'static str>,
    pub options: Vec<Opt>,
    pub details: Option<&'static str>,
    pub arguments: Option<Value>,
    pub asks: Option<&'static str>,
    pub hidden: bool,
    pub run: Option<RunFn>,
    /// A command that has no function in this build yet; it answers that, with a failure.
    pub pending: bool,
    pub commands: Vec<(&'static str, Node)>,
}

impl Node {
    fn empty(summary: &'static str) -> Self {
        Self {
            summary,
            usage: None,
            options: Vec::new(),
            details: None,
            arguments: None,
            asks: None,
            hidden: false,
            run: None,
            pending: false,
            commands: Vec::new(),
        }
    }

    /// A command that runs.
    pub fn leaf(summary: &'static str, usage: &'static str, run: RunFn) -> Self {
        Self { usage: Some(usage), run: Some(run), ..Self::empty(summary) }
    }

    /// A command that is not in this build yet.
    pub fn pending(summary: &'static str, usage: &'static str) -> Self {
        Self { usage: Some(usage), run: Some(not_yet), pending: true, ..Self::empty(summary) }
    }

    /// A group of commands.
    pub fn group(summary: &'static str, commands: Vec<(&'static str, Node)>) -> Self {
        Self { commands, ..Self::empty(summary) }
    }

    pub fn options(mut self, options: Vec<Opt>) -> Self {
        self.options = options;
        self
    }

    pub fn details(mut self, details: &'static str) -> Self {
        self.details = Some(details);
        self
    }

    /// Arguments that cannot be read from the usage line, as `help --json` says them.
    pub fn arguments(mut self, arguments: Value) -> Self {
        self.arguments = Some(arguments);
        self
    }

    /// The flags that answer the question a command asks.
    pub fn asks(mut self, flags: &'static str) -> Self {
        self.asks = Some(flags);
        self
    }

    /// A group that also runs by itself.
    pub fn runs(mut self, usage: &'static str, run: RunFn) -> Self {
        self.usage = Some(usage);
        self.run = Some(run);
        self
    }

    /// A group that also runs by itself, with no code in this build yet.
    pub fn runs_pending(mut self, usage: &'static str) -> Self {
        self.usage = Some(usage);
        self.run = Some(not_yet);
        self.pending = true;
        self
    }

    /// A group that is not listed.
    pub fn hidden(mut self) -> Self {
        self.hidden = true;
        self
    }

    /// The command of this name inside a group.
    pub fn sub(&self, name: &str) -> Option<&Node> {
        self.commands.iter().find(|(key, _)| *key == name).map(|(_, node)| node)
    }
}

/// What a command that has no code in this build yet does.
pub fn not_yet(context: &mut Context) -> Result<i32> {
    Err(CliError::new(format!("`botkins {}` is not in this build yet.", context.path.join(" "))))
}

/// A command found by the words that name it.
pub struct Found<'a> {
    pub node: &'a Node,
    pub path: Vec<String>,
}

/// The command the leading words name, and those words.
pub fn find<'a>(root: &'a [(&'static str, Node)], words: &[String]) -> Option<Found<'a>> {
    let mut commands = root;
    let mut node: Option<&Node> = None;
    let mut path = Vec::new();
    for word in words {
        let Some((_, next)) = commands.iter().find(|(name, _)| name == word) else { break };
        node = Some(next);
        path.push(word.clone());
        commands = &next.commands;
    }
    node.map(|node| Found { node, path })
}

const GLOBAL_HELP: [&str; 4] = [
    "  --json             Print one JSON document (a JSON line for each item of a stream)",
    "  --data-dir <dir>   The data folder of the service to talk to (or BOTKINS_DATA_DIR)",
    "  --socket <path>    Its control socket, when it is not in the data folder",
    "  -h, --help         Explain a command",
];

/// The options every command takes.
pub const GLOBAL: [Opt; 5] = [
    Opt::flag("json", "Print one JSON document (a JSON line for each item of a stream)"),
    Opt::text("data-dir", "dir", "The data folder of the service to talk to (or BOTKINS_DATA_DIR)"),
    Opt::text("socket", "path", "The control socket of the service to talk to"),
    Opt::flag("help", "").short('h'),
    Opt::flag("version", "").short('V'),
];

/// The help for one command or group, or for everything.
pub fn help(root: &[(&'static str, Node)], found: Option<&Found>) -> String {
    let Some(Found { node, path }) = found else {
        let mut lines: Vec<String> =
            vec!["Botkins on this computer, from a terminal.".into(), String::new(), "Usage: botkins <command> [options]".into(), String::new()];
        let names: Vec<&(&str, Node)> = root.iter().filter(|(_, node)| !node.hidden).collect();
        let pad = names.iter().map(|(name, _)| js::len(name)).max().unwrap_or(0) + 2;
        for (name, node) in names {
            lines.push(format!("  {}{}", pad_end(name, pad), node.summary));
        }
        lines.push(String::new());
        lines.push("Every command:".into());
        lines.extend(GLOBAL_HELP.iter().map(|line| (*line).to_owned()));
        lines.push(String::new());
        lines.push("`botkins help <command>` explains one. The guide is desktop/docs/terminal.md.".into());
        return lines.join("\n");
    };
    let name = format!("botkins {}", path.join(" "));
    let mut lines: Vec<String> = vec![node.summary.to_owned(), String::new()];
    if node.run.is_some() {
        lines.push(format!("Usage: {}", node.usage.unwrap_or(&name)));
        if !node.options.is_empty() {
            lines.push(String::new());
            lines.push("Options:".into());
            let shown: Vec<(String, &str)> = node
                .options
                .iter()
                .map(|spec| {
                    let short = spec.short.map_or_else(String::new, |letter| format!("-{letter}, "));
                    let value = if spec.kind == Kind::Text { format!(" <{}>", spec.value.unwrap_or("value")) } else { String::new() };
                    (format!("{short}--{}{value}", spec.name), spec.about)
                })
                .collect();
            let pad = shown.iter().map(|(flag, _)| js::len(flag)).max().unwrap_or(0) + 2;
            for (flag, about) in shown {
                lines.push(format!("  {}{about}", pad_end(&flag, pad)));
            }
        }
    }
    if !node.commands.is_empty() {
        if node.run.is_some() {
            lines.push(String::new());
            lines.push("Subcommands:".into());
        } else {
            lines.push(format!("Usage: {name} <command>"));
            lines.push(String::new());
        }
        let pad = node.commands.iter().map(|(sub, _)| js::len(sub)).max().unwrap_or(0) + 2;
        for (sub, command) in &node.commands {
            lines.push(format!("  {}{}", pad_end(sub, pad), command.summary));
        }
    }
    if let Some(details) = node.details {
        lines.push(String::new());
        lines.push(details.to_owned());
    }
    lines.push(String::new());
    lines.push("Every command:".into());
    lines.extend(GLOBAL_HELP.iter().map(|line| (*line).to_owned()));
    lines.join("\n")
}

/// The words a command takes after its name, read from its usage line: `<bot>` is needed, `[<search>]` may be left out,
/// `…` means more than one.
pub fn arguments_of(usage: Option<&str>, path: &[String]) -> Vec<Value> {
    static PATTERNS: OnceLock<[Regex; 3]> = OnceLock::new();
    let [brackets, taking, words] = PATTERNS.get_or_init(|| {
        [
            Regex::new(r"\[-[^\]]*\]…?").expect("a fixed pattern"),
            Regex::new(r"-{1,2}[A-Za-z][A-Za-z0-9-]* <[^>]+>…?").expect("a fixed pattern"),
            Regex::new(r"(\[)?<([^>]+)>(…)?\]?(…)?").expect("a fixed pattern"),
        ]
    });
    let after = usage.unwrap_or("").replacen(&format!("botkins {}", path.join(" ")), "", 1);
    let after = brackets.replace_all(&after, " ");
    let after = taking.replace_all(&after, " ");
    words
        .captures_iter(&after)
        .map(|found| {
            let mut item = json!({"name": &found[2], "required": found.get(1).is_none()});
            if found.get(3).is_some() || found.get(4).is_some() {
                item.as_object_mut().expect("an object").insert("many".into(), json!(true));
            }
            item
        })
        .collect()
}

const EXITS: [(i32, &str); 5] = [
    (Exit::OK, "Done."),
    (Exit::FAILED, "It failed. With --json the reason is { error: { message, code? } } on standard output; otherwise a sentence on standard error."),
    (Exit::USAGE, "The command was not understood: an unknown word, a missing value, or a question that needs a flag because there is no terminal to ask at."),
    (Exit::NOT_RUNNING, "The service is not running."),
    (Exit::DENIED, "This user may not talk to the service."),
];

fn describe_option(spec: &Opt) -> Value {
    let mut option = json!({"name": format!("--{}", spec.name)});
    let fields = option.as_object_mut().expect("an object");
    if let Some(short) = spec.short {
        fields.insert("short".into(), json!(format!("-{short}")));
    }
    fields.insert("takes".into(), if spec.kind == Kind::Text { json!(spec.value.unwrap_or("value")) } else { Value::Null });
    fields.insert("about".into(), json!(spec.about));
    if spec.multiple {
        fields.insert("many".into(), json!(true));
    }
    if spec.secret {
        fields.insert("secret".into(), json!(true));
    }
    option
}

fn describe_leaf(node: &Node, path: &[String]) -> Value {
    let name = format!("botkins {}", path.join(" "));
    let arguments = node.arguments.clone().unwrap_or_else(|| Value::Array(arguments_of(node.usage, path)));
    let mut leaf = json!({
        "command": path.join(" "),
        "path": path,
        "summary": node.summary,
        "usage": node.usage.unwrap_or(&name),
        "arguments": arguments,
        "options": node.options.iter().map(describe_option).collect::<Vec<_>>(),
    });
    let fields = leaf.as_object_mut().expect("an object");
    if let Some(asks) = node.asks {
        fields.insert("asks".into(), json!(asks));
    } else if node.options.iter().any(|spec| spec.name == "yes") {
        fields.insert("asks".into(), json!("--yes"));
    }
    if let Some(details) = node.details {
        fields.insert("details".into(), json!(details));
    }
    leaf
}

fn walk(node: &Node, path: &[String]) -> Vec<Value> {
    if node.commands.is_empty() {
        return vec![describe_leaf(node, path)];
    }
    let mut out = Vec::new();
    if node.run.is_some() {
        out.push(describe_leaf(node, path));
    }
    for (name, sub) in node.commands.iter().filter(|(_, sub)| !sub.hidden) {
        let mut inner = path.to_vec();
        inner.push((*name).to_owned());
        out.extend(walk(sub, &inner));
    }
    out
}

/// Every command as data, for a program that has to find one without reading the source (`botkins help --json`). The
/// shape is kept: fields are added, never renamed or removed.
pub fn describe(root: &[(&'static str, Node)], version: &str) -> Value {
    json!({
        "botkins": version,
        "usage": "botkins <command> [options]",
        "everyCommand": GLOBAL.iter().filter(|spec| spec.name != "help" && spec.name != "version").map(describe_option).collect::<Vec<_>>(),
        "exit": EXITS.iter().map(|(code, means)| json!({"code": code, "means": means})).collect::<Vec<_>>(),
        "areas": root.iter().filter(|(_, node)| !node.hidden).map(|(name, node)| json!({
            "name": name,
            "summary": node.summary,
            "commands": walk(node, &[(*name).to_owned()]),
        })).collect::<Vec<_>>(),
    })
}
