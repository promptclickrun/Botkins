//! The commands of `desktop/cli/commands/apps.mjs`.

use std::{
    collections::HashSet,
    thread,
    time::{Duration, Instant},
};

use crate::args::Opt;
use crate::tree::Node;
use crate::{
    context::Context,
    input::confirm,
    jsv::{self, field, get, items, length, show, yes},
    output::{CliError, Exit, Result, table, usage},
    shared::safe,
    terminal::Interrupt,
};
use bk_base::{Map, Value, js, json};

/// The commands of `cli/commands/apps.mjs`.
pub fn commands() -> Vec<(&'static str, Node)> {
    vec![
        ("apps", Node::group("The apps of your Composio account: list them, see their accounts, connect and remove one", vec![
                ("list", Node::leaf("List the apps that Composio connects, most used first", "botkins apps list [<search>] [--category <id>] [--limit <n>] [--categories]", apps_list)
                    .options(vec![Opt::text("category", "id", "Only the apps of one category (`--categories` lists them)"), Opt::text("limit", "n", "How many apps to show (40 without it)"), Opt::flag("categories", "List the categories with how many apps each has, instead of the apps")])
                    .details("The list is Composio's public one, kept on this computer and checked again at most once an hour. It needs no sign-in.")
                    .arguments(json!([{"name":"search","required":false}]))),
                ("connected", Node::leaf("List the apps that have a connected account", "botkins apps connected", apps_connected)
                    .details("Needs the computer's Composio tool, signed in. Add the Composio tool and sign it in: `botkins tools add composio --url https://connect.composio.dev/mcp`, then `botkins tools sign-in composio`. Or Sign in with Composio in Marketplace › Apps of the app's window.")),
                ("accounts", Node::leaf("Show the accounts of one app or more", "botkins apps accounts <app>…", apps_accounts)
                    .details("An app is named by its slug or its name (`botkins apps list`). The id of an account is what `botkins apps remove` takes.")
                    .arguments(json!([{"name":"app","required":true,"many":true}]))),
                ("connect", Node::leaf("Start connecting an app: print the page to sign in on", "botkins apps connect <app> [--wait] [--chat <chat>]", apps_connect)
                    .options(vec![Opt::flag("wait", "Wait until the new account is connected (ten minutes at most; Ctrl-C stops)"), Opt::text("chat", "chat", "Press Connect on the card a bot showed in this chat (`botkins chat list` gives its id); the chat goes on once the app is connected")])
                    .details("Add the Composio tool and sign it in: `botkins tools add composio --url https://connect.composio.dev/mcp`, then `botkins tools sign-in composio`. Or Sign in with Composio in Marketplace › Apps of the app's window.\n\nOpen the page in a browser, on any computer, and sign in to the app there. With --wait the command ends when the new account is connected, and an account that was never finished is taken away again.\n\nWith --chat it is the chat's Connect card: the window, a phone and this command share one page, and the card shows how it stands.")
                    .arguments(json!([{"name":"app","required":true}]))),
                ("dismiss", Node::leaf("Dismiss the card a bot showed to connect an app", "botkins apps dismiss <app> --chat <chat>", apps_dismiss)
                    .options(vec![Opt::text("chat", "chat", "The chat that shows the card (`botkins chat list` gives its id)")])
                    .details("This is Not now on the chat's Connect card, for the window and every phone. The bot is told with your next message. An app that is already connected stays connected. `botkins apps connect <app> --chat <chat>` connects it after all.")
                    .arguments(json!([{"name":"app","required":true}]))),
                ("remove", Node::leaf("Remove an account of an app from your Composio account", "botkins apps remove <app> <account> [--yes]", apps_remove)
                    .options(vec![Opt::flag("yes", "Don't ask first")])
                    .details("`botkins apps accounts <app>` lists the accounts with their ids. Bots stop using that account. It asks first; with no terminal it needs --yes.")
                    .arguments(json!([{"name":"app","required":true},{"name":"account","required":true}]))),
            ])),
    ]
}

/// Waiting for an account or for a chat's card stops after this long.
const LIMIT: Duration = Duration::from_secs(10 * 60);

fn said(value: &Value, key: &str) -> String {
    jsv::safe(get(value, key))
}

fn value_of(value: &Value, key: &str) -> Value {
    get(value, key).cloned().unwrap_or(Value::Null)
}

