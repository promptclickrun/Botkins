//! The backup a conversion takes before it changes anything, and the one-click undo.
//! Follows `listConversionSnapshots`, `createConversionSnapshot` and `undoConversion` in
//! `node-convert.mjs`. The phone link (`link/`) and the vault are never part of a snapshot or
//! restored from one.
//!
//! Unlike the JavaScript, an undo keeps a journal of how far it got, on disk before each thing it does, so that one which was
//! cut off goes on from there.

use std::{
    collections::HashSet,
    fs,
    io::Write,
    path::{Path, PathBuf},
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms, time};

use crate::{
    crash::step,
    source::{Remote, Source},
    text::{SNAPSHOTS_DIR, locale_compare, sha256_hex},
};

/// What an undo restores from a snapshot, in this order.
const RESTORED: [&str; 7] = ["memory", "files", "frames", "skills", "goals", "goal-letter-state.json", "plugins.json"];
const INVENTORY_FILE: &str = "inventory.json";
const JOURNAL_FILE: &str = "journal.json";
const UNDO_PREFIX: &str = ".undo-";

fn io(error: std::io::Error) -> Error {
    Error::system(error.to_string())
}

fn private_dir(path: &Path) -> Result<()> {
    fs::create_dir_all(path).map_err(io)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

/// Writes a file so that it is on disk before this returns: a new name is made from a synced temporary file, and its folder is synced.
fn write_durable(path: &Path, bytes: &[u8]) -> Result<()> {
    let temp = path.with_extension("tmp");
    {
        let mut file = fs::File::create(&temp).map_err(io)?;
        file.write_all(bytes).map_err(io)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = file.set_permissions(fs::Permissions::from_mode(0o600));
        }
        file.sync_all().map_err(io)?;
    }
    fs::rename(&temp, path).map_err(io)?;
    sync_folder(path.parent());
    Ok(())
}

/// Makes the names in a folder durable. Where a folder cannot be opened for this, the rename stays as safe as the system makes it.
fn sync_folder(folder: Option<&Path>) {
    if let Some(file) = folder.and_then(|folder| fs::File::open(folder).ok()) {
        let _ = file.sync_all();
    }
}

/// Puts every file and folder below `path` on disk, links aside.
fn sync_tree(path: &Path) -> Result<()> {
    let meta = fs::symlink_metadata(path).map_err(io)?;
    if meta.is_dir() {
        for entry in fs::read_dir(path).map_err(io)? {
            sync_tree(&entry.map_err(io)?.path())?;
        }
        sync_folder(Some(path));
    } else if meta.is_file() {
        fs::File::open(path).and_then(|file| file.sync_all()).map_err(io)?;
    }
    Ok(())
}

/// How a file is copied; a test can make it fail the way a full disk does.
pub struct UndoFs<'a> {
    pub copy_file: &'a (dyn Fn(&Path, &Path) -> std::io::Result<u64> + Sync),
}

fn plain_copy(from: &Path, to: &Path) -> std::io::Result<u64> {
    fs::copy(from, to)
}

/// `cpSync(src, dst, { recursive: true, filter })`: links are copied as links.
fn copy_recursive(src: &Path, dst: &Path, keep: &dyn Fn(&Path) -> bool) -> Result<()> {
    copy_with(src, dst, keep, &plain_copy)
}

fn copy_with(src: &Path, dst: &Path, keep: &dyn Fn(&Path) -> bool, copy_file: &(dyn Fn(&Path, &Path) -> std::io::Result<u64> + Sync)) -> Result<()> {
    if !keep(src) {
        return Ok(());
    }
    let meta = fs::symlink_metadata(src).map_err(io)?;
    if meta.file_type().is_symlink() {
        #[cfg(unix)]
        {
            let target = fs::read_link(src).map_err(io)?;
            if let Some(parent) = dst.parent() {
                fs::create_dir_all(parent).map_err(io)?;
            }
            let _ = fs::remove_file(dst);
            std::os::unix::fs::symlink(target, dst).map_err(io)?;
        }
    } else if meta.is_dir() {
        fs::create_dir_all(dst).map_err(io)?;
        for entry in fs::read_dir(src).map_err(io)? {
            let entry = entry.map_err(io)?;
            copy_with(&entry.path(), &dst.join(entry.file_name()), keep, copy_file)?;
        }
    } else {
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent).map_err(io)?;
        }
        copy_file(src, dst).map_err(io)?;
    }
    Ok(())
}

