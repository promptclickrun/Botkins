//! Anthropic Messages adapter for the native turn. Only an entire, successful
//! message releases calls. Signed blocks are replayed privately within that turn.
use std::collections::HashSet;

use serde_json::{Value, json};

use super::responses::{Event, MAX_EVENT, Sse};
use crate::failure::{CONTENT_FILTER, Failure, Outcome};

fn invalid() -> Failure {
    // Don't include a provider payload, which may contain private content.
    Failure::new("Invalid or unsupported Anthropic message.")
}

fn required<'a>(value: &'a Value, key: &str) -> Outcome<&'a str> {
    value[key].as_str().filter(|v| !v.is_empty()).ok_or_else(invalid)
}

fn arguments(raw: &str) -> Outcome<Value> {
    serde_json::from_str::<Value>(raw).ok().filter(Value::is_object).ok_or_else(invalid)
}

fn signed(block: &Value) -> Outcome<Value> {
    match block["type"].as_str() {
        Some("thinking") => Ok(json!({
            "type":"thinking","thinking":block["thinking"].as_str().ok_or_else(invalid)?,
            "signature":required(block,"signature")?
        })),
        Some("redacted_thinking") => Ok(json!({"type":"redacted_thinking","data":required(block,"data")?})),
        _ => Err(invalid()),
    }
}

/// Combine consecutive assistant blocks into one message. Tool results must
/// immediately follow their calls as one user message, even for parallel tools.
fn messages(input: &Value) -> Outcome<Vec<Value>> {
    let mut messages = Vec::<Value>::new();
    let mut calls = HashSet::new();
    let mut pending = HashSet::new();
    let mut replying = false;
    let mut append = |role: &str, block: Value| -> Outcome<()> {
        if messages.last().is_none_or(|m| m["role"] != role) {
            messages.push(json!({"role":role,"content":[]}));
        }
        messages.last_mut().ok_or_else(invalid)?["content"].as_array_mut().ok_or_else(invalid)?.push(block);
        Ok(())
    };
    for item in input.as_array().ok_or_else(invalid)? {
        if item.get("type").is_some_and(|kind| !kind.is_string()) || (replying && !pending.is_empty() && item["type"] != "function_call_output") {
            return Err(invalid());
        }
        replying = item["type"] == "function_call_output";
        match item["type"].as_str() {
            Some("function_call") => {
                let id = required(item, "call_id")?;
                if !calls.insert(id) {
                    return Err(invalid());
                }
                pending.insert(id);
                let args = arguments(required(item, "arguments")?)?;
                append("assistant", json!({"type":"tool_use","id":id,"name":required(item,"name")?,"input":args}))?;
            }
            Some("function_call_output") => {
                let id = required(item, "call_id")?;
                if !pending.remove(id) {
                    return Err(invalid());
                }
                let content = item["output"].as_str().ok_or_else(invalid)?;
                append("user", json!({"type":"tool_result","tool_use_id":id,"content":content}))?;
            }
            Some("anthropic_signed_block") => append("assistant", signed(&item["block"])?)?,
            Some("message") | None => {
                let role = required(item, "role")?;
                if !matches!(role, "user" | "assistant") || (role == "user" && !pending.is_empty()) {
                    return Err(invalid());
                }
                let add = |text: &str| {
                    if text.is_empty() { None } else { Some(json!({"type":"text","text":text})) }
                };
                match &item["content"] {
                    Value::String(text) => {
                        if let Some(block) = add(text) {
                            append(role, block)?;
                        }
                    }
                    Value::Array(parts) => {
                        for part in parts {
                            match (role, part["type"].as_str()) {
                                ("user", Some("input_text")) | ("assistant", Some("output_text")) => {
                                    if let Some(block) = add(part["text"].as_str().ok_or_else(invalid)?) {
                                        append(role, block)?;
                                    }
                                }
                                ("user", Some("input_image")) => {
                                    let (media, data) = part["image_url"].as_str().and_then(super::attachment::parts).ok_or_else(invalid)?;
                                    append(role, json!({"type":"image","source":{"type":"base64","media_type":media,"data":data}}))?;
                                }
                                _ => return Err(invalid()),
                            }
                        }
                    }
                    _ => return Err(invalid()),
                }
            }
            _ => return Err(invalid()),
        }
    }
    if !pending.is_empty() || messages.last().is_none_or(|message| message["role"] != "user") {
        return Err(invalid());
    }
    Ok(messages)
}

