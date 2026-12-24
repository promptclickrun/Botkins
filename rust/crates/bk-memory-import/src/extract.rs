//! Asking a model for candidate memories, and judging what it answers. Follows `resolveImportModel`, `askExtractionModel`,
//! `extractCandidatesFromSegments` and `existingNormsForBot` of `memory-import.mjs`.
//!
//! The model gets no tools and answers in a session of its own that is thrown away. What it answers is data too: every item is cleaned,
//! its source is looked up in a table the host made (so it can't name a file or a line), and it goes through the same guard as anything
//! else that is remembered. Nothing is written here.

use std::{collections::HashSet, time::Duration};

use bk_base::{Error, Json, Map, Result, Value, js, json, uuid};
use bk_core::{Ask, Workspace};
use bk_memory::{
    files::{read_all_bank_entries, read_all_people_entries},
    ground::Ground,
    guard::{GuardOptions, Guarded, continuity_guard, find_secret_or_id, normalize_continuity_text, sanitize_outbound_import_text, strip_hidden},
    live::Live,
    tier::matches_erased_text,
};
use bk_upkeep::runner::{Failure, Label, served_run_model};
use tokio_util::sync::CancellationToken;

use crate::{
    export::Segment,
    importer::Importer,
    limits::{EXTRACT_TIMEOUT_MS, MAX_CANDIDATES},
    text::{
        EXTRACTION_INSTRUCTIONS, NON_SENSITIVE_DOMAINS, build_extraction_prompt, candidate_text, clean_person_meta, normalize_group_and_kind, pack_default,
        parse_extraction_json, text_of,
    },
};

/// What was counted while a model's items were judged.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Stats {
    pub chunks_processed: u64,
    pub total_extracted: u64,
    pub filtered_guard: u64,
    pub filtered_sensitive: u64,
    pub filtered_erased: u64,
    pub filtered_duplicate: u64,
}

impl Stats {
    /// As the review shows it, with the fields in the order of the JavaScript.
    pub fn to_map(&self) -> Map {
        let mut map = Map::new();
        for (key, value) in [
            ("chunksProcessed", self.chunks_processed),
            ("totalExtracted", self.total_extracted),
            ("filteredGuard", self.filtered_guard),
            ("filteredSensitive", self.filtered_sensitive),
            ("filteredErased", self.filtered_erased),
            ("filteredDuplicate", self.filtered_duplicate),
        ] {
            map.insert(key.into(), value.into());
        }
        map
    }

    /// Adds what another pass counted.
    pub fn add(&mut self, other: &Stats) {
        self.chunks_processed += other.chunks_processed;
        self.total_extracted += other.total_extracted;
        self.filtered_guard += other.filtered_guard;
        self.filtered_sensitive += other.filtered_sensitive;
        self.filtered_erased += other.filtered_erased;
        self.filtered_duplicate += other.filtered_duplicate;
    }
}

/// What one extraction is for: the workspace, the bot, the review it makes, and what stops it.
#[derive(Clone, Copy)]
pub struct Job<'a> {
    pub ws: &'a std::sync::Arc<Workspace>,
    pub bot_id: &'a str,
    pub import_id: &'a str,
    pub cancel: &'a CancellationToken,
}

/// What the person already has and has erased, which a candidate must not repeat.
pub struct Known<'a> {
    pub norms: &'a HashSet<String>,
    pub erased: &'a HashSet<String>,
    pub host_key: &'a str,
    pub fallback_key: &'a str,
}

/// The candidates of a pass, with what was counted.
pub struct Extracted {
    pub candidates: Vec<Value>,
    pub stats: Stats,
}

/// Runs `work` with the state held for reading, as memory's code sees it. Never across an `await`.
pub(crate) fn grounded<R>(ws: &Workspace, work: impl FnOnce(&dyn Ground) -> R) -> R {
    let state = ws.read();
    let live = Live::new(ws, &state);
    work(&live)
}

