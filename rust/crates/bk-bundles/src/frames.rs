//! A panel's frame as a bundle carries it: its page, its data, its database and its versioned builds, and the same put back on
//! the other computer. Follows `collectFrameForBundle` and the frame parts of `importBotBundleOnTarget` in `node-convert.mjs`.

use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
};

use bk_base::{Error, Json, JsonMut, Result, Value, js, json};
use bk_cards::frames::Frames;
use bk_convert::{
    receive::StagedBlobs,
    text::{
        FRAME_DB_MAX_BYTES, FRAME_TOTAL_BLOB_MAX_BYTES, frame_blob_key, frame_blob_max_bytes, frame_blob_source_path, is_frame_sqlite_blob_path,
        is_safe_frame_blob_rel_path, is_safe_frame_id, locale_compare, sha256_hex,
    },
};
use bk_spaces::goal_workspaces::assert_no_symlinks_in_data;
use bk_state::State;
use regex::Regex;
use rusqlite::{Connection, OpenFlags};

use crate::fsx::{chmod, copy_private, io, mkdirs, read_text, sha256_file, sorted_entries, write_private};

fn version_id() -> &'static Regex {
    static RE: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| Regex::new(r"^v[1-9][0-9]*$").expect("a fixed pattern"));
    &RE
}

/// Where the copies of the panel databases of an export wait, and the keys they are found by.
pub struct Copies<'a> {
    pub dir: &'a Path,
    pub sources: &'a mut HashMap<String, PathBuf>,
}

fn is_present_and_plain(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|meta| !meta.file_type().is_symlink())
}

/// The size and checksum of an asset, read from its copy when copies are made.
fn capture(ws_dir: &Path, id: &str, copies: &mut Option<Copies<'_>>, rel: &str, source: &Path) -> Result<(String, u64)> {
    assert_no_symlinks_in_data(ws_dir, source)?;
    let mut read_from = source.to_path_buf();
    if let Some(copies) = copies.as_mut() {
        let key = frame_blob_key(id, rel);
        let copy = copies.dir.join(format!("{}.blob", &sha256_hex(&key)[..32]));
        fs::copy(source, &copy).map_err(io)?;
        chmod(&copy, 0o600);
        copies.sources.insert(key, copy.clone());
        read_from = copy;
    }
    let (sha, bytes) = sha256_file(&read_from)?;
    if bytes > frame_blob_max_bytes(rel) {
        return Err(Error::new(format!("Panel frame asset {rel} exceeds size limit.")));
    }
    Ok((sha, bytes))
}

