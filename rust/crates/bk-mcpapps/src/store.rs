//! What a card keeps on this computer: the view's page, and the tool's input and whole result.
//!
//! Follows `folder`, `payload` and `removeChats` of `desktop/desktop/mcp-apps.mjs`. They live in
//! `<data>/mcp-views/<card>/`, outside the workspace file and everything a phone syncs, readable by the owner
//! only. Showing a card again reads them back; it never runs the tool again.

use std::{
    fs,
    path::{Path, PathBuf},
    sync::LazyLock,
};

use bk_base::{Error, Result, Value, refuse};
use regex::Regex;

static ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9a-f-]{36}$").expect("a fixed pattern"));

/// The folder of the views.
pub struct Kept {
    dir: PathBuf,
}

impl Kept {
    /// The views of a data folder.
    pub fn new(data: &Path) -> Self {
        Self { dir: data.join("mcp-views") }
    }

    /// The folder of one card. Only a card's own id makes one: nothing else names a place on disk.
    pub fn folder(&self, id: &str) -> Result<PathBuf> {
        if !ID.is_match(id) {
            refuse!("That view can't be found.");
        }
        Ok(self.dir.join(id))
    }

    /// Keeps a card's page and payload.
    pub fn write(&self, id: &str, html: &str, payload: &str) -> Result<()> {
        let folder = self.folder(id)?;
        fs::create_dir_all(&folder).map_err(|error| Error::system(error.to_string()))?;
        private(&folder.join("view.html"), html)?;
        private(&folder.join("payload.json"), payload)
    }

    /// What a card kept of its tool's call.
    pub fn payload(&self, id: &str) -> Result<Value> {
        let read = || -> Option<Value> { serde_json::from_str(&fs::read_to_string(self.folder(id).ok()?.join("payload.json")).ok()?).ok() };
        read().ok_or_else(|| Error::new("This view is no longer kept."))
    }

    /// A card's page.
    pub fn html(&self, id: &str) -> Result<String> {
        fs::read_to_string(self.folder(id)?.join("view.html")).map_err(|error| Error::system(error.to_string()))
    }

    /// A card is gone: so is what it kept.
    pub fn remove(&self, id: &str) {
        if let Ok(folder) = self.folder(id) {
            let _ = fs::remove_dir_all(folder);
        }
    }
}

/// Writes a file the owner alone can read.
fn private(path: &Path, text: &str) -> Result<()> {
    #[cfg(unix)]
    {
        use std::{io::Write, os::unix::fs::OpenOptionsExt};
        let mut file =
            fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(path).map_err(|error| Error::system(error.to_string()))?;
        file.write_all(text.as_bytes()).map_err(|error| Error::system(error.to_string()))
    }
    #[cfg(not(unix))]
    {
        fs::write(path, text).map_err(|error| Error::system(error.to_string()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "0123abcd-0123-abcd-0123-abcdef012345";

    #[test]
    fn only_a_cards_own_id_names_a_place_on_disk() {
        let data = tempfile::tempdir().unwrap();
        let kept = Kept::new(data.path());
        for bad in [
            "",
            "..",
            "../../etc",
            "0123ABCD-0123-abcd-0123-abcdef012345",
            "0123abcd-0123-abcd-0123-abcdef01234",
            "0123abcd-0123-abcd-0123-abcdef0123456",
            "0123abcd-0123-abcd-0123-abcdef01234\n",
        ] {
            assert_eq!(kept.folder(bad).err().map(|error| error.shown().to_owned()).as_deref(), Some("That view can't be found."), "{bad:?}");
            assert!(kept.write(bad, "x", "{}").is_err());
        }
        assert!(kept.folder(ID).is_ok());
    }

    #[test]
    fn a_card_is_kept_for_the_owner_alone_and_goes_when_removed() {
        let data = tempfile::tempdir().unwrap();
        let kept = Kept::new(data.path());
        assert_eq!(kept.payload(ID).err().map(|error| error.shown().to_owned()).as_deref(), Some("This view is no longer kept."));
        kept.write(ID, "<p>page</p>", "{\"a\":1}").unwrap();
        assert_eq!((kept.html(ID).unwrap().as_str(), kept.payload(ID).unwrap()["a"].as_i64()), ("<p>page</p>", Some(1)));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for file in ["view.html", "payload.json"] {
                let mode = fs::metadata(kept.folder(ID).unwrap().join(file)).unwrap().permissions().mode();
                assert_eq!(mode & 0o777, 0o600, "{file}");
            }
        }
        kept.remove(ID);
        assert!(kept.html(ID).is_err() && kept.payload(ID).is_err());
        // A card already gone, and an id that is none, are no trouble.
        kept.remove(ID);
        kept.remove("../..");
    }
}
