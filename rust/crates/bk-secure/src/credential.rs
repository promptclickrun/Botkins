//! `find_saved_credentials` and `use_credential` (`desktop/desktop/secure-input.mjs`).
//!
//! A saved credential is found by what it is (never by its value) and used by its id for one
//! operation at one pinned destination. The value is read only after the grant or the approval, is
//! handed to the operation and no further, and everything the tool answers or fails with is scrubbed
//! with every value that was read.

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, refuse};
use bk_core::{Answer, approval_mode::mode_approves};
use bk_credentials::{
    credentials::scrub_text,
    domain::pin_origin,
    grants::{ASK_ONLY_OPERATIONS, REQUEST_OPERATIONS, normalize_destination, operation_label},
    secret::Secret,
    tools::Failure,
};

use crate::{
    coverage,
    destinations::credential_destination_allowed,
    otp_tools::{is_otp_handle, use_otp_handle},
    outcome::{SecureFailure, extension_field_kind_for, extension_outcome, is_secret_field_source, sanitize_credential_hit, secure_refusal},
    perform::{PlanField, Signal, UsePlan, Values},
    plan::{
        CREDENTIAL_FIELD_SOURCES, CREDENTIAL_OPS, MAX_SECURE_FIELDS, USE_CREDENTIAL_SCHEMA_OPS, clean_submit, is_field_key, parse_target, validate_env_exec,
        validate_https_header,
    },
    tools::{Ctx, allowed_keys, fail, review_hosted_for_credential, submit_schema, target_schema},
};

pub const FIND_DESCRIPTION: &str = "Find saved credential metadata (IDs, names, kinds, sites, card/ID summaries, available field names, and source vault) matching a site (registrable domain/aliases), query, or kind (`login`, `api-key`, `note`, `totp`, `payment-card`, `id-card`) across the Botkins vault and ready password managers (1Password, Bitwarden, Proton Pass). Never returns secret values; pass a returned id to use_credential.";

pub const USE_CREDENTIAL_DESCRIPTION: &str = "For hosted payment-card fields in built-in Chromium use page_fill without fields or submit. This always requires one-time approval of the merchant and processor. Use a saved credential (login, API key, payment card, or ID card) by ID from find_saved_credentials (from the Botkins vault or directly from a ready password manager like Proton Pass, 1Password, or Bitwarden without manual linking) for: (1) origin-pinned browser fill (`page_fill` across connected browser extensions, built-in Chromium `target: { browser: \"native\", tabId? }`, or the desktop chat's `side_pane_web` viewer; omit `fields` for fail-closed auto-mapping on standard login or TOTP pages; pass optional `submit: true` or `{ ref, selector, buttonText, pressEnter }` to submit with origin enforcement; standing grants for fill and fill+submit are tracked separately), (2) native desktop password field fill (`native_fill` with `target: { pid, element_token, window_id? }` from `computer_observe`, no standing grants), (3) HTTPS requests (`https_form`, `bearer_get`, `https_header`), or (4) verified trusted-executable CLI `env_exec` (absolute path, output suppressed). Never exposes values. Runs without an approval card when the owner's Approvals are set to Everything, or under an owner standing grant (never for `native_fill`); otherwise raises an owner approval card first. A standing grant covers a site for HTTPS requests, and a program or script with any arguments for `env_exec`.";

pub fn find_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "properties": {
            "url": {"type": "string"},
            "query": {"type": "string"},
            "kind": {"type": "string", "enum": ["api-key", "login", "note", "totp", "payment-card", "id-card"]},
            "includeManagers": {"type": "boolean"},
        },
    })
}

pub fn use_credential_schema() -> Value {
    let text = json!({"type": "string"});
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["credentialId", "operation"],
        "properties": {
            "credentialId": text,
            "operation": {"type": "string", "enum": USE_CREDENTIAL_SCHEMA_OPS},
            "destination": text,
            "fields": {
                "description": "For payment cards in built-in Chromium omit fields and submit. Use explicit mappings only for top-page inputs, never hosted card frames.",
                "type": "array",
                "minItems": 1,
                "maxItems": MAX_SECURE_FIELDS,
                "items": {
                    "type": "object",
                    "additionalProperties": false,
                    "properties": {
                        "key": text,
                        "name": text,
                        "id": text,
                        "selector": text,
                        "ref": text,
                        "source": {"type": "string", "enum": CREDENTIAL_FIELD_SOURCES},
                    },
                },
            },
            "submit": submit_schema(),
            "target": target_schema(),
            "browser": text,
            "tabId": {"type": "number"},
            "header": text,
            "prefix": text,
            "method": {"type": "string", "enum": ["GET", "POST", "PUT", "PATCH", "DELETE"]},
            "body": {},
            "extraHeaders": {"type": "object", "additionalProperties": text},
            "args": {"type": "array", "items": text, "maxItems": 64},
            "envVar": text,
            "cwd": text,
            "timeoutMs": {"type": "number"},
            "totp": {"type": "boolean"},
        },
    })
}

fn message_of(failure: &Failure) -> String {
    failure.message().to_owned()
}

fn sf(failure: Failure) -> SecureFailure {
    SecureFailure::new(failure.message())
}

