//! The commands of `desktop/cli/commands/channels.mjs`.

use crate::args::Opt;
use crate::tree::Node;
use crate::{
    context::Context,
    input::{ask, read_all},
    jsv::{self, field, get, items, show, yes},
    output::{Exit, Result, table, usage},
};
use bk_base::{Map, Value, js, json};

/// The commands of `cli/commands/channels.mjs`.
pub fn commands() -> Vec<(&'static str, Node)> {
    vec![
        ("channels", Node::group("Publish bots to Slack, Telegram, Discord, and iMessage", vec![
                ("list", Node::leaf("List configured channel connections", "botkins channels list", channels_list)),
                ("remote-bots", Node::leaf("List bots on paired remote computers available for iMessage channels", "botkins channels remote-bots", channels_remote_bots)),
                ("add", Node::leaf("Add a channel connection (reads tokens from hidden prompt or stdin)", "botkins channels add <kind> [--label <name>] [--bot <bot>] [--bot-host <host-id>] [--node <host-id>] [--dm <policy>] [--disabled]", channels_add)
                    .options(vec![Opt::text("label", "name", "Display label for this connection"), Opt::text("bot", "bot", "Bot ID or name to bind"), Opt::text("bot-host", "host-id", "Remote computer host ID running the assigned bot (iMessage only)"), Opt::text("node", "host-id", "Node host ID (for iMessage via a Mac node host)"), Opt::text("dm", "policy", "DM policy: pairing (default), allowlist, open, or off"), Opt::flag("disabled", "Create disabled without connecting yet")])
                    .details("Supported kinds: slack, telegram, discord, imessage. Secrets are never accepted as command-line arguments; they are read from a hidden prompt or piped stdin.")),
                ("secret", Node::leaf("Set what makes a Slack or Telegram webhook check who posts (reads it from a hidden prompt or stdin)", "botkins channels secret <channel>", channels_secret)
                    .details("The signing secret of the Slack app, or the secret_token given to Telegram's setWebhook. It is kept in the vault. With it, the webhook refuses posts the service didn't send.")),
                ("remove", Node::leaf("Remove a channel connection and delete its vault tokens", "botkins channels remove <channel>", channels_remove)),
                ("bind", Node::leaf("Bind a channel connection to a local bot (or remote host bot for iMessage)", "botkins channels bind <channel> <bot> [--bot-host <host-id>]", channels_bind)
                    .options(vec![Opt::text("bot-host", "host-id", "Remote computer host ID running the assigned bot (iMessage only)")])),
                ("policy", Node::leaf("Update DM, group, phone notification, tool profile, your own account, or rate-limit policy for a channel", "botkins channels policy <channel> [--dm <policy>] [--groups <on|off>] [--group-mode <mention|all>] [--group-channels <ids>] [--notify-phone <on|off>] [--tools <restricted|standard>] [--your-account <accounts>] [--sender-rate <n>] [--channel-rate <n>] [--daily-cap <n>] [--max-length <n>]", channels_policy)
                    .options(vec![Opt::text("dm", "policy", "DM policy: pairing, allowlist, open, or off"), Opt::text("groups", "on|off", "Enable or disable group messages (off by default)"), Opt::text("group-mode", "mention|all", "When groups are on: mention (default) or all"), Opt::text("group-channels", "ids", "Comma-separated external channel/chat IDs allowed for group replies"), Opt::text("notify-phone", "on|off", "Send phone push notifications for replies on this channel (off by default)"), Opt::text("tools", "restricted|standard", "Tool profile: restricted (default, read-only) or standard (widened)"), Opt::text("your-account", "accounts", "The accounts you write from, comma-separated: their messages follow your approval setting. An empty value removes them."), Opt::text("sender-rate", "n", "Max messages per sender per minute"), Opt::text("channel-rate", "n", "Max messages per connection per minute"), Opt::text("daily-cap", "n", "Daily turn cap before notifying the owner"), Opt::text("max-length", "n", "Max inbound message length in characters")])
                    .details("Your account is the phone number or Apple Account email (iMessage), ID or @username (Telegram), member ID (Slack), or user ID or username (Discord) you write from. Messages from you follow your approval setting on the standard tool profile. On iMessage only iMessages count, not SMS or RCS.")),
                ("pair", Node::group("Inspect or approve pending DM pairing requests", vec![
                    ("list", Node::leaf("List pending pairing codes", "botkins channels pair list [<channel>]", pair_list)),
                    ("approve", Node::leaf("Approve a pending pairing code and allowlist the sender", "botkins channels pair approve <code> [<channel>]", pair_approve)),
                    ("deny", Node::leaf("Deny and discard a pending pairing code", "botkins channels pair deny <code> [<channel>]", pair_deny)),
                ])),
                ("pause", Node::leaf("Pause a channel connection", "botkins channels pause <channel>", channels_pause)),
                ("resume", Node::leaf("Resume a paused channel connection", "botkins channels resume <channel>", channels_resume)),
                ("test", Node::leaf("Verify credentials and connectivity for a channel connection", "botkins channels test <channel>", channels_test)),
                ("destinations", Node::leaf("List the conversations a routine or a workflow may notify", "botkins channels destinations [<channel>]", channels_destinations)
                    .details("A destination is a paired or allowlisted DM, or a group channel the connection listens in. Give one to a routine with `botkins routines edit <routine> --channel <channel>:<conversation>`.")),
                ("logs", Node::leaf("Show metadata-only audit log entries for channels", "botkins channels logs [<channel>] [--limit <n>]", channels_logs)
                    .options(vec![Opt::text("limit", "n", "Maximum number of entries to return (default 50)")])),
            ])),
    ]
}