fn is_active(account: &Value) -> bool {
    get(account, "status").and_then(Value::as_str) == Some("active")
}

/// The keys of `value` that it has, in the order named.
fn only(value: &Value, keys: &[&str]) -> Map {
    keys.iter().filter_map(|key| get(value, key).map(|held| ((*key).to_owned(), held.clone()))).collect()
}

fn account_line(account: &Value) -> String {
    let status = match get(account, "status").and_then(Value::as_str) {
        Some("active") => "connected",
        Some("pending") => "waiting",
        Some("failed") => "needs sign-in",
        Some("other") => "other",
        _ => "undefined",
    };
    let label = if yes(get(account, "label")) { format!("   {}", said(account, "label")) } else { String::new() };
    format!("  {}   {status}{label}", said(account, "id"))
}

fn card_words(view: &Value, unknown: &'static str) -> &'static str {
    match get(view, "status").and_then(Value::as_str) {
        Some("connected") => "is connected. The chat goes on.",
        Some("needed") => "isn't connected yet.",
        Some("failed") => "wasn't connected.",
        Some("expired") => "wasn't connected: the page expired.",
        Some("sign_in") => "can't be connected until Composio is signed in.",
        Some("unavailable") => "can't be connected: this chat's bot can't use Composio.",
        Some("dismissed") => "wasn't connected: the card was dismissed.",
        Some("withdrawn") => "is no longer needed: the bot took its card back.",
        _ => unknown,
    }
}

fn noted(view: &Value) -> String {
    if yes(get(view, "note")) { format!(" {}", said(view, "note")) } else { String::new() }
}

/// Waits one step of a poll (3 s for the first two minutes, then 10 s). False when Ctrl-C came.
fn wait_step(watch: &Interrupt, since: Instant) -> bool {
    let step = Duration::from_secs(if since.elapsed() < Duration::from_secs(120) { 3 } else { 10 });
    let until = Instant::now() + step;
    loop {
        if watch.taken() {
            return false;
        }
        let left = until.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return true;
        }
        thread::sleep(left.min(Duration::from_millis(100)));
    }
}

/// Waits until the app has an active account it did not have before.
fn wait_for_account(context: &mut Context, started: &Value, known: &HashSet<String>) -> Option<Value> {
    let slug = show(get(started, "slug"));
    let watch = Interrupt::watch();
    let since = Instant::now();
    while since.elapsed() < LIMIT {
        if !wait_step(&watch, since) {
            break;
        }
        match context.call("apps.accounts", [json!([value_of(started, "slug")])]) {
            Err(error) => context.note(&safe(&error.message)),
            Ok(found) => {
                let accounts = items(field(get(&found, &slug), "accounts"));
                if let Some(fresh) = accounts.iter().find(|account| is_active(account) && !known.contains(&show(get(account, "id")))) {
                    return Some(fresh.clone());
                }
            }
        }
    }
    // Abandoned: the waiting account is taken away, so tries don't pile up in Composio.
    if yes(get(started, "pendingId")) {
        let _ = context.call("apps.remove", [value_of(started, "slug"), value_of(started, "pendingId")]);
    }
    None
}

