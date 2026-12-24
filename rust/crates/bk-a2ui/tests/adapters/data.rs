//! Data model, dynamic values, labels, tables, catalogs and the constants.

use bk_a2ui::catalog::{Builtin, LookupOptions, build_catalog_registry, lookup_catalog_function, validate_catalog_definition, validate_function_return_value};
use bk_a2ui::consts::*;
use bk_a2ui::data::{decode_pointer_token, get_data_at_pointer, sanitize_json_value, set_data_at_pointer, split_pointer};
use bk_a2ui::dynamic::{Ctx, resolve_dynamic_boolean, resolve_dynamic_number, resolve_dynamic_string, resolve_dynamic_string_list, resolve_dynamic_value};
use bk_a2ui::labels::{
    ActionInfo, interpolate_a2ui_template, is_destructive_a2ui_action, normalize_a2ui_table, resolve_action_confirm_config, resolve_nutrition_facts,
    stack_a2ui_table,
};
use bk_a2ui::tables::{component_fields_table, component_props};
use serde_json::{Value, json};

use super::{Args, Out, ok};

/// A context as the generator writes it: an object (anything else is the top of a card).
fn ctx(value: &Value) -> Ctx {
    Ctx::from_value(value)
}

fn strings(value: &Value) -> Vec<String> {
    value.as_array().map(|items| items.iter().map(|item| item.as_str().unwrap_or("").to_owned()).collect()).unwrap_or_default()
}

fn dynamic(value: Option<&Value>, model: &Value, context: &Ctx) -> Value {
    let number = resolve_dynamic_number(value, model, context);
    json!([
        resolve_dynamic_value(value, model, context).unwrap_or(Value::Null),
        resolve_dynamic_string(value, model, context),
        if number.is_nan() { json!("NaN") } else { bk_base::json::number(number) },
        resolve_dynamic_boolean(value, model, context),
        resolve_dynamic_string_list(value, model, context),
    ])
}

fn object_of<'a>(items: impl IntoIterator<Item = (&'a str, Value)>) -> Value {
    Value::Object(items.into_iter().map(|(key, value)| (key.to_owned(), value)).collect())
}

fn list(items: &[&str]) -> Value {
    json!(items)
}

fn constants() -> Value {
    let defs = |defs: &[FunctionDef]| object_of(defs.iter().map(|def| (def.name, def.to_value())));
    let fields = component_fields_table().into_iter().map(|(name, fields)| (name, json!(fields))).collect::<Vec<_>>();
    let props = component_fields_table().into_iter().filter_map(|(name, _)| component_props(name).map(|names| (name, json!(names)))).collect::<Vec<_>>();
    object_of([
        ("version", json!(A2UI_VERSION)),
        ("catalogVersion", json!(A2UI_BOTKINS_CATALOG_VERSION)),
        ("planBytes", json!(PLAN_DOCUMENT_BYTES)),
        ("basicId", json!(A2UI_BASIC_CATALOG_ID)),
        ("botkinsId", json!(A2UI_BOTKINS_CATALOG_ID)),
        ("limits", A2UI_LIMITS.to_value()),
        ("basic", list(A2UI_BASIC_COMPONENTS)),
        ("botkins", list(A2UI_BOTKINS_COMPONENTS)),
        ("textVariants", list(A2UI_TEXT_VARIANTS)),
        ("bannerTones", list(A2UI_BANNER_TONES)),
        ("segmentTones", list(A2UI_BANNER_SEGMENT_TONES)),
        ("collapsible", list(A2UI_COLLAPSIBLE_VARIANTS)),
        ("heroVariants", list(A2UI_HERO_VARIANTS)),
        ("heroTones", list(A2UI_HERO_TONES)),
        ("icons", list(A2UI_BASIC_ICONS)),
        ("basicDefs", defs(A2UI_BASIC_FUNCTION_DEFS)),
        ("botkinsDefs", defs(A2UI_BOTKINS_FUNCTION_DEFS)),
        ("basicFns", json!(basic_functions())),
        ("botkinsFns", json!(botkins_functions())),
        ("supported", list(A2UI_SUPPORTED_CATALOG_IDS)),
        ("fields", object_of(fields)),
        ("props", object_of(props)),
    ])
}

fn registry(extras: &Value) -> Out {
    let extras = extras.as_array().cloned().unwrap_or_default();
    let registry = build_catalog_registry(&extras)?;
    let rows = registry.iter().map(|catalog| {
        let (count, functions) = match catalog.builtin() {
            Some(Builtin::Basic) => (json!(A2UI_BASIC_COMPONENTS.len()), basic_functions().into_iter().map(String::from).collect::<Vec<_>>()),
            Some(Builtin::Botkins) => (json!(A2UI_BOTKINS_COMPONENTS.len()), botkins_functions().into_iter().map(String::from).collect()),
            None => {
                let keys =
                    |key: &str| catalog.definition().get(key).and_then(Value::as_object).map(|map| map.keys().cloned().collect::<Vec<_>>()).unwrap_or_default();
                (json!(keys("components")), keys("functions"))
            }
        };
        json!([
            catalog.catalog_id(),
            match catalog.builtin() {
                Some(Builtin::Basic) => "basic",
                Some(Builtin::Botkins) => "botkins",
                None => "",
            },
            count,
            functions
        ])
    });
    // A catalog the JavaScript doesn't mark as built in has no `builtin`: null.
    let rows = rows.map(|mut row| {
        if row[1] == "" {
            row[1] = Value::Null;
        }
        row
    });
    ok(Value::Array(rows.collect()))
}