const KINDS: [&str; 4] = ["slack", "telegram", "discord", "imessage"];
const CHANNEL: &str = "Specify a channel ID or label.";

/// What each kind of channel needs, every one required: the field and the words for it.
fn secret_specs(kind: &str) -> &'static [(&'static str, &'static str)] {
    match kind {
        "slack" => &[("appToken", "App-level token (xapp-...)"), ("botToken", "Bot user OAuth token (xoxb-...)")],
        "telegram" => &[("botToken", "Bot token from @BotFather")],
        "discord" => &[("botToken", "Bot token")],
        _ => &[],
    }
}

/// Reads required secrets for a channel kind from hidden prompts or piped standard input (never the command line).
fn read_secrets(context: &mut Context, kind: &str) -> Result<Map> {
    let specs = secret_specs(kind);
    let mut all = Map::new();
    if specs.is_empty() {
        return Ok(all);
    }
    if context.stdin.is_tty() {
        for (key, label) in specs {
            let value = ask(context, &format!("{label}: "), true)?;
            let trimmed = js::trim(&value);
            if trimmed.is_empty() {
                return Err(usage(format!("{label} is required.")));
            }
            all.insert((*key).to_owned(), json!(trimmed));
        }
        return Ok(all);
    }
    // Piped: a JSON object ({ "botToken": "...", "appToken": "..." }) or one secret per line in the order above.
    let raw = read_all(context)?;
    let raw = js::trim(&raw);
    if raw.is_empty() {
        let keys: Vec<&str> = specs.iter().map(|(key, _)| *key).collect();
        return Err(usage(format!("Provide {} on stdin (JSON object or one token per line).", keys.join(" and "))));
    }
    if raw.starts_with('{') {
        let parsed: Value = js::parse(raw).map_err(|_| usage("Invalid JSON on stdin for channel secrets."))?;
        for (key, _) in specs {
            let value = get(&parsed, key).and_then(Value::as_str).map_or("", js::trim);
            if value.is_empty() {
                return Err(usage(format!("Missing \"{key}\" in stdin JSON.")));
            }
            all.insert((*key).to_owned(), json!(value));
        }
        return Ok(all);
    }
    let lines: Vec<&str> = raw.split('\n').map(js::trim).filter(|line| !line.is_empty()).collect();
    for (index, (key, label)) in specs.iter().enumerate() {
        let Some(value) = lines.get(index) else {
            return Err(usage(format!("Missing {label} (expected line {} on stdin).", index + 1)));
        };
        all.insert((*key).to_owned(), json!(value));
    }
    Ok(all)
}

