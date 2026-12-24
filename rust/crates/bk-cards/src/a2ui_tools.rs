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

impl A2ui {
    /// `render_ui` and `a2ui_respond`. A panel's refresh turn has none.
    pub fn tools(self: &Arc<Self>, turn_has_panel: bool) -> Vec<Tool> {
        if turn_has_panel {
            return Vec::new();
        }
        let render = self.clone();
        let respond = self.clone();
        vec![
            make("render_ui", move |used: Use| {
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
