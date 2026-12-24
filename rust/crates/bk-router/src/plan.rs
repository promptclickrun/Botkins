//! The plan for a turn: what the decision model scored, the tier the work needs, and the pattern
//! (Single, Cascade or Critique) the level's table picks.
//!
//! Follows router.mjs (`ROUTER_QUESTIONS`, `scoresOf`, `requiredTier`, `ruleInputs`, `ruleMatches`,
//! `orchestrate`, `effortFor`, `switchCost`, `switchPays`, `routeStep`, `finishStep`).

use bk_base::{Json, JsonMut, Map, Value, js, json, json::number, now_ms};
use bk_models::pricing::{Pricer, rates_for};
use bk_state::Run;

use crate::policy::{self, EFFORT_ORDER, MAX_DEPTH, ROLES, rank, rank_or_balanced, workflow_depth_of};

/// The most handoffs a turn's route keeps (`run.route`).
pub const MAX_ROUTE: usize = 24;
const MAX_MESSAGE: usize = 4000;
const MAX_LINE: usize = 500;
/// The recent lines a decision or a worker reads.
pub const MAX_RECENT: usize = 4;

/// `text.replace(/\s+/g, " ").trim()` cut to `max` units with an ellipsis.
pub fn clip(text: &Value, max: usize) -> String {
    let Some(text) = text.as_str() else { return String::new() };
    let one = js::one_line(text);
    if js::len(&one) > max { format!("{}…", js::head(&one, max.saturating_sub(1))) } else { one }
}

/// A text cut to `max` units with an ellipsis; no white space is changed.
pub fn clip_block(text: &str, max: usize) -> String {
    if js::len(text) > max { format!("{}…", js::head(text, max.saturating_sub(1))) } else { text.to_owned() }
}

/// The bounded state a router decision reads: the level, the new message, a few recent lines and
/// what is attached. `recent` is a list of `{ from, text }`.
pub fn router_state(level: &str, message: &str, recent: &[Value], attachments: usize, project: Option<&str>) -> Value {
    let mut out = Map::new();
    out.put("level", level);
    if let Some(project) = project.filter(|project| !project.is_empty()) {
        out.put("project", clip(&Value::from(project), 120));
    }
    let start = recent.len().saturating_sub(MAX_RECENT);
    out.put(
        "recent",
        recent[start..].iter().map(|line| json!({"from": clip(line.at("from"), 40), "text": clip(line.at("text"), MAX_LINE)})).collect::<Vec<_>>(),
    );
    out.put("message", clip(&Value::from(message), MAX_MESSAGE));
    if attachments > 0 {
        out.put("attachments", attachments);
    }
    Value::Object(out)
}

/// The questions one routed turn asks, in one forward pass.
pub fn router_questions() -> Value {
    json!({
        "tier": {
            "type": "choice",
            "instructions": "Which capability tier best matches `message` (the right quality tier for the work, not the cheapest possible), given the recent conversation?",
            "criteria": {
                "fast": "Trivial replies, acknowledgements, short lookups, status checks, or simple formatting.",
                "balanced": "Routine single-file edits, straightforward tasks, moderate Q&A, or standard operations.",
                "frontier": "Multi-file engineering, UI/UX design or redesigns, architecture/planning, deep debugging, thorough PR/security reviews, or complex high-stakes work.",
            },
        },
        "domain": {
            "type": "choice",
            "optional": true,
            "instructions": "Which primary task domain best describes `message`?",
            "criteria": {
                "frontend": "UI/UX design, frontend visuals, mockups, CSS/layout polish, visual hierarchy, or creative/writing work.",
                "architecture": "System architecture, cross-layer product design, RFCs, or long-horizon technical planning.",
                "debug_review": "Debugging, root-cause investigation, PR/code review, security audits, or backend/CLI/API wiring.",
                "general": "Everyday Q&A, operations, status checks, reminders, or simple edits.",
            },
        },
        "reasoning": {"type": "noul", "instructions": "Does `message` require deep multi-step reasoning, trade-off analysis, or architectural design?"},
        "code": {"type": "noul", "instructions": "Does `message` involve writing, changing, designing, or reviewing code or UI?"},
        "debugging": {"type": "noul", "instructions": "Does `message` involve root-cause debugging, diagnosing subtle bugs, or auditing edge cases?"},
        "tools": {"type": "noul", "instructions": "Will `message` need several tool calls or actions (files, shell, browser, apps)?"},
        "complexity": {"type": "noul", "instructions": "Is `message` complex, multi-file, or high-stakes enough to benefit from a frontier model, escalation, or independent second-opinion review?"},
        "scopeShift": {"type": "noul", "optional": true, "instructions": "Compared to `recent`, has `message` shifted into significantly harder, broader, or different-domain work (such as moving from casual chat into coding, debugging, UI redesign, or architecture)?"},
        "verifiable": {"type": "noul", "optional": true, "instructions": "Will `message` lead to code or file changes whose correctness can be checked (tests, a build, a type check, a reproducible result)?"},
    })
}

