//! What people do in an app panel: its saved state, notes, database, versions and static copy. Follows the second half of
//! `desktop/desktop/spaces.mjs` (`patchState` to `exportSnapshot`) and `memberRemoved`.
//!
//! A panel is reached only through [`Spaces::panel_for`]: whatever is wrong with the caller's right to it, they are told the panel is
//! not there, so that private spaces and panels cannot be counted.

use std::sync::Arc;

use bk_base::{Error, Json, JsonMut, Result, Value, js, json, json::truthy, now_ms, refuse};
use bk_cards::frames::Frames;
use bk_core::Workspace;
use bk_routines::panels::checked_state;
use bk_state::{Docs, State};

use crate::{
    panel_snapshot::build_static_panel_snapshot,
    spaces::{OWNER, Spaces, board_mut, limits, maker_of, new_id, plain, touch},
};

/// A syntax error of a statement as SQLite and the JavaScript's `node:sqlite` say it: the message alone. The Rust binding writes it as
/// "<message> in <statement> at offset <n>".
fn sqlite_words(error: Error) -> Error {
    let text = error.to_string();
    let at = text.rfind(" at offset ").filter(|at| !text[at + 11..].is_empty() && text[at + 11..].bytes().all(|byte| byte.is_ascii_digit()));
    match at.and_then(|at| text[..at].find(" in ")) {
        Some(cut) => Error::new(&text[..cut]),
        None => error,
    }
}

const GONE: &str = "This panel no longer exists.";

/// What a panel is asked for: how far the caller may go with it, and which action of their role it needs.
#[derive(Clone, Copy)]
pub struct Need {
    /// "open" or "change".
    pub level: &'static str,
    /// The role's action ("view", "use", "manage"), asked of a member only.
    pub role: &'static str,
}

const OPEN: Need = Need { level: "open", role: "view" };

impl Spaces {
    /// A panel for a person, as far as the space, the bot's role and the person's role let them. Unauthorized callers always get the
    /// standard refusal, so private spaces and panels cannot be listed.
    pub fn panel_for(&self, state: &State, panel_id: &str, person: &str, need: Need) -> Result<Value> {
        let Some(panel) = state.doc(Docs::Panels, panel_id) else { refuse!("{GONE}") };
        let Some(space) = panel.text("spaceId").and_then(|id| state.doc(Docs::Spaces, id)) else { refuse!("{GONE}") };
        let can = self.rules.can(space, person);
        let visible = can.is_some_and(|can| can != "view" || !truthy(panel.at("hidden")));
        if !visible || !self.rules.sees(person, panel.text("botId").unwrap_or_default()) {
            refuse!("{GONE}");
        }
        if !self.rules.member_may(person, "view") {
            refuse!("{GONE}");
        }
        if need.level == "change" {
            if can == Some("view") {
                refuse!("You can look at this space, not change it.");
            }
            if !self.rules.member_may(person, need.role) {
                refuse!("Your team role can't do that.");
            }
        }
        Ok(panel.clone())
    }

    /// Merges top-level keys into a panel's saved state (null removes a key), so two people who change different things do not undo
    /// each other. The person is named in the panel's last line. Answers `{rev}`.
    pub fn patch_state(&self, state: &mut State, panel_id: &str, patch: &Value, label: &Value, person: &str) -> Result<Value> {
        let panel = state.doc(Docs::Panels, panel_id).cloned().ok_or_else(|| bk_base::Error::new("Panel no longer exists"))?;
        let space = panel.text("spaceId").and_then(|id| state.doc(Docs::Spaces, id)).cloned().unwrap_or_else(|| json!({}));
        self.rules.need(&space, person, "change")?;
        let who = self.rules.named(person);
        let Some(changes) = patch.as_object() else { refuse!("A panel's state is changed with an object of the keys to set.") };
        self.paced("state", person, panel_id)?;
        let mut kept = panel.get("state").cloned().filter(Value::is_object).unwrap_or_else(|| json!({}));
        for (key, value) in changes {
            if value.is_null() {
                kept.drop_field(key);
            } else {
                kept.put(key, value.clone());
            }
        }
        let now = now_ms();
        let kept = checked_state(&kept)?;
        let label = (!label.is_null() && !js::trim(&js::string(label)).is_empty()).then(|| plain(&js::string(label), limits::LABEL));
        let space_id = panel.text("spaceId").unwrap_or_default().to_owned();
        let rev = js::to_number(panel.at("stateRev"));
        let rev = if rev.is_nan() { 1.0 } else { rev + 1.0 };
        let mut last = json!({"by": who.at("id"), "name": who.at("name")});
        if let Some(label) = &label {
            last.put("label", label.as_str());
        }
        last.put("at", now);
        if let Some(held) = state.doc_mut(Docs::Panels, panel_id) {
            held.put("state", kept);
            held.put("stateRev", json::number(rev));
            // A person's change and the panel's own time move together: that is how the link tells it from a bot's publish.
            held.put("last", last);
            held.put("updatedAt", now);
        }
        touch(state, &space_id, now);
        let mut event = json!({"spaceId": space_id, "panelId": panel_id, "by": who.at("id"), "kind": "change"});
        if let Some(label) = label.filter(|label| !label.is_empty()) {
            event.put("label", label);
        }
        self.happened(event);
        Ok(json!({"rev": json::number(rev)}))
    }

