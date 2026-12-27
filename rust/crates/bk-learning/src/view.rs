//! What the apps and the command line show and set of a bot's learning, the person's Undo and its
//! history, learned skills the person keeps, retires or takes away, and the plugin's data brought in once.
//!
//! Follows `view`, `set`, `undoCheck`, `undoChange`, `history`, `digest`, `maybePromote` and the skill
//! methods of `hill-climber.mjs`.

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use bk_base::{Error, Json, Map, Result, Value, js, json, time};
use bk_core::Workspace;
use bk_memory::{
    guard::is_owner_only_chat,
    live::{Effects, Live},
    memory::Memory,
    profile_files::{read_profile, write_profile},
};
use bk_state::{Bot, Chat, Message, Rows, Run, State};

use crate::{
    climber::{Climber, max_changes_field},
    profile::{UNDO_CHANGED, UNDO_UNAVAILABLE, UNDO_UNVERIFIED, profile_line_hash, profile_lines, profile_undo_result, without_bullet},
    scoring::{DAY, day_of, key_of, learned_target, target_key},
    skills::{DEFAULT_REVIEW_WINDOW_DAYS, evaluate_learned_skill, is_retired_skill, resolve_evidence_links},
    store::{ScoreOptions, suffix},
    text::{clip, display, scrub},
    tools::{public_change, skill_hash},
};

/// How often a digest reads what it lacks with the state free, before it takes the state to read, a page at a time.
const FREE_LOADS: usize = 6;

/// How many messages are read ahead in one go: a page of the store's.
const PAGE: usize = 128;

/// What a ready Undo runs.
pub type Action = Box<dyn FnOnce(&Arc<Workspace>) -> Result<()> + Send>;

/// What an Undo would do.
pub enum Undo {
    /// It can go ahead: run this.
    Ready(Action),
    /// It can't, in plain words.
    Refused(String),
}

impl Undo {
    /// Whether it can go ahead.
    pub fn ok(&self) -> bool {
        matches!(self, Undo::Ready(_))
    }
}

fn learning_of(bot: &Bot) -> Option<&Value> {
    bot.extra.get("learning")
}

fn learned_skills(bot: &Bot) -> Vec<Value> {
    bot.extra.get("learnedSkills").and_then(Value::as_array).cloned().unwrap_or_default()
}

/// What a digest reads that is on disk alone.
enum Lacks {
    /// Messages of its chat.
    Messages,
    /// Else steps of these turns.
    Steps(HashSet<String>),
}

/// The first of these rows that is on disk alone.
fn on_disk<T>(rows: &Rows<T>) -> Option<usize> {
    if rows.in_memory() == rows.len() {
        return None;
    }
    Some(rows.loaded().zip(0..).take_while(|((at, _), next)| at == next).count())
}

/// The turns of `chat` by id, for the failed tools of what the person asked. Under the learning policy none are told.
fn turns_of<'a>(state: &'a State, chat: &Chat, policy: bool) -> HashMap<&'a str, &'a Run> {
    let mut turns = HashMap::new();
    if !policy {
        // The first of an id, as a search from the front finds it.
        for run in state.runs().iter().filter(|run| run.chat_id == chat.id) {
            turns.entry(run.id.as_str()).or_insert(run);
        }
    }
    turns
}

fn turn_of<'a>(turns: &HashMap<&str, &'a Run>, message: &Message) -> Option<&'a Run> {
    message.run_id.as_deref().filter(|_| message.role == "user").and_then(|run| turns.get(run).copied())
}

/// What is on disk alone of what a digest of `chat` reads. It reads nothing from disk to say so.
fn lacks(state: &State, chat: &Chat, policy: bool) -> Option<Lacks> {
    if on_disk(&chat.messages).is_some() {
        return Some(Lacks::Messages);
    }
    let turns = turns_of(state, chat, policy);
    let asked = chat.messages.iter().filter_map(|message| turn_of(&turns, message));
    let cold: HashSet<String> = asked.filter(|run| on_disk(&run.steps).is_some()).map(|run| run.id.clone()).collect();
    (!cold.is_empty()).then_some(Lacks::Steps(cold))
}

/// Eviction drops pages from the live state, not from a snapshot we keep. Free reads can reuse a complete snapshot.
/// Once we read a page per guard, keep even a partial one so eviction cannot undo the last read.
fn resume(seen: Arc<State>, now: &State, chat: &Chat, policy: bool, paged: bool) -> Option<(Arc<State>, Option<Lacks>)> {
    let then = seen.chat(&chat.id)?;
    if then.messages.version() != chat.messages.version() {
        return None;
    }
    let missing = lacks(&seen, then, policy);
    if !paged && missing.is_some() {
        return None;
    }
    // Until all messages are present we can only read another message page. Before reading or using any steps,
    // check every referenced turn. A turn may have appeared or disappeared without a change to its message.
    if !policy && !matches!(missing, Some(Lacks::Messages)) {
        let (before, turns) = (turns_of(&seen, then, policy), turns_of(now, chat, policy));
        let version = |run: &Run| run.steps.version();
        for message in &then.messages {
            if turn_of(&before, message).map(version) != turn_of(&turns, message).map(version) {
                return None;
            }
        }
    }
    Some((seen, missing))
}

/// Reads what is lacked with the state free, for the rows as they are to keep. Rows that change while they are read don't
/// keep it, so it is asked again whether anything is lacked.
fn read_free(ws: &Workspace, seen: &State, chat: &Chat, lacks: &Lacks) {
    match lacks {
        Lacks::Messages => {
            for from in (0..chat.messages.len()).step_by(PAGE) {
                ws.store().read_ahead(|_| vec![(chat.id.clone(), from..from + PAGE)]);
            }
        }
        Lacks::Steps(turns) => {
            for run in seen.runs().iter().filter(|run| turns.contains(&run.id)) {
                for _ in &run.steps {}
            }
        }
    }
}

