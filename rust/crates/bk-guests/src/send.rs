//! What a guest writes: files, a piece at a time, and messages. Follows the same part of
//! desktop/desktop/guests.mjs.

use std::{
    io::Write as _,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock},
    time::Duration,
};

use bk_base::{Error, Json, Map, Value, js, json, now_ms, uuid};
use bk_core::{Workspace, people::agent_text};
use bk_linkextras::{base64_bytes, inert_name};
use regex::Regex;

use crate::{
    Answer, Guests, refused_saying,
    store::{Kept, Link, channel_for, id_of},
    view::CHUNK,
};

const SEND_CHARS: usize = 8_000;
const UPLOAD_MAX: u64 = 10 * 1024 * 1024;
/// For one link.
const UPLOADS_MAX: u64 = 50 * 1024 * 1024;
const PER_MESSAGE: usize = 5;
/// A file nobody sent goes after this long without a word about it.
pub(crate) const UPLOAD_IDLE: i64 = 30 * 60_000;
const SENDS: (usize, i64) = (20, 10 * 60_000);

/// A file on its way: uploaded, or being uploaded, and not sent.
pub(crate) struct Upload {
    pub link: String,
    pub guest: String,
    pub name: String,
    pub path: PathBuf,
    pub size: u64,
    pub done: bool,
    pub at: i64,
}

fn write_allowed(link: &Link) -> Answer<()> {
    if link.text("access") != Some("write") {
        return refused_saying("read", "This link is for reading only.");
    }
    Ok(())
}

/// The folder of its own an upload's file is in.
fn folder_of(path: &Path) -> String {
    path.parent().and_then(Path::file_name).map(|name| name.to_string_lossy().into_owned()).unwrap_or_default()
}

impl Kept {
    /// What a link's guests take up: the files they sent (kept as `bytes`), and those still on their way.
    fn bytes_of(&self, link: &str) -> u64 {
        let sent = self.link(link).and_then(|link| link.whole("bytes")).map_or(0, |bytes| bytes.max(0) as u64);
        sent + self.uploads.values().filter(|entry| entry.link == link).map(|entry| entry.size).sum::<u64>()
    }
}

