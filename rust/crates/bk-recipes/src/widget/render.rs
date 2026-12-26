//! The `render_widget` tool: a bot designs a private Home Screen widget, inspects the pictures of it,
//! shows it in the chat, and, in a refresh turn, publishes the new readings of a saved widget. Also the
//! tools a refresh turn is given. This is `HomeWidgets.tool` and `refreshTools` of `home-widgets.mjs`.

use std::sync::{Arc, LazyLock};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, refuse, uuid};
use bk_cards::apps::turn_live;
use bk_core::{Answer, BoxFuture, OWNER, Tool, Turn, Use, Workspace, people::is_routine_chat};
use parking_lot::Mutex;
use regex::Regex;
use serde_json::json;

use crate::{
    util::js_regex,
    widget::{
        art::{fallback_style, normalize_art},
        given,
        home::{HomeWidgets, Target, private, spread, update_card},
        icons::apply_widget_icon,
        proof::WidgetProof,
        refresh::{is_usable, read_data, routed_read},
        review::{Refused, Reviewed, review_widget},
        rows::{KINDS, measures, rows, store_preview_size, text, widget_icon, widget_options},
    },
};

static TEXTS: LazyLock<Value> = LazyLock::new(|| serde_json::from_str(include_str!("../../data/widget-tools.json")).unwrap_or_default());
static TOOL_NAME: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^[a-zA-Z0-9_.:-]+$", false));

/// The design a bot has had checked in this turn, kept until it is shown or replaced.
struct Review {
    id: String,
    card: Option<Value>,
}

/// What a turn keeps of its design: never in the state, since it holds pictures of what is private.
#[derive(Default)]
struct Reviews(Mutex<Option<Review>>);

/// What a turn may do with widgets, for the tools it has.
pub(super) enum Mode {
    Design,
    Refresh { custom: bool },
}

fn parameters(key: &str) -> (String, Value) {
    let spec = TEXTS.at(key);
    let schema = json!({ "type": "object", "properties": spec.at("parameters"), "required": spec.at("required"), "additionalProperties": false });
    (spec.text("description").unwrap_or_default().to_owned(), schema)
}