/// Fill one page in the chosen snapshot under the same guard that checked its versions. A short read must not
/// leave the digest retrying an absent row forever.
fn read_held(state: &State, chat: &Chat, lacks: &Lacks) -> Result<()> {
    match lacks {
        Lacks::Messages => {
            if let Some(at) = on_disk(&chat.messages) {
                chat.messages.get(at).ok_or_else(|| Error::new("Could not read a chat message."))?;
            }
        }
        Lacks::Steps(turns) => {
            let mut asked = state.runs().iter().filter(|run| run.chat_id == chat.id && turns.contains(&run.id));
            if let Some((run, at)) = asked.find_map(|run| on_disk(&run.steps).map(|at| (run, at))) {
                run.steps.get(at).ok_or_else(|| Error::new("Could not read a turn's steps."))?;
            }
        }
    }
    Ok(())
}

fn refs(source: &[Value]) -> Vec<Value> {
    source
        .iter()
        .map(|s| {
            let mut out = Map::new();
            for key in ["type", "chatId", "message"] {
                out.insert(key.into(), s.at(key).clone());
            }
            if s.has("messageTime") {
                out.insert("messageTime".into(), s.at("messageTime").clone());
            }
            Value::Object(out)
        })
        .collect()
}

impl Climber {
    /// The bot, or "Unknown bot".
    pub fn bot_of(&self, state: &State, id: &str) -> Result<Bot> {
        state.bot(id).cloned().ok_or_else(|| Error::new("Unknown bot"))
    }

    /// A bot by its id or its name.
    pub fn find_bot(&self, state: &State, reference: &str) -> Result<Bot> {
        let word = js::trim(reference).to_lowercase();
        let found = state.bots().iter().find(|bot| bot.id == reference).or_else(|| state.bots().iter().find(|bot| bot.name.to_lowercase() == word));
        found.cloned().ok_or_else(|| Error::new(format!("No bot named {}.", js::head(reference, 60))))
    }

    /// The settings in force for one bot, as `hill_settings` answers them.
    pub fn settings_of(&self, state: &State, bot: &str) -> Result<Value> {
        let Some(found) = state.bot(bot) else { return Err(Error::new("Unknown bot")) };
        let (value, from) = self.max_changes(state, bot);
        Ok(
            json!({"bot": found.name, "id": found.id, "on": !learning_of(found).is_some_and(|l| l.no("on")), "hostOn": self.host_on(state), "maxChanges": value, "maxChangesFrom": from}),
        )
    }

    /// Puts a learned skill back as it was before a change: its previous text, or no skill.
    pub fn revert_skill(&self, ws: &Arc<Workspace>, bot: &str, change: &Value) -> Result<bool> {
        if !learned_target(change.at("target")) || !change.truthy("restore") {
            return Ok(false);
        }
        let name = display(change.at("target"))[6..].to_owned();
        if change.at("restore").yes("remove") {
            self.links.skills.remove(ws, bot, &name)?;
        } else {
            self.links.skills.save(ws, bot, change.at("restore").at("skill").clone())?;
        }
        Ok(true)
    }

    /// The owner takes a learned skill away: it goes, and a change still watched on it is closed as reverted.
    pub fn forget_skill(&self, ws: &Arc<Workspace>, bot: &str, name: &str) -> Result<()> {
        if self.links.skills.remove(ws, bot, name)?.is_none() {
            let who = self.bot_of(&ws.read(), bot)?.name;
            return Err(Error::new(format!("{who} has no learned skill named {}.", js::head(name, 64))));
        }
        for row in self.store.ledger(bot, usize::MAX, None) {
            if !row.truthy("verdict") && row.text("target") == Some(format!("skill:{name}").as_str()) {
                self.store.decide(bot, row.text("id").unwrap_or_default(), "reverted", Some("removed by the person"), time::now_ms(), &json!({}))?;
            }
        }
        Ok(())
    }

    /// A validated manual measure transition for Keep, Retire or Restore.
    pub fn build_manual_skill_measure(&self, previous: &Value, status: &str, now: i64) -> Value {
        let prev = previous.at("measure");
        let days = json::whole(prev.at("windowDays"))
            .filter(|days| prev.at("windowDays").is_number() && (1..=365).contains(days))
            .unwrap_or(DEFAULT_REVIEW_WINDOW_DAYS);
        let evidence = prev.at("evidence").as_array().cloned().unwrap_or_default();
        let proxy = prev
            .text("proxy")
            .filter(|text| !js::trim(text).is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("Matching friction signals for {}", previous.text("name").unwrap_or("learned skill")));
        let criterion = prev
            .text("successCriterion")
            .filter(|text| !js::trim(text).is_empty())
            .unwrap_or("Matching friction signal rate drops after review window.")
            .to_owned();
        let review_after = match status {
            "trial" => time::iso(now + days * DAY),
            "kept" => time::iso(now + (days * 3).max(60) * DAY),
            _ => prev.text("reviewAfter").filter(|text| !text.is_empty()).map_or_else(|| time::iso(now), str::to_owned),
        };
        let rationale = match status {
            "kept" => "Marked kept by owner.",
            "retired" => "Retired by owner.",
            _ => "Restored by owner for a new review window.",
        };
        json!({"evidence": evidence, "proxy": proxy, "successCriterion": criterion, "windowDays": days, "reviewAfter": review_after, "status": status, "rationale": rationale})
    }

