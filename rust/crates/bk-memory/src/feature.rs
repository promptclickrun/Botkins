//! Memory, people and profile files as a feature of the host: how it is put in, the calls it answers, and what a bot is told of the person.
//!
//! Follows the memory, people and profile handlers of desktop/desktop/runtime.mjs, `setBotContinuityShare` and the people methods of
//! desktop/desktop/workspace.mjs, and the part of `instructionParts` that builds the personal context.
//!
//! Every call that reads or writes files runs on a thread of its own, with the state held for reading. The views of all bots are the
//! exception, as they take too long for that ([`Remembers::rebuild_people_derived`]). What memory asks of its
//! neighbours (stale prompts, voice context, a notice to the apps) is kept until the state is let go, and then asked in order.

use std::{
    collections::BTreeSet,
    fs,
    sync::{Arc, Weak},
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms};
use bk_core::{Call, Feature, Known, Personal, Prompting, Registry, Workspace, rules};
use bk_state::State;
use parking_lot::Mutex;

use crate::{
    context::{Build, build_personal_context, compose_personal_context},
    files::{Failure, bot_memory_dir},
    ground::{Alone, Ground, Neighbours},
    live::{Effects, Kept, Live, bring_over},
    memory::{Memory, restart_sessions},
    people::rebuild_derived,
    people_ops::{
        Forget, ListOpts, Merge, People, ReadOpts, SearchOpts, Upsert, explain_people_graph, list_people_graph, read_person_page, search_people_graph,
    },
    personalities::{Market, NoMarket, personalities, set_personality},
    profile_files::{bot_profile_view, set_bot_profile_file},
    tools::{MemoryTools, PeopleTools},
};

/// What memory needs of the rest of the host. The defaults do nothing.
#[derive(Clone)]
pub struct Links {
    /// Stale prompts, voice context, the notice to the apps, the proactive rules.
    pub neighbours: Arc<dyn Neighbours>,
    /// The personality market, which a personality's saved review is checked against.
    pub market: Arc<dyn Market>,
}

impl Default for Links {
    fn default() -> Self {
        Self { neighbours: Arc::new(Alone), market: Arc::new(NoMarket) }
    }
}

/// What a bot remembers, the people it knows of, and its profile files.
pub struct Remembers {
    ws: Weak<Workspace>,
    pub(crate) links: Links,
    wanted: Mutex<Wanted>,
    /// The last request whose views are made. Held while views are made: one run at a time, and a later one never ends before an earlier one.
    made: Mutex<u64>,
}

/// The bots whose views were asked for and not begun yet.
#[derive(Default)]
struct Wanted {
    all: bool,
    bots: BTreeSet<String>,
    /// How many requests there were so far.
    asked: u64,
}

impl Wanted {
    /// No bots named is all of them.
    fn add(&mut self, bots: &[String]) {
        self.all |= bots.is_empty();
        self.bots.extend(bots.iter().cloned());
    }
}

/// Puts memory, people and profile files in the host with nothing of the neighbours.
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry) -> Arc<Remembers> {
    install_with(ws, registry, Links::default())
}

/// Puts memory, people and profile files in the host, with what the neighbours give.
pub fn install_with(ws: &Arc<Workspace>, registry: &mut Registry, links: Links) -> Arc<Remembers> {
    let me = Arc::new(Remembers { ws: Arc::downgrade(ws), links, wanted: Mutex::default(), made: Mutex::default() });
    ws.add_feature(me.clone());
    ws.put_personal(me.clone());
    ws.services.put::<Remembers>(me.clone());
    registry.tools(Arc::new(MemoryTools { me: me.clone() }));
    registry.tools(Arc::new(PeopleTools { me: me.clone() }));
    me.register(registry);
    me
}

/// Takes away the views that a run made for bots that were deleted while it went on.
fn clear_deleted(ws: &Workspace, kept: &Kept) {
    // Held, so that no bot of that id comes meanwhile.
    let state = ws.read();
    for bot in kept.bots().iter().filter(|bot| state.bot(&bot.id).is_none()) {
        let Ok(folder) = bot_memory_dir(ws.dir(), &bot.id) else { continue };
        let _ = fs::remove_dir_all(folder.join("derived"));
        // Only when it is empty.
        let _ = fs::remove_dir(folder);
    }
}

