//! Running what a card asks the renderer to do: functions it calls (`callRendererFunction`), the
//! `@checks` of a control and an action's event. Follows `a2ui.mjs` from `executeRendererFunctionCall`
//! to `resolveActionEvent`.
//!
//! The effects (opening a link or a space, copying, asking the person first, a custom catalog's
//! functions) belong to the host, so they come in as `Handlers`; this crate only decides when each is allowed
//! to run and what the card is told after.

use std::future::Future;
use std::pin::Pin;

use bk_base::js;
use serde_json::{Value, json};

use crate::catalog::{LookupOptions, lookup_catalog_function, validate_function_return_value};
use crate::consts::A2UI_BASIC_CATALOG_ID;
use crate::dynamic::{Ctx, coerce_bool, evaluate_function_call, resolve_dynamic_string, resolve_dynamic_value};
use crate::envelope::build_renderer_function_response_envelope;
use crate::url::{OpenUrlOptions, UrlIssue, UrlPolicy, check_a2ui_open_url};
use crate::util::{A2uiError, Map, Prop, Result, entries, text};

/// What a handler gives back; the words of a failure are what a person or the card is told.
pub type HandlerFuture<T> = Pin<Box<dyn Future<Output = std::result::Result<T, String>> + Send>>;

/// A function that has an effect outside the card, as it is put to the person before it runs.
#[derive(Clone, Debug, PartialEq)]
pub struct SideEffect {
    pub name: String,
    pub catalog_id: String,
    pub args: Value,
}

type Confirm = Box<dyn Fn(SideEffect) -> HandlerFuture<bool> + Send + Sync>;
type OpenUrl = Box<dyn Fn(String) -> HandlerFuture<()> + Send + Sync>;
type OpenSpace = Box<dyn Fn(Value) -> HandlerFuture<()> + Send + Sync>;
type Copy = Box<dyn Fn(String) -> HandlerFuture<bool> + Send + Sync>;
type Custom = Box<dyn Fn(SideEffect) -> HandlerFuture<Option<Value>> + Send + Sync>;

/// What the host does when a card asks. A handler that isn't there is the same as the host not
/// providing it: the call is refused or says so.
#[derive(Default)]
pub struct Handlers {
    /// Asks the person before a function with an effect runs; true to go on.
    pub confirm_side_effect: Option<Confirm>,
    pub open_url: Option<OpenUrl>,
    pub open_space: Option<OpenSpace>,
    pub copy_to_clipboard: Option<Copy>,
    /// Runs a function an inline catalog declares.
    pub custom: Option<Custom>,
}

/// Everything a call runs against.
pub struct CallOptions<'a> {
    pub data_model: Value,
    pub surface_catalog_id: &'a str,
    pub inline_catalogs: &'a [Value],
    /// "dark" or "light".
    pub theme_mode: &'a str,
    pub user_activated: bool,
    pub url_policy: Option<&'a dyn UrlPolicy>,
    pub on_url_blocked: Option<&'a (dyn Fn(&UrlIssue) + Send + Sync)>,
    pub surface_id: Option<&'a str>,
    pub handlers: Handlers,
}

impl Default for CallOptions<'_> {
    fn default() -> Self {
        Self {
            data_model: json!({}),
            surface_catalog_id: A2UI_BASIC_CATALOG_ID,
            inline_catalogs: &[],
            theme_mode: "light",
            user_activated: false,
            url_policy: None,
            on_url_blocked: None,
            surface_id: None,
            handlers: Handlers::default(),
        }
    }
}

fn failure(function_call_id: &str, code: &str, message: impl Into<String>) -> Value {
    build_renderer_function_response_envelope(
        Some(&Value::String(function_call_id.to_owned())),
        None,
        Some(&json!({ "code": code, "message": message.into() })),
    )
}

fn success(function_call_id: &str, value: Option<&Value>) -> Value {
    build_renderer_function_response_envelope(Some(&Value::String(function_call_id.to_owned())), value, None)
}