    fn manual_measure(&self, ws: &Arc<Workspace>, bot: &str, name: &str, status: &str, now: i64) -> Result<Value> {
        let me = self;
        self.links.skills.update_measure(ws, bot, name, now, &|previous| me.build_manual_skill_measure(previous, status, now))
    }

    /// The owner marks a learned skill kept (activating it if retired, enforcing the 20 active cap).
    pub fn keep_skill(&self, ws: &Arc<Workspace>, bot: &str, name: &str, now: i64) -> Result<Value> {
        self.manual_measure(ws, bot, name, "kept", now)
    }

    /// The owner retires a learned skill (moved aside from sessions and disk while its record and measure stay).
    pub fn retire_skill(&self, ws: &Arc<Workspace>, bot: &str, name: &str, now: i64) -> Result<Value> {
        self.manual_measure(ws, bot, name, "retired", now)
    }

    /// The owner restores a retired learned skill to active trial with a refreshed review window (or kept when asked).
    pub fn restore_skill(&self, ws: &Arc<Workspace>, bot: &str, name: &str, keep: bool, now: i64) -> Result<Value> {
        self.manual_measure(ws, bot, name, if keep { "kept" } else { "trial" }, now)
    }

    /// A learned skill that was kept, for a pattern other bots have too, is offered to the person as a shared skill:
    /// one Idea, once per skill. Saying yes on it saves the skill for every bot. Never done unattended, and never with the policy.
    pub fn maybe_promote(&self, ws: &Arc<Workspace>, bot: &str, change: &Value) -> Result<Option<Value>> {
        if !learned_target(change.at("target")) || !change.truthy("pattern") {
            return Ok(None);
        }
        // A report switch does not grant permission to compare bots' evidence.
        if self.policy_on() {
            return Ok(None);
        }
        let name = display(change.at("target"))[6..].to_owned();
        let (found, shared, others) = {
            let state = ws.read();
            let found = self.bot_of(&state, bot)?;
            let skill = learned_skills(&found).into_iter().find(|s| s.text("name") == Some(name.as_str()));
            let shared = self.links.skills.shared(&state).into_iter().find(|s| s.text("name") == Some(name.as_str()));
            let others: Vec<Bot> = state
                .bots()
                .iter()
                .filter(|b| b.id != bot && self.store.signals(&b.id).iter().any(|r| key_of(r) == display(change.at("pattern"))))
                .cloned()
                .collect();
            (skill.map(|skill| (found, skill)), shared, others)
        };
        let Some((found, skill)) = found else { return Ok(None) };
        if is_retired_skill(&skill) || shared.is_some_and(|shared| shared.text("origin") != Some("botkins")) || others.is_empty() {
            return Ok(None);
        }
        let mut saved = self.store.state(bot);
        if saved.texts("promoted").contains(&name.as_str()) {
            return Ok(None);
        }
        let mut promoted: Vec<Value> = saved.list("promoted").to_vec();
        promoted.push(name.clone().into());
        saved["promoted"] = Value::Array(promoted[promoted.len().saturating_sub(100)..].to_vec());
        self.store.save_state(bot, &saved)?;
        let names = others.iter().map(|b| b.name.clone()).collect::<Vec<_>>().join(", ");
        let body = format!(
            "{}'s learned skill “{name}” helped, and {names} {} into the same thing. Say yes to make it a shared skill every bot can use.\n\n{}\n\n{}",
            found.name,
            if others.len() == 1 { "runs" } else { "run" },
            display(skill.at("description")),
            display(skill.at("instructions"))
        );
        let mut card = Map::new();
        card.insert("kind".into(), "idea".into());
        card.insert("title".into(), js::head(&format!("Share the skill {name} with every bot?"), 120).into());
        card.insert("body".into(), js::head(&body, 4000).into());
        card.insert("source".into(), "Self-improvement".into());
        let item = self.links.board.post(ws, bot, card);
        if let Some(item) = &item {
            self.links.board.mark_promotable(ws, item.text("id").unwrap_or_default(), json!({"botId": bot, "name": name}));
        }
        Ok(item)
    }

    /// The person said yes to a promotion: the bot's learned skill becomes a shared skill.
    pub fn promote(&self, ws: &Arc<Workspace>, bot: &str, name: &str) -> Result<Value> {
        let (skill, shared) = {
            let state = ws.read();
            let found = self.bot_of(&state, bot)?;
            let skill = learned_skills(&found).into_iter().find(|s| s.text("name") == Some(name));
            (skill, self.links.skills.shared(&state).into_iter().find(|s| s.text("name") == Some(name)))
        };
        let Some(skill) = skill.filter(|skill| !is_retired_skill(skill)) else { return Err(Error::new("That learned skill is gone.")) };
        if let Some(shared) = &shared
            && shared.text("origin") != Some("botkins")
        {
            return Err(Error::new(format!("A {} skill named {name} exists; it can't be replaced from here.", display(shared.at("origin")))));
        }
        let mut next = json!({"name": name, "description": skill.at("description"), "instructions": skill.at("instructions")});
        if shared.is_some() {
            next["original"] = name.into();
        } else {
            next["bots"] = "all".into();
        }
        self.links.skills.save_shared(ws, next)
    }

    // ── Quiet history and the person's Undo ──