/// `find_saved_credentials`.
pub(crate) async fn find_saved_credentials(ctx: Ctx, args: Value) -> Result<Answer> {
    ctx.check_private()?;
    let hub = &ctx.hub;
    let store = hub.store();
    let query = args.text("query").map(|query| js::trim(query).to_lowercase());
    if ctx.f.is_workflow_credential_turn() {
        let kind = args.text("kind").map(|kind| js::trim(kind).to_lowercase()).unwrap_or_default();
        let query = query.unwrap_or_default();
        let mut found: Vec<Value> = Vec::new();
        for attached in &ctx.f.workflow_credentials {
            let id = js::trim(&if attached.has("id") && !attached.at("id").is_null() { js::string(attached.at("id")) } else { String::new() }).to_owned();
            if id.is_empty() {
                continue;
            }
            let entry = match &store {
                Some(store) => store.resolve_entry(&id).await.ok().flatten(),
                None => None,
            };
            let hit = entry.unwrap_or_else(|| {
                let text = |key: &str, fallback: &str| attached.filled(key).unwrap_or(fallback).to_owned();
                json!({"id": id, "name": text("name", &id), "kind": text("kind", "login"), "source": text("source", "vault")})
            });
            if !kind.is_empty() && hit.text("kind") != Some(kind.as_str()) {
                continue;
            }
            if !query.is_empty() {
                let hay = ["id", "name", "kind", "source", "username", "website", "reference"]
                    .iter()
                    .filter_map(|key| hit.filled(key))
                    .collect::<Vec<_>>()
                    .join(" ")
                    .to_lowercase();
                if !hay.contains(&query) {
                    continue;
                }
            }
            if let Some(clean) = sanitize_credential_hit(&hit) {
                found.push(clean);
            }
        }
        ctx.check_private()?;
        return Ok(Answer::Text(js::stringify(&Value::Array(found))));
    }
    let mut origin_given = false;
    if args.has("url") {
        if ctx.use_url(args.at("url")).is_none() {
            refuse!("Give the HTTPS site address.");
        }
        origin_given = true;
    } else if query.as_deref().is_none_or(str::is_empty) && args.text("kind").is_none_or(|kind| js::trim(kind).is_empty()) {
        refuse!("Provide a site url, search query, or credential kind.");
    }
    let _ = origin_given;
    let mut input = Map::new();
    for key in ["url", "query", "kind"] {
        if args.has(key) {
            input.put(key, args.at(key).clone());
        }
    }
    input.put("includeManagers", !args.no("includeManagers"));
    let Some(store) = store else { refuse!("Saved credentials are not ready yet.") };
    let entries = store.find_for_site(&Value::Object(input)).await;
    ctx.check_private()?;
    Ok(Answer::Text(js::stringify(&Value::Array(entries.iter().filter_map(sanitize_credential_hit).collect()))))
}

/// What a use of a credential records, in the order the JavaScript writes it.
struct Audit<'a> {
    ctx: &'a Ctx,
    workflow: bool,
}

impl Audit<'_> {
    fn meta(&self, record: &mut Map) {
        if self.workflow {
            let f = &self.ctx.f;
            record.put("workflowRunId", f.workflow_run_id.as_str());
            record.put("workflowName", f.workflow_name.as_str());
            record.put("workflowNodeId", f.workflow_node_id.as_str());
            record.put("workflowNodeLabel", f.workflow_node_label.as_str());
        }
    }

    /// Records one outcome. `with_meta` adds the workflow's marks, as the JavaScript does for most.
    fn record(&self, mut record: Map, with_meta: bool) {
        let Some(grants) = &self.ctx.hub.grants else { return };
        if with_meta {
            self.meta(&mut record);
        }
        let scrub = |text: &str| self.ctx.hub.inputs.scrub_recent(text);
        let _ = crate::tools::locked(grants).record_audit(&Value::Object(record), Some(&scrub));
    }

    fn fail_rate(&self) {
        if let Some(grants) = &self.ctx.hub.grants {
            crate::tools::locked(grants).record_rate_failure(&Value::from(self.ctx.f.bot_id.as_str()));
        }
    }
}

fn base(ctx: &Ctx, credential_id: &str, destination: &str, operation: &str, outcome: &str) -> Map {
    let mut record = Map::new();
    record.put("botId", ctx.f.bot_id.as_str());
    record.put("botName", ctx.f.name());
    record.put("credentialId", credential_id);
    record.put("destination", destination);
    record.put("operation", operation);
    record.put("outcome", outcome);
    record
}

fn lowered(text: &str) -> String {
    text.to_lowercase()
}

fn part_label(entry: &Value) -> &'static str {
    match entry.text("source") {
        Some("onepassword") => "1Password",
        Some("bitwarden") => "Bitwarden",
        Some("protonpass") => "Proton Pass",
        _ => "Botkins vault",
    }
}