pub(super) fn request(body: &Value) -> Outcome<Value> {
    let model = required(body, "model")?;
    let max = match body.get("max_output_tokens") {
        Some(limit) => limit.as_u64().filter(|n| *n > 0).ok_or_else(invalid)?,
        None => 16_384,
    };
    let mut out = json!({"model":model,"stream":true,"max_tokens":max,"messages":messages(&body["input"])?});
    if let Some(system) = body.get("instructions") {
        out["system"] = system.as_str().ok_or_else(invalid)?.into();
    }
    if let Some(schemas) = body.get("tools") {
        let mut tools = Vec::new();
        for schema in schemas.as_array().ok_or_else(invalid)? {
            if schema["type"] != "function" || !schema["parameters"].is_object() {
                return Err(invalid());
            }
            tools.push(json!({
                "name":required(schema,"name")?, "description":schema["description"].as_str().unwrap_or_default(),
                "input_schema":schema["parameters"]
            }));
        }
        if !tools.is_empty() {
            out["tools"] = Value::Array(tools);
        }
    }
    // Keep the effort requested by the session. Never infer a model's budget from its name.
    if let Some(reasoning) = body.get("reasoning") {
        match required(reasoning, "effort")? {
            "none" | "off" => out["thinking"] = json!({"type":"disabled"}),
            level @ ("low" | "medium" | "high" | "xhigh" | "max") => out["output_config"] = json!({"effort":level}),
            _ => return Err(invalid()),
        }
    }
    Ok(out)
}

/// Explicit Messages breakpoints for the managed providers. The gateway
/// replaces the system placeholder, sorts and filters tools, and applies
/// the configured TTL. Do not mark signed reasoning or mutate stored history.
///
/// Anthropic looks back 20 positions from a mark for what an earlier request
/// cached. The calls of a long turn put its prompt further back than that, so the
/// next turn would pay for the whole conversation again. The words of the last
/// prompt before the end have the fourth mark. That turn's first request was cached
/// at the same words, which `words_first` keeps before everything that changes.
pub(super) fn mark_prefixes(request: &mut Value) {
    let mark = || json!({"type":"ephemeral"});
    if let Some(last) = request.get_mut("tools").and_then(Value::as_array_mut).and_then(|v| v.last_mut()) {
        last["cache_control"] = mark();
    }
    if request["system"].as_str().is_some_and(|text| !text.is_empty()) {
        let system = request["system"].take();
        request["system"] = json!([{"type":"text","text":system,"cache_control":mark()}]);
    }
    let Some((last, earlier)) = request.get_mut("messages").and_then(Value::as_array_mut).and_then(|v| v.split_last_mut()) else { return };
    if let Some(words) = earlier.iter_mut().rev().filter(|message| message["role"] == "user").find_map(words) {
        words["cache_control"] = mark();
    }
    if last["role"] != "user" {
        return;
    }
    let results = last["content"].as_array().and_then(|parts| parts.last()).is_some_and(|part| part["type"] == "tool_result");
    let end = if results || words(last).is_none() { last["content"].as_array_mut().and_then(|parts| parts.last_mut()) } else { words(last) };
    if let Some(end) = end.filter(|part| part["type"] != "text" || part["text"].as_str().is_some_and(|text| !text.is_empty())) {
        end["cache_control"] = mark();
    }
}

