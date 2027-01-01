//! What a device hasn't got: the parts that differ from what it says it holds, the text of the
//! replies it looks at from where it is, and the thoughts it follows.
//!
//! What it is sent has a pace. A person's own act shows at once. The words of a reply go at the
//! pace of the way they take, thoughts wait for the end of their sentence, and a run that only went
//! on waits for the next second.
//!
//! Follows `news` in desktop/desktop/link/server.mjs.

use std::{collections::HashSet, sync::Arc};

use bk_base::{Json, Map, Result, Value, js, now_ms};
use bk_linkextras::{Part, Snapshot, chat_page_for, chat_rows_for, is_alarm_tool, is_apple_device_tool, run_rows_for, task_rows_for};
use indexmap::IndexMap;

use crate::{
    pages::{PAGE, Transfer},
    parts::Parts,
    session::{Asked, MAX_WAIT_MS, Session, Watch},
    side::{Principal, Side},
    text::{self, CHUNK_DIRECT_MS, CHUNK_MS, Cursor, Delta, HOLD_MAX_MS, News as Words, Suffix},
    views::{Look, Views},
};

/// Runs that only went on are told this often at most.
const SUMMARY_MS: i64 = 1000;

/// What there is for a device now.
#[derive(Debug)]
pub(crate) enum News {
    /// It has everything.
    Nothing,
    /// There is something, for in so many milliseconds.
    Later(i64),
    /// An answer, and when the rest of it can go when some was held back.
    Text { text: String, next: Option<i64>, paged: bool },
}

/// How fast what is there may go.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Pace {
    /// Something went before: this waits for its time.
    pub throttle: bool,
    /// The shortest time between two answers on this way.
    pub interval: i64,
    /// Between two pieces of a reply.
    pub reply: i64,
}

/// The parts one session may see.
struct Seen {
    principal: Option<Principal>,
    parts: Vec<(String, Arc<Part>)>,
    /// The version of the indicators of its live part.
    quiet_live: Option<i64>,
    /// The chats a small device is sent text of.
    texts: Option<HashSet<String>>,
    /// It is sent the parts as they are.
    whole: bool,
    /// Chats that it sees nothing of.
    hidden: HashSet<String>,
}

fn seen(parts: &mut Parts, views: &mut Views, side: &dyn Side, device: &str, watching: &[String], watch: &Watch, quiet: bool) -> Option<Seen> {
    if let Some(view) = views.small(parts, side, device) {
        let own = view.parts.iter().filter(|(name, _)| !name.ends_with('#')).map(|(name, part)| (name.clone(), part.clone())).collect();
        let texts = view.texts.clone();
        views.drop_secrets(device);
        return Some(Seen { principal: None, parts: own, quiet_live: None, texts, whole: false, hidden: watching.iter().cloned().collect() });
    }
    let principal = side.principal(device)?;
    let look =
        Look { principal: &principal, watching, reasoning_watch: &watch.reasoning_watch, quiet, reasoning: watch.reasoning_negotiated, light: watch.light };
    let view = views.cut(parts, side, &look);
    let whole = view.is_none();
    let of = view.map_or(&parts.held, |view| &view.parts);
    let named = |name: String| {
        let part = of.get(if quiet && name == "live" { "quietLive" } else { &name })?.clone();
        Some((name, part))
    };
    let nothing = |id: &&String| of.get(&format!("chat:{id}")).is_none_or(|part| *part.json == *"null");
    Some(Seen {
        principal: Some(principal),
        parts: parts.names(watching).into_iter().filter_map(named).collect(),
        quiet_live: of.get("quietLive").map(|part| part.version),
        texts: None,
        whole,
        hidden: watching.iter().filter(nothing).cloned().collect(),
    })
}

/// Older apps make bots from the fields of a template they know. They are sent plain ones only.
fn plain_templates(part: &Part, parts: &mut Parts) -> Arc<Part> {
    part.other(|part| {
        let all: Vec<Value> = serde_json::from_str(&part.json).unwrap_or_default();
        let plain: Vec<&Value> = all.iter().filter(|template| !template.truthy("bundle")).collect();
        if plain.len() == all.len() {
            Part::new(part.version, part.json.clone())
        } else {
            Part::new(parts.next_version(), js::stringify(&serde_json::json!(plain)))
        }
    })
}

