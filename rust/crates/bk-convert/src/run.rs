//! The conversion job: a person's choices for each bot carried out one bot at a time, so that it can
//! stop anywhere and be resumed. Follows `runConversion` in `node-convert.mjs`.
//!
//! The order of a move is what keeps a bot whole on at least one computer:
//! `pending → routines_disabled → transferring → verified → cleaned → done`. Routines are
//! switched off here first and on at the destination last, so none runs twice. The bot is removed
//! here only after the destination's read-back matched, and only while what is here still equals what
//! was sent (up to three refreshes). A destination that goes offline pauses the job where it was.
//!
//! Either computer may stop at any moment, so each step waits for the disk before the next one counts
//! on it: the job before anything is sent, the destination's copy before it answers that it has it,
//! and the removal here before the destination's routines are turned on.

use std::{collections::HashMap, path::Path};

use bk_base::{Error, Json, JsonMut, Result, Value, js, json, json::truthy, now_ms};

use crate::{
    crash::step,
    plan::{build_conversion_plan, conversion_targets, summarize_job, target_supports_continuity},
    snapshot::{create_conversion_snapshot, record_snapshot_transfer},
    source::{ExportOptions, OFFLINE_CODE, Remote, Removal, Revision, Source},
    text::CONVERT_SCHEMA_VERSION,
    transfer::{TransferOptions, source_fingerprint_of, transfer_bot_to_target},
};

/// What a job reports while it runs.
pub type Progress<'a> = Option<&'a (dyn Fn(Value) + Send + Sync)>;

struct Run<'a> {
    source: &'a dyn Source,
    remote: Option<&'a dyn Remote>,
    progress: Progress<'a>,
}

impl Run<'_> {
    /// Saves the job and tells whoever watches.
    fn emit(&self, job: &mut Value) {
        job.put("updatedAt", now_ms());
        self.source.save_job(job);
        if let Some(progress) = self.progress {
            progress(summarize_job(job));
        }
    }

    fn done(&self, job: &Value) -> Value {
        json!({ "job": summarize_job(job), "nodeHost": self.source.node_host_view() })
    }
}

fn item_mut(job: &mut Value, index: usize) -> &mut Value {
    &mut job["items"][index]
}

fn message_or(error: &Error, fallback: String) -> String {
    if error.message().is_empty() { fallback } else { error.message().to_owned() }
}