/// The part of a message that history sends again as it is: the words, without the lines of their
/// own turn and without images.
fn words(message: &mut Value) -> Option<&mut Value> {
    let kept = |part: &Value| part["type"] == "text" && part["text"].as_str().is_some_and(|text| !text.is_empty() && !text.starts_with(super::TURN_LINES));
    message["content"].as_array_mut()?.iter_mut().rev().find(|part| kept(part))
}

#[derive(Default)]
pub(super) struct Decoder {
    sse: Sse,
    model: Option<String>,
    pub(super) usage: Value,
    active: Option<Value>,
    arguments: String,
    items: Vec<Value>,
    ids: HashSet<String>,
    stopped: bool,
    done: bool,
    failed: bool,
}

impl Decoder {
    pub(super) fn is_done(&self) -> bool {
        self.done && !self.failed
    }

    pub(super) fn push(&mut self, bytes: &[u8]) -> Outcome<Vec<Event>> {
        if self.failed {
            return Err(invalid());
        }
        if self.done {
            return Ok(Vec::new());
        }
        let frames = self.sse.push(bytes);
        self.consume(frames, false)
    }

    pub(super) fn finish(&mut self) -> Outcome<Vec<Event>> {
        if self.failed {
            return Err(invalid());
        }
        if self.done {
            return Ok(Vec::new());
        }
        let frames = self.sse.finish();
        self.consume(frames, true)
    }

    fn consume(&mut self, frames: Outcome<Vec<Value>>, eof: bool) -> Outcome<Vec<Event>> {
        self.failed = true;
        let mut output = Vec::new();
        for event in frames? {
            self.event(event, &mut output)?;
        }
        if eof && !self.done {
            return Err(super::passing("The Anthropic response ended before message_stop."));
        }
        self.failed = false;
        Ok(output)
    }