/// `apps connect <app> --chat <chat>`: presses Connect on the chat's card, and with --wait follows it until it settles.
fn connect_card(context: &mut Context, chat: &str) -> Result<i32> {
    let started = context.call("apps.connect", [json!(context.args[0]), json!({"chat": chat})])?;
    let name = said(&started, "name");
    if !yes(get(&started, "page")) || !context.flag("wait") {
        context.print_with(&started, |view| {
            let name = said(view, "name");
            if yes(get(view, "page")) {
                format!(
                    "Open this page to connect {name}:\n  {}\n\n`botkins apps connect {} --chat {} --wait` waits for it.",
                    said(view, "page"),
                    show(get(view, "slug")),
                    show(get(view, "chat"))
                )
            } else {
                format!("{name} {}{}", card_words(view, "is waiting."), noted(view))
            }
        });
        return Ok(Exit::OK);
    }
    if context.json {
        let line = Value::Object(only(&started, &["slug", "name", "chat", "card", "page"]));
        context.line(&line, "");
    } else {
        context.stdout.write(&format!("Open this page to connect {name}:\n  {}\n\nWaiting for {name}…\n", said(&started, "page")));
    }
    let mut view = started.clone();
    {
        let watch = Interrupt::watch();
        let since = Instant::now();
        while get(&view, "status").and_then(Value::as_str) == Some("waiting") && since.elapsed() < LIMIT {
            if !wait_step(&watch, since) {
                break;
            }
            match context.call("apps.card", [value_of(&started, "slug"), json!(chat)]) {
                Ok(now) => view = now,
                Err(error) => context.note(&safe(&error.message)),
            }
        }
    }
    if get(&view, "status").and_then(Value::as_str) != Some("connected") {
        return Err(CliError::exit(format!("{name} {}{}", card_words(&view, "wasn't connected."), noted(&view)), Exit::FAILED, Some("NOT_CONNECTED")));
    }
    if context.json {
        let line = Value::Object(only(&view, &["slug", "chat", "card", "status"]));
        context.line(&line, "");
    } else {
        context.stdout.write(&format!("{name} is connected. The chat goes on.\n"));
    }
    Ok(Exit::OK)
}

fn apps_list(context: &mut Context) -> Result<i32> {
    if context.args.len() > 1 {
        return Err(usage("Give one search at most. Put a search of several words in quotes."));
    }
    let mut query = Map::new();
    for (key, value) in [("query", context.args.first().map(String::as_str)), ("category", context.opt("category")), ("limit", context.opt("limit"))] {
        if let Some(value) = value {
            query.insert(key.to_owned(), json!(value));
        }
    }
    let found = context.call("apps.list", [Value::Object(query)])?;
    if context.flag("categories") {
        let categories = value_of(&found, "categories");
        context.print_with(&categories, |list| {
            let rows: Vec<Vec<String>> =
                items(Some(list)).iter().map(|entry| vec![said(entry, "id"), said(entry, "name"), show(get(entry, "count"))]).collect();
            table(&["CATEGORY", "NAME", "APPS"], &rows)
        });
        return Ok(Exit::OK);
    }
    context.print_with(&found, |view| {
        let apps = items(get(view, "apps"));
        if apps.is_empty() {
            return "No apps match.".to_owned();
        }
        let rows: Vec<Vec<String>> = apps
            .iter()
            .map(|kit| {
                let about =
                    if yes(get(kit, "noAuth")) { safe(&format!("No sign-in needed. {}", show(get(kit, "description")))) } else { said(kit, "description") };
                vec![jsv::cell(get(kit, "slug")), said(kit, "name"), js::head(&about, 70).to_owned()]
            })
            .collect();
        let more = if jsv::number(get(view, "total")) > apps.len() as f64 {
            format!("\n{} of {}. --limit shows more.", apps.len(), show(get(view, "total")))
        } else {
            String::new()
        };
        table(&["APP", "NAME", "ABOUT"], &rows) + &more
    });
    Ok(Exit::OK)
}

fn apps_connected(context: &mut Context) -> Result<i32> {
    let found = context.call("apps.connected", [])?;
    context.print_with(&found, |view| {
        if !yes(get(view, "known")) {
            return "Composio didn't say which apps are connected. Ask about one with `botkins apps accounts <app>`.".to_owned();
        }
        let apps = items(get(view, "apps"));
        if apps.is_empty() {
            return "Nothing connected yet.".to_owned();
        }
        let rows: Vec<Vec<String>> = apps
            .iter()
            .map(|kit| {
                let active = items(get(kit, "accounts")).iter().filter(|account| is_active(account)).count();
                let accounts = if active > 0 { active.to_string() } else { "?".to_owned() };
                vec![jsv::cell(get(kit, "slug")), said(kit, "name"), accounts]
            })
            .collect();
        table(&["APP", "NAME", "ACCOUNTS"], &rows)
    });
    Ok(Exit::OK)
}

