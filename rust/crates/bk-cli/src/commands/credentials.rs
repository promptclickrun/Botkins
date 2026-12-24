//! The commands of `desktop/cli/commands/credentials.mjs`.

use crate::args::Opt;
use crate::tree::Node;
use crate::{
    context::Context,
    input::{ask, confirm, secret},
    jsv::{self, field, get, items, safe, show, yes},
    output::{CliError, Exit, Result, ago_now, table, usage},
    terminal::Interrupt,
};
use bk_base::{Map, Value, js, json, time};
use std::io::Read;

/// The commands of `cli/commands/credentials.mjs`.
pub fn commands() -> Vec<(&'static str, Node)> {
    vec![
        ("credentials", Node::group("Saved credentials: keys, logins and notes that a bot or a tool can use (no value is ever shown)", vec![
                ("list", Node::leaf("List the saved credentials (names only)", "botkins credentials list", credentials_list)),
                ("save", Node::leaf("Save a new credential: its value comes from a hidden question or standard input", "botkins credentials save <name> [--kind <kind>] [--username <text>] [--website <address>] [--notes <text>] [--card-type <type>] [--brand <text>] [--cardholder <text>] [--exp-month <mm>] [--exp-year <yyyy>] [--billing-zip <text>] [--id-type <type>] [--holder <text>] [--issuer <text>] [--state <text>] [--country <text>] [--issue-date <date>] [--expiry-date <date>] [--dob <date>]", credentials_save)
                    .options(vec![Opt::text("kind", "kind", "api-key (the default), login, note, totp, payment-card, or id-card"), Opt::text("username", "text", "The user name that goes with it (a login)"), Opt::text("website", "address", "Where it is used"), Opt::text("notes", "text", "A note for you"), Opt::text("card-type", "type", "Payment card type: credit, debit, prepaid, or other"), Opt::text("brand", "text", "Payment card brand (auto-detected if omitted)"), Opt::text("cardholder", "text", "Name on payment card"), Opt::text("exp-month", "mm", "Payment card expiry month (01-12)"), Opt::text("exp-year", "yyyy", "Payment card expiry year (YYYY)"), Opt::text("billing-zip", "text", "Payment card billing ZIP / postal code"), Opt::text("id-type", "type", "ID card type: drivers-license, state-id, passport, national-id, or other"), Opt::text("holder", "text", "Full name on ID card"), Opt::text("issuer", "text", "Issuing authority for ID card"), Opt::text("state", "text", "Issuing state or province for ID card"), Opt::text("country", "text", "Issuing country for ID card"), Opt::text("issue-date", "date", "ID card issue date (YYYY-MM-DD)"), Opt::text("expiry-date", "date", "ID card expiry date (YYYY-MM-DD)"), Opt::text("dob", "date", "Date of birth on ID card (YYYY-MM-DD)")])
                    .details("The value (or card/ID number) is typed at a question that does not show it, or read from standard input:\n  printf '%s' \"$TOKEN\" | botkins credentials save \"GitHub token\"\nA value is never a word of the command line: it comes from the hidden question, or from standard input.")),
                ("edit", Node::leaf("Give a saved credential a new value (from a hidden question or standard input)", "botkins credentials edit <credential> [--yes]", credentials_edit)
                    .options(vec![Opt::flag("yes", "Do not ask first")])
                    .details("The new value overwrites the old one, which cannot be got back. That asks first, and with no terminal it needs --yes. The value comes from a hidden question or from standard input, never from the command line. A credential gets another name, website or kind in the app's window or on a paired phone. From here, remove it and save it again.")),
                ("remove", Node::leaf("Remove a saved credential", "botkins credentials remove <credential> [--yes]", credentials_remove)
                    .options(vec![Opt::flag("yes", "Do not ask first")])),
                ("grants", Node::leaf("List standing bot credential grants (no values)", "botkins credentials grants", credentials_grants)),
                ("revoke", Node::leaf("Revoke a standing bot credential grant", "botkins credentials revoke <grant-id> [--yes]", credentials_revoke)
                    .options(vec![Opt::flag("yes", "Do not ask first")])),
                ("audit", Node::leaf("Show recent credential use audit entries (never values)", "botkins credentials audit [--limit <n>]", credentials_audit)
                    .options(vec![Opt::text("limit", "n", "Maximum entries to show (default 50)")])),
            ])
                .details("A saved credential is a value that Botkins keeps sealed on this computer. A list shows its name, its kind and where it is read from, never its value. A new value comes from a hidden question or from standard input, never from the command line. The vault (`botkins vault`) holds the keys and sign-ins of tools and providers. A password manager's items and its master password stay in the app's window and on a paired phone.")),
        ("vault", Node::group("The vault: the keys and sign-ins that tools and providers use (no value is ever shown)", vec![
                ("list", Node::leaf("List what the vault holds (names only), and whether this computer can open it", "botkins vault list", vault_list)),
                ("remove", Node::leaf("Remove one entry from the vault", "botkins vault remove <entry> [--yes]", vault_remove)
                    .options(vec![Opt::flag("yes", "Do not ask first")])
                    .details("A sign-in is signed out. A key's name stays on its tool, so that you can enter the key again.")),
                ("reset", Node::leaf("Start an empty vault, when this computer cannot open the one it has", "botkins vault reset [--yes] [--erase-all-saved-secrets]", vault_reset)
                    .options(vec![Opt::flag("yes", "Do not ask first"), Opt::flag("erase-all-saved-secrets", "Says that you know what is lost: with --yes, this is needed to reset the vault")])
                    .details("Only a vault that this computer cannot open can be reset. The old file is set aside, renamed vault.unreadable-<time>.json in the data folder, and not deleted. Botkins cannot read it, so every key and sign-in that it holds is lost to Botkins and has to be entered again. Saved credentials (`botkins credentials`) are not part of the vault.")
                    .asks("--yes --erase-all-saved-secrets")),
            ])
                .details("Every key, header value and sign-in of a tool, and a token that `botkins providers login --token` kept, lives in the vault, sealed. A list shows what each entry is and what uses it. A value is never shown.")),
        ("password-managers", Node::group("Password managers: their state, locking Bitwarden, and setting up Proton Pass", vec![
                ("install", Node::leaf("Review and install Botkins' verified Proton Pass CLI", "botkins password-managers install proton-pass [--yes]", super::proton_pass::install)
                    .options(vec![Opt::flag("yes", "Confirm the action without a prompt")])),
                ("sign-in", Node::leaf("Sign in on Proton's page and choose vaults to share with Botkins", "botkins password-managers sign-in proton-pass [--vaults <names>]", super::proton_pass::sign_in)
                    .options(vec![Opt::text("vaults", "value", "Comma-separated vault names to share; required without a terminal")])),
                ("renew", Node::leaf("Renew Proton Pass access and confirm the shared vaults", "botkins password-managers renew proton-pass [--vaults <names>]", super::proton_pass::renew)
                    .options(vec![Opt::text("vaults", "value", "Comma-separated vault names to share; required without a terminal")])),
                ("disconnect", Node::leaf("Sign in on Proton's page to delete the agent and disconnect", "botkins password-managers disconnect proton-pass [--yes] [--delete-agent]", super::proton_pass::disconnect)
                    .options(vec![Opt::flag("yes", "Confirm the action without a prompt"), Opt::flag("delete-agent", "Delete the Proton agent (always done when disconnecting)")])),
                ("list", Node::leaf("List the password managers and whether each is ready", "botkins password-managers list [--refresh]", password_managers_list)
                    .options(vec![Opt::flag("refresh", "Ask each manager's tool again instead of using what was learned a moment ago")])
                    .details("This runs each manager's own command-line tool (op, bw, pass-cli) to ask its state, as the user that runs Botkins. It starts nothing else.")),
                ("lock", Node::leaf("Lock a password manager again", "botkins password-managers lock <manager>", password_managers_lock)),
            ])
                .details("A saved credential can be read from a password manager each time it is used. A manager's items and fields, its master password and the linking of a field to a credential stay in the app's window and on a paired phone.")),
        ("providers", Node::group("List model providers, and sign them in and out", vec![
                ("usage", Node::leaf("Show each connected provider's plan and what is left of its limits", "botkins providers usage [<provider>] [--refresh]", providers_usage)
                    .options(vec![Opt::flag("refresh", "Read each provider again instead of using what was read a moment ago")])
                    .details("Only a provider that is switched on and signed in has an entry. Every number is the provider's own. No token, email or account id is shown.")),
                ("reset-credit", Node::leaf("Use a banked reset credit to reset ChatGPT usage limits", "botkins providers reset-credit [<provider>] [--credit <id>] [--idempotency-key <key>] [--yes]", providers_reset_credit)
                    .options(vec![Opt::text("credit", "id", "Specific banked reset credit id to use"), Opt::text("idempotency-key", "key", "Idempotency key for this reset attempt"), Opt::flag("yes", "Do not ask first")])
                    .details("Spends 1 banked reset credit to reset the active ChatGPT usage limit window, refreshes limits immediately, and clears active ChatGPT quota holds on reset. Defaults to codex when no provider is named. Asks first unless --yes is given.")),
                ("command", Node::leaf("Find installed commands, choose a copy or change access outside Botkins", "botkins providers command <provider> [--path <file> | --auto | --enable <user|system> | --disable <user|system>] [--yes]", providers_command)
                    .options(vec![Opt::text("path", "file", "Check and use an absolute command path on the host"), Opt::flag("auto", "Let the host find a compatible copy"), Opt::text("enable", "scope", "Make the selected command available to user or system"), Opt::text("disable", "scope", "Remove the Botkins shortcut for user or system"), Opt::flag("yes", "Do not ask first")])
                    .details("With no options, scan this computer again. Changes ask first. System access requires administrator rights and a protected target. Botkins does not elevate permissions.")),
                ("install", Node::leaf("Install a provider's command-line tool, with the command that the provider names", "botkins providers install <provider> [--yes]", providers_install)
                    .options(vec![Opt::flag("yes", "Do not ask first")])
                    .details("This runs a command in a shell on this computer, as the user that runs Botkins. The command is shown first, and it needs your yes (--yes when there is no terminal). The command is the provider's own: you cannot give another. What it prints is shown as it runs. An npm install goes to ~/.npm-global. It is for macOS and Linux.")),
                ("update", Node::leaf("Update a provider CLI or the GitHub Copilot SDK and runtime when idle", "botkins providers update [<provider> | --all] [--channel stable|prerelease] [--yes]", providers_update)
                    .options(vec![Opt::flag("all", "Install available updates for all enabled providers that Botkins can update"), Opt::text("channel", "stable|prerelease", "The GitHub Copilot runtime's release channel. Botkins keeps the choice"), Opt::flag("yes", "Do not ask first")])
                    .details("Botkins shows the update plan and asks first. Use --yes without a terminal. It waits for active turns and background jobs to finish, restarts the provider, checks the version and refreshes models. Run `botkins providers update copilot` to update this host's copy of the GitHub Copilot SDK from npm. Botkins uses stable releases in the same major version and leaves global installs alone. On a host that reports the Copilot runtime, the same command also updates the runtime; `--channel prerelease` opts in to preview runtimes and `--channel stable` goes back.")),
                ("disconnect", Node::leaf("Disconnect a model service of a provider that holds several (OpenCode)", "botkins providers disconnect <provider> <service> [--yes]", providers_disconnect)
                    .options(vec![Opt::flag("yes", "Do not ask first")])
                    .details("The service's key or sign-in is removed, and its models are no longer offered. The services are listed by `botkins providers services <provider>`.")),
            ])),
    ]
}