/// The frame as the bundle holds it, or none when its page is gone. With `copies`, every asset is copied first and read from the
/// copy, so it cannot change while it is sent.
pub fn collect(ws_dir: &Path, frames: &Frames, entry: &Value, include_v2: bool, mut copies: Option<Copies<'_>>) -> Result<Option<Value>> {
    let id = js::string(entry.at("id"));
    let root = ws_dir.join("frames");
    let html_path = root.join(format!("{id}.html"));
    if !html_path.exists() {
        return Ok(None);
    }
    let data_path = root.join(format!("{id}.json"));
    // The JavaScript follows a link here and sends what it points to; a move never reads through one.
    assert_no_symlinks_in_data(ws_dir, &html_path)?;
    let html = read_text(&html_path)?;
    let data: Option<Value> = if data_path.exists() {
        assert_no_symlinks_in_data(ws_dir, &data_path)?;
        Some(serde_json::from_str(&read_text(&data_path)?).map_err(|error| Error::new(error.to_string()))?)
    } else {
        None
    };
    let mut out = json!({ "id": id, "owner": entry.at("owner").clone(), "html": html });
    if let Some(data) = &data {
        out.put("data", data.clone());
    }
    if !include_v2 {
        return Ok(Some(out));
    }

    let mut blobs: Vec<Value> = Vec::new();
    let mut total = 0u64;
    let db_path = root.join(format!("{id}.db"));
    let has_db_file = db_path.exists() && is_present_and_plain(&db_path);
    if has_db_file {
        assert_no_symlinks_in_data(ws_dir, &db_path)?;
        let has_wal = root.join(format!("{id}.db-wal")).exists();
        let key = frame_blob_key(&id, "db.sqlite");
        if has_wal || frames.sqlite.is_open(&id) {
            // A consistent copy that also takes in what the log still holds, with the same bytes each time it is made.
            let temporary = match &copies {
                Some(copies) => copies.dir.join(format!("{}.blob", &sha256_hex(&key)[..32])),
                None => root.join(format!(".export-snap-{}-{}-{}.sqlite", std::process::id(), bk_base::now_ms(), &bk_base::uuid()[..6])),
            };
            let made = (|| -> Result<(String, u64)> {
                frames.sqlite.snapshot_to(&id, &temporary)?;
                if let Some(copies) = copies.as_mut() {
                    copies.sources.insert(key.clone(), temporary.clone());
                }
                let (sha, bytes) = sha256_file(&temporary)?;
                if bytes > FRAME_DB_MAX_BYTES {
                    return Err(Error::new(format!("Panel database for frame {id} exceeds 16 MiB cap.")));
                }
                Ok((sha, bytes))
            })();
            if copies.is_none() {
                let _ = fs::remove_file(&temporary);
            }
            let (sha, bytes) = made?;
            total += bytes;
            blobs.push(json!({ "relPath": "db.sqlite", "sha256": sha, "bytes": bytes }));
        } else {
            let (sha, bytes) = capture(ws_dir, &id, &mut copies, "db.sqlite", &db_path)?;
            total += bytes;
            blobs.push(json!({ "relPath": "db.sqlite", "sha256": sha, "bytes": bytes }));
        }
    }

    let mut live_version: Option<String> = None;
    let versions = root.join(format!("{id}.versions"));
    if versions.exists() && is_present_and_plain(&versions) {
        let live = versions.join("live");
        if live.exists() && is_present_and_plain(&live) {
            let raw = read_text(&live)?;
            if version_id().is_match(js::trim(&raw)) {
                live_version = Some(js::trim(&raw).to_owned());
            }
        }
        for dir in sorted_entries(&versions) {
            let name = dir.file_name().to_string_lossy().into_owned();
            let Ok(kind) = dir.file_type() else { continue };
            if !version_id().is_match(&name) || kind.is_symlink() || !kind.is_dir() {
                continue;
            }
            for file in ["index.html", "data.json", "version.json", "db.sqlite"] {
                let full = versions.join(&name).join(file);
                if !is_present_and_plain(&full) {
                    continue;
                }
                let rel = format!("versions/{name}/{file}");
                let (sha, bytes) = capture(ws_dir, &id, &mut copies, &rel, &full)?;
                total += bytes;
                if total > FRAME_TOTAL_BLOB_MAX_BYTES {
                    return Err(Error::new(format!("Panel frame assets exceed {FRAME_TOTAL_BLOB_MAX_BYTES} byte limit.")));
                }
                blobs.push(json!({ "relPath": rel, "sha256": sha, "bytes": bytes }));
            }
        }
    }
    blobs.sort_by(|a, b| locale_compare(a.text("relPath").unwrap_or_default(), b.text("relPath").unwrap_or_default()));

    if entry.yes("sqlite") || has_db_file {
        out.put("sqlite", true);
    }
    if let Some(live) = live_version {
        out.put("liveVersion", live);
    }
    if !blobs.is_empty() {
        out.put("blobs", Value::Array(blobs));
    }
    Ok(Some(out))
}

/// Checks a staged panel database before it is used.
fn validate_sqlite(path: &Path) -> Result<()> {
    if !path.exists() {
        return Err(Error::new("Imported panel database is missing."));
    }
    let size = fs::metadata(path).map_err(io)?.len();
    if size == 0 || size > FRAME_DB_MAX_BYTES {
        return Err(Error::new("Imported panel database exceeds the 16 MiB size limit or is empty."));
    }
    let corrupt = || Error::new("Imported panel database is corrupt or unreadable.");
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX).map_err(|_| corrupt())?;
    let _ = db.busy_timeout(std::time::Duration::from_millis(2000));
    let result: Option<String> = db.query_row("PRAGMA quick_check(1);", [], |row| row.get(0)).ok();
    match result {
        Some(text) if text == "ok" => Ok(()),
        Some(_) => Err(Error::new("Imported panel database failed integrity check.")),
        None => Err(corrupt()),
    }
}

