//! Script commands: skills of Botkins' own folder that run a script of the person's, with no model.
//!
//! Follows the script commands of `Integrations` (`scriptCommands`, `readScriptCommand`, `runnableScript`, `saveScriptCommand`). What a script
//! command is, and how it is cleaned, is `bk_plugins::script_commands`.

use std::path::Path;

use bk_base::{Error, Json, JsonMut, Map, Result, Value, json, refuse};
use bk_plugins::{
    script_commands::{SCRIPT_FILE, SCRIPT_KIND, clean_script_command, hash_script, script_skill_file},
    util::system_join,
};

use crate::{
    disk::{is_link, lstat, make_dirs, rename, write_file_plain},
    keeper::{SkillKeeper, script_names_of, script_text},
};

/// A field of a script command that counts as given when it is true in a condition.
fn given(row: &mut Map, from: &Value, key: &str) {
    if bk_base::json::truthy(from.at(key)) {
        row.insert(key.to_owned(), from.at(key).clone());
    }
}

/// The script commands among the skills.
fn script_rows(skills: Vec<Value>) -> Vec<Value> {
    skills
        .into_iter()
        .filter(|skill| skill.text("command") == Some(SCRIPT_KIND))
        .map(|skill| {
            let mut row = Map::new();
            row.insert("name".into(), skill.at("name").clone());
            row.insert("description".into(), skill.at("description").clone());
            given(&mut row, &skill, "hint");
            given(&mut row, &skill, "options");
            row.insert("enabled".into(), skill.at("enabled").clone());
            row.insert("path".into(), skill.at("path").clone());
            given(&mut row, &skill, "unavailable");
            Value::Object(row)
        })
        .collect()
}

impl SkillKeeper {
    /// Every script command: `{ name, description, hint?, options?, enabled, path, unavailable? }`.
    pub fn script_commands(&self) -> Vec<Value> {
        script_rows(self.skills())
    }

    /// [`script_commands`](Self::script_commands) for a caller that holds the state.
    pub fn script_commands_in(&self, state: &bk_state::State) -> Vec<Value> {
        let mut sheet = crate::sheet::Sheet::light(state, None);
        let (out, changed) = self.skills_of(&mut sheet.doc);
        if changed {
            self.look_later();
        }
        script_rows(out)
    }

    /// The names that scripts are saved under, including the ones that are off.
    pub fn script_names(&self) -> Vec<String> {
        self.workspace().map(|ws| script_names_of(&crate::keeper::skills_state(&ws.read()))).unwrap_or_default()
    }

    /// A script command's fields for its editor, whole: the name, what it is for and the script.
    pub fn read_script_command(&self, name: &Value) -> Result<Value> {
        let commands = self.script_commands();
        let Some(item) = commands.iter().find(|item| item.at("name") == name) else { refuse!("This isn't a script command that Botkins keeps.") };
        let Some(script) = script_text(item.text("path").unwrap_or_default()) else { refuse!("This command's script is missing. Save the command again.") };
        let mut out = Map::new();
        out.insert("name".into(), item.at("name").clone());
        out.insert("description".into(), item.at("description").clone());
        out.insert("script".into(), Value::String(script));
        for key in ["hint", "options", "unavailable"] {
            given(&mut out, item, key);
        }
        Ok(Value::Object(out))
    }

    /// The script to run for a typed command: `{ name, script }` for one that is on and whole, else nothing. The script is read now and
    /// checked against the one that was saved, so a file that was changed since is never run.
    pub fn runnable_script(&self, name: &str) -> Option<Value> {
        let commands = self.script_commands();
        let item = commands.iter().find(|item| item.text("name") == Some(name))?;
        if !bk_base::json::truthy(item.at("enabled")) || bk_base::json::truthy(item.at("unavailable")) {
            return None;
        }
        let script = script_text(item.text("path").unwrap_or_default())?;
        let saved = self.workspace().ok()?.read().key("skills").at("scripts").at(name).clone();
        (saved.as_str() == Some(hash_script(&script).as_str())).then(|| json!({ "name": name, "script": script }))
    }

