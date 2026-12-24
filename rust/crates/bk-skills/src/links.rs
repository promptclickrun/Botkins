//! The keeper in the places that ask for it: the skills of the plugins' feature, the learned skills of learning, and the marketplace's install.
//!
//! Each method is the call of the same name on [`SkillKeeper`]; what differs is only the shape the asking crate gave it.

use std::{collections::HashSet, path::PathBuf, sync::Arc};

use bk_base::{Error, Json, Result, Value, json};
use bk_core::Workspace;
use bk_learning::links::Skills as LearnedSkills;
use bk_plugins::{
    feature::services::{Added, Integrations},
    skill_import::SkillFolders,
    skills_catalog::SkillIntegrations,
};
use bk_state::{Bot, State};

use crate::{catalog::Read, keeper::SkillKeeper, sheet::Sheet};

impl SkillFolders for SkillKeeper {
    fn import_skill_folders(
        &self,
        folders: &[PathBuf],
        replace: &[String],
        enable: bool,
        standalone: &HashSet<PathBuf>,
        bots: Option<&Value>,
    ) -> Result<Value> {
        SkillKeeper::import_skill_folders(self, folders, replace, enable, standalone, bots)
    }
}

impl SkillIntegrations for SkillKeeper {
    fn state(&self) -> Value {
        match self.workspace() {
            Ok(ws) => {
                let sheet = Sheet::of(&ws.read());
                json!({ "bots": sheet.doc.at("bots"), "newBotOff": sheet.doc.at("newBotOff") })
            }
            Err(_) => json!({ "bots": [] }),
        }
    }

    fn listing_of(&self, name: &str) -> Option<Value> {
        let ws = self.workspace().ok()?;
        crate::keeper::skills_state(&ws.read()).at("listings").get(name).filter(|meta| !meta.is_null()).cloned()
    }

    fn remember_listing(&self, name: &str, meta: &Value) {
        self.remember("listings", name, meta.clone());
    }

    fn skill_names(&self) -> Vec<String> {
        self.skills().iter().filter_map(|skill| skill.text("name").map(str::to_owned)).collect()
    }

    fn check_bot_catalog_skill(&self, bot_id: &str, files: &[(String, Vec<u8>)], meta: &Value) -> Result<()> {
        let ws = self.workspace()?;
        let (bot, skills) = {
            let state = ws.read();
            (state.bot(bot_id).and_then(|bot| serde_json::to_value(bot).ok()), crate::keeper::skills_state(&state))
        };
        let Some(bot) = bot else { return Err(Error::new("Unknown bot")) };
        SkillKeeper::check_bot_catalog_skill(self, &skills, &bot, files, meta)
    }

    fn install_bot_catalog_skill(&self, bot_id: &str, files: &[(String, Vec<u8>)], executable: &HashSet<String>, meta: &Value) -> Result<()> {
        SkillKeeper::install_bot_catalog_skill(self, bot_id, files, executable, meta)
    }

    fn changed(&self) {
        SkillKeeper::changed(self);
    }
}

impl Integrations for SkillKeeper {
    fn skills_for(&self, state: &State, bot: &Bot, member: bool) -> Value {
        SkillKeeper::skills_for(self, state, bot, member)
    }

    fn skills(&self) -> Vec<Value> {
        SkillKeeper::skills(self)
    }

    fn folders(&self) -> Value {
        SkillKeeper::folders(self)
    }

    fn read_skill(&self, name: &Value) -> Result<Value> {
        SkillKeeper::read_skill(self, name)
    }

    fn save_skill(&self, data: &Value) -> Result<Value> {
        SkillKeeper::save_skill(self, data)
    }

    fn remove_skill(&self, name: &Value) -> Result<Value> {
        SkillKeeper::remove_skill(self, name)
    }

    fn set_skill_enabled(&self, name: &Value, enabled: bool) -> Result<Value> {
        SkillKeeper::set_skill_enabled(self, name, enabled)
    }

    fn remove_folder(&self, id: &Value) -> Result<Value> {
        SkillKeeper::remove_folder(self, id)
    }

    fn add_from_folder(&self, path: &str, bots: &Value) -> Result<Added> {
        SkillKeeper::add_from_folder(self, path, bots)
    }

    fn script_commands(&self) -> Vec<Value> {
        SkillKeeper::script_commands(self)
    }

    fn script_commands_in(&self, state: &State) -> Vec<Value> {
        SkillKeeper::script_commands_in(self, state)
    }

    fn read_script_command(&self, name: &Value) -> Result<Value> {
        SkillKeeper::read_script_command(self, name)
    }

    fn save_script_command(&self, data: &Value) -> Result<Value> {
        SkillKeeper::save_script_command(self, data)
    }

    fn runnable_script(&self, name: &str) -> Option<Value> {
        SkillKeeper::runnable_script(self, name)
    }

    fn script_names(&self) -> Vec<String> {
        SkillKeeper::script_names(self)
    }
}

impl LearnedSkills for SkillKeeper {
    fn refusal(&self, state: &State, bot: &str, name: &str) -> Option<String> {
        let skills = crate::keeper::skills_state(state);
        let row = state.bot(bot).and_then(|bot| serde_json::to_value(bot).ok()).unwrap_or(Value::Null);
        SkillKeeper::learned_refusal(&skills, &row, name)
    }

    fn save(&self, _ws: &Arc<Workspace>, bot: &str, skill: Value) -> Result<Option<Value>> {
        self.save_learned_skill(bot, &skill)
    }

    fn remove(&self, _ws: &Arc<Workspace>, bot: &str, name: &str) -> Result<Option<Value>> {
        self.remove_learned_skill(bot, name)
    }

    fn update_measure(&self, _ws: &Arc<Workspace>, bot: &str, name: &str, now: i64, next: &dyn Fn(&Value) -> Value) -> Result<Value> {
        self.update_learned_skill_measure(bot, name, now, next)
    }

    fn effective(&self, state: &State, bot: &str) -> Vec<Value> {
        self.effective_skills(state, bot)
    }

    fn shared(&self, state: &State) -> Vec<Value> {
        let mut sheet = Sheet::light(state, None);
        let (shared, changed) = self.skills_read(&mut sheet.doc, Read::Cached);
        self.settle(changed);
        shared
    }

    fn save_shared(&self, _ws: &Arc<Workspace>, skill: Value) -> Result<Value> {
        self.save_skill(&skill)
    }

    fn directory(&self, _ws: &Workspace, bot: &str) -> Option<PathBuf> {
        self.learned_skill_directory(bot).ok()
    }
}

impl SkillKeeper {
    /// Writes one entry of `skills.catalog` or `skills.listings` (`(skillState.catalog ??= {})[id] = name`). The caller tells the host that the skills changed.
    fn remember(&self, key: &str, entry: &str, value: Value) {
        let Ok(ws) = self.workspace() else { return };
        let mut state = ws.write();
        let mut skills = crate::keeper::skills_state(&state);
        if !skills.at(key).is_object() {
            bk_base::JsonMut::put(&mut skills, key, json!({}));
        }
        if let Some(map) = bk_base::JsonMut::fields(&mut skills).get_mut(key).and_then(Value::as_object_mut) {
            map.insert(entry.to_owned(), value);
        }
        if *state.key("skills") != skills {
            *state.key_mut("skills") = skills;
        }
    }
}
