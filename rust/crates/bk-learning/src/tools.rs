//! The tools: `hill_*` in an owner's own turn, and in the retro also memory, profile and learned-skill
//! tools held to the unattended rules.
//!
//! Follows `HillClimber.tools` of `hill-climber.mjs`. In an owner's own turn (not a helper, a panel, a
//! routine, a task, a proactive check, a member's or a channel's turn) the tools exist independently of
//! automatic learning, and in the bot's enabled retro they also include the write tools. `hill_settings`
//! is the owner's turn's alone: a retro never sees it, so it can't raise its own limit.

use std::sync::Arc;

use bk_base::{Error, Json, Map, Result, Value, js, json, time};
use bk_core::{Answer, Tool, ToolSource, Turn, Use, Workspace};
use bk_memory::{
    guard::{ENTRY_MAX, is_owner_only_chat},
    live::Live,
    memory::{MEMORY_MAX, Memory},
    profile_files::{PROFILE_FILES, read_profile},
};
use bk_state::{Message, State};
use sha2::{Digest, Sha256};

use crate::{
    climber::{Climber, MAX_CHANGES_RANGE},
    profile::{
        BUDGET, REVIEW_FILES, UNCERTAIN_UNDO, added_profile_line, cross_file_duplicate, entry_lines, hex, line_counts, profile_delta, profile_lines,
        profile_refusal, profile_undo_line, profile_undo_result, without_bullet,
    },
    retro::{Job, JobState, Overlay, Staged, is_protected},
    scoring::{learned_target, own_target, target_key},
    skills::{
        DEFAULT_REVIEW_WINDOW_DAYS, MAX_ACTIVE_LEARNED_SKILLS, MeasureInput, SKILL_LIMITS, active_learned_skills, build_initial_skill_measure, dedupe_evidence,
        find_near_duplicate_skill, is_active, learned_skill_text, merge_learned_skill,
    },
    store::ScoreOptions,
    text::{clip, display, fold, scrub},
};

type Handler = fn(&Ctx, &Value) -> Result<Value>;

/// What a tool knows of where it runs.
pub(crate) struct Ctx {
    me: Arc<Climber>,
    ws: Arc<Workspace>,
    bot: String,
    /// The retro it belongs to, when it does.
    job: Option<Arc<Job>>,
    /// The owner's turn it belongs to, when it does.
    turn: Option<Arc<Turn>>,
    automatic: bool,
}

fn err(message: impl Into<String>) -> Error {
    Error::new(message.into())
}

fn now() -> i64 {
    time::now_ms()
}

/// `JSON.stringify` of a change as the tools show it: without what only Undo reads.
pub fn public_change(change: &Value) -> Value {
    let mut out = change.clone();
    if let Some(map) = out.as_object_mut() {
        for key in ["profileIdentity", "addedIdentity", "skillHash", "netAdded"] {
            map.shift_remove(key);
        }
    }
    out
}

/// Identifies a learned skill's saved text, so an Undo never replaces a later edit of it.
pub fn skill_hash(skill: &Value) -> String {
    let text = js::stringify(&json!([skill.at("name"), skill.at("description"), skill.at("instructions")]));
    hex(&Sha256::digest(text.as_bytes()))[..32].to_owned()
}

impl Ctx {
    fn job(&self) -> Result<&Arc<Job>> {
        self.job.as_ref().ok_or_else(|| err("This turn is no longer active"))
    }

    fn state<R>(&self, look: impl FnOnce(&State) -> R) -> R {
        look(&self.ws.read())
    }

    fn held<R>(&self, work: impl FnOnce(&mut JobState) -> R) -> Result<R> {
        Ok(work(&mut self.job()?.state.lock()))
    }

    fn active(&self) -> bool {
        match (&self.job, &self.turn) {
            (Some(job), _) => {
                let state = self.ws.read();
                let live = self.me.current(&state, &self.bot, job.epoch)
                    && !self.ws.is_closing()
                    && self.me.job_of(&self.bot).is_some_and(|running| Arc::ptr_eq(&running, job));
                live && self.me.current(&state, &self.bot, job.epoch)
            }
            (None, Some(turn)) => {
                let state = self.ws.read();
                if !turn.is_live() || self.ws.is_closing() {
                    return false;
                }
                if !self.me.policy_on() {
                    return true;
                }
                let live = Live::new(&self.ws, &state);
                turn.see(&state, |chat| is_owner_only_chat(&live, chat) && chat.bot_ids.is_none() && chat.bot_id == self.bot)
            }
            _ => false,
        }
    }

    // ── What a retro reads and writes in the files, as the review has them so far ──

    fn mem_path(&self) -> String {
        format!("memory/{}/MEMORY.md", self.bot)
    }

    fn profile_path(&self, file: &str) -> String {
        format!("files/{}/{file}", self.bot)
    }

    /// The file the review started from, so a write is checked against the bytes just seen.
    fn snapshot_base(&self, rel: &str, validated: Option<&str>) -> Result<Option<(bool, Option<String>)>> {
        let job = self.job()?;
        if let Some(found) = job.state.lock().read_base.get(rel) {
            return Ok(Some(found.clone()));
        }
        let full = self.ws.dir().join(rel);
        // A profile edit must be based on the bytes we just checked, not a later disk read.
        let created = validated.is_none_or(str::is_empty) && !full.exists();
        let text = if created { String::new() } else { validated.map(str::to_owned).unwrap_or_else(|| crate::files::read_text(&full).unwrap_or_default()) };
        let info = (created, (!created).then(|| hex(&Sha256::digest(text.as_bytes()))));
        let mut held = job.state.lock();
        held.read_base.insert(rel.to_owned(), info.clone());
        // The text the review started from: only a net addition from here to what commits can be undone.
        held.base_text.insert(rel.to_owned(), text);
        Ok(Some(info))
    }

    fn read_staged_memory(&self) -> Result<String> {
        self.snapshot_base(&self.mem_path(), None)?;
        if let Some(staged) = self.job()?.state.lock().staged.get(&self.mem_path()) {
            return Ok(staged.content.clone());
        }
        let state = self.ws.read();
        let live = Live::new(&self.ws, &state);
        let neighbours = &*self.me.links.memory;
        Memory::new(&live, neighbours).read(&self.bot).map_err(err)
    }

