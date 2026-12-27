//! Finding a bot's deferred tools: what the model is told of them, how a search ranks them, and how
//! the prompt names what can be found.
//!
//! Follows desktop/desktop/tool-policy.mjs (`toolLoadingFor`) and tool-defer.mjs (everything but
//! the bridge tools themselves, see [`crate::bridge`]).

use std::collections::{HashMap, HashSet};

use bk_base::{Json, Map, Value, js, json, json::number};
use indexmap::{IndexMap, IndexSet};

use crate::{
    families::{family_for_tool, is_mcp_server_family, mcp_server_family_id, mcp_server_slug, mcp_server_slug_from_family, normalize_family_id},
    summary::locale_compare,
};

/// The three tools that find and run the others.
pub const BRIDGE_TOOL_NAMES: [&str; 3] = ["tool_search", "tool_get", "tool_call"];
/// The most a search answers with.
pub const MAX_SEARCH_RESULTS: usize = 8;
/// The most calls one `tool_call` batch has.
pub const MAX_BATCH_CALLS: usize = 10;
/// The most reads of a batch that run at once.
pub const MAX_PARALLEL_READS: usize = 4;
/// How many earlier runs of a routine or a task have their tools kept from the start.
pub const RECENT_RUN_LOOKBACK: usize = 5;
const ONE_LINE_MAX: usize = 160;
const PROMPT_LINE_MAX_CHARS: usize = 3200;

/// The values of the setting for how tools are loaded.
pub const TOOL_LOADING_VALUES: [&str; 3] = ["auto", "always", "deferred"];
/// The setting before any choice was made.
pub const DEFAULT_TOOL_LOADING: &str = "auto";

/// The saved global tool loading setting: `"always"`, `"deferred"`, else `"auto"`.
pub fn tool_loading_field(value: &Value) -> &'static str {
    TOOL_LOADING_VALUES.iter().copied().find(|known| value.as_str() == Some(known)).unwrap_or(DEFAULT_TOOL_LOADING)
}

/// What loading a turn really gets: `"always"` or `"deferred"`. Botkins' own harness defers under `"auto"`.
pub fn tool_loading_for(settings: &Value, harness: &str) -> &'static str {
    match tool_loading_field(settings.at("toolLoading")) {
        "auto" if harness == "botkins" => "deferred",
        "auto" => "always",
        other => other,
    }
}

/// How deferred tools are offered this turn: `"all"` (every tool directly) or `"bridge"` (the always
/// tools, and the three that find the rest).
pub fn resolve_deferral_mode(harness: &str, settings: &Value, has_deferred: bool) -> &'static str {
    if has_deferred && tool_loading_for(settings, harness) == "deferred" { "bridge" } else { "all" }
}

/// `tool.family ?? familyFor(tool.name)`, as it is shown.
pub fn family_of(tool: &Value) -> String {
    match tool.at("family") {
        Value::Null => family_for_tool(Some(&js::string(tool.at("name"))), None, None),
        other => js::string(other),
    }
}

/// A family filter as a search takes it: trimmed and in lower case, nothing when empty or not text.
pub fn family_filter(family: &Value) -> Option<String> {
    family.as_str().map(|text| js::trim(text).to_lowercase()).filter(|text| !text.is_empty())
}

/// Whether a tool is in the family a filter names: its family, MCP servers under `mcp`, or a server by name.
pub fn matches_family_filter(tool: &Value, filter: Option<&str>) -> bool {
    let Some(fam) = filter.map(|fam| js::trim(fam).to_lowercase()).filter(|fam| !fam.is_empty()) else { return true };
    let tf = family_of(tool).to_lowercase();
    if tf == fam || (fam == "mcp" && is_mcp_server_family(&tf)) {
        return true;
    }
    if normalize_family_id(&fam).is_some_and(|normalized| tf == normalized) || tf == mcp_server_family_id(&fam) {
        return true;
    }
    let server = tool.text("mcpServer").map(|server| js::trim(server).to_lowercase()).unwrap_or_default();
    !server.is_empty() && (server == fam || mcp_server_slug(&server) == mcp_server_slug(&fam))
}

/// Whether a tool is an MCP server's tool, as a turn or the gateway names it.
pub fn is_mcp_tool(tool: &Value) -> bool {
    if tool.text("mcpServer").is_some_and(|server| !js::trim(server).is_empty()) {
        return true;
    }
    let family = if tool.at("family").is_null() { String::new() } else { js::string(tool.at("family")).to_lowercase() };
    family == "composio" || is_mcp_server_family(&family)
}

