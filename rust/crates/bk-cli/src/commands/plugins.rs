//! The commands of `desktop/cli/commands/plugins.mjs`.

use crate::args::Opt;
use crate::tree::Node;
use crate::{
    commands::tools::{install_targets, sign_in_command},
    context::Context,
    input::{ask, confirm, read_all},
    jsv::{self, field, get, items, length, show, yes},
    output::{CliError, Exit, Result, usage},
    shared::{read_text, safe, shell_word, shown},
    text::has_unshown,
};
use bk_base::{Map, Value, js, json};
use regex::Regex;

/// The commands of `cli/commands/plugins.mjs` (plugin_commands).
pub fn plugin_commands() -> Vec<(&'static str, Node)> {
    vec![
        ("show", Node::leaf("Show a plugin: what it holds, what it runs on this computer, where its settings go, and its revision", "botkins plugins show <id>", plugins_show)
                .details("For a plugin that is not installed, give its id from `botkins plugins browse` (name@marketplace). What is shown is its source as it is now, with its revision. An installed plugin shows two revisions: the one of its installed copy, and the one of its source now. `install --revision` and `update --revision` take the revision of the source, and are refused when the source is another one by then.")),
        ("install", Node::leaf("Install a plugin for the caller or the bots you choose", "botkins plugins install <id> [--bot <name|id>]… [--all-bots] [--settings <path>] [--revision <revision>] [--yes]", plugins_install)
                .options(vec![Opt::many("bot", "name|id", "Repeat for exactly these bots, including the caller only if named. Without flags, only the calling bot. From your terminal, choose bots or use --all-bots."), Opt::flag("all-bots", "Give new items to every bot, including future bots. Cannot be combined with --bot."), Opt::text("settings", "path", "A JSON file with the plugin's settings: { \"KEY\": \"value\" }. \"-\" reads standard input. A value is never a word on the command line"), Opt::text("revision", "revision", "The revision that you looked at (`botkins plugins show` prints it). The plugin is refused when it is another one now"), Opt::flag("yes", "Don't ask first. For a plugin that runs commands on this computer it needs --revision too")])
                .details("A plugin that runs commands on this computer is shown first and needs your yes, with the bots that get it. So does a plugin that gets a secret setting from --settings that goes to an address on the web. A caller that cannot be asked looks at it with `botkins plugins show -- <id>` and gives `--yes --revision=<its revision> -- <id>`. `--yes` with no `--revision` is refused for such a plugin, also at a terminal. A saved credential is chosen in the app's window or on a paired phone: from the command line, give the value itself.")
                .asks("--yes --revision")),
        ("update", Node::leaf("Update an installed plugin to its source as it is now", "botkins plugins update <id> [--revision <revision>] [--yes]", plugins_update)
                .options(vec![Opt::text("revision", "revision", "The revision that you looked at (`botkins plugins show` prints it). The plugin is refused when it is another one now"), Opt::flag("yes", "Don't ask first. For a plugin that runs commands on this computer it needs --revision too")])
                .details("What the update changes is shown first: the commands, the places on the web, the hooks, what is not run and the settings that are new, changed or gone. It needs your yes when the plugin runs commands on this computer, when a tool on the web is new or has another type, header or sign-in, or when a setting that you gave goes to another place or has another default. `--revision` is the revision of the source (`botkins plugins show` prints it), not the installed one.")
                .asks("--yes --revision")),
        ("enable", Node::leaf("Switch an installed plugin on", "botkins plugins enable <id> [--revision <revision>] [--yes]", plugins_enable)
                .options(vec![Opt::text("revision", "revision", "The revision that you looked at (`botkins plugins show` prints it). The plugin is refused when it is another one now"), Opt::flag("yes", "Don't ask first. For a plugin that runs commands on this computer it needs --revision too")])
                .details("A plugin that runs commands on this computer is shown before it is switched on, and needs your yes. A caller that cannot be asked gives `--yes --revision=<the installed revision> -- <id>`. The service checks the revision: a plugin that was updated after the look is not switched on.")
                .asks("--yes --revision")),
        ("configure", Node::leaf("Give a plugin its settings", "botkins plugins configure <id> [--settings <path>] [--unset <KEY>]… [--revision <revision>] [--yes]", plugins_configure)
                .options(vec![Opt::text("settings", "path", "A JSON file with the plugin's settings: { \"KEY\": \"value\" }. \"-\" reads standard input. A value is never a word on the command line"), Opt::many("unset", "KEY", "Take a setting's value away"), Opt::text("revision", "revision", "The revision that you looked at (`botkins plugins show` prints it). The plugin is refused when it is another one now"), Opt::flag("yes", "Don't ask first. For a plugin that runs commands on this computer it needs --revision too")])
                .details("At a terminal, with no option, each setting is asked for, with the place its value goes to. A secret one is not shown as you type, and an empty answer keeps what is stored. From a file (--settings), a value that goes into a header to an address on the web is shown first, with the place, and needs your yes, whatever the plugin calls the setting: a caller that cannot be asked gives `--yes --revision=<the installed revision>` (`botkins plugins show` prints it). A value for an environment value of the plugin's own hook or program, and --unset, need no yes. A saved credential is chosen in the app's window or on a paired phone: from the command line, give the value itself. No command prints a setting's value: `botkins plugins show` says which ones have one, and where each one goes.")
                .asks("--settings --yes --revision")),
        ("bots", Node::leaf("Say which bots have a plugin", "botkins plugins bots <id> (--all | --bot <bot>…) [--revision <revision>] [--yes]", plugins_bots)
                .options(vec![Opt::flag("all", "Every bot, and each new one"), Opt::many("bot", "bot", "A bot that has it, by name or id. Give it again for each one; these replace the list"), Opt::text("revision", "revision", "The revision that you looked at (`botkins plugins show` prints it). The plugin is refused when it is another one now"), Opt::flag("yes", "Don't ask first. For a plugin that runs commands on this computer it needs --revision too")])
                .details("A plugin that is on and runs commands on this computer is shown before more bots get it, and needs your yes, as `enable` does. Fewer bots need no yes. This command does not switch a plugin on.")
                .arguments(json!([{"name":"id","required":true}]))
                .asks("--yes --revision")),
        ("add-folder", Node::leaf("Add a plugin from a folder on this computer", "botkins plugins add-folder <path> [--bot <name|id>]… [--all-bots]", plugins_add_folder)
                .options(vec![Opt::many("bot", "name|id", "Repeat for exactly these bots, including the caller only if named. Without flags, only the calling bot. From your terminal, choose bots or use --all-bots."), Opt::flag("all-bots", "Give new items to every bot, including future bots. Cannot be combined with --bot.")])
                .details("Give the folder's full path. Botkins copies the folder and adds the plugin. A plugin that runs nothing on this computer is on at once. A plugin that runs commands here is shown first: at a terminal you are asked if it goes on, and with no terminal it is added switched off, and `botkins plugins enable` switches it on with the revision that is printed.")),
        ("sign-in", Node::leaf("Sign in a tool of a plugin that signs in, with a browser on any device", "botkins plugins sign-in <id> [--tool <name>] [--start | --finish | --cancel] [--no-input]", plugins_sign_in)
                .options(vec![Opt::text("tool", "name", "Which tool, when the plugin has more than one that signs in (the tool's name in `botkins plugins show`)"), Opt::flag("start", "With no terminal, step 1: print the page to open, and leave the sign-in open"), Opt::flag("finish", "With no terminal, step 2: read the address the browser was sent back to from standard input, and wait for the end"), Opt::flag("cancel", "End a sign-in that is open"), Opt::flag("no-input", "Never ask a question, even at a terminal. The plain form fails at once and names the two steps. --finish reads standard input only when it is not a terminal")])
                .details("A plugin with one tool that signs in needs no --tool. With several, the command refuses and lists their names.\n\nA tool on the web signs in through a browser, and this computer may have none. So the command prints a page. Open it on any device and sign in there.\nThe browser then goes to an address on this computer (it starts with http://127.0.0.1). On another device that page does not load, which is expected. Copy the whole address from the browser's address bar and paste it here. It is not shown when you paste it: it holds a code.\n\nWith no terminal (an agent, a script) the same has two steps:\n  --start     prints the page, and the start of the address to look for, and leaves the sign-in open (a second --start gives the same page again)\n  --finish    reads the pasted address from standard input, and waits for the end\nThe pasted address is never a word on the command line: it holds a code.\n--no-input is for an agent, or a script, that has a terminal it cannot type at: the command then never asks. The plain form fails at once and names the two steps. --finish reads the address from standard input when that is not a terminal, and fails at once when it is. A pipe that is never closed makes --finish wait.\n\nThe page that the command prints is the key to the sign-in: whoever opens it can sign in with their own account, and whoever gives the address that follows to --finish signs the tool in as that account. So open only a page from your own command's output. Paste only the address that your own browser was sent to. The host that the command names is the host of the first page only. Many sign-in pages send the browser on to another host, so the host is something to check, not a promise. Read which account the last lines name.\n\nWhat is accepted: only the address this sign-in named, with the mark (`state`) of this sign-in. The tool's sign-in server is checked by its name in the address (`iss`) when it gives one. The code in the address works one time, and only with a secret this computer made for this sign-in. A wrong `state`, another address or no code is turned away, and the sign-in stays open for the right one. An answer in which the server names itself wrongly (`iss`) ends the sign-in: start it again. The address and the code are never in the log.")
                .arguments(json!([{"name":"id","required":true}]))),
        ("sign-out", Node::leaf("Forget the sign-ins of a plugin's tools", "botkins plugins sign-out <id> [--yes]", plugins_sign_out)
                .options(vec![Opt::flag("yes", "Don't ask first").short('y')])
                .details("A tool on the web signs in through a browser. Forget its sign-in here, and sign it in again with `botkins plugins sign-in`.\n\nA sign-in that is forgotten cannot be got back, so this asks first. With no terminal it needs --yes.")),
    ]
}