const KINDS: [&str; 6] = ["api-key", "login", "note", "totp", "payment-card", "id-card"];
const NO_VALUE_ON_THE_LINE: &str = "A value is never a word of the command line: it comes from the hidden question, or from standard input.";
const CREDENTIAL: &str = "Name the saved credential (see `botkins credentials list`).";
const VAULT: &str = "Name the vault entry (see `botkins vault list`).";
const MANAGER: &str = "Name the password manager (see `botkins password-managers list`).";
const PROVIDER: &str = "Name the provider (see `botkins providers list`).";

fn one(context: &Context, what: &str) -> Result<String> {
    if context.args.len() != 1 {
        return Err(usage(what));
    }
    Ok(context.args[0].clone())
}

/// A new value: typed without showing at a terminal, or read from standard input. Asked for after everything else is checked.
fn value(context: &mut Context, what: &str) -> Result<String> {
    secret(context, &format!("{what} (not shown): ")).map_err(|error| {
        if error.is("USAGE") {
            usage(format!("No value was given. Type it at the question, or give it on standard input. {NO_VALUE_ON_THE_LINE}"))
        } else {
            error
        }
    })
}

/// One of a list by its id, or by its name when exactly one has it: what the service would pick, found before anything is asked.
fn find<'a>(list: &'a [Value], reference: &str, what: &str, see: &str) -> Result<&'a Value> {
    if let Some(found) = list.iter().find(|entry| get(entry, "id").and_then(Value::as_str) == Some(reference)) {
        return Ok(found);
    }
    let wanted = reference.to_lowercase();
    let named: Vec<&Value> = list.iter().filter(|entry| show(get(entry, "name")).to_lowercase() == wanted).collect();
    match named.len() {
        0 => Err(CliError::new(format!("There is no {what} called {}. See `{see}`.", crate::shared::safe(reference)))),
        1 => Ok(named[0]),
        _ => Err(CliError::new(format!("More than one {what} is called {}. Use its id (see `{see}`).", crate::shared::safe(reference)))),
    }
}