/// `use_credential`.
pub(crate) async fn use_credential(ctx: Ctx, args: Value) -> Result<Answer> {
    ctx.check_private()?;
    let hub = ctx.hub.clone();
    let f = ctx.f.clone();
    let operation_given = args.text("operation").unwrap_or_default();
    if args.text("credentialId").is_some_and(|id| is_otp_handle(js::trim(id))) {
        if !["page_fill", "page_fill_submit", "extension_fill"].contains(&operation_given) {
            refuse!("Protected verification code handles can only be used with browser page_fill.");
        }
        let mut otp = Map::new();
        otp.put("url", args.at("destination").clone());
        for key in ["fields", "submit", "target", "browser", "tabId"] {
            if args.has(key) {
                otp.put(key, args.at(key).clone());
            }
        }
        return use_otp_handle(&ctx, args.at("credentialId"), &Value::Object(otp)).await.map(Answer::Text);
    }
    // A private transcript does not make a teammate's request an owner turn.
    let one_shot = f.host_dispatch || f.temporary;
    let owner_private = !one_shot && ctx.private();
    let Some(store) = hub.store() else { refuse!("Saved credentials are not ready yet.") };
    let grants_present = hub.grants.is_some();
    let workflow = f.is_workflow_credential_turn();
    let audit = Audit { ctx: &ctx, workflow };
    let text_of = |key: &str| if args.has(key) && !args.at(key).is_null() { js::trim(&js::string(args.at(key))).to_owned() } else { String::new() };
    let credential_id = text_of("credentialId");
    let operation = text_of("operation");
    let destination = text_of("destination");
    if credential_id.is_empty() {
        refuse!("Provide a credentialId from find_saved_credentials.");
    }
    if !CREDENTIAL_OPS.contains(&operation.as_str()) {
        refuse!("Choose a supported credential operation.");
    }
    if operation != "native_fill" && destination.is_empty() {
        refuse!("Provide the pinned destination.");
    }
    let bot_name = f.name().to_owned();
    let attached: Option<&Value> =
        workflow.then(|| f.workflow_credentials.iter().find(|item| js::trim(item.text("id").unwrap_or_default()) == credential_id)).flatten();
    // 0. In a workflow step only the credentials attached to it.
    if workflow && attached.is_none() {
        audit.fail_rate();
        let mut record = base(&ctx, &credential_id, &destination, &operation, "denied");
        record.put("grantLevel", "workflow");
        record.put("reason", "Credential is not attached to this workflow step.");
        audit.record(record, true);
        return fail("Blocked: that credential is not attached to this workflow step.");
    }
    // 0b. A step's own list of destinations, checked before any metadata or value is read.
    let scoped: Option<Vec<String>> = attached
        .filter(|attached| attached.at("destinations").is_array())
        .map(|attached| attached.texts("destinations").into_iter().map(str::to_owned).collect());
    if let (true, Some(pinned)) = (workflow, &scoped) {
        let scoped_op = ["https_form", "bearer_get", "https_header", "page_fill", "page_fill_submit", "extension_fill"].contains(&operation.as_str());
        let reason = if !scoped_op {
            format!("This step may use the credential only for HTTPS requests and browser page fills, not {operation}.")
        } else if !credential_destination_allowed(&destination, pinned) {
            format!("Destination is not one of this step's allowed destinations ({}).", if pinned.is_empty() { "none".to_owned() } else { pinned.join(", ") })
        } else {
            String::new()
        };
        if !reason.is_empty() {
            audit.fail_rate();
            let mut record = Map::new();
            record.put("botId", f.bot_id.as_str());
            record.put("botName", bot_name.as_str());
            record.put("credentialId", credential_id.as_str());
            record.put("credentialName", attached.and_then(|attached| attached.filled("name")).unwrap_or(&credential_id));
            record.put("source", attached.and_then(|attached| attached.filled("source")).unwrap_or("vault"));
            record.put("destination", destination.as_str());
            record.put("operation", operation.as_str());
            record.put("outcome", "denied");
            record.put("grantLevel", "workflow");
            record.put("reason", reason.as_str());
            audit.record(record, true);
            return fail(format!("Blocked: {reason}"));
        }
    }
    // 1. A locked vault refuses at once.
    if store.locked() {
        audit.fail_rate();
        let mut record = base(&ctx, &credential_id, &destination, &operation, "locked");
        if workflow {
            record.put("grantLevel", "workflow");
        }
        record.put("reason", "Vault is locked.");
        audit.record(record, true);
        return fail("The Botkins credential vault is locked. Unlock it in Settings › Credential Vault before using saved credentials.");
    }
    // 2. A rate limit for each bot.
    if let Some(grants) = &hub.grants {
        let limit = crate::tools::locked(grants).check_rate_limit(&Value::from(f.bot_id.as_str()));
        if !limit.yes("allowed") {
            let seconds = (limit.number("retryAfterMs").unwrap_or(0.0) / 1000.0).ceil() as i64;
            let mut record = base(&ctx, &credential_id, &destination, &operation, "rate_limited");
            if workflow {
                record.put("grantLevel", "workflow");
            }
            record.put("reason", format!("Rate limit exceeded; retry in {seconds}s."));
            audit.record(record, true);
            return fail(format!("Credential use rate limit reached for this bot. Try again in {seconds} seconds."));
        }
    }
    // 3. What the credential is, without its value.
    let entry = match store.resolve_entry(&credential_id).await {
        Ok(entry) => entry,
        Err(error) => {
            let message =
                Some(message_of(&error)).filter(|message| !message.is_empty()).unwrap_or_else(|| "Could not read saved credential metadata.".to_owned());
            let lower = lowered(&message);
            let locked = lower.contains("locked") || lower.contains("unlock") || lower.contains("sign in") || lower.contains("isn't ready");
            audit.fail_rate();
            let mut record = Map::new();
            record.put("botId", f.bot_id.as_str());
            record.put("botName", bot_name.as_str());
            record.put("credentialId", credential_id.as_str());
            record.put("credentialName", attached.and_then(|attached| attached.filled("name")).unwrap_or(&credential_id));
            record.put("source", attached.and_then(|attached| attached.filled("source")).unwrap_or("vault"));
            record.put("destination", destination.as_str());
            record.put("operation", operation.as_str());
            record.put("outcome", if locked { "locked" } else { "error" });
            if workflow {
                record.put("grantLevel", "workflow");
            }
            record.put("reason", js::head(&message, 200));
            audit.record(record, true);
            return fail(message);
        }
    };
    let Some(entry) = entry else { refuse!("Saved credential not found. Call find_saved_credentials first to find an available credentialId.") };
    let entry_id = entry.text("id").unwrap_or_default().to_owned();
    let entry_name = entry.text("name").unwrap_or_default().to_owned();
    let entry_kind = entry.text("kind").unwrap_or_default().to_owned();
    let entry_source = entry.text("source").unwrap_or_default().to_owned();

    // 4. The destination and what the operation needs, checked before anyone is asked.
    let web_ops = ["page_fill", "page_fill_submit", "extension_fill", "https_form", "bearer_get", "https_header"];
    let is_page = matches!(operation.as_str(), "page_fill" | "page_fill_submit" | "extension_fill");
    let is_native = operation == "native_fill";
    let mut pinned = String::new();
    let mut pinned_label = String::new();
    let mut target_url = String::new();
    let mut exec = None;
    let mut http = None;
    let mut submit: Option<Map> = None;
    let mut extension: Option<crate::browser::Resolved> = None;
    let mut native: Option<Map> = None;
    let mut command_coverage = None;
    let member = !owner_private;
    if web_ops.contains(&operation.as_str()) {
        let Some(parsed) = ctx.use_url(&Value::from(destination.as_str())) else { refuse!("Provide a full HTTPS destination URL without credentials.") };
        pinned = pin_origin(parsed.href(), hub.allow_local_http).unwrap_or_default();
        pinned_label = pinned.clone();
        target_url = parsed.href().to_owned();
        if is_page {
            let given = if operation == "page_fill_submit" {
                if args.has("submit") && !args.at("submit").is_null() { args.at("submit").clone() } else { Value::Bool(true) }
            } else {
                args.at("submit").clone()
            };
            submit = clean_submit(&given)?;
            let raw_target = if args.has("target") {
                args.at("target").clone()
            } else if args.has("browser") || args.has("tabId") {
                let mut map = Map::new();
                for key in ["browser", "tabId"] {
                    if args.has(key) {
                        map.put(key, args.at(key).clone());
                    }
                }
                Value::Object(map)
            } else {
                Value::Null
            };
            let target = parse_target(&raw_target, "page_fill")?;
            let found = ctx.resolve_tab(&pinned, target.as_ref(), workflow, member, target.is_none(), true).await?;
            ctx.check_private()?;
            match found {
                Some(crate::browser::Found::Ambiguous(candidates)) => {
                    return Ok(Answer::Text(js::stringify(&json!({
                        "applied": false,
                        "ambiguous": true,
                        "candidates": candidates,
                        "message": format!("Multiple open browser tabs match {pinned}. Re-call use_credential with target: {{ browser, tabId }}."),
                    }))));
                }
                Some(crate::browser::Found::One(resolved)) => extension = Some(resolved),
                None if target.is_some() => return fail(format!("No open browser tab matches {pinned}.")),
                None if operation == "extension_fill" => return fail(format!("No connected browser extension tab is open on {pinned}.")),
                None => {
                    if let Some(unavailable) = &hub.page_unavailable {
                        return fail(unavailable.clone());
                    }
                }
            }
            // A scoped credential is filled only through a paired extension, which checks the step's list in the page itself.
            if scoped.is_some() && extension.as_ref().is_none_or(|tab| tab.kind != "extension") {
                refuse!("Open the page in a browser with the Botkins extension connected. This step's credential is filled only there.");
            }
        } else if operation == "https_header" {
            http = Some(validate_https_header(
                &json!({"header": args.at("header"), "prefix": args.at("prefix"), "method": args.at("method"), "body": args.at("body"), "extraHeaders": args.at("extraHeaders")}),
            )?);
        }
    } else if is_native {
        if !owner_private || workflow {
            refuse!("native_fill is only allowed in an interactive private owner chat.");
        }
        let parsed = parse_target(args.at("target"), "native_fill")?;
        let Some(computer) = &hub.seams.computer else { refuse!("Native secure fill is unavailable on this computer.") };
        if !computer.enabled() {
            refuse!("Computer use is off on this computer. Turn it on in Settings › Bot access.");
        }
        let target = computer.resolve_cached_secure_target(parsed.as_ref())?;
        let destination_norm =
            normalize_destination(&Value::from("native_fill"), &json!({"app": target.at("app"), "pid": target.at("pid")}), hub.allow_local_http)?;
        pinned = destination_norm.key;
        pinned_label = match target.filled("app") {
            Some(app) => match target.filled("window_title") {
                Some(title) => format!("{app} ({title})"),
                None => app.to_owned(),
            },
            None => format!("PID {}", js::string(target.at("pid"))),
        };
        native = Some(target);
    } else if operation == "env_exec" {
        let spec = validate_env_exec(
            &json!({"command": destination, "args": if args.has("args") { args.at("args").clone() } else { json!([]) }, "envVar": args.at("envVar"), "cwd": args.at("cwd"), "timeoutMs": args.at("timeoutMs")}),
            hub.trusted_exec_dirs.as_deref(),
        )?;
        let norm = normalize_destination(&Value::from("env_exec"), &spec.to_value(), hub.allow_local_http)?;
        command_coverage = Some(coverage::command(&bot_name, &destination, &spec, &norm));
        pinned = norm.key;
        pinned_label = norm.label;
        exec = Some(spec);
    } else if operation == "app_fill" {
        let enabled = crate::app_fill::is_app_fill_enabled(&|name| std::env::var(name).ok(), &(hub.settings)());
        if !enabled {
            refuse!(
                "Native app credential fill (app_fill) is experimental and disabled by default. Set BOTKINS_ENABLE_APP_FILL=1 (or enable it in Settings) to opt in."
            );
        }
        let norm = normalize_destination(&Value::from("app_fill"), &Value::from(destination.as_str()), hub.allow_local_http)?;
        pinned = norm.key;
        pinned_label = norm.label;
    }

    // The grant that counts: fill and fill+submit are kept apart.
    let grant_op = if is_page { if submit.is_some() { "page_fill_submit".to_owned() } else { "page_fill".to_owned() } } else { operation.clone() };
    let raw_fields: Vec<Value> = args.list("fields").to_vec();
    let hosted_card = operation == "page_fill"
        && entry_kind == "payment-card"
        && extension.as_ref().is_some_and(crate::browser::Resolved::is_native)
        && raw_fields.is_empty()
        && submit.is_none();
    let ask_only = hosted_card || ASK_ONLY_OPERATIONS.contains(&grant_op.as_str());
    let uses_totp_flag = args.yes("totp");
    let default_source = if uses_totp_flag || entry_kind == "totp" { "totp" } else { "value" };
    let has_username = json::truthy(entry.at("username")) || json::truthy(entry.at("hasUsername"));
    let auto_map = is_page && raw_fields.is_empty() && entry_kind != "payment-card" && entry_kind != "id-card";
    let field = |key: &str, source: &str| PlanField { key: key.to_owned(), source: Some(source.to_owned()), ..PlanField::default() };
    let plan_fields: Vec<PlanField> = if is_native {
        if raw_fields.len() > 1 {
            refuse!("native_fill fills a single secure element_token at a time.");
        }
        let source = raw_fields.first().and_then(|first| first.filled("source")).unwrap_or(default_source);
        vec![field("value", source)]
    } else if hosted_card {
        ["number", "expiry", "cvv"].iter().map(|source| field(source, source)).collect()
    } else if auto_map {
        let auto = |mut field: PlanField| {
            field.auto_map = true;
            field
        };
        if uses_totp_flag || entry_kind == "totp" {
            vec![auto(field("totp", "totp"))]
        } else if has_username {
            vec![auto(field("username", "username")), auto(field("password", "value"))]
        } else {
            vec![auto(field("password", "value"))]
        }
    } else if !raw_fields.is_empty() {
        raw_fields
            .iter()
            .enumerate()
            .map(|(at, item)| {
                let source = item.filled("source").unwrap_or(if uses_totp_flag { "totp" } else { "value" });
                let named = ["key", "name", "id", "selector", "ref"].iter().any(|key| json::truthy(item.at(key)));
                let auto_totp = is_page && source == "totp" && !named;
                let key = if auto_totp {
                    "totp".to_owned()
                } else {
                    ["key", "name", "id", "selector", "ref"].iter().find_map(|key| item.filled(key)).map_or_else(|| format!("field_{at}"), str::to_owned)
                };
                PlanField {
                    key,
                    name: item.filled("name").map(str::to_owned),
                    id: item.filled("id").map(str::to_owned),
                    selector: item.filled("selector").map(str::to_owned),
                    reference: item.filled("ref").map(str::to_owned),
                    auto_map: auto_totp,
                    source: Some(source.to_owned()),
                    kind: None,
                }
            })
            .collect()
    } else {
        vec![field(if operation == "env_exec" { exec.as_ref().map_or("value", |spec| spec.env_var.as_str()) } else { "value" }, default_source)]
    };
    if extension.as_ref().is_some_and(|tab| !tab.is_native())
        && !auto_map
        && plan_fields
            .iter()
            .any(|field| !field.auto_map && field.name.is_none() && field.id.is_none() && (field.selector.is_some() || field.reference.is_some()))
    {
        refuse!("Browser extension tabs match fields by input name or id; pass fields[].name instead of a selector or ref.");
    }
    let source_of = |field: &PlanField| field.source.clone().unwrap_or_default();
    let uses_totp = uses_totp_flag || plan_fields.iter().any(|field| source_of(field) == "totp");
    let needs_secret = plan_fields.iter().any(|field| source_of(field) == "value");
    let needs_username = plan_fields.iter().any(|field| source_of(field) == "username");
    let mut extra_sources: Vec<String> = Vec::new();
    for field in &plan_fields {
        let source = source_of(field);
        if !["value", "username", "totp"].contains(&source.as_str()) && !extra_sources.contains(&source) {
            extra_sources.push(source);
        }
    }
    if needs_username && !has_username {
        return fail(format!("Saved credential \"{entry_name}\" does not have a username saved."));
    }
    if !extra_sources.is_empty() {
        if entry_kind != "payment-card" && entry_kind != "id-card" {
            return fail(format!("Field source \"{}\" is only supported for payment-card and id-card credentials.", extra_sources[0]));
        }
        let mut available: Vec<&str> = entry.texts("fields");
        if json::truthy(entry.at("card").at("expiryYear")) {
            available.push("expiryYearShort");
        }
        for source in &extra_sources {
            if !available.contains(&source.as_str()) {
                return fail(format!("Saved credential \"{entry_name}\" does not have \"{source}\" saved."));
            }
        }
    }

    // 5. A standing grant, the owner's Approvals on Everything, or the owner's approval.
    let covered = match command_coverage {
        Some(covered) => covered,
        None if REQUEST_OPERATIONS.contains(&grant_op.as_str()) => coverage::web(&bot_name, &pinned, &grant_op),
        None => coverage::fill(&bot_name, &pinned, if pinned_label.is_empty() { &pinned } else { &pinned_label }, &grant_op),
    };
    let variable = exec.as_ref().map(|spec| spec.env_var.clone()).unwrap_or_default();
    let decision = match &hub.grants {
        Some(grants) => {
            let mut grants = crate::tools::locked(grants);
            let asked = |destination: &str| json!({"botId": f.bot_id, "credentialId": entry_id, "destination": destination, "operation": grant_op, "isOwnerPrivateChat": owner_private});
            // Where a script runs, an allow for the exact command doesn't count as it is: see below.
            let looked_up = if covered.held_at.is_none() { &pinned } else { &covered.destination };
            let mut decision = grants.check_with(&asked(looked_up), &covered.also)?;
            for file in &covered.runs {
                if let Some(grant) = grants.denied_file(&f.bot_id, &entry_id, file, &variable)? {
                    decision = json!({"allowed": false, "level": "deny", "grant": grant});
                }
            }
            // An older allow for this command is held to what the script holds now, at this first use.
            if let Some(held_at) = covered.held_at.as_ref().filter(|_| decision.text("level") != Some("deny")) {
                let mut fields = Map::new();
                fields.put("destination", held_at.as_str());
                if let Some(file) = &covered.file {
                    fields.put("file", file.path.as_str());
                    fields.put("fileSha256", file.sha256.as_str());
                    fields.put("envVar", variable.as_str());
                }
                if let Some(older) = grants.hold_older_allow(&asked(&pinned), fields)? {
                    decision = older;
                }
            }
            decision
        }
        None => json!({"allowed": false, "level": "ask", "grant": null}),
    };
    let mut active_grant: Option<Value> = decision.at("grant").as_object().map(|grant| Value::Object(grant.clone()));
    let mut grant_level = decision.text("level").unwrap_or("ask").to_owned();
    let grant_record = |level: &str| {
        let mut record = Map::new();
        record.put("botId", f.bot_id.as_str());
        record.put("botName", bot_name.as_str());
        record.put("credentialId", entry_id.as_str());
        record.put("credentialName", entry_name.as_str());
        record.put("source", entry_source.as_str());
        // A deny of an exact command holds whatever its scripts come to hold.
        let exact_deny = level == "deny" && covered.held_at.is_some() && covered.file.is_none();
        record.put("destination", if exact_deny { pinned.as_str() } else { covered.destination.as_str() });
        record.put("destinationLabel", covered.label.as_str());
        if let Some(file) = &covered.file {
            record.put("file", file.path.as_str());
            record.put("fileSha256", file.sha256.as_str());
            record.put("envVar", variable.as_str());
        }
        record.put("operation", covered.operation.as_str());
        record.put("level", level);
        record.put("isOwnerPrivateChat", owner_private);
        Value::Object(record)
    };
    let audit_record = |outcome: &str, level: &str, reason: Option<&str>, with_meta: bool| {
        let mut record = Map::new();
        record.put("botId", f.bot_id.as_str());
        record.put("botName", bot_name.as_str());
        record.put("credentialId", entry_id.as_str());
        record.put("credentialName", entry_name.as_str());
        record.put("source", entry_source.as_str());
        record.put("destination", pinned.as_str());
        record.put("operation", grant_op.as_str());
        record.put("outcome", outcome);
        record.put("grantLevel", level);
        if let Some(reason) = reason {
            record.put("reason", reason);
        }
        audit.record(record, with_meta);
    };
    if grant_level == "deny" {
        audit.fail_rate();
        audit_record("denied", "deny", Some("Blocked by owner standing deny rule."), true);
        return fail(format!(
            "Blocked: \"{bot_name}\" is denied from using \"{entry_name}\" for {} ({grant_op}).",
            if pinned_label.is_empty() { &pinned } else { &pinned_label }
        ));
    }
    let mut hosted_plan: Option<Value> = None;
    if hosted_card {
        let Some(tab) = extension.as_mut() else { refuse!("Open checkout in a private owner chat.") };
        if tab.origin != pinned {
            return fail(
                hub.seams
                    .payments
                    .as_ref()
                    .map_or_else(|| crate::seams::NoPayments.checkout_help_for("origin_changed"), |payments| payments.checkout_help(Some("origin_changed"))),
            );
        }
        let review = review_hosted_for_credential(&ctx, tab).await?;
        pinned_label = format!("{pinned} via {} (fill only)", review.text("processor").unwrap_or_default());
        hosted_plan = Some(review);
        active_grant = None;
    }
    if workflow {
        // The attachment acts as the owner's grant, without pinning to a page or an earlier standing grant.
        grant_level = "workflow".to_owned();
        active_grant = None;
    } else if !hosted_card && !decision.yes("allowed") && !f.host_dispatch && mode_approves(&ctx.ws, &ctx.turn) {
        // Approvals on Everything answer for the owner. A saved deny was honored above, a hosted payment
        // card keeps its own review, and a teammate's request (`host_dispatch`) isn't the owner's turn.
        grant_level = "mode".to_owned();
    } else if hosted_card || !decision.yes("allowed") {
        let op_label = operation_label(&grant_op).unwrap_or(&grant_op).to_owned();
        let source_label = part_label(&entry);
        let mut lines = vec![
            format!("Bot: {bot_name}"),
            format!("Credential: {entry_name} ({source_label})"),
            format!("Operation: {op_label}{}", if uses_totp { " + 2FA code" } else { "" }),
            format!("Destination: {}", if pinned_label.is_empty() { &pinned } else { &pinned_label }),
        ];
        if let Some(tab) = &extension {
            lines.push(format!("Browser: {}{}", tab.browser_label, if tab.tab_title.is_empty() { String::new() } else { format!(" ({})", tab.tab_title) }));
        }
        if let Some(target) = &native {
            if let Some(title) = target.filled("window_title") {
                lines.push(format!("Window: {}", crate::text::clean_line(Some(title), 160)));
            }
            lines.push(format!("PID: {} · Element: {}", js::string(target.at("pid")), js::string(target.at("element_token"))));
            lines.push("Approval: ask every time (standing grants are disabled for native_fill)".to_owned());
        }
        if entry_kind == "payment-card" || entry_kind == "id-card" {
            let parts: Vec<String> = plan_fields
                .iter()
                .map(|field| {
                    format!("{} → {}", source_of(field), field.name.as_deref().or(field.id.as_deref()).or(field.reference.as_deref()).unwrap_or(&field.key))
                })
                .collect();
            lines.push(format!("Fields: {}", parts.join(", ")));
        }
        if let (true, Some(spec)) = (operation == "env_exec", &exec) {
            lines.push(format!("Executable: {}", spec.resolved_path));
            lines.push(format!("SHA-256: {}", spec.exe_sha256));
            lines.push(format!("Arguments: {}", if spec.args.is_empty() { "(none)".to_owned() } else { js::stringify(&Value::from(spec.args.clone())) }));
            lines.push(format!("Env var: {}", spec.env_var));
            if let Some(cwd) = &spec.cwd {
                lines.push(format!("Working dir: {cwd}"));
            }
            lines.push("Output: suppressed (child stdout/stderr are not returned to the model)".to_owned());
            let changed = hub
                .grants
                .as_ref()
                .and_then(|grants| {
                    crate::tools::locked(grants)
                        .has_prior_exec_grant_with_different_hash(
                            &json!({"botId": f.bot_id, "credentialId": entry_id, "resolvedPath": spec.resolved_path, "exeSha256": spec.exe_sha256}),
                        )
                        .ok()
                })
                .unwrap_or(false);
            if changed {
                lines.push("Warning: executable changed on disk since a previous approval — re-approval is required.".to_owned());
            }
            if let Some(script) = &spec.script {
                lines.push(format!("Script: {}", script.path));
                let changed =
                    hub.grants.as_ref().is_some_and(|grants| crate::tools::locked(grants).allowed_other_contents(&grant_record("always")).unwrap_or(false));
                if changed {
                    lines.push("Warning: the script changed since you allowed it.".to_owned());
                }
            }
        }
        // What a lasting choice covers, where the card offers one.
        let lasting = owner_private && !ask_only;
        if lasting {
            lines.push(covered.sentence());
        }
        let mut card = Map::new();
        card.put("kind", "permission");
        if one_shot {
            card.put("ownerOnly", true);
        } else {
            card.put("dispatch", true);
        }
        card.put("remember", lasting);
        if lasting {
            card.put("covers", covered.sentence());
        }
        if operation == "env_exec" {
            card.put("review", true);
        }
        card.put("botId", f.bot_id.as_str());
        card.put("sourceBotName", bot_name.as_str());
        card.put("title", format!("Use \"{entry_name}\" on {}", if pinned_label.is_empty() { &pinned } else { &pinned_label }));
        card.put("detail", lines.join("\n"));
        card.put("credentialGrant", true);
        card.put("credentialName", entry_name.as_str());
        card.put("credentialSource", source_label);
        card.put("destination", if pinned_label.is_empty() { pinned.as_str() } else { pinned_label.as_str() });
        card.put("operation", op_label.as_str());
        let answer = ctx.ask(Value::Object(card), None).await;
        ctx.active()?;
        match answer.text("action").unwrap_or_default() {
            "approve" => grant_level = "once".to_owned(),
            level @ ("today" | "remember") => {
                if ask_only {
                    return fail(format!(
                        "Standing grants (\"{}\") are not permitted for {grant_op}; approve once instead.",
                        if level == "today" { "today" } else { "always" }
                    ));
                }
                let level = if level == "today" { "today" } else { "always" };
                active_grant = match &hub.grants {
                    Some(grants) => crate::tools::locked(grants).set_grant(&grant_record(level))?,
                    None => None,
                };
                grant_level = level.to_owned();
            }
            "deny_always" => {
                audit.fail_rate();
                if let Some(grants) = &hub.grants {
                    let _ = crate::tools::locked(grants).set_grant(&grant_record("deny"));
                }
                audit_record("denied", "deny", Some("Owner chose Deny always."), false);
                return Ok(Answer::Text(js::stringify(&json!({"applied": false, "denied": true, "standingDeny": true}))));
            }
            "deny" => {
                audit.fail_rate();
                audit_record("denied", "ask", Some("Owner denied request."), false);
                return Ok(Answer::Text(js::stringify(&json!({"applied": false, "denied": true}))));
            }
            _ => {
                audit.fail_rate();
                audit_record("cancelled", "ask", None, false);
                return Ok(Answer::Text(js::stringify(&json!({"applied": false, "cancelled": true}))));
            }
        }
    }
    let _ = grants_present;

    // 6. Only now are the values read.
    let (flight, token) = hub.inputs.begin_flight(&f.chat_id);
    let mut secrets: Vec<Secret> = Vec::new();
    let worked: std::result::Result<Value, SecureFailure> = async {
        let mut main_secret: Option<Secret> = None;
        let mut username: Option<Secret> = entry.filled("username").map(Secret::new);
        let mut totp_code: Option<Secret> = None;
        let mut cached: Vec<(String, Secret)> = Vec::new();
        if needs_secret {
            let secret = store.read(&entry_id).await.map_err(sf)?;
            if !secret.is_empty() {
                secrets.push(secret.clone());
            }
            main_secret = Some(secret);
        }
        if needs_username && username.is_none() {
            username = Some(store.read_field(&entry_id, &Value::from("username")).await.map_err(sf)?);
        }
        if uses_totp {
            let totp = store.read_totp(&entry_id, None).await.map_err(sf)?;
            if !totp.code.is_empty() {
                let code = Secret::new(totp.code.clone());
                secrets.push(code.clone());
                totp_code = Some(code);
            }
        }
        for source in &extra_sources {
            let value = store.read_field(&entry_id, &Value::from(source.as_str())).await.map_err(sf)?;
            if !value.is_empty() && is_secret_field_source(&entry_kind, source) {
                secrets.push(value.clone());
            }
            cached.push((source.clone(), value));
        }
        let mut values: Values = Vec::new();
        for field in &plan_fields {
            let source = source_of(field);
            let held = match source.as_str() {
                "username" => username.clone(),
                "totp" => totp_code.clone(),
                "value" => main_secret.clone(),
                other => cached.iter().find(|(name, _)| name == other).map(|(_, value)| value.clone()),
            };
            if let Some(held) = held {
                values.push((field.key.clone(), held));
            }
        }
        if workflow || is_page || is_native {
            let list: Vec<&str> = secrets.iter().map(Secret::expose).collect();
            hub.inputs.remember_secrets(&list, crate::inputs::RECENT_TTL_MS);
        }
        let mut plan = UsePlan {
            operation: operation.clone(),
            credential_kind: Some(entry_kind.clone()),
            hosted_plan: hosted_plan.clone(),
            url: (!target_url.is_empty()).then(|| target_url.clone()),
            origin: web_ops.contains(&operation.as_str()).then(|| pinned.clone()),
            destination: Some(pinned.clone()),
            app: (operation == "app_fill").then(|| destination.clone()),
            fields: plan_fields.clone(),
            auto_map,
            native: native.clone(),
            submit: submit.clone().map(Value::Object),
            http: http.clone(),
            exec: exec.clone(),
            extension: extension.clone(),
            destinations: scoped.clone(),
            allow_local_http: hub.allow_local_http,
            chat_id: Some(f.chat_id.clone()),
            bot_id: Some(f.bot_id.clone()),
            ..UsePlan::default()
        };
        if hosted_card {
            plan.hosted_keys = None;
        }
        if is_page {
            for field in &mut plan.fields {
                field.kind = Some(extension_field_kind_for(&entry_kind, &field.source.clone().unwrap_or_default()).to_owned());
            }
        }
        let tab = match &extension {
            Some(_) => {
                Some(ctx.tab_filler(workflow || f.is_unattended(), !ctx.private()).ok_or_else(|| SecureFailure::new("The browser bridge is not ready."))?)
            }
            None => None,
        };
        let native_fill = match is_native {
            true => Some(ctx.native_filler().ok_or_else(|| SecureFailure::new("Native computer use is not enabled on this computer."))?),
            false => None,
        };
        let timeout = std::time::Duration::from_millis(exec.as_ref().map_or(30_000, |spec| spec.timeout_ms));
        let adapters = hub.adapters(Signal::new(token.clone(), timeout), tab, native_fill, true);
        let result = hub.perform.perform(&plan, &values, &adapters).await?;
        let mut result = result.unwrap_or(Value::Null);
        if extension.is_some() || (is_page && result.is_object()) {
            let keys = allowed_keys(&plan);
            let mut outcome = extension_outcome(&result, &keys, submit.is_some());
            if let Value::Object(map) = &mut outcome {
                map.remove("applied");
            }
            result = outcome;
        } else if is_native {
            let mut out = Map::new();
            if let Some(app) = native.as_ref().and_then(|target| target.filled("app")) {
                out.put("app", app);
            }
            {
                let key = "deliveryMode";
                if json::truthy(result.at(key)) {
                    out.put(key, result.at(key).clone());
                }
            }
            for key in ["effect", "escalation"] {
                if result.has(key) {
                    out.put(key, result.at(key).clone());
                }
            }
            result = Value::Object(out);
        }
        if let (Some(grant), Some(grants)) = (&active_grant, &hub.grants) {
            let _ = crate::tools::locked(grants).touch_grant(grant.text("id").unwrap_or_default());
        }
        audit_record(if grant_level == "mode" { "allowed_by_mode" } else { "allowed" }, &grant_level, None, true);
        let mut payload = Map::new();
        payload.put("applied", true);
        payload.put("operation", operation.as_str());
        payload.put("destination", if pinned_label.is_empty() { pinned.as_str() } else { pinned_label.as_str() });
        payload.put("grantLevel", grant_level.as_str());
        if let Value::Object(result) = result {
            payload.extend(result);
        }
        let list: Vec<&str> = secrets.iter().map(Secret::expose).collect();
        Ok(Value::String(scrub_text(&js::stringify(&Value::Object(payload)), &list)))
    }
    .await;
    hub.inputs.end_flight(flight);
    let list: Vec<String> = secrets.iter().map(|secret| secret.expose().to_owned()).collect();
    let scrub = |text: &str| {
        let list: Vec<&str> = list.iter().map(String::as_str).collect();
        scrub_text(text, &list)
    };
    match worked {
        Ok(Value::String(text)) => Ok(Answer::Text(text)),
        Ok(other) => Ok(Answer::Text(js::stringify(&other))),
        Err(error) if matches!(error.code.as_deref(), Some("ambiguous_field" | "no_matching_field")) => {
            let ambiguous = error.code.as_deref() == Some("ambiguous_field");
            let keys: Vec<Value> = error.field_keys.iter().filter(|key| is_field_key(key)).take(64).map(|key| Value::from(key.as_str())).collect();
            let message = scrub(if error.message.is_empty() { "Refused auto-mapping." } else { &error.message });
            audit_record(if ambiguous { "ambiguous" } else { "error" }, &grant_level, Some(js::head(&message, 200)), true);
            let mut out = Map::new();
            out.put("applied", false);
            out.put(if ambiguous { "ambiguous" } else { "noMatch" }, true);
            out.put("fieldKeys", keys);
            out.put("message", message);
            Ok(Answer::Text(js::stringify(&Value::Object(out))))
        }
        Err(error) => {
            audit.fail_rate();
            let refusal = secure_refusal(&error).map(str::to_owned);
            let said =
                refusal.unwrap_or_else(|| if error.message.is_empty() { "Botkins could not use the credential.".to_owned() } else { error.message.clone() });
            let safe = scrub(&said);
            let lower = lowered(&safe);
            let origin_error = lower.contains("origin mismatch") || lower.contains("redirected to") || error.code.as_deref() == Some("origin_mismatch");
            let locked = lower.contains("locked") || lower.contains("unlock") || lower.contains("sign in");
            audit_record(
                if origin_error {
                    "origin_mismatch"
                } else if locked {
                    "locked"
                } else {
                    "error"
                },
                &grant_level,
                Some(js::head(&safe, 200)),
                true,
            );
            Err(Error::new(safe))
        }
    }
}