    fn usage(&mut self, usage: &Value) -> Outcome<()> {
        if usage.is_null() {
            return Ok(());
        }
        if !usage.is_object() {
            return Err(invalid());
        }
        for key in ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"] {
            if let Some(value) = usage.get(key).filter(|v| !v.is_null()) {
                // message_delta reports cumulative usage, not increments.
                self.usage[key] = value.as_u64().ok_or_else(invalid)?.into();
            }
        }
        for key in ["ephemeral_1h_input_tokens", "ephemeral_5m_input_tokens"] {
            if let Some(value) = usage["cache_creation"].get(key).filter(|v| !v.is_null()) {
                self.usage["cache_creation"][key] = value.as_u64().ok_or_else(invalid)?.into();
            }
        }
        Ok(())
    }

    fn event(&mut self, event: Value, output: &mut Vec<Event>) -> Outcome<()> {
        let kind = required(&event, "type")?;
        if !self.done && matches!(event["error"]["type"].as_str(), Some("overloaded_error" | "api_error")) {
            return Err(super::passing("The model provider could not complete this response."));
        }
        if self.done || !event["error"].is_null() {
            return Err(invalid());
        }
        if kind == "ping" {
            return Ok(());
        }
        if kind == "message_start" {
            let msg = &event["message"];
            if self.model.is_some() || msg["role"] != "assistant" || msg["content"].as_array().is_none_or(|c| !c.is_empty()) || !msg["stop_reason"].is_null() {
                return Err(invalid());
            }
            self.model = Some(required(msg, "model")?.to_owned());
            return self.usage(&msg["usage"]);
        }
        if self.model.is_none() || self.stopped && kind != "message_stop" {
            return Err(invalid());
        }
        if kind.starts_with("content_block_") && event["index"].as_u64() != Some(self.items.len() as u64) {
            return Err(invalid());
        }
        match kind {
            "content_block_start" if self.active.is_none() => {
                let mut block = event["content_block"].clone();
                match block["type"].as_str() {
                    Some("text") => {
                        let text = block["text"].as_str().ok_or_else(invalid)?;
                        if !text.is_empty() {
                            output.push(Event::Text(text.to_owned()));
                        }
                    }
                    Some("tool_use") => {
                        required(&block, "name")?;
                        if !self.ids.insert(required(&block, "id")?.to_owned()) || !block["input"].is_object() {
                            return Err(invalid());
                        }
                    }
                    Some("thinking") => {
                        if block["signature"].is_null() {
                            block["signature"] = json!("");
                        }
                        if !block["thinking"].is_string() || !block["signature"].is_string() {
                            return Err(invalid());
                        }
                    }
                    Some("redacted_thinking") => {
                        required(&block, "data")?;
                    }
                    _ => return Err(invalid()),
                }
                self.active = Some(block);
            }
            "content_block_delta" => {
                let block = self.active.as_mut().ok_or_else(invalid)?;
                let delta = &event["delta"];
                let (target, part) = match (block["type"].as_str(), delta["type"].as_str()) {
                    (Some("text"), Some("text_delta")) => {
                        let text = delta["text"].as_str().ok_or_else(invalid)?;
                        if !text.is_empty() {
                            output.push(Event::Text(text.to_owned()));
                        }
                        (string_mut(&mut block["text"])?, text)
                    }
                    (Some("tool_use"), Some("input_json_delta")) if block["input"].as_object().is_some_and(|o| o.is_empty()) => {
                        (&mut self.arguments, delta["partial_json"].as_str().ok_or_else(invalid)?)
                    }
                    (Some("thinking"), Some("thinking_delta")) => (string_mut(&mut block["thinking"])?, delta["thinking"].as_str().ok_or_else(invalid)?),
                    (Some("thinking"), Some("signature_delta")) => (string_mut(&mut block["signature"])?, delta["signature"].as_str().ok_or_else(invalid)?),
                    _ => return Err(invalid()),
                };
                if target.len().saturating_add(part.len()) > MAX_EVENT {
                    return Err(invalid());
                }
                target.push_str(part);
            }
            "content_block_stop" => {
                let block = self.active.take().ok_or_else(invalid)?;
                self.items.push(match block["type"].as_str() {
                    Some("text") => json!({"type":"message","role":"assistant","content":[{"type":"output_text","text":block["text"]}]}),
                    Some("tool_use") => {
                        let input = if self.arguments.is_empty() { block["input"].clone() } else { arguments(&std::mem::take(&mut self.arguments))? };
                        json!({"type":"function_call","call_id":block["id"],"name":block["name"],"arguments":input.to_string()})
                    }
                    Some("thinking" | "redacted_thinking") => json!({"type":"anthropic_signed_block","block":signed(&block)?}),
                    _ => return Err(invalid()),
                });
            }
            "message_delta" if self.active.is_none() => {
                self.usage(&event["usage"])?;
                match required(&event["delta"], "stop_reason")? {
                    "tool_use" if !self.ids.is_empty() => {}
                    "end_turn" | "stop_sequence" if self.ids.is_empty() => {}
                    "refusal" => return Err(Failure::coded(CONTENT_FILTER, "The model provider blocked this response.")),
                    "max_tokens" | "model_context_window_exceeded" => return Err(Failure::new("The model reached its token limit before finishing.")),
                    _ => return Err(invalid()),
                }
                self.stopped = true;
            }
            "message_stop" if self.stopped => {
                if self.items.is_empty() {
                    return Err(invalid());
                }
                let mut done = json!({"model":self.model,"status":"completed"});
                if self.usage.is_object() {
                    let cache = self.usage["cache_read_input_tokens"].as_u64().unwrap_or_default();
                    let fresh = self.usage["input_tokens"].as_u64().unwrap_or_default();
                    self.usage["input_tokens"] = fresh.checked_add(cache).ok_or_else(invalid)?.into();
                    self.usage["input_tokens_details"] = json!({"cached_tokens":cache});
                    done["usage"] = self.usage.take();
                }
                output.extend(self.items.drain(..).map(Event::Item));
                output.push(Event::Done(done));
                self.done = true;
            }
            _ => return Err(invalid()),
        }
        Ok(())
    }
}

