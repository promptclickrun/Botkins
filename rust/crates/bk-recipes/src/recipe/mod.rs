//! The recipe format: a canonical `.recipe.json`, its validator and its expander
//! (`link/a2ui-recipe.mjs`, shared byte for byte with the phone's host).
//!
//! What comes from a market, a link or a file is somebody else's. Every size limit, every refused
//! keyword and every action rule here applies to it before a card is drawn.

mod components;
mod data;
mod parse;
mod studio;
mod validate;

pub(crate) use data::{container_depth, greater, is_integer, less, same};
pub use data::{validate_recipe_data, validate_recipe_data_schema, validate_recipe_live_data, validate_recipe_post_resolution};
pub use parse::parse_recipe_json_strict;
pub use studio::{recipe_studio_transition, resolve_recipe_studio};
pub use validate::{ExpandOptions, Expanded, ValidateOptions, Validated, expand_recipe_to_a2ui_messages, validate_recipe};

use bk_base::{Value, json};

use crate::util::canonical;

pub const A2UI_RECIPE_FORMAT: &str = "botkins.a2ui-recipe";
pub const A2UI_RECIPE_SCHEMA_VERSION: i64 = 1;
pub const A2UI_RECIPE_PROTOCOL_VERSION: &str = "1.0";

/// What a recipe may be (`A2UI_RECIPE_LIMITS`).
pub struct Limits {
    pub max_recipe_bytes: usize,
    pub max_expanded_surface_bytes: usize,
    pub max_data_model_bytes: usize,
    pub max_components: usize,
    pub max_data_depth: usize,
    pub max_tags: usize,
    pub max_title_length: usize,
    pub max_description_length: usize,
    pub max_author_id_length: usize,
    pub max_author_name_length: usize,
}

pub const LIMITS: Limits = Limits {
    max_recipe_bytes: 96 * 1024,
    max_expanded_surface_bytes: 96 * 1024,
    max_data_model_bytes: 48 * 1024,
    max_components: 150,
    max_data_depth: 12,
    max_tags: 12,
    max_title_length: 120,
    max_description_length: 500,
    max_author_id_length: 64,
    max_author_name_length: 120,
};

/// A fault in a recipe, where it is (a JSON Pointer) and what is wrong.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Problem {
    pub path: String,
    pub message: String,
}

impl Problem {
    pub fn new(path: impl Into<String>, message: impl Into<String>) -> Self {
        Self { path: path.into(), message: message.into() }
    }

    /// `{ path, message }`.
    pub fn to_value(&self) -> Value {
        json!({ "path": self.path, "message": self.message })
    }
}

/// The outcome of a check: whether it passed, and every fault found.
#[derive(Clone, Debug, Default)]
pub struct Check {
    pub errors: Vec<Problem>,
}

impl Check {
    pub fn valid(&self) -> bool {
        self.errors.is_empty()
    }

    pub fn to_value(&self) -> Value {
        json!({ "valid": self.valid(), "errors": self.errors.iter().map(Problem::to_value).collect::<Vec<_>>() })
    }
}

/// A recipe id taken apart.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RecipeId {
    pub publisher: String,
    pub slug: String,
}

/// `publisher/slug`, or nothing when the text isn't one.
pub fn parse_recipe_id(id: &Value) -> Option<RecipeId> {
    parse_id_text(id.as_str()?)
}

/// [`parse_recipe_id`] for text.
pub fn parse_id_text(id: &str) -> Option<RecipeId> {
    let (publisher, slug) = id.split_once('/')?;
    let part = |text: &str, most: usize| {
        let bytes = text.as_bytes();
        (1..=most).contains(&bytes.len())
            && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
            && bytes.iter().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
    };
    (part(publisher, 32) && part(slug, 64)).then(|| RecipeId { publisher: publisher.into(), slug: slug.into() })
}

pub fn is_builtin_recipe_id(id: &str) -> bool {
    parse_id_text(id).is_some_and(|parsed| parsed.publisher == "botkins")
}

pub fn is_local_recipe_id(id: &str) -> bool {
    parse_id_text(id).is_some_and(|parsed| parsed.publisher == "local")
}

/// Deterministic JSON with sorted keys, for hashing and storage.
pub fn canonical_recipe_json(envelope: &Value) -> String {
    bk_base::js::stringify(&canonical(envelope))
}

/// The first ten faults on one line each way: `path: message; path: message`.
pub fn format_recipe_errors(errors: &[Problem]) -> String {
    if errors.is_empty() {
        return "Invalid recipe.".into();
    }
    errors
        .iter()
        .take(10)
        .map(|problem| format!("{}: {}", if problem.path.is_empty() { "/" } else { &problem.path }, problem.message))
        .collect::<Vec<_>>()
        .join("; ")
}

/// A recipe that was validated: its canonical copy.
pub type Recipe = Value;