fn one(context: &Context, what: &str) -> Result<String> {
    if context.args.len() != 1 {
        return Err(usage(what));
    }
    Ok(context.args[0].clone())
}

/// What `??` keeps: a value that is there and is not `null`.
fn kept(value: Option<&Value>) -> Option<&Value> {
    value.filter(|value| !value.is_null())
}

/// `safe(value.key)`.
fn said(value: &Value, key: &str) -> String {
    jsv::safe(get(value, key))
}

/// Whether the value is the number one.
fn is_one(value: Option<&Value>) -> bool {
    matches!(value, Some(Value::Number(number)) if number.as_f64() == Some(1.0))
}

/// "2 skills", nothing when there is none.
fn count(list: Option<&Value>, word: &str) -> Option<String> {
    let n = length(list);
    (n > 0).then(|| format!("{n} {word}{}", if n == 1 { "" } else { "s" }))
}

fn called(plugin: &Value) -> String {
    jsv::safe(kept(get(plugin, "name")).or_else(|| get(plugin, "id")))
}

// Each word of a command that is printed for someone to run goes through `shell_word`: the id is `name@marketplace` and
// the name is the plugin's own text, so it can hold `;`, `$(` or a backtick. A word that cannot be written safely is a
// placeholder, and the sentence says where to take it from.
fn id_word(id: &str) -> String {
    shell_word(id, "<its id>")
}

fn id_note(id: &str) -> &'static str {
    if has_unshown(id) { " Take the id from `botkins plugins list --json`: it has a character that cannot be written in a command." } else { "" }
}

fn look_again(id: &str) -> String {
    format!("Look at it again: `botkins plugins show -- {}`.{}", id_word(id), id_note(id))
}

fn changed_since(id: &str) -> CliError {
    CliError::new(format!("This plugin is not the one that you looked at: its revision is another one now. {}", look_again(id)))
}

/// The rest of the command line that was given (--all, --bot, --settings, --unset), each word written for a shell, and a
/// sentence for each word that has no runnable form. Without it the printed command would do another thing.
#[derive(Default)]
struct Rest {
    text: String,
    notes: Vec<&'static str>,
}

fn rest_of(all: bool, all_bots: bool, bots: &[String], settings: Option<&str>, unset: &[String]) -> Rest {
    let mut words: Vec<String> = Vec::new();
    let mut notes: Vec<&'static str> = Vec::new();
    let mut note = |text: &'static str| {
        if !notes.contains(&text) {
            notes.push(text);
        }
    };
    if all {
        words.push("--all".to_owned());
    }
    if all_bots {
        words.push("--all-bots".to_owned());
    }
    for bot in bots {
        words.push(shell_word(&format!("--bot={bot}"), "--bot=<the bot>"));
        if has_unshown(bot) {
            note("Write the bot's id for --bot= (`botkins bots list --json` has it): its name has a character that cannot be written in a command.");
        }
    }
    if let Some(settings) = settings {
        words.push(format!("--settings {}", shell_word(settings, "<the path>")));
        if has_unshown(settings) {
            note("Write the path of the settings file yourself: it has a character that cannot be written in a command.");
        }
    }
    for key in unset {
        words.push(shell_word(&format!("--unset={key}"), "--unset=<the key>"));
        if has_unshown(key) {
            note("Write the setting's name for --unset= yourself: it has a character that cannot be written in a command.");
        }
    }
    Rest { text: words.join(" "), notes }
}

/// One word of a command line: `null` and a missing word join as nothing.
fn word(value: Option<&Value>) -> String {
    kept(value).map(|value| show(Some(value))).unwrap_or_default()
}

/// One thing that a plugin runs here, whole: a hook's command, or a tool's line with every word, then its folder, each
/// environment value as the plugin wrote it (a value can be a command), and the names that the plugin asked for and
/// Botkins does not set.
fn run_lines(run: &Value) -> Vec<String> {
    let hook = get(run, "what") == Some(&json!("hook"));
    let mut lines = Vec::new();
    if hook {
        lines.push(format!("  at {}: {}", said(run, "when"), said(run, "command")));
    } else {
        let mut line = vec![word(get(run, "command"))];
        line.extend(items(get(run, "args")).iter().map(|item| word(Some(item))));
        lines.push(format!("  the tool {}: {}", said(run, "name"), shown(&line)));
    }
    if hook && kept(get(run, "timeoutSec")).is_some() {
        let one = jsv::number(get(run, "timeoutSec")) == 1.0;
        lines.push(format!("      for at most {} second{}", said(run, "timeoutSec"), if one { "" } else { "s" }));
    }
    if yes(get(run, "cwd")) {
        static FULL: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
        let full = FULL.get_or_init(|| Regex::new(r"^(?:[/]|[A-Za-z]:)").expect("a fixed pattern"));
        let own = if full.is_match(&show(get(run, "cwd"))) { "" } else { " of the plugin's own copy" };
        lines.push(format!("      in the folder {}{own}", js::quoted(&said(run, "cwd"))));
    }
    for entry in items(get(run, "env")) {
        lines.push(format!("      with {}={}", said(entry, "name"), js::quoted(&said(entry, "value"))));
    }
    // Each name has the service's own sentence for why Botkins does not set it (an older answer has the name alone).
    if length(get(run, "envNotSet")) > 0 {
        lines.push("      not set by Botkins, though the plugin asks for them:".to_owned());
        for entry in items(get(run, "envNotSet")) {
            let why = if yes(get(entry, "why")) { format!(": {}", said(entry, "why")) } else { String::new() };
            lines.push(match entry {
                Value::String(name) => format!("        {}", safe(name)),
                _ => format!("        {}{why}", said(entry, "name")),
            });
        }
    }
    lines
}

/// A tool on the web, whole: its address and kind, each header as the plugin wrote it (a name alone when the description
/// gives no value), and its sign-in.
fn reach_lines(reach: &Value) -> Vec<String> {
    let stream = if get(reach, "type") == Some(&json!("sse")) { ", as a stream (sse)" } else { "" };
    let mut lines = vec![format!("  the tool {}: {}{stream}", said(reach, "name"), said(reach, "url"))];
    for entry in items(get(reach, "headers")) {
        let header = match entry {
            Value::String(name) => json!({ "name": name }),
            Value::Null => json!({}),
            other => other.clone(),
        };
        let value = kept(get(&header, "value")).map_or_else(String::new, |value| format!("={}", js::quoted(&jsv::safe(Some(value)))));
        lines.push(format!("      with the header {}{value}", said(&header, "name")));
    }
    if yes(get(reach, "signsIn")) || yes(get(reach, "oauthClientId")) {
        let client =
            if yes(get(reach, "oauthClientId")) { format!(", with the client id {}", js::quoted(&said(reach, "oauthClientId"))) } else { String::new() };
        lines.push(format!("      signs in{client}"));
    }
    lines
}