fn channels_secret(context: &mut Context) -> Result<i32> {
    let Some(channel) = word(context, 0) else { return Err(usage(CHANNEL)) };
    let typed = if context.stdin.is_tty() { ask(context, "Signing secret (Slack) or webhook secret token (Telegram): ", true)? } else { read_all(context)? };
    let secret = js::trim(&typed);
    if secret.is_empty() {
        return Err(usage("Provide the secret on stdin."));
    }
    // The computer keeps the one that fits the channel's kind, and drops the other.
    let updated = context.call("channels.update", [json!(channel), json!({"secrets": {"signingSecret": secret, "webhookSecret": secret}})])?;
    if !items(get(&updated, "configuredSecrets")).iter().any(|key| matches!(key.as_str(), Some("signingSecret" | "webhookSecret"))) {
        return Err(usage("Only a Slack or Telegram channel has a webhook to check."));
    }
    context.print_with(&updated, |updated| format!("Kept in the vault. The webhook of {} now checks who posts.", named(updated)));
    Ok(Exit::OK)
}

fn positive(context: &Context, name: &str) -> Result<Option<f64>> {
    let Some(value) = context.opt(name) else { return Ok(None) };
    let number = js::to_number(&json!(value));
    if !number.is_finite() || number < 1.0 {
        return Err(usage(format!("--{name} must be a positive number.")));
    }
    Ok(Some(number.floor()))
}

/// The value of an option that is on or off; `None` when it is not given.
fn switch(context: &Context, name: &str) -> Result<Option<bool>> {
    let Some(value) = context.opt(name) else { return Ok(None) };
    match value.to_lowercase().as_str() {
        "on" | "true" => Ok(Some(true)),
        "off" | "false" => Ok(Some(false)),
        _ => Err(usage(format!("--{name} must be on or off."))),
    }
}

/// An option's word, when it has one with something in it.
fn given<'a>(context: &'a Context, name: &str) -> Option<&'a str> {
    context.opt(name).filter(|value| !value.is_empty())
}

/// `a || b` as it is written out.
fn either<'a>(a: Option<&'a Value>, b: Option<&'a Value>) -> Option<&'a Value> {
    if yes(a) { a } else { b }
}

/// `value || "-"`.
fn dash(value: &Value, key: &str) -> String {
    let held = get(value, key);
    if yes(held) { show(held) } else { "-".to_owned() }
}

fn word(context: &Context, index: usize) -> Option<String> {
    context.args.get(index).filter(|word| !word.is_empty()).cloned()
}

fn nullable(context: &Context, index: usize) -> Value {
    context.args.get(index).map_or(Value::Null, |word| json!(word))
}

fn cell(value: &Value, key: &str) -> String {
    jsv::cell(get(value, key))
}

fn text(value: &Value, key: &str) -> String {
    show(get(value, key))
}

fn named(channel: &Value) -> String {
    format!("\"{}\" ({})", text(channel, "label"), text(channel, "id"))
}

fn state_of(channel: &Value, otherwise: &str) -> String {
    jsv::show_or(field(get(channel, "status"), "state"), otherwise)
}

fn channels_list(context: &mut Context) -> Result<i32> {
    let list = context.call("channels.list", [])?;
    context.print_with(&list, |list| {
        let channels = items(Some(list));
        if channels.is_empty() {
            return "No channels configured. Run `botkins channels add <kind> --bot <bot>` to add one.".to_owned();
        }
        let rows: Vec<Vec<String>> = channels
            .iter()
            .map(|channel| {
                let bot = if yes(get(channel, "botHostId")) {
                    format!(
                        "{} @ {}",
                        show(either(get(channel, "botName"), get(channel, "botId"))),
                        show(either(get(channel, "botHostName"), get(channel, "botHostId")))
                    )
                } else {
                    dash(channel, "botId")
                };
                let held = field(get(channel, "status"), "state");
                let state = if yes(held) {
                    show(held)
                } else if yes(get(channel, "paused")) {
                    "paused".to_owned()
                } else if yes(get(channel, "enabled")) {
                    "disconnected".to_owned()
                } else {
                    "disabled".to_owned()
                };
                let policy = get(channel, "policy");
                let dm = field(policy, "dm");
                let groups = field(policy, "groups");
                vec![
                    cell(channel, "id"),
                    cell(channel, "kind"),
                    cell(channel, "label"),
                    bot,
                    state,
                    if yes(dm) { show(dm) } else { "pairing".to_owned() },
                    if yes(field(groups, "enabled")) { jsv::cell(field(groups, "mode")) } else { "off".to_owned() },
                    jsv::length(get(channel, "pendingPairings")).to_string(),
                ]
            })
            .collect();
        table(&["ID", "KIND", "LABEL", "BOT", "STATUS", "DM", "GROUPS", "PAIRINGS"], &rows)
    });
    Ok(Exit::OK)
}