fn family_names_server(fam: &str, server: &Value) -> bool {
    let family = if server.at("family").is_null() { String::new() } else { js::string(server.at("family")).to_lowercase() };
    if fam.is_empty() || family.is_empty() {
        return false;
    }
    if fam == "mcp" {
        return family != "composio";
    }
    let name = if server.at("name").is_null() { "undefined".to_owned() } else { js::string(server.at("name")) };
    fam == family || mcp_server_family_id(fam) == family || mcp_server_slug(fam) == mcp_server_slug(&name)
}

/// The configured MCP servers a family filter names that have no tool among `tools`, each with why:
/// `[{ server, reason }]`. `servers` is `[{ name, family, reason }]`.
pub fn mcp_unavailable(raw_family: &Value, servers: &Value, tools: &[Value]) -> Vec<Value> {
    let fam = raw_family.as_str().map(|text| js::trim(text).to_lowercase()).unwrap_or_default();
    let Some(servers) = servers.as_array().filter(|servers| !fam.is_empty() && !servers.is_empty()) else { return Vec::new() };
    let mut out = Vec::new();
    for server in servers {
        if !family_names_server(&fam, server) {
            continue;
        }
        let family = js::string(server.at("family")).to_lowercase();
        let has = tools
            .iter()
            .any(|tool| family_of(tool).to_lowercase() == family || (tool.text("mcpServer").is_some() && tool.at("mcpServer") == server.at("name")));
        if !has {
            out.push(json!({"server": server.at("name").clone(), "reason": server.at("reason").clone()}));
        }
    }
    out
}

/// Identifiers (snake_case, kebab-case, camelCase, dot/slash) and prose as lower-case terms, with the
/// intact identifiers after them.
pub fn tokenize(text: &str) -> Vec<String> {
    if text.is_empty() {
        return Vec::new();
    }
    let mut spaced = String::with_capacity(text.len() + 8);
    let mut previous: Option<char> = None;
    for c in text.chars() {
        if c.is_ascii_uppercase() && previous.is_some_and(|p| p.is_ascii_lowercase() || p.is_ascii_digit()) {
            spaced.push(' ');
        }
        spaced.push(c);
        previous = Some(c);
    }
    let lower = spaced.to_lowercase();
    let mut raw: Vec<String> =
        lower.split(|c: char| !c.is_ascii_lowercase() && !c.is_ascii_digit()).filter(|token| !token.is_empty()).map(str::to_owned).collect();
    let whole = text.to_lowercase();
    let is_id = |token: &&str| {
        token.contains(['_', '.', '/', '-']) && token.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '_' | '.' | '/' | '-'))
    };
    raw.extend(whole.split(js::is_space).filter(|token| !token.is_empty()).filter(is_id).map(str::to_owned));
    raw
}

/// A short line for `tool_search` results.
pub fn short_tool_description(tool: &Value) -> String {
    let mut source = Value::Null;
    for key in ["shortDescription", "short_description", "description"] {
        if !tool.at(key).is_null() {
            source = tool.at(key).clone();
            break;
        }
    }
    let src = if source.is_null() { String::new() } else { js::one_line(&js::string(&source)) };
    if src.is_empty() {
        return src;
    }
    let units: Vec<u16> = src.encode_utf16().collect();
    if bk_base::json::truthy(tool.at("shortDescription")) && units.len() <= ONE_LINE_MAX {
        return src;
    }
    // `^(.{12,155}?[.!?])(?:\s|$)`: the shortest start of 13 to 156 units that ends a sentence.
    for end in 12..units.len().min(156) {
        if matches!(units[end], 0x2E | 0x21 | 0x3F) && units.get(end + 1).is_none_or(|next| char::from_u32(u32::from(*next)).is_some_and(js::is_space)) {
            return String::from_utf16_lossy(&units[..=end]);
        }
    }
    if units.len() <= ONE_LINE_MAX {
        return src;
    }
    let cut = units[..ONE_LINE_MAX].iter().rposition(|unit| *unit == 0x20);
    let at = cut.filter(|cut| *cut > 40).unwrap_or(ONE_LINE_MAX - 1);
    format!("{}…", String::from_utf16_lossy(&units[..at]))
}

