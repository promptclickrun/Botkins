//! A request as the runs that wait know it: one mark for each of its turns (harness/claude.mjs:
//! `sessionIdFor`, `thinkingKey`, `trackThinking`, `outline`).

use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex, PoisonError},
};

use bk_base::{
    Value, json,
    json::{Json, JsonMut, truthy},
};

use crate::{
    reply::Assembler,
    tools::EFFORTS,
    wire::{sha256_hex, stringify},
};

/// One id per conversation, so Claude Code names the same scratch folder in every request of it
/// and the start of the request stays the same from run to run (which is what lets it be cached).
pub fn session_id_for(system: &str, first: Option<&Value>) -> String {
    let hex = sha256_hex(&[stringify(&json!([system, first.unwrap_or(&Value::Null)])).as_bytes()]);
    format!("{}-{}-4{}-8{}-{}", &hex[..8], &hex[8..12], &hex[13..16], &hex[17..20], &hex[20..32])
}

/// Claude Code discards replayed thinking unless `message.model` names the exact model that signed
/// it. The engine sends only role and content, and "opus" is not that id. So all signed blocks, in
/// order, are bound to the request that produced them: a changed prompt, tool set, model or
/// compacted history then misses the old prefix mark. None when a block lacks its signature.
pub fn thinking_key(prefix: &str, content: &[Value]) -> Option<String> {
    let mut parts = Vec::new();
    for block in content {
        match block.text("type") {
            Some("thinking") => {
                if !truthy(block.at("signature")) {
                    return None;
                }
                let thought = if block.at("thinking").is_null() { json!("") } else { block.at("thinking").clone() };
                parts.push(json!([block.at("signature"), thought]));
            }
            Some("redacted_thinking") => {
                if !truthy(block.at("data")) {
                    return None;
                }
                parts.push(json!([block.at("data")]));
            }
            _ => {}
        }
    }
    (!parts.is_empty()).then(|| sha256_hex(&[prefix.as_bytes(), stringify(&Value::Array(parts)).as_bytes()]))
}

/// The models that signed thinking, by the mark of what they were asked: what a session keeps
/// instead of the thinking and the signatures themselves. At most 2048; the oldest goes first.
#[derive(Debug, Default)]
pub struct ThinkingModels {
    inner: Mutex<(HashMap<String, Value>, VecDeque<String>)>,
}

const MOST_MODELS: usize = 2048;

impl ThinkingModels {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn get(&self, key: &str) -> Option<Value> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner).0.get(key).cloned()
    }

    pub fn set(&self, key: String, model: Value) {
        let mut inner = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
        if inner.0.insert(key.clone(), model).is_none() {
            inner.1.push_back(key);
        }
        while inner.0.len() > MOST_MODELS {
            let Some(oldest) = inner.1.pop_front() else { break };
            inner.0.remove(&oldest);
        }
    }

    pub fn len(&self) -> usize {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner).0.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

/// Watches the signed parts of one reply's stream. The session keeps digests and model ids, never
/// the thinking or the signatures. An interrupted reply leaves no entry.
pub struct ThinkingTracker {
    models: Arc<ThinkingModels>,
    prefix: String,
    reply: Assembler,
}

impl ThinkingTracker {
    pub fn new(models: Arc<ThinkingModels>, prefix: String) -> Self {
        Self { models, prefix, reply: Assembler::new() }
    }

    pub fn take(&mut self, event: &Value) {
        let kind = event.text("type");
        let signed = |kind: Option<&str>, wanted: &[&str]| kind.is_some_and(|kind| wanted.contains(&kind));
        if kind == Some("message_start")
            || (kind == Some("content_block_start") && signed(event.at("content_block").text("type"), &["thinking", "redacted_thinking"]))
            || (kind == Some("content_block_delta") && signed(event.at("delta").text("type"), &["thinking_delta", "signature_delta"]))
        {
            self.reply.take(event);
        } else if kind == Some("message_stop") {
            let Some(message) = self.reply.message() else { return };
            if !truthy(message.at("model")) {
                return;
            }
            let Some(key) = thinking_key(&self.prefix, message.list("content")) else { return };
            self.models.set(key, message.at("model").clone());
        }
    }
}

/// A request as the runs that wait know it. A turn's mark is made from the mark before it and the
/// turn as it is replayed; the first is made from everything else the request says (the system
/// prompt, the model, the thinking level, the reply room and the extra fields, which hold every tool
/// with its description and schema). So two requests have the same mark at a turn only when they are
/// the same in all of that and in every turn up to it. A mark is a digest: nothing of a conversation
/// is kept to compare the next request with.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Outline {
    /// Each turn as it is written to Claude Code when it is replayed.
    pub lines: Vec<String>,
    /// Who spoke each turn ("user" or "assistant").
    pub kinds: Vec<String>,
    /// The mark at each turn.
    pub marks: Vec<String>,
}

/// What the request says besides its turns.
pub struct Basis<'a> {
    pub system: &'a str,
    pub model: &'a str,
    pub effort: Option<&'a str>,
    pub max_tokens: i64,
    pub extra: &'a Value,
    pub fast_mode: bool,
}

pub fn outline(basis: &Basis<'_>, turns: &[Value], thinking_models: Option<&ThinkingModels>) -> Outline {
    let effort = basis.effort.filter(|effort| EFFORTS.contains(effort));
    let mut mark = sha256_hex(&[stringify(&json!([basis.system, basis.model, effort, basis.max_tokens, basis.extra, basis.fast_mode])).as_bytes()]);
    let mut out = Outline { lines: Vec::new(), kinds: Vec::new(), marks: Vec::new() };
    for frame in turns {
        let mut replay = frame.clone();
        if frame.at("type") == "user" {
            replay.put("shouldQuery", false);
        } else if let Some(models) = thinking_models.filter(|models| !models.is_empty()) {
            let content = frame.at("message").list("content");
            if let Some(resolved) = thinking_key(&mark, content).and_then(|key| models.get(&key)) {
                replay.object_mut("message").put("model", resolved);
            }
        }
        let line = stringify(&replay);
        mark = sha256_hex(&[mark.as_bytes(), line.as_bytes()]);
        out.lines.push(line);
        out.marks.push(mark.clone());
        out.kinds.push(frame.text("type").unwrap_or_default().to_owned());
    }
    out
}
