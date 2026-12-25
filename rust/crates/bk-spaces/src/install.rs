//! Puts spaces and the board in the host: the calls the apps make, what they show, the board's tools, the part of a bot's prompt that
//! names a space, and the half of the link that asks the spaces for records ([`LinkHost`]).
//!
//! Follows the handlers of `desktop/desktop/runtime.mjs` from `boardAct` to `spaces.exportSnapshot`. A call made by this computer's own
//! window (no device) also does the link's part, through [`Hooks`]; a device's call arrives with its person and the link has done its
//! part already.

use std::{collections::HashMap, sync::Arc};

use bk_base::{Error, Json, JsonMut, Result, Value, js, json, json::truthy, now_ms};
use bk_core::{Call, Feature, Registry, Sending, Workspace};
use bk_state::State;
use bk_team::spaces::SpacesHost;

use crate::{
    board::{PostOpts, get_feed_brief, person_of},
    goal_workspaces as goals,
    hooks::{Alone, Hooks, Returning},
    spaces::{OWNER, Spaces, ensure, migrate_spaces},
    tools::BoardTools,
};

/// Puts spaces and the board in the host with nothing of the link, the proactive helper or the upkeep of the Feed.
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry) -> Arc<Spaces> {
    install_with(ws, registry, Arc::new(Alone), false)
}

/// Puts spaces and the board in the host. `link` is whether the link decides who may open a space; `hooks` is what the other parts
/// answer.
pub fn install_with(ws: &Arc<Workspace>, registry: &mut Registry, hooks: Arc<dyn Hooks>, link: bool) -> Arc<Spaces> {
    let me = Spaces::new(ws, hooks, link);
    ws.services.put(me.clone());
    ws.add_feature(Arc::new(SpacesFeature { spaces: me.clone() }));
    register(&me, registry);
    registry.tools(Arc::new(BoardTools { spaces: me.clone() }));
    registry.show("board", &["board"], |ws, state| {
        let items = state.key("board").as_array().cloned().unwrap_or_default();
        Value::Array(crate::board::snapshot_items(ws.dir(), &items))
    });
    registry.show("feedBrief", &["feedBriefs"], |_, state| get_feed_brief(state, OWNER));
    let held = me.clone();
    registry.show("feedBriefRevision", &["feedBriefs"], move |_, _| Value::from(held.feed_brief_revision()));
    let held = me.clone();
    registry.show("spaces", &["spaces", "panels", "board"], move |_, state| held.part(state));
    let held = me.clone();
    registry.says("space", move |prompting| held.context(prompting.ws, prompting.state, prompting.chat));
    registry.adds("goalLeads", goal_leads);
    me
}

/// The goals the owner's own request seems to confirm, to offer once: nobody else reads the chat, and a person wrote.
fn goal_leads(sending: &Sending) -> String {
    let (ws, turn) = (sending.ws, sending.turn);
    let wanted = {
        let state = ws.read();
        let asked = |run: &bk_state::Run| run.panel_id.is_none() && !["planTurn", "scheduleId", "taskId"].iter().any(|key| truthy(&run.field(key)));
        turn.run(&state, asked).unwrap_or(false) && turn.see(&state, |chat| ws.people(&state).is_owner_only(chat))
    };
    if !wanted {
        return String::new();
    }
    let now = now_ms();
    let leads = goals::find_matching_goal_leads(ws.dir(), sending.bot, sending.request, now, 2, false).unwrap_or_default();
    for lead in &leads {
        // One that can't be marked is offered all the same.
        let _ = goals::mark_goal_lead_offered(ws.dir(), sending.bot, lead.text("id").unwrap_or_default(), now);
    }
    match goals::format_goal_leads_prompt_section(&leads) {
        section if section.is_empty() => section,
        section => format!("\n\n{section}"),
    }
}

/// What spaces and the board do when the state opens and when a bot goes.
struct SpacesFeature {
    spaces: Arc<Spaces>,
}

impl Feature for SpacesFeature {
    fn migrate(&self, state: &mut State) {
        migrate_spaces(state);
        if !state.key("board").is_array() {
            *state.key_mut("board") = Value::Array(Vec::new());
        }
        if !state.key("feedBriefs").is_object() {
            *state.key_mut("feedBriefs") = json!({});
        }
    }

    fn bot_goes(&self, ws: &Arc<Workspace>, state: &mut State, bot: &str) {
        if let Err(error) = self.spaces.remove_bot_cards(ws, state, bot) {
            tracing::error!("A bot's goal folders: {error}");
        }
    }
}

fn person(call: &Call) -> &str {
    &call.caller.person
}

/// The text of an argument that a goal call hands to the file, as `String(value ?? "")`.
fn text_or_empty(call: &Call, at: usize) -> String {
    match call.args.0.get(at) {
        None | Some(Value::Null) => String::new(),
        Some(value) => js::string(value),
    }
}

