//! The board's tools for bots: `board_post`, `board_list`, `board_update`, `feed_brief_get`, `feed_brief_update`, and for chats only
//! the owner reads `goal_read`, `goal_progress_add`, `goal_subgoal_create`, `goal_letter_card` and `goal_lead_respond`.
//!
//! Follows `tools` at the end of `desktop/desktop/board.mjs`. Every tool answers with the JSON of its result as text.

use std::{
    collections::HashSet,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

use bk_base::{Error, Json, JsonMut, Result, Value, js, json, now_ms, refuse};
use bk_cards::a2ui_host::{A2ui, ApplyExtra, Who};
use bk_core::{Answer, Tool, ToolSource, Turn, Use, Workspace};
use bk_memory::{guard, live::Live};
use bk_routines::outside::Spaces as PanelSpaces;
use bk_state::{Bot, Doc as _, Run, State};

use crate::{
    board::{BOARD_KINDS, GOAL_CATEGORIES, PostOpts, get_feed_brief},
    goal_workspaces::build_goal_letter_a2ui_messages,
    spaces::{OWNER, Spaces, for_cards},
};

/// The board's tools.
pub struct BoardTools {
    /// The spaces and the board.
    pub spaces: Arc<Spaces>,
}

/// What a call is made in: the bot, the chat, the run, and the people the turn is for.
struct Scene {
    spaces: Arc<Spaces>,
    bot: Bot,
    chat: String,
    run: Run,
    starter: String,
    people: Vec<String>,
}

/// Whether a tool call made for this turn may still act: the chat's running turn, or a helper still working for the chat (`turnLive`).
fn turn_live(ws: &Arc<Workspace>, turn: &Arc<Turn>) -> bool {
    if ws.active.get(&turn.chat_id).is_some_and(|held| Arc::ptr_eq(&held, turn)) {
        return true;
    }
    let state = turn.state();
    turn.child_id.as_deref().is_some_and(|id| ws.children().is_live(id)) && !state.stopped && !state.ended
}

impl Scene {
    /// Checks that the call may be made now, and who the turn is for (`workspace.turnPeople`).
    fn open(spaces: &Arc<Spaces>, used: &Use) -> Result<Self> {
        let (ws, turn) = (&used.ws, &used.turn);
        let (found, bot, starter, people) = {
            let state = ws.read();
            let found = turn.run(&state, Run::clone);
            let bot = state.bot(&turn.speaking()).or_else(|| state.bot(&turn.bot_id)).cloned();
            let (starter, people) = match state.chat(&turn.chat_id) {
                Some(chat) => {
                    let turn_people = ws.people(&state).turn(chat, &turn.sender);
                    (turn_people.starter, turn_people.people)
                }
                None => (OWNER.to_owned(), vec![OWNER.to_owned()]),
            };
            (found, bot, starter, people)
        };
        let (Some(run), Some(bot)) = (found, bot) else { return Err(Error::new("This turn is no longer active")) };
        if turn.state().stopped || ws.is_closing() || !turn_live(ws, turn) {
            return Err(Error::new("This turn is no longer active"));
        }
        Ok(Self { spaces: spaces.clone(), bot, chat: turn.chat_id.clone(), run, starter, people })
    }

    /// Whether the roles of everyone in the turn let them see spaces.
    fn sees(&self) -> bool {
        self.people.iter().filter(|person| *person != OWNER).all(|person| self.spaces.rules.member_may(person, "view"))
    }

    /// Refuses unless all of the turn's people may change a space.
    fn changes(&self, space: &Value) -> Result<()> {
        if !matches!(self.spaces.rules.can_all(space, &self.people), Some("own" | "edit")) {
            refuse!("The people in this chat can't change {}.", js::string(space.at("name")));
        }
        Ok(())
    }

    /// The person whose Feed Brief it is: the turn must be for one person alone.
    fn single_person(&self, state: &mut State, write: bool) -> Result<String> {
        if self.people.len() != 1 {
            refuse!("Feed Brief is private to one person and cannot be accessed in a shared multi-person chat.");
        }
        if !self.sees() {
            refuse!("The person this chat is for has a role that can't open Feed.");
        }
        if write {
            let team = self.spaces.rules_team();
            let feed = for_cards(state, &team, &self.starter, "feed")?;
            self.changes(&feed)?;
        }
        Ok(self.starter.clone())
    }

    fn opts(&self, ws: &Workspace) -> PostOpts {
        let _ = ws;
        PostOpts {
            person: Some(self.starter.clone()),
            is_member: Some(self.starter != OWNER),
            fetched_urls: guard::collect_run_fetched_urls(&self.run.whole(), &[]).into_iter().collect::<HashSet<_>>(),
            all_in_chat: Some(self.people.clone()),
        }
    }
}

fn string() -> Value {
    json!({"type": "string"})
}

/// A tool's parameters: `{ type: "object", properties, required, additionalProperties: false }`.
fn parameters(properties: Value, required: &[&str]) -> Value {
    json!({"type": "object", "properties": properties, "required": required, "additionalProperties": false})
}

fn link_list() -> Value {
    json!({"type": "array", "items": {"type": "object", "properties": {"url": string(), "title": string()}, "required": ["url"], "additionalProperties": false}})
}

fn provenance_schema() -> Value {
    json!({
        "type": "object",
        "description": "Why this card appeared: concise non-sensitive rationale and verified evidence sources.",
        "properties": {
            "rationale": {"type": "string", "description": "Short non-sensitive explanation of why this appeared."},
            "evidence": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "type": {"type": "string", "enum": ["chat", "tool", "import", "legacy", "derived"]},
                        "chatId": string(),
                        "message": {"type": "integer"},
                        "messageTime": {"type": "number"},
                        "botId": string(),
                        "runId": string(),
                        "tool": string(),
                        "evidenceId": string(),
                        "at": {"type": "number"},
                        "url": string(),
                        "importId": string(),
                        "provider": {"type": "string", "enum": ["summary", "chatgpt", "claude", "gemini", "mail", "calendar"]},
                        "file": string(),
                        "line": {"type": "integer"},
                        "from": {"type": "array", "items": string()},
                    },
                    "required": ["type"],
                    "additionalProperties": false,
                },
            },
        },
        "required": ["rationale"],
        "additionalProperties": false,
    })
}