/// Executes or resumes a conversion job.
///
/// - A backup snapshot is made before any move or delete (once; a resumed job keeps it).
/// - Routines are disabled here before a bot is sent and enabled on the target only after the bot is gone here.
/// - Counts and checksums are verified on the target before anything here is deleted.
/// - A target that goes offline pauses the job and leaves the bots not yet moved untouched.
/// - Running again with the same job (or `resume`) skips what is finished.
pub async fn run_conversion(source: &dyn Source, remote: Option<&dyn Remote>, input: &Value, progress: Progress<'_>) -> Result<Value> {
    let run = Run { source, remote, progress };
    let remote_ready = remote.filter(|remote| remote.available());

    let mut job = match input.at("jobId") {
        id if truthy(id) => id.as_str().and_then(|id| source.find_job(id)),
        _ if truthy(input.at("resume")) => source.resumable_job(),
        _ => None,
    };

    let mut cap_hosts: Option<Vec<Value>> = None;
    let mut job = match job.take() {
        None => {
            let online = match remote_ready {
                Some(remote) => conversion_targets(&remote.capable_hosts().await?),
                None => Vec::new(),
            };
            cap_hosts = Some(online.clone());
            let mut wanted = input.as_object().cloned().unwrap_or_default();
            wanted.put("requireConfirmation", true);
            let plan = build_conversion_plan(&source.inventory(), &source.node_name(), source.dir(), &Value::Object(wanted), &online)?;
            if !truthy(plan.at("valid")) {
                let first = plan.list("errors").first().and_then(Value::as_str).filter(|text| !text.is_empty());
                return Err(Error::new(first.unwrap_or("Conversion plan is incomplete.")));
            }
            let job_id = bk_base::uuid();
            let now = now_ms();
            let items: Vec<Value> = plan
                .list("botPlans")
                .iter()
                .map(|bp| {
                    let moving = bp.text("action") == Some("move");
                    json!({
                        "jobId": job_id,
                        "botId": bp.at("botId").clone(),
                        "botName": bp.at("botName").clone(),
                        "action": bp.at("action").clone(),
                        "targetHostId": bp.at("targetHostId").clone(),
                        "targetHostName": bp.at("targetHostName").clone(),
                        "targetSupportsContinuity": truthy(bp.at("targetSupportsContinuity")),
                        "transferId": if moving { json!(format!("convert-{job_id}-{}", js::string(bp.at("botId")))) } else { Value::Null },
                        "targetBotId": null,
                        "stage": "pending",
                        "priorRoutines": null,
                        "verification": null,
                        "error": null,
                    })
                })
                .collect();
            let job = json!({
                "id": job_id,
                "status": "running",
                "nodeName": plan.at("nodeName").clone(),
                "sharedProjects": plan.at("sharedProjects").clone(),
                "snapshotId": null,
                "snapshotPath": null,
                "createdAt": now,
                "updatedAt": now,
                "error": null,
                "items": items,
            });
            source.save_job(&job);
            job
        }
        Some(mut job) => {
            if job.text("status") == Some("completed") {
                return Ok(run.done(&job));
            }
            job.put("status", "running");
            job.put("error", Value::Null);
            job.put("updatedAt", now_ms());
            source.save_job(&job);
            job
        }
    };
    if !job.at("items").is_array() {
        job.put("items", json!([]));
    }

    // The backup comes before any move or delete, and once only.
    let snapshot_missing = job.filled("snapshotId").is_none() || job.filled("snapshotPath").is_none_or(|path| !Path::new(path).exists());
    if snapshot_missing {
        let snapshot = create_conversion_snapshot(source, job.text("id").unwrap_or(""), job.text("nodeName").unwrap_or(""))?;
        job.put("snapshotId", snapshot.at("id").clone());
        job.put("snapshotPath", snapshot.at("path").clone());
        run.emit(&mut job);
    }

    // The job, with the id of each transfer and where the backup is, is on disk before anything is sent or removed.
    if let Err(error) = source.durable().await {
        job.put("status", "failed");
        job.put("error", message_or(&error, "Could not save the conversion.".into()));
        run.emit(&mut job);
        return Ok(run.done(&job));
    }
    step("run:job-saved");

    // The pin and the abilities of each destination, when something is still to move.
    let mut pin_by_host: HashMap<String, Option<String>> = HashMap::new();
    let mut host_by_id: HashMap<String, Value> = HashMap::new();
    let has_pending_move = job.list("items").iter().any(|item| item.text("action") == Some("move") && item.text("stage") != Some("done"));
    if has_pending_move {
        let Some(remote) = remote_ready else {
            job.put("status", "failed");
            job.put("error", "Cannot reach other computers right now. Sign in and enable host teamwork to move bots.");
            run.emit(&mut job);
            return Ok(run.done(&job));
        };
        let looked_up: Result<()> = async {
            let hosts = remote.hosts().await?;
            for host in &hosts {
                pin_by_host.insert(host.server_id.clone(), host.pin.clone());
            }
            let capable = match cap_hosts.take() {
                Some(known) => known,
                None if !hosts.is_empty() => conversion_targets(&remote.capable_hosts().await?),
                None => Vec::new(),
            };
            for host in capable {
                if let Some(id) = host.text("serverId") {
                    host_by_id.insert(id.to_owned(), host.clone());
                }
            }
            Ok(())
        }
        .await;
        if let Err(error) = looked_up {
            job.put("status", "failed");
            job.put("error", message_or(&error, "Could not look up destination hosts.".into()));
            run.emit(&mut job);
            return Ok(run.done(&job));
        }
    }

    let host_meta = json!({ "serverId": source.server_id(), "name": job.at("nodeName").clone() });
    let count = job.list("items").len();
    for index in 0..count {
        let stage = job.at("items")[index].text("stage").unwrap_or("").to_owned();
        if matches!(stage.as_str(), "done" | "kept" | "deleted") {
            continue;
        }
        let action = job.at("items")[index].text("action").unwrap_or("").to_owned();
        let bot_id = job.at("items")[index].text("botId").unwrap_or("").to_owned();

        if action == "keep" {
            source.keep_bot(&bot_id);
            let item = item_mut(&mut job, index);
            item.put("stage", "kept");
            item.put("error", Value::Null);
            run.emit(&mut job);
            continue;
        }

        if action == "delete" {
            match source.remove_bot(&bot_id).await {
                Ok(_) => {
                    let item = item_mut(&mut job, index);
                    item.put("stage", "deleted");
                    item.put("error", Value::Null);
                    run.emit(&mut job);
                }
                Err(error) => {
                    let message = message_or(&error, "Could not delete bot.".into());
                    let item = item_mut(&mut job, index);
                    item.put("stage", "failed");
                    item.put("error", message.as_str());
                    job.put("status", "failed");
                    job.put("error", message);
                    run.emit(&mut job);
                    return Ok(run.done(&job));
                }
            }
            continue;
        }

        if action == "move" {
            let item = &job.at("items")[index];
            let target = item.text("targetHostId").unwrap_or("").to_owned();
            let named = item.filled("targetHostName").map(str::to_owned);
            let target_label = named.clone().unwrap_or_else(|| "Destination host".into());
            let bot_name = js::string(item.at("botName"));
            let pin = pin_by_host.get(&target).cloned().flatten().filter(|pin| !pin.is_empty());
            let Some(pin) = pin else {
                // The last durable stage stays while the destination is absent, so a resume goes on from that
                // checkpoint instead of exporting a bot that was already removed.
                let item = item_mut(&mut job, index);
                if item.at("stage").as_str().is_none_or(|stage| stage.is_empty()) {
                    item.put("stage", "pending");
                }
                let message = if item.text("stage") == Some("cleaned") {
                    format!(
                        "{target_label} is offline. {bot_name} is already verified on {}; activation will retry when it reconnects.",
                        named.as_deref().unwrap_or("the destination host")
                    )
                } else {
                    format!("{target_label} is offline. Unmoved bots remain untouched on this computer.")
                };
                item.put("error", message.as_str());
                job.put("status", "paused");
                job.put("error", message);
                run.emit(&mut job);
                return Ok(run.done(&job));
            };

            if let Err(error) = move_item(&run, &mut job, index, &host_by_id, &host_meta, &pin).await {
                // A bot not yet removed here gets its routines back, so the source stays as it was.
                let stage = job.at("items")[index].text("stage").unwrap_or("").to_owned();
                if stage != "cleaned" && stage != "done" && truthy(job.at("items")[index].at("priorRoutines")) {
                    let prior = job.at("items")[index].at("priorRoutines").clone();
                    source.restore_routines(&prior);
                    item_mut(&mut job, index).put("priorRoutines", Value::Null);
                }
                let offline = error.code() == Some(OFFLINE_CODE);
                let label = named.clone().unwrap_or_else(|| "the destination host".into());
                let first = target_label.clone();
                let message = if offline {
                    if stage == "cleaned" {
                        format!("{first} went offline before activating {bot_name}. {bot_name} is already verified on {label}; resume to finish activation.")
                    } else {
                        format!("{first} went offline while moving {bot_name}. Unmoved items remain untouched on this computer.")
                    }
                } else {
                    message_or(&error, format!("Could not move {bot_name}."))
                };
                let item = item_mut(&mut job, index);
                if !matches!(stage.as_str(), "verified" | "cleaned") {
                    item.put("stage", "failed");
                }
                item.put("error", message.as_str());
                job.put("status", if offline { "paused" } else { "failed" });
                job.put("error", message);
                run.emit(&mut job);
                return Ok(run.done(&job));
            }
        }
    }

    // The conversion is done: this computer is a node host, the chosen project folders are shared and the phone link stays.
    let name = job.text("nodeName").unwrap_or("").to_owned();
    source.setup_node_host(&name);
    for project in job.list("sharedProjects").to_vec() {
        if let Some(id) = project.as_str() {
            let _ = source.share_project(id);
        }
    }
    source.finish_link(&name).await;
    job.put("status", "completed");
    job.put("error", Value::Null);
    run.emit(&mut job);
    if let Err(error) = source.durable().await {
        job.put("status", "failed");
        job.put("error", message_or(&error, "Could not save the conversion.".into()));
        run.emit(&mut job);
    }
    step("run:completed");
    Ok(run.done(&job))
}

