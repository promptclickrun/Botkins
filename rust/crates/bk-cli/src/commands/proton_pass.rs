//! The commands of `desktop/cli/commands/proton-pass.mjs`, under `botkins password-managers`.

use std::{
    thread,
    time::{Duration, Instant},
};

use crate::{
    context::{Context, Line},
    input::{ask, confirm},
    jsv::{self, get, items, show, yes},
    output::{CliError, Exit, Result, usage},
    shared::safe,
    terminal::Interrupt,
};
use bk_base::{Map, Value, js, json};
use regex::Regex;
use url::Url;

/// The address of a sign-in page in what the tool printed: only an `https` address of Proton's
/// `account.proton.me` (or a sub-domain), with no name, password or port. (Copied from
/// `bk_credentials::proton::login`, without the rest of that crate.)
fn proton_page(output: &str) -> Option<String> {
    static ADDRESS: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    static HOST: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    // `\s` is JavaScript's: no U+0085, with U+FEFF.
    let address = ADDRESS.get_or_init(|| {
        Regex::new(r#"(?i)https?://[^\x{9}-\x{d} \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}<>"'`\x{1b}]+"#)
            .expect("a fixed pattern")
    });
    let host = HOST.get_or_init(|| Regex::new(r"(?i)^(?:[a-z0-9-]+\.)*account\.proton\.me$").expect("a fixed pattern"));
    for found in address.find_iter(output) {
        let candidate = found.as_str();
        let rest = candidate.get(..8).filter(|scheme| scheme.eq_ignore_ascii_case("https://")).map(|_| &candidate[8..]);
        let Some(authority) = rest.map(|rest| rest.split(['/', '?', '#']).next().unwrap_or("")).filter(|authority| !authority.is_empty()) else { continue };
        if !host.is_match(authority) || candidate.contains('\\') {
            continue;
        }
        if let Ok(url) = Url::parse(candidate)
            && url.as_str().len() <= 4096
            && url.username().is_empty()
            && url.password().is_none()
            && url.port().is_none()
        {
            return Some(url.as_str().to_owned());
        }
    }
    None
}

/// What Ctrl-C during a sign-in ends the command with.
fn canceled() -> CliError {
    CliError::exit("Canceled.", 130, Some("CANCELLED"))
}

fn alive(watch: &Interrupt) -> Result<()> {
    if watch.taken() {
        return Err(canceled());
    }
    Ok(())
}

fn named(context: &Context) -> Result<()> {
    if context.args.len() != 1 || context.args[0] != "proton-pass" {
        return Err(usage("Specify proton-pass as the password manager."));
    }
    Ok(())
}

fn consent(plan: &Value) -> String {
    format!(
        "Botkins will download Proton's pass-cli {} from {}, check it matches SHA-256 {}, and keep it at {}. Botkins runs it only to read fields you link.",
        show(get(plan, "version")),
        show(get(plan, "url")),
        show(get(plan, "sha256")),
        show(get(plan, "destination"))
    )
}

/// The vaults to share, from --vaults or from the list at the terminal.
fn choose(context: &mut Context, session: &Value, offered: &[Value]) -> Result<Value> {
    let mut answer = Map::new();
    answer.insert("session".to_owned(), session.clone());
    let id = |vault: &Value| get(vault, "id").cloned().unwrap_or(Value::Null);
    if let Some(names) = context.opt("vaults") {
        let mut requested: Vec<&str> = Vec::new();
        for name in names.split(',').map(js::trim).filter(|name| !name.is_empty()) {
            if !requested.contains(&name) {
                requested.push(name);
            }
        }
        let selected: Vec<Vec<&Value>> =
            requested.iter().map(|name| offered.iter().filter(|vault| get(vault, "name").and_then(Value::as_str) == Some(*name)).collect()).collect();
        if requested.is_empty() || selected.iter().any(|matches| matches.len() != 1) {
            return Err(usage("Use exact, unique vault names in --vaults. For duplicate names, use the interactive vault picker."));
        }
        answer.insert("vaultIds".to_owned(), selected.iter().map(|matches| id(matches[0])).collect());
        answer.insert("createDedicated".to_owned(), json!(false));
        return Ok(Value::Object(answer));
    }
    if !context.stdin.is_tty() {
        return Err(usage("Choose vaults with --vaults when there's no terminal."));
    }
    for (index, vault) in offered.iter().enumerate() {
        let suggested = if yes(get(vault, "suggested")) { " (suggested)" } else { "" };
        context.err(&format!("{}. {}{suggested}", index + 1, jsv::safe(get(vault, "name"))));
    }
    context.err(&format!("{}. Create a vault for Botkins", offered.len() + 1));
    let typed = ask(context, "Share which vaults? Enter numbers separated by commas: ", false)?;
    let mut picked: Vec<f64> = Vec::new();
    for part in typed.split(',') {
        let index = js::to_number(&json!(js::trim(part))) - 1.0;
        if !picked.iter().any(|held| *held == index || (held.is_nan() && index.is_nan())) {
            picked.push(index);
        }
    }
    let count = offered.len() as f64;
    if picked.is_empty() || picked.iter().any(|i| !i.is_finite() || i.fract() != 0.0 || *i < 0.0 || *i > count) {
        return Err(usage("Enter valid numbers from the vault list."));
    }
    answer.insert("vaultIds".to_owned(), picked.iter().filter(|i| **i < count).map(|i| id(&offered[*i as usize])).collect());
    answer.insert("createDedicated".to_owned(), json!(picked.contains(&count)));
    Ok(Value::Object(answer))
}

/// The account's extra password: a line of a pipe, or a hidden question.
fn extra_password(context: &mut Context) -> Result<String> {
    let typed = if context.stdin.is_tty() {
        ask(context, "Proton Pass extra password: ", true)?
    } else {
        match context.stdin.read_line("", &mut *context.stderr)? {
            Line::Answer(line) => line,
            Line::Ended => String::new(),
        }
    };
    if typed.is_empty() {
        return Err(usage("Enter your Proton Pass extra password through the hidden prompt or standard input."));
    }
    Ok(typed)
}

/// Waits a quarter of a second between two reads; Ctrl-C ends it.
fn pause(watch: &Interrupt) -> Result<()> {
    let until = Instant::now() + Duration::from_millis(250);
    loop {
        alive(watch)?;
        let left = until.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Ok(());
        }
        thread::sleep(left.min(Duration::from_millis(50)));
    }
}

