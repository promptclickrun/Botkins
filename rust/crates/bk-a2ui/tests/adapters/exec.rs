//! Function calls a card asks the renderer to run, and the link checks of one surface.

use std::sync::{Arc, Mutex};

use bk_a2ui::dynamic::Ctx;
use bk_a2ui::exec::{CallOptions, HandlerFuture, Handlers, SideEffect, execute_renderer_function_call};
use bk_a2ui::surface_urls::{SurfaceUrls, Warnings};
use bk_a2ui::url::{UrlIssue, UrlPolicy};
use serde_json::{Value, json};

use super::text::host_policy;
use super::{Args, Out, ok};

type Log = Arc<Mutex<Vec<Value>>>;

fn say(log: &Log, kind: &str, value: Value) {
    if let Ok(mut log) = log.lock() {
        log.push(json!([kind, value]));
    }
}

fn effect(item: &SideEffect) -> Value {
    json!({ "name": item.name, "catalogId": item.catalog_id, "args": item.args })
}

fn answer<T: Send + 'static>(value: Result<T, String>) -> HandlerFuture<T> {
    Box::pin(async move { value })
}

fn handlers(sc: &Value, log: &Log) -> Handlers {
    let mode = |key: &str| sc.get(key).and_then(Value::as_str).map(str::to_owned);
    let mut out = Handlers::default();
    if let Some(mode) = mode("confirm") {
        let log = log.clone();
        out.confirm_side_effect = Some(Box::new(move |item| {
            say(&log, "confirm", effect(&item));
            answer(if mode == "throw" { Err("boom".into()) } else { Ok(mode == "yes") })
        }));
    }
    if let Some(mode) = mode("openUrl") {
        let log = log.clone();
        out.open_url = Some(Box::new(move |url| {
            say(&log, "openUrl", Value::String(url));
            answer(if mode == "throw" { Err("boom".into()) } else { Ok(()) })
        }));
    }
    if let Some(mode) = mode("openSpace") {
        let log = log.clone();
        out.open_space = Some(Box::new(move |target| {
            say(&log, "openSpace", target);
            answer(if mode == "throw" { Err("denied".into()) } else { Ok(()) })
        }));
    }
    if let Some(mode) = mode("copy") {
        let log = log.clone();
        out.copy_to_clipboard = Some(Box::new(move |text| {
            say(&log, "copy", Value::String(text));
            answer(if mode == "throw" { Err("boom".into()) } else { Ok(mode == "true") })
        }));
    }
    if let Some(custom) = sc.get("custom") {
        let log = log.clone();
        let custom = custom.clone();
        out.custom = Some(Box::new(move |item| {
            say(&log, "custom", effect(&item));
            answer(match &custom {
                Value::String(mode) if mode == "throw" => Err("boom".into()),
                Value::String(_) => Ok(None),
                other => Ok(other.get("value").cloned()),
            })
        }));
    }
    out
}

fn runtime() -> Result<tokio::runtime::Runtime, bk_a2ui::A2uiError> {
    tokio::runtime::Builder::new_current_thread().build().map_err(|error| bk_a2ui::A2uiError::new(error.to_string()))
}

fn call(message: &Value, sc: &Value) -> Out {
    let log: Log = Arc::default();
    let policy = sc.get("policy").filter(|desc| !desc.is_null()).and_then(|desc| host_policy(desc).ok());
    let blocked = log.clone();
    let on_blocked = move |issue: &UrlIssue| say(&blocked, "blocked", issue.to_value());
    let defaults = CallOptions::default();
    let inline = sc.get("inlineCatalogs").and_then(Value::as_array).cloned().unwrap_or_else(|| vec![inline_catalog()]);
    let options = CallOptions {
        data_model: sc.get("dataModel").filter(|data| !data.is_null()).cloned().unwrap_or_else(model),
        surface_catalog_id: sc.get("surfaceCatalogId").and_then(Value::as_str).unwrap_or(defaults.surface_catalog_id),
        inline_catalogs: &inline,
        theme_mode: sc.get("themeMode").and_then(Value::as_str).unwrap_or(defaults.theme_mode),
        user_activated: sc.get("userActivated").and_then(Value::as_bool).unwrap_or(false),
        url_policy: policy.as_ref().map(|policy| policy as &dyn UrlPolicy),
        on_url_blocked: Some(&on_blocked),
        surface_id: sc.get("surfaceId").and_then(Value::as_str),
        handlers: handlers(sc, &log),
    };
    let response = runtime()?.block_on(execute_renderer_function_call(message, options))?;
    let log = log.lock().map(|log| log.clone()).unwrap_or_default();
    ok(json!({ "response": response, "log": log }))
}

