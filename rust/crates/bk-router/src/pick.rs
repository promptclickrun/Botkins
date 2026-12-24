//! Which pool model runs what: the candidates of a tier, the best of them, reviewers and critics from
//! other vendors, the sticky parent of a chat and the model a router choice stands for without asking.
//!
//! Follows router.mjs (`candidates`, `pick`, `reviewers`, `crossFamilyCritics`, `stickyBreak`,
//! `fallbackChoice`, `routerContextWindow`, `selectionOf`, `route`) and `decisionOnly` of orchestration.mjs.

use std::sync::Arc;

use bk_base::{Json, Map, Value, js, json};
use bk_models::{
    details::meter_limit,
    failover::{Needs, capability_parity, turn_needs},
    pricing::{Billing, BillingFacts, Pricer, Request, billing_of, pricer},
};
use parking_lot::Mutex;

use crate::{
    plan::required_tier,
    policy::{self, rank_or_balanced, tier_of_rank},
    pool::{has_role, infer_tier, model_family, pool_key},
};

/// What the router asks of the rest of the host about a provider or a model. The defaults are a host
/// where everything is switched on, nothing is held and nothing fails.
pub trait Seams: Send + Sync {
    /// The provider with this id (`{ id, capabilities, ... }`), or none when there is no such provider.
    fn provider(&self, id: &str) -> Option<Value> {
        Some(json!({"id": id}))
    }
    /// The provider a model with no provider of its own runs on.
    fn default_provider(&self) -> Option<String> {
        None
    }
    /// Whether the person has this provider switched on. A caller that holds the workspace state passes
    /// its `settings`, and the answer comes from them: the state is never read again. Without them the
    /// answer is the current one.
    fn is_enabled(&self, _provider: &Value, _settings: Option<&Value>) -> bool {
        true
    }
    /// What holds this model now (`{ kind, until }`: a quota or a sign-out), when something does.
    fn held(&self, _provider: &str, _model: &str) -> Option<Value> {
        None
    }
    /// Whether a quota or a sign-out holds this model now.
    fn held_for(&self, provider: &str, model: &str) -> bool {
        self.held(provider, model).is_some()
    }
    /// The connection of a decision model's provider (`baseUrl`, headers, key), when it has one. A caller
    /// that holds the workspace state passes its `settings`: the state is never read again.
    fn decision_connection(&self, _provider: &str, _settings: Option<&Value>) -> Option<Value> {
        None
    }
    /// A model's outcome is noted for its health: whether its request went well.
    fn record(&self, _provider: &str, _model: &str, _ok: bool) {}
    /// Whether this model failed lately, too often to be asked first.
    fn unhealthy(&self, _provider: &str, _model: &str) -> bool {
        false
    }
    /// How often this model failed lately, 0 to 1.
    fn failure_rate(&self, _provider: &str, _model: &str) -> f64 {
        0.0
    }
}

/// The seams of a host with nothing held or switched off.
#[derive(Clone, Copy, Debug, Default)]
pub struct Open;

impl Seams for Open {}

/// What the router looks at to pick: the catalog, the host's seams and the price list. `skipped`
/// notes each pool model a pick left out, by key and why, for the trace. `settings` are those of a
/// caller that holds the workspace state while it picks; every other pick leaves them out.
pub struct Env<'a> {
    pub catalog: &'a [Value],
    pub seams: &'a dyn Seams,
    pub settings: Option<&'a Value>,
    pub price: Arc<Pricer>,
    pub skipped: Mutex<Vec<(String, &'static str)>>,
}

impl<'a> Env<'a> {
    pub fn new(catalog: &'a [Value], seams: &'a dyn Seams) -> Self {
        Self { catalog, seams, settings: None, price: pricer(), skipped: Mutex::new(Vec::new()) }
    }

    /// The pick of a caller that holds the workspace state, with the settings it holds.
    pub fn held(catalog: &'a [Value], seams: &'a dyn Seams, settings: &'a Value) -> Self {
        Self { settings: Some(settings), ..Self::new(catalog, seams) }
    }

