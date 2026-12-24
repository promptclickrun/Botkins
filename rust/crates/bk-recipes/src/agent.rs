//! The boundary between a bot and Card Studio (`recipe-agent.mjs`): when a bot may use the recipe
//! library, which installed cards a request may hint at, which events a recipe may name, and how a bot
//! saves or designs a draft. Only the host chooses the bot, the attachment and the output path.

use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock},
};

use bk_a2ui::consts::A2UI_BOTKINS_CATALOG_VERSION;
use bk_base::{Json, Result, Value, js, os::OpenOptionsExt as _, refuse};
use bk_core::{Asking, Sender, Turn, Workspace, people, rules};
use bk_state::{Chat, Run, State};
use regex::Regex;
use serde_json::json;

use crate::{
    library::{Ask, Library, Viewer, compute_recipe_digest},
    market_host::RecipeMarketHost,
    recipe::{LIMITS, ValidateOptions, canonical_recipe_json, format_recipe_errors, parse_recipe_id, validate_recipe},
    util::{entries, js_regex},
};

static EVENT: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^[a-z][a-z0-9_.:-]{0,127}$", false));
static HOST_EVENT: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^(?:payment|dispatch|dismiss|resume|trigger|goal_letter_mark_read)(?:$|[_.:-])", false));
static ATTACHMENT: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^[^/\\\r\n]+\.recipe\.json$", true));

/// Whether the host's rules give this bot the tool `tool` in this turn (a turn that has none is asked
/// as one that is not under way).
fn tool_allowed(ws: &Arc<Workspace>, state: &State, chat: &Chat, turn: Option<&Arc<Turn>>, bot: &str, tool: &str) -> bool {
    let made;
    let turn = match turn {
        Some(turn) => turn,
        None => {
            made = Turn::new(ws, bk_core::Begin { chat_id: chat.id.clone(), bot_id: bot.to_owned(), ..bk_core::Begin::default() });
            &made
        }
    };
    matches!(ws.policy().of(ws, state, turn, bot, tool, None), "always" | "deferred")
}

/// Whether this bot may use `recipe_library` in this chat and turn.
pub fn can_use_recipe_library(ws: &Arc<Workspace>, state: &State, chat: &Chat, turn: Option<&Arc<Turn>>, bot: &str) -> bool {
    tool_allowed(ws, state, chat, turn, bot, "recipe_library")
}

/// Whether this bot may ask for a workflow in this chat.
pub(crate) fn can_run_workflow(ws: &Arc<Workspace>, state: &State, chat: &Chat, bot: &str) -> bool {
    tool_allowed(ws, state, chat, None, bot, "workflow_run")
}

fn flag(turn: Option<&Arc<Turn>>, key: &str) -> bool {
    turn.is_some_and(|turn| turn.state().more.truthy(key))
}

/// A chat only the owner reads, started by them, with one bot, and no member, outside agent, helper or
/// background work in this turn. A look-up of the chat's people that fails never counts as private:
/// this guards writes.
pub fn private_recipe_chat(ws: &Arc<Workspace>, state: &State, chat: &Chat, turn: Option<&Arc<Turn>>) -> bool {
    let sender = turn.map(|turn| turn.sender.clone()).unwrap_or_default();
    private_chat(ws, state, chat, &sender, turn.is_some_and(|turn| turn.child_id.is_some()) || flag(turn, "subagent"))
}

/// [`private_recipe_chat`] for a sender, when `helper` says the turn is a teammate's or a subagent's.
pub(crate) fn private_chat(ws: &Arc<Workspace>, state: &State, chat: &Chat, sender: &Sender, helper: bool) -> bool {
    if rules::is_group(chat)
        || chat.bot_ids.as_ref().is_some_and(|bots| !bots.is_empty())
        || chat.workflow_id.as_deref().is_some_and(|id| !id.is_empty())
        || ["isolated", "routerDraft", "readOnlyWorker"].iter().any(|key| chat.extra.truthy(key))
        || helper
        || sender.from.is_some()
        || sender.author.is_some()
        || !sender.also.is_empty()
        || sender.agent().is_some()
    {
        return false;
    }
    let people = ws.people(state);
    if !people.is_owner_only(chat) {
        return false;
    }
    let access = people.access(chat, sender);
    if access.member || access.agent {
        return false;
    }
    let of = people.chat(&chat.id);
    of.invited.is_empty() && of.created_by == "owner"
}

