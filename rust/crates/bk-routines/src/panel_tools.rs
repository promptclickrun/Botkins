//! The tools of the "panels" family: what a bot does with spaces, panels and inline cards (`tools` of desktop/desktop/panels.mjs).
//!
//! `today_list`, `space_list`, `today_publish`, `today_db_query`, `today_db_exec`, `render_card`, `today_routine` and
//! `today_remove`, and the widget tools of the part that keeps widgets. A panel's own refresh gets neither `render_card`, nor
//! `today_routine`, nor `today_remove`, and sees only its own panel.

use std::sync::Arc;

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms, refuse};
use bk_core::{Answer, Tool, ToolSource, Turn, Use, Workspace, people::TurnPeople, rules};
use bk_state::{Bot, Docs, Run, State};

use crate::{
    blocks::{Stored, block_schema, object, rich_blocks, store_frames},
    cadence::text_field,
    outside::Outside,
    panels::{Panels, RunInfo},
};

const TODAY_PUBLISH_SHORT_DESC: &str = "Create or update a persistent panel on a space (this chat's space or the person's Today, not an inline chat card, launched app, or side pane tab). Reuse a stable key; omit revision to create, pass current revision to update.";
const TODAY_PUBLISH_FULL_DESC: &str = "Create or update a persistent panel on a space (this chat's space or the person's Today, not an inline chat card, launched app, or side pane tab). Reuse a stable key; omit revision to create, pass current revision to update, and pass space (see space_list) for another space. For a custom view (a chart, a dashboard, a timeline, anything interactive) use an html block: one self-contained HTML page or fragment with inline CSS and JavaScript. It has no network, so use inline SVG or data: URLs. It is drawn inside the panel and should use the app's colors through the CSS variables --ink, --muted, --line, --paper and --accent, which follow light and dark. Put changing values in the block's `data` and read them with `await botkins.getData()`; on a later update send the html block with only `data` to keep the page. `botkins.sendAnswer(text)` puts text in the person's message box and `botkins.openLink(url)` asks to open a web page. A page people use together (a checklist, a tracker, a vote) keeps what they change with `botkins.state`: `await botkins.state.get()` answers the saved object, `botkins.state.set({ key: value }, \"Ticked Press kit\")` merges top-level keys for everyone (null removes one; the second argument is a few words that say what the person did), and `botkins.state.onChange(fn)` hears what someone else changed. For richer local structured data, pass `sqlite: true` on the html block or top-level call to opt into a host-local per-panel SQLite database (16 MiB cap); the page uses `await botkins.db.query(sql, params?)` (read-only SELECT/WITH) and `await botkins.db.exec(sql, params?)` (allowlisted table DML/DDL on user action), and you can query or migrate schemas with `today_db_query` and `today_db_exec`. Every update of a panel's html block is saved as a version (v1, v2, ...) with a pre-update DB snapshot so the person can roll back. Updating the panel keeps JSON state unless you pass `state`. `asks` is an optional list of up to three short things (60 characters at most, plain words) that a person may want to ask you next about this panel; the app shows them under the panel. Leave `asks` out to keep the ones the panel has, or send an empty list to clear them. A key is yours within one space.";
const RENDER_CARD_SHORT_DESC: &str = "Display a non-persistent inline card inside this chat message (not a persistent Today panel, side pane tab, or launched app window) with metrics, tables, bars, lists, Markdown or html blocks, plus optional reply buttons.";
const RENDER_CARD_FULL_DESC: &str = "Display a non-persistent inline card inside this chat message (not a persistent Today panel, side pane tab, or launched app window) with metrics, tables, bars, lists, Markdown, progress, badges, line charts, or an html block (a self-contained page with inline CSS/JS and no network, as in today_publish). Optional reply buttons (up to 6) place a suggested reply in the composer.";

fn string() -> Value {
    json!({"type": "string"})
}

fn strings() -> Value {
    json!({"type": "array", "items": string()})
}

fn today_publish_examples() -> Value {
    json!([{
        "key": "sprint-status",
        "title": "Sprint Status",
        "blocks": [
            {"type": "metric", "label": "Completed", "value": "14 / 18", "note": "2 days left"},
            {"type": "progress", "label": "Release readiness", "value": 78, "max": 100},
            {"type": "list", "items": ["API tests passing", "Docs pending"]},
        ],
        "asks": ["What is still blocking release?"],
    }])
}