    /// A proposal kept in the learning history instead of an Idea (quiet learning). Content stays on this computer.
    pub fn keep_proposal(&self, bot: &str, title: &str, body: &str, kind: &str, now: i64) -> Result<String> {
        let mut saved = self.store.state(bot);
        let id = format!("p{}{}", crate::policy::base36(now.max(0) as u64), suffix(4));
        let mut list: Vec<Value> = saved.list("proposals").to_vec();
        list.push(json!({"id": id, "at": time::iso(now), "kind": kind, "title": scrub(&clip(title, 120)), "body": scrub(&clip(body, 1200))}));
        saved["proposals"] = Value::Array(list[list.len().saturating_sub(50)..].to_vec());
        self.store.save_state(bot, &saved)?;
        if self.policy_on() {
            self.policy.quiet_update(bot, &crate::policy::Quiet { kind: Some(kind.into()), ..Default::default() })?;
        }
        Ok(id)
    }

    /// What an Undo of one logged change would do, without doing it. Only the change's own addition goes.
    /// Anything edited since (the line, the skill, the memory) refuses, so later edits are never overwritten.
    pub fn undo_check(&self, ws: &Arc<Workspace>, bot: &str, change: &Value) -> Undo {
        if change.text("verdict") == Some("reverted") {
            return Undo::Refused("Already undone.".into());
        }
        let file = target_key(change.at("target"));
        let manual = change.filled("undo").map(|undo| format!(" Undo it by hand: {undo}")).unwrap_or_default();
        // Only a host-observed, committed addition that was the sole copy is taken back. A change logged without that
        // identity (older entries, "Already remembered", a line that duplicated the person's own) never authorizes a removal.
        let sole = |lines: &[String], hash: &str| -> Option<String> {
            let own: Vec<&String> = lines.iter().filter(|line| profile_line_hash(change, line) == hash).collect();
            if own.len() != 1 {
                return None;
            }
            let body = without_bullet(js::trim(own[0]));
            (lines.iter().filter(|line| without_bullet(js::trim(line)) == body).count() == 1).then(|| own[0].clone())
        };
        let hashed = |hash: &Value| hash.as_str().is_some_and(|hash| hash.len() == 64 && hash.chars().all(|c| matches!(c, 'a'..='f' | '0'..='9')));
        if crate::profile::REVIEW_FILES.contains(&file.as_str()) {
            let identity = change.at("profileIdentity");
            if !change.yes("netAdded") || !identity.is_object() || json::whole(identity.at("copies")) != Some(1) || !hashed(identity.at("hash")) {
                return Undo::Refused(format!("{UNDO_UNVERIFIED}{manual}"));
            }
            let state = ws.read();
            let live = Live::new(ws, &state);
            let Ok(current) = read_profile(&live, bot, &file) else { return Undo::Refused(UNDO_CHANGED.into()) };
            let Some(text) = sole(&profile_lines(&current), identity.text("hash").unwrap_or_default()).and_then(|line| profile_undo_result(&current, &line))
            else {
                return Undo::Refused(UNDO_CHANGED.into());
            };
            let (bot, file, neighbours) = (bot.to_owned(), file.clone(), self.links.memory.clone());
            return Undo::Ready(Box::new(move |ws| {
                // What the write asks of the neighbours comes once the state is let go: they need it themselves.
                let fx = Effects::new(&*neighbours);
                let written = write_profile(&Live::new(ws, &ws.read()), &fx, &bot, &file, &text, Some(&current));
                fx.replay();
                written.map(|_| ()).map_err(Error::new)
            }));
        }
        if file == "memory" {
            let identity = change.at("addedIdentity");
            if !change.yes("netAdded") || identity.text("kind") != Some("memory") || json::whole(identity.at("copies")) != Some(1) {
                return Undo::Refused(format!("{UNDO_UNVERIFIED}{manual}"));
            }
            let state = ws.read();
            let live = Live::new(ws, &state);
            let Ok(lines) = Memory::new(&live, &*self.links.memory).lines(bot) else { return Undo::Refused(UNDO_CHANGED.into()) };
            let Some(line) = sole(&lines, identity.text("hash").unwrap_or_default()) else { return Undo::Refused(UNDO_CHANGED.into()) };
            let index = lines.iter().position(|l| *l == line).unwrap_or(0);
            let (bot, neighbours) = (bot.to_owned(), self.links.memory.clone());
            return Undo::Ready(Box::new(move |ws| {
                let fx = Effects::new(&*neighbours);
                let written = {
                    // Rechecked against the same lines: the write never removes anything else.
                    let state = ws.read();
                    let live = Live::new(ws, &state);
                    let memory = Memory::new(&live, &fx);
                    let now = memory.lines(&bot).map_err(Error::new)?;
                    if now.join("\n") != lines.join("\n") {
                        return Err(Error::new(UNDO_CHANGED));
                    }
                    let rest: Vec<&str> = lines.iter().enumerate().filter(|(at, _)| *at != index).map(|(_, line)| line.as_str()).collect();
                    memory.write(&bot, &rest.join("\n"), false).map_err(Error::new)
                };
                fx.replay();
                written
            }));
        }
        if learned_target(change.at("target")) && change.truthy("restore") && change.truthy("skillHash") {
            if change.at("restore").truthy("skill") && Some(skill_hash(change.at("restore").at("skill")).as_str()) == change.text("skillHash") {
                return Undo::Refused(UNDO_UNVERIFIED.into());
            }
            let name = display(change.at("target"))[6..].to_owned();
            let skill = ws.read().bot(bot).and_then(|found| learned_skills(found).into_iter().find(|s| s.text("name") == Some(name.as_str())));
            if skill.is_none_or(|skill| Some(skill_hash(&skill).as_str()) != change.text("skillHash")) {
                return Undo::Refused(UNDO_CHANGED.into());
            }
            let (change, bot) = (change.clone(), bot.to_owned());
            let me = self.me.upgrade();
            return Undo::Ready(Box::new(move |ws| match &me {
                Some(me) => me.revert_skill(ws, &bot, &change).map(|_| ()),
                None => Ok(()),
            }));
        }
        Undo::Refused(format!("{UNDO_UNVERIFIED}{manual}"))
    }