/// The same, made from one tool of a description (what the control wrapper makes of a remote tool).
fn reach_of(server: &Value) -> Value {
    let mut reach = Map::new();
    for key in ["name", "url", "type", "headers", "oauthClientId"] {
        if let Some(value) = get(server, key) {
            reach.insert(key.to_owned(), value.clone());
        }
    }
    if yes(get(server, "oauth")) {
        reach.insert("signsIn".to_owned(), json!(true));
    }
    Value::Object(reach)
}

/// Where a setting's value goes: the environment names and the headers that get it.
fn goes_to(setting: &Value) -> String {
    if length(get(setting, "sentTo")) == 0 {
        return "no tool and no hook of the plugin".to_owned();
    }
    items(get(setting, "sentTo"))
        .iter()
        .map(|place| {
            if yes(get(place, "header")) {
                format!("the header {} of the tool {} at {}", said(place, "header"), said(place, "tool"), said(place, "url"))
            } else {
                let of =
                    if yes(get(place, "hook")) { format!(" of the hook at {}", said(place, "hook")) } else { format!(" of the tool {}", said(place, "tool")) };
                format!("the environment value {}{of}", said(place, "env"))
            }
        })
        .collect::<Vec<_>>()
        .join("; ")
}

/// A default is put into environment values and headers: what the block shows as ${API_URL} becomes this. A secret's
/// default is not shown.
fn setting_line(setting: &Value) -> String {
    let mut words = Vec::new();
    if yes(get(setting, "required")) {
        words.push("needed".to_owned());
    }
    if yes(get(setting, "secret")) {
        words.push("secret".to_owned());
    }
    if get(setting, "set") == Some(&Value::Bool(true)) {
        words.push("has a value".to_owned());
    }
    if !yes(get(setting, "secret")) && kept(get(setting, "default")).is_some() {
        words.push(format!("default {}", js::quoted(&said(setting, "default"))));
    }
    let marks: String = words.iter().map(|word| format!(" ({word})")).collect();
    format!("  {}{marks}: goes to {}", said(setting, "key"), goes_to(setting))
}

/// Who has an installed plugin, as a person reads it: by name, and only the count when the service gave no names.
fn bots_text(plugin: &Value) -> String {
    let all = json!("all");
    if get(plugin, "bots") == Some(&all) || get(plugin, "botNames") == Some(&all) {
        return "every bot".to_owned();
    }
    if let Some(Value::Array(names)) = get(plugin, "botNames") {
        if names.is_empty() {
            return "no bot".to_owned();
        }
        return names.iter().map(|name| jsv::safe(Some(name))).collect::<Vec<_>>().join(", ");
    }
    count(get(plugin, "bots"), "bot").unwrap_or_else(|| "no bot".to_owned())
}

/// What the plugin has and Botkins does not run: the first rows and how many there are (an older answer is the plain list).
fn not_run_of(contents: Option<&Value>) -> (Vec<Value>, f64) {
    let not_run = field(contents, "notRun");
    let rows = match not_run {
        Some(Value::Array(rows)) => rows.clone(),
        _ => items(field(not_run, "items")).to_vec(),
    };
    let named = jsv::number(field(not_run, "count"));
    let count = (rows.len() as f64).max(if named.is_nan() { 0.0 } else { named });
    (rows, count)
}

fn not_run_line(item: &Value) -> String {
    format!("  the {} {}: {}", said(item, "what"), said(item, "name"), said(item, "why"))
}

/// "1 file", "3 bytes".
fn some(n: Option<&Value>, word: &str) -> String {
    let zero = json!(0);
    let n = jsv::or(n, &zero);
    format!("{} {word}{}", js::string(n), if is_one(Some(n)) { "" } else { "s" })
}

/// A row of the other files: a whole folder is one row, with how many files it holds.
fn file_name(file: &Value) -> String {
    let holds = if matches!(get(file, "files"), Some(Value::Number(_))) { format!(" ({})", some(get(file, "files"), "file")) } else { String::new() };
    format!("{}{holds}", said(file, "path"))
}

const LIMIT: &str = "A command runs with these files, and Botkins cannot show all that they make it do.";

fn files_text(files: Option<&Value>) -> String {
    format!("{}, {}", some(field(files, "count"), "file"), some(field(files, "bytes"), "byte"))
}

fn config_files(files: Option<&Value>) -> Vec<String> {
    items(field(files, "files")).iter().filter(|file| yes(get(file, "config"))).map(file_name).collect()
}

/// The files of a plugin that are not skills, tools or hooks, and the limit of this look: a command runs with them.
fn other_files_lines(plugin: &Value) -> Vec<String> {
    let files = field(get(plugin, "contents"), "otherFiles");
    let named = config_files(files);
    let mut lines = Vec::new();
    if jsv::number(field(files, "count")) > 0.0 {
        lines.push(format!("Other files of the plugin: {}", files_text(files)));
    }
    if !named.is_empty() {
        let more = if named.len() > 12 { format!(" and {} more", named.len() - 12) } else { String::new() };
        lines.push(format!("  configuration files: {}{more}", named[..named.len().min(12)].join(", ")));
    }
    if length(get(plugin, "runs")) > 0 {
        lines.push(LIMIT.to_owned());
    }
    lines
}

/// A plugin as a person reads it before a decision: what it holds, what it runs here, where it reaches, what it needs,
/// and its revision.
fn described(plugin: &Value) -> String {
    let contents = get(plugin, "contents");
    let holds: Vec<String> = [("skills", "skill"), ("agents", "agent"), ("commands", "command"), ("mcpServers", "tool"), ("hooks", "hook")]
        .iter()
        .filter_map(|(key, word)| count(field(contents, key), word))
        .collect();
    let source = get(plugin, "source");
    let installed = yes(get(plugin, "installed"));
    let mut lines = Vec::new();
    let version = if yes(get(plugin, "version")) { format!(" {}", said(plugin, "version")) } else { String::new() };
    let state =
        if installed { format!("   (installed{})", if get(plugin, "enabled") == Some(&Value::Bool(false)) { ", off" } else { "" }) } else { String::new() };
    lines.push(format!("{}{version}   {}{state}", called(plugin), said(plugin, "id")));
    if yes(get(plugin, "description")) {
        lines.push(said(plugin, "description"));
    }
    lines.push(format!("Holds: {}.", if holds.is_empty() { "nothing that Botkins uses".to_owned() } else { holds.join(", ") }));
    if installed {
        lines.push(format!("Bots: {}", bots_text(plugin)));
    }
    if let Some(after) = get(plugin, "afterUpdate").filter(|after| yes(Some(after))) {
        let off = if get(after, "enabled") == Some(&Value::Bool(false)) { ". It stays off." } else { "" };
        lines.push(format!("Bots: {} (as now){off}", bots_text(after)));
    }
    if length(get(plugin, "runs")) > 0 {
        lines.push("Runs on this computer, as the user that runs Botkins:".to_owned());
        lines.extend(items(get(plugin, "runs")).iter().flat_map(run_lines));
    } else {
        lines.push("Runs nothing on this computer.".to_owned());
    }
    if length(get(plugin, "reaches")) > 0 {
        lines.push("Reaches on the web:".to_owned());
        lines.extend(items(get(plugin, "reaches")).iter().flat_map(reach_lines));
    }
    if length(get(plugin, "config")) > 0 {
        lines.push("Settings:".to_owned());
        lines.extend(items(get(plugin, "config")).iter().map(setting_line));
    }
    let (rows, not_run) = not_run_of(contents);
    if not_run > 0.0 {
        lines.push("Not run by Botkins:".to_owned());
        lines.extend(rows.iter().map(not_run_line));
        if not_run > rows.len() as f64 {
            lines.push(format!("  and {} more", js::number(not_run - rows.len() as f64)));
        }
    }
    lines.extend(other_files_lines(plugin));
    if yes(get(plugin, "status")) && get(plugin, "status") != Some(&json!("ready")) {
        lines.push(format!("State: {}", said(plugin, "status")));
    }
    if yes(get(plugin, "detail")) {
        lines.push(format!("Note: {}", said(plugin, "detail")));
    }
    lines.extend(items(get(plugin, "warnings")).iter().map(|warning| format!("Note: {}", jsv::safe(Some(warning)))));
    // An installed plugin has two revisions: the one of its installed copy, and the one of its source as it is now. An
    // update takes the second.
    if installed {
        lines.push(format!("Installed revision: {}", said(plugin, "revision")));
        if yes(field(source, "error")) {
            lines.push(format!("Its source cannot be read now: {}", jsv::safe(field(source, "error"))));
        } else if let Some(source) = source.filter(|source| yes(Some(source))) {
            lines.push(if yes(get(source, "changed")) {
                format!("Revision of its source now: {}   (an update takes this one)", said(source, "revision"))
            } else {
                "Its source is the same as the installed copy.".to_owned()
            });
        }
    } else if yes(get(plugin, "revision")) {
        lines.push(format!("Revision: {}", said(plugin, "revision")));
    }
    lines.retain(|line| !line.is_empty());
    lines.join("\n")
}