/// "Let's do it" on an idea that offers a learned skill to every bot shares it, before the card is closed.
fn share_learned(spaces: &Spaces, ws: &Arc<Workspace>, id: &str, person: &str) -> Result<()> {
    let skill = {
        let state = ws.read();
        let item = crate::board::item(&state, id)?;
        let space = bk_routines::outside::Spaces::of(&*spaces.rules, &state, &item);
        spaces.rules.need(&space, person, "change")?;
        // Only the owner: the action itself says so to anyone else.
        let offered = item.text("kind") == Some("idea") && item.truthy("promote") && (person.is_empty() || person == OWNER);
        offered.then(|| item.at("promote").clone())
    };
    match skill {
        Some(skill) => spaces.hooks.promote(ws, &skill),
        None => Ok(()),
    }
}

/// A retired idea that is opened again: what takes long of it is done before the state is taken.
fn returning(spaces: &Spaces, ws: &Workspace, id: &str, person: &str) -> Result<Option<Box<dyn Returning>>> {
    let state = ws.snapshot();
    let item = crate::board::item(&state, id)?;
    let space = bk_routines::outside::Spaces::of(&*spaces.rules, &state, &item);
    spaces.rules.need(&space, person, "change")?;
    if item.text("status") != Some("retired") {
        return Ok(None);
    }
    spaces.hooks.returning(&state, id, now_ms(), Some(person)).map(Some)
}

