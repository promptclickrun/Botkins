//! The 1-hour and 5-minute parts of an Anthropic Messages answer's cache writes, and what a
//! keep-alive request cost. Follows `desktop/desktop/harness/botkins-cache-writes.mjs`.
//!
//! The engine keeps only the total of an answer's cache writes (`tokens.cache.write`), so the
//! gateway reads Anthropic's own split (`usage.cache_creation`) from the answer as it passes, from a
//! JSON body or from an event stream (`message_start`, then `message_delta`), and reports it to the
//! owning session. The answer itself is never held or changed: the reader looks at a copy of each
//! chunk.

use std::sync::LazyLock;

use bk_base::{Json, Value};
use regex::Regex;

use crate::{request_prompt::Api, text::Utf8Stream};

const MAX_JSON: usize = 16 * 1024 * 1024;

static EVENT_END: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\r?\n\r?\n").expect("a fixed pattern"));

/// `Number.isFinite(value) && value > 0 ? Math.floor(value) : 0`.
fn count(value: &Value) -> u64 {
    value.as_f64().filter(|number| number.is_finite() && *number > 0.0).map_or(0, |number| number.floor() as u64)
}

/// What a keep-alive request read and wrote, in tokens.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct WarmUsage {
    pub read_tokens: u64,
    pub write_tokens: u64,
    pub write_1h_tokens: u64,
    pub input_tokens: u64,
}

/// Reads the counts of a keep-alive request from the answer, message by message. A keep-alive has
/// no engine step event.
pub struct WarmingUsage {
    api: Api,
    complete: bool,
    failed: bool,
    usage: WarmUsage,
}

impl WarmingUsage {
    /// A reader of a keep-alive's usage in the answer format of `api`.
    pub fn new(api: Api) -> Self {
        Self { api, complete: false, failed: false, usage: WarmUsage::default() }
    }

    /// Takes one parsed message of the answer.
    pub fn observe(&mut self, data: Option<&Value>) {
        let Some(data) = data.filter(|data| data.is_object()) else { return };
        if !data.at("error").is_null() && bk_base::json::truthy(data.at("error"))
            || data.text("type") == Some("error")
            || data.text("type") == Some("response.failed")
            || data.text("type") == Some("response.incomplete")
        {
            self.failed = true;
        }
        if self.api == Api::Messages {
            if data.text("type") == Some("message_stop") || (data.text("type") == Some("message") && bk_base::json::truthy(data.at("stop_reason"))) {
                self.complete = true;
            }
            let usage = if data.at("message").at("usage").is_null() { data.at("usage") } else { data.at("message").at("usage") };
            if usage.is_null() || !bk_base::json::truthy(usage) {
                return;
            }
            let keep = |value: &Value, held: u64| if value.is_null() { held } else { count(value) };
            self.usage.read_tokens = keep(usage.at("cache_read_input_tokens"), self.usage.read_tokens);
            self.usage.input_tokens = keep(usage.at("input_tokens"), self.usage.input_tokens);
            self.usage.write_1h_tokens = keep(usage.at("cache_creation").at("ephemeral_1h_input_tokens"), self.usage.write_1h_tokens);
            self.usage.write_tokens = keep(usage.at("cache_creation_input_tokens"), self.usage.write_tokens)
                .max(self.usage.write_1h_tokens + count(usage.at("cache_creation").at("ephemeral_5m_input_tokens")));
        } else {
            if self.api == Api::Responses {
                self.complete = self.complete || data.text("type") == Some("response.completed") || data.text("status") == Some("completed");
            } else {
                self.complete = self.complete || data.list("choices").first().and_then(|choice| choice.text("finish_reason")) == Some("stop");
            }
            let usage = if data.at("response").at("usage").is_null() { data.at("usage") } else { data.at("response").at("usage") };
            if !bk_base::json::truthy(usage) {
                return;
            }
            let cached = {
                let first = usage.at("input_tokens_details").at("cached_tokens");
                count(if first.is_null() { usage.at("prompt_tokens_details").at("cached_tokens") } else { first })
            };
            self.usage.read_tokens = cached;
            let input = usage.at("input_tokens");
            self.usage.input_tokens = count(if input.is_null() { usage.at("prompt_tokens") } else { input }).saturating_sub(cached);
        }
    }