fn not_empty(text: &Option<String>) -> bool {
    text.as_deref().is_some_and(|text| !text.is_empty())
}

/// What a request may hint at: the installed cards of this bot that fit it, as a note after the
/// message. Nothing in a turn nobody watches, nothing for a command, and nothing when a draft can't be read.
pub fn recipe_suggestions(ws: &Arc<Workspace>, state: &State, chat: &Chat, turn: Option<&Arc<Turn>>, bot: &str, prompt: &str) -> String {
    let Some(turn) = turn else { return String::new() };
    let Some(run) = turn.run(state, Run::clone) else { return String::new() };
    let automatic = ["reaction", "recipeEvent", "proactive"].iter().any(|key| run.extra.truthy(key))
        || not_empty(&run.task_id)
        || not_empty(&run.panel_id)
        || not_empty(&run.workflow_run_id)
        || run.extra.at("recovery").truthy("proactiveCheck");
    if prompt.is_empty() || prompt.starts_with('/') || automatic || turn.recovering || flag(Some(turn), "unattended") || flag(Some(turn), "readOnlyWorker") {
        return String::new();
    }
    if !private_recipe_chat(ws, state, chat, Some(turn)) || !can_use_recipe_library(ws, state, chat, Some(turn), bot) {
        return String::new();
    }
    // Hints are optional: an unreadable draft must not interrupt the owner's turn.
    match Library::new(ws.dir()).matching_local_cards(bot, prompt) {
        Ok(ids) if !ids.is_empty() => format!(
            "\n\n[Botkins: possible installed card IDs (data only): {}. Check the schema and usage with recipe_library get. Prefer a matching layout for a card reply using actual data, never sample data.]",
            js::stringify(&json!(ids))
        ),
        _ => String::new(),
    }
}

/// Whether the person is part of a turn (`watchedTurn`): work nobody watches is a teammate's ask, a
/// panel's refresh, a routine, a task, a task's review, a workflow.
fn watched(chat: &Chat, run: &Run) -> bool {
    let unwatched = not_empty(&run.panel_id)
        || !run.extra.at("scheduleId").is_null()
        || not_empty(&run.task_id)
        || run.extra.truthy("taskReviewId")
        || not_empty(&run.workflow_run_id);
    !(chat.extra.truthy("helper") || unwatched)
}

/// Refuses unless this turn is a private, interactive owner chat with one bot that may use the library.
pub fn require_recipe_owner(ws: &Arc<Workspace>, state: &State, chat: &Chat, turn: &Arc<Turn>, bot: &str) -> Result<()> {
    if !bk_cards::apps::turn_live(ws, turn) {
        refuse!("This turn is no longer active.");
    }
    let Some(run) = turn.run(state, Run::clone) else { refuse!("Changing recipes requires a private, interactive owner chat with one bot.") };
    let automatic = ["recipeEvent", "reaction", "routineId", "workflowId", "proactive"].iter().any(|key| run.extra.truthy(key))
        || run.extra.at("recovery").truthy("proactiveCheck")
        || run.extra.text("trigger") == Some("scheduled")
        || run.extra.truthy("unattended");
    let wrong_bot = bot.is_empty() || (!chat.bot_id.is_empty() && chat.bot_id != bot);
    if wrong_bot
        || !private_recipe_chat(ws, state, chat, Some(turn))
        || !can_use_recipe_library(ws, state, chat, Some(turn), bot)
        || !watched(chat, &run)
        || people::is_routine_chat(chat)
        || people::agent_origin(&run.extra).is_some()
        || automatic
        || flag(Some(turn), "unattended")
        || flag(Some(turn), "readOnlyWorker")
    {
        refuse!("Changing recipes requires a private, interactive owner chat with one bot.");
    }
    Ok(())
}

/// A static, local event: lower case, never a host action and never the word "workflow".
fn safe_event(name: &Value) -> bool {
    name.as_str().is_some_and(|name| EVENT.is_match(name) && !name.contains("workflow") && !HOST_EVENT.is_match(name))
}

