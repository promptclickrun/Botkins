//! What a move writes beside the database so that a stop at any moment can be put right: the note of an import under way,
//! and the waits for the disk.
//!
//! An import writes files before the bot it makes is in the database. Each is named in the note before it is made, so a
//! start that finds the note of an import the database does not have takes them all away again.

use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};

use bk_base::{Error, Json, Result, Value, json};
use bk_convert::text::{STAGING_DIR, is_safe_rel_path, sha256_hex};
use bk_core::Workspace;
use bk_memory::{files::owner_scope_dir, live::Live, recall::rebuild_memory_fts_index};
use bk_node::host::KEY;

use crate::fsx::{below, io, mkdirs};

/// The folder of the notes of imports under way.
const IMPORTING: &str = "node-convert-importing";

/// What the person is told when a move cannot go on because this computer's disk takes nothing.
pub(crate) const NOT_SAVED: &str = "Botkins could not save to disk. Free up space, then try again.";
/// The same, about the computer the bot goes to.
pub(crate) const DESTINATION_NOT_SAVED: &str = "The destination could not save to disk. Free up space there, then try again.";

/// The plain sentence in the place of why the disk did not take it, which goes to the log.
pub(crate) fn unsaved(error: Error, told: &'static str) -> Error {
    tracing::error!("A move could not be saved: {}", error.message());
    Error::new(told)
}

/// Waits until everything changed so far is on this computer's disk: written to the database, and the database to the disk.
pub(crate) async fn durable(ws: &Workspace) -> Result<()> {
    ws.store().flush().await?;
    // A commit waits in the database's journal file; a checkpoint puts it on the disk itself.
    let busy = ws.store().with(|connection| {
        connection.execute_batch("PRAGMA checkpoint_fullfsync = 1")?;
        connection.query_row("PRAGMA wal_checkpoint(FULL)", [], |row| row.get::<_, i64>(0))
    })?;
    if busy != 0 {
        return Err(Error::system("workspace database: busy"));
    }
    Ok(())
}

/// Writes a small file so that it is on disk, whole, before this returns.
pub(crate) fn write_durable(path: &Path, bytes: &[u8]) -> Result<()> {
    let folder = path.parent().unwrap_or(path);
    mkdirs(folder)?;
    let temporary = path.with_extension("tmp");
    let mut file = fs::File::create(&temporary).map_err(io)?;
    file.write_all(bytes).and_then(|()| file.sync_all()).map_err(io)?;
    bk_base::os::rename(&temporary, path).map_err(io)?;
    bk_base::os::sync_folder(folder).map_err(io)
}

/// Puts a file, or a folder with all that is in it, on the disk. Links are left as they are.
fn sync_tree(path: &Path) -> Result<()> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(io(error)),
    };
    if meta.is_dir() {
        for entry in fs::read_dir(path).map_err(io)? {
            sync_tree(&entry.map_err(io)?.path())?;
        }
    }
    if meta.is_dir() {
        bk_base::os::sync_folder(path).map_err(io)?;
    } else if meta.is_file() {
        bk_base::os::sync_file(path).map_err(io)?;
    }
    Ok(())
}

fn note_path(dir: &Path, transfer_id: &str) -> PathBuf {
    dir.join(IMPORTING).join(format!("{}.jsonl", &sha256_hex(transfer_id)[..32]))
}

/// The note of one import, a line for each thing before it is done.
pub(crate) struct ImportNote {
    dir: PathBuf,
    /// The same folder with the links on the way to it followed, as some of what makes folders gives them.
    real: PathBuf,
    file: fs::File,
    failed: Option<Error>,
}

impl ImportNote {
    /// `at` is the time the record of this import will carry: it tells this import from an earlier one of the same transfer.
    pub(crate) fn begin(dir: &Path, transfer_id: &str, at: i64) -> Result<Self> {
        mkdirs(&dir.join(IMPORTING))?;
        let file = fs::File::create(note_path(dir, transfer_id)).map_err(io)?;
        let real = bk_base::os::realpath(dir).map_err(io)?;
        let mut note = Self { dir: dir.to_path_buf(), real, file, failed: None };
        note.line(&json!({ "transferId": transfer_id, "at": at }));
        note.check()?;
        Ok(note)
    }

    fn line(&mut self, value: &Value) {
        if self.failed.is_none()
            && let Err(error) = self.file.write_all(format!("{value}\n").as_bytes())
        {
            self.failed = Some(io(error));
        }
    }

    fn rel(&mut self, path: &Path) -> Option<String> {
        let rel = below(&self.dir, path).or_else(|| below(&self.real, path));
        if rel.is_none() {
            // What could not be noted would be left behind, so the import does not go on.
            self.failed.get_or_insert_with(|| Error::system(format!("an import would write outside the data folder: {}", path.display())));
        }
        rel
    }

    /// A file or folder that is about to be made.
    pub(crate) fn made(&mut self, path: &Path) {
        if let Some(rel) = self.rel(path) {
            self.line(&json!({ "made": rel }));
        }
    }

    /// The owner's memory folder is about to change: where its copy is, or none when there is no folder yet.
    pub(crate) fn owner(&mut self, backup: Option<&Path>) {
        let rel = backup.and_then(|backup| self.rel(backup));
        self.line(&json!({ "owner": rel }));
        if self.failed.is_none()
            && let Err(error) = self.file.sync_all()
        {
            self.failed = Some(io(error));
        }
    }

    /// Whether every line was written; an import with a note that is not whole must not go on.
    pub(crate) fn check(&mut self) -> Result<()> {
        self.failed.take().map_or(Ok(()), Err)
    }
}