    fn read_staged_profile(&self, file: &str) -> Result<String> {
        if let Some(staged) = self.job()?.state.lock().staged.get(&self.profile_path(file)) {
            return Ok(staged.content.clone());
        }
        let state = self.ws.read();
        let live = Live::new(&self.ws, &state);
        read_profile(&live, &self.bot, file).map_err(err)
    }

    fn own_files(&self) -> Result<Vec<(String, String)>> {
        let mut out = vec![("memory".to_owned(), self.read_staged_memory()?)];
        for file in REVIEW_FILES {
            out.push((file.to_owned(), self.read_staged_profile(file)?));
        }
        Ok(out)
    }

    fn effective_ledger(&self) -> Vec<Value> {
        let pending = self.job.as_ref().map(|job| job.state.lock().pending_ledger.clone());
        self.me.store.ledger(&self.bot, usize::MAX, pending.as_deref())
    }

    /// Each changed target counts once against the limit; undoing a change scored "revert" counts nothing.
    fn spend(&self, target: &str) -> Result<()> {
        let Some(job) = &self.job else { return Ok(()) };
        let key = target_key(&Value::from(target));
        let mut held = job.state.lock();
        if held.counted.contains(&key) {
            return Ok(());
        }
        let limit = job.limit;
        if held.counted.len() as i64 >= limit {
            return Err(err(format!("This review may make {limit} {} and has made them. Stop here.", if limit == 1 { "change" } else { "changes" })));
        }
        held.counted.push(key);
        Ok(())
    }

    /// There is at most one open change per target. Neither a closed change nor another target's score authorizes an undo.
    fn revert_for(&self, target: &str, ledger: &[Value]) -> Result<Option<Value>> {
        let open: Vec<&Value> = ledger.iter().filter(|c| !c.truthy("verdict") && target_key(c.at("target")) == target).collect();
        if open.is_empty() {
            return Ok(None);
        }
        let scored = self.me.store.score(&self.bot, ScoreOptions { now: now(), window_days: 14, min_turns: 30.0 });
        if open.len() != 1 || !scored.iter().any(|s| s.text("id") == open[0].text("id") && s.text("verdict") == Some("revert")) {
            return Err(err(format!("A change to {target} is still being watched. Leave it until its verdict.")));
        }
        Ok(Some(open[0].clone()))
    }

    fn waiting(&self, target: &str) -> Result<bool> {
        let undo = self.revert_for(target, &self.effective_ledger())?;
        self.held(|held| held.writes.push(target.to_owned()))?;
        Ok(undo.is_some())
    }

    fn skill_refusal(&self, name: &str) -> Option<String> {
        let state = self.ws.read();
        if is_protected(&state, &self.bot, name) {
            return Some(format!("{name} is protected: it is never changed with nobody watching. Propose it with hill_propose."));
        }
        self.me.links.skills.refusal(&state, &self.bot, name)
    }

    /// The bot's learned skills as the review has them: saved ones, then what the review changed.
    fn current_learned_skills(&self) -> Result<Vec<(String, Value)>> {
        let mut map: Vec<(String, Value)> = self.state(|state| {
            state
                .bot(&self.bot)
                .map(|bot| bot.extra.get("learnedSkills").map(|list| list.as_array().cloned().unwrap_or_default()).unwrap_or_default())
                .unwrap_or_default()
                .into_iter()
                .map(|skill| (display(skill.at("name")), skill))
                .collect()
        });
        let overlay: Vec<(String, Overlay)> = self.job()?.state.lock().skill_overlay.iter().map(|(name, entry)| (name.clone(), entry.clone())).collect();
        for (name, entry) in overlay {
            match entry {
                Overlay::Save(skill) => match map.iter_mut().find(|(seen, _)| *seen == name) {
                    Some(slot) => slot.1 = skill,
                    None => map.push((name, skill)),
                },
                Overlay::Remove => map.retain(|(seen, _)| *seen != name),
            }
        }
        Ok(map)
    }

    fn saved_skill(&self, name: &str) -> Option<Value> {
        self.state(|state| {
            state
                .bot(&self.bot)
                .and_then(|bot| bot.extra.get("learnedSkills"))
                .and_then(Value::as_array)
                .and_then(|list| list.iter().find(|skill| skill.text("name") == Some(name)).cloned())
        })
    }
}

fn tool(ctx: &Arc<Ctx>, name: &str, description: &str, properties: Value, required: &[&str], handler: Handler) -> Tool {
    let description = if !ctx.automatic && name != "hill_settings" {
        format!("Automatic learning is off. Use only for an explicit owner request. {description}")
    } else {
        description.to_owned()
    };
    let parameters = json!({"type": "object", "properties": properties, "required": required, "additionalProperties": false});
    let ctx = ctx.clone();
    Tool::new(name, description, parameters, move |used: Use| {
        let ctx = ctx.clone();
        async move {
            if !ctx.active() {
                return Err(err("This turn is no longer active"));
            }
            let args = if used.args.is_null() { json!({}) } else { used.args.clone() };
            Ok(Answer::Text(js::stringify(&handler(&ctx, &args)?)))
        }
    })
}

/// The tools a retro has.
pub(crate) fn retro_tools(me: &Arc<Climber>, ws: &Arc<Workspace>, bot: &str, job: &Arc<Job>) -> Vec<Tool> {
    let automatic = me.enabled(&ws.read(), bot);
    if !automatic {
        return Vec::new();
    }
    let ctx = Arc::new(Ctx { me: me.clone(), ws: ws.clone(), bot: bot.to_owned(), job: Some(job.clone()), turn: None, automatic });
    let mut tools = shared_tools(&ctx);
    tools.extend(write_tools(&ctx));
    tools
}

/// The tools of an owner's own turns.
pub struct OwnerTools {
    pub(crate) me: Arc<Climber>,
}

