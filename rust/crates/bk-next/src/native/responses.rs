//! The Responses wire protocol for one model request. Stream words immediately, but expose each
//! completed output item just once, in provider order. The caller acts on calls only after Done.

use std::collections::{BTreeMap, HashMap, HashSet};

use serde_json::{Value, json};

use crate::failure::{CONTENT_FILTER, Failure, Outcome};

pub(super) fn user_message(text: &str) -> Value {
    json!({"role": "user", "content": [{"type": "input_text", "text": text}]})
}

pub(super) fn tool_result(call_id: &str, output: &str) -> Value {
    json!({"type": "function_call_output", "call_id": call_id, "output": output})
}

#[derive(Debug, PartialEq)]
pub(super) enum Event {
    Text(String),
    Reasoning(String),
    Item(Value),
    Done(Value),
}

// Bound one unfinished SSE event, not a whole network chunk or the length of a turn.
pub(super) const MAX_EVENT: usize = 64 * 1024 * 1024;

fn invalid() -> Failure {
    Failure::new("The model sent an unreadable response.")
}

fn interrupted() -> Failure {
    super::passing("The model connection ended before the response was complete.")
}

fn rejected(response: &Value) -> Failure {
    // Provider messages can contain arbitrary request content. Only show known reasons.
    match response.pointer("/incomplete_details/reason").or_else(|| response.pointer("/error/code")).and_then(Value::as_str) {
        Some("content_filter") => Failure::coded(CONTENT_FILTER, "The model provider blocked this response."),
        Some("max_output_tokens") => Failure::new("The model reached its output limit before finishing."),
        Some("server_error" | "server_is_overloaded") => super::passing("The model provider could not complete this response."),
        _ => Failure::new("The model provider could not complete this response."),
    }
}

#[derive(Default)]
pub(super) struct Sse {
    line: Vec<u8>,
    after_cr: bool,
    event: String,
    data: Vec<u8>,
}

#[derive(Default)]
pub(super) struct Decoder {
    sse: Sse,
    pub(super) reported: Option<Value>,
    slots: BTreeMap<u64, Slot>,
    ids: HashMap<String, u64>,
    calls: HashSet<String>,
    snapshots: BTreeMap<u64, Value>,
    // The next implicit provider index and the next text we may show can
    // differ while an earlier item waits for its terminal phase.
    next: u64,
    visible: u64,
    phases: BTreeMap<u64, &'static str>,
    done: bool,
    failed: bool,
}

#[derive(Default)]
struct Slot {
    added: Option<Value>,
    arguments: String,
    arguments_done: bool,
    // Different message parts, and summary vs reasoning content, have independent deltas.
    parts: BTreeMap<(u64, Part), Words>,
    complete: Option<Value>,
}

#[derive(Default)]
struct Words {
    text: String,
    sent: usize,
}

/// Older consumers read the phase on the next outer tool or wait. Only
/// label the entire section if all the message items agree.
pub(super) fn message_phase(items: &[Value], response: &Value) -> Option<&'static str> {
    let mut common = None;
    for (index, item) in items.iter().enumerate().filter(|(_, item)| item["type"] == "message") {
        let tag = phase(item).or_else(|| phase(&response["output"][index]))?;
        if common.is_some_and(|previous| previous != tag) {
            return None;
        }
        common = Some(tag);
    }
    common
}

fn phase(item: &Value) -> Option<&'static str> {
    match item["phase"].as_str()? {
        "commentary" => Some("commentary"),
        "final_answer" => Some("final_answer"),
        _ => None,
    }
}

#[derive(Clone, Copy, Eq, Ord, PartialEq, PartialOrd)]
enum Part {
    Text,
    Refusal,
    Summary,
    Reasoning,
}

// Only the assistant may contribute output. The router, never the model, supplies
// the result of a function call. Apply this check even to repeated snapshots.
fn output_kind(item: &Value) -> Outcome<&str> {
    if item.get("role").is_some_and(|role| role != "assistant") || !item["status"].is_null() && item["status"] != "completed" {
        return Err(invalid());
    }
    match item["type"].as_str() {
        Some("message") if item["role"] == "assistant" => Ok("message"),
        Some(kind @ ("function_call" | "reasoning")) => Ok(kind),
        _ => Err(invalid()),
    }
}

impl Slot {
    fn words(&mut self, part: Part, index: u64, text: &str, delta: bool) -> Outcome<()> {
        let sent = &mut self.parts.entry((index, part)).or_default().text;
        // A final text, item or response usually repeats everything already streamed.
        let tail = if delta { text } else { text.strip_prefix(sent.as_str()).ok_or_else(invalid)? };
        if sent.len().saturating_add(tail.len()) > MAX_EVENT {
            return Err(invalid());
        }
        sent.push_str(tail);
        Ok(())
    }