/// "2 secret, 1 oauth": how many of each kind.
fn by_kind(entries: &[Value]) -> String {
    let mut counts: Vec<(String, usize)> = Vec::new();
    for entry in entries {
        let kind = if yes(get(entry, "kind")) { show(get(entry, "kind")) } else { "other".to_owned() };
        match counts.iter_mut().find(|(known, _)| *known == kind) {
            Some((_, count)) => *count += 1,
            None => counts.push((kind, 1)),
        }
    }
    counts.iter().map(|(kind, count)| format!("{count} {}", crate::shared::safe(kind))).collect::<Vec<_>>().join(", ")
}

fn nothing() -> &'static Value {
    static NULL: Value = Value::Null;
    &NULL
}

fn when(value: Option<&Value>) -> String {
    ago_now(value.unwrap_or(nothing()))
}

/// `a || b`, for fields.
fn either<'a>(first: Option<&'a Value>, second: Option<&'a Value>) -> Option<&'a Value> {
    if yes(first) { first } else { second }
}

fn credentials_list(context: &mut Context) -> Result<i32> {
    let answer = context.call("credentials.list", [])?;
    let mut lines = Vec::new();
    if yes(get(&answer, "locked")) {
        lines.push("The saved credentials are locked on this computer. They are listed, but they cannot be read or changed.".to_owned());
        lines.push(String::new());
    }
    let entries = items(get(&answer, "entries"));
    lines.push(if entries.is_empty() {
        "No credential is saved. Add one with `botkins credentials save <name>`.".to_owned()
    } else {
        let rows: Vec<Vec<String>> = entries
            .iter()
            .map(|entry| {
                let kept = if get(entry, "source") == Some(&json!("vault")) {
                    "Botkins".to_owned()
                } else {
                    safe(Some(jsv::or(get(entry, "reference"), get(entry, "source").unwrap_or(&Value::Null))))
                };
                vec![
                    safe(get(entry, "name")),
                    jsv::cell(get(entry, "kind")),
                    kept,
                    if yes(get(entry, "website")) { safe(get(entry, "website")) } else { String::new() },
                    when(get(entry, "updatedAt")),
                    jsv::cell(get(entry, "id")),
                ]
            })
            .collect();
        table(&["NAME", "KIND", "KEPT IN", "WEBSITE", "UPDATED", "ID"], &rows)
    });
    context.print(&answer, lines.join("\n"));
    Ok(Exit::OK)
}

fn credentials_save(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage(format!("Give the credential a name, as one word or in quotes. {NO_VALUE_ON_THE_LINE}")));
    }
    let name = context.args[0].clone();
    let kind = context.opt("kind").map(str::to_owned);
    if let Some(kind) = &kind
        && !KINDS.contains(&kind.as_str())
    {
        return Err(usage(format!("A credential's kind is one of: {}.", KINDS.join(", "))));
    }
    // A name that is taken is found before the value is typed, so that nobody types a value for nothing.
    let list = context.call("credentials.list", [])?;
    if items(get(&list, "entries")).iter().any(|entry| show(get(entry, "name")).to_lowercase() == name.to_lowercase()) {
        return Err(usage(format!(
            "A saved credential is called {} already. Give it a new value with `botkins credentials edit`, or use another name.",
            crate::shared::safe(&name)
        )));
    }
    let what = match kind.as_deref() {
        Some("payment-card") => format!("Card number for {}", crate::shared::safe(&name)),
        Some("id-card") => format!("ID number for {}", crate::shared::safe(&name)),
        _ => format!("Value for {}", crate::shared::safe(&name)),
    };
    let text = value(context, &what)?;
    let mut payload = Map::new();
    payload.insert("name".to_owned(), json!(name));
    if let Some(kind) = &kind {
        payload.insert("kind".to_owned(), json!(kind));
    }
    for key in ["username", "website", "notes"] {
        if let Some(given) = context.opt(key) {
            payload.insert(key.to_owned(), json!(given));
        }
    }
    payload.insert("value".to_owned(), json!(text));
    let fields: &[(&str, &str)] = match kind.as_deref() {
        Some("payment-card") => &[
            ("card-type", "cardType"),
            ("brand", "brand"),
            ("cardholder", "cardholderName"),
            ("exp-month", "expiryMonth"),
            ("exp-year", "expiryYear"),
            ("billing-zip", "billingZip"),
        ],
        Some("id-card") => &[
            ("id-type", "idType"),
            ("holder", "holderName"),
            ("issuer", "issuer"),
            ("state", "state"),
            ("country", "country"),
            ("issue-date", "issueDate"),
            ("expiry-date", "expiryDate"),
            ("dob", "dateOfBirth"),
        ],
        _ => &[],
    };
    if kind.as_deref() == Some("payment-card") || kind.as_deref() == Some("id-card") {
        let mut card = Map::new();
        for (option, key) in fields {
            if let Some(given) = context.opt(option) {
                card.insert((*key).to_owned(), json!(given));
            }
        }
        payload.insert((if kind.as_deref() == Some("payment-card") { "card" } else { "idCard" }).to_owned(), Value::Object(card));
    }
    let saved = context.call("credentials.save", [Value::Object(payload)])?;
    let text = format!("Saved {} ({}). Its value is kept sealed and is never shown.", safe(get(&saved, "name")), show(get(&saved, "id")));
    context.print(&saved, text);
    Ok(Exit::OK)
}

fn credentials_edit(context: &mut Context) -> Result<i32> {
    let reference = one(context, &format!("{CREDENTIAL} {NO_VALUE_ON_THE_LINE}"))?;
    let named = crate::shared::safe(&reference);
    // Asked before the value is typed, so that nobody types a value that is then not used.
    if !confirm(context, &format!("Replace the value of {named}? The old value is lost and cannot be got back."))? {
        context.note("Not changed.");
        return Ok(Exit::FAILED);
    }
    let text = value(context, &format!("New value for {named}"))?;
    let saved = context.call("credentials.edit", [json!(reference), json!({"value": text}), json!({"agreed": true})])?;
    let text = format!("Saved {}.", safe(get(&saved, "name")));
    context.print(&saved, text);
    Ok(Exit::OK)
}

