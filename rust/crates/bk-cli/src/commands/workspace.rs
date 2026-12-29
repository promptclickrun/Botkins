//! The commands of `desktop/cli/commands/workspace.mjs`.

use std::{cmp::Ordering, collections::BTreeSet, sync::LazyLock};

use crate::args::Opt;
use crate::tree::Node;
use crate::{
    context::{Context, Line},
    datefmt,
    input::{ask, confirm, edit, read_all, secret},
    jsv::{self, field, get, items, show, show_or, yes},
    output::{CliError, Exit, Result, table, usage},
    shared::{read_text, shell_word},
    terminal::Interrupt,
    text::shown_text,
};
use bk_base::{Map, Value, js, json};
use regex::Regex;

/// `/^y(es)?$/i`
static YES_WORD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^y(es)?$").expect("a fixed pattern"));

/// The commands of `cli/commands/workspace.mjs`.
pub fn commands() -> Vec<(&'static str, Node)> {
    vec![
        ("bots", Node::group("List, add, change and remove bots", vec![
                ("list", Node::leaf("List the bots", "botkins bots list", bots_list)),
                ("add", Node::leaf("Add a bot", "botkins bots add <name> [--role <text>] [--instructions <text> | --instructions-file <path>] [--model <provider/model>] [--bubble-color <hex|default>]", bots_add)
                    .options(vec![Opt::text("role", "text", "What the bot is, in a few words (\"Research partner\")"), Opt::text("instructions", "text", "How the bot should work"), Opt::text("instructions-file", "path", "The same, from a file"), Opt::text("model", "provider/model", "Its model, as `botkins models` names it (\"\" for the default)"), Opt::text("bubble-color", "hex|default", "Message bubble color for this bot (#rrggbb, or \"default\" to reset)")])),
                ("edit", Node::leaf("Change a bot", "botkins bots edit <bot> [--name <text>] [--role <text>] [--instructions <text> | --instructions-file <path>] [--model <provider/model>] [--bubble-color <hex|default>] [--reading-provider <provider>] [--reading-model <model>] [--reading-voice <voice>] [--reading-speed <0.5-2>] [--live-provider <provider>] [--live-model <model>] [--live-voice <voice>] [--same-voice]", bots_edit)
                    .options(vec![Opt::text("name", "text", "A new name"), Opt::text("role", "text", "What the bot is, in a few words (\"Research partner\")"), Opt::text("instructions", "text", "How the bot should work"), Opt::text("instructions-file", "path", "The same, from a file"), Opt::text("model", "provider/model", "Its model, as `botkins models` names it (\"\" for the default)"), Opt::text("bubble-color", "hex|default", "Message bubble color for this bot (#rrggbb, or \"default\" to reset)"), Opt::text("reading-provider", "provider", "Who reads its replies: device (this computer), openai, azure, elevenlabs, gemini, custom or local (\"\" for the same as Settings › Voice)"), Opt::text("reading-model", "model", "The reading model (\"\" for the default)"), Opt::text("reading-voice", "voice", "The reading voice (\"\" for the default)"), Opt::text("reading-speed", "0.5-2", "How fast it reads (\"\" for the speed in Settings › Voice)"), Opt::text("live-provider", "provider", "Who talks in live voice: codex, openai, gemini or elevenlabs (\"\" for the same as Settings › Voice)"), Opt::text("live-model", "model", "The live model (\"\" for the default)"), Opt::text("live-voice", "voice", "The live voice (\"\" for the default)"), Opt::flag("same-voice", "Give the bot no voice of its own: it follows Settings › Voice")])
                    .details("With no option, the bot opens in your editor ($VISUAL, $EDITOR, else vi) as JSON: change its name, role, instructions or model and save. The voice options give the bot a voice of its own, over Settings › Voice: only what you name changes, and an empty value goes back to Settings. The keys stay in Settings › Voice.")),
                ("remove", Node::leaf("Remove a bot and its chats", "botkins bots remove <bot> [--yes]", bots_remove)
                    .options(vec![Opt::flag("yes", "Don't ask first").short('y')])),
            ])),
        ("providers", Node::group("List model providers, update them, and sign them in and out", vec![
                ("list", Node::leaf("Show provider sign-ins, versions and available updates", "botkins providers list [--refresh]", providers_list)
                    .options(vec![Opt::flag("refresh", "Ask each provider again instead of using what was learned a moment ago")])
                    .details("For GitHub Copilot, Botkins shows the SDK and runtime versions separately when the host reports both. They update with Botkins. A host on 0.18.2 or earlier installs them itself, with `botkins providers update copilot`.")),
                ("login", Node::leaf("Sign a provider in", "botkins providers login <provider> [--token] [--service <id>] [--method <id>] [--yes]", providers_login)
                    .options(vec![Opt::flag("token", "Paste a token or key instead: typed without showing, or read from standard input (a key provider always does)"), Opt::flag("yes", "Replace the token that Botkins keeps, with no question (with --token)"), Opt::text("service", "id", "OpenCode: the model service to connect (see `botkins providers services opencode`)"), Opt::text("method", "id", "OpenCode: which of the service's sign-ins to use")])
                    .details("Without --token, the provider's own sign-in runs on this host and tells you what to do on another device:\n  copilot   a one-time code to type at github.com/login/device\n  codex     a one-time code (Codex's device sign-in)\n  claude    Claude Code's own sign-in: a page to open, and a code to paste back\n  opencode  the service's page, and a code to paste back when it gives one\n\nWith --token, a token or key made elsewhere is used:\n  copilot   a GitHub token that may use Copilot (for example from `gh auth token`)\n  codex     an OpenAI API key (sk-…) or a ChatGPT access token\n  claude    the token `claude setup-token` prints on any computer with a browser, or an Anthropic API key\n  opencode  the service's API key (with --service)\n  openrouter, foundry, openai-api  the provider's API key (always, with or without --token); then `botkins providers set` for its settings.\n            An OpenAI endpoint on this computer or your own network needs no key: only `botkins providers set openai-api`.\nThe token is never taken from the command line, where other users could see it: pipe it in, or type it at the prompt.\nA new token replaces the token that Botkins keeps for the provider, and the old one is lost. That asks first, and with no terminal it needs --yes. A first token asks nothing.")),
                ("logout", Node::leaf("Sign a provider out", "botkins providers logout <provider> [--yes]", providers_logout)
                    .options(vec![Opt::flag("yes", "Do not ask first")])
                    .details("This removes the token that Botkins keeps for the provider, and the provider's own sign-in where it can remove one. Neither can be got back. That asks first, and with no terminal it needs --yes.")),
                ("set", Node::leaf("Set up a provider that answers on a key: its name, endpoint, address, API and models", "botkins providers set <provider> [--name <name>] [--endpoint <url>] [--base-url <url>] [--api responses|completions] [--api-version <version>] [--model <id>[=<api>]] [--model-name <id>=<name>] [--model-efforts <id>=<levels>] [--clear-models] [--yes]", providers_set)
                    .options(vec![Opt::text("name", "name", "Display name for Azure Foundry or an OpenAI endpoint (\"\" to reset to default)"), Opt::text("endpoint", "url", "Azure Foundry: your resource's address, like https://NAME.services.ai.azure.com"), Opt::text("base-url", "url", "OpenAI endpoint: the server's address, like https://api.openai.com/v1 or http://localhost:11434/v1"), Opt::text("api", "api", "OpenAI endpoint: responses (the default) or completions"), Opt::text("api-version", "version", "Azure Foundry: sent as ?api-version= on each request, for older routes (\"\" for none)"), Opt::many("model", "id[=api]", "A model (Foundry: a deployment's name), with its API when it is not the usual one. Give it again for each; these replace the list"), Opt::many("model-name", "id=name", "The name to show for one of the --model models"), Opt::many("model-efforts", "id=low,medium,high", "Comma-separated thinking levels (low, medium, high, xhigh, max) for one of the --model models"), Opt::flag("clear-models", "Empty the list of models"), Opt::flag("yes", "Change the address that the kept key is sent to, with no question")])
                    .details("What you give replaces that setting; the others stay as they are. The key is not set here: `botkins providers login <provider>` takes it from a hidden question or standard input.\n  openrouter  has no settings.\n  foundry     --name (optional), --endpoint, --api-version (optional) and --model: the deployments of your Azure resource. A model speaks completions (Chat Completions) unless you give =responses or =decisions.\n  openai-api  --name (optional), --base-url, --api, and --model for models the server's own list (GET /models) doesn't show or to declare thinking levels (--model-efforts).\nThe provider is switched on when its key and settings are complete. `botkins providers list` says what is still missing.\nThe key is sent to the address that is set. Changing the address while a key is kept asks first (with no terminal it needs --yes), and says where the key will go.")),
                ("enable", Node::leaf("Switch a provider on", "botkins providers enable <provider>", providers_enable)),
                ("disable", Node::leaf("Switch a provider off", "botkins providers disable <provider>", providers_disable)),
                ("services", Node::leaf("List the model services of a provider that holds several (OpenCode)", "botkins providers services <provider> [<search>]", providers_services)),
            ])
                .details("A provider is where a bot's model runs: GitHub Copilot, Codex (ChatGPT), Claude Code, OpenCode, or an endpoint that takes a key (OpenRouter, Azure Foundry, an OpenAI endpoint). Each signs in to your own account or key; no browser is needed on this host.")),
        ("models", Node::leaf("List the models the signed-in providers offer", "botkins models [--refresh] [--provider <id>] [--default <provider/model>] [--routines <provider/model|none>] [--subagents <provider/model|none>] [--computer-use <provider/model|none>] [--avatar <provider/model|automatic>] [--compaction <provider/model|none>] [--upkeep <provider/model|none>] [--backup <provider/model|none> [--bot <bot>]] [--decision <provider/model|none> [--sensitivity <conservative|balanced>]] [--effort <level>] [--speed <off|fast|ultrafast|inherit> [--bot <bot> | --chat <id>]] [--chat <id> --model <provider/model|inherit>] | botkins models holds [--clear <hold> [--yes]] | botkins models decisions | botkins models router [--on | --off] [--add <provider/model>]... [--remove <provider/model>]... [--role <provider/model>=<role>[,<role>...]]... [--tier <provider/model>=<role>]... [--prefer-plan <yes|no>]", models)
                .options(vec![Opt::flag("refresh", "Ask configured providers for fresh model lists now instead of using cached lists"), Opt::text("provider", "id", "Filter listing (or target --refresh) to one provider id, such as codex, claude, copilot or openrouter"), Opt::text("model", "provider/model|inherit", "Set the model of the chat named by --chat"), Opt::text("speed", "mode", "Set fast mode. Fast and Ultrafast use your plan allowance much faster"), Opt::text("bot", "bot", "Set speed for this bot"), Opt::text("chat", "id", "Set speed for this chat"), Opt::text("default", "provider/model", "Make this the model a bot uses unless it has its own"), Opt::text("routines", "provider/model", "Make this the Default routines model: routines use it unless they have their own. \"none\" clears it"), Opt::text("subagents", "provider/model", "Make this the Default subagents model: a subagent uses it unless the bot that starts it names a model. \"none\" clears it"), Opt::text("computer-use", "provider/model|none|list", "List or set the Default computer-use model for standard and live computer use. \"none\" follows the current chat's model"), Opt::text("avatar", "provider/model|automatic", "Set the Avatar generation model Bot Studio draws with. \"automatic\" (or \"none\") picks a fast model from your default model's provider"), Opt::text("compaction", "provider/model", "Make this the Default compaction model: compact-on-resume uses it to summarize idle chats. \"none\" clears it"), Opt::text("upkeep", "provider/model", "Make this the Default upkeep model: background learning and memory upkeep passes use it. \"none\" clears it"), Opt::text("backup", "provider/model", "Make this the Backup model: a turn goes on with it when its own model reaches a usage limit or its provider signs out. With --bot, that bot's own backup. \"none\" clears it"), Opt::text("effort", "level", "With --routines, --subagents, --computer-use, --avatar, --compaction, --upkeep or --backup: the thinking level, such as low or high"), Opt::text("decision", "provider/model", "Make this the Decision model: a project with a coordinator routes messages that name no bot with it (off unless set). \"none\" clears it. See `botkins models decisions`"), Opt::text("sensitivity", "level", "With --decision: how sure it must be to skip the coordinator, conservative (85%) or balanced (75%)"), Opt::flag("on", "With router: turn Botkins Router on (it needs a pool model; pair it with a Decision model)"), Opt::flag("off", "With router: turn Botkins Router off. Every chat, bot and default that chose it goes back to a real model"), Opt::many("add", "provider/model", "With router: add this model to the Router pool (repeat for more)"), Opt::many("remove", "provider/model", "With router: take this model out of the Router pool"), Opt::many("role", "provider/model=role[,role]", "With router: give a pool model one or more roles (fast, balanced, frontier, reviewer), comma-separated or repeated. These replace its roles; the first is its primary role"), Opt::many("tier", "provider/model=role", "With router: give a pool model a single role (older form of --role): fast, balanced, frontier or reviewer"), Opt::text("prefer-plan", "yes|no", "With router: on a tie, prefer models your plan or a local runtime includes over metered API models"), Opt::text("clear", "hold", "With holds: end this hold early (its HOLD from `botkins models holds`), so the next turn tries that model again"), Opt::flag("yes", "With holds --clear: don't ask first")])
                .details("A routine uses its own model, else the Default routines model, else its bot's model, else the default model. A subagent uses the model its bot names, else the Default subagents model, else its parent chat's model. Compact-on-resume uses the Default compaction model, else the chat's model. A Backup model is used only when one is set and it can do what the turn uses (its files, MCP servers, browser and computer control, pictures); see `botkins models holds`.")),
        ("chat", Node::leaf("Talk to a bot", "botkins chat <bot> [-m <message>] [--chat <id> | --new] [--yes] [--no-identity]", chat)
                .options(vec![Opt::flag("yes", "With -m: agree to run a script command that the message is, without asking"), Opt::flag("no-identity", "Send as you, not as the agent identity set here (see `botkins identity`)"), Opt::text("message", "text", "Send one message, print the reply and return (\"-\" reads it from standard input)").short('m'), Opt::text("chat", "id", "Continue this chat instead of Main chat"), Opt::flag("new", "Start an ordinary new chat instead of Main chat")])
                .details("Without -m, a prompt opens: type a message and Enter. Ctrl-C stops a reply; Ctrl-D, or /quit, leaves. A paired phone shows the chat too. For your own messages, the terminal asks you for approvals. With no terminal the request is refused: no flag approves it. A script command (/name words) runs a script on this computer: with -m it is shown, and you are asked first (--yes answers for you when there is no terminal). While an agent identity is set here (`botkins identity`), messages go out as that agent, at the prompt as well as with -m. An agent cannot run script commands. Its approval requests stay pending for you in the app or `botkins chats approve <id>`. Use --no-identity to send as yourself.")),
        ("routines", Node::group("List routines, run one now, and pause or resume one", vec![
                ("list", Node::leaf("List the routines", "botkins routines list [--bot <bot>]", routines_list)
                    .options(vec![Opt::text("bot", "bot", "Only this bot's")])),
                ("run", Node::leaf("Run a routine now", "botkins routines run <routine>", routines_run)),
                ("pause", Node::leaf("Pause a routine", "botkins routines pause <routine>", routines_pause)),
                ("resume", Node::leaf("Resume a paused routine", "botkins routines resume <routine>", routines_resume)),
            ])
                .details("A routine is work a bot does on a schedule. They are made from a paired phone, or by asking a bot in a chat.")),
        ("plugins", Node::group("List, install and remove plugins", vec![
                ("list", Node::leaf("List the installed plugins", "botkins plugins list", plugins_list)),
                ("marketplaces", Node::leaf("List the marketplaces plugins come from", "botkins plugins marketplaces", plugins_marketplaces)),
                ("refresh", Node::leaf("Read every marketplace again now, for new plugins and agent templates", "botkins plugins refresh", plugins_refresh)),
                ("add-marketplace", Node::leaf("Add a marketplace (owner/repo, a git address or a folder)", "botkins plugins add-marketplace <source>", plugins_add_marketplace)),
                ("remove-marketplace", Node::leaf("Remove a marketplace", "botkins plugins remove-marketplace <id>", plugins_remove_marketplace)),
                ("browse", Node::leaf("Show the plugins the marketplaces offer", "botkins plugins browse [<search>]", plugins_browse)),
                ("install", Node::leaf("Install a plugin for every bot", "botkins plugins install <id>", plugins_install)),
                ("update", Node::leaf("Update an installed plugin", "botkins plugins update <id>", plugins_update)),
                ("enable", Node::leaf("Switch an installed plugin on", "botkins plugins enable <id>", plugins_enable)),
                ("disable", Node::leaf("Switch an installed plugin off", "botkins plugins disable <id>", plugins_disable)),
                ("uninstall", Node::leaf("Remove an installed plugin", "botkins plugins uninstall <id> [--yes]", plugins_uninstall)
                    .options(vec![Opt::flag("yes", "Don't ask first").short('y')])),
            ])
                .details("Plugins add skills, agents and tools to bots (desktop/docs/PLUGINS.md). They come from marketplaces: a GitHub repository or a folder.")),
    ]
}

