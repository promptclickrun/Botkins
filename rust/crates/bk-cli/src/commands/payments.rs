//! The commands of `desktop/cli/commands/payments.mjs`.

use std::{
    thread,
    time::{Duration, Instant},
};

use crate::args::Opt;
use crate::tree::Node;
use crate::{
    context::Context,
    input::{confirm, secret},
    jsv::{self, field, get, items, show, yes},
    output::{CliError, Exit, Result, ago_now, table, usage},
    shared::safe,
    terminal::Interrupt,
};
use bk_base::{Map, Value, js, json, money::format_minor_units_of};

/// The commands of `cli/commands/payments.mjs`.
pub fn commands() -> Vec<(&'static str, Node)> {
    vec![
        ("payments", Node::group("Connect your Stripe Link wallet and manage agent spend requests", vec![
                ("acp-connect", Node::leaf("Connect an ACP checkout API with a merchant-issued key from hidden input or stdin", "botkins payments acp-connect <hostname>", payments_acp_connect)),
                ("acp-disconnect", Node::leaf("Remove the saved ACP key for one merchant", "botkins payments acp-disconnect <hostname> [--yes]", payments_acp_disconnect)
                    .options(vec![Opt::flag("yes", "Do not ask first")])),
                ("connect", Node::leaf("Connect a Link wallet via OAuth device flow", "botkins payments connect [--no-wait]", payments_connect)
                    .options(vec![Opt::flag("no-wait", "Print the sign-in URL and code without waiting for approval")])),
                ("status", Node::leaf("Show Link wallet connection, spend limits, and verification status", "botkins payments status [--refresh]", payments_status)
                    .options(vec![Opt::flag("refresh", "Fetch fresh user info and spend limits from Link")])),
                ("disconnect", Node::leaf("Revoke and wipe the connected Link wallet tokens from the vault", "botkins payments disconnect [--yes]", payments_disconnect)
                    .options(vec![Opt::flag("yes", "Do not ask first")])),
                ("list", Node::leaf("List Link spend requests or local payment audit log", "botkins payments list [--audit] [--limit <n>]", payments_list)
                    .options(vec![Opt::flag("audit", "Show local payment audit log instead of live Link spend requests"), Opt::text("limit", "n", "Maximum audit entries to show (default 50)")])),
                ("cancel", Node::leaf("Cancel an open Link spend request by ID", "botkins payments cancel <id> [--yes]", payments_cancel)
                    .options(vec![Opt::flag("yes", "Do not ask first")])),
                ("policy", Node::leaf("Show or set the host default for agent payment tools", "botkins payments policy [always|deferred|off|default]", payments_policy)),
            ])
                .details("Connects your Link wallet via OAuth device flow (no client secret). Tokens stay sealed in the Botkins vault and are never printed or exposed to models.")),
    ]
}

fn text(value: &Value, key: &str) -> String {
    show(get(value, key))
}

/// The value of a key when it counts as true.
fn held<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    get(value, key).filter(|held| yes(Some(held)))
}

/// `safe(a || b || …)`: the first of the keys that counts as true.
fn first_safe(value: &Value, keys: &[&str]) -> String {
    keys.iter().find_map(|key| held(value, key)).map_or_else(String::new, |found| jsv::safe(Some(found)))
}

fn money(amount: Option<&Value>, currency: Option<&Value>) -> String {
    format_minor_units_of(amount, currency.unwrap_or(&Value::Null))
}

fn limit_line(label: &str, entry: Option<&Value>, currency: &Value) -> Option<String> {
    let entry = entry.filter(|entry| yes(Some(entry)))?;
    let limit = get(entry, "limit");
    if limit.is_none_or(Value::is_null) {
        return Some(format!("{label}: unlimited"));
    }
    Some(match get(entry, "remaining") {
        Some(remaining) => format!("{label}: {} remaining of {}", money(Some(remaining), Some(currency)), money(limit, Some(currency))),
        None => format!("{label}: {} max", money(limit, Some(currency))),
    })
}

