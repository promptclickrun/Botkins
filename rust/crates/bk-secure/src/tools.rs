//! The tools of the secure inputs (`desktop/desktop/secure-input.mjs`: `SecureInputs.tools`).
//!
//! Six tools, all of family `secureInputs`: `request_secure_input` and `use_secure_input` (a person
//! types private values; the bot only ever holds handles), `find_saved_credentials` and
//! `use_credential` (a saved credential is used under a grant), and `find_verification_code` and
//! `use_verification_code` (a one-time code is read for one site and filled once). Nothing a tool
//! answers or fails with holds a value: every answer and error is scrubbed with what was used.

use std::sync::Arc;

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, refuse};
use bk_core::{Answer, Asking, Tool, ToolSource, Turn, Use, Workspace};
use bk_credentials::{
    credentials::{Credentials, scrub_text},
    domain::{ParseOptions, parse_web_url},
    grants::CredentialGrants,
    secret::Secret,
};
use tokio_util::sync::CancellationToken;

use crate::{
    app_fill::AppFillDriver,
    app_fill::AppFillPermission,
    browser::{Browser, BrowserCall, Found, Looking, Resolved, resolve_browser_target},
    inputs::{GRANT_TTL_MS, SecureInputs},
    outcome::{extension_outcome, put_unproven},
    perform::{Adapters, Fetch, NativeFill, PageFill, Perform, Real, Signal, TabFiller, UsePlan, Values},
    plan::{
        CREDENTIAL_FIELD_SOURCES, MAX_SECURE_FIELDS, REQUEST_SECURE_SCHEMA_OPS, SECURE_FIELD_KINDS, SECURE_PRESETS, describe, operation_words, parse_target,
    },
    seams::{Computer, Mac, OtpSources, Payments, ToolScope},
};

/// The words and limits of a whole host. Everything is optional: a host without an area gives none.
#[derive(Default)]
pub struct Seams {
    pub browser: Option<Arc<dyn Browser>>,
    pub computer: Option<Arc<dyn Computer>>,
    pub native: Option<Arc<dyn NativeFill>>,
    pub page: Option<Arc<dyn PageFill>>,
    pub mac: Option<Arc<dyn Mac>>,
    pub payments: Option<Arc<dyn Payments>>,
    pub scope: Option<Arc<dyn ToolScope>>,
    pub otp_sources: Option<Arc<dyn OtpSources>>,
    pub app_driver: Option<Arc<dyn AppFillDriver>>,
    pub app_permission: Option<Arc<dyn AppFillPermission>>,
    pub fetch: Option<Arc<dyn Fetch>>,
}

/// What the tools are built from.
pub struct Hub {
    pub inputs: Arc<SecureInputs>,
    pub seams: Seams,
    pub perform: Arc<dyn Perform>,
    pub credentials: Box<dyn Fn() -> Option<Arc<Credentials>> + Send + Sync>,
    pub grants: Option<Arc<std::sync::Mutex<CredentialGrants>>>,
    pub settings: Box<dyn Fn() -> Value + Send + Sync>,
    pub allow_local_http: bool,
    pub trusted_exec_dirs: Option<Vec<String>>,
    /// What to say when a page cannot be filled because no browser has it (a host without a side pane).
    pub page_unavailable: Option<String>,
    pub otp_issuers: Option<Value>,
}

impl Hub {
    pub fn new(inputs: Arc<SecureInputs>) -> Self {
        Self {
            inputs,
            seams: Seams::default(),
            perform: Arc::new(Real),
            credentials: Box::new(|| None),
            grants: None,
            settings: Box::new(|| Value::Null),
            allow_local_http: false,
            trusted_exec_dirs: None,
            page_unavailable: None,
            otp_issuers: None,
        }
    }

    pub(crate) fn store(&self) -> Option<Arc<Credentials>> {
        (self.credentials)()
    }

    /// What `perform` is given to carry out an operation.
    pub(crate) fn adapters(&self, signal: Signal, tab: Option<TabFiller>, native: Option<(Arc<dyn NativeFill>, String)>, with_page: bool) -> Adapters {
        let mut adapters = Adapters::new(signal);
        adapters.tab = tab;
        adapters.native = native;
        adapters.page = if with_page { self.seams.page.clone() } else { None };
        adapters.app_driver = self.seams.app_driver.clone();
        adapters.app_permission = self.seams.app_permission.clone();
        adapters.fetch = self.seams.fetch.clone();
        adapters.trusted_exec_dirs = self.trusted_exec_dirs.clone();
        adapters.settings = (self.settings)();
        adapters
    }
}

