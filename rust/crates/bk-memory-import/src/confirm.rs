//! Writing what the person kept. Follows `confirm` of `memory-import.mjs`.
//!
//! This is the only place an import writes to memory. Each kept candidate goes through the guard again, now at the confidence
//! that a person's review gives it, and is saved by the functions of `bk-memory`. The review is forgotten when this ends,
//! whatever happened, and with it the archive it was made from.

use std::collections::HashSet;

use bk_base::{Error, Json, Result, Value, js, json};
use bk_memory::{
    files::read_erase_key_if_present,
    guard::{GuardOptions, Guarded, continuity_guard},
    memory::{Memory, TieredOptions},
    tier::{collect_erased_hashes, matches_erased_text},
};

use crate::{
    importer::{Importer, is_import_id},
    text::text_of,
};

/// How a kept candidate was received.
enum Saved {
    Bank(Option<String>),
    People(Option<String>),
    Duplicate(Option<String>),
    Rejected,
}

impl Importer {
    /// Saves the candidates of a review that the person kept. A candidate that no longer passes is rejected and the others are saved.
    pub fn confirm(&self, bot_id: Option<&str>, import_id: &Value, accepted: &Value) -> Result<Value> {
        let _confirming = self.confirm_gate.lock();
        let ws = self.open_for_work()?;
        let bot_id = self.known_bot(&ws, bot_id)?;
        let id = js::trim(&text_of(import_id)).to_owned();
        if !is_import_id(&id) {
            return Err(Error::new("Invalid import session id."));
        }
        let candidates = {
            let inner = self.inner.lock();
            let Some(session) = inner.sessions.iter().find(|session| session.id == id && session.bot_id == bot_id) else {
                return Err(Error::new("That import review session has expired or was already completed."));
            };
            session.candidates.clone()
        };
        let Some(accepted) = accepted.as_array() else { return Err(Error::new("Give the list of candidate ids to keep.")) };
        let wanted: HashSet<String> = accepted.iter().map(|id| js::trim(&text_of(id)).to_owned()).filter(|id| !id.is_empty()).collect();

        let host_key = read_erase_key_if_present(ws.dir());
        let erased = collect_erased_hashes(ws.dir(), &host_key, "");
        let now = self.now();

        let (mut bank, mut people, mut duplicates, mut rejected) = (0u64, 0u64, 0u64, 0u64);
        let mut saved_ids: Vec<Value> = Vec::new();
        let saved = self.memory.reading(&ws, |live, fx| {
            let memory = Memory::new(live, fx);
            let mut outcomes = Vec::new();
            for candidate in candidates.iter().filter(|candidate| candidate.text("id").is_some_and(|id| wanted.contains(id))) {
                outcomes.push(self.save_candidate(&memory, live, &bot_id, &id, candidate, &erased, &host_key, now));
            }
            if outcomes.iter().any(|outcome| matches!(outcome, Saved::Bank(_) | Saved::People(_))) {
                bk_memory::ground::Neighbours::schedule_voice_context(fx, &bot_id);
                bk_memory::ground::Neighbours::changed(fx);
            }
            outcomes
        });
        for outcome in saved {
            match outcome {
                Saved::Bank(entry) => {
                    bank += 1;
                    saved_ids.extend(entry.map(Value::from));
                }
                Saved::People(entry) => {
                    people += 1;
                    saved_ids.extend(entry.map(Value::from));
                }
                Saved::Duplicate(entry) => {
                    duplicates += 1;
                    saved_ids.extend(entry.map(Value::from));
                }
                Saved::Rejected => rejected += 1,
            }
        }

        // The review, whatever it came to, and the archive it was made from are gone.
        let mut inner = self.inner.lock();
        inner.ops.retain(|op| op.result.as_ref().and_then(|result| result.text("importId")) != Some(id.as_str()));
        self.cleanup_session(&mut inner, &id);
        drop(inner);
        self.arm();
        Ok(json!({"ok": true, "importId": id, "savedBank": bank, "savedPeople": people, "duplicates": duplicates, "rejected": rejected, "savedIds": saved_ids}))
    }

