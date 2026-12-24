//! Replays tests/golden/*.json: what the JavaScript answered to each call (written by tests/generate.mjs), compared with
//! what the port answers. A long body is in the file's table and a long answer is the start of its SHA-256. To see a whole answer, write
//! the full files with `FULL_DIR=<dir> node tests/generate.mjs` and run this test with `GOLDEN_DIR=<dir>`.

use std::{collections::HashSet, fs, path::PathBuf};

use base64::{Engine, engine::general_purpose::STANDARD};
use bk_base::{
    Map, Value, json,
    json::{Json, JsonMut, truthy},
};
use bk_claude::{
    command::{self, Env, RunFiles},
    error::PlanError,
    frames,
    outline::{self, Basis, ThinkingModels},
    references,
    relay::body::{self, Transform},
    reply::Assembler,
    size,
    tools::{self, ToolNames},
    wire::{self, Names, deep_equal},
};

/// What a call gave: a value, a body's bytes, or a refusal.
enum Answer {
    Value(Option<Value>),
    Bytes(Vec<u8>),
    Refused(Value),
}

fn directory() -> PathBuf {
    std::env::var_os("GOLDEN_DIR").filter(|dir| !dir.is_empty()).map_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/golden"), PathBuf::from)
}

fn bytes_of(value: &Value, bodies: &[Value]) -> Vec<u8> {
    match value {
        Value::String(text) => text.clone().into_bytes(),
        Value::Object(fields) if fields.contains_key("$b64") => STANDARD.decode(value.text("$b64").unwrap_or_default()).unwrap_or_default(),
        Value::Object(fields) if fields.contains_key("$body") => {
            bodies[value.whole("$body").unwrap_or(0) as usize].as_str().unwrap_or_default().as_bytes().to_vec()
        }
        _ => Vec::new(),
    }
}

fn failure(error: &PlanError) -> Value {
    json!({ "status": error.status, "type": error.kind, "message": error.message })
}

fn strings(value: &Value) -> Vec<String> {
    value.as_array().map_or_else(Vec::new, |list| list.iter().map(|item| item.as_str().unwrap_or_default().to_owned()).collect())
}

fn listed(tool: &tools::ListedTool) -> Value {
    let mut out = Map::new();
    out.put("name", tool.name.clone());
    out.put("description", tool.description.clone());
    out.put("parameters", tool.parameters.clone());
    if tool.defer_loading {
        out.put("defer_loading", true);
    }
    if let Some(examples) = &tool.input_examples {
        out.put("input_examples", examples.clone());
    }
    Value::Object(out)
}

fn options_of(options: &Value) -> Transform<'_> {
    Transform {
        system_prompt: options.text("systemPrompt"),
        one_shot: truthy(options.at("oneShot")),
        tool_references: options.at("toolReferences").as_object(),
        cache_ttl: options.text("cacheTtl"),
    }
}