    /// A short note on a panel. Answers its id.
    pub fn note(&self, state: &mut State, panel_id: &str, text: &Value, person: &str) -> Result<String> {
        let panel = state.doc(Docs::Panels, panel_id).cloned().ok_or_else(|| bk_base::Error::new("Panel no longer exists"))?;
        let space = panel.text("spaceId").and_then(|id| state.doc(Docs::Spaces, id)).cloned().unwrap_or_else(|| json!({}));
        self.rules.need(&space, person, "change")?;
        let who = self.rules.named(person);
        if panel.list("notes").len() >= limits::NOTES {
            refuse!("This panel has {} notes. Remove one first.", limits::NOTES);
        }
        let written = bk_routines::cadence::text_field(text, limits::NOTE, "note")?;
        self.paced("note", person, panel_id)?;
        let now = now_ms();
        let id = new_id().replacen("s_", "n_", 1);
        let note = json!({"id": id, "by": who.at("id"), "name": who.at("name"), "text": written, "at": now});
        let space_id = panel.text("spaceId").unwrap_or_default().to_owned();
        if let Some(held) = state.doc_mut(Docs::Panels, panel_id) {
            if !held.at("notes").is_array() {
                held.put("notes", Value::Array(Vec::new()));
            }
            held.list_mut("notes").push(note);
            held.put("last", json!({"by": who.at("id"), "name": who.at("name"), "label": "wrote a note", "at": now}));
            held.put("updatedAt", now);
        }
        touch(state, &space_id, now);
        self.happened(json!({"spaceId": space_id, "panelId": panel_id, "by": who.at("id"), "kind": "note", "text": written}));
        Ok(id)
    }

    /// Removes a note. The space's maker and the computer's owner remove any; anyone else removes their own.
    pub fn remove_note(&self, state: &mut State, panel_id: &str, note_id: &str, person: &str) -> Result<()> {
        let panel = state.doc(Docs::Panels, panel_id).cloned().ok_or_else(|| bk_base::Error::new("Panel no longer exists"))?;
        let space = panel.text("spaceId").and_then(|id| state.doc(Docs::Spaces, id)).cloned().unwrap_or_else(|| json!({}));
        let may_remove_any = self.rules.can(&space, person) == Some("own");
        self.rules.need(&space, person, "change")?;
        let Some(note) = panel.list("notes").iter().find(|item| item.text("id") == Some(note_id)) else { refuse!("This note no longer exists.") };
        if !may_remove_any && note.text("by") != Some(person) {
            refuse!("You can remove your own notes.");
        }
        if let Some(held) = state.doc_mut(Docs::Panels, panel_id) {
            held.list_mut("notes").retain(|item| item.text("id") != Some(note_id));
        }
        touch(state, panel.text("spaceId").unwrap_or_default(), now_ms());
        Ok(())
    }

    fn frame_with_sqlite(frames: &Frames, state: &State, panel: &Value) -> Option<String> {
        panel
            .list("blocks")
            .iter()
            .find(|block| block.text("type") == Some("html") && block.text("frame").is_some_and(|frame| frames.has_sqlite(state, frame)))
            .and_then(|block| block.text("frame").map(str::to_owned))
    }

    fn primary_frame(panel: &Value) -> Option<String> {
        panel
            .list("blocks")
            .iter()
            .find(|block| block.text("type") == Some("html") && block.text("frame").is_some())
            .and_then(|block| block.text("frame").map(str::to_owned))
    }