fn credentials_remove(context: &mut Context) -> Result<i32> {
    let reference = one(context, CREDENTIAL)?;
    let list = context.call("credentials.list", [])?;
    let entry = find(items(get(&list, "entries")), &reference, "saved credential", "botkins credentials list")?;
    // What goes is shown even with --yes and with --json: it is in the caller's own record. Never a value.
    let kept = if get(entry, "source") == Some(&json!("vault")) {
        "Botkins, sealed on this computer".to_owned()
    } else {
        format!(
            "{} (the value stays there; only the link is removed)",
            safe(Some(jsv::or(get(entry, "reference"), get(entry, "source").unwrap_or(&Value::Null))))
        )
    };
    let used = if yes(get(entry, "website")) { format!("\n  Used at: {}", safe(get(entry, "website"))) } else { String::new() };
    context.err(&format!(
        "This removes the saved credential {} ({}).\n  Kept in: {kept}{used}\nWhat uses it can no longer read it.",
        safe(get(entry, "name")),
        safe(get(entry, "kind"))
    ));
    if !confirm(context, &format!("Remove the saved credential {}?", safe(get(entry, "name"))))? {
        context.note("Not removed.");
        return Ok(Exit::FAILED);
    }
    let gone = context.call("credentials.remove", [get(entry, "id").cloned().unwrap_or(Value::Null), json!({"agreed": true})])?;
    let text = format!("Removed {}.", safe(get(&gone, "name")));
    context.print(&gone, text);
    Ok(Exit::OK)
}

fn credentials_grants(context: &mut Context) -> Result<i32> {
    let list = context.call("credentials.grants", [])?;
    let grants = items(Some(&list));
    let text = if grants.is_empty() {
        "No standing credential grants.".to_owned()
    } else {
        let rows: Vec<Vec<String>> = grants
            .iter()
            .map(|grant| {
                vec![
                    safe(either(get(grant, "botName"), get(grant, "botId"))),
                    safe(either(get(grant, "credentialName"), get(grant, "credentialId"))),
                    safe(get(grant, "destination")),
                    safe(get(grant, "operation")),
                    safe(get(grant, "level")),
                    if yes(get(grant, "lastUsedAt")) { when(get(grant, "lastUsedAt")) } else { "never".to_owned() },
                    jsv::cell(get(grant, "id")),
                ]
            })
            .collect();
        table(&["BOT", "CREDENTIAL", "DESTINATION", "OPERATION", "LEVEL", "LAST USED", "ID"], &rows)
    };
    context.print(&list, text);
    Ok(Exit::OK)
}

fn credentials_revoke(context: &mut Context) -> Result<i32> {
    let id = one(context, "Give the grant id (see `botkins credentials grants`).")?;
    if !confirm(context, &format!("Revoke credential grant {}?", crate::shared::safe(&id)))? {
        context.note("Not revoked.");
        return Ok(Exit::FAILED);
    }
    let done = context.call("credentials.revokeGrant", [json!(id), json!({"agreed": true})])?;
    let text = format!("Revoked {}.", safe(get(&done, "revoked")));
    context.print(&done, text);
    Ok(Exit::OK)
}

fn credentials_audit(context: &mut Context) -> Result<i32> {
    let limit = match context.opt("limit").filter(|limit| !limit.is_empty()) {
        Some(limit) => js::parse_number(limit),
        None => 50.0,
    };
    let rows = context.call("credentials.audit", [json!({"limit": json::number(limit)})])?;
    let entries = items(Some(&rows));
    let text = if entries.is_empty() {
        "No credential audit entries yet.".to_owned()
    } else {
        let cells: Vec<Vec<String>> = entries
            .iter()
            .map(|entry| {
                vec![
                    when(get(entry, "at")),
                    safe(either(get(entry, "botName"), get(entry, "botId"))),
                    safe(either(get(entry, "credentialName"), get(entry, "credentialId"))),
                    safe(get(entry, "destination")),
                    safe(get(entry, "operation")),
                    safe(get(entry, "outcome")),
                ]
            })
            .collect();
        table(&["WHEN", "BOT", "CREDENTIAL", "DESTINATION", "OP", "OUTCOME"], &cells)
    };
    context.print(&rows, text);
    Ok(Exit::OK)
}

fn reason_text(reason: Option<&Value>) -> &'static str {
    match reason.and_then(Value::as_str) {
        Some("installed-app") => "It belongs to the installed app, and this copy of Botkins cannot open it.",
        Some("key") => "Its key is not available on this computer.",
        Some("damaged") => "The file is damaged.",
        _ => "",
    }
}

fn vault_list(context: &mut Context) -> Result<i32> {
    let answer = context.call("credentials.vault", [])?;
    let mut lines = vec![
        format!(
            "Protection: {}",
            if get(&answer, "protection") == Some(&json!("keychain")) {
                "the key is in the computer's keychain."
            } else {
                "the key is in a file in the data folder."
            }
        ),
        String::new(),
    ];
    if yes(get(&answer, "locked")) {
        lines.push(format!(
            "This computer cannot open the vault. {} Nothing in it can be read or removed. `botkins vault reset` starts an empty one.",
            reason_text(get(&answer, "reason"))
        ));
        lines.push(String::new());
    }
    let entries = items(get(&answer, "entries"));
    lines.push(if entries.is_empty() {
        "The vault is empty.".to_owned()
    } else {
        let rows: Vec<Vec<String>> = entries
            .iter()
            .map(|entry| {
                vec![safe(get(entry, "name")), safe(get(entry, "kind")), safe(get(entry, "usedBy")), when(get(entry, "updatedAt")), jsv::cell(get(entry, "id"))]
            })
            .collect();
        table(&["NAME", "KIND", "USED BY", "UPDATED", "ID"], &rows)
    });
    context.print(&answer, lines.join("\n"));
    Ok(Exit::OK)
}

fn vault_remove(context: &mut Context) -> Result<i32> {
    let reference = one(context, VAULT)?;
    let state = context.call("credentials.vault", [])?;
    if yes(get(&state, "locked")) {
        return Err(CliError::new("This computer cannot open the vault, so nothing in it can be removed. `botkins vault reset` starts an empty one."));
    }
    let entry = find(items(get(&state, "entries")), &reference, "vault entry", "botkins vault list")?;
    // What goes is shown even with --yes and with --json. Never a value.
    let used = if yes(get(entry, "usedBy")) { format!(", where {} uses it", safe(get(entry, "usedBy"))) } else { String::new() };
    context.err(&format!(
        "This removes {} ({}) from the vault{used}.\nWhat uses it stops working until you enter it again. A sign-in is signed out. A key's name stays on its tool.",
        safe(get(entry, "name")),
        safe(get(entry, "kind"))
    ));
    if !confirm(context, &format!("Remove {} from the vault?", safe(get(entry, "name"))))? {
        context.note("Not removed.");
        return Ok(Exit::FAILED);
    }
    let gone = context.call("credentials.vaultRemove", [get(entry, "id").cloned().unwrap_or(Value::Null), json!({"agreed": true})])?;
    let text = format!("Removed {} from the vault.", safe(get(&gone, "name")));
    context.print(&gone, text);
    Ok(Exit::OK)
}