/// `Math.round((Number(p) || 0) * 1000) / 1000`.
fn rounded(value: &Value) -> Value {
    let number_of = js::to_number(value);
    let p = if number_of.is_nan() { 0.0 } else { number_of };
    number(js::round(p * 1000.0) / 1000.0)
}

/// The scores a decision gave, rounded: `{ tier, tierP, domain, domainP, reasoning, code, debugging,
/// tools, complexity, scopeShift }`. `answers` is the decision's answers as JSON.
pub fn scores_of(answers: &Value) -> Value {
    let tier = answers.at("tier");
    let domain = answers.at("domain");
    let mut out = Map::new();
    out.put("tier", if tier.at("choice").is_null() { Value::from("balanced") } else { tier.at("choice").clone() });
    let probabilities = tier.at("probabilities");
    out.put("tierP", json!({"fast": rounded(probabilities.at("fast")), "balanced": rounded(probabilities.at("balanced")), "frontier": rounded(probabilities.at("frontier"))}));
    if bk_base::json::truthy(domain) {
        let chosen = domain.text("choice").filter(|choice| crate::pool::ROUTER_DOMAINS.contains(choice)).unwrap_or("general");
        out.put("domain", chosen);
        let p = domain.at("probabilities");
        out.put(
            "domainP",
            json!({"frontend": rounded(p.at("frontend")), "architecture": rounded(p.at("architecture")), "debug_review": rounded(p.at("debug_review")), "general": rounded(p.at("general"))}),
        );
    }
    for key in ["reasoning", "code", "debugging", "tools", "complexity"] {
        out.put(key, rounded(answers.at(key).at("p")));
    }
    if answers.has("verifiable") {
        out.put("verifiable", rounded(answers.at("verifiable").at("p")));
    }
    if answers.has("scopeShift") {
        out.put("scopeShift", rounded(answers.at("scopeShift").at("p")));
    }
    Value::Object(out)
}

/// A score, 0 when it isn't there (`scores?.key ?? 0`).
pub fn score(scores: &Value, key: &str) -> f64 {
    let value = scores.at(key);
    if value.is_null() { 0.0 } else { js::to_number(value) }
}

/// How hard work is, for Critique: complexity, or code or debugging that needs real reasoning.
pub fn hardness(scores: &Value) -> f64 {
    score(scores, "complexity").max(score(scores, "code").max(score(scores, "debugging")).min(score(scores, "reasoning") + 0.2))
}

/// True for a clear `fast` operational command with no code, debugging or deep reasoning demand.
pub fn is_trivial_fast(scores: &Value) -> bool {
    scores.text("tier") == Some("fast")
        && score(scores.at("tierP"), "fast") >= 0.5
        && score(scores, "code") < 0.2
        && score(scores, "debugging") < 0.2
        && score(scores, "reasoning") < 0.4
}

