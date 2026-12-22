//! The shared skills: the ones Botkins keeps, the folders that are linked, and the switches of each.
//!
//! Follows `skills`, `folders`, `readSkill`, `saveSkill`, `addFromFolder`, `importSkillFolders`, `removeSkill`, `removeFolder`, `setSkillEnabled`
//! and `setBotIntegrations` of `Integrations`. Each change is made on a [`Sheet`] in `edit`, with the state held, and the host is told when it is done.

use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};

use bk_base::{Error, Json, JsonMut, Result, Value, js, json, refuse};
use bk_plugins::{
    feature::services::{Added, unsupported},
    install_bots::{assign_install, forget_install, install_bots, rename_shared_skill},
    plugin_files::real_path,
    skill_format::{parse_skill, slug},
    util::system_join,
};

use crate::{
    catalog::Read,
    disk::{
        self, MAX_SKILL_TEXT, copy_without_links, is_link, is_plugin, is_skill_name, lstat_checked, make_dirs, make_temp_dir, remove_all, rename, skill_file,
        skills_in,
    },
    keeper::SkillKeeper,
    sheet::{Sheet, list_of, longer, strings},
};

/// `text(value, max, name)` of `integrations.mjs`: a text with something in it, up to `max` long, trimmed.
fn text(value: &Value, max: usize, name: &str) -> Result<String> {
    match value.as_str() {
        Some(given) if !js::trim(given).is_empty() && !longer(given, max) => Ok(js::trim(given).to_owned()),
        _ => Err(Error::new(format!("Enter a {name} of up to {max} characters."))),
    }
}

/// A name as the JavaScript's `slug(value)` has it: `String(value ?? "")`.
fn slug_of(value: &Value) -> String {
    if value.is_null() { slug("") } else { slug(&js::string(value)) }
}

fn basename(path: &str) -> String {
    Path::new(path).file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default()
}

fn dirname(path: &str) -> String {
    Path::new(path).parent().map(|parent| parent.to_string_lossy().into_owned()).unwrap_or_else(|| ".".into())
}

/// `path.relative(from, to)` for two absolute paths.
fn relative(from: &str, to: &str) -> String {
    let parts =
        |path: &str| -> Vec<String> { path.split(|c| c == '/' || (cfg!(windows) && c == '\\')).filter(|part| !part.is_empty()).map(str::to_owned).collect() };
    let (from, to) = (parts(from), parts(to));
    let shared = from.iter().zip(&to).take_while(|(a, b)| a == b).count();
    let mut parts: Vec<&str> = vec![".."; from.len() - shared];
    parts.extend(to[shared..].iter().map(String::as_str));
    parts.join("/")
}

/// A folder is added to a list of folders once, and up to 50 of them.
pub(crate) fn add_folder(list: &mut Value, path: &str) -> Result<String> {
    if let Some(held) = list_of(list).iter().find(|folder| folder.text("path") == Some(path)) {
        return Ok(held.text("id").unwrap_or_default().to_owned());
    }
    if list_of(list).len() >= 50 {
        refuse!("Up to 50 folders can be added.");
    }
    let id = bk_base::uuid();
    list_of(list).push(json!({ "id": id, "path": path }));
    Ok(id)
}

/// What a plan for one imported skill is.
struct Plan {
    path: PathBuf,
    name: String,
    dest: PathBuf,
    existing: Option<Value>,
}

impl SkillKeeper {
    // ── what is shown ────────────────────────────────────────────────────────────────────────────────────────────────────────────

    /// Every skill Botkins can see, with where it comes from and whether it is on.
    pub fn skills(&self) -> Vec<Value> {
        self.listing().unwrap_or_default()
    }

    pub(crate) fn listing(&self) -> Result<Vec<Value>> {
        let ws = self.workspace()?;
        let mut sheet = Sheet::light(&ws.read(), None);
        let (out, changed) = self.skills_of(&mut sheet.doc);
        if changed {
            self.look_later();
        }
        Ok(out)
    }