/// Runs a function a card asked the renderer to call, only if a catalog in use declares it. The
/// answer is the response message the agent gets: a value, or an error with a code. An effect outside
/// the card waits for `handlers.confirm_side_effect` or a person's own activation; a returned value is
/// checked against its declared `returnType`.
///
/// Gives an error (not a response message) where the JavaScript lets a handler's rejection through:
/// a refused confirmation prompt for a space or the clipboard, a failed copy, or a custom function.
pub async fn execute_renderer_function_call(call_message: &Value, options: CallOptions<'_>) -> Result<Value> {
    let CallOptions { data_model, surface_catalog_id, inline_catalogs, theme_mode, user_activated, url_policy, on_url_blocked, surface_id, handlers } = options;
    let request = call_message.prop("callRendererFunction").filter(|request| bk_base::json::truthy(request)).unwrap_or(call_message);
    let function_call_id = text(request.prop("functionCallId")).map(|id| js::trim(id).to_owned()).unwrap_or_default();
    let call = request.prop("callFunction");
    let Some(call_fields) =
        call.and_then(Value::as_object).filter(|call| call.get("@call").is_some_and(Value::is_string)).filter(|_| !function_call_id.is_empty())
    else {
        let id = if function_call_id.is_empty() { "invalid" } else { function_call_id.as_str() };
        return Ok(failure(id, "INVALID_CALL", "Missing functionCallId or callFunction."));
    };
    let name = call_fields["@call"].as_str().unwrap_or("").to_owned();
    let catalog_id = match call_fields.get("catalogId") {
        Some(id) if bk_base::json::truthy(id) => js::string(id),
        _ => surface_catalog_id.to_owned(),
    };
    let found = lookup_catalog_function(
        &name,
        Some(&catalog_id),
        LookupOptions { surface_catalog_id: Some(surface_catalog_id), inline_catalogs, extra_catalogs: &[] },
    )?;
    let Some(found) = found else {
        return Ok(failure(&function_call_id, "UNKNOWN_FUNCTION", format!("Function \"{name}\" is not declared in active catalog \"{catalog_id}\".")));
    };
    if found.def.prop("allowedCallers").and_then(Value::as_str) == Some("agentOnly") {
        return Ok(failure(&function_call_id, "UNAUTHORIZED_CALLER", format!("Function \"{name}\" is agentOnly and cannot run on the renderer.")));
    }

    // Resolve dynamic args against the surface dataModel.
    let ctx = Ctx { theme_mode: Some(theme_mode.to_owned()), ..Ctx::default() };
    let mut resolved = Map::new();
    if let Some(Value::Object(args)) = call_fields.get("args") {
        for (key, value) in entries(args) {
            if let Some(found) = resolve_dynamic_value(Some(value), &data_model, &ctx) {
                resolved.insert(key.clone(), found);
            }
        }
    }
    let resolved_args = Value::Object(resolved);

    // Side-effecting functions require confirmation / user activation.
    if name == "openUrl" {
        if !user_activated && handlers.confirm_side_effect.is_none() {
            return Ok(failure(&function_call_id, "USER_ACTIVATION_REQUIRED", "openUrl requires explicit user confirmation."));
        }
        let surface = surface_id.map(str::to_owned).or_else(|| request.prop("surfaceId").and_then(Value::as_str).map(str::to_owned));
        let opened = check_a2ui_open_url(
            resolved_args.prop("url").unwrap_or(&Value::Null),
            OpenUrlOptions {
                policy: url_policy,
                on_url_blocked: on_url_blocked.map(|callback| callback as &dyn Fn(&UrlIssue)),
                surface_id: surface.as_deref(),
                allow_deep_link: true,
            },
        );
        let url = match opened {
            Ok(url) => url,
            Err(error) => return Ok(build_renderer_function_response_envelope(Some(&Value::String(function_call_id)), None, Some(&error.to_value()))),
        };
        // Only ask for confirmation of the destination we will actually open.
        let outcome: std::result::Result<bool, String> = async {
            if let Some(confirm) = &handlers.confirm_side_effect
                && !confirm(SideEffect { name: name.clone(), catalog_id: catalog_id.clone(), args: json!({ "url": url }) }).await?
            {
                return Ok(false);
            }
            match &handlers.open_url {
                Some(open) => open(url.clone()).await.map(|()| true),
                None => Err("openUrl is not a function".to_owned()),
            }
        }
        .await;
        return Ok(match outcome {
            Ok(true) => success(&function_call_id, Some(&Value::Null)),
            Ok(false) => failure(&function_call_id, "USER_DECLINED", "User declined opening URL."),
            Err(_) => failure(&function_call_id, "EXECUTION_ERROR", "Could not open the link."),
        });
    }

    if name == "openSpace" {
        let space = text(resolved_args.prop("space")).map(|space| js::trim(space).to_owned()).unwrap_or_default();
        if space.is_empty() {
            return Ok(failure(&function_call_id, "INVALID_ARGS", "openSpace requires a non-empty space string."));
        }
        let panel = text(resolved_args.prop("panel")).map(js::trim).filter(|panel| !panel.is_empty()).map(str::to_owned);
        if let Some(confirm) = &handlers.confirm_side_effect {
            if !confirm(SideEffect { name: name.clone(), catalog_id: catalog_id.clone(), args: resolved_args.clone() }).await.map_err(A2uiError::new)? {
                return Ok(failure(&function_call_id, "USER_DECLINED", "User declined opening space."));
            }
        } else if !user_activated {
            return Ok(failure(&function_call_id, "USER_ACTIVATION_REQUIRED", "openSpace requires user activation."));
        }
        if let Some(open) = &handlers.open_space {
            let target = match &panel {
                Some(panel) => json!({ "space": space, "panel": panel }),
                None => json!({ "space": space }),
            };
            if let Err(message) = open(target).await {
                return Ok(failure(&function_call_id, "SPACE_ACCESS_DENIED", message));
            }
        }
        return Ok(success(&function_call_id, Some(&Value::Null)));
    }

    if name == "copyToClipboard" {
        let copy_text = text(resolved_args.prop("text")).unwrap_or("").to_owned();
        if let Some(confirm) = &handlers.confirm_side_effect {
            if !confirm(SideEffect { name: name.clone(), catalog_id: catalog_id.clone(), args: resolved_args.clone() }).await.map_err(A2uiError::new)? {
                return Ok(failure(&function_call_id, "USER_DECLINED", "User declined clipboard copy."));
            }
        } else if !user_activated {
            return Ok(failure(&function_call_id, "USER_ACTIVATION_REQUIRED", "copyToClipboard requires user activation."));
        }
        let copied = match &handlers.copy_to_clipboard {
            Some(copy) => copy(copy_text).await.map_err(A2uiError::new)?,
            None => false,
        };
        return Ok(success(&function_call_id, Some(&Value::Bool(copied))));
    }

    // Pure built-in Basic & Botkins renderer functions
    let mut call = Map::new();
    call.insert("@call".into(), Value::String(name.clone()));
    call.insert("args".into(), resolved_args.clone());
    if let Some(pure) = evaluate_function_call(&call, &data_model, &ctx, 0) {
        let check = validate_function_return_value(Some(&pure), Some(&found.def));
        if !check.valid {
            return Ok(failure(&function_call_id, "INVALID_RETURN", check.message.unwrap_or_default()));
        }
        return Ok(success(&function_call_id, Some(&pure)));
    }

    // Custom renderer handler provided by host/client for inline catalog functions
    if let Some(custom) = &handlers.custom {
        let result = custom(SideEffect { name: name.clone(), catalog_id: catalog_id.clone(), args: resolved_args }).await.map_err(A2uiError::new)?;
        let check = validate_function_return_value(result.as_ref(), Some(&found.def));
        if !check.valid {
            return Ok(failure(&function_call_id, "INVALID_RETURN", check.message.unwrap_or_default()));
        }
        return Ok(success(&function_call_id, result.as_ref()));
    }

    Ok(failure(&function_call_id, "NOT_IMPLEMENTED", format!("Renderer has no handler for \"{name}\".")))
}