fn vault_reset(context: &mut Context) -> Result<i32> {
    if !context.args.is_empty() {
        return Err(usage("`botkins vault reset` takes no word."));
    }
    let (agreed, erase) = (context.flag("yes"), context.flag("erase-all-saved-secrets"));
    let state = context.call("credentials.vault", [])?;
    if !yes(get(&state, "locked")) {
        return Err(CliError::new("The vault opens on this computer, so it does not need a reset. Nothing was changed."));
    }
    let entries = items(get(&state, "entries"));
    let kinds = if entries.is_empty() { String::new() } else { format!(": {}", by_kind(entries)) };
    let lost = format!(
        "This computer cannot open the vault. {} If you reset it, every key and sign-in that it holds ({} now{kinds}) is lost to Botkins, and each one has to be entered again. The old file is set aside and not deleted. Saved credentials (`botkins credentials`) are kept apart and stay.",
        reason_text(get(&state, "reason")),
        entries.len()
    );
    context.err(&lost);
    if agreed && !erase {
        return Err(usage("--yes is not enough to reset the vault. It loses every key and sign-in in it. Run it again with --yes --erase-all-saved-secrets."));
    }
    if !agreed {
        if !context.stdin.is_tty() || context.json {
            return Err(usage("This needs a yes, and a flag that names what is lost. Run it again with --yes --erase-all-saved-secrets."));
        }
        let answer = ask(context, "Reset the vault and lose every key and sign-in in it? [y/N] ", false)?;
        let word = js::trim(&answer).to_lowercase();
        if word != "y" && word != "yes" {
            context.note("The vault is not reset.");
            return Ok(Exit::FAILED);
        }
    }
    let done = context.call("credentials.vaultReset", [json!({"agreed": true, "eraseAllSavedSecrets": true})])?;
    context.print(&done, "The vault is reset. It is empty. Enter each key and sign-in again.");
    Ok(Exit::OK)
}

fn state_word(state: Option<&Value>) -> String {
    match state.and_then(Value::as_str) {
        Some("ready") => "ready".to_owned(),
        Some("locked") => "locked".to_owned(),
        Some("signed-out") => "signed out".to_owned(),
        Some("missing") => "not installed".to_owned(),
        Some("error") => "error".to_owned(),
        _ => safe(state),
    }
}

fn password_managers_list(context: &mut Context) -> Result<i32> {
    let list = context.call("credentials.managers", [json!(context.flag("refresh"))])?;
    let managers = items(Some(&list));
    let mut lines = Vec::new();
    let mut rows = Vec::new();
    for entry in managers {
        let state = get(entry, "state").and_then(Value::as_str);
        let missing = "Its command-line tool is not installed.";
        let note = if get(entry, "id") != Some(&json!("protonpass")) && state == Some("missing") {
            missing.to_owned()
        } else if !matches!(get(entry, "message"), None | Some(Value::Null)) {
            show(get(entry, "message"))
        } else if state == Some("locked") {
            "Unlock it in the app's window or on a paired phone.".to_owned()
        } else if yes(get(entry, "expiresAt")) {
            let ends = jsv::iso(get(entry, "expiresAt"))?;
            format!("Access ends {}. Shared vaults: {}", js::head(&ends, 10), jsv::join(items(get(entry, "sharedVaults")), ", "))
        } else if state == Some("missing") {
            missing.to_owned()
        } else {
            String::new()
        };
        rows.push(vec![
            safe(get(entry, "name")),
            state_word(get(entry, "state")),
            safe(Some(jsv::or(get(entry, "version"), &json!("")))),
            safe(Some(jsv::or(get(entry, "account"), &json!("")))),
            crate::shared::safe(&note),
        ]);
    }
    lines.push(table(&["MANAGER", "STATE", "VERSION", "ACCOUNT", "NOTE"], &rows));
    for entry in managers.iter().filter(|entry| get(entry, "state") == Some(&json!("missing")) && yes(get(entry, "install"))) {
        let install = get(entry, "install");
        let command = if yes(field(install, "command")) { format!(" ({})", safe(field(install, "command"))) } else { String::new() };
        lines.push(format!("{}: install its tool from {}{command}.", safe(get(entry, "name")), safe(field(install, "url"))));
    }
    context.print(&list, lines.join("\n"));
    Ok(Exit::OK)
}

fn password_managers_lock(context: &mut Context) -> Result<i32> {
    let manager = one(context, MANAGER)?;
    let answer = context.call("credentials.managerLock", [json!(manager)])?;
    let text = format!("{} is {}.", safe(get(&answer, "name")), state_word(get(&answer, "state")));
    context.print(&answer, text);
    Ok(Exit::OK)
}

// ── Providers ───────────────────────────────────────────────────────────────────────────────────

/// The text of one limit: how much is left, and when it starts again.
fn limit_text(limit: &Value) -> String {
    let left = if yes(get(limit, "unlimited")) {
        "unlimited".to_owned()
    } else if let Some(percent) = get(limit, "percentRemaining") {
        format!("{}% left", show(Some(percent)))
    } else {
        "not available".to_owned()
    };
    let again = if yes(get(limit, "resetAt")) { format!(", starts again {}", when(get(limit, "resetAt"))) } else { String::new() };
    format!("{left}{again}")
}

/// "Mar 5" for a day this year, "Mar 5, 2027" for another year, as the US English calendar writes it.
fn short_date(ms: f64, now: i64) -> String {
    const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    let at = time::in_zone(ms as i64, None);
    let this_year = time::in_zone(now, None).year();
    let month = MONTHS[(usize::try_from(at.month()).unwrap_or(1)).clamp(1, 12) - 1];
    if at.year() == this_year { format!("{month} {}", at.day()) } else { format!("{month} {}, {}", at.day(), at.year()) }
}

fn next_expiry_text(reset_credits: Option<&Value>, now: i64) -> String {
    let Some(reset) = reset_credits.filter(|reset| yes(Some(reset))) else { return String::new() };
    if jsv::number(get(reset, "availableCount")) <= 0.0 {
        return String::new();
    }
    let Some(Value::Array(credits)) = get(reset, "credits") else { return String::new() };
    let mut soonest: Option<f64> = None;
    for credit in credits {
        if !matches!(get(credit, "status").and_then(Value::as_str), Some("available" | "unknown")) {
            continue;
        }
        let Some(Value::Number(expires)) = get(credit, "expiresAt") else { continue };
        let Some(expires) = expires.as_f64().filter(|expires| expires.is_finite() && *expires > now as f64) else { continue };
        if soonest.is_none_or(|best| expires < best) {
            soonest = Some(expires);
        }
    }
    soonest.map_or_else(String::new, |at| format!(" (expires {})", short_date(at, now)))
}