/// What `tool_get` answers with: the full description, parameter schema and examples.
pub fn full_tool_definition(tool: &Value) -> Value {
    let first = |keys: &[&str]| keys.iter().map(|key| tool.at(key)).find(|value| !value.is_null()).cloned();
    let mut out = Map::new();
    out.insert("name".into(), tool.at("name").clone());
    out.insert("family".into(), Value::String(family_of(tool)));
    out.insert("description".into(), Value::String(first(&["fullDescription", "description"]).map_or_else(String::new, |value| js::string(&value))));
    out.insert("parameters".into(), first(&["fullParameters", "parameters"]).unwrap_or_else(|| json!({"type": "object", "properties": {}})));
    if tool.at("inputExamples").as_array().is_some_and(|examples| !examples.is_empty()) {
        out.insert("input_examples".into(), tool.at("inputExamples").clone());
    }
    Value::Object(out)
}

fn body_text(tool: &Value) -> String {
    let mut parts: Vec<String> = Vec::new();
    if bk_base::json::truthy(tool.at("fullDescription")) {
        parts.push(js::string(tool.at("fullDescription")));
    } else if bk_base::json::truthy(tool.at("description")) {
        parts.push(js::string(tool.at("description")));
    }
    if bk_base::json::truthy(tool.at("searchHint")) {
        parts.push(js::string(tool.at("searchHint")));
    }
    let parameters = if tool.at("fullParameters").is_null() { tool.at("parameters") } else { tool.at("fullParameters") };
    if let Some(props) = parameters.at("properties").as_object() {
        for (key, value) in props {
            parts.push(key.clone());
            if let Some(description) = value.text("description") {
                parts.push(js::head(description, 200).to_owned());
            }
        }
    }
    parts.join(" ")
}

/// How often a bot used a tool: `usage` is `{ name: { count } }` or `{ name: count }`.
pub fn usage_of(usage: &Value, name: &str) -> f64 {
    let entry = usage.at(name);
    let count = if entry.is_object() || entry.is_array() || entry.is_null() { entry.at("count") } else { entry };
    let number = js::to_number(count);
    if number.is_nan() { 0.0 } else { number }
}

/// A match: what the model is told of one tool.
pub struct Hit {
    pub name: String,
    pub family: String,
    pub description: String,
    pub score: f64,
}

impl Hit {
    fn of(tool: &Value, score: f64) -> Self {
        Self { name: js::string(tool.at("name")), family: family_of(tool), description: short_tool_description(tool), score }
    }

    /// `{ name, family, description }`, with the score only when asked for.
    pub fn to_json(&self, with_score: bool) -> Value {
        let mut out = json!({"name": self.name, "family": self.family, "description": self.description});
        if with_score {
            out["score"] = number(self.score);
        }
        out
    }
}

fn capped(limit: Option<f64>) -> usize {
    let wanted = limit.map_or(0.0, f64::floor);
    let wanted = if wanted.is_finite() && wanted != 0.0 { wanted } else { MAX_SEARCH_RESULTS as f64 };
    wanted.clamp(1.0, MAX_SEARCH_RESULTS as f64) as usize
}

fn listing(candidates: &[&Value], usage: &Value, cap: usize) -> Vec<Hit> {
    let mut sorted: Vec<&Value> = candidates.to_vec();
    sorted.sort_by(|a, b| {
        usage_of(usage, js::string(b.at("name")).as_str())
            .partial_cmp(&usage_of(usage, js::string(a.at("name")).as_str()))
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| locale_compare(&js::string(a.at("name")), &js::string(b.at("name"))))
    });
    sorted.into_iter().take(cap).map(|tool| Hit::of(tool, 0.0)).collect()
}

fn ranked_cmp(a: (f64, f64, &str), b: (f64, f64, &str)) -> std::cmp::Ordering {
    let diff = js::round(b.0 * 1000.0) - js::round(a.0 * 1000.0);
    if diff != 0.0 {
        return if diff < 0.0 { std::cmp::Ordering::Less } else { std::cmp::Ordering::Greater };
    }
    if b.1 != a.1 {
        return if b.1 - a.1 < 0.0 { std::cmp::Ordering::Less } else { std::cmp::Ordering::Greater };
    }
    locale_compare(a.2, b.2)
}

fn usable<'a>(tools: &'a [Value], filter: Option<&str>) -> Vec<&'a Value> {
    tools.iter().filter(|tool| bk_base::json::truthy(tool.at("name")) && matches_family_filter(tool, filter)).collect()
}