/// The snapshots of this computer, newest first, each with the `path` of its folder.
pub fn list_conversion_snapshots(dir: &Path) -> Vec<Value> {
    let root = dir.join(SNAPSHOTS_DIR);
    let Ok(read) = fs::read_dir(&root) else { return Vec::new() };
    let mut names: Vec<_> =
        read.filter_map(|entry| entry.ok()).filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir())).map(|entry| entry.file_name()).collect();
    names.sort();
    let mut list: Vec<Value> = Vec::new();
    for name in names {
        let folder = root.join(&name);
        let Ok(text) = fs::read_to_string(folder.join("manifest.json")) else { continue };
        let Ok(Value::Object(mut manifest)) = serde_json::from_str::<Value>(&text) else { continue };
        manifest.put("path", folder.to_string_lossy());
        list.push(Value::Object(manifest));
    }
    list.sort_by(|a, b| js::to_number(b.at("createdAt")).total_cmp(&js::to_number(a.at("createdAt"))));
    list
}

/// Changes fields of a snapshot's manifest.
pub fn update_snapshot_manifest(snapshot: &Path, patch: &Value) -> Result<()> {
    let file = snapshot.join("manifest.json");
    if !file.exists() {
        return Ok(());
    }
    let mut current: Map = serde_json::from_str(&fs::read_to_string(&file).map_err(io)?).map_err(|error| Error::new(error.to_string()))?;
    if let Some(fields) = patch.as_object() {
        current.extend(fields.clone());
    }
    write_durable(&file, js::stringify_indented(&Value::Object(current), 2).as_bytes())
}

/// Notes in the snapshot where a bot went, so an undo knows whom to ask to give it back. The note is on disk when this returns
/// `Ok`; when it cannot be written, the caller must not remove the bot.
pub fn record_snapshot_transfer(snapshot: &Path, item: &Value) -> Result<()> {
    let text = fs::read_to_string(snapshot.join("manifest.json")).map_err(io)?;
    let current = serde_json::from_str::<Value>(&text).map_err(|error| Error::new(format!("The conversion backup is unreadable: {error}")))?;
    let mut transfers: Vec<Value> = current.list("transfers").to_vec();
    let entry = json!({
        "transferId": item.at("transferId").clone(),
        "botId": item.at("botId").clone(),
        "botName": item.at("botName").clone(),
        "targetHostId": item.at("targetHostId").clone(),
        "targetHostName": item.at("targetHostName").clone(),
        "targetBotId": item.at("targetBotId").clone(),
    });
    match transfers.iter().position(|t| t.at("transferId") == item.at("transferId")) {
        Some(index) => {
            if transfers[index].at("targetBotId") == item.at("targetBotId") {
                return Ok(());
            }
            transfers[index] = entry;
        }
        None => transfers.push(entry),
    }
    update_snapshot_manifest(snapshot, &json!({ "transfers": transfers }))
}

