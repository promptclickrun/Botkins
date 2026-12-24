//! A bot's own skills: the ones its template bundles, the ones it learned, and the ones it took from a marketplace.
//!
//! Follows `botSkillDirectory` to `removeBotCatalogSkills` of `Integrations`, and `effectiveSkills`, `skillsFor` and `initializeBots` after them.
//! Each kind lives in a folder named for the bot, outside every shared skills folder, and none of them is ever a link.

use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};

use bk_base::{Error, Json, JsonMut, Result, Value, js, json, refuse};
use bk_learning::skills::{MAX_ACTIVE_LEARNED_SKILLS, active_learned_skills, is_retired_skill, next_skill_updated_at, validate_skill_measure};
use bk_memory::live::Live;
use bk_plugins::{
    install_bots::{Who, apply_install_defaults, change_private_skill, shared_skill_off},
    template_bundle::template_bundle,
    util::{locale_compare, system_join},
};
use bk_state::{Bot, State};

use crate::{
    catalog::{Kind, Read},
    disk::{self, exists, is_link, is_skill_name, make_dir, make_dirs, make_temp_dir, remove_all, rename, skill_file, write_new},
    keeper::{COMMAND_SKILL, SkillKeeper, is_script},
    shared::linked_paths,
    sheet::{Sheet, has, strings},
};

fn uuid8() -> String {
    bk_base::uuid()[..8].to_owned()
}

/// The learned skills of a bot that are not retired.
fn active(bot: &Value) -> Vec<Value> {
    active_learned_skills(bot.list("learnedSkills"))
}

impl SkillKeeper {
    // ── what a bot's template bundles ────────────────────────────────────────────────────────────────────────────────────────────

    /// Writes the skills of a bot's bundle to its folder. Never overwrites a skill: a folder that is there is refused.
    pub fn install_bot_skills_of(&self, bot_id: &str, bundle_skills: &Value, scripts: &Value) -> Result<PathBuf> {
        let bundle = template_bundle(Some(&json!({ "skills": bundle_skills })), false)?.unwrap_or(Value::Null);
        let skills = bundle.list("skills");
        for skill in skills {
            let name = skill.text("name").unwrap_or_default();
            if name == COMMAND_SKILL || scripts.as_object().is_some_and(|scripts| scripts.contains_key(name)) {
                return Err(Error::new(format!("A command on this computer already uses the skill name {name}.")));
            }
        }
        let dir = self.bot_skill_directory(bot_id)?;
        if let Some(parent) = dir.parent() {
            make_dirs(parent, Some(0o700))?;
        }
        // Only remove a directory created by this installation. Never overwrite an existing skill.
        make_dir(&dir, Some(0o700))?;
        let written = (|| -> Result<()> {
            for skill in skills {
                let folder = dir.join(skill.text("name").unwrap_or_default());
                make_dir(&folder, Some(0o700))?;
                write_new(
                    &folder.join("SKILL.md"),
                    skill_file(skill.text("name").unwrap_or_default(), skill.at("description"), skill.text("instructions").unwrap_or_default()).as_bytes(),
                    0o600,
                )?;
            }
            Ok(())
        })();
        if let Err(error) = written {
            let _ = remove_all(&dir);
            return Err(error);
        }
        Ok(dir)
    }

    /// Writes the skills of a bot's bundle to its folder.
    pub fn install_bot_skills(&self, bot: &Bot) -> Result<()> {
        let scripts = self.workspace()?.read().key("skills").at("scripts").clone();
        let bundle = bot.extra.get("bundle").map_or(Value::Null, |bundle| bundle.at("skills").clone());
        self.install_bot_skills_of(&bot.id, &bundle, &scripts).map(|_| ())
    }

    /// Takes a bot's bundled skills away.
    pub fn remove_bot_skills(&self, bot: &Bot) -> Result<()> {
        remove_all(&self.bot_skill_directory(&bot.id)?)
    }

    // ── what a bot learned ───────────────────────────────────────────────────────────────────────────────────────────────────────