/// The workspace supplies the origin. The request text is untrusted.
pub(super) fn worker_label(request: &Value) -> Option<String> {
    let worker = get(request, "worker")?.as_object()?;
    Some(format!("{} · {} ({})", jsv::safe(worker.get("name")), jsv::safe(worker.get("title")), jsv::safe(worker.get("threadId"))))
}

/// Only a person at a terminal can send an answer. Complex cards retain
/// their original id and stay open for review in the app.
pub(super) fn question_answer(context: &mut Context, request: &Value) -> Result<Value> {
    if ["appOnly", "group", "questions"].iter().any(|key| yes(get(request, key))) {
        return Err(CliError::new("Open the complete request in Botkins to respond."));
    }
    if !context.stdin.is_tty() || context.json {
        return Err(CliError::new("This question is still pending. Answer at a terminal or in the app."));
    }
    if let Some(worker) = worker_label(request) {
        context.stderr.write(&format!("{worker}\n"));
    }
    context.stderr.write(&format!("{}\n", jsv::safe(get(request, "title"))));
    for choice in items(get(request, "choices")) {
        context.stderr.write(&format!("  {}\n", jsv::safe(Some(choice))));
    }
    let value = ask(context, "> ", false)?;
    let value = js::trim(&value);
    if value.is_empty() {
        return Err(CliError::new("Nothing sent. The question is still pending."));
    }
    Ok(json!({"action":"answer","value":value}))
}

/// What the person says to a request the bot makes: "approve", "today", "remember" or "deny". Without a terminal the
/// answer is no, and it goes to standard error why. Everything the request says is written as `shown_text` writes it.
pub fn approval_action(context: &mut Context, request: &Value) -> Result<&'static str> {
    if yes(get(request, "appOnly")) {
        return Err(CliError::new("Open the complete request in Botkins to respond."));
    }
    if let Some(worker) = worker_label(request) {
        if !context.stdin.is_tty() || context.json {
            return Err(CliError::new("This worker request is still pending. Review it at a terminal or in the app."));
        }
        context.stderr.write(&format!("{worker}\n"));
        if yes(get(request, "preview")) {
            context.stderr.write(&format!("{}\n", jsv::safe(get(request, "preview"))));
        }
    }
    if yes(get(request, "group")) {
        return Err(CliError::new("Open the complete group in Botkins to respond."));
    }
    context.stderr.write(&format!("The bot asks for your approval to:\n  {}\n", shown_text(&show(get(request, "title")))));
    // A request that holds what the person must read (a Teamwork request's words, a script command's whole script) shows it first.
    if yes(get(request, "dispatch")) || yes(get(request, "detail")) {
        if yes(get(request, "label")) {
            context.stderr.write(&format!("{}\n", shown_text(&show(get(request, "label")))));
        }
        let detail = match get(request, "detail") {
            None | Some(Value::Null) => String::new(),
            Some(detail) => js::string(detail),
        };
        context.stderr.write(&format!("{}\n", detail.split('\n').map(shown_text).collect::<Vec<_>>().join("\n")));
    }
    if !context.stdin.is_tty() || context.json {
        if yes(get(request, "external")) {
            return Err(CliError::new("This agent's request is still pending. Review it at a terminal, in the app or on a phone."));
        }
        context.note("Refused: there is no terminal to ask at. Approve a request at a terminal, in the app's window or on a phone.");
        return Ok("deny");
    }
    if yes(get(request, "dispatch")) {
        let choice = ask(context, "1 Allow this time   2 Allow for today   3 Always allow   4 Deny [4] ", false)?;
        return Ok(match js::trim(&choice) {
            "1" => "approve",
            "2" => "today",
            "3" => "remember",
            _ => "deny",
        });
    }
    let question = format!("{}[y/N] ", context.color.yellow("Approve? "));
    let choice = ask(context, &question, false)?;
    let choice = js::trim(&choice).to_lowercase();
    Ok(if choice == "y" || choice == "yes" { "approve" } else { "deny" })
}

fn safe(value: Option<&Value>) -> String {
    jsv::safe(value)
}

fn model_of(bot: &Value) -> String {
    match get(bot, "model").filter(|model| yes(Some(model))) {
        Some(model) => {
            format!("{}{}", if yes(get(model, "provider")) { format!("{}/", show(get(model, "provider"))) } else { String::new() }, show(get(model, "model")))
        }
        None => "default".to_owned(),
    }
}

fn file_text_of(path: &str) -> Result<String> {
    read_text(path).map_err(|why| CliError::new(format!("The file {path} can't be read: {why}")))
}

/// The roles that a Router pool model can have.
const ROUTER_ROLES: [&str; 4] = ["fast", "balanced", "frontier", "reviewer"];

/// `--role provider/model=balanced,frontier` (repeatable, also for the same model) as { ref: [roles] }, in the order given,
/// duplicates dropped. The first role is the model's primary role.
pub fn router_roles(values: &[&str]) -> Result<Map> {
    let mut out: Vec<(String, Vec<String>)> = Vec::new();
    for each in values {
        let at = each.rfind('=');
        let list: Vec<String> = match at {
            Some(at) if at >= 1 => each[at + 1..].split(',').map(|role| js::trim(role).to_owned()).filter(|role| !role.is_empty()).collect(),
            _ => Vec::new(),
        };
        if list.is_empty() || list.iter().any(|role| !ROUTER_ROLES.contains(&role.as_str())) {
            return Err(usage("Give --role as provider/model=role, with roles from fast, balanced, frontier and reviewer (comma-separated or repeated)."));
        }
        let reference = each[..at.unwrap_or(0)].to_owned();
        match out.iter_mut().find(|(key, _)| *key == reference) {
            Some((_, roles)) => {
                for role in list {
                    if !roles.contains(&role) {
                        roles.push(role);
                    }
                }
            }
            None => {
                let mut roles = Vec::new();
                for role in list {
                    if !roles.contains(&role) {
                        roles.push(role);
                    }
                }
                out.push((reference, roles));
            }
        }
    }
    Ok(out.into_iter().map(|(key, roles)| (key, json!(roles))).collect())
}

/// A bot's voice of its own, from --reading-* and --live-* (a change to what it has: "" goes back to Settings › Voice), or
/// null for --same-voice. `None`: no voice option was given.
fn voice_of(context: &Context) -> Result<Option<Value>> {
    if context.flag("same-voice") {
        if context.options.keys().any(|name| name.starts_with("reading-") || name.starts_with("live-")) {
            return Err(usage("Give --same-voice or the voice options, not both."));
        }
        return Ok(Some(Value::Null));
    }
    let mut voice = Map::new();
    for (word, section) in [("reading", "tts"), ("live", "live")] {
        for key in ["provider", "model", "voice", "speed"] {
            let Some(given) = context.opt(&format!("{word}-{key}")) else { continue };
            let part = voice.entry(section.to_owned()).or_insert_with(|| json!({}));
            let Some(part) = part.as_object_mut() else { continue };
            if key == "speed" {
                let value = if given.is_empty() {
                    json!("")
                } else {
                    let speed = js::parse_number(given);
                    if !(0.5..=2.0).contains(&speed) {
                        return Err(usage(format!("--{word}-speed is a number from 0.5 to 2.")));
                    }
                    json::number(speed)
                };
                part.insert("speed".to_owned(), value);
            } else {
                part.insert(key.to_owned(), json!(given));
            }
        }
    }
    if voice.get("live").and_then(|live| live.get("speed")).is_some() {
        return Err(usage("Live voice has no speed."));
    }
    Ok((!voice.is_empty()).then(|| Value::Object(voice)))
}

