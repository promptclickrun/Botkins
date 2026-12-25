//! Plans the person reads before work starts.
//!
//! `/plan` makes the bot write a Markdown plan instead of working. The plan is kept as a file and
//! shown as a card: the person reads it, changes it, asks for changes, or accepts it, and only the
//! accepted revision is carried out. A plan belongs to its chat and is never told to have been
//! accepted by anyone but the owner.
//!
//! Follows desktop/desktop/chat-plan.mjs.

use std::{
    path::PathBuf,
    sync::{Arc, LazyLock},
};

use bk_a2ui::{
    consts::A2UI_BOTKINS_CATALOG_ID,
    consts::PLAN_DOCUMENT_BYTES,
    surface::{ApplyMeta, ApplyOptions, apply_a2ui_messages},
};
use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms, refuse, uuid};
use bk_core::{Sent, Turn, Workspace, rules};
use bk_state::{Chat, Message, Run, State};
use pulldown_cmark::{Event as Markdown, HeadingLevel, Options, Parser, Tag, TagEnd};
use regex::Regex;
use sha2::{Digest, Sha256};
use unicode_segmentation::UnicodeSegmentation;

use crate::{Inside, TurnEngine, turn::command_line};

static PLAN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^/plan(?:\s+|$)").expect("a fixed pattern"));
static SURFACE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^plan_[a-f0-9-]{36}$").expect("a fixed pattern"));