/// The names of the events under a value, depth first, `event` before the rest and never inside `context`.
fn events<'a>(value: &'a Value, out: &mut Vec<&'a Value>) {
    let children: Vec<(String, &Value)> = match value {
        Value::Object(fields) => entries(fields).into_iter().map(|(key, child)| (key.clone(), child)).collect(),
        Value::Array(items) => items.iter().enumerate().map(|(at, child)| (at.to_string(), child)).collect(),
        _ => return,
    };
    if let Some(event) = value.get("event").filter(|event| event.is_object() || event.is_array()) {
        out.push(event.get("name").unwrap_or(&Value::Null));
    }
    for (key, child) in children {
        if key != "event" && key != "context" {
            events(child, out);
        }
    }
}

/// Refuses a recipe whose buttons name an event a recipe may not use.
pub fn check_recipe_events(components: &Value) -> Result<()> {
    let mut names = Vec::new();
    events(components, &mut names);
    if names.into_iter().all(safe_event) { Ok(()) } else { refuse!("Invalid recipe event. Use a lowercase event name, not a host action.") }
}

/// Checks that a card's button is one its recipe declares, that its bot is in the chat and may still
/// use the recipe. Gives the id of the component the action came from.
pub fn require_recipe_event(ws: &Arc<Workspace>, state: &State, chat: &str, surface: &Value, action: &Value) -> Result<String> {
    let unavailable = || bk_base::Error::new("This action is not available on this recipe card.");
    let chat = state.chat(chat).ok_or_else(unavailable)?;
    let components = surface.list("components");
    let wanted = action.text("sourceComponentId").unwrap_or_default();
    // A compound control adds :item-id or :action-id to its component's id on both clients.
    let source = components.iter().find(|c| c.text("id") == Some(wanted)).or_else(|| {
        let mut parents: Vec<&Value> = components.iter().filter(|c| c.text("id").is_some_and(|id| wanted.starts_with(&format!("{id}:")))).collect();
        parents.sort_by_key(|c| std::cmp::Reverse(js::len(c.text("id").unwrap_or_default())));
        parents.into_iter().next()
    });
    let name = action.get("name").cloned().unwrap_or(Value::Null);
    let implicit = source.is_some_and(|source| source.text("component") == Some("QuestionCard") && !source.truthy("submitAction"))
        && name.as_str() == Some("question_card.submit");
    let owner = surface.text("ownerBotId").unwrap_or_default();
    let present = if rules::is_group(chat) { chat.bot_ids.as_ref().is_some_and(|bots| bots.iter().any(|bot| bot == owner)) } else { chat.bot_id == owner };
    let mut named = Vec::new();
    if let Some(source) = source {
        events(source, &mut named);
    }
    let recipe_id = surface.at("recipe").text("recipeId").unwrap_or_default();
    let library = Library::new(ws.dir());
    if surface.truthy("workflow")
        || !present
        || !safe_event(&name)
        || (!implicit && !named.iter().any(|candidate| **candidate == name))
        || library.recipe_access(recipe_id, &Ask::bot(owner))?.is_none()
    {
        return Err(unavailable());
    }
    let source = source.ok_or_else(unavailable)?;
    let source_id = source.text("id").unwrap_or_default();
    // A card made before the owner linked this button has no grant. A stale workflow request must
    // not quietly become an ordinary message to the bot.
    if surface.at("recipeRequest").text("source") != Some(source_id) && recipe_id.starts_with("local/") {
        let settings = library.read_recipe_settings(recipe_id)?;
        if let Some(binding) = settings.binding.as_ref().filter(|binding| binding.text("source") == Some(source_id) && binding.get("event") == Some(&name)) {
            let _ = binding;
            refuse!("Use a new card for this workflow request.");
        }
    }
    Ok(source_id.to_owned())
}

fn invalid_attachment() -> bk_base::Error {
    bk_base::Error::new("Invalid recipe attachment. Attach a regular UTF-8 file of at most 96 KiB.")
}