    /// The linked folders and the plugin folders, as Settings shows them.
    pub fn folders(&self) -> Value {
        match self.workspace() {
            Ok(ws) => {
                let skills = crate::keeper::skills_state(&ws.read());
                self.folders_of(&skills)
            }
            Err(_) => json!({ "folders": [], "plugins": [] }),
        }
    }

    /// The plugin folders that an earlier version linked live.
    pub fn plugin_folders(&self) -> Vec<(String, String)> {
        let Ok(ws) = self.workspace() else { return Vec::new() };
        let skills = crate::keeper::skills_state(&ws.read());
        skills.list("plugins").iter().filter_map(|link| Some((link.text("id")?.to_owned(), link.text("path")?.to_owned()))).collect()
    }

    // ── skills Botkins keeps ─────────────────────────────────────────────────────────────────────────────────────────────────────

    /// The folder of one of Botkins' own skills.
    pub(crate) fn own_skill_dir(&self, skills: &Value, name: &Value) -> Result<String> {
        let standalone = self.standalone_paths(skills);
        let found = self.catalog.skills_in(Read::Fresh, &self.skills_dir, "botkins", &standalone).into_iter().find(|skill| skill.at("name") == name);
        match found {
            Some(skill) => Ok(skill.text("path").unwrap_or_default().to_owned()),
            None => refuse!("This skill isn't one Botkins keeps. Skills from linked folders are edited in their folder."),
        }
    }

    /// One of Botkins' own skills, for editing.
    pub fn read_skill(&self, name: &Value) -> Result<Value> {
        let ws = self.workspace()?;
        let skills = crate::keeper::skills_state(&ws.read());
        let dir = self.own_skill_dir(&skills, name)?;
        let source = disk::read_text(&Path::new(&dir).join("SKILL.md"))?;
        Ok(parse_skill(&source, name.as_str()))
    }

    /// Creates a skill, or rewrites one of Botkins' own (`original` is its current name). Gives its name.
    pub fn save_skill(&self, data: &Value) -> Result<Value> {
        let id = self.edit(|_, sheet| self.save_in(sheet, data))?;
        self.changed();
        Ok(Value::String(id))
    }

    fn save_in(&self, sheet: &mut Sheet, data: &Value) -> Result<String> {
        let bots = match data.get("bots") {
            Some(selection) => Some(install_bots(&sheet.doc, selection)?),
            None => None,
        };
        let id = slug_of(data.at("name"));
        if !is_skill_name(&id) {
            refuse!("Name the skill with letters, numbers and dashes.");
        }
        let description = js::one_line(&text(data.at("description"), 600, "description")?);
        let instructions = text(data.at("instructions"), MAX_SKILL_TEXT, "set of instructions")?;
        let original = data.at("original");
        let original_text = original.as_str().filter(|_| bk_base::json::truthy(original));
        let current = if bk_base::json::truthy(original) { Some(self.own_skill_dir(sheet.skills(), original)?) } else { None };
        if bk_base::json::truthy(original) && original.as_str().is_some_and(|name| bk_base::json::truthy(sheet.skills().at("scripts").at(name))) {
            refuse!("This is a script command. Change it as one: its script is shown for a decision.");
        }
        if original_text != Some(id.as_str()) && self.skills_of(&mut sheet.doc).0.iter().any(|skill| skill.text("name") == Some(id.as_str())) {
            refuse!("A skill named {id} already exists.");
        }
        make_dirs(Path::new(&self.skills_dir), None)?;
        let dir = system_join(&[&self.skills_dir, &id]);
        if let Some(current) = current.as_ref().filter(|current| **current != dir) {
            rename(Path::new(current), Path::new(&dir))?;
        }
        make_dirs(Path::new(&dir), None)?;
        disk::write_over(&Path::new(&dir).join("SKILL.md"), skill_file(&id, &json!(description), &instructions).as_bytes())?;
        if let (true, Some(original)) = (bk_base::json::truthy(original), original_text)
            && original != id
        {
            if sheet.skills().at("standalone").is_array() {
                let base = current.as_deref().map(basename).unwrap_or_default();
                let renamed: Vec<Value> = sheet
                    .skills()
                    .list("standalone")
                    .iter()
                    .map(|entry| if entry.as_str() == Some(base.as_str()) { json!(id) } else { entry.clone() })
                    .collect();
                sheet.skills().put("standalone", Value::Array(renamed));
            }
            if let Some(catalog) = sheet.skills().fields().get_mut("catalog").and_then(Value::as_object_mut) {
                for (_, old) in catalog.iter_mut() {
                    if old.as_str() == Some(original) {
                        *old = json!(id);
                    }
                }
            }
            self.rename_switches(sheet, original, &id);
        }
        if !bk_base::json::truthy(original)
            && let Some(bots) = bots.as_ref().filter(|bots| bk_base::json::truthy(bots))
        {
            assign_install(&mut sheet.doc, "skillsOff", std::slice::from_ref(&id), bots, false);
        }
        if original_text != Some(id.as_str())
            && sheet.doc.at("newBotOff").at("folders").is_object()
            && bk_base::json::truthy(sheet.doc.at("newBotOff").at("folders"))
        {
            self.skills_of(&mut sheet.doc);
        }
        Ok(id)
    }

