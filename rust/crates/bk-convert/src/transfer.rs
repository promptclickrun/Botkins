//! Sending one bot to another computer, and the proof that it arrived whole. Follows
//! `transferBotToTarget` and its two streaming helpers in `node-convert.mjs`.
//!
//! Order: a bundle and its manifest, `begin` (which says what the target already has), the chunks it
//! lacks, the files of goals and panels, `commit`, `verify`, and the comparison of the target's
//! read-back with the manifest. Only a passing comparison lets the caller delete anything here.

use std::{
    collections::HashSet,
    fs,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};

use base64::{Engine, engine::general_purpose::STANDARD};
use bk_base::{Error, Json, JsonMut, Map, Result, Value, json, json::truthy};

use crate::{
    crash::step,
    manifest::verify_transfer_receipt,
    source::{ExportOptions, Remote, Source},
    text::{
        CHUNK_BYTES, CONTINUITY_CAPABILITY, CONVERT_SCHEMA_VERSION, MAX_TRANSFER_BYTES, MIGRATION_RECEIPT_VERSION, canonical_json, frame_blob_key,
        frame_blob_source_path, goal_blob_key, sha256_hex,
    },
};

/// How to resume or refresh a transfer.
#[derive(Clone, Default)]
pub struct TransferOptions {
    /// The checksum of the copy the target holds, when that copy is stale and must be replaced.
    pub replace_sha256: Option<String>,
    pub replace_extended_sha256: Option<String>,
    /// What the target can do, when it is already known.
    pub target_capabilities: Option<Vec<String>>,
    pub schema_version: Option<i64>,
}

/// A bot that arrived and was verified.
pub struct Transferred {
    pub target_bot_id: Value,
    pub verification: Value,
    pub manifest: Value,
    pub source_fingerprint: String,
}

/// A fingerprint of everything a move would carry, from the exact payload that is sent.
/// Any change (a new reply, an edited message, a routine run, a panel, profile or memory edit) changes it.
pub fn source_fingerprint_of(payload: &Value) -> String {
    let mut rest = payload.as_object().cloned().unwrap_or_default();
    rest.shift_remove("vaultNote");
    sha256_hex(canonical_json(&Value::Object(rest)))
}

enum Attempt {
    Done(Transferred),
    /// A stale copy waits on the target: send again and replace it.
    Replace(TransferOptions),
}

/// Removes a folder of copies when the transfer ends, however it ends.
struct Scratch(PathBuf);

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn scratch_dir(dir: &Path) -> Result<Scratch> {
    let name = format!(".convert-blobs-{}", crate::text::hex(&bk_base::random_bytes::<6>()));
    let path = dir.join(name);
    fs::create_dir_all(&path).map_err(|error| Error::system(error.to_string()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o700));
    }
    Ok(Scratch(path))
}

/// Sends one bot to the target of `item` and returns it only when the target's read-back matches.
/// `host` is `{ serverId, name }` of this computer.
pub async fn transfer_bot_to_target(
    source: &dyn Source,
    remote: &dyn Remote,
    item: &Value,
    host: &Value,
    pin: Option<&str>,
    options: TransferOptions,
) -> Result<Transferred> {
    let mut options = options;
    loop {
        match attempt(source, remote, item, host, pin, options).await? {
            Attempt::Done(done) => return Ok(done),
            Attempt::Replace(next) => options = next,
        }
    }
}