/// A bot's fields from --name, --role, --instructions, --instructions-file, --model and the voice options.
fn bot_fields(context: &Context) -> Result<Map> {
    if context.opt("instructions").is_some() && context.opt("instructions-file").is_some() {
        return Err(usage("Give --instructions or --instructions-file, not both."));
    }
    let voice = voice_of(context)?;
    let bubble = context.opt("bubble-color").map(|raw| {
        let raw = js::trim(raw);
        if raw.is_empty() || raw.to_lowercase() == "default" { String::new() } else { raw.to_owned() }
    });
    let mut fields = Map::new();
    for key in ["name", "role", "instructions"] {
        if let Some(value) = context.opt(key) {
            fields.insert(key.to_owned(), json!(value));
        }
    }
    if let Some(path) = context.opt("instructions-file") {
        fields.insert("instructions".to_owned(), json!(file_text_of(path)?));
    }
    if let Some(model) = context.opt("model") {
        fields.insert("model".to_owned(), json!(model));
    }
    if let Some(bubble) = bubble {
        fields.insert("bubbleColor".to_owned(), json!(bubble));
    }
    if let Some(voice) = voice {
        fields.insert("voice".to_owned(), voice);
    }
    Ok(fields)
}

fn bots_list(context: &mut Context) -> Result<i32> {
    let list = context.call("bots.list", [])?;
    context.print_with(&list, |bots| {
        let bots = items(Some(bots));
        if bots.is_empty() {
            return "There are no bots yet. Add one with `botkins bots add <name>`.".to_owned();
        }
        let unified = bots.iter().any(|bot| yes(get(bot, "hostName")));
        let rows: Vec<Vec<String>> = bots
            .iter()
            .map(|bot| {
                let mut row = vec![format!("{}{}", jsv::cell(get(bot, "name")), if yes(get(bot, "working")) { " (working)" } else { "" })];
                if unified {
                    row.push(jsv::cell(get(bot, "hostName")));
                }
                row.extend([jsv::cell(get(bot, "role")), model_of(bot), jsv::cell(get(bot, "chats")), jsv::cell(get(bot, "id"))]);
                row
            })
            .collect();
        if unified { table(&["NAME", "HOST", "ROLE", "MODEL", "CHATS", "ID"], &rows) } else { table(&["NAME", "ROLE", "MODEL", "CHATS", "ID"], &rows) }
    });
    Ok(Exit::OK)
}

fn bots_add(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Give the bot a name."));
    }
    let mut data = Map::new();
    data.insert("name".to_owned(), json!(context.args[0]));
    data.extend(bot_fields(context)?);
    let bot = context.call("bots.add", [Value::Object(data)])?;
    let text = format!(
        "Added {} ({}). Talk to it with `botkins chat {}`.",
        show(get(&bot, "name")),
        show(get(&bot, "role")),
        shell_word(&show(get(&bot, "name")), "<the bot>")
    );
    context.print(&bot, text);
    Ok(Exit::OK)
}

fn bots_edit(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Name the bot (its name or id)."));
    }
    let reference = context.args[0].clone();
    let mut fields = bot_fields(context)?;
    if fields.is_empty() {
        if !context.stdin.is_tty() || context.json {
            return Err(usage("Say what to change: --name, --role, --instructions, --instructions-file, --model or a voice option."));
        }
        let bot = context.call("bots.get", [json!(reference)])?;
        if yes(get(&bot, "hostId")) && get(&bot, "hostId") != Some(&json!("local")) {
            let host = get(&bot, "hostName").filter(|name| yes(Some(name))).or(get(&bot, "hostId"));
            return Err(CliError::new(format!("Editing bots on {} isn't supported from this terminal yet.", shown_text(&show(host)))));
        }
        let mut before = Map::new();
        for key in ["name", "role", "instructions"] {
            if let Some(value) = get(&bot, key) {
                before.insert(key.to_owned(), value.clone());
            }
        }
        before.insert("model".to_owned(), json!(if yes(get(&bot, "model")) { model_of(&bot) } else { String::new() }));
        let text = edit(context, &(js::stringify_indented(&Value::Object(before.clone()), 2) + "\n"), "bot.json")?;
        let after: Value = match crate::jsonerr::message(&text) {
            Some(why) => return Err(CliError::new(format!("What was saved is not JSON ({why}), so the bot was not changed."))),
            None => serde_json::from_str(&text).map_err(|error| {
                CliError::new(format!("What was saved is not JSON ({}), so the bot was not changed.", crate::client::json_message(&text, &error)))
            })?,
        };
        for (key, was) in &before {
            if let Some(now) = get(&after, key)
                && now != was
            {
                fields.insert(key.clone(), now.clone());
            }
        }
        if fields.is_empty() {
            context.note("Nothing changed.");
            return Ok(Exit::OK);
        }
    }
    let bot = context.call("bots.edit", [json!(reference), Value::Object(fields)])?;
    context.print(&bot, format!("Saved {}.", show(get(&bot, "name"))));
    Ok(Exit::OK)
}

fn bots_remove(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Name the bot (its name or id)."));
    }
    let reference = context.args[0].clone();
    if !confirm(context, &format!("Remove {reference} with its chats, routines and memory?"))? {
        return Ok(Exit::FAILED);
    }
    let gone = context.call("bots.remove", [json!(reference)])?;
    context.print(&gone, format!("Removed {}.", show(get(&gone, "name"))));
    Ok(Exit::OK)
}

fn update_cell(entry: &Value) -> String {
    let Some(u) = get(entry, "cliUpdate").filter(|u| yes(Some(u))) else { return String::new() };
    match get(u, "state").and_then(Value::as_str) {
        Some("waiting-for-idle") => return "updating when idle".to_owned(),
        Some("updating") => return "updating".to_owned(),
        Some("restarting") => return "restarting".to_owned(),
        Some("error") => return "error".to_owned(),
        _ => {}
    }
    if let Some(runtime) = get(u, "runtime").filter(|runtime| yes(Some(runtime))) {
        let mut changes = Vec::new();
        if yes(get(u, "sdkUpdateAvailable")) {
            changes.push(format!("SDK {} -> {}", show(get(u, "installedVersion")), show(get(u, "latestVersion"))));
        }
        if yes(get(runtime, "updateAvailable")) {
            changes.push(format!("runtime {} -> {}", show(get(runtime, "installedVersion")), show(get(runtime, "latestVersion"))));
        }
        let joined = changes.join(", ");
        if !joined.is_empty() {
            return joined;
        }
        return if yes(get(runtime, "fallbackReason")) {
            "fallback".to_owned()
        } else if yes(get(u, "latestVersion")) && yes(get(runtime, "latestVersion")) {
            "up to date".to_owned()
        } else {
            "check unavailable".to_owned()
        };
    }
    let (installed, latest) = (yes(get(u, "installedVersion")), yes(get(u, "latestVersion")));
    if yes(get(u, "updateAvailable")) && installed && latest {
        return format!("{} -> {}", show(get(u, "installedVersion")), show(get(u, "latestVersion")));
    }
    if yes(get(u, "updateAvailable")) && latest {
        return format!("-> {}", show(get(u, "latestVersion")));
    }
    if installed && latest {
        return "up to date".to_owned();
    }
    String::new()
}

/// `a ?? b ?? c`: the first of the values that is not null or missing.
fn first<'a>(values: &[Option<&'a Value>]) -> Option<&'a Value> {
    values.iter().copied().find(|value| !matches!(value, None | Some(Value::Null))).flatten()
}

fn providers_list(context: &mut Context) -> Result<i32> {
    let list = context.call("providers.list", [json!(context.flag("refresh"))])?;
    context.print_with(&list, |list| {
        let rows: Vec<Vec<String>> = items(Some(list))
            .iter()
            .map(|entry| {
                let update = get(entry, "cliUpdate");
                let runtime = field(update, "runtime").filter(|runtime| yes(Some(runtime)));
                let version = match runtime {
                    Some(runtime) => format!(
                        "SDK {}, runtime {} ({}, {})",
                        show_or(field(update, "installedVersion"), "?"),
                        show_or(get(runtime, "installedVersion"), "?"),
                        show(get(runtime, "source")),
                        show(get(runtime, "channel"))
                    ),
                    None => first(&[field(update, "installedVersion"), get(entry, "version")]).map_or_else(String::new, |value| show(Some(value))),
                };
                let state = if !yes(get(entry, "enabled")) {
                    "off"
                } else if !yes(get(entry, "installed")) {
                    "not installed"
                } else if yes(get(entry, "connected")) {
                    "signed in"
                } else if yes(get(entry, "error")) {
                    "error"
                } else {
                    "signed out"
                };
                let account = [get(entry, "account"), get(entry, "plan")]
                    .into_iter()
                    .flatten()
                    .filter(|value| yes(Some(value)))
                    .map(|value| show(Some(value)))
                    .collect::<Vec<_>>()
                    .join(", ");
                let connected_note = if yes(get(entry, "connected")) {
                    first(&[get(entry, "token")]).map_or_else(String::new, |value| show(Some(value)))
                } else {
                    first(&[get(entry, "message")]).map_or_else(String::new, |value| show(Some(value)))
                };
                let note =
                    first(&[field(update, "error"), get(entry, "error"), field(runtime, "fallbackReason")]).map_or(connected_note, |value| show(Some(value)));
                vec![jsv::cell(get(entry, "id")), jsv::cell(get(entry, "name")), state.to_owned(), version, update_cell(entry), account, note]
            })
            .collect();
        table(&["ID", "NAME", "STATE", "VERSION", "UPDATE", "ACCOUNT", "NOTE"], &rows)
    });
    Ok(Exit::OK)
}

/// What a sign-in's questions are asked of, one line at a time: a person at a terminal, else the lines of standard input.
fn sign_in_line(context: &mut Context, event: &Value) -> Result<Option<String>> {
    if context.stdin.is_tty() && !context.json {
        let question = format!("{}> ", if yes(get(event, "text")) { format!("{}\n", shown_text(&show(get(event, "text")))) } else { String::new() });
        return Ok(Some(ask(context, &question, get(event, "secret") == Some(&json!(true)))?));
    }
    match context.stdin.read_line("", &mut *context.stderr)? {
        Line::Answer(line) => Ok(Some(line)),
        Line::Ended => Ok(None),
    }
}