    /// A skill was renamed: the switch that was on its old name follows it.
    pub(crate) fn rename_switches(&self, sheet: &mut Sheet, original: &str, name: &str) {
        let renamed: Vec<Value> =
            sheet.skills().list("disabled").iter().map(|key| if key.as_str() == Some(original) { json!(name) } else { key.clone() }).collect();
        sheet.skills().put("disabled", Value::Array(renamed));
        rename_shared_skill(&mut sheet.doc, original, name);
    }

    /// Takes one of Botkins' own skills away, and every switch that named it.
    pub fn remove_skill(&self, name: &Value) -> Result<Value> {
        self.edit(|_, sheet| {
            let dir = self.own_skill_dir(sheet.skills(), name)?;
            remove_all(Path::new(&dir))?;
            let name = name.as_str().unwrap_or_default().to_owned();
            let skills = sheet.skills();
            if let Some(scripts) = skills.fields().get_mut("scripts").and_then(Value::as_object_mut) {
                scripts.shift_remove(&name);
                if scripts.is_empty() {
                    skills.drop_field("scripts");
                }
            }
            if skills.at("standalone").is_array() {
                let base = basename(&dir);
                let kept: Vec<Value> = skills.list("standalone").iter().filter(|entry| entry.as_str() != Some(base.as_str())).cloned().collect();
                skills.put("standalone", Value::Array(kept));
            }
            if let Some(catalog) = skills.fields().get_mut("catalog").and_then(Value::as_object_mut) {
                catalog.retain(|_, skill| skill.as_str() != Some(name.as_str()));
            }
            if let Some(listings) = skills.fields().get_mut("listings").and_then(Value::as_object_mut) {
                listings.shift_remove(&name);
            }
            let kept: Vec<Value> = skills.list("disabled").iter().filter(|key| key.as_str() != Some(name.as_str())).cloned().collect();
            skills.put("disabled", Value::Array(kept));
            forget_install(&mut sheet.doc, "skillsOff", std::slice::from_ref(&name));
            if has_scopes(&sheet.doc) {
                self.skills_of(&mut sheet.doc);
            }
            Ok(())
        })?;
        self.changed();
        Ok(Value::Null)
    }