/// In-memory BM25 over candidate tools, strongest first; ties go by the bot's use, then name.
pub fn bm25_search(tools: &[Value], query: &str, family: Option<&str>, usage: &Value, limit: Option<f64>) -> Vec<Hit> {
    let cap = capped(limit);
    let fam = family.map(|fam| js::trim(fam).to_lowercase()).filter(|fam| !fam.is_empty());
    let candidates = usable(tools, fam.as_deref());
    if candidates.is_empty() {
        return Vec::new();
    }
    let trimmed = js::trim(query);
    if trimmed.is_empty() || trimmed == "*" {
        return listing(&candidates, usage, cap);
    }
    let query_terms: Vec<String> = tokenize(trimmed).into_iter().collect::<IndexSet<_>>().into_iter().collect();
    if query_terms.is_empty() {
        return Vec::new();
    }

    struct Doc<'a> {
        tool: &'a Value,
        tf: IndexMap<String, f64>,
        len: f64,
    }
    let docs: Vec<Doc> = candidates
        .iter()
        .map(|tool| {
            let name_tokens = tokenize(&js::string(tool.at("name")));
            let fam_tokens = tokenize(&family_of(tool));
            let desc_tokens = tokenize(&short_tool_description(tool));
            let body_tokens = tokenize(&body_text(tool));
            let mut tf: IndexMap<String, f64> = IndexMap::new();
            for (list, weight) in [(&name_tokens, 4.0), (&fam_tokens, 2.0), (&desc_tokens, 2.0), (&body_tokens, 1.0)] {
                for token in list {
                    *tf.entry(token.clone()).or_insert(0.0) += weight;
                }
            }
            let len = name_tokens.len() as f64 * 4.0 + fam_tokens.len() as f64 * 2.0 + desc_tokens.len() as f64 * 2.0 + body_tokens.len() as f64;
            Doc { tool, tf, len: len.max(1.0) }
        })
        .collect();
    let n_docs = docs.len() as f64;
    let avgdl = docs.iter().map(|doc| doc.len).sum::<f64>() / n_docs;
    let (k1, b) = (1.5_f64, 0.75_f64);

    let mut df: HashMap<&str, f64> = HashMap::new();
    for term in &query_terms {
        let count = docs.iter().filter(|doc| doc.tf.contains_key(term) || doc.tf.keys().any(|token| token.starts_with(term.as_str()))).count();
        df.insert(term, count as f64);
    }
    let lower_query = trimmed.to_lowercase();
    let mut scored: Vec<(&Value, f64, f64)> = Vec::new();
    for doc in &docs {
        let mut score = 0.0_f64;
        let lower_name = js::string(doc.tool.at("name")).to_lowercase();
        for term in &query_terms {
            let n = df.get(term.as_str()).copied().unwrap_or(0.0);
            if n == 0.0 {
                continue;
            }
            let mut freq = doc.tf.get(term).copied().unwrap_or(0.0);
            if freq == 0.0 {
                for (token, weight) in &doc.tf {
                    if token.starts_with(term.as_str()) {
                        freq += weight * 0.5;
                    }
                }
            }
            if freq <= 0.0 {
                continue;
            }
            let idf = (1.0 + (n_docs - n + 0.5) / (n + 0.5)).ln();
            score += idf * ((freq * (k1 + 1.0)) / (freq + k1 * (1.0 - b + b * (doc.len / avgdl))));
        }
        if lower_name == lower_query {
            score += 10.0;
        } else if lower_name.contains(&lower_query) {
            score += 3.0;
        }
        if score > 0.0 {
            scored.push((doc.tool, score, usage_of(usage, &js::string(doc.tool.at("name")))));
        }
    }
    scored.sort_by(|a, b| ranked_cmp((a.1, a.2, &js::string(a.0.at("name"))), (b.1, b.2, &js::string(b.0.at("name")))));
    scored.into_iter().take(cap).map(|(tool, score, _)| Hit::of(tool, score)).collect()
}

/// The catalog index a search may use: SQLite's full-text search over the tool catalog.
pub trait CatalogIndex {
    /// Whether full-text search is there at all.
    fn has_fts(&self) -> bool;
    /// `(name, score)` of the matches, best first, with the score as a positive relevance. Nothing
    /// when the search failed, so the caller falls back to [`bm25_search`].
    fn search(&self, query: &str, allowed: &HashSet<String>, limit: usize) -> Option<Vec<(String, f64)>>;
    /// Whether the catalog has a row for the tool.
    fn has_entry(&self, name: &str) -> bool;
}