    fn skip(&self, key: String, why: &'static str) {
        let mut skipped = self.skipped.lock();
        match skipped.iter_mut().find(|(each, _)| *each == key) {
            Some(found) => found.1 = why,
            None => skipped.push((key, why)),
        }
    }

    /// The pool models a pick left out, as `healthSkipped` shows them.
    pub fn skipped_keys(&self) -> Vec<String> {
        self.skipped.lock().iter().map(|(key, _)| key.clone()).collect()
    }
}

/// A pool model that can run now, with what ranks it.
#[derive(Clone, Debug)]
pub struct Candidate {
    pub entry: Value,
    pub offered: Value,
    pub provider: Value,
    pub billing: Billing,
    /// The list price of a round number of tokens, none when unpriced.
    pub price: Option<f64>,
    /// Its place in the person's pool.
    pub order: usize,
    /// The tier it was picked for.
    pub tier: String,
    /// The vendor family, where the pick looked at it.
    pub family: Option<String>,
}

/// What a model that only decides can't be: a chat's model.
pub fn decision_only(row: &Value) -> bool {
    if row.text("api") == Some("decisions") {
        return true;
    }
    let id = [row.at("id"), row.at("model")].into_iter().find(|value| !value.is_null()).map(js::string).unwrap_or_default();
    id.to_ascii_lowercase().contains("decision")
}

/// The catalog row of a pool entry.
pub fn offered_of<'a>(catalog: &'a [Value], entry: &Value) -> Option<&'a Value> {
    let source = entry.text("source").filter(|source| !source.is_empty());
    catalog.iter().find(|row| {
        row.at("id") == entry.at("model")
            && row.at("provider") == entry.at("provider")
            && source.is_none_or(|source| row.text("source").is_none_or(|own| own.is_empty() || own == source))
    })
}

fn no_needs() -> Needs {
    turn_needs(&[], &[], None, &Value::Null)
}

fn model_of(entry: &Value) -> &str {
    entry.text("model").unwrap_or_default()
}

fn provider_of(entry: &Value) -> &str {
    entry.text("provider").unwrap_or_default()
}

fn too_small(offered: &Value, min_context: f64) -> bool {
    min_context > 0.0 && meter_limit(offered).is_some_and(|limit| limit.is_finite() && limit > 0.0 && limit < min_context)
}

/// The pool models that can run now for a tier, ranked for the job: in the catalog and available,
/// their provider on, not held, not failing, able to do what the turn uses and large enough for
/// `min_context` tokens. List price first, then the person's pool order; `preferPlan` puts plan,
/// local and credit models before pay-per-token ones.
pub fn candidates(router: &Value, tier: &str, env: &Env, needs: Option<&Needs>, exclude: &[&Value], min_context: f64) -> Vec<Candidate> {
    let skip: Vec<String> = exclude.iter().map(|entry| pool_key(entry)).collect();
    let fallback = no_needs();
    let needs = needs.unwrap_or(&fallback);
    let mut out = Vec::new();
    for (order, entry) in router.list("pool").iter().enumerate() {
        if !has_role(entry, tier) || skip.contains(&pool_key(entry)) {
            continue;
        }
        let Some(offered) = offered_of(env.catalog, entry) else { continue };
        if offered.no("available") || decision_only(offered) {
            continue;
        }
        let Some(provider) = env.seams.provider(provider_of(entry)) else { continue };
        if provider.text("id") != entry.text("provider") || !env.seams.is_enabled(&provider, env.settings) {
            continue;
        }
        if env.seams.held_for(provider_of(entry), model_of(entry)) {
            env.skip(pool_key(entry), "held");
            continue;
        }
        if env.seams.unhealthy(provider_of(entry), model_of(entry)) {
            env.skip(pool_key(entry), "error-rate");
            continue;
        }
        if !capability_parity(needs, offered, &provider).ok || too_small(offered, min_context) {
            continue;
        }
        let cost = env.price.cost(&Request { model: model_of(entry).to_owned(), input: 1_000_000.0, output: 100_000.0, ..Request::default() });
        out.push(Candidate {
            entry: entry.clone(),
            offered: offered.clone(),
            provider,
            billing: billing_of(BillingFacts { provider: entry.text("provider"), ..BillingFacts::default() }),
            price: cost.filter(|cost| cost.is_finite()),
            order,
            tier: tier.to_owned(),
            family: None,
        });
    }
    let prefer_plan = router.yes("preferPlan") || router.truthy("preferPlan");
    let paid = |c: &Candidate| i32::from(!matches!(c.billing, Billing::Plan | Billing::Local | Billing::Credits));
    out.sort_by(|a, b| {
        if prefer_plan {
            let by = paid(a) - paid(b);
            if by != 0 {
                return by.cmp(&0);
            }
        }
        let gap = a.price.unwrap_or(f64::INFINITY) - b.price.unwrap_or(f64::INFINITY);
        if gap != 0.0 && !gap.is_nan() {
            return if gap < 0.0 { std::cmp::Ordering::Less } else { std::cmp::Ordering::Greater };
        }
        a.order.cmp(&b.order)
    });
    out
}

