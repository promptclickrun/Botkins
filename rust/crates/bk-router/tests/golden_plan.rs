//! Scoring, planning and picking pool models, checked against what the JavaScript says (tests/golden/plan.json).

mod common;

use bk_base::{Json, JsonMut, Map, Value, js, json};
use bk_models::{failover::Needs, pricing::pricer};
use bk_router::{
    pick::{self, Candidate, Env, Holder, Seams},
    plan,
};
use common::{Answer, brief, replay, value_with};

fn some(value: Value) -> Answer {
    Ok(Some(value))
}

fn number(value: f64) -> Value {
    bk_base::json::number(value)
}

/// The sum of a text over its UTF-16 units (djb2), as the generator takes it.
fn sum(text: &str) -> String {
    let mut h: u32 = 5381;
    for unit in text.encode_utf16() {
        h = h.wrapping_mul(33) ^ u32::from(unit);
    }
    format!("{h:x}")
}

/// What the host says of providers, holds and health, from a world's description.
struct World(Value);

impl Seams for World {
    fn provider(&self, id: &str) -> Option<Value> {
        let mut found = self.0.at("providers").at(id).as_object()?.clone();
        found.shift_insert(0, "id".into(), id.into());
        Some(Value::Object(found))
    }
    fn is_enabled(&self, provider: &Value, _settings: Option<&Value>) -> bool {
        provider.at("enabled") != &Value::Bool(false)
    }
    fn held(&self, provider: &str, model: &str) -> Option<Value> {
        self.0.list("held").iter().any(|key| key.as_str() == Some(&format!("{provider}/{model}"))).then(|| json!({"kind": "quota", "until": 0}))
    }
    fn unhealthy(&self, provider: &str, model: &str) -> bool {
        self.0.list("unhealthy").iter().any(|key| key.as_str() == Some(&format!("{provider}/{model}")))
    }
    fn failure_rate(&self, provider: &str, model: &str) -> f64 {
        self.0.at("rates").number(&format!("{provider}/{model}")).unwrap_or(0.0)
    }
}

/// A candidate as the generator shows it; `tier` only for those a pick, a reviewer or a critic named.
fn shown(c: &Candidate, named: bool) -> Value {
    let mut out = Map::new();
    out.put("entry", c.entry.clone());
    out.put("offered", format!("{}/{}", js::string(c.offered.at("provider")), js::string(c.offered.at("id"))));
    out.put("provider", c.provider.at("id").clone());
    out.put("billing", c.billing.as_str());
    out.put("price", c.price.map_or(Value::Null, number));
    out.put("order", c.order);
    if named {
        out.put("tier", c.tier.as_str());
    }
    if let Some(family) = &c.family {
        out.put("family", family.as_str());
    }
    Value::Object(out)
}

fn list(candidates: &[Candidate], named: bool) -> Value {
    Value::Array(candidates.iter().map(|c| shown(c, named)).collect())
}

fn needs_of(world: &Value) -> Option<Needs> {
    let needs = world.at("needs");
    (!needs.is_null()).then(|| Needs::from_json(needs))
}

fn catalog_of(world: &Value) -> Vec<Value> {
    world.list("catalog").to_vec()
}

fn excluded(world: &Value) -> Vec<&Value> {
    world.list("exclude").iter().collect()
}

fn min_context(world: &Value) -> f64 {
    world.number("minContext").unwrap_or(0.0)
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.text(key).unwrap_or_default()
}