/// A note as it is read back.
struct Noted {
    transfer_id: String,
    at: i64,
    made: Vec<PathBuf>,
    /// None when the owner's folder was not touched; the inner none when there was no folder before.
    owner: Option<Option<PathBuf>>,
}

fn read_note(dir: &Path, path: &Path) -> Option<Noted> {
    let text = fs::read_to_string(path).ok()?;
    // A line that was being written when everything stopped is not read: what it names was not made yet.
    let mut lines = text.lines().filter_map(|line| serde_json::from_str::<Value>(line).ok());
    let head = lines.next()?;
    let inside = |rel: &str| is_safe_rel_path(rel).then(|| dir.join(rel));
    let mut noted = Noted { transfer_id: head.text("transferId")?.to_owned(), at: head.at("at").as_i64()?, made: Vec::new(), owner: None };
    for line in lines {
        if let Some(path) = line.text("made").and_then(inside) {
            noted.made.push(path);
        }
        if line.has("owner") {
            noted.owner = Some(line.text("owner").and_then(inside));
        }
    }
    Some(noted)
}

/// Whether the database, as it was opened or last written, has the record of this very import.
fn kept(ws: &Workspace, noted: &Noted) -> bool {
    ws.read().key(KEY).at("imports").at(&noted.transfer_id).at("at").as_i64() == Some(noted.at)
}

/// The note goes first: a copy of the owner's folder that no note names is only scratch.
fn forget(dir: &Path, noted: &Noted) {
    let _ = fs::remove_file(note_path(dir, &noted.transfer_id));
    let _ = fs::remove_dir(dir.join(IMPORTING));
    if let Some(Some(backup)) = &noted.owner {
        let _ = fs::remove_dir_all(backup);
    }
}

/// The note of an import that was taken back.
pub(crate) fn drop_note(dir: &Path, transfer_id: &str) {
    if let Some(noted) = read_note(dir, &note_path(dir, transfer_id)) {
        forget(dir, &noted);
    }
}

/// Puts an import on the disk, its files first and then the database that says it is there, and drops its note.
pub(crate) async fn settle(ws: &Workspace, transfer_id: &str) -> Result<()> {
    let dir = ws.dir();
    let noted = read_note(dir, &note_path(dir, transfer_id)).filter(|noted| kept(ws, noted));
    if let Some(noted) = &noted {
        for path in &noted.made {
            sync_tree(path)?;
        }
        if noted.owner.is_some() {
            sync_tree(&owner_scope_dir(dir))?;
        }
    }
    durable(ws).await?;
    if let Some(noted) = &noted {
        forget(dir, noted);
    }
    Ok(())
}

/// Puts the owner's memory folder back as the copy has it, or takes it away when there was none. The copy stays until the
/// note of the import is dropped, so this can be done again.
pub(crate) fn restore_owner(dir: &Path, backup: Option<&Path>) -> Result<()> {
    let owner = owner_scope_dir(dir);
    match backup {
        Some(backup) if backup.is_dir() => {
            let _ = fs::remove_dir_all(&owner);
            copy_tree(backup, &owner)
        }
        Some(_) => Ok(()),
        None => {
            let _ = fs::remove_dir_all(owner);
            Ok(())
        }
    }
}

pub(crate) fn copy_tree(from: &Path, to: &Path) -> Result<()> {
    let meta = fs::symlink_metadata(from).map_err(io)?;
    if meta.file_type().is_symlink() {
        return Ok(());
    }
    if meta.is_dir() {
        fs::create_dir_all(to).map_err(io)?;
        for entry in fs::read_dir(from).map_err(io)?.flatten() {
            copy_tree(&entry.path(), &to.join(entry.file_name()))?;
        }
    } else {
        fs::copy(from, to).map_err(io)?;
    }
    Ok(())
}

/// Takes away what an import left when everything stopped before its bot was in the database. Run when the workspace
/// opens, before anything uses its folders.
pub(crate) fn recover_imports(ws: &Workspace) {
    let dir = ws.dir().to_path_buf();
    let mut notes: Vec<Noted> = fs::read_dir(dir.join(IMPORTING)).into_iter().flatten().flatten().filter_map(|entry| read_note(&dir, &entry.path())).collect();
    // The latest first, so the owner's folder ends as it was before the oldest of them.
    notes.sort_by_key(|noted| std::cmp::Reverse(noted.at));
    let mut taken_back = false;
    for noted in &notes {
        if !kept(ws, noted) {
            taken_back = true;
            for path in noted.made.iter().rev() {
                let _ = if path.is_dir() { fs::remove_dir_all(path) } else { fs::remove_file(path) };
            }
            if let Some(backup) = &noted.owner
                && let Err(error) = restore_owner(&dir, backup.as_deref())
            {
                tracing::error!("The owner's memory is not yet as it was before a move that was cut off: {}", error.message());
                continue;
            }
        }
        forget(&dir, noted);
    }
    // The search index is written beside the state, so it may name what was taken back.
    if taken_back {
        rebuild_memory_fts_index(&Live::new(ws, &ws.read()));
    }
}

/// Takes away the folders that only a move under way uses: nothing is under way when the workspace opens.
pub(crate) fn clear_scratch(dir: &Path) {
    let _ = fs::remove_dir_all(dir.join(STAGING_DIR));
    for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
        if entry.file_name().to_string_lossy().starts_with(".convert-blobs-") {
            let _ = fs::remove_dir_all(entry.path());
        }
    }
}