fn string_mut(field: &mut Value) -> Outcome<&mut String> {
    match field {
        Value::String(s) => Ok(s),
        _ => Err(invalid()),
    }
}

#[cfg(test)]
mod tests {
    use super::super::responses::{tool_result, user_message};
    use super::*;

    fn frame(value: Value) -> String {
        format!("event: {}\r\ndata: {value}\r\n\r\n", value["type"].as_str().unwrap())
    }

    fn start() -> Value {
        json!({"type":"message_start","message":{
            "model":"claude","role":"assistant","content":[],"stop_reason":null,
            "usage":{"input_tokens":13,"cache_creation_input_tokens":9,"cache_read_input_tokens":53,"output_tokens":1,
                "cache_creation":{"ephemeral_5m_input_tokens":7,"ephemeral_1h_input_tokens":2}}
        }})
    }

    fn open(index: u32, block: Value) -> Value {
        json!({"type":"content_block_start","index":index,"content_block":block})
    }

    fn tool(index: u32, id: &str) -> Value {
        open(index, json!({"type":"tool_use","id":id,"name":"read","input":{}}))
    }

    fn delta(index: u32, delta: Value) -> Value {
        json!({"type":"content_block_delta","index":index,"delta":delta})
    }

    fn close(index: u32) -> Value {
        json!({"type":"content_block_stop","index":index})
    }

    fn stop(reason: &str) -> Value {
        json!({"type":"message_delta","delta":{"stop_reason":reason},"usage":{"output_tokens":11}})
    }

    #[test]
    fn parallel_tools_and_signed_blocks_round_trip_without_publishing_private_text() {
        let mut decoder = Decoder::default();
        let mut visible = Vec::new();
        for event in [
            start(),
            json!({"type":"ping"}),
            open(0, json!({"type":"thinking","thinking":""})),
            delta(0, json!({"type":"thinking_delta","thinking":"private"})),
            delta(0, json!({"type":"signature_delta","signature":"signed"})),
            close(0),
            open(1, json!({"type":"redacted_thinking","data":"opaque"})),
            close(1),
            open(2, json!({"type":"text","text":""})),
            delta(2, json!({"type":"text_delta","text":"Café"})),
            close(2),
            tool(3, "a"),
            delta(3, json!({"type":"input_json_delta","partial_json":"{\"path\":"})),
            delta(3, json!({"type":"input_json_delta","partial_json":"\"file\"}"})),
            close(3),
            tool(4, "b"),
            close(4),
            stop("tool_use"),
        ] {
            for byte in frame(event).as_bytes() {
                visible.extend(decoder.push(&[*byte]).unwrap());
            }
        }
        assert_eq!(visible, [Event::Text("Café".into())]);
        assert!(!decoder.is_done());
        let mut events = decoder.push(frame(json!({"type":"message_stop"})).as_bytes()).unwrap();
        assert!(decoder.is_done());
        assert!(decoder.finish().unwrap().is_empty());
        let Some(Event::Done(done)) = events.pop() else { panic!("missing final event") };
        assert_eq!(done["model"], "claude");
        assert_eq!(
            done["usage"],
            json!({
                "input_tokens":66,"cache_read_input_tokens":53,"cache_creation_input_tokens":9,
                "input_tokens_details":{"cached_tokens":53},"output_tokens":11,
                "cache_creation":{"ephemeral_5m_input_tokens":7,"ephemeral_1h_input_tokens":2}
            })
        );
        let mut input = vec![user_message("prior"), json!({"role":"assistant","content":"reply"}), user_message("now")];
        for event in events {
            let Event::Item(item) = event else { panic!("unexpected public event") };
            input.push(item);
        }
        input.extend([tool_result("a", "first"), tool_result("b", "second")]);
        let body = request(&json!({
            "model":"claude","instructions":"system","input":input,"reasoning":{"effort":"high"},"max_output_tokens":4096,
            "tools":[{"type":"function","name":"read","description":"Read a file","parameters":{"type":"object"}}]
        }))
        .unwrap();
        assert_eq!(body["model"], "claude");
        assert_eq!(body["system"], "system");
        assert_eq!(body["stream"], true);
        assert_eq!(body["max_tokens"], 4096);
        assert_eq!(body["output_config"]["effort"], "high");
        assert_eq!(body["tools"], json!([{"name":"read","description":"Read a file","input_schema":{"type":"object"}}]));
        assert_eq!(
            body["messages"],
            json!([
                {"role":"user","content":[{"type":"text","text":"prior"}]},
                {"role":"assistant","content":[{"type":"text","text":"reply"}]},
                {"role":"user","content":[{"type":"text","text":"now"}]},
                {"role":"assistant","content":[
                    {"type":"thinking","thinking":"private","signature":"signed"},
                    {"type":"redacted_thinking","data":"opaque"},
                    {"type":"text","text":"Café"},
                    {"type":"tool_use","id":"a","name":"read","input":{"path":"file"}},
                    {"type":"tool_use","id":"b","name":"read","input":{}}
                ]},
                {"role":"user","content":[
                    {"type":"tool_result","tool_use_id":"a","content":"first"},
                    {"type":"tool_result","tool_use_id":"b","content":"second"}
                ]}
            ])
        );
    }