/// What each tier can run now, and the tier the work needs.
pub fn route(scores: &Value, level: &str, router: &Value, env: &Env, needs: Option<&Needs>, min_context: f64, exclude: &[&Value]) -> Value {
    let required = required_tier(scores, level, None);
    let mut eligible = Map::new();
    for tier in policy::TIERS {
        let list = candidates(router, tier, env, needs, exclude, min_context);
        eligible.insert(tier.to_owned(), Value::Array(list.into_iter().map(|c| c.entry).collect()));
    }
    json!({"required": required, "eligible": eligible})
}

/// Conservative context window for the virtual Router entry: the smallest known limit among the pool's models.
pub fn router_context_window(router: &Value, catalog: &[Value]) -> Option<f64> {
    router
        .list("pool")
        .iter()
        .filter_map(|entry| {
            let source = entry.text("source").filter(|source| !source.is_empty());
            let offered = catalog.iter().find(|row| {
                row.at("id") == entry.at("model")
                    && row.at("provider") == entry.at("provider")
                    && source.is_none_or(|source| row.text("source") == Some(source))
            })?;
            meter_limit(offered).filter(|limit| limit.is_finite() && *limit > 0.0)
        })
        .reduce(f64::min)
}

/// The best candidate for a tier, stepping up then down through the tiers when that one has none.
pub fn pick(router: &Value, tier: &str, env: &Env, needs: Option<&Needs>, exclude: &[&Value], min_context: f64) -> Option<Candidate> {
    let rank = rank_or_balanced(tier);
    let order: Vec<usize> = std::iter::once(rank).chain((0..3).filter(|r| *r > rank)).chain((0..3).filter(|r| *r < rank).rev()).collect();
    for r in order {
        let name = tier_of_rank(r);
        if let Some(mut found) = candidates(router, name, env, needs, exclude, min_context).into_iter().next() {
            found.tier = name.to_owned();
            return Some(found);
        }
    }
    None
}

fn strong_enough(c: &Candidate, tier: &str) -> bool {
    tier == "reviewer" || infer_tier(&c.offered_or_entry()) != "fast"
}

impl Candidate {
    fn offered_or_entry(&self) -> Value {
        if self.offered.is_null() { self.entry.clone() } else { self.offered.clone() }
    }
}

