//! Parsing what the person gives: a pasted summary, an uploaded archive, or the last days of mail and calendar. Follows `parse` and
//! `runParse` of `memory-import.mjs`.
//!
//! The answer is a review: candidates the person keeps or drops, which `botMemoryImportConfirm` writes. A parse that takes long is
//! started in the background and read again by its operation id. Nothing is written to memory here.

use std::{collections::HashSet, sync::Arc};

use bk_base::{Error, Json, Map, Result, Value, js, json};
use bk_memory::{files::read_erase_key_if_present, tier::collect_erased_hashes};
use tokio_util::sync::CancellationToken;

use crate::{
    archive::{is_import_provider, parse_export_zip},
    extract::{Job, Known, Stats},
    importer::{ActiveOp, Importer, Session, set_state},
    limits::{CONNECTORS_MAX_DAYS, MAX_ACTIVE_SESSIONS, MAX_CANDIDATES, MAX_SUMMARY_CHARS},
    staging::is_uuid,
    text::{parse_summary_segments, safe_upload_name, text_of},
};

const ZIP_PROVIDERS: [&str; 4] = ["auto", "chatgpt", "claude", "gemini"];

/// What a parse found, before it is made a review.
struct Found {
    provider: String,
    detected: Option<String>,
    ambiguous: bool,
    filename: Option<String>,
    keep_upload: Option<String>,
    candidates: Vec<Value>,
    errors: Vec<(String, String)>,
    stats: Map,
    no_connectors: bool,
    empty_reason: Option<String>,
}

fn words_of(errors: &[(String, String)]) -> String {
    errors.iter().map(|(connector, message)| format!("{connector} ({message})")).collect::<Vec<_>>().join(", ")
}

fn extend(stats: &mut Map, extra: [(&str, Value); 2]) {
    for (key, value) in extra {
        stats.insert(key.into(), value);
    }
}

impl Importer {
    /// Parses a source. With `background`, it starts and answers `{ pending, operationId, botId }` at once.
    pub async fn parse(self: &Arc<Self>, bot_id: Option<&str>, input: &Value, allow_local_path: bool) -> Result<Value> {
        let ws = self.open_for_work()?;
        let bot_id = self.known_bot(&ws, bot_id)?;
        if !input.is_object() {
            return Err(Error::new("Give an import source to parse."));
        }
        self.sweep_expired();
        let mode = js::trim(&text_of(input.at("mode"))).to_lowercase();
        if !["summary", "zip", "connectors"].contains(&mode.as_str()) {
            return Err(Error::new("Choose summary, zip, or connectors import mode."));
        }
        let background = input.at("background") == &Value::Bool(true);
        let op_id = input.at("operationId").as_str().map(js::trim).filter(|id| is_uuid(id)).map(str::to_owned).or_else(|| background.then(bk_base::uuid));
        if background {
            let Some(op_id) = op_id else { return Err(Error::new("Give an import source to parse.")) };
            set_state(&mut self.inner.lock(), &op_id, &bot_id, "running", None, self.now());
            let (me, input, started) = (self.clone(), input.clone(), op_id.clone());
            let owner = bot_id.clone();
            self.running.spawn(async move {
                let _ = me.run_parse(&ws, &owner, &input, Some(started), allow_local_path).await;
            });
            self.arm();
            return Ok(json!({"pending": true, "operationId": op_id, "botId": bot_id}));
        }
        self.run_parse(&ws, &bot_id, input, op_id, allow_local_path).await
    }