async fn attempt(source: &dyn Source, remote: &dyn Remote, item: &Value, host: &Value, pin: Option<&str>, options: TransferOptions) -> Result<Attempt> {
    let target = item.text("targetHostId").unwrap_or("");
    let mut caps = options.target_capabilities.clone();
    let schema = match options.schema_version {
        Some(schema) => schema,
        None => {
            if caps.is_none() {
                let listed = match remote.call(target, "capabilities", json!({}), pin).await {
                    Ok(answer) => answer.list("capabilities").iter().filter_map(|cap| cap.as_str().map(str::to_owned)).collect(),
                    Err(_) => Vec::new(),
                };
                caps = Some(listed);
            }
            if caps.as_deref().unwrap_or(&[]).iter().any(|cap| cap == CONTINUITY_CAPABILITY) { CONVERT_SCHEMA_VERSION } else { 1 }
        }
    };
    let scratch = scratch_dir(source.dir())?;
    let prior = if item.at("priorRoutines").is_null() { Value::Null } else { item.at("priorRoutines").clone() };
    step("transfer:before-export");
    let exported = source.export_bot(
        item.text("botId").unwrap_or(""),
        host,
        &prior,
        &ExportOptions { schema_version: schema, frame_blob_snapshot_dir: Some(scratch.0.clone()) },
    )?;
    step("transfer:exported");
    let (payload, manifest) = (&exported.payload, &exported.manifest);
    let fingerprint = source_fingerprint_of(payload);
    let serialized = bk_base::js::stringify(payload).into_bytes();
    let bot_name = bk_base::js::string(item.at("botName"));
    if serialized.len() > MAX_TRANSFER_BYTES {
        return Err(Error::new(format!("{bot_name} exceeds the maximum transfer size ({MAX_TRANSFER_BYTES} bytes).")));
    }
    let chunks: Vec<&[u8]> = serialized.chunks(CHUNK_BYTES).collect();
    let transfer_id = item.at("transferId").clone();
    let target_label = item.filled("targetHostName").unwrap_or("the destination host").to_owned();

    let mut begin = Map::new();
    begin.put("transferId", transfer_id.clone());
    begin.put("jobId", item.at("jobId").clone());
    begin.put("botId", item.at("botId").clone());
    begin.put("manifest", manifest.clone());
    begin.put("payloadSha256", sha256_hex(&serialized));
    begin.put("totalChunks", chunks.len());
    begin.put("totalBytes", serialized.len());
    if let Some(sum) = options.replace_sha256.as_deref().filter(|sum| !sum.is_empty()) {
        begin.put("replaceSha256", sum);
    }
    if let Some(sum) = options.replace_extended_sha256.as_deref().filter(|sum| !sum.is_empty()) {
        begin.put("replaceExtendedSha256", sum);
    }
    let began = remote.call(target, "migrate.begin", Value::Object(begin), pin).await?;

    let peer_receipt = bk_base::js::integer(began.at("receiptVersion")).unwrap_or(1);
    if truthy(manifest.at("requiresExtendedReceipt")) && peer_receipt < MIGRATION_RECEIPT_VERSION {
        return Err(Error::new(format!(
            "Update Botkins on {target_label} before moving {bot_name}: it has proactive traces or alert cards that older host versions cannot transfer or verify."
        )));
    }

    if truthy(began.at("alreadyImported")) {
        if options.replace_sha256.as_deref().is_some_and(|sum| !sum.is_empty()) {
            return Err(Error::new(format!("Could not refresh {bot_name} on {target_label} because the destination copy is already active or changed.")));
        }
        let check = verify_transfer_receipt(manifest, began.at("verification"));
        let reason = check.reason.clone().unwrap_or_default();
        if check.incompatible {
            return Err(Error::new(reason));
        }
        // A stale, not-yet-activated copy from an earlier attempt: replace it with the current source state.
        if !check.ok && began.at("verification").filled("contentSha256").is_some() {
            let verification = began.at("verification");
            let seen = item.at("verification");
            let replace = seen.filled("contentSha256").or_else(|| verification.filled("contentSha256")).map(str::to_owned);
            let extended = seen.filled("extendedSha256").or_else(|| verification.filled("extendedSha256")).map(str::to_owned);
            return Ok(Attempt::Replace(TransferOptions {
                replace_sha256: replace,
                replace_extended_sha256: extended,
                target_capabilities: caps,
                schema_version: Some(schema),
            }));
        }
        if !check.ok {
            return Err(Error::new(reason));
        }
        return Ok(Attempt::Done(Transferred {
            target_bot_id: began.at("targetBotId").clone(),
            verification: began.at("verification").clone(),
            manifest: manifest.clone(),
            source_fingerprint: fingerprint,
        }));
    }

    let received: HashSet<i64> = began.list("receivedChunks").iter().filter_map(bk_base::js::integer).collect();
    for (index, chunk) in chunks.iter().enumerate() {
        if received.contains(&(index as i64)) {
            continue;
        }
        let body = json!({ "transferId": transfer_id.clone(), "index": index, "data": STANDARD.encode(chunk), "sha256": sha256_hex(chunk) });
        remote.call(target, "migrate.chunk", body, pin).await?;
    }

    if schema >= 2 {
        let committed: HashSet<String> = began.list("committedBlobs").iter().filter_map(|key| key.as_str().map(str::to_owned)).collect();
        if payload.at("goals").as_array().is_some_and(|goals| !goals.is_empty()) {
            stream_goal_attachments(source, remote, item, pin, payload, &committed).await?;
        }
        let has_frame_blobs = frames_of(payload).iter().any(|frame| frame.at("blobs").as_array().is_some_and(|blobs| !blobs.is_empty()));
        if has_frame_blobs {
            stream_frame_blobs(source, remote, item, pin, payload, &committed, &exported.frame_blob_sources).await?;
        }
    }

    step("transfer:sent");
    let commit = remote.call(target, "migrate.commit", json!({ "transferId": transfer_id.clone() }), pin).await?;
    step("transfer:committed");
    let verify = remote.call(target, "migrate.verify", json!({ "transferId": transfer_id.clone() }), pin).await?;
    step("transfer:receipt");
    let verification = if verify.at("verification").is_null() { commit.at("verification") } else { verify.at("verification") };
    let check = verify_transfer_receipt(manifest, verification);
    if !check.ok {
        return Err(Error::new(check.reason.unwrap_or_default()));
    }
    let target_bot_id = if verify.at("targetBotId").is_null() { commit.at("targetBotId") } else { verify.at("targetBotId") };
    drop(scratch);
    Ok(Attempt::Done(Transferred {
        target_bot_id: target_bot_id.clone(),
        verification: verification.clone(),
        manifest: manifest.clone(),
        source_fingerprint: fingerprint,
    }))
}