/// Takes a full local backup of the workspace state, bot memories, profile files, panels, custom
/// skills, goals and plugin settings before any move or delete.
pub fn create_conversion_snapshot(source: &dyn Source, job_id: &str, node_name: &str) -> Result<Value> {
    source.flush_save();
    let now = now_ms();
    let stamp = time::iso(now).replace([':', '.'], "-");
    let id = format!("snap-{stamp}-{}", &bk_base::uuid()[..8]);
    let root = source.dir().join(SNAPSHOTS_DIR);
    let dir = root.join(&id);
    private_dir(&dir)?;

    let mut copied: Vec<String> = Vec::new();
    let data = source.dir().to_path_buf();
    let copy_if_exists = |copied: &mut Vec<String>, name: &str, keep: &dyn Fn(&Path) -> bool| -> Result<()> {
        let src = data.join(name);
        if fs::symlink_metadata(&src).is_err() {
            return Ok(());
        }
        copy_recursive(&src, &dir.join(name), keep)?;
        copied.push(name.to_owned());
        Ok(())
    };
    let all = |_: &Path| true;
    match source.export_state_json() {
        Some(exported) => {
            write_durable(&dir.join("workspace.json"), exported.as_bytes())?;
            copied.push("workspace.json".into());
        }
        None => copy_if_exists(&mut copied, "workspace.json", &all)?,
    }
    copy_if_exists(&mut copied, "memory", &|src: &Path| !matches!(src.file_name().and_then(|name| name.to_str()), Some(".staged" | ".upkeep-state.json")))?;
    copy_if_exists(&mut copied, "files", &all)?;
    source.prepare_frames_backup();
    copy_if_exists(&mut copied, "frames", &all)?;
    copy_if_exists(&mut copied, "skills", &all)?;
    copy_if_exists(&mut copied, "goals", &all)?;
    copy_if_exists(&mut copied, "goal-letter-state.json", &all)?;
    copy_if_exists(&mut copied, "plugins.json", &all)?;

    let mut inventory = Map::new();
    for name in &copied {
        inventory.insert(name.clone(), tree_digest(&dir.join(name))?);
    }
    write_durable(&dir.join(INVENTORY_FILE), js::stringify_indented(&Value::Object(inventory), 2).as_bytes())?;

    let workspace = fs::read(dir.join("workspace.json")).unwrap_or_default();
    let manifest = json!({
        "id": id,
        "jobId": job_id,
        "createdAt": now,
        "status": "active",
        "nodeName": node_name,
        "priorNodeHost": source.node_host_view(),
        "priorOnboarded": source.onboarded(),
        "copied": copied,
        "workspaceSha256": sha256_hex(&workspace),
        "botCount": source.bot_count(),
        "chatCount": source.chat_count(),
        "transfers": [],
    });
    write_durable(&dir.join("manifest.json"), js::stringify_indented(&manifest, 2).as_bytes())?;
    let mut out = manifest.as_object().cloned().unwrap_or_default();
    out.put("path", dir.to_string_lossy());
    Ok(Value::Object(out))
}

fn gone(path: &Path) -> bool {
    fs::symlink_metadata(path).is_err()
}

/// A short account of a file or folder: how many files, how many bytes, and a checksum over every name, link and content.
fn tree_digest(path: &Path) -> Result<Value> {
    let (mut lines, mut files, mut bytes) = (Vec::<String>::new(), 0u64, 0u64);
    fn visit(root: &Path, path: &Path, lines: &mut Vec<String>, files: &mut u64, bytes: &mut u64) -> Result<()> {
        let rel = path.strip_prefix(root).map(|rel| rel.to_string_lossy().into_owned()).unwrap_or_default();
        let meta = fs::symlink_metadata(path).map_err(io)?;
        if meta.file_type().is_symlink() {
            lines.push(format!("l\t{rel}\t{}", fs::read_link(path).map_err(io)?.to_string_lossy()));
        } else if meta.is_dir() {
            lines.push(format!("d\t{rel}"));
            let mut names: Vec<String> =
                fs::read_dir(path).map_err(io)?.filter_map(|entry| entry.ok()).map(|entry| entry.file_name().to_string_lossy().into_owned()).collect();
            names.sort_by(|a, b| locale_compare(a, b));
            for name in names {
                visit(root, &path.join(name), lines, files, bytes)?;
            }
        } else {
            let content = fs::read(path).map_err(io)?;
            *files += 1;
            *bytes += content.len() as u64;
            lines.push(format!("f\t{rel}\t{}\t{}", content.len(), sha256_hex(&content)));
        }
        Ok(())
    }
    visit(path, path, &mut lines, &mut files, &mut bytes)?;
    Ok(json!({ "files": files, "bytes": bytes, "sha256": sha256_hex(lines.join("\n")) }))
}