/// The text of an argument that stands for `String(value ?? "")`.
fn text_of(value: &Value) -> String {
    if value.is_null() { String::new() } else { js::string(value) }
}

/// The options object a call was given, copied, or an empty one.
fn options_of(value: &Value) -> Map {
    value.as_object().cloned().unwrap_or_default()
}

/// A call made by the owner, who is the only one that may change memory and people.
fn owner_only(call: &Call) -> Result<()> {
    if call.caller.is_owner() { Ok(()) } else { Err(Error::new("Only the owner can do that.")) }
}

/// A call to manage personalities: from a phone or a computer, only the owner's own, and never a gadget or a browser.
fn owner_device(call: &Call) -> Result<()> {
    owner_only(call)?;
    match &call.caller.device {
        Some(device) if matches!(device.kind.as_str(), "gadget" | "browser") => {
            Err(Error::new("Only the owner can manage personalities from a phone or computer."))
        }
        _ => Ok(()),
    }
}

fn fail(message: String) -> Error {
    Error::new(message)
}

impl Remembers {
    fn workspace(&self) -> Option<Arc<Workspace>> {
        self.ws.upgrade()
    }

    /// Does `work`, which only looks, with the state as it is now: nobody waits while it reads its files. Then it does what
    /// `work` asked of the neighbours.
    pub fn looking<R>(&self, ws: &Workspace, work: impl FnOnce(&Live, &Effects) -> R) -> R {
        let fx = Effects::new(&*self.links.neighbours);
        let out = work(&Live::new(ws, &ws.snapshot()), &fx);
        fx.replay();
        out
    }

    /// [`Remembers::looking`] for who looks through all that a bot remembers. `work` is also given what waits until nobody is in the middle
    /// of changing the memories.
    pub fn searching<R>(&self, ws: &Workspace, bot: &str, work: impl FnOnce(&Memory, &dyn Fn()) -> std::result::Result<R, Failure>) -> Result<R> {
        bring_over(ws, bot).map_err(fail)?;
        self.looking(ws, |live, fx| work(&Memory::new(live, fx), &|| drop(ws.read()))).map_err(fail)
    }

    /// Does `work` with the state held for reading, then lets it go and does what `work` asked of the neighbours.
    #[track_caller]
    pub fn reading<R>(&self, ws: &Workspace, work: impl FnOnce(&Live, &Effects) -> R) -> R {
        let fx = Effects::new(&*self.links.neighbours);
        let out = {
            let state = ws.read();
            let live = Live::new(ws, &state);
            work(&live, &fx)
        };
        fx.replay();
        out
    }

    /// [`Remembers::reading`], with the state held for changing.
    #[track_caller]
    pub fn changing<R>(&self, ws: &Workspace, work: impl FnOnce(&mut State, &Effects) -> R) -> R {
        let fx = Effects::new(&*self.links.neighbours);
        let out = {
            let mut state = ws.write();
            work(&mut state, &fx)
        };
        fx.replay();
        out
    }

    /// Makes the people index and the domain views of these bots again, or of all bots (`rebuildPeopleDerived`). They are made when this
    /// returns. The state is held only to copy the bots and the settings: with many bots and memories the rest takes seconds.
    /// Requests that come while a run goes on are made together in the next one.
    pub fn rebuild_people_derived(&self, ws: &Workspace, bot_ids: Option<&[String]>) -> Result<()> {
        let mine = {
            let mut wanted = self.wanted.lock();
            wanted.add(bot_ids.unwrap_or_default());
            wanted.asked += 1;
            wanted.asked
        };
        let mut made = self.made.lock();
        if *made >= mine {
            return Ok(());
        }
        let (all, bots, upto) = {
            let mut wanted = self.wanted.lock();
            (std::mem::take(&mut wanted.all), std::mem::take(&mut wanted.bots), wanted.asked)
        };
        let kept = Kept::new(ws);
        // A bot that was deleted after its views were asked for gets none, or its folder would be back.
        let there = |id: &String| kept.bot(id).is_some() || bot_memory_dir(ws.dir(), id).is_ok_and(|folder| folder.exists());
        let named: Vec<String> = if all { Vec::new() } else { bots.into_iter().filter(there).collect() };
        let done = if all || !named.is_empty() { rebuild_derived(&kept, Some(&named), now_ms()) } else { Ok(Vec::new()) };
        clear_deleted(ws, &kept);
        match done {
            Ok(_) => {
                *made = upto;
                Ok(())
            }
            Err(error) => {
                // Whoever waits for the same run tries it once more.
                self.wanted.lock().add(&named);
                Err(fail(error))
            }
        }
    }