    // Only the first part can stream before its siblings settle. For the
    // rest, the final ordered snapshot supplies any missing prefixes.
    fn show(&mut self, output: &mut Vec<Event>) {
        for (&(index, part), words) in &mut self.parts {
            if index > 0 && self.complete.is_none() {
                break;
            }
            if words.text.len() > words.sent {
                let tail = words.text[words.sent..].to_owned();
                words.sent = words.text.len();
                output.push(match part {
                    Part::Text | Part::Refusal => Event::Text(tail),
                    Part::Summary | Part::Reasoning => Event::Reasoning(tail),
                });
            }
        }
    }

    fn complete(&mut self, mut item: Value) -> Outcome<()> {
        let kind = output_kind(&item)?;
        if self.added.as_ref().is_some_and(|added| added["type"] != kind) || kind != "function_call" && (!self.arguments.is_empty() || self.arguments_done) {
            return Err(invalid());
        }
        match kind {
            "function_call" => {
                // The three wire representations are alternatives, never concatenate a final
                // snapshot with its deltas. An empty placeholder is common on the added item.
                if item.get("arguments").is_none() && self.arguments_done {
                    item["arguments"] = std::mem::take(&mut self.arguments).into();
                } else if !self.arguments.is_empty() && item["arguments"] != self.arguments {
                    return Err(invalid());
                }
                for key in ["name", "call_id", "arguments"] {
                    let value = item[key].as_str().filter(|s| !s.is_empty()).ok_or_else(invalid)?;
                    if self.added.as_ref().and_then(|added| added[key].as_str()).is_some_and(|previous| !previous.is_empty() && previous != value) {
                        return Err(invalid());
                    }
                }
            }
            "message" | "reasoning" => {
                for field in ["content", "summary"] {
                    for (at, part) in item[field].as_array().into_iter().flatten().enumerate() {
                        let (kind, key) = match part["type"].as_str() {
                            Some("output_text") if kind == "message" && field == "content" => (Part::Text, "text"),
                            Some("refusal") if kind == "message" && field == "content" => (Part::Refusal, "refusal"),
                            Some("summary_text") if kind == "reasoning" && field == "summary" => (Part::Summary, "text"),
                            Some("reasoning_text") if kind == "reasoning" && field == "content" => (Part::Reasoning, "text"),
                            _ => return Err(invalid()),
                        };
                        self.words(kind, at as u64, part[key].as_str().ok_or_else(invalid)?, false)?;
                    }
                }
            }
            _ => return Err(invalid()),
        }
        // Some providers mark a message only at opening, others only in
        // the completed array. A missing phase cannot erase an explicit one.
        if item["type"] == "message"
            && let Some(previous) = self.added.as_ref().and_then(phase)
        {
            if phase(&item).is_some_and(|current| current != previous) {
                return Err(invalid());
            }
            item["phase"] = previous.into();
        }
        // Keep the original item, including encrypted reasoning, annotations and call IDs.
        self.complete = Some(item);
        Ok(())
    }

    // A few compatible servers omit both output_item.done and the completed output array.
    // Recover streamed text in that case. A tool still needs its own explicit arguments.done.
    fn fallback(&mut self) -> Outcome<Value> {
        let mut item = match self.added.take() {
            Some(item) if item.is_object() => item,
            None if !self.parts.is_empty() && self.arguments.is_empty() && !self.arguments_done => {
                if self.parts.keys().any(|(_, kind)| matches!(kind, Part::Text | Part::Refusal)) {
                    json!({"type":"message", "role":"assistant"})
                } else {
                    json!({"type":"reasoning"})
                }
            }
            _ => return Err(interrupted()),
        };
        item["status"] = "completed".into();
        match item["type"].as_str() {
            Some("function_call") if self.arguments_done => {
                if item["arguments"].as_str().is_some_and(|args| !args.is_empty() && args != self.arguments) {
                    return Err(invalid());
                }
                item["arguments"] = std::mem::take(&mut self.arguments).into();
            }
            Some(kind @ ("message" | "reasoning")) if !self.parts.is_empty() => {
                let mut content = Vec::new();
                let mut summary = Vec::new();
                for ((_, part), words) in &self.parts {
                    let text = &words.text;
                    match (kind, part) {
                        ("message", Part::Text) => content.push(json!({"type":"output_text", "text":text})),
                        ("message", Part::Refusal) => content.push(json!({"type":"refusal", "refusal":text})),
                        ("reasoning", Part::Reasoning) => content.push(json!({"type":"reasoning_text", "text":text})),
                        ("reasoning", Part::Summary) => summary.push(json!({"type":"summary_text", "text":text})),
                        _ => return Err(invalid()),
                    }
                }
                if kind == "reasoning" {
                    item["summary"] = summary.into();
                }
                if !content.is_empty() {
                    item["content"] = content.into();
                }
            }
            _ => return Err(interrupted()),
        }
        Ok(item)
    }
}