/// What one frame of a bundle will do on arrival, found out before anything is changed.
pub struct Plan {
    frame: Value,
    frame_id: String,
    collided: bool,
    html_out: PathBuf,
    json_out: Option<PathBuf>,
    blobs: Vec<(Value, PathBuf, PathBuf)>,
    live_out: Option<PathBuf>,
}

/// Checks every frame of a bundle: its names, its paths, links on the way and the databases that came with it.
pub fn plan(ws_dir: &Path, state: &State, frames: &Value, staged: &StagedBlobs) -> Result<Vec<Plan>> {
    let entries: Vec<&Value> = frames.as_object().map(|map| map.values().collect()).unwrap_or_default();
    let mut plans = Vec::new();
    if entries.is_empty() {
        return Ok(plans);
    }
    let dir = ws_dir.join("frames");
    assert_no_symlinks_in_data(ws_dir, &dir)?;
    let mut existing: std::collections::HashSet<String> = Frames::all(state).iter().filter_map(|frame| frame.text("id").map(str::to_owned)).collect();
    for frame in entries {
        let valid = frame.text("id").is_some_and(is_safe_frame_id);
        let collided = !valid || frame.text("id").is_some_and(|id| existing.contains(id));
        let frame_id = if collided { bk_base::uuid() } else { js::string(frame.at("id")) };
        existing.insert(frame_id.clone());
        let html_out = dir.join(format!("{frame_id}.html"));
        assert_no_symlinks_in_data(ws_dir, &html_out)?;
        let json_out = (!frame.at("data").is_null() || frame.has("data")).then(|| dir.join(format!("{frame_id}.json")));
        if let Some(path) = &json_out {
            assert_no_symlinks_in_data(ws_dir, path)?;
        }
        let mut blobs = Vec::new();
        for blob in frame.list("blobs") {
            let rel = js::string(blob.at("relPath"));
            if !is_safe_frame_blob_rel_path(&rel) {
                continue;
            }
            let source_id = js::string(frame.at("id"));
            let Some(path) = staged.path(&frame_blob_key(&source_id, &rel)).filter(|path| path.exists()) else {
                return Err(Error::new(format!("Missing staged panel asset {rel} for frame {source_id}.")));
            };
            if is_frame_sqlite_blob_path(&rel) {
                validate_sqlite(path)?;
            }
            let target = frame_blob_source_path(ws_dir, &frame_id, &rel)?;
            assert_no_symlinks_in_data(ws_dir, &target)?;
            blobs.push((blob.clone(), path.to_path_buf(), target));
        }
        let live_out = frame.text("liveVersion").filter(|live| version_id().is_match(live)).map(|_| dir.join(format!("{frame_id}.versions")).join("live"));
        if let Some(path) = &live_out {
            assert_no_symlinks_in_data(ws_dir, path)?;
        }
        plans.push(Plan { frame: frame.clone(), frame_id, collided, html_out, json_out, blobs, live_out });
    }
    Ok(plans)
}

/// What arrived: where each frame went, and which new ids replace ones that were taken.
#[derive(Default)]
pub struct Arrived {
    pub map: HashMap<String, String>,
    pub reverse: bk_base::Map,
}

fn track(path: &Path, created: &mut dyn FnMut(&Path)) {
    if !path.exists() {
        created(path);
    }
}