impl Guests {
    pub(crate) fn upload(self: &Arc<Self>, ws: &Arc<Workspace>, link_id: &str, guest: &str, input: &Value) -> Answer<Value> {
        static DATA: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9+/]*={0,2}$").expect("a fixed pattern"));
        let mut kept = self.kept.lock();
        write_allowed(kept.live(ws, link_id)?)?;
        let Some(data) = input.text("data").filter(|data| data.len() as f64 <= CHUNK as f64 * 1.4 && DATA.is_match(data)) else {
            return refused_saying("bad", "That file can't be sent.");
        };
        let bytes = base64_bytes(data);
        let length = bytes.len() as u64;
        if bytes.is_empty() {
            return refused_saying("bad", "That file is empty.");
        }
        self.sweep_uploads(ws, &mut kept);
        let at = match input.get("at") {
            None => Some(0.0),
            Some(at) => at.as_f64(),
        };
        let mut id = None;
        if let Some(named) = input.get("id") {
            let own = named.as_str().filter(|named| kept.uploads.get(*named).is_some_and(|entry| entry.guest == guest && entry.link == link_id));
            let Some(own) = own else { return refused_saying("files", "Send the file again.") };
            id = Some(own.to_owned());
        }
        let now = now_ms();
        if let Some(entry) = id.as_deref().and_then(|id| kept.uploads.get_mut(id)) {
            entry.at = now;
        }
        let entry = id.as_deref().and_then(|id| kept.uploads.get(id).map(|entry| (id, entry.size, entry.done, entry.name.clone())));
        // A piece whose answer was lost comes again: it is already here.
        if let Some((id, size, _, name)) = &entry
            && at.is_some_and(|at| at + length as f64 == *size as f64)
        {
            return Ok(json!({ "id": id, "name": name, "size": size }));
        }
        let next = match &entry {
            Some((_, size, done, _)) => !done && at == Some(*size as f64),
            None => at == Some(0.0),
        };
        if !next {
            return refused_saying("files", "Send the file again.");
        }
        if kept.bytes_of(link_id) + length > UPLOADS_MAX {
            return refused_saying("bad", "This link has no room for more files.");
        }
        if entry.as_ref().map_or(0, |entry| entry.1) + length > UPLOAD_MAX {
            if let Some(id) = &id {
                self.drop_upload(ws, &mut kept, id);
            }
            return refused_saying("bad", "Files up to 10 MB can be sent.");
        }
        let id = match id {
            Some(id) => id,
            None => {
                if kept.uploads.values().filter(|entry| entry.guest == guest).count() >= PER_MESSAGE * 2 {
                    return refused_saying("slow", "Too many files at once.");
                }
                let id = uuid();
                let named = match input.get("name") {
                    None | Some(Value::Null) => String::new(),
                    Some(name) => js::string(name),
                };
                let name = inert_name(&named, input.text("type"));
                // A folder of its own, so the file keeps the name the guest gave it.
                let folder: String = bk_base::random_bytes::<8>().iter().map(|byte| format!("{byte:02x}")).collect();
                // Written down before the file is there, so a restart finds what was never sent.
                self.pend(ws, &mut kept, link_id, std::slice::from_ref(&folder), true)?;
                let folder = self.link_folder(link_id).join(folder);
                private_dir(&folder)?;
                let entry = Upload { link: link_id.to_owned(), guest: guest.to_owned(), path: folder.join(&name), name, size: 0, done: false, at: now };
                kept.uploads.insert(id.clone(), entry);
                self.watch_uploads(ws, &mut kept);
                id
            }
        };
        let Some(entry) = kept.uploads.get_mut(&id) else { return refused_saying("files", "Send the file again.") };
        append(&entry.path, &bytes, entry.size == 0)?;
        entry.size += length;
        entry.done = input.at("last") == &Value::Bool(true);
        Ok(json!({ "id": id, "name": entry.name, "size": entry.size }))
    }

    /// Sent, or put back when it could not be: whether a restart may delete an upload's folder.
    fn pend(&self, ws: &Workspace, kept: &mut Kept, link_id: &str, folders: &[String], on: bool) -> Result<(), Error> {
        let Some(link) = kept.link_mut(link_id) else { return Ok(()) };
        let mut pending: Vec<Value> =
            link.list("pending").iter().filter(|held| !held.as_str().is_some_and(|held| folders.iter().any(|folder| folder == held))).cloned().collect();
        if on {
            pending.extend(folders.iter().map(|folder| Value::from(folder.as_str())));
        }
        if pending.is_empty() {
            link.shift_remove("pending");
        } else {
            link.insert("pending".into(), Value::Array(pending));
        }
        self.save(ws, kept)
    }

    pub(crate) fn drop_upload(&self, ws: &Workspace, kept: &mut Kept, id: &str) {
        let Some(entry) = kept.uploads.shift_remove(id) else { return };
        remove_folder(entry.path.parent());
        if let Err(error) = self.pend(ws, kept, &entry.link, &[folder_of(&entry.path)], false) {
            tracing::warn!("Guest links could not be kept: {error}");
        }
    }

    /// Files nobody sent in time. A page that still wants one uploads it again.
    pub(crate) fn sweep_uploads(&self, ws: &Workspace, kept: &mut Kept) {
        let now = now_ms();
        let idle: Vec<String> = kept.uploads.iter().filter(|(_, entry)| now - entry.at >= UPLOAD_IDLE).map(|(id, _)| id.clone()).collect();
        for id in idle {
            self.drop_upload(ws, kept, &id);
        }
    }

    /// A timer while there are unsent files, and none otherwise.
    fn watch_uploads(self: &Arc<Self>, ws: &Arc<Workspace>, kept: &mut Kept) {
        if kept.sweeping {
            return;
        }
        kept.sweeping = true;
        let (me, ws) = (Arc::downgrade(self), Arc::downgrade(ws));
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(UPLOAD_IDLE as u64)).await;
            let (Some(me), Some(ws)) = (me.upgrade(), ws.upgrade()) else { return };
            let mut kept = me.kept.lock();
            kept.sweeping = false;
            me.sweep_uploads(&ws, &mut kept);
            if !kept.uploads.is_empty() {
                me.watch_uploads(&ws, &mut kept);
            }
        });
    }

    /// What was uploaded and not sent when the app last closed. Its pages upload it again.
    pub(crate) fn drop_leftovers(&self, ws: &Workspace, kept: &mut Kept) {
        static FOLDER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9a-f]{16}$").expect("a fixed pattern"));
        let mut left = false;
        for link in &mut kept.links {
            if !link.truthy("pending") {
                continue;
            }
            left = true;
            for folder in link.list("pending").iter().filter_map(Value::as_str).filter(|folder| FOLDER.is_match(folder)) {
                remove_folder(Some(&self.link_folder(id_of(link)).join(folder)));
            }
            link.shift_remove("pending");
        }
        if left && let Err(error) = self.save(ws, kept) {
            tracing::warn!("Guest links could not be kept: {error}");
        }
    }

    pub(crate) fn send(&self, ws: &Arc<Workspace>, link_id: &str, guest: &Value, input: &Value) -> Answer<Value> {
        // Held until the channel has the message: a link that is turned off meanwhile takes it back.
        let mut kept = self.kept.lock();
        let link = kept.live(ws, link_id)?.clone();
        write_allowed(&link)?;
        let guest_id = guest.text("id").unwrap_or_default().to_owned();
        let before = kept.sent.get(&guest_id).cloned().unwrap_or_default();
        let key = input.text("key");
        if key.is_some_and(|key| before.iter().any(|sent| sent == key)) {
            return Ok(json!({ "sent": true }));
        }
        let said = input.text("text").map(js::trim).unwrap_or_default();
        if js::len(said) > SEND_CHARS {
            return refused_saying("bad", "Keep a message to 8,000 characters or fewer.");
        }
        let ids = input.list("files");
        if said.is_empty() && ids.is_empty() {
            return refused_saying("bad", "Write a message first.");
        }
        if ids.len() > PER_MESSAGE {
            return refused_saying("bad", "Attach up to 5 files.");
        }
        self.sweep_uploads(ws, &mut kept);
        let now = now_ms();
        let (mut attachments, mut folders, mut bytes, mut taken) = (Vec::new(), Vec::new(), 0, Vec::new());
        for id in ids {
            let Some(id) = id.as_str() else { return refused_saying("files", "Attach that file again.") };
            let whole = |entry: &&mut Upload| {
                entry.done && entry.guest == guest_id && entry.link == link_id && std::fs::metadata(&entry.path).is_ok_and(|found| found.len() == entry.size)
            };
            let Some(entry) = kept.uploads.get_mut(id).filter(whole) else { return refused_saying("files", "Attach that file again.") };
            // Still wanted, also when this send is refused: the next try sends the same upload.
            entry.at = now;
            attachments.push(json!({ "path": entry.path.to_string_lossy(), "name": entry.name }));
            folders.push(folder_of(&entry.path));
            bytes += entry.size;
            taken.push(id.to_owned());
        }
        if !self.rate(&mut kept, &format!("send:{guest_id}"), SENDS) {
            return refused_saying("slow", "You're sending a lot at once. Wait a few minutes.");
        }
        let Some(chat) = channel_for(&ws.read(), &link).and_then(|channel| channel.chat.map(|chat| chat.id.clone())) else {
            return refused_saying("busy", "This channel isn't ready yet.");
        };
        if let Some(chat) = ws.write().chat_mut(&chat) {
            chat.extra.insert("hadGuest".into(), true.into());
        }
        // From here the files are the conversation's. Said first: a restart in between may keep a file
        // too many, never delete a sent one.
        if !folders.is_empty() {
            self.pend(ws, &mut kept, link_id, &folders, false)?;
        }
        let text = if !said.is_empty() {
            said.to_owned()
        } else if ids.len() == 1 {
            "(attached a file)".to_owned()
        } else {
            format!("(attached {} files)", ids.len())
        };
        let mut options = Map::new();
        options.insert("delivery".into(), "queue".into());
        let name = guest.get("name").cloned().unwrap_or(Value::Null);
        options.insert("from".into(), json!({ "kind": "guest", "id": guest_id, "linkId": link_id, "name": name, "at": now }));
        if !attachments.is_empty() {
            options.insert("attachments".into(), Value::Array(attachments));
        }
        if let Some(quote) = input.text("quote").filter(|quote| !js::trim(quote).is_empty()) {
            options.insert("quote".into(), agent_text(Some(quote), 400).into());
        }
        match ws.engine().submit(ws, &chat, &text, options) {
            Ok(sent) => {
                if sent.over.is_some() {
                    tokio::spawn(async move {
                        if let Err(error) = sent.finished().await {
                            tracing::warn!("A guest's message: {error}");
                        }
                    });
                }
            }
            Err(error) => {
                // The reason may name the owner's own setup, so it stays on this computer.
                tracing::warn!("A guest's message was not taken: {error}");
                if !folders.is_empty() {
                    self.pend(ws, &mut kept, link_id, &folders, true)?;
                }
                return refused_saying("busy", "The channel can't take a message right now. Try again in a minute.");
            }
        }
        for id in &taken {
            kept.uploads.shift_remove(id);
        }
        if !folders.is_empty() {
            if let Some(link) = kept.link_mut(link_id) {
                let held = link.whole("bytes").unwrap_or_default();
                link.insert("bytes".into(), (held + bytes as i64).into());
            }
            self.save(ws, &kept)?;
        }
        if let Some(key) = key.filter(|key| js::len(key) <= 64) {
            let mut sent = before;
            sent.push(key.to_owned());
            sent.drain(..sent.len().saturating_sub(20));
            kept.sent.insert(guest_id, sent);
        }
        Ok(json!({ "sent": true }))
    }

    /// False when `key` was used `count` times within the window.
    pub(crate) fn rate(&self, kept: &mut Kept, key: &str, (count, window): (usize, i64)) -> bool {
        let now = now_ms();
        let mut times: Vec<i64> = kept.rates.get(key).map(|times| times.iter().copied().filter(|at| now - at < window).collect()).unwrap_or_default();
        if times.len() >= count {
            return false;
        }
        times.push(now);
        kept.rates.insert(key.to_owned(), times);
        if kept.rates.len() > 500 {
            kept.rates.shift_remove_index(0);
        }
        true
    }
}

fn private_dir(folder: &Path) -> Result<(), Error> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(folder).map_err(Error::from)
}

/// A first piece makes the file, which must not be there; later pieces go to its end.
fn append(path: &Path, bytes: &[u8], first: bool) -> Result<(), Error> {
    let mut options = std::fs::OpenOptions::new();
    options.append(true);
    if first {
        options.create_new(true);
    } else {
        options.create(true);
    }
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(path).and_then(|mut file| file.write_all(bytes)).map_err(Error::from)
}

/// Removes a folder of guests' files. One that is not there is already gone.
fn remove_folder(folder: Option<&Path>) {
    if let Some(folder) = folder
        && let Err(error) = std::fs::remove_dir_all(folder)
        && error.kind() != std::io::ErrorKind::NotFound
    {
        tracing::warn!("A guest's file could not be removed: {error}");
    }
}