    #[test]
    fn cache_marks_cover_the_stable_catalog_the_last_block_and_the_prompt_before_it() {
        let mut request = json!({
            "tools":[{"name":"b"},{"name":"a"}],
            "system":"trusted-placeholder",
            "messages":[
                {"role":"user","content":[{"type":"text","text":"prior"}]},
                {"role":"assistant","content":[{"type":"thinking","thinking":"private","signature":"signed"}]},
                {"role":"user","content":[{"type":"tool_result","tool_use_id":"a"},{"type":"tool_result","tool_use_id":"b"}]}
            ]
        });
        let before = request.clone();
        mark_prefixes(&mut request);
        assert_eq!(request["system"][0]["text"], "trusted-placeholder");
        assert_eq!(request["messages"][1], before["messages"][1]);
        assert_eq!(request["tools"][0], before["tools"][0]);
        assert_eq!(request["messages"][2]["content"][0], before["messages"][2]["content"][0]);
        for block in [&request["system"][0], &request["tools"][1], &request["messages"][2]["content"][1], &request["messages"][0]["content"][0]] {
            assert_eq!(block["cache_control"], json!({"type":"ephemeral"}));
        }
    }

    #[test]
    fn a_new_turn_marks_the_prompt_of_a_long_turn_before_it_within_four_marks() {
        let mut input = vec![user_message("first"), json!({"role":"assistant","content":"ok"}), user_message("long task")];
        for n in 0..30 {
            let id = format!("call{n}");
            input.push(json!({"type":"function_call","name":"read","call_id":id,"arguments":"{}"}));
            input.push(tool_result(&id, "text"));
        }
        input.extend([json!({"role":"assistant","content":"done"}), user_message("next")]);
        let tools = json!([{"type":"function","name":"read","parameters":{"type":"object"}}]);
        let mut sent = request(&json!({"model":"claude","instructions":"rules","tools":tools,"input":input})).unwrap();
        mark_prefixes(&mut sent);
        let marked: Vec<&str> = sent["messages"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|message| message["content"].as_array().unwrap())
            .filter(|part| part["cache_control"].is_object())
            .map(|part| part["text"].as_str().unwrap())
            .collect();
        assert_eq!(marked, ["long task", "next"]);
        assert_eq!(sent.to_string().matches("cache_control").count(), 4);
        // The next turn finds what this one cached: the mark is on the same words, before the lines
        // of one turn and before an image.
        let live = json!({"role":"user","content":[{"type":"input_text","text":"next"},{"type":"input_text","text":"\n\n[Time zone: UTC]"}]});
        let mut first = request(&json!({"model":"claude","input":[user_message("long task"),json!({"role":"assistant","content":"done"}),live]})).unwrap();
        mark_prefixes(&mut first);
        assert!(first["messages"][2]["content"][0]["cache_control"].is_object() && first["messages"][2]["content"][1]["cache_control"].is_null());
        // A first message has no earlier prompt to mark.
        let mut sent = request(&json!({"model":"claude","instructions":"rules","tools":tools,"input":[user_message("hi")]})).unwrap();
        mark_prefixes(&mut sent);
        assert_eq!(sent.to_string().matches("cache_control").count(), 3);
    }