fn register(me: &Arc<Spaces>, registry: &mut Registry) {
    // ── the board ──
    let spaces = me.clone();
    registry.answer("boardAct", move |call| {
        let id = call.args.string(0);
        if call.args.string(1) == "yes" {
            share_learned(&spaces, &call.ws, &id, person(call))?;
        }
        let mut returning = if call.args.string(1) == "reopen" { returning(&spaces, &call.ws, &id, person(call))? } else { None };
        let mut state = call.ws.write();
        let item = crate::board::item(&state, &id)?;
        let space = bk_routines::outside::Spaces::of(&*spaces.rules, &state, &item);
        spaces.rules.need(&space, person(call), "change")?;
        if let Some(returning) = &mut returning
            && returning.make(&mut state)?
        {
            return Ok(Value::Null);
        }
        let made = spaces.act(&call.ws, &mut state, &id, &call.args.string(1), call.args.at(2), Some(person(call)))?;
        Ok(made.map_or(Value::Null, Value::from))
    });
    registry.answer("feedBrief", |call| Ok(get_feed_brief(&call.ws.read(), &person_of(&Value::from(person(call))))));
    let spaces = me.clone();
    registry.answer("setFeedBrief", move |call| {
        let mut state = call.ws.write();
        spaces.set_feed_brief(&call.ws, &mut state, call.args.at(0), person(call))
    });
    let spaces = me.clone();
    registry.work("goalCreate", move |call| spaces.create_goal(&mut call.ws.write(), call.args.options(0), person(call)));
    let spaces = me.clone();
    registry.work("goalRead", move |call| spaces.read_goal(&call.ws, &call.ws.read(), &call.args.string(0), person(call), call.args.options(1)));
    let spaces = me.clone();
    registry.work("goalProgressAdd", move |call| {
        let mut state = call.ws.write();
        spaces.add_goal_progress(&call.ws, &mut state, &call.args.string(0), call.args.options(1), person(call))
    });
    let spaces = me.clone();
    registry.work("goalDocSave", move |call| {
        let mut state = call.ws.write();
        spaces.update_goal_doc(&call.ws, &mut state, &call.args.string(0), &text_or_empty(call, 1), person(call))
    });
    let spaces = me.clone();
    registry.work("goalNoteSave", move |call| {
        let mut state = call.ws.write();
        spaces.save_goal_note(&call.ws, &mut state, &call.args.string(0), &call.args.string(1), &text_or_empty(call, 2), person(call))
    });
    let spaces = me.clone();
    registry.work("goalLetterRead", move |call| {
        let read = call.args.0.get(2).is_none_or(truthy);
        spaces.mark_goal_letter_read(&call.ws, &call.ws.read(), &call.args.string(0), &call.args.string(1), read, person(call))
    });
    let spaces = me.clone();
    registry.work("goalLeads", move |call| {
        let bot = call.args.at(0).as_str().filter(|bot| !bot.is_empty());
        let leads = spaces.list_goal_leads(&call.ws, &call.ws.read(), bot, person(call), truthy(call.args.at(1)))?;
        Ok(Value::Array(leads))
    });
    let spaces = me.clone();
    registry.work("goalLeadRespond", move |call| {
        let mut state = call.ws.write();
        spaces.respond_goal_lead(&call.ws, &mut state, &call.args.string(0), &call.args.string(1), &call.args.string(2), call.args.options(3), person(call))
    });

    // ── spaces ──
    let spaces = me.clone();
    registry.answer("spaces.read", move |call| {
        let answer = {
            let mut state = call.ws.write();
            spaces.read(&call.ws, &mut state, &call.args.string(0), person(call))?
        };
        Ok(if call.caller.is_local() { spaces.hooks.space_content(&call.ws, answer) } else { answer })
    });
    let spaces = me.clone();
    registry.answer("spaces.create", move |call| {
        let id = spaces.create(&mut call.ws.write(), call.args.options(0), person(call))?;
        if call.caller.is_local() {
            spaces.hooks.space_made(&call.ws, &id);
        }
        Ok(Value::from(id))
    });
    let spaces = me.clone();
    registry.answer("spaces.rename", move |call| {
        spaces.rename(&mut call.ws.write(), &call.args.string(0), call.args.at(1), person(call))?;
        Ok(Value::Null)
    });
    let spaces = me.clone();
    registry.call("spaces.remove", move |call: Call| {
        let spaces = spaces.clone();
        async move {
            let id = call.args.string(0);
            spaces.remove(&call.ws, &id, person(&call)).await?;
            if call.caller.is_local() {
                spaces.hooks.space_removed(&call.ws, &id);
            }
            Ok(Value::Null)
        }
    });
    let spaces = me.clone();
    registry.answer("spaces.setProject", move |call| {
        spaces.set_project(&mut call.ws.write(), &call.args.string(0), call.args.at(1), person(call))?;
        Ok(Value::Null)
    });
    let spaces = me.clone();
    registry.answer("spaces.setPanelProject", move |call| {
        spaces.set_panel_project(&mut call.ws.write(), &call.args.string(0), call.args.at(1), person(call))?;
        Ok(Value::Null)
    });
    let spaces = me.clone();
    registry.answer("spaces.newPanel", move |call| {
        let (answer, text) = spaces.new_panel(&mut call.ws.write(), call.args.options(0), person(call))?;
        spaces.send_first(&call.ws, answer.text("chatId").unwrap_or_default(), &text, person(call));
        Ok(answer)
    });
    let spaces = me.clone();
    registry.answer("spaces.ask", move |call| {
        let (answer, text) = spaces.ask(&mut call.ws.write(), call.args.options(0), person(call))?;
        spaces.send_first(&call.ws, answer.text("chatId").unwrap_or_default(), &text, person(call));
        Ok(answer)
    });
    let spaces = me.clone();
    registry.answer("spaces.movePanel", move |call| {
        let result = spaces.move_panel(&mut call.ws.write(), &call.args.string(0), call.args.options(1), person(call))?;
        if call.caller.is_local()
            && let Some(id) = result.text("id")
            && call.args.options(1).yes("standalone")
        {
            spaces.hooks.space_inherited(&call.ws, call.args.options(1).text("spaceId").unwrap_or_default(), id);
        }
        Ok(result)
    });
    let spaces = me.clone();
    registry.answer("spaces.patchState", move |call| {
        spaces.patch_state(&mut call.ws.write(), &call.args.string(0), call.args.at(1), call.args.at(2), person(call))
    });
    let spaces = me.clone();
    registry.answer("spaces.note", move |call| spaces.note(&mut call.ws.write(), &call.args.string(0), call.args.at(1), person(call)).map(Value::from));
    let spaces = me.clone();
    registry.answer("spaces.removeNote", move |call| {
        spaces.remove_note(&mut call.ws.write(), &call.args.string(0), &call.args.string(1), person(call))?;
        Ok(Value::Null)
    });
    let spaces = me.clone();
    registry.work("spaces.dbQuery", move |call| {
        let params = call.args.0.get(2).filter(|params| !params.is_null());
        spaces.db_query(&call.ws, &mut call.ws.write(), &call.args.string(0), &call.args.string(1), params, person(call))
    });
    let spaces = me.clone();
    registry.work("spaces.dbExec", move |call| {
        let params = call.args.0.get(2).filter(|params| !params.is_null());
        spaces.db_exec(&call.ws, &mut call.ws.write(), &call.args.string(0), &call.args.string(1), params, person(call))
    });
    let spaces = me.clone();
    registry.work("spaces.versions", move |call| spaces.versions(&call.ws, &mut call.ws.write(), &call.args.string(0), person(call)));
    let spaces = me.clone();
    registry.work("spaces.rollback", move |call| spaces.rollback(&call.ws, &mut call.ws.write(), &call.args.string(0), &call.args.string(1), person(call)));
    let spaces = me.clone();
    registry.work("spaces.exportSnapshot", move |call| spaces.export_snapshot(&call.ws, &mut call.ws.write(), &call.args.string(0), person(call)));
}