fn sha(text: &str) -> String {
    Sha256::digest(text.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect()
}

fn folder(ws: &Workspace, chat: &str) -> PathBuf {
    ws.dir().join("chat-plans").join(sha(chat))
}

/// Takes the plans of a chat that is deleted away.
pub fn remove_plans(ws: &Workspace, chat: &str) {
    let _ = std::fs::remove_dir_all(folder(ws, chat));
}

fn file(ws: &Workspace, chat: &str, surface: &str, revision: i64) -> PathBuf {
    folder(ws, chat).join(format!("{surface}.{revision}.md"))
}

/// The text of a plan's revision, as it was written.
fn document(ws: &Workspace, chat: &str, of: &Value) -> Result<String> {
    let surface = of.text("surfaceId").filter(|id| SURFACE.is_match(id));
    let (Some(surface), Some(revision)) = (surface, of.whole("revision")) else { refuse!("This plan is unavailable.") };
    let markdown = std::fs::read_to_string(file(ws, chat, surface, revision))?;
    if Some(sha(&markdown).as_str()) != of.text("digest") {
        refuse!("The saved plan changed on disk. Create a new plan before continuing.");
    }
    Ok(markdown)
}

/// The title and the headings of a plan. An example in it that holds Markdown doesn't count.
fn outline(markdown: &str) -> Result<Map> {
    if js::trim(markdown).is_empty() || markdown.len() > PLAN_DOCUMENT_BYTES {
        refuse!("The plan must contain text and fit in 128 KB.");
    }
    let (mut title, mut sections, mut heading) = (None, Vec::new(), None::<(HeadingLevel, String)>);
    for event in Parser::new_ext(markdown, Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH) {
        match event {
            Markdown::Start(Tag::Heading { level, .. }) => heading = Some((level, String::new())),
            Markdown::Text(text) | Markdown::Code(text) => {
                if let Some((_, words)) = &mut heading {
                    words.push_str(&text);
                }
            }
            Markdown::SoftBreak | Markdown::HardBreak => {
                if let Some((_, words)) = &mut heading {
                    words.push(' ');
                }
            }
            Markdown::End(TagEnd::Heading(_)) => {
                let Some((level, words)) = heading.take() else { continue };
                let words = js::head(&js::one_line(&words), 160).to_owned();
                match level {
                    HeadingLevel::H1 => title = title.or(Some(words)),
                    HeadingLevel::H2 if sections.len() < 100 => sections.push(if words.is_empty() { format!("Section {}", sections.len() + 1) } else { words }),
                    _ => {}
                }
            }
            _ => {}
        }
    }
    let title = title.filter(|title| !title.is_empty()).unwrap_or_else(|| "Plan".into());
    Ok(json!({"title": title, "sections": sections, "digest": sha(markdown)}).as_object().cloned().unwrap_or_default())
}

/// The card that shows a plan, with what can be done with it now.
fn make_surface(bot: &str, id: &str, plan: &Map, previous: Option<&Value>) -> Result<Value> {
    let status = plan.text("status").unwrap_or_default();
    let draft = status == "draft";
    let caption = match status {
        "draft" => "Draft",
        "revising" => "Revising",
        "active" => "Accepted",
        "paused" => "Paused",
        "done" => "Completed",
        _ => "Earlier draft",
    };
    let sections = plan.texts("sections");
    let outlined = draft && !sections.is_empty();
    let actions: &[&str] = if draft { &["read", "accept", "change"] } else { &["read"] };
    let mut body = vec!["title", "caption"];
    body.extend(outlined.then_some("outline"));
    body.push("actions");
    let mut components = vec![
        json!({"id": "root", "component": "Card", "child": "body"}),
        json!({"id": "body", "component": "Column", "children": body}),
        json!({"id": "title", "component": "Text", "variant": "h3", "text": plan.at("title")}),
        json!({"id": "caption", "component": "Text", "variant": "caption", "text": format!("{caption} {}", js::string(plan.at("revision")))}),
    ];
    if outlined {
        let lines: Vec<String> = sections.iter().enumerate().map(|(at, heading)| format!("{}. {heading}", at + 1)).collect();
        components.push(json!({"id": "outline", "component": "Text", "text": js::head(&lines.join("\n"), 8000)}));
    }
    components.push(json!({"id": "actions", "component": "Row", "children": actions}));
    for id in actions {
        let label = match *id {
            "read" => "Read Plan",
            "accept" => "Accept",
            _ => "Change",
        };
        components.push(json!({
            "id": id, "component": "Button", "child": format!("{id}Label"), "variant": if *id == "read" { "primary" } else { "default" },
            "action": {"event": {"name": format!("plan_{id}"), "context": {"revision": plan.at("revision")}}},
        }));
        components.push(json!({"id": format!("{id}Label"), "component": "Text", "text": label}));
    }
    let create =
        json!([{"version": "1.0", "createSurface": {"surfaceId": id, "catalogId": A2UI_BOTKINS_CATALOG_ID, "components": components, "dataModel": {}}}]);
    let meta = ApplyMeta { bot_id: Some(bot.to_owned()), now: Some(now_ms() as f64), ..ApplyMeta::default() };
    let made = apply_a2ui_messages(&[], &create, &meta, &ApplyOptions::default()).map_err(|error| Error::new(error.to_string()))?;
    let Some((_, mut surface)) = made.surfaces.into_iter().find(|(held, _)| held == id) else { refuse!("This plan is unavailable.") };
    if let Some(previous) = previous {
        surface.put("createdAt", previous.at("createdAt").clone());
        let after = previous.whole("updatedAt").unwrap_or(0) + 1;
        surface.put("updatedAt", surface.whole("updatedAt").unwrap_or(0).max(after));
    }
    surface.put("ownerOnly", true);
    surface.put("hostPlan", Value::Object(plan.clone()));
    Ok(surface)
}

/// A revision of a plan that is about to be kept.
struct Draft<'a> {
    chat: &'a str,
    bot: &'a str,
    /// The card's id.
    id: &'a str,
    revision: i64,
    markdown: &'a str,
}

fn write_draft(ws: &Workspace, state: &mut State, draft: &Draft, previous: Option<&Value>) -> Result<Value> {
    let Draft { chat, bot, id, revision, markdown } = *draft;
    let mut plan = outline(markdown)?;
    plan.put("revision", revision);
    plan.put("status", "draft");
    let surface = make_surface(bot, id, &plan, previous)?;
    std::fs::create_dir_all(folder(ws, chat))?;
    crate::files::write_atomic(&file(ws, chat, id, revision), markdown.as_bytes())?;
    if let Some(chat) = state.chat_mut(chat).filter(|chat| chat.extra.at("acceptedPlan").is_object()) {
        let last = chat.extra.at("acceptedPlan").whole("lastDraftRevision").unwrap_or(0);
        chat.extra.object_mut("acceptedPlan").put("lastDraftRevision", last.max(revision));
    }
    Ok(surface)
}