/// Checks the backup against what was copied into it, before anything of this computer is touched. A backup from before the
/// account existed is checked by its state file only.
fn verify_backup(snapshot: &Path, manifest: &Value) -> Result<()> {
    let damaged = |what: &str| Error::new(format!("The conversion backup is damaged ({what}). Nothing was changed."));
    if let Some(expected) = manifest.text("workspaceSha256").filter(|sha| !sha.is_empty())
        && let Ok(bytes) = fs::read(snapshot.join("workspace.json"))
        && sha256_hex(&bytes) != expected
    {
        return Err(damaged("workspace.json"));
    }
    let Ok(text) = fs::read_to_string(snapshot.join(INVENTORY_FILE)) else { return Ok(()) };
    let inventory: Value = serde_json::from_str(&text).map_err(|_| damaged(INVENTORY_FILE))?;
    for (name, expected) in inventory.as_object().into_iter().flatten() {
        let found = tree_digest(&snapshot.join(name)).map_err(|_| damaged(name))?;
        if &found != expected {
            return Err(damaged(name));
        }
    }
    Ok(())
}

/// The folder an undo works in, beside the live folders so a rename never crosses a disk.
fn undo_root(dir: &Path, snapshot_id: &str) -> PathBuf {
    dir.join(format!("{UNDO_PREFIX}{snapshot_id}"))
}

/// Copies what the backup holds next to the live folders. Nothing live is changed. Returns the names to put back and the names the
/// backup does not have, which leave the live copy aside.
fn stage_restore(snapshot: &Path, root: &Path, fs_ops: &UndoFs<'_>) -> Result<(Vec<String>, Vec<String>)> {
    let new = root.join("new");
    private_dir(&new)?;
    let (mut put, mut away) = (Vec::new(), Vec::new());
    for name in RESTORED {
        let src = snapshot.join(name);
        if gone(&src) {
            // The state of the plugins is only ever replaced, never taken away.
            if name != "plugins.json" {
                away.push(name.to_owned());
            }
            continue;
        }
        copy_with(&src, &new.join(name), &|_| true, fs_ops.copy_file)?;
        put.push(name.to_owned());
    }
    Ok((put, away))
}

/// How far an undo got. Each is on disk before what it names is begun.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Phase {
    /// The destinations are being asked to turn the moved routines off.
    Rollback,
    /// The folders of the backup are being put in place of the live ones.
    Swap,
    /// The workspace is being put back.
    Restore,
    /// Everything is back and on disk; only the marking of the backup and the clearing up are left.
    Restored,
}

impl Phase {
    const ALL: [(Phase, &'static str); 4] = [(Phase::Rollback, "rollback"), (Phase::Swap, "swap"), (Phase::Restore, "restore"), (Phase::Restored, "restored")];

    fn name(self) -> &'static str {
        Self::ALL.iter().find(|(phase, _)| *phase == self).map_or("", |(_, name)| name)
    }
}

/// What an undo under way needs to go on, in `journal.json` of its folder.
struct Journal {
    snapshot_id: String,
    phase: Phase,
    put: Vec<String>,
    away: Vec<String>,
    /// The bots whose destination turned their routines off.
    rolled_back: Vec<Value>,
    /// The transfers whose destination could not be told.
    unreachable: Vec<Value>,
    /// `{ bots, chats, paused }` of the workspace that was put back.
    restored: Value,
}

impl Journal {
    fn write(&self, root: &Path) -> Result<()> {
        let value = json!({
            "snapshotId": self.snapshot_id,
            "phase": self.phase.name(),
            "put": self.put,
            "away": self.away,
            "rolledBack": self.rolled_back,
            "unreachable": self.unreachable,
            "restored": self.restored,
        });
        write_durable(&root.join(JOURNAL_FILE), js::stringify_indented(&value, 2).as_bytes())
    }