/// Follows a sign-in the service runs, passing what it says to the terminal and what is typed back. `calls` names the
/// service's calls for it: a provider's, or a tool's (`tools.signIn`). What it says can be a sign-in server's own words,
/// so each is written as `shown_text` writes it. A line that holds a code (a prompt with `secret`) is asked for without
/// showing it. `intro` says what the sign-in is for, before the page is shown. A line that the service turns away is
/// explained and the same question is asked again. Ctrl-C ends the sign-in.
///
/// Unlike the JavaScript command, the session is not read while a question waits at a terminal: a sign-in that ends
/// by itself in the meantime is found when the question is answered or given up.
pub fn follow_sign_in(context: &mut Context, session: &Value, calls: &str, intro: Option<&dyn Fn(&Value) -> String>) -> Result<Option<Value>> {
    let watch = Interrupt::watch();
    let mut after = f64::NEG_INFINITY.max(0.0);
    let cancel = |context: &Context| {
        // Stopping is best effort: the sign-in may be over already.
        let _ = context.call(&format!("{calls}.cancel"), [session.clone()]);
    };
    let mut poll = |context: &Context, after: &mut f64, watch: &Interrupt| -> Result<Value> {
        if watch.taken() {
            cancel(context);
        }
        let view = context.call(&format!("{calls}.read"), [session.clone(), json::number(*after)])?;
        let before = *after;
        let events: Vec<Value> = items(get(&view, "events"))
            .iter()
            .filter(|event| !matches!(jsv::number(get(event, "n")).partial_cmp(&before), Some(Ordering::Less | Ordering::Equal)))
            .cloned()
            .collect();
        *after = after.max(match get(&view, "next") {
            None | Some(Value::Null) => 0.0,
            next => jsv::number(next),
        });
        let mut shown = view.as_object().cloned().unwrap_or_default();
        shown.insert("events".to_owned(), Value::Array(events));
        Ok(Value::Object(shown))
    };
    let run = |context: &mut Context, after: &mut f64, poll: &mut dyn FnMut(&Context, &mut f64, &Interrupt) -> Result<Value>| -> Result<Option<Value>> {
        let show_event = |context: &mut Context, event: &Value| {
            if context.json {
                let line = js::stringify(event) + "\n";
                context.stdout.write(&line);
                return;
            }
            let url = shown_text(&show(get(event, "url")));
            match get(event, "type").and_then(Value::as_str) {
                Some("code") => {
                    let text = format!(
                        "\nOpen this page on any device:\n\n    {}\n\nand enter the code:\n\n    {}\n\nWaiting for you to finish there…\n",
                        context.color.bold(&url),
                        context.color.bold(&shown_text(&show(get(event, "code"))))
                    );
                    context.stdout.write(&text);
                }
                Some("open") => {
                    let lead = intro.map_or_else(String::new, |intro| format!("{}\n", intro(event)));
                    let text = format!("\n{lead}Open this page on any device to sign in:\n\n    {}\n\n", context.color.bold(&url));
                    context.stdout.write(&text);
                }
                Some("output") => {
                    let text = format!("{}\n", context.color.dim(&format!("  {}", shown_text(&show(get(event, "text"))))));
                    context.stdout.write(&text);
                }
                _ => {}
            }
        };
        let mut view = poll(context, after, &watch)?;
        loop {
            let mut queue: std::collections::VecDeque<Value> = items(get(&view, "events")).iter().cloned().collect();
            let ended = yes(get(&view, "done")).then(|| view.clone());
            while let Some(event) = queue.pop_front() {
                show_event(context, &event);
                // A question of a sign-in that is over is not asked.
                if get(&event, "type") != Some(&json!("prompt")) || ended.is_some() {
                    continue;
                }
                // The session is read as the question is put, and what that read brings is dropped, as the command's own
                // race over the question and the session does when the answer comes first.
                if !context.stdin.is_tty() || context.json {
                    poll(context, after, &watch)?;
                }
                let Some(line) = sign_in_line(context, &event)? else {
                    cancel(context);
                    return Err(CliError::exit(
                        "This sign-in asks for something to be typed, and there is nothing more on standard input. Run it at a terminal, or sign in with --token.",
                        Exit::FAILED,
                        Some("NEEDS_INPUT"),
                    ));
                };
                // A line that is turned away is explained, and the same question is asked again: nothing else would ask it.
                if let Err(error) = context.call(&format!("{calls}.input"), [session.clone(), json!(line)]) {
                    context.note(&shown_text(&error.message));
                    queue.push_front(event);
                }
            }
            if let Some(ended) = ended {
                if yes(get(&ended, "error")) {
                    return Err(CliError::exit(safe(get(&ended, "error")), Exit::FAILED, Some("SIGN_IN_FAILED")));
                }
                return Ok(get(&ended, "result").cloned());
            }
            view = poll(context, after, &watch)?;
        }
    };
    let outcome = run(context, &mut after, &mut poll);
    // A person who stops at a question (Ctrl-C) ends the sign-in too: it is not left open with nobody to answer it.
    if outcome.as_ref().is_err_and(|error| error.is("CANCELLED")) {
        cancel(context);
    }
    outcome
}

fn providers_login(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Name the provider (see `botkins providers list`)."));
    }
    let id = context.args[0].clone();
    let service = context.opt("service").map(str::to_owned);
    let method = context.opt("method").map(str::to_owned);
    let with_key = |context: &mut Context| -> Result<i32> {
        // Asked before the token is typed, so that nobody types a token that is then not used.
        let listed = context.call("providers.list", [])?;
        let listed = items(Some(&listed)).iter().find(|entry| get(entry, "id").and_then(Value::as_str) == Some(id.as_str())).cloned();
        let kept = listed.as_ref().is_some_and(|listed| yes(get(listed, "token")));
        if kept {
            context.err(&format!("A new token replaces the token that Botkins keeps for {}. The old token is lost and cannot be got back.", shown_text(&id)));
            if !confirm(context, &format!("Replace the token for {}?", shown_text(&id)))? {
                context.note("Not changed.");
                return Ok(Exit::FAILED);
            }
        }
        let token = secret(context, &format!("Token or key for {id} (not shown): "))?;
        let mut request = Map::new();
        request.insert("token".to_owned(), json!(token));
        if let Some(service) = &service {
            request.insert("service".to_owned(), json!(service));
        }
        let mut args = vec![json!(id), Value::Object(request)];
        if kept {
            args.push(json!({ "agreed": true }));
        }
        let result = context.call_with("providers.login", args)?;
        let text = if listed.as_ref().is_some_and(|listed| yes(get(listed, "keyed"))) {
            let name = listed.as_ref().map_or_else(String::new, |listed| shown_text(&show(get(listed, "name"))));
            format!(
                "Key saved.{}",
                if yes(get(&result, "needs")) { format!(" Still missing: {}", show(get(&result, "needs"))) } else { format!(" {name} is ready.") }
            )
        } else {
            signed_in(&result)
        };
        context.print(&result, text);
        Ok(Exit::OK)
    };
    if context.flag("token") {
        return with_key(context);
    }
    let mut request = Map::new();
    if let Some(service) = &service {
        request.insert("service".to_owned(), json!(service));
    }
    if let Some(method) = &method {
        request.insert("method".to_owned(), json!(method));
    }
    let started = match context.call("providers.login", [json!(id), Value::Object(request)]) {
        Ok(started) => started,
        // A provider that answers on a key has no sign-in page: it takes the key, as --token does.
        Err(error) if error.is("NEEDS_KEY") => return with_key(context),
        Err(error) => return Err(error),
    };
    let result = follow_sign_in(context, get(&started, "session").unwrap_or(&Value::Null), "providers.login", None)?;
    let mut done = Map::new();
    done.insert("done".to_owned(), json!(true));
    if let Some(Value::Object(result)) = &result {
        done.extend(result.clone());
    }
    let done = Value::Object(done);
    let text = signed_in(result.as_ref().unwrap_or(&Value::Null));
    context.print(&done, text);
    Ok(Exit::OK)
}

/// "Signed in as ada (plus)."
fn signed_in(result: &Value) -> String {
    format!(
        "Signed in{}{}.",
        if yes(get(result, "account")) { format!(" as {}", show(get(result, "account"))) } else { String::new() },
        if yes(get(result, "plan")) { format!(" ({})", show(get(result, "plan"))) } else { String::new() }
    )
}

fn providers_logout(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Name the provider (see `botkins providers list`)."));
    }
    let id = shown_text(&context.args[0]);
    context.err(&format!("This signs {id} out. The token that Botkins keeps for it and the provider's own sign-in go, and neither can be got back."));
    if !confirm(context, &format!("Sign {id} out?"))? {
        context.note("Not signed out.");
        return Ok(Exit::FAILED);
    }
    let result = context.call("providers.logout", [json!(context.args[0]), json!({ "agreed": true })])?;
    let text = if yes(get(&result, "connected")) {
        "The token Botkins kept is removed, and the provider is still signed in another way (its own sign-in, or this host's environment)."
    } else {
        "Signed out."
    };
    context.print(&result, text);
    Ok(Exit::OK)
}

/// `entry.slice(0, at)` and `entry.slice(at + 1)` of `<id>=<rest>`, when there is an id and a rest.
fn split_pair(entry: &str) -> Option<(&str, &str)> {
    let at = entry.find('=')?;
    (at >= 1 && at != entry.len() - 1).then(|| (&entry[..at], &entry[at + 1..]))
}

fn providers_set(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Name the provider (see `botkins providers list`)."));
    }
    let id = context.args[0].clone();
    let mut patch = Map::new();
    for (option, key) in [("name", "name"), ("endpoint", "endpoint"), ("base-url", "baseUrl")] {
        if let Some(value) = context.opt(option) {
            patch.insert(key.to_owned(), json!(value));
        }
    }
    if let Some(api) = context.opt("api") {
        if !["responses", "completions"].contains(&api) {
            return Err(usage("--api is responses or completions."));
        }
        patch.insert("api".to_owned(), json!(api));
    }
    if let Some(version) = context.opt("api-version") {
        patch.insert("apiVersion".to_owned(), json!(version));
    }
    let given: Vec<String> = context.options.many("model").iter().map(|model| (*model).to_owned()).collect();
    if !given.is_empty() && context.flag("clear-models") {
        return Err(usage("Give --model or --clear-models, not both."));
    }
    let mut names: Vec<(String, String)> = Vec::new();
    for entry in context.options.many("model-name") {
        let Some((key, value)) = split_pair(entry) else { return Err(usage("--model-name is <id>=<name>.")) };
        names.retain(|(held, _)| held != key);
        names.push((key.to_owned(), value.to_owned()));
    }
    let mut efforts: Vec<(String, Vec<String>)> = Vec::new();
    for entry in context.options.many("model-efforts") {
        let Some((key, rest)) = split_pair(entry) else { return Err(usage("--model-efforts is <id>=<low,medium,high>.")) };
        let levels: Vec<String> = rest.split(',').map(|level| js::trim(level).to_lowercase()).filter(|level| !level.is_empty()).collect();
        if levels.is_empty() {
            return Err(usage("--model-efforts needs at least one thinking level: low, medium, high, xhigh, max."));
        }
        efforts.retain(|(held, _)| held != key);
        efforts.push((key.to_owned(), levels));
    }
    if !given.is_empty() {
        let mut models = Vec::new();
        for entry in &given {
            let (model, api) = match entry.find('=') {
                Some(at) => (&entry[..at], Some(&entry[at + 1..])),
                None => (entry.as_str(), None),
            };
            if let Some(api) = api
                && !["responses", "completions", "decisions", "realtime"].contains(&api)
            {
                return Err(usage(format!("A model's api is responses, completions, realtime or decisions: --model {}=realtime.", shown_text(model))));
            }
            let mut one = Map::new();
            one.insert("id".to_owned(), json!(model));
            if let Some((_, name)) = names.iter().find(|(key, _)| key == model) {
                one.insert("name".to_owned(), json!(name));
            }
            if let Some((_, levels)) = efforts.iter().find(|(key, _)| key == model) {
                one.insert("efforts".to_owned(), json!(levels));
            }
            if let Some(api) = api.filter(|api| !api.is_empty()) {
                one.insert("api".to_owned(), json!(api));
            }
            models.push(Value::Object(one));
        }
        let listed = |name: &str| models.iter().any(|model| get(model, "id").and_then(Value::as_str) == Some(name));
        for (name, _) in &names {
            if !listed(name) {
                return Err(usage(format!("--model-name names {}, which no --model gives.", shown_text(name))));
            }
        }
        for (name, _) in &efforts {
            if !listed(name) {
                return Err(usage(format!("--model-efforts names {}, which no --model gives.", shown_text(name))));
            }
        }
        patch.insert("models".to_owned(), Value::Array(models));
    } else if !names.is_empty() {
        return Err(usage("--model-name goes with --model: name the models you list."));
    } else if !efforts.is_empty() {
        return Err(usage("--model-efforts goes with --model: name the models you list."));
    }
    if context.flag("clear-models") {
        patch.insert("clearModels".to_owned(), json!(true));
    }
    if patch.is_empty() {
        return Err(usage("Say what to set: --name, --endpoint, --base-url, --api, --api-version, --model or --clear-models."));
    }
    // A kept key goes to the new address: that is shown and asked first (also with --json, on standard error).
    let to = patch.get("endpoint").or_else(|| patch.get("baseUrl")).and_then(Value::as_str).map(str::to_owned);
    let mut agreed = false;
    if let Some(to) = to.filter(|to| !to.is_empty()) {
        let listed = context.call("providers.list", [])?;
        let now = items(Some(&listed)).iter().find(|entry| get(entry, "id").and_then(Value::as_str) == Some(id.as_str())).cloned();
        let config = now.as_ref().and_then(|now| field(get(now, "keyed"), "config"));
        let old = first(&[field(config, "endpoint"), field(config, "baseUrl")]).filter(|old| yes(Some(old))).map(|old| show(Some(old)));
        let trim_slashes = |text: &str| text.trim_end_matches('/').to_owned();
        let strip = |text: &str, suffix: &str| text.strip_suffix(suffix).unwrap_or(text).to_owned();
        let same =
            old.as_ref().is_some_and(|old| trim_slashes(&strip(old, "/openai/v1")) == trim_slashes(&strip(strip(&to, "/openai/v1/").as_str(), "/openai/v1")));
        if now.as_ref().is_some_and(|now| yes(get(now, "token"))) && !same {
            context.err(&format!(
                "The key that Botkins keeps for {} is sent to the address that is set. This changes it to {}.",
                shown_text(&id),
                shown_text(&to)
            ));
            if !confirm(context, "Send the key to that address?")? {
                context.note("Not changed.");
                return Ok(Exit::FAILED);
            }
            agreed = true;
        }
    }
    let mut args = vec![json!(id), Value::Object(patch)];
    if agreed {
        args.push(json!({ "agreed": true }));
    }
    let result = context.call_with("providers.set", args)?;
    let tail = if yes(get(&result, "needs")) {
        format!(" Still missing: {}", show(get(&result, "needs")))
    } else if yes(get(&result, "connected")) {
        " It is ready.".to_owned()
    } else {
        String::new()
    };
    context.print(&result, format!("{} is set.{tail}", shown_text(&show(get(&result, "name")))));
    Ok(Exit::OK)
}