fn frames_of(payload: &Value) -> Vec<&Value> {
    match payload.at("frames") {
        Value::Object(fields) => fields.values().collect(),
        Value::Array(items) => items.iter().collect(),
        _ => Vec::new(),
    }
}

/// Reads `total_bytes` of a file in chunks and sends them, then asks the target to commit.
/// `fields` name the file (goal or frame); `changed` is what is said if the file shrank.
#[allow(clippy::too_many_arguments)]
async fn stream_file(
    remote: &dyn Remote,
    target: &str,
    pin: Option<&str>,
    transfer_id: &Value,
    fields: &Map,
    src: &Path,
    total_bytes: u64,
    sum: &Value,
    changed: &str,
) -> Result<()> {
    let total_chunks = if total_bytes == 0 { 0 } else { total_bytes.div_ceil(CHUNK_BYTES as u64) };
    let mut start = Map::new();
    start.put("transferId", transfer_id.clone());
    start.extend(fields.clone());
    start.put("totalBytes", total_bytes);
    start.put("totalChunks", total_chunks);
    start.put("sha256", sum.clone());
    let started = remote.call(target, "migrate.blob.start", Value::Object(start), pin).await?;
    if started.text("status") == Some("already_committed") {
        return Ok(());
    }
    if total_chunks > 0 {
        let mut file = fs::File::open(src).map_err(|error| Error::system(error.to_string()))?;
        let mut buffer = vec![0u8; CHUNK_BYTES];
        for index in 0..total_chunks {
            let offset = index * CHUNK_BYTES as u64;
            let want = (CHUNK_BYTES as u64).min(total_bytes - offset) as usize;
            file.seek(SeekFrom::Start(offset)).map_err(|error| Error::system(error.to_string()))?;
            if file.read_exact(&mut buffer[..want]).is_err() {
                return Err(Error::new(changed.to_owned()));
            }
            let slice = &buffer[..want];
            let mut body = Map::new();
            body.put("transferId", transfer_id.clone());
            body.extend(fields.clone());
            body.put("index", index);
            body.put("data", STANDARD.encode(slice));
            body.put("sha256", sha256_hex(slice));
            remote.call(target, "migrate.blob.chunk", Value::Object(body), pin).await?;
        }
    }
    let mut commit = Map::new();
    commit.put("transferId", transfer_id.clone());
    commit.extend(fields.clone());
    commit.put("sha256", sum.clone());
    remote.call(target, "migrate.blob.commit", Value::Object(commit), pin).await?;
    Ok(())
}