    async fn run_parse(&self, ws: &Arc<bk_core::Workspace>, bot_id: &str, input: &Value, op_id: Option<String>, allow_local_path: bool) -> Result<Value> {
        let _running = self.running.token();
        let mode = js::trim(&text_of(input.at("mode"))).to_lowercase();
        let import_id = format!("imp_{}", &bk_base::uuid().replace('-', "")[..20]);
        let cancel = ws.closing().child_token();
        let upload_for_op = (mode == "zip").then(|| input.at("uploadId").as_str().map(js::trim)).flatten().filter(|id| is_uuid(id)).map(str::to_owned);
        let run = {
            let mut inner = self.inner.lock();
            inner.counter += 1;
            let run = inner.counter;
            inner.controllers.push((run, cancel.clone()));
            if let Some(op) = &op_id {
                inner.active.retain(|active| &active.id != op);
                inner.active.push(ActiveOp { id: op.clone(), bot_id: bot_id.to_owned(), run, cancel: cancel.clone(), upload_id: upload_for_op });
                set_state(&mut inner, op, bot_id, "running", None, self.now());
            }
            run
        };

        let mut cleanup_upload: Option<String> = None;
        let outcome = self.parse_source(ws, bot_id, input, &mode, &import_id, op_id.as_deref(), allow_local_path, &cancel, &mut cleanup_upload).await;

        let mut inner = self.inner.lock();
        let outcome = match outcome {
            Ok(result) => Ok(result),
            Err(error) => {
                if let Some(upload_id) = cleanup_upload {
                    self.delete_staged(&mut inner, &upload_id);
                }
                if let Some(op) = &op_id {
                    let status = if cancel.is_cancelled() { "cancelled" } else { "error" };
                    set_state(&mut inner, op, bot_id, status, Some((None, Some(error.message().to_owned()))), self.now());
                }
                Err(error)
            }
        };
        if let Some(op) = &op_id {
            inner.active.retain(|active| !(&active.id == op && active.run == run));
        }
        inner.controllers.retain(|(id, _)| *id != run);
        drop(inner);
        self.arm();
        outcome
    }

    #[allow(clippy::too_many_arguments)]
    async fn parse_source(
        &self,
        ws: &Arc<bk_core::Workspace>,
        bot_id: &str,
        input: &Value,
        mode: &str,
        import_id: &str,
        op_id: Option<&str>,
        allow_local_path: bool,
        cancel: &CancellationToken,
        cleanup_upload: &mut Option<String>,
    ) -> Result<Value> {
        let dir = ws.dir().to_path_buf();
        let me = self.me.upgrade().ok_or_else(|| Error::new("Botkins is closing"))?;
        let own = bot_id.to_owned();
        let (host_key, erased, existing) = tokio::task::spawn_blocking(move || {
            let host_key = read_erase_key_if_present(&dir);
            let erased = collect_erased_hashes(&dir, &host_key, "");
            let existing = me.existing_norms(&dir, &own);
            (host_key, erased, existing)
        })
        .await
        .map_err(|_| Error::system("a call ended without an answer"))?;
        let known = Known { norms: &existing, erased: &erased, host_key: &host_key, fallback_key: "" };

        let job = Job { ws, bot_id, import_id, cancel };
        let found = match mode {
            "summary" => self.parse_summary(job, input, &known).await?,
            "zip" => self.parse_zip(job, input, allow_local_path, &known, cleanup_upload).await?,
            _ => self.parse_connectors(job, input, &known, &existing).await?,
        };
        if cancel.is_cancelled() {
            return Err(Error::new("Import cancelled."));
        }
        self.review(bot_id, mode, import_id, op_id, found, cancel)
    }

    async fn parse_summary(&self, job: Job<'_>, input: &Value, known: &Known<'_>) -> Result<Found> {
        let text = input.at("text").as_str().unwrap_or_default();
        if js::trim(text).is_empty() {
            return Err(Error::new("Paste a summary to extract memories from."));
        }
        if js::len(text) > MAX_SUMMARY_CHARS {
            return Err(Error::new(format!("Summary is too long (maximum {} KiB).", MAX_SUMMARY_CHARS / 1024)));
        }
        let filename = match input.at("filename").as_str().filter(|name| !js::trim(name).is_empty()) {
            Some(name) => safe_upload_name(&Value::String(name.to_owned())),
            None => "summary.md".to_owned(),
        };
        let segments = parse_summary_segments(text, &filename);
        let extracted = self.extract_candidates(job, "summary", &segments, known).await?;
        Ok(Found {
            provider: "summary".into(),
            detected: None,
            ambiguous: false,
            filename: Some(filename),
            keep_upload: None,
            candidates: extracted.candidates,
            errors: Vec::new(),
            stats: extracted.stats.to_map(),
            no_connectors: false,
            empty_reason: None,
        })
    }