    /// Takes a linked folder (or a linked plugin folder) away.
    pub fn remove_folder(&self, id: &Value) -> Result<Value> {
        self.edit(|_, sheet| {
            let known = |list: &Value| list.as_array().is_some_and(|list| list.iter().any(|folder| folder.at("id") == id));
            if !known(sheet.skills().at("folders")) && !known(sheet.skills().at("plugins")) {
                refuse!("This folder is no longer linked.");
            }
            for key in ["folders", "plugins"] {
                let kept: Vec<Value> = sheet.skills().list(key).iter().filter(|folder| folder.at("id") != id).cloned().collect();
                sheet.skills().put(key, Value::Array(kept));
            }
            let key = js::string(id);
            if has_scopes(&sheet.doc) {
                let scope = sheet.doc.at("newBotOff").at("folders").get(&key).cloned();
                if let Some(scopes) =
                    sheet.doc.fields().get_mut("newBotOff").and_then(|defaults| defaults.fields().get_mut("folders")).and_then(Value::as_object_mut)
                {
                    scopes.shift_remove(&key);
                }
                let remaining: HashSet<String> = self.skills_of(&mut sheet.doc).0.iter().filter_map(|skill| skill.text("name").map(str::to_owned)).collect();
                if let Some(scope) = scope {
                    let gone: Vec<String> = strings(scope.at("names")).into_iter().filter(|name| !remaining.contains(name)).collect();
                    forget_install(&mut sheet.doc, "skillsOff", &gone);
                }
                let empty = sheet.doc.at("newBotOff").at("folders").as_object().is_some_and(|scopes| scopes.is_empty());
                if empty && let Some(defaults) = sheet.doc.fields().get_mut("newBotOff") {
                    defaults.drop_field("folders");
                }
            }
            Ok(())
        })?;
        self.changed();
        Ok(Value::Null)
    }

    /// Switches a skill on or off for everyone.
    pub fn set_skill_enabled(&self, name: &Value, enabled: bool) -> Result<Value> {
        let Some(name) = name.as_str().filter(|name| !name.is_empty() && !longer(name, 200)) else { refuse!("Unknown skill") };
        self.edit(|_, sheet| {
            let mut disabled = strings(sheet.skills().at("disabled"));
            if enabled {
                disabled.retain(|held| held != name);
            } else if !disabled.iter().any(|held| held == name) {
                disabled.push(name.to_owned());
            }
            sheet.skills().put("disabled", json!(disabled));
            Ok(())
        })?;
        self.changed();
        Ok(Value::Null)
    }

    // ── folders and imports ────────────────────────────────────────────────────────────────────────────────────────────────────

    /// Adds skills from a folder the person chose: a skill folder (it holds `SKILL.md`) is copied into Botkins; a folder of skill folders stays
    /// where it is and is read from there. A plugin folder is not added here: the answer says so, and the caller sends it the plugins' way.
    pub fn add_from_folder(&self, path: &str, bots: &Value) -> Result<Added> {
        let out = self.edit(|_, sheet| self.add_from_folder_in(sheet, path, bots))?;
        if !matches!(out, Added::Plugin(_)) {
            self.changed();
        }
        Ok(out)
    }

    fn add_from_folder_in(&self, sheet: &mut Sheet, path: &str, bots: &Value) -> Result<Added> {
        let bots = if bots.is_null() { None } else { Some(install_bots(&sheet.doc, bots)?) };
        if !Path::new(path).is_absolute() {
            refuse!("Choose a folder.");
        }
        let Ok(info) = std::fs::metadata(path) else { refuse!("That folder no longer exists.") };
        let mut path = path.to_owned();
        if info.is_file() && basename(&path).to_lowercase() == "skill.md" {
            path = dirname(&path);
        } else if !info.is_dir() {
            refuse!("Choose a skill folder, a folder of skills, or a SKILL.md file.");
        }
        // A chosen link means the folder it points to. Links inside a skill are still not followed when copying.
        let path = real_path(Path::new(&path))?.to_string_lossy().into_owned();
        if Path::new(&path).join("SKILL.md").exists() {
            let one = PathBuf::from(&path);
            let result = self.import_in(sheet, std::slice::from_ref(&one), &[], true, &HashSet::from([one.clone()]), bots.as_ref())?;
            if let Some(first) = result.list("conflicts").first() {
                return Err(Error::new(format!("A skill named {} already exists.", js::string(first))));
            }
            return Ok(Added::Skills(json!({ "kind": "skill", "name": result.at("added").as_array().and_then(|added| added.first()).cloned() })));
        }
        if is_plugin(&path) {
            return Ok(Added::Plugin(path));
        }
        let count = skills_in(&path, "folder", &[]).len();
        if count == 0 {
            refuse!("No skills found there. A skill is a folder with a SKILL.md file inside.");
        }
        if sheet.skills().list("folders").iter().any(|folder| folder.text("path") == Some(path.as_str())) {
            refuse!("That folder is already linked.");
        }
        let id = add_folder(sheet.skills().fields().entry("folders").or_insert_with(|| json!([])), &path)?;
        if let Some(bots) = bots.filter(bk_base::json::truthy) {
            let defaults = sheet.doc.fields().entry("newBotOff").or_insert_with(|| json!({}));
            if !defaults.is_object() {
                *defaults = json!({});
            }
            defaults.object_mut("folders").insert(id, json!({ "bots": bots, "names": [] }));
            self.skills_of(&mut sheet.doc);
        }
        Ok(Added::Skills(json!({ "kind": "folder", "name": basename(&path), "count": count })))
    }

