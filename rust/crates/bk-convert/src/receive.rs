//! The destination's side of a move: the `migrate.*` operations another computer of the owner sends.
//! Follows `receiveMigration` in `node-convert.mjs`.
//!
//! Everything arrives in pieces and waits in a staging folder. Nothing becomes a bot until `commit`,
//! and `commit` checks the whole bundle against every limit and checksum first. What a
//! workspace does with a checked bundle (making the bot, reading it back, removing it, switching
//! its routines) is behind [`Destination`].

use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    fs,
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
};

use async_trait::async_trait;
use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, json::truthy, now_ms};
use indexmap::IndexMap;
use parking_lot::Mutex;

use crate::{
    manifest::compute_bundle_manifest,
    text::{
        CHUNK_BYTES, FILES_MAX_BYTES, FRAME_DB_MAX_BYTES, FRAME_TOTAL_BLOB_MAX_BYTES, MAX_TRANSFER_BYTES, MAX_TRANSFER_CHUNKS, MIGRATION_RECEIPT_VERSION,
        frame_blob_key, frame_blob_max_bytes, goal_blob_key, is_frame_sqlite_blob_path, is_safe_frame_blob_rel_path, is_safe_frame_id,
        is_safe_goal_attachment_rel_path, is_safe_goal_id, is_sha256, safe_text, sha256_hex, staging_dir_for_transfer,
    },
};

/// What the receiver needs of the workspace that takes the bot.
#[async_trait]
pub trait Destination: Send + Sync {
    /// The data folder of the workspace.
    fn dir(&self) -> &Path;
    /// Whether the workspace is shutting down.
    fn closing(&self) -> bool;
    /// What was kept of a transfer: `{ targetBotId, status, routinesActivated, sourceHostId, … }`.
    fn import_record(&self, transfer_id: &str) -> Option<Value>;
    /// Drops the record of a transfer and saves.
    fn forget_import(&self, transfer_id: &str);
    fn has_bot(&self, bot_id: &str) -> bool;
    /// What the stored copy of a bot reports (the manifest of what is really there).
    fn read_back(&self, record: &Value) -> Result<Value>;
    /// Removes a bot, its chats and its files; whether there was one.
    async fn remove_bot(&self, bot_id: &str) -> Result<bool>;
    /// Checks again that the computer that asks is still one of the owner's.
    async fn verify_peer(&self, peer: &str) -> Result<()>;
    /// Makes the bot of a checked bundle, with its routines off, and answers with the commit result.
    fn import_bundle(&self, request: ImportRequest<'_>) -> Result<Value>;
    /// Turns on the routines the source had on and marks the transfer committed; how many.
    fn activate_routines(&self, transfer_id: &str, now: i64) -> Result<u64>;
    /// Turns off all routines of the moved bot and marks the transfer rolled back; how many.
    fn disable_routines(&self, transfer_id: &str) -> Result<u64>;
    /// Waits until everything changed for this transfer is on this computer's disk; an error when it cannot be. The other
    /// computer acts on what it is answered, so nothing is answered before this.
    async fn durable(&self, _transfer_id: &str) -> Result<()> {
        Ok(())
    }
}

/// A bundle that passed every check, with the files that came beside it.
pub struct ImportRequest<'a> {
    pub peer: &'a str,
    pub transfer_id: &'a str,
    pub job_id: &'a str,
    pub bundle: &'a Value,
    pub manifest: &'a Value,
    pub blobs: &'a StagedBlobs,
}

/// The files of goals and panels that arrived and were checked, by their key.
#[derive(Default)]
pub struct StagedBlobs {
    blobs: IndexMap<String, Blob>,
}

impl StagedBlobs {
    /// Where a committed file waits, by `goal_blob_key` or `frame_blob_key`.
    pub fn path(&self, key: &str) -> Option<&Path> {
        self.blobs.get(key).filter(|blob| blob.committed).map(|blob| blob.temp_path.as_path())
    }
}

struct Blob {
    frame: bool,
    goal_id: String,
    total_bytes: u64,
    total_chunks: usize,
    expected_sha256: String,
    received: BTreeSet<usize>,
    temp_path: PathBuf,
    committed: bool,
    actual_bytes: u64,
    actual_sha256: String,
}