    /// The person takes back one learned change. Retry-safe: a change already undone answers `{ undone: false, already: true }`.
    /// Refuses while a review of this bot is writing, and when what it added was changed since.
    pub fn undo_change(&self, ws: &Arc<Workspace>, bot: &str, id: &Value, now: i64) -> Result<Value> {
        self.bot_of(&ws.read(), bot)?;
        // Behind the rollout gate; works while the owner's Learn as you go is off.
        if !self.policy_on() {
            return Err(Error::new(UNDO_UNAVAILABLE));
        }
        let Some(id) = id.filled_text() else { return Err(Error::new("Give the change to undo.")) };
        let ledger = self.store.ledger(bot, usize::MAX, None);
        let Some(change) = ledger.iter().find(|row| row.text("id") == Some(id)) else { return Err(Error::new("That change isn't in the history.")) };
        if change.text("verdict") == Some("reverted") {
            return Ok(json!({"undone": false, "already": true}));
        }
        if self.is_running(bot) {
            return Err(Error::new("Learning is reviewing chats right now. Try again in a moment."));
        }
        match self.undo_check(ws, bot, change) {
            Undo::Refused(reason) => Err(Error::new(reason)),
            Undo::Ready(apply) => {
                apply(ws)?;
                let row = json!({"at": time::iso(now), "of": id, "verdict": "reverted", "note": "Undone by you", "by": "owner"});
                self.store.append_ledger(bot, &[row])?;
                Ok(json!({"undone": true}))
            }
        }
    }

    /// The on-demand history: each change with its reason, details and whether Undo can take it back, newest first.
    pub fn history(&self, ws: &Arc<Workspace>, bot: &str, scored: &[Value], last: usize) -> Vec<Value> {
        let ledger = self.store.ledger(bot, usize::MAX, None);
        let saved = self.store.state(bot);
        let usage = saved.at("usage");
        ledger[ledger.len().saturating_sub(last)..]
            .iter()
            .rev()
            .map(|c| {
                let score = scored.iter().find(|s| s.text("id") == c.text("id"));
                let undo = self.undo_check(ws, bot, c);
                let mut row = Map::new();
                for key in ["id", "at", "target", "change", "why", "scope"] {
                    row.insert(key.into(), c.at(key).clone());
                }
                row.insert("status".into(), c.filled("verdict").unwrap_or("watching").into());
                for (from, to) in [("note", "note"), ("decidedAt", "decidedAt")] {
                    if c.truthy(from) {
                        row.insert(to.into(), c.at(from).clone());
                    }
                }
                if c.text("by") == Some("owner") {
                    row.insert("byYou".into(), true.into());
                }
                for key in ["evidence", "watch", "revalidate"] {
                    if c.truthy(key) {
                        row.insert(key.into(), c.at(key).clone());
                    }
                }
                if let Some(score) = score {
                    for key in ["before", "after", "verdict", "reason"] {
                        row.insert(key.into(), score.at(key).clone());
                    }
                }
                if let Some(retro) = c.filled("retro")
                    && usage.truthy(retro)
                {
                    row.insert("usage".into(), usage.at(retro).clone());
                }
                row.insert("canUndo".into(), undo.ok().into());
                if let Undo::Refused(reason) = &undo
                    && c.text("verdict") != Some("reverted")
                {
                    row.insert("undoNote".into(), reason.clone().into());
                }
                Value::Object(row)
            })
            .collect()
    }

    /// The person's words, the bot's replies and failed tools of one chat of this bot, capped.
    ///
    /// Who changes the workspace waits while the state is held, and a long chat takes long to go through. So what is on disk
    /// of it is read first, and the digest is made of a state that had all of it in memory, with the state let go.
    pub fn digest(&self, ws: &Arc<Workspace>, bot: &str, chat_id: &Value, max: &Value) -> Result<String> {
        bk_core::aside(|| self.digest_beside(ws, bot, &display(chat_id), max, || {}))
    }