/// What bots ask phones for. A private one goes only to the phone it is for.
fn own_asks(part: &Part, device: &str) -> String {
    let asks: Vec<Value> = serde_json::from_str(&part.json).unwrap_or_default();
    let private = |tool: &str| is_alarm_tool(tool) || is_apple_device_tool(tool) || matches!(tool, "phone_messages_compose" | "phone_mail_compose");
    let own =
        asks.into_iter().filter(|ask| (!ask.has("desktopGrant") && !private(ask.text("tool").unwrap_or_default())) || ask.text("deviceId") == Some(device));
    js::stringify(&own.collect())
}

/// The snapshots to keep once an answer goes out, of the parts it is sent the changes of.
#[derive(Default)]
struct Kept {
    rows: Option<Option<Arc<Snapshot>>>,
    tasks: Vec<(String, Option<Arc<Snapshot>>)>,
    summaries: Vec<(String, Option<Arc<Snapshot>>)>,
    steps: Vec<(String, Option<Arc<Snapshot>>)>,
    pages: Vec<(String, Option<Arc<Snapshot>>)>,
    reasoning: Vec<(String, (i64, Arc<Value>))>,
    text: Vec<(String, Option<Cursor>)>,
}

/// The parts of an answer as they are written.
struct Answer {
    text: String,
    count: usize,
}

impl Answer {
    fn add(&mut self, name: &str, json: &str) {
        if self.count > 0 {
            self.text.push(',');
        }
        self.count += 1;
        self.text.push_str(&js::quoted(name));
        self.text.push(':');
        self.text.push_str(json);
    }
}

fn soonest(a: Option<i64>, b: Option<i64>) -> Option<i64> {
    a.into_iter().chain(b).min()
}