/// The call, made on the port.
fn call(name: &str, args: &[Value], bodies: &[Value]) -> Answer {
    let arg = |at: usize| args.get(at).unwrap_or(&Value::Null);
    let value = |value: Value| Answer::Value(Some(value));
    let payload = || bytes_of(arg(0), bodies);
    let kept = |changed: Option<Vec<u8>>| Answer::Bytes(changed.unwrap_or_else(payload));
    match name {
        "toolNames" => match ToolNames::new(arg(0)) {
            Ok(names) => {
                let probes = strings(arg(1));
                let each = |f: &dyn Fn(&str) -> String| Value::Array(probes.iter().map(|probe| Value::String(f(probe))).collect());
                value(
                    json!({ "native": each(&|n| names.native(n)), "original": each(&|n| names.original(n)), "called": each(&|n| names.called(n)), "of": each(&|n| names.of(n)) }),
                )
            }
            Err(error) => Answer::Refused(failure(&error)),
        },
        "toolSchema" => value(tools::tool_schema(arg(0))),
        "serverToolsOf" => value(Value::Array(tools::server_tools_of(arg(0)))),
        "listedTools" => match ToolNames::new(arg(0)) {
            Ok(names) => value(Value::Array(tools::listed_tools(arg(0), &names).iter().map(listed).collect())),
            Err(error) => Answer::Refused(failure(&error)),
        },
        "isServerTool" => value(Value::Bool(tools::is_server_tool(arg(0)))),
        "isAnthropicToolSearch" => value(Value::Bool(references::is_anthropic_tool_search(arg(0)))),
        "isSearchToolName" => value(Value::Bool(references::is_search_tool_name(arg(0)))),
        "unwrapBotkinsToolName" => value(Value::String(arg(0).as_str().map_or("", references::unwrap_botkins_tool_name).to_owned())),
        "extractToolReferences" => value(json!(references::extract_tool_references(arg(0)))),
        "extraBody" => {
            let body = arg(0);
            match ToolNames::new(body.at("tools")) {
                Ok(names) => value(tools::extra_body(body, &tools::listed_tools(body.at("tools"), &names))),
                Err(error) => Answer::Refused(failure(&error)),
            }
        }
        "thinkingLevel" => {
            let mut out = Map::new();
            if let Some((name, level)) = command::thinking_level(arg(0).as_str()) {
                out.put(name, level);
            }
            value(Value::Object(out))
        }
        "requestToolSchema" => Answer::Value(size::request_tool_schema(arg(0))),
        "frames" => {
            let names = match ToolNames::new(arg(1)) {
                Ok(names) => names,
                Err(error) => return Answer::Refused(failure(&error)),
            };
            let options = arg(2);
            let available: Option<Names> =
                options.at("availableTools").as_array().map(|list| list.iter().filter_map(|name| name.as_str().map(str::to_owned)).collect());
            let allow = !options.no("allowToolReferences");
            match frames::frames(arg(0), &names, available.as_ref(), allow) {
                Ok(frames) => value(Value::Array(frames)),
                Err(error) => Answer::Refused(failure(&error)),
            }
        }
        "collectToolReferenceResults" => {
            let turns = arg(0).as_array().map_or(&[][..], Vec::as_slice);
            value(Value::Object(frames::collect_tool_reference_results(turns)))
        }
        "sessionIdFor" => value(Value::String(outline::session_id_for(arg(0).as_str().unwrap_or_default(), Some(arg(1)).filter(|first| !first.is_null())))),
        "cliArgs" => {
            let spec = arg(0);
            let files = RunFiles {
                system: spec.text("systemFile").map(str::to_owned),
                mcp: spec.text("mcpFile").unwrap_or_default().to_owned(),
                session_id: spec.text("sessionId").unwrap_or_default().to_owned(),
                settings: spec.text("settingsFile").map(str::to_owned),
            };
            value(json!(command::cli_args(spec.text("model").unwrap_or_default(), &files, spec.text("logFile"))))
        }
        "startedUp" => value(Value::Bool(command::started_up(arg(0).as_str().unwrap_or_default()))),
        "runEnvironment" => {
            let env: Env = arg(0)
                .as_object()
                .map_or_else(Env::new, |fields| fields.iter().map(|(key, value)| (key.clone(), value.as_str().unwrap_or_default().to_owned())).collect());
            value(json!(command::run_environment(&env, arg(1).as_str(), false)))
        }
        "outline" => {
            let input = arg(0);
            let models = ThinkingModels::new();
            for entry in arg(1).as_array().map_or(&[][..], Vec::as_slice) {
                models.set(entry[0].as_str().unwrap_or_default().to_owned(), entry[1].clone());
            }
            let basis = Basis {
                system: input.text("system").unwrap_or_default(),
                model: input.text("model").unwrap_or_default(),
                effort: input.text("effort"),
                max_tokens: input.whole("maxTokens").unwrap_or(0),
                extra: input.at("extra"),
                fast_mode: truthy(input.at("fastMode")),
            };
            let out = outline::outline(&basis, input.list("turns"), Some(&models));
            value(json!({ "lines": out.lines, "kinds": out.kinds, "marks": out.marks }))
        }
        "assemble" => {
            let mut reply = Assembler::new();
            let mut steps = vec![reply.message().unwrap_or(Value::Null)];
            for event in arg(0).as_array().map_or(&[][..], Vec::as_slice) {
                reply.take(event);
                steps.push(reply.message().unwrap_or(Value::Null));
            }
            value(Value::Array(steps))
        }
        "breakpoints" => value(json!(body::breakpoints(arg(0)))),
        "stableRequestContext" => kept(body::stable_request_context(&payload(), arg(1))),
        "pinMessageBreakpoint" => kept(body::pin_message_breakpoint(&payload(), arg(1))),
        "dropMessageBreakpoints" => kept(body::drop_message_breakpoints(&payload())),
        "restoreQueriedTurn" => match body::restore_queried_turn(&payload(), arg(1)) {
            Ok(changed) => kept(changed),
            Err(_) => Answer::Refused(json!("QueriedTurnMismatch")),
        },
        "restoreToolReferences" => kept(arg(1).as_object().and_then(|references| body::restore_tool_references(&payload(), references))),
        "upgradeCacheTtl" => kept(arg(1).as_str().and_then(|ttl| body::upgrade_cache_ttl(&payload(), ttl))),
        "transformMessagesBody" => {
            let options = args.get(2).cloned().unwrap_or_else(|| json!({}));
            Answer::Bytes(body::transform_messages_body(&payload(), arg(1), &options_of(&options)).into_owned())
        }
        other => panic!("the golden file asks for a call the port doesn't have: {other}"),
    }
}