/// What the tools know of the turn they run in.
#[derive(Clone, Debug, Default)]
pub struct Facts {
    pub bot_id: String,
    pub bot_name: String,
    pub chat_id: String,
    pub helper: bool,
    pub channel: bool,
    pub subagent: bool,
    pub temporary: bool,
    pub host_dispatch: bool,
    pub panel: bool,
    pub schedule: bool,
    pub task: bool,
    pub workflow_run_id: String,
    pub workflow_name: String,
    pub workflow_node_id: String,
    pub workflow_node_label: String,
    pub workflow_credentials: Vec<Value>,
    pub proactive: bool,
    pub upkeep: bool,
    pub reaction: bool,
    pub unattended: bool,
}

impl Facts {
    /// What the turn is, from the state. Nothing when its chat is gone.
    pub fn of(ws: &Workspace, turn: &Turn) -> Option<Self> {
        let state = ws.read();
        let chat = state.chat(&turn.chat_id)?;
        let bot_name = state.bot(&turn.speaking()).and_then(|bot| bot.extra.filled("name").map(str::to_owned)).unwrap_or_default();
        let held = turn.state().more.clone();
        let mut facts = Self {
            bot_id: turn.speaking(),
            bot_name,
            chat_id: chat.id.clone(),
            helper: chat.extra.truthy("helper"),
            channel: chat.extra.truthy("channel"),
            subagent: chat.extra.truthy("subagent"),
            temporary: chat.extra.truthy("temporary"),
            host_dispatch: chat.extra.truthy("hostDispatch"),
            unattended: held.truthy("unattended"),
            ..Self::default()
        };
        turn.run(&state, |run| {
            facts.panel = run.panel_id.is_some();
            facts.schedule = run.extra.at("scheduleId") != &Value::Null && run.extra.has("scheduleId");
            facts.task = run.task_id.is_some();
            facts.workflow_run_id = run.workflow_run_id.clone().unwrap_or_default();
            facts.workflow_name = run.extra.text("workflowName").unwrap_or_default().to_owned();
            facts.workflow_node_id = run.extra.text("workflowNodeId").unwrap_or_default().to_owned();
            facts.workflow_node_label = run.extra.text("workflowNodeLabel").unwrap_or_default().to_owned();
            facts.workflow_credentials = run.extra.list("workflowCredentials").to_vec();
            facts.proactive = run.extra.truthy("proactive");
            facts.upkeep = run.extra.truthy("upkeep");
            facts.reaction = run.extra.truthy("reaction");
            facts.unattended |= run.extra.truthy("unattended");
        });
        Some(facts)
    }

    /// The name of the bot, or its id.
    pub fn name(&self) -> &str {
        if self.bot_name.is_empty() { &self.bot_id } else { &self.bot_name }
    }

    /// A workflow step that holds credentials of its own.
    pub fn is_workflow_credential_turn(&self) -> bool {
        !self.workflow_run_id.is_empty() && !self.workflow_credentials.is_empty() && !self.helper && !self.panel && !self.schedule && !self.task
    }

    /// Whether the turn does not start from a person (a workflow, a routine, a task).
    pub fn is_unattended(&self) -> bool {
        self.is_workflow_credential_turn() || !self.workflow_run_id.is_empty() || self.schedule || self.task
    }
}

/// One use of a tool, with what it needs.
#[derive(Clone)]
pub(crate) struct Ctx {
    pub hub: Arc<Hub>,
    pub ws: Arc<Workspace>,
    pub turn: Arc<Turn>,
    pub f: Arc<Facts>,
}