/// The tier a turn needs at a level, from its scores. `bar` is the level's table, or the one given.
pub fn required_tier(scores: &Value, level: &str, bar: Option<&Value>) -> String {
    let bar = bar.unwrap_or_else(|| policy::table(level));
    if scores.is_null() {
        return bar.text("parent").unwrap_or("balanced").to_owned();
    }
    let p = scores.at("tierP");
    let frontier = score(p, "frontier");
    let hard = score(scores, "reasoning").max(score(scores, "debugging")).max(score(scores, "complexity"));
    let code_hard = score(scores, "code") >= 0.45 && hard >= 0.4;
    let at = |key: &str, default: f64| bar.number(key).unwrap_or(default);
    let hard_frontier = if level == "lite" { frontier >= 0.35 && hard >= at("hardFrontierAt", 0.9) } else { hard >= at("hardFrontierAt", 0.75) };
    if !is_trivial_fast(scores) && (frontier >= at("frontierAt", f64::NAN) || hard_frontier || (level == "ultra" && code_hard)) {
        return "frontier".into();
    }
    if frontier + score(p, "balanced") >= at("balancedAt", f64::NAN) || hard >= at("hardBalancedAt", 0.5) || score(scores, "code") >= 0.45 {
        return "balanced".into();
    }
    "fast".into()
}

/// Whether a turn's scores indicate hard reasoning, debugging or complexity warranting higher effort.
pub fn is_hard_turn(scores: &Value) -> bool {
    !is_trivial_fast(scores) && (score(scores, "reasoning") >= 0.45 || score(scores, "debugging") >= 0.45 || score(scores, "complexity") >= 0.5)
}

/// The bar a dim must clear for a rule input to be true.
const INPUT_BAR: f64 = 0.5;

/// The rule inputs of a turn, from its decision scores: `verifiable` (the decision model's own
/// answer when it gave one, else tools and code or debugging both at the bar), `long` (tools and
/// complexity at the bar) and `trivial`; and `source`, which says which were answered by the
/// decision model (`recorded`) and which were rebuilt here (`derived`).
pub fn rule_inputs(scores: &Value) -> Value {
    if scores.is_null() {
        return json!({"verifiable": false, "long": false, "trivial": false, "source": {"verifiable": "derived", "long": "derived"}});
    }
    let tools = score(scores, "tools");
    let recorded = scores.number("verifiable").is_some_and(f64::is_finite);
    json!({
        "verifiable": if recorded { score(scores, "verifiable") >= INPUT_BAR } else { tools >= INPUT_BAR && score(scores, "code").max(score(scores, "debugging")) >= INPUT_BAR },
        "long": tools >= INPUT_BAR && score(scores, "complexity") >= INPUT_BAR,
        "trivial": is_trivial_fast(scores),
        "source": {"verifiable": if recorded { "recorded" } else { "derived" }, "long": "derived"},
    })
}

/// Whether one rule's `when` matches a turn. An empty `when` always matches.
pub fn rule_matches(when: &Value, scores: &Value, inputs: &Value, required: &str, parent_tier: &str) -> bool {
    if when.is_null() || !bk_base::json::truthy(when) {
        return true;
    }
    for key in ["verifiable", "long", "trivial"] {
        if when.has(key) && inputs.at(key) != when.at(key) {
            return false;
        }
    }
    if when.has("needsAboveRoot") && (rank_or_balanced(required) > rank_or_balanced(parent_tier)) != when.yes("needsAboveRoot") {
        return false;
    }
    if when.has("needsAboveRoot") && !when.at("needsAboveRoot").is_boolean() && when.at("needsAboveRoot").is_null() {
        return false;
    }
    if let Some(below) = when.get("rootBelow") {
        let bar = below.as_str().and_then(rank);
        match bar {
            Some(bar) if rank_or_balanced(parent_tier) < bar => {}
            _ => return false,
        }
    }
    if let Some(minimum) = when.get("minRequired") {
        match minimum.as_str().and_then(rank) {
            Some(bar) if rank_or_balanced(required) >= bar => {}
            _ => return false,
        }
    }
    if let Some(dims) = when.at("min").as_object() {
        for (dim, bar) in dims {
            let value = if dim == "hardness" { hardness(scores) } else { score(scores, dim) };
            if !matches!(value.partial_cmp(&js::to_number(bar)), Some(std::cmp::Ordering::Greater | std::cmp::Ordering::Equal)) {
                return false;
            }
        }
    }
    true
}

