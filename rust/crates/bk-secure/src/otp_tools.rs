//! `find_verification_code` and `use_verification_code`, and the fill of a protected code from
//! `use_credential` (`desktop/desktop/secure-input.mjs`: `#readOtpCandidates`, `#useOtpHandle`, the
//! two OTP tools).
//!
//! The bot never sees the digits. A code is read from the person's connected inbox or phone for one
//! site, kept behind an opaque handle, and filled once after one tap of approval.

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, refuse};
use bk_core::Answer;
use bk_credentials::credentials::scrub_text;

use crate::{
    browser::Resolved,
    inputs::NewOtp,
    otp::{OTP_DEFAULT_WINDOW_MS, OTP_MAX_WINDOW_MS, OtpQuery, extract_otp_from_message, scrub_active_otp_codes, search_query_tokens},
    outcome::{allowed_step_hint, safe_otp_fill_error, submit_refused_message},
    perform::{PlanField, Signal, UsePlan, Values},
    plan::{clean_submit, parse_target},
    seams::{CheckoutNeeds, NoPayments, Payments, ScopeTool},
    tools::{Ctx, fail, field_schema_for_otp, submit_schema, target_schema},
};

pub const FIND_DESCRIPTION: &str = "Look up a recent one-time verification code (OTP) from connected inbox or phone connectors for a specific HTTPS site or checkout origin. Returns only an opaque handle (`[credential:<uuid>]`) and safe metadata (source, sender, receivedAt, expiresAt); the bot never sees the digits. Pass the handle to use_verification_code (or use_credential page_fill) for one-tap approved browser fill.";

pub const USE_DESCRIPTION: &str = "Fill an opaque protected verification code handle (`[credential:<uuid>]` from find_verification_code) into the pinned HTTPS browser or checkout page after one tap of owner approval. Single-use: wiped from memory immediately after fill. Optionally pass `paymentHandle` (`pay_<uuid>` from payment_request) to verify and target the same checkout tab.";

pub fn find_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["url"],
        "properties": {
            "url": {"type": "string"},
            "source": {"type": "string", "enum": ["auto", "mac_imessage", "mac_mail", "composio", "phone"]},
            "sender": {"type": "string"},
            "windowSeconds": {"type": "integer", "minimum": 30, "maximum": 1800},
            "paymentHandle": {"type": "string"},
        },
    })
}

pub fn use_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["handle"],
        "properties": {
            "handle": {"type": "string"},
            "url": {"type": "string"},
            "fields": {"type": "array", "minItems": 1, "maxItems": 4, "items": field_schema_for_otp()},
            "submit": submit_schema(),
            "target": target_schema(),
            "browser": {"type": "string"},
            "tabId": {"type": "number"},
            "paymentHandle": {"type": "string"},
        },
    })
}

/// `^\[credential:<uuid>\]$`, in either case.
pub fn is_otp_handle(text: &str) -> bool {
    let Some(inner) = text.strip_prefix("[credential:").and_then(|rest| rest.strip_suffix(']')) else { return false };
    let parts: Vec<&str> = inner.split('-').collect();
    parts.len() == 5 && parts.iter().zip([8, 4, 4, 4, 12]).all(|(part, size)| part.len() == size && part.bytes().all(|byte| byte.is_ascii_hexdigit()))
}

fn payments(ctx: &Ctx) -> &dyn Payments {
    ctx.hub.seams.payments.as_deref().unwrap_or(&NoPayments)
}

/// Whether the tool policy lets this turn use a read-only tool of a connector.
fn scope_allows(ctx: &Ctx, name: &str, family: &'static str, connector: Option<&str>) -> bool {
    let tool = ScopeTool { name: name.to_owned(), family, read_only: true, connector: connector.map(str::to_owned) };
    ctx.hub.seams.scope.as_ref().is_some_and(|scope| scope.allowed(&ctx.ws, &ctx.turn, &tool))
}