/// Up to `count` reviewers on different providers from each other and from `drafter`: reviewer tier
/// first, then frontier, then balanced. Never a model that reads as fast unless it was given the
/// reviewer role.
pub fn reviewers(router: &Value, env: &Env, drafter: Option<&Candidate>, count: usize, needs: Option<&Needs>) -> Vec<Candidate> {
    let mut out: Vec<Candidate> = Vec::new();
    let mut used: Vec<String> = vec![drafter.map(|d| provider_of(&d.entry).to_owned()).unwrap_or_default()];
    let drafter_entry = drafter.map(|d| &d.entry);
    let taken = |out: &[Candidate], c: &Candidate| {
        out.iter().any(|o| pool_key(&o.entry) == pool_key(&c.entry)) || drafter_entry.is_some_and(|entry| pool_key(&c.entry) == pool_key(entry))
    };
    let excluded: Vec<&Value> = drafter_entry.into_iter().collect();
    for tier in ["reviewer", "frontier", "balanced"] {
        for c in candidates(router, tier, env, needs, &excluded, 0.0) {
            if out.len() >= count {
                return out;
            }
            if !strong_enough(&c, tier) || used.iter().any(|p| p == provider_of(&c.entry)) || taken(&out, &c) {
                continue;
            }
            used.push(provider_of(&c.entry).to_owned());
            out.push(Candidate { tier: tier.to_owned(), ..c });
        }
    }
    // Too few providers: diverse models on a provider already used will do.
    for tier in ["reviewer", "frontier", "balanced"] {
        let mut skip: Vec<&Value> = excluded.clone();
        let held: Vec<Value> = out.iter().map(|o| o.entry.clone()).collect();
        skip.extend(held.iter());
        for c in candidates(router, tier, env, needs, &skip, 0.0) {
            if out.len() >= count {
                return out;
            }
            if !strong_enough(&c, tier) || taken(&out, &c) {
                continue;
            }
            out.push(Candidate { tier: tier.to_owned(), ..c });
        }
    }
    out
}

fn family_of(c: &Candidate) -> String {
    let mut model = match &c.offered {
        Value::Object(fields) => fields.clone(),
        _ => Map::new(),
    };
    model.insert("provider".into(), c.entry.at("provider").clone());
    model.insert("model".into(), c.entry.at("model").clone());
    model_family(&Value::Object(model))
}

/// Up to `count` critics for a root, each from another vendor than the root (never the same vendor
/// on another host), and from different vendors from each other first. Reviewer tier first, then
/// frontier, then balanced; never a fast model unless it was given the reviewer role.
pub fn cross_family_critics(
    router: &Value,
    env: &Env,
    root_entry: Option<&Value>,
    root_offered: Option<&Value>,
    count: usize,
    needs: Option<&Needs>,
) -> Vec<Candidate> {
    let root_family = root_entry.filter(|entry| entry.filled("model").is_some()).map(|entry| {
        let mut model = match root_offered {
            Some(Value::Object(fields)) => fields.clone(),
            _ => Map::new(),
        };
        model.insert("provider".into(), entry.at("provider").clone());
        model.insert("model".into(), entry.at("model").clone());
        model_family(&Value::Object(model))
    });
    let mut out: Vec<Candidate> = Vec::new();
    let mut families: Vec<String> = Vec::new();
    for diverse in [true, false] {
        for tier in ["reviewer", "frontier", "balanced"] {
            for c in candidates(router, tier, env, needs, &[], 0.0) {
                if out.len() >= count {
                    return out;
                }
                let family = family_of(&c);
                if !strong_enough(&c, tier) || Some(&family) == root_family.as_ref() || out.iter().any(|o| pool_key(&o.entry) == pool_key(&c.entry)) {
                    continue;
                }
                if diverse && families.contains(&family) {
                    continue;
                }
                families.push(family.clone());
                out.push(Candidate { tier: tier.to_owned(), family: Some(family), ..c });
            }
        }
    }
    out
}

/// A selection from a candidate, with a reasoning effort when its model offers one.
pub fn selection_of(candidate: &Candidate, effort: Option<&str>) -> Value {
    let entry = &candidate.entry;
    let mut out = Map::new();
    out.insert("model".into(), entry.at("model").clone());
    out.insert("provider".into(), entry.at("provider").clone());
    if let Some(source) = entry.filled("source") {
        out.insert("source".into(), source.into());
    }
    if let Some(effort) = effort.filter(|effort| !effort.is_empty()) {
        out.insert("reasoningEffort".into(), effort.into());
    }
    Value::Object(out)
}

/// What a holder (a chat, or a member of a group) keeps of its sticky parent: the model's record
/// (`{ choice, tier, level, domain, boundary, at, last }`), where its cache boundary is now, and
/// whether its session was restarted.
#[derive(Clone, Copy)]
pub struct Holder<'a> {
    pub sticky: &'a Value,
    pub boundary: i64,
    pub restart: bool,
}

