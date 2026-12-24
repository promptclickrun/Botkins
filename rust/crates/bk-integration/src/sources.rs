//! Evidence stays with the check that read it. No search hit or raw MCP record is checkpointed.
use std::sync::{Arc, Weak};

use bk_base::{Error, Json, JsonMut, Result, Value, json, now_ms};
use bk_core::{Answer, BoxFuture, Tool, Turn, Use, Workspace};
use bk_memory::guard::{extract_direct_fetch_arg_urls, extract_urls, is_url_fetch_tool};
use bk_proactive::{
    Proactively,
    check::{Check, Reread, SourceWindow},
    traces::extract_fetched_url,
    util::digest,
    verifier::{remember_read, successful_read_data},
};
use bk_secure::scrub::Scrubbing;
use bk_state::State;
use bk_tools::{families::family_for_tool, prepare::decide, scope::is_tool_verified_read_only, services::SourceTools, tools::Tools};

type Handler = Arc<dyn Fn(Use) -> BoxFuture<Result<Answer>> + Send + Sync>;

pub struct Sources {
    owner: Weak<Proactively>,
    tools: Weak<Tools>,
    scrub: Weak<Scrubbing>,
}

pub fn install(ws: &Workspace, owner: &Arc<Proactively>, tools: &Arc<Tools>, scrub: &Arc<Scrubbing>) {
    ws.services.put::<dyn SourceTools>(Arc::new(Sources { owner: Arc::downgrade(owner), tools: Arc::downgrade(tools), scrub: Arc::downgrade(scrub) }));
}

struct Read {
    owner: Weak<Proactively>,
    tools: Weak<Tools>,
    scrub: Weak<Scrubbing>,
    name: String,
    family: String,
    shown: Value,
    meta: Option<Value>,
    repeat: bool,
}

fn ended() -> Error {
    Error::new("This proactive check has ended.")
}

impl SourceTools for Sources {
    fn wrap(&self, state: &State, turn: &Arc<Turn>, tool: Tool, shown: &Value) -> Option<Tool> {
        let owner = self.owner.upgrade()?;
        let check = state.run(&turn.run_id)?.extra.at("recovery").at("proactiveCheck");
        let live = owner.agent.can_consult_sources(state, &turn.speaking(), check);
        let source = shown.get("sourceMeta").filter(|m| m.is_object());
        if source.is_some() && !live {
            return None;
        }
        let name = tool.name.clone();
        let family = family_for_tool(Some(&name), Some(shown), None);
        let recall = matches!(name.as_str(), "wiki_search" | "memory_search");
        let local = live
            && !matches!(family.as_str(), "memory" | "profile" | "sessions" | "notes" | "wiki" | "people")
            && is_tool_verified_read_only(Some(&name), Some(shown), None);
        if !recall && !local && source.is_none() {
            return Some(tool);
        }
        if source.is_some() {
            SourceWindow::offered(turn);
        }
        let meta = if recall {
            None
        } else {
            let mut meta = source.cloned().unwrap_or_else(|| json!({"connector":format!("botkins:{family}"),"serverType":"builtin","operation":name}));
            if meta.at("inputSchema").is_null() {
                meta.put("inputSchema", tool.parameters.clone());
            }
            Some(meta)
        };
        let repeat = source.is_some_and(|s| {
            s.yes("readOnly")
                && !s.truthy("destructive")
                && !s.truthy("wrapper")
                && (s.text("kind") != Some("mcp") || (shown.at("annotations").yes("readOnlyHint") && !shown.at("annotations").truthy("destructiveHint")))
        });
        let read = Arc::new(Read {
            owner: self.owner.clone(),
            tools: self.tools.clone(),
            scrub: self.scrub.clone(),
            name,
            family,
            shown: shown.clone(),
            meta,
            repeat,
        });
        Some(tool.wrap(move |used, inner| {
            let read = read.clone();
            Box::pin(async move { read.invoke(used, inner, true).await })
        }))
    }
}

impl Read {
    fn checked<T>(&self, used: &Use, apply: impl FnOnce(&mut Check) -> T) -> Result<T> {
        let owner = self.owner.upgrade().ok_or_else(ended)?;
        let tools = self.tools.upgrade().ok_or_else(ended)?;
        let (ws, turn) = (&used.ws, &used.turn);
        let state = ws.read();
        if ws.is_closing()
            || used.cancel.is_cancelled()
            || !ws.active.is(turn)
            || !turn.is_live()
            || !matches!(decide(&tools, ws, &state, turn, &turn.speaking(), &self.name, Some(&self.shown), Some(&self.family), None), "always" | "deferred")
        {
            return Err(ended());
        }
        let chat = state.chat(&turn.chat_id).ok_or_else(ended)?;
        SourceWindow::with(turn, |check| {
            if !owner.agent.current(ws, &state, chat, check.person(), now_ms())
                || (self.meta.is_some() && !owner.agent.can_consult_sources(&state, &turn.speaking(), &check.v))
            {
                return Err(ended());
            }
            Ok(apply(check))
        })
        .ok_or_else(ended)?
    }