/// A std mutex's guard, also after another thread panicked while it held it.
pub(crate) fn locked<T>(mutex: &std::sync::Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

pub(crate) fn fail<T>(message: impl Into<String>) -> Result<T> {
    Err(Error::new(message))
}

impl Ctx {
    /// The turn is still running.
    pub fn active(&self) -> Result<()> {
        let (stopped, ended) = {
            let state = self.turn.state();
            (state.stopped, state.ended)
        };
        if stopped || ended || self.ws.closing().is_cancelled() || !self.turn.is_live() {
            refuse!("This turn has ended.");
        }
        Ok(())
    }

    /// Whether it is the owner's private chat: a member's turn is never one, and nobody else is in the chat.
    pub fn private(&self) -> bool {
        let state = self.ws.read();
        let Some(chat) = state.chat(&self.turn.chat_id) else { return false };
        let people = self.ws.people(&state);
        if people.access(chat, &self.turn.sender).member {
            return false;
        }
        people.of(chat).invited.is_empty()
    }

    pub fn check_private(&self) -> Result<()> {
        self.active()?;
        if !self.private() {
            refuse!("Use a private owner chat for this operation.");
        }
        Ok(())
    }

    pub fn call(&self, unattended: bool, member: bool) -> BrowserCall {
        BrowserCall { bot_id: self.f.bot_id.clone(), chat_id: self.f.chat_id.clone(), unattended, member }
    }

    /// Finds the tab a fill goes to.
    pub async fn resolve_tab(
        &self,
        origin: &str,
        target: Option<&Map>,
        unattended: bool,
        member: bool,
        ambiguous: bool,
        for_use_credential: bool,
    ) -> Result<Option<Found>> {
        let looking = Looking { allow_ambiguous: ambiguous, for_use_credential, allow_local_http: self.hub.allow_local_http };
        resolve_browser_target(self.hub.seams.browser.as_deref(), origin, target, &self.call(unattended, member), looking).await
    }

    /// Asks a card and waits for the answer.
    pub async fn ask(&self, view: Value, timeout: Option<std::time::Duration>) -> Value {
        let Value::Object(view) = view else { return json!({"action": "cancel"}) };
        let asking = Asking {
            chat: self.f.chat_id.clone(),
            bot: self.f.bot_id.clone(),
            turn: Some(self.turn.clone()),
            view,
            timeout,
            cancel: CancellationToken::new(),
            ..Asking::default()
        };
        // Only the cards for a credential, a code and a send are permissions here.
        if asking.view.text("kind") == Some("permission") {
            return self.ws.asks.always_ask(&self.ws, asking, "credentials have their own rules, and those for a recipient were applied").await;
        }
        self.ws.asks.request(&self.ws, asking).await
    }

    /// The filler for browser tabs, or nothing when the host has no bridge for it.
    pub fn tab_filler(&self, unattended: bool, member: bool) -> Option<TabFiller> {
        let browser = self.hub.seams.browser.clone().filter(|browser| browser.can_fill())?;
        Some(TabFiller { browser, call: self.call(unattended, member) })
    }

    pub fn native_filler(&self) -> Option<(Arc<dyn NativeFill>, String)> {
        self.hub.seams.native.clone().map(|native| (native, self.f.name().to_owned()))
    }

    pub fn use_url(&self, value: &Value) -> Option<bk_credentials::domain::WebUrl> {
        let text = if let Value::String(text) = value { text.clone() } else { js::string(value) };
        parse_web_url(&text, ParseOptions { allow_http: self.hub.allow_local_http, allow_bare_host: false })
    }
}

/// The text a person sees when a request for a value is made.
fn card_detail(plan: &Value, extension: Option<&Resolved>, hosted: Option<&Value>, native: Option<&Map>) -> String {
    let lines: Vec<String> = crate::plan::field_lines(plan);
    let submit = json::truthy(plan.at("submit"));
    let operation = plan.text("operation").unwrap_or_default();
    let page_words = operation_words(if submit { "page_fill_submit" } else { "page_fill" }).unwrap_or_default();
    if let Some(native) = native {
        let app = crate::text::clean_line(native.text("app"), 120);
        let title = crate::text::clean_line(native.text("window_title"), 160);
        let mut out =
            vec![format!("{}{}", operation_words("native_fill").unwrap_or_default(), if app.is_empty() { String::new() } else { format!(" ({app})") })];
        if !title.is_empty() {
            out.push(format!("Window: {title}"));
        }
        out.push(format!("PID: {} · Element: {}", js::string(native.at("pid")), js::string(native.at("element_token"))));
        out.extend(lines);
        return out.join("\n");
    }
    if let Some(extension) = extension {
        let mut out = vec![format!("{page_words} {}", plan.text("origin").unwrap_or_default()), format!("Browser: {}", extension.browser_label)];
        if let Some(hosted) = hosted {
            out.push(format!("Card processor: {} (fill only)", hosted.text("processor").unwrap_or_default()));
        }
        if !extension.tab_title.is_empty() {
            out.push(format!("Tab: {}", extension.tab_title));
        }
        out.push(format!("URL: {}", plan.text("url").unwrap_or_default()));
        out.extend(lines);
        return out.join("\n");
    }
    let words = if submit { page_words } else { operation_words(operation).unwrap_or_default() };
    format!("{words} {}\n{}", plan.text("url").unwrap_or_default(), lines.join("\n"))
}

pub(crate) fn field_schema_for_otp() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "properties": {"key": text_schema(), "name": text_schema(), "id": text_schema(), "selector": text_schema(), "ref": text_schema()},
    })
}

