//! Small helpers for reading and changing a task, which is a JSON document.

use bk_base::{Json, JsonMut, Value, js, now_ms};
use bk_state::{Docs, State};

/// A task as the board keeps it.
pub type Task = Value;

pub fn now() -> i64 {
    now_ms()
}

/// `clip(value, max)`: at most `max` units, the last of them "…" when cut.
pub fn clip(text: &str, max: usize) -> String {
    if js::len(text) > max { format!("{}…", js::head(text, max.saturating_sub(1))) } else { text.to_owned() }
}

/// `text.slice(0, max)`.
pub fn cut(text: &str, max: usize) -> String {
    js::head(text, max).to_owned()
}

/// A text field, or "".
pub fn word<'a>(value: &'a Value, key: &str) -> &'a str {
    value.text(key).unwrap_or_default()
}

/// The id of a document.
pub fn id_of(value: &Value) -> &str {
    word(value, "id")
}

pub fn tasks(state: &State) -> &[Value] {
    state.docs(Docs::Tasks)
}

pub fn find_task<'a>(state: &'a State, id: &str) -> Option<&'a Value> {
    tasks(state).iter().find(|task| id_of(task) == id)
}

/// Puts a changed task back. Nothing is written when it didn't change.
pub fn put_task(state: &mut State, task: &Value) {
    let id = id_of(task);
    if find_task(state, id).is_some_and(|held| held != task)
        && let Some(held) = state.doc_mut(Docs::Tasks, id)
    {
        *held = task.clone();
    }
}

pub fn is_bot(state: &State, id: &str) -> bool {
    state.bot(id).is_some()
}

pub fn bot_name(state: &State, id: &str) -> Option<String> {
    state.bot(id).map(|bot| bot.name.clone())
}

pub fn project_of_task<'a>(state: &'a State, task: &Value) -> Option<&'a Value> {
    task.filled("projectId").and_then(|id| state.doc(Docs::Projects, id))
}

/// A JavaScript-like `task.key = value`, or taking the key away when the value is null.
pub fn set(task: &mut Value, key: &str, value: impl Into<Value>) {
    task.put(key, value);
}

pub fn unset(task: &mut Value, key: &str) {
    task.drop_field(key);
}

/// Several fields at once, `Object.assign(task, { … })`.
pub fn assign(task: &mut Value, fields: &[(&str, Value)]) {
    for (key, value) in fields {
        task.put(key, value.clone());
    }
}

/// Whether a field is there and not null or `false`, as `task.key` in a condition.
pub fn has(task: &Value, key: &str) -> bool {
    task.truthy(key)
}

/// Whether a value counts as present for `x != null`.
pub fn defined(value: &Value) -> bool {
    !value.is_null()
}

/// Takes the first item matching out of an array field.
pub fn list_of<'a>(task: &'a Value, key: &str) -> &'a [Value] {
    task.list(key)
}

static UNSHOWN: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
    regex::Regex::new(r"[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\x{034f}\x{115f}\x{1160}\x{180e}\x{3164}\x{ffa0}\x{fe00}-\x{fe0f}\x{e0000}-\x{e007f}\x{e0100}-\x{e01ef}]")
        .expect("a fixed pattern")
});

/// Text from outside as a person can be shown it for a decision: each character that changes what they see, or takes no room, is
/// written as its number (`\u{202e}`). Follows `shownText` of desktop/desktop/shown-text.mjs.
pub fn shown_text(text: &str) -> String {
    UNSHOWN.replace_all(text, |found: &regex::Captures| format!("\\u{{{:x}}}", found[0].chars().next().map_or(0, u32::from))).into_owned()
}