// Shared byte framing for the native gateway protocols. Protocol-specific decoders
// decide which event permits completion. In particular [DONE] only suffices for Chat.
impl Sse {
    pub(super) fn push(&mut self, bytes: &[u8]) -> Outcome<Vec<Value>> {
        let mut output = Vec::new();
        // Scan new bytes once. Wait for a line boundary to decode UTF-8, including a split CRLF.
        let mut start = 0;
        for (at, &byte) in bytes.iter().enumerate() {
            if !matches!(byte, b'\r' | b'\n') {
                continue;
            }
            if !(self.after_cr && byte == b'\n' && start == at) {
                self.append(&bytes[start..at])?;
                self.end_line(&mut output)?;
            }
            self.after_cr = byte == b'\r';
            start = at + 1;
        }
        if start < bytes.len() {
            self.after_cr = false;
            self.append(&bytes[start..])?;
        }
        Ok(output)
    }

    pub(super) fn finish(&mut self) -> Outcome<Vec<Value>> {
        let mut output = Vec::new();
        if !self.line.is_empty() {
            self.end_line(&mut output)?;
        }
        self.dispatch(&mut output)?;
        Ok(output)
    }

    fn append(&mut self, bytes: &[u8]) -> Outcome<()> {
        if self.data.len() + self.line.len() + bytes.len() > MAX_EVENT {
            return Err(invalid());
        }
        self.line.extend_from_slice(bytes);
        Ok(())
    }

    fn end_line(&mut self, output: &mut Vec<Value>) -> Outcome<()> {
        if self.line.is_empty() {
            return self.dispatch(output);
        }
        let line = std::str::from_utf8(&self.line).map_err(|_| invalid())?.trim_start_matches('\u{feff}');
        let (field, value) = line.split_once(':').unwrap_or((line, ""));
        let value = value.strip_prefix(' ').unwrap_or(value);
        match field {
            "event" => {
                self.event.clear();
                self.event.push_str(value);
            }
            "data" => {
                if !self.data.is_empty() {
                    self.data.push(b'\n');
                }
                self.data.extend_from_slice(value.as_bytes());
            }
            _ => {} // heartbeat, retry or transport ID
        }
        self.line.clear();
        Ok(())
    }

    fn dispatch(&mut self, output: &mut Vec<Value>) -> Outcome<()> {
        if self.data.is_empty() {
            self.event.clear();
            return Ok(());
        }
        let frame = if self.data.trim_ascii() == b"[DONE]" && matches!(self.event.as_str(), "" | "message") {
            Value::String("[DONE]".into())
        } else {
            let mut frame: Value = serde_json::from_slice(&self.data).map_err(|_| invalid())?;
            if !frame.is_object() {
                return Err(invalid());
            }
            if !matches!(self.event.as_str(), "" | "message") {
                match frame.get("type") {
                    None => frame["type"] = self.event.clone().into(),
                    Some(kind) if kind.as_str() == Some(self.event.as_str()) => {}
                    _ => return Err(invalid()),
                }
            }
            frame
        };
        self.data.clear();
        self.event.clear();
        output.push(frame);
        Ok(())
    }
}

impl Decoder {
    pub(super) fn is_done(&self) -> bool {
        self.done
    }

    pub(super) fn push(&mut self, bytes: &[u8]) -> Outcome<Vec<Event>> {
        if self.failed {
            return Err(invalid());
        }
        if self.done {
            return Ok(Vec::new());
        }
        let result = self.sse.push(bytes).and_then(|frames| self.decode(frames));
        self.failed = result.is_err();
        result
    }

    pub(super) fn finish(&mut self) -> Outcome<Vec<Event>> {
        if self.failed {
            return Err(invalid());
        }
        // Ignore an optional trailer even if the last packet ended halfway through it.
        if self.done {
            return Ok(Vec::new());
        }
        self.failed = true;
        let frames = self.sse.finish()?;
        let output = self.decode(frames)?;
        if !self.done {
            return Err(interrupted());
        }
        self.failed = false;
        Ok(output)
    }

