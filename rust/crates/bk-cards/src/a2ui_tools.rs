//! The tools of the A2UI host, `render_ui` and `a2ui_respond` (`a2uiTools` of `a2ui-host.mjs`; `recipe_library`
//! belongs to the recipes). What a model reads of them, the descriptions, the parameters and the examples, is
//! kept as the JavaScript builds it in `data/a2ui-tools.json`.

use std::sync::{Arc, LazyLock};

use bk_base::{Json, Result, Value, js, refuse};
use bk_core::{Answer, Tool, Use};

use crate::a2ui_host::{A2ui, ApplyExtra, who_of};
use crate::apps::turn_live;

static TEXTS: LazyLock<Value> = LazyLock::new(|| serde_json::from_str(include_str!("../data/a2ui-tools.json")).unwrap_or_default());

/// What a tool says of itself, as a model reads it.
fn spec(name: &str) -> &'static Value {
    TEXTS.at(name)
}

fn live(used: &Use) -> Result<()> {
    if !turn_live(&used.ws, &used.turn) || used.turn.run(&used.ws.read(), |_| ()).is_none() {
        refuse!("This turn is no longer active");
    }
    Ok(())
}

/// A tool that says of itself what the JavaScript's does.
fn make<F: std::future::Future<Output = Result<Answer>> + Send + 'static>(name: &str, handler: impl Fn(Use) -> F + Send + Sync + 'static) -> Tool {
    let spec = spec(name);
    let mut tool = Tool::new(name, spec.text("description").unwrap_or_default(), spec.at("parameters").clone(), handler);
    for key in ["shortDescription", "fullDescription", "fullParameters", "inputExamples"] {
        if let Some(value) = spec.get(key) {
            tool = tool.about(key, value.clone());
        }
    }
    tool.family("a2ui")
}

/// A purely local card sometimes arrives with all its data and layout but
/// no built-in catalog name. Supply that one default before validation, never
/// by replaying a failed render. Leave decisions, links, data bindings,
/// explicit catalogs, updates and custom components to their normal rules.
fn local_catalog(args: &mut Value) {
    use bk_a2ui::consts::{A2UI_BOTKINS_CATALOG_ID, A2UI_LIMITS};
    if args.get("inlineCatalogs").is_some() || args.truthy("allowMembers") {
        return;
    }
    let Some([message]) = args.get_mut("messages").and_then(Value::as_array_mut).map(Vec::as_mut_slice) else { return };
    if message["version"] != "1.0" {
        return;
    }
    let Some(surface) = message.get_mut("createSurface") else { return };
    if surface.get("catalogId").is_some() || surface.truthy("sendDataModel") {
        return;
    }
    let components = surface.list("components");
    if components.len() > A2UI_LIMITS.max_components {
        return;
    }
    let mut needed = false;
    for component in components {
        match component.text("component") {
            Some("Card" | "Column" | "Row" | "Text" | "Divider" | "Icon") => {}
            Some("Collapsible" | "Metric" | "Badge" | "StatusBadge" | "Progress") => needed = true,
            _ => return,
        }
        if component.get("@catalogId").is_some() || component.get("openPath").is_some() {
            return;
        }
        let Some(fields) = component.as_object() else { return };
        if fields.values().any(|v| v.is_object() || v.as_array().is_some_and(|a| !a.iter().all(Value::is_string))) {
            return;
        }
    }
    if needed {
        surface["catalogId"] = A2UI_BOTKINS_CATALOG_ID.into();
    }
}

impl A2ui {
    /// `render_ui` and `a2ui_respond`. A panel's refresh turn has none.
    pub fn tools(self: &Arc<Self>, turn_has_panel: bool) -> Vec<Tool> {
        if turn_has_panel {
            return Vec::new();
        }
        let render = self.clone();
        let respond = self.clone();
        vec![
            make("render_ui", move |mut used: Use| {
                let render = render.clone();
                async move {
                    live(&used)?;
                    let (messages, recipe) = (used.args.get("messages").is_some(), used.args.get("recipe").is_some());
                    if messages && recipe {
                        refuse!("render_ui accepts either \"messages\" or \"recipe\" (never both).");
                    }
                    if !messages && !recipe {
                        refuse!("render_ui requires either \"messages\" or \"recipe\" + \"dataModel\".");
                    }
                    if recipe {
                        let recipes = render.seams.recipes();
                        if !recipes.can_use(&used.ws, &used.turn) {
                            refuse!("Recipe Library is unavailable in this turn.");
                        }
                        return Ok(Answer::Text(js::stringify(&recipes.render(&used.ws, &used.turn, &used.args)?)));
                    }
                    if bk_base::experiments::enabled("card-catalog") {
                        local_catalog(&mut used.args);
                    }
                    let extra = ApplyExtra {
                        allow_members: used.args.at("allowMembers") == &Value::Bool(true),
                        inline_catalogs: used.args.get("inlineCatalogs").and_then(Value::as_array).cloned(),
                        ..ApplyExtra::default()
                    };
                    let done = render.apply_messages(&used.ws, &who_of(&used.turn), used.args.at("messages"), &extra)?;
                    Ok(Answer::Text(js::stringify(&done)))
                }
            }),
            make("a2ui_respond", move |used: Use| {
                let respond = respond.clone();
                async move {
                    live(&used)?;
                    let settled = respond.settle_agent_function_response(&used.ws, &used.turn.chat_id, &used.args)?;
                    Ok(Answer::Text(js::stringify(&settled)))
                }
            }),
        ]
    }
}