fn render_card_examples() -> Value {
    json!([{
        "title": "Deploy Check",
        "blocks": [
            {"type": "badges", "items": [{"label": "CI Green", "tone": "positive"}, {"label": "Staging", "tone": "accent"}]},
            {"type": "table", "columns": ["Service", "Version"], "rows": [["api", "2.4.1"], ["web", "2.4.1"]]},
        ],
        "replies": ["Ship to production", "Hold for review"],
    }])
}

/// What a call knows of the turn it is made in.
struct Scene {
    bot: Bot,
    chat: String,
    run: RunInfo,
    cards: usize,
}

impl Scene {
    /// Checks that the call may be made now and reads the turn.
    fn open(ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Result<Self> {
        let state = ws.read();
        let run = turn.run(&state, Run::clone);
        let Some(run) = run else { return Err(Error::new("This turn is no longer active")) };
        if turn.state().stopped || ws.is_closing() || state.chat(&turn.chat_id).is_none() || !crate::tools::turn_live(ws, turn) {
            return Err(Error::new("This turn is no longer active"));
        }
        let bot = rules::bot(&state, &turn.speaking())?.clone();
        Ok(Self {
            bot,
            chat: turn.chat_id.clone(),
            cards: run.extra.list("cards").len(),
            run: RunInfo { id: Some(run.id.clone()), panel_id: run.panel_id.clone() },
        })
    }
}

/// One call of a tool: the host, the turn and what is known of it.
struct Call {
    panels: Arc<Panels>,
    ws: Arc<Workspace>,
    turn: Arc<Turn>,
    scene: Scene,
}

type Runner = fn(Call, Value) -> bk_core::BoxFuture<Result<Value>>;

impl Call {
    fn people(&self, state: &State) -> Result<TurnPeople> {
        let chat = rules::chat(state, &self.scene.chat)?;
        Ok(self.ws.people(state).turn(chat, &self.turn.sender))
    }

    /// This bot's panels in the spaces the people of the turn can open (a refresh sees only its own).
    fn mine(&self, state: &State, people: &TurnPeople) -> Vec<Value> {
        let spaces = self.panels.outside.spaces();
        let open: Vec<String> = if people.sees() {
            spaces.open(state, &people.people).iter().filter_map(|space| space.text("id").map(str::to_owned)).collect()
        } else {
            Vec::new()
        };
        state
            .docs(Docs::Panels)
            .iter()
            .filter(|p| {
                p.text("botId") == Some(self.scene.bot.id.as_str())
                    && p.text("spaceId").is_some_and(|space| open.iter().any(|id| id == space))
                    && self.scene.run.panel_id.as_deref().is_none_or(|own| p.text("id") == Some(own))
            })
            .cloned()
            .collect()
    }

    fn space_for(&self, state: &mut State, people: &TurnPeople, named: &Value) -> Result<Value> {
        self.panels.space_for(state, &self.scene.chat, &self.scene.run, people, named)
    }

    /// This bot's panel by its key: in the space named, else in the space this chat is about, else the only one with that key the people can open.
    fn owned(&self, state: &mut State, people: &TurnPeople, key: &Value, named: &Value) -> Result<Value> {
        let key = if key.is_null() { "undefined".to_owned() } else { js::string(key) };
        let spaces = self.panels.outside.spaces();
        let found = if self.scene.run.panel_id.is_some() || (bk_base::json::truthy(named) && !js::trim(&js::string(named)).is_empty()) {
            let space = self.space_for(state, people, named)?;
            self.panels.owned(state, &self.scene.bot.id, &key, &space)
        } else {
            let all: Vec<Value> = self.mine(state, people).into_iter().filter(|item| item.text("key") == Some(key.as_str())).collect();
            let here = self.space_for(state, people, &Value::Null)?;
            let found =
                all.iter().find(|item| item.text("spaceId") == here.text("id")).cloned().or_else(|| if all.len() == 1 { all.first().cloned() } else { None });
            if found.is_none() && all.len() > 1 {
                let names: Vec<String> = all.iter().map(|item| spaces.of(state, item).text("name").unwrap_or_default().to_owned()).collect();
                refuse!("You have a panel with this key in {}. Name the space.", names.join(" and in "));
            }
            found
        };
        match found {
            Some(panel) if self.mine(state, people).iter().any(|item| item.text("id") == panel.text("id")) => Ok(panel),
            _ => Err(Error::new("Unknown panel for this bot")),
        }
    }
}

fn answered(value: Value) -> Answer {
    Answer::Text(js::stringify(&value))
}

/// A tool of the family: the turn is checked, then the handler runs while the state is held.
fn tool(panels: &Arc<Panels>, name: &'static str, short: String, params: Value, extra: Vec<(&'static str, Value)>, run: Runner) -> Tool {
    let panels = panels.clone();
    let mut tool = Tool::new(name, short, params, move |used: Use| {
        let panels = panels.clone();
        async move {
            let scene = Scene::open(&used.ws, &used.turn)?;
            let call = Call { panels, ws: used.ws.clone(), turn: used.turn.clone(), scene };
            run(call, used.args).await.map(answered)
        }
    })
    .family("panels");
    for (key, value) in extra {
        tool = tool.about(key, value);
    }
    tool
}