    /// Writes the bot's active learned skills folder again from `bot.learnedSkills`, whole, then swaps it in.
    pub fn install_learned_skills_of(&self, bot_id: &str, bot: &Value) -> Result<Option<PathBuf>> {
        let dir = self.learned_skill_directory(bot_id)?;
        let skills = active(bot);
        if skills.is_empty() {
            remove_all(&dir)?;
            return Ok(None);
        }
        if let Some(parent) = dir.parent() {
            make_dirs(parent, Some(0o700))?;
        }
        if is_link(&dir) {
            return Err(Error::new("The learned skills folder cannot be a symbolic link."));
        }
        let next = PathBuf::from(format!("{}.{}.new", dir.display(), uuid8()));
        make_dir(&next, Some(0o700))?;
        let swapped = (|| -> Result<()> {
            for skill in &skills {
                let folder = next.join(skill.text("name").unwrap_or_default());
                make_dir(&folder, Some(0o700))?;
                write_new(
                    &folder.join("SKILL.md"),
                    skill_file(skill.text("name").unwrap_or_default(), skill.at("description"), skill.text("instructions").unwrap_or_default()).as_bytes(),
                    0o600,
                )?;
            }
            let old = PathBuf::from(format!("{}.{}.old", dir.display(), uuid8()));
            if exists(&dir) {
                rename(&dir, &old)?;
            }
            rename(&next, &dir)?;
            remove_all(&old)
        })();
        if let Err(error) = swapped {
            let _ = remove_all(&next);
            return Err(error);
        }
        Ok(Some(dir))
    }

    /// Writes the learned skills of a bot of the state again.
    pub fn install_learned_skills(&self, bot_id: &str) -> Result<()> {
        let ws = self.workspace()?;
        let bot = ws.read().bot(bot_id).and_then(|bot| serde_json::to_value(bot).ok());
        let Some(bot) = bot else { refuse!("Unknown bot") };
        self.install_learned_skills_of(bot_id, &bot).map(|_| ())
    }

    /// Takes the folder of what a bot learned away.
    pub fn remove_learned_skills(&self, bot: &Bot) -> Result<()> {
        remove_all(&self.learned_skill_directory(&bot.id)?)
    }

    /// Why a name can't be a learned skill of this bot, or nothing: a command's name, or a skill the person switched off.
    pub(crate) fn learned_refusal(skills: &Value, bot: &Value, name: &str) -> Option<String> {
        if !is_skill_name(name) {
            return Some("Name the skill with lowercase letters, numbers and dashes (up to 64).".into());
        }
        if name == COMMAND_SKILL || is_script(skills, name) {
            return Some(format!("{name} is a command on this computer, not a skill to change."));
        }
        if has(skills.at("disabled"), name) || has(bot.at("skillsOff"), name) {
            return Some(format!("The person switched {name} off. Leave it off."));
        }
        None
    }

    /// Replaces one learned skill of a bot, or takes it away (`record` is nothing), and writes the folder; if that fails the bot is as it was.
    fn write_learned(&self, sheet: &mut Sheet, bot_id: &str, name: &str, record: Option<Value>) -> Result<()> {
        let mut failure: Option<Error> = None;
        let mut next: Vec<Value> = sheet
            .bot(bot_id)
            .map(|bot| bot.list("learnedSkills").iter().filter(|skill| skill.text("name") != Some(name)).cloned().collect())
            .unwrap_or_default();
        next.extend(record);
        // (The JavaScript throws out of the change when the folder cannot be written, and puts the list back: nothing else was touched.)
        let before = sheet.doc.clone();
        next.sort_by(|a, b| locale_compare(a.text("name").unwrap_or_default(), b.text("name").unwrap_or_default()));
        change_private_skill(&mut sheet.doc, bot_id, name, |bot| {
            if next.is_empty() {
                bot.drop_field("learnedSkills");
            } else {
                bot.put("learnedSkills", Value::Array(next));
            }
            if let Err(error) = self.install_learned_skills_of(bot_id, bot) {
                failure = Some(error);
            }
        });
        match failure {
            Some(error) => {
                sheet.doc = before;
                Err(error)
            }
            None => Ok(()),
        }
    }