    fn frames_of(ws: &Arc<Workspace>) -> Result<Arc<Frames>> {
        ws.services.get::<Frames>().ok_or_else(|| bk_base::Error::new("Pages can't be kept on this host."))
    }

    /// Runs a read-only, allowlisted query against the database of a panel that has one.
    pub fn db_query(&self, ws: &Arc<Workspace>, state: &mut State, panel_id: &str, sql: &str, params: Option<&Value>, person: &str) -> Result<Value> {
        let panel = self.panel_for(state, panel_id, person, OPEN)?;
        let frames = Self::frames_of(ws)?;
        let Some(frame) = Self::frame_with_sqlite(&frames, state, &panel) else { refuse!("This panel does not have a database.") };
        frames.recover_pending_rollback(state, &frame)?;
        self.paced("dbQuery", person, panel_id)?;
        Ok(frames.sqlite.query(&frame, sql, params).map_err(sqlite_words)?.to_value())
    }

    /// Runs an allowlisted write against the database of a panel that has one.
    pub fn db_exec(&self, ws: &Arc<Workspace>, state: &mut State, panel_id: &str, sql: &str, params: Option<&Value>, person: &str) -> Result<Value> {
        let panel = self.panel_for(state, panel_id, person, Need { level: "change", role: "use" })?;
        let frames = Self::frames_of(ws)?;
        let Some(frame) = Self::frame_with_sqlite(&frames, state, &panel) else { refuse!("This panel does not have a database.") };
        frames.recover_pending_rollback(state, &frame)?;
        self.paced("dbExec", person, panel_id)?;
        let result = frames.sqlite.exec(&frame, sql, params).map_err(sqlite_words)?.to_value();
        let now = now_ms();
        let who = self.rules.named(person);
        let space_id = panel.text("spaceId").unwrap_or_default().to_owned();
        if let Some(held) = state.doc_mut(Docs::Panels, panel_id) {
            held.put("last", json!({"by": who.at("id"), "name": who.at("name"), "label": "updated data", "at": now}));
            held.put("updatedAt", now);
        }
        touch(state, &space_id, now);
        self.happened(json!({"spaceId": space_id, "panelId": panel_id, "by": who.at("id"), "kind": "change", "label": "updated data"}));
        Ok(result)
    }

    /// The saved versions (`v1`, `v2`, ...) of a panel's page.
    pub fn versions(&self, ws: &Arc<Workspace>, state: &mut State, panel_id: &str, person: &str) -> Result<Value> {
        let panel = self.panel_for(state, panel_id, person, OPEN)?;
        let Some(frame) = Self::primary_frame(&panel) else { return Ok(json!({"frameId": null, "liveVersion": null, "hasSqlite": false, "versions": []})) };
        Self::frames_of(ws)?.list_versions(state, &frame)
    }

    /// Rolls a panel back to a saved version, with its page, its data and the database kept with it, as one step.
    pub fn rollback(&self, ws: &Arc<Workspace>, state: &mut State, panel_id: &str, version: &str, person: &str) -> Result<Value> {
        let panel = self.panel_for(state, panel_id, person, Need { level: "change", role: "manage" })?;
        let Some(frame) = Self::primary_frame(&panel) else { refuse!("This panel has no saved versions.") };
        let restored = Self::frames_of(ws)?.rollback(state, &frame, version)?;
        let now = now_ms();
        let who = self.rules.named(person);
        let bump = |key: &str| {
            let held = js::to_number(panel.at(key));
            json::number(if held.is_nan() { 1.0 } else { held + 1.0 })
        };
        let (revision, frame_rev) = (bump("revision"), bump("frameRev"));
        let label = format!("rolled back to {}", restored.version_id);
        let space_id = panel.text("spaceId").unwrap_or_default().to_owned();
        if let Some(held) = state.doc_mut(Docs::Panels, panel_id) {
            held.put("revision", revision.clone());
            held.put("frameRev", frame_rev.clone());
            held.put("updatedAt", now);
            held.put("last", json!({"by": who.at("id"), "name": who.at("name"), "label": label, "at": now}));
        }
        touch(state, &space_id, now);
        self.happened(json!({"spaceId": space_id, "panelId": panel_id, "by": who.at("id"), "kind": "change", "label": label}));
        Ok(
            json!({"version": restored.version, "versionId": restored.version_id, "revision": revision, "frameRev": frame_rev, "restoredDb": restored.restored_db}),
        )
    }