fn format_usage_entry(entry: &Value) -> String {
    let plan = if yes(get(entry, "plan")) { format!(": {}", safe(get(entry, "plan"))) } else { String::new() };
    let api = if get(entry, "account") == Some(&json!("api-key")) { " (an API key: billed by use, with no plan limits)" } else { "" };
    let mut lines = vec![format!("{}{plan}{api}", safe(get(entry, "name")))];
    let limits = items(get(entry, "limits"));
    if !limits.is_empty() {
        let pad = limits.iter().map(|limit| js::len(&safe(get(limit, "label")))).max().unwrap_or(0) + 2;
        for limit in limits {
            lines.push(format!("  {}{}", crate::output::pad_end(&safe(get(limit, "label")), pad), limit_text(limit)));
        }
    }
    if let Some(credits) = get(entry, "credits").filter(|credits| yes(Some(credits))) {
        lines.push(format!("  {}: {} {}", safe(get(credits, "label")), show(get(credits, "amount")), safe(get(credits, "unit"))));
    }
    if let Some(reset) = get(entry, "resetCredits").filter(|reset| yes(Some(reset)))
        && get(entry, "account") != Some(&json!("api-key"))
    {
        lines.push(format!("  Banked resets: {} available{}", show(get(reset, "availableCount")), next_expiry_text(Some(reset), time::now_ms())));
    }
    if yes(get(entry, "note")) {
        lines.push(format!("  {}", safe(get(entry, "note"))));
    }
    if yes(get(entry, "error")) {
        let from = if yes(get(entry, "updatedAt")) { format!(" These numbers are from {}.", when(get(entry, "updatedAt"))) } else { String::new() };
        lines.push(format!("  The last read failed: {}{from}", safe(get(entry, "error"))));
    }
    lines.join("\n")
}

fn providers_usage(context: &mut Context) -> Result<i32> {
    if context.args.len() > 1 {
        return Err(usage(PROVIDER));
    }
    let mut query = Map::new();
    query.insert("refresh".to_owned(), json!(context.flag("refresh")));
    if let Some(provider) = context.args.first() {
        query.insert("provider".to_owned(), json!(provider));
    }
    let list = context.call("providers.usage", [Value::Object(query)])?;
    let entries = items(Some(&list));
    let text = if entries.is_empty() {
        "No provider is switched on and signed in, so there is no plan to show. See `botkins providers list`.".to_owned()
    } else {
        entries.iter().map(format_usage_entry).collect::<Vec<_>>().join("\n\n")
    };
    context.print(&list, text);
    Ok(Exit::OK)
}

/// A random version 4 UUID, as `crypto.randomUUID()` writes it.
pub fn random_uuid() -> String {
    let mut bytes = [0u8; 16];
    if std::fs::File::open("/dev/urandom").and_then(|mut source| source.read_exact(&mut bytes)).is_err() {
        // Without a random source the time and process make a name that no other attempt has.
        let seed = time::now_ms() as u128 * 1_000_003 + u128::from(std::process::id());
        bytes = seed.to_le_bytes();
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &hex[0..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..32])
}

fn providers_reset_credit(context: &mut Context) -> Result<i32> {
    if context.args.len() > 1 {
        return Err(usage(PROVIDER));
    }
    let target = context.args.first().cloned().unwrap_or_else(|| "codex".to_owned());
    let credit = context.opt("credit").map(str::to_owned);
    let key = context.opt("idempotency-key").map_or_else(random_uuid, str::to_owned);
    if !confirm(context, &format!("Use 1 banked reset credit for {}? This resets the active usage limit window.", crate::shared::safe(&target)))? {
        context.note("Not used.");
        return Ok(Exit::FAILED);
    }
    let mut request = Map::new();
    request.insert("agreed".to_owned(), json!(true));
    request.insert("idempotencyKey".to_owned(), json!(key));
    if let Some(credit) = credit {
        request.insert("creditId".to_owned(), json!(credit));
    }
    let result = context.call("providers.resetCredit", [json!(target), Value::Object(request)])?;
    let headline = match get(&result, "outcome").and_then(Value::as_str) {
        Some("reset") => "ChatGPT usage limits reset.".to_owned(),
        Some("nothingToReset") => "Nothing to reset right now.".to_owned(),
        Some("noCredit") => "No banked resets available.".to_owned(),
        Some("alreadyRedeemed") => "That banked reset was already used.".to_owned(),
        _ => format!("Outcome: {}", safe(get(&result, "outcome"))),
    };
    let text = match get(&result, "usage").filter(|usage| yes(Some(usage))) {
        Some(report) => format!("{headline}\n\n{}", format_usage_entry(report)),
        None => headline,
    };
    context.print(&result, text);
    Ok(Exit::OK)
}

fn command_text(scan: &Value) -> String {
    let mut lines = vec![format!(
        "{}: {}{}",
        safe(get(scan, "command")),
        show(get(scan, "state")),
        if yes(get(scan, "explicit")) { " (chosen path)" } else { " (automatic)" }
    )];
    let selected = field(get(scan, "selected"), "path");
    for item in items(get(scan, "candidates")) {
        let label = if get(item, "path") == selected { Some(json!("Selected")) } else { get(item, "state").cloned() };
        let words: Vec<String> = [label.as_ref(), get(item, "path"), get(item, "version"), get(item, "source"), get(item, "message")]
            .into_iter()
            .filter(|word| yes(*word))
            .map(|word| safe(word))
            .collect();
        lines.push(format!("  {}", words.join("  ")));
    }
    for entry in items(get(scan, "access")) {
        lines.push(format!("  {}: {}", show(get(entry, "scope")), safe(get(entry, "message"))));
    }
    lines.join("\n")
}