/// Whether the answer is what the JavaScript gave.
fn agrees(case: &Value, answer: &Answer, bodies: &[Value]) -> Result<(), String> {
    let first = case.at("in").as_array().and_then(|args| args.first()).map(|first| bytes_of(first, bodies)).unwrap_or_default();
    match (answer, case.get("throws"), case.get("out")) {
        (Answer::Refused(got), Some(want), _) => {
            if deep_equal(got, want) {
                Ok(())
            } else {
                Err(format!("refused with {got}, wanted {want}"))
            }
        }
        (Answer::Refused(got), None, _) => Err(format!("refused with {got}")),
        (_, Some(want), _) => Err(format!("answered, wanted a refusal: {want}")),
        (Answer::Value(got), None, want) => match (got, want) {
            (None, None | Some(Value::Null)) => Ok(()),
            (Some(got), Some(want)) if deep_equal(got, want) => Ok(()),
            (got, want) => Err(format!(
                "answered {}, wanted {}",
                got.as_ref().map_or("nothing".to_owned(), ToString::to_string),
                want.map_or("nothing".to_owned(), ToString::to_string)
            )),
        },
        (Answer::Bytes(got), None, want) => {
            let same = match want {
                Some(Value::String(text)) if text == "$same" => got == &first,
                Some(Value::String(text)) => got == text.as_bytes(),
                Some(want) if want.has("$sha256") => wire::sha256_hex(&[got]).starts_with(want.text("$sha256").unwrap_or("?")),
                Some(want) if want.has("$b64") => got == &bytes_of(want, bodies),
                _ => false,
            };
            if same {
                Ok(())
            } else {
                Err(format!("wrote {}, wanted {}", String::from_utf8_lossy(got), want.map_or("nothing".to_owned(), ToString::to_string)))
            }
        }
    }
}

fn replay(group: &str) -> usize {
    let file = directory().join(format!("{group}.json"));
    let text = fs::read_to_string(&file).unwrap_or_else(|error| panic!("{}: {error}", file.display()));
    let document: Value = serde_json::from_str(&text).unwrap_or_else(|error| panic!("{}: {error}", file.display()));
    let bodies = document.list("bodies");
    let cases = document.list("cases");
    let mut wrong = Vec::new();
    for (at, case) in cases.iter().enumerate() {
        let name = case.text("call").unwrap_or_default();
        let answer = call(name, case.list("in"), bodies);
        if let Err(why) = agrees(case, &answer, bodies) {
            let shown: String = case.at("in").to_string().chars().take(600).collect();
            wrong.push(format!("#{at} {name}({shown}): {}", why.chars().take(1200).collect::<String>()));
        }
    }
    let calls: HashSet<&str> = cases.iter().filter_map(|case| case.text("call")).collect();
    assert!(!cases.is_empty() && !calls.is_empty(), "{group}: no cases");
    assert!(
        wrong.is_empty(),
        "{group}: {} of {} cases differ from the JavaScript; the first:\n{}",
        wrong.len(),
        cases.len(),
        wrong.iter().take(6).cloned().collect::<Vec<_>>().join("\n\n")
    );
    cases.len()
}

#[test]
fn tools_match_the_javascript() {
    replay("tools");
}

#[test]
fn frames_match_the_javascript() {
    replay("frames");
}

#[test]
fn the_command_line_and_the_replay_match_the_javascript() {
    replay("run");
}

#[test]
fn assembled_replies_match_the_javascript() {
    replay("reply");
}

#[test]
fn the_relay_transforms_match_the_javascript_byte_for_byte() {
    replay("relay");
}