    async fn parse_zip(&self, job: Job<'_>, input: &Value, allow_local_path: bool, known: &Known<'_>, cleanup_upload: &mut Option<String>) -> Result<Found> {
        let Job { bot_id, cancel, .. } = job;
        let asked = match input.at("provider") {
            Value::Null => "auto".to_owned(),
            other => js::string(other).to_lowercase(),
        };
        let requested = if ZIP_PROVIDERS.contains(&asked.as_str()) { asked } else { "auto".to_owned() };

        let (path, filename, keep_upload) = if let Some(upload_id) = input.at("uploadId").as_str().map(js::trim).filter(|id| !id.is_empty()) {
            let mut inner = self.inner.lock();
            let Some(upload) = inner.uploads.iter().find(|upload| upload.id == upload_id && upload.done) else {
                return Err(Error::new("Uploaded archive was not found or is incomplete."));
            };
            if upload.bot_id != bot_id {
                return Err(Error::new("Uploaded archive belongs to another bot."));
            }
            let (path, name) = (upload.path.clone(), upload.name.clone());
            if !self.staging.is_contained(&path, false) {
                self.delete_staged(&mut inner, upload_id);
                return Err(Error::new("Staged archive is no longer available."));
            }
            *cleanup_upload = Some(upload_id.to_owned());
            (path, name, Some(upload_id.to_owned()))
        } else if let Some(given) = input.at("path").as_str().map(js::trim).filter(|path| allow_local_path && !path.is_empty()) {
            let path = std::path::absolute(given).map_err(|error| Error::system(error.to_string()))?;
            let name = path.file_name().and_then(|name| name.to_str()).unwrap_or_default().to_owned();
            (path, safe_upload_name(&Value::String(name)), None)
        } else {
            return Err(Error::new("Choose a ZIP export archive to parse."));
        };

        let parsed = parse_export_zip(path, requested.clone(), self.zip, cancel.clone(), None, self.before_reading.clone()).await.map_err(Error::new)?;
        let ambiguous = parsed.ambiguous_provider && requested == "auto";
        let provider = if is_import_provider(&parsed.provider) { parsed.provider.clone() } else { "summary".to_owned() };
        let scanned = [("entriesScanned", Value::from(parsed.entries_scanned)), ("bytesRead", Value::from(parsed.bytes_read))];
        let mut found = Found {
            provider: provider.clone(),
            detected: Some(parsed.detected_provider.to_owned()),
            ambiguous,
            filename: Some(filename),
            keep_upload,
            candidates: Vec::new(),
            errors: Vec::new(),
            stats: Stats::default().to_map(),
            no_connectors: false,
            empty_reason: None,
        };
        if ambiguous {
            // Nothing goes to a model until the person says which assistant the archive is from.
            extend(&mut found.stats, scanned);
            found.empty_reason =
                Some("Could not tell whether this archive is from ChatGPT, Claude, or Gemini. Pick the source format below and re-parse.".into());
        } else {
            let extracted = self.extract_candidates(job, &provider, &parsed.segments, known).await?;
            found.candidates = extracted.candidates;
            found.stats = extracted.stats.to_map();
            extend(&mut found.stats, scanned);
            if found.candidates.is_empty() && parsed.segments.is_empty() {
                found.empty_reason = Some("No supported ChatGPT, Claude, or Gemini export files were found in this archive.".into());
            }
        }
        Ok(found)
    }

    async fn parse_connectors(&self, job: Job<'_>, input: &Value, known: &Known<'_>, existing: &HashSet<String>) -> Result<Found> {
        let Job { ws, bot_id, cancel, .. } = job;
        let days = match input.at("days") {
            Value::Null => Value::from(CONNECTORS_MAX_DAYS),
            other => other.clone(),
        };
        let collected = self.collect(ws, bot_id, &days, cancel).await?;
        let mut found = Found {
            provider: "connectors".into(),
            detected: None,
            ambiguous: false,
            filename: None,
            keep_upload: None,
            candidates: Vec::new(),
            errors: collected.errors.clone(),
            stats: Stats::default().to_map(),
            no_connectors: false,
            empty_reason: None,
        };
        if !collected.available {
            found.no_connectors = true;
            found.empty_reason = Some(if collected.blocked.is_empty() {
                "No mail or calendar connectors are enabled for this bot.".to_owned()
            } else {
                format!("No mail or calendar connectors are allowed for background scan ({} turned off in Background Sync).", collected.blocked.join(", "))
            });
            return Ok(found);
        }
        if collected.used.is_empty() && !collected.errors.is_empty() {
            found.empty_reason = Some(format!("Could not read from connected tools: {}.", words_of(&collected.errors)));
            extend(&mut found.stats, [("itemsScanned", 0.into()), ("bytesRead", 0.into())]);
            found.stats.insert("connectorsUsed".into(), Value::Array(Vec::new()));
            return Ok(found);
        }

        let mut combined: Vec<Value> = Vec::new();
        let mut shared = existing.clone();
        let mut stats = Stats::default();
        if !collected.mail.is_empty() {
            let mail = self.extract_candidates(job, "mail", &collected.mail, &Known { norms: &shared, ..*known }).await?;
            for candidate in mail.candidates {
                if let Some(text) = candidate.text("text") {
                    shared.insert(bk_memory::guard::normalize_continuity_text(text));
                }
                combined.push(candidate);
            }
            stats.add(&mail.stats);
        }
        if !collected.calendar.is_empty() && combined.len() < MAX_CANDIDATES {
            let calendar = self.extract_candidates(job, "calendar", &collected.calendar, &Known { norms: &shared, ..*known }).await?;
            for mut candidate in calendar.candidates {
                if combined.len() >= MAX_CANDIDATES {
                    break;
                }
                candidate.as_object_mut().map(|map| map.insert("id".into(), format!("cand_{}", combined.len() + 1).into()));
                combined.push(candidate);
            }
            stats.add(&calendar.stats);
        }
        found.stats = stats.to_map();
        extend(&mut found.stats, [("itemsScanned", collected.items.into()), ("bytesRead", collected.bytes.into())]);
        found.stats.insert("connectorsUsed".into(), collected.used.iter().map(|label| Value::from(label.as_str())).collect());
        if combined.is_empty() {
            found.empty_reason = Some(if collected.errors.is_empty() {
                "No new durable memories were found in the last 30 days.".to_owned()
            } else {
                format!("No memories extracted; some connectors returned errors: {}.", words_of(&collected.errors))
            });
        }
        found.candidates = combined;
        Ok(found)
    }