fn apps_accounts(context: &mut Context) -> Result<i32> {
    if context.args.is_empty() {
        return Err(usage("Give one app or more (see `botkins apps list`)."));
    }
    let found = context.call("apps.accounts", [json!(context.args)])?;
    context.print_with(&found, |view| {
        view.as_object()
            .map(|entries| {
                entries
                    .iter()
                    .map(|(slug, entry)| {
                        let accounts = items(get(entry, "accounts"));
                        let lines = if length(get(entry, "accounts")) > 0 {
                            accounts.iter().map(account_line).collect::<Vec<_>>().join("\n")
                        } else {
                            "  No accounts.".to_owned()
                        };
                        format!("{} ({slug})\n{lines}", said(entry, "name"))
                    })
                    .collect::<Vec<_>>()
                    .join("\n\n")
            })
            .unwrap_or_default()
    });
    Ok(Exit::OK)
}

fn apps_connect(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Give the app to connect (see `botkins apps list`)."));
    }
    if let Some(chat) = context.opt("chat").map(str::to_owned) {
        return connect_card(context, &chat);
    }
    let wait = context.flag("wait");
    let mut known = HashSet::new();
    if wait {
        let before = context.call("apps.accounts", [json!([context.args[0]])])?;
        let first = before.as_object().and_then(|all| all.values().next());
        known.extend(items(field(first, "accounts")).iter().filter(|account| is_active(account)).map(|account| show(get(account, "id"))));
    }
    let started = context.call("apps.connect", [json!(context.args[0])])?;
    let name = said(&started, "name");
    if !yes(get(&started, "page")) {
        let fresh = items(get(&started, "accounts")).iter().find(|account| is_active(account) && !known.contains(&show(get(account, "id")))).cloned();
        let Some(fresh) = fresh else {
            return Err(CliError::exit(format!("Composio couldn't start connecting {name}."), Exit::FAILED, Some("NOT_STARTED")));
        };
        let mut done = started.as_object().cloned().unwrap_or_default();
        done.insert("connected".to_owned(), fresh);
        context.print(&Value::Object(done), format!("{name} is connected."));
        return Ok(Exit::OK);
    }
    if !wait {
        context.print_with(&started, |started| {
            format!(
                "Open this page to connect {}:\n  {}\n\n`botkins apps accounts {}` shows the account once it is connected.",
                said(started, "name"),
                said(started, "page"),
                show(get(started, "slug"))
            )
        });
        return Ok(Exit::OK);
    }
    if context.json {
        let mut line = only(&started, &["slug", "name", "page"]);
        if yes(get(&started, "pendingId")) {
            line.insert("pendingId".to_owned(), value_of(&started, "pendingId"));
        }
        context.line(&Value::Object(line), "");
    } else {
        context.stdout.write(&format!("Open this page to connect {name}:\n  {}\n\nWaiting for {name}…\n", said(&started, "page")));
    }
    let Some(fresh) = wait_for_account(context, &started, &known) else {
        return Err(CliError::exit(format!("{name} wasn't connected."), Exit::FAILED, Some("NOT_CONNECTED")));
    };
    if context.json {
        let mut line = only(&started, &["slug"]);
        line.insert("connected".to_owned(), fresh);
        context.line(&Value::Object(line), "");
    } else {
        let label = if yes(get(&fresh, "label")) { format!(" as {}", said(&fresh, "label")) } else { String::new() };
        context.stdout.write(&format!("{name} is connected{label}.\n"));
    }
    Ok(Exit::OK)
}

fn apps_dismiss(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Give the app whose card to dismiss (see `botkins apps list`)."));
    }
    let Some(chat) = context.opt("chat").filter(|chat| !chat.is_empty()).map(str::to_owned) else {
        return Err(usage("Give the chat that shows the card with --chat."));
    };
    let dismissed = context.call("apps.dismiss", [json!(context.args[0]), json!(chat)])?;
    context.print_with(&dismissed, |view| {
        let name = said(view, "name");
        if get(view, "status").and_then(Value::as_str) == Some("dismissed") {
            format!("Dismissed the card to connect {name}.")
        } else {
            format!("{name} {}", card_words(view, "has no open card."))
        }
    });
    Ok(Exit::OK)
}

fn apps_remove(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage("Give the app and the account's id (`botkins apps accounts <app>` lists them)."));
    }
    let app = context.args[0].clone();
    if !confirm(context, &format!("Remove this account of {} from your Composio account?", safe(&app)))? {
        return Ok(Exit::FAILED);
    }
    let done = context.call("apps.remove", [json!(app), json!(context.args[1])])?;
    context.print_with(&done, |done| format!("Removed the {} account.", said(done, "name")));
    Ok(Exit::OK)
}