/// What the item needs from here, stage by stage, until it is done.
async fn move_item(run: &Run<'_>, job: &mut Value, index: usize, hosts: &HashMap<String, Value>, host_meta: &Value, pin: &str) -> Result<()> {
    let source = run.source;
    let remote = run.remote.ok_or_else(|| Error::new("Cannot reach other computers right now. Sign in and enable host teamwork to move bots."))?;
    let target = job.at("items")[index].text("targetHostId").unwrap_or("").to_owned();
    let bot_id = job.at("items")[index].text("botId").unwrap_or("").to_owned();
    let bot_name = js::string(job.at("items")[index].at("botName"));
    let stage = |job: &Value| job.at("items")[index].text("stage").unwrap_or("").to_owned();

    // A removal that was begun is finished first: the copy verified at the destination is the one that counts.
    if stage(job) == "verified" && source.removal_pending(&bot_id) {
        source.remove_bot(&bot_id).await?;
    }
    // A verified copy whose original is already gone was interrupted right after the removal: the removal is
    // done, so only activation is left. (The JavaScript fails here for good, as it cannot export a bot that is gone.)
    if stage(job) == "verified" && !source.has_bot(&bot_id) {
        item_mut(job, index).put("stage", "cleaned");
        run.emit(job);
    }

    // Interrupted right before activation: only activation is left.
    if stage(job) == "cleaned" {
        return activate(run, job, index, remote, pin).await;
    }

    let target_host = hosts.get(&target);
    let supports = match target_host.filter(|host| !truthy(host.at("unavailable"))) {
        Some(host) => target_supports_continuity(host),
        None => job.at("items")[index].at("targetSupportsContinuity") == &Value::Bool(true),
    };
    item_mut(job, index).put("targetSupportsContinuity", supports);
    if !supports && source.bot_has_continuity_data(&bot_id) {
        let label = job.at("items")[index]
            .filled("targetHostName")
            .map(str::to_owned)
            .or_else(|| target_host.and_then(|host| host.filled("name").map(str::to_owned)))
            .unwrap_or_else(|| "the destination host".into());
        return Err(Error::new(format!("Update {label} to move this bot.")));
    }
    let schema = if supports { CONVERT_SCHEMA_VERSION } else { 1 };

    // Routines off here first, so nothing can run twice.
    if matches!(stage(job).as_str(), "pending" | "failed") {
        let prior = source.disable_routines(&bot_id);
        let item = item_mut(job, index);
        item.put("priorRoutines", prior);
        item.put("stage", "routines_disabled");
        item.put("error", Value::Null);
        run.emit(job);
    }

    // Transfer, and compare counts and checksums on the target, before anything here is deleted.
    if matches!(stage(job).as_str(), "routines_disabled" | "transferring") {
        item_mut(job, index).put("stage", "transferring");
        run.emit(job);
        source.durable().await?;
        let item = job.at("items")[index].clone();
        let options = TransferOptions {
            replace_sha256: item.text("needsReplaceSha256").map(str::to_owned),
            replace_extended_sha256: item.text("needsReplaceExtendedSha256").map(str::to_owned),
            target_capabilities: None,
            schema_version: Some(schema),
        };
        let sent = transfer_bot_to_target(source, remote, &item, host_meta, Some(pin), options).await?;
        record_verified(run, job, index, sent)?;
    }

    // Verified: now the bot may go from here, but never before.
    if stage(job) == "verified" {
        // A failed cleanup restored the routines; they are quiet again before the re-check.
        if !truthy(job.at("items")[index].at("priorRoutines")) {
            let prior = source.disable_routines(&bot_id);
            item_mut(job, index).put("priorRoutines", prior);
            run.emit(job);
        }
        // A reply, an edit or a routine run since the verification would be lost by deleting now: the
        // copy at the target is refreshed and verified again until what is here matches what was verified.
        let mut checked = String::new();
        for attempt in 0.. {
            let item = job.at("items")[index].clone();
            if let Some(known) = item.filled("sourceFingerprint") {
                let exported = source.export_bot(
                    &bot_id,
                    host_meta,
                    item.at("priorRoutines"),
                    &ExportOptions { schema_version: schema, frame_blob_snapshot_dir: None },
                )?;
                if source_fingerprint_of(&exported.payload) == known {
                    checked = known.to_owned();
                    break;
                }
            }
            if attempt >= 3 {
                return Err(Error::new(format!("{bot_name} keeps changing on this computer. Let its chats finish, then resume.")));
            }
            let pick = |first: &Value, second: &Value| -> Option<String> {
                if !first.is_null() {
                    first.as_str().map(str::to_owned)
                } else if !second.is_null() {
                    second.as_str().map(str::to_owned)
                } else {
                    None
                }
            };
            let replace = pick(item.at("needsReplaceSha256"), item.at("verification").at("contentSha256"));
            let extended = pick(item.at("needsReplaceExtendedSha256"), item.at("verification").at("extendedSha256"));
            // The verified checkpoint is invalid before the target copy is replaced, so an interruption after the
            // target dropped the stale copy can never resume straight into deleting here.
            {
                let item = item_mut(job, index);
                item.put("stage", "transferring");
                item.put("sourceFingerprint", Value::Null);
                item.put("needsReplaceSha256", replace.clone().map_or(Value::Null, Value::from));
                item.put("needsReplaceExtendedSha256", extended.clone().map_or(Value::Null, Value::from));
            }
            run.emit(job);
            // On disk before the destination drops the copy it has.
            source.durable().await?;
            let item = job.at("items")[index].clone();
            let options =
                TransferOptions { replace_sha256: replace, replace_extended_sha256: extended, target_capabilities: None, schema_version: Some(schema) };
            let sent = transfer_bot_to_target(source, remote, &item, host_meta, Some(pin), options).await?;
            record_verified(run, job, index, sent)?;
        }
        // On disk that this item is verified, before the first thing of the bot goes.
        source.durable().await?;
        step("run:before-remove");
        // The source checks the revision again as part of the removal, so an edit that comes in after the last check is not lost.
        let item = job.at("items")[index].clone();
        let revision = Revision { fingerprint: &checked, host: host_meta, prior_routines: item.at("priorRoutines"), schema_version: schema };
        if source.remove_bot_at(&bot_id, &revision).await? == Removal::Changed {
            return Err(Error::new(format!(
                "{bot_name} changed on this computer while it was being moved. Nothing was deleted. Let its chats finish, then resume."
            )));
        }
        step("run:removed");
        item_mut(job, index).put("stage", "cleaned");
        run.emit(job);
    }

    // The bot is gone here, so its routines may run at the destination, in one place only.
    if stage(job) == "cleaned" {
        activate(run, job, index, remote, pin).await?;
    }
    Ok(())
}