fn channels_remote_bots(context: &mut Context) -> Result<i32> {
    let hosts = context.call("channels.remoteBots", [])?;
    context.print_with(&hosts, |hosts| {
        let hosts = items(Some(hosts));
        if hosts.is_empty() {
            return "No paired remote computers found. Sign in to the same Botkins profile on another computer first.".to_owned();
        }
        let mut rows: Vec<Vec<String>> = Vec::new();
        for host in hosts {
            let name = jsv::cell(either(get(host, "hostName"), get(host, "hostId")));
            let id = cell(host, "hostId");
            let row = |state: &str, bot: String, bot_id: String| vec![name.clone(), id.clone(), state.to_owned(), bot, bot_id];
            if !yes(get(host, "online")) {
                rows.push(row("offline", "-".to_owned(), "-".to_owned()));
                continue;
            }
            let bots = items(get(host, "bots"));
            if bots.is_empty() {
                rows.push(row("online", "(no bots)".to_owned(), "-".to_owned()));
                continue;
            }
            rows.extend(bots.iter().map(|bot| row("online", cell(bot, "name"), cell(bot, "id"))));
        }
        table(&["COMPUTER", "HOST ID", "STATE", "BOT", "BOT ID"], &rows)
    });
    Ok(Exit::OK)
}

fn channels_add(context: &mut Context) -> Result<i32> {
    let kind = context.args.first().map(|kind| kind.to_lowercase()).unwrap_or_default();
    if !KINDS.contains(&kind.as_str()) {
        return Err(usage(format!("Specify a channel kind: {}.", KINDS.join(", "))));
    }
    let secrets = read_secrets(context, &kind)?;
    let mut data = Map::new();
    data.insert("kind".to_owned(), json!(kind));
    for (option, key) in [("label", "label"), ("bot", "bot"), ("bot-host", "botHostId"), ("node", "nodeHostId")] {
        if let Some(value) = given(context, option) {
            data.insert(key.to_owned(), json!(value));
        }
    }
    data.insert("enabled".to_owned(), json!(!context.flag("disabled")));
    if let Some(dm) = given(context, "dm") {
        data.insert("policy".to_owned(), json!({"dm": dm}));
    }
    data.insert("secrets".to_owned(), Value::Object(secrets));
    let created = context.call("channels.add", [Value::Object(data)])?;
    context.print_with(&created, |channel| {
        format!(
            "Added {} channel \"{}\" ({}). Status: {}.",
            text(channel, "kind"),
            text(channel, "label"),
            text(channel, "id"),
            state_of(channel, "configured")
        )
    });
    Ok(Exit::OK)
}

fn channels_remove(context: &mut Context) -> Result<i32> {
    let reference = word(context, 0).ok_or_else(|| usage(CHANNEL))?;
    let gone = context.call("channels.remove", [json!(reference)])?;
    context.print_with(&gone, |gone| format!("Removed channel {}.", text(gone, "id")));
    Ok(Exit::OK)
}

fn channels_bind(context: &mut Context) -> Result<i32> {
    let (Some(reference), Some(bot)) = (word(context, 0), word(context, 1)) else {
        return Err(usage("Usage: botkins channels bind <channel> <bot> [--bot-host <host-id>]"));
    };
    let mut args = vec![json!(reference), json!(bot)];
    if let Some(host) = given(context, "bot-host") {
        args.push(json!({"botHostId": host}));
    }
    let updated = context.call_with("channels.bind", args)?;
    context.print_with(&updated, |channel| {
        if yes(get(channel, "botHostId")) {
            format!(
                "Bound {} to remote bot {} on {}.",
                named(channel),
                show(either(get(channel, "botName"), get(channel, "botId"))),
                show(either(get(channel, "botHostName"), get(channel, "botHostId")))
            )
        } else {
            format!("Bound {} to bot {}.", named(channel), text(channel, "botId"))
        }
    });
    Ok(Exit::OK)
}