fn providers_enable(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Name the provider."));
    }
    let done = context.call("providers.enable", [json!(context.args[0]), json!(true)])?;
    context.print(&done, format!("{} is on.", context.args[0]));
    Ok(Exit::OK)
}

fn providers_disable(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Name the provider."));
    }
    let done = context.call("providers.enable", [json!(context.args[0]), json!(false)])?;
    context.print(&done, format!("{} is off.", context.args[0]));
    Ok(Exit::OK)
}

fn providers_services(context: &mut Context) -> Result<i32> {
    if context.args.is_empty() {
        return Err(usage("Name the provider."));
    }
    let list = context.call("providers.services", [json!(context.args[0]), json!(context.args.get(1).cloned().unwrap_or_default())])?;
    context.print_with(&list, |list| {
        let services = items(Some(list));
        if services.is_empty() {
            return "No model service matches.".to_owned();
        }
        let rows: Vec<Vec<String>> = services
            .iter()
            .map(|entry| {
                let ways = items(get(entry, "methods"))
                    .iter()
                    .map(|way| if get(way, "type") == Some(&json!("key")) { "key".to_owned() } else { jsv::cell(first(&[get(way, "id"), get(way, "label")])) })
                    .collect::<Vec<_>>()
                    .join(", ");
                vec![jsv::cell(get(entry, "id")), jsv::cell(get(entry, "name")), (if yes(get(entry, "connected")) { "connected" } else { "" }).to_owned(), ways]
            })
            .collect();
        table(&["ID", "NAME", "STATE", "SIGNS IN WITH"], &rows)
    });
    Ok(Exit::OK)
}

/// `(provider ? provider + "/" : "") + model`.
fn model_ref(model: &Value) -> String {
    format!("{}{}", if yes(get(model, "provider")) { format!("{}/", show(get(model, "provider"))) } else { String::new() }, show(get(model, "model")))
}

/// `ref` and ` · effort` of a model that was set.
fn model_effort(model: &Value) -> String {
    format!("{}{}", model_ref(model), if yes(get(model, "reasoningEffort")) { format!(" · {}", show(get(model, "reasoningEffort"))) } else { String::new() })
}

/// The Router's or a plain model's name, as `--default` and `--chat` show it.
fn router_or_ref(model: &Value) -> String {
    if get(model, "provider") == Some(&json!("botkins-router")) {
        format!("Botkins Router ({})", show_or(get(model, "reasoningEffort"), "balanced"))
    } else {
        model_ref(model)
    }
}

const MODEL_OPTIONS: [&str; 26] = [
    "refresh",
    "provider",
    "model",
    "speed",
    "bot",
    "chat",
    "default",
    "routines",
    "subagents",
    "computer-use",
    "avatar",
    "compaction",
    "upkeep",
    "backup",
    "effort",
    "decision",
    "sensitivity",
    "on",
    "off",
    "add",
    "remove",
    "role",
    "tier",
    "prefer-plan",
    "clear",
    "yes",
];

/// What a model that was set is called, with its words for the case that there is none.
fn default_model_call(context: &mut Context, method: &str, name: &str, ref_option: &str, none: &str, line: &str) -> Result<i32> {
    let value = context.opt(ref_option).map(str::to_owned);
    let cleared = value.as_deref() == Some("none");
    let effort = context.opt("effort").map(str::to_owned);
    if cleared && effort.is_some() {
        return Err(usage("--effort goes with a model, not with none."));
    }
    let model = context.call(
        method,
        [if cleared { Value::Null } else { value.map_or(Value::Null, |value| json!(value)) }, effort.map_or(Value::Null, |effort| json!(effort))],
    )?;
    let text = if yes(Some(&model)) { format!("{line}{}.", model_effort(&model)) } else { none.to_owned() };
    let _ = name;
    context.print(&model, text);
    Ok(Exit::OK)
}

