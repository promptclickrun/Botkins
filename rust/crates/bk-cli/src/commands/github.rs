//! The commands of `desktop/cli/commands/github.mjs`.

use crate::args::Opt;
use crate::tree::Node;
use crate::{
    context::Context,
    jsv::{self, get, items, length, show, yes},
    output::{Exit, Result, table, usage},
};
use bk_base::{Map, Value, js, json};

/// The commands of `cli/commands/github.mjs`.
pub fn commands() -> Vec<(&'static str, Node)> {
    vec![(
        "github",
        Node::group(
            "Connect the Botkins Agent GitHub App and manage @botkins-agent mentions",
            vec![
                (
                    "status",
                    Node::leaf("Show GitHub App connection status, bound installations, and repo mention settings", "botkins github status", github_status),
                ),
                ("install", Node::leaf("Generate a signed 10-minute GitHub App install link for this host", "botkins github install", github_install)),
                ("refresh", Node::leaf("Sync bound GitHub App installations from the relay", "botkins github refresh", github_refresh)),
                (
                    "repo",
                    Node::leaf(
                        "Configure @botkins-agent mention answering, default bot, and allowlist for a repository",
                        "botkins github repo <owner/repo> [--mentions <on|off>] [--bot <bot>] [--allowlist <users>]",
                        github_repo,
                    )
                    .options(vec![
                        Opt::text("mentions", "on|off", "Turn built-in @botkins-agent mention answering on or off"),
                        Opt::text("bot", "bot", "Default bot name or ID when no bot name follows @botkins-agent (use 'none' to clear)"),
                        Opt::text("allowlist", "users", "Comma-separated extra GitHub logins allowed to summon (use 'clear' to empty)"),
                    ]),
                ),
                (
                    "relay-token",
                    Node::leaf(
                        "Opt in or out of sending your local gh CLI token to the relay to check private repo access when no App binding exists",
                        "botkins github relay-token <on|off>",
                        github_relay_token,
                    ),
                ),
                ("unbind", Node::leaf("Disconnect a GitHub App installation from this host", "botkins github unbind <installation-id>", github_unbind)),
            ],
        ),
    )]
}

fn text(value: &Value, key: &str) -> String {
    show(get(value, key))
}

/// `value.key || fallback`.
fn either(value: &Value, key: &str, fallback: &str) -> String {
    let held = get(value, key);
    if yes(held) { show(held) } else { fallback.to_owned() }
}

fn status_text(status: &Value) -> String {
    let delivery = get(status, "lastDelivery").filter(|delivery| yes(Some(delivery))).map_or_else(
        || "none".to_owned(),
        |delivery| format!("{} on {} ({})", text(delivery, "event"), text(delivery, "repository"), text(delivery, "receivedAt")),
    );
    let mut lines = vec![
        format!("App: @{} ({})", text(status, "appSlug"), text(status, "manageAppUrl")),
        format!("Relay: {}", if yes(get(status, "relayConnected")) { "connected" } else { "disconnected" }),
        format!("Events: {}", if yes(get(status, "eventsOn")) { "on" } else { "off" }),
        format!(
            "Unbound relay token fallback: {}",
            if yes(get(status, "relayUserTokenFallback")) { "on (sends local gh token to relay when unbound)" } else { "off" }
        ),
        format!("Last delivery: {delivery}"),
        String::new(),
    ];
    let installations = items(get(status, "installations"));
    if installations.is_empty() {
        lines.push("Installations: none (run `botkins github install` to connect Botkins Agent)".to_owned());
    } else {
        let rows: Vec<Vec<String>> = installations
            .iter()
            .map(|one| {
                vec![
                    text(one, "installationId"),
                    either(one, "accountLogin", "-"),
                    either(one, "accountType", "-"),
                    length(get(one, "repos")).to_string(),
                    either(one, "installerLogin", "-"),
                    if yes(get(one, "suspended")) { "suspended" } else { "active" }.to_owned(),
                ]
            })
            .collect();
        lines.push("Installations:".to_owned());
        lines.push(table(&["ID", "ACCOUNT", "TYPE", "REPOS", "USER", "STATUS"], &rows));
    }
    let repos = items(get(status, "repos"));
    if !repos.is_empty() {
        let rows: Vec<Vec<String>> = repos
            .iter()
            .map(|repo| {
                let allowed = get(repo, "allowlist");
                vec![
                    jsv::cell(get(repo, "fullName")),
                    if yes(get(repo, "answerMentions")) { "on" } else { "off" }.to_owned(),
                    either(repo, "defaultBotId", "(primary)"),
                    if length(allowed) > 0 { jsv::join(items(allowed), ", ") } else { "(installer + write collaborators)".to_owned() },
                ]
            })
            .collect();
        lines.extend([String::new(), "Repositories:".to_owned()]);
        lines.push(table(&["REPO", "MENTIONS", "DEFAULT BOT", "ALLOWLIST"], &rows));
    }
    lines.join("\n")
}