    /// Saves a script command, or rewrites one (`original` is its current name). The caller has shown the person the script.
    pub fn save_script_command(&self, data: &Value) -> Result<Value> {
        let id = self.edit(|ws, sheet| {
            let mut fields = Map::new();
            for key in ["name", "description", "script", "hint", "options"] {
                if let Some(value) = data.get(key) {
                    fields.insert(key.to_owned(), value.clone());
                }
            }
            let fields = clean_script_command(&Value::Object(fields))?;
            let id = fields.text("name").unwrap_or_default().to_owned();
            if ws.read().bots().iter().any(|bot| bot.extra.at("bundle").list("skills").iter().any(|skill| skill.text("name") == Some(id.as_str()))) {
                return Err(Error::new(format!("/{id} is a skill of a bot on this computer. Choose another name.")));
            }
            let original = data.at("original");
            let named = bk_base::json::truthy(original);
            let current = if named { Some(self.own_skill_dir(sheet.skills(), original)?) } else { None };
            if named && !self.skills_of(&mut sheet.doc).0.iter().any(|skill| skill.text("command") == Some(SCRIPT_KIND) && skill.at("name") == original) {
                refuse!("This isn't a script command. Change it as a skill.");
            }
            let original = original.as_str().filter(|_| named);
            if original != Some(id.as_str()) && self.skills_of(&mut sheet.doc).0.iter().any(|skill| skill.text("name") == Some(id.as_str())) {
                refuse!("A skill named {id} already exists.");
            }
            make_dirs(Path::new(&self.skills_dir), None)?;
            if is_link(Path::new(&self.skills_dir)) {
                refuse!("The Botkins skills folder cannot be a symbolic link.");
            }
            let dir = system_join(&[&self.skills_dir, &id]);
            // Nothing is followed or changed until every place that is written to is known to be a plain folder and plain files:
            // a bot with a shell could have made `run` a link to a file of the person's, and a write would follow it.
            for place in current.iter().chain(std::iter::once(&dir)) {
                if is_link(Path::new(place)) {
                    refuse!("This command's folder is a link. Botkins does not write through links.");
                }
            }
            if let Some(current) = current.as_ref().filter(|current| **current != dir) {
                rename(Path::new(current), Path::new(&dir))?;
            }
            make_dirs(Path::new(&dir), None)?;
            for file in ["SKILL.md", SCRIPT_FILE] {
                if lstat(&Path::new(&dir).join(file)).is_some_and(|info| info.file_type().is_symlink()) {
                    return Err(Error::new(format!("This command's {file} is a link. Botkins does not write through links. Remove the link and save again.")));
                }
            }
            write_file_plain(&Path::new(&dir).join("SKILL.md"), script_skill_file(&fields).as_bytes(), 0o644)?;
            write_file_plain(&Path::new(&dir).join(SCRIPT_FILE), fields.text("script").unwrap_or_default().as_bytes(), 0o600)?;
            let hash = hash_script(fields.text("script").unwrap_or_default());
            if !sheet.skills().at("scripts").is_object() {
                sheet.skills().put("scripts", json!({}));
            }
            if let Some(original) = original.filter(|original| *original != id) {
                if let Some(scripts) = sheet.skills().fields().get_mut("scripts").and_then(Value::as_object_mut) {
                    scripts.shift_remove(original);
                }
                let renamed = |list: &Value| -> Vec<Value> {
                    list.as_array().into_iter().flatten().map(|key| if key.as_str() == Some(original) { json!(id) } else { key.clone() }).collect()
                };
                let disabled = renamed(sheet.skills().at("disabled"));
                sheet.skills().put("disabled", Value::Array(disabled));
                for bot in sheet.doc.fields().get_mut("bots").and_then(Value::as_array_mut).into_iter().flatten() {
                    if bk_base::json::truthy(bot.at("skillsOff")) {
                        let off = renamed(bot.at("skillsOff"));
                        bot.put("skillsOff", Value::Array(off));
                    }
                }
            }
            if let Some(scripts) = sheet.skills().fields().get_mut("scripts").and_then(Value::as_object_mut) {
                scripts.insert(id.clone(), json!(hash));
            }
            Ok(id)
        })?;
        self.changed();
        Ok(Value::String(id))
    }
}