    /// A static copy of a panel: no live database, no live bridge, a content policy that blocks the network.
    pub fn export_snapshot(&self, ws: &Arc<Workspace>, state: &mut State, panel_id: &str, person: &str) -> Result<Value> {
        let panel = self.panel_for(state, panel_id, person, OPEN)?;
        let frames = Self::frames_of(ws)?;
        let view = crate::spaces::FrameView::new(&frames, state);
        build_static_panel_snapshot(&panel, &view, now_ms(), true)
    }

    /// A member left the team: the spaces they made pass to the owner, the panels made for them are the owner's from here, and the
    /// routines they set are paused. Their notes stay, with their name. Safe to repeat. The link takes away what it keeps itself.
    pub fn member_removed(&self, state: &mut State, member: &str) {
        if member.is_empty() || member == OWNER {
            return;
        }
        let now = now_ms();
        let theirs: Vec<Value> =
            state.docs(Docs::Spaces).iter().filter(|space| maker_of(space) == member && space.text("createdBy") == Some(member)).cloned().collect();
        let mut gone: Vec<String> = Vec::new();
        for space in theirs {
            let id = space.text("id").unwrap_or_default().to_owned();
            if let Some(held) = state.doc_mut(Docs::Spaces, &id) {
                held.drop_field("createdBy");
            }
            let Some(builtin) = space.text("builtin").filter(|builtin| !builtin.is_empty()) else {
                touch(state, &id, now);
                continue;
            };
            // Two of the owner's built-in spaces of one kind can't be: what the member's held joins the owner's, and theirs goes.
            let own = crate::spaces::ensure(state, OWNER).at(builtin).text("id").unwrap_or_default().to_owned();
            let moving: Vec<usize> =
                state.docs(Docs::Panels).iter().enumerate().filter(|(_, panel)| panel.text("spaceId") == Some(id.as_str())).map(|(at, _)| at).collect();
            for at in moving {
                // A bot has one panel by a key in a space. Where the owner's already has that key, this one gets the next free one.
                let (bot, key) = {
                    let panel = &state.docs(Docs::Panels)[at];
                    (panel.text("botId").unwrap_or_default().to_owned(), js::string(panel.at("key")))
                };
                let taken = |state: &State, key: &str| {
                    state.docs(Docs::Panels).iter().enumerate().any(|(other, panel)| {
                        other != at
                            && panel.text("spaceId") == Some(own.as_str())
                            && panel.text("botId") == Some(bot.as_str())
                            && js::string(panel.at("key")) == key
                    })
                };
                let mut next = key.clone();
                if taken(state, &key) {
                    let base = js::head(&key, 66).to_owned();
                    let mut n = 2;
                    while taken(state, &format!("{base}-{n}")) {
                        n += 1;
                    }
                    next = format!("{base}-{n}");
                }
                if let Some(panel) = state.docs_mut(Docs::Panels).get_mut(at) {
                    if next != key {
                        panel.put("key", next);
                    }
                    panel.put("spaceId", own.as_str());
                }
            }
            for card in board_mut(state) {
                if card.text("spaceId") == Some(id.as_str()) {
                    card.put("spaceId", own.as_str());
                }
            }
            state.change_chats(|chat| chat.space_id.as_deref() == Some(id.as_str()), |chat| chat.space_id = Some(own.clone()));
            touch(state, &own, now);
            gone.push(id);
        }
        state.docs_mut(Docs::Spaces).retain(|space| !space.text("id").is_some_and(|id| gone.iter().any(|gone| gone == id)));
        let panels: Vec<(usize, Value)> = state.docs(Docs::Panels).iter().cloned().enumerate().collect();
        for (at, panel) in panels {
            let mut changed = false;
            let routine = panel.at("routine");
            let theirs_routine =
                (routine.text("setBy") == Some(member) || routine.text("promptBy") == Some(member)) && routine.get("enabled") != Some(&Value::Bool(false));
            if let Some(held) = state.docs_mut(Docs::Panels).get_mut(at) {
                if held.text("createdBy") == Some(member) {
                    held.drop_field("createdBy");
                    changed = true;
                }
                // The routine they set, or whose prompt they wrote, stops. It keeps their name as its writer: its prompt is their text.
                if theirs_routine {
                    if let Some(routine) = held.get_mut("routine") {
                        routine.put("enabled", false);
                        routine.put("nextAt", Value::Null);
                    }
                    changed = true;
                }
            }
            if changed {
                touch(state, panel.text("spaceId").unwrap_or_default(), now);
            }
        }
    }
}