    fn read(root: &Path) -> Option<Self> {
        let value: Value = serde_json::from_str(&fs::read_to_string(root.join(JOURNAL_FILE)).ok()?).ok()?;
        let names = |key: &str| value.list(key).iter().filter_map(|name| name.as_str().map(str::to_owned)).collect();
        let phase = Phase::ALL.iter().find(|(_, name)| value.text("phase") == Some(name))?.0;
        Some(Self {
            snapshot_id: value.text("snapshotId")?.to_owned(),
            phase,
            put: names("put"),
            away: names("away"),
            rolled_back: value.list("rolledBack").to_vec(),
            unreachable: value.list("unreachable").to_vec(),
            restored: value.at("restored").clone(),
        })
    }
}

fn move_aside(live: &Path, old: &Path) -> Result<()> {
    if gone(live) || !gone(old) {
        return Ok(());
    }
    if let Some(parent) = old.parent() {
        private_dir(parent)?;
    }
    fs::rename(live, old).map_err(io)
}

/// Puts each staged name in place of the live one, which is kept in `old`. Safe to run again after any interruption: a step that is
/// done is seen as done.
fn swap_in(dir: &Path, root: &Path, put: &[String], away: &[String]) -> Result<()> {
    let (new, old) = (root.join("new"), root.join("old"));
    for name in away {
        move_aside(&dir.join(name), &old.join(name))?;
    }
    for name in put {
        let staged = new.join(name);
        if gone(&staged) {
            continue;
        }
        let live = dir.join(name);
        move_aside(&live, &old.join(name))?;
        step("undo:swap-name");
        // What was made anew under this name after a swap that was cut off is set aside as well.
        move_aside(&live, &old.join(".again").join(name))?;
        fs::rename(&staged, live).map_err(io)?;
    }
    sync_folder(Some(dir));
    Ok(())
}

/// Takes a swap back: what was put in place goes aside and what was set aside returns.
fn swap_back(dir: &Path, root: &Path, put: &[String], away: &[String]) {
    let (new, old) = (root.join("new"), root.join("old"));
    for name in put.iter().chain(away).rev() {
        let kept = old.join(name);
        if gone(&kept) {
            continue;
        }
        let live = dir.join(name);
        if !gone(&live) {
            if gone(&new.join(name)) {
                let _ = fs::rename(&live, new.join(name));
            } else if fs::symlink_metadata(&live).is_ok_and(|meta| meta.is_dir()) {
                let _ = fs::remove_dir_all(&live);
            } else {
                let _ = fs::remove_file(&live);
            }
        }
        let _ = fs::rename(&kept, &live);
    }
    sync_folder(Some(dir));
}

/// The folders of undos that did not reach their end, each with its journal when it has one.
fn undo_folders(dir: &Path) -> Vec<(PathBuf, Option<Journal>)> {
    let mut folders: Vec<PathBuf> = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| entry.file_name().to_string_lossy().starts_with(UNDO_PREFIX) && entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .map(|entry| entry.path())
        .collect();
    folders.sort();
    folders.into_iter().map(|root| (root.clone(), Journal::read(&root))).collect()
}

/// The snapshot of an undo that was begun and has not reached its end.
pub fn pending_undo(dir: &Path) -> Option<String> {
    undo_folders(dir).into_iter().find_map(|(_, journal)| journal.map(|journal| journal.snapshot_id))
}

/// Whether the undo that was begun has nothing left to ask of another computer: this one can finish it by itself.
pub fn undo_is_ours(dir: &Path) -> bool {
    undo_folders(dir).into_iter().find_map(|(_, journal)| journal).is_some_and(|journal| journal.phase != Phase::Rollback)
}

/// Puts the folders in order after an undo that a restart cut short in the middle of them, and drops a copy that has no journal,
/// as nothing was done with it. Run when the workspace opens, before anything uses its folders; [`resume_undo`] does the rest,
/// once the computers and the node host can be reached. Returns the snapshot ids whose folders were finished.
pub fn finish_interrupted_undo(dir: &Path) -> Result<Vec<String>> {
    let mut finished = Vec::new();
    for (root, journal) in undo_folders(dir) {
        let Some(mut journal) = journal else {
            let _ = fs::remove_dir_all(&root);
            continue;
        };
        if journal.phase == Phase::Swap {
            swap_in(dir, &root, &journal.put, &journal.away)?;
            journal.phase = Phase::Restore;
            journal.write(&root)?;
            finished.push(journal.snapshot_id);
        }
    }
    Ok(finished)
}

/// Goes on with an undo that did not reach its end, from the phase it was in, and answers as the undo does. None when there is
/// no such undo. With `wait_for_all`, nothing changes here while a destination cannot be reached: the undo stays as it is, for
/// the person to ask again.
pub async fn resume_undo(source: &dyn Source, remote: Option<&dyn Remote>, wait_for_all: bool) -> Result<Option<Value>> {
    let found = undo_folders(source.dir()).into_iter().find_map(|(root, journal)| journal.map(|journal| (root, journal)));
    let Some((root, journal)) = found else { return Ok(None) };
    carry_on(source, remote, &root, journal, wait_for_all).await.map(Some)
}

/// Restores this computer from a snapshot (the one-click undo). Routines are turned off on the
/// destinations that can be reached, and paused here for those that cannot, so nothing runs on two
/// computers at once. The phone link and the vault stay as they are.
///
/// The backup is checked first, then copied beside the live folders; only when that has worked is a destination asked for
/// anything, and the live folders are set aside and the copies renamed into their place, under a journal. What was live stays in
/// the undo folder until the whole undo is done.
pub async fn undo_conversion(source: &dyn Source, remote: Option<&dyn Remote>, snapshot_id: Option<&str>) -> Result<Value> {
    undo_conversion_with(source, remote, snapshot_id, &UndoFs { copy_file: &plain_copy }).await
}

/// `undo_conversion` with the file copy given.
pub async fn undo_conversion_with(source: &dyn Source, remote: Option<&dyn Remote>, snapshot_id: Option<&str>, fs_ops: &UndoFs<'_>) -> Result<Value> {
    let dir = source.dir().to_path_buf();
    let wanted = snapshot_id.filter(|id| !id.is_empty());
    if source.active_turns() > 0 {
        return Err(Error::new("Stop running chats before undoing conversion."));
    }
    // An undo that was cut off comes first. When it is the one asked for, that is all there is to do.
    if let Some(answer) = resume_undo(source, remote, false).await?
        && wanted.is_none_or(|id| answer.text("snapshotId") == Some(id))
    {
        return Ok(answer);
    }
    finish_interrupted_undo(&dir)?;
    let snapshots = list_conversion_snapshots(&dir);
    let snapshot = match wanted {
        Some(id) => snapshots.iter().find(|snap| snap.text("id") == Some(id)),
        None => snapshots.iter().find(|snap| snap.text("status") == Some("active")),
    };
    let Some(snapshot) = snapshot else { return Err(Error::new("No conversion backup snapshot is available to undo.")) };
    let path = PathBuf::from(snapshot.text("path").unwrap_or(""));
    if !path.join("workspace.json").exists() && !path.join("workspace.db").exists() {
        return Err(Error::new("Conversion snapshot is missing workspace backup."));
    }
    verify_backup(&path, snapshot)?;
    let snapshot_id = snapshot.text("id").unwrap_or("").to_owned();

    // The copy beside the live folders comes first: a full disk stops here, with everything live as it was and no destination told.
    let root = undo_root(&dir, &snapshot_id);
    let _ = fs::remove_dir_all(&root);
    let staged = stage_restore(&path, &root, fs_ops).and_then(|staged| {
        sync_tree(&root.join("new"))?;
        Ok(staged)
    });
    let (put, away) = match staged {
        Ok(staged) => staged,
        Err(error) => {
            let _ = fs::remove_dir_all(&root);
            return Err(error);
        }
    };
    step("undo:staged");

    let journal = Journal { snapshot_id, phase: Phase::Rollback, put, away, rolled_back: Vec::new(), unreachable: Vec::new(), restored: Value::Null };
    journal.write(&root)?;
    sync_folder(Some(&dir));
    step("undo:journaled");
    carry_on(source, remote, &root, journal, false).await
}

/// Asks each destination to turn the routines of what it got off. Gives the bots that were, and the transfers whose
/// destination could not be told.
async fn roll_back(remote: Option<&dyn Remote>, transfers: &[Value]) -> (Vec<Value>, Vec<Value>) {
    let mut unreachable: Vec<Value> = Vec::new();
    let mut rolled_back: Vec<Value> = Vec::new();
    match remote.filter(|remote| !transfers.is_empty() && remote.available()) {
        Some(remote) => {
            let hosts = remote.hosts().await.unwrap_or_default();
            for transfer in transfers {
                let target = transfer.text("targetHostId").unwrap_or("");
                let pin = hosts.iter().find(|host| host.server_id == target).and_then(|host| host.pin.as_deref()).filter(|pin| !pin.is_empty());
                let Some(pin) = pin else {
                    unreachable.push(transfer.clone());
                    continue;
                };
                match remote.call(target, "migrate.rollback", json!({ "transferId": transfer.at("transferId").clone() }), Some(pin)).await {
                    Ok(_) => rolled_back.push(transfer.at("botId").clone()),
                    Err(_) => unreachable.push(transfer.clone()),
                }
                step("undo:rolling");
            }
        }
        None => unreachable.extend(transfers.iter().cloned()),
    }
    (rolled_back, unreachable)
}

/// The phases of an undo that are left, from the one in the journal. A failure leaves the journal, the backup and what was live
/// where they are, for the next try.
async fn carry_on(source: &dyn Source, remote: Option<&dyn Remote>, root: &Path, mut journal: Journal, wait_for_all: bool) -> Result<Value> {
    let dir = source.dir().to_path_buf();
    let snapshot_id = journal.snapshot_id.clone();
    let Some(snapshot) = list_conversion_snapshots(&dir).into_iter().find(|snap| snap.text("id") == Some(snapshot_id.as_str())) else {
        return Err(Error::new("The backup of an unfinished undo is missing."));
    };
    let path = PathBuf::from(snapshot.text("path").unwrap_or(""));

    if journal.phase == Phase::Rollback {
        let begun = now_ms();
        (journal.rolled_back, journal.unreachable) = roll_back(remote, snapshot.list("transfers")).await;
        if wait_for_all && !journal.unreachable.is_empty() {
            return Err(Error::new("The other computer could not be reached, so the undo waits. Run Undo again to go on without it."));
        }
        // The backup takes the place of everything here. What was written while nobody was asked is not lost to it.
        if wait_for_all && source.used_since(begun) {
            return Err(Error::new("Chats were used on this computer meanwhile, so the undo waits. Run Undo again to go back to the backup without them."));
        }
        journal.phase = Phase::Swap;
        journal.write(root)?;
        step("undo:rolled");
    }
    if journal.phase == Phase::Swap {
        source.close_frames();
        if let Err(error) = swap_in(&dir, root, &journal.put, &journal.away) {
            swap_back(&dir, root, &journal.put, &journal.away);
            return Err(error);
        }
        journal.phase = Phase::Restore;
        journal.write(root)?;
        step("undo:swapped");
    }
    if journal.phase == Phase::Restore {
        source.close_frames();
        let ids: HashSet<&str> = journal.unreachable.iter().filter_map(|transfer| transfer.text("botId")).collect();
        let unreachable_bots: Vec<String> = ids.into_iter().map(str::to_owned).collect();
        let restored = source.restore_workspace(&path, &unreachable_bots, &snapshot_id)?;
        step("undo:restored-memory");
        source.durable().await?;
        step("undo:restored-disk");
        journal.restored = json!({ "bots": restored.bots, "chats": restored.chats, "paused": restored.paused_to_prevent_dupes });
        journal.phase = Phase::Restored;
        journal.write(root)?;
    }
    update_snapshot_manifest(&path, &json!({ "status": "undone", "undoneAt": now_ms() }))?;
    step("undo:marked");
    let _ = fs::remove_dir_all(root);

    Ok(json!({
        "undone": true,
        "snapshotId": snapshot_id,
        "snapshotPath": path.to_string_lossy(),
        "restoredBots": journal.restored.at("bots").clone(),
        "restoredChats": journal.restored.at("chats").clone(),
        "nodeHost": source.node_host_view(),
        "rolledBackRemoteBots": journal.rolled_back,
        "unreachableTargets": journal.unreachable.iter().map(|t| json!({ "botId": t.at("botId").clone(), "botName": t.at("botName").clone(), "targetHostName": t.at("targetHostName").clone() })).collect::<Vec<_>>(),
        "pausedToPreventDupes": journal.restored.at("paused").clone(),
    }))
}