fn mac_allowed(ctx: &Ctx, tool: &str, connector: &str) -> bool {
    scope_allows(ctx, tool, "mac", Some(connector))
}

/// Whether a connector's messages may be read by this turn.
fn connector_allowed(ctx: &Ctx, source: &str) -> bool {
    let clean = js::trim(source).to_lowercase();
    if clean.is_empty() {
        return false;
    }
    match clean.as_str() {
        "mac_imessage" | "imessage" => mac_allowed(ctx, "imessage_search", "mac_imessage"),
        "mac_mail" | "mail" => mac_allowed(ctx, "mail_search", "mac_mail"),
        "composio" => scope_allows(ctx, "composio__COMPOSIO_SEARCH_TOOLS", "composio", None),
        _ if clean.starts_with("composio:") => {
            scope_allows(ctx, &format!("composio__{}_LIST_MESSAGES", clean["composio:".len()..].to_uppercase()), "composio", None)
        }
        _ if clean.starts_with("phone_") => scope_allows(ctx, &format!("{clean}_read"), "phone", Some(&clean)),
        _ => true,
    }
}

fn date_ms(row: &Value, keys: &[&str]) -> i64 {
    keys.iter().find_map(|key| row.filled(key)).and_then(bk_base::time::parse).unwrap_or(0)
}

/// The recent messages that may hold a code, from the host's own sources or from the Mac.
async fn read_candidates(ctx: &Ctx, origin: &str, source: &str, sender_filter: &str, window_ms: i64) -> Vec<Value> {
    let wanted = match js::trim(source).to_lowercase() {
        text if text.is_empty() => "auto".to_owned(),
        text => text,
    };
    if let Some(custom) = &ctx.hub.seams.otp_sources {
        let request =
            json!({"origin": origin, "source": wanted, "sender": sender_filter, "windowMs": window_ms, "botId": ctx.f.bot_id, "chatId": ctx.f.chat_id});
        let mut out = Vec::new();
        for message in custom.read(request).await {
            let src = js::trim(&message.get_text("source")).to_lowercase();
            if wanted != "auto" && src != wanted && !src.starts_with(&format!("{wanted}:")) {
                continue;
            }
            if !connector_allowed(ctx, &src) {
                continue;
            }
            // A mail body is looked at only when reading mail is allowed.
            if (src == "mac_mail" || src == "mail") && !mac_allowed(ctx, "mail_read", "mac_mail") {
                let mut blank = message.as_object().cloned().unwrap_or_default();
                blank.put("text", "");
                blank.put("body", "");
                out.push(Value::Object(blank));
                continue;
            }
            out.push(message);
        }
        return out;
    }
    let mut candidates = Vec::new();
    let Some(mac) = ctx.hub.seams.mac.clone().filter(|mac| mac.available()) else { return candidates };
    let tokens = search_query_tokens(origin);
    let query = if !sender_filter.is_empty() { sender_filter.to_owned() } else { tokens.last().cloned().unwrap_or_else(|| "code".to_owned()) };
    let since = bk_base::time::iso(ctx.hub.inputs.now() - window_ms);
    if (wanted == "auto" || wanted == "mac_imessage")
        && mac.level("imessage") != "off"
        && connector_allowed(ctx, "mac_imessage")
        && let Ok(found) = mac.imessage_search(&query, 10).await
    {
        for row in found.list("results") {
            let sender = ["sender", "handle", "chat_identifier"].iter().find_map(|key| row.filled(key)).unwrap_or_default();
            let text = ["text", "body"].iter().find_map(|key| row.filled(key)).unwrap_or_default();
            candidates.push(json!({"source": "mac_imessage", "sender": sender, "text": text, "receivedAt": date_ms(row, &["date", "created_at", "time"])}));
        }
    }
    if (wanted == "auto" || wanted == "mac_mail") && mac.level("mail") != "off" {
        // Mail on, search allowed and body reads allowed, as they are right now (rechecked before each read).
        let can_read_body =
            || mac.available() && mac.level("mail") != "off" && mac_allowed(ctx, "mail_search", "mac_mail") && mac_allowed(ctx, "mail_read", "mac_mail");
        if mac_allowed(ctx, "mail_search", "mac_mail")
            && can_read_body()
            && let Ok(found) = mac.mail_search("code", &since, 10).await
        {
            for row in found.list("messages").iter().take(5) {
                if row.at("id").is_null() || !json::truthy(row.at("mailbox")) {
                    continue;
                }
                if !can_read_body() {
                    break;
                }
                let mut read = json!({"id": row.at("id"), "mailbox": row.at("mailbox"), "max_chars": 2000});
                if json::truthy(row.at("account")) {
                    read.put("account", row.at("account").clone());
                }
                let Ok(full) = mac.mail_read(read).await else { continue };
                if full.is_null() {
                    continue;
                }
                let from = ["from", "sender"]
                    .iter()
                    .find_map(|key| full.filled(key))
                    .or_else(|| ["from", "sender"].iter().find_map(|key| row.filled(key)))
                    .unwrap_or_default();
                let subject = full.filled("subject").or(row.filled("subject")).unwrap_or_default();
                let when = bk_base::time::parse(full.filled("date").or(row.filled("date")).unwrap_or_default()).unwrap_or(0);
                candidates.push(json!({"source": "mac_mail", "from": from, "sender": from, "subject": subject, "text": full.text("body").unwrap_or_default(), "receivedAt": when}));
            }
        }
    }
    candidates
}