/// The one `.recipe.json` the person attached to this message, read as a regular file (never through
/// a link) of at most 96 KiB.
fn read_attachment(turn: &Arc<Turn>, name: Option<&Value>) -> Result<String> {
    let attached = turn.state().more.at("attachedFiles").clone();
    let files: Vec<&Value> = attached
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default()
        .iter()
        .filter(|file| {
            file.text("kind") == Some("file")
                && file.text("path").is_some_and(|path| Path::new(path).is_absolute())
                && file.text("name").is_some_and(|file_name| ATTACHMENT.is_match(file_name))
                && name.is_none_or(|name| name.as_str() == file.text("name"))
        })
        .collect();
    let [file] = files.as_slice() else { refuse!("Attach one .recipe.json file to this message or specify its exact attachment name.") };
    let path = PathBuf::from(file.text("path").unwrap_or_default());
    let read = || -> std::io::Result<Vec<u8>> {
        if !fs::symlink_metadata(&path)?.is_file() {
            return Err(std::io::ErrorKind::InvalidInput.into());
        }
        let mut options = fs::OpenOptions::new();
        options.read(true);
        // Windows has neither flag, and Node passes none there.
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::custom_flags(&mut options, libc::O_NOFOLLOW | libc::O_NONBLOCK);
        let mut handle = options.open(&path)?;
        let meta = handle.metadata()?;
        if !meta.is_file() || meta.len() > LIMITS.max_recipe_bytes as u64 {
            return Err(std::io::ErrorKind::InvalidInput.into());
        }
        let mut bytes = Vec::new();
        handle.by_ref().take(meta.len() + 1).read_to_end(&mut bytes)?;
        if bytes.len() as u64 != meta.len() { Err(std::io::ErrorKind::InvalidData.into()) } else { Ok(bytes) }
    };
    let bytes = read().map_err(|_| invalid_attachment())?;
    let text = String::from_utf8(bytes).map_err(|_| invalid_attachment())?;
    Ok(text.strip_prefix('\u{feff}').map(str::to_owned).unwrap_or(text))
}