/// Whether a holder's sticky binding still holds for `level`: kept across turns, it changes only at a
/// hard boundary. Gives why it doesn't, or none when it holds.
pub fn sticky_break(holder: Holder, level: &str, router: &Value, env: &Env, needs: Option<&Needs>, min_context: f64) -> Option<&'static str> {
    let sticky = holder.sticky;
    let choice = sticky.at("choice");
    let (provider_id, model_id) = (provider_of(choice), model_of(choice));
    if choice.filled("model").is_none() {
        return Some("new");
    }
    if sticky.text("level") != Some(level) {
        return Some("level");
    }
    if sticky.whole("boundary").unwrap_or(0) != holder.boundary {
        return Some("compacted");
    }
    if holder.restart {
        return Some("restart");
    }
    if !router.list("pool").iter().any(|e| e.at("provider") == choice.at("provider") && e.at("model") == choice.at("model")) {
        return Some("pool");
    }
    if env.seams.held_for(provider_id, model_id) {
        return Some("held");
    }
    if env.seams.unhealthy(provider_id, model_id) {
        return Some("unhealthy");
    }
    let provider = env.seams.provider(provider_id);
    if let Some(provider) = &provider
        && !env.seams.is_enabled(provider, env.settings)
    {
        return Some("off");
    }
    // A turn that needs what the sticky model can't do is a boundary too: the chat never loses a feature by being routed.
    if !env.catalog.is_empty() {
        let offered = env.catalog.iter().find(|m| m.at("id") == choice.at("model") && m.at("provider") == choice.at("provider"));
        let Some(offered) = offered.filter(|offered| !offered.no("available")) else { return Some("missing") };
        if let Some(needs) = needs
            && !capability_parity(needs, offered, &provider.unwrap_or_else(|| json!({}))).ok
        {
            return Some("capability");
        }
        if too_small(offered, min_context) {
            return Some("context");
        }
    }
    None
}

/// The real model a router choice runs on without asking anything: the chat's sticky model when it
/// holds, else the first usable pool model of the level's parent tier (then any tier), else none.
/// A caller that holds the workspace state passes its `settings`.
pub fn fallback_choice(router: &Value, level: &str, sticky: Option<&Value>, seams: Option<&dyn Seams>, settings: Option<&Value>) -> Option<Value> {
    if let Some(sticky) = sticky
        && sticky.at("choice").filled("model").is_some()
        && sticky.text("level") == Some(level)
    {
        return Some(sticky.at("choice").clone());
    }
    let pool = router.list("pool");
    let usable = |e: &Value| match seams {
        None => true,
        Some(seams) => {
            let Some(provider) = seams.provider(provider_of(e)) else { return false };
            seams.is_enabled(&provider, settings) && !seams.held_for(provider_of(e), model_of(e))
        }
    };
    let parent = policy::table(level).text("parent").unwrap_or("balanced").to_owned();
    let mut ordered: Vec<&Value> = Vec::new();
    for tier in [parent.as_str(), "balanced", "frontier", "fast"] {
        ordered.extend(pool.iter().filter(|e| has_role(e, tier)));
    }
    ordered.extend(pool.iter());
    let healthy = |e: &Value| usable(e) && !seams.is_some_and(|seams| seams.unhealthy(provider_of(e), model_of(e)));
    let rate = |e: &Value| seams.map_or(0.0, |seams| seams.failure_rate(provider_of(e), model_of(e)));
    let found = ordered.iter().copied().find(|e| healthy(e)).or_else(|| {
        let mut rest: Vec<&Value> = ordered.iter().copied().filter(|e| usable(e)).collect();
        rest.sort_by(|a, b| rate(a).partial_cmp(&rate(b)).unwrap_or(std::cmp::Ordering::Equal));
        rest.into_iter().next()
    });
    let found = found.or_else(|| ordered.first().copied())?;
    let mut out = Map::new();
    out.insert("model".into(), found.at("model").clone());
    out.insert("provider".into(), found.at("provider").clone());
    if let Some(source) = found.filled("source") {
        out.insert("source".into(), source.into());
    }
    Some(Value::Object(out))
}