    fn decode(&mut self, frames: Vec<Value>) -> Outcome<Vec<Event>> {
        let mut output = Vec::new();
        for frame in frames {
            if self.done {
                break;
            }
            self.dispatch(frame, &mut output)?;
        }
        Ok(output)
    }

    fn dispatch(&mut self, mut frame: Value, output: &mut Vec<Event>) -> Outcome<()> {
        if frame == "[DONE]" {
            return Err(interrupted());
        }
        let kind = frame["type"].as_str().unwrap_or_default();
        if frame["response"]["usage"].is_object() {
            // Retain only accounting data if item validation or the connection fails later.
            self.reported = Some(json!({"model":frame["response"]["model"],"usage":frame["response"]["usage"]}));
        }
        if matches!(kind, "error" | "response.failed" | "response.incomplete" | "response.cancelled" | "response.canceled") || !frame["error"].is_null() {
            return Err(rejected(frame.get("response").unwrap_or(&frame)));
        }
        if kind == "response.completed" {
            let response = frame["response"].take();
            if !response.is_object() || !response["error"].is_null() || response.get("status").is_some_and(|status| status != "completed") {
                return Err(rejected(&response));
            }
            if let Some(items) = response.get("output").filter(|value| !value.is_null()) {
                let items = items.as_array().ok_or_else(invalid)?;
                if !items.is_empty() && self.snapshots.keys().next_back().is_some_and(|index| *index >= items.len() as u64) {
                    return Err(invalid());
                }
                for (at, item) in items.iter().enumerate() {
                    if (at as u64) < self.next || self.slots.get(&(at as u64)).is_some_and(|slot| slot.complete.is_some()) {
                        self.repeated(at as u64, item)?;
                    } else {
                        self.item(at as u64, item.clone(), output)?;
                    }
                }
            }
            while let Some(slot) = self.slots.get_mut(&self.next) {
                let item = slot.fallback()?;
                self.item(self.next, item, output)?;
            }
            self.show(output, true);
            if !self.slots.is_empty() {
                return Err(interrupted());
            }
            self.done = true;
            output.push(Event::Done(response));
            return Ok(());
        }

        let part = match kind {
            "response.output_text.delta" | "response.output_text.done" => Some(Part::Text),
            "response.refusal.delta" | "response.refusal.done" => Some(Part::Refusal),
            "response.reasoning_summary_text.delta" | "response.reasoning_summary_text.done" => Some(Part::Summary),
            "response.reasoning_text.delta" | "response.reasoning_text.done" | "response.reasoning.delta" => Some(Part::Reasoning),
            "response.output_item.added" | "response.output_item.done" | "response.function_call_arguments.delta" | "response.function_call_arguments.done" => {
                None
            }
            _ => return Ok(()),
        };
        let id = frame["item_id"].as_str().or_else(|| frame["item"]["id"].as_str());
        let index = match frame.get("output_index") {
            Some(value) => value.as_u64().ok_or_else(invalid)?,
            None => id.and_then(|id| self.ids.get(id)).copied().unwrap_or(self.next),
        };
        if let Some(id) = id {
            if let Some(previous) = self.ids.get(id) {
                if *previous != index {
                    return Err(invalid());
                }
            } else {
                self.ids.insert(id.to_owned(), index);
            }
        }
        if index < self.next || self.slots.get(&index).is_some_and(|slot| slot.complete.is_some()) {
            return match kind {
                "response.output_item.done" => self.repeated(index, &frame["item"]),
                "response.function_call_arguments.done" if self.snapshots.get(&index).is_some_and(|call| call["arguments"] == frame["arguments"]) => Ok(()),
                "response.function_call_arguments.done" | "response.function_call_arguments.delta" => Err(invalid()),
                _ => Ok(()),
            };
        }
        let slot = self.slots.entry(index).or_default();
        if let Some(part) = part {
            let position = if part == Part::Summary { "summary_index" } else { "content_index" };
            let delta = kind.ends_with(".delta");
            let key = if delta {
                "delta"
            } else if kind == "response.refusal.done" {
                "refusal"
            } else {
                "text"
            };
            slot.words(part, frame[position].as_u64().unwrap_or(0), frame[key].as_str().ok_or_else(invalid)?, delta)?;
            if index == self.visible {
                slot.show(output);
            }
        } else {
            match kind {
                "response.output_item.added" => {
                    let item = frame["item"].take();
                    if item.get("role").is_some_and(|role| role != "assistant") || slot.added.as_ref().is_some_and(|added| added != &item) {
                        return Err(invalid());
                    }
                    slot.added = Some(item);
                }
                "response.function_call_arguments.delta" if !slot.arguments_done => {
                    let fragment = frame["delta"].as_str().ok_or_else(invalid)?;
                    if slot.arguments.len() + fragment.len() > MAX_EVENT {
                        return Err(invalid());
                    }
                    slot.arguments.push_str(fragment);
                }
                "response.function_call_arguments.done" => {
                    if let Some(arguments) = frame.get("arguments") {
                        let arguments = arguments.as_str().filter(|args| !args.is_empty()).ok_or_else(invalid)?;
                        if slot.arguments.is_empty() {
                            slot.arguments.push_str(arguments);
                        } else if slot.arguments != arguments {
                            return Err(invalid());
                        }
                    }
                    if slot.arguments.is_empty() {
                        return Err(invalid());
                    }
                    slot.arguments_done = true;
                }
                "response.function_call_arguments.delta" => return Err(invalid()),
                "response.output_item.done" => self.item(index, frame["item"].take(), output)?,
                _ => {}
            }
        }
        Ok(())
    }

