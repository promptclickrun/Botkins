//! A reply's stream events put together into the one message a request without streaming expects
//! (harness/claude.mjs: `assemble`).

use std::collections::BTreeMap;

use bk_base::{
    Map, Value, js,
    json::{Json, JsonMut, truthy},
};

use crate::wire::spread;

/// Collects a reply's stream events.
#[derive(Debug, Default)]
pub struct Assembler {
    message: Option<Map>,
    parts: BTreeMap<usize, Map>,
    /// The pieces of each tool call's input, until its block ends.
    inputs: BTreeMap<usize, String>,
}

/// The block index of an event, when it is a place in the list.
fn index_of(event: &Value) -> Option<usize> {
    event.whole("index").and_then(|index| usize::try_from(index).ok())
}

/// `"" + value` for a piece of a block: missing reads "undefined", as in a JavaScript string sum.
fn piece(delta: &Value, field: &str) -> String {
    delta.get(field).map_or_else(|| "undefined".to_owned(), js::string)
}

/// A field's text so far: nothing before the first piece.
fn held(part: &Map, field: &str) -> String {
    match part.get(field) {
        None | Some(Value::Null) => String::new(),
        Some(held) => js::string(held),
    }
}

impl Assembler {
    pub fn new() -> Self {
        Self::default()
    }

    /// Takes in one stream event.
    pub fn take(&mut self, event: &Value) {
        match event.text("type") {
            Some("message_start") => {
                let mut message = spread(event.at("message"));
                message.put("content", Vec::<Value>::new());
                self.message = Some(message);
            }
            Some("content_block_start") => {
                if let Some(index) = index_of(event) {
                    self.parts.insert(index, spread(event.at("content_block")));
                    self.inputs.insert(index, String::new());
                }
            }
            Some("content_block_delta") => self.delta(event),
            Some("content_block_stop") => {
                let Some(index) = index_of(event) else { return };
                let text = self.inputs.get(&index).cloned().unwrap_or_default();
                let Some(part) = self.parts.get_mut(&index).filter(|part| part.at("type") == "tool_use") else { return };
                let input = if text.is_empty() { Some(part.at("input").clone()).filter(|input| !input.is_null()) } else { serde_json::from_str(&text).ok() };
                part.put("input", input.unwrap_or_else(|| Value::Object(Map::new())));
            }
            Some("message_delta") => {
                let Some(message) = self.message.as_mut() else { return };
                if let Some(delta) = event.at("delta").as_object() {
                    for (key, value) in delta {
                        message.put(key, value.clone());
                    }
                }
                if truthy(event.at("usage")) {
                    let mut usage = spread(message.at("usage"));
                    usage.extend(spread(event.at("usage")));
                    message.put("usage", Value::Object(usage));
                }
            }
            _ => {}
        }
    }

    fn delta(&mut self, event: &Value) {
        let Some(index) = index_of(event) else { return };
        let Some(part) = self.parts.get_mut(&index) else { return };
        let delta = event.at("delta");
        let field = match delta.text("type") {
            Some("text_delta") => "text",
            Some("thinking_delta") => "thinking",
            Some("signature_delta") => "signature",
            Some("input_json_delta") => {
                let partial = delta.at("partial_json");
                if !partial.is_null() {
                    self.inputs.entry(index).or_default().push_str(&js::string(partial));
                }
                return;
            }
            _ => return,
        };
        let text = held(part, field) + &piece(delta, field);
        part.put(field, text);
    }

    /// The message so far, or none before it started.
    pub fn message(&self) -> Option<Value> {
        let mut message = self.message.clone()?;
        message.put("content", self.parts.values().map(|part| Value::Object(part.clone())).collect::<Vec<_>>());
        Some(Value::Object(message))
    }
}