trait GetText {
    fn get_text(&self, key: &str) -> String;
}

impl GetText for Value {
    fn get_text(&self, key: &str) -> String {
        match self.at(key) {
            Value::Null => String::new(),
            other => js::string(other),
        }
    }
}

/// What a protected code is scrubbed with before it is shown anywhere.
fn clean(ctx: &Ctx, text: &str, code: &str) -> String {
    ctx.hub.inputs.scrub_recent(&scrub_active_otp_codes(&scrub_text(text, &[code]), &[code]))
}

pub(crate) async fn find_verification_code(ctx: Ctx, args: Value) -> Result<Answer> {
    ctx.check_private()?;
    let Some(parsed) = ctx.use_url(args.at("url")) else { refuse!("Give the HTTPS site address for the verification code.") };
    let origin = parsed.origin();
    let pay_handle = args.text("paymentHandle").map_or("", js::trim).to_owned();
    let verify = |browser: Option<String>, tab: Option<Value>| -> Result<crate::seams::Checkout> {
        let needs =
            CheckoutNeeds { chat_id: ctx.f.chat_id.clone(), bot_id: ctx.f.bot_id.clone(), origin: origin.clone(), browser_device_id: browser, tab_id: tab };
        let checkout = payments(&ctx).verify_checkout_handle(&pay_handle, &needs)?;
        if checkout.browser_device_id.as_deref().is_none_or(str::is_empty) || checkout.tab_id.as_ref().is_none_or(Value::is_null) {
            refuse!("Payment handle is not bound to a concrete checkout browser tab.");
        }
        Ok(checkout)
    };
    let mut verified = if pay_handle.is_empty() { None } else { Some(verify(None, None)?) };
    let window_ms = match args.has("windowSeconds").then(|| js::to_number(args.at("windowSeconds"))).filter(|number| number.is_finite()) {
        Some(seconds) => (seconds.floor() as i64 * 1000).clamp(30_000, OTP_MAX_WINDOW_MS),
        None => OTP_DEFAULT_WINDOW_MS,
    };
    let source = args.text("source").unwrap_or("auto");
    let sender = args.text("sender").map_or("", js::trim);
    let candidates = read_candidates(&ctx, &origin, source, sender, window_ms).await;
    ctx.check_private()?;
    if let Some(first) = &verified {
        verified = Some(verify(first.browser_device_id.clone(), first.tab_id.clone())?);
    }
    let now = ctx.hub.inputs.now();
    let issuers =
        ctx.hub.otp_issuers.clone().or_else(|| Some((ctx.hub.settings)().at("otpIssuers").clone()).filter(|issuers| !issuers.is_null())).unwrap_or(Value::Null);
    let sender_value = args.get_or_empty("sender");
    let query = OtpQuery { origin: &origin, sender_filter: &sender_value, window_ms, now, issuers: &issuers };
    let mut extracted: Vec<_> = candidates.iter().filter_map(|message| extract_otp_from_message(message, &query)).collect();
    extracted.sort_by_key(|found| std::cmp::Reverse(found.received_at));
    let mut distinct: Vec<&str> = Vec::new();
    for found in &extracted {
        if !distinct.contains(&found.code.expose()) {
            distinct.push(found.code.expose());
        }
    }
    if distinct.len() > 1 {
        return Ok(Answer::Text(js::stringify(
            &json!({"found": false, "origin": origin, "ambiguous": true, "message": "Multiple matching verification codes found for this site; refusing ambiguous match."}),
        )));
    }
    let Some(best) = extracted.into_iter().next().filter(|best| !best.origin.is_empty() && best.origin == origin) else {
        return Ok(Answer::Text(js::stringify(&json!({"found": false, "origin": origin, "message": "No recent verification code found for this site."}))));
    };
    let code = best.code.expose().to_owned();
    let bot_name = ctx.f.name().to_owned();
    let handle = ctx.hub.inputs.keep_otp(NewOtp {
        code: best.code.clone(),
        // The issuer's bound origin is pinned, never the caller's argument.
        origin: best.origin.clone(),
        source: best.source.clone(),
        sender: best.sender.clone(),
        bot_id: ctx.f.bot_id.clone(),
        bot_name,
        chat_id: ctx.f.chat_id.clone(),
        received_at: best.received_at,
        payment_handle: (!pay_handle.is_empty()).then(|| pay_handle.clone()),
        tab_id: verified.as_ref().and_then(|checkout| checkout.tab_id.clone()),
        browser_device_id: verified.as_ref().and_then(|checkout| checkout.browser_device_id.clone()),
    });
    let view = ctx.hub.inputs.otp(&handle);
    let mut out = Map::new();
    out.put("found", true);
    out.put("handle", handle.as_str());
    out.put("origin", best.origin.as_str());
    out.put("source", best.source.as_str());
    out.put("sender", best.sender.as_str());
    out.put("receivedAt", best.received_at);
    out.put("expiresAt", view.map_or(0, |view| view.expires_at));
    if !pay_handle.is_empty() {
        out.put("paymentHandle", pay_handle.as_str());
    }
    Ok(Answer::Text(clean(&ctx, &js::stringify(&Value::Object(out)), &code)))
}

