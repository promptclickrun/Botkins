//! Chat Completions at the boundary of a native turn. One assistant message carries all
//! calls for that step. A finish reason can precede a separate usage chunk and [DONE].

use std::collections::{BTreeMap, HashSet};

use serde_json::{Value, json};

use super::responses::{Event, MAX_EVENT, Sse};
use crate::failure::{CONTENT_FILTER, Failure, Outcome};

fn invalid() -> Failure {
    Failure::new("The model sent an invalid Chat Completions response.")
}

fn unsupported() -> Failure {
    Failure::new("This conversation cannot be sent through Chat Completions.")
}

fn content(value: &Value) -> Outcome<Value> {
    if value.is_string() {
        return Ok(value.clone());
    }
    let mut text = String::new();
    for part in value.as_array().ok_or_else(unsupported)? {
        let field = match part["type"].as_str() {
            Some("input_text" | "output_text" | "text") => "text",
            Some("refusal") => "refusal",
            _ => return Err(unsupported()),
        };
        text.push_str(part[field].as_str().ok_or_else(unsupported)?);
    }
    Ok(text.into())
}

pub(super) fn request(body: &Value) -> Outcome<Value> {
    let model = body["model"].as_str().ok_or_else(unsupported)?;
    let mut messages = Vec::new();
    let mut pending = HashSet::new();
    if let Some(system) = body.get("instructions") {
        messages.push(json!({"role":"system","content":system.as_str().ok_or_else(unsupported)?}));
    }
    for item in body["input"].as_array().ok_or_else(unsupported)? {
        match item["type"].as_str() {
            Some("function_call") => {
                let id = item["call_id"].as_str().filter(|id| !id.is_empty()).ok_or_else(unsupported)?;
                if !item["name"].is_string() || !item["arguments"].is_string() || !pending.insert(id) {
                    return Err(unsupported());
                }
                if messages.last().is_none_or(|m| m["role"] != "assistant") {
                    if pending.len() > 1 {
                        return Err(unsupported());
                    }
                    messages.push(json!({"role":"assistant","content":null}));
                }
                let assistant = messages.last_mut().ok_or_else(unsupported)?;
                if assistant["tool_calls"].is_null() {
                    assistant["tool_calls"] = Value::Array(Vec::new());
                }
                assistant["tool_calls"].as_array_mut().ok_or_else(unsupported)?.push(json!({
                    "id":item["call_id"], "type":"function", "function":{"name":item["name"],"arguments":item["arguments"]}
                }));
            }
            Some("function_call_output") => {
                if !pending.remove(item["call_id"].as_str().ok_or_else(unsupported)?) {
                    return Err(unsupported());
                }
                messages.push(json!({"role":"tool","tool_call_id":item["call_id"],"content":item["output"].as_str().ok_or_else(unsupported)?}));
            }
            None | Some("message") if pending.is_empty() => {
                let role = item["role"].as_str().filter(|role| matches!(*role, "user" | "assistant")).ok_or_else(unsupported)?;
                let mut message = json!({"role":role});
                message["content"] = if role == "user" && item["content"].as_array().is_some_and(|parts| parts.iter().any(|p| p["type"] == "input_image")) {
                    let mut parts = Vec::new();
                    for part in item["content"].as_array().ok_or_else(unsupported)? {
                        parts.push(match part["type"].as_str() {
                            Some("input_image") if part["image_url"].as_str().and_then(super::attachment::parts).is_some() => {
                                json!({"type":"image_url","image_url":{"url":part["image_url"]}})
                            }
                            Some("input_text") if part["text"].is_string() => json!({"type":"text","text":part["text"]}),
                            _ => return Err(unsupported()),
                        });
                    }
                    Value::Array(parts)
                } else {
                    content(&item["content"])?
                };
                if role == "assistant" {
                    // Some reasoning models require the reasoning of a tool step on the next request.
                    for key in ["reasoning_content", "reasoning"] {
                        if item[key].is_string() {
                            message[key] = item[key].clone();
                        }
                    }
                }
                messages.push(message);
            }
            _ => return Err(unsupported()),
        }
    }
    if !pending.is_empty() {
        return Err(unsupported());
    }
    let mut chat = json!({"model":model,"stream":true,"stream_options":{"include_usage":true}});
    chat["messages"] = messages.into();
    if let Some(tools) = body.get("tools") {
        let mut schemas = Vec::new();
        for tool in tools.as_array().ok_or_else(unsupported)? {
            if tool["type"] != "function" || !tool["name"].is_string() {
                return Err(unsupported());
            }
            let mut schema = json!({"type":"function"});
            schema["function"] = tool.clone();
            schema["function"].as_object_mut().ok_or_else(unsupported)?.remove("type");
            schemas.push(schema);
        }
        if !schemas.is_empty() {
            chat["tools"] = schemas.into();
        }
    }
    if let Some(effort) = body["reasoning"]["effort"].as_str() {
        chat["reasoning_effort"] = effort.into();
    }
    for (from, to) in [("service_tier", "service_tier"), ("parallel_tool_calls", "parallel_tool_calls"), ("max_output_tokens", "max_completion_tokens")] {
        if let Some(value) = body.get(from) {
            chat[to] = value.clone();
        }
    }
    Ok(chat)
}

