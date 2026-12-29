//! Code mode: the model's JavaScript program, run confined, calling Botkins tools
//! (`providers/botkins/default/code-mode.mjs` and its worker).
//!
//! The JavaScript host runs the program in a worker of the engine's own interpreter library. Here
//! it runs in QuickJS in a thread of its own, with the same limits: a fresh interpreter for every
//! program, no imports, network, timers or file access, 128 MB of memory, at most 32 calls
//! (`search` included) and 16 KiB of output. The program reaches only the provided `tools.NAME({...})`,
//! `search(...)` and `console`. Calls go out to the caller, which runs them through the hooks;
//! adjacent verified reads run up to four at a time, anything else waits for what came before
//! and runs alone, even inside `Promise.all`.
//!
//! It is not the library's own interpreter: the language is QuickJS's JavaScript, `search` ranks
//! simply (name, then description, then parameter names) and a result that is not JSON is an error.

mod finished;
pub(crate) use finished::agenda_after_failure;
pub(crate) use finished::effective;

use std::{
    collections::VecDeque,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
        mpsc,
    },
    thread,
};

use bk_ipc::BoxFuture;
use rquickjs::{Context, Ctx, Function, Promise, Runtime};
use serde_json::{Map, Value, json};
use tokio::sync::mpsc::unbounded_channel;
use tokio_util::sync::CancellationToken;

/// The most calls one program makes, `search` included.
pub const MAX_CALLS: usize = 32;
/// The most the program's answer holds, in bytes.
pub const MAX_OUTPUT_BYTES: usize = 16 * 1024;
/// The most that is kept of a program for the next one, in bytes.
const MAX_KEPT_BYTES: usize = 2 * 1024 * 1024;
/// The most a failed program tells of what it printed, in characters.
const MAX_FAILED_LOG: usize = 4 * 1024;
/// The memory the interpreter may use.
pub const MEMORY_BYTES: usize = 128 * 1024 * 1024;
/// How many verified reads run together.
pub const MAX_PARALLEL_READS: usize = 4;

/// Only one layer spends the four slots at a time. A batch or program owns
/// the entire caller while its own scheduler runs. Only individual resolved
/// leaves can share slots. No semaphore is held while starting a child.
pub(crate) fn independent(spec: &bk_proto::session::Spec, name: &str, args: &Value) -> bool {
    if !spec.plugin_hooks.is_empty() || spec.sources_only || !args.is_object() {
        return false;
    }
    let resolved = if name == "tool_call" {
        if args.as_object().is_none_or(|a| a.len() != 2) || !args["args"].is_object() {
            return false;
        }
        let Some(tool) = args["name"].as_str() else { return false };
        tool
    } else {
        name
    };
    !matches!(resolved, "tool_call" | "execute" | "ask_person" | "update_plan")
        && !resolved.eq_ignore_ascii_case("COMPOSIO_MULTI_EXECUTE_TOOL")
        && spec.more.get("parallelReads").and_then(Value::as_array).is_some_and(|names| names.iter().any(|n| n == resolved))
}

/// A tool the program can call, as `tools.<name>`.
#[derive(Clone, Debug)]
pub struct ToolDef {
    pub name: String,
    pub output: Option<Value>,
    pub description: String,
    /// The tool's JSON Schema, for the signature `search` shows.
    pub input: Value,
}

/// The `execute` tool as the model sees it.
pub fn tool_card() -> bk_proto::session::ToolCard {
    bk_proto::session::ToolCard {
        name: "execute".into(),
        description: "Run a confined JavaScript program. Use search('keyword') to find callable tools and their signatures. Call tools.botkins_NAME({...}) with await. Combine independent reads with Promise.all and return just the needed data. No imports, network, timers or direct file access. Up to 32 calls including search, 16 KiB output.".into(),
        parameters: json!({"type": "object", "properties": {"code": {"type": "string"}}, "required": ["code"], "additionalProperties": false}),
        ..Default::default()
    }
}

/// Runs one tool of the program: its name without the `botkins_` prefix, its arguments, and a token
/// that ends when the program does. The answer is the tool's text.
pub type Caller = Arc<dyn Fn(String, Value, CancellationToken) -> BoxFuture<Result<String, String>> + Send + Sync>;

enum Out {
    /// An await point after the interpreter consumed this many replies.
    /// Do not launch a queued effect while an earlier rejection can still
    /// unwind the program.
    Awaiting(usize),
    Call {
        id: u64,
        name: String,
        args: Value,
    },
    /// What the program came to, and what of it the next program can use (`previous`).
    Done(Result<Value, String>, Option<String>),
}

/// A program's answer for the model, and its whole outcome as JSON for the next program of the turn.
pub(crate) struct Ran {
    pub answer: Result<Value, String>,
    pub kept: Option<String>,
}

enum In {
    Reply { id: u64, answer: Result<String, String> },
    Stop,
}