/// Searches this turn's deferred tools: the catalog's full-text index when there is one, merged with
/// the tools it does not know, else in-memory BM25.
pub fn search_deferred_tools(
    index: Option<&dyn CatalogIndex>,
    deferred: &[Value],
    usage: &Value,
    query: &str,
    family: &Value,
    limit: Option<f64>,
) -> Vec<Value> {
    let cap = capped(limit);
    let fam = family_filter(family);
    let filtered = usable(deferred, fam.as_deref());
    if filtered.is_empty() {
        return Vec::new();
    }
    let trimmed = js::trim(query);
    let plain = |hits: Vec<Hit>| hits.iter().map(|hit| hit.to_json(false)).collect::<Vec<_>>();
    if trimmed.is_empty() || trimmed == "*" {
        return plain(listing(&filtered, usage, cap));
    }
    let by_name: HashMap<String, &Value> = filtered.iter().map(|tool| (js::string(tool.at("name")), *tool)).collect();
    let allowed: HashSet<String> = by_name.keys().cloned().collect();
    let rows = index.filter(|index| index.has_fts()).and_then(|index| index.search(trimmed, &allowed, (cap * 3).max(24)));
    let (Some(rows), Some(index)) = (rows, index) else {
        let owned: Vec<Value> = filtered.iter().map(|tool| (*tool).clone()).collect();
        return plain(bm25_search(&owned, trimmed, fam.as_deref(), usage, Some(cap as f64)));
    };
    let lower_query = trimmed.to_lowercase();
    let mut scored: IndexMap<String, (&Value, f64, f64)> = IndexMap::new();
    for (name, raw) in rows {
        let Some(tool) = by_name.get(&name) else { continue };
        let mut score = raw;
        let lower_name = name.to_lowercase();
        if lower_name == lower_query {
            score += 10.0;
        } else if lower_name.contains(&lower_query) {
            score += 3.0;
        }
        scored.insert(name.clone(), (tool, score, usage_of(usage, &name)));
    }
    let unindexed: Vec<Value> = filtered
        .iter()
        .filter(|tool| {
            let name = js::string(tool.at("name"));
            !scored.contains_key(&name) && !index.has_entry(&name)
        })
        .map(|tool| (*tool).clone())
        .collect();
    if !unindexed.is_empty() {
        for hit in bm25_search(&unindexed, trimmed, fam.as_deref(), usage, Some(cap as f64)) {
            if let Some(tool) = by_name.get(&hit.name) {
                scored.insert(hit.name.clone(), (tool, hit.score, usage_of(usage, &hit.name)));
            }
        }
    }
    let mut ranked: Vec<(&Value, f64, f64)> = scored.into_values().collect();
    ranked.sort_by(|a, b| ranked_cmp((a.1, a.2, &js::string(a.0.at("name"))), (b.1, b.2, &js::string(b.0.at("name")))));
    ranked.into_iter().take(cap).map(|(tool, _, _)| Hit::of(tool, 0.0).to_json(false)).collect()
}

/// The line of the prompt that names the families and MCP servers found on demand. It changes only
/// when that list does, so it keeps the prompt cache.
pub fn format_deferred_prompt_line(items: &[Value], mcp_servers: &[String]) -> String {
    deferred_prompt_line(items, mcp_servers, &[])
}