    /// Creates or replaces one learned skill of a bot, preserving `measure` on edit and stamping `updatedAt`. Gives the previous one.
    pub fn save_learned_skill(&self, bot_id: &str, skill: &Value) -> Result<Option<Value>> {
        let previous = self.edit(|ws, sheet| {
            let Some(bot) = sheet.bot(bot_id).cloned() else { refuse!("Unknown bot") };
            // (`name ?? ""`: a skill with no name is refused as one that is not named well.)
            let name = if skill.at("name").is_null() { String::new() } else { js::string(skill.at("name")) };
            if let Some(refused) = Self::learned_refusal(sheet.skills(), &bot, &name) {
                return Err(Error::new(refused));
            }
            let list = bot.list("learnedSkills");
            let previous = list.iter().find(|held| held.text("name") == Some(name.as_str())).cloned();
            let measure = match skill.get("measure") {
                Some(Value::Null) => None,
                Some(given) => {
                    let state = ws.read();
                    let ground = Live::new(ws, &state);
                    let existing = previous.as_ref().and_then(|held| held.get("measure"));
                    match validate_skill_measure(given, Some(&ground), Some(bot_id), existing, bk_learning::skills::Check::Patch) {
                        Ok(value) => Some(value),
                        Err(reason) => return Err(Error::new(format!("Invalid learned skill measure ({reason})."))),
                    }
                }
                None => previous.as_ref().and_then(|held| held.get("measure")).cloned(),
            };
            let will_be_active = measure.as_ref().and_then(|measure| measure.text("status")) != Some("retired");
            let was_active = previous.as_ref().is_some_and(|held| !is_retired_skill(held));
            if will_be_active && !was_active && active_learned_skills(list).len() >= MAX_ACTIVE_LEARNED_SKILLS {
                refuse!("A bot keeps up to 20 active learned skills. Improve, retire, or remove one first.");
            }
            let now = bk_base::now_ms();
            let at = previous
                .as_ref()
                .and_then(|held| held.get("at"))
                .filter(|at| !at.is_null())
                .or_else(|| skill.get("at").filter(|at| !at.is_null()))
                .cloned()
                .unwrap_or_else(|| json!(bk_base::time::iso(now)));
            let updated = skill
                .get("updatedAt")
                .filter(|at| !at.is_null())
                .cloned()
                .unwrap_or_else(|| json!(next_skill_updated_at(previous.as_ref().unwrap_or(&Value::Null), now)));
            let mut record = bk_base::Map::new();
            record.insert("name".into(), json!(name));
            for key in ["description", "instructions"] {
                if let Some(value) = skill.get(key) {
                    record.insert(key.into(), value.clone());
                }
            }
            record.insert("at".into(), at);
            record.insert("updatedAt".into(), updated);
            if let Some(measure) = measure {
                record.insert("measure".into(), measure);
            }
            self.write_learned(sheet, bot_id, &name, Some(Value::Object(record)))?;
            Ok(previous)
        })?;
        self.changed();
        Ok(previous)
    }

    /// Changes `measure` of an existing learned skill (Keep, Retire, Restore), under the cap of active skills, and syncs the folder and sessions.
    pub fn update_learned_skill_measure(&self, bot_id: &str, name: &str, now: i64, updater: &dyn Fn(&Value) -> Value) -> Result<Value> {
        let updated = self.edit(|ws, sheet| {
            let Some(bot) = sheet.bot(bot_id).cloned() else { refuse!("Unknown bot") };
            let list = bot.list("learnedSkills");
            let Some(previous) = list.iter().find(|held| held.text("name") == Some(name)).cloned() else {
                return Err(Error::new(format!("{} has no learned skill named {}.", bot.text("name").unwrap_or_default(), js::head(name, 64))));
            };
            let raw = updater(&previous);
            let measure = if raw.is_null() {
                None
            } else {
                let state = ws.read();
                let ground = Live::new(ws, &state);
                match validate_skill_measure(&raw, Some(&ground), Some(bot_id), previous.get("measure"), bk_learning::skills::Check::Patch) {
                    Ok(value) => Some(value),
                    Err(reason) => return Err(Error::new(format!("Invalid learned skill measure ({reason})."))),
                }
            };
            let will_be_active = measure.as_ref().and_then(|measure| measure.text("status")) != Some("retired");
            let was_active = !is_retired_skill(&previous);
            if will_be_active && !was_active && active_learned_skills(list).len() >= MAX_ACTIVE_LEARNED_SKILLS {
                refuse!("A bot keeps up to 20 active learned skills. Retire or remove one before restoring.");
            }
            let mut updated = previous.clone();
            updated.put("updatedAt", next_skill_updated_at(&previous, now));
            match measure {
                Some(measure) => updated.put("measure", measure),
                None => updated.drop_field("measure"),
            }
            self.write_learned(sheet, bot_id, name, Some(updated.clone()))?;
            Ok(updated)
        })?;
        self.neighbours.release_bot_sessions(bot_id, true);
        self.neighbours.stale_prompts_of(bot_id);
        self.changed();
        Ok(updated)
    }