    /// [`Climber::digest`]. `meanwhile` runs after each look at the state, when it is free: the tests change it there.
    fn digest_beside(&self, ws: &Arc<Workspace>, bot: &str, id: &str, max: &Value, mut meanwhile: impl FnMut()) -> Result<String> {
        let wanted = js::to_number(max);
        let cap = (if wanted.is_nan() || wanted == 0.0 { 6000.0 } else { wanted }).clamp(1000.0, 12_000.0) as usize;
        let policy = self.policy_on();
        let mut loads = 0;
        let mut paged = false;
        let mut last: Option<Arc<State>> = None;
        loop {
            let epoch = policy.then(|| self.policy.epoch());
            // Nothing changes while the state is held, so what is in memory now is in `now` for good.
            let held = ws.read();
            let now = held.snapshot();
            let Some(chat) = self.digest_chat(ws, &now, bot, id)? else { return Ok(String::new()) };
            let missing = lacks(&now, chat, policy);
            let kept = match last.take() {
                Some(last) if missing.is_some() && !Arc::ptr_eq(&last, &now) => resume(last, &now, chat, policy, paged),
                _ => None,
            };
            let (seen, missing) = kept.unwrap_or((now, missing));
            let Some(chat) = seen.chat(id) else { continue };
            if paged && let Some(needed) = &missing {
                read_held(&seen, chat, needed)?;
            }
            drop(held);
            meanwhile();
            if let Some(needed) = missing {
                if loads < FREE_LOADS {
                    loads += 1;
                    read_free(ws, &seen, chat, &needed);
                    last = Some(seen);
                } else if paged {
                    last = Some(seen);
                } else {
                    // Start on the next look, after giving queued writers a chance to run.
                    paged = true;
                }
                continue;
            }
            // Every required row belongs to this snapshot. Formatting no longer needs the guard or the database.
            let reviewable = self.review_filter(&seen, bot);
            let turns = turns_of(&seen, chat, policy);
            let mut lines: Vec<String> = Vec::new();
            for message in chat.messages.iter() {
                if policy && !reviewable(chat, message) {
                    continue;
                }
                if message.role == "user" {
                    let other = json::truthy(&message.field("from")) || message.field("author").filled("memberId").is_some();
                    lines.push(format!("{}{}", if other { "OTHER: " } else { "PERSON: " }, scrub(&clip(message.words(), 1500))));
                } else if message.role == "assistant" && !message.interim.unwrap_or(false) && !js::trim(message.words()).is_empty() {
                    lines.push(format!("BOT: {}", scrub(&clip(message.words(), 800))));
                }
                let failed = turn_of(&turns, message).into_iter().flat_map(|run| run.steps.iter()).filter(|step| step.status.as_deref() == Some("Failed"));
                for step in failed {
                    lines.push(format!(
                        "TOOL FAILED {}: {}",
                        clip(step.name.as_deref().unwrap_or("undefined"), 80),
                        scrub(&clip(step.output.as_deref().unwrap_or_default(), 300))
                    ));
                }
            }
            // Who may see the chat, and whether the bot learns at all, counts as it is when the answer is given.
            if self.digest_chat(ws, &ws.read(), bot, id)?.is_none() {
                return Ok(String::new());
            }
            // Learning that was turned off somewhere meanwhile dropped what may be learned from: it is looked at again.
            if epoch != policy.then(|| self.policy.epoch()) {
                continue;
            }
            let out = lines.join("\n");
            if js::len(&out) <= cap {
                return Ok(out);
            }
            let head = (cap as f64 * 0.4).floor() as usize;
            let tail = (cap as f64 * 0.6).floor() as usize;
            return Ok(format!("{}\n[... middle omitted ...]\n{}", js::head(&out, head), js::tail(&out, tail)));
        }
    }