/// Writes the planned frames and records them in the state. The owner of each frame follows its panel or chat to the new id.
pub fn apply(
    ws_dir: &Path,
    state: &mut State,
    plans: Vec<Plan>,
    bot: &str,
    panel_map: &HashMap<String, String>,
    chat_map: &HashMap<String, String>,
    created: &mut dyn FnMut(&Path),
) -> Result<Arrived> {
    let mut arrived = Arrived::default();
    if plans.is_empty() {
        return Ok(arrived);
    }
    let dir = ws_dir.join("frames");
    track(&dir, created);
    mkdirs(&dir)?;
    if !state.key("frames").is_array() {
        *state.key_mut("frames") = Value::Array(Vec::new());
    }
    for plan in plans {
        let Plan { frame, frame_id, collided, html_out, json_out, blobs, live_out } = plan;
        let mut owner = js::string(frame.at("owner"));
        if let Some(old) = owner.strip_prefix("panel:") {
            owner = format!("panel:{}", panel_map.get(old).map_or(old, String::as_str));
        } else if let Some(old) = owner.strip_prefix("chat:") {
            owner = format!("chat:{}", chat_map.get(old).map_or(old, String::as_str));
        }
        let source_id = js::string(frame.at("id"));
        arrived.map.insert(source_id.clone(), frame_id.clone());
        if collided {
            arrived.reverse.insert(frame_id.clone(), Value::String(source_id.clone()));
        }
        assert_no_symlinks_in_data(ws_dir, &html_out)?;
        track(&html_out, created);
        write_private(&html_out, js::string(frame.at("html")).as_bytes())?;
        if let Some(path) = &json_out {
            assert_no_symlinks_in_data(ws_dir, path)?;
            track(path, created);
            write_private(path, js::stringify(frame.at("data")).as_bytes())?;
        }
        let versions = dir.join(format!("{frame_id}.versions"));
        let mut restored_sqlite = json::truthy(frame.at("sqlite"));
        let mut version_dirs: Vec<String> = Vec::new();
        for (blob, staged, target) in blobs {
            let rel = js::string(blob.at("relPath"));
            if rel != "db.sqlite" {
                track(&versions, created);
            }
            assert_no_symlinks_in_data(ws_dir, &target)?;
            if let Some(parent) = target.parent() {
                mkdirs(parent)?;
            }
            assert_no_symlinks_in_data(ws_dir, &target)?;
            track(&target, created);
            copy_private(&staged, &target)?;
            if rel == "db.sqlite" {
                restored_sqlite = true;
            } else if let Some(version) = rel.split('/').nth(1)
                && !version_dirs.iter().any(|held| held == version)
            {
                version_dirs.push(version.to_owned());
            }
        }
        if let Some(live) = &live_out {
            track(&versions, created);
            assert_no_symlinks_in_data(ws_dir, live)?;
            mkdirs(&versions)?;
            assert_no_symlinks_in_data(ws_dir, live)?;
            track(live, created);
            write_private(live, js::string(frame.at("liveVersion")).as_bytes())?;
        }
        let mut record = json!({ "id": frame_id, "owner": owner, "botId": bot });
        if restored_sqlite {
            record.put("sqlite", true);
        }
        if live_out.is_some()
            && let Some(number) = frame.text("liveVersion").and_then(|live| live.get(1..)?.parse::<i64>().ok()).filter(|number| *number > 0)
        {
            record.put("liveVersion", number);
        }
        if !version_dirs.is_empty() {
            record.put("versionCount", version_dirs.len());
        }
        if let Some(list) = state.key_mut("frames").as_array_mut() {
            list.push(record);
        }
    }
    Ok(arrived)
}

/// Gives the blocks of a panel or card the ids their frames have here now.
pub fn remap_blocks(blocks: &mut Value, map: &HashMap<String, String>) {
    let Some(blocks) = blocks.as_array_mut() else { return };
    for block in blocks {
        if block.text("type") == Some("html")
            && let Some(new) = block.text("frame").and_then(|old| map.get(old)).cloned()
        {
            block.put("frame", new);
        }
    }
}

/// A frame that the import made, for the one that has to be taken away when the import fails.
pub fn remove_made(state: &mut State, ids: &[String]) {
    if let Some(list) = state.key_mut("frames").as_array_mut() {
        list.retain(|frame| frame.text("id").is_none_or(|id| !ids.iter().any(|made| made == id)));
    }
}