    fn reread(self: &Arc<Self>, used: Use, inner: Handler) -> Reread {
        let read = self.clone();
        Arc::new(move |_| {
            let (read, used, inner) = (read.clone(), used.clone(), inner.clone());
            Box::pin(async move {
                match read.invoke(used, inner, false).await {
                    Ok(Answer::Text(text)) => text,
                    _ => String::new(),
                }
            })
        })
    }

    async fn invoke(self: &Arc<Self>, used: Use, inner: Handler, first: bool) -> Result<Answer> {
        self.checked(&used, |check| {
            if self.shown.at("sourceMeta").is_object() {
                check.v.put("attemptedSource", true);
            }
        })?;
        let result = inner(used.clone()).await?;
        let Some(meta) = &self.meta else {
            let data = match &result {
                Answer::Text(text) => serde_json::from_str::<Value>(text).ok(),
                Answer::Whole(value) | Answer::Json(value) => successful_read_data(value),
            };
            self.checked(&used, |check| {
                if let Some(data) = data {
                    remember_hits(check, &data);
                }
            })?;
            return Ok(result);
        };
        let scrub = self.scrub.upgrade().ok_or_else(ended)?;
        let (raw, mut text) = match result {
            Answer::Text(text) => (Value::String(text.clone()), text),
            Answer::Json(value) if self.shown.at("sourceMeta").is_object() => {
                let text = value.to_string();
                (value, text)
            }
            Answer::Whole(mut raw) if meta.text("kind") == Some("mcp") => {
                raw.drop_field("_meta");
                let text = bk_mcp::names::result_text(&raw);
                (raw, text)
            }
            other => {
                self.checked(&used, |_| ())?;
                return Ok(other);
            }
        };
        if let Some(records) = raw.get("structuredContent").filter(|v| v.is_object() || v.is_array()) {
            let records = scrub.scrub_output(&records.to_string());
            if !text.contains(&records) {
                text.push('\n');
                text.push_str(&records);
            }
        }
        let text = scrub.scrub_output(&text);
        let reread = (first && self.repeat).then(|| self.reread(used.clone(), inner));
        let observation = Observation::of(&used.turn.run_id, &self.name, meta, &raw, &used.args);
        let id = self.checked(&used, |check| observation.save(check, meta, &raw, reread))?;
        let Some(id) = id else { return Ok(Answer::Text(text)) };
        let operation = if meta.truthy("wrapper") { meta.text("operation").unwrap_or(&self.name) } else { &self.name };
        Ok(Answer::Text(format!("{id} ({operation})\n{text}")))
    }
}

fn remember_hits(check: &mut Check, data: &Value) {
    let hits = if data.at("results").is_null() { data.list("pages") } else { data.list("results") };
    for hit in hits {
        if let Some(text) = hit.text("text").or_else(|| hit.text("snippet")) {
            check.remember_recall(text);
        }
    }
}

struct Observation {
    id: String,
    key: String,
    name: String,
    urls: Vec<String>,
    trace: String,
}

impl Observation {
    fn of(run: &str, name: &str, meta: &Value, raw: &Value, args: &Value) -> Self {
        let connection = meta.get("serverId").filter(|v| !v.is_null()).unwrap_or(meta.at("connector"));
        let encoded = serde_json::to_string(&(connection, meta.at("operation"), raw)).expect("JSON values serialize");
        let key = format!("live-{}", digest(&encoded));
        let id = format!("live-{}", digest(&format!("{run}\n{key}")));
        let data = raw.get("structuredContent").filter(|v| !v.is_null()).unwrap_or(raw);
        let mut urls = vec![];
        extract_direct_fetch_arg_urls(name, args, &mut urls);
        for key in ["url", "finalUrl"] {
            if data.at(key).is_string() {
                extract_urls(data.at(key), &mut urls, 0);
            }
        }
        if is_url_fetch_tool(name) {
            extract_urls(data, &mut urls, 0);
        }
        Self { id, key, name: name.into(), urls, trace: extract_fetched_url(name, args, data) }
    }

    fn save(self, check: &mut Check, meta: &Value, raw: &Value, reread: Option<Reread>) -> Option<String> {
        let Self { id, key, name, urls, trace } = self;
        if !remember_read(&mut check.reads, &id, meta, raw) {
            return None;
        }
        if !check.v.list("live").iter().any(|entry| entry.text("id") == Some(&id)) {
            let at = now_ms();
            let mut source = json!({"type":"tool","tool":name,"evidenceId":id,"at":at});
            if let Some(url) = urls.first() {
                source.put("url", url.clone());
            }
            check.v.list_mut("live").push(json!({"id":id,"key":key,"kind":"live","tool":name,"at":at,"source":source}));
            if let Some(reread) = reread {
                check.rereads.insert(id.clone(), reread);
            }
        }
        check.fetched.extend(urls);
        if !check.v.list("traceSources").iter().any(|s| s.text("tool") == Some(&name) && s.text("evidenceId") == Some(&id)) {
            let mut item = json!({"tool":name,"evidenceId":id});
            if !trace.is_empty() {
                item.put("url", trace);
            }
            check.v.list_mut("traceSources").push(item);
        }
        Some(id)
    }
}