fn providers_command(context: &mut Context) -> Result<i32> {
    let id = one(context, PROVIDER)?;
    let (path, auto, enable, disable) =
        (context.opt("path").map(str::to_owned), context.flag("auto"), context.opt("enable").map(str::to_owned), context.opt("disable").map(str::to_owned));
    let scope = enable.clone().or_else(|| disable.clone());
    if [path.is_some(), auto, enable.is_some(), disable.is_some()].into_iter().filter(|given| *given).count() > 1 {
        return Err(usage("Choose one command change at a time."));
    }
    if scope.as_deref().is_some_and(|scope| scope != "user" && scope != "system") {
        return Err(usage("Choose user or system."));
    }
    let scan = context.call("providers.scan", [json!(id)])?;
    if !yes(Some(&scan)) {
        return Err(CliError::new("This provider does not use a separate command."));
    }
    let (request, question) = if auto || path.is_some() {
        let question = if auto {
            "Find the command automatically?".to_owned()
        } else {
            format!("Run and use {} for {}?", crate::shared::safe(path.as_deref().unwrap_or_default()), crate::shared::safe(&id))
        };
        let chosen = if auto { Value::Null } else { json!(path) };
        (json!({"action": "select", "path": chosen}), question)
    } else if let Some(scope) = scope {
        let entry = items(get(&scan, "access")).iter().find(|item| get(item, "scope").and_then(Value::as_str) == Some(scope.as_str()));
        if field(entry, "enabled") == Some(&json!(enable.is_some())) {
            context.print_with(&scan, command_text);
            return Ok(Exit::OK);
        }
        if !yes(field(entry, "available")) {
            return Err(CliError::new(safe(Some(jsv::or(field(entry, "message"), &json!("This scope is unavailable."))))));
        }
        let question = format!(
            "{} the shortcut at {} for {}?",
            if enable.is_some() { "Add" } else { "Remove" },
            safe(field(entry, "path")),
            if scope == "system" { "all accounts" } else { "the host account" }
        );
        let mut request = Map::new();
        request.insert("action".to_owned(), json!(if enable.is_some() { "enable" } else { "disable" }));
        request.insert("scope".to_owned(), json!(scope));
        if let Some(revision) = field(entry, "revision") {
            request.insert("revision".to_owned(), revision.clone());
        }
        (Value::Object(request), question)
    } else {
        context.print_with(&scan, command_text);
        return Ok(Exit::OK);
    };
    context.err(&command_text(&scan));
    if !confirm(context, &question)? {
        context.note("Nothing changed.");
        return Ok(Exit::FAILED);
    }
    let mut request = request.as_object().cloned().unwrap_or_default();
    request.insert("confirmed".to_owned(), json!(true));
    let done = context.call("providers.command", [json!(id), Value::Object(request)])?;
    context.print_with(&done, command_text);
    Ok(Exit::OK)
}

/// Follows an install through the events the service reads from it: what it prints is shown as it comes. A question that
/// the install asks is put to the person at a terminal. With no terminal nobody can answer it, and the install goes on.
/// Returns what the install ended with, and what it printed.
fn follow_install(context: &mut Context, session: &Value) -> Result<(Option<Value>, Vec<Value>)> {
    let cancel = |context: &Context| {
        // (Stopping is best effort: the install may be over already.)
        let _ = context.call("providers.install.cancel", [session.clone()]);
    };
    let watch = Interrupt::watch();
    let mut output = Vec::new();
    let mut after = 0.0_f64;
    let outcome = (|| -> Result<Option<Value>> {
        loop {
            if watch.taken() {
                cancel(context);
            }
            let view = context.call("providers.install.read", [session.clone(), json!(after)])?;
            after = after.max(match get(&view, "next") {
                None | Some(Value::Null) => 0.0,
                next => jsv::number(next),
            });
            for event in items(get(&view, "events")) {
                let kind = get(event, "type").and_then(Value::as_str);
                if kind == Some("output") || kind == Some("open") {
                    let line = if kind == Some("output") {
                        get(event, "text").cloned().unwrap_or(Value::Null)
                    } else {
                        json!(format!("page: {}", show(get(event, "url"))))
                    };
                    let shown = if get(event, "text").is_none() && kind == Some("output") { "undefined".to_owned() } else { js::string(&line) };
                    output.push(line);
                    if !context.json {
                        let text = format!("{}\n", context.color.dim(&format!("  {}", crate::shared::safe(&shown))));
                        context.stdout.write(&text);
                    }
                } else if kind == Some("prompt") && !yes(get(&view, "done")) && context.stdin.is_tty() && !context.json {
                    let hidden = get(event, "secret") == Some(&json!(true));
                    let question = format!("{}> ", if yes(get(event, "text")) { format!("{}\n", safe(get(event, "text"))) } else { String::new() });
                    let line = ask(context, &question, hidden)?;
                    if let Err(error) = context.call("providers.install.input", [session.clone(), json!(line)]) {
                        context.note(&error.message);
                    }
                }
            }
            if yes(get(&view, "done")) {
                if yes(get(&view, "error")) {
                    return Err(CliError::exit(safe(get(&view, "error")), Exit::FAILED, Some("INSTALL_FAILED")));
                }
                return Ok(get(&view, "result").cloned());
            }
        }
    })();
    // A person who stops at a question (Ctrl-C) ends the install too: it is not left running with nobody to see it.
    if outcome.as_ref().is_err_and(|error| error.is("CANCELLED")) {
        cancel(context);
    }
    Ok((outcome?, output))
}

fn providers_install(context: &mut Context) -> Result<i32> {
    let provider = one(context, PROVIDER)?;
    let plan = context.call("providers.installPlan", [json!(provider)])?;
    // Shown even with --yes and with --json: what runs on this computer is in the caller's own record.
    let guide = if yes(get(&plan, "url")) { format!("\nThe provider's guide: {}", safe(get(&plan, "url"))) } else { String::new() };
    context.err(&format!(
        "This runs a command in a shell on this computer, as the user that runs Botkins, to install {}:\n  {}{guide}",
        safe(get(&plan, "name")),
        safe(get(&plan, "command"))
    ));
    if !confirm(context, "Let Botkins run it?")? {
        context.note("Not installed.");
        return Ok(Exit::FAILED);
    }
    let started = context.call(
        "providers.install",
        [get(&plan, "id").cloned().unwrap_or(Value::Null), json!({"command": get(&plan, "command").cloned().unwrap_or(Value::Null)})],
    )?;
    let (result, output) = follow_install(context, get(&started, "session").unwrap_or(&Value::Null))?;
    let mut done = Map::new();
    done.insert("done".to_owned(), json!(true));
    if let Some(id) = get(&plan, "id") {
        done.insert("id".to_owned(), id.clone());
    }
    if let Some(Value::Object(fields)) = &result {
        for (key, value) in fields {
            done.insert(key.clone(), value.clone());
        }
    }
    done.insert("output".to_owned(), Value::Array(output));
    let version = if yes(field(result.as_ref(), "version")) { format!(" ({})", safe(field(result.as_ref(), "version"))) } else { String::new() };
    let id = show(get(&plan, "id"));
    let text = format!(
        "Installed {}{version}. Sign it in with `botkins providers login {id}`. For access outside Botkins, see `botkins providers command {id}`.",
        safe(get(&plan, "name"))
    );
    context.print(&Value::Object(done), text);
    Ok(Exit::OK)
}

