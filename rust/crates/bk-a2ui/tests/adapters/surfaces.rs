//! Components, messages, envelopes and surfaces.

use std::collections::{HashMap, HashSet};

use bk_a2ui::catalog::validate_catalog_definition;
use bk_a2ui::component::{ComponentOptions, validate_a2ui_component, validate_component_ids};
use bk_a2ui::decisions::pending_a2ui_decisions;
use bk_a2ui::envelope::{
    ActionEnvelope, build_call_agent_function_envelope, build_renderer_action_envelope, build_renderer_function_response_envelope,
    validate_a2ui_action_payload, validate_a2ui_function_rpc_payload, validate_a2ui_patch_data_payload, validate_renderer_to_agent_message,
};
use bk_a2ui::message::{MessageOptions, validate_a2ui_message, validate_a2ui_messages};
use bk_a2ui::summary::{has_unsupported_a2ui_component, summarize_a2ui_surface};
use bk_a2ui::surface::{ApplyMeta, ApplyOptions, ApplyResult, apply_a2ui_messages, validate_surface_tree};
use serde_json::{Value, json};

use super::{Args, Out, ok};

pub fn apply_value(result: ApplyResult) -> Value {
    json!({
        "surfaces": result.surfaces.iter().map(|(id, surface)| json!([id, surface])).collect::<Vec<_>>(),
        "createdIds": result.created_ids,
        "updatedIds": result.updated_ids,
        "deletedIds": result.deleted_ids,
        "touchedIds": result.touched_ids,
        "rendererFunctionCalls": result.renderer_function_calls,
        "agentFunctionResponses": result.agent_function_responses,
    })
}

fn list(value: &Value, key: &str) -> Vec<Value> {
    value.get(key).and_then(Value::as_array).cloned().unwrap_or_default()
}

fn legacy(value: &Value) -> Option<HashSet<String>> {
    value.get("legacyComponentIds").and_then(Value::as_array).map(|ids| ids.iter().filter_map(|id| id.as_str().map(str::to_owned)).collect())
}