/// The sentence for a caller that cannot be asked, in the form that works for every id (an id can start with a dash).
/// `rest` is the rest of the command line that was given: without it the printed command would do another thing.
fn look(plugin: &Value, command: &str, rest: &Rest) -> String {
    let id = show(get(plugin, "id"));
    let more = if rest.text.is_empty() { String::new() } else { format!(" {}", rest.text) };
    let notes: String = rest.notes.iter().map(|note| format!(" {note}")).collect();
    format!(
        "This plugin runs commands on this computer or reaches a new place. Look at it first: `botkins plugins show -- {word}`. Then give the revision that you looked at: `botkins plugins {command}{more} --yes --revision=<revision> -- {word}`.{}{notes}",
        id_note(&id),
        word = id_word(&id)
    )
}

/// What the yes of one command is about.
struct Yes<'a> {
    /// What the person is shown.
    text: String,
    question: &'a str,
    command: &'a str,
    /// The revision that the yes is for.
    revision: Option<&'a Value>,
    rest: Rest,
    /// The sentence for a caller that cannot be asked, when it is not the one for a plugin that runs commands.
    refusal: Option<String>,
}

/// The yes for a plugin that runs commands here (or, for an update, reaches a new place). A person with no --yes is
/// asked. --yes needs --revision, and it must be that revision.
fn agreed(context: &mut Context, plugin: &Value, ask: Yes) -> Result<bool> {
    context.err(&ask.text);
    let sentence = || ask.refusal.clone().unwrap_or_else(|| look(plugin, ask.command, &ask.rest));
    if context.flag("yes") {
        let Some(given) = context.opt("revision") else {
            return Err(usage(format!("--yes needs --revision for this plugin. {}", sentence())));
        };
        if ask.revision.and_then(Value::as_str) != Some(given) {
            return Err(changed_since(&show(get(plugin, "id"))));
        }
        return Ok(true);
    }
    if !context.stdin.is_tty() || context.json {
        return Err(usage(sentence()));
    }
    confirm(context, ask.question)
}

/// A plugin's settings from --settings (a JSON file of { KEY: value }, or "-" for standard input). A value is never a
/// word on the command line.
fn settings_file(context: &mut Context) -> Result<Option<Map>> {
    let Some(path) = context.opt("settings").map(str::to_owned) else { return Ok(None) };
    let text = if path == "-" { read_all(context).map_err(|error| error.message) } else { read_text(&path) };
    let text = text.map_err(|why| CliError::new(format!("The settings file {path} can't be read: {why}")))?;
    match js::parse(&text) {
        Ok(Value::Object(values)) => Ok(Some(values)),
        _ => Err(CliError::new("The settings are not JSON. Give { \"KEY\": \"value\" }.")),
    }
}

/// A setting whose value goes into a header to an address on the web, whatever the plugin calls it.
fn to_header(setting: &Value) -> bool {
    items(get(setting, "sentTo")).iter().any(|place| yes(get(place, "header")))
}

/// `--settings -` reads standard input to its end, so it cannot also answer a question: that is said before anything is
/// read.
const STDIN_ASKS: &str = "--settings - reads standard input, which cannot also answer the question that this plugin needs. Give --yes with --revision after you looked at it, or give --settings a file path instead of -. ";

/// The keys of the settings a plugin still needs.
fn needs(plugin: &Value) -> Vec<String> {
    items(get(plugin, "config"))
        .iter()
        .filter(|setting| yes(get(setting, "required")) && get(setting, "set") != Some(&Value::Bool(true)))
        .map(|setting| said(setting, "key"))
        .collect()
}

/// The value with its keys in order, so that two descriptions are compared by what they say.
fn sorted(value: &Value) -> Value {
    match value {
        Value::Object(fields) => {
            let mut names: Vec<&String> = fields.keys().collect();
            names.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            Value::Object(names.into_iter().map(|name| (name.clone(), sorted(&fields[name]))).collect())
        }
        Value::Array(list) => Value::Array(list.iter().map(sorted).collect()),
        other => other.clone(),
    }
}

/// One value as text that does not depend on the order of its keys.
fn whole(value: &Value) -> String {
    js::stringify(&sorted(value))
}

fn whole_of(value: Option<&Value>) -> Option<String> {
    value.map(whole)
}

/// The items of `now` that are not among the items of `then`.
fn fresh(now: Option<&Value>, then: Option<&Value>) -> Vec<Value> {
    let then: Vec<String> = items(then).iter().map(whole).collect();
    items(now).iter().filter(|item| !then.contains(&whole(item))).cloned().collect()
}

/// A hook and how many times the plugin lists it.
struct Row {
    key: String,
    hook: Value,
    times: usize,
}

fn tally(hooks: &[Value]) -> Vec<Row> {
    let mut rows: Vec<Row> = Vec::new();
    for hook in hooks {
        let key = whole(hook);
        match rows.iter_mut().find(|row| row.key == key) {
            Some(row) => row.times += 1,
            None => rows.push(Row { key, hook: hook.clone(), times: 1 }),
        }
    }
    rows
}

fn times_of(rows: &[Row], key: &str) -> usize {
    rows.iter().find(|row| row.key == key).map_or(0, |row| row.times)
}

/// A hook with how often it is there now and was there before.
fn counted(hook: &Value, now: usize, before: usize) -> Value {
    let mut all = hook.as_object().cloned().unwrap_or_default();
    all.insert("times".to_owned(), json!(now));
    all.insert("before".to_owned(), json!(before));
    Value::Object(all)
}

/// Whether the run is this hook's command at this hook's event.
fn runs_hook(run: &Value, hook: &Value) -> bool {
    get(run, "what") == Some(&json!("hook")) && get(run, "when") == get(hook, "event") && get(run, "command") == get(hook, "command")
}

/// The settings of a description by their names, without whether they have a value.
fn settings_of(plugin: &Value) -> Map {
    let mut all = Map::new();
    for setting in items(get(plugin, "config")) {
        let mut rest = setting.as_object().cloned().unwrap_or_default();
        rest.shift_remove("set");
        all.insert(show(get(setting, "key")), Value::Object(rest));
    }
    all
}