fn models(context: &mut Context) -> Result<i32> {
    let o = |context: &Context, name: &str| context.opt(name).map(str::to_owned);
    let has = |context: &Context, name: &str| context.options.has(name);
    let truthy =
        |context: &Context, name: &str| context.flag(name) || context.opt(name).is_some_and(|text| !text.is_empty()) || context.options.many(name).len() > 1;
    let first_arg = context.args.first().cloned();
    if first_arg.as_deref().is_some_and(|word| !["holds", "decisions", "router"].contains(&word)) {
        return Err(usage("`botkins models` takes options, `holds`, `decisions` or `router`."));
    }
    if context.flag("refresh") || has(context, "provider") {
        if !context.args.is_empty() {
            return Err(usage("--refresh and --provider list models on their own; don't combine them with subcommands."));
        }
        let others = [
            "model",
            "speed",
            "default",
            "routines",
            "subagents",
            "computer-use",
            "avatar",
            "compaction",
            "upkeep",
            "backup",
            "effort",
            "decision",
            "sensitivity",
            "prefer-plan",
            "clear",
        ];
        let truthy_others = ["bot", "chat", "on", "off", "add", "remove", "role", "tier", "yes"];
        if others.iter().any(|name| has(context, name))
            || truthy_others.iter().any(|name| truthy(context, name) || (matches!(*name, "add" | "remove" | "role" | "tier") && has(context, name)))
        {
            return Err(usage("--refresh and --provider list models on their own; don't combine them with other options."));
        }
        if has(context, "provider") && js::trim(&o(context, "provider").unwrap_or_default()).is_empty() {
            return Err(usage("Give a provider id after --provider."));
        }
    }
    if let Some(choice) = o(context, "computer-use") {
        if !context.args.is_empty() || MODEL_OPTIONS.iter().any(|flag| *flag != "computer-use" && *flag != "effort" && has(context, flag)) {
            return Err(usage("Set the Default computer-use model on its own, with an optional --effort."));
        }
        if choice == "list" {
            if has(context, "effort") {
                return Err(usage("--effort goes with a model, not with list."));
            }
            let list = context.call("models", [json!({ "computerUse": true })])?;
            context.print_with(&list, |list| {
                let models = items(Some(list));
                if models.is_empty() {
                    return "No computer-use models available.".to_owned();
                }
                let rows: Vec<Vec<String>> = models
                    .iter()
                    .map(|m| {
                        let screen = if !yes(get(m, "available")) {
                            "Unavailable"
                        } else if yes(get(m, "computerProbe")) {
                            "Checks on connection"
                        } else if yes(get(m, "computerDuplex")) {
                            "Two-way live stream"
                        } else if get(m, "vision") == Some(&json!(false)) {
                            "Standard only"
                        } else if yes(get(m, "vision")) {
                            "Latest frame per request"
                        } else {
                            "Image support unconfirmed"
                        };
                        vec![jsv::cell(get(m, "ref")), screen.to_owned()]
                    })
                    .collect();
                table(&["MODEL", "SCREEN"], &rows)
            });
            return Ok(Exit::OK);
        }
        let cleared = choice == "none";
        let effort = o(context, "effort");
        if cleared && effort.is_some() {
            return Err(usage("--effort goes with a model, not with none."));
        }
        let model =
            context.call("models.computerUse", [if cleared { Value::Null } else { json!(choice) }, effort.map_or(Value::Null, |effort| json!(effort))])?;
        let text = if yes(Some(&model)) {
            format!("The Default computer-use model is {}.", model_effort(&model))
        } else {
            "Computer use follows the current chat's model.".to_owned()
        };
        context.print(&model, text);
        return Ok(Exit::OK);
    }
    if let Some(choice) = o(context, "avatar") {
        if !context.args.is_empty() || MODEL_OPTIONS.iter().any(|flag| *flag != "avatar" && *flag != "effort" && has(context, flag)) {
            return Err(usage("Set the Avatar generation model on its own, with an optional --effort."));
        }
        let cleared = choice == "automatic" || choice == "none";
        let effort = o(context, "effort");
        if cleared && effort.is_some() {
            return Err(usage("--effort goes with a model, not with automatic."));
        }
        let model = context.call("models.avatar", [if cleared { Value::Null } else { json!(choice) }, effort.map_or(Value::Null, |effort| json!(effort))])?;
        let text = if yes(Some(&model)) {
            format!("The Avatar generation model is {}.", model_effort(&model))
        } else {
            "Avatar generation is Automatic: it picks a fast model from your default model's provider.".to_owned()
        };
        context.print(&model, text);
        return Ok(Exit::OK);
    }
    let router_options = ["on", "off", "add", "remove", "role", "tier", "prefer-plan"];
    if first_arg.as_deref() != Some("router") && router_options.iter().any(|name| truthy(context, name) || has(context, name) && !matches!(*name, "on" | "off"))
    {
        return Err(usage("--on, --off, --add, --remove, --role, --tier and --prefer-plan go with `botkins models router`."));
    }
    if first_arg.as_deref() == Some("router") {
        if context.flag("on") && context.flag("off") {
            return Err(usage("Choose --on or --off."));
        }
        let prefer = o(context, "prefer-plan");
        if prefer.as_deref().is_some_and(|prefer| !["yes", "no"].contains(&prefer)) {
            return Err(usage("--prefer-plan is yes or no."));
        }
        let mut tier = Map::new();
        for each in context.options.many("tier") {
            let at = each.rfind('=');
            match at {
                Some(at) if at >= 1 && ROUTER_ROLES.contains(&&each[at + 1..]) => {
                    tier.insert(each[..at].to_owned(), json!(&each[at + 1..]));
                }
                _ => return Err(usage("Give --tier as provider/model=fast, balanced, frontier or reviewer.")),
            }
        }
        let roles = router_roles(&context.options.many("role"))?;
        for reference in roles.keys() {
            if tier.contains_key(reference) {
                return Err(usage(format!("Give {reference} its roles with --role or --tier, not both.")));
            }
        }
        let mut patch = Map::new();
        if context.flag("on") {
            patch.insert("enabled".to_owned(), json!(true));
        }
        if context.flag("off") {
            patch.insert("enabled".to_owned(), json!(false));
        }
        for key in ["add", "remove"] {
            let list = context.options.many(key);
            if !list.is_empty() {
                patch.insert(key.to_owned(), json!(list));
            }
        }
        if !tier.is_empty() {
            patch.insert("tier".to_owned(), Value::Object(tier));
        }
        if !roles.is_empty() {
            patch.insert("roles".to_owned(), Value::Object(roles));
        }
        if let Some(prefer) = prefer {
            patch.insert("preferPlan".to_owned(), json!(prefer == "yes"));
        }
        let router = context.call("models.router", [if patch.is_empty() { Value::Null } else { Value::Object(patch) }])?;
        context.print_with(&router, |r| {
            let enabled = yes(get(r, "enabled"));
            let pool = items(get(r, "pool"));
            let mut lines = vec![
                format!(
                    "Botkins Router is {}{}. Levels: lite, balanced, ultra (choose with --default router --effort <level>, or --chat <id> --model router --effort <level>).",
                    if enabled { "on" } else { "off" },
                    if yes(get(r, "ready")) { "" } else if enabled { " (no pool models yet)" } else { "" }
                ),
                match get(r, "decisionModel").filter(|model| yes(Some(model))) {
                    Some(model) => format!("Decision model: {}/{}.", show(get(model, "provider")), show(get(model, "model"))),
                    None => "No Decision model: routed turns stay on their sticky model. Set one with --decision.".to_owned(),
                },
                format!("Prefer plan models on a tie: {}.", if yes(get(r, "preferPlan")) { "yes" } else { "no" }),
            ];
            if pool.is_empty() {
                lines.push("The pool is empty. Add models with --add <provider/model>.".to_owned());
            } else {
                let rows: Vec<Vec<String>> = pool
                    .iter()
                    .map(|e| {
                        let roles = if jsv::filled(get(e, "roles")) { jsv::join(items(get(e, "roles")), ", ") } else { jsv::join(&[get(e, "tier").cloned().unwrap_or(Value::Null)], ", ") };
                        vec![format!("{}/{}", show(get(e, "provider")), show(get(e, "model"))), roles]
                    })
                    .collect();
                lines.push(table(&["POOL MODEL", "ROLES"], &rows));
            }
            lines.join("\n")
        });
        return Ok(Exit::OK);
    }
    if first_arg.as_deref() == Some("decisions") {
        let list = context.call("models.decisions", [])?;
        context.print_with(&list, |list| {
            let models = items(Some(list));
            if models.is_empty() {
                return "No decision models. Switch on OpenRouter, Azure Foundry or an OpenAI endpoint in `botkins providers list`.".to_owned();
            }
            let rows: Vec<Vec<String>> = models
                .iter()
                .map(|m| vec![format!("{}/{}", show(get(m, "provider")), show(get(m, "model"))), jsv::cell(get(m, "name")), jsv::cell(get(m, "providerName"))])
                .collect();
            table(&["DECISION MODEL", "NAME", "PROVIDER"], &rows)
        });
        return Ok(Exit::OK);
    }
    if has(context, "decision") || has(context, "sensitivity") {
        // --sensitivity alone keeps the model (an undefined ref reads it).
        let decision = o(context, "decision");
        let cleared = decision.as_deref() == Some("none");
        let r = context.call(
            "models.decision",
            [
                if cleared { Value::Null } else { decision.map_or(Value::Null, |decision| json!(decision)) },
                o(context, "sensitivity").map_or(Value::Null, |level| json!(level)),
            ],
        )?;
        let text = match get(&r, "model").filter(|model| yes(Some(model))) {
            Some(model) => format!(
                "The Decision model is {}/{} ({}). Projects with a coordinator route with it.",
                show(get(model, "provider")),
                show(get(model, "model")),
                show(get(&r, "sensitivity"))
            ),
            None => "No Decision model is set: project messages go to the coordinator, as before.".to_owned(),
        };
        context.print(&r, text);
        return Ok(Exit::OK);
    }
    if first_arg.as_deref() != Some("holds") && (has(context, "clear") || context.flag("yes")) {
        return Err(usage("--clear and --yes go with `botkins models holds`."));
    }
    if first_arg.as_deref() == Some("holds") {
        if let Some(clear) = o(context, "clear") {
            if !confirm(context, &format!("Clear the hold {clear}? The next turn tries that model again."))? {
                return Ok(Exit::FAILED);
            }
            let left = context.call("models.holds.clear", [json!(clear)])?;
            let count = jsv::length(Some(&left));
            context.print(&left, format!("Cleared. {}", if count > 0 { format!("{count} still on hold.") } else { "Nothing is on hold.".to_owned() }));
            return Ok(Exit::OK);
        }
        let holds = context.call("models.holds", [])?;
        context.print_with(&holds, |holds| {
            let list = items(Some(holds));
            if list.is_empty() {
                return "Nothing is on hold.".to_owned();
            }
            let rows: Vec<Vec<String>> = list
                .iter()
                .map(|hold| {
                    let kind = if get(hold, "kind") == Some(&json!("quota")) {
                        "usage limit".to_owned()
                    } else {
                        format!("signed out{}", if yes(get(hold, "stretched")) { " (again)" } else { "" })
                    };
                    vec![
                        jsv::cell(get(hold, "key")),
                        kind,
                        datefmt::date_time_of(get(hold, "until")),
                        js::head(&show_or(get(hold, "reason"), ""), 60).to_owned(),
                    ]
                })
                .collect();
            table(&["HOLD", "KIND", "UNTIL", "REASON"], &rows)
        });
        return Ok(Exit::OK);
    }
    if let Some(model) = o(context, "model") {
        if !truthy(context, "chat")
            || truthy(context, "bot")
            || truthy(context, "speed")
            || truthy(context, "default")
            || truthy(context, "routines")
            || truthy(context, "subagents")
            || truthy(context, "compaction")
            || truthy(context, "upkeep")
            || has(context, "backup")
            || (model == "inherit" && truthy(context, "effort"))
        {
            return Err(usage("Choose --chat and --model, with an optional --effort for a model."));
        }
        let chosen =
            context.call("models.chat", [json!(o(context, "chat")), json!(model), o(context, "effort").map_or(Value::Null, |effort| json!(effort))])?;
        context.print(&chosen, format!("Chat model: {}.", router_or_ref(&chosen)));
        return Ok(Exit::OK);
    }
    if let Some(speed) = o(context, "speed") {
        if truthy(context, "default")
            || truthy(context, "routines")
            || truthy(context, "subagents")
            || truthy(context, "compaction")
            || truthy(context, "upkeep")
            || has(context, "backup")
            || truthy(context, "effort")
            || (truthy(context, "bot") && truthy(context, "chat"))
        {
            return Err(usage("Set speed separately, for one scope at a time."));
        }
        if !["inherit", "off", "fast", "ultrafast"].contains(&speed.as_str()) || (speed == "inherit" && !truthy(context, "bot") && !truthy(context, "chat")) {
            return Err(usage("Choose off, fast, ultrafast, or inherit for a bot or chat."));
        }
        let (scope, target) = if truthy(context, "bot") {
            ("bot", o(context, "bot"))
        } else if truthy(context, "chat") {
            ("chat", o(context, "chat"))
        } else {
            ("global", None)
        };
        let done = context.call("models.speed", [json!(scope), target.map_or(Value::Null, |target| json!(target)), json!(speed)])?;
        context.print(&done, format!("Saved {scope} fast mode ({speed})."));
        return Ok(Exit::OK);
    }
    if let Some(backup) = o(context, "backup") {
        if truthy(context, "chat")
            || truthy(context, "default")
            || truthy(context, "routines")
            || truthy(context, "subagents")
            || truthy(context, "compaction")
            || truthy(context, "upkeep")
        {
            return Err(usage("Set the Backup model on its own, with an optional --bot and --effort."));
        }
        let cleared = backup == "none";
        let effort = o(context, "effort");
        if cleared && effort.is_some() {
            return Err(usage("--effort goes with a model, not with none."));
        }
        let bot = o(context, "bot");
        let model = context.call(
            "models.backup",
            [
                if cleared { Value::Null } else { json!(backup) },
                effort.map_or(Value::Null, |effort| json!(effort)),
                bot.as_ref().map_or(Value::Null, |bot| json!(bot)),
            ],
        )?;
        let text = if yes(Some(&model)) {
            format!(
                "{}{}.",
                match bot.as_deref().filter(|bot| !bot.is_empty()) {
                    Some(bot) => format!("{bot}'s backup model is "),
                    None => "The Backup model is ".to_owned(),
                },
                model_effort(&model)
            )
        } else if let Some(bot) = bot.as_deref().filter(|bot| !bot.is_empty()) {
            format!("{bot} has no backup model of its own: it uses the Backup model in Settings, if one is set.")
        } else {
            "No Backup model is set: a turn whose model can't answer ends and says why.".to_owned()
        };
        context.print(&model, text);
        return Ok(Exit::OK);
    }
    if truthy(context, "bot") || truthy(context, "chat") {
        return Err(usage("--bot and --chat go with --speed or --backup."));
    }
    if ["routines", "subagents", "compaction", "upkeep"].iter().filter(|name| has(context, name)).count() > 1 {
        return Err(usage("Set the routines, subagents, compaction, and upkeep defaults one at a time."));
    }
    let default = o(context, "default");
    if has(context, "effort")
        && !["routines", "subagents", "compaction", "upkeep"].iter().any(|name| has(context, name))
        && default.as_deref() != Some("router")
        && default.as_deref() != Some("botkins-router/router")
    {
        return Err(usage(
            "--effort goes with --routines, --subagents, --compaction or --upkeep <provider/model> (or --default router for a Botkins Router level).",
        ));
    }
    if has(context, "upkeep") {
        return default_model_call(
            context,
            "models.upkeep",
            "upkeep",
            "upkeep",
            "Upkeep has no default model of its own: each pass uses a cheap model for its bot.",
            "The Default upkeep model is ",
        );
    }
    if has(context, "compaction") {
        return default_model_call(
            context,
            "models.compaction",
            "compaction",
            "compaction",
            "Compaction has no default model of its own: it uses the chat's model.",
            "The Default compaction model is ",
        );
    }
    if has(context, "subagents") {
        return default_model_call(
            context,
            "models.subagents",
            "subagents",
            "subagents",
            "Subagents have no default model of their own: they use the model their bot names, else their parent chat's model.",
            "The Default subagents model is ",
        );
    }
    if has(context, "routines") {
        return default_model_call(
            context,
            "models.routines",
            "routines",
            "routines",
            "Routines have no default model of their own: they use their bot's model, else the default model.",
            "The Default routines model is ",
        );
    }
    if let Some(default) = default {
        let model = context.call("models.default", [json!(default), o(context, "effort").map_or(Value::Null, |effort| json!(effort))])?;
        context.print(&model, format!("The default model is {}.", router_or_ref(&model)));
        return Ok(Exit::OK);
    }
    let list_options = if context.flag("refresh") || has(context, "provider") {
        let mut request = Map::new();
        if context.flag("refresh") {
            request.insert("refresh".to_owned(), json!(true));
        }
        if let Some(provider) = o(context, "provider") {
            request.insert("provider".to_owned(), json!(js::trim(&provider)));
        }
        Some(Value::Object(request))
    } else {
        None
    };
    let list = match list_options {
        Some(request) => context.call("models", [request])?,
        None => context.call("models", [])?,
    };
    let provider = o(context, "provider").filter(|provider| !provider.is_empty());
    context.print_with(&list, |rows| {
        let models = items(Some(rows));
        if models.is_empty() {
            return match &provider {
                Some(provider) => format!("No models from {}. Check `botkins providers list`.", js::trim(provider)),
                None => "No provider is signed in, so there are no models. See `botkins providers list`.".to_owned(),
            };
        }
        let table_rows: Vec<Vec<String>> = models
            .iter()
            .map(|model| {
                let mut marks = Vec::new();
                if yes(get(model, "recommended")) {
                    marks.push("recommended");
                }
                if !yes(get(model, "available")) {
                    marks.push("unavailable");
                }
                if yes(get(model, "supplemental")) {
                    marks.push("access unverified");
                }
                vec![
                    jsv::cell(get(model, "ref")),
                    jsv::cell(get(model, "name")),
                    format!(
                        "{}{}",
                        jsv::cell(get(model, "providerName")),
                        if yes(get(model, "group")) { format!(" › {}", show(get(model, "group"))) } else { String::new() }
                    ),
                    marks.join(", "),
                ]
            })
            .collect();
        table(&["MODEL", "NAME", "PROVIDER", ""], &table_rows)
    });
    Ok(Exit::OK)
}

/// What came of one message: the reply, how the turn ended, and why when it did not end well.
struct Turn {
    reply: String,
    status: String,
    detail: Option<Value>,
    request: Option<Value>,
}

impl Turn {
    fn plain(status: &str) -> Self {
        Self { reply: String::new(), status: status.to_owned(), detail: None, request: None }
    }