impl ToolSource for OwnerTools {
    fn tools(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Vec<Tool> {
        let me = &self.me;
        let state = ws.read();
        let live = Live::new(ws, &state);
        let Some(bot) = state.bot(&turn.speaking()) else { return Vec::new() };
        let ok = turn.see(&state, |chat| {
            if me.policy_on()
                && (!is_owner_only_chat(&live, chat)
                    || chat.bot_ids.is_some()
                    || chat.bot_id != bot.id
                    || turn.sender.from.is_some()
                    || !turn.sender.also.is_empty())
            {
                return false;
            }
            let message = match &turn.sender.author {
                Some(author) => {
                    let mut message = Message::default();
                    message.extra.insert("author".into(), Value::Object(author.clone()));
                    Some(message)
                }
                // In a group each bot sees only what it said itself: nobody's message is in front of it, and
                // these tools are not offered.
                None => {
                    state.chat(&chat.id).filter(|real| real.bot_ids.is_none()).and_then(|real| real.messages.iter().rev().find(|m| m.role == "user").cloned())
                }
            };
            let proactive = turn.run(&state, |run| json::truthy(run.field("recovery").at("proactiveCheck"))).unwrap_or(false);
            turn.run(&state, |run| crate::text::bot_written(Some(chat), Some(run), message.as_ref(), proactive).is_none()).unwrap_or(false)
        });
        if !ok {
            return Vec::new();
        }
        let automatic = me.enabled(&state, &bot.id);
        let owner_only = turn.see(&state, |chat| is_owner_only_chat(&live, chat));
        let ctx = Arc::new(Ctx { me: me.clone(), ws: ws.clone(), bot: bot.id.clone(), job: None, turn: Some(turn.clone()), automatic });
        drop(state);
        let settings = vec![tool(
            &ctx,
            "hill_settings",
            &format!(
                "Change this bot's self-improvement settings. Use only when the person asks you to in this conversation. maxChanges is how many changes one review may make (a whole number from {} to {}; null goes back to the computer's default); on switches it for the bot. bot names another bot by its name or id. With nothing to change it answers the settings in force.",
                MAX_CHANGES_RANGE.0, MAX_CHANGES_RANGE.1
            ),
            json!({"bot": {"type": "string"}, "maxChanges": {"type": ["integer", "null"]}, "on": {"type": "boolean"}}),
            &[],
            hill_settings,
        )];
        if !automatic && !owner_only {
            return settings;
        }
        let mut list = shared_tools(&ctx);
        list.extend(settings);
        list
    }
}

fn hill_settings(c: &Ctx, args: &Value) -> Result<Value> {
    let target = match args.at("bot") {
        Value::Null if !args.has("bot") => c.state(|state| state.bot(&c.bot).cloned()).ok_or_else(|| err("Unknown bot"))?,
        reference => c.me.find_bot(&c.ws.read(), &display(reference))?,
    };
    if c.me.policy_on() && (target.id != c.bot || args.yes("on")) {
        return Err(err("Use Learning settings to enable learning or change another bot."));
    }
    let mut patch = Map::new();
    if args.has("maxChanges") {
        patch.insert("maxChanges".into(), args.at("maxChanges").clone());
    }
    if args.has("on") {
        patch.insert("on".into(), args.at("on").clone());
    }
    if !patch.is_empty() {
        c.me.set(&c.ws, &target.id, &Value::Object(patch))?;
    }
    c.me.settings_of(&c.ws.read(), &target.id)
}

fn shared_tools(ctx: &Arc<Ctx>) -> Vec<Tool> {
    let str_ = json!({"type": "string"});
    vec![
        tool(
            ctx,
            "hill_pending",
            "Your unreviewed friction signals, one group per pattern: corrections and rules the person stated, tool failures and failed turns, with counts, chats and samples.",
            json!({}),
            &[],
            |c, _| {
                let epoch = c.me.policy_on().then(|| c.me.policy.epoch());
                Ok(json!({"patterns": c.me.store.pending(&c.bot, now(), epoch).into_iter().take(30).collect::<Vec<_>>()}))
            },
        ),
        tool(
            ctx,
            "hill_digest",
            "A compact digest of one of your chats: the person's messages, your replies and failed tools, capped.",
            json!({"chatId": str_, "max": {"type": "integer"}}),
            &["chatId"],
            |c, args| Ok(json!({"digest": c.me.digest(&c.ws, &c.bot, args.at("chatId"), args.at("max"))?})),
        ),
        tool(
            ctx,
            "hill_score",
            "Score open changes using recorded friction per 100 turns. When automatic collection is off, measure an explicit experiment directly and record the result in hill_verdict.note. Do not invent turns.",
            json!({}),
            &[],
            |c, _| Ok(json!({"changes": c.me.store.score(&c.bot, ScoreOptions { now: now(), window_days: 14, min_turns: 30.0 })})),
        ),
        tool(
            ctx,
            "hill_log",
            "Record a change you just made to improve: target (memory, AGENTS.md, USER.md, skill:<name> for a learned skill, or what it is), change (one line), why (the evidence), watch (a case-insensitive regex for the signals it should stop), undo (how to reverse it), revalidate (when the lesson may stop holding, such as \"if the person moves\"), pattern (the hill_pending key it answers).",
            json!({"target": str_, "change": str_, "why": str_, "evidence": str_, "watch": str_, "undo": str_, "revalidate": str_, "pattern": str_, "scope": {"type": "string", "enum": ["own", "shared"]}}),
            &["target", "change", "why"],
            hill_log,
        ),
        tool(
            ctx,
            "hill_verdict",
            "Close a measured change: kept, or reverted once you undid it. For an on-demand experiment include the before and after measurements in note. A learned skill's change is put back by Botkins itself when reverted.",
            json!({"id": str_, "verdict": {"type": "string", "enum": ["kept", "reverted"]}, "note": str_}),
            &["id", "verdict"],
            hill_verdict,
        ),
        tool(
            ctx,
            "hill_reviewed",
            "Mark your signals reviewed up to a time (ISO, not in the future; default now), after a completed review.",
            json!({"through": str_}),
            &[],
            hill_reviewed,
        ),
    ]
}

fn hill_log(c: &Ctx, args: &Value) -> Result<Value> {
    let mut args = args.clone();
    let mut more = json!({});
    if let Some(job) = &c.job {
        more = json!({"retro": job.run_id});
        let extra = more.clone();
        if learned_target(args.at("target")) {
            let name = display(args.at("target"))[6..].to_owned();
            let merged = c.held(|held| (!held.skills.contains_key(&name)).then(|| held.merged_names.get(&name).cloned()).flatten())?;
            if let Some(merged) = merged {
                args["target"] = format!("skill:{merged}").into();
            }
        }
        if !own_target(args.at("target")) && !learned_target(args.at("target")) {
            return Err(err(format!(
                "With nobody watching, only memory, USER.md, AGENTS.md and your learned skills change. Use hill_propose for {}.",
                display(args.at("target"))
            )));
        }
        let target_text = display(args.at("target"));
        if learned_target(args.at("target")) && !c.held(|held| held.skills.contains_key(&target_text[6..]))? {
            return Err(err("Write the skill with skill_write in this review first, then log it."));
        }
        let file = target_key(args.at("target"));
        if REVIEW_FILES.contains(&file.as_str()) {
            let additions = c.held(|held| held.profile_additions.get(&file).cloned())?;
            let line = added_profile_line(additions.as_deref(), &display(args.at("change")));
            let copies = line.as_ref().and_then(|line| line_counts(&profile_lines(&c.read_staged_profile(&file).ok()?)).get(line).copied());
            let (Some(line), Some(copies)) = (line, copies.filter(|copies| *copies > 0)) else {
                return Err(err(format!("Log the exact line you added to {file} with profile_write in this review.")));
            };
            args["change"] = line.into();
            more = json!({"retro": job.run_id, "verifiedProfileCopies": copies});
        }
        if file == "memory" {
            // Bound only to a line memory_save added in this review; "Already remembered" adds nothing to bind.
            let body = without_bullet(js::trim(&display(args.at("change")))).to_owned();
            let added: Vec<String> = c.held(|held| held.memory_additions.iter().filter(|line| without_bullet(line) == body).cloned().collect())?;
            if added.len() == 1 {
                let staged = c.read_staged_memory()?.split('\n').filter(|line| *line == added[0]).count();
                more["verifiedMemoryLine"] = added[0].clone().into();
                more["verifiedMemoryCopies"] = staged.into();
            }
        }
        c.spend(&target_text)?;
        if learned_target(args.at("target")) {
            let name = target_text[6..].to_owned();
            let written = c.held(|held| held.skills.get(&name).cloned())?;
            if let Some(written) = written {
                // Botkins keeps what puts the skill back, so a revert restores it exactly, and what it saved,
                // so the person's Undo can tell a later edit apart (undoCheck).
                let saved = c.current_learned_skills()?.into_iter().find(|(seen, _)| *seen == name).map(|(_, skill)| skill);
                more = json!({"retro": job.run_id});
                more["restore"] = match &written {
                    Some(skill) => json!({"skill": skill}),
                    None => json!({"remove": true}),
                };
                if let Some(saved) = saved {
                    more["skillHash"] = skill_hash(&saved).into();
                }
                args["undo"] = match &written {
                    Some(skill) => format!("restore the previous SKILL.md of {}", display(skill.at("name"))),
                    None => format!("remove learned skill {name}"),
                }
                .into();
            }
        }
        let _ = extra;
        let record = c.me.store.build_log_record(&c.bot, &args, now(), &more, &c.effective_ledger())?;
        c.held(|held| {
            held.pending_ledger.push(record.clone());
            held.changes.push(record.clone());
        })?;
        return Ok(public_change(&record));
    }
    let record = c.me.store.log(&c.bot, &args, now(), &more)?;
    Ok(public_change(&record))
}

fn hill_verdict(c: &Ctx, args: &Value) -> Result<Value> {
    let (id, verdict) = (display(args.at("id")), display(args.at("verdict")));
    let note = args.at("note").as_str().filter(|note| !note.is_empty());
    let ledger = c.effective_ledger();
    let change = ledger.iter().find(|row| row.text("id") == Some(id.as_str())).cloned();
    let file = change.as_ref().map(|change| target_key(change.at("target"))).unwrap_or_else(|| "undefined".into());
    if let Some(job) = &c.job {
        if verdict == "reverted" && REVIEW_FILES.contains(&file.as_str()) && !job.state.lock().profile_undo_ids.contains(&id) {
            let current = c.read_staged_profile(&file)?;
            let seen = job.state.lock().seen_profile_lines.get(&file).cloned();
            let line = match &change {
                Some(change) => profile_undo_line(change, &profile_lines(&current), &ledger, seen.as_ref()).map_err(err)?,
                None => None,
            };
            if let Some(line) = &line
                && profile_undo_result(&current, line).is_none()
            {
                return Err(err(UNCERTAIN_UNDO));
            }
            if c.revert_for(&file, &ledger)?.and_then(|row| row.text("id").map(str::to_owned)).as_deref() != Some(id.as_str()) || line.is_some() {
                return Err(err(format!("First undo this change in {file} with profile_write, then record its verdict.")));
            }
        }
        let extra = json!({"retro": job.run_id});
        let (found, record) = c.me.store.build_verdict_record(&id, &verdict, note, now(), &extra, &ledger)?;
        let mut shown = record.clone();
        shown["change"] = change.as_ref().map_or(Value::Null, |change| change.at("change").clone());
        shown["target"] = change.as_ref().map_or(Value::Null, |change| change.at("target").clone());
        c.held(|held| {
            held.pending_ledger.push(record.clone());
            held.pending_verdicts.push((verdict.clone(), found));
            held.verdicts.push(shown);
        })?;
        return Ok(record);
    }
    if verdict == "reverted"
        && let Some(change) = &change
    {
        c.me.revert_skill(&c.ws, &c.bot, change)?;
    }
    let record = c.me.store.decide(&c.bot, &id, &verdict, note, now(), &json!({}))?;
    if verdict == "kept"
        && let Some(change) = &change
        && c.state(|state| c.me.enabled(state, &c.bot))
    {
        c.me.maybe_promote(&c.ws, &c.bot, change)?;
    }
    Ok(record)
}

fn hill_reviewed(c: &Ctx, args: &Value) -> Result<Value> {
    let t = if args.has("through") { time::parse(&display(args.at("through"))).map(|t| t as f64).unwrap_or(f64::NAN) } else { now() as f64 };
    if !t.is_finite() || t > (now() + 1000) as f64 {
        return Err(err("Give a time that is not in the future."));
    }
    if let Some(job) = &c.job {
        let mut held = job.state.lock();
        let next = held.pending_reviewed.unwrap_or(0).max(t as i64);
        held.pending_reviewed = Some(next);
        return Ok(json!({"reviewed": time::iso(next)}));
    }
    c.me.store.mark_reviewed(&c.bot, t as i64)
}

fn write_tools(ctx: &Arc<Ctx>) -> Vec<Tool> {
    let str_ = json!({"type": "string"});
    let files = json!(PROFILE_FILES);
    vec![
        tool(ctx, "memory_read", "Read your whole memory.", json!({}), &[], |c, _| Ok(json!({"memory": c.read_staged_memory()?}))),
        tool(
            ctx,
            "profile_read",
            &format!("Read one of your profile files: {}.", PROFILE_FILES.join(", ")),
            json!({"file": {"type": "string", "enum": files}}),
            &["file"],
            |c, args| {
                let file = display(args.at("file"));
                let text = c.read_staged_profile(&file)?;
                // Keep the highest count observed in any one read. Repeated headings and fences are legitimate.
                let counts = line_counts(&profile_lines(&text));
                c.held(|held| {
                    let seen = held.seen_profile_lines.entry(file.clone()).or_default();
                    for (line, count) in counts {
                        let top = seen.get(&line).unwrap_or(0).max(count);
                        seen.note(&line, top);
                    }
                })?;
                Ok(json!({"text": text}))
            },
        ),
        tool(
            ctx,
            "memory_save",
            "Remember one durable non-profile fact or standing decision the person stated (not facts about the person, which go in USER.md, not your working habits, which go in AGENTS.md, and not your voice or style, which goes in PERSONALITY.md via hill_propose). Avoid duplicates across memory and profile files. Call hill_log (target memory) only after verifying a new addition.",
            json!({"text": str_}),
            &["text"],
            memory_save,
        ),
        tool(ctx, "memory_forget", "Take back a memory that one of your logged changes added (a revert).", json!({"text": str_}), &["text"], memory_forget),
        tool(
            ctx,
            "profile_write",
            &format!(
                "Replace the entire profile file with text, not just the new lines. Use profile_read if you lack the full contents. Preserve current lines and leave out owner deletions. Only remove the exact line scored revert for this file, then record hill_verdict reverted for that change. Route by subject: AGENTS.md holds how you work, USER.md holds who the person is (never your own style), TOOLS.md holds device notes, and PROACTIVE_PREFERENCES.md holds all alert rules. Voice and style corrections belong in PERSONALITY.md (hill_propose). Stay within {}. Never put durable facts or standing decisions in USER.md (use memory) and never spill into another file when the right target is being watched.",
                BUDGET.iter().map(|(file, n)| format!("{n} lines for {file}")).collect::<Vec<_>>().join(", ")
            ),
            json!({"file": {"type": "string", "enum": REVIEW_FILES}, "text": str_, "previous": {"type": "string", "description": "Ignored. Accepted for older callers."}}),
            &["file", "text"],
            profile_write,
        ),
        tool(
            ctx,
            "skill_list",
            "The skills your sessions see, first of each name winning, with where each comes from: learned (yours, from reviews), private (your template's), marketplace, shared or built-in.",
            json!({}),
            &[],
            skill_list,
        ),
        tool(ctx, "skill_read", "Read one of your skills' SKILL.md by name.", json!({"name": str_}), &["name"], skill_read),
        tool(
            ctx,
            "skill_write",
            &format!(
                "Create or improve one of your learned skills: a repeatable procedure of 3+ steps, or a tool quirk that cost a retry. Giving the name of a shared or built-in skill makes your own private version of it, for you only; the shared copy never changes. If a near-duplicate active learned skill already exists, Botkins merges into it instead of creating a duplicate. SKILL.md only: name (lowercase-dashes), description (when to use it, starting \"Use when…\", up to {} characters) and instructions (no header, up to {} lines: the steps, the gotcha, the check that proves it worked). Optional measurement fields: proxy, successCriterion, windowDays (default 21), rationale. Call hill_log with target skill:<name> only after verifying the saved change.",
                SKILL_LIMITS.description, SKILL_LIMITS.lines
            ),
            json!({
                "name": str_, "description": str_, "instructions": str_, "proxy": str_, "successCriterion": str_,
                "windowDays": {"type": "integer", "minimum": 1, "maximum": 365}, "rationale": str_,
                "evidence": {"type": "array", "items": {"type": "object"}},
            }),
            &["name", "description", "instructions"],
            skill_write,
        ),
        tool(
            ctx,
            "skill_remove",
            "Remove a learned skill that a logged change of yours created (a revert or a cleanup). Other skills: propose with hill_propose.",
            json!({"name": str_}),
            &["name"],
            skill_remove,
        ),
        tool(
            ctx,
            "hill_propose",
            "Propose a change you may not make unattended (a shared skill's own copy, the wiki, IDENTITY.md, PERSONALITY.md, another bot, a deletion) to the person, as one Idea on their Today board.",
            json!({"title": str_, "body": str_}),
            &["title", "body"],
            hill_propose,
        ),
    ]
}

fn memory_save(c: &Ctx, args: &Value) -> Result<Value> {
    let base = c.snapshot_base(&c.mem_path(), None)?;
    let files = c.own_files()?;
    let text = args.at("text");
    let given = if text.is_null() { String::new() } else { js::string(text) };
    let norm = fold(strip_marker(&given));
    let memory = files[0].1.clone();
    if !norm.is_empty() && entry_lines(&memory).contains(&norm) {
        return Ok(json!({"saved": true, "note": "Already remembered."}));
    }
    if let Some(dup) = cross_file_duplicate("memory", &given, &files) {
        return Err(err(format!("That line is already stored in {}. Do not duplicate entries across memory and your profile files.", dup.file)));
    }
    let raw = match text.as_str() {
        Some(text) => squeeze(js::trim(text)),
        None => String::new(),
    };
    if raw.is_empty() {
        return Err(err("Give the fact to remember as a short sentence."));
    }
    if js::len(&raw) > ENTRY_MAX {
        return Err(err(format!("Keep each memory under {ENTRY_MAX} characters. Save long material as a file instead.")));
    }
    let clean = strip_marker(&raw);
    let entry = format!("- {clean}");
    let trimmed = memory.trim_end_matches('\n');
    let prev: Vec<&str> = if trimmed.is_empty() { Vec::new() } else { trimmed.split('\n').collect() };
    if prev.iter().any(|line| js::trim(line) == entry) {
        return Ok(json!({"saved": true, "note": "Already remembered."}));
    }
    let next = js::trim(&prev.iter().copied().chain(std::iter::once(entry.as_str())).collect::<Vec<_>>().join("\n").replace("\r\n", "\n")).to_owned();
    if js::len(&next) > MEMORY_MAX {
        return Err(err(format!("Memory holds up to {} characters. Remove what is no longer needed first.", js::grouped(MEMORY_MAX as f64))));
    }
    if !c.waiting("memory")? {
        c.spend("memory")?;
    }
    let path = c.mem_path();
    c.held(|held| {
        held.staged.insert(path, Staged { content: format!("{next}\n"), summary: "Updated MEMORY.md".into(), base });
        // What this review really added, the only thing an owner's Undo may take back.
        held.memory_additions.push(entry);
    })?;
    Ok(json!({"saved": true}))
}

/// `line.replace(/^\s*[-*]\s+/, "")`.
fn strip_marker(text: &str) -> &str {
    let rest = js::trim_start(text);
    match rest.strip_prefix(['-', '*']) {
        Some(after) if after.chars().next().is_some_and(js::is_space) => js::trim_start(after),
        _ => text,
    }
}

/// `text.replace(/\s*\n+\s*/g, " ")`.
fn squeeze(text: &str) -> String {
    let mut out = String::new();
    let mut pending = String::new();
    let mut broke = false;
    for c in text.chars() {
        if js::is_space(c) {
            pending.push(c);
            broke |= c == '\n';
        } else {
            if !pending.is_empty() {
                out.push_str(&if broke { " ".to_owned() } else { std::mem::take(&mut pending) });
            }
            pending.clear();
            broke = false;
            out.push(c);
        }
    }
    out.push_str(&pending);
    out
}

fn memory_forget(c: &Ctx, args: &Value) -> Result<Value> {
    let refused = || err("With nobody watching, only memories a logged change added can be forgotten. Propose others with hill_propose.");
    let text = args.text("text").map(js::trim).filter(|text| js::len(text) >= 4).ok_or_else(refused)?;
    let needle = text.to_lowercase();
    let added: Vec<String> = c.effective_ledger().iter().map(|row| display(row.at("change"))).collect();
    if !added.iter().any(|change| change.to_lowercase().contains(&needle)) {
        return Err(refused());
    }
    let base = c.snapshot_base(&c.mem_path(), None)?;
    let staged = c.read_staged_memory()?;
    let raw = staged.trim_end_matches('\n');
    let lines: Vec<&str> = if raw.is_empty() { Vec::new() } else { raw.split('\n').collect() };
    let bullet = |line: &str| {
        let rest = js::trim_start(line);
        rest.strip_prefix(['-', '*']).is_some_and(|after| after.chars().next().is_some_and(js::is_space))
    };
    let kept: Vec<&str> = lines.iter().copied().filter(|line| !(bullet(line) && line.to_lowercase().contains(&needle))).collect();
    if kept.len() == lines.len() {
        return Err(err("No memory matches that. Use memory_read to see what is saved."));
    }
    let gone = lines.len() - kept.len();
    if gone > 5 {
        return Err(err(format!("That matches {gone} memories. Give more of the one to forget.")));
    }
    let clean = js::trim(&kept.join("\n").replace("\r\n", "\n")).to_owned();
    let path = c.mem_path();
    c.held(|held| {
        held.writes.push("memory".into());
        held.staged
            .insert(path, Staged { content: if clean.is_empty() { String::new() } else { format!("{clean}\n") }, summary: "Forgot memory entry".into(), base });
    })?;
    Ok(json!({"forgotten": gone}))
}

fn profile_write(c: &Ctx, args: &Value) -> Result<Value> {
    let file = display(args.at("file"));
    if !REVIEW_FILES.contains(&file.as_str()) {
        return Err(err(format!("Choose one of {}.", REVIEW_FILES.join(", "))));
    }
    let Some(text) = args.text("text") else { return Err(err("Give the file text.")) };
    let files = c.own_files()?;
    let before = files.iter().find(|(name, _)| *name == file).map(|(_, text)| text.clone()).unwrap_or_default();
    let result = json!({"saved": file, "bytes": text.len()});
    if text == before {
        let mut result = result;
        result["unchanged"] = true.into();
        return Ok(result);
    }
    let ledger = c.effective_ledger();
    // Closing the verdict must not let a second write replace the checked undo in this review.
    let undone = c.job()?.state.lock().profile_undo_ids.clone();
    if !undone.is_empty() && ledger.iter().any(|row| undone.contains(row.text("id").unwrap_or_default()) && target_key(row.at("target")) == file) {
        return Err(err(format!("This undo is complete. Leave {file} unchanged for the rest of this review.")));
    }
    let undo = c.revert_for(&file, &ledger)?;
    let delta = profile_delta(&before, text);
    let seen = c.job()?.state.lock().seen_profile_lines.get(&file).cloned();
    let undo_line = match &undo {
        Some(undo) => profile_undo_line(undo, &delta.current, &ledger, seen.as_ref()).map_err(err)?,
        None => None,
    };
    let undo_lines: Vec<String> = undo_line.iter().cloned().collect();
    if let Some(refused) = profile_refusal(&file, &delta, &undo_lines, Some(&files), seen.as_ref()) {
        return Err(err(refused));
    }
    if undo.is_some() && (!delta.added.is_empty() || !undo_line.as_ref().is_some_and(|line| delta.removed.contains(line))) {
        return Err(err(format!("Only undo the exact line scored revert for {file}.")));
    }
    if undo.is_none() {
        c.spend(&file)?;
    }
    let rel = c.profile_path(&file);
    let base = c.snapshot_base(&rel, Some(&before))?;
    c.held(|held| {
        held.staged.insert(rel, Staged { content: text.to_owned(), summary: js::head(&format!("Updated {file}"), 140).to_owned(), base });
        held.writes.push(file.clone());
        if let Some(undo) = &undo {
            held.profile_undo_ids.insert(undo.text("id").unwrap_or_default().to_owned());
        }
        if !delta.added.is_empty() {
            held.profile_additions.entry(file.clone()).or_default().extend(delta.added.iter().cloned());
        }
    })?;
    Ok(result)
}

fn skill_list(c: &Ctx, _: &Value) -> Result<Value> {
    let effective = c.state(|state| c.me.links.skills.effective(state, &c.bot));
    let mut list: Vec<Value> = Vec::new();
    for skill in &effective {
        let mut item = Map::new();
        for key in ["name", "description", "source"] {
            item.insert(key.into(), skill.at(key).clone());
        }
        if skill.truthy("off") {
            item.insert("off".into(), true.into());
        }
        if skill.text("source") != Some("learned") && c.skill_refusal(skill.text("name").unwrap_or_default()).is_some() {
            item.insert("locked".into(), true.into());
        }
        list.push(Value::Object(item));
    }
    let overlay: Vec<(String, Overlay)> = c.job()?.state.lock().skill_overlay.iter().map(|(name, entry)| (name.clone(), entry.clone())).collect();
    for (name, entry) in overlay {
        let at = list.iter().position(|item| item.text("name") == Some(name.as_str()));
        match &entry {
            Overlay::Save(skill) if is_active(skill) => {
                let item = json!({"name": name, "description": skill.at("description"), "source": "learned"});
                match at {
                    Some(at) => list[at] = item,
                    None => list.insert(0, item),
                }
            }
            _ => {
                if let Some(at) = at
                    && list[at].text("source") == Some("learned")
                {
                    list.remove(at);
                }
            }
        }
    }
    Ok(json!({"skills": list}))
}

fn skill_read(c: &Ctx, args: &Value) -> Result<Value> {
    let name = display(args.at("name"));
    let staged = c.job()?.state.lock().skill_overlay.get(&name).cloned();
    if let Some(Overlay::Save(skill)) = &staged
        && is_active(skill)
    {
        let text = format!(
            "---\nname: {}\ndescription: {}\n---\n\n{}\n",
            display(skill.at("name")),
            js::stringify(skill.at("description")),
            display(skill.at("instructions"))
        );
        return Ok(json!({"name": name, "source": "learned", "text": js::head(&text, 12_000)}));
    }
    let effective = c.state(|state| c.me.links.skills.effective(state, &c.bot));
    let found = effective.iter().find(|skill| skill.text("name") == Some(name.as_str()));
    let gone = match &staged {
        Some(Overlay::Remove) => true,
        Some(Overlay::Save(skill)) => !is_active(skill),
        None => false,
    };
    let Some((found, path)) = found
        .and_then(|found| found.filled("path").map(|path| (found, path.to_owned())))
        .filter(|(found, _)| !(gone && found.text("source") == Some("learned")))
    else {
        return Err(err(format!("You have no skill named {}.", js::head(&name, 64))));
    };
    let text = crate::files::read_text(&std::path::Path::new(&path).join("SKILL.md"))
        .ok_or_else(|| err(format!("You have no skill named {}.", js::head(&name, 64))))?;
    Ok(json!({"name": name, "source": found.at("source"), "text": js::head(&text, 12_000)}))
}

fn skill_write(c: &Ctx, args: &Value) -> Result<Value> {
    let job = c.job()?;
    let skill = learned_skill_text(args)?;
    let at = now();
    let current = c.current_learned_skills()?;
    let current_list: Vec<Value> = current.iter().map(|(_, skill)| skill.clone()).collect();
    let active_list = active_learned_skills(&current_list);
    let name = display(skill.at("name"));
    let snapshot_original = |name: &str| {
        let mut held = job.state.lock();
        if held.skills.contains_key(name) {
            return;
        }
        let orig = c.saved_skill(name);
        let saved = orig.map(|orig| {
            let mut copy = Map::new();
            for key in ["name", "description", "instructions"] {
                copy.insert(key.into(), orig.at(key).clone());
            }
            for key in ["at", "updatedAt"] {
                if orig.truthy(key) {
                    copy.insert(key.into(), orig.at(key).clone());
                }
            }
            copy.insert("measure".into(), if orig.truthy("measure") { orig.at("measure").clone() } else { Value::Null });
            Value::Object(copy)
        });
        held.skills.insert(name.to_owned(), saved);
    };
    // The signals that triggered the skill.
    let triggering: Vec<Value> = {
        let mut out: Vec<Value> = Vec::new();
        if let Some(signal) = &job.plan.signal {
            out.push(signal.clone());
        }
        let reviewed = c.me.store.state(&c.bot).at("reviewed").as_f64().unwrap_or(0.0);
        let all = c.me.store.signals(&c.bot);
        let pool: Vec<&Value> = all.iter().filter(|r| r.at("t").as_f64().is_some_and(|t| t > reviewed)).collect();
        let source_pool: Vec<&Value> = if pool.is_empty() { all[all.len().saturating_sub(12)..].iter().collect() } else { pool };
        let needle = format!("{} {} {}", name, display(skill.at("description")), args.text("proxy").unwrap_or_default()).to_lowercase();
        let tokens: Vec<String> = needle.split(|ch: char| !ch.is_ascii_alphanumeric()).filter(|word| word.len() >= 4).map(str::to_owned).collect();
        let key = job.plan.signal.as_ref().and_then(|signal| signal.filled("key").map(str::to_owned));
        let matched: Vec<&Value> = source_pool
            .iter()
            .copied()
            .filter(|r| {
                if key.as_deref().is_some_and(|key| r.text("key") == Some(key)) {
                    return true;
                }
                let hay = format!("{} {} {} {}", opt(r.at("text")), opt(r.at("tool")), opt(r.at("error")), opt(r.at("key"))).to_lowercase();
                tokens.iter().any(|token| hay.contains(token.as_str()))
            })
            .collect();
        let chosen = if matched.is_empty() { source_pool } else { matched };
        out.extend(chosen[chosen.len().saturating_sub(6)..].iter().map(|row| (*row).clone()));
        out
    };
    let incoming = {
        let state = c.ws.read();
        let live = Live::new(&c.ws, &state);
        build_initial_skill_measure(&MeasureInput {
            ground: Some(&live),
            bot_id: Some(&c.bot),
            skill: skill.clone(),
            signals: triggering,
            pattern: String::new(),
            watch: String::new(),
            proxy: args.has("proxy").then(|| args.at("proxy").clone()),
            success_criterion: args.has("successCriterion").then(|| args.at("successCriterion").clone()),
            window_days: args.has("windowDays").then(|| args.at("windowDays").clone()),
            rationale: args.has("rationale").then(|| args.at("rationale").clone()),
            evidence: args.has("evidence").then(|| args.at("evidence").clone()),
            now: at,
        })?
    };
    let exact = current.iter().find(|(seen, _)| *seen == name).map(|(_, skill)| skill.clone());
    if exact.is_none()
        && let Some(near) = find_near_duplicate_skill(&skill, &active_list)
    {
        let near_name = display(near.at("name"));
        if let Some(refused) = c.skill_refusal(&near_name) {
            return Err(err(refused));
        }
        let target = format!("skill:{near_name}");
        if !c.waiting(&target)? {
            c.spend(&target)?;
        }
        let state = c.ws.read();
        let live = Live::new(&c.ws, &state);
        let merged = merge_learned_skill(&near, &skill, Some(&incoming), SKILL_LIMITS, at, Some(&live))?;
        drop(state);
        let mut held = job.state.lock();
        held.merged_names.insert(name.clone(), near_name.clone());
        drop(held);
        snapshot_original(&near_name);
        let mut held = job.state.lock();
        held.pending_skills.push((near_name.clone(), Overlay::Save(merged.clone())));
        held.skill_overlay.insert(near_name.clone(), Overlay::Save(merged));
        return Ok(json!({"saved": near_name, "merged": true, "mergedFrom": name, "log": format!("hill_log target {target}")}));
    }
    if let Some(refused) = c.skill_refusal(&display(args.at("name"))) {
        return Err(err(refused));
    }
    let target = format!("skill:{name}");
    if !c.waiting(&target)? {
        c.spend(&target)?;
    }
    let was_active = exact.as_ref().is_some_and(is_active);
    if !was_active && active_list.len() >= MAX_ACTIVE_LEARNED_SKILLS {
        return Err(err("A bot keeps up to 20 active learned skills. Improve, retire, or remove one first."));
    }
    let earlier: Vec<Value> = exact.as_ref().map(|exact| exact.at("measure").list("evidence").to_vec()).unwrap_or_default();
    let evidence: Vec<Value> = earlier.iter().chain(incoming.list("evidence")).cloned().collect();
    let measure = match exact.as_ref().filter(|exact| was_active && exact.truthy("measure")) {
        Some(exact) => {
            let mut next = exact.at("measure").clone();
            let window = json::whole(args.at("windowDays"))
                .filter(|days| args.at("windowDays").is_number() && (1..=365).contains(days))
                .or_else(|| json::whole(exact.at("measure").at("windowDays")))
                .unwrap_or(DEFAULT_REVIEW_WINDOW_DAYS);
            next["evidence"] = Value::Array(dedupe_evidence(&evidence, 12));
            for key in ["proxy", "successCriterion", "rationale"] {
                if args.text(key).is_some_and(|text| !js::trim(text).is_empty()) {
                    next[key] = incoming.at(key).clone();
                }
            }
            if json::whole(args.at("windowDays")).is_some() && args.at("windowDays").is_number() {
                next["windowDays"] = window.into();
            }
            next
        }
        None => {
            let mut next = incoming.clone();
            next["evidence"] = Value::Array(dedupe_evidence(&evidence, 12));
            next
        }
    };
    let mut to_save = skill.clone();
    to_save["measure"] = measure;
    snapshot_original(&name);
    {
        let mut held = job.state.lock();
        held.pending_skills.push((name.clone(), Overlay::Save(to_save.clone())));
        held.skill_overlay.insert(name.clone(), Overlay::Save(to_save));
    }
    let mut out = json!({"saved": name});
    out[if exact.is_some() { "replaced" } else { "created" }] = true.into();
    out["log"] = format!("hill_log target {target}").into();
    Ok(out)
}

fn opt(value: &Value) -> String {
    if value.is_null() { String::new() } else { js::string(value) }
}

fn skill_remove(c: &Ctx, args: &Value) -> Result<Value> {
    let name = display(args.at("name"));
    let target = format!("skill:{name}");
    let ledger = c.effective_ledger();
    let created = ledger.iter().any(|row| row.text("target") == Some(target.as_str()) && row.at("restore").yes("remove"));
    let has = c.current_learned_skills()?.iter().any(|(seen, _)| *seen == name);
    if !created || !has {
        return Err(err("With nobody watching, only a learned skill a logged change of yours created can be removed. Propose others with hill_propose."));
    }
    if !c.waiting(&target)? {
        c.spend(&target)?;
    }
    c.held(|held| {
        held.pending_skills.push((name.clone(), Overlay::Remove));
        held.skill_overlay.insert(name.clone(), Overlay::Remove);
    })?;
    Ok(json!({"removed": name}))
}

fn hill_propose(c: &Ctx, args: &Value) -> Result<Value> {
    let job = c.job()?;
    let limit = job.limit;
    let over = {
        let mut held = job.state.lock();
        held.proposals += 1;
        held.proposals > limit
    };
    if over {
        return Err(err(format!("Propose at most {limit} {} per review.", if limit == 1 { "thing" } else { "things" })));
    }
    let (title, body) = (display(args.at("title")), display(args.at("body")));
    // Quiet learning: the proposal waits in the learning history, not on Today.
    let quiet = c.me.policy_on() && c.state(|state| c.me.policy.shows_updates(state, &c.bot) != Some(true));
    if quiet {
        let id = c.me.keep_proposal(&c.bot, &title, &body, "idea", now())?;
        return Ok(json!({"proposed": id, "kept": "history"}));
    }
    let mut card = Map::new();
    card.insert("kind".into(), "idea".into());
    card.insert("title".into(), clip(&title, 120).into());
    card.insert("body".into(), scrub(js::head(&body, 4000)).into());
    card.insert("source".into(), "Self-improvement".into());
    let item = c.me.links.board.post(&c.ws, &c.bot, card).ok_or_else(|| err("There is no board to post to."))?;
    Ok(json!({"proposed": item.at("id")}))
}