impl Spaces {
    /// Puts a card on the Feed, Ideas or Goals for a routine's delivery (`ws.board.post`). Gives its id. `extra` is
    /// `{fetchedUrls, person, isMember}`.
    pub fn post_card(&self, state: &mut State, bot: &str, card: &Value, space: Option<&str>, extra: &Value) -> Result<String> {
        let ws = self.ws.upgrade().ok_or_else(|| Error::new("Botkins is closing"))?;
        let item = self.post(&ws, state, bot, card, space, &PostOpts::from_extra(extra))?;
        Ok(item.text("id").unwrap_or_default().to_owned())
    }

    /// Sets what a posted card carries (`Object.assign(item, fields)`).
    pub fn mark_card(&self, state: &mut State, card: &str, fields: &Value) {
        if let Some(item) = crate::spaces::board_mut(state).iter_mut().find(|item| item.text("id") == Some(card)) {
            for (key, value) in fields.as_object().into_iter().flatten() {
                item.put(key, value.clone());
            }
        }
    }

    /// The person's Feed Brief as the text a prompt shows.
    pub fn feed_brief_text(&self, state: &State, person: &str) -> String {
        get_feed_brief(state, &person_of(&Value::from(person))).text("text").unwrap_or_default().to_owned()
    }

    /// A person's four built-in spaces, made when they are not there, by their ids (for the link).
    pub fn builtin_ids(&self, state: &mut State, person: &str) -> Value {
        let made = ensure(state, person);
        Value::Object(made.as_object().into_iter().flatten().map(|(key, space)| (key.clone(), space.at("id").clone())).collect())
    }
}

/// Called with a space id when the person shares it.
type ShareHook = Box<dyn FnMut(&str) + Send>;
/// Called when sharing changed and the link should look again.
type ChangeHook = Box<dyn FnMut() + Send>;

/// The link's half of what it asks the spaces: their records, the team, and a person's built-in spaces. The wirer gives the relay in
/// use, and what to do when sharing changes.
pub struct LinkHost {
    ws: Arc<Workspace>,
    spaces: Arc<Spaces>,
    relay: bk_team::spaces::Relay,
    server_id: Option<String>,
    on_share: Option<ShareHook>,
    on_change: Option<ChangeHook>,
    leaving: std::collections::HashSet<String>,
}

impl LinkHost {
    /// The host a link's [`bk_team::spaces::Spaces`] runs against.
    pub fn new(ws: &Arc<Workspace>, spaces: &Arc<Spaces>, relay: bk_team::spaces::Relay, server_id: Option<String>) -> Self {
        Self { ws: ws.clone(), spaces: spaces.clone(), relay, server_id, on_share: None, on_change: None, leaving: Default::default() }
    }

    /// What to do when a space's sharing changed.
    pub fn on_share(mut self, then: impl FnMut(&str) + Send + 'static) -> Self {
        self.on_share = Some(Box::new(then));
        self
    }

    /// What to do when who is here changed.
    pub fn on_change(mut self, then: impl FnMut() + Send + 'static) -> Self {
        self.on_change = Some(Box::new(then));
        self
    }

    /// The spaces whose sheet says "Taking the link back…".
    pub fn leaving(mut self, spaces: std::collections::HashSet<String>) -> Self {
        self.leaving = spaces;
        self
    }
}

impl SpacesHost for LinkHost {
    fn records(&self) -> Option<Vec<Value>> {
        self.spaces.part(&self.ws.read()).as_array().cloned()
    }

    fn team(&self) -> Value {
        (*self.ws.team()).clone()
    }

    fn set_team(&mut self, team: Value) {
        self.ws.set_team(team);
    }

    fn names(&self) -> HashMap<String, String> {
        let team = self.ws.team();
        let mut names: HashMap<String, String> = HashMap::new();
        names.insert(OWNER.to_owned(), js::string(self.spaces.rules.named(OWNER).at("name")));
        for member in team.list("members") {
            if let (Some(id), Some(name)) = (member.text("id"), member.filled("name")) {
                names.insert(id.to_owned(), name.to_owned());
            }
        }
        names
    }

    fn relay(&self) -> bk_team::spaces::Relay {
        self.relay.clone()
    }

    fn changed(&mut self) {
        if let Some(then) = self.on_change.as_mut() {
            then();
        }
    }

    fn server_id(&self) -> Option<String> {
        self.server_id.clone()
    }

    fn leaving(&self) -> std::collections::HashSet<String> {
        self.leaving.clone()
    }

    fn on_share(&mut self, space_id: &str) {
        if let Some(then) = self.on_share.as_mut() {
            then(space_id);
        }
    }

    async fn ensure(&mut self, person: &str) -> Result<()> {
        let mut state = self.ws.write();
        ensure(&mut state, person);
        Ok(())
    }

    fn release(&mut self, member_id: &str) {
        self.spaces.member_removed(&mut self.ws.write(), member_id);
    }
}