    /// What the keep-alive used, once its answer is complete and nothing failed.
    pub fn result(&self) -> Option<WarmUsage> {
        (self.complete && !self.failed && (self.usage.read_tokens > 0 || self.usage.write_tokens > 0)).then_some(self.usage)
    }
}

/// The two parts of an answer's cache writes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CacheWriteSplit {
    pub cache_write_1h: u64,
    pub cache_write_5m: u64,
}

/// Reads an answer's chunks and reports the split once, when Anthropic said it.
pub struct CacheWriteReader {
    report: Box<dyn FnMut(CacheWriteSplit) + Send>,
    decoder: Utf8Stream,
    stream: Option<bool>,
    buffer: String,
    split: Option<CacheWriteSplit>,
    done: bool,
    overflow: bool,
}

impl CacheWriteReader {
    /// A reader that calls `report` once, with the split, when the answer gives one.
    pub fn new(report: Box<dyn FnMut(CacheWriteSplit) + Send>) -> Self {
        Self { report, decoder: Utf8Stream::default(), stream: None, buffer: String::new(), split: None, done: false, overflow: false }
    }

    fn take(&mut self, usage: &Value) {
        let creation = usage.at("cache_creation");
        if !creation.is_object() {
            return;
        }
        let (hour, minutes) = (creation.at("ephemeral_1h_input_tokens"), creation.at("ephemeral_5m_input_tokens"));
        let finite = |value: &Value| value.as_f64().is_some_and(f64::is_finite);
        if !finite(hour) && !finite(minutes) {
            return;
        }
        self.split = Some(CacheWriteSplit { cache_write_1h: count(hour), cache_write_5m: count(minutes) });
    }

    fn send(&mut self) {
        if self.done {
            return;
        }
        let Some(split) = self.split else { return };
        self.done = true;
        (self.report)(split);
    }

    fn on_event(&mut self, block: &str) {
        let data = block
            .split('\n')
            .map(|line| line.strip_suffix('\r').unwrap_or(line))
            .filter_map(|line| line.strip_prefix("data:"))
            .map(|line| line.strip_prefix(' ').unwrap_or(line))
            .collect::<Vec<_>>()
            .join("\n");
        if data.is_empty() {
            return;
        }
        let Ok(event) = serde_json::from_str::<Value>(&data) else { return };
        match event.text("type") {
            Some("message_start") => self.take(event.at("message").at("usage")),
            Some("message_delta") => {
                // The last usage of the message: reported now, before the engine reads this event.
                self.take(event.at("usage"));
                self.send();
            }
            _ => {}
        }
    }

    /// The answer's content type, given before its body.
    pub fn set_type(&mut self, content_type: Option<&str>) {
        if let Some(content_type) = content_type {
            self.stream = Some(content_type.to_ascii_lowercase().contains("event-stream"));
        }
    }

    /// The next piece of the answer's body.
    pub fn push(&mut self, chunk: &[u8]) {
        if self.done || self.overflow {
            return;
        }
        let text = self.decoder.push(chunk);
        self.buffer.push_str(&text);
        if self.stream.is_none() {
            let head = bk_base::js::trim_start(&self.buffer);
            self.stream = Some(head.starts_with("event:") || head.starts_with("data:"));
        }
        if self.stream != Some(true) {
            if bk_base::js::len(&self.buffer) > MAX_JSON {
                self.overflow = true;
            }
            return;
        }
        while let Some(found) = EVENT_END.find(&self.buffer) {
            let (start, end) = (found.start(), found.end());
            let block = self.buffer[..start].to_owned();
            self.buffer.drain(..end);
            self.on_event(&block);
        }
    }

    /// The end of the answer.
    pub fn end(&mut self) {
        if self.done {
            return;
        }
        if !self.overflow {
            let tail = self.decoder.finish();
            self.buffer.push_str(&tail);
            if self.stream == Some(true) {
                if !bk_base::js::trim(&self.buffer).is_empty() {
                    let rest = std::mem::take(&mut self.buffer);
                    self.on_event(&rest);
                }
            } else if let Ok(body) = serde_json::from_str::<Value>(&self.buffer) {
                self.take(body.at("usage"));
            }
        }
        self.buffer.clear();
        self.send();
    }
}