pub fn dispatch(f: &str, args: &Args) -> Option<Out> {
    let out = match f {
        "sanitizeJsonValue" => sanitize_json_value(args.val(0)).map(Some),
        "splitPointer" => ok(split_pointer(args.text(0))),
        "decodePointerToken" => ok(decode_pointer_token(args.text(0))),
        "getDataAtPointer" => Ok(get_data_at_pointer(args.val(0), args.val(1), args.text(2)).cloned()),
        "setDataAtPointer" => set_data_at_pointer(args.val(0), args.text(1), args.val(2)).map(Some),
        "dyn" => ok(dynamic(args.opt(0), args.val(1), &ctx(args.val(2)))),
        "interpolateA2uiTemplate" => ok(interpolate_a2ui_template(args.opt(0), args.val(1), &ctx(args.val(2)))),
        "resolveNutritionFacts" => ok(resolve_nutrition_facts(args.val(0), args.val(1), &ctx(args.val(2))).to_value()),
        "isDestructiveA2uiAction" => ok(is_destructive_a2ui_action(&ActionInfo::of(args.val(0)))),
        "resolveActionConfirmConfig" => {
            ok(resolve_action_confirm_config(&ActionInfo::of(args.val(0)), args.val(1), &ctx(args.val(2))).map_or(Value::Null, |config| config.to_value()))
        }
        "normalizeA2uiTable" => ok(normalize_a2ui_table(args.val(0), args.val(1)).to_value()),
        "stackA2uiTable" => stack(args.val(0), args.val(1)),
        "tableThenStack" => {
            let table = normalize_a2ui_table(args.val(0), args.val(1));
            let rows: Vec<Vec<String>> = table.rows.clone();
            let stacked =
                stack_a2ui_table(&table.columns, &rows).map_or(Value::Null, |groups| Value::Array(groups.iter().map(|group| group.to_value()).collect()));
            ok(json!([table.to_value(), stacked]))
        }
        "isCardDeckStepResolved" => ok(is_card_deck_step_resolved(args.val(0))),
        "findNextPendingCardDeckIndex" => {
            let statuses = args.val(0).as_array().cloned().unwrap_or_default();
            ok(find_next_pending_card_deck_index(&statuses, js_number(args.opt(1))))
        }
        "constants" => ok(constants()),
        "getA2uiRendererCapabilities" => {
            ok(renderer_capabilities(args.val(0).as_array().map_or(&[][..], Vec::as_slice), args.val(1).as_array().map_or(&[][..], Vec::as_slice)))
        }
        "validateCatalogDefinition" => validate_catalog_definition(args.val(0)).map(Some),
        "buildCatalogRegistry" => registry(args.val(0)),
        "lookupCatalogFunction" => {
            let options = args.val(2);
            let inline = options.get("inlineCatalogs").and_then(Value::as_array).cloned().unwrap_or_default();
            let extra = options.get("extraCatalogs").and_then(Value::as_array).cloned().unwrap_or_default();
            let surface = options.get("surfaceCatalogId").and_then(Value::as_str);
            let id = args.val(1).as_str();
            lookup_catalog_function(args.text(0), id, LookupOptions { surface_catalog_id: surface, inline_catalogs: &inline, extra_catalogs: &extra })
                .map(|found| Some(found.map_or(Value::Null, |found| found.to_value())))
        }
        "validateFunctionReturnValue" => ok(validate_function_return_value(args.opt(0), args.opt(1)).to_value()),
        _ => return None,
    };
    Some(out)
}

/// `Number(x)` for the few shapes the generator passes.
fn js_number(value: Option<&Value>) -> f64 {
    match value {
        Some(Value::Number(number)) => number.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(text)) => bk_base::js::parse_number(text),
        Some(Value::Bool(flag)) => f64::from(u8::from(*flag)),
        Some(Value::Null) => 0.0,
        None => 0.0,
        _ => f64::NAN,
    }
}

fn stack(columns: &Value, rows: &Value) -> Out {
    let (Some(columns_list), Some(rows_list)) = (columns.as_array(), rows.as_array()) else { return ok(Value::Null) };
    let columns = strings(&Value::Array(columns_list.clone()));
    let rows: Vec<Vec<String>> = rows_list.iter().map(strings).collect();
    ok(stack_a2ui_table(&columns, &rows).map_or(Value::Null, |groups| Value::Array(groups.iter().map(|group| group.to_value()).collect())))
}