/// Every role's effort lists for a rule: the rule's own overrides on top of the level's table.
pub fn roles_efforts(table: &Value, rule: &Value) -> Value {
    let mut out = Map::new();
    for role in ROLES {
        let mut row = table.at("efforts").at(role).as_object().cloned().unwrap_or_default();
        if let Some(own) = rule.at("efforts").at(role).as_object() {
            for (key, value) in own {
                row.insert(key.clone(), value.clone());
            }
        }
        out.insert(role.into(), Value::Object(row));
    }
    Value::Object(out)
}

/// Orchestrate: the plan for a turn from the level's ordered rule table. The first matching rule
/// wins and gives `{ required, policyVersion, root, rootSet?, efforts, pattern, reason, rule,
/// critics, gap, switchGainUsd? }`. No scores (the decision call failed) is Single under the
/// table's catch-all rule. `depth` at the level's `maxWorkflowDepth` or more keeps it Single and
/// says what it wanted in `limit` and `wanted`.
pub fn orchestrate(scores: &Value, level: &str, parent_tier: &str, depth: i64, own: Option<&Value>) -> Value {
    let table = own.unwrap_or_else(|| policy::table(level));
    let required = required_tier(scores, level, Some(table));
    let rules = table.list("rules");
    let last = rules.last().cloned().unwrap_or_default();
    let plan = |rule: &Value| {
        let mut out = Map::new();
        let root = if let Some(root) = rule.at("root").as_str().filter(|root| !root.is_empty()) {
            root.to_owned()
        } else if rank(parent_tier).is_some() {
            parent_tier.to_owned()
        } else {
            table.text("parent").unwrap_or("balanced").to_owned()
        };
        out.put("root", root);
        if rule.filled("root").is_some() {
            out.put("rootSet", true);
        }
        out.put("efforts", roles_efforts(table, rule));
        out
    };
    let mut base = Map::new();
    base.put("required", required.clone());
    base.put("policyVersion", table.at("version").clone());
    if scores.is_null() {
        base.extend(plan(&last));
        base.put("pattern", "single");
        base.put("reason", "no-scores");
        base.put("rule", last.at("id").clone());
        base.put("critics", 0);
        return Value::Object(base);
    }
    let inputs = rule_inputs(scores);
    let rule = rules.iter().find(|rule| rule_matches(rule.at("when"), scores, &inputs, &required, parent_tier)).unwrap_or(&last).clone();
    base.extend(plan(&rule));
    let pattern = rule.text("pattern").unwrap_or("single").to_owned();
    let critics = if pattern == "critique" { rule.at("critics").clone() } else { Value::from(0) };
    let above = rank_or_balanced(&required) > rank_or_balanced(parent_tier);
    let reason = if pattern == "critique" {
        "hard-work".to_owned()
    } else if pattern == "cascade" {
        format!("needs-{required}")
    } else if above && !(inputs.yes("verifiable") && inputs.yes("long")) {
        "short-or-unverifiable".to_owned()
    } else {
        "parent-fits".to_owned()
    };
    let gap = rank_or_balanced(&required) as i64 - rank_or_balanced(parent_tier) as i64;
    let mut chosen = base;
    chosen.put("pattern", pattern.clone());
    chosen.put("reason", reason);
    chosen.put("rule", rule.at("id").clone());
    chosen.put("critics", critics);
    chosen.put("gap", gap);
    if rule.number("switchGainUsd").is_some_and(f64::is_finite) {
        chosen.put("switchGainUsd", rule.at("switchGainUsd").clone());
    }
    if pattern != "single" && depth >= workflow_depth_of(table) {
        chosen.put("pattern", "single");
        chosen.put("critics", 0);
        chosen.put("limit", "depth");
        chosen.put("wanted", pattern);
    }
    Value::Object(chosen)
}