    /// Brings skill folders in: the whole batch is prepared before anything is published, and what was replaced is kept until every move worked.
    pub fn import_skill_folders(
        &self,
        folders: &[PathBuf],
        replace: &[String],
        enable: bool,
        standalone: &HashSet<PathBuf>,
        bots: Option<&Value>,
    ) -> Result<Value> {
        let out = self.edit(|_, sheet| self.import_in(sheet, folders, replace, enable, standalone, bots))?;
        self.changed();
        Ok(out)
    }

    fn import_in(
        &self,
        sheet: &mut Sheet,
        paths: &[PathBuf],
        replace: &[String],
        enable: bool,
        standalone: &HashSet<PathBuf>,
        bots: Option<&Value>,
    ) -> Result<Value> {
        let bots = match bots {
            Some(selection) => Some(install_bots(&sheet.doc, selection)?),
            None => None,
        };
        let skills_dir = PathBuf::from(&self.skills_dir);
        if is_link(&skills_dir) {
            refuse!("The Botkins skills folder cannot be a symbolic link.");
        }
        let installed = self.skills_of(&mut sheet.doc).0;
        let mut ids: HashSet<String> = HashSet::new();
        let mut conflicts: Vec<String> = Vec::new();
        let mut plans: Vec<Plan> = Vec::new();
        for path in paths {
            let source = disk::read_text(&path.join("SKILL.md"))?;
            let parsed = parse_skill(js::head(&source, MAX_SKILL_TEXT), None);
            let given = parsed.text("name").unwrap_or_default();
            // Discovery falls back to the copied directory's name, not the source folder's.
            let base = basename(&path.to_string_lossy());
            let id = slug(if given.is_empty() { &base } else { given });
            let name = if given.is_empty() { id.clone() } else { given.to_owned() };
            if !is_skill_name(&id) || longer(&name, 200) {
                refuse!("This skill needs a valid name.");
            }
            if !ids.insert(id.clone()) {
                refuse!("Duplicate skill name: {name}");
            }
            let existing =
                installed.iter().find(|skill| skill.text("name") == Some(name.as_str()) || skill.text("name").is_some_and(|held| slug(held) == id)).cloned();
            let dest = skills_dir.join(&id);
            let replaced = existing.as_ref().is_some_and(|existing| replace.iter().any(|held| Some(held.as_str()) == existing.text("name")));
            if let Some(existing) = existing.as_ref().filter(|_| !replaced) {
                conflicts.push(existing.text("name").unwrap_or_default().to_owned());
            }
            if let Some(existing) = existing.as_ref().filter(|existing| replaced && existing.yes("editable")) {
                let parent = dirname(existing.text("path").unwrap_or_default());
                let expected =
                    format!("{}/{}", real_path(&skills_dir)?.to_string_lossy(), relative(&self.skills_dir, &parent)).trim_end_matches('/').to_owned();
                let expected = system_join(&[&expected]);
                if real_path(Path::new(&parent))?.to_string_lossy() != expected {
                    refuse!("Cannot replace a skill reached through a symbolic link.");
                }
            }
            if lstat_checked(&dest)?.is_some() && existing.as_ref().and_then(|existing| existing.text("path")) != Some(dest.to_string_lossy().as_ref()) {
                refuse!("The skill folder already exists: {id}");
            }
            plans.push(Plan { path: path.clone(), name, dest, existing });
        }
        if !conflicts.is_empty() {
            return Ok(json!({ "added": [], "conflicts": conflicts }));
        }
        make_dirs(&skills_dir, None)?;
        let staging = make_temp_dir(&skills_dir, ".import-")?;
        let moved = self.move_in(&plans, &staging);
        // The staging folder goes whatever happened: nothing in it is kept.
        let _ = remove_all(&staging);
        moved?;
        let mut boundaries: Vec<String> = strings(sheet.skills().at("standalone"));
        for plan in &plans {
            let dir = basename(&plan.dest.to_string_lossy());
            if standalone.contains(&plan.path) {
                if !boundaries.contains(&dir) {
                    boundaries.push(dir);
                }
            } else {
                boundaries.retain(|held| *held != dir);
            }
        }
        if boundaries.is_empty() {
            sheet.skills().drop_field("standalone");
        } else {
            sheet.skills().put("standalone", json!(boundaries));
        }
        let added: Vec<String> = plans.iter().map(|plan| plan.name.clone()).collect();
        let over: Vec<&str> = plans.iter().filter_map(|plan| plan.existing.as_ref().and_then(|existing| existing.text("name"))).collect();
        // A folder that was imported over a script command, or under its name, is not that command.
        if let Some(scripts) = sheet.skills().fields().get_mut("scripts").and_then(Value::as_object_mut) {
            for plan in &plans {
                for name in [plan.existing.as_ref().and_then(|existing| existing.text("name")), Some(plan.name.as_str())]
                    .into_iter()
                    .flatten()
                    .filter(|name| !name.is_empty())
                {
                    scripts.shift_remove(name);
                }
            }
            if scripts.is_empty() {
                sheet.skills().drop_field("scripts");
            }
        }
        if let Some(catalog) = sheet.skills().fields().get_mut("catalog").and_then(Value::as_object_mut) {
            catalog.retain(|_, name| !name.as_str().is_some_and(|name| added.iter().any(|held| held == name) || over.contains(&name)));
        }
        if let Some(listings) = sheet.skills().fields().get_mut("listings").and_then(Value::as_object_mut) {
            for name in added.iter().map(String::as_str).chain(over.iter().copied()).filter(|name| !name.is_empty()) {
                listings.shift_remove(name);
            }
        }
        let fresh: Vec<String> = plans
            .iter()
            .filter(|plan| plan.existing.as_ref().is_none_or(|existing| bk_base::json::truthy(existing.at("command"))))
            .map(|plan| plan.name.clone())
            .collect();
        for plan in &plans {
            if let Some(existing) = plan.existing.as_ref().and_then(|existing| existing.text("name")).filter(|existing| *existing != plan.name) {
                self.rename_switches(sheet, existing, &plan.name);
            }
        }
        let bots = bots.filter(bk_base::json::truthy);
        if let Some(bots) = &bots {
            assign_install(&mut sheet.doc, "skillsOff", &fresh, bots, false);
        }
        if enable {
            let turned_on = if bots.is_some() { &fresh } else { &added };
            let kept: Vec<Value> = sheet
                .skills()
                .list("disabled")
                .iter()
                .filter(|name| !name.as_str().is_some_and(|name| turned_on.iter().any(|held| held == name)))
                .cloned()
                .collect();
            sheet.skills().put("disabled", Value::Array(kept));
        }
        if has_scopes(&sheet.doc) {
            self.skills_of(&mut sheet.doc);
        }
        Ok(json!({ "added": added, "conflicts": [] }))
    }