    /// Removes one learned skill of a bot. Gives it, or nothing when there was none.
    pub fn remove_learned_skill(&self, bot_id: &str, name: &str) -> Result<Option<Value>> {
        let gone = self.edit(|_, sheet| {
            let Some(bot) = sheet.bot(bot_id) else { refuse!("Unknown bot") };
            let Some(gone) = bot.list("learnedSkills").iter().find(|held| held.text("name") == Some(name)).cloned() else { return Ok(None) };
            self.write_learned(sheet, bot_id, name, None)?;
            Ok(Some(gone))
        })?;
        if gone.is_some() {
            self.changed();
        }
        Ok(gone)
    }

    // ── what a bot took from a marketplace ───────────────────────────────────────────────────────────────────────────────────────

    /// Whether a bot can take the skill: it refuses with the reason.
    pub fn check_bot_catalog_skill(&self, skills: &Value, bot: &Value, files: &[(String, Vec<u8>)], meta: &Value) -> Result<()> {
        let name = js::string(meta.at("name"));
        let taken = bot.at("bundle").list("skills").iter().any(|skill| skill.text("name") == Some(name.as_str()));
        if !is_skill_name(&name) || name == COMMAND_SKILL || is_script(skills, &name) || taken {
            return Err(Error::new(format!("This bot already has a skill or command named {name}.")));
        }
        if let Some(other) =
            bot.list("catalogSkills").iter().find(|skill| skill.text("name") == Some(name.as_str()) && skill.at("catalog") != meta.at("catalog"))
        {
            return Err(Error::new(format!("This bot already has {name} from {}.", js::string(other.at("catalog")))));
        }
        if files.len() > 512 {
            refuse!("Too many files in this skill.");
        }
        let mut size = 0usize;
        for (path, data) in files {
            size += data.len();
            if size > 12 * 1024 * 1024 {
                refuse!("This skill is larger than 12 MiB.");
            }
            // The same portable paths as every skill import; a path that leaves the folder is refused.
            let unsafe_part = |part: &str| {
                part.is_empty()
                    || part == "."
                    || part == ".."
                    || part.chars().any(|c| matches!(c, '\\' | ':' | '<' | '>' | '"' | '|' | '?' | '*') || c <= '\u{1f}')
            };
            if path.split('/').any(unsafe_part) {
                refuse!("Unsafe skill file path.");
            }
        }
        Ok(())
    }