fn nullish(value: &Value) -> Option<&Value> {
    (!value.is_null()).then_some(value)
}

fn is_router(choice: &Value) -> bool {
    choice.text("provider") == Some("botkins-router")
}

impl Importer {
    /// The model that reads what is imported: the person's upkeep model, else the cheaper one of the bot's own (never the router).
    pub async fn resolve_model(&self, ws: &std::sync::Arc<Workspace>, bot_id: &str) -> Option<Value> {
        let (settings, bot_model) = {
            let state = ws.read();
            (state.settings().clone(), state.bot(bot_id).and_then(|bot| bot.model.clone()).map(Value::Object))
        };
        if bk_base::json::truthy(settings.at("upkeepModel")) {
            return Some(settings.at("upkeepModel").clone());
        }
        let mut choice = bot_model.or_else(|| nullish(settings.at("model")).cloned()).unwrap_or(Value::Null);
        if !bk_base::json::truthy(&choice) || is_router(&choice) {
            choice = nullish(settings.at("routineModel"))
                .cloned()
                .or_else(|| nullish(settings.at("model")).filter(|model| !is_router(model)).cloned())
                .unwrap_or(Value::Null);
        }
        if !bk_base::json::truthy(&choice) {
            return None;
        }
        let models = ws.engine().models(ws, Map::new()).await.unwrap_or_default();
        Some(bk_learning::text::cheap_model(&choice, &models))
    }

    /// One question to the model, in a session with no tools. The prompt is stopped first if anything that must stay private is in it.
    pub async fn ask_extraction(&self, ws: &std::sync::Arc<Workspace>, bot_id: &str, prompt: String, cancel: &CancellationToken) -> Result<String> {
        if find_secret_or_id(&prompt).is_some() {
            return Err(Error::new("Blocked outbound extraction prompt containing restricted identifiers or credentials."));
        }
        let cancelled = || Error::new("Import cancelled.");
        let Some(model) = self.resolve_model(ws, bot_id).await else { return Err(Error::new("Choose a model in Settings before importing memories.")) };
        if cancel.is_cancelled() {
            return Err(cancelled());
        }
        let served = ws.engine().served(ws, model).await?;
        if cancel.is_cancelled() {
            return Err(cancelled());
        }
        let folder = ws.dir().join("upkeep").join(".session");
        {
            use bk_base::os::DirBuilderExt as _;
            std::fs::DirBuilder::new().recursive(true).mode(0o700).create(&folder).map_err(|error| Error::system(error.to_string()))?;
        }
        let mut session = Map::new();
        session.insert("temporary".into(), true.into());
        session.insert("sourcesOnly".into(), true.into());
        session.insert("unattended".into(), true.into());
        session.insert("approval".into(), "read".into());
        session.insert("maxInputTokens".into(), 24_000.into());
        session.insert("maxOutputTokens".into(), 4_000.into());
        let label = Label { id: format!("import-{}", uuid()), bot_id: Some(bot_id), upkeep: "memory-import", title: "Memory import extraction".to_owned() };
        let run = self.upkeep.background_run(label, served_run_model(&served), self.now());
        let ask = Ask {
            purpose: "mem-import",
            model: served.choice,
            instructions: EXTRACTION_INSTRUCTIONS.to_owned(),
            context: String::new(),
            prompt,
            attachments: Vec::new(),
            folder: Some(folder),
            tools: Vec::new(),
            turn: None,
            timeout: Some(Duration::from_millis(EXTRACT_TIMEOUT_MS)),
            cancel: cancel.clone(),
            session,
            heard: Some(run.listener()),
        };
        let reply = ws.engine().ask(ws, ask).await;
        run.answered(reply.as_ref().ok());
        let reply = match reply {
            Ok(_) if cancel.is_cancelled() => Err(cancelled()),
            reply => reply,
        };
        match reply {
            Ok(reply) => {
                run.finish(None)?;
                Ok(reply.text)
            }
            Err(error) => {
                // A question that never went out cost nothing and leaves no run.
                if run.was_sent() {
                    run.finish(Some(Failure { error: &error, stopped: cancel.is_cancelled(), setup: false }))?;
                }
                Err(error)
            }
        }
    }