fn policy_line(policy: Option<&Value>) -> Option<String> {
    let policy = policy.filter(|policy| yes(Some(policy)))?;
    let label = match get(policy, "setting").and_then(Value::as_str) {
        Some("deferred") => "On demand",
        Some("always") => "Always",
        _ => "Off",
    };
    let why = if yes(get(policy, "auto")) && get(policy, "reason").and_then(Value::as_str) == Some("link-wallet") {
        "turned on automatically when Link connected"
    } else if get(policy, "source").and_then(Value::as_str) == Some("host") {
        "host override"
    } else {
        "shipped default"
    };
    Some(format!("Payment tools: {label} ({why})"))
}

/// A host name that `acpKey` of `merchant-acp.mjs` takes. (The rule of `bk_payments::acp::acp_key`, without the rest of that crate.)
fn is_merchant_host(host: &str) -> bool {
    let labels: Vec<&str> = host.split('.').collect();
    let label = |part: &str| {
        !part.is_empty()
            && part.len() <= 63
            && !part.starts_with('-')
            && !part.ends_with('-')
            && part.bytes().all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'-'))
    };
    let tld = labels.last().copied().unwrap_or("");
    host.len() <= 190
        && labels.len() >= 2
        && labels[..labels.len() - 1].iter().all(|part| label(part))
        && (2..=63).contains(&tld.len())
        && tld.bytes().all(|byte| byte.is_ascii_lowercase())
}

/// The merchant's host name, the only word.
fn host_name(context: &Context) -> Result<String> {
    let host = context.args.first().map(|host| host.to_lowercase()).filter(|_| context.args.len() == 1);
    host.filter(|host| is_merchant_host(host)).ok_or_else(|| usage("Give only the merchant API hostname."))
}

fn payments_acp_connect(context: &mut Context) -> Result<i32> {
    let host = host_name(context)?;
    let token = secret(context, &format!("ACP key for {host}: "))?;
    let done = context.call("payments.acpConnect", [json!(host), json!(token)])?;
    context.print(&done, format!("Connected {host} for ACP checkout."));
    Ok(Exit::OK)
}

fn payments_acp_disconnect(context: &mut Context) -> Result<i32> {
    let host = host_name(context)?;
    if confirm(context, &format!("Disconnect {host} and remove its ACP key?"))? {
        let done = context.call("payments.acpDisconnect", [json!(host)])?;
        context.print(&done, format!("Disconnected {host}."));
    }
    Ok(Exit::OK)
}

fn sign_in_url(value: &Value) -> String {
    held(value, "verificationUrlComplete").map_or_else(|| text(value, "verificationUrl"), js::string)
}