struct Stage {
    job_id: String,
    peer: String,
    manifest: Value,
    payload_sha256: Option<String>,
    total_chunks: usize,
    total_bytes: usize,
    chunks: BTreeMap<usize, Vec<u8>>,
    blobs: StagedBlobs,
    staging_dir: PathBuf,
}

/// The receiving side of moves into one workspace.
pub struct Receiver<D: Destination> {
    destination: D,
    staging: Mutex<HashMap<String, Stage>>,
}

/// `Number(value)` when that is a whole number.
fn whole(value: &Value) -> Option<i64> {
    let number = js::to_number(value);
    (number.is_finite() && number.fract() == 0.0 && number.abs() < 9.007_199_254_740_992e15).then_some(number as i64)
}

/// `Buffer.from(text, "base64")`: either alphabet, no padding needed, other characters skipped, stops at `=`.
pub fn decode_base64(text: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len() / 4 * 3);
    let (mut bits, mut have) = (0u32, 0u32);
    for byte in text.bytes() {
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            _ => continue,
        };
        bits = (bits << 6) | u32::from(value);
        have += 6;
        if have >= 8 {
            have -= 8;
            out.push((bits >> have) as u8);
            bits &= (1 << have) - 1;
        }
    }
    out
}

fn sha256_file(path: &Path) -> Result<String> {
    use sha2::{Digest, Sha256};
    let mut file = fs::File::open(path).map_err(|error| Error::system(error.to_string()))?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; CHUNK_BYTES];
    loop {
        let read = file.read(&mut buffer).map_err(|error| Error::system(error.to_string()))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(crate::text::hex(&hasher.finalize()))
}

/// Checks a panel database that arrived: not empty, within 16 MiB and sound.
pub fn validate_imported_sqlite_file(path: &Path) -> Result<()> {
    let meta = fs::metadata(path).map_err(|_| Error::new("Imported panel database is missing."))?;
    if meta.len() == 0 || meta.len() > FRAME_DB_MAX_BYTES {
        return Err(Error::new("Imported panel database exceeds the 16 MiB size limit or is empty."));
    }
    let corrupt = || Error::new("Imported panel database is corrupt or unreadable.");
    let db = rusqlite::Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX)
        .map_err(|_| corrupt())?;
    let _ = db.busy_timeout(std::time::Duration::from_millis(2000));
    let result: Option<String> = db.query_row("PRAGMA quick_check(1);", [], |row| row.get(0)).map_err(|_| corrupt())?;
    if result.as_deref() != Some("ok") {
        return Err(Error::new("Imported panel database failed integrity check."));
    }
    Ok(())
}