fn model() -> Value {
    json!({ "name": "Ada", "n": 3, "link": "https://example.com/x", "space": " notes ", "panel": " files ", "txt": "copy me", "ok": true, "items": [{ "href": "https://example.com/a" }] })
}

fn fn_def(extra: Value) -> Value {
    let mut def = json!({ "type": "object", "properties": { "@call": { "const": "f" } }, "required": ["@call"], "returnType": "string" });
    if let (Some(def), Some(extra)) = (def.as_object_mut(), extra.as_object()) {
        def.extend(extra.clone());
    }
    def
}

fn inline_catalog() -> Value {
    json!({
        "catalogId": "https://x.example/c.json",
        "components": { "Link": { "properties": {
            "href": { "type": "string", "x-a2ui-url-context": "navigation" },
            "pic": { "type": "string", "x-a2ui-url-context": "media" },
            "label": { "type": "string" },
            "pics": { "type": "array", "items": { "type": "string", "x-a2ui-url-context": "media" } },
            "frame": { "type": "string", "x-a2ui-url-context": "embed" },
        } } },
        "functions": {
            "f": fn_def(json!({})),
            "g": fn_def(json!({ "returnType": "number", "allowedCallers": "agentOnly" })),
            "h": fn_def(json!({ "returnType": "void" })),
            "n": fn_def(json!({ "returnType": "number" })),
            "a": fn_def(json!({ "returnType": "array" })),
            "b": fn_def(json!({ "returnType": "boolean" })),
            "v": fn_def(json!({ "returnType": "validationResult" })),
            "any": fn_def(json!({ "returnType": "any" })),
        },
    })
}

fn issues(warnings: &Warnings) -> Value {
    Value::Array(warnings.iter().map(|(key, issue)| json!([key, issue.to_value()])).collect())
}

fn urls(ops: &Value, desc: &Value, surface_id: &str) -> Out {
    let log: Log = Arc::default();
    let policy: Option<Arc<dyn UrlPolicy>> =
        if desc.get("$none").is_some() { None } else { host_policy(desc).ok().map(|policy| Arc::new(policy) as Arc<dyn UrlPolicy>) };
    let blocked = log.clone();
    let mut surface = SurfaceUrls::new(
        surface_id,
        policy,
        Some(Arc::new(move |issue: &UrlIssue| {
            if let Ok(mut log) = blocked.lock() {
                log.push(issue.to_value());
            }
        })),
    );
    let mut out = Vec::new();
    let mut last: Option<Warnings> = None;
    for op in ops.as_array().into_iter().flatten() {
        let ctx = Ctx::from_value(op.get("ctx").unwrap_or(&Value::Null));
        let field = |key: &str| op.get(key).unwrap_or(&Value::Null);
        match field("op").as_str().unwrap_or("") {
            "media" => out.push(surface.media(field("comp"), field("field").as_str().unwrap_or(""), field("model"), &ctx).map_or(Value::Null, Value::String)),
            "properties" => out.push(surface.properties(field("comp"), field("catalog"), field("model"), &ctx)),
            "navigation" => out.push(match surface.navigation(field("raw"), field("deep").as_bool().unwrap_or(false)) {
                Ok(url) => json!({ "url": url }),
                Err(error) => json!({ "error": error.to_value() }),
            }),
            _ => {
                let previous = if field("previous").as_str() == Some("last") { last.take() } else { None };
                let warnings = surface.flush(previous.as_ref()).clone();
                out.push(issues(&warnings));
                last = Some(warnings);
            }
        }
    }
    let log = log.lock().map(|log| log.clone()).unwrap_or_default();
    ok(json!({ "out": out, "log": log }))
}

pub fn dispatch(f: &str, args: &Args) -> Option<Out> {
    match f {
        "call" => Some(call(args.val(0), args.val(1))),
        "urls" => Some(urls(args.val(0), args.val(1), args.text(2))),
        _ => None,
    }
}