fn text_schema() -> Value {
    json!({"type": "string"})
}

pub(crate) fn field_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["key", "label", "kind"],
        "properties": {
            "key": text_schema(),
            "label": text_schema(),
            "kind": {"enum": SECURE_FIELD_KINDS, "type": "string"},
            "hint": text_schema(),
            "optional": {"type": "boolean"},
            "credentialField": {"type": "string", "enum": CREDENTIAL_FIELD_SOURCES},
            "name": text_schema(),
            "id": text_schema(),
            "ref": text_schema(),
            "selector": text_schema(),
        },
    })
}

pub(crate) fn submit_schema() -> Value {
    json!({
        "anyOf": [
            {"type": "boolean"},
            {"type": "object", "additionalProperties": false, "properties": {"ref": text_schema(), "selector": text_schema(), "buttonText": text_schema(), "pressEnter": {"type": "boolean"}}},
        ],
    })
}

pub(crate) fn target_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "properties": {
            "browser": text_schema(),
            "tabId": {"type": "integer", "minimum": 1},
            "pid": {"type": "integer", "minimum": 1},
            "window_id": text_schema(),
            "element_token": text_schema(),
            "app": text_schema(),
            "window_title": text_schema(),
        },
    })
}

/// A tool's handler: what a use of it does.
pub(crate) type Handler = fn(Ctx, Value) -> bk_core::BoxFuture<Result<Answer>>;

/// The six tools.
pub struct SecureTools {
    hub: Arc<Hub>,
}

const REQUEST_DESCRIPTION: &str = "Ask the person to pick a saved credential (login, API key, payment card, or ID card) from the Botkins vault or enter private values for this HTTPS destination or native desktop field; returns one-time handles for use_secure_input. For credentials already in the Botkins vault or a ready password manager, prefer find_saved_credentials + use_credential. Set optional `preset: \"payment-card\"` or `\"id-card\"` and field `credentialField` (e.g. `number`, `cvv`, `expiry`, `cardholderName`, `billingZip`, `holderName`, `expiryDate`, `dateOfBirth`) so the person can auto-fill every field on the card with one tap from a saved payment method or ID card. For page_fill, targets an open tab in a connected Botkins browser extension, the built-in Chromium browser (`target: { browser: \"native\", tabId? }`), or the desktop chat's side_pane_web viewer (omit target when one matching tab is open). Pass optional `submit` to submit after filling. For native_fill, pass target: { pid, element_token, window_id?, app?, window_title? } from computer_observe (url optional). Never request secrets, card numbers, CVVs, or ID numbers in chat.";

const USE_DESCRIPTION: &str = "Pass the handles object from request_secure_input unchanged to apply the operation the person approved. Optional submit: true (for page_fill on a browser extension tab) submits the form after filling; a form whose action posts to a different site than the approved page is filled but not submitted, and the result says why. Consumes the handles once and returns completion only (never values).";