impl HomeWidgets {
    /// What this turn may do with widgets; nothing where a turn may not touch them at all.
    pub(super) fn mode(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Option<Mode> {
        let state = ws.read();
        let people = ws.people(&state);
        let (private_chat, others, routine) = turn
            .see(&state, |chat| (private(&people, chat), people.turn(chat, &turn.sender).people.iter().any(|person| person != OWNER), is_routine_chat(chat)));
        let filled = |value: &Option<String>| value.as_deref().is_some_and(|text| !text.is_empty());
        let (busy, widget, scheduled) = turn.run(&state, |run| {
            let busy =
                filled(&run.panel_id) || filled(&run.task_id) || filled(&run.workflow_run_id) || run.extra.truthy("reaction") || run.extra.truthy("proactive");
            (busy, run.extra.text("widgetId").filter(|id| !id.is_empty()).map(str::to_owned), !run.extra.at("scheduleId").is_null())
        })?;
        if !private_chat || others || turn.child_id.is_some() || busy {
            return None;
        }
        match widget {
            Some(id) => Some(Mode::Refresh { custom: self.widget(&state, &id).is_some_and(|widget| widget.truthy("layout")) }),
            None if scheduled || routine => None,
            None => Some(Mode::Design),
        }
    }

    /// The tools a bot draws and manages widgets with, or the one a refresh turn publishes with; none where
    /// a turn may not touch widgets at all.
    pub(super) fn render_tools(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Vec<Tool> {
        let Some(this) = self.me.upgrade() else { return Vec::new() };
        let Some(mode) = self.mode(ws, turn) else { return Vec::new() };
        match mode {
            Mode::Design => {
                let (description, schema) = parameters("design");
                let manage = this.clone().manage_tool();
                vec![
                    Tool::new("render_widget", description, schema, move |used| {
                        let this = this.clone();
                        async move { this.design(used).await }
                    })
                    .family("panels"),
                    manage,
                ]
            }
            Mode::Refresh { custom } => {
                let (description, schema) = parameters(if custom { "data" } else { "items" });
                vec![
                    Tool::new("render_widget", description, schema, move |used| {
                        let this = this.clone();
                        async move { this.publish(used, custom).await }
                    })
                    .family("panels"),
                ]
            }
        }
    }

    /// Refuses a call of a turn that is over, as every panel tool does.
    pub(super) fn require_active(ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Result<()> {
        if !turn_live(ws, turn) || turn.run(&ws.read(), |_| ()).is_none() {
            refuse!("This turn is no longer active");
        }
        Ok(())
    }

    /// The widget this turn may publish to, when it has read its source and not yet published.
    fn live(&self, ws: &Arc<Workspace>, state: &bk_state::State, turn: &Arc<Turn>) -> Result<Value> {
        let read = turn.state().more.yes("widgetRead");
        let updated = turn.run(state, |run| run.extra.truthy("widgetUpdated")).unwrap_or(true);
        if ws.is_closing() || !turn_live(ws, turn) || !read || updated {
            refuse!("Read the source first and publish once per active refresh.");
        }
        let (people, target) = (ws.people(state), turn.run(state, Target::of).unwrap_or_default());
        turn.see(state, |chat| self.binding(&people, state, chat, &target))
    }

    /// `render_widget` in a refresh turn: the new rows, or the new data of a drawing.
    async fn publish(self: &Arc<Self>, used: Use, custom: bool) -> Result<Answer> {
        let (ws, turn, args) = (&used.ws, &used.turn, &used.args);
        Self::require_active(ws, turn)?;
        let key = if custom { "data" } else { "items" };
        let widget = self.live(ws, &ws.read(), turn)?;
        if args.as_object().is_none_or(|map| map.len() != 1 || !map.contains_key(key)) {
            refuse!("Pass only {key} for this widget.");
        }
        let scrub = |text: &str| ws.scrub(text);
        let fields: Vec<(String, Value)> = if custom {
            let checked = review_widget(&scrub, widget.at("layout"), args.at("data"), false).await.map_err(|refused| Error::new(refused.message()))?;
            vec![("data".into(), checked.data), ("drawing".into(), checked.drawing), ("items".into(), Value::Array(checked.items))]
        } else {
            vec![("items".into(), Value::Array(rows(&scrub, widget.text("kind").unwrap_or_default(), args.get("items"))?))]
        };
        // An edit, removal or competing publish may have happened during the checks.
        let mut state = ws.write();
        let widget = self.live(ws, &state, turn)?;
        let mut over = fields;
        over.push(("updatedAt".into(), json!((self.now)())));
        over.push(("stale".into(), Value::Bool(false)));
        let updated = Value::Object(spread(&widget, over));
        if let Some(card) = self.card_mut(&mut state, widget.text("id").unwrap_or_default()) {
            update_card(card, updated, self.zone.as_deref());
        }
        turn.change_run(&mut state, |run| run.extra.insert("widgetUpdated".into(), Value::Bool(true)));
        Ok(Answer::Text(js::stringify(&json!({ "updated": true }))))
    }

    /// Shows a card in this turn's reply.
    fn display(ws: &Arc<Workspace>, turn: &Arc<Turn>, card: Value) -> Answer {
        let result = json!({
            "displayed": card.at("title"), "id": card.at("id"), "saved": false,
            "next": "When the person asks, save it or turn on its updates with manage_widget. Never on your own.",
        });
        turn.change_run(&mut ws.write(), |run| run.extra.list_mut("cards").push(card));
        Answer::Text(js::stringify(&result))
    }

    /// `render_widget` in a chat: designs a widget, or shows the design that was just checked.
    async fn design(self: &Arc<Self>, used: Use) -> Result<Answer> {
        let (ws, turn, args) = (&used.ws, &used.turn, &used.args);
        Self::require_active(ws, turn)?;
        let chat_id = turn.chat_id.clone();
        let (is_private, shown) = {
            let state = ws.read();
            (turn.see(&state, |chat| private(&ws.people(&state), chat)), turn.run(&state, |run| run.extra.list("cards").len()).unwrap_or_default())
        };
        if !is_private {
            refuse!("Choose a supported widget in a private chat.");
        }
        if shown >= 8 {
            refuse!("Maximum eight cards per turn");
        }
        let reviews = turn.parts.get_or_put(Reviews::default);
        let keys: Vec<&String> = args.as_object().map(|map| map.keys().collect()).unwrap_or_default();
        if keys.iter().any(|key| *key == "reviewId") {
            let card = {
                let mut held = reviews.0.lock();
                let card = held
                    .as_ref()
                    .filter(|review| keys.len() == 1 && args.text("reviewId") == Some(review.id.as_str()))
                    .and_then(|review| review.card.clone())
                    .filter(|card| card.at("widget").text("chatId") == Some(chat_id.as_str()));
                if card.is_some() {
                    *held = None;
                }
                card
            };
            let Some(card) = card else { refuse!("Use only the latest reviewId from this turn, or review the design again.") };
            return Ok(Self::display(ws, turn, card));
        }
        *reviews.0.lock() = None;
        let scrub = |text: &str| ws.scrub(text);
        let tree = keys.iter().any(|key| *key == "layout");
        if tree {
            if let Some(extra) = keys.iter().find(|key| !["title", "layout", "data", "source", "readTool", "refresh", "size"].contains(&key.as_str())) {
                refuse!("Remove {extra} from the custom layout request.");
            }
        } else if !args.text("kind").is_some_and(|kind| KINDS.contains(&kind)) || args.has("data") {
            refuse!("Give a layout and data, or a supported shortcut kind and items.");
        }
        let kind = if tree { "list" } else { args.text("kind").unwrap_or_default() };
        let items = if tree { Vec::new() } else { rows(&scrub, kind, args.get("items"))? };
        let custom = normalize_art(args.get("art").filter(|art| !art.is_null()), kind)?;
        let map = args.as_object().cloned().unwrap_or_default();
        let size = given(&map, "size").cloned().unwrap_or_else(|| json!(if matches!(kind, "score" | "metric") { "small" } else { "medium" }));
        let style = given(&map, "style").cloned().unwrap_or_else(|| json!(custom.as_ref().map_or("ink", fallback_style)));
        let options = widget_options(&json!({
            "title": text(&scrub, args.get("title"), 60, "title")?, "size": size,
            // With art, style is only what an app without art support draws instead.
            "style": style,
            "showNotes": true, "showJoin": kind == "agenda" && items.iter().any(|row| row.truthy("url")), "everyMinutes": 0, "revision": 0,
        }))?;
        let id = uuid();
        let mut card = json!({ "id": id, "replies": [] });
        let mut widget = Map::new();
        widget.insert("id".into(), json!(id));
        widget.insert("chatId".into(), json!(chat_id));
        widget.extend(options.as_object().cloned().unwrap_or_default());
        widget.insert("kind".into(), json!(kind));
        widget.insert("items".into(), Value::Array(items));
        widget.extend(measures(&scrub, args)?);
        widget.insert("updatedAt".into(), json!((self.now)()));
        if !args.truthy("style") && custom.is_none() {
            widget.insert("adaptive".into(), Value::Bool(true));
        }
        if let Some(art) = custom {
            widget.insert("art".into(), art);
        }
        store_preview_size(&mut widget);
        if let Some(icon) = args.get("icon") {
            apply_widget_icon(&mut widget, &widget_icon(icon)?)?;
        }
        if let Some(source) = given(&map, "source") {
            widget.insert("source".into(), json!(text(&scrub, Some(source), 80, "source")?));
        }
        if given(&map, "refresh").is_some() || given(&map, "readTool").is_some() {
            if !widget.truthy("source") || kind == "score" {
                refuse!("A connected widget needs a source. Scores are local to the phone.");
            }
            let named = text(&scrub, args.get("readTool"), 180, "read tool")?;
            let name = named.strip_prefix("mcp__botkins__").or_else(|| named.strip_prefix("botkins_")).unwrap_or(&named);
            if !TOOL_NAME.is_match(name) {
                refuse!("Give the read tool's exact name.");
            }
            let routed = routed_read(name);
            if routed.starts_with("phone_") && !routed.contains("__") {
                refuse!("Phone tools cannot run on a schedule. Use a connected background source or omit readTool and refresh to preview a snapshot.");
            }
            widget.insert("readTool".into(), json!(routed));
            widget.insert("refresh".into(), json!(text(&scrub, args.get("refresh"), 800, "refresh instructions")?));
        }
        if !tree {
            update_card(&mut card, Value::Object(widget), self.zone.as_deref());
            return Ok(Self::display(ws, turn, card));
        }
        let review_id = uuid();
        *reviews.0.lock() = Some(Review { id: review_id.clone(), card: None });
        let current = || -> Result<()> {
            let same = reviews.0.lock().as_ref().is_some_and(|review| review.id == review_id);
            let state = ws.read();
            if same && turn_live(ws, turn) && turn.see(&state, |chat| private(&ws.people(&state), chat)) {
                Ok(())
            } else {
                Err(Error::new("This review is no longer current."))
            }
        };
        let data = args.get("data").cloned().unwrap_or_else(|| json!({}));
        let checked = review_widget(&scrub, args.at("layout"), &data, true).await;
        // Even a rejected draft can carry private images. Never deliver them after this turn or after a
        // newer review has replaced it.
        current()?;
        match checked {
            Err(Refused::Plain(error)) => {
                *reviews.0.lock() = None;
                Err(error)
            }
            Err(Refused::Proof(proof)) => {
                *reviews.0.lock() = None;
                Ok(proof.into_answer())
            }
            Ok(Reviewed { drawing, items, images, layout, data }) => {
                let families: Vec<Value> = drawing.at("faces").as_object().map(|faces| faces.keys().map(|key| json!(key)).collect()).unwrap_or_default();
                let widget = spread(
                    &Value::Object(widget),
                    [("drawing".to_owned(), drawing), ("items".to_owned(), Value::Array(items)), ("layout".to_owned(), layout), ("data".to_owned(), data)],
                );
                update_card(&mut card, Value::Object(widget), self.zone.as_deref());
                if let Some(review) = reviews.0.lock().as_mut() {
                    review.card = Some(card);
                }
                let result = json!({
                    "reviewId": review_id, "appearances": ["light", "dark", "tinted"], "families": families,
                    "next": "Inspect each image. Correct and resubmit any problems. To show this draft, pass only reviewId.",
                });
                Ok(WidgetProof::new(js::stringify(&result), images).into_answer())
            }
        }
    }

    /// The tools a widget's refresh turn has out of the tools of the turn: the one approved read, run
    /// only while the widget still wants its refresh and only counted when it returned data, and the tool
    /// that publishes. Discovery alone, a failed read and a previous turn are not evidence of freshness.
    ///
    /// The engine calls this for a run that has a `widgetId` (`refreshTools` of `workspace.mjs`).
    pub fn refresh_tools(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>, tools: &[Tool]) -> Result<Vec<Tool>> {
        let widget = self.active(ws, turn)?;
        let name = routed_read(widget.text("readTool").unwrap_or_default());
        let read = tools.iter().find(|tool| tool.name == name && self.support.is_verified_read_only(tool));
        let publish = tools.iter().find(|tool| tool.name == "render_widget");
        let (Some(read), Some(publish)) = (read, publish) else { refuse!("This widget needs a connected read-only tool with Background Sync enabled.") };
        let this = self.clone();
        let wrapped = read.clone().wrap(move |used: Use, inner| -> BoxFuture<Result<Answer>> {
            let this = this.clone();
            Box::pin(async move {
                this.active(&used.ws, &used.turn)?;
                used.turn.state().more.insert("widgetRead".into(), Value::Bool(false));
                let answer = inner(used.clone()).await?;
                this.active(&used.ws, &used.turn)?;
                if !read_data(&answer).is_some_and(|data| is_usable(&data)) {
                    refuse!("The widget source did not return data.");
                }
                used.turn.state().more.insert("widgetRead".into(), Value::Bool(true));
                Ok(answer)
            })
        });
        Ok(vec![wrapped, publish.clone()])
    }
}