    fn value(&self) -> Map {
        let mut out = Map::new();
        out.insert("reply".to_owned(), json!(self.reply));
        out.insert("status".to_owned(), json!(self.status));
        if let Some(request) = &self.request {
            out.insert("requestId".to_owned(), request.clone());
        }
        if let Some(detail) = &self.detail {
            out.insert("detail".to_owned(), detail.clone());
        }
        out
    }
}

/// Sends one message and shows the reply as it comes. A bot that asks for an approval or an answer is answered at the
/// terminal, or refused when there is none. `watch` is the Ctrl-C that stops the reply.
fn turn(context: &mut Context, chat_id: &Value, message: &str, live: bool, typed: bool, watch: Option<&Interrupt>) -> Result<Turn> {
    // A message that is a script command runs a script on this computer with the words after its name. A message that a person
    // typed at the prompt is theirs; one that came on the command line (-m) is shown first, and the person says yes (or --yes does).
    let script = context.call("chat.scriptCommand", [chat_id.clone(), json!(message)])?;
    let script = yes(Some(&script)).then_some(script);
    // With an agent identity set here, a script command is refused before anyone is asked: the service would refuse it after
    // the yes anyway (IDENTITY_SCRIPT_COMMAND), so the question is moot.
    if let Some(script) = &script
        && !context.flag("no-identity")
    {
        let identity = context.call("identity.get", [])?;
        if let Some(identity) = field(Some(&identity), "identity").filter(|identity| yes(get(identity, "name"))) {
            return Err(CliError::exit(
                format!(
                    "/{} is a script command, and this message would go out as {}, the agent identity set here. A message from an agent never runs a script, so nothing was sent. Send it with --no-identity to run it as yourself.",
                    shown_text(&show(get(script, "name"))),
                    shown_text(&show(get(identity, "name")))
                ),
                Exit::FAILED,
                Some("IDENTITY_SCRIPT_COMMAND"),
            ));
        }
    }
    if let (Some(script), false) = (&script, typed) {
        let name = shown_text(&show(get(script, "name")));
        let lead = match get(script, "via").filter(|via| yes(Some(via))) {
            Some(via) => format!(
                "This sets up /{} to run the script command /{name} again and again, on this computer, with your account's access, and no model.\n",
                shown_text(&show(Some(via)))
            ),
            None => format!("This runs the script command /{name} on this computer, with your account's access, and no model.\n"),
        };
        let words = if yes(get(script, "args")) { js::quoted(&shown_text(&show(get(script, "args")))) } else { "none".to_owned() };
        context.stderr.write(&format!(
            "{lead}The words it gets (in $BOTKINS_ARGS and on standard input): {words}\nSee its script with `botkins skills show {}`.\n",
            shell_word(&show(get(script, "name")), "<the command>")
        ));
        if !confirm(context, &format!("Run /{name}?"))? {
            context.note("Nothing was sent.");
            return Ok(Turn::plain("Declined"));
        }
    }
    // The mark the service reads: a yes to a script command, and --no-identity, which sends this message as the person while an
    // agent identity is set here. With neither to say, no mark is given at all. A hook that sends a message passes on its run's
    // token, so the turn it starts doesn't run that hook again.
    let chain = context
        .env
        .get("BOTKINS_HOOK_CHAIN")
        .filter(|chain| chain.len() == 36 && chain.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase() || b == b'-'))
        .map(str::to_owned);
    let mut mark = Map::new();
    if script.is_some() {
        mark.insert("agreed".to_owned(), json!(true));
    }
    if context.flag("no-identity") {
        mark.insert("noIdentity".to_owned(), json!(true));
    }
    if let Some(chain) = chain {
        mark.insert("hookChain".to_owned(), json!(chain));
    }
    let mut args = vec![chat_id.clone(), json!(message)];
    if !mark.is_empty() {
        args.push(Value::Object(mark));
    }
    let sent = context.call_with("chat.send", args)?;
    let external = field(get(&sent, "from"), "kind") == Some(&json!("agent"));
    let compact = !external && Regex::new(r"(?i)^/compact(?:\s|$)").map_err(|error| CliError::new(error.to_string()))?.is_match(js::trim(message));
    let mut printed = String::new();
    let mut seen: Option<Value> = None;
    let mut answered: BTreeSet<String> = BTreeSet::new();
    loop {
        let mut options = Map::new();
        options.insert("after".to_owned(), json::number(jsv::number(get(&sent, "after")) + 1.0));
        options.insert("wait".to_owned(), json!(seen.is_some()));
        if let Some(seen) = &seen {
            options.insert("seen".to_owned(), seen.clone());
        }
        if let Some(id) = get(&sent, "clientMessageId").filter(|id| yes(Some(id))) {
            options.insert("clientMessageId".to_owned(), id.clone());
        }
        let view = context.call("chat.read", [chat_id.clone(), Value::Object(options)])?;
        if watch.is_some_and(Interrupt::taken) {
            let _ = context.call("chat.stop", [chat_id.clone()]);
        }
        seen = get(&view, "seen").cloned();
        // Older services deliver an append-only stream. Current previews may be replaced by a correction,
        // become a progress update, or disappear on Stop. Only a live view can retract those bytes.
        if live && yes(get(&view, "working")) && yes(get(&view, "stream")) && !yes(get(&view, "provisional")) {
            let text = show(get(&view, "stream"));
            // A reply can hold several messages (a line before a tool call, another after): the live text starts over.
            if !text.starts_with(&printed) {
                if !printed.is_empty() && !printed.ends_with('\n') {
                    context.stdout.write("\n");
                }
                printed.clear();
            }
            let rest = text[printed.len()..].to_owned();
            context.stdout.write(&rest);
            printed = text;
        }
        if let Some(request) = get(&view, "request").filter(|request| yes(Some(request))) {
            let id = show(get(request, "id"));
            if !answered.contains(&id) {
                answered.insert(id.clone());
                if live && !printed.is_empty() && !printed.ends_with('\n') {
                    context.stdout.write("\n");
                }
                printed.clear();
                let worker = worker_label(request);
                let app = yes(get(request, "appOnly"));
                if app || (worker.is_some() && (!context.stdin.is_tty() || context.json || external || yes(get(request, "external")))) {
                    let command = match get(request, "kind").and_then(Value::as_str) {
                        Some("permission") if !app => Some("approve"),
                        Some("question") if !app => Some("answer"),
                        _ => None,
                    };
                    let detail = command.map_or_else(
                        || "Open the complete request in Botkins to respond.".to_owned(),
                        |command| format!("A worker is waiting. At a terminal, use botkins chats {command} {}.", shown_text(&id)),
                    );
                    if live {
                        context.note(&detail);
                    }
                    return Ok(Turn {
                        reply: String::new(),
                        status: "Needs you".to_owned(),
                        detail: Some(json!(detail)),
                        request: get(request, "id").cloned(),
                    });
                }
                if let Some(group) = get(request, "group").filter(|group| yes(Some(group))) {
                    let group_items = items(get(group, "items"));
                    let pending = Turn {
                        reply: String::new(),
                        status: "Needs you".to_owned(),
                        detail: Some(json!("Open the complete group in Botkins to respond.")),
                        request: Some(get(request, "id").cloned().unwrap_or(Value::Null)),
                    };
                    if !context.stdin.is_tty()
                        || context.json
                        || external
                        || yes(get(request, "external"))
                        || group_items.iter().any(|item| yes(get(item, "questions")) || yes(get(item, "review")))
                    {
                        return Ok(pending);
                    }
                    let mut responses = Vec::new();
                    for item in group_items {
                        let request_id = get(item, "id").cloned().unwrap_or(Value::Null);
                        if get(item, "kind") == Some(&json!("permission")) {
                            let detail = ["preview", "detail", "cwd", "reason", "changes"]
                                .iter()
                                .filter_map(|key| get(item, key))
                                .filter(|value| yes(Some(value)))
                                .map(|value| show(Some(value)))
                                .collect::<Vec<_>>()
                                .join("\n");
                            let mut with = item.as_object().cloned().unwrap_or_default();
                            with.insert("detail".to_owned(), json!(detail));
                            let action = crate::commands::workspace::approval_action(context, &Value::Object(with))?;
                            responses.push(json!({ "requestId": request_id, "action": action }));
                        } else {
                            let mut prompt = vec![get(item, "title"), get(item, "summary")]
                                .into_iter()
                                .flatten()
                                .filter(|value| yes(Some(value)))
                                .map(|value| shown_text(&show(Some(value))))
                                .collect::<Vec<_>>();
                            prompt.extend(items(get(item, "choices")).iter().map(|choice| shown_text(&show(Some(choice)))));
                            let value = ask(context, &format!("{}\n> ", prompt.join("\n")), false)?;
                            let value = js::trim(&value).to_owned();
                            if value.is_empty()
                                || (!yes(get(item, "freeform")) && !items(get(item, "choices")).iter().any(|choice| choice.as_str() == Some(value.as_str())))
                            {
                                return Ok(pending);
                            }
                            responses.push(json!({ "requestId": request_id, "action": "answer", "value": value }));
                        }
                    }
                    let reply = ask(context, &format!("Send all {} responses? [y/N] ", responses.len()), false)?;
                    if !YES_WORD.is_match(js::trim(&reply)) {
                        return Ok(pending);
                    }
                    let submission = crate::commands::credentials::random_uuid();
                    context.call(
                        "chat.respond",
                        [
                            get(request, "id").cloned().unwrap_or(Value::Null),
                            json!({ "action": "submitGroup", "groupId": get(group, "groupId").cloned().unwrap_or(Value::Null), "revision": get(group, "revision").cloned().unwrap_or(Value::Null), "submissionId": submission, "responses": responses }),
                            json!({ "agreed": true }),
                        ],
                    )?;
                    continue;
                }
                let answer: Value;
                if get(request, "kind") == Some(&json!("permission")) {
                    // Never approve or deny on an agent's behalf, including when a different turn is ahead in the queue.
                    if external || yes(get(request, "external")) {
                        let detail = format!(
                            "A permission request is still pending. Review it in the app, on a phone or with `botkins chats approve {}` at a terminal.",
                            shown_text(&show(get(request, "id")))
                        );
                        if live {
                            context.note(&detail);
                        }
                        return Ok(Turn {
                            reply: String::new(),
                            status: "Needs you".to_owned(),
                            detail: Some(json!(detail)),
                            request: Some(get(request, "id").cloned().unwrap_or(Value::Null)),
                        });
                    }
                    answer = json!({ "action": crate::commands::workspace::approval_action(context, request)? });
                } else if worker.is_some() && get(request, "kind").and_then(Value::as_str) == Some("question") {
                    answer = question_answer(context, request)?;
                } else if !context.stdin.is_tty() || context.json {
                    // Nobody to ask: a question is left unanswered.
                    answer = json!({ "action": "cancel" });
                    context.note(&format!("The bot asked: {} (left unanswered: there is no terminal to ask at).", shown_text(&show(get(request, "title")))));
                } else {
                    let question = format!("{}\n> ", context.color.yellow(&shown_text(&show(get(request, "title")))));
                    let value = ask(context, &question, false)?;
                    let value = js::trim(&value).to_owned();
                    answer = if value.is_empty() { json!({ "action": "cancel" }) } else { json!({ "action": "answer", "value": value }) };
                }
                // A yes carries the mark `{ agreed: true }`, which the service needs: it is given only after the person said yes at the terminal.
                let action = get(&answer, "action").and_then(Value::as_str).unwrap_or("");
                let mut args = vec![get(request, "id").cloned().unwrap_or(Value::Null), answer.clone()];
                if ["approve", "today", "remember"].contains(&action) {
                    let mut mark = Map::new();
                    mark.insert("agreed".to_owned(), json!(true));
                    if yes(get(request, "review")) {
                        mark.insert("reviewed".to_owned(), json!(true));
                    }
                    args.push(Value::Object(mark));
                }
                if let Err(error) = context.call_with("chat.respond", args) {
                    context.note(&error.message);
                }
                continue;
            }
        }
        if !yes(get(&view, "working")) {
            if compact {
                if field(get(&view, "compaction"), "status") == Some(&json!("failed")) {
                    let error = field(get(&view, "compaction"), "error")
                        .filter(|error| yes(Some(error)))
                        .map_or_else(|| "Compaction could not be completed.".to_owned(), |error| show(Some(error)));
                    if live {
                        context.note(&context.color.red(&format!("Compaction could not be completed: {error}")));
                    }
                    return Ok(Turn { reply: String::new(), status: "Needs you".to_owned(), detail: Some(json!(error)), request: None });
                }
                if live {
                    context.stdout.write("Compacted!\n");
                }
                return Ok(Turn::plain("Completed"));
            }
            let replies: Vec<&Value> = items(get(&view, "messages"))
                .iter()
                .filter(|entry| matches!(get(entry, "role").and_then(Value::as_str), Some("assistant" | "command")) && yes(get(entry, "text")))
                .collect();
            let reply = replies.iter().map(|entry| show(get(entry, "text"))).collect::<Vec<_>>().join("\n\n");
            let status = first(&[field(get(&view, "run"), "status")]).map_or_else(|| "Completed".to_owned(), |status| show(Some(status)));
            let detail = field(get(&view, "run"), "detail").filter(|detail| yes(Some(detail)));
            if live {
                // Plain output must include the same ordered parts as JSON, even if the first read was the last.
                if let Some(rest) = reply.strip_prefix(&printed) {
                    context.stdout.write(rest);
                } else if !reply.is_empty() && js::trim(&reply) != js::trim(&printed) {
                    if !printed.ends_with('\n') {
                        context.stdout.write("\n");
                    }
                    context.stdout.write(&reply);
                }
                context.stdout.write("\n");
                if status != "Completed" {
                    let why = detail.map_or_else(String::new, |detail| format!(": {}", show(Some(detail))));
                    context.note(&context.color.red(&format!("{status}{why}")));
                }
            }
            let detail = if status != "Completed" { detail.cloned() } else { None };
            return Ok(Turn { reply, status, detail, request: None });
        }
    }
}