/// Follows a sign-in until it is done. One that is left in the middle is canceled on the computer.
fn follow(context: &mut Context, session: &Value) -> Result<Value> {
    let watch = Interrupt::watch();
    let mut done = false;
    let outcome = (|| -> Result<Value> {
        let mut after = Some(json!(0));
        loop {
            alive(&watch)?;
            let mut read = Map::new();
            read.insert("session".to_owned(), session.clone());
            if let Some(after) = &after {
                read.insert("after".to_owned(), after.clone());
            }
            let view = context.call("protonPass.signInRead", [Value::Object(read)])?;
            done = yes(get(&view, "done"));
            if yes(get(&view, "error")) {
                let code = jsv::show_or(get(&view, "code"), "PROTON_PASS");
                return Err(CliError::exit(show(get(&view, "error")), Exit::FAILED, Some(&code)));
            }
            if done {
                return Ok(get(&view, "result").cloned().unwrap_or(Value::Null));
            }
            for event in items(get(&view, "events")) {
                alive(&watch)?;
                match get(event, "type").and_then(Value::as_str) {
                    Some("open") => {
                        let Some(url) = get(event, "url").and_then(Value::as_str).and_then(proton_page) else {
                            return Err(CliError::new("The computer didn't provide a Proton sign-in page."));
                        };
                        context.err(&format!("Open Proton's page: {url}"));
                    }
                    Some("extra-password") => {
                        if jsv::number(get(event, "attempt")) > 1.0 {
                            context.err("Proton didn't accept that extra password. Try again.");
                        }
                        let password = extra_password(context)?;
                        alive(&watch)?;
                        context.call("protonPass.signInInput", [json!({"session": session, "extraPassword": password})])?;
                    }
                    Some("choose-vaults") => {
                        let answer = choose(context, session, items(get(event, "vaults")))?;
                        context.call("protonPass.signInInput", [answer])?;
                    }
                    Some("step") if get(event, "name").and_then(Value::as_str) == Some("setting-up") => {
                        context.err("Setting up Proton Pass…");
                    }
                    _ => {}
                }
            }
            after = get(&view, "next").cloned();
            pause(&watch)?;
        }
    })();
    if !done && context.call("protonPass.signInCancel", [json!({"session": session})]).is_err() {
        context.err("Botkins couldn't cancel Proton Pass setup on the computer.");
    }
    outcome
}