/// The place of a plan's card: its message, and the card there.
fn locate(chat: &Chat, id: &str) -> Option<(usize, Value)> {
    if !SURFACE.is_match(id) {
        return None;
    }
    let of = |message: &Message| {
        message.extra.list("a2uiSurfaces").iter().find(|surface| surface.text("surfaceId") == Some(id) && surface.truthy("hostPlan")).cloned()
    };
    chat.messages.iter().enumerate().rev().find_map(|(at, message)| of(message).map(|surface| (at, surface)))
}

fn replace(chat: &mut Chat, at: usize, id: &str, surface: Value) {
    if let Some(message) = chat.messages.get_mut(at)
        && let Some(held) = message.extra.list_mut("a2uiSurfaces").iter_mut().find(|held| held.text("surfaceId") == Some(id))
    {
        *held = surface;
    }
}

fn set_status(chat: &mut Chat, id: &str, status: &str, revision: Option<&Value>) {
    let Some((at, surface)) = locate(chat, id) else { return };
    let plan = surface.at("hostPlan");
    if revision.is_some_and(|revision| bk_base::json::truthy(revision) && revision != plan.at("revision")) || plan.text("status") == Some(status) {
        return;
    }
    let mut next = plan.as_object().cloned().unwrap_or_default();
    next.put("status", status);
    if let Ok(made) = make_surface(surface.text("ownerBotId").unwrap_or_default(), id, &next, Some(&surface)) {
        replace(chat, at, id, made);
    }
}

fn reference(surface: &Value) -> Value {
    let plan = surface.at("hostPlan");
    json!({"surfaceId": surface.at("surfaceId"), "revision": plan.at("revision"), "digest": plan.at("digest")})
}

/// Whether a chat can have goals and plans: the owner's own, with one bot or a project's.
pub(crate) fn supports_goal(chat: &Chat) -> bool {
    let special = ["temporary", "channel", "isolated", "helper", "hostDispatch"].iter().any(|key| chat.extra.truthy(key));
    let own = chat.person() == bk_core::OWNER && chat.task_id.is_none() && chat.workflow_id.is_none() && !rules::is_routine_chat(chat);
    !special && own && (!rules::is_group(chat) || chat.extra.yes("projectChat"))
}

/// Leaves plan mode. The draft that was open becomes an earlier one.
pub fn leave_plan(chat: &mut Chat) {
    if let Some(id) = chat.extra.text("planning").map(str::to_owned) {
        set_status(chat, &id, "superseded", None);
    }
    chat.extra.shift_remove("planning");
}

const ACTIVE_GOAL: &str = "Pause the goal before starting a plan.";

/// The plan's step is over: what came of it.
pub(crate) fn settle_turn(state: &mut State, id: &str, run: &str) {
    let Some(run) = state.run(run) else { return };
    let step = run.extra.at("planTurn").clone();
    if !step.is_object() {
        return;
    }
    let done = run.status == "Completed" && !run.extra.truthy("stoppedOpen") && run.extra.list("failures").is_empty();
    let source = step.at("source");
    let surface = source.text("surfaceId").unwrap_or_default();
    let Some(chat) = state.chat(id) else { return };
    let accepted = chat.extra.at("acceptedPlan");
    let is_open = chat.extra.text("planning") == Some(surface);
    let is_accepted = accepted.text("surfaceId") == Some(surface) && accepted.at("revision") == source.at("revision");
    let Some(chat) = state.chat_mut(id) else { return };
    match step.text("kind") {
        Some("revise") if is_open => set_status(chat, surface, "draft", Some(source.at("revision"))),
        Some("implement") if is_accepted => {
            let status = if done { "done" } else { "paused" };
            chat.extra.object_mut("acceptedPlan").put("status", status);
            set_status(chat, surface, status, Some(source.at("revision")));
        }
        _ => {}
    }
}

