//! Which spoken turn a provider's event belongs to.
//!
//! A provider's input item, its transcript and its ask_bot call can arrive in any order. Their
//! identity is kept for the duration of one call, and the tool's wording is never a match key.
//! Writing the lines into a chat is `recordVoiceLine` of the engine (`bk-engine`), which this crate
//! calls through the workspace.
//!
//! Follows link/voice-history.mjs (`VoiceTurns`).

use std::collections::{HashMap, VecDeque};

/// The turns of one live session.
#[derive(Debug)]
pub struct VoiceTurns {
    prefix: String,
    inputs: HashMap<String, String>,
    outputs: HashMap<String, Option<String>>,
    /// Outputs that read a turn's written reply, by item.
    replies: HashMap<String, String>,
    /// The turn whose reply the voice was just told.
    telling: Option<String>,
    sequence: u64,
    awaiting_input: VecDeque<String>,
    current: Option<String>,
    started: Option<String>,
    claimed: Option<String>,
    answered: Option<String>,
}

/// What an output belongs to: an answer after the person's line `after_voice_id`.
#[derive(Clone, Debug, PartialEq)]
pub struct Output {
    pub after_voice_id: Option<String>,
    /// The turn whose written reply this reads ("voice-call-v1").
    pub run_id: Option<String>,
}

impl VoiceTurns {
    pub fn new(session_id: &str) -> Self {
        Self {
            prefix: format!("{session_id}:"),
            inputs: HashMap::new(),
            outputs: HashMap::new(),
            replies: HashMap::new(),
            telling: None,
            sequence: 0,
            awaiting_input: VecDeque::new(),
            current: None,
            started: None,
            claimed: None,
            answered: None,
        }
    }

    /// The voice was just told the written reply of turn `run_id`: the next thing it says is that reply.
    pub fn tell(&mut self, run_id: &str) {
        self.telling = Some(run_id.to_owned());
    }

    /// The id of the person's line that `item` is.
    pub fn input(&mut self, item: &str) -> String {
        if let Some(known) = self.inputs.get(item) {
            return known.clone();
        }
        let reserved = self.awaiting_input.pop_front();
        let id = reserved.clone().unwrap_or_else(|| format!("{}{item}", self.prefix));
        // The person spoke first: what the voice says next answers them.
        self.telling = None;
        self.inputs.insert(item.to_owned(), id.clone());
        if reserved.is_none() {
            self.current = Some(id.clone());
        }
        id
    }

    /// The person starts speaking `item`.
    pub fn start(&mut self, item: &str) {
        self.started = Some(self.input(item));
    }

    /// The line a tool call belongs to.
    pub fn claim(&mut self) -> String {
        // With an input boundary, a short acknowledgement before the tool still belongs to that input.
        // A provider with only text events can call the tool for the next turn before sending its input.
        let previous_answer = self.current.is_some() && self.current == self.answered && self.current != self.started;
        if self.current.is_none() || self.current == self.claimed || previous_answer {
            self.sequence += 1;
            let next = format!("{}request-{}", self.prefix, self.sequence);
            self.awaiting_input.push_back(next.clone());
            self.current = Some(next);
        }
        self.claimed = self.current.clone();
        self.current.clone().unwrap_or_default()
    }

    /// Where an assistant output `item` belongs.
    pub fn output(&mut self, item: &str) -> Output {
        // An old output item may finish after the next user has already started speaking.
        if !self.outputs.contains_key(item) {
            self.outputs.insert(item.to_owned(), self.current.clone());
            if let Some(told) = self.telling.take().filter(|told| !told.is_empty()) {
                self.replies.insert(item.to_owned(), told);
            }
        }
        Output { after_voice_id: self.outputs.get(item).cloned().flatten(), run_id: self.replies.get(item).cloned() }
    }

    /// `item` is finished.
    pub fn finish_output(&mut self, item: &str) {
        if self.outputs.get(item).is_some_and(|after| *after == self.current) {
            self.answered = self.current.clone();
        }
    }
}