fn private_dir(path: &Path) -> Result<()> {
    fs::create_dir_all(path).map_err(|error| Error::system(error.to_string()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

fn empty_private_file(path: &Path) -> Result<()> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path).map(drop).map_err(|error| Error::system(error.to_string()))
}

fn unknown_session() -> Error {
    Error::new("Unknown or expired migration staging session.")
}

impl<D: Destination> Receiver<D> {
    pub fn new(destination: D) -> Self {
        Self { destination, staging: Mutex::new(HashMap::new()) }
    }

    pub fn destination(&self) -> &D {
        &self.destination
    }

    fn cleanup(&self, transfer_id: &str) {
        let _ = fs::remove_dir_all(staging_dir_for_transfer(self.destination.dir(), transfer_id));
    }

    /// One `migrate.*` operation from `peer`, the server id of the computer that sent it.
    pub async fn receive(&self, peer: &str, operation: &str, payload: &Value) -> Result<Value> {
        if self.destination.closing() {
            return Err(Error::new("The destination is closing."));
        }
        let transfer_id = safe_text(payload.at("transferId"), 120);
        if transfer_id.is_empty() {
            return Err(Error::new("Missing transfer ID."));
        }
        let answer = self.operate(peer, operation, &transfer_id, payload).await?;
        // What these answer, the other computer goes on: the bot is here, its routines are on, they are off.
        if matches!(operation, "migrate.begin" | "migrate.commit" | "migrate.verify" | "migrate.activate" | "migrate.rollback") {
            self.destination.durable(&transfer_id).await?;
            if operation == "migrate.commit" {
                crate::crash::step("import:durable");
            } else if operation == "migrate.activate" {
                crate::crash::step("activate:durable");
            } else if operation == "migrate.rollback" {
                crate::crash::step("rollback:durable");
            }
        }
        Ok(answer)
    }

    async fn operate(&self, peer: &str, operation: &str, transfer_id: &str, payload: &Value) -> Result<Value> {
        match operation {
            "migrate.begin" => self.begin(peer, transfer_id, payload).await,
            "migrate.chunk" => self.chunk(peer, transfer_id, payload),
            "migrate.blob.start" => self.blob_start(peer, transfer_id, payload),
            "migrate.blob.chunk" => self.blob_chunk(peer, transfer_id, payload),
            "migrate.blob.commit" => self.blob_commit(peer, transfer_id, payload),
            "migrate.commit" => self.commit(peer, transfer_id).await,
            "migrate.verify" => {
                let record = self.destination.import_record(transfer_id).ok_or_else(|| Error::new("Unknown migration transfer."))?;
                let verification = self.destination.read_back(&record)?;
                Ok(json!({ "status": record.at("status").clone(), "targetBotId": record.at("targetBotId").clone(), "verification": verification }))
            }
            "migrate.activate" => {
                let record = self.destination.import_record(transfer_id).ok_or_else(|| Error::new("Unknown migration transfer."))?;
                self.destination.verify_peer(peer).await?;
                if record.text("status") == Some("committed") && truthy(record.at("routinesActivated")) {
                    return Ok(
                        json!({ "status": "committed", "targetBotId": record.at("targetBotId").clone(), "activatedRoutines": 0, "alreadyActivated": true }),
                    );
                }
                let activated = self.destination.activate_routines(transfer_id, now_ms())?;
                crate::crash::step("activate:memory");
                Ok(json!({ "status": "committed", "targetBotId": record.at("targetBotId").clone(), "activatedRoutines": activated }))
            }
            "migrate.rollback" => {
                self.staging.lock().remove(transfer_id);
                self.cleanup(transfer_id);
                let Some(record) = self.destination.import_record(transfer_id) else {
                    return Ok(json!({ "status": "not_found", "disabledRoutines": 0 }));
                };
                self.destination.verify_peer(peer).await?;
                let disabled = self.destination.disable_routines(transfer_id)?;
                crate::crash::step("rollback:memory");
                Ok(json!({ "status": "rolled_back", "targetBotId": record.at("targetBotId").clone(), "disabledRoutines": disabled }))
            }
            _ => Err(Error::new("Unknown migration operation.")),
        }
    }

    async fn begin(&self, peer: &str, transfer_id: &str, payload: &Value) -> Result<Value> {
        let existing = self.destination.import_record(transfer_id);
        // The source changed after verification: drop the stale, never-activated copy so a fresh one replaces it.
        // Only a copy that still matches what the source verified is replaced, so edits made here are never dropped.
        let present = existing.as_ref().is_some_and(|record| record.text("targetBotId").is_some_and(|id| self.destination.has_bot(id)));
        let verification = match (&existing, present) {
            (Some(record), true) => Some(self.destination.read_back(record)?),
            _ => None,
        };
        let matches_replace = match &verification {
            None => true,
            Some(seen) => {
                seen.at("contentSha256") == payload.at("replaceSha256")
                    && (!truthy(payload.at("replaceExtendedSha256")) || seen.at("extendedSha256") == payload.at("replaceExtendedSha256"))
            }
        };
        let replace = payload.at("replaceSha256").is_string()
            && existing.as_ref().is_some_and(|record| {
                !truthy(record.at("routinesActivated")) && record.text("status") != Some("committed") && record.text("sourceHostId") == Some(peer)
            })
            && matches_replace;
        if replace {
            self.destination.verify_peer(peer).await?;
            if let Some(record) = existing.as_ref().filter(|_| present) {
                self.destination.remove_bot(record.text("targetBotId").unwrap_or("")).await?;
            }
            self.destination.forget_import(transfer_id);
            self.staging.lock().remove(transfer_id);
            self.cleanup(transfer_id);
        } else if present {
            let record = existing.as_ref().map_or(&Value::Null, |record| record);
            return Ok(json!({
                "status": record.at("status").clone(),
                "receiptVersion": MIGRATION_RECEIPT_VERSION,
                "alreadyImported": true,
                "targetBotId": record.at("targetBotId").clone(),
                "verification": verification.unwrap_or(Value::Null),
            }));
        }
        let total_chunks = whole(payload.at("totalChunks")).filter(|chunks| *chunks >= 1 && *chunks as usize <= MAX_TRANSFER_CHUNKS);
        let Some(total_chunks) = total_chunks else { return Err(Error::new("Invalid migration chunk count.")) };
        let total_bytes = whole(payload.at("totalBytes")).filter(|bytes| *bytes >= 1 && *bytes as usize <= MAX_TRANSFER_BYTES);
        let Some(total_bytes) = total_bytes else { return Err(Error::new("Migration payload exceeds maximum size.")) };
        let (total_chunks, total_bytes) = (total_chunks as usize, total_bytes as usize);

        let manifest = payload.at("manifest");
        let mut staging = self.staging.lock();
        if let Some(stage) = staging.get(transfer_id) {
            let content_same = stage.manifest.has("contentSha256") && stage.manifest.at("contentSha256") == manifest.at("contentSha256");
            let extended_same = stage.manifest.at("extendedSha256") == manifest.at("extendedSha256");
            let payload_same = !truthy(payload.at("payloadSha256")) || stage.payload_sha256.as_deref() == payload.text("payloadSha256");
            if stage.peer == peer && stage.total_chunks == total_chunks && stage.total_bytes == total_bytes && content_same && extended_same && payload_same {
                let committed: Vec<&String> =
                    stage.blobs.blobs.iter().filter(|(_, blob)| blob.committed && blob.temp_path.exists()).map(|(key, _)| key).collect();
                return Ok(json!({
                    "status": "ready",
                    "receiptVersion": MIGRATION_RECEIPT_VERSION,
                    "alreadyImported": false,
                    "receivedChunks": stage.chunks.keys().collect::<Vec<_>>(),
                    "committedBlobs": committed,
                }));
            }
        }
        self.cleanup(transfer_id);
        staging.insert(
            transfer_id.to_owned(),
            Stage {
                job_id: safe_text(payload.at("jobId"), 120),
                peer: peer.to_owned(),
                manifest: manifest.clone(),
                payload_sha256: payload.text("payloadSha256").map(str::to_owned),
                total_chunks,
                total_bytes,
                chunks: BTreeMap::new(),
                blobs: StagedBlobs::default(),
                staging_dir: staging_dir_for_transfer(self.destination.dir(), transfer_id),
            },
        );
        Ok(json!({ "status": "ready", "receiptVersion": MIGRATION_RECEIPT_VERSION, "alreadyImported": false, "receivedChunks": [], "committedBlobs": [] }))
    }

    fn chunk(&self, peer: &str, transfer_id: &str, payload: &Value) -> Result<Value> {
        let mut staging = self.staging.lock();
        let stage = staging.get_mut(transfer_id).filter(|stage| stage.peer == peer).ok_or_else(unknown_session)?;
        let index = whole(payload.at("index"))
            .filter(|index| *index >= 0 && (*index as usize) < stage.total_chunks)
            .ok_or_else(|| Error::new("Invalid chunk index."))?;
        let (Some(data), Some(sum)) = (payload.text("data"), payload.text("sha256")) else { return Err(Error::new("Invalid chunk payload.")) };
        let bytes = decode_base64(data);
        if sha256_hex(&bytes) != sum {
            return Err(Error::new("Chunk checksum mismatch."));
        }
        stage.chunks.insert(index as usize, bytes);
        Ok(json!({ "status": "chunk_ok", "index": index, "received": stage.chunks.len(), "totalChunks": stage.total_chunks }))
    }

    fn blob_start(&self, peer: &str, transfer_id: &str, payload: &Value) -> Result<Value> {
        let mut staging = self.staging.lock();
        let stage = staging.get_mut(transfer_id).filter(|stage| stage.peer == peer).ok_or_else(unknown_session)?;
        let is_frame = payload.text("kind") == Some("frame") || payload.filled("frameId").is_some();
        let total_bytes = js::to_number(payload.at("totalBytes"));
        let total_chunks = whole(payload.at("totalChunks"));
        let expected = payload.text("sha256").unwrap_or("");
        let rel = payload.text("relPath").unwrap_or("");
        if !is_sha256(expected) {
            return Err(Error::new("Invalid attachment checksum."));
        }
        let expected_chunks = if total_bytes == 0.0 { 0.0 } else { (total_bytes / CHUNK_BYTES as f64).ceil() };
        if total_chunks.map(|chunks| chunks as f64) != Some(expected_chunks) {
            return Err(Error::new("Invalid attachment chunk count."));
        }
        let total_chunks = total_chunks.unwrap_or(0) as usize;
        let whole_bytes = |max: u64| -> Option<u64> {
            let exact = total_bytes.is_finite() && total_bytes.fract() == 0.0 && total_bytes >= 0.0 && total_bytes <= max as f64;
            exact.then_some(total_bytes as u64)
        };

        if is_frame {
            let frame_id = safe_text(payload.at("frameId"), 80);
            if !is_safe_frame_id(&frame_id) {
                return Err(Error::new("Invalid frame ID for panel asset."));
            }
            if !is_safe_frame_blob_rel_path(rel) {
                return Err(Error::new("Invalid panel asset path."));
            }
            let bytes = whole_bytes(frame_blob_max_bytes(rel)).ok_or_else(|| Error::new("Panel asset exceeds size limit."))?;
            let key = frame_blob_key(&frame_id, rel);
            if let Some(prev) = stage.blobs.blobs.get(&key)
                && prev.committed
                && prev.actual_sha256 == expected
                && prev.actual_bytes == bytes
                && prev.temp_path.exists()
            {
                return Ok(json!({ "status": "already_committed", "kind": "frame", "frameId": frame_id, "relPath": rel, "key": key }));
            }
            let others: u64 = stage.blobs.blobs.iter().filter(|(other, blob)| **other != key && blob.frame).map(|(_, blob)| blob.total_bytes).sum();
            if bytes + others > FRAME_TOTAL_BLOB_MAX_BYTES {
                return Err(Error::new("Panel frame assets exceed transfer cap."));
            }
            let temp_path = self.start_blob_file(stage, &key)?;
            stage.blobs.blobs.insert(
                key,
                Blob {
                    frame: true,
                    goal_id: String::new(),
                    total_bytes: bytes,
                    total_chunks,
                    expected_sha256: expected.to_owned(),
                    received: BTreeSet::new(),
                    temp_path,
                    committed: false,
                    actual_bytes: 0,
                    actual_sha256: String::new(),
                },
            );
            return Ok(json!({ "status": "blob_ready", "kind": "frame", "frameId": frame_id, "relPath": rel }));
        }

        let goal_id = safe_text(payload.at("goalId"), 80);
        if !is_safe_goal_id(&goal_id) {
            return Err(Error::new("Invalid goal ID for attachment."));
        }
        if !is_safe_goal_attachment_rel_path(rel) {
            return Err(Error::new("Invalid attachment path."));
        }
        let bytes = whole_bytes(FILES_MAX_BYTES).ok_or_else(|| Error::new("Attachment exceeds size limit."))?;
        let key = goal_blob_key(&goal_id, rel);
        if let Some(prev) = stage.blobs.blobs.get(&key)
            && prev.committed
            && prev.actual_sha256 == expected
            && prev.actual_bytes == bytes
            && prev.temp_path.exists()
        {
            return Ok(json!({ "status": "already_committed", "goalId": goal_id, "relPath": rel, "key": key }));
        }
        let others: u64 =
            stage.blobs.blobs.iter().filter(|(other, blob)| **other != key && !blob.frame && blob.goal_id == goal_id).map(|(_, blob)| blob.total_bytes).sum();
        if bytes + others > FILES_MAX_BYTES {
            return Err(Error::new("Goal attachments exceed 50 MiB cap."));
        }
        let temp_path = self.start_blob_file(stage, &key)?;
        stage.blobs.blobs.insert(
            key,
            Blob {
                frame: false,
                goal_id: goal_id.clone(),
                total_bytes: bytes,
                total_chunks,
                expected_sha256: expected.to_owned(),
                received: BTreeSet::new(),
                temp_path,
                committed: false,
                actual_bytes: 0,
                actual_sha256: String::new(),
            },
        );
        Ok(json!({ "status": "blob_ready", "goalId": goal_id, "relPath": rel }))
    }

    fn start_blob_file(&self, stage: &Stage, key: &str) -> Result<PathBuf> {
        private_dir(&stage.staging_dir)?;
        let path = stage.staging_dir.join(format!("{}.blob", &sha256_hex(key)[..32]));
        empty_private_file(&path)?;
        Ok(path)
    }

    /// The key a blob operation names, and the fields its answer repeats.
    fn blob_name(payload: &Value) -> (bool, String, String, String) {
        let is_frame = payload.text("kind") == Some("frame") || payload.filled("frameId").is_some();
        let rel = payload.text("relPath").unwrap_or("").to_owned();
        let goal = if is_frame { String::new() } else { safe_text(payload.at("goalId"), 80) };
        let frame = if is_frame { safe_text(payload.at("frameId"), 80) } else { String::new() };
        let key = if is_frame { frame_blob_key(&frame, &rel) } else { goal_blob_key(&goal, &rel) };
        (is_frame, key, goal.clone() + &frame, rel)
    }

    fn blob_chunk(&self, peer: &str, transfer_id: &str, payload: &Value) -> Result<Value> {
        let mut staging = self.staging.lock();
        let stage = staging.get_mut(transfer_id).filter(|stage| stage.peer == peer).ok_or_else(unknown_session)?;
        let (is_frame, key, owner, rel) = Self::blob_name(payload);
        let blob = stage
            .blobs
            .blobs
            .get_mut(&key)
            .filter(|blob| !blob.committed)
            .ok_or_else(|| Error::new("Unknown or already committed attachment staging session."))?;
        let index = whole(payload.at("index"))
            .filter(|index| *index >= 0 && (*index as usize) < blob.total_chunks)
            .ok_or_else(|| Error::new("Invalid attachment chunk index."))?;
        let (Some(data), Some(sum)) = (payload.text("data"), payload.text("sha256")) else { return Err(Error::new("Invalid attachment chunk payload.")) };
        let bytes = decode_base64(data);
        if bytes.len() > CHUNK_BYTES {
            return Err(Error::new("Attachment chunk exceeds chunk size."));
        }
        if sha256_hex(&bytes) != sum {
            return Err(Error::new("Goal attachment chunk checksum mismatch."));
        }
        let offset = index as u64 * CHUNK_BYTES as u64;
        let is_last = index as usize == blob.total_chunks - 1;
        if (!is_last && bytes.len() != CHUNK_BYTES)
            || offset + bytes.len() as u64 > blob.total_bytes
            || (is_last && offset + bytes.len() as u64 != blob.total_bytes)
        {
            return Err(Error::new("Attachment chunk length mismatch."));
        }
        let mut file = fs::OpenOptions::new().read(true).write(true).open(&blob.temp_path).map_err(|error| Error::system(error.to_string()))?;
        file.seek(SeekFrom::Start(offset)).and_then(|_| file.write_all(&bytes)).map_err(|error| Error::system(error.to_string()))?;
        blob.received.insert(index as usize);
        let mut out = Map::new();
        out.put("status", "blob_chunk_ok");
        if is_frame {
            out.put("kind", "frame");
            out.put("frameId", owner);
        } else {
            out.put("goalId", owner);
        }
        out.put("relPath", rel);
        out.put("index", index);
        out.put("received", blob.received.len());
        out.put("totalChunks", blob.total_chunks);
        Ok(Value::Object(out))
    }

    fn blob_commit(&self, peer: &str, transfer_id: &str, payload: &Value) -> Result<Value> {
        let mut staging = self.staging.lock();
        let stage = staging.get_mut(transfer_id).filter(|stage| stage.peer == peer).ok_or_else(unknown_session)?;
        let (is_frame, key, owner, rel) = Self::blob_name(payload);
        let answer = |bytes: u64, sha: &str| {
            let mut out = Map::new();
            out.put("status", "blob_committed");
            if is_frame {
                out.put("kind", "frame");
                out.put("frameId", owner.as_str());
            } else {
                out.put("goalId", owner.as_str());
            }
            out.put("relPath", rel.as_str());
            out.put("bytes", bytes);
            out.put("sha256", sha);
            Value::Object(out)
        };
        let blob = stage.blobs.blobs.get_mut(&key).ok_or_else(|| Error::new("Unknown attachment staging session."))?;
        if blob.committed {
            return Ok(answer(blob.actual_bytes, &blob.actual_sha256));
        }
        if blob.received.len() != blob.total_chunks {
            return Err(Error::new(format!("Incomplete attachment transfer ({}/{} chunks).", blob.received.len(), blob.total_chunks)));
        }
        let fail = |stage: &mut Stage, message: Error| -> Error {
            if let Some(blob) = stage.blobs.blobs.shift_remove(&key) {
                let _ = fs::remove_file(&blob.temp_path);
            }
            message
        };
        let actual_bytes = fs::metadata(&blob.temp_path).map_or(-1i128, |meta| i128::from(meta.len()));
        if actual_bytes != i128::from(blob.total_bytes) {
            return Err(fail(stage, Error::new("Attachment byte length mismatch.")));
        }
        let actual_sha256 = sha256_file(&blob.temp_path)?;
        if actual_sha256 != blob.expected_sha256 || payload.filled("sha256").is_some_and(|given| given != actual_sha256) {
            return Err(fail(stage, Error::new("Attachment checksum mismatch.")));
        }
        if is_frame
            && is_frame_sqlite_blob_path(&rel)
            && let Err(error) = validate_imported_sqlite_file(&blob.temp_path)
        {
            return Err(fail(stage, error));
        }
        blob.committed = true;
        blob.actual_bytes = actual_bytes as u64;
        blob.actual_sha256 = actual_sha256.clone();
        Ok(answer(actual_bytes as u64, &actual_sha256))
    }

    async fn commit(&self, peer: &str, transfer_id: &str) -> Result<Value> {
        if let Some(record) = self.destination.import_record(transfer_id)
            && record.text("targetBotId").is_some_and(|id| self.destination.has_bot(id))
        {
            let verification = self.destination.read_back(&record)?;
            return Ok(
                json!({ "status": record.at("status").clone(), "targetBotId": record.at("targetBotId").clone(), "verification": verification, "alreadyImported": true }),
            );
        }
        let (bundle, computed, job_id) = {
            let staging = self.staging.lock();
            let stage = staging.get(transfer_id).filter(|stage| stage.peer == peer).ok_or_else(|| Error::new("Unknown migration staging session."))?;
            if stage.chunks.len() != stage.total_chunks {
                return Err(Error::new(format!("Incomplete migration transfer ({}/{} chunks received).", stage.chunks.len(), stage.total_chunks)));
            }
            let mut whole_bytes: Vec<u8> = Vec::with_capacity(stage.total_bytes);
            for index in 0..stage.total_chunks {
                let chunk = stage.chunks.get(&index).ok_or_else(|| Error::new(format!("Missing migration chunk {index}.")))?;
                whole_bytes.extend_from_slice(chunk);
            }
            if whole_bytes.len() > MAX_TRANSFER_BYTES {
                return Err(Error::new("Migration payload exceeds size limit."));
            }
            let bundle: Value = serde_json::from_slice(&whole_bytes).map_err(|_| Error::new("Migration bundle JSON is invalid."))?;
            let computed = compute_bundle_manifest(&bundle);
            if stage.manifest.filled("contentSha256").is_some_and(|sum| computed.text("contentSha256") != Some(sum)) {
                return Err(Error::new("Migration bundle checksum mismatch before import."));
            }
            if stage.manifest.filled("extendedSha256").is_some_and(|sum| computed.text("extendedSha256") != Some(sum)) {
                return Err(Error::new("Migration bundle extended checksum mismatch before import."));
            }
            check_declared_blobs(&bundle, &stage.blobs)?;
            (bundle, computed, stage.job_id.clone())
        };
        // A computer that is no longer the owner's leaves the staged files where they are, as the JavaScript does.
        self.destination.verify_peer(peer).await?;
        let stage = self.staging.lock().remove(transfer_id).ok_or_else(|| Error::new("Unknown migration staging session."))?;
        // The staged files go away with the session, whatever the import ends with.
        let result =
            self.destination.import_bundle(ImportRequest { peer, transfer_id, job_id: &job_id, bundle: &bundle, manifest: &computed, blobs: &stage.blobs });
        self.cleanup(transfer_id);
        result
    }
}

/// Every file a bundle names must have come, whole and with the checksum it names, within the limits.
fn check_declared_blobs(bundle: &Value, blobs: &StagedBlobs) -> Result<()> {
    let number = |value: &Value| js::to_number(value);
    for goal in bundle.list("goals") {
        let goal_id = js::string(&if goal.at("item").at("id").is_null() { json!("") } else { goal.at("item").at("id").clone() });
        let mut goal_bytes = 0.0;
        for att in goal.list("attachments") {
            let rel = att.text("relPath");
            if !is_safe_goal_id(&goal_id) || !rel.is_some_and(is_safe_goal_attachment_rel_path) {
                return Err(Error::new("Invalid goal attachment descriptor in migration bundle."));
            }
            let rel = rel.unwrap_or("");
            goal_bytes += number(&if att.at("bytes").is_null() { json!(0) } else { att.at("bytes").clone() });
            if goal_bytes > FILES_MAX_BYTES as f64 {
                return Err(Error::new("Goal attachments exceed 50 MiB cap."));
            }
            let staged = blobs.blobs.get(&goal_blob_key(&goal_id, rel)).filter(|blob| blob.committed && blob.temp_path.exists());
            let Some(staged) = staged else { return Err(Error::new(format!("Missing committed attachment {rel} for goal {goal_id}."))) };
            if staged.actual_bytes as f64 != number(att.at("bytes")) || att.text("sha256") != Some(staged.actual_sha256.as_str()) {
                return Err(Error::new(format!("Attachment checksum mismatch for {rel}.")));
            }
            if att.text("sha256") != Some(sha256_file(&staged.temp_path)?.as_str()) {
                return Err(Error::new(format!("Staged attachment corrupted on disk for {rel}.")));
            }
        }
    }
    let mut frame_total = 0.0;
    let frames: Vec<&Value> = match bundle.at("frames") {
        Value::Object(fields) => fields.values().collect(),
        Value::Array(items) => items.iter().collect(),
        _ => Vec::new(),
    };
    for frame in frames {
        let frame_id = js::string(&if frame.at("id").is_null() { json!("") } else { frame.at("id").clone() });
        for desc in frame.list("blobs") {
            let rel = desc.text("relPath").filter(|rel| is_safe_frame_blob_rel_path(rel));
            if !is_safe_frame_id(&frame_id) || rel.is_none() {
                return Err(Error::new("Invalid panel asset descriptor in migration bundle."));
            }
            let rel = rel.unwrap_or("");
            let bytes = number(&if desc.at("bytes").is_null() { json!(0) } else { desc.at("bytes").clone() });
            if bytes > frame_blob_max_bytes(rel) as f64 {
                return Err(Error::new(format!("Panel asset {rel} exceeds size limit.")));
            }
            frame_total += bytes;
            if frame_total > FRAME_TOTAL_BLOB_MAX_BYTES as f64 {
                return Err(Error::new("Panel frame assets exceed transfer cap."));
            }
            let staged = blobs.blobs.get(&frame_blob_key(&frame_id, rel)).filter(|blob| blob.committed && blob.temp_path.exists());
            let Some(staged) = staged else { return Err(Error::new(format!("Missing committed panel asset {rel} for frame {frame_id}."))) };
            if staged.actual_bytes as f64 != bytes || desc.text("sha256") != Some(staged.actual_sha256.as_str()) {
                return Err(Error::new(format!("Panel asset checksum mismatch for {rel}.")));
            }
            if desc.text("sha256") != Some(sha256_file(&staged.temp_path)?.as_str()) {
                return Err(Error::new(format!("Staged panel asset corrupted on disk for {rel}.")));
            }
        }
    }
    Ok(())
}