    /// Copies each skill into the staging folder, moves what is replaced aside, and moves the copies into place. A move that fails is undone.
    fn move_in(&self, plans: &[Plan], staging: &Path) -> Result<()> {
        let mut undo: Vec<(PathBuf, PathBuf, bool)> = Vec::new();
        let done = (|| -> Result<()> {
            for (i, plan) in plans.iter().enumerate() {
                copy_without_links(&plan.path, &staging.join(i.to_string()), true)?;
            }
            // Legacy imports can be nested. Move children first so rollback restores their parents first.
            let mut replaced: Vec<&Plan> = plans.iter().filter(|plan| plan.existing.as_ref().is_some_and(|existing| existing.yes("editable"))).collect();
            replaced.sort_by(|a, b| {
                let long = |plan: &Plan| js::len(plan.existing.as_ref().and_then(|existing| existing.text("path")).unwrap_or_default());
                long(b).cmp(&long(a))
            });
            for (i, plan) in replaced.iter().enumerate() {
                let backup = staging.join(format!("old-{i}"));
                let from = PathBuf::from(plan.existing.as_ref().and_then(|existing| existing.text("path")).unwrap_or_default());
                rename(&from, &backup)?;
                undo.push((backup, from, false));
            }
            for (i, plan) in plans.iter().enumerate() {
                rename(&staging.join(i.to_string()), &plan.dest)?;
                undo.push((PathBuf::new(), plan.dest.clone(), true));
            }
            Ok(())
        })();
        if let Err(error) = done {
            for (backup, place, remove) in undo.into_iter().rev() {
                if remove { remove_all(&place) } else { rename(&backup, &place) }?;
            }
            return Err(error);
        }
        Ok(())
    }

