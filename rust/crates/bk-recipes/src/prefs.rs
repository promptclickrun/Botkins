//! What the owner says about a recipe on this computer: which bots may use it, and a hint on when
//! (`recipe-preferences.mjs`). It belongs to this computer, never to the portable recipe or its
//! digest, and is kept in `a2ui-recipes/.preferences/<publisher>.<slug>.json`.

use std::path::PathBuf;

use bk_base::{Json, Result, Value, js, refuse};
use serde_json::json;

use crate::{
    drafts::recipe_preferences,
    files::write_atomic,
    library::{Ask, Library, SaveOptions},
    recipe::parse_recipe_id,
};

/// The owner's guidance for one recipe.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Preferences {
    /// When to use it, for the bot's own search; at most 2000 characters.
    pub usage: Option<String>,
    /// The bots that may use it; every bot with recipe access when empty.
    pub bot_ids: Vec<String>,
    /// The button of the recipe that asks for a workflow, and the workflow's grant.
    pub binding: Option<Value>,
}

impl Preferences {
    /// `{ usage, botIds }` and the binding when there is one.
    pub fn to_value(&self) -> Value {
        let mut out = json!({ "usage": self.usage, "botIds": self.bot_ids });
        if let (Some(binding), Some(fields)) = (&self.binding, out.as_object_mut()) {
            fields.insert("binding".into(), binding.clone());
        }
        out
    }

    /// Without the workflow grant: what an agent save or an export may see and carry.
    pub fn without_binding(&self) -> Self {
        Self { binding: None, ..self.clone() }
    }
}

impl Library {
    fn preference_path(&self, id: &str) -> Result<PathBuf> {
        let Some(parsed) = parse_recipe_id(&Value::String(id.to_owned())) else { refuse!("Choose a valid recipe.") };
        Ok(self.store_dir().join(".preferences").join(format!("{}.{}.json", parsed.publisher, parsed.slug)))
    }

    /// What the owner said about the recipe: the settings with the workflow grant left out.
    pub fn read_recipe_preferences(&self, id: &str) -> Result<Preferences> {
        Ok(self.read_recipe_settings(id)?.without_binding())
    }

    /// The preferences with the workflow grant. A save that was interrupted between its two
    /// renames is settled by which draft is active now.
    pub fn read_recipe_settings(&self, id: &str) -> Result<Preferences> {
        let path = self.preference_path(id)?;
        let text = match std::fs::read(&path) {
            Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Preferences::default()),
            Err(error) => return Err(error.into()),
        };
        let mut saved: Value = match serde_json::from_str(&text) {
            Ok(saved) => saved,
            Err(error) => refuse!("{error}"),
        };
        if saved.get("pending").is_some_and(bk_base::json::truthy) {
            let active = self.get_recipe(&Value::String(id.to_owned()), &Ask::default())?.and_then(|found| found.text("sha256").map(str::to_owned));
            let pick = if active.is_some() && active.as_deref() == saved.text("sha256") { "next" } else { "previous" };
            saved = saved.get(pick).cloned().unwrap_or(Value::Null);
        }
        if !saved.get("botIds").is_some_and(Value::is_array) {
            refuse!("Review this recipe's bot access before using it.");
        }
        let mut preferences = recipe_preferences(&saved)?;
        preferences.binding = saved.get("binding").filter(|binding| bk_base::json::truthy(binding)).cloned();
        Ok(preferences)
    }

    fn store_preferences(&self, id: &str, record: &Value) -> Result<()> {
        write_atomic(&self.preference_path(id)?, format!("{}\n", js::stringify(record)).as_bytes(), true)
    }

    /// Keeps what the owner said about a recipe (without any workflow grant).
    pub fn write_recipe_preferences(&self, id: &str, preferences: &Value) -> Result<()> {
        self.store_preferences(id, &recipe_preferences(preferences)?.to_value())
    }

    /// Saves a recipe the owner reviewed, with its preferences. The restriction is staged before the
    /// new blob is visible, so a failed write never leaves a draft without its scope or widens an
    /// old one.
    pub fn save_reviewed_recipe(&self, envelope: &Value, sha256: &str, if_match: Option<&str>, preferences: &Preferences) -> Result<Value> {
        let id = envelope.text("id").unwrap_or_default();
        let next = preferences.to_value();
        if if_match == Some(sha256) {
            self.store_preferences(id, &next)?;
            return Ok(json!({ "id": id, "sha256": sha256 }));
        }
        let previous = self.read_recipe_settings(id)?.to_value();
        self.store_preferences(id, &json!({ "pending": true, "sha256": sha256, "previous": previous, "next": next }))?;
        let saved = self.save_local_recipe(&SaveOptions {
            envelope: envelope.clone(),
            if_match: if_match.map(|text| Value::String(text.to_owned())),
            ..SaveOptions::default()
        });
        // If this write fails the staged record stays valid.
        let _ = self.store_preferences(id, if saved.is_ok() { &next } else { &previous });
        let saved = saved?;
        Ok(json!({ "id": saved.id, "sha256": saved.sha256 }))
    }
}
