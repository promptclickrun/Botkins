//! Files that are written before the state is taken. A sync takes as long as the disk is busy, and everyone waits for who has the
//! state. So a change is worked out once while the state is free, and what it would write is written and synced beside its place.
//! With the state it is worked out again from what is there then: a file that comes out the same is only moved to its place, and
//! any other is written as if nothing had been made ready.

use std::{
    collections::{BTreeSet, HashMap},
    fs,
    path::{Path, PathBuf},
};

use bk_base::{Result, Value, js};

use super::{
    ledger::{Longer, append_ledger_row, put_longer, with_row},
    paths::{Stamp, assert_no_symlinks, ledger_file, safe_rename, safe_rm, safe_write},
};

struct Made {
    /// Where it belongs.
    place: PathBuf,
    /// Where it is, and how. The person can have a text erased meanwhile, and it is taken out of these files too.
    file: PathBuf,
    stamp: Stamp,
    data: Vec<u8>,
}

struct Row {
    /// How the ledger was that the row was added to.
    ledger: Option<Stamp>,
    row: String,
    longer: Longer,
}

/// The files that were made ready. What wasn't used is removed at the end; after a crash the sweep of the staging folder does it.
pub(crate) struct Ready {
    dir: PathBuf,
    /// `<data>/upkeep/staging/ready/<id>`.
    folder: PathBuf,
    count: usize,
    files: Vec<Made>,
    rows: HashMap<String, Row>,
    /// The folders that files were moved into.
    moved: BTreeSet<PathBuf>,
}

impl Ready {
    /// `id` is of the change alone.
    pub fn new(dir: &Path, id: &str) -> Self {
        let folder = dir.join("upkeep").join("staging").join("ready").join(id);
        Self { dir: dir.to_owned(), folder, count: 0, files: Vec::new(), rows: HashMap::new(), moved: BTreeSet::new() }
    }

    /// Writes a file beside its place. When that fails, [`Self::write`] writes it, and says what is wrong.
    pub fn make(&mut self, place: &Path, data: &[u8]) {
        // An erase goes by how the name ends.
        let name = place.file_name().unwrap_or_default().to_string_lossy();
        let file = self.folder.join(format!("{}-{name}", self.count));
        self.count += 1;
        if safe_write(&self.dir, &file, data).is_ok()
            && let Some(stamp) = Stamp::of(&file)
        {
            self.files.push(Made { place: place.to_owned(), file, stamp, data: data.to_owned() });
        }
    }

    /// Writes a scope's ledger with this row beside its place.
    pub fn make_row(&mut self, scope: &str, row: &Value) {
        let Ok(file) = ledger_file(&self.dir, scope, false) else { return };
        let ledger = Stamp::of(&file);
        if let Ok(Some(longer)) = with_row(&self.dir, scope, row) {
            self.make(&file, &longer.text);
            self.rows.insert(scope.to_owned(), Row { ledger, row: js::stringify(row), longer });
        }
    }

    /// Writes a file as [`safe_write`] does. One that was made ready with the same content is moved.
    pub fn write(&mut self, place: &Path, data: &[u8]) -> Result<()> {
        if let Some(at) = self.files.iter().position(|made| made.place == place && made.data == data) {
            let made = self.files.swap_remove(at);
            if Stamp::of(&made.file) == Some(made.stamp) && safe_rename(&self.dir, &made.file, place).is_ok() {
                self.moved.extend(place.parent().map(Path::to_owned));
                return Ok(());
            }
        }
        safe_write(&self.dir, place, data).map(drop)
    }

    /// Adds a row to a scope's ledger as [`append_ledger_row`] does. When the row was made ready and nobody wrote the ledger since,
    /// the longer one is moved.
    pub fn append(&mut self, scope: &str, row: &Value) -> Result<()> {
        let Some(made) = self.rows.remove(scope).filter(|made| made.row == js::stringify(row)) else {
            return append_ledger_row(&self.dir, scope, row).map(drop);
        };
        if Stamp::of(&ledger_file(&self.dir, scope, false)?) != made.ledger {
            return append_ledger_row(&self.dir, scope, row).map(drop);
        }
        put_longer(&self.dir.clone(), scope, &made.longer, &mut |file, text| self.write(file, text))
    }

    /// Has the disk keep the moves. Call it when the state is free again: whoever is told that a change is made can rely on it
    /// after a power failure too.
    pub fn settle(&mut self) {
        for folder in std::mem::take(&mut self.moved) {
            // Windows doesn't open folders, and keeps the moves in its journal.
            if let Ok(folder) = fs::File::open(folder) {
                let _ = folder.sync_all();
            }
        }
    }
}

impl Drop for Ready {
    fn drop(&mut self) {
        if self.count == 0 {
            return;
        }
        let _ = safe_rm(&self.dir, &self.folder);
        // When this was the only one.
        if let Some(parent) = self.folder.parent().and_then(|parent| assert_no_symlinks(&self.dir, parent).ok()) {
            let _ = fs::remove_dir(parent);
        }
    }
}