/// OpenRouter caches a Claude model's prompt only when it is asked to. Its own mark on the request
/// moves with the conversation. A request with no tools is a single one, and has nothing to read later.
pub(super) fn mark_prefix(request: &mut Value) {
    if request["model"].as_str().is_some_and(|model| model.starts_with("anthropic/")) && request.get("tools").is_some() {
        request["cache_control"] = json!({"type":"ephemeral"});
    }
}

#[derive(Default)]
struct Call {
    id: String,
    name: String,
    arguments: String,
}

fn append(text: &mut String, fragment: &str) -> Outcome<()> {
    if text.len().saturating_add(fragment.len()) > MAX_EVENT {
        return Err(invalid());
    }
    text.push_str(fragment);
    Ok(())
}

impl Call {
    fn delta(&mut self, part: &Value) -> Outcome<()> {
        let function = &part["function"];
        if !function.is_object() || !part["type"].is_null() && part["type"] != "function" {
            return Err(invalid());
        }
        // Providers may repeat IDs and names. Only arguments are incremental.
        for (field, target) in [(&part["id"], &mut self.id), (&function["name"], &mut self.name)] {
            if !field.is_null() {
                let value = field.as_str().ok_or_else(invalid)?;
                if target.is_empty() {
                    target.push_str(value);
                } else if !value.is_empty() && value != target.as_str() {
                    return Err(invalid());
                }
            }
        }
        if !function["arguments"].is_null() {
            append(&mut self.arguments, function["arguments"].as_str().ok_or_else(invalid)?)?;
        }
        Ok(())
    }
}

