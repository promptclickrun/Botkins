//! Replays the scripts that the JavaScript ran: memory, people, profile files and what a bot is told.

mod common;

use bk_base::{Json, Value, json::json};
use bk_memory::context::{Build, build_personal_context, read_owner_proactive_context};
use bk_memory::memory::{Memory, TieredOptions, restart_sessions};
use bk_memory::people::{rebuild_all_domains, rebuild_all_people_indexes};
use bk_memory::people_ops::{
    Forget, ListOpts, Merge, People, ReadOpts, SearchOpts, Upsert, explain_people_graph, list_people_graph, read_person_page, search_people_graph,
};
use bk_memory::personalities::{Market, Review, personalities, set_personality};
use bk_memory::profile_files::{PROMPT_PROFILE_FILES, bot_profile_view, profile_context, read_profile, set_bot_profile_file, write_profile};
use bk_memory::synthesis::{SYNTHESIS_MAX_BYTES, render_synthesis_context};
use bk_memory::tier::SaveOptions;
use common::scene::{Rig, replay};

type Answer = Option<Result<Value, String>>;

fn text(args: &[Value], at: usize) -> String {
    args.get(at).and_then(Value::as_str).map(str::to_owned).unwrap_or_else(|| bk_base::js::string(args.get(at).unwrap_or(&Value::Null)))
}

fn opts(args: &[Value], at: usize) -> Value {
    args.get(at).filter(|value| value.is_object()).cloned().unwrap_or_else(|| json!({}))
}

fn now(options: &Value) -> Option<i64> {
    options.at("now").as_i64()
}

fn value<T: Into<Value>>(result: Result<T, String>) -> Answer {
    Some(result.map(Into::into))
}

fn memory_ops(rig: &mut Rig, op: &str, args: &[Value]) -> Answer {
    let memory = Memory::new(&rig.world, &rig.nb);
    let options = match op {
        "memory.forgetEntry" | "memory.undoForget" | "memory.erase" => opts(args, 1),
        "memory.migrateAll" => opts(args, 0),
        _ => opts(args, 2),
    };
    match op {
        "memory.read" => value(memory.read(&text(args, 0))),
        "memory.write" => Some(memory.write_value(&text(args, 0), args.get(1).unwrap_or(&Value::Null), options.truthy("silent")).map(|()| Value::Null)),
        "memory.save" => Some(memory.save(&text(args, 0), args.get(1).unwrap_or(&Value::Null), args.get(2).and_then(Value::as_str))),
        "memory.forget" => Some(memory.forget(&text(args, 0), args.get(1).unwrap_or(&Value::Null))),
        "memory.entries" => value(memory.entries(&text(args, 0)).map(|list| list.into_iter().map(Value::from).collect::<Vec<_>>())),
        "memory.lines" => value(memory.lines(&text(args, 0)).map(|list| list.into_iter().map(Value::from).collect::<Vec<_>>())),
        "memory.context" => value(memory.context(&text(args, 0), args.get(1).and_then(Value::as_u64).unwrap_or(12_000) as usize)),
        "memory.saveTiered" => {
            let tiered = TieredOptions {
                now: now(&options),
                skip_source_check: options.truthy("skipSourceCheck"),
                skip_hot: options.truthy("skipHot"),
                silent: options.truthy("silent"),
            };
            Some(memory.save_tiered(&text(args, 0), args.get(1).unwrap_or(&Value::Null), &tiered))
        }
        "memory.appendDaily" => {
            let save = SaveOptions { skip_source_check: options.truthy("skipSourceCheck"), ..SaveOptions::at(now(&options).unwrap_or_default()) };
            Some(memory.append_daily(&text(args, 0), args.get(1).unwrap_or(&Value::Null), &save))
        }
        "memory.forgetTiered" => Some(memory.forget_tiered(&text(args, 0), args.get(1).unwrap_or(&Value::Null), options.text("by"), now(&options))),
        "memory.forgetEntry" => Some(memory.forget_entry(&text(args, 0), options.text("by").unwrap_or("owner"), now(&options))),
        "memory.undoForget" => Some(memory.undo_forget(&text(args, 0), now(&options))),
        "memory.erase" => {
            let erased = match memory.erase(args.first().unwrap_or(&Value::Null), now(&options)) {
                Ok(erased) => erased,
                Err(error) => return Some(Err(error)),
            };
            let restarted = restart_sessions(&mut rig.state, &erased.affected_bots);
            Some(Ok(erased.to_value(restarted)))
        }
        "memory.search" => Some(ready(&memory, &text(args, 0)).and_then(|()| memory.search(&text(args, 0), &opts(args, 1), || ()))),
        "memory.explain" => Some(ready(&memory, &text(args, 0)).and_then(|()| memory.explain(&text(args, 0), &opts(args, 1)))),
        "memory.history" => Some(ready(&memory, &text(args, 0)).and_then(|()| memory.history(&text(args, 0), &opts(args, 1)))),
        "memory.migrateAll" => {
            let done = memory.migrate_all(now(&options));
            let mut out = bk_base::Map::new();
            for (bot, result) in done {
                out.insert(bot, result.to_value());
            }
            Some(Ok(Value::Object(out)))
        }
        "memory.migrateBot" => Some(memory.migrate_bot(&text(args, 0), now(&options)).map(|result| result.to_value())),
        _ => None,
    }
}