/// Critics for a Critique a dispatch asked for by name: the level's own Critique rule's count, else
/// 2 (Lite has none).
pub fn forced_critics(level: &str) -> Value {
    policy::table(level)
        .list("rules")
        .iter()
        .find(|rule| rule.text("pattern") == Some("critique"))
        .map_or_else(|| Value::from(2), |rule| rule.at("critics").clone())
}

/// The reasoning effort to ask of a model for a role at a level: the first the model offers from the
/// list for that role (the chosen rule's `efforts` when given, else the level's), else none (a
/// model with no levels gets none).
pub fn effort_for(level: &str, offered: &Value, hard: bool, role: &str, efforts: Option<&Value>) -> Option<String> {
    let offers = offered.at("efforts").as_array().filter(|list| !list.is_empty())?;
    let table = efforts.unwrap_or_else(|| policy::table(level).at("efforts"));
    let row = if table.at(role).is_null() { table.at("parent") } else { table.at(role) };
    row.list(if hard { "high" } else { "low" }).iter().find(|effort| offers.contains(effort)).and_then(Value::as_str).map(str::to_owned)
}

/// How far up the effort order a level is; below the lowest is -1.
pub fn effort_rank(effort: Option<&str>) -> i64 {
    effort.and_then(|effort| EFFORT_ORDER.iter().position(|known| *known == effort)).map_or(-1, |at| at as i64)
}

/// The switch cost of moving a chat's root from `current` to `next`: the context the chat has now,
/// re-billed on the new model at its fresh input price, less what the same context costs as a cache
/// read on the current model. `{ usd, tokens, priced }`; `usd` is null when either model has no price.
pub fn switch_cost(current: &Value, next: &Value, context_tokens: &Value, price: &Pricer) -> Value {
    let tokens = {
        let counted = js::to_number(context_tokens);
        let counted = if counted.is_nan() { 0.0 } else { counted };
        js::round(counted).max(0.0)
    };
    let rate = |choice: &Value, key: &str| -> Option<f64> {
        let model = choice.filled("model")?;
        let found = price.lookup(model, None)?;
        let rates = rates_for(&found.rate, None, tokens);
        let value = if key == "input" { rates.input } else { rates.cache_read };
        value.is_finite().then_some(value)
    };
    let fresh = rate(next, "input");
    let cached = rate(current, "cacheRead").or_else(|| rate(current, "input"));
    match (fresh, cached) {
        (Some(fresh), Some(cached)) => {
            json!({"usd": number(js::round((tokens * (fresh - cached)).max(0.0) * 1e6) / 1e6), "tokens": number(tokens), "priced": true})
        }
        _ => json!({"usd": null, "tokens": number(tokens), "priced": false}),
    }
}

/// What moving the root `gap` tiers is worth (USD): the tier gap times the level's
/// `keep.switchGainUsd` (a rule's own first). A gap of 0 or less is worth nothing.
pub fn expected_gain(gap: f64, table: &Value, rule: &Value) -> f64 {
    if gap.is_nan() || gap <= 0.0 {
        return 0.0;
    }
    let weight = rule.number("switchGainUsd").filter(|weight| weight.is_finite()).or_else(|| policy::keep_of(table).number("switchGainUsd")).unwrap_or(0.0);
    js::round(gap * weight * 1e6) / 1e6
}