    /// Cuts the segments into pieces, asks the model about each, and keeps what passes the guard. Writes nothing.
    pub async fn extract_candidates(&self, job: Job<'_>, provider: &str, segments: &[Segment], known: &Known<'_>) -> Result<Extracted> {
        let Job { ws, bot_id, import_id, cancel } = job;
        let cancelled = || Error::new("Import cancelled.");
        // The whole guard runs on the original text before anything is cut, so a secret can't be split across two pieces.
        let sanitized: Vec<Segment> = segments
            .iter()
            .filter_map(|segment| {
                let safe = sanitize_outbound_import_text(&segment.text);
                (!safe.is_empty()).then(|| Segment { text: safe, ..segment.clone() })
            })
            .collect();
        let chunks = pack_default(&sanitized);
        let mut candidates: Vec<Value> = Vec::new();
        let mut seen: HashSet<String> = known.norms.clone();
        let mut stats = Stats::default();
        let default_file = if provider == "summary" { "summary.md".to_owned() } else { format!("{provider}-export") };
        let now = self.now();

        for (index, chunk) in chunks.iter().enumerate() {
            if cancel.is_cancelled() {
                return Err(cancelled());
            }
            if candidates.len() >= MAX_CANDIDATES {
                break;
            }
            // The model cites `S1`, `S2`, ...; the file and line come from this table, never from what it says.
            let table: Vec<(String, u64)> = chunk
                .iter()
                .map(|segment| {
                    let file = sanitize_source_file(ws, &segment.file).unwrap_or_else(|| default_file.clone());
                    (file, if segment.line >= 1 { segment.line } else { 1 })
                })
                .collect();
            let prompt = build_extraction_prompt(chunk, provider, index, chunks.len());
            let raw_output = self.ask_extraction(ws, bot_id, prompt, cancel).await?;
            stats.chunks_processed += 1;

            for raw in parse_extraction_json(&raw_output) {
                if candidates.len() >= MAX_CANDIDATES {
                    break;
                }
                if !raw.is_object() && !raw.is_array() {
                    continue;
                }
                stats.total_extracted += 1;
                let sensitivity = js::trim(&text_of(raw.at("sensitivity"))).to_lowercase();
                let sensitive_kind = raw.at("sensitiveKind").as_str().map_or("", js::trim);
                if sensitivity == "sensitive" || !sensitive_kind.is_empty() {
                    stats.filtered_sensitive += 1;
                    continue;
                }
                let text = candidate_text(&raw);
                if text.is_empty() {
                    stats.filtered_guard += 1;
                    continue;
                }
                let (group, kind) = normalize_group_and_kind(&raw);
                let mut person = None;
                if group == "people" {
                    person = clean_person_meta(raw.at("person"), &text);
                    if person.is_none() {
                        stats.filtered_guard += 1;
                        continue;
                    }
                }
                let key = raw.at("segmentId").as_str().map(|id| js::trim(id).to_uppercase()).unwrap_or_default();
                let cited = if !key.is_empty() {
                    key.strip_prefix('S')
                        .and_then(|rest| rest.parse::<usize>().ok())
                        .filter(|at| *at >= 1 && format!("S{at}") == key)
                        .and_then(|at| table.get(at - 1))
                } else if chunk.len() == 1 {
                    table.first()
                } else {
                    None
                };
                let Some((file, line)) = cited else {
                    stats.filtered_guard += 1;
                    continue;
                };
                let domain =
                    raw.at("domain").as_str().map(|domain| js::trim(domain).to_lowercase()).filter(|domain| NON_SENSITIVE_DOMAINS.contains(&domain.as_str()));
                let source = json!({"type": "import", "importId": import_id, "provider": provider, "file": file.clone(), "line": *line});
                let mut entry = json!({
                    "v": 1,
                    "id": if kind == "person" { "ppl_01IMPORTCANDIDATE000000000" } else { "mem_01IMPORTCANDIDATE000000000" },
                    "kind": kind,
                    "text": text.clone(),
                    "confidence": 0.6,
                    "sensitivity": "normal",
                    "source": source.clone(),
                    "by": "import",
                    "bots": [bot_id],
                    "createdAt": now,
                    "observedAt": now,
                    "updatedAt": now,
                });
                if let Some(person) = &person {
                    entry.as_object_mut().map(|map| map.insert("subject".into(), json!({"type": "person", "slug": person.at("slug")})));
                }
                if let Some(domain) = &domain {
                    entry.as_object_mut().map(|map| map.insert("domain".into(), domain.as_str().into()));
                }
                // Every candidate passes the guard before it is shown for review.
                let guard = grounded(ws, |ground| continuity_guard(&entry, &GuardOptions { ground: Some(ground), ..GuardOptions::default() }));
                let guarded = match guard {
                    Guarded::Refused { reason, .. } => {
                        if reason.starts_with("sensitive") {
                            stats.filtered_sensitive += 1;
                        } else {
                            stats.filtered_guard += 1;
                        }
                        continue;
                    }
                    Guarded::Ok { sensitive: true, .. } => {
                        stats.filtered_sensitive += 1;
                        continue;
                    }
                    Guarded::Ok { text, .. } => text,
                };
                if matches_erased_text(&guarded, known.erased, known.host_key, known.fallback_key) {
                    stats.filtered_erased += 1;
                    continue;
                }
                let norm = normalize_continuity_text(&guarded);
                if norm.is_empty() || seen.contains(&norm) {
                    stats.filtered_duplicate += 1;
                    continue;
                }
                seen.insert(norm);
                let mut candidate = json!({
                    "id": format!("cand_{}", candidates.len() + 1),
                    "group": group,
                    "kind": kind,
                    "text": guarded,
                    "confidence": 0.6,
                    "sensitivity": "normal",
                    "source": source,
                });
                if let Some(map) = candidate.as_object_mut() {
                    if let Some(person) = person {
                        map.insert("person".into(), person);
                    }
                    if let Some(domain) = domain {
                        map.insert("domain".into(), domain.into());
                    }
                }
                candidates.push(candidate);
            }
        }
        Ok(Extracted { candidates, stats })
    }