trait OrEmpty {
    fn get_or_empty(&self, key: &str) -> Value;
}

impl OrEmpty for Value {
    fn get_or_empty(&self, key: &str) -> Value {
        if self.has(key) { self.at(key).clone() } else { Value::String(String::new()) }
    }
}

pub(crate) async fn use_verification_code(ctx: Ctx, args: Value) -> Result<Answer> {
    use_otp_handle(&ctx, args.at("handle"), &args).await.map(Answer::Text)
}

/// Fills a protected code. `handle` is the handle; `args` holds `url`, `fields`, `submit`, `target`, `browser`,
/// `tabId` and `paymentHandle`.
pub(crate) async fn use_otp_handle(ctx: &Ctx, handle: &Value, args: &Value) -> Result<String> {
    ctx.check_private()?;
    let hub = &ctx.hub;
    let clean_handle = handle.as_str().map_or("", js::trim);
    if !is_otp_handle(clean_handle) {
        refuse!("Give a valid verification code handle (`[credential:<uuid>]`) from find_verification_code.");
    }
    let Some(entry) = hub.inputs.otp(clean_handle).filter(|entry| entry.chat_id == ctx.f.chat_id && entry.bot_id == ctx.f.bot_id) else {
        refuse!("Unknown or already-used verification code handle.")
    };
    if entry.expires_at <= hub.inputs.now() || !entry.has_code {
        hub.inputs.drop_otp(clean_handle, true);
        refuse!("Verification code handle has expired.");
    }
    let url = args.at("url");
    if !url.is_null() && !js::string(url).trim().is_empty() {
        let Some(parsed) = ctx.use_url(url) else { refuse!("Give a valid HTTPS site address.") };
        if parsed.origin() != entry.origin {
            return fail(format!("Verification code handle is pinned to {} and cannot be used on {}.", entry.origin, parsed.origin()));
        }
    }
    let requested_pay = args.text("paymentHandle").map_or("", js::trim);
    if entry.payment_handle.as_deref().is_some_and(|held| !held.is_empty())
        && !requested_pay.is_empty()
        && Some(requested_pay) != entry.payment_handle.as_deref()
    {
        refuse!("Verification code handle is pinned to its original payment handle and cannot be switched.");
    }
    let pay_handle = entry.payment_handle.clone().filter(|held| !held.is_empty()).unwrap_or_else(|| requested_pay.to_owned());
    let raw_target = if args.has("target") {
        args.at("target").clone()
    } else if args.has("browser") || args.has("tabId") {
        let mut map = Map::new();
        if args.has("browser") {
            map.put("browser", args.at("browser").clone());
        }
        if args.has("tabId") {
            map.put("tabId", args.at("tabId").clone());
        }
        Value::Object(map)
    } else {
        Value::Null
    };
    let mut explicit = parse_target(&raw_target, "page_fill")?;
    let mut pinned_browser = entry.browser_device_id.clone().filter(|id| !id.is_empty());
    let mut pinned_tab = entry.tab_id.clone().filter(|tab| !tab.is_null());
    let verify = |browser: &Option<String>, tab: &Option<Value>| -> Result<Option<crate::seams::Checkout>> {
        if pay_handle.is_empty() {
            return Ok(None);
        }
        let needs = CheckoutNeeds {
            chat_id: ctx.f.chat_id.clone(),
            bot_id: ctx.f.bot_id.clone(),
            origin: entry.origin.clone(),
            browser_device_id: browser.clone(),
            tab_id: tab.clone(),
        };
        payments(ctx).verify_checkout_handle(&pay_handle, &needs).map(Some)
    };
    if let Some(verified) = verify(&pinned_browser, &pinned_tab)? {
        if pinned_browser.is_none() {
            pinned_browser = verified.browser_device_id.clone().filter(|id| !id.is_empty());
        }
        if pinned_tab.is_none() {
            pinned_tab = verified.tab_id.clone().filter(|tab| !tab.is_null());
        }
        if pinned_browser.is_none() || pinned_tab.is_none() {
            refuse!("Checkout payment handle is not bound to a concrete browser tab.");
        }
    }
    // Checkout codes only fill: the final submission stays on the amount-checked payment flow.
    let submit = if args.has("submit") { clean_submit(args.at("submit"))? } else { None };
    if !pay_handle.is_empty() && submit.is_some() {
        refuse!("Checkout verification code handles can only fill the code; final checkout submission must use the amount-checked payment flow.");
    }
    if let (Some(pinned), Some(asked)) = (&pinned_browser, explicit.as_ref().and_then(|target| target.text("browser")))
        && asked != pinned
    {
        refuse!("Target browser does not match the active checkout payment handle's pinned browser.");
    }
    if let (Some(pinned), Some(asked)) = (&pinned_tab, explicit.as_ref().map(|target| target.at("tabId")).filter(|tab| !tab.is_null()))
        && asked != pinned
    {
        refuse!("Target tab does not match the active checkout payment handle's pinned tab.");
    }
    if pinned_browser.is_some() || pinned_tab.is_some() {
        let mut target = explicit.take().unwrap_or_default();
        if let Some(browser) = &pinned_browser {
            target.put("browser", browser.as_str());
        }
        if let Some(tab) = &pinned_tab {
            target.put("tabId", tab.clone());
        }
        explicit = Some(target);
    }
    let given = args.list("fields");
    let has_fields = !given.is_empty();
    let plan_fields: Vec<PlanField> = if has_fields {
        given
            .iter()
            .enumerate()
            .map(|(at, field)| PlanField {
                key: field.filled("key").map_or_else(|| if at == 0 { "code".to_owned() } else { format!("code_{at}") }, str::to_owned),
                name: field.filled("name").map(str::to_owned),
                id: field.filled("id").map(str::to_owned),
                selector: field.filled("selector").map(str::to_owned),
                reference: field.filled("ref").map(str::to_owned),
                kind: Some("code".to_owned()),
                source: Some("totp".to_owned()),
                auto_map: false,
            })
            .collect()
    } else {
        vec![PlanField { key: "code".to_owned(), kind: Some("code".to_owned()), source: Some("totp".to_owned()), ..PlanField::default() }]
    };
    let operation = if submit.is_some() { "page_fill_submit" } else { "page_fill" };
    let plan = UsePlan {
        operation: operation.to_owned(),
        origin: Some(entry.origin.clone()),
        url: Some(entry.origin.clone()),
        destinations: Some(vec![entry.origin.clone()]),
        fields: plan_fields.clone(),
        auto_map: !has_fields,
        submit: submit.clone().map(Value::Object),
        allow_local_http: hub.allow_local_http,
        ..UsePlan::default()
    };
    let resolve = || async {
        let found = ctx.resolve_tab(&plan.origin.clone().unwrap_or_default(), explicit.as_ref(), false, false, false, false).await?;
        let target = match found {
            Some(crate::browser::Found::One(resolved)) => Some(resolved),
            _ => None,
        };
        if explicit.is_some() && target.is_none() {
            return fail(format!("Could not find the requested browser tab on {}.", entry.origin));
        }
        if target.is_none()
            && let Some(unavailable) = &hub.page_unavailable
        {
            return fail(unavailable.clone());
        }
        if let Some(target) = &target {
            if pinned_browser.as_deref().is_some_and(|pinned| target.device_id != pinned) {
                refuse!("Resolved browser does not match the pinned checkout browser.");
            }
            if pinned_tab.as_ref().is_some_and(|pinned| &target.tab_id != pinned) {
                refuse!("Resolved browser tab does not match the pinned checkout tab.");
            }
            if !target.origin.is_empty() && target.origin != entry.origin {
                return fail(format!("Browser tab origin {} does not match pinned origin {}.", target.origin, entry.origin));
            }
        }
        Ok::<Option<Resolved>, Error>(target)
    };
    let resolved = resolve().await?;
    let host = url::Url::parse(&entry.origin)
        .ok()
        .and_then(|url| url.host_str().map(str::to_owned).map(|host| url.port().map_or(host.clone(), |port| format!("{host}:{port}"))))
        .unwrap_or_default();
    // One tap of the owner only: a code never gets a standing grant.
    let mut card = json!({
        "kind": "permission",
        "otpGrant": true,
        "botId": ctx.f.bot_id,
        "botName": ctx.f.name(),
        "title": if submit.is_some() { format!("Fill and submit verification code on {host}?") } else { format!("Fill verification code on {host}?") },
        "label": host,
        "otpOrigin": entry.origin,
        "otpSource": entry.source,
        "otpSender": entry.sender,
        "expiresAt": entry.expires_at,
        "remember": null,
    });
    if submit.is_some()
        && let Some(map) = card.as_object_mut()
    {
        // `otpSubmit` comes right after `otpGrant` in the JavaScript's card.
        let mut reordered = Map::new();
        for (key, value) in std::mem::take(map) {
            let after = key == "otpGrant";
            reordered.insert(key, value);
            if after {
                reordered.insert("otpSubmit".to_owned(), Value::Bool(true));
            }
        }
        *map = reordered;
    }
    let answer = ctx.ask(card, None).await;
    ctx.check_private()?;
    if answer.text("action") != Some("approve") {
        refuse!("The person did not allow filling the verification code.");
    }
    let stale = || Error::new("Verification code handle is no longer valid.");
    if !hub.inputs.otp_is_current(clean_handle, entry.serial) {
        return Err(stale());
    }
    let final_target = if resolved.is_some() { resolve().await? } else { None };
    ctx.check_private()?;
    if !hub.inputs.otp_is_current(clean_handle, entry.serial) {
        return Err(stale());
    }
    let live = verify(&pinned_browser, &pinned_tab)?;
    if let Some(first) = &resolved
        && final_target.as_ref().is_none_or(|last| last.device_id != first.device_id || last.tab_id != first.tab_id)
    {
        refuse!("Browser tab changed while waiting for approval; verification code was not filled.");
    }
    if let Some(live) = &live
        && final_target.as_ref().is_none_or(|last| {
            Some(last.device_id.as_str()) != live.browser_device_id.as_deref()
                || Some(&last.tab_id) != live.tab_id.as_ref()
                || (!last.origin.is_empty() && Some(last.origin.as_str()) != live.origin.as_deref())
        })
    {
        refuse!("Checkout browser tab no longer matches the active payment handle; verification code was not filled.");
    }
    let Some(code) = hub.inputs.take_otp_code(clean_handle, entry.serial) else { return Err(stale()) };
    let code_text = code.expose().to_owned();
    let values: Values = plan_fields.iter().map(|field| (field.key.clone(), code.clone())).collect();
    let mut exec = plan.clone();
    exec.extension = final_target;
    let (flight, token) = hub.inputs.begin_flight(&ctx.f.chat_id);
    let tab = ctx.tab_filler(false, false);
    let adapters = hub.adapters(Signal::new(token, std::time::Duration::from_secs(30)), tab, None, true);
    let done = hub.perform.perform(&exec, &values, &adapters).await;
    hub.inputs.end_flight(flight);
    match done {
        Ok(result) => {
            // Only a fixed list of fields ever reaches the model: an adapter's words or an echoed code never do.
            let allowed: Vec<&str> = plan_fields.iter().map(|field| field.key.as_str()).collect();
            let result = result.unwrap_or(Value::Null);
            let mut safe = Map::new();
            match result.at("filled") {
                Value::Number(count) if count.as_f64().is_some_and(|count| count >= 0.0) => safe.put("filled", count.as_f64().unwrap_or(0.0).floor() as i64),
                Value::Array(keys) => {
                    safe.put("filled", keys.iter().filter(|key| key.as_str().is_some_and(|key| allowed.contains(&key))).cloned().collect::<Vec<_>>())
                }
                _ => {}
            }
            if let Value::Array(keys) = result.at("missing") {
                safe.put("missing", keys.iter().filter(|key| key.as_str().is_some_and(|key| allowed.contains(&key))).cloned().collect::<Vec<_>>());
            }
            if let Some(hint) = allowed_step_hint(result.at("stepHint")) {
                safe.put("stepHint", hint);
            }
            if submit.is_some() {
                safe.put("submitted", result.yes("submitted"));
                if let Some(message) = result.text("submitRefused").and_then(|reason| submit_refused_message(reason).map(|message| (reason, message))) {
                    safe.put("submitRefused", message.0);
                    safe.put("message", message.1);
                }
            }
            let mut payload = Map::new();
            payload.put("applied", true);
            payload.put("operation", operation);
            payload.put("origin", entry.origin.as_str());
            payload.put("source", entry.source.as_str());
            if !pay_handle.is_empty() {
                payload.put("paymentHandle", pay_handle.as_str());
            }
            payload.extend(safe);
            Ok(clean(ctx, &js::stringify(&Value::Object(payload)), &code_text))
        }
        Err(failure) => fail(clean(ctx, safe_otp_fill_error(&failure), &code_text)),
    }
}