fn chat(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Name the bot (its name or id)."));
    }
    if context.opt("chat").is_some_and(|chat| !chat.is_empty()) && context.flag("new") {
        return Err(usage("Choose --chat or --new."));
    }
    let opened = match context.opt("chat").filter(|chat| !chat.is_empty()) {
        Some(chat) => json!({ "chatId": chat, "bot": { "name": context.args[0] } }),
        None => context.call(if context.flag("new") { "chat.open" } else { "chat.main" }, [json!(context.args[0])])?,
    };
    let chat_id = get(&opened, "chatId").cloned().unwrap_or(Value::Null);
    if let Some(message) = context.opt("message").map(str::to_owned) {
        let message = if message == "-" { read_all(context)? } else { message };
        let result = turn(context, &chat_id, &message, !context.json, false, None)?;
        if context.json {
            let mut out = Map::new();
            out.insert("chatId".to_owned(), chat_id.clone());
            out.extend(result.value());
            context.print(&Value::Object(out), "");
        }
        return Ok(if result.status == "Completed" { Exit::OK } else { Exit::FAILED });
    }
    if !context.stdin.is_tty() || context.json {
        return Err(usage("A chat needs a terminal. To send one message, use -m."));
    }
    let name = show(field(get(&opened, "bot"), "name").or(None));
    context.note(&context.color.dim(&format!("Chat with {name} ({}). Ctrl-D or /quit leaves.", show(Some(&chat_id)))));
    let quit = Regex::new(r"(?i)^/(quit|exit)$").map_err(|error| CliError::new(error.to_string()))?;
    loop {
        let question = context.color.cyan("you> ");
        let line = match ask(context, &question, false) {
            Ok(line) => line,
            Err(error) if error.is("CANCELLED") => break,
            Err(error) => return Err(error),
        };
        if quit.is_match(js::trim(&line)) {
            break;
        }
        if js::trim(&line).is_empty() {
            continue;
        }
        let prompt = context.color.green(&format!("{name}> "));
        context.stdout.write(&prompt);
        let watch = Interrupt::watch();
        let outcome = turn(context, &chat_id, &line, true, true, Some(&watch));
        drop(watch);
        if let Err(error) = outcome {
            let shown = context.color.red(&error.message);
            context.note(&shown);
        }
    }
    Ok(Exit::OK)
}

fn routines_list(context: &mut Context) -> Result<i32> {
    let list = context.call("routines.list", [context.opt("bot").map_or(Value::Null, |bot| json!(bot))])?;
    context.print_with(&list, |list| {
        let routines = items(Some(list));
        if routines.is_empty() {
            return "There are no routines.".to_owned();
        }
        let rows: Vec<Vec<String>> = routines
            .iter()
            .map(|entry| {
                let state = if yes(get(entry, "running")) {
                    "running"
                } else if yes(get(entry, "finished")) {
                    "finished"
                } else if yes(get(entry, "enabled")) {
                    "on"
                } else {
                    "paused"
                };
                vec![
                    jsv::cell(get(entry, "name")),
                    jsv::cell(get(entry, "bot")),
                    jsv::cell(get(entry, "cadence")),
                    state.to_owned(),
                    if yes(get(entry, "nextRun")) { datefmt::date_time_of(get(entry, "nextRun")) } else { String::new() },
                    jsv::cell(get(entry, "id")),
                ]
            })
            .collect();
        table(&["NAME", "BOT", "WHEN", "STATE", "NEXT RUN", "ID"], &rows)
    });
    Ok(Exit::OK)
}

fn routine_call(context: &mut Context, method: &str) -> Result<Value> {
    if context.args.len() != 1 {
        return Err(usage("Name the routine (its name or id)."));
    }
    context.call(method, [json!(context.args[0])])
}

fn routines_run(context: &mut Context) -> Result<i32> {
    let entry = routine_call(context, "routines.run")?;
    context.print(&entry, format!("{} is running.", show(get(&entry, "name"))));
    Ok(Exit::OK)
}

fn routines_pause(context: &mut Context) -> Result<i32> {
    let entry = routine_call(context, "routines.pause")?;
    context.print(&entry, format!("{} is paused.", show(get(&entry, "name"))));
    Ok(Exit::OK)
}

fn routines_resume(context: &mut Context) -> Result<i32> {
    let entry = routine_call(context, "routines.resume")?;
    let next = if yes(get(&entry, "nextRun")) { format!(", next at {}", datefmt::date_time_of(get(&entry, "nextRun"))) } else { String::new() };
    context.print(&entry, format!("{} is on{next}.", show(get(&entry, "name"))));
    Ok(Exit::OK)
}

/// The text of a plugin or marketplace field: `shownText(entry.name ?? entry.id)`.
fn plugin_name(entry: &Value) -> String {
    shown_text(&show(first(&[get(entry, "name"), get(entry, "id")])))
}

fn plugins_list(context: &mut Context) -> Result<i32> {
    let list = context.call("plugins.list", [])?;
    context.print_with(&list, |list| {
        let plugins = items(Some(list));
        if plugins.is_empty() {
            return "No plugin is installed. See `botkins plugins browse`.".to_owned();
        }
        let rows: Vec<Vec<String>> = plugins
            .iter()
            .map(|entry| {
                let bots = if get(entry, "bots") == Some(&json!("all")) { "all".to_owned() } else { jsv::length(get(entry, "bots")).to_string() };
                vec![
                    plugin_name(entry),
                    shown_text(&show_or(get(entry, "version"), "")),
                    (if get(entry, "enabled") == Some(&json!(false)) { "off" } else { "on" }).to_owned(),
                    bots,
                    shown_text(&show(get(entry, "id"))),
                ]
            })
            .collect();
        table(&["NAME", "VERSION", "STATE", "BOTS", "ID"], &rows)
    });
    Ok(Exit::OK)
}

fn plugins_marketplaces(context: &mut Context) -> Result<i32> {
    let list = context.call("plugins.marketplaces", [])?;
    context.print_with(&list, |list| {
        let entries = items(Some(list));
        if entries.is_empty() {
            return "There are no marketplaces. Add one with `botkins plugins add-marketplace <owner/repo>`.".to_owned();
        }
        let rows: Vec<Vec<String>> = entries
            .iter()
            .map(|entry| {
                vec![plugin_name(entry), shown_text(&show_or(first(&[get(entry, "source"), get(entry, "url")]), "")), shown_text(&show(get(entry, "id")))]
            })
            .collect();
        table(&["NAME", "SOURCE", "ID"], &rows)
    });
    Ok(Exit::OK)
}

fn plugins_refresh(context: &mut Context) -> Result<i32> {
    if !context.args.is_empty() {
        return Err(usage("`botkins plugins refresh` takes no words."));
    }
    let list = context.call("plugins.refresh", [])?;
    context.print_with(&list, |list| {
        let entries = items(Some(list));
        if entries.is_empty() {
            return "There are no marketplaces. Add one with `botkins plugins add-marketplace <owner/repo>`.".to_owned();
        }
        let rows: Vec<Vec<String>> = entries
            .iter()
            .map(|entry| {
                vec![
                    plugin_name(entry),
                    jsv::cell(get(entry, "count")),
                    if yes(get(entry, "error")) { shown_text(&show(get(entry, "error"))) } else { "read".to_owned() },
                ]
            })
            .collect();
        table(&["NAME", "PLUGINS", "STATE"], &rows)
    });
    Ok(Exit::OK)
}

fn plugins_add_marketplace(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Name the marketplace: owner/repo, a git address or a folder."));
    }
    let done = context.call("plugins.addMarketplace", [json!(context.args[0])])?;
    context.print(&done, "Added.");
    Ok(Exit::OK)
}

fn plugins_remove_marketplace(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Name the marketplace by its id (see `botkins plugins marketplaces`)."));
    }
    let done = context.call("plugins.removeMarketplace", [json!(context.args[0])])?;
    context.print(&done, "Removed.");
    Ok(Exit::OK)
}

fn plugins_browse(context: &mut Context) -> Result<i32> {
    let request = match context.args.first().filter(|search| !search.is_empty()) {
        Some(search) => json!({ "query": search }),
        None => json!({}),
    };
    let found = context.call("plugins.browse", [request])?;
    let list: &[Value] = match &found {
        Value::Array(list) => list,
        other => match get(other, "plugins") {
            Some(Value::Array(list)) => list,
            _ => &[],
        },
    };
    // A marketplace's words are from outside, as a plugin's are.
    let text = if list.is_empty() {
        "Nothing matches.".to_owned()
    } else {
        let rows: Vec<Vec<String>> = list
            .iter()
            .map(|entry| vec![plugin_name(entry), shown_text(js::head(&show_or(get(entry, "description"), ""), 70)), shown_text(&show(get(entry, "id")))])
            .collect();
        table(&["NAME", "ABOUT", "ID"], &rows)
    };
    context.print(&found, text);
    Ok(Exit::OK)
}

fn plugins_install(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Name the plugin by its id (see `botkins plugins browse`)."));
    }
    let done = context.call("plugins.install", [json!(context.args[0])])?;
    context.print(&done, "Installed.");
    Ok(Exit::OK)
}

fn plugins_update(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Name the plugin by its id (see `botkins plugins list`)."));
    }
    let done = context.call("plugins.update", [json!(context.args[0])])?;
    context.print(&done, "Updated.");
    Ok(Exit::OK)
}

fn plugins_enable(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Name the plugin by its id."));
    }
    let done = context.call("plugins.setEnabled", [json!(context.args[0]), json!(true)])?;
    context.print(&done, "On.");
    Ok(Exit::OK)
}

fn plugins_disable(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Name the plugin by its id."));
    }
    let done = context.call("plugins.setEnabled", [json!(context.args[0]), json!(false)])?;
    context.print(&done, "Off.");
    Ok(Exit::OK)
}

fn plugins_uninstall(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Name the plugin by its id."));
    }
    let plugin = context.call("plugins.get", [json!(context.args[0])])?;
    let name = plugin_name(&plugin);
    context.err(&format!("This removes the plugin {name}. Its saved settings and its sign-ins go, and they cannot be got back."));
    if !confirm(context, &format!("Remove the plugin {name}?"))? {
        context.note("Not removed.");
        return Ok(Exit::FAILED);
    }
    let done = context.call("plugins.uninstall", [get(&plugin, "id").cloned().unwrap_or(Value::Null), json!({ "agreed": true })])?;
    context.print(&done, "Removed.");
    Ok(Exit::OK)
}