#[test]
fn plans_and_picks_match_the_javascript() {
    let mut world = Value::Null;
    let steps = replay("plan", |step| {
        let arg = |at: usize| value_with(step.args.get(at).unwrap_or(&Value::Null), &world);
        let (a, b, c) = (arg(0), arg(1), arg(2));
        let missing = |at: usize| step.args.get(at).is_none_or(common::undefined);
        if step.call == "world" {
            world = a;
            return Ok(None);
        }
        let catalog = catalog_of(&a);
        let seams = World(a.clone());
        let env = Env::new(&catalog, &seams);
        let router = a.at("router").clone();
        match step.call {
            "state" => {
                let recent = a.list("recent").to_vec();
                some(brief(&plan::router_state(
                    text(&a, "level"),
                    text(&a, "message"),
                    &recent,
                    a.whole("attachments").unwrap_or(0) as usize,
                    a.text("project"),
                )))
            }
            "questions" => some(plan::router_questions()),
            "scores" => some(plan::scores_of(&a)),
            "hardness" => some(number(plan::hardness(&a))),
            "required" => some(plan::required_tier(&a, b.as_str().unwrap_or_default(), (!c.is_null()).then_some(&c)).into()),
            "hard" => some(plan::is_hard_turn(&a).into()),
            "inputs" => some(plan::rule_inputs(&a)),
            "matches" => some(plan::rule_matches(&a, b.at("scores"), b.at("inputs"), text(&b, "required"), text(&b, "parentTier")).into()),
            "efforts" => some(plan::roles_efforts(&a, &b)),
            "orchestrate" => {
                let options = arg(3);
                let parent = if missing(2) { "" } else { c.as_str().unwrap_or_default() };
                let mut out = plan::orchestrate(&a, b.as_str().unwrap_or_default(), parent, options.whole("depth").unwrap_or(0), options.get("policy"));
                let efforts = out.at("efforts").clone();
                out.put("efforts", sum(&js::stringify(&efforts)));
                some(out)
            }
            "forced" => some(plan::forced_critics(a.as_str().unwrap_or_default())),
            "effort" => {
                let options = c.clone();
                Ok(plan::effort_for(a.as_str().unwrap_or_default(), &b, options.yes("hard"), options.text("role").unwrap_or("parent"), options.get("efforts"))
                    .map(Value::from))
            }
            "cost" => some(plan::switch_cost(&a, &b, &c, &pricer())),
            "gain" => some(number(plan::expected_gain(a.as_f64().unwrap_or(0.0), &b, &c))),
            "pays" => some(plan::switch_pays(
                a.number("gap").unwrap_or(0.0),
                a.at("current"),
                a.at("next"),
                a.at("contextTokens"),
                a.at("table"),
                a.at("rule"),
                &pricer(),
            )),
            "candidates" => some(list(&pick::candidates(&router, text(&a, "tier"), &env, needs_of(&a).as_ref(), &excluded(&a), min_context(&a)), false)),
            "skipped" => {
                pick::candidates(&router, text(&a, "tier"), &env, None, &[], 0.0);
                some(Value::Array(env.skipped.lock().iter().map(|(key, why)| json!([key, why])).collect()))
            }
            "route" => some(pick::route(a.at("scores"), text(&a, "level"), &router, &env, needs_of(&a).as_ref(), min_context(&a), &excluded(&a))),
            "pick" => some(
                pick::pick(&router, text(&a, "tier"), &env, needs_of(&a).as_ref(), &excluded(&a), min_context(&a))
                    .map_or(Value::Null, |found| shown(&found, true)),
            ),
            "reviewers" => {
                let drafter = a.filled("drafter").and_then(|tier| pick::pick(&router, tier, &env, None, &[], 0.0));
                let count = if a.has("count") { a.whole("count").unwrap_or(0) as usize } else { 2 };
                some(list(&pick::reviewers(&router, &env, drafter.as_ref(), count, needs_of(&a).as_ref()), true))
            }
            "critics" => {
                let root = a.filled("root").and_then(|tier| pick::pick(&router, tier, &env, None, &[], 0.0));
                let count = a.whole("count").unwrap_or(1) as usize;
                some(list(
                    &pick::cross_family_critics(
                        &router,
                        &env,
                        root.as_ref().map(|root| &root.entry),
                        root.as_ref().map(|root| &root.offered),
                        count,
                        needs_of(&a).as_ref(),
                    ),
                    true,
                ))
            }
            "rootFamily" => {
                some(list(&pick::cross_family_critics(&router, &env, Some(a.at("entry")), None, a.whole("count").unwrap_or(1) as usize, None), true))
            }
            "sticky" => {
                let chat = a.at("chat");
                let sticky = chat.at("router");
                let holder = Holder { sticky, boundary: chat.at("compacted").whole("through").unwrap_or(0), restart: chat.yes("restartSession") };
                Ok(Some(pick::sticky_break(holder, text(&a, "level"), &router, &env, needs_of(&a).as_ref(), min_context(&a)).map_or(Value::Null, Value::from)))
            }
            "fallback" => {
                let chat = a.at("chat");
                let sticky = chat.get("router");
                let open: &dyn Seams = &seams;
                some(pick::fallback_choice(&router, text(&a, "level"), sticky, a.yes("seams").then_some(open), None).unwrap_or(Value::Null))
            }
            "window" => some(pick::router_context_window(&router, &catalog).map_or(Value::Null, number)),
            "selection" => {
                let found = pick::pick(&router, text(&a, "tier"), &env, None, &[], 0.0);
                some(found.map_or(Value::Null, |found| pick::selection_of(&found, a.filled("effort"))))
            }
            other => panic!("no call {other}"),
        }
    });
    assert!(steps > 800, "{steps} steps");
}