impl TurnEngine {
    pub(crate) fn can_plan(&self, ws: &Workspace, state: &State, chat: &Chat) -> bool {
        supports_goal(chat) && ws.people(state).is_owner_only(chat)
    }

    fn assert_plans(&self, ws: &Workspace, state: &State, chat: &Chat) -> Result<()> {
        if !self.can_plan(ws, state, chat) {
            refuse!("Use /plan in a private chat with one bot or in a private project chat.");
        }
        Ok(())
    }

    /// What `/plan`, or a message while a plan is open, makes of a turn: `{ kind, source? }`, or
    /// `{ kind: "command" }` when it only switched the mode.
    pub(crate) fn plan_command(&self, ws: &Workspace, state: &mut State, id: &str, text: &str, options: &Map) -> Result<Option<Value>> {
        let command = PLAN.is_match(text);
        let chat = rules::chat(state, id)?;
        let planning = chat.extra.at("planning").clone();
        if !command && !bk_base::json::truthy(&planning) {
            return Ok(None);
        }
        let others = ["from", "agentOrigin", "reaction", "scheduleId", "taskId", "panelId", "workflowRunId", "proactiveCheck", "recipeEvent"];
        if options.at("author").filled("memberId").is_some() || others.iter().any(|key| options.truthy(key)) {
            if command {
                refuse!("Only the owner can use /plan in an interactive chat.");
            }
            return Ok(None);
        }
        let request = if command { js::trim(&PLAN.replace(text, "")).to_owned() } else { String::new() };
        let off = command && request.eq_ignore_ascii_case("off");
        if !off {
            self.assert_plans(ws, state, chat)?;
            if chat.extra.at("chatGoal").text("status") == Some("active") {
                refuse!("{ACTIVE_GOAL}");
            }
        }
        if command && (request.is_empty() || off) {
            if !options.list("attachments").is_empty() || !options.list("mentions").is_empty() || options.truthy("quote") {
                refuse!("Include your plan request with the attachment or quote.");
            }
            if let Some(chat) = state.chat_mut(id) {
                if off {
                    leave_plan(chat);
                    if chat.mode.as_deref() == Some("plan") {
                        chat.mode = Some("default".into());
                    }
                } else if !chat.extra.truthy("planning") {
                    chat.extra.put("planning", true);
                }
                let mut line = command_line(None, None, if off { "Plan mode is off." } else { "Plan mode is on. What would you like to plan?" });
                line.client_message_id = options.filled("clientMessageId").map(str::to_owned);
                chat.time = line.time.unwrap_or_else(now_ms);
                chat.messages.push(line);
            }
            return Ok(Some(json!({"kind": "command"})));
        }
        let previous = planning.as_str().and_then(|id| locate(chat, id)).map(|(_, surface)| surface);
        if planning.is_string() && previous.is_none() {
            refuse!("This plan is unavailable. Send /plan off to start over.");
        }
        Ok(Some(match previous {
            Some(surface) => json!({"kind": "revise", "source": reference(&surface)}),
            None => json!({"kind": "draft"}),
        }))
    }

    /// The plan's step begins with the turn, in the same write as its message.
    pub(crate) fn start_plan(&self, state: &mut State, id: &str, run: &str) {
        let step = state.run(run).map(|run| run.extra.at("planTurn").clone()).unwrap_or_default();
        let source = step.at("source");
        let surface = source.text("surfaceId").unwrap_or_default().to_owned();
        let Some(chat) = state.chat_mut(id) else { return };
        if step.text("kind") == Some("implement") {
            let mut accepted = source.clone();
            accepted.put("status", "active");
            chat.extra.put("acceptedPlan", accepted);
            chat.extra.shift_remove("planning");
            if chat.mode.as_deref() == Some("plan") {
                chat.mode = Some("default".into());
            }
            set_status(chat, &surface, "active", Some(source.at("revision")));
        } else {
            // It stays open when the first draft fails, also for messages that wait.
            chat.extra.put("planning", if surface.is_empty() { json!(true) } else { json!(surface) });
            if source.is_object() {
                set_status(chat, &surface, "revising", Some(source.at("revision")));
            }
        }
    }