fn github_status(context: &mut Context) -> Result<i32> {
    let info = context.call("github.status", [])?;
    context.print_with(&info, status_text);
    Ok(Exit::OK)
}

fn github_install(context: &mut Context) -> Result<i32> {
    let result = context.call("github.installUrl", [])?;
    context.print_with(&result, |result| {
        format!(
            "Open this link in your browser to install @{} and bind it to this host (expires in 10 minutes):\n{}",
            text(result, "appSlug"),
            jsv::cell(get(result, "url"))
        )
    });
    Ok(Exit::OK)
}

fn github_refresh(context: &mut Context) -> Result<i32> {
    let info = context.call("github.refresh", [])?;
    context.print_with(&info, |status| {
        format!("Synced {} installation(s) and {} repository(ies).", length(get(status, "installations")), length(get(status, "repos")))
    });
    Ok(Exit::OK)
}

fn github_repo(context: &mut Context) -> Result<i32> {
    let repo = context.args.first().filter(|repo| !repo.is_empty()).cloned().ok_or_else(|| usage("Provide a repository as owner/repo."))?;
    let mut patch = Map::new();
    if let Some(mentions) = context.opt("mentions") {
        let on = match js::trim(mentions).to_lowercase().as_str() {
            "on" | "true" | "1" => true,
            "off" | "false" | "0" => false,
            _ => return Err(usage("--mentions must be on or off.")),
        };
        patch.insert("answerMentions".to_owned(), json!(on));
    }
    if let Some(bot) = context.opt("bot") {
        let bot = js::trim(bot);
        let value = if bot.to_lowercase() == "none" || bot.is_empty() { Value::Null } else { json!(bot) };
        patch.insert("defaultBotId".to_owned(), value);
    }
    if let Some(allowlist) = context.opt("allowlist") {
        let list = js::trim(allowlist);
        let users: Vec<&str> =
            if list.to_lowercase() == "clear" { Vec::new() } else { list.split(',').map(js::trim).filter(|user| !user.is_empty()).collect() };
        patch.insert("allowlist".to_owned(), json!(users));
    }
    if patch.is_empty() {
        return Err(usage("Pass at least one of --mentions, --bot, or --allowlist."));
    }
    let updated = context.call("github.setRepo", [json!(repo), Value::Object(patch)])?;
    context.print(&updated, format!("Updated GitHub settings for {}.", repo.to_lowercase()));
    Ok(Exit::OK)
}

fn github_relay_token(context: &mut Context) -> Result<i32> {
    let word = js::trim(context.args.first().map_or("", String::as_str)).to_lowercase();
    if word != "on" && word != "off" {
        return Err(usage(
            "Pass `on` or `off`. Off by default. When on and no Botkins Agent binding exists, your local gh token is sent to the relay to check private repo access.",
        ));
    }
    let allow = word == "on";
    let updated = context.call("github.setSettings", [json!({"relayUserTokenFallback": allow})])?;
    context.print(
        &updated,
        if allow {
            "Unbound relay token fallback is on. When this host has no Botkins Agent binding, your local gh token is sent to the relay to check private repo access."
        } else {
            "Unbound relay token fallback is off. Your local gh token will not be sent to the relay."
        },
    );
    Ok(Exit::OK)
}

fn github_unbind(context: &mut Context) -> Result<i32> {
    let raw = context.args.first().cloned().unwrap_or_default();
    let id = js::to_number(&json!(raw));
    let safe_integer = id.is_finite() && id.fract() == 0.0 && id.abs() <= 9_007_199_254_740_991.0;
    if raw.is_empty() || !safe_integer || id <= 0.0 {
        return Err(usage("Provide a numeric GitHub installation ID."));
    }
    let updated = context.call("github.unbind", [bk_base::json::number(id)])?;
    context.print(&updated, format!("Disconnected GitHub installation {} from this host.", js::number(id)));
    Ok(Exit::OK)
}