fn request_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["title", "operation", "fields"],
        "properties": {
            "title": text_schema(),
            "operation": {"type": "string", "enum": REQUEST_SECURE_SCHEMA_OPS},
            "preset": {"type": "string", "enum": SECURE_PRESETS},
            "url": text_schema(),
            "fields": {"type": "array", "minItems": 1, "maxItems": MAX_SECURE_FIELDS, "items": field_schema()},
            "target": target_schema(),
            "submit": submit_schema(),
            "header": text_schema(),
            "prefix": text_schema(),
            "method": {"type": "string", "enum": ["GET", "POST", "PUT", "PATCH", "DELETE"]},
            "body": {},
        },
    })
}

fn use_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["handles"],
        "properties": {
            "handles": {
                "anyOf": [
                    {"type": "object", "additionalProperties": text_schema(), "minProperties": 1, "maxProperties": MAX_SECURE_FIELDS},
                    {"type": "array", "items": text_schema(), "minItems": 1, "maxItems": MAX_SECURE_FIELDS},
                ],
            },
            "submit": {"type": "boolean"},
        },
    })
}

impl SecureTools {
    pub fn new(hub: Arc<Hub>) -> Arc<Self> {
        Arc::new(Self { hub })
    }

    /// The tools as a catalog lists them: their words and schemas, and none that runs.
    pub fn catalog(&self) -> Vec<Tool> {
        self.build(None)
    }

    fn tool(&self, who: &Option<Arc<Facts>>, name: &'static str, description: &str, parameters: Value, read: Option<bool>, handler: Handler) -> Tool {
        let (hub, who) = (self.hub.clone(), who.clone());
        let tool = Tool::new(name, description, parameters, move |used: Use| {
            let (hub, who) = (hub.clone(), who.clone());
            async move {
                let Some(f) = who else { refuse!("This turn has ended.") };
                handler(Ctx { hub, ws: used.ws.clone(), turn: used.turn.clone(), f }, used.args.clone()).await
            }
        })
        .family("secureInputs");
        match read {
            Some(true) => tool.reads(),
            Some(false) => tool.writes(),
            None => tool,
        }
    }

    /// The tools for a turn, or for a catalog when there is none.
    fn build(&self, turn: Option<(&Arc<Workspace>, &Arc<Turn>, Arc<Facts>)>) -> Vec<Tool> {
        let who = turn.as_ref().map(|(_, _, facts)| facts.clone());
        let catalog = turn.is_none();
        let workflow = who.as_ref().is_some_and(|facts| facts.is_workflow_credential_turn());
        if let Some(facts) = &who
            && (facts.helper || facts.panel || facts.schedule || facts.task || (!facts.workflow_run_id.is_empty() && !workflow))
        {
            return Vec::new();
        }
        let private = || match &turn {
            Some((ws, turn, facts)) => Ctx { hub: self.hub.clone(), ws: (*ws).clone(), turn: (*turn).clone(), f: facts.clone() }.private(),
            None => true,
        };
        if workflow && !private() {
            return Vec::new();
        }
        let mut tools = Vec::new();
        if !workflow {
            tools.push(
                self.tool(&who, "request_secure_input", REQUEST_DESCRIPTION, request_schema(), None, |ctx, args| Box::pin(request_secure_input(ctx, args))),
            );
            tools.push(self.tool(&who, "use_secure_input", USE_DESCRIPTION, use_schema(), None, |ctx, args| Box::pin(use_secure_input(ctx, args))));
        }
        let has_store = self.hub.store().is_some();
        if catalog || (has_store && private()) {
            tools.push(self.tool(&who, "find_saved_credentials", crate::credential::FIND_DESCRIPTION, crate::credential::find_schema(), None, |ctx, args| {
                Box::pin(crate::credential::find_saved_credentials(ctx, args))
            }));
            tools.push(self.tool(
                &who,
                "use_credential",
                crate::credential::USE_CREDENTIAL_DESCRIPTION,
                crate::credential::use_credential_schema(),
                None,
                |ctx, args| Box::pin(crate::credential::use_credential(ctx, args)),
            ));
        }
        let allow_otp = catalog
            || who.as_ref().is_some_and(|facts| {
                !workflow
                    && !facts.channel
                    && !facts.subagent
                    && !facts.temporary
                    && !facts.proactive
                    && !facts.upkeep
                    && !facts.reaction
                    && !facts.unattended
                    && private()
            });
        if allow_otp {
            tools.push(self.tool(
                &who,
                "find_verification_code",
                crate::otp_tools::FIND_DESCRIPTION,
                crate::otp_tools::find_schema(),
                Some(true),
                |ctx, args| Box::pin(crate::otp_tools::find_verification_code(ctx, args)),
            ));
            tools.push(self.tool(
                &who,
                "use_verification_code",
                crate::otp_tools::USE_DESCRIPTION,
                crate::otp_tools::use_schema(),
                Some(false),
                |ctx, args| Box::pin(crate::otp_tools::use_verification_code(ctx, args)),
            ));
        }
        tools
    }
}