    /// The normalised texts of what a bot already remembers, so that an import doesn't offer them again.
    pub fn existing_norms(&self, dir: &std::path::Path, bot_id: &str) -> HashSet<String> {
        let mut norms = HashSet::new();
        for entry in read_all_bank_entries(dir).into_iter().chain(read_all_people_entries(dir)) {
            if bk_base::json::truthy(entry.at("tombstone")) || bk_base::json::truthy(entry.at("supersededBy")) {
                continue;
            }
            if !entry.list("bots").iter().any(|bot| bot.as_str() == Some(bot_id)) {
                continue;
            }
            let Some(text) = entry.text("text") else { continue };
            let norm = normalize_continuity_text(text);
            if !norm.is_empty() {
                norms.insert(norm);
            }
        }
        norms
    }
}

/// The name of a source file as it may be shown: without hidden characters, short, and clear of the guard.
fn sanitize_source_file(ws: &Workspace, name: &str) -> Option<String> {
    let clean = js::head(js::trim(&strip_hidden(name, false)), 200).to_owned();
    if clean.is_empty() {
        return None;
    }
    let candidate = json!({"kind": "markdown", "text": clean.clone()});
    let ok =
        grounded(ws, |ground| continuity_guard(&candidate, &GuardOptions { ground: Some(ground), forbid_sensitive: true, ..GuardOptions::default() }).is_ok());
    ok.then_some(clean)
}