fn print(context: &mut Context, result: &Value) -> Result<i32> {
    let connected = matches!(get(result, "state").and_then(Value::as_str), Some("ready" | "expiring"));
    let ends = match get(result, "expiresAt") {
        // A time that is not one ends the command, as `toISOString` does.
        Some(at) if connected && !context.json && yes(Some(at)) => Some(jsv::iso(Some(at))?),
        _ => None,
    };
    context.print_with(result, |result| {
        if !connected {
            return format!("Proton Pass: {}.", jsv::safe(get(result, "state")));
        }
        let account = if yes(get(result, "account")) { format!(" as {}", jsv::safe(get(result, "account"))) } else { String::new() };
        let until = ends.as_ref().map_or_else(|| ".".to_owned(), |ends| format!(". Access ends {}.", js::head(ends, 10)));
        format!("Proton Pass is connected{account}{until}")
    });
    Ok(Exit::OK)
}

fn session_of(value: &Value) -> Value {
    get(value, "session").cloned().unwrap_or(Value::Null)
}

pub(super) fn install(context: &mut Context) -> Result<i32> {
    named(context)?;
    let plan = context.call("protonPass.installPlan", [])?;
    context.err(&safe(&consent(&plan)));
    if !confirm(context, "Install Proton Pass?")? {
        return Ok(Exit::OK);
    }
    let mut agreed = Map::new();
    if let Some(sha256) = get(&plan, "sha256") {
        agreed.insert("sha256".to_owned(), sha256.clone());
    }
    agreed.insert("agreed".to_owned(), json!(true));
    let started = context.call("protonPass.install", [Value::Object(agreed)])?;
    let result = follow(context, &session_of(&started))?;
    print(context, &result)
}

fn signing(context: &mut Context, renew: bool) -> Result<i32> {
    named(context)?;
    if !context.stdin.is_tty() && context.opt("vaults").is_none_or(str::is_empty) {
        return Err(usage("Choose vaults with --vaults when there's no terminal."));
    }
    let started = context.call("protonPass.signInStart", [json!({"renew": renew})])?;
    let result = follow(context, &session_of(&started))?;
    print(context, &result)
}

pub(super) fn sign_in(context: &mut Context) -> Result<i32> {
    signing(context, false)
}

pub(super) fn renew(context: &mut Context) -> Result<i32> {
    signing(context, true)
}

pub(super) fn disconnect(context: &mut Context) -> Result<i32> {
    named(context)?;
    context.err("Disconnect removes Botkins' access on Proton. Your Proton session and linked credentials stay.");
    if !confirm(context, "Disconnect Proton Pass?")? {
        return Ok(Exit::OK);
    }
    let result = context.call("protonPass.disconnect", [json!({"deleteAgent": true, "agreed": true})])?;
    let result = if yes(get(&result, "session")) { follow(context, &session_of(&result))? } else { result };
    print(context, &result)
}