    /// Installs a marketplace skill's pinned files for one bot only. The same listing installed again (an update) replaces that bot's copy.
    /// `meta` is `{ catalog, name, version, commit, files }` and is kept on the bot as `catalogSkills`.
    pub fn install_bot_catalog_skill(&self, bot_id: &str, files: &[(String, Vec<u8>)], executable: &HashSet<String>, meta: &Value) -> Result<()> {
        self.edit(|_, sheet| {
            let Some(bot) = sheet.bot(bot_id).cloned() else { refuse!("Unknown bot") };
            self.check_bot_catalog_skill(sheet.skills(), &bot, files, meta)?;
            let root = self.bot_catalog_directory(bot_id)?;
            make_dirs(&root, Some(0o700))?;
            let stage = make_temp_dir(&root, ".install-")?;
            let moved = (|| -> Result<()> {
                for (path, data) in files {
                    let target = stage.join(path);
                    if let Some(parent) = target.parent() {
                        make_dirs(parent, None)?;
                    }
                    write_new(&target, data, if executable.contains(path) { 0o755 } else { 0o644 })?;
                }
                let name = js::string(meta.at("name"));
                let dest = root.join(&name);
                let old = stage.join(".old");
                if exists(&dest) {
                    rename(&dest, &old)?;
                }
                rename(&stage, &dest)?;
                remove_all(&dest.join(".old"))
            })();
            if let Err(error) = moved {
                let _ = remove_all(&stage);
                return Err(error);
            }
            let name = js::string(meta.at("name"));
            change_private_skill(&mut sheet.doc, bot_id, &name, |bot| {
                let mut kept: Vec<Value> = bot.list("catalogSkills").iter().filter(|skill| skill.text("name") != Some(name.as_str())).cloned().collect();
                kept.push(meta.clone());
                bot.put("catalogSkills", Value::Array(kept));
            });
            Ok(())
        })?;
        self.changed();
        Ok(())
    }

    /// Takes one marketplace skill of a bot away.
    pub fn remove_bot_catalog_skill(&self, bot_id: &str, name: &str) -> Result<()> {
        self.edit(|_, sheet| {
            let Some(bot) = sheet.bot(bot_id) else { refuse!("Unknown bot") };
            if !bot.list("catalogSkills").iter().any(|skill| skill.text("name") == Some(name)) {
                refuse!("This bot has no marketplace skill named {name}.");
            }
            remove_all(&self.bot_catalog_directory(bot_id)?.join(name))?;
            change_private_skill(&mut sheet.doc, bot_id, name, |bot| {
                let kept: Vec<Value> = bot.list("catalogSkills").iter().filter(|skill| skill.text("name") != Some(name)).cloned().collect();
                if kept.is_empty() {
                    bot.drop_field("catalogSkills");
                } else {
                    bot.put("catalogSkills", Value::Array(kept));
                }
            });
            Ok(())
        })?;
        self.changed();
        Ok(())
    }

    /// Takes the folder of every marketplace skill of a bot away.
    pub fn remove_bot_catalog_skills(&self, bot: &Bot) -> Result<()> {
        remove_all(&self.bot_catalog_directory(&bot.id)?)
    }

    /// Whether the bot has marketplace skills in its folder.
    pub fn has_catalog_skills(&self, bot: &Bot) -> bool {
        self.bot_catalog_directory(&bot.id).is_ok_and(|dir| exists(&dir))
    }

    /// Copies the marketplace skills of a bot to its copy: no link is followed.
    pub fn copy_catalog_skills(&self, from: &Bot, to: &Bot) -> Result<()> {
        let source = self.bot_catalog_directory(&from.id)?;
        disk::copy_without_links(&source, &self.bot_catalog_directory(&to.id)?, false)
    }

    // ── what every skill a bot sees is ───────────────────────────────────────────────────────────────────────────────────────────