/// Looks for what a session hasn't got. What goes out counts as sent.
#[allow(clippy::too_many_lines)]
pub(crate) fn news(
    parts: &mut Parts,
    views: &mut Views,
    side: &dyn Side,
    session: &Arc<Session>,
    watch: &mut Watch,
    asked: &mut Asked,
    pace: Pace,
) -> Result<News> {
    let device = session.device.as_str();
    let team = asked.paged.then(|| side.team());
    let mut watching = asked.watching.clone();
    for id in &watch.reasoning_watch {
        if !watching.contains(id) {
            watching.push(id.clone());
        }
    }
    // A device that is sent text from where it is, or none, is sent whether there is any with the
    // rest: a text that grows wakes nobody then.
    let quiet = asked.cursors.is_some() || watch.no_text;
    let Some(seen) = seen(parts, views, side, device, &watching, watch, quiet) else { return Ok(News::Nothing) };
    let now = now_ms();
    let loose = watch.chunks && watch.held_since.is_some_and(|since| now - since >= HOLD_MAX_MS);

    let mut answer = Answer { text: String::new(), count: 0 };
    let mut versions: IndexMap<String, i64> = IndexMap::new();
    let mut kept = Kept::default();
    // What it holds of a page that is out of view stays as it said: if the page changed, it is sent
    // when the person comes back to it.
    if let Some(name) = watch.keep_page.as_ref().map(|id| format!("chat:{id}"))
        && let Some(version) = asked.known.get(&name)
    {
        versions.insert(name, *version);
    }
    let mut text_only = true;
    let mut progress = false;

    for (name, part) in seen.parts {
        // Only who is sent the rows of chats by their changes reads a chat's context apart.
        if name.starts_with("context:") && asked.rows.is_none() {
            continue;
        }
        let part = if name == "templates" && !watch.new_templates { plain_templates(&part, parts) } else { part };
        versions.insert(name.clone(), part.version);
        let known = asked.known.get(&name).copied();
        if known == Some(part.version) {
            if name == "chats"
                && let Some(rows) = &asked.rows
                && rows.lock().get("chats").is_none_or(|held| held.version != part.version)
                && let Some(snapshot) = chat_rows_for(&part, None, None)?.snapshot
            {
                rows.lock().insert(name.clone(), snapshot);
            }
            // Reconnect with an in-memory array at this exact version. Prime the new
            // session so the very next edit still travels as one task.
            if name == "tasks"
                && let Some(tasks) = &asked.tasks
                && tasks.lock().get("tasks").is_none_or(|held| held.version != part.version)
                && let Some(snapshot) = task_rows_for(&part, None, None).snapshot
            {
                tasks.lock().insert(name, snapshot);
            }
            continue;
        }
        let only_grew = name == "live" && !quiet && matches!((known, seen.quiet_live), (Some(known), Some(quiet)) if known > quiet);
        let is_page = name.starts_with("chat:");
        let light = watch.light && (is_page || name.starts_with("run:"));
        let mut went_on = false;
        let json: Arc<str> = if name == "asks" && *part.json != *"[]" {
            own_asks(&part, device).into()
        } else if name == "chats"
            && let Some(rows) = &asked.rows
        {
            let sent = chat_rows_for(&part, rows.lock().get("chats"), known)?;
            kept.rows = Some(sent.snapshot);
            // Only a context changed: no row goes, and the device takes this version for its rows.
            let Some(json) = sent.json else { continue };
            json
        } else if is_page && asked.pages.is_some() {
            let sent = chat_page_for(&part, asked.page_base(&name).as_ref(), known, light)?;
            kept.pages.push((name.clone(), sent.snapshot));
            let Some(json) = sent.json else { continue };
            json
        } else if name == "tasks"
            && let Some(tasks) = &asked.tasks
        {
            let sent = task_rows_for(&part, tasks.lock().get("tasks"), known);
            kept.tasks.push((name.clone(), sent.snapshot));
            sent.json.unwrap_or_else(|| part.json.clone())
        } else if name == "runs"
            && let Some(summaries) = &asked.summaries
        {
            let sent = run_rows_for(&part, true, summaries.lock().get("runs"), known)?;
            kept.summaries.push((name.clone(), sent.snapshot));
            went_on = sent.progress && asked.paces_summaries;
            progress = went_on;
            sent.json.unwrap_or_else(|| part.json.clone())
        } else if name.starts_with("run:")
            && let Some(steps) = &asked.steps
        {
            let sent = run_rows_for(&part, false, steps.lock().get(&name), known)?;
            kept.steps.push((name.clone(), sent.snapshot));
            sent.json.unwrap_or_else(|| part.json.clone())
        } else if light {
            part.light()?
        } else {
            part.json.clone()
        };
        if !only_grew && !went_on {
            text_only = false;
        }
        answer.add(&name, &json);
    }

    // Words, and thoughts.
    let mut held = false;
    let mut words_in: Option<i64> = None;
    let mut words = false;
    let mut first_words = false;
    let mut thoughts_grow = watch.no_text;
    for chat in &watching {
        let shown = seen.whole || seen.texts.as_ref().is_some_and(|texts| texts.contains(chat)) || !seen.hidden.contains(chat);
        let follows = watch.reasoning_watch.contains(chat);
        if let Some(cursors) = asked.cursors.as_ref().filter(|_| asked.watching.contains(chat)) {
            let cursor = cursors.get(chat);
            let wanted = shown && !watch.no_text && watch.text_watch.as_ref().is_none_or(|wanted| wanted.contains(chat));
            let raw = if wanted { parts.texts.get(chat) } else { None };
            let text = if watch.separate_thinking && !follows {
                raw.and_then(|raw| raw.reply.as_deref())
            } else {
                raw.map(|raw| raw.projected.as_deref().filter(|_| follows).unwrap_or(raw))
            };
            let mut delta = text::text_delta(text, cursor);
            if let (true, Some(text), Words::More(_)) = (watch.chunks, text, &delta) {
                let (cut, waits) = text::chunk_delta(text, delta, cursor, loose);
                delta = cut;
                held |= waits;
                if let Words::More(more) = &delta
                    && !more.stream.add.is_empty()
                {
                    // A change of something else goes at once, without a growing paragraph drawn
                    // again with it: the device stays where it is until its next words are due.
                    let wait = watch.last_words.map_or(0, |last| last + pace.reply - now);
                    // The first piece of a follow may go on with a reply the first answer began.
                    if (pace.throttle || asked.follows) && more.stream.from > 0 && wait > 0 {
                        words_in = Some(wait);
                        delta = Words::Nothing;
                    } else {
                        words = true;
                        first_words |= more.stream.from == 0;
                    }
                }
            }
            if let Some((text, preview)) = text.and_then(|text| Some((text, text.preview.as_ref()?))) {
                // Where the thoughts are is told also while the first words are held back.
                if matches!(delta, Words::Nothing) && cursor.is_none_or(|cursor| cursor.id != text.id) {
                    delta = Words::More(Delta { id: text.id.clone(), stream: Suffix::default(), thinking: Suffix::default(), preview: None });
                }
                if let Words::More(more) = &mut delta {
                    more.preview = Some(preview.clone());
                }
            }
            let told = match &delta {
                Words::Nothing => None,
                Words::Clear => Some((Value::Null, None)),
                Words::More(more) => {
                    let mut value = more.value();
                    if more.stream.from == 0
                        && !more.stream.add.is_empty()
                        && let Some((answer, segment)) = raw.and_then(|text| text.part.as_ref())
                    {
                        value["answerId"] = Value::from(answer.clone());
                        value["segmentId"] = Value::from(segment.clone());
                    }
                    Some((value, Some(more.cursor())))
                }
            };
            if let Some((value, at)) = told {
                answer.add(&format!("text:{chat}"), &js::stringify(&value));
                if asked.follows || asked.reuses_versions {
                    kept.text.push((chat.clone(), at));
                }
            }
        }
        if !follows {
            continue;
        }
        let name = format!("reasoning:{chat}");
        let current = if shown { parts.reasoning.get(chat) } else { None };
        let sent = watch.reasoning_sent.get(chat);
        let known = asked.known.get(&name).copied();
        if current.is_none() && sent.is_none() && known.is_none() {
            continue;
        }
        let version = current.map_or(0, |current| current.version);
        versions.insert(name.clone(), version);
        if known == Some(version) && sent.is_some_and(|(sent, _)| *sent == version) {
            continue;
        }
        let snapshot = current.map_or_else(|| Arc::new(Value::Null), |current| current.snapshot.clone());
        let acknowledged = sent.filter(|(sent, _)| known == Some(*sent)).map(|(_, snapshot)| &**snapshot);
        // The end of the thoughts can be lost with a connection: it is told until it is known.
        let delta = if snapshot.is_null() {
            let stale = known.is_some_and(|known| known > 0 && known != version);
            (sent.is_some_and(|(_, snapshot)| !snapshot.is_null()) || stale).then_some(Value::Null)
        } else {
            text::reasoning_delta(&snapshot, acknowledged)
        };
        if let Some(delta) = delta {
            answer.add(&name, &js::stringify(&delta));
            // Thoughts that only grow can be told together. A new one, an end or a change goes.
            let grows = |item: &Value| item.whole("from").is_some_and(|from| from > 0) && item.at("finished").is_null() && item.truthy("add");
            thoughts_grow &= delta.is_object() && delta.at("order").is_null() && delta.at("remove").is_null() && delta.list("items").iter().all(grows);
            kept.reasoning.push((chat.clone(), (version, snapshot)));
        }
    }

    if held {
        watch.held_since.get_or_insert(now);
    } else if words_in.is_none() {
        watch.held_since = None;
    }
    let due = watch.held_since.filter(|_| held).map(|since| (since + HOLD_MAX_MS - now).max(1));
    let pending = soonest(words_in, due);
    let in_time = |wait: i64| Ok(News::Later(soonest(Some(wait), pending).unwrap_or(wait)));
    if answer.count == 0 {
        return Ok(pending.filter(|_| pace.throttle || asked.follows).map_or(News::Nothing, News::Later));
    }
    // The wait stays open for an approval, a message or the chat that is looked at. Only what runs
    // did on the way waits here, and the next change can end the wait before its time.
    if progress && answer.count == 1 {
        let paced = pace.throttle && pace.interval > 0;
        let next = watch.last_progress.map_or(0, |last| last + SUMMARY_MS).max(if paced { watch.last_news.unwrap_or(0) + pace.interval } else { 0 });
        if next > now {
            return in_time(next - now);
        }
    } else {
        let thoughts_only = thoughts_grow && kept.reasoning.len() == answer.count;
        let gap = if thoughts_only {
            CHUNK_MS
        } else if watch.chunks && text_only {
            if words { pace.reply } else { CHUNK_MS }
        } else if text_only {
            pace.interval.max(pace.reply)
        } else if pace.interval > 0 {
            pace.interval
        } else {
            CHUNK_DIRECT_MS
        };
        let last = if watch.chunks && words && text_only { watch.last_words } else { watch.last_news };
        let wait = last.unwrap_or(0) + gap - now;
        if pace.throttle && (text_only || pace.interval > 0) && wait > 0 && !(first_words && text_only) {
            return in_time(wait);
        }
    }

    // With text alone the versions it holds need not come again, but for the ones that changed. One
    // that is gone always takes a whole list.
    let changes = asked.reuses_versions && !kept.text.is_empty() && asked.known.keys().all(|name| versions.contains_key(name));
    let mut text = format!("{{\"epoch\":{},", js::quoted(&parts.epoch));
    if changes {
        let changed: Map = versions
            .iter()
            .filter(|(name, version)| asked.known.get(*name) != Some(version))
            .map(|(name, version)| (name.clone(), (*version).into()))
            .collect();
        text.push_str("\"v\":null,\"versionChanges\":");
        text.push_str(&js::stringify(&Value::Object(changed)));
    } else {
        let all: Map = versions.iter().map(|(name, version)| (name.clone(), (*version).into())).collect();
        text.push_str("\"v\":");
        text.push_str(&js::stringify(&Value::Object(all)));
    }
    text.push_str(",\"parts\":{");
    // Check the complete batch before allocating its copy or changing any delta bases.
    if asked.paged {
        Transfer::check_size(text.len() + answer.text.len() + 2)?;
    }
    text.reserve_exact(answer.text.len() + 2);
    text.push_str(&answer.text);
    drop(answer);
    text.push_str("}}");

    let paged = if text.len() > PAGE
        && let (Some(principal), Some(team)) = (seen.principal, team)
    {
        text = Transfer::start(session, watch, text, principal, team);
        true
    } else {
        false
    };

    if progress {
        watch.last_progress = Some(now);
    }
    if words {
        watch.last_words = Some(now);
    }
    for (bases, sent) in [(&asked.tasks, kept.tasks), (&asked.summaries, kept.summaries), (&asked.steps, kept.steps)] {
        let Some(bases) = bases else { continue };
        let mut bases = bases.lock();
        for (name, snapshot) in sent {
            match snapshot {
                Some(snapshot) => drop(bases.insert(name, snapshot)),
                None => drop(bases.remove(&name)),
            }
        }
    }
    if let (Some(rows), Some(snapshot)) = (&asked.rows, kept.rows) {
        match snapshot {
            Some(snapshot) => drop(rows.lock().insert("chats".into(), snapshot)),
            None => drop(rows.lock().remove("chats")),
        }
    }
    for (name, snapshot) in &kept.pages {
        asked.keep_page(name, snapshot.as_ref());
    }
    watch.reasoning_sent.extend(kept.reasoning);

    if asked.follows {
        asked.known = versions;
        // Never made here: a client that didn't say where it is reads whole texts, for as long as it follows.
        if let Some(cursors) = &mut asked.cursors {
            for (chat, at) in kept.text {
                match at {
                    Some(at) => drop(cursors.insert(chat, at)),
                    None => drop(cursors.remove(&chat)),
                }
            }
        }
    }
    let now = now_ms();
    watch.last_news = Some(now);
    watch.watch_until = now + MAX_WAIT_MS;
    Ok(News::Text { text, next: pending, paged })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn draft_events_only_reach_the_addressed_pairing() {
        let mail = json!({"tool":"phone_mail_compose","deviceId":"first","args":{"subject":"Sample"}});
        let text = json!({"tool":"phone_messages_compose","deviceId":"second","args":{"body":"Sample"}});
        let part = Part::new(1, json!([mail, text]).to_string());
        let seen = |device| serde_json::from_str::<Value>(&own_asks(&part, device)).unwrap();
        assert_eq!(seen("first"), json!([mail]));
        assert_eq!(seen("second"), json!([text]));
        assert_eq!(seen("unrelated"), json!([]));
    }
}
