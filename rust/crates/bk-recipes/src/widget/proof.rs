//! The pictures a widget design comes back with (`providers/widget-proof.mjs`). Only the host can
//! make one: no object or text an integration supplies is upgraded into model attachments by
//! looking at its shape.

use bk_base::Value;
use bk_core::Answer;
use serde_json::json;

/// A tool's answer with the sheets of the design it checked.
#[derive(Clone, Debug)]
pub struct WidgetProof {
    text: String,
    images: Vec<Value>,
}

impl WidgetProof {
    /// A text and the images that go with it.
    pub fn new(text: impl Into<String>, images: Vec<Value>) -> Self {
        Self { text: text.into(), images }
    }

    /// The text part.
    pub fn text(&self) -> &str {
        &self.text
    }

    /// The same images under another text.
    pub fn with_text(&self, text: impl Into<String>) -> Self {
        Self { text: text.into(), images: self.images.clone() }
    }

    /// The parts of the answer: the text, then the images.
    pub fn content(&self) -> Vec<Value> {
        std::iter::once(json!({ "type": "text", "text": self.text })).chain(self.images.iter().cloned()).collect()
    }

    /// What the tool gives the model.
    pub fn into_answer(self) -> Answer {
        Answer::Whole(json!({ "content": self.content() }))
    }
}

/// A failed design with the sheets that show why. Still a failed tool call, never a receipt.
#[derive(Clone, Debug)]
pub struct WidgetProofError {
    message: String,
    images: Vec<Value>,
}

impl WidgetProofError {
    /// A message and the images that go with it.
    pub fn new(message: impl Into<String>, images: Vec<Value>) -> Self {
        Self { message: message.into(), images }
    }

    /// What went wrong.
    pub fn message(&self) -> &str {
        &self.message
    }

    /// The same images under another message.
    pub fn with_text(&self, message: impl Into<String>) -> Self {
        Self { message: message.into(), images: self.images.clone() }
    }

    /// The parts of the answer: the message, then the images.
    pub fn content(&self) -> Vec<Value> {
        std::iter::once(json!({ "type": "text", "text": self.message })).chain(self.images.iter().cloned()).collect()
    }

    /// What the tool gives the model: a failed result.
    pub fn into_answer(self) -> Answer {
        Answer::Whole(json!({ "content": self.content(), "isError": true }))
    }
}