/// Runs a check with the options an object carries (the JavaScript option names).
fn with_component_options<T>(options: &Value, work: impl FnOnce(&ComponentOptions<'_>) -> T) -> T {
    let (inline, extra, legacy) = (list(options, "inlineCatalogs"), list(options, "extraCatalogs"), legacy(options));
    let has = |key: &str| options.get(key).is_some_and(Value::is_array);
    work(&ComponentOptions {
        allow_unknown_components: options.get("allowUnknownComponents").and_then(Value::as_bool).unwrap_or(false),
        surface_catalog_id: options.get("surfaceCatalogId").and_then(Value::as_str),
        registry: None,
        inline_catalogs: has("inlineCatalogs").then_some(inline.as_slice()),
        extra_catalogs: has("extraCatalogs").then_some(extra.as_slice()),
        legacy_component_ids: legacy.as_ref(),
    })
}

/// The first surface a run of messages leaves.
fn first_surface(messages: &Value) -> Result<Value, bk_a2ui::A2uiError> {
    let result = apply_a2ui_messages(&[], messages, &ApplyMeta::default(), &ApplyOptions::default())?;
    Ok(result.surfaces.into_iter().next().map_or(Value::Null, |(_, surface)| surface))
}

pub fn dispatch(f: &str, args: &Args) -> Option<Out> {
    let out = match f {
        "validateMessages" => validate_a2ui_messages(args.val(0), &MessageOptions::default()).map(|messages| Some(Value::Array(messages))),
        "validateMessage" => validate_a2ui_message(args.val(0), &MessageOptions::default()).map(Some),
        "validateRendererMessage" => validate_renderer_to_agent_message(args.val(0)).map(Some),
        "validateCatalog" => validate_catalog_definition(args.val(0)).map(Some),
        "apply" | "applyOne" => apply_a2ui_messages(&[], args.val(0), &ApplyMeta::default(), &ApplyOptions::default()).map(|result| Some(apply_value(result))),
        "summarize" => first_surface(args.val(0)).map(|surface| Some(summarize_a2ui_surface(&surface, None).to_value())),
        "pending" => first_surface(args.val(0))
            .map(|surface| Some(Value::Array(pending_a2ui_decisions(&surface, None).iter().map(|decision| decision.to_value()).collect()))),
        "tree" => first_surface(args.val(0)).and_then(|surface| validate_surface_tree(&surface, None, None)).map(|check| Some(check.to_value())),
        "unsupported" => first_surface(args.val(0)).map(|surface| Some(Value::Bool(has_unsupported_a2ui_component(&surface)))),
        "validateComponent" | "validateComponentLegacy" => {
            let index = args.opt(2).and_then(Value::as_u64).unwrap_or(0) as usize;
            with_component_options(args.val(1), |options| validate_a2ui_component(args.val(0), index, options)).map(Some)
        }
        "componentIds" => {
            let index = args.val(1).as_u64().unwrap_or(0) as usize;
            with_component_options(args.val(2), |options| validate_component_ids(args.val(0), index, options)).map(|()| None)
        }
        _ => return dispatch_messages(f, args),
    };
    Some(out)
}

fn owned_strings(value: &Value) -> HashSet<String> {
    value.as_array().map(|items| items.iter().filter_map(|item| item.as_str().map(str::to_owned)).collect()).unwrap_or_default()
}

/// Runs a check with the options a message check takes (the JavaScript option names).
fn with_message_options<T>(options: &Value, work: impl FnOnce(&MessageOptions<'_>) -> T) -> T {
    let (inline, extra, legacy) = (list(options, "inlineCatalogs"), list(options, "extraCatalogs"), legacy(options));
    let by_id: Option<HashMap<String, String>> = options
        .get("surfaceCatalogById")
        .and_then(Value::as_object)
        .map(|map| map.iter().map(|(id, catalog)| (id.clone(), catalog.as_str().unwrap_or("").to_owned())).collect());
    let previous: Option<HashMap<String, HashSet<String>>> =
        options.get("previousComponentIds").and_then(Value::as_object).map(|map| map.iter().map(|(id, ids)| (id.clone(), owned_strings(ids))).collect());
    let has = |key: &str| options.get(key).is_some_and(Value::is_array);
    work(&MessageOptions {
        allow_unknown_components: options.get("allowUnknownComponents").and_then(Value::as_bool).unwrap_or(false),
        surface_catalog_id: options.get("surfaceCatalogId").and_then(Value::as_str),
        registry: None,
        inline_catalogs: has("inlineCatalogs").then_some(inline.as_slice()),
        extra_catalogs: has("extraCatalogs").then_some(extra.as_slice()),
        legacy_component_ids: legacy.as_ref(),
        surface_catalog_by_id: by_id.as_ref(),
        previous_component_ids: previous.as_ref(),
    })
}

fn truthy_clone(value: Option<&Value>) -> Option<Value> {
    value.filter(|value| bk_base::json::truthy(value)).cloned()
}

/// `applyA2uiMessages(existing, messages, meta, options)` with the JSON the generator wrote.
fn apply_full(args: &Args) -> Out {
    let existing: Vec<Value> = args.val(0).as_array().cloned().unwrap_or_default();
    let (meta, options) = (args.val(2), args.val(3));
    let meta = ApplyMeta {
        inline_catalogs: meta.get("inlineCatalogs").and_then(Value::as_array).cloned(),
        now: meta.get("now").and_then(Value::as_f64),
        bot_id: meta.get("botId").and_then(Value::as_str).map(str::to_owned),
        allow_members: meta.get("allowMembers").and_then(Value::as_bool).unwrap_or(false),
        workflow: truthy_clone(meta.get("workflow")),
        dispatch: truthy_clone(meta.get("dispatch")),
    };
    let options = ApplyOptions {
        allow_unknown_components: options.get("allowUnknownComponents").and_then(Value::as_bool).unwrap_or(false),
        surface_catalog_id: options.get("surfaceCatalogId").and_then(Value::as_str).map(str::to_owned),
        extra_catalogs: list(options, "extraCatalogs"),
        legacy_component_ids: legacy(options),
    };
    apply_a2ui_messages(&existing, args.val(1), &meta, &options).map(|result| Some(apply_value(result)))
}

pub fn dispatch_messages(f: &str, args: &Args) -> Option<Out> {
    let out = match f {
        "validateMessageOptions" => with_message_options(args.val(1), |options| validate_a2ui_message(args.val(0), options)).map(Some),
        "validateMessagesOptions" => {
            with_message_options(args.val(1), |options| validate_a2ui_messages(args.val(0), options)).map(|messages| Some(Value::Array(messages)))
        }
        "applyFull" => apply_full(args),
        "buildRendererActionEnvelope" => {
            let input = args.val(0);
            let field = |key: &str| input.get(key).cloned();
            ok(build_renderer_action_envelope(&ActionEnvelope {
                name: field("name"),
                surface_id: field("surfaceId"),
                source_component_id: field("sourceComponentId"),
                timestamp: field("timestamp"),
                context: field("context"),
                user_message: field("userMessage"),
                metadata: field("metadata"),
            }))
        }
        "buildCallAgentFunctionEnvelope" => {
            let input = args.val(0);
            ok(build_call_agent_function_envelope(input.get("surfaceId"), input.get("functionCallId"), input.get("callFunction")))
        }
        "buildRendererFunctionResponseEnvelope" => {
            let input = args.val(0);
            ok(build_renderer_function_response_envelope(input.get("functionCallId"), input.get("value"), input.get("error")))
        }
        "validateActionPayload" => validate_a2ui_action_payload(args.val(0)).map(Some),
        "validateFunctionPayload" => validate_a2ui_function_rpc_payload(args.val(0)).map(Some),
        "validatePatchPayload" => validate_a2ui_patch_data_payload(args.val(0)).map(Some),
        _ => return None,
    };
    Some(out)
}