/// The tools of panels.
pub struct PanelTools {
    pub panels: Arc<Panels>,
}

impl PanelTools {
    pub fn new(panels: Arc<Panels>) -> Self {
        Self { panels }
    }
}

impl ToolSource for PanelTools {
    fn tools(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Vec<Tool> {
        let panels = &self.panels;
        let outside: Arc<dyn Outside> = panels.outside.clone();
        let refresh = ws.read().run(&turn.run_id).is_some_and(|run| run.panel_id.is_some());
        let key_space = || {
            let mut props = Map::new();
            props.put("key", string());
            props.put("space", string());
            props
        };
        let params = |properties: Map, required: &[&str]| object(Value::Object(properties), required);
        let mut tools = Vec::new();
        let mut list = key_space();
        list.put("full", json!({"type": "boolean"}));
        tools.push(tool(
            panels,
            "today_list",
            "List your own panels and revisions, in the spaces the people in this chat can open (a space is a page of panels: a person's Today, or one they made). Supply a key to read the complete blocks, and `space` when you have that key in more than one space. An html block comes back with its data and the start of its page; set full to get the whole page and what people changed in it (`state`).".into(),
            params(list, &[]),
            vec![],
            |call, args| {
                Box::pin(async move {
                    let mut state = call.ws.write();
                    let people = call.people(&state)?;
                    let spaces = call.panels.outside.spaces();
                    if bk_base::json::truthy(args.at("key")) {
                        let panel = call.owned(&mut state, &people, args.at("key"), args.at("space"))?;
                        return Ok(call.panels.readable(&state, &panel, bk_base::json::truthy(args.at("full"))));
                    }
                    let wanted = if bk_base::json::truthy(args.at("space")) { Some(spaces.find(&state, &js::string(args.at("space")), &people.people)?) } else { None };
                    let rows: Vec<Value> = call
                        .mine(&state, &people)
                        .iter()
                        .filter(|p| wanted.as_ref().is_none_or(|space| p.text("spaceId") == space.text("id")))
                        .map(|p| json!({"key": p.at("key").clone(), "title": p.at("title").clone(), "revision": p.at("revision").clone(), "routine": p.at("routine").clone(), "space": spaces.of(&state, p).at("name").clone()}))
                        .collect();
                    Ok(Value::Array(rows))
                })
            },
        ));
        tools.push(tool(
            panels,
            "space_list",
            "List the spaces the people in this chat can open: each one's name, its id, whose it is, whether you may change it, and how many panels it holds. A panel you publish goes to the space this chat is about (usually the person's Today) unless you name another.".into(),
            params(Map::new(), &[]),
            vec![],
            |call, _| {
                Box::pin(async move {
                    let mut state = call.ws.write();
                    let people = call.people(&state)?;
                    let spaces = call.panels.outside.spaces();
                    let open = if people.sees() { spaces.open(&state, &people.people) } else { Vec::new() };
                    let here = if open.is_empty() { Value::Null } else { call.space_for(&mut state, &people, &Value::Null)? };
                    let mut rows = Vec::new();
                    for space in &open {
                        let mut row = Map::new();
                        row.put("id", space.at("id").clone());
                        row.put("name", space.at("name").clone());
                        if bk_base::json::truthy(space.at("builtin")) {
                            row.put("builtin", space.at("builtin").clone());
                        }
                        row.put("mine", spaces.maker(space) == people.starter);
                        row.put("change", matches!(spaces.can_all(&state, space, &people.people), Some("own" | "edit")));
                        // (Counted as the people of this chat see them: not the panels of a bot that a role hides.)
                        let id = space.text("id").unwrap_or_default();
                        let count = spaces.panels(&state, id).iter().filter(|panel| people.people.iter().all(|person| spaces.sees_bot(&state, person, panel.text("botId").unwrap_or_default()))).count();
                        row.put("panels", count);
                        if space.text("id") == here.text("id") {
                            row.put("here", true);
                        }
                        rows.push(Value::Object(row));
                    }
                    Ok(Value::Array(rows))
                })
            },
        ));
        let mut publish = key_space();
        publish.put("revision", json!({"type": "integer"}));
        publish.put("title", string());
        publish.put("blocks", json!({"type": "array", "items": block_schema()}));
        publish.put("sqlite", json!({"type": "boolean"}));
        publish.put("state", json!({"type": "object"}));
        publish.put("asks", strings());
        tools.push(tool(
            panels,
            "today_publish",
            TODAY_PUBLISH_SHORT_DESC.into(),
            params(publish, &["key", "title", "blocks"]),
            vec![
                ("shortDescription", "Create or update a persistent panel on Today or a space.".into()),
                ("fullDescription", TODAY_PUBLISH_FULL_DESC.into()),
                ("inputExamples", today_publish_examples()),
            ],
            |call, args| {
                Box::pin(async move {
                    let mut state = call.ws.write();
                    let people = call.people(&state)?;
                    call.panels.write(&call.ws, &mut state, &call.scene.bot.id, &call.scene.chat, &args, &call.scene.run, &people)
                })
            },
        ));
        for (name, description, exec) in [
            ("today_db_query", "Run a read-only SQLite SELECT or WITH query with bound parameters against a SQLite-enabled app panel you own.", false),
            (
                "today_db_exec",
                "Run an allowlisted SQLite table DML/DDL statement (INSERT, UPDATE, DELETE, CREATE/ALTER/DROP TABLE or INDEX) with bound parameters on a SQLite-enabled app panel you own, for data setup or migrations between versions.",
                true,
            ),
        ] {
            let mut props = key_space();
            props.put("sql", string());
            props.put("params", json!({}));
            let run: Runner =
                if exec { |call, args| Box::pin(async move { db(call, args, true) }) } else { |call, args| Box::pin(async move { db(call, args, false) }) };
            tools.push(tool(panels, name, description.into(), params(props, &["key", "sql"]), vec![], run));
        }
        if !refresh {
            let mut card = Map::new();
            card.put("title", string());
            card.put("blocks", json!({"type": "array", "items": block_schema()}));
            card.put("replies", strings());
            tools.push(tool(
                panels,
                "render_card",
                RENDER_CARD_SHORT_DESC.into(),
                params(card, &["title", "blocks"]),
                vec![
                    ("shortDescription", "Display a non-persistent inline card with metrics, tables, charts, or HTML inside this chat message.".into()),
                    ("fullDescription", RENDER_CARD_FULL_DESC.into()),
                    ("inputExamples", render_card_examples()),
                ],
                |call, args| Box::pin(async move { render_card(call, args) }),
            ));
            let mut routine = key_space();
            routine.put("action", json!({"type": "string", "enum": ["set", "pause", "resume", "remove"]}));
            routine.put("cron", string());
            routine.put("timezone", string());
            routine.put("prompt", string());
            tools.push(tool(
                panels,
                "today_routine",
                "Manage a recurring refresh for one fixed Today/space panel; updates that panel silently and notifies only on failure (use routine_create for notifications on each run or delivery elsewhere). Each refresh is a model turn: choose the slowest cron that keeps the panel useful. Set a five-field cron expression, optional IANA timezone (defaults to host timezone), and instructions. Confirm only unspecified cadence and target panel/space before setting. A space's Notify me covers people's edits and notes, not bot refreshes. To alert only when something changes, use routine_create with a script and followUp instead.".into(),
                params(routine, &["key", "action"]),
                vec![],
                |call, args| {
                    Box::pin(async move {
                        let mut state = call.ws.write();
                        let people = call.people(&state)?;
                        let panel = call.owned(&mut state, &people, args.at("key"), args.at("space"))?;
                        let space = call.panels.outside.spaces().of(&state, &panel);
                        call.panels.may_change(&state, &space, &people, "manage")?;
                        // The routine is set for the person who asked: the one who wrote the message, else the chat's starter.
                        let by = people.writer.clone().unwrap_or_else(|| people.starter.clone());
                        call.panels.routine(&mut state, panel.text("id").unwrap_or_default(), &args, Some(&by))
                    })
                },
            ));
            let mut remove = key_space();
            remove.put("revision", json!({"type": "integer"}));
            tools.push(tool(
                panels,
                "today_remove",
                "Remove one of your Today panels and its routine when requested.".into(),
                params(remove, &["key", "revision"]),
                vec![],
                |call, args| {
                    Box::pin(async move {
                        let mut state = call.ws.write();
                        let people = call.people(&state)?;
                        let panel = call.owned(&mut state, &people, args.at("key"), args.at("space"))?;
                        if args.at("revision").as_f64() != panel.at("revision").as_f64() || args.at("revision").as_f64().is_none() {
                            refuse!("Panel changed. List your panels again.");
                        }
                        let space = call.panels.outside.spaces().of(&state, &panel);
                        call.panels.may_change(&state, &space, &people, "delete")?;
                        call.panels.change(&mut state, panel.text("id").unwrap_or_default(), "delete")?;
                        Ok(json!({"removed": args.at("key").clone()}))
                    })
                },
            ));
        }
        tools.extend(outside.widgets().tools(ws, turn));
        tools
    }
}

/// `today_db_query` and `today_db_exec`: SQL against the database of a panel's page.
fn db(call: Call, args: Value, exec: bool) -> Result<Value> {
    let mut state = call.ws.write();
    let people = call.people(&state)?;
    let panel = call.owned(&mut state, &people, args.at("key"), args.at("space"))?;
    let frames = call.panels.outside.frames();
    let space = call.panels.outside.spaces().of(&state, &panel);
    if exec {
        call.panels.may_change(&state, &space, &people, "use")?;
    }
    let frame = panel
        .list("blocks")
        .iter()
        .find(|b| b.text("type") == Some("html") && b.text("frame").is_some_and(|frame| frames.has_sqlite(&state, frame)))
        .and_then(|b| b.text("frame"))
        .map(str::to_owned);
    let Some(frame) = frame else { refuse!("This panel does not have a SQLite database enabled. Publish it with sqlite: true first.") };
    frames.recover_rollback(&mut state, &frame);
    if !exec {
        return frames.query(&state, &frame, args.text("sql").unwrap_or_default(), args.at("params"));
    }
    let result = frames.exec(&state, &frame, args.text("sql").unwrap_or_default(), args.at("params"))?;
    let now = now_ms();
    if let Some(held) = state.doc_mut(Docs::Panels, panel.text("id").unwrap_or_default()) {
        held.put("updatedAt", now);
    }
    if let Some(space) = space.text("id") {
        call.panels.outside.spaces().touch(&mut state, space, now);
    }
    Ok(result)
}

/// `render_card`: an inline card in this chat message, kept with the run.
fn render_card(call: Call, args: Value) -> Result<Value> {
    if call.scene.cards >= 8 {
        refuse!("Maximum eight cards per turn");
    }
    let frames = call.panels.outside.frames();
    // Everything is checked before a page is stored, so a refused card leaves nothing behind.
    let title = text_field(args.at("title"), 120, "card title")?;
    let blocks = rich_blocks(args.at("blocks"), frames)?;
    let replies = match args.at("replies") {
        Value::Null => Vec::new(),
        replies => match replies.as_array() {
            Some(items) if items.is_empty() => Vec::new(),
            Some(items) if items.len() <= 6 => items.iter().map(|item| text_field(item, 240, "reply").map(Value::String)).collect::<Result<Vec<_>>>()?,
            _ => refuse!("Invalid replies"),
        },
    };
    // A card's html blocks belong to its chat and are removed with it.
    let mut state = call.ws.write();
    let stored = store_frames(frames, &mut state, &format!("chat:{}", call.scene.chat), &call.scene.bot.id, &blocks, &[], &Stored::default())?;
    let card = json!({"id": bk_base::uuid(), "title": title, "blocks": stored, "replies": replies});
    call.turn.change_run(&mut state, |run| {
        let cards = run.extra.entry("cards").or_insert_with(|| Value::Array(Vec::new()));
        if let Some(cards) = cards.as_array_mut() {
            cards.push(card.clone());
        }
    });
    Ok(json!({"displayed": title}))
}