    /// A bot's per-bot choice to share what it knows ("on", "off", or the default) (`setBotContinuityShare`).
    pub fn set_continuity_share(&self, ws: &Workspace, bot_id: &str, share: &Value) -> Result<Value> {
        rules::bot(&ws.read(), bot_id)?;
        let normalized = match share {
            Value::Null => None,
            Value::String(text) if text.is_empty() || text == "default" => None,
            Value::String(text) if text == "on" => Some("on"),
            Value::String(text) if text == "off" => Some("off"),
            Value::Bool(true) => Some("on"),
            Value::Bool(false) => Some("off"),
            _ => return Err(Error::new("Continuity sharing must be on, off, or default.")),
        };
        self.changing(ws, |state, _| {
            {
                let Some(bot) = state.bot_mut(bot_id) else { return Err(Error::new(format!("Bot not found: {bot_id}"))) };
                match normalized {
                    None => {
                        bot.extra.drop_field("continuityShare");
                        if let Some(Value::Object(continuity)) = bot.extra.get_mut("continuity") {
                            continuity.shift_remove("share");
                            if continuity.is_empty() {
                                bot.extra.drop_field("continuity");
                            }
                        }
                    }
                    Some(share) => {
                        bot.extra.put("continuityShare", share);
                        let mut continuity = bot.extra.get("continuity").and_then(Value::as_object).cloned().unwrap_or_default();
                        continuity.put("share", share == "on");
                        bot.extra.put("continuity", Value::Object(continuity));
                    }
                }
            }
            Ok(())
        })?;
        // The sessions are told once the views are made, so that none begins with what is no longer shared.
        if let Err(error) = self.rebuild_people_derived(ws, None) {
            tracing::warn!("could not refresh the people index: {error}");
        }
        self.links.neighbours.stale_all();
        Ok(json!({"botId": bot_id, "continuityShare": normalized}))
    }

    fn register(self: &Arc<Self>, registry: &mut Registry) {
        self.register_memory(registry);
        self.register_people(registry);
        self.register_profiles(registry);
    }

    fn register_memory(self: &Arc<Self>, registry: &mut Registry) {
        let me = self.clone();
        registry.work("botMemory", move |call| {
            owner_only(call)?;
            me.looking(&call.ws, |live, fx| Memory::new(live, fx).read(&call.args.string(0)).map(Value::from).map_err(fail))
        });
        let me = self.clone();
        registry.work("setBotMemory", move |call| {
            owner_only(call)?;
            me.reading(&call.ws, |live, fx| {
                Memory::new(live, fx).write_value(&call.args.string(0), call.args.at(1), false).map_err(fail)?;
                Ok(Value::Null)
            })
        });
        let me = self.clone();
        registry.work("botMemoryHistory", move |call| {
            owner_only(call)?;
            let bot = call.args.string(0);
            me.searching(&call.ws, &bot, |memory, _| memory.history(&bot, &Value::Object(options_of(call.args.at(1)))))
        });
        let me = self.clone();
        registry.work("botMemorySearch", move |call| {
            owner_only(call)?;
            let bot = call.args.string(0);
            me.searching(&call.ws, &bot, |memory, settled| memory.search(&bot, &Value::Object(options_of(call.args.at(1))), settled))
        });
        let me = self.clone();
        registry.work("botMemoryExplain", move |call| {
            owner_only(call)?;
            let mut opts = options_of(call.args.at(1));
            opts.put("caller", "owner");
            let bot = call.args.string(0);
            me.searching(&call.ws, &bot, |memory, _| memory.explain(&bot, &Value::Object(opts)))
        });
        let me = self.clone();
        registry.work("botMemoryForget", move |call| {
            owner_only(call)?;
            me.reading(&call.ws, |live, fx| {
                let memory = Memory::new(live, fx);
                let bot = call.args.string(0);
                let target = if call.args.0.len() > 1 {
                    memory.check_bot(&bot).map_err(fail)?;
                    call.args.string(1)
                } else {
                    bot
                };
                memory.forget_entry(&target, "owner", None).map_err(fail)
            })
        });
        let me = self.clone();
        registry.work("botMemoryUndoForget", move |call| {
            owner_only(call)?;
            me.reading(&call.ws, |live, fx| {
                let memory = Memory::new(live, fx);
                let bot = call.args.string(0);
                let target = if call.args.0.len() > 1 {
                    memory.check_bot(&bot).map_err(fail)?;
                    call.args.string(1)
                } else {
                    bot
                };
                memory.undo_forget(&target, None).map_err(fail)
            })
        });
        let me = self.clone();
        registry.work("botMemoryErase", move |call| {
            owner_only(call)?;
            let bot = call.args.string(0);
            me.changing(&call.ws, |state, fx| {
                let erased = {
                    let live = Live::new(&call.ws, state);
                    let memory = Memory::new(&live, fx);
                    let target = if call.args.0.len() > 1 {
                        memory.check_bot(&bot).map_err(fail)?;
                        match call.args.at(1) {
                            Value::String(id) => json!({"id": id, "botId": bot}),
                            other => {
                                let mut target = options_of(other);
                                let bot_id = target.get("botId").filter(|value| !value.is_null()).cloned().unwrap_or_else(|| Value::from(bot.as_str()));
                                target.put("botId", bot_id);
                                Value::Object(target)
                            }
                        }
                    } else {
                        Value::from(bot.as_str())
                    };
                    memory.erase(&target, None).map_err(fail)?
                };
                let restarted = restart_sessions(state, &erased.affected_bots);
                Ok(erased.to_value(restarted))
            })
        });
        let me = self.clone();
        registry.work("setBotContinuityShare", move |call| {
            owner_only(call)?;
            me.set_continuity_share(&call.ws, &call.args.string(0), call.args.at(1))
        });
    }