fn providers_update(context: &mut Context) -> Result<i32> {
    let all = context.flag("all");
    if all && !context.args.is_empty() {
        return Err(usage("Give either a provider id or --all, not both."));
    }
    if !all && context.args.len() != 1 {
        return Err(usage("Name the provider to update, or pass --all."));
    }
    let target = if all { "all".to_owned() } else { context.args[0].clone() };
    let channel = context.opt("channel").map(str::to_owned);
    if channel.as_deref().is_some_and(|channel| channel != "stable" && channel != "prerelease") {
        return Err(usage("Use --channel stable or --channel prerelease."));
    }
    let channel = channel.filter(|channel| !channel.is_empty());
    if channel.is_some() && all {
        return Err(usage("Give --channel with one provider, not --all."));
    }
    let mut args = vec![json!(target)];
    if let Some(channel) = &channel {
        args.push(json!({"channel": channel}));
    }
    let preview = context.call_with("providers.updatePlan", args)?;
    let plans = items(field(Some(&preview), "plans"));
    if channel.is_some() && !yes(field(plans.first(), "runtime")) {
        return Err(usage("This host doesn't support a Copilot runtime channel for that provider."));
    }
    if plans.is_empty() {
        context.print(&json!({"all": all, "results": []}), "No provider updates available.");
        return Ok(Exit::OK);
    }
    let runnable: Vec<&Value> = plans.iter().filter(|plan| yes(get(plan, "canUpdate"))).collect();
    if runnable.is_empty() {
        let lines: Vec<String> = plans
            .iter()
            .map(|plan| {
                let reason = if yes(get(plan, "reason")) { show(get(plan, "reason")) } else { "cannot update automatically.".to_owned() };
                format!("{}: {}", safe(get(plan, "name")), crate::shared::safe(&reason))
            })
            .collect();
        context.print(&json!({"all": all, "plans": plans, "results": []}), lines.join("\n"));
        return Ok(Exit::FAILED);
    }
    let summary: Vec<String> = runnable
        .iter()
        .map(|plan| {
            let runtime = get(plan, "runtime").filter(|runtime| yes(Some(runtime)));
            let mut line = format!("  {}{}", safe(get(plan, "name")), if runtime.is_some() { " SDK" } else { "" });
            if yes(get(plan, "installedVersion")) && yes(get(plan, "latestVersion")) && (runtime.is_none() || yes(get(plan, "sdkUpdateAvailable"))) {
                line += &format!(" ({} -> {})", safe(get(plan, "installedVersion")), safe(get(plan, "latestVersion")));
            } else if yes(get(plan, "installedVersion")) {
                line += &format!(" ({})", safe(get(plan, "installedVersion")));
            }
            if let Some(runtime) = runtime {
                line += "\n    runtime: ";
                if yes(get(runtime, "installedVersion")) && yes(get(runtime, "latestVersion")) && yes(get(runtime, "updateAvailable")) {
                    line += &format!("{} -> {}", safe(get(runtime, "installedVersion")), safe(get(runtime, "latestVersion")));
                } else {
                    line += &safe(Some(jsv::or(get(runtime, "installedVersion"), &json!("unknown"))));
                }
                if yes(get(runtime, "source")) {
                    line += &format!(" ({}, {})", safe(get(runtime, "source")), safe(Some(jsv::or(get(runtime, "channel"), &json!("stable")))));
                }
                if yes(get(runtime, "fallbackReason")) {
                    line += &format!("\n    {}", safe(get(runtime, "fallbackReason")));
                }
            }
            if yes(get(plan, "binaryPath")) {
                line += &format!("\n    copy in use: {}", safe(get(plan, "binaryPath")));
            }
            if yes(get(plan, "command")) {
                line += &format!("\n    command: {}", safe(get(plan, "command")));
            }
            line
        })
        .collect();
    context.err(&format!("Botkins will install these updates on this computer when each provider is idle:\n{}", summary.join("\n")));
    let question =
        if runnable.len() == 1 { format!("Update {} now?", safe(get(runnable[0], "name"))) } else { format!("Update {} providers now?", runnable.len()) };
    if !confirm(context, &question)? {
        context.note("Not updated.");
        return Ok(Exit::FAILED);
    }
    let mut request = Map::new();
    request.insert("agreed".to_owned(), json!(true));
    if let Some(channel) = &channel {
        request.insert("channel".to_owned(), json!(channel));
    }
    let outcome = context.call("providers.update", [json!(target), Value::Object(request)])?;
    let results = items(field(Some(&outcome), "results"));
    let failed = results.iter().any(|result| !yes(get(result, "ok")));
    let text = results
        .iter()
        .map(|r| {
            if !yes(get(r, "ok")) {
                return format!("{}: failed ({})", safe(either(get(r, "name"), get(r, "id"))), safe(get(r, "error")));
            }
            let (previous, version) = (get(r, "previousVersion"), get(r, "version"));
            let ver = if yes(previous) && yes(version) && previous != version {
                format!("{} -> {}", safe(previous), safe(version))
            } else if yes(version) {
                safe(version)
            } else {
                "updated".to_owned()
            };
            let runtime = field(get(r, "runtime"), "installedVersion");
            let runtime_part = if yes(runtime) { format!(" · runtime {}", safe(runtime)) } else { String::new() };
            let models = if yes(get(r, "modelsRefreshed")) {
                let count = get(r, "modelCount");
                format!(" · refreshed {} model{}", show(count), if count == Some(&json!(1)) { "" } else { "s" })
            } else {
                String::new()
            };
            let fallback = field(get(r, "runtime"), "fallbackReason");
            let fallback_part = if yes(fallback) { format!(" · {}", safe(fallback)) } else { String::new() };
            format!("{}: {}{ver}{runtime_part}{models}{fallback_part}", safe(get(r, "name")), if yes(get(r, "runtime")) { "SDK " } else { "" })
        })
        .collect::<Vec<_>>()
        .join("\n");
    context.print(&outcome, text);
    Ok(if failed { Exit::FAILED } else { Exit::OK })
}

fn providers_disconnect(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage("Name the provider and the model service (see `botkins providers services <provider>`)."));
    }
    let (provider, service) = (context.args[0].clone(), context.args[1].clone());
    if !confirm(
        context,
        &format!(
            "Disconnect {} from {}? Its key or sign-in is removed, and its models are no longer offered.",
            crate::shared::safe(&service),
            crate::shared::safe(&provider)
        ),
    )? {
        context.note("Not disconnected.");
        return Ok(Exit::FAILED);
    }
    let done = context.call("providers.disconnectService", [json!(provider), json!(service), json!({"agreed": true})])?;
    let text = format!("Disconnected {} from {}.", safe(get(&done, "name")), safe(get(&done, "provider")));
    context.print(&done, text);
    Ok(Exit::OK)
}