impl ToolSource for SecureTools {
    fn tools(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Vec<Tool> {
        if turn.state().more.yes("catalog") {
            return self.catalog();
        }
        let Some(facts) = Facts::of(ws, turn) else { return Vec::new() };
        self.build(Some((ws, turn, Arc::new(facts))))
    }
}

/// The checkout of a hosted card, looked at once more before the person is asked (`reviewHosted`).
pub(crate) async fn review_hosted_for_credential(ctx: &Ctx, target: &mut Resolved) -> Result<Value> {
    review_hosted(ctx, target).await
}

async fn review_hosted(ctx: &Ctx, target: &mut Resolved) -> Result<Value> {
    ctx.check_private()?;
    let f = &ctx.f;
    if f.is_workflow_credential_turn()
        || !f.workflow_run_id.is_empty()
        || f.schedule
        || f.task
        || f.unattended
        || f.proactive
        || f.subagent
        || f.host_dispatch
        || target.doc_token.is_none()
        || target.device_id != "native"
    {
        refuse!("Open checkout in a private owner chat.");
    }
    let Some(browser) = ctx.hub.seams.browser.clone() else { refuse!("Open checkout in a private owner chat.") };
    let origin = target.origin.clone();
    let request =
        json!({"tabId": target.tab_id, "origin": origin, "docToken": target.doc_token, "credentialType": "card", "phase": "review", "savedCardReview": true});
    let call = ctx.call(false, false);
    let review = match tokio::time::timeout(std::time::Duration::from_secs(15), browser.payment_inspect("native", request, &call)).await {
        Ok(review) => review?,
        Err(_) => refuse!("The operation was aborted due to timeout"),
    };
    ctx.check_private()?;
    let help = || {
        ctx.hub
            .seams
            .payments
            .as_ref()
            .map_or_else(|| crate::seams::NoPayments.checkout_help(review.text("refusalCode")), |payments| payments.checkout_help(review.text("refusalCode")))
    };
    let checkout = review.at("checkout");
    if !review.yes("supported")
        || !json::truthy(review.at("processor"))
        || !json::truthy(review.at("savedCardReview"))
        || !checkout.is_object()
        || checkout.text("origin") != Some(origin.as_str())
        || checkout.at("amount") != review.at("pageTotal")
    {
        return fail(help());
    }
    if !review.at("tabId").is_null() {
        target.tab_id = review.at("tabId").clone();
    }
    if let Some(token) = review.text("docToken") {
        target.doc_token = Some(token.to_owned());
    }
    Ok(json!({
        "tabId": target.tab_id,
        "origin": origin,
        "docToken": target.doc_token,
        "processor": review.at("processor"),
        "savedCardReview": review.at("savedCardReview"),
        "expectedOrder": checkout,
        "currency": checkout.at("currency"),
        "expectedAmount": review.at("pageTotal"),
    }))
}

fn only(found: Option<Found>) -> Option<Resolved> {
    match found {
        Some(Found::One(resolved)) => Some(resolved),
        _ => None,
    }
}

/// `request_secure_input`: the person is asked for values; the bot gets handles.
async fn request_secure_input(ctx: Ctx, args: Value) -> Result<Answer> {
    ctx.active()?;
    let hub = &ctx.hub;
    let mut plan = describe(&args, hub.allow_local_http)?;
    let operation = plan.text("operation").unwrap_or_default().to_owned();
    let target = parse_target(args.at("target"), &operation)?;
    let origin = plan.text("origin").unwrap_or_default().to_owned();
    let is_page = matches!(operation.as_str(), "page_fill" | "page_fill_submit" | "extension_fill");
    let mut native: Option<Map> = None;
    let mut extension: Option<Resolved> = None;
    if operation == "native_fill" {
        ctx.check_private()?;
        let Some(computer) = &hub.seams.computer else { refuse!("Native secure fill is unavailable on this computer.") };
        native = Some(computer.resolve_secure_target(target.as_ref()).await?);
        ctx.check_private()?;
    }
    if is_page {
        if let Some(target) = &target {
            ctx.check_private()?;
            extension = only(ctx.resolve_tab(&origin, Some(target), false, false, false, false).await?);
            ctx.check_private()?;
        } else if operation == "extension_fill" {
            ctx.check_private()?;
            let found = only(ctx.resolve_tab(&origin, None, false, false, false, false).await?);
            ctx.check_private()?;
            let Some(found) = found else { return fail(format!("No connected browser tab is open on {origin}.")) };
            extension = Some(found);
        } else {
            let found = if ctx.private() { only(ctx.resolve_tab(&origin, None, false, false, false, false).await?) } else { None };
            if found.is_some() {
                ctx.check_private()?;
                extension = found;
            } else if let Some(unavailable) = &hub.page_unavailable {
                return fail(unavailable.clone());
            }
        }
    }
    let mut hosted_plan: Option<Value> = None;
    let mut hosted_keys: Option<Vec<(String, String)>> = None;
    let fields = plan.list("fields").to_vec();
    if operation == "page_fill"
        && extension.as_ref().is_some_and(Resolved::is_native)
        && plan.text("preset") == Some("payment-card")
        && !json::truthy(plan.at("submit"))
        && fields.len() == 3
        && fields.iter().all(|field| !["selector", "ref", "name", "id"].iter().any(|key| json::truthy(field.at(key))))
    {
        let keys: Vec<(String, String)> = fields
            .iter()
            .map(|field| {
                (field.filled("credentialField").or(field.text("key")).unwrap_or_default().to_owned(), field.text("key").unwrap_or_default().to_owned())
            })
            .collect();
        let has = |name: &str| keys.iter().any(|(kind, key)| kind == name && !key.is_empty());
        if has("number") && has("expiry") && has("cvv") {
            if let Some(resolved) = extension.as_mut() {
                let review = review_hosted(&ctx, resolved).await?;
                plan.put("title", format!("Fill card on {origin} via {}?", review.text("processor").unwrap_or_default()));
                hosted_plan = Some(review);
            }
            hosted_keys = Some(keys);
        }
    }
    let detail = card_detail(&plan, extension.as_ref(), hosted_plan.as_ref(), native.as_ref());
    let mut view = Map::new();
    view.put("kind", "secure");
    view.put("title", plan.at("title").clone());
    if let Some(preset) = plan.filled("preset") {
        view.put("preset", preset);
    }
    view.put("fields", plan.at("fields").clone());
    view.put("botId", ctx.f.bot_id.as_str());
    view.put("detail", detail);
    let mut answer = ctx.ask(Value::Object(view), Some(std::time::Duration::from_millis(GRANT_TTL_MS as u64))).await;
    if answer.text("action") != Some("accept") {
        return Ok(Answer::Text(js::stringify(
            &json!({"cancelled": true, "message": "Request closed. Use an updated Botkins window or phone to answer a new secure request."}),
        )));
    }
    ctx.active()?;
    let values = take_values(&mut answer);
    let mut use_plan = UsePlan::from_described(&plan);
    use_plan.extension = extension;
    use_plan.native = native;
    use_plan.hosted_plan = hosted_plan;
    use_plan.hosted_keys = hosted_keys;
    let handles = hub.inputs.keep_grant(&ctx.turn, &ctx.f.bot_id, &ctx.f.chat_id, use_plan, values);
    let mut out = Map::new();
    for (key, handle) in handles {
        out.put(&key, handle);
    }
    Ok(Answer::Text(js::stringify(&json!({"handles": out}))))
}

/// The values of an answer as secrets. The answer's own texts are emptied: they move, they are not copied.
pub(crate) fn take_values(answer: &mut Value) -> Values {
    let mut values = Values::new();
    if let Some(Value::Object(content)) = answer.as_object_mut().and_then(|answer| answer.get_mut("content")) {
        for (key, value) in content.iter_mut() {
            if let Value::String(text) = value {
                values.push((key.clone(), Secret::new(std::mem::take(text))));
            }
        }
    }
    values
}

/// `use_secure_input`: the handles are used once and the person's values go where they were approved.
async fn use_secure_input(ctx: Ctx, args: Value) -> Result<Answer> {
    ctx.active()?;
    let submit = args.at("submit");
    if args.has("submit") && !submit.is_boolean() {
        refuse!("submit must be a boolean.");
    }
    let hub = &ctx.hub;
    let incomplete = || Error::new("These handles are incomplete, expired or unavailable for this turn.");
    let (first, plan) = hub.inputs.find_grant(&ctx.turn, &ctx.f.bot_id, args.at("handles")).ok_or_else(incomplete)?;
    if plan.extension.is_some() && !ctx.private() {
        refuse!("Use a private owner chat to fill a connected browser tab.");
    }
    if plan.native.is_some() && !ctx.private() {
        refuse!("Use a private owner chat to fill a native desktop field.");
    }
    let grant = hub.inputs.take_grant(&first).ok_or_else(incomplete)?;
    let (plan, values) = grant.into_values();
    let secrets: Vec<&str> = values.iter().map(|(_, value)| value.expose()).filter(|value| !value.is_empty()).collect();
    if matches!(plan.operation.as_str(), "page_fill" | "page_fill_submit") {
        hub.inputs.remember_secrets(&secrets, crate::inputs::RECENT_TTL_MS);
    }
    let (flight, token) = hub.inputs.begin_flight(&ctx.f.chat_id);
    let mut exec = plan.clone();
    exec.chat_id = Some(ctx.f.chat_id.clone());
    exec.bot_id = Some(ctx.f.bot_id.clone());
    if submit == &Value::Bool(true) && exec.submit.is_none() {
        exec.submit = Some(Value::Bool(true));
    }
    let submit_requested = exec.submit.as_ref().is_some_and(|submit| json::truthy(submit) || submit.is_object());
    let tab = plan.extension.is_some().then(|| ctx.tab_filler(ctx.f.is_unattended(), !ctx.private())).flatten();
    let native = plan.native.is_some().then(|| ctx.native_filler()).flatten();
    let adapters = hub.adapters(Signal::new(token, std::time::Duration::from_secs(30)), tab, native, true);
    let done = hub.perform.perform(&exec, &values, &adapters).await;
    hub.inputs.end_flight(flight);
    match done {
        Ok(result) => {
            if plan.native.is_some() {
                let mut out = Map::new();
                out.put("applied", true);
                if let Some(effect) = result.as_ref().filter(|result| result.has("effect")).map(|result| result.at("effect").clone()) {
                    out.put("effect", effect);
                }
                if let Some(result) = &result {
                    put_unproven(&mut out, result);
                }
                return Ok(Answer::Text(js::stringify(&Value::Object(out))));
            }
            if plan.extension.is_some() {
                let keys = allowed_keys(&plan);
                return Ok(Answer::Text(js::stringify(&extension_outcome(result.as_ref().unwrap_or(&Value::Null), &keys, submit_requested))));
            }
            match result {
                Some(result) if result.is_object() => {
                    let safe: Value = serde_json::from_str(&scrub_text(&js::stringify(&result), &secrets)).unwrap_or(Value::Null);
                    let mut out = Map::new();
                    out.put("applied", true);
                    if let Value::Object(safe) = safe {
                        out.extend(safe);
                    }
                    Ok(Answer::Text(js::stringify(&Value::Object(out))))
                }
                _ => Ok(Answer::Text(js::stringify(&json!({"applied": true})))),
            }
        }
        Err(failure) => match crate::outcome::secure_refusal(&failure) {
            Some(refusal) => fail(refusal),
            None => fail("Botkins could not apply the secure input. Check the destination and request fresh input to retry."),
        },
    }
}

/// The names a page fill may report back: its fields' keys, names, ids, refs and selectors.
pub(crate) fn allowed_keys(plan: &UsePlan) -> Vec<String> {
    plan.fields
        .iter()
        .flat_map(|field| [Some(field.key.clone()), field.name.clone(), field.id.clone(), field.reference.clone(), field.selector.clone()])
        .flatten()
        .filter(|key| !key.is_empty())
        .collect()
}