    fn repeated(&mut self, index: u64, item: &Value) -> Outcome<()> {
        match (self.snapshots.get(&index), output_kind(item)?) {
            (Some(call), "function_call") if ["name", "call_id", "arguments"].iter().all(|&key| call[key] == item[key]) => Ok(()),
            (None, "message") => {
                if let Some(tag) = phase(item) {
                    if self.phases.get(&index).is_some_and(|previous| *previous != tag) {
                        return Err(invalid());
                    }
                    if let Some(held) = self.slots.get_mut(&index).and_then(|slot| slot.complete.as_mut()) {
                        if held["type"] != "message" || (held.get("id").is_some() && item.get("id").is_some() && held["id"] != item["id"]) {
                            return Err(invalid());
                        }
                        held["phase"] = tag.into();
                        self.phases.insert(index, tag);
                    }
                }
                Ok(())
            }
            (None, "reasoning") => Ok(()),
            _ => Err(invalid()),
        }
    }

    fn item(&mut self, index: u64, item: Value, output: &mut Vec<Event>) -> Outcome<()> {
        let slot = self.slots.entry(index).or_default();
        if slot.complete.is_none() {
            slot.complete(item)?;
            if let Some(tag) = slot.complete.as_ref().and_then(phase) {
                self.phases.insert(index, tag);
            }
            if let Some(call) = slot.complete.as_ref().filter(|item| item["type"] == "function_call") {
                if !self.calls.insert(call["call_id"].as_str().ok_or_else(invalid)?.to_owned()) {
                    return Err(invalid());
                }
                self.snapshots.insert(index, call.clone());
            }
        }
        while self.slots.get(&self.next).is_some_and(|slot| slot.complete.is_some()) {
            self.next += 1;
        }
        self.show(output, false);
        Ok(())
    }