    fn register_people(self: &Arc<Self>, registry: &mut Registry) {
        let me = self.clone();
        registry.work("peopleList", move |call| {
            owner_only(call)?;
            let opts = options_of(call.args.at(0));
            let query = text_of(opts.at("query"));
            me.reading(&call.ws, |live, _| {
                let list = ListOpts { bot_id: opts.text("botId"), caller: "owner", kind: opts.at("kind"), query: &query, now: now_ms() };
                list_people_graph(live, &list).map_err(fail)
            })
        });
        let me = self.clone();
        registry.work("peopleRead", move |call| {
            owner_only(call)?;
            let slug = text_of(call.args.at(1));
            me.reading(&call.ws, |live, _| {
                let read = ReadOpts { bot_id: None, caller: "owner", slug: &slug, query: "", kind: call.args.at(0), now: now_ms() };
                read_person_page(live, &read).map_err(fail)
            })
        });
        let me = self.clone();
        registry.work("peopleSearch", move |call| {
            owner_only(call)?;
            let opts = options_of(call.args.at(0));
            let query = text_of(opts.at("query"));
            me.reading(&call.ws, |live, _| {
                let search =
                    SearchOpts { bot_id: opts.text("botId"), caller: "owner", query: &query, kind: opts.at("kind"), limit: opts.at("limit"), now: now_ms() };
                search_people_graph(live, &search).map_err(fail)
            })
        });
        let me = self.clone();
        registry.work("peopleSave", move |call| {
            owner_only(call)?;
            let input = Value::Object(options_of(call.args.at(0)));
            me.reading(&call.ws, |live, fx| People { ws: live, nb: fx }.upsert(&input, &Upsert::owner(now_ms())).map_err(fail))
        });
        let me = self.clone();
        registry.work("peopleMerge", move |call| {
            owner_only(call)?;
            let input = options_of(call.args.at(0));
            let kind = input.get("kind").cloned().unwrap_or_else(|| Value::from("person"));
            me.reading(&call.ws, |live, fx| {
                let merge = Merge {
                    kind: &kind,
                    source_slug: input.at("sourceSlug"),
                    target_slug: input.at("targetSlug"),
                    source_bot_id: input.text("sourceBotId"),
                    target_bot_id: input.text("targetBotId"),
                    bot_id: input.text("botId"),
                    by: "owner",
                    now: now_ms(),
                    rebuild_derived: true,
                };
                People { ws: live, nb: fx }.merge(&merge).map_err(fail)
            })
        });
        let me = self.clone();
        registry.work("peopleForgetFact", move |call| {
            owner_only(call)?;
            me.reading(&call.ws, |live, fx| {
                let forget = Forget {
                    entry_id: call.args.at(0),
                    kind: &Value::Null,
                    slug: &Value::Null,
                    text: &Value::Null,
                    bot_id: None,
                    by: "owner",
                    now: now_ms(),
                    rebuild_derived: true,
                };
                People { ws: live, nb: fx }.forget(&forget).map_err(fail)
            })
        });
        let me = self.clone();
        registry.work("peopleDelete", move |call| {
            owner_only(call)?;
            let opts = options_of(call.args.at(2));
            me.reading(&call.ws, |live, fx| {
                People { ws: live, nb: fx }.delete(call.args.at(0), call.args.at(1), "owner", now_ms(), opts.text("botId")).map_err(fail)
            })
        });
        let me = self.clone();
        registry.work("peopleErase", move |call| {
            owner_only(call)?;
            me.changing(&call.ws, |state, fx| {
                let erase = {
                    let live = Live::new(&call.ws, state);
                    People { ws: &live, nb: fx }.erase(call.args.at(0), now_ms()).map_err(fail)?
                };
                Ok(erase.finish(state))
            })
        });
        let me = self.clone();
        registry.work("peopleExplain", move |call| {
            owner_only(call)?;
            let mut opts = options_of(call.args.at(0));
            opts.put("caller", "owner");
            me.reading(&call.ws, |live, _| explain_people_graph(live, &Value::Object(opts)).map_err(fail))
        });
    }