pub(crate) fn deferred_prompt_line(items: &[Value], mcp_servers: &[String], named: &[&str]) -> String {
    let mut families: IndexSet<String> = IndexSet::new();
    let mut display: IndexMap<String, String> = IndexMap::new();
    for name in mcp_servers {
        let clean = js::trim(name);
        if !clean.is_empty() {
            display.insert(mcp_server_slug(clean), clean.to_owned());
        }
    }
    for item in items {
        if item.is_object() && item.text("mcpServer").is_some_and(|server| !js::trim(server).is_empty()) {
            let clean = js::trim(item.text("mcpServer").unwrap_or_default()).to_owned();
            display.insert(mcp_server_slug(&clean), clean);
            continue;
        }
        let family = match item {
            Value::String(text) => Some(text.clone()),
            other if other.is_object() => match other.at("family") {
                Value::Null if bk_base::json::truthy(other.at("name")) => Some(family_for_tool(Some(&js::string(other.at("name"))), None, None)),
                Value::Null => None,
                family => Some(js::string(family)),
            },
            _ => None,
        };
        let Some(family) = family.filter(|family| !family.is_empty()) else { continue };
        if normalize_family_id(&family).is_none() && js::trim(&family).is_empty() {
            continue;
        }
        if is_mcp_server_family(&family) {
            if let Some(slug) = mcp_server_slug_from_family(&family) {
                display.entry(slug.clone()).or_insert(slug);
            }
            continue;
        }
        families.insert(family);
    }
    let mut servers: Vec<String> = display.into_values().collect::<IndexSet<_>>().into_iter().collect();
    servers.sort_by(|a, b| locale_compare(a, b));
    if !servers.is_empty() {
        families.shift_remove("mcp");
    }
    let mut sorted: Vec<String> = families.into_iter().collect();
    sorted.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    if sorted.is_empty() && servers.is_empty() {
        return String::new();
    }
    let mut parts = Vec::new();
    if !sorted.is_empty() {
        parts.push(sorted.join(", "));
    }
    if !servers.is_empty() {
        parts.push(format!("MCP servers: {}", servers.join(", ")));
    }
    let line = if named.is_empty() {
        format!("More tools, found on demand: {}. Use tool_search, then tool_get or tool_call.", parts.join("; "))
    } else {
        format!(
            "Use tool_call directly for {}. Use tool_get for schemas and tool_search to find other tools by keyword or family. Available families: {}.",
            named.join(", "),
            parts.join("; ")
        )
    };
    if js::len(&line) > PROMPT_LINE_MAX_CHARS { format!("{}…", js::head(&line, PROMPT_LINE_MAX_CHARS - 1)) } else { line }
}

/// The tools a routine's or a task's earlier runs used, which this run has from the start. `steps_of`
/// gives the names of the steps of a run whose JSON has none (a run keeps its steps in rows of their own).
pub fn recent_tools_for_run(
    runs: &[Value],
    chat_id: Option<&str>,
    run: &Value,
    limit: Option<f64>,
    steps_of: &dyn Fn(&str) -> Vec<String>,
) -> IndexSet<String> {
    let mut pinned = IndexSet::new();
    let is_routine = !run.at("scheduleId").is_null();
    let is_task = bk_base::json::truthy(run.at("taskId"));
    if !is_routine && !is_task {
        return pinned;
    }
    let wanted = limit.map_or(0.0, f64::floor);
    let cap = if wanted.is_finite() && wanted >= 1.0 {
        wanted as usize
    } else if wanted == 0.0 || wanted.is_nan() {
        RECENT_RUN_LOOKBACK
    } else {
        1
    };
    let mut matching: Vec<&Value> = Vec::new();
    for prior in runs {
        if !prior.is_object() || prior.at("id") == run.at("id") || prior.text("status") == Some("Working") {
            continue;
        }
        if is_routine {
            if prior.at("scheduleId") != run.at("scheduleId") || chat_id.is_some_and(|chat| prior.text("chatId") != Some(chat)) {
                continue;
            }
        } else if is_task {
            if !bk_base::json::truthy(prior.at("taskId")) {
                continue;
            }
            let same_task = prior.at("taskId") == run.at("taskId");
            let same_bot = bk_base::json::truthy(run.at("botId")) && prior.at("botId") == run.at("botId");
            if !same_task && !same_bot {
                continue;
            }
        }
        matching.push(prior);
    }
    let time = |run: &Value| {
        let value = js::to_number(run.at("time"));
        if value.is_nan() { 0.0 } else { value }
    };
    matching.sort_by(|a, b| time(b).partial_cmp(&time(a)).unwrap_or(std::cmp::Ordering::Equal));
    let mut keep = |name: &Value| {
        if let Some(name) = name.as_str().filter(|name| !name.is_empty() && !BRIDGE_TOOL_NAMES.contains(name)) {
            pinned.insert(name.to_owned());
        }
    };
    for prior in matching.into_iter().take(cap) {
        for name in prior.list("usedTools") {
            keep(name);
        }
        for step in prior.list("steps") {
            keep(step.at("name"));
        }
        for name in steps_of(prior.text("id").unwrap_or_default()) {
            keep(&Value::String(name));
        }
    }
    pinned
}