/// The messages of the rules in a control's `@checks` that fail now.
pub fn evaluate_checks(component: &Value, data_model: &Value, ctx: &Ctx) -> Vec<String> {
    let Some(Value::Array(checks)) = component.prop("@checks") else { return Vec::new() };
    let mut errors = Vec::new();
    for rule in checks {
        let result = resolve_dynamic_value(rule.prop("condition"), data_model, ctx);
        if coerce_bool(result.as_ref()) {
            continue;
        }
        let own = result.as_ref().and_then(|result| result.prop("message")).and_then(Value::as_str).filter(|message| !message.is_empty());
        let message = match (own, rule.prop("message")) {
            (Some(own), _) => own.to_owned(),
            (None, Some(message)) if bk_base::json::truthy(message) => js::string(message),
            _ => "Invalid value".to_owned(),
        };
        errors.push(message);
    }
    errors
}

/// An action's event with its context read from the card's data now.
pub fn resolve_action_event(action: &Value, data_model: &Value, ctx: &Ctx) -> Option<Value> {
    let event = action.prop("event").filter(|event| bk_base::json::truthy(event))?;
    let mut context = Map::new();
    if let Some(Value::Object(fields)) = event.prop("context") {
        for (key, value) in entries(fields) {
            if let Some(found) = resolve_dynamic_value(Some(value), data_model, ctx) {
                context.insert(key.clone(), found);
            }
        }
    }
    let user_message = event.prop("userMessage").map(|message| resolve_dynamic_string(Some(message), data_model, ctx)).filter(|message| !message.is_empty());
    let mut out = Map::new();
    if let Some(name) = event.prop("name") {
        out.insert("name".into(), name.clone());
    }
    if let Some(message) = user_message {
        out.insert("userMessage".into(), Value::String(message));
    }
    out.insert("context".into(), Value::Object(context));
    Some(Value::Object(out))
}