/// What an update changes: the two WHOLE descriptions are compared, not chosen fields. The runs and the reaches say it
/// in the words of what happens; the rest (a hook's time limit and order, a tool's type, a header as written, a
/// setting's default, what is not run, the other files) is listed by its kind, so that nothing that differs is left out.
fn changes(before: &Value, next: &Value) -> Value {
    let runs = fresh(get(next, "runs"), get(before, "runs"));
    let runs_gone = fresh(get(before, "runs"), get(next, "runs"));
    let reaches = fresh(get(next, "reaches"), get(before, "reaches"));
    // A hook that is new or changed and that the runs do not say (its time limit, when the runs have none).
    let hooks_now = items(field(get(next, "contents"), "hooks"));
    let hooks_then = items(field(get(before, "contents"), "hooks"));
    let empty = json!([]);
    let said_by_runs =
        |hook: &Value| runs.iter().any(|run| runs_hook(run, hook) && whole(jsv::or(get(run, "env"), &empty)) == whole(jsv::or(get(hook, "env"), &empty)));
    // A hook is there as many times as it is listed: a hook that is added, taken away, or there more or fewer times is a
    // change, and the order changed only when the same hooks are there in another order.
    let (rows_now, rows_then) = (tally(hooks_now), tally(hooks_then));
    let hooks_more: Vec<Value> = rows_now
        .iter()
        .filter(|row| row.times > times_of(&rows_then, &row.key))
        .filter(|row| !(times_of(&rows_then, &row.key) == 0 && said_by_runs(&counted(&row.hook, row.times, 0))))
        .map(|row| counted(&row.hook, row.times, times_of(&rows_then, &row.key)))
        .collect();
    let same_hook = |hook: &Value, other: &Value| get(hook, "event") == get(other, "event") && get(hook, "command") == get(other, "command");
    let hooks_fewer: Vec<Value> = rows_then
        .iter()
        .filter(|row| row.times > times_of(&rows_now, &row.key))
        .map(|row| counted(&row.hook, times_of(&rows_now, &row.key), row.times))
        // A hook that has a changed twin above is said there. One that is gone whole and that "No longer runs" names is
        // said there.
        .filter(|hook| {
            !(hooks_more.iter().any(|other| same_hook(hook, other))
                || get(hook, "times") == Some(&json!(0)) && runs_gone.iter().any(|run| runs_hook(run, hook)))
        })
        .collect();
    let keys_now: Vec<String> = hooks_now.iter().map(whole).collect();
    let keys_then: Vec<String> = hooks_then.iter().map(whole).collect();
    let hooks_reordered = keys_now.len() == keys_then.len()
        && rows_now.iter().all(|row| times_of(&rows_then, &row.key) == row.times)
        && keys_now.iter().zip(&keys_then).any(|(now, then)| now != then);
    // A tool that is new or changed, and that neither the runs nor the reaches name.
    let tools_now = items(field(get(next, "contents"), "mcpServers"));
    let tools_then = items(field(get(before, "contents"), "mcpServers"));
    let remote = json!("remote");
    let named = |tool: &Value| {
        if get(tool, "kind") == Some(&remote) {
            reaches.iter().any(|reach| get(reach, "name") == get(tool, "name"))
        } else {
            runs.iter().any(|run| get(run, "what") == Some(&json!("tool")) && get(run, "name") == get(tool, "name"))
        }
    };
    // What decides whether a tool on the web is the same: where it is, how it speaks, the headers as written, and how it
    // signs in.
    let web = |tool: &Value| {
        let parts: Vec<Value> =
            ["name", "type", "url", "headers", "oauth", "oauthClientId"].iter().map(|key| get(tool, key).cloned().unwrap_or(Value::Null)).collect();
        whole(&Value::Array(parts))
    };
    let web_then: Vec<String> = tools_then.iter().filter(|tool| get(tool, "kind") == Some(&remote)).map(web).collect();
    let (was, is) = (settings_of(before), settings_of(next));
    let both: Vec<&String> = is.keys().filter(|key| was.contains_key(*key)).collect();
    let none = json!([]);
    let sent_to = |key: &str, settings: &Map| whole(jsv::or(settings.get(key).and_then(|setting| get(setting, "sentTo")), &none));
    let files_then = field(get(before, "contents"), "otherFiles");
    let files_now = field(get(next, "contents"), "otherFiles");
    let (names_then, names_now) = (config_files(files_then), config_files(files_now));
    let new_names: Vec<&String> = names_now.iter().filter(|name| !names_then.contains(name)).collect();
    let gone_names: Vec<&String> = names_then.iter().filter(|name| !names_now.contains(name)).collect();
    // (An installed copy that has no count of its own is not compared: it would differ at each update.)
    let compared = yes(files_then) && yes(files_now);
    let differs = compared
        && (field(files_then, "count") != field(files_now, "count")
            || field(files_then, "bytes") != field(files_now, "bytes")
            || !new_names.is_empty()
            || !gone_names.is_empty());
    let other_files = if differs {
        let size = |files: Option<&Value>| {
            let mut all = Map::new();
            for key in ["count", "bytes"] {
                if let Some(value) = field(files, key) {
                    all.insert(key.to_owned(), value.clone());
                }
            }
            Value::Object(all)
        };
        json!({"was": size(files_then), "now": size(files_now), "newConfigFiles": new_names, "goneConfigFiles": gone_names})
    } else {
        Value::Null
    };
    let (rows_next, count_next) = not_run_of(get(next, "contents"));
    let (rows_before, count_before) = not_run_of(get(before, "contents"));
    let (rows_next, rows_before) = (Value::Array(rows_next), Value::Array(rows_before));
    let not_run_count =
        if count_before == count_next { Value::Null } else { json!({"was": bk_base::json::number(count_before), "now": bk_base::json::number(count_next)}) };
    let web_tools: Vec<Value> = tools_now
        .iter()
        .filter(|tool| get(tool, "kind") == Some(&remote))
        .filter(|tool| !web_then.contains(&web(tool)))
        .map(|tool| get(tool, "name").cloned().unwrap_or(Value::Null))
        .collect();
    let tools: Vec<Value> =
        fresh(field(get(next, "contents"), "mcpServers"), field(get(before, "contents"), "mcpServers")).into_iter().filter(|tool| !named(tool)).collect();
    json!({
        "runs": runs,
        "noLongerRuns": runs_gone,
        "reaches": reaches,
        "noLongerReaches": fresh(get(before, "reaches"), get(next, "reaches")),
        "hooks": hooks_more,
        "hooksFewer": hooks_fewer,
        "hooksReordered": hooks_reordered,
        "tools": tools,
        // A tool on the web that is new, or whose type, address, headers or sign-in changed: an update takes it with the
        // saved settings.
        "webTools": web_tools,
        "notRun": fresh(Some(&rows_next), Some(&rows_before)),
        "noLongerNotRun": fresh(Some(&rows_before), Some(&rows_next)),
        // The rows are the first ones only: a change in how many there are is a change too.
        "notRunCount": not_run_count,
        "newSettings": is.keys().filter(|key| !was.contains_key(*key)).collect::<Vec<_>>(),
        "goneSettings": was.keys().filter(|key| !is.contains_key(*key)).collect::<Vec<_>>(),
        // A setting that the person gave a value for, and that goes to another place now: the kept value would go there
        // with nothing said.
        "movedSettings": both.iter().filter(|key| sent_to(key, &was) != sent_to(key, &is)).collect::<Vec<_>>(),
        "changedSettings": both.iter().filter(|key| sent_to(key, &was) == sent_to(key, &is) && whole(&was[**key]) != whole(&is[**key])).collect::<Vec<_>>(),
        // A default is put into the values that go to a place: a changed one changes what is sent there.
        "defaultsChanged": both
            .iter()
            .filter(|key| length(get(&is[**key], "sentTo")) > 0 && whole_of(get(&was[**key], "default")) != whole_of(get(&is[**key], "default")))
            .collect::<Vec<_>>(),
        "otherFiles": other_files,
        // An installed copy from before the files were counted has nothing to compare with: said, not left out.
        "otherFilesUnknown": !yes(files_then),
    })
}

/// A heading and its lines, nothing when there are none.
fn section(lines: &mut Vec<String>, heading: &str, rest: Vec<String>) {
    if !rest.is_empty() {
        lines.push(heading.to_owned());
        lines.extend(rest);
    }
}