    /// What the model is asked in a plan's step.
    pub(crate) fn plan_prompt(&self, ws: &Workspace, state: &State, chat: &Chat, run: &Run, prompt: &str) -> String {
        let step = run.extra.at("planTurn");
        let asked = PLAN.replace(prompt, "").into_owned();
        if step.text("kind") == Some("draft") || self.assert_plans(ws, state, chat).is_err() {
            return asked;
        }
        let Ok(text) = document(ws, &chat.id, step.at("source")) else { return asked };
        let instruction = if step.text("kind") == Some("implement") {
            "Implement only this accepted revision, including the person's edits. It replaces all earlier drafts. Normal tool approvals still apply."
        } else {
            "Revise the following saved draft using the person's feedback. Remain in plan mode. Do not implement it."
        };
        format!("{asked}\n\n{instruction}\n\n{text}")
    }

    /// Refuses a plan's step whose file or chat no longer holds it, before the model is asked.
    pub(crate) fn check_plan(&self, ws: &Workspace, turn: &Turn) -> Result<()> {
        let state = ws.read();
        let (Some(chat), Some(run)) = (state.chat(&turn.chat_id), state.run(&turn.run_id)) else { return Ok(()) };
        let step = run.extra.at("planTurn");
        if !step.is_object() {
            return Ok(());
        }
        self.assert_plans(ws, &state, chat)?;
        if step.text("kind") != Some("draft") {
            document(ws, &chat.id, step.at("source"))?;
        }
        Ok(())
    }