    fn register_profiles(self: &Arc<Self>, registry: &mut Registry) {
        let me = self.clone();
        registry.work("botProfile", move |call| {
            owner_only(call)?;
            me.reading(&call.ws, |live, _| bot_profile_view(live, &call.args.string(0)).map_err(fail))
        });
        let me = self.clone();
        registry.work("setBotProfile", move |call| {
            owner_only(call)?;
            me.reading(&call.ws, |live, fx| {
                let file = call.args.string(1);
                let previous = call.args.text(2);
                set_bot_profile_file(live, fx, &call.args.string(0), &file, previous, call.args.text(3)).map_err(fail)
            })
        });
        let me = self.clone();
        registry.work("personalities", move |call| {
            owner_device(call)?;
            me.reading(&call.ws, |live, _| personalities(live, call.args.text(0)).map_err(fail))
        });
        let me = self.clone();
        registry.work("setPersonality", move |call| {
            owner_device(call)?;
            me.reading(&call.ws, |live, fx| set_personality(live, fx, &*me.links.market, call.args.text(0), call.args.at(1)).map_err(fail))
        });
    }
}

impl Feature for Remembers {
    fn start(&self, _ws: &Arc<Workspace>) {
        let Some(ws) = self.workspace() else { return };
        // The first turn, or whatever checks a text first, then finds the patterns there.
        std::thread::spawn(crate::patterns::ready);
        // Brings the memory of an earlier version into the tiered store, before the first turn reads it.
        let done = self.reading(&ws, |live, fx| Memory::new(live, fx).migrate_all(None));
        for (bot, outcome) in done {
            tracing::debug!(bot, ?outcome, "memory migrated");
        }
    }

    fn bot_goes(&self, ws: &Arc<Workspace>, state: &mut State, bot: &str) {
        let fx = Effects::new(&*self.links.neighbours);
        {
            let live = Live::new(ws, state);
            Memory::new(&live, &fx).remove(bot);
        }
        fx.replay();
    }
}

impl Personal for Remembers {
    // start() already warms the guard. Context reads use a workspace
    // snapshot. Each actual check still waits for its own LazyLock, but a
    // turn needn't join the whole credential and feed pattern warmup.
    fn context(&self, prompting: &Prompting) -> Known {
        let live = Live::new(prompting.ws, prompting.state);
        let build = Build { owner_only: prompting.owner_only, light: prompting.light, window: prompting.window.map(|window| window as f64), parts: None };
        match build_personal_context(&live, &Alone, &prompting.bot.id, &build) {
            Ok(context) => Known { profile: context.profile, parts: context.parts.to_map() },
            Err(_) => Known::default(),
        }
    }

    fn compose(&self, parts: &Map) -> String {
        compose_personal_context(parts)
    }
}
