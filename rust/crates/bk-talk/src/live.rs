//! The turn under way, as far as what is said and shown in it.
//!
//! The JavaScript host keeps one object per turn (`task`) and every module of this crate reads and
//! writes a few of its fields while a reply streams in. [`Live`] holds exactly those, typed. The
//! host's own turn type holds a `Live` and passes it with the chat and the run.

use std::collections::HashMap;

use bk_base::Value;

use crate::activity::Track;

/// The block of thinking that is being streamed, kept for the live preview.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ThinkingBlock {
    /// The id of the block, the same as the reasoning it follows.
    pub id: String,
    /// Who thought it.
    pub bot_id: Option<String>,
    /// The preview as it was just before this block began.
    pub before: String,
    /// When the block started.
    pub started: i64,
    /// The text so far.
    pub text: String,
    /// Whether the run's saved reasoning has no room for all of it.
    pub overflow: bool,
    /// When the block ended, if it has.
    pub finished: Option<i64>,
}

/// What a turn holds while its reply streams in.
#[derive(Clone, Debug, Default)]
pub struct Live {
    /// The reply so far that is not in the chat yet.
    pub stream: String,
    /// When its first word came.
    pub stream_time: Option<i64>,
    /// The provider's id of the message the stream is part of.
    pub stream_message: Option<Value>,
    /// What the provider's last whole message said, to tell the new words in the next one.
    pub source_text: Option<String>,
    /// The provider's id of the last whole message, so a repeat of it is not added twice.
    pub source_message_id: Option<Value>,
    /// The bot whose words these are, in a group chat.
    pub speaker: Option<String>,
    /// The rolling preview of its thinking.
    pub thinking: String,
    /// The block of reasoning that is shown live.
    pub thinking_block: Option<ThinkingBlock>,
    /// When the run last changed in a way that is worth sending (`recordProgress`).
    pub last_progress_at: Option<i64>,
    /// Set when quiet evidence has to be sent at once, without waiting for the next sample.
    pub live_check: bool,
    /// The message of the chat where this turn's replies begin, when they don't begin with the turn:
    /// it goes on after a reply it has already given.
    pub reply_from: Option<usize>,
    /// No message of the turn comes before this one. What the turn said is looked for from here on,
    /// not in a history that can be long.
    pub first: usize,
    /// How the model's prompt cache stands, as the last report said.
    pub cache_state: Option<Value>,
    /// The raw text of a message that was cut from the stream, by the message's place in the chat.
    pub(crate) raw_text: HashMap<usize, String>,
    /// Tentative answer parts in this reply. The chat index owns the raw text,
    /// the optional provider id lets us recognize a replay after the next part starts.
    pub(crate) answer_parts: Vec<(usize, Option<Value>)>,
    /// Earlier segments were superseded or explicitly marked as progress.
    pub(crate) progress_before: usize,
    /// A finished multipart reply must not be appended again on a repeated final snapshot.
    pub(crate) answer_finished: bool,
    /// What the activity record keeps about this turn's run.
    pub track: Track,
}

impl Live {
    /// A turn that has just begun.
    pub fn new() -> Self {
        Self::default()
    }

    /// A reply as far as it was kept, by the bot that was writing it.
    pub fn kept(stream: String, speaker: Option<String>) -> Self {
        Self { stream, speaker, ..Self::default() }
    }

    /// The next reply of the same turn, which begins with nothing. `speaker` is who gives it.
    pub fn next_reply(&mut self, speaker: Option<String>, reply_from: Option<usize>) {
        let (first, track) = (self.first, std::mem::take(&mut self.track));
        *self = Self { speaker, reply_from, first, track, ..Self::default() };
    }

    /// Where the replies of the turn begin among the messages.
    pub fn from(&self) -> usize {
        self.reply_from.unwrap_or(self.first)
    }
}