/// What the host does before anybody looks through a bot's memory (`bring_over`).
fn ready(memory: &Memory, bot: &str) -> Result<(), String> {
    memory.check_bot(bot)?;
    memory.ensure_migrated(bot)
}

const LATER: i64 = 1_700_000_000_000 + 20 * 60_000;

fn strs(options: &Value, key: &str) -> Option<Vec<String>> {
    options.get(key).and_then(Value::as_array).map(|list| list.iter().filter_map(Value::as_str).map(str::to_owned).collect())
}

fn people_ops(rig: &mut Rig, op: &str, args: &[Value]) -> Answer {
    let null = Value::Null;
    let first = opts(args, 0);
    let people = People { ws: &rig.world, nb: &rig.nb };
    let at = now(&first).unwrap_or(LATER);
    let caller = first.text("caller").unwrap_or("owner");
    match op {
        "people.upsert" => {
            let options = opts(args, 1);
            let upsert = Upsert {
                bot_id: options.text("botId"),
                by: options.text("by").unwrap_or("owner"),
                source: options.get("source").cloned(),
                now: now(&options).unwrap_or_default(),
                skip_source_check: options.truthy("skipSourceCheck"),
                rebuild_derived: options.get("rebuildDerived") != Some(&Value::Bool(false)),
            };
            Some(people.upsert(args.first().unwrap_or(&null), &upsert))
        }
        "people.merge" => {
            let kind = first.get("kind").cloned().unwrap_or_else(|| Value::from("person"));
            let merge = Merge {
                kind: &kind,
                source_slug: first.at("sourceSlug"),
                target_slug: first.at("targetSlug"),
                source_bot_id: first.text("sourceBotId"),
                target_bot_id: first.text("targetBotId"),
                bot_id: first.text("botId"),
                by: first.text("by").unwrap_or("owner"),
                now: now(&first).unwrap_or_default(),
                rebuild_derived: first.get("rebuildDerived") != Some(&Value::Bool(false)),
            };
            Some(people.merge(&merge))
        }
        "people.forget" => {
            let forget = Forget {
                entry_id: first.at("entryId"),
                kind: first.at("kind"),
                slug: first.at("slug"),
                text: first.at("text"),
                bot_id: first.text("botId"),
                by: first.text("by").unwrap_or("owner"),
                now: now(&first).unwrap_or_default(),
                rebuild_derived: first.get("rebuildDerived") != Some(&Value::Bool(false)),
            };
            Some(people.forget(&forget))
        }
        "people.delete" => {
            let options = opts(args, 2);
            Some(people.delete(
                args.first().unwrap_or(&null),
                args.get(1).unwrap_or(&null),
                options.text("by").unwrap_or("owner"),
                now(&options).unwrap_or_default(),
                options.text("botId"),
            ))
        }
        "people.erase" => {
            let options = opts(args, 1);
            let erase = match people.erase(args.first().unwrap_or(&null), now(&options).unwrap_or_default()) {
                Ok(erase) => erase,
                Err(error) => return Some(Err(error)),
            };
            Some(Ok(erase.finish(&mut rig.state)))
        }
        "people.list" => {
            let list = ListOpts { bot_id: first.text("botId"), caller, kind: first.at("kind"), query: first.text("query").unwrap_or_default(), now: at };
            Some(list_people_graph(&rig.world, &list))
        }
        "people.read" => {
            let read = ReadOpts {
                bot_id: first.text("botId"),
                caller,
                slug: first.text("slug").unwrap_or_default(),
                query: first.text("query").unwrap_or_default(),
                kind: first.at("kind"),
                now: at,
            };
            Some(read_person_page(&rig.world, &read))
        }
        "people.search" => {
            let search = SearchOpts {
                bot_id: first.text("botId"),
                caller,
                query: first.text("query").unwrap_or_default(),
                kind: first.at("kind"),
                limit: first.at("limit"),
                now: at,
            };
            Some(search_people_graph(&rig.world, &search))
        }
        "people.explain" => {
            let mut asked = first.as_object().cloned().unwrap_or_default();
            if !asked.contains_key("caller") {
                asked.insert("caller".into(), "owner".into());
            }
            Some(explain_people_graph(&rig.world, &Value::Object(asked)))
        }
        "people.rebuild" => {
            let ids = strs(&first, "botIds");
            let done = rebuild_all_people_indexes(&rig.world, ids.as_deref(), at).and_then(|_| rebuild_all_domains(&rig.world, ids.as_deref()));
            Some(done.map(|_| Value::Null))
        }
        _ => None,
    }
}