/// Waits `millis`, or less when Ctrl-C comes: false then.
fn pause(watch: &Interrupt, millis: f64) -> bool {
    let until = Instant::now() + Duration::from_secs_f64(millis / 1000.0);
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

/// `Number(value)` seconds as milliseconds, a second at least. A day at most, as a longer wait is no wait.
fn interval(seconds: f64) -> f64 {
    (seconds * 1000.0).clamp(1000.0, 86_400_000.0)
}

fn payments_connect(context: &mut Context) -> Result<i32> {
    let started = context.call("payments.connectStart", [])?;
    // With --json a caller gets the address and the code at once: nothing would be shown while it waits.
    if context.flag("no-wait") || context.json {
        context.print_with(&started, |started| {
            let mut lines = vec!["Open this link to connect your Link wallet:".to_owned(), format!("  {}", sign_in_url(started))];
            if yes(get(started, "userCode")) {
                lines.push(format!("  Code: {}", text(started, "userCode")));
            }
            lines.push("Run `botkins payments status --refresh` once approved.".to_owned());
            lines.join("\n")
        });
        return Ok(Exit::OK);
    }
    let code = if yes(get(&started, "userCode")) { format!("  Code: {}\n", jsv::safe(get(&started, "userCode"))) } else { String::new() };
    context.stderr.write(&format!(
        "Open this link to connect your Link wallet:\n  {}\n{code}Waiting for Link approval (Ctrl-C to cancel)...\n",
        safe(&sign_in_url(&started))
    ));
    let watch = Interrupt::watch();
    let first = jsv::number(get(&started, "intervalSec"));
    let mut wait = interval(if first.is_nan() || first == 0.0 { 5.0 } else { first });
    let id = get(&started, "id").cloned().unwrap_or(Value::Null);
    loop {
        if !pause(&watch, wait) {
            // (Best effort: the sign-in may be over already.)
            let _ = context.call("payments.connectCancel", []);
            return Ok(130);
        }
        let polled = context.call("payments.connectPoll", [id.clone()])?;
        match get(&polled, "status").and_then(Value::as_str) {
            Some("connected") => {
                let wallet = get(&polled, "wallet").cloned().unwrap_or(Value::Null);
                context.print_with(&wallet, |wallet| {
                    let email = if yes(get(wallet, "email")) { format!(" ({})", jsv::safe(get(wallet, "email"))) } else { String::new() };
                    let mut lines = vec![format!("Connected Link wallet{email}.")];
                    lines.extend(policy_line(get(wallet, "toolPolicy")));
                    lines.join("\n")
                });
                return Ok(Exit::OK);
            }
            Some("pending") => {
                if yes(get(&polled, "intervalSec")) {
                    wait = interval(jsv::number(get(&polled, "intervalSec")));
                }
            }
            _ => {
                let why = held(&polled, "error").map_or_else(|| format!("Link sign-in ended with status: {}.", text(&polled, "status")), js::string);
                return Err(CliError::new(why));
            }
        }
    }
}

fn wallet_text(wallet: &Value) -> String {
    if yes(get(wallet, "vaultLocked")) {
        return "Vault is locked. Unlock or reset the vault in Settings › Credentials.".to_owned();
    }
    let policy = policy_line(get(wallet, "toolPolicy"));
    if !yes(get(wallet, "connected")) {
        let mut lines = vec![match held(wallet, "pending") {
            Some(pending) => format!("Not connected (sign-in pending: {}, code {}).", sign_in_url(pending), text(pending, "userCode")),
            None => "Link wallet is not connected. Run `botkins payments connect` to connect.".to_owned(),
        }];
        lines.extend(policy);
        return lines.join("\n");
    }
    let currency = held(wallet, "defaultCurrency").cloned().unwrap_or_else(|| json!("usd"));
    let who = held(wallet, "email").map_or_else(|| "Link account".to_owned(), |email| jsv::safe(Some(email)));
    let name = held(wallet, "name").map_or_else(String::new, |name| format!(" ({})", jsv::safe(Some(name))));
    let mut lines = vec![format!("Connected: {who}{name}")];
    lines.extend(policy);
    let verification = get(wallet, "verificationRequirement");
    if yes(field(verification, "status")) {
        let action = field(verification, "actionUrl");
        let action = if yes(action) { format!(" ({})", show(action)) } else { String::new() };
        lines.push(format!("Verification: {}{action}", show(field(verification, "status"))));
    }
    if let Some(limits) = held(wallet, "spendLimits") {
        lines.extend(
            [("Per transaction", "per_transaction"), ("Daily", "daily"), ("30-day", "thirty_day")]
                .iter()
                .filter_map(|(label, key)| limit_line(label, get(limits, key), &currency)),
        );
    }
    if yes(get(wallet, "error")) {
        lines.push(format!("Refresh warning: {}", jsv::safe(get(wallet, "error"))));
    }
    lines.join("\n")
}

fn payments_status(context: &mut Context) -> Result<i32> {
    let wallet = context.call("payments.status", [json!({"refresh": context.flag("refresh")})])?;
    context.print_with(&wallet, wallet_text);
    Ok(Exit::OK)
}

fn payments_disconnect(context: &mut Context) -> Result<i32> {
    // A person who says no keeps the wallet.
    if !confirm(context, "Disconnect your Link wallet and wipe its sealed tokens from the vault?")? {
        return Ok(Exit::FAILED);
    }
    let done = context.call("payments.disconnect", [])?;
    context.print_with(&done, |done| {
        let mut lines = vec![if yes(get(done, "revoked")) {
            "Disconnected Link wallet (token revoked and wiped from vault).".to_owned()
        } else {
            "Disconnected Link wallet (tokens wiped from vault).".to_owned()
        }];
        lines.extend(policy_line(get(done, "toolPolicy")));
        lines.join("\n")
    });
    Ok(Exit::OK)
}

/// `{ [key]: value }`, with nothing for `undefined`.
fn boxed(key: &str, value: Value) -> Value {
    let mut all = Map::new();
    all.insert(key.to_owned(), value);
    Value::Object(all)
}

fn audit_table(all: &Value) -> String {
    let entries = items(get(all, "entries"));
    if entries.is_empty() {
        return "No agent payment activity recorded yet.".to_owned();
    }
    let rows: Vec<Vec<String>> = entries
        .iter()
        .map(|entry| {
            vec![
                ago_now(&get(entry, "at").cloned().unwrap_or(Value::Null)),
                jsv::safe(get(entry, "merchant")),
                money(get(entry, "amount"), get(entry, "currency")),
                jsv::safe(get(entry, "status")),
                first_safe(entry, &["action"]),
                first_safe(entry, &["botName", "botId"]),
                jsv::safe(held(entry, "spendRequestId").or_else(|| get(entry, "id"))),
            ]
        })
        .collect();
    table(&["TIME", "MERCHANT", "AMOUNT", "STATUS", "ACTION", "BOT", "REQUEST ID"], &rows)
}

fn requests_table(all: &Value) -> String {
    let requests = items(get(all, "requests"));
    if requests.is_empty() {
        return "No spend requests found.".to_owned();
    }
    let rows: Vec<Vec<String>> = requests
        .iter()
        .map(|request| {
            vec![
                jsv::safe(get(request, "id")),
                first_safe(request, &["merchantName", "merchantAccountId"]),
                held(request, "formattedAmount").map_or_else(|| money(get(request, "amount"), get(request, "currency")), js::string),
                first_safe(request, &["credentialType"]),
                first_safe(request, &["status"]),
                first_safe(request, &["updatedAt"]),
            ]
        })
        .collect();
    table(&["ID", "MERCHANT", "AMOUNT", "TYPE", "STATUS", "UPDATED"], &rows)
}

fn payments_list(context: &mut Context) -> Result<i32> {
    if context.flag("audit") {
        let limit = context.opt("limit").filter(|limit| !limit.is_empty()).map_or(50.0, |limit| js::to_number(&json!(limit)));
        let entries = context.call("payments.audit", [json!({"limit": bk_base::json::number(limit)})])?;
        context.print_with(&boxed("entries", entries), audit_table);
        return Ok(Exit::OK);
    }
    let requests = context.call("payments.list", [json!({"includeHistory": true})])?;
    context.print_with(&boxed("requests", requests), requests_table);
    Ok(Exit::OK)
}

fn payments_cancel(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Give the spend request ID to cancel (see `botkins payments list`)."));
    }
    let id = context.args[0].clone();
    // A person who says no keeps the request.
    if !confirm(context, &format!("Cancel Link spend request {}?", safe(&id)))? {
        return Ok(Exit::FAILED);
    }
    let done = context.call("payments.cancel", [json!(id)])?;
    context.print_with(&done, |done| {
        let named = held(done, "id").map_or_else(|| safe(&id), |found| jsv::safe(Some(found)));
        let status = held(done, "status").map_or_else(|| "canceled".to_owned(), |status| jsv::safe(Some(status)));
        format!("Spend request {named}: {status}.")
    });
    Ok(Exit::OK)
}

fn payments_policy(context: &mut Context) -> Result<i32> {
    if context.args.len() > 1 {
        return Err(usage("Give at most one setting: always, deferred, off, or default."));
    }
    let policy = match context.args.first() {
        None => context.call("payments.policy", [])?,
        Some(word) => {
            let word = js::trim(word).to_lowercase();
            if !["always", "deferred", "off", "default"].contains(&word.as_str()) {
                return Err(usage("Setting must be always, deferred, off, or default."));
            }
            let setting = if word == "default" { Value::Null } else { json!(word) };
            context.call("payments.setPolicy", [setting])?
        }
    };
    context.print_with(&policy, |policy| policy_line(Some(policy)).unwrap_or_default());
    Ok(Exit::OK)
}