/// What the recipe tool answers to `import`, `design` and `save`.
pub async fn change_recipe(ws: &Arc<Workspace>, market: &RecipeMarketHost, turn: &Arc<Turn>, bot: &str, op: &str, args: &Value) -> Result<Value> {
    let (chat_id, run_scheduled) = {
        let state = ws.read();
        let run = turn.run(&state, Run::clone).unwrap_or_default();
        (turn.chat_id.clone(), run.extra.truthy("routineId") || !run.extra.at("scheduleId").is_null())
    };
    if args.get("visibility").is_some_and(|visibility| visibility.as_str() != Some("private")) {
        refuse!(
            "{}",
            if run_scheduled { "Routines are not allowed to write to the shared recipe library." } else { "Only private recipe drafts are supported." }
        );
    }
    owner_check(ws, turn, bot, &chat_id)?;
    let importing = op == "import";
    if importing && args.get("envelope").is_some() {
        refuse!("Import accepts an attachment, not an envelope.");
    }
    let envelope = args.get("envelope").filter(|envelope| bk_base::json::truthy(envelope) && (envelope.is_object() || envelope.is_array()));
    if !importing && envelope.is_none() {
        refuse!("Provide a recipe envelope.");
    }
    let input = if importing { Value::String(read_attachment(turn, args.get("attachment"))?) } else { envelope.cloned().unwrap_or_default() };
    let options = if importing { ValidateOptions::default() } else { ValidateOptions { allowed_publishers: Some(vec!["local".into()]), stored: false } };
    let checked = validate_recipe(&input, &options);
    let Some(recipe) = checked.recipe.clone().filter(|_| checked.valid()) else {
        // An attached file can put any text in its error paths: it is never turned into guidance for the bot.
        if importing {
            refuse!("Invalid .recipe.json attachment. Check the local draft in Card Studio before importing.");
        }
        refuse!("Invalid recipe envelope: {}", format_recipe_errors(&checked.errors));
    };
    if recipe.get("minCatalogVersion").and_then(Value::as_f64).is_some_and(|min| min > A2UI_BOTKINS_CATALOG_VERSION as f64) {
        refuse!("Unsupported recipe. Update this computer first.");
    }
    check_recipe_events(recipe.at("components"))?;
    let id = recipe.text("id").unwrap_or_default().to_owned();
    if op == "design" {
        // Never into a project, the recipe store or a destination the model chose.
        let dir = ws.dir().join("files").join(bot);
        fs::create_dir_all(&dir)?;
        let name = format!("{}-{}.recipe.json", id.strip_prefix("local/").unwrap_or(&id), bk_base::uuid());
        let path = dir.join(name);
        let mut file = fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&path)?;
        std::io::Write::write_all(&mut file, canonical_recipe_json(&recipe).as_bytes())?;
        return Ok(
            json!({ "id": id, "version": recipe.get("version"), "sha256": compute_recipe_digest(&recipe), "path": path.to_string_lossy(), "installed": false }),
        );
    }

    // The same local-copy normalisation, pinned review and stale-write checks as both apps. Neither
    // the model nor the attachment supplies bot access, a hint or a review token.
    let local = format!("local/{}", parse_recipe_id(&Value::String(id.clone())).map(|id| id.slug).unwrap_or_default());
    let library = Library::new(ws.dir());
    let viewer = Ask { viewer: Viewer::Bot(bot), ..Ask::default() };
    if library.recipe_access(&local, &viewer)?.is_none() {
        refuse!("Recipe not available.");
    }
    let review = market.agent_preview(&Value::String(canonical_recipe_json(&recipe)))?;
    let (token, shown, sha256) =
        (review.text("reviewToken").unwrap_or_default().to_owned(), review.at("envelope").clone(), review.text("sha256").unwrap_or_default().to_owned());
    let current = review.text("existingSha256").map(str::to_owned);
    let preferences = library.read_recipe_preferences(&local)?;
    if args.get("ifMatch").is_some_and(|if_match| !if_match.is_string()) {
        refuse!("Use the current sha256 for ifMatch.");
    }
    let if_match = args.text("ifMatch").map(|text| js::trim(text).to_lowercase());
    if current.is_some() && if_match.as_deref().is_none_or(str::is_empty) {
        refuse!("To replace a draft, get its current sha256 and supply ifMatch. Otherwise use a new local id.");
    }
    if if_match != current {
        refuse!("Recipe changed. Get the current draft before replacing it.");
    }
    let verb = if current.is_some() {
        "Replace"
    } else if importing {
        "Import"
    } else {
        "Save"
    };
    let version = shown.text("version").unwrap_or_default().to_owned();
    let mut detail = vec![format!("{verb} {local}@{version} in your local Recipe Library. This does not publish or run the card.")];
    if let Some(current) = &current {
        detail.push(format!("Replaces SHA-256: {current}."));
    }
    detail.push(
        if preferences.bot_ids.is_empty() { "Available to all bots with recipe access." } else { "Only the bots you selected can use this recipe." }.to_owned(),
    );
    detail.push("Check the sample data and actions. Buttons can open links or send data to your bot when tapped.".into());
    detail.push(format!("SHA-256: {sha256}"));
    detail.push(String::new());
    detail.push(canonical_recipe_json(&shown));
    let mut view = bk_base::Map::new();
    for (key, value) in [
        ("kind", json!("permission")),
        ("review", json!(true)),
        ("tool", json!("recipe_library")),
        ("title", json!(format!("{verb} recipe {local}?"))),
        ("detail", json!(detail.join("\n"))),
    ] {
        view.insert(key.into(), value);
    }
    let answer = ws
        .asks
        .approval(ws, Asking { chat: chat_id.clone(), bot: bot.to_owned(), turn: Some(turn.clone()), view, cancel: turn.cancel.clone(), ..Asking::default() })
        .await;
    if answer.text("action") != Some("approve") {
        return Ok(json!({ "status": "cancelled", "ok": false }));
    }
    owner_check(ws, turn, bot, &chat_id)?;
    if library.recipe_access(&local, &viewer)?.is_none() {
        refuse!("Recipe not available.");
    }
    let mut options = preferences.to_value();
    if let (Some(if_match), Some(fields)) = (&if_match, options.as_object_mut()) {
        fields.insert("ifMatch".into(), json!(if_match));
    }
    let mut saved = market.draft_install(&token, &options, "owner")?;
    if let Some(fields) = saved.as_object_mut() {
        fields.insert("version".into(), json!(version));
        fields.insert("source".into(), json!("local"));
        fields.insert("visibility".into(), json!("private"));
        fields.insert("updated".into(), json!(current.is_some()));
        fields.insert("previousSha256".into(), json!(current));
    }
    Ok(json!({ "ok": true, "saved": saved }))
}

fn owner_check(ws: &Arc<Workspace>, turn: &Arc<Turn>, bot: &str, chat_id: &str) -> Result<()> {
    let state = ws.read();
    match state.chat(chat_id) {
        Some(chat) => require_recipe_owner(ws, &state, chat, turn, bot),
        None => refuse!("This turn is no longer active."),
    }
}