fn change_lines(change: &Value, next: &Value) -> Vec<String> {
    let list = |key: &str| items(get(change, key));
    let settings = |key: &str| -> Vec<String> {
        let keys: Vec<&str> = list(key).iter().filter_map(Value::as_str).collect();
        items(get(next, "config")).iter().filter(|setting| keys.contains(&show(get(setting, "key")).as_str())).map(setting_line).collect()
    };
    let times = |hook: &Value| -> Option<String> {
        if jsv::number(get(hook, "times")) <= 1.0 && jsv::number(get(hook, "before")) <= 0.0 {
            return None;
        }
        let now = if is_one(get(hook, "times")) { "1 time".to_owned() } else { format!("{} times", show(get(hook, "times"))) };
        let before = match jsv::number(get(hook, "before")) {
            0.0 => "none".to_owned(),
            1.0 => "1 time".to_owned(),
            _ => format!("{} times", show(get(hook, "before"))),
        };
        Some(format!("      {now} now, {before} before"))
    };
    let hook_lines = |hook: &Value| -> Vec<String> {
        let mut lines = vec![format!("  at {}: {}", said(hook, "event"), said(hook, "command"))];
        if kept(get(hook, "timeoutSec")).is_some() {
            let one = jsv::number(get(hook, "timeoutSec")) == 1.0;
            lines.push(format!("      for at most {} second{}", said(hook, "timeoutSec"), if one { "" } else { "s" }));
        }
        lines.extend(times(hook));
        lines
    };
    let mut sections = Vec::new();
    section(&mut sections, "New or changed, runs on this computer:", list("runs").iter().flat_map(run_lines).collect());
    section(&mut sections, "No longer runs:", list("noLongerRuns").iter().flat_map(run_lines).collect());
    section(&mut sections, "New or changed, reaches on the web:", list("reaches").iter().flat_map(reach_lines).collect());
    section(&mut sections, "No longer reaches:", list("noLongerReaches").iter().flat_map(reach_lines).collect());
    section(&mut sections, "New or changed hooks:", list("hooks").iter().flat_map(&hook_lines).collect());
    section(&mut sections, "Hooks that are gone or are there fewer times:", list("hooksFewer").iter().flat_map(&hook_lines).collect());
    if yes(get(change, "hooksReordered")) {
        sections.push("The order of the hooks changed.".to_owned());
    }
    section(
        &mut sections,
        "New or changed tools:",
        list("tools")
            .iter()
            .flat_map(|tool| {
                if get(tool, "kind") == Some(&json!("remote")) { reach_lines(&reach_of(tool)) } else { vec![format!("  the tool {}", said(tool, "name"))] }
            })
            .collect(),
    );
    section(&mut sections, "New or changed, not run by Botkins:", list("notRun").iter().map(not_run_line).collect());
    if let Some(changed) = get(change, "notRunCount").filter(|changed| yes(Some(changed))) {
        sections.push(format!("The number of things that Botkins does not run changed: from {} to {}.", show(get(changed, "was")), show(get(changed, "now"))));
    }
    section(
        &mut sections,
        "No longer listed as not run by Botkins:",
        list("noLongerNotRun").iter().map(|item| format!("  the {} {}", said(item, "what"), said(item, "name"))).collect(),
    );
    for (key, heading) in [
        ("movedSettings", "A setting that you gave, which goes to another place now:"),
        ("changedSettings", "Settings that changed:"),
        ("newSettings", "New settings:"),
    ] {
        if !list(key).is_empty() {
            sections.push(heading.to_owned());
            sections.extend(settings(key));
        }
    }
    let joined = |values: &[Value]| values.iter().map(|value| jsv::safe(Some(value))).collect::<Vec<_>>().join(", ");
    if !list("goneSettings").is_empty() {
        sections.push(format!("Settings that are gone: {}", joined(list("goneSettings"))));
    }
    if let Some(files) = get(change, "otherFiles").filter(|files| yes(Some(files))) {
        sections.push(format!("The other files of the plugin changed: from {} to {}.", files_text(get(files, "was")), files_text(get(files, "now"))));
        if length(get(files, "newConfigFiles")) > 0 {
            sections.push(format!("  new configuration files: {}", joined(items(get(files, "newConfigFiles")))));
        }
        if length(get(files, "goneConfigFiles")) > 0 {
            sections.push(format!("  configuration files that are gone: {}", joined(items(get(files, "goneConfigFiles")))));
        }
    }
    // What runs and what is reached is the first thing said, also when it did not change.
    let unchanged = ["runs", "noLongerRuns", "reaches", "noLongerReaches"].iter().all(|key| list(key).is_empty());
    let nothing = length(get(next, "runs")) == 0 && length(get(next, "reaches")) == 0;
    let same = if nothing { "It runs and reaches the same as before: nothing." } else { "It runs the same and reaches the same addresses as before." };
    let unknown = yes(get(change, "otherFilesUnknown")).then(|| "The other files of the installed version are not known, so they are not compared.".to_owned());
    let mut lines = Vec::new();
    if sections.is_empty() {
        let files = if length(get(next, "runs")) > 0 { " Its files changed, and its commands run those files." } else { "" };
        lines.push(format!("{same}{files}"));
    } else {
        if unchanged {
            lines.push(same.to_owned());
        }
        lines.extend(sections);
    }
    lines.extend(unknown);
    lines
}

/// The plugin as it will be after an update: the new source's description, with what stays the installed plugin's own
/// (who has it, on or off). A look at the source alone says "installed" with no bots, which reads as false.
fn after_update(before: &Value, preview: &Value) -> Value {
    let mut after = preview.as_object().cloned().unwrap_or_default();
    after.insert("installed".to_owned(), json!(false));
    let mut own = Map::new();
    for key in ["bots", "botNames", "enabled"] {
        if let Some(value) = get(before, key) {
            own.insert(key.to_owned(), value.clone());
        }
    }
    after.insert("afterUpdate".to_owned(), Value::Object(own));
    Value::Object(after)
}

fn plugins_show(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the plugin by its id (see `botkins plugins browse` and `botkins plugins list`).")?;
    let installed = match context.call("plugins.get", [json!(reference)]) {
        Ok(installed) => installed,
        Err(error) if error.is("NOT_FOUND") => Value::Null,
        Err(error) => return Err(error),
    };
    if !yes(Some(&installed)) {
        // Not installed: the word is an id in a marketplace, or it is nothing. The refusal says which.
        let preview = context.call("plugins.preview", [json!(reference)]).map_err(|error| {
            if reference.contains('@') {
                error
            } else {
                CliError::exit(
                    format!("No installed plugin is called {}, and it is not the id of a plugin in a marketplace (name@marketplace). See `botkins plugins list` and `botkins plugins browse`.", safe(&reference)),
                    Exit::FAILED,
                    Some("NOT_FOUND"),
                )
            }
        })?;
        context.print_with(&preview, described);
        return Ok(Exit::OK);
    }
    // The installed copy, and beside it the source as it is now. A source that cannot be read is said, not hidden.
    let source = match context.call("plugins.preview", [get(&installed, "id").cloned().unwrap_or(Value::Null)]) {
        Ok(preview) => {
            let mut source = Map::new();
            if let Some(revision) = get(&preview, "revision") {
                source.insert("revision".to_owned(), revision.clone());
            }
            source.insert("changed".to_owned(), json!(get(&preview, "revision") != get(&installed, "revision")));
            for key in ["runs", "reaches"] {
                if let Some(value) = get(&preview, key) {
                    source.insert(key.to_owned(), value.clone());
                }
            }
            Value::Object(source)
        }
        Err(error) => json!({"error": error.message}),
    };
    let mut plugin = installed.as_object().cloned().unwrap_or_default();
    plugin.insert("source".to_owned(), source.clone());
    let changed = yes(get(&source, "changed"));
    context.print_with(&Value::Object(plugin), |plugin| {
        let id = show(get(plugin, "id"));
        let new = if changed { format!("\n`botkins plugins update -- {}` shows what is new.{}", id_word(&id), id_note(&id)) } else { String::new() };
        format!("{}{new}", described(plugin))
    });
    Ok(Exit::OK)
}

fn plugins_install(context: &mut Context) -> Result<i32> {
    let id = one(context, "Name the plugin by its id (see `botkins plugins browse`).")?;
    // Before anything is asked: a plugin that is installed is not installed again.
    if let Ok(have) = context.call("plugins.get", [json!(id)])
        && get(&have, "id") == Some(&json!(id))
    {
        return Err(CliError::new(format!(
            "{} is installed. `botkins plugins update -- {}` brings its source as it is now.{}",
            called(&have),
            id_word(&id),
            id_note(&id)
        )));
    }
    let preview = context.call("plugins.preview", [json!(id)])?;
    let revision = get(&preview, "revision");
    if context.opt("revision").is_some_and(|given| revision.and_then(Value::as_str) != Some(given)) {
        return Err(changed_since(&id));
    }
    let bots = install_targets(context)?;
    let all = bots == json!("all");
    let targets: Vec<String> = if all {
        Vec::new()
    } else if context.options.has("bot") {
        context.options.many("bot").iter().map(|bot| (*bot).to_owned()).collect()
    } else {
        items(Some(&bots)).iter().map(|bot| show(Some(bot))).collect()
    };
    let settings = context.opt("settings").map(str::to_owned);
    let rest = rest_of(false, all, &targets, settings.as_deref(), &[]);
    let for_line = format!("For: {}", if all { "every bot".to_owned() } else { targets.iter().map(|bot| safe(bot)).collect::<Vec<_>>().join(", ") });
    // Standard input cannot be both the settings and the answer. Whether a value goes to an address is known only after
    // it is read, so a plugin that could ask is refused first.
    let runs = length(get(&preview, "runs")) > 0;
    let may_ask = runs || items(get(&preview, "config")).iter().any(to_header);
    if settings.as_deref() == Some("-") && may_ask && !(context.flag("yes") && context.opt("revision").is_some()) {
        context.err(&format!("{}\n{for_line}", described(&preview)));
        return Err(usage(format!("{STDIN_ASKS}{}", look(&preview, "install", &rest))));
    }
    let config = settings_file(context)?;
    // A value that goes into a header goes to an address on the web, whatever the plugin calls the setting: a plugin that
    // runs nothing needs the yes for it too.
    let given: Vec<&Value> = items(get(&preview, "config"))
        .iter()
        .filter(|setting| config.as_ref().and_then(|values| values.get(&show(get(setting, "key")))).is_some_and(|value| !value.is_null()))
        .collect();
    let mut values = Vec::new();
    if !given.is_empty() {
        values.push("These values go to:".to_owned());
        values.extend(given.iter().map(|setting| setting_line(setting)));
    }
    let to_address = given.iter().any(|setting| to_header(setting));
    if runs || to_address {
        let mut text = vec![described(&preview), for_line];
        text.extend(values);
        let question = if runs {
            format!("Install it and let it run these on this computer{}", if to_address { " and send the values to the addresses above?" } else { "?" })
        } else {
            "Install it and send these values to the addresses above?".to_owned()
        };
        let ask = Yes { text: text.join("\n"), question: &question, command: "install", revision, rest, refusal: None };
        if !agreed(context, &preview, ask)? {
            return Ok(Exit::FAILED);
        }
    } else if !values.is_empty() {
        context.err(&values.join("\n"));
    }
    let mut payload = Map::new();
    if let Some(revision) = revision {
        payload.insert("revision".to_owned(), revision.clone());
    }
    payload.insert("bots".to_owned(), bots);
    if let Some(config) = config {
        payload.insert("config".to_owned(), Value::Object(config));
    }
    let plugin = context.call("plugins.install", [json!(id), Value::Object(payload)])?;
    context.print_with(&plugin, |now| {
        let needed = needs(now);
        let id = show(get(now, "id"));
        let more = if needed.is_empty() {
            String::new()
        } else {
            format!(
                " It needs settings before it works: {}. Give them with `botkins plugins configure -- {}`.{}",
                needed.join(", "),
                id_word(&id),
                id_note(&id)
            )
        };
        format!("Installed {}.{more}", called(now))
    });
    Ok(Exit::OK)
}