#[derive(Default)]
pub(super) struct Decoder {
    sse: Sse,
    text: String,
    reasoning: String,
    reasoning_field: Option<&'static str>,
    calls: BTreeMap<u64, Call>,
    pub(super) response: Value,
    finished: bool,
    done: bool,
    failed: bool,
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
            return Err(super::passing("The model connection ended before the response was complete."));
        }
        self.failed = false;
        Ok(output)
    }

    fn decode(&mut self, frames: Vec<Value>) -> Outcome<Vec<Event>> {
        let mut output = Vec::new();
        for mut frame in frames {
            if self.done {
                break;
            }
            if frame == "[DONE]" {
                self.complete(&mut output)?;
                break;
            }
            if !frame["error"].is_null() || frame["type"] == "error" {
                return Err(Failure::new("The model provider could not complete this response."));
            }
            for key in ["id", "model"] {
                if self.response[key].is_null() && frame[key].is_string() {
                    self.response[key] = frame[key].take();
                }
            }
            if frame["usage"].is_object() {
                let mut usage = frame["usage"].take();
                for (from, to) in [
                    ("prompt_tokens", "input_tokens"),
                    ("completion_tokens", "output_tokens"),
                    ("prompt_tokens_details", "input_tokens_details"),
                    ("completion_tokens_details", "output_tokens_details"),
                ] {
                    if usage[to].is_null() && !usage[from].is_null() {
                        usage[to] = usage[from].clone();
                    }
                }
                self.response["usage"] = usage;
            }
            let choices = frame["choices"].as_array().ok_or_else(invalid)?;
            if choices.is_empty() {
                continue;
            }
            let [choice] = choices.as_slice() else { return Err(invalid()) };
            if self.finished || choice.get("index").is_some_and(|index| index.as_u64() != Some(0)) {
                return Err(invalid());
            }
            if choice["finish_reason"] == "content_filter" {
                return Err(Failure::coded(CONTENT_FILTER, "The model provider blocked this response."));
            }
            self.delta(&choice["delta"], &mut output)?;
            if !choice["finish_reason"].is_null() {
                match choice["finish_reason"].as_str() {
                    Some("stop") if self.calls.is_empty() => {}
                    Some("tool_calls") if !self.calls.is_empty() => {}
                    Some("length") => return Err(Failure::new("The model reached its output limit before finishing.")),
                    _ => return Err(invalid()),
                }
                self.finished = true;
            }
        }
        Ok(output)
    }

    fn delta(&mut self, delta: &Value, output: &mut Vec<Event>) -> Outcome<()> {
        if !delta.is_object() || !delta["function_call"].is_null() || !delta["role"].is_null() && delta["role"] != "assistant" {
            return Err(invalid());
        }
        for key in ["reasoning_content", "reasoning"] {
            if !delta[key].is_null() {
                let fragment = delta[key].as_str().ok_or_else(invalid)?;
                if !fragment.is_empty() && *self.reasoning_field.get_or_insert(key) == key {
                    append(&mut self.reasoning, fragment)?;
                    output.push(Event::Reasoning(fragment.into()));
                }
            }
        }
        for key in ["content", "refusal"] {
            if !delta[key].is_null() {
                let fragment = delta[key].as_str().ok_or_else(invalid)?;
                if !fragment.is_empty() {
                    append(&mut self.text, fragment)?;
                    output.push(Event::Text(fragment.into()));
                }
            }
        }
        if !delta["tool_calls"].is_null() {
            for part in delta["tool_calls"].as_array().ok_or_else(invalid)? {
                let index = part["index"].as_u64().ok_or_else(invalid)?;
                self.calls.entry(index).or_default().delta(part)?;
            }
        }
        Ok(())
    }

    fn complete(&mut self, output: &mut Vec<Event>) -> Outcome<()> {
        if !self.finished || (self.calls.is_empty() && self.text.is_empty()) {
            return Err(invalid());
        }
        if !self.text.is_empty() || self.reasoning_field.is_some() {
            let mut message = json!({"type":"message","role":"assistant","content":[{"type":"output_text"}]});
            message["content"][0]["text"] = std::mem::take(&mut self.text).into();
            if let Some(field) = self.reasoning_field {
                message[field] = std::mem::take(&mut self.reasoning).into();
            }
            output.push(Event::Item(message));
        }
        let mut seen = HashSet::new();
        for (expected, (index, call)) in std::mem::take(&mut self.calls).into_iter().enumerate() {
            if expected as u64 != index
                || call.name.is_empty()
                || call.id.is_empty()
                || !seen.insert(call.id.clone())
                || !serde_json::from_str::<Value>(&call.arguments).is_ok_and(|arg| arg.is_object())
            {
                return Err(invalid());
            }
            let mut item = json!({"type":"function_call"});
            item["call_id"] = call.id.into();
            item["name"] = call.name.into();
            item["arguments"] = call.arguments.into();
            output.push(Event::Item(item));
        }
        self.response["status"] = "completed".into();
        output.push(Event::Done(self.response.take()));
        self.done = true;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::super::responses::{tool_result, user_message};
    use super::*;

    fn chunk(delta: Value, finish: Option<&str>) -> String {
        let packet = json!({"id":"cmpl_1","model":"test","choices":[{"index":0,"delta":delta,"finish_reason":finish}]});
        format!("data: {packet}\r\n\r\n")
    }

    const END: &str = "data: [DONE]\n\n";

    #[test]
    fn streams_the_fixture_and_keeps_usage_after_the_finish_reason() -> Outcome<()> {
        let stream = [
            chunk(json!({"role":"assistant", "content":""}), None),
            chunk(json!({"content":"Benchmarked "}), None),
            chunk(json!({"content":"successfully. 🌍"}), None),
            chunk(json!({}), Some("stop")),
            format!("data: {}\n\n", json!({"choices":[],"usage":{"prompt_tokens":20,"prompt_tokens_details":{"cached_tokens":12},"completion_tokens":3}})),
        ]
        .concat();
        let mut decoder = Decoder::default();
        let mut events = Vec::new();
        for byte in stream.as_bytes() {
            events.extend(decoder.push(&[*byte])?);
        }
        assert_eq!(events, vec![Event::Text("Benchmarked ".into()), Event::Text("successfully. 🌍".into())]);
        assert!(!decoder.is_done());
        let done = decoder.push(END.as_bytes())?;
        assert!(matches!(&done[..],[Event::Item(message), Event::Done(response)]
            if message["content"][0]["text"] == "Benchmarked successfully. 🌍" && response["model"] == "test"
            && response["usage"]["input_tokens_details"]["cached_tokens"] == 12
            && response["usage"]["input_tokens"] == 20 && response["usage"]["output_tokens"] == 3));
        assert!(decoder.is_done());
        assert!(decoder.finish()?.is_empty());
        Ok(())
    }

    #[test]
    fn parallel_calls_round_trip_with_history_reasoning_and_tool_results() -> Outcome<()> {
        let stream = [
            chunk(json!({"role":"assistant","reasoning_content":"Checking"}), None),
            chunk(
                json!({"content":"Two files.","tool_calls":[
                    {"index":1,"type":"function","id":"second","function":{"name":"read","arguments":"{"}},
                    {"index":0,"type":"function","id":"first","function":{"name":"read","arguments":"{"}}
                ]}),
                None,
            ),
            chunk(
                json!({"tool_calls":[
                    {"index":0,"function":{"arguments":r#""path":"a"}"#}},
                    {"index":1,"function":{"arguments":r#""path":"b"}"#}}
                ]}),
                None,
            ),
            chunk(json!({}), Some("tool_calls")),
        ]
        .concat();
        let mut decoder = Decoder::default();
        assert_eq!(decoder.push(stream.as_bytes())?, vec![Event::Reasoning("Checking".into()), Event::Text("Two files.".into())]);
        let mut input = vec![user_message("one"), json!({"role":"assistant","content":"two"}), user_message("read")];
        for event in decoder.push(END.as_bytes())? {
            if let Event::Item(item) = event {
                input.push(item);
            }
        }
        input.extend([tool_result("first", "A"), tool_result("second", "B")]);
        let chat = request(&json!({
            "instructions":"system","model":"test","input":input,"reasoning":{"effort":"low"},"service_tier":"priority","include":["reasoning.encrypted_content"],
            "tools":[{"type":"function","name":"read","parameters":{"type":"object"},"strict":false}]
        }))?;
        assert_eq!(
            chat["messages"],
            json!([
                {"role":"system","content":"system"},
                {"role":"user","content":"one"},
                {"role":"assistant","content":"two"},
                {"role":"user","content":"read"},
                {"role":"assistant","content":"Two files.","reasoning_content":"Checking","tool_calls":[
                    {"type":"function","id":"first","function":{"name":"read","arguments":r#"{"path":"a"}"#}},
                    {"type":"function","id":"second","function":{"name":"read","arguments":r#"{"path":"b"}"#}}
                ]},
                {"role":"tool","tool_call_id":"first","content":"A"},
                {"role":"tool","tool_call_id":"second","content":"B"}
            ])
        );
        assert_eq!(chat["tools"], json!([{"type":"function","function":{"name":"read","parameters":{"type":"object"},"strict":false}}]));
        assert_eq!(chat["reasoning_effort"], "low");
        assert_eq!(chat["stream_options"]["include_usage"], true);
        assert!(chat.get("include").is_none());
        Ok(())
    }

    #[test]
    fn refuses_unfinished_or_invalid_batches_before_exposing_calls() {
        let call = |index: u64, args: &str| json!({"index":index,"id":"same","function":{"name":"read","arguments":args}});
        let valid = chunk(json!({"tool_calls":[call(0,"{}")]}), None);
        let finish = chunk(json!({}), Some("tool_calls"));
        for stream in [
            format!("{valid}{finish}"),
            format!("{valid}{END}"),
            format!("{valid}{finish}data: {{\"error\":{{\"message\":\"private\"}}}}\n\n{END}"),
            format!("{valid}{}{END}", chunk(json!({}), Some("length"))),
            format!("{valid}{}{END}", chunk(json!({}), Some("stop"))),
            format!("{}{finish}{END}", chunk(json!({"tool_calls":[call(0,"{")]}), None)),
            format!("{}{finish}{END}", chunk(json!({"tool_calls":[call(1,"{}")]}), None)),
            format!("{}{finish}{END}", chunk(json!({"tool_calls":[call(0,"{}"),call(1,"{}")]}), None)),
        ] {
            let mut decoder = Decoder::default();
            let result = decoder.push(stream.as_bytes()).and_then(|events| {
                assert!(events.is_empty());
                decoder.finish()
            });
            assert!(matches!(result, Err(err) if !err.message.contains("private")));
            assert!(decoder.push(END.as_bytes()).is_err());
            assert!(!decoder.is_done());
        }
    }

    #[test]
    fn only_a_claude_model_with_tools_is_marked_for_openrouter() {
        let marked = |model: &str, tools: Value| {
            let mut request = request(&json!({"model":model,"input":[user_message("go")],"tools":tools})).unwrap();
            mark_prefix(&mut request);
            request.get("cache_control").cloned()
        };
        let tools = json!([{"type":"function","name":"read","parameters":{"type":"object"}}]);
        assert_eq!(marked("anthropic/claude-x", tools.clone()), Some(json!({"type":"ephemeral"})));
        assert_eq!(marked("anthropic/claude-x", json!([])), None);
        assert_eq!(marked("openai/gpt-x", tools), None);
    }

    #[test]
    fn tool_only_messages_use_null_content_and_an_explicit_call_id() -> Outcome<()> {
        let body = json!({"model":"test","input":[user_message("read"),
            {"type":"function_call","call_id":"call","name":"read","arguments":"{}"},tool_result("call","done")]});
        let chat = request(&body)?;
        assert_eq!(
            chat["messages"][1],
            json!({"role":"assistant","content":null,"tool_calls":[{"type":"function","id":"call","function":{"name":"read","arguments":"{}"}}]})
        );
        assert_eq!(chat["messages"][2]["tool_call_id"], "call");
        Ok(())
    }
}