    /// The chat a digest of this bot may be made of, as `state` has it: none when the learning policy shows nothing of it.
    fn digest_chat<'a>(&self, ws: &Workspace, state: &'a State, bot: &str, id: &str) -> Result<Option<&'a Chat>> {
        let chat = state.chat(id);
        let live = Live::new(ws, state);
        if self.policy_on()
            && (!self.enabled(state, bot)
                || !chat.is_some_and(|chat| is_owner_only_chat(&live, chat))
                || chat.is_some_and(|chat| chat.bot_ids.is_some())
                || chat.is_none_or(|chat| chat.bot_id != bot))
        {
            return Ok(None);
        }
        chat.filter(|chat| {
            !json::truthy(&chat.field("temporary")) && (chat.bot_id == bot || chat.bot_ids.as_ref().is_some_and(|ids| ids.iter().any(|id| id == bot)))
        })
        .ok_or_else(|| Error::new("No chat of yours with that id."))
        .map(Some)
    }

    // ── Settings and the summary the apps and the command line show ──

    /// A bot's learning as the apps and the command line show it.
    pub fn view(&self, ws: &Arc<Workspace>, bot: &str) -> Result<Value> {
        self.view_at(ws, bot, time::now_ms())
    }

    /// [`Climber::view`] as of `now`.
    pub fn view_at(&self, ws: &Arc<Workspace>, bot: &str, now: i64) -> Result<Value> {
        let (found, hill) = {
            let state = ws.read();
            let found = self.bot_of(&state, bot)?;
            (found, self.settings_of(&state, bot)?)
        };
        let saved = self.store.state(bot);
        let scored = self.store.score(bot, ScoreOptions { now, window_days: 14, min_turns: 30.0 });
        let mut turns30 = 0.0;
        for (day, count) in saved.at("turns").as_object().into_iter().flatten() {
            if day.as_str() >= day_of(now - 30 * DAY).as_str() {
                turns30 += count.as_f64().unwrap_or(0.0);
            }
        }
        let upkeep_view = self.links.upkeep.view(ws, bot);
        let full = self.store.ledger(bot, usize::MAX, None);
        let signals = self.store.signals(bot);
        // The upkeep view takes its own snapshot. Never hold the workspace across that call
        // or the store reads above.
        let state = ws.read();
        let live = Live::new(ws, &state);
        let learning = learning_of(&found).cloned().unwrap_or(Value::Null);
        let skills: Vec<Value> = learned_skills(&found)
            .into_iter()
            .map(|skill| {
                let change = full.iter().rev().find(|c| c.text("target") == Some(format!("skill:{}", display(skill.at("name"))).as_str()));
                let evaluated = evaluate_learned_skill(&skill, &signals, saved.at("turns"), &full, now, 30.0);
                let links = resolve_evidence_links(&live, skill.at("measure").list("evidence"));
                let mut out = Map::new();
                for key in ["name", "description", "instructions"] {
                    out.insert(key.into(), skill.at(key).clone());
                }
                for key in ["at", "updatedAt", "measure"] {
                    if skill.truthy(key) {
                        out.insert(key.into(), skill.at(key).clone());
                    }
                }
                out.insert("trend".into(), evaluated.value.at("trend").clone());
                out.insert("evidenceLinks".into(), Value::Array(links));
                if !is_retired_skill(&skill) && skill.at("measure").truthy("reviewAfter") {
                    out.insert("nextReview".into(), skill.at("measure").at("reviewAfter").clone());
                }
                if let Some(change) = change {
                    out.insert("verdict".into(), change.filled("verdict").unwrap_or("watching").into());
                    out.insert("changeId".into(), change.at("id").clone());
                }
                Value::Object(out)
            })
            .collect();
        let epoch = self.policy_on().then(|| self.policy.epoch());
        let open_repairs: Vec<Value> = self
            .store
            .open_repairs(bot)
            .iter()
            .map(|r| {
                let mut out = Map::new();
                for key in ["id", "label", "openedAt", "status"] {
                    out.insert(key.into(), r.at(key).clone());
                }
                if !r.list("source").is_empty() {
                    out.insert("source".into(), Value::Array(refs(r.list("source"))));
                }
                Value::Object(out)
            })
            .collect();
        let all_repairs = self.store.repairs(bot);
        let repairs: Vec<Value> = all_repairs[all_repairs.len().saturating_sub(30)..]
            .iter()
            .rev()
            .map(|r| {
                let mut out = Map::new();
                for key in ["id", "label", "openedAt", "status"] {
                    out.insert(key.into(), r.at(key).clone());
                }
                for key in ["closedAt", "changed"] {
                    if r.truthy(key) {
                        out.insert(key.into(), r.at(key).clone());
                    }
                }
                if !r.list("source").is_empty() {
                    out.insert("source".into(), Value::Array(refs(r.list("source"))));
                }
                Value::Object(out)
            })
            .collect();
        let (max, from) = self.max_changes(&state, bot);
        let mut out = Map::new();
        out.insert("id".into(), found.id.clone().into());
        out.insert("name".into(), found.name.clone().into());
        out.insert("on".into(), hill.at("on").clone());
        out.insert("report".into(), (!learning.no("report")).into());
        out.insert("hostOn".into(), self.host_on(&state).into());
        out.insert("upkeep".into(), (!learning.no("upkeep")).into());
        out.insert("upkeepHostOn".into(), (state.settings().at("upkeep") != &Value::Bool(false)).into());
        out.insert("passes".into(), learning.at("passes").as_object().map_or_else(|| json!({}), |passes| Value::Object(passes.clone())));
        out.insert("maxChanges".into(), max.into());
        out.insert("maxChangesFrom".into(), from.into());
        out.insert("learnedSkills".into(), Value::Array(skills));
        out.insert("running".into(), self.is_running(bot).into());
        out.insert("turns30".into(), json::number(turns30));
        out.insert("pending".into(), Value::Array(self.store.pending(bot, now, epoch).into_iter().take(20).collect()));
        out.insert(
            "open".into(),
            Value::Array(
                scored
                    .iter()
                    .map(|s| {
                        let mut row = Map::new();
                        for key in ["id", "at", "target", "change"] {
                            row.insert(key.into(), s.at(key).clone());
                        }
                        if s.truthy("undo") {
                            row.insert("undo".into(), s.at("undo").clone());
                        }
                        for key in ["verdict", "reason", "scope"] {
                            row.insert(key.into(), s.at(key).clone());
                        }
                        Value::Object(row)
                    })
                    .collect(),
            ),
        );
        out.insert("openRepairs".into(), Value::Array(open_repairs));
        out.insert("repairs".into(), Value::Array(repairs));
        let recent = self.store.ledger(bot, 10, None);
        out.insert("recent".into(), Value::Array(recent.iter().filter(|c| c.truthy("verdict")).map(public_change).rev().collect()));
        if self.policy_on() {
            drop(state);
            out.insert("history".into(), Value::Array(self.history(ws, bot, &scored, 50)));
            out.insert("proposals".into(), Value::Array(saved.list("proposals").iter().rev().cloned().collect()));
        } else {
            drop(state);
        }
        if let Some(view) = upkeep_view {
            for (to, from) in [
                ("upkeepRunning", "running"),
                ("upkeepActivePass", "activePass"),
                ("upkeepOnBattery", "onBattery"),
                ("upkeepSpendToday", "dailySpendUsd"),
                ("upkeepRuns", "runs"),
                ("upkeepPasses", "passes"),
            ] {
                out.insert(to.into(), view.at(from).clone());
            }
        }
        if saved.truthy("lastRetro") {
            out.insert("lastRetro".into(), saved.at("lastRetro").clone());
        }
        if saved.truthy("reviewed") {
            out.insert("reviewedThrough".into(), time::iso(saved.at("reviewed").as_f64().unwrap_or(0.0) as i64).into());
        }
        Ok(Value::Object(out))
    }

    /// `{ on?, report?, maxChanges?, upkeep?, passes?, forgetSkill?, keepSkill?, retireSkill?, restoreSkill?, reset? }` or `{ undo: changeId }`:
    /// changes only what it names. `maxChanges` is a whole number from 1 to 10, or null for the computer's default.
    /// `passes` maps pass id to boolean. Upkeep spend has no limit: a legacy `upkeepLimit` from an older client is accepted and ignored.
    pub fn set(&self, ws: &Arc<Workspace>, bot: &str, patch: &Value) -> Result<Value> {
        self.set_at(ws, bot, patch, time::now_ms())
    }

    /// [`Climber::set`] as of `now`.
    pub fn set_at(&self, ws: &Arc<Workspace>, bot: &str, patch: &Value, now: i64) -> Result<Value> {
        let found = self.bot_of(&ws.read(), bot)?;
        let Some(map) = patch.as_object() else { return Err(Error::new("Give what to change.")) };
        for key in map.keys() {
            if !["on", "report", "maxChanges", "upkeep", "upkeepLimit", "passes", "forgetSkill", "keepSkill", "retireSkill", "restoreSkill", "reset", "undo"]
                .contains(&key.as_str())
            {
                return Err(Error::new(format!("Unknown self-improvement setting: {key}")));
            }
        }
        for key in ["on", "report", "upkeep"] {
            if patch.has(key) && patch.flag(key).is_none() {
                return Err(Error::new("Choose on or off."));
            }
        }
        for key in ["forgetSkill", "keepSkill", "retireSkill", "restoreSkill"] {
            if patch.has(key) && patch.text(key).is_none_or(|name| js::trim(name).is_empty()) {
                return Err(Error::new("Give the learned skill name."));
            }
        }
        if patch.has("maxChanges") && !patch.at("maxChanges").is_null() {
            max_changes_field(patch.at("maxChanges"))?;
        }
        // Undo goes alone: one change taken back, nothing else touched.
        if patch.has("undo") {
            if map.len() > 1 {
                return Err(Error::new("Undo is sent on its own."));
            }
            self.undo_change(ws, &found.id, patch.at("undo"), now)?;
            return self.view_at(ws, bot, now);
        }
        if patch.has("passes") {
            let Some(passes) = patch.at("passes").as_object() else { return Err(Error::new("Pass switches must be an object of pass id to on/off.")) };
            for (id, value) in passes {
                let fine = !id.is_empty() && js::len(id) <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
                if !fine || !value.is_boolean() {
                    return Err(Error::new("Give a valid pass id and on or off."));
                }
            }
        }
        for (key, run) in [("forgetSkill", 0), ("keepSkill", 1), ("retireSkill", 2), ("restoreSkill", 3)] {
            if let Some(name) = patch.text(key) {
                match run {
                    0 => self.forget_skill(ws, bot, name)?,
                    1 => drop(self.keep_skill(ws, bot, name, now)?),
                    2 => drop(self.retire_skill(ws, bot, name, now)?),
                    _ => drop(self.restore_skill(ws, bot, name, false, now)?),
                }
            }
        }
        if patch.yes("reset") {
            self.store.remove_bot(bot);
        }
        // Under the learning policy the per-agent switch goes through it, for its receipt and to stop a review in flight,
        // and whether updates show is the policy's alone (showUpdates).
        let mut patch = patch.clone();
        if self.policy_on() && (patch.has("on") || patch.has("report")) {
            if patch.has("on") {
                let change = json!({"requestId": format!("bot-learning-{}", bk_base::uuid()), "expectedRevision": self.policy.revision().unwrap_or(0), "agent": {"botId": found.id, "on": patch.at("on")}});
                let result = {
                    let mut state = ws.write();
                    self.policy.set(ws, &mut state, &change)?
                };
                if !result.yes("applied") {
                    return Err(Error::new("Learning changed on another device. Try again."));
                }
            }
            if let Some(map) = patch.as_object_mut() {
                map.shift_remove("on");
                map.shift_remove("report");
            }
        }
        {
            let mut state = ws.write();
            let Some(bot_row) = state.bot_mut(&found.id) else { return Err(Error::new("Unknown bot")) };
            let mut next = bot_row.extra.get("learning").and_then(Value::as_object).cloned().unwrap_or_default();
            for key in ["on", "report", "upkeep"] {
                if patch.has(key) {
                    next.insert(key.into(), patch.at(key).clone());
                }
            }
            if patch.has("maxChanges") {
                if patch.at("maxChanges").is_null() {
                    next.shift_remove("maxChanges");
                } else {
                    next.insert("maxChanges".into(), patch.at("maxChanges").clone());
                }
            }
            next.shift_remove("upkeepLimit");
            next.shift_remove("upkeepCapUsd");
            if let Some(change) = patch.object("passes") {
                let mut passes = next.get("passes").and_then(Value::as_object).cloned().unwrap_or_default();
                for (id, value) in change {
                    if value == &Value::Bool(false) {
                        passes.insert(id.clone(), false.into());
                    } else {
                        passes.shift_remove(id);
                    }
                }
                if passes.is_empty() {
                    next.shift_remove("passes");
                } else {
                    next.insert("passes".into(), Value::Object(passes));
                }
            }
            // On is the default: only an off is kept.
            for key in ["on", "report", "upkeep"] {
                if next.get(key) != Some(&Value::Bool(false)) {
                    next.shift_remove(key);
                }
            }
            if next.is_empty() {
                bot_row.extra.shift_remove("learning");
            } else {
                bot_row.extra.insert("learning".into(), Value::Object(next));
            }
        }
        self.view_at(ws, bot, now)
    }

    /// Copies each bot's rows from the botkins-hill-climber plugin's ledger and signals into core, once.
    pub fn import_plugin(&self, ws: &Workspace) -> Result<usize> {
        let ids: Vec<String> = ws.read().bots().iter().map(|bot| bot.id.clone()).collect();
        self.store.import_plugin(&|bot| ids.iter().any(|id| id == bot), time::now_ms())
    }

    /// A bot goes: everything learned for it goes too.
    pub fn bot_goes(&self, bot: &str) {
        if let Some(timer) = self.inner.lock().timers.remove(bot) {
            timer.abort();
        }
        self.store.remove_bot(bot);
    }
}

trait FilledText {
    fn filled_text(&self) -> Option<&str>;
}

impl FilledText for Value {
    fn filled_text(&self) -> Option<&str> {
        self.as_str().filter(|text| !text.is_empty())
    }
}

#[cfg(test)]
mod tests;