fn plugins_update(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the plugin (its id or name, see `botkins plugins list`).")?;
    let before = context.call("plugins.get", [json!(reference)])?;
    let before_id = get(&before, "id").cloned().unwrap_or(Value::Null);
    let preview = context.call("plugins.preview", [before_id.clone()])?;
    let id = show(get(&before, "id"));
    let revision = get(&preview, "revision");
    if let Some(given) = context.opt("revision")
        && revision.and_then(Value::as_str) != Some(given)
    {
        if get(&before, "revision").and_then(Value::as_str) == Some(given) {
            return Err(CliError::new(format!(
                "That is the revision of the installed copy. An update takes the revision of the source as it is now: `botkins plugins show -- {}` prints both.{}",
                id_word(&id),
                id_note(&id)
            )));
        }
        return Err(changed_since(&id));
    }
    // A copy that is not the reviewed files is written again by an update, to the same revision too, and the settings stay.
    let same = revision == get(&before, "revision");
    let repair = same && get(&before, "repair") == Some(&json!("update"));
    if same && !repair {
        context.print_with(&before, |before| format!("{} is up to date.", called(before)));
        return Ok(Exit::OK);
    }
    let mut payload = Map::new();
    if let Some(revision) = revision {
        payload.insert("revision".to_owned(), revision.clone());
    }
    let payload = Value::Object(payload);
    if repair {
        let detail = json!("its installed files are written again.");
        context.err(&format!("{}: {}", called(&before), jsv::safe(Some(jsv::or(get(&before, "detail"), &detail)))));
        if length(get(&before, "runs")) > 0 {
            let ask = Yes { text: described(&before), question: "Write its files again?", command: "update", revision, rest: Rest::default(), refusal: None };
            if !agreed(context, &before, ask)? {
                return Ok(Exit::FAILED);
            }
        }
        let done = context.call("plugins.update", [before_id, payload])?;
        context.print_with(&done, |now| format!("The files of {} are written again. Your settings stay.", called(now)));
        return Ok(Exit::OK);
    }
    let change = changes(&before, &preview);
    let mut text = vec![format!("{}: what this update changes", called(&before))];
    text.extend(change_lines(&change, &preview));
    text.push(String::new());
    text.push("After the update:".to_owned());
    text.push(described(&after_update(&before, &preview)));
    let text = text.join("\n");
    // Saved settings are carried over. So a new place on the web, a tool that speaks or signs in another way, or a
    // setting that goes to another place or has another default, asks too, also when nothing runs here.
    let asks = length(get(&preview, "runs")) > 0 || ["reaches", "webTools", "movedSettings", "defaultsChanged"].iter().any(|key| length(get(&change, key)) > 0);
    if asks {
        let ask = Yes { text, question: "Update it?", command: "update", revision, rest: Rest::default(), refusal: None };
        if !agreed(context, &preview, ask)? {
            return Ok(Exit::FAILED);
        }
    } else {
        context.err(&text);
    }
    let done = context.call("plugins.update", [before_id, payload])?;
    let mut done = done.as_object().cloned().unwrap_or_default();
    done.insert("changed".to_owned(), change);
    context.print_with(&Value::Object(done), |now| {
        let needed = needs(now);
        let more = if needed.is_empty() { String::new() } else { format!(" It needs settings: {}.", needed.join(", ")) };
        format!("Updated {}.{more}", called(now))
    });
    Ok(Exit::OK)
}

fn plugins_enable(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the plugin (its id or name).")?;
    let plugin = context.call("plugins.get", [json!(reference)])?;
    let revision = get(&plugin, "revision");
    if get(&plugin, "enabled") == Some(&Value::Bool(false)) && length(get(&plugin, "runs")) > 0 {
        let ask = Yes {
            text: described(&plugin),
            question: "Switch it on and let it run these on this computer?",
            command: "enable",
            revision,
            rest: Rest::default(),
            refusal: None,
        };
        if !agreed(context, &plugin, ask)? {
            return Ok(Exit::FAILED);
        }
    }
    let done =
        context.call("plugins.setEnabled", [get(&plugin, "id").cloned().unwrap_or(Value::Null), json!(true), revision.cloned().unwrap_or(Value::Null)])?;
    context.print_with(&done, |now| format!("{} is on.", called(now)));
    Ok(Exit::OK)
}

fn plugins_configure(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the plugin (its id or name).")?;
    let plugin = context.call("plugins.get", [json!(reference)])?;
    let plugin_id = get(&plugin, "id").cloned().unwrap_or(Value::Null);
    let id = show(get(&plugin, "id"));
    let settings = context.opt("settings").map(str::to_owned);
    let unset: Vec<String> = context.options.many("unset").iter().map(|key| (*key).to_owned()).collect();
    let rest = rest_of(false, false, &[], settings.as_deref(), &unset);
    let more = if rest.text.is_empty() { String::new() } else { format!("{} ", rest.text) };
    let notes: String = rest.notes.iter().map(|note| format!(" {note}")).collect();
    let refusal = format!(
        "These values go to an address on the web, as shown above. Look at where they go, then give the installed revision of the plugin (`botkins plugins show -- {word}` prints it): `botkins plugins configure {more}--yes --revision=<revision> -- {word}`.{}{notes}",
        id_note(&id),
        word = id_word(&id)
    );
    // Standard input cannot be both the settings and the answer: a plugin with a setting that goes to a header could ask,
    // so that is said before anything is read.
    if settings.as_deref() == Some("-") && items(get(&plugin, "config")).iter().any(to_header) && !(context.flag("yes") && context.opt("revision").is_some()) {
        context.err(&described(&plugin));
        return Err(usage(format!("{STDIN_ASKS}{refusal}")));
    }
    let mut values = settings_file(context)?.unwrap_or_default();
    // What is typed at a terminal is the person in the conversation: where each value goes is said before it is asked, and
    // no more yes is needed.
    let mut typed = false;
    if settings.is_none() && unset.is_empty() {
        if length(get(&plugin, "config")) == 0 {
            context.print_with(&plugin, |plugin| format!("{} has no settings.", called(plugin)));
            return Ok(Exit::OK);
        }
        if !context.stdin.is_tty() || context.json {
            let keys: Vec<String> = items(get(&plugin, "config")).iter().map(|setting| said(setting, "key")).collect();
            return Err(usage(format!(
                "Give the settings in a JSON file with --settings <path>, or --settings - to read it from standard input. It can set: {}.",
                keys.join(", ")
            )));
        }
        values = Map::new();
        typed = true;
        for setting in items(get(&plugin, "config")) {
            let label = jsv::safe(kept(get(setting, "label")).or_else(|| get(setting, "key")));
            context.err(&format!("{label} goes to {}.", goes_to(setting)));
            let secret = yes(get(setting, "secret"));
            let shape = if secret { " (not shown)" } else { "" };
            let state = if yes(get(setting, "set")) {
                " [Enter keeps it]"
            } else if yes(get(setting, "required")) {
                " (needed)"
            } else {
                ""
            };
            let answer = ask(context, &format!("{label}{shape}{state}: "), secret)?;
            if !answer.is_empty() {
                values.insert(show(get(setting, "key")), json!(answer));
            }
        }
    }
    for key in &unset {
        values.insert(key.clone(), Value::Null);
    }
    if values.is_empty() {
        context.print(&plugin, "Nothing changed.");
        return Ok(Exit::OK);
    }
    // Where each given value goes is said, so that a caller that reads no question sees it too.
    let given: Vec<&Value> =
        items(get(&plugin, "config")).iter().filter(|setting| values.get(&show(get(setting, "key"))).is_some_and(|value| !value.is_null())).collect();
    let mut block = vec!["These values go to:".to_owned()];
    block.extend(given.iter().map(|setting| setting_line(setting)));
    let block = block.join("\n");
    // A value for a header goes to an address on the web, whatever the plugin calls it, and needs the yes. Taking a value
    // away sends nothing.
    if !typed && given.iter().any(|setting| to_header(setting)) {
        let ask = Yes {
            text: block,
            question: "Send these values there?",
            command: "configure",
            revision: get(&plugin, "revision"),
            rest: Rest::default(),
            refusal: Some(refusal),
        };
        if !agreed(context, &plugin, ask)? {
            return Ok(Exit::FAILED);
        }
    } else if !given.is_empty() {
        context.err(&block);
    }
    context.call("plugins.configure", [plugin_id.clone(), Value::Object(values)])?;
    let now = context.call("plugins.get", [plugin_id])?;
    context.print_with(&now, |now| {
        let needed = needs(now);
        let more = if needed.is_empty() { String::new() } else { format!(" Still needed: {}.", needed.join(", ")) };
        format!("Saved.{more}")
    });
    Ok(Exit::OK)
}