    /// Brings the folders and switches that new bots need into being, and sets the switches of the bots, which are not in the state yet.
    /// Gives the skills as they are, for the caller that wants to check names against them.
    pub fn initialize_bots(&self, bots: &mut [Bot]) -> Result<Vec<Value>> {
        if bots.is_empty() {
            return Ok(Vec::new());
        }
        self.edit(|_, sheet| {
            // Older links have no audience. Keep existing switches, even if a folder is offline now and its contents are first seen after this bot is added.
            let known: Vec<Value> = sheet.doc.list("bots").iter().filter_map(|bot| bot.get("id").cloned()).collect();
            for folder in sheet.skills().list("folders").to_vec() {
                let Some(id) = folder.text("id") else { continue };
                let defaults = sheet.doc.fields().entry("newBotOff").or_insert_with(|| json!({}));
                if !defaults.is_object() {
                    *defaults = json!({});
                }
                let scopes = defaults.object_mut("folders");
                scopes.entry(id).or_insert_with(|| json!({ "legacy": true, "bots": known, "names": [] }));
            }
            let ids: Vec<String> = bots.iter().map(|bot| bot.id.clone()).collect();
            let mut added = 0;
            for bot in bots.iter() {
                if sheet.bot(&bot.id).is_none() {
                    sheet.doc.list_mut("bots").push(serde_json::to_value(bot).unwrap_or(Value::Null));
                    added += 1;
                }
            }
            let (skills, _) = self.skills_of(&mut sheet.doc);
            apply_install_defaults(&mut sheet.doc, &ids, &skills);
            for bot in bots.iter_mut() {
                if let Some(row) = sheet.bot(&bot.id) {
                    for key in ["skillsOff", "mcpOff"] {
                        match row.get(key) {
                            Some(value) => {
                                bot.extra.insert(key.to_owned(), value.clone());
                            }
                            None => {
                                bot.extra.shift_remove(key);
                            }
                        }
                    }
                }
            }
            if added > 0 {
                let kept = sheet.doc.list_mut("bots");
                let new = kept.len() - added;
                kept.truncate(new);
            }
            Ok(skills)
        })
    }

    /// Every skill a bot's sessions see, the first of a name winning, with where it comes from: "learned", "private" (its template's),
    /// "marketplace" (its own), "shared" (Botkins' or a linked folder) or "built-in".
    ///
    /// Asked with the state held, so it is answered from what was seen of the disk and no folder is read; the keeper looks on its own thread
    /// when what it knows is not enough.
    pub fn effective_skills(&self, state: &State, bot_id: &str) -> Vec<Value> {
        let Some(bot) = state.bot(bot_id).and_then(|bot| serde_json::to_value(bot).ok()) else { return Vec::new() };
        let (out, changed) = self.effective_of(Read::Cached, Sheet::light(state, Some(&bot)), bot_id);
        self.settle(changed);
        out
    }

    /// [`effective_skills`](Self::effective_skills) of a copy of the state that holds the bot, and whether the switches of linked folders were out of date.
    pub(crate) fn effective_of(&self, read: Read, mut sheet: Sheet, bot_id: &str) -> (Vec<Value>, bool) {
        let Some(bot) = sheet.bot(bot_id).cloned() else { return (Vec::new(), false) };
        let (shared, changed) = self.skills_read(&mut sheet.doc, read);
        let mut out: Vec<Value> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        let mut add = |list: Vec<Value>, source: &str| {
            for mut skill in list {
                let name = skill.text("name").unwrap_or_default().to_owned();
                if seen.insert(name) {
                    skill.put("source", source);
                    out.push(skill);
                }
            }
        };
        let row = |skill: &Value, path: String| {
            let mut row = bk_base::Map::new();
            for key in ["name", "description"] {
                if let Some(value) = skill.get(key) {
                    row.insert(key.into(), value.clone());
                }
            }
            row.insert("path".into(), json!(path));
            Value::Object(row)
        };
        match self.learned_skill_directory(bot_id) {
            Ok(dir) => add(
                active(&bot).iter().map(|skill| row(skill, system_join(&[&dir.to_string_lossy(), skill.text("name").unwrap_or_default()]))).collect(),
                "learned",
            ),
            Err(error) => tracing::error!("learned skills of {bot_id}: {error}"),
        }
        match self.bot_skill_directory(bot_id) {
            Ok(dir) => add(
                bot.at("bundle")
                    .list("skills")
                    .iter()
                    .map(|skill| row(skill, system_join(&[&dir.to_string_lossy(), skill.text("name").unwrap_or_default()])))
                    .collect(),
                "private",
            ),
            Err(error) => tracing::error!("skills of {bot_id}: {error}"),
        }
        if !bot.list("catalogSkills").is_empty() {
            match self.bot_catalog_directory(bot_id) {
                Ok(dir) => add(self.catalog.skills_in(read, &dir.to_string_lossy(), "marketplace", &[]), "marketplace"),
                Err(error) => tracing::error!("marketplace skills of {bot_id}: {error}"),
            }
        }
        let shared_rows: Vec<Value> = shared
            .iter()
            .filter(|skill| !bk_base::json::truthy(skill.at("command")))
            .map(|skill| row(skill, skill.text("path").unwrap_or_default().to_owned()))
            .filter(|skill| {
                skill.text("path").is_some_and(|path| !path.is_empty() && !self.bundled.as_deref().is_some_and(|bundled| path.starts_with(bundled)))
            })
            .collect();
        add(shared_rows, "shared");
        if let Some(bundled) = &self.bundled {
            add(self.catalog.skills_in(read, bundled, "built-in", &[]), "built-in");
        }
        let disabled = strings(sheet.skills().at("disabled"));
        let skills_off = strings(bot.at("skillsOff"));
        let listed = out
            .into_iter()
            .map(|mut skill| {
                let name = skill.text("name").unwrap_or_default().to_owned();
                let off = if matches!(skill.text("source"), Some("shared" | "built-in")) {
                    disabled.contains(&name) || shared_skill_off(&mut sheet.doc, Who::Bot(bot_id), &name)
                } else {
                    skills_off.contains(&name)
                };
                if off {
                    skill.put("off", true);
                }
                skill
            })
            .collect();
        (listed, changed)
    }