    /// Keeps the plan the bot wrote as a file and a card. Gives the words that go with it.
    pub(crate) fn finish_plan_draft(&self, ws: &Workspace, state: &mut State, turn: &Turn, bot: &str, text: &str) -> Result<String> {
        static FENCE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?is)^```(?:md|markdown)\s*\n(.*)\n```$").expect("a fixed pattern"));
        static TITLE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)^#[ \t]+\S").expect("a fixed pattern"));
        static SECTION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)^##[ \t]+\S").expect("a fixed pattern"));
        self.assert_plans(ws, state, rules::chat(state, &turn.chat_id)?)?;
        let raw = FENCE.replace(js::trim(text), "$1").into_owned();
        if raw.is_empty() || raw == bk_talk::silent_reply::SILENT {
            refuse!("No plan was returned. Try the request again.");
        }
        let start = TITLE.find(&raw).map(|found| found.start());
        let preface = start.map(|start| js::trim(&raw[..start])).unwrap_or_default();
        let sentences: Vec<&str> = preface.split_sentence_bounds().map(js::trim).filter(|sentence| !sentence.is_empty()).collect();
        let concise = start.is_some() && sentences.len() == 2 && js::len(preface) <= 600;
        let markdown = if concise { &raw[start.unwrap_or(0)..] } else { &raw };
        if start.is_none() && !SECTION.is_match(&raw) {
            refuse!("The reply did not include a Markdown plan. Try again with more detail.");
        }
        let source = state.run(&turn.run_id).map(|run| run.extra.at("planTurn").at("source").clone()).unwrap_or_default();
        let id = format!("plan_{}", uuid());
        let draft = Draft { chat: &turn.chat_id, bot, id: &id, revision: source.whole("revision").unwrap_or(0) + 1, markdown };
        let surface = write_draft(ws, state, &draft, None)?;
        if let Some(chat) = state.chat_mut(&turn.chat_id) {
            if let Some(earlier) = source.text("surfaceId") {
                set_status(chat, earlier, "superseded", Some(source.at("revision")));
            }
            chat.extra.put("planning", id);
        }
        let title = surface.at("hostPlan").text("title").unwrap_or_default().to_owned();
        if let Some(run) = state.run_mut(&turn.run_id) {
            run.extra.list_mut("a2uiSurfaces").push(surface);
        }
        Ok(if concise { sentences.join(" ") } else { format!("I drafted a plan for {title}. Read it or suggest changes before I start.") })
    }

    /// The plan's step is over: what came of it.
    pub(crate) fn settle_plan_turn(&self, state: &mut State, id: &str, run: &str) {
        settle_turn(state, id, run);
    }

    /// Refuses to try a plan's step again when the plan has moved on.
    pub(crate) fn check_plan_retry(&self, ws: &Workspace, state: &State, chat: &Chat, run: &Run) -> Result<()> {
        self.assert_plans(ws, state, chat)?;
        let step = run.extra.at("planTurn");
        let source = step.at("source");
        let planning = chat.extra.at("planning");
        let accepted = chat.extra.at("acceptedPlan");
        let matches = match step.text("kind") {
            Some("draft") => planning == &Value::Bool(true),
            Some("revise") => {
                planning == source.at("surfaceId")
                    && planning
                        .as_str()
                        .and_then(|id| locate(chat, id))
                        .is_some_and(|(_, surface)| surface.at("hostPlan").at("revision") == source.at("revision"))
            }
            Some("implement") => {
                !bk_base::json::truthy(planning)
                    && accepted.text("status") == Some("paused")
                    && ["surfaceId", "revision"].iter().all(|key| accepted.at(key) == source.at(key))
            }
            _ => false,
        };
        let busy = ws.active.has(&chat.id) || self.is_compacting(&chat.id) || chat.extra.at("chatGoal").text("status") == Some("active");
        if !matches || run.status == "Completed" || busy {
            refuse!("Review the latest plan before starting more work.");
        }
        Ok(())
    }

    /// What the person does with a plan's card: reads it, saves their own edit, accepts it, or asks
    /// for a change.
    pub fn plan_action(self: &Arc<Self>, ws: &Arc<Workspace>, id: &str, action: &Value, actor: &str) -> Result<(Value, Option<Sent>)> {
        let surface_id = action.text("surfaceId").unwrap_or_default();
        let button = action.text("sourceComponentId").unwrap_or_default();
        let context = action.at("context");
        let mut state = ws.write();
        let chat = rules::chat(&state, id)?.clone();
        let found = locate(&chat, surface_id);
        let known = ["read", "save", "accept", "change"].contains(&button) && action.text("name") == Some(&format!("plan_{button}"));
        // Not now, the apps' control on every card that waits (`bk_cards::dismiss`).
        let dismiss = action.text("name") == Some("dismiss");
        let Some((at, surface)) = found.filter(|_| actor == bk_core::OWNER && (known || dismiss)) else { refuse!("Choose a plan from your own chat.") };
        if dismiss {
            let draft = surface.at("hostPlan").text("status") == Some("draft") && chat.extra.text("planning") == Some(surface_id);
            let mut left = surface;
            if draft && let Some(chat) = state.chat_mut(id) {
                leave_plan(chat);
                if chat.mode.as_deref() == Some("plan") {
                    chat.mode = Some("default".into());
                }
                left = locate(chat, surface_id).map(|(_, surface)| surface).unwrap_or(left);
                left.put("state", "dismissed");
                replace(chat, at, surface_id, left.clone());
            }
            return Ok((json!({"ok": true, "route": "plan", "actionId": action.at("actionId"), "idempotent": !draft, "surface": left}), None));
        }
        self.assert_plans(ws, &state, &chat)?;
        let accepted_plan = chat.extra.at("acceptedPlan");
        let accepted = accepted_plan.text("surfaceId") == Some(surface_id) && accepted_plan.at("revision") == context.at("revision");
        let current = reference(&surface);
        const STALE: &str = "This plan changed. Open the latest draft and review it first.";
        if context.at("revision") != current.at("revision") && !(accepted && matches!(button, "read" | "save")) {
            refuse!("{STALE}");
        }
        let mut result = json!({"ok": true, "route": "plan", "actionId": action.at("actionId"), "idempotent": false, "surface": surface});
        let markdown = document(ws, id, if accepted { accepted_plan } else { &current })?;
        let bot = surface.text("ownerBotId").unwrap_or_default().to_owned();
        let draft = surface.at("hostPlan").text("status") == Some("draft") && chat.extra.text("planning") == Some(surface_id);
        let works = ws.active.has(id) || self.is_compacting(id);
        let goal = chat.extra.at("chatGoal").text("status") == Some("active");
        let busy = works || goal || accepted_plan.text("status") == Some("active");
        let editable = !busy && (draft || (accepted && !chat.extra.truthy("planning")));
        let shown = json!({"markdown": markdown, "revision": context.at("revision"), "accepted": accepted, "editable": editable});
        match button {
            "read" => {
                if accepted && context.at("revision") != current.at("revision") {
                    let mut plan = outline(&markdown)?;
                    plan.put("revision", context.at("revision").clone());
                    plan.put("status", accepted_plan.at("status").clone());
                    result.put("surface", make_surface(&bot, surface_id, &plan, None)?);
                }
                result.put("planDocument", shown);
                Ok((result, None))
            }
            "accept" if accepted => {
                result.put("idempotent", true);
                Ok((result, None))
            }
            "save" => {
                if busy {
                    refuse!("Wait for the current reply to finish before saving this draft.");
                }
                if !editable {
                    refuse!("{STALE}");
                }
                let next = action.at("dataModel").text("markdown").unwrap_or_default().to_owned();
                if next == markdown {
                    result.put("idempotent", true);
                    result.put("planDocument", shown);
                    return Ok((result, None));
                }
                // The card may be far up in the chat. An edit of an accepted plan is a new draft in
                // the latest page.
                let last = current.whole("revision").unwrap_or(0);
                let revision = if accepted { last.max(accepted_plan.whole("lastDraftRevision").unwrap_or(0)) } else { last } + 1;
                let new_id = if accepted { format!("plan_{}", uuid()) } else { surface_id.to_owned() };
                let draft = Draft { chat: id, bot: &bot, id: &new_id, revision, markdown: &next };
                let saved = write_draft(ws, &mut state, &draft, (!accepted).then_some(&surface))?;
                if let Some(chat) = state.chat_mut(id) {
                    if accepted {
                        let mut message = Message::new("assistant", "Plan draft saved.", now_ms());
                        message.bot_id = Some(bot);
                        message.extra.put("textFromCards", true);
                        message.extra.put("a2uiSurfaces", vec![saved.clone()]);
                        chat.time = message.time.unwrap_or_default();
                        chat.messages.push(message);
                    } else {
                        replace(chat, at, surface_id, saved.clone());
                    }
                    chat.extra.put("planning", new_id);
                }
                result.put("surface", saved);
                result.put("planDocument", json!({"markdown": next, "revision": revision, "accepted": false, "editable": true}));
                Ok((result, None))
            }
            _ => {
                if !draft {
                    refuse!("{STALE}");
                }
                if works {
                    refuse!("Wait for the current reply to finish before deciding.");
                }
                if goal {
                    refuse!("Pause the goal before continuing the plan.");
                }
                let feedback = context.text("feedback").map(js::trim).unwrap_or_default().to_owned();
                if button == "change" && feedback.is_empty() {
                    refuse!("Describe the change you want.");
                }
                let project = chat.extra.yes("projectChat");
                let there = if project { chat.bot_ids.iter().flatten().any(|held| *held == bot) } else { chat.bot_id == bot };
                if !there {
                    refuse!("This plan's bot is no longer in the chat.");
                }
                drop(state);
                let mut options = Map::new();
                if project {
                    options.put("agent", json!({"botId": bot}));
                }
                options.put("keepTitle", true);
                let accept = button == "accept";
                let text = if accept { "Implement the accepted plan.".to_owned() } else { format!("Change the plan: {feedback}") };
                let plan = json!({"kind": if accept { "implement" } else { "revise" }, "source": current});
                let sent = self.send_with(ws, id, &text, options, Inside { plan: Some(plan), ..Inside::default() })?;
                if let Some((_, surface)) = ws.read().chat(id).and_then(|chat| locate(chat, surface_id)) {
                    result.put("surface", surface);
                }
                Ok((result, Some(sent)))
            }
        }
    }
}