/// The market of the script: the reviews it holds, by token.
struct Reviews(parking_lot::Mutex<bk_base::Map>);

impl Market for Reviews {
    fn recall(&self, token: &Value) -> Result<Review, String> {
        let held = self.0.lock();
        let review = token.as_str().and_then(|token| held.get(token)).ok_or_else(|| "Review this personality again for the selected bot.".to_owned())?;
        Ok(Review {
            kind: review.text("kind").unwrap_or_default().to_owned(),
            bot_id: review.text("botId").unwrap_or_default().to_owned(),
            source: review.at("source").clone(),
            text: review.text("text").unwrap_or_default().to_owned(),
            current: review.text("current").unwrap_or_default().to_owned(),
        })
    }

    fn forget(&self, token: &Value) {
        if let Some(token) = token.as_str() {
            self.0.lock().shift_remove(token);
        }
    }
}

fn some_text(args: &[Value], at: usize) -> Option<&str> {
    args.get(at).and_then(Value::as_str)
}

fn profile_ops(rig: &mut Rig, op: &str, args: &[Value]) -> Answer {
    let ws = &rig.world;
    let nb = &rig.nb;
    let options = opts(args, 1);
    let null = Value::Null;
    match op {
        "profile.read" => value(read_profile(ws, &text(args, 0), &text(args, 1))),
        "profile.write" => {
            let given = opts(args, 1);
            Some(write_profile(
                ws,
                nb,
                &text(args, 0),
                given.text("file").unwrap_or_default(),
                given.text("text").unwrap_or_default(),
                given.text("expectedText"),
            ))
        }
        "profile.view" => Some(bot_profile_view(ws, &text(args, 0))),
        "profile.set" => Some(set_bot_profile_file(ws, nb, &text(args, 0), &text(args, 1), some_text(args, 2), some_text(args, 3))),
        "profile.context" => {
            let skip: Vec<&str> = options.list("skip").iter().filter_map(Value::as_str).collect();
            let files: Vec<&str> =
                if options.has("files") { options.list("files").iter().filter_map(Value::as_str).collect() } else { PROMPT_PROFILE_FILES.to_vec() };
            value(Ok::<_, String>(profile_context(ws, &text(args, 0), &skip, &files)))
        }
        "context.build" => {
            let build = Build {
                owner_only: options.get("ownerOnly").is_none_or(bk_base::json::truthy),
                light: options.truthy("lightContext"),
                window: options.at("promptWindowTokens").as_f64(),
                parts: None,
            };
            Some(build_personal_context(ws, nb, &text(args, 0), &build).map(|built| json!({"profile": built.profile, "parts": built.parts.to_map()})))
        }
        "context.proactive" => {
            let found = read_owner_proactive_context(ws, &text(args, 0));
            Some(Ok(if found.parts_off {
                json!({"preferences": "", "synthesis": "", "people": "", "partsOff": true})
            } else {
                json!({"preferences": found.preferences, "synthesis": found.synthesis, "people": found.people, "partsOff": false, "hasNever": found.has_never})
            }))
        }
        "synthesis.render" => {
            let max = options.at("maxBodyBytes").as_u64().map_or(SYNTHESIS_MAX_BYTES, |max| max as usize);
            let reserved = options.at("reservedBytes").as_u64().unwrap_or(0) as usize;
            value(Ok::<_, String>(render_synthesis_context(ws, &text(args, 0), options.at("contextWindow").as_f64(), max, reserved)))
        }
        "memory.write" => Some(Memory::new(ws, nb).write_value(&text(args, 0), args.get(1).unwrap_or(&null), false).map(|()| Value::Null)),
        "memory.context" => value(Memory::new(ws, nb).context(&text(args, 0), args.get(1).and_then(Value::as_u64).unwrap_or(12_000) as usize)),
        "pers.list" => Some(personalities(ws, some_text(args, 0))),
        "pers.set" => {
            let market = Reviews(parking_lot::Mutex::new(rig.spec.object("tokens").cloned().unwrap_or_default()));
            let ws = &rig.world;
            let answer = set_personality(ws, nb, &market, some_text(args, 0), args.get(1).unwrap_or(&null));
            // The market keeps what is left of its tokens from one step to the next.
            let mut kept = rig.spec.as_object().cloned().unwrap_or_default();
            kept.insert("tokens".into(), Value::Object(market.0.lock().clone()));
            rig.spec = Value::Object(kept);
            Some(answer)
        }
        _ => None,
    }
}

#[test]
fn profile_files_context_and_personalities_do_what_javascript_did() {
    replay("profile", |rig, op, args| {
        if op.starts_with("memory.") && op != "memory.write" && op != "memory.context" { memory_ops(rig, op, args) } else { profile_ops(rig, op, args) }
    });
}

#[test]
fn people_do_what_javascript_did() {
    replay("people", people_ops);
}

#[test]
fn memory_does_what_javascript_did() {
    replay("memory", memory_ops);
}