/// `Number.isInteger(value)` for a JSON value.
fn integer(value: &Value) -> Option<f64> {
    value.as_f64().filter(|number| number.is_finite() && number.fract() == 0.0)
}

type Handler = Arc<dyn Fn(&Scene, &Use) -> Result<Value> + Send + Sync>;

impl BoardTools {
    fn make(
        &self,
        name: &'static str,
        description: String,
        properties: Value,
        required: &[&str],
        handler: impl Fn(&Scene, &Use) -> Result<Value> + Send + Sync + 'static,
    ) -> Tool {
        let spaces = self.spaces.clone();
        let handler: Handler = Arc::new(handler);
        Tool::new(name, description, parameters(properties, required), move |used: Use| {
            let (spaces, handler) = (spaces.clone(), handler.clone());
            async move {
                let scene = Scene::open(&spaces, &used)?;
                Ok(Answer::Text(js::stringify(&handler(&scene, &used)?)))
            }
        })
        .family("board")
    }

    fn base(&self) -> Vec<Tool> {
        let posted = Arc::new(AtomicUsize::new(0));
        let mut out = Vec::new();
        out.push(self.make(
            "board_post",
            format!(
                "Post to the person's Today board. kind feed: something useful or timely to read (news, a finding, a reminder). kind idea: a suggestion the person can say yes to. kind goal: a goal to track, with a category ({}), optional parentGoalId (one level only), and optional linkedRoutineIds. Use a short title, optional Markdown body, optional deadlineAt ISO timestamp, and optional provenance explaining why this appeared.",
                GOAL_CATEGORIES.join(", ")
            ),
            json!({
                "kind": {"type": "string", "enum": BOARD_KINDS},
                "title": string(),
                "body": string(),
                "links": link_list(),
                "category": {"type": "string", "enum": GOAL_CATEGORIES},
                "parentGoalId": {"type": "string", "description": "Optional top-level goal ID to create a level-1 subgoal in the same space."},
                "linkedRoutineIds": {"type": "array", "items": string(), "description": "Optional routine IDs linked to a goal."},
                "deadlineAt": {"type": "string", "description": "Optional ISO-8601 deadline timestamp."},
                "expiresAt": {"type": "string", "description": "Optional ISO-8601 expiry timestamp for ideas (defaults to 14 days)."},
                "linkedTaskId": {"type": "string", "description": "Optional task ID linked to an idea."},
                "linkedEventAt": {"type": "string", "description": "Optional ISO-8601 event time linked to an idea."},
                "provenance": provenance_schema(),
            }),
            &["kind", "title"],
            move |scene, used| {
                if posted.fetch_add(1, Ordering::SeqCst) + 1 > 10 {
                    refuse!("Post at most ten items per reply.");
                }
                if !scene.sees() {
                    refuse!("The person this chat is for has a role that can't open spaces, so there is nowhere to post this.");
                }
                let mut state = used.ws.write();
                let kind = used.args.text("kind").filter(|kind| BOARD_KINDS.contains(kind)).unwrap_or("feed");
                let team = scene.spaces.rules_team();
                let space = for_cards(&mut state, &team, &scene.starter, kind)?;
                scene.changes(&space)?;
                let item = scene.spaces.post(&used.ws, &mut state, &scene.bot.id, &used.args, space.text("id"), &scene.opts(&used.ws))?;
                let mut out = json!({"posted": item.at("id"), "kind": item.at("kind"), "title": item.at("title")});
                if bk_base::json::truthy(item.at("parentGoalId")) {
                    out.put("parentGoalId", item.at("parentGoalId").clone());
                }
                Ok(out)
            },
        ));
        out.push(self.make(
            "board_list",
            "List your own Feed posts, ideas and goals, with the person's answers: rating up or down, the reason for a thumbs down, and whether they said yes to an idea or finished a goal. Use it to avoid repeats and to post more of what helps.".to_owned(),
            json!({"kind": {"type": "string", "enum": BOARD_KINDS}}),
            &[],
            |scene, used| {
                let state = used.ws.read();
                let ids: HashSet<String> = if scene.sees() { scene.spaces.rules.open_for(&state, &scene.people).iter().filter_map(|space| space.text("id").map(str::to_owned)).collect() } else { HashSet::new() };
                Ok(Value::Array(scene.spaces.list_cards(&state, &scene.bot.id, used.args.text("kind"), Some(&ids))))
            },
        ));
        out.push(self.make(
            "board_update",
            "Change one of your own board items: its title, body, links, goal category, parentGoalId, linkedRoutineIds, deadlineAt, provenance, or set status to done, cleared or open.".to_owned(),
            json!({
                "id": string(),
                "title": string(),
                "body": string(),
                "links": link_list(),
                "category": {"type": "string", "enum": GOAL_CATEGORIES},
                "parentGoalId": {"type": "string", "description": "Optional top-level goal ID (empty string detaches from parent)."},
                "linkedRoutineIds": {"type": "array", "items": string(), "description": "Optional routine IDs linked to a goal."},
                "deadlineAt": {"type": "string", "description": "Optional ISO-8601 deadline timestamp (empty string clears it)."},
                "expiresAt": {"type": "string", "description": "Optional ISO-8601 expiry timestamp for ideas."},
                "linkedTaskId": {"type": "string", "description": "Optional linked task ID for ideas."},
                "linkedEventAt": {"type": "string", "description": "Optional ISO-8601 event timestamp for ideas."},
                "provenance": provenance_schema(),
                "status": {"type": "string", "enum": ["open", "done", "cleared"]},
            }),
            &["id"],
            |scene, used| {
                let id = used.args.get("id").map(js::string).unwrap_or_else(|| "undefined".to_owned());
                let mut state = used.ws.write();
                let space = {
                    let entry = bk_base::json::by_id(state.key("board").as_array().map(Vec::as_slice).unwrap_or_default(), &id)
                        .filter(|entry| entry.text("botId") == Some(scene.bot.id.as_str()))
                        .filter(|entry| scene.spaces.rules.can_all(&PanelSpaces::of(&*scene.spaces.rules, &state, entry), &scene.people).is_some());
                    // A card in a space these people can't open is not there for them.
                    let Some(entry) = entry else { refuse!("This item no longer exists.") };
                    PanelSpaces::of(&*scene.spaces.rules, &state, entry)
                };
                scene.changes(&space)?;
                let mut patch = used.args.clone();
                patch.drop_field("id");
                scene.spaces.update_card(&used.ws, &mut state, &scene.bot.id, &id, &patch, &scene.opts(&used.ws))
            },
        ));
        out.push(self.make(
            "feed_brief_get",
            "Read the current person's Feed Brief, which steers what appears in their Feed.".to_owned(),
            json!({}),
            &[],
            |scene, used| {
                let mut state = used.ws.write();
                let person = scene.single_person(&mut state, false)?;
                Ok(get_feed_brief(&state, &person))
            },
        ));
        out.push(self.make(
            "feed_brief_update",
            "Update the current person's Feed Brief (plain text steering what to show more or less of in their Feed). Use when the person says 'less X, more Y' for their Feed. Saving a change requests a background check.".to_owned(),
            json!({"text": {"type": "string", "description": "Updated plain-text Feed Brief (up to 2000 characters)."}}),
            &["text"],
            |scene, used| {
                let mut state = used.ws.write();
                let person = scene.single_person(&mut state, true)?;
                scene.spaces.set_feed_brief(&used.ws, &mut state, used.args.at("text"), &person)
            },
        ));
        out
    }