    /// The skill folders and switched-off skills for a bot's sessions.
    ///
    /// Asked with the state held, so it is answered from what was seen of the disk and nothing is read or written there; the keeper looks, and
    /// makes the folders that a bot is missing, on its own thread. Until it has, a folder it has not seen is taken to be there and a bot's own
    /// folder that is not there is left out.
    pub fn skills_for(&self, state: &State, bot: &Bot, member: bool) -> Value {
        let row = serde_json::to_value(bot).unwrap_or(Value::Null);
        let (out, changed) = self.skills_for_of(Read::Cached, false, Sheet::light(state, Some(&row)), &row, member);
        self.settle(changed);
        out
    }

    /// [`skills_for`](Self::skills_for) of a copy of the state that holds the bot, and whether the keeper has something to write or make.
    ///
    /// `make` is for the keeper's own thread: a folder of the bot that is not there is made, from what the bot's row holds. A turn does not make
    /// it; it asks for it to be made and leaves the folder out until it is.
    pub(crate) fn skills_for_of(&self, read: Read, make: bool, mut sheet: Sheet, bot_row: &Value, member: bool) -> (Value, bool) {
        let bot_id = bot_row.text("id").unwrap_or_default().to_owned();
        let mut skills = sheet.doc.at("skills").clone();
        let scopes = sheet.doc.at("newBotOff").at("folders").clone();
        let hidden: Vec<Value> = sheet.doc.at("newBotOff").list("hiddenSkillsOff").to_vec();
        let mut changed = false;
        let refreshed = skills.list("folders").iter().any(|folder| folder.text("id").is_some_and(|id| bk_base::json::truthy(scopes.at(id))));
        if refreshed {
            changed = self.skills_read(&mut sheet.doc, read).1;
        }
        let row = if refreshed { sheet.bot(&bot_id).cloned().unwrap_or(Value::Null) } else { bot_row.clone() };
        if refreshed {
            skills = sheet.doc.at("skills").clone();
        }
        let mut base: Vec<String> = Vec::new();
        if let Some(bundled) = &self.bundled {
            base.push(bundled.clone());
        }
        let mut shared_off: Vec<String> = strings(skills.at("disabled"));
        for hidden in &hidden {
            if hidden.text("botId") == Some(bot_id.as_str()) && hidden.text("source") == Some("shared") {
                let name = hidden.text("name").unwrap_or_default().to_owned();
                if !shared_off.contains(&name) {
                    shared_off.push(name);
                }
            }
        }
        let mut add_private = |base: &mut Vec<String>, dir: &Path| {
            let dir = dir.to_string_lossy().into_owned();
            // A missing private file must not expose a restricted shared copy.
            if !shared_off.is_empty() {
                for skill in self.catalog.skills_in(read, &dir, "", &[]).iter().filter(|skill| !bk_base::json::truthy(skill.at("command"))) {
                    shared_off.retain(|held| Some(held.as_str()) != skill.text("name"));
                }
            }
            base.insert(0, dir);
        };
        if self.catalog.exists(read, Path::new(&self.skills_dir)) {
            // Only change precedence when the person installed a replacement for a built-in skill.
            let overrides = self.bundled.as_deref().is_some_and(|bundled| {
                self.catalog.skills_in(read, bundled, "", &[]).iter().any(|skill| {
                    let own = Path::new(&self.skills_dir).join(bk_plugins::skill_format::slug(skill.text("name").unwrap_or_default())).join("SKILL.md");
                    self.catalog.exists(read, &own)
                })
            });
            if overrides { base.insert(0, self.skills_dir.clone()) } else { base.push(self.skills_dir.clone()) }
        }
        // A bot's own marketplace skills come before the shared ones, in this bot's sessions only.
        if !row.list("catalogSkills").is_empty() {
            match self.bot_catalog_directory(&bot_id) {
                Ok(dir) if self.catalog.kind(read, &dir) == Kind::Dir => add_private(&mut base, &dir),
                Ok(_) => {}
                Err(error) => tracing::error!("marketplace skills of {}: {error}", bot_id),
            }
        }
        if !row.at("bundle").list("skills").is_empty() {
            match self.bot_skill_directory(&bot_id) {
                Ok(dir) => {
                    let usable = match self.catalog.kind(read, &dir) {
                        // A restored workspace file carries its skill definitions.
                        Kind::Missing if !make => {
                            self.wanted_for(read, &bot_id);
                            changed |= read == Read::Cached;
                            false
                        }
                        Kind::Missing => self
                            .install_bot_skills_of(&bot_id, row.at("bundle").at("skills"), skills.at("scripts"))
                            .map_err(|error| tracing::error!("skills of {bot_id}: {error}"))
                            .is_ok(),
                        Kind::Dir => true,
                        Kind::Other => {
                            tracing::error!("skills of {bot_id}: The agent skills folder must be a plain directory.");
                            false
                        }
                    };
                    if usable {
                        // A private skill wins a shared name only in this bot's sessions.
                        add_private(&mut base, &dir);
                    }
                }
                Err(error) => tracing::error!("skills of {}: {error}", bot_id),
            }
        }
        // A learned skill wins every other of its name, in this bot's sessions only.
        if !active(&row).is_empty() {
            match self.learned_skill_directory(&bot_id) {
                Ok(dir) => {
                    let usable = match self.catalog.kind(read, &dir) {
                        Kind::Missing if !make => {
                            self.wanted_for(read, &bot_id);
                            changed |= read == Read::Cached;
                            false
                        }
                        Kind::Missing => {
                            self.install_learned_skills_of(&bot_id, &row).map_err(|error| tracing::error!("learned skills of {bot_id}: {error}")).is_ok()
                        }
                        Kind::Dir => true,
                        Kind::Other => {
                            tracing::error!("learned skills of {bot_id}: The learned skills folder must be a plain directory.");
                            false
                        }
                    };
                    if usable {
                        add_private(&mut base, &dir);
                    }
                }
                Err(error) => tracing::error!("learned skills of {}: {error}", bot_id),
            }
        }
        // A linked folder that has become a plugin since it was linked is not handed on, as a plugin can start commands. It stays linked.
        let mut directories = base;
        directories.extend(linked_paths(&skills).into_iter().filter(|path| self.catalog.exists(read, Path::new(path)) && !self.catalog.is_plugin(read, path)));
        let mut out = json!({ "directories": directories });
        if !skills.list("standalone").is_empty() {
            out["standalone"] = json!(self.standalone_paths(&skills));
        }
        let mut disabled: Vec<String> = shared_off;
        let extras = strings(row.at("skillsOff")).into_iter().chain(crate::keeper::script_names_of(&skills));
        let no_command = if self.reachable(read) && !member { None } else { Some(COMMAND_SKILL.to_owned()) };
        for name in extras.chain(no_command) {
            if !disabled.contains(&name) {
                disabled.push(name);
            }
        }
        out["disabled"] = json!(disabled);
        (out, changed)
    }
}