fn byte_count(value: &Value) -> u64 {
    let number = bk_base::js::to_number(if value.is_null() { &Value::Null } else { value });
    if number.is_finite() && number > 0.0 { number as u64 } else { 0 }
}

async fn stream_goal_attachments(
    source: &dyn Source,
    remote: &dyn Remote,
    item: &Value,
    pin: Option<&str>,
    payload: &Value,
    committed: &HashSet<String>,
) -> Result<()> {
    let target = item.text("targetHostId").unwrap_or("");
    for goal in payload.list("goals") {
        let goal_id = bk_base::js::string(&if goal.at("item").at("id").is_null() { json!("") } else { goal.at("item").at("id").clone() });
        let attachments = goal.list("attachments");
        if goal_id.is_empty() || attachments.is_empty() {
            continue;
        }
        let folder = source.goal_dir(&goal_id)?;
        for att in attachments {
            let rel = att.text("relPath").unwrap_or("");
            if committed.contains(&goal_blob_key(&goal_id, rel)) {
                continue;
            }
            let path = folder.join(rel);
            let lexical = crate::text::normalize_path(&path);
            if !lexical.starts_with(&folder) || lexical == folder {
                return Err(Error::new(format!("Unsafe goal attachment path: {rel}")));
            }
            source.assert_no_symlinks(&lexical)?;
            let mut fields = Map::new();
            fields.put("goalId", goal_id.as_str());
            fields.put("relPath", rel);
            stream_file(
                remote,
                target,
                pin,
                item.at("transferId"),
                &fields,
                &lexical,
                byte_count(att.at("bytes")),
                att.at("sha256"),
                &format!("Attachment {rel} changed while streaming."),
            )
            .await?;
        }
    }
    Ok(())
}

async fn stream_frame_blobs(
    source: &dyn Source,
    remote: &dyn Remote,
    item: &Value,
    pin: Option<&str>,
    payload: &Value,
    committed: &HashSet<String>,
    snapshots: &std::collections::HashMap<String, PathBuf>,
) -> Result<()> {
    let target = item.text("targetHostId").unwrap_or("");
    for frame in frames_of(payload) {
        let frame_id = bk_base::js::string(&if frame.at("id").is_null() { json!("") } else { frame.at("id").clone() });
        let blobs = frame.list("blobs");
        if frame_id.is_empty() || blobs.is_empty() {
            continue;
        }
        for desc in blobs {
            let rel = desc.text("relPath").unwrap_or("");
            let key = frame_blob_key(&frame_id, rel);
            if committed.contains(&key) {
                continue;
            }
            let path = match snapshots.get(&key) {
                Some(copy) => copy.clone(),
                None => {
                    let path = frame_blob_source_path(source.dir(), &frame_id, rel)?;
                    source.assert_no_symlinks(&path)?;
                    path
                }
            };
            let mut fields = Map::new();
            fields.put("kind", "frame");
            fields.put("frameId", frame_id.as_str());
            fields.put("relPath", rel);
            stream_file(
                remote,
                target,
                pin,
                item.at("transferId"),
                &fields,
                &path,
                byte_count(desc.at("bytes")),
                desc.at("sha256"),
                &format!("Panel asset {rel} changed while streaming."),
            )
            .await?;
        }
    }
    Ok(())
}