    // ── what a bot leaves out ────────────────────────────────────────────────────────────────────────────────────────────────────

    /// Which skills and servers one bot leaves out, and optional per-bot MCP exposure overrides. Unknown ids and names are dropped.
    pub fn set_bot_integrations(&self, bot: &Value, patch: &Value) -> Result<()> {
        let ws = self.workspace()?;
        let Some(id) = bot.as_str().filter(|id| ws.read().bot(id).is_some()) else { refuse!("Unknown bot") };
        let strings = |list: &Value| -> Result<Vec<String>> {
            let valid = list
                .as_array()
                .is_some_and(|list| list.len() <= 10000 && list.iter().all(|item| item.as_str().is_some_and(|item| !item.is_empty() && !longer(item, 200))));
            if !valid {
                refuse!("Check the list of tools or skills for this bot.");
            }
            let mut out: Vec<String> = Vec::new();
            for item in list.as_array().into_iter().flatten().filter_map(Value::as_str) {
                if !out.iter().any(|held| held == item) {
                    out.push(item.to_owned());
                }
            }
            Ok(out)
        };
        if let Some(list) = patch.get("skillsOff") {
            let off = strings(list)?;
            if let Some(row) = ws.write().bot_mut(id) {
                row.extra.insert("skillsOff".into(), json!(off));
            }
        }
        let (off, exposure) = (patch.get("mcpOff"), patch.get("mcpExposure"));
        if off.is_some() || exposure.is_some() {
            let Some(mcp) = &self.mcp else { return Err(unsupported()) };
            mcp.set_bot_integrations(id, off, exposure)?;
        } else {
            self.changed();
        }
        Ok(())
    }
}

/// Whether the defaults for bots made later keep a scope for any linked folder (`newBotOff.folders`).
pub(crate) fn has_scopes(doc: &Value) -> bool {
    bk_base::json::truthy(doc.at("newBotOff").at("folders"))
}

/// The linked folders that the state keeps, for the bots' sessions.
pub(crate) fn linked_paths(skills: &Value) -> Vec<String> {
    skills.list("folders").iter().filter_map(|folder| folder.text("path").map(str::to_owned)).collect()
}