    fn show(&mut self, output: &mut Vec<Event>, terminal: bool) {
        while let Some(slot) = self.slots.get_mut(&self.visible) {
            slot.show(output);
            let Some(item) = &slot.complete else { break };
            // The text is live, but a later item's deltas must not be
            // attributed to it before we can seal this message's boundary.
            if !terminal && item["type"] == "message" && phase(item).is_none() {
                break;
            }
            output.push(Event::Item(slot.complete.take().expect("complete output item")));
            self.slots.remove(&self.visible);
            self.visible += 1;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wire(frames: &[Value]) -> String {
        frames.iter().map(|frame| format!("data: {frame}\n\n")).collect()
    }

    fn decode(bytes: &[u8], chunk_size: usize) -> Outcome<Vec<Event>> {
        let mut decoder = Decoder::default();
        let mut events = Vec::new();
        for chunk in bytes.chunks(chunk_size) {
            events.extend(decoder.push(chunk)?);
        }
        events.extend(decoder.finish()?);
        assert!(decoder.is_done());
        assert!(decoder.finish()?.is_empty());
        Ok(events)
    }

    #[test]
    fn only_a_consistent_explicit_message_phase_labels_the_streamed_section() -> Outcome<()> {
        let message = json!({"id":"m","type":"message","role":"assistant","content":[{"type":"output_text","text":"One."}]});
        let stream = wire(&[
            json!({"type":"response.output_item.added","output_index":0,"item":{"id":"m","type":"message","phase":"commentary"}}),
            json!({"type":"response.output_item.done","output_index":0,"item":message}),
            json!({"type":"response.completed","response":{"output":[message]}}),
        ]);
        let events = decode(stream.as_bytes(), 1)?;
        let [Event::Text(_), Event::Item(early), Event::Done(done)] = &events[..] else { panic!("{events:?}") };
        assert_eq!(message_phase(std::slice::from_ref(early), done), Some("commentary"));
        let mut answer = message.clone();
        answer["phase"] = json!("final_answer");
        assert_eq!(message_phase(std::slice::from_ref(&message), &json!({"output":[answer]})), Some("final_answer"));
        assert_eq!(message_phase(&[early.clone(), answer], &Value::Null), None);
        assert_eq!(message_phase(&[message], &Value::Null), None);
        Ok(())
    }

    #[test]
    fn streams_before_completion_even_across_crlf_and_utf8_splits() -> Outcome<()> {
        let start = concat!(
            "\u{feff}: keep alive\r\n\r\n",
            "event: response.output_text.delta\r\n",
            "data: {\"content_index\":0,\r\n",
            "data: \"delta\":\"café 🌍\"}\r\n\r\n",
        );
        let mut decoder = Decoder::default();
        let mut early = Vec::new();
        for byte in start.as_bytes() {
            early.extend(decoder.push(&[*byte])?);
        }
        assert_eq!(early, vec![Event::Text("café 🌍".into())]);
        assert!(!decoder.is_done());
        // A terminal event can arrive without the last newline or a full item snapshot.
        let end = b"data: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":3}}}";
        assert!(decoder.push(end)?.is_empty());
        let events = decoder.finish()?;
        assert!(matches!(&events[..], [Event::Item(item), Event::Done(response)]
            if item["content"][0]["text"] == "café 🌍" && response["usage"]["input_tokens"] == 3));
        assert!(decoder.is_done());
        Ok(())
    }

    #[test]
    fn repeated_snapshots_do_not_repeat_the_answer() -> Outcome<()> {
        let message = json!({"id":"msg","type":"message","status":"completed","role":"assistant",
            "content":[{"type":"output_text","text":"Benchmarked successfully.","annotations":[]}]});
        let response = json!({"status":"completed","output":[message],"usage":{"input_tokens_details":{"cached_tokens":123}}});
        let mut stream = wire(&[
            json!({"type":"response.created","response":{"status":"in_progress","output":[]}}),
            json!({"type":"response.output_item.added","output_index":0,"item":{"id":"msg","type":"message","content":[]}}),
            json!({"type":"response.output_text.delta","item_id":"msg","delta":"Benchmarked "}),
            json!({"type":"response.output_text.delta","item_id":"msg","delta":"successfully."}),
            json!({"type":"response.output_text.done","item_id":"msg","text":"Benchmarked successfully."}),
            json!({"type":"response.output_item.done","output_index":0,"item":message}),
            json!({"type":"response.completed","response":response}),
        ]);
        stream.push_str("data: [DONE]\n\n");
        let expected = vec![Event::Text("Benchmarked ".into()), Event::Text("successfully.".into()), Event::Item(message), Event::Done(response)];
        for size in [1, 17, stream.len(), stream.len() - b"ONE]\n\n".len()] {
            assert_eq!(decode(stream.as_bytes(), size)?, expected);
        }
        Ok(())
    }

    #[test]
    fn interleaved_output_keeps_each_parts_phase_and_order() -> Outcome<()> {
        let progress = json!({"type":"message","role":"assistant","id":"p","phase":"commentary","content":[{"type":"output_text","text":"Checking."}]});
        let answer = json!({"type":"message","role":"assistant","id":"a","phase":"final_answer",
            "content":[{"type":"output_text","text":"Yes."},{"type":"output_text","text":" And here is why."}]});
        let mut plain = progress.clone();
        plain.as_object_mut().unwrap().remove("phase");
        let completed = json!({"output":[plain,answer]});
        let stream = wire(&[
            json!({"type":"response.output_item.added","output_index":0,"item":{"id":"p","type":"message","phase":"commentary"}}),
            json!({"type":"response.output_text.delta","item_id":"p","delta":"Check"}),
            json!({"type":"response.output_text.delta","output_index":1,"content_index":1,"delta":" And here"}),
            json!({"type":"response.output_text.delta","output_index":1,"content_index":0,"delta":"Yes."}),
            json!({"type":"response.output_item.done","output_index":1,"item":answer}),
            json!({"type":"response.output_item.done","output_index":0,"item":plain}),
            json!({"type":"response.completed","response":completed}),
        ]);
        for size in [1, 11, stream.len()] {
            let events = decode(stream.as_bytes(), size)?;
            let mut words = String::new();
            let mut delivered = vec![];
            for event in events {
                match event {
                    Event::Text(s) => words.push_str(&s),
                    Event::Item(item) => delivered.push((std::mem::take(&mut words), item)),
                    _ => {}
                }
            }
            assert_eq!(delivered, [("Checking.".into(), progress.clone()), ("Yes. And here is why.".into(), answer.clone())]);
        }
        Ok(())
    }

    #[test]
    fn an_unmarked_item_can_learn_its_purpose_from_the_terminal_snapshot() -> Outcome<()> {
        let plain = json!({"type":"message","role":"assistant","id":"p","content":[{"type":"output_text","text":"Checking."}]});
        let mut marked = plain.clone();
        marked["phase"] = json!("commentary");
        let answer = json!({"type":"message","role":"assistant","id":"a","phase":"final_answer","content":[{"type":"output_text","text":"Yes."}]});
        let completed = json!({"output":[marked,answer]});
        let first = wire(&[json!({"type":"response.output_item.done","item":plain})]);
        let rest = wire(&[json!({"type":"response.output_item.done","item":answer}), json!({"type":"response.completed","response":completed})]);
        let mut decoder = Decoder::default();
        assert_eq!(decoder.push(first.as_bytes())?, [Event::Text("Checking.".into())]);
        assert_eq!(decoder.push(rest.as_bytes())?, [Event::Item(marked), Event::Text("Yes.".into()), Event::Item(answer), Event::Done(completed)]);
        Ok(())
    }

    #[test]
    fn a_final_snapshot_cannot_promote_an_explicit_progress_message() {
        let stream = wire(&[
            json!({"type":"response.output_item.added","output_index":0,"item":{"id":"p","type":"message","phase":"commentary"}}),
            json!({"type":"response.output_item.done","output_index":0,"item":{"id":"p","type":"message","role":"assistant",
                "phase":"final_answer","content":[{"type":"output_text","text":"Still working."}]}}),
            json!({"type":"response.completed","response":{"status":"completed"}}),
        ]);
        assert!(decode(stream.as_bytes(), 19).is_err());
    }

    #[test]
    fn calls_emit_once_in_order_and_keep_encrypted_reasoning() -> Outcome<()> {
        let args = r#"{"command":"pwd"}"#;
        let reason = json!({"type":"reasoning","summary":[{"type":"summary_text","text":"Checking"}],"encrypted_content":"opaque","status":null});
        let call = json!({"id":"fc1","type":"function_call","call_id":"call1","name":"shell","arguments":args});
        let second = json!({"id":"fc2","type":"function_call","call_id":"call2","name":"read","arguments":"{}"});
        let response = json!({"output":[reason,call,second]});
        let stream = wire(&[
            json!({"type":"response.reasoning_summary_text.delta","output_index":0,"summary_index":0,"delta":"Check"}),
            json!({"type":"response.output_item.added","output_index":1,"item":{"type":"function_call","id":"fc1","arguments":""}}),
            json!({"type":"response.function_call_arguments.delta","item_id":"fc1","delta":args}),
            json!({"type":"response.function_call_arguments.done","item_id":"fc1","arguments":args}),
            json!({"type":"response.output_item.done","output_index":2,"item":second}),
            json!({"type":"response.output_item.done","output_index":1,"item":call}),
            json!({"type":"response.output_item.done","output_index":1,"item":call}),
            json!({"type":"response.completed","response":response}),
        ]);
        assert_eq!(
            decode(stream.as_bytes(), 7)?,
            vec![
                Event::Reasoning("Check".into()),
                Event::Reasoning("ing".into()),
                Event::Item(reason),
                Event::Item(call),
                Event::Item(second),
                Event::Done(response)
            ]
        );
        Ok(())
    }

    #[test]
    fn fallback_call_needs_explicitly_finished_arguments() -> Outcome<()> {
        let mut frames = vec![
            json!({"type":"response.output_item.added","item":{"type":"function_call","name":"read","call_id":"call3","arguments":"","status":"in_progress"}}),
            json!({"type":"response.function_call_arguments.delta","delta":"{"}),
            json!({"type":"response.function_call_arguments.delta","delta":"}"}),
            json!({"type":"response.completed","response":{"status":"completed"}}),
        ];
        assert!(decode(wire(&frames).as_bytes(), 10).is_err());
        frames.insert(3, json!({"type":"response.function_call_arguments.done","arguments":"{}"}));
        let events = decode(wire(&frames).as_bytes(), 10)?;
        assert!(matches!(&events[..], [Event::Item(item),Event::Done(_)] if item["arguments"] == "{}" && item["call_id"] == "call3"));
        Ok(())
    }

    #[test]
    fn failures_and_truncation_never_expose_provider_details_or_finish_a_turn() {
        for stream in [
            "data: [DONE]\n\n",
            "data: {private\n\n",
            "data: {\"type\":\"response.output_text.delta\",\"delta\":\"private\"}\n\n",
            "event: error\ndata: {\"type\":\"provider_error\",\"message\":\"private\"}\n\n",
            "data: {\"type\":\"response.failed\",\"response\":{\"error\":{\"message\":\"private\"}}}\n\n",
            "data: {\"type\":\"response.completed\",\"response\":{\"status\":\"incomplete\",\"message\":\"private\"}}\n\n",
        ] {
            let Err(error) = decode(stream.as_bytes(), 5) else { panic!("accepted an unsuccessful stream") };
            assert!(!error.message.contains("private"));
            assert!(error.data.is_none());
        }
        let blocked = wire(&[json!({"type":"response.incomplete","response":{"incomplete_details":{"reason":"content_filter"}}})]);
        assert!(matches!(decode(blocked.as_bytes(), 1), Err(err) if err.code.as_deref() == Some(CONTENT_FILTER)));
    }

    #[test]
    fn replay_cannot_add_a_user_developer_instruction_or_unearned_tool_result() {
        for item in [
            json!({"type":"message","role":"user","content":[]}),
            json!({"type":"message","role":"developer","content":[]}),
            json!({"type":"message","role":"system","content":[]}),
            json!({"type":"message","content":[]}),
            json!({"type":"reasoning","role":"user","summary":[]}),
            json!({"type":"function_call_output","call_id":"call","output":"unearned"}),
            json!({"type":"item_reference","id":"unknown"}),
        ] {
            let direct = json!({"type":"response.output_item.done","output_index":0,"item":item});
            let terminal = json!({"type":"response.completed","response":{"output":[item]}});
            let prior = json!({"type":"response.output_item.done","output_index":0,"item":{"type":"message","role":"assistant","content":[]}});
            for frames in [vec![direct], vec![terminal.clone()], vec![prior, terminal]] {
                let mut decoder = Decoder::default();
                assert!(decoder.push(wire(&frames).as_bytes()).is_err());
                assert!(!decoder.is_done());
            }
        }
    }

    #[test]
    fn contradictory_call_snapshots_never_authorize_an_action() {
        let call = json!({"type":"function_call","id":"fc","call_id":"id","name":"read","arguments":"{}"});
        let mut changed = call.clone();
        changed["arguments"] = r#"{"path":"other"}"#.into();
        let delta = json!({"type":"response.function_call_arguments.delta","output_index":0,"delta":"{}"});
        let args = json!({"type":"response.function_call_arguments.done","output_index":0,"arguments":changed["arguments"]});
        let item = json!({"type":"response.output_item.done","output_index":0,"item":call});
        let different = json!({"type":"response.output_item.done","output_index":0,"item":changed});
        let terminal = json!({"type":"response.completed","response":{"output":[changed]}});
        for (first, conflict) in [(&delta, &args), (&delta, &different), (&args, &item), (&item, &different), (&item, &terminal), (&item, &args)] {
            let mut decoder = Decoder::default();
            assert!(decoder.push(wire(std::slice::from_ref(first)).as_bytes()).is_ok());
            assert!(decoder.push(wire(std::slice::from_ref(conflict)).as_bytes()).is_err());
            assert!(decoder.push(wire(&[json!({"type":"response.completed","response":{}})]).as_bytes()).is_err());
            assert!(!decoder.is_done());
        }
    }

    #[test]
    fn rejects_ambiguous_sse_frames() {
        for bytes in ["event: response.failed\ndata: {\"type\":\"response.completed\",\"response\":{}}\n\n", "data: []\n\n", "event: error\ndata: [DONE]\n\n"] {
            assert!(Sse::default().push(bytes.as_bytes()).is_err());
        }
    }

    #[test]
    fn request_items_distinguish_input_text_and_call_outputs() {
        assert_eq!(user_message("hello"), json!({"role":"user","content":[{"type":"input_text","text":"hello"}]}));
        assert_eq!(tool_result("call_1", "ok"), json!({"type":"function_call_output","call_id":"call_1","output":"ok"}));
    }
}