    #[allow(clippy::too_many_arguments)]
    fn save_candidate(
        &self,
        memory: &Memory<'_>,
        live: &dyn bk_memory::ground::Ground,
        bot_id: &str,
        import_id: &str,
        candidate: &Value,
        erased: &HashSet<String>,
        host_key: &str,
        now: i64,
    ) -> Saved {
        if candidate.text("sensitivity") == Some("sensitive") {
            return Saved::Rejected;
        }
        let from = candidate.at("source");
        let mut source = json!({"type": "import", "importId": import_id, "provider": from.at("provider")});
        if let Some(map) = source.as_object_mut() {
            if let Some(file) = from.filled("file") {
                map.insert("file".into(), file.into());
            }
            if let Some(line) = bk_base::json::whole(from.at("line")).filter(|line| *line >= 1) {
                map.insert("line".into(), line.into());
            }
            map.insert("reviewed".into(), true.into());
        }
        let kind = candidate.text("kind").unwrap_or_default();
        let person = candidate.at("person");
        let mut entry = json!({
            "v": 1,
            "id": if kind == "person" { "ppl_01IMPORTCONFIRM00000000000" } else { "mem_01IMPORTCONFIRM00000000000" },
            "kind": candidate.at("kind"),
            "text": candidate.at("text"),
            "confidence": 0.8,
            "sensitivity": if candidate.text("sensitivity") == Some("sensitive") { "sensitive" } else { "normal" },
            "source": source.clone(),
            "by": "import",
            "bots": [bot_id],
            "createdAt": now,
            "observedAt": now,
            "updatedAt": now,
        });
        if let Some(map) = entry.as_object_mut() {
            if bk_base::json::truthy(person) {
                map.insert("subject".into(), json!({"type": "person", "slug": person.at("slug")}));
            }
            if bk_base::json::truthy(candidate.at("domain")) {
                map.insert("domain".into(), candidate.at("domain").clone());
            }
        }
        // The guard is asked again: it may have changed, and a person's review raises the confidence it is judged at.
        let text = match continuity_guard(&entry, &GuardOptions { ground: Some(live), ..GuardOptions::default() }) {
            Guarded::Ok { sensitive: false, text, .. } => text,
            _ => return Saved::Rejected,
        };
        if matches_erased_text(&text, erased, host_key, "") {
            return Saved::Rejected;
        }
        let silent_at = TieredOptions { now: Some(now), silent: true, ..TieredOptions::default() };
        let duplicate = |res: &Value| bk_base::json::truthy(res.at("duplicate")) && !bk_base::json::truthy(res.at("coOwned"));
        if candidate.text("group") == Some("people") && bk_base::json::truthy(person) {
            let input = json!({"text": text, "person": person.clone(), "confidence": 0.8, "sensitivity": "normal", "by": "import", "source": source});
            return match memory.save_person(bot_id, &input, Some(now), true) {
                Ok(res) => {
                    let id = res.at("entry").filled("id").map(str::to_owned);
                    if duplicate(&res) { Saved::Duplicate(id) } else { Saved::People(id) }
                }
                Err(_) => Saved::Rejected,
            };
        }
        let mut input = json!({"kind": candidate.at("kind"), "text": text, "confidence": 0.8, "sensitivity": "normal", "by": "import", "source": source});
        if bk_base::json::truthy(candidate.at("domain"))
            && let Some(map) = input.as_object_mut()
        {
            map.insert("domain".into(), candidate.at("domain").clone());
        }
        match memory.save_tiered(bot_id, &input, &silent_at) {
            Ok(res) => {
                let id = res.filled("id").map(str::to_owned);
                if duplicate(&res) { Saved::Duplicate(id) } else { Saved::Bank(id) }
            }
            Err(_) => Saved::Rejected,
        }
    }
}