const PRELUDE: &str = r#"
(() => {
  const logs = [];
  const pending = new Map();
  const format = (value) => {
    if (typeof value === "string") return value;
    try { const text = JSON.stringify(value); return text === undefined ? String(value) : text; } catch { return String(value); }
  };
  const log = (...parts) => { logs.push(parts.map(format).join(" ")); };
  globalThis.console = { log, info: log, warn: log, error: log, debug: log };
  // A batch gives each result decoded. A program that decodes it once more gets the same.
  const decode = JSON.parse;
  JSON.parse = (text, reviver) => (text !== null && typeof text === "object" ? text : decode(text, reviver));
  const decoded = (text) => {
    if (typeof text !== "string" || !/^\s*[\[{]/.test(text)) return text;
    try { return decode(text); } catch { return text; }
  };
  const batch = (value) => {
    if (Array.isArray(value?.results)) for (const entry of value.results) if (entry && entry.ok === true) entry.result = decoded(entry.result);
    return value;
  };
  const DISPATCH = "botkins_tool_call";
  const catalog = decode(__catalog);
  const words = (text) => String(text).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const expression = (name) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? "tools." + name : "tools[" + JSON.stringify(name) + "]";
  const call = (name, args) => new Promise((resolve, reject) => {
    if (!args || typeof args !== "object" || Array.isArray(args)) return reject(new Error("Expected an available tool and an argument object."));
    const text = JSON.stringify(args);
    const id = __call(name, text);
    if (id < 0) return reject(new Error("ToolCallLimitExceeded: Execution exceeded its tool-call limit of " + __limit + "."));
    pending.set(id, { resolve, reject, batchInput: name === DISPATCH && Array.isArray(decode(text).calls) });
  });
  globalThis.__reply = (id, ok, text) => {
    const task = pending.get(id);
    if (!task) return;
    pending.delete(id);
    if (!ok) return task.reject(new Error(text));
    let result = text;
    try { result = decode(text); } catch {}
    if (task.batchInput) result = batch(result);
    task.resolve(result);
  };
  const search = (input) => {
    if (__tick() < 0) throw new Error("ToolCallLimitExceeded: Execution exceeded its tool-call limit of " + __limit + ".");
    const request = typeof input === "string" ? { query: input } : (input ?? {});
    const query = String(request.query ?? "").trim();
    const wanted = query.startsWith("tools.") ? query.slice(6) : query;
    const scoped = request.namespace === undefined ? catalog : catalog.filter((tool) => tool.name === request.namespace || tool.name.startsWith(request.namespace + "."));
    const exact = wanted === "" ? undefined : scoped.find((tool) => tool.name === wanted || expression(tool.name) === query);
    const terms = words(wanted);
    let ranked;
    if (exact) ranked = [exact];
    else if (!terms.length) ranked = [...scoped].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    else {
      ranked = scoped
        .map((tool) => {
          const name = words(tool.name), description = words(tool.description), parameters = tool.parameters.flatMap(words);
          let score = 0;
          for (const term of terms) {
            const best = Math.max(
              name.includes(term) ? 3 : name.some((word) => word.startsWith(term)) ? 2 : 0,
              description.includes(term) ? 1 : description.some((word) => word.startsWith(term)) ? 0.5 : 0,
              parameters.includes(term) ? 0.3 : 0,
            );
            score += best;
          }
          return { tool, score };
        })
        .filter((entry) => entry.score > 0)
        .sort((a, b) => b.score - a.score || (a.tool.name < b.tool.name ? -1 : a.tool.name > b.tool.name ? 1 : 0))
        .map((entry) => entry.tool);
    }
    const offset = request.offset ?? 0;
    const items = ranked.slice(offset, offset + (request.limit ?? 10)).map((tool) => ({ path: expression(tool.name), description: tool.description, signature: expression(tool.name) + tool.signature }));
    const remaining = Math.max(0, ranked.length - offset - items.length);
    return { items, remaining, next: remaining > 0 ? { offset: offset + items.length } : null };
  };
  globalThis.search = search;
  const table = new Map(catalog.map((tool) => [tool.name, (args) => call(tool.name, args)]));
  globalThis.tools = new Proxy(Object.create(null), {
    get: (_, name) => {
      if (typeof name !== "string") return undefined;
      if (table.has(name)) return table.get(name);
      if (name === "search") return async (input) => search(input);
      // A tool that is found on demand is called by its name too. The dispatcher checks it as ever.
      if (name.startsWith("botkins_") && table.has(DISPATCH)) return (args) => table.get(DISPATCH)({ name: name.slice(8), args: args ?? {} });
      return () => Promise.reject(new Error("Unknown tool '" + name + "'. Use search to find available tools."));
    },
    has: (_, name) => table.has(name),
    ownKeys: () => [...table.keys()],
    getOwnPropertyDescriptor: (_, name) => (table.has(name) ? { enumerable: true, configurable: true, value: table.get(name) } : undefined),
  });
  let last;
  Object.defineProperty(globalThis, "previous", { configurable: true, get: () => (last ??= __previous === "" ? null : decode(__previous)), set: (value) => { last = value; } });
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  // Without an explicit return the last top-level statement is the result: the text after one of the
  // last line ends or semicolons that makes an expression of its own. Otherwise the program stays as written.
  const build = (code) => {
    if (!/\breturn\b/.test(code)) {
      const text = code.replace(/\s+$/, "").replace(/;$/, "");
      let tried = 0;
      for (let at = text.length - 1; at >= 0 && tried < 8; at--) {
        if (text[at] !== "\n" && text[at] !== ";") continue;
        const last = text.slice(at + 1).trim();
        if (!last) continue;
        tried++;
        try { return new AsyncFunction(text.slice(0, at + 1) + "\nreturn (" + last + "\n);"); } catch {}
      }
      try { return new AsyncFunction("return (" + text + "\n);"); } catch {}
    }
    return new AsyncFunction(code);
  };
  globalThis.__start = async (code) => {
    let run;
    try { run = build(code); } catch (error) { throw new Error("SyntaxError: " + (error && error.message || error) + ". Code must be plain JavaScript written as a program body."); }
    let value;
    // What the program printed says how far it came. Without it the model could only run it all again.
    try { value = await run(); } catch (error) {
      const said = error instanceof Error ? error.message : format(error);
      const printed = logs.join("\n");
      throw new Error(printed ? said + "\nPrinted before it failed:\n" + (printed.length > __printed ? "[earlier lines left out]\n" + printed.slice(-__printed) : printed) : said);
    }
    let text;
    try { text = value === undefined ? "null" : JSON.stringify(value); } catch (error) { throw new Error("The program's result isn't JSON: " + (error && error.message || error)); }
    return JSON.stringify({ value: text === undefined ? null : decode(text), logs });
  };
})();
"#;

/// `(input: {...})` the way the catalog writes a tool's parameters in TypeScript.
fn signature(schema: &Value, output: Option<&Value>) -> String {
    fn kind(schema: &Value) -> String {
        match schema.get("type").and_then(Value::as_str) {
            Some("string") => schema
                .get("enum")
                .and_then(Value::as_array)
                .map_or_else(|| "string".to_owned(), |values| values.iter().map(|value| value.to_string()).collect::<Vec<_>>().join(" | ")),
            Some("number" | "integer") => "number".into(),
            Some("boolean") => "boolean".into(),
            Some("array") => format!("Array<{}>", schema.get("items").map_or_else(|| "unknown".to_owned(), kind)),
            Some("object") => match schema.get("properties").and_then(Value::as_object) {
                Some(properties) if !properties.is_empty() => {
                    let required: Vec<&str> = schema.get("required").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).collect();
                    let fields: Vec<String> = properties
                        .iter()
                        .map(|(name, field)| format!("{name}{}: {}", if required.contains(&name.as_str()) { "" } else { "?" }, kind(field)))
                        .collect();
                    format!("{{ {} }}", fields.join("; "))
                }
                _ => "Record<string, unknown>".into(),
            },
            _ => "unknown".into(),
        }
    }
    let empty = schema.get("properties").and_then(Value::as_object).is_none_or(Map::is_empty);
    let input = if empty { String::new() } else { kind(schema) };
    let output = output.map_or_else(|| "unknown".to_owned(), kind);
    format!("({input}): Promise<{output}>")
}

fn catalog(tools: &[ToolDef]) -> Value {
    Value::Array(
        tools
            .iter()
            .map(|tool| {
                let parameters: Vec<&String> =
                    tool.input.get("properties").and_then(Value::as_object).map(|properties| properties.keys().collect()).unwrap_or_default();
                json!({"name": tool.name, "description": tool.description, "signature": signature(&tool.input, tool.output.as_ref()), "parameters": parameters})
            })
            .collect(),
    )
}

/// The interpreter's side: it runs in its own thread until the program ends or is stopped.
fn interpret(
    code: String,
    tools: Value,
    previous: String,
    out: tokio::sync::mpsc::UnboundedSender<Out>,
    input: mpsc::Receiver<In>,
    stopped: CancellationToken,
) {
    let done = |result: Result<Value, String>| {
        let _ = out.send(Out::Done(result, None));
    };
    let Ok(runtime) = Runtime::new() else { return done(Err("The Code Mode interpreter couldn't start.".into())) };
    runtime.set_memory_limit(MEMORY_BYTES);
    runtime.set_max_stack_size(1024 * 1024);
    runtime.set_interrupt_handler(Some(Box::new(move || stopped.is_cancelled())));
    let Ok(context) = Context::full(&runtime) else { return done(Err("The Code Mode interpreter couldn't start.".into())) };
    let calls = Arc::new(AtomicUsize::new(0));
    let ids = Arc::new(AtomicUsize::new(0));
    let result = context.with(|ctx: Ctx| -> Result<String, String> {
        let describe = |error: rquickjs::Error, ctx: &Ctx| -> String {
            if matches!(error, rquickjs::Error::Exception) {
                let caught = ctx.catch();
                if let Some(exception) = caught.as_exception() {
                    return exception.message().unwrap_or_default();
                }
                if let Some(text) = caught.as_string().and_then(|text| text.to_string().ok()) {
                    return text;
                }
            }
            error.to_string()
        };
        let globals = ctx.globals();
        let setup = || -> rquickjs::Result<()> {
            globals.set("__catalog", tools.to_string())?;
            globals.set("__previous", previous)?;
            globals.set("__limit", MAX_CALLS as i64)?;
            globals.set("__printed", MAX_FAILED_LOG as i64)?;
            let counted = calls.clone();
            globals.set(
                "__tick",
                Function::new(ctx.clone(), move || -> i64 {
                    if counted.fetch_add(1, Ordering::SeqCst) >= MAX_CALLS { -1 } else { 0 }
                })?,
            )?;
            let (counted, numbered, sender) = (calls.clone(), ids.clone(), out.clone());
            globals.set(
                "__call",
                Function::new(ctx.clone(), move |name: String, args: String| -> i64 {
                    if counted.fetch_add(1, Ordering::SeqCst) >= MAX_CALLS {
                        return -1;
                    }
                    let id = numbered.fetch_add(1, Ordering::SeqCst) as u64 + 1;
                    let args = serde_json::from_str(&args).unwrap_or(Value::Null);
                    let _ = sender.send(Out::Call { id, name, args });
                    id as i64
                })?,
            )?;
            Ok(())
        };
        setup().map_err(|error| describe(error, &ctx))?;
        ctx.eval::<(), _>(PRELUDE).map_err(|error| describe(error, &ctx))?;
        let start: Function = globals.get("__start").map_err(|error| describe(error, &ctx))?;
        let reply: Function = globals.get("__reply").map_err(|error| describe(error, &ctx))?;
        let promise: Promise = start.call((code,)).map_err(|error| describe(error, &ctx))?;
        let mut replied = 0;
        loop {
            match promise.finish::<String>() {
                Ok(text) => return Ok(text),
                // In a confined program only a pending tool response could
                // resolve the promise now. Do not hang on an orphan promise.
                Err(rquickjs::Error::WouldBlock) if replied == ids.load(Ordering::Relaxed) => return Err("The program left a promise unresolved.".into()),
                Err(rquickjs::Error::WouldBlock) => {}
                Err(error) => return Err(describe(error, &ctx)),
            }
            let _ = out.send(Out::Awaiting(replied));
            // Nothing can go on until the answer to a call comes.
            match input.recv() {
                Ok(In::Reply { id, answer }) => {
                    replied += 1;
                    let (ok, text) = match answer {
                        Ok(text) => (true, text),
                        Err(text) => (false, text),
                    };
                    if let Err(error) = reply.call::<_, ()>((id as i64, ok, text)) {
                        return Err(describe(error, &ctx));
                    }
                }
                Ok(In::Stop) | Err(_) => return Err("Stopped by the user.".into()),
            }
        }
    });
    let result = result.and_then(|text| serde_json::from_str::<Value>(&text).map_err(|error| error.to_string()));
    let kept = match &result {
        Ok(answer) => Some(answer.get("value").unwrap_or(&Value::Null).to_string()),
        Err(_) => None,
    };
    let _ = out.send(Out::Done(result, kept.filter(|kept| kept.len() <= MAX_KEPT_BYTES)));
}

fn bytes_of(text: &str, limit: usize) -> &str {
    if text.len() <= limit {
        return text;
    }
    let mut end = limit;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

/// A value with its long texts and lists shortened, each saying how much there is.
fn shortened(value: &Value, text: usize, items: usize) -> Value {
    match value {
        Value::String(whole) if whole.chars().count() > text => {
            Value::String(format!("{}… [{} characters]", whole.chars().take(text).collect::<String>(), whole.chars().count()))
        }
        Value::Array(list) => {
            let mut kept: Vec<Value> = list.iter().take(items).map(|item| shortened(item, text, items)).collect();
            if list.len() > items {
                kept.push(Value::String(format!("[{items} of {} items shown]", list.len())));
            }
            Value::Array(kept)
        }
        Value::Object(fields) => {
            let mut kept: Map<String, Value> = fields.iter().take(items.max(20)).map(|(key, field)| (key.clone(), shortened(field, text, items))).collect();
            if fields.len() > kept.len() {
                kept.insert("…".into(), Value::String(format!("[{} of {} fields shown]", kept.len(), fields.len())));
            }
            Value::Object(kept)
        }
        other => other.clone(),
    }
}

/// The value within the output limit. Every row counts for more than its full text: a model that
/// sees all of them can often answer at once.
fn fitted(value: &Value) -> Option<Value> {
    const ALL: usize = usize::MAX;
    [(1000, ALL), (300, ALL), (120, ALL), (60, ALL), (120, 20), (120, 8), (60, 8), (60, 3)]
        .into_iter()
        .map(|(text, items)| shortened(value, text, items))
        .find(|short| short.to_string().len() <= MAX_OUTPUT_BYTES)
}

/// What the program answers, within the output limit: the value, its logs and whether anything was cut
/// (`boundOutput`). With logs or a cut the answer is `{ value, logs, truncated }`, else the value.
/// `saved` says whether the next program finds the whole value in `previous`.
fn bound(answer: &Value, saved: bool) -> Value {
    let value = answer.get("value").cloned().unwrap_or(Value::Null);
    let logs: Vec<String> = answer.get("logs").and_then(Value::as_array).into_iter().flatten().filter_map(|line| line.as_str().map(str::to_owned)).collect();
    let serialized = value.to_string();
    let value_bytes = serialized.len();
    let value_cut = value_bytes > MAX_OUTPUT_BYTES;
    let shown = if value_cut { fitted(&value).unwrap_or_else(|| Value::String(bytes_of(&serialized, MAX_OUTPUT_BYTES).to_owned())) } else { value };
    let budget = MAX_OUTPUT_BYTES.saturating_sub(value_bytes.min(MAX_OUTPUT_BYTES));
    let mut kept = Vec::new();
    let mut used = 0;
    for line in &logs {
        used += line.len() + 1;
        if used > budget {
            break;
        }
        kept.push(line.clone());
    }
    let logs_cut = kept.len() < logs.len();
    if logs_cut {
        kept.push(format!("[logs truncated: showing {} of {} lines]", kept.len(), logs.len()));
    }
    if logs.is_empty() && !value_cut {
        return shown;
    }
    let mut out = Map::new();
    out.insert("value".into(), shown);
    if !kept.is_empty() {
        out.insert("logs".into(), json!(kept));
    }
    if value_cut || logs_cut {
        out.insert("truncated".into(), Value::Bool(true));
    }
    if value_cut {
        let rest = if saved {
            "The whole value is in `previous` for your next program, so read it there and don't repeat the calls."
        } else {
            "Return a smaller value."
        };
        out.insert(
            "note".into(),
            Value::String(format!("{value_bytes} bytes are over the {MAX_OUTPUT_BYTES}-byte limit. Long texts and lists are shortened here. {rest}")),
        );
    }
    Value::Object(out)
}

/// Runs one program. `parallel` says whether a tool (by its name without the prefix) is a verified
/// read, which may run beside others. Fails with the program's error, or "Stopped by the user." when
/// `cancel` ends first.
pub async fn execute(
    code: &str,
    tools: Vec<ToolDef>,
    parallel: impl Fn(&str) -> bool + Send + Sync,
    call: Caller,
    cancel: CancellationToken,
) -> Result<Value, String> {
    // Retain the workspace-only API for existing consumers.
    let short: Caller = Arc::new(move |name, args, token| call(name.strip_prefix("botkins_").unwrap_or(&name).to_owned(), args, token));
    execute_named(code, tools, None, |name, _| name.strip_prefix("botkins_").is_some_and(&parallel), short, cancel).await.answer
}

/// Keep the full catalog key until dispatch. In particular, tools.read and
/// tools.botkins_read must never share permission checks or implementations.
/// `previous` is what the last program of this turn kept, empty for the first, and none where
/// nothing is kept.
pub(crate) async fn execute_named(
    code: &str,
    known: Vec<ToolDef>,
    previous: Option<&str>,
    parallel: impl Fn(&str, &Value) -> bool + Send + Sync,
    call: Caller,
    cancel: CancellationToken,
) -> Ran {
    let catalog = catalog(&known);
    // Promised only where a next program gets it.
    let keeps = previous.is_some();
    let previous = previous.unwrap_or_default().to_owned();
    let mut kept = None;
    let (out_tx, mut out_rx) = unbounded_channel();
    let (in_tx, in_rx) = mpsc::channel();
    // Also interrupt an infinite JS loop when the owning future is dropped.
    let calls = cancel.child_token();
    let _guard = calls.clone().drop_guard();
    let program = code.to_owned();
    let flag = calls.clone();
    let started = thread::Builder::new().name("code-mode".into()).spawn(move || interpret(program, catalog, previous, out_tx, in_rx, flag));
    if let Err(error) = started {
        return Ran { answer: Err(format!("The Code Mode interpreter couldn't start: {error}")), kept };
    }
    let mut running = tokio::task::JoinSet::new();
    let mut queued: VecDeque<(u64, String, Value)> = VecDeque::new();
    let mut writing = false;
    let mut history = finished::History::default();
    let mut ready = None;
    let mut sent = 0;
    let mut outcome = loop {
        // Admit up to four adjacent verified reads. A write, a dispatcher or an unknown tool waits for
        // what came before it and runs alone.
        while ready == Some(sent) && !writing && running.len() < MAX_PARALLEL_READS {
            let Some((_, name, args)) = queued.front() else { break };
            let read = parallel(name, args);
            if !read && !running.is_empty() {
                break;
            }
            let Some((id, name, args)) = queued.pop_front() else { break };
            writing = !read;
            let (call, token) = (call.clone(), calls.child_token());
            running.spawn(finished::run(id, name, args, call, token, keeps));
        }
        tokio::select! {
            _ = cancel.cancelled() => break Err("Stopped by the user.".to_owned()),
            Some(done) = running.join_next(), if !running.is_empty() => {
                let Ok(done) = done else { break Err("A program tool did not finish.".to_owned()) };
                if keeps {history.record(&done);}
                sent+=1;
                if running.is_empty() {
                    writing = false;
                }
                let _ = in_tx.send(In::Reply {id:done.id,answer:done.result});
            }
            message = out_rx.recv() => match message {
                Some(Out::Awaiting(replied))=> ready=Some(replied),
                // The program can call the interpreter binding directly. The JS
                // proxy and its apparent list of functions are not a security boundary.
                Some(Out::Call { id, name, args }) => {
                    if !args.is_object() || !known.iter().any(|tool| tool.name == name) {
                        sent+=1;
                        let _ = in_tx.send(In::Reply { id, answer: Err("Expected an available tool and an argument object.".into()) });
                    } else {
                        queued.push_back((id, name, args));
                    }
                }
                // A stop interrupts the interpreter too, and its word of that can come first.
                Some(Out::Done(Err(_), _)) if cancel.is_cancelled() => break Err("Stopped by the user.".to_owned()),
                Some(Out::Done(result, whole)) => {
                    kept = whole.filter(|_| keeps);
                    break match result {
                        Ok(answer) => Ok(bound(&answer, kept.is_some())),
                        Err(error) => Err(error),
                    };
                }
                None => break Err("The Code Mode worker stopped.".to_owned()),
            },
        }
    };
    let _ = in_tx.send(In::Stop);
    // A rejected Promise.all may leave a started sibling. Settle it under
    // the original Stop token without admitting any unstarted work.
    if outcome.is_ok() || cancel.is_cancelled() {
        calls.cancel();
    }
    while let Some(done) = running.join_next().await {
        if keeps && let Ok(done) = done {
            history.record(&done);
        }
    }
    calls.cancel();
    if cancel.is_cancelled() {
        return Ran { answer: Err("Stopped by the user.".into()), kept: None };
    }
    if keeps && let Err(error) = &mut outcome {
        kept = history.failed(error);
        if kept.is_some() {
            error.push_str("\nThe calls that finished are in `previous.calls` for your next program. Check errors and truncation. Use completed results and don't repeat the calls.");
        }
    }
    Ran { answer: outcome, kept }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    #[test]
    fn a_batch_a_mutating_hook_or_an_unknown_operation_never_uses_a_shared_slot() {
        let mut spec = bk_proto::session::Spec::default();
        let single = json!({"name":"read_rows","args":{}});
        assert!(!independent(&spec, "tool_call", &single));
        spec.more.insert("parallelReads".into(), json!(["read_rows", "tool_call", "execute", "COMPOSIO_MULTI_EXECUTE_TOOL"]));
        assert!(independent(&spec, "tool_call", &single));
        assert!(independent(&spec, "read_rows", &json!({})));
        for args in [
            json!({"calls":[single]}),
            json!({"name":"read_rows","args":{},"calls":[single]}),
            json!({"name":"write","args":{}}),
            json!({"name":"execute","args":{}}),
            json!({"name":"tool_call","args":single}),
            json!({"name":"COMPOSIO_MULTI_EXECUTE_TOOL","args":{}}),
        ] {
            assert!(!independent(&spec, "tool_call", &args), "{args}");
        }
        spec.plugin_hooks.push("onPreToolUse".into());
        assert!(!independent(&spec, "tool_call", &single));
    }

    fn tools() -> Vec<ToolDef> {
        vec![
            ToolDef {
                output: None,
                name: "botkins_read_note".into(),
                description: "Read a note by title".into(),
                input: json!({"type": "object", "properties": {"title": {"type": "string"}}, "required": ["title"]}),
            },
            ToolDef {
                output: None,
                name: "botkins_save_note".into(),
                description: "Save a note".into(),
                input: json!({"type": "object", "properties": {"title": {"type": "string"}, "body": {"type": "string"}}, "required": ["title", "body"]}),
            },
        ]
    }

    fn echo() -> Caller {
        Arc::new(|name, args, _| Box::pin(async move { Ok(json!({"tool": name, "args": args}).to_string()) }))
    }

    async fn run(code: &str) -> Result<Value, String> {
        execute(code, tools(), |name| name == "read_note", echo(), CancellationToken::new()).await
    }

    #[tokio::test]
    async fn a_program_calls_tools_and_returns_its_last_expression() {
        let value = run("const a = await tools.botkins_read_note({title: 'x'});\na.args.title").await;
        assert_eq!(value, Ok(json!("x")));
        let value = run("const [a, b] = await Promise.all([tools.botkins_read_note({title: 'a'}), tools.botkins_read_note({title: 'b'})]); return [a.args.title, b.args.title];").await;
        assert_eq!(value, Ok(json!(["a", "b"])));
    }

    #[tokio::test]
    async fn the_program_has_no_way_out_and_search_finds_tools() {
        assert!(run("fetch('http://x')").await.is_err());
        assert!(run("typeof process === 'undefined' && typeof require === 'undefined' && typeof setTimeout === 'undefined'").await == Ok(json!(true)));
        let found = run("search('note')").await.expect("a search");
        assert_eq!(found["items"].as_array().map(Vec::len), Some(2));
        assert!(found["items"][0]["signature"].as_str().unwrap_or_default().starts_with("tools.botkins_"));
    }

    #[test]
    fn a_result_signature_needs_an_actual_schema() {
        let mut defs = tools();
        defs[0].output = Some(json!({"type":"object","required":["count"],"properties":{
            "count":{"type":"integer"},"next":{"type":"string"},"values":{"type":"array","items":{"type":"boolean"}}
        }}));
        let list = catalog(&defs);
        let result = list[0]["signature"].as_str().unwrap();
        assert!(result.contains("count: number") && result.contains("next?: string") && result.contains("Array<boolean>"));
        assert!(list[1]["signature"].as_str().unwrap().ends_with("Promise<unknown>"));
    }

    #[tokio::test]
    async fn calls_are_limited_and_output_is_cut() {
        let error = run("for (let i = 0; i < 40; i++) await tools.botkins_read_note({title: 'x'}); return 1").await.expect_err("too many calls");
        assert!(error.contains("tool-call limit of 32"), "{error}");
        let value = run("return 'x'.repeat(40000)").await.expect("a result");
        assert_eq!(value["truncated"], true);
        assert!(value["value"].as_str().unwrap_or_default().ends_with("x… [40000 characters]"));
        assert!(value["note"].as_str().unwrap_or_default().starts_with("40002 bytes are over the 16384-byte limit."));
        let value = run("console.log('hello'); return 1").await.expect("a result");
        assert_eq!(value, json!({"value": 1, "logs": ["hello"]}));
    }

    /// One turn's programs: each has what the one before it kept.
    mod operations;

    async fn turn(programs: &[&str], tools: Vec<ToolDef>, call: Caller) -> Vec<Result<Value, String>> {
        let (mut previous, mut answers) = (String::new(), Vec::new());
        for code in programs {
            let ran = execute_named(code, tools.clone(), Some(&previous), |_, _| false, call.clone(), CancellationToken::new()).await;
            previous = ran.kept.unwrap_or(previous);
            answers.push(ran.answer);
        }
        answers
    }

    /// Ten hits for each search, as text in a batch, the way the workspace answers.
    fn searches() -> (Vec<ToolDef>, Caller, Arc<AtomicUsize>) {
        let ran = Arc::new(AtomicUsize::new(0));
        let count = ran.clone();
        let hit = |n: u64| json!({"chatId": format!("chat-{n}"), "title": "t".repeat(80), "snippet": "s".repeat(300)});
        let found = move |query: &str| json!({"results": (0..10).map(hit).collect::<Vec<_>>(), "query": query}).to_string();
        let call: Caller = Arc::new(move |name, args, _| {
            assert_eq!(name, "botkins_tool_call");
            let answer = match args["calls"].as_array() {
                Some(calls) => {
                    count.fetch_add(calls.len(), Ordering::SeqCst);
                    let one = |entry: &Value| json!({"name": entry["name"], "ok": true, "result": found(entry["args"]["query"].as_str().unwrap())});
                    json!({"results": calls.iter().map(one).collect::<Vec<_>>()}).to_string()
                }
                None => {
                    count.fetch_add(1, Ordering::SeqCst);
                    if args["name"] != "session_search" {
                        return Box::pin(async { Err("No such tool.".to_owned()) });
                    }
                    found(args["args"]["query"].as_str().unwrap())
                }
            };
            Box::pin(async move { Ok(answer) })
        });
        (vec![ToolDef { output: None, name: "botkins_tool_call".into(), description: "Run".into(), input: json!({"type":"object"}) }], call, ran)
    }

    const SIX: &str =
        "const found = await tools.botkins_tool_call({calls: ['a','b','c','d','e','f'].map(query => ({name: 'session_search', args: {query}}))});";

    #[tokio::test]
    async fn rows_over_the_limit_stay_countable_and_the_next_program_needs_no_second_search() {
        let (tools, call, ran) = searches();
        let raw = format!("{SIX} return found");
        let answers = turn(&[&raw, "return previous.results.map(entry => entry.result.results[9].snippet.length)", "return previous"], tools, call).await;
        let first = answers[0].as_ref().unwrap();
        assert!(first.to_string().len() < MAX_OUTPUT_BYTES + 400);
        // Every one of the sixty rows is there, with its ids whole.
        for entry in first["value"]["results"].as_array().unwrap() {
            let rows = entry["result"]["results"].as_array().unwrap();
            assert_eq!((rows.len(), &rows[9]["chatId"]), (10, &json!("chat-9")));
            assert!(rows[0]["snippet"].as_str().unwrap().ends_with("… [300 characters]"));
        }
        assert!(first["note"].as_str().unwrap().contains("`previous`"));
        // The whole texts are there for the next one, and what it returns takes their place.
        assert_eq!(answers[1], Ok(json!([300, 300, 300, 300, 300, 300])));
        assert_eq!(answers[2], Ok(json!([300, 300, 300, 300, 300, 300])));
        assert_eq!(ran.load(Ordering::SeqCst), 6);
    }

    #[tokio::test]
    async fn a_program_that_fails_after_its_calls_keeps_their_results() {
        let (tools, call, ran) = searches();
        let broken = format!("{SIX} return found.nothing.length");
        let count = "return [previous.calls.length, previous.calls[0].result.results.length, previous.calls[0].args.calls.length]";
        // One that never got to a call changes nothing.
        let answers = turn(&[&broken, "null.x", count], tools, call).await;
        assert!(answers[0].as_ref().unwrap_err().contains("don't repeat the calls"));
        assert!(!answers[1].as_ref().unwrap_err().contains("previous"));
        assert_eq!(answers[2], Ok(json!([1, 6, 6])));
        assert_eq!(ran.load(Ordering::SeqCst), 6);
        assert_eq!(run("return previous").await, Ok(Value::Null));
    }

    #[tokio::test]
    async fn a_batch_is_decoded_and_a_tool_on_demand_is_called_by_its_name() {
        let (tools, call, _) = searches();
        let both = format!("{SIX} const r = found.results[0].result; return [r.results.length, JSON.parse(r).results.length, JSON.parse('[1]')[0]]");
        let named = "const r = await tools.botkins_session_search({query: 'a'}); return [r.query, r.results.length]";
        let absent = "try { await tools.botkins_nothing({}) } catch (error) { return error.message }";
        let outside = "try { await tools.other({}) } catch (error) { return error.message }";
        let answers = turn(&[&both, named, absent, outside], tools, call).await;
        assert_eq!(answers[0], Ok(json!([10, 10, 1])));
        assert_eq!(answers[1], Ok(json!(["a", 10])));
        assert_eq!(answers[2], Ok(json!("No such tool.")));
        assert!(answers[3].as_ref().unwrap().as_str().unwrap().contains("Unknown tool 'other'"));
    }

    #[test]
    fn a_large_value_is_shortened_where_it_costs_least() {
        let short = |value: Value| bound(&json!({"value": value, "logs": []}), true);
        // Small values keep their exact form.
        assert_eq!(short(json!({"a": [1, 2]})), json!({"a": [1, 2]}));
        let list = short(json!((0..9000).collect::<Vec<_>>()));
        assert_eq!(list["value"].as_array().unwrap().last().unwrap(), "[20 of 9000 items shown]");
        let wide: Map<String, Value> = (0..3000).map(|n| (format!("key{n}"), json!(n))).collect();
        assert_eq!(short(Value::Object(wide))["value"]["…"], "[20 of 3000 fields shown]");
        // Nothing is promised that wasn't kept.
        let lost = bound(&json!({"value": "é".repeat(20_000), "logs": []}), false);
        assert!(!lost["note"].as_str().unwrap().contains("previous") && lost["value"].as_str().unwrap().ends_with("[20000 characters]"));
    }

    #[tokio::test]
    async fn a_failing_tool_is_an_error_the_program_can_catch_and_a_stop_ends_a_loop() {
        let failing: Caller = Arc::new(|_, _, _| Box::pin(async { Err("no such note".to_owned()) }));
        let caught = execute(
            "try { await tools.botkins_read_note({title: 'x'}); } catch (error) { return error.message }",
            tools(),
            |_| true,
            failing,
            CancellationToken::new(),
        )
        .await;
        assert_eq!(caught, Ok(json!("no such note")));
        let cancel = CancellationToken::new();
        let stop = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(200)).await;
            stop.cancel();
        });
        let ended = execute("while (true) {}", tools(), |_| true, echo(), cancel).await;
        assert_eq!(ended, Err("Stopped by the user.".into()));
    }

    #[tokio::test]
    async fn a_stopped_loop_always_says_who_stopped_it() {
        // The interpreter's own word of the interrupt used to win now and then.
        for _ in 0..40 {
            let cancel = CancellationToken::new();
            let stop = cancel.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(5)).await;
                stop.cancel();
            });
            assert_eq!(execute("while (true) {}", tools(), |_| true, echo(), cancel).await, Err("Stopped by the user.".into()));
        }
    }

    #[tokio::test]
    async fn a_failed_program_tells_what_it_printed() {
        let error = run("const a = await tools.botkins_read_note({title: 'x'}); console.log('keys', Object.keys(a)); return a.rows.length").await.unwrap_err();
        assert!(error.contains("Printed before it failed:\nkeys [\"tool\",\"args\"]"), "{error}");
        assert!(!run("null.x").await.unwrap_err().contains("Printed"));
        let long = run("for (let i = 0; i < 2000; i++) console.log('line ' + i); throw new Error('late')").await.unwrap_err();
        assert!(long.starts_with("late") && long.ends_with("line 1999") && long.len() < 4400, "{}", long.len());
        let called = run("await tools.botkins_read_note({title: 'x'}); console.log('here'); null.x").await.unwrap_err();
        assert!(called.contains("here") && !called.contains("previous.calls"), "nothing keeps it here: {called}");
    }

    #[tokio::test]
    async fn rejects_orphan_promises_and_unadvertised_raw_calls() {
        assert!(run("await new Promise(() => {})").await.unwrap_err().contains("unresolved"));
        let never: Caller = Arc::new(|_, _, _| panic!("unlisted call reached dispatch"));
        let result = execute("const id = __call('read_note','{}'); return 1;", tools(), |_| true, never, CancellationToken::new()).await;
        assert_eq!(result, Ok(json!(1)));
    }

    #[tokio::test]
    async fn a_write_waits_for_the_reads_before_it() {
        let order = Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen = order.clone();
        let call: Caller = Arc::new(move |name, _, _| {
            let seen = seen.clone();
            Box::pin(async move {
                seen.lock().expect("lock").push(format!("start {name}"));
                tokio::time::sleep(Duration::from_millis(if name == "read_note" { 80 } else { 1 })).await;
                seen.lock().expect("lock").push(format!("end {name}"));
                Ok("null".to_owned())
            })
        });
        execute(
            "await Promise.all([tools.botkins_read_note({title: 'a'}), tools.botkins_save_note({title: 'a', body: 'b'})])",
            tools(),
            |name| name == "read_note",
            call,
            CancellationToken::new(),
        )
        .await
        .expect("ran");
        assert_eq!(*order.lock().expect("lock"), ["start read_note", "end read_note", "start save_note", "end save_note"]);
    }
}