/// Turns the routines on at the destination. The bot is off this computer's disk first, so that no restart brings it back
/// beside them.
async fn activate(run: &Run<'_>, job: &mut Value, index: usize, remote: &dyn Remote, pin: &str) -> Result<()> {
    run.source.durable().await?;
    let target = job.at("items")[index].text("targetHostId").unwrap_or("").to_owned();
    let transfer_id = job.at("items")[index].at("transferId").clone();
    step("run:before-activate");
    remote.call(&target, "migrate.activate", json!({ "transferId": transfer_id }), Some(pin)).await?;
    step("run:activated");
    let item = item_mut(job, index);
    item.put("stage", "done");
    item.put("error", Value::Null);
    run.emit(job);
    step("run:done");
    Ok(())
}

/// The transfer is written into the backup, and synced, before the item counts as verified: with no receipt there, an undo
/// could not find the destination, and the bot must not be removed.
fn record_verified(run: &Run<'_>, job: &mut Value, index: usize, sent: crate::transfer::Transferred) -> Result<()> {
    let item = item_mut(job, index);
    item.put("targetBotId", sent.target_bot_id);
    item.put("verification", sent.verification);
    item.put("sourceFingerprint", sent.source_fingerprint);
    item.put("needsReplaceSha256", Value::Null);
    item.put("needsReplaceExtendedSha256", Value::Null);
    if let Some(path) = job.text("snapshotPath").map(str::to_owned) {
        record_snapshot_transfer(Path::new(&path), &job.at("items")[index].clone())?;
    }
    item_mut(job, index).put("stage", "verified");
    run.emit(job);
    step("run:noted");
    Ok(())
}