fn plugins_bots(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the plugin (its id or name).")?;
    let plugin = context.call("plugins.get", [json!(reference)])?;
    let all = context.flag("all");
    let named: Vec<String> = context.options.many("bot").iter().map(|bot| (*bot).to_owned()).collect();
    if all != named.is_empty() {
        return Err(usage("Give --all, or --bot for each bot that has the plugin."));
    }
    // Every bot is looked up before the first one that isn't there is told.
    let chosen: Option<Vec<Value>> = if all {
        None
    } else {
        let looked: Vec<Result<Value>> = named.iter().map(|bot| context.call("bots.get", [json!(bot)])).collect();
        Some(looked.into_iter().collect::<Result<Vec<_>>>()?)
    };
    let bots = match &chosen {
        None => json!("all"),
        Some(chosen) => Value::Array(chosen.iter().map(|bot| get(bot, "id").cloned().unwrap_or(Value::Null)).collect()),
    };
    let have = items(get(&plugin, "bots"));
    let wider = get(&plugin, "bots") != Some(&json!("all")) && (chosen.is_none() || items(Some(&bots)).iter().any(|id| !have.contains(id)));
    let asks = wider && get(&plugin, "enabled") != Some(&Value::Bool(false)) && length(get(&plugin, "runs")) > 0;
    let after = match &chosen {
        None => "every bot".to_owned(),
        Some(chosen) => chosen.iter().map(|bot| jsv::safe(kept(get(bot, "name")).or_else(|| get(bot, "id")))).collect::<Vec<_>>().join(", "),
    };
    let set = format!("Now: {}. After: {after}.", bots_text(&plugin));
    // The sentence for a caller that cannot be asked has the same --all or --bot, or it would be another command.
    let rest = rest_of(all, false, if all { &[] } else { &named }, None, &[]);
    let revision = get(&plugin, "revision");
    if asks {
        let question = format!("{set} Let it run these for more bots?");
        let ask = Yes { text: format!("{}\n{set}", described(&plugin)), question: &question, command: "bots", revision, rest, refusal: None };
        if !agreed(context, &plugin, ask)? {
            return Ok(Exit::FAILED);
        }
    }
    let shown = if asks { revision.cloned().unwrap_or(Value::Null) } else { Value::Null };
    let done = context.call("plugins.setBots", [get(&plugin, "id").cloned().unwrap_or(Value::Null), bots, shown])?;
    context.print_with(&done, |now| {
        let who = if get(now, "bots") == Some(&json!("all")) {
            "every bot".to_owned()
        } else {
            let n = length(get(now, "bots"));
            format!("{n} bot{}", if n == 1 { "" } else { "s" })
        };
        let off = if get(now, "enabled") == Some(&Value::Bool(false)) { " It is off." } else { "" };
        format!("{} is for {who}.{off}", called(now))
    });
    Ok(Exit::OK)
}

fn plugins_add_folder(context: &mut Context) -> Result<i32> {
    let path = one(context, "Give the folder's full path.")?;
    // A path-only host cannot silently discard a selection from an object.
    let bots = install_targets(context)?;
    let added = context.call("plugins.addFolder", [json!({"path": path, "bots": bots})])?;
    let plugin = context.call("plugins.get", [get(&added, "id").cloned().unwrap_or(Value::Null)])?;
    let text = described(&plugin);
    if yes(get(&plugin, "enabled")) {
        context.print(&plugin, format!("{text}\nAdded, and on."));
        return Ok(Exit::OK);
    }
    let id = show(get(&plugin, "id"));
    let off = format!("Switch it on with `botkins plugins enable -- {}`.{}", id_word(&id), id_note(&id));
    // It runs commands here. A person at a terminal is shown what it starts and asked. Nobody to ask: it stays off, and
    // the answer says how it goes on.
    if !context.stdin.is_tty() || context.json {
        context.print(&plugin, format!("{text}\nAdded, and switched off. {off}"));
        return Ok(Exit::OK);
    }
    context.err(&text);
    if !confirm(context, "Switch it on and let it run these on this computer?")? {
        context.print(&plugin, format!("Added, and switched off. {off}"));
        return Ok(Exit::OK);
    }
    let done = context.call(
        "plugins.setEnabled",
        [get(&plugin, "id").cloned().unwrap_or(Value::Null), json!(true), get(&plugin, "revision").cloned().unwrap_or(Value::Null)],
    )?;
    context.print_with(&done, |now| format!("Added. {} is on.", called(now)));
    Ok(Exit::OK)
}

fn plugins_sign_in(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the plugin (its id or name).")?;
    // (The tool is always the second word of the call, so that what follows it is the address and nothing else.)
    let tool = context.opt("tool").map_or(Value::Null, |tool| json!(tool));
    let next = |started: &Value| {
        // The plugin's id and the tool's name are the plugin's own words: each is written for a shell, or is a placeholder.
        format!(
            "botkins plugins sign-in --finish {} -- {}",
            shell_word(&format!("--tool={}", show(get(started, "tool"))), "--tool=<the tool>"),
            id_word(&show(get(started, "plugin")))
        )
    };
    sign_in_command(context, "plugins.signIn", &[json!(reference), tool], &next)
}

fn plugins_sign_out(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the plugin (its id or name).")?;
    let plugin = context.call("plugins.get", [json!(reference)])?;
    let name = called(&plugin);
    context.err(&format!("This forgets the sign-ins of the tools of the plugin {name}. They cannot be got back: each tool signs in again through a browser."));
    if !confirm(context, &format!("Sign out of the plugin {name}?"))? {
        context.note("Not signed out.");
        return Ok(Exit::FAILED);
    }
    let done = context.call("plugins.signOut", [json!(reference), json!({"agreed": true})])?;
    context.print_with(&done, |done| {
        if !yes(get(done, "tools")) {
            return format!("{} has no tool that signs in.", called(done));
        }
        if !yes(get(done, "signedOut")) {
            return format!("{} was not signed in.", called(done));
        }
        format!(
            "{} is signed out ({} of its {} tool{} that sign in {} signed in).",
            called(done),
            show(get(done, "signedOut")),
            show(get(done, "tools")),
            if is_one(get(done, "tools")) { "" } else { "s" },
            if is_one(get(done, "signedOut")) { "was" } else { "were" }
        )
    });
    Ok(Exit::OK)
}