    fn goals(&self) -> Vec<Tool> {
        let mut out = Vec::new();
        out.push(self.make(
            "goal_read",
            "Read an owner goal's board record, level-1 subgoals, GOAL.md, study.json, recent progress.jsonl entries, Goal Briefing Letters, and bounded notes/ and files/ listings.".to_owned(),
            json!({
                "goalId": {"type": "string", "description": "Goal ID from Today > Goals."},
                "includeBriefText": {"type": "boolean", "description": "Include full Markdown text of briefing letters (default true)."},
                "progressLimit": {"type": "integer", "description": "Max recent progress entries to return (default 50, max 200)."},
                "notesLimit": {"type": "integer", "description": "Max note listings to return (default 20, max 50)."},
                "filesLimit": {"type": "integer", "description": "Max file listings to return (default 20, max 50)."},
            }),
            &["goalId"],
            |scene, used| {
                let state = used.ws.read();
                only_owner(&used.ws, &state, &scene.chat, "Goal workspace tools are owner-only.")?;
                let limit = |key: &str, most: f64, default: f64| integer(used.args.at(key)).map_or(default, |value| value.clamp(1.0, most));
                let opts = json!({
                    "ownerOnly": true,
                    "includeBriefText": used.args.at("includeBriefText") != &Value::Bool(false),
                    "progressLimit": limit("progressLimit", 200.0, 50.0),
                    "notesLimit": limit("notesLimit", 50.0, 20.0),
                    "filesLimit": limit("filesLimit", 50.0, 20.0),
                });
                scene.spaces.read_goal(&used.ws, &state, &js::string(used.args.at("goalId")), OWNER, &opts)
            },
        ));
        out.push(self.make(
            "goal_progress_add",
            "Log a dated progress entry to an owner goal's progress.jsonl workspace log and update the goal's progressCount and lastProgressAt.".to_owned(),
            json!({
                "goalId": {"type": "string", "description": "Goal ID to log progress against."},
                "text": {"type": "string", "description": "Single-line summary of concrete progress made (no secrets)."},
                "confidence": {"type": "number", "description": "Confidence score between 0 and 1 (default 0.9)."},
                "sensitivity": {"type": "string", "enum": ["normal", "sensitive"], "description": "Sensitivity level (default normal)."},
                "tags": {"type": "array", "items": string(), "description": "Optional short tags."},
            }),
            &["goalId", "text"],
            |scene, used| {
                let mut state = used.ws.write();
                only_owner(&used.ws, &state, &scene.chat, "Goal workspace tools are owner-only.")?;
                let now = now_ms();
                let chat = state.chat(&scene.chat);
                let last = chat.and_then(|chat| {
                    (0..chat.messages.len()).rev().find(|at| {
                        chat.messages.get(*at).is_some_and(|message| {
                            let author = message.field("author");
                            message.role == "user" && (!bk_base::json::truthy(author.at("memberId")) || author.text("memberId") == Some(OWNER))
                        })
                    })
                });
                let source = match (chat, last) {
                    (Some(chat), Some(at)) if !chat.id.is_empty() => {
                        let time = chat.messages.get(at).and_then(|message| message.time).unwrap_or(now);
                        json!({"type": "chat", "chatId": chat.id, "message": at, "messageTime": time, "botId": scene.bot.id})
                    }
                    _ => {
                        let run = if scene.run.id.is_empty() { "run" } else { scene.run.id.as_str() };
                        json!({"type": "tool", "runId": run, "tool": "goal_progress_add", "evidenceId": "progress", "at": now})
                    }
                };
                let confidence = used.args.at("confidence").as_f64().unwrap_or(0.9);
                let input = json!({
                    "ownerOnly": true,
                    "text": used.args.at("text"),
                    "confidence": confidence,
                    "sensitivity": if used.args.text("sensitivity") == Some("sensitive") { "sensitive" } else { "normal" },
                    "tags": used.args.at("tags"),
                    "source": source,
                    "by": "bot",
                    "botId": scene.bot.id,
                    "allowToolSource": true,
                });
                scene.spaces.add_goal_progress(&used.ws, &mut state, &js::string(used.args.at("goalId")), &input, OWNER)
            },
        ));
        out.push(self.make(
            "goal_subgoal_create",
            "Create a level-1 subgoal under an existing top-level owner goal. Nesting deeper than one level is rejected.".to_owned(),
            json!({
                "parentGoalId": {"type": "string", "description": "Top-level goal ID to attach this subgoal to."},
                "title": {"type": "string", "description": "Short subgoal title."},
                "body": {"type": "string", "description": "Optional subgoal description."},
                "category": {"type": "string", "enum": GOAL_CATEGORIES},
                "deadlineAt": {"type": "string", "description": "Optional ISO-8601 deadline timestamp."},
                "linkedRoutineIds": {"type": "array", "items": string(), "description": "Optional routine IDs linked to this subgoal."},
            }),
            &["parentGoalId", "title"],
            |scene, used| {
                let mut state = used.ws.write();
                only_owner(&used.ws, &state, &scene.chat, "Goal workspace tools are owner-only.")?;
                let (parent, ..) = scene.spaces.goal_item(&state, &js::string(used.args.at("parentGoalId")), OWNER, true, true)?;
                let mut card = json!({"kind": "goal"});
                for key in ["title", "body"] {
                    if let Some(value) = used.args.get(key) {
                        card.put(key, value.clone());
                    }
                }
                let category = if used.args.at("category").is_null() { parent.at("category").clone() } else { used.args.at("category").clone() };
                if !category.is_null() {
                    card.put("category", category);
                }
                {
                    let key = "deadlineAt";
                    if let Some(value) = used.args.get(key) {
                        card.put(key, value.clone());
                    }
                }
                card.put("parentGoalId", parent.at("id").clone());
                if let Some(value) = used.args.get("linkedRoutineIds") {
                    card.put("linkedRoutineIds", value.clone());
                }
                let opts = PostOpts { person: Some(OWNER.to_owned()), is_member: Some(false), ..PostOpts::default() };
                let created = scene.spaces.post(&used.ws, &mut state, &scene.bot.id, &card, parent.text("spaceId"), &opts)?;
                let mut out = json!({"id": created.at("id")});
                for key in ["parentGoalId", "title", "category"] {
                    if let Some(value) = created.get(key) {
                        out.put(key, value.clone());
                    }
                }
                Ok(out)
            },
        ));
        out.push(self.make(
            "goal_letter_card",
            "Render a Goal Briefing Letter as an interactive A2UI chat card for the owner.".to_owned(),
            json!({
                "goalId": {"type": "string", "description": "Goal ID."},
                "date": {"type": "string", "description": "Optional YYYY-MM-DD letter date (defaults to latest letter)."},
            }),
            &["goalId"],
            |scene, used| {
                let (item, brief) = {
                    let state = used.ws.read();
                    only_owner(&used.ws, &state, &scene.chat, "Goal briefing cards are owner-only.")?;
                    let (item, ..) = scene.spaces.goal_item(&state, &js::string(used.args.at("goalId")), OWNER, false, true)?;
                    let id = item.text("id").unwrap_or_default().to_owned();
                    let brief = if bk_base::json::truthy(used.args.at("date")) {
                        scene.spaces.read_goal_brief(&used.ws, &state, &id, &js::string(used.args.at("date")), OWNER)?
                    } else {
                        let listed = scene.spaces.list_goal_briefs(&used.ws, &state, &id, OWNER, &json!({"includeContent": true}))?;
                        listed.list("briefs").first().cloned().unwrap_or(Value::Null)
                    };
                    (item, brief)
                };
                if brief.is_null() {
                    refuse!("No Goal Briefing Letter exists for this goal yet.");
                }
                let bot = Value::Object(scene.bot.to_map());
                let messages = build_goal_letter_a2ui_messages(&item, &brief, &bot, brief.yes("read"))?;
                let Some(host) = used.ws.services.get::<A2ui>() else { refuse!("Cards can't be shown on this host.") };
                let who = Who {
                    bot: used.turn.speaking(),
                    chat: used.turn.chat_id.clone(),
                    run: used.turn.run_id.clone(),
                    turn: used.turn.own_run.is_some().then(|| used.turn.clone()),
                };
                let done = host.apply_messages(&used.ws, &who, &Value::Array(messages), &ApplyExtra { allow_members: false, ..ApplyExtra::default() })?;
                let surface = done.list("created").first().or_else(|| done.list("updated").first()).cloned().unwrap_or(Value::Null);
                Ok(json!({"rendered": true, "goalId": item.at("id"), "date": brief.at("date"), "read": brief.at("read"), "surfaceId": surface}))
            },
        ));
        out.push(self.make(
            "goal_lead_respond",
            "Accept (convert to a real goal) or dismiss an offered inferred goal lead after the owner responds to it.".to_owned(),
            json!({
                "leadId": {"type": "string", "description": "Inferred goal lead ID (gol_...)."},
                "decision": {"type": "string", "enum": ["convert", "dismiss"], "description": "Convert the lead to a goal or dismiss it."},
                "title": {"type": "string", "description": "Optional refined goal title when converting."},
                "category": {"type": "string", "enum": GOAL_CATEGORIES},
                "parentGoalId": {"type": "string", "description": "Optional top-level parent goal ID when converting into a subgoal."},
            }),
            &["leadId", "decision"],
            |scene, used| {
                let mut state = used.ws.write();
                only_owner(&used.ws, &state, &scene.chat, "Goal leads are owner-only.")?;
                let data = json!({"title": used.args.at("title"), "category": used.args.at("category"), "parentGoalId": used.args.at("parentGoalId")});
                scene.spaces.respond_goal_lead(
                    &used.ws,
                    &mut state,
                    &scene.bot.id,
                    &js::string(used.args.at("leadId")),
                    used.args.text("decision").unwrap_or_default(),
                    &data,
                    OWNER,
                )
            },
        ));
        out
    }
}

/// Refuses unless only the owner reads the chat.
fn only_owner(ws: &Workspace, state: &State, chat: &str, message: &str) -> Result<()> {
    let ground = Live::new(ws, state);
    match state.chat(chat) {
        Some(chat) if guard::is_owner_only_chat(&ground, chat) => Ok(()),
        _ => Err(Error::new(message)),
    }
}

impl ToolSource for BoardTools {
    fn tools(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Vec<Tool> {
        let owner_only = {
            let state = ws.read();
            let ground = Live::new(ws, &state);
            turn.see(&state, |chat| guard::is_owner_only_chat(&ground, chat))
        };
        let mut tools = self.base();
        if owner_only {
            tools.extend(self.goals());
        }
        tools
    }
}