    #[test]
    fn no_calls_escape_a_fault_or_truncation() {
        for (index, tail) in [
            vec![],
            vec![stop("tool_use")],
            vec![json!({"type":"message_stop"})],
            vec![json!({"type":"error","error":{"message":"private"}})],
            vec![stop("max_tokens")],
            vec![stop("refusal")],
            vec![stop("end_turn")],
            vec![open(1, json!({"type":"thinking","thinking":"private"})), close(1)],
            vec![tool(1, "a")],
            vec![tool(2, "b")],
            vec![tool(1, "b"), stop("tool_use")],
            vec![tool(1, "b"), delta(1, json!({"type":"input_json_delta","partial_json":"{"})), close(1)],
            vec![tool(1, "b"), delta(1, json!({"type":"input_json_delta","partial_json":"[]"})), close(1)],
        ]
        .into_iter()
        .enumerate()
        {
            let mut decoder = Decoder::default();
            for event in [start(), tool(0, "a"), close(0)] {
                assert!(decoder.push(frame(event).as_bytes()).unwrap().is_empty());
            }
            let mut rejected = false;
            for event in tail {
                match decoder.push(frame(event).as_bytes()) {
                    Ok(events) => assert!(events.is_empty()),
                    Err(err) => {
                        assert!(!err.message.contains("private"));
                        rejected = true;
                        break;
                    }
                }
            }
            assert_eq!(rejected, index >= 2, "only truncated streams should wait for EOF");
            assert!(decoder.finish().is_err());
            assert!(!decoder.is_done());
            assert!(decoder.push(frame(json!({"type":"message_stop"})).as_bytes()).is_err());
        }
    }

    #[test]
    fn accepts_text_with_final_frame_at_eof() {
        let mut decoder = Decoder::default();
        let stream: String = [start(), open(0, json!({"type":"text","text":"done"})), close(0), stop("end_turn")].into_iter().map(frame).collect();
        assert_eq!(decoder.push(stream.as_bytes()).unwrap(), [Event::Text("done".into())]);
        assert!(decoder.push(b"event: message_stop\ndata: {}").unwrap().is_empty());
        assert!(matches!(decoder.finish().unwrap().as_slice(), [Event::Item(_), Event::Done(_)]));
        assert!(decoder.is_done());
    }

    #[test]
    fn invalid_history_and_unrepresentable_options_fail_before_sending() {
        let call = json!({"type":"function_call","name":"read","call_id":"x","arguments":"{}"});
        let second = json!({"type":"function_call","name":"read","call_id":"y","arguments":"{}"});
        for input in [
            json!([user_message("one"), call]),
            json!([user_message("one"), call, tool_result("y", "orphan")]),
            json!([user_message("one"),call,second,tool_result("x","first"),{"role":"assistant","content":"interrupted"},tool_result("y","second")]),
            json!([{"role":"system","content":"unexpected"},user_message("now")]),
            json!([{"role":"user","content":[{"type":"input_image","image_url":"img"}]}]),
        ] {
            assert!(request(&json!({"model":"claude","input":input})).is_err());
        }
        let mut body = json!({"model":"claude","input":[user_message("go")],"reasoning":{"effort":"none"}});
        assert_eq!(request(&body).unwrap()["thinking"]["type"], "disabled");
        body["reasoning"]["effort"] = json!("unknown");
        assert!(request(&body).is_err());
    }
}