fn channels_policy(context: &mut Context) -> Result<i32> {
    let reference = word(context, 0).ok_or_else(|| usage(CHANNEL))?;
    let mut patch = Map::new();
    if let Some(dm) = given(context, "dm") {
        patch.insert("dm".to_owned(), json!(dm));
    }
    if let Some(tools) = given(context, "tools") {
        patch.insert("toolProfile".to_owned(), json!(tools));
    }
    if let Some(on) = switch(context, "notify-phone")? {
        patch.insert("notifyPhone".to_owned(), json!(on));
    }
    if let Some(list) = context.opt("your-account") {
        let accounts: Vec<&str> = list.split(',').map(js::trim).filter(|account| !account.is_empty()).collect();
        patch.insert("ownerAccounts".to_owned(), json!(accounts));
    }
    let mut groups = Map::new();
    if let Some(on) = switch(context, "groups")? {
        groups.insert("enabled".to_owned(), json!(on));
    }
    if let Some(mode) = given(context, "group-mode") {
        groups.insert("mode".to_owned(), json!(mode));
    }
    if let Some(list) = context.opt("group-channels") {
        let ids: Vec<&str> = list.split(',').map(js::trim).filter(|id| !id.is_empty()).collect();
        groups.insert("channels".to_owned(), json!(ids));
    }
    if !groups.is_empty() {
        patch.insert("groups".to_owned(), Value::Object(groups));
    }
    let mut limits = Map::new();
    for (option, key) in
        [("sender-rate", "senderPerMinute"), ("channel-rate", "connectionPerMinute"), ("daily-cap", "dailyTurnCap"), ("max-length", "maxInboundLength")]
    {
        if let Some(value) = positive(context, option)? {
            limits.insert(key.to_owned(), bk_base::json::number(value));
        }
    }
    if !limits.is_empty() {
        patch.insert("limits".to_owned(), Value::Object(limits));
    }
    if patch.is_empty() {
        return Err(usage("Provide at least one policy option to change."));
    }
    let updated = context.call("channels.policy", [json!(reference), Value::Object(patch)])?;
    context.print_with(&updated, |channel| {
        let policy = get(channel, "policy");
        let groups = field(policy, "groups");
        let own: Vec<String> = items(field(policy, "ownerAccounts")).iter().map(|entry| text(entry, "account")).collect();
        format!(
            "Updated policy for \"{}\": dm={}, groups={}, notifyPhone={}, tools={}, dailyCap={}{}.",
            text(channel, "label"),
            show(field(policy, "dm")),
            if yes(field(groups, "enabled")) { show(field(groups, "mode")) } else { "off".to_owned() },
            if yes(field(policy, "notifyPhone")) { "on" } else { "off" },
            show(field(policy, "toolProfile")),
            show(field(field(policy, "limits"), "dailyTurnCap")),
            if own.is_empty() { String::new() } else { format!(", yourAccount={}", own.join(",")) }
        )
    });
    Ok(Exit::OK)
}

fn pair_list(context: &mut Context) -> Result<i32> {
    let reference = nullable(context, 0);
    let pending = context.call("channels.pair.list", [reference])?;
    if !context.json {
        // A time that is not one ends the command, as `toISOString` does.
        for row in items(Some(&pending)) {
            jsv::iso(get(row, "expiresAt"))?;
        }
    }
    context.print_with(&pending, |pending| {
        let pending = items(Some(pending));
        if pending.is_empty() {
            return "No pending pairing requests.".to_owned();
        }
        let rows: Vec<Vec<String>> = pending
            .iter()
            .map(|row| {
                vec![cell(row, "code"), cell(row, "label"), cell(row, "senderId"), dash(row, "display"), jsv::iso(get(row, "expiresAt")).unwrap_or_default()]
            })
            .collect();
        table(&["CODE", "CHANNEL", "SENDER", "DISPLAY", "EXPIRES"], &rows)
    });
    Ok(Exit::OK)
}