/// Whether a non-boundary turn should move its root to a higher tier: only when the expected gain
/// beats the switch cost. With a model unpriced, it moves only while the context is small. Gives
/// `{ switch, gain, cost, tokens, priced }`.
pub fn switch_pays(gap: f64, current: &Value, next: &Value, context_tokens: &Value, table: &Value, rule: &Value, price: &Pricer) -> Value {
    let cost = switch_cost(current, next, context_tokens, price);
    let gain = expected_gain(gap, table, rule);
    let tokens = cost.number("tokens").unwrap_or(0.0);
    let priced = cost.yes("priced");
    let ok =
        gain > 0.0 && if priced { gain > cost.number("usd").unwrap_or(0.0) } else { tokens <= policy::keep_of(table).number("unpricedContext").unwrap_or(0.0) };
    json!({"switch": ok, "gain": number(gain), "cost": cost.at("usd").clone(), "tokens": number(tokens), "priced": priced})
}

// ── The turn's route ──────────────────────────────────────────────────────────────────────────────

/// A handoff of a turn's route, found again by its id and the time it began.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Step {
    pub id: String,
    pub started: i64,
}

/// Adds one handoff to a turn's route (`run.route`), which the chat draws as a divider and the
/// route inspector lists. Older handoffs past [`MAX_ROUTE`] are not kept.
pub fn route_step(run: &mut Run, step: Value) -> Step {
    let route = run.extra.list_mut("route");
    let kind = step.text("kind").map(str::to_owned).unwrap_or_else(|| "undefined".into());
    let started = now_ms();
    let mut entry = Map::new();
    let id = format!("{kind}-{}", route.len() + 1);
    entry.put("id", id.clone());
    entry.put("started", started);
    entry.put("status", "running");
    if let Some(fields) = step.as_object() {
        for (key, value) in fields {
            entry.insert(key.clone(), value.clone());
        }
    }
    let at = Step { id: entry.at("id").as_str().unwrap_or(&id).to_owned(), started: entry.at("started").as_i64().unwrap_or(started) };
    route.push(Value::Object(entry));
    if route.len() > MAX_ROUTE {
        let extra = route.len() - MAX_ROUTE;
        route.drain(..extra);
    }
    at
}

fn find_step<'a>(run: &'a mut Run, step: &Step) -> Option<&'a mut Value> {
    run.extra
        .get_mut("route")?
        .as_array_mut()?
        .iter_mut()
        .rev()
        .find(|each| each.text("id") == Some(step.id.as_str()) && each.whole("started") == Some(step.started))
}

/// Ends a handoff with what its result said: status, end, tokens, ids. Gives whether it did. A step
/// the turn's end already closed (Stop, an error, a restart) is left as it was.
pub fn finish_step(run: &mut Run, step: &Step, fields: Value) -> bool {
    let Some(found) = find_step(run, step) else { return false };
    if found.text("status") != Some("running") {
        return false;
    }
    found.put("finished", now_ms());
    for (key, value) in fields.as_object().into_iter().flatten() {
        found.put(key, value.clone());
    }
    true
}

/// Changes a step that is still there, whatever its status.
pub fn change_step(run: &mut Run, step: &Step, change: impl FnOnce(&mut Value)) {
    if let Some(found) = find_step(run, step) {
        change(found);
    }
}

/// How a worker's handoff ended, from its subagent record: done, stopped (cancelled or cut off), or failed.
pub fn settled(done: &Value) -> &'static str {
    match done.text("status") {
        Some("Done") => "done",
        Some("Stopped") => "stopped",
        _ => "failed",
    }
}

/// A rank as a depth guard needs it.
pub fn depth_limit() -> i64 {
    MAX_DEPTH
}

/// Notes on the turn's last decision step which model it chose.
pub fn change_last_decision(run: &mut Run, fields: &Value) {
    let Some(step) =
        run.extra.get_mut("route").and_then(Value::as_array_mut).and_then(|route| route.iter_mut().rev().find(|step| step.text("kind") == Some("decision")))
    else {
        return;
    };
    for (key, value) in fields.as_object().into_iter().flatten() {
        step.put(key, value.clone());
    }
}