    /// Makes the review of what was found, and keeps it for the person to look at.
    fn review(&self, bot_id: &str, mode: &str, import_id: &str, op_id: Option<&str>, found: Found, cancel: &CancellationToken) -> Result<Value> {
        let mut inner = self.inner.lock();
        // Checked with the lock held: a cancel or a stop that came before this has its mark, and one after it finds the review.
        if cancel.is_cancelled() {
            return Err(Error::new("Import cancelled."));
        }
        let Found { provider, detected, ambiguous, filename, keep_upload, candidates, errors, stats, no_connectors, empty_reason } = found;
        if let Some(upload_id) = &keep_upload {
            inner.sessions.retain(|previous| previous.upload_id.as_deref() != Some(upload_id.as_str()));
        }
        if inner.sessions.len() >= MAX_ACTIVE_SESSIONS {
            let oldest = inner.sessions.iter().min_by_key(|session| session.updated_at).map(|session| session.id.clone());
            if let Some(oldest) = oldest {
                self.cleanup_session(&mut inner, &oldest);
            }
        }
        let now = self.now();
        let mut upload_id = keep_upload.clone();
        inner.sessions.push(Session {
            id: import_id.to_owned(),
            bot_id: bot_id.to_owned(),
            upload_id: keep_upload.clone(),
            candidates: candidates.clone(),
            updated_at: now,
        });
        if candidates.is_empty()
            && !ambiguous
            && let Some(upload) = &keep_upload
        {
            self.delete_staged(&mut inner, upload);
            if let Some(session) = inner.sessions.iter_mut().find(|session| session.id == import_id) {
                session.upload_id = None;
            }
            upload_id = None;
        }
        let mut result = Map::new();
        result.insert("importId".into(), import_id.into());
        result.insert("botId".into(), bot_id.into());
        result.insert("mode".into(), mode.into());
        result.insert("provider".into(), provider.into());
        if let Some(detected) = detected {
            result.insert("detectedProvider".into(), detected.into());
        }
        if mode == "zip" {
            result.insert("ambiguousProvider".into(), ambiguous.into());
        }
        if let Some(filename) = filename {
            result.insert("filename".into(), filename.into());
        }
        if let Some(upload_id) = upload_id {
            result.insert("uploadId".into(), upload_id.into());
        }
        if no_connectors {
            result.insert("noConnectorsAvailable".into(), true.into());
        }
        if let Some(reason) = empty_reason {
            result.insert("emptyReason".into(), reason.into());
        }
        if !errors.is_empty() {
            result.insert(
                "connectorErrors".into(),
                errors.iter().map(|(connector, message)| json!({"connector": connector.clone(), "message": message.clone()})).collect(),
            );
        }
        result.insert("stats".into(), Value::Object(stats));
        result.insert("candidates".into(), Value::Array(candidates));
        let result = Value::Object(result);
        if let Some(op) = op_id {
            set_state(&mut inner, op, bot_id, "ready", Some((Some(result.clone()), None)), now);
        }
        drop(inner);
        Ok(result)
    }
}