fn answer_pair(context: &mut Context, method: &str, missing: &str, words: impl FnOnce(&Value) -> String) -> Result<i32> {
    let code = word(context, 0).ok_or_else(|| usage(missing))?;
    let done = context.call(method, [json!(code), nullable(context, 1)])?;
    context.print_with(&done, words);
    Ok(Exit::OK)
}

fn pair_approve(context: &mut Context) -> Result<i32> {
    answer_pair(context, "channels.pair.approve", "Specify the pairing code to approve.", |done| {
        format!("Approved {} ({}) on {}.", text(done, "senderId"), show(either(get(done, "display"), get(done, "senderId"))), text(done, "connectionId"))
    })
}

fn pair_deny(context: &mut Context) -> Result<i32> {
    answer_pair(context, "channels.pair.deny", "Specify the pairing code to deny.", |done| {
        format!("Denied {} on {}.", text(done, "senderId"), text(done, "connectionId"))
    })
}

fn one_channel(context: &mut Context, method: &str, words: impl FnOnce(&Value) -> String) -> Result<i32> {
    let reference = word(context, 0).ok_or_else(|| usage(CHANNEL))?;
    let done = context.call(method, [json!(reference)])?;
    context.print_with(&done, words);
    Ok(Exit::OK)
}

fn channels_pause(context: &mut Context) -> Result<i32> {
    one_channel(context, "channels.pause", |channel| format!("Paused {}.", named(channel)))
}

fn channels_resume(context: &mut Context) -> Result<i32> {
    one_channel(context, "channels.resume", |channel| format!("Resumed {}. Status: {}.", named(channel), state_of(channel, "active")))
}

fn channels_test(context: &mut Context) -> Result<i32> {
    one_channel(context, "channels.test", |done| {
        let detail = get(done, "detail").filter(|detail| yes(Some(detail)));
        if yes(get(done, "ok")) {
            format!("OK: {}", detail.map_or_else(|| "Connected".to_owned(), js::string))
        } else {
            format!("FAILED: {}", detail.map_or_else(|| "Unable to connect".to_owned(), js::string))
        }
    })
}

fn channels_destinations(context: &mut Context) -> Result<i32> {
    let reference = nullable(context, 0);
    let list = context.call("channels.destinations", [reference])?;
    context.print_with(&list, |list| {
        let all = items(Some(list));
        if all.is_empty() {
            return "No approved conversations yet. Pair or allowlist someone, or list a group channel, first.".to_owned();
        }
        let rows: Vec<Vec<String>> = all
            .iter()
            .map(|to| {
                vec![
                    cell(to, "label"),
                    cell(to, "type"),
                    cell(to, "conversationId"),
                    dash(to, "display"),
                    if yes(get(to, "paused")) { "paused" } else { "on" }.to_owned(),
                ]
            })
            .collect();
        table(&["CHANNEL", "TYPE", "CONVERSATION", "WHO", "STATE"], &rows)
    });
    Ok(Exit::OK)
}

fn channels_logs(context: &mut Context) -> Result<i32> {
    let reference = nullable(context, 0);
    let limit = positive(context, "limit")?.unwrap_or(50.0);
    let entries = context.call("channels.logs", [reference, json!({"limit": bk_base::json::number(limit)})])?;
    context.print_with(&entries, |entries| {
        let all = items(Some(entries));
        if all.is_empty() {
            return "No channel audit entries.".to_owned();
        }
        let rows: Vec<Vec<String>> = all
            .iter()
            .map(|entry| {
                vec![
                    cell(entry, "time"),
                    jsv::cell(either(get(entry, "kind"), get(entry, "connectionId"))),
                    cell(entry, "decision"),
                    dash(entry, "senderId"),
                    dash(entry, "conversationId"),
                    dash(entry, "reason"),
                ]
            })
            .collect();
        table(&["TIME", "CHANNEL", "DECISION", "SENDER", "CONVERSATION", "REASON"], &rows)
    });
    Ok(Exit::OK)
}
