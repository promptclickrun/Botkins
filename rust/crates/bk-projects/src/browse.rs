//! Folders of this computer, for a window that can't show the system's folder chooser: a paired
//! phone, or another computer using this one (the calls `listFolders` and `addProjectFolder`,
//! capability "folders-v1"; desktop/folders.mjs).
//!
//! A folder chooser on the computer shows the person their own disk. This one shows a paired device
//! the names of folders, so it shows as little as picking a folder needs:
//!
//! - folders only: never a file, never anything inside a file;
//! - inside the person's home folder, or on a disk that is plugged in ([`Folders::roots`]);
//!   nothing of the system, and nothing above those places;
//! - no hidden folder (a name that starts with a dot, and the home folder's Library on a Mac),
//!   neither listed nor accepted when a path is sent by hand;
//! - a link is followed only when it leads to a folder inside the same place;
//! - a few hundred names at most (`more` says there were more).

use std::{
    cmp::Ordering,
    path::{Path, PathBuf},
    time::Duration,
};

use bk_base::{Error, Json, Result, Value, json};
use unicode_normalization::UnicodeNormalization;

use crate::project_folders::repository_name;

pub const FOLDERS: &str = "folders-v1";
pub const MAX_FOLDERS: usize = 400;
/// How long a folder may take to list. macOS can hold the first look into Documents until the
/// person answers its question.
const WAIT: Duration = Duration::from_secs(5);

/// A place that may be browsed.
#[derive(Clone, Debug, PartialEq)]
pub struct Root {
    pub name: String,
    pub path: PathBuf,
}

impl Root {
    fn to_value(&self) -> Value {
        json!({ "name": self.name, "path": self.path.to_string_lossy() })
    }
}

/// What the person may browse.
#[derive(Clone, Debug)]
pub struct Folders {
    /// The folder the browser starts in (the person's home folder).
    pub home: PathBuf,
    /// "darwin", "linux" or "win32".
    pub platform: &'static str,
    /// Where plugged-in disks are found.
    pub volumes: Vec<PathBuf>,
    pub wait: Duration,
}

impl Default for Folders {
    fn default() -> Self {
        let platform = if cfg!(target_os = "macos") {
            "darwin"
        } else if cfg!(windows) {
            "win32"
        } else {
            "linux"
        };
        let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from).unwrap_or_default();
        Self::new(home, platform, None)
    }
}

fn within(path: &Path, root: &Path) -> bool {
    path.starts_with(root)
}

fn hidden(name: &str) -> bool {
    name.starts_with('.')
}

/// `localeCompare` with base sensitivity and numeric order: case and accents don't count, and
/// digits compare as numbers.
fn by_name(a: &str, b: &str) -> Ordering {
    fn key(text: &str) -> String {
        text.nfd().filter(|c| c.is_ascii() || !unicode_normalization::char::is_combining_mark(*c)).collect::<String>().to_lowercase()
    }
    let (a, b) = (key(a), key(b));
    let (mut left, mut right) = (a.chars().peekable(), b.chars().peekable());
    loop {
        match (left.peek().copied(), right.peek().copied()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(x), Some(y)) if x.is_ascii_digit() && y.is_ascii_digit() => {
                let run = |chars: &mut std::iter::Peekable<std::str::Chars>| {
                    let mut digits = String::new();
                    while let Some(c) = chars.peek().copied().filter(char::is_ascii_digit) {
                        digits.push(c);
                        chars.next();
                    }
                    digits.trim_start_matches('0').to_owned()
                };
                let (x, y) = (run(&mut left), run(&mut right));
                match x.len().cmp(&y.len()).then_with(|| x.cmp(&y)) {
                    Ordering::Equal => {}
                    other => return other,
                }
            }
            (Some(x), Some(y)) => {
                match x.cmp(&y) {
                    Ordering::Equal => {}
                    other => return other,
                }
                left.next();
                right.next();
            }
        }
    }
}

impl Folders {
    /// The browser of a run. A trial run browses a folder of its own (BOTKINS_FOLDERS_HOME, or an empty
    /// one in its data folder) and no plugged-in disk, so a test never reads the names of the person's folders.
    pub fn for_run(trial: bool, data_dir: &Path, home: PathBuf, platform: &'static str) -> Self {
        if !trial {
            return Self::new(home, platform, None);
        }
        let own = std::env::var_os("BOTKINS_FOLDERS_HOME").filter(|own| !own.is_empty()).map(PathBuf::from);
        let home = own.unwrap_or_else(|| {
            let own = data_dir.join("folders-home");
            let _ = std::fs::create_dir_all(&own);
            own
        });
        Self::new(home, platform, Some(Vec::new()))
    }

    pub fn new(home: PathBuf, platform: &'static str, volumes: Option<Vec<PathBuf>>) -> Self {
        let volumes = volumes.unwrap_or_else(|| match platform {
            "darwin" => vec!["/Volumes".into()],
            "linux" => vec!["/media".into(), "/run/media".into(), "/mnt".into()],
            _ => Vec::new(),
        });
        Self { home, platform, volumes, wait: WAIT }
    }

    /// The entries of a folder, within the time that a folder may take.
    async fn read(&self, path: &Path) -> std::io::Result<Vec<std::fs::DirEntry>> {
        let path = path.to_owned();
        let work = tokio::task::spawn_blocking(move || std::fs::read_dir(path)?.collect::<std::io::Result<Vec<_>>>());
        match tokio::time::timeout(self.wait, work).await {
            Ok(Ok(entries)) => entries,
            Ok(Err(error)) => Err(std::io::Error::other(error)),
            Err(_) => Err(std::io::Error::from(std::io::ErrorKind::TimedOut)),
        }
    }

    /// The places a person may browse: the home folder, then each disk that is plugged in. The disk
    /// the system itself is on is not one of them (on a Mac it is listed among the disks as a link to "/").
    pub async fn roots(&self) -> Vec<Root> {
        let home = bk_base::os::realpath(&self.home).unwrap_or_else(|_| self.home.clone());
        let mut out = vec![Root { name: "Home".into(), path: home.clone() }];
        let mut places: Vec<(PathBuf, u8)> = self.volumes.iter().map(|place| (place.clone(), 1)).collect();
        while !places.is_empty() {
            let (path, depth) = places.remove(0);
            let names = self.read(&path).await.unwrap_or_default();
            let mut deeper = Vec::new();
            for entry in names {
                let name = entry.file_name().to_string_lossy().into_owned();
                if hidden(&name) || out.len() > 40 {
                    continue;
                }
                let Ok(real) = bk_base::os::realpath(entry.path()) else { continue };
                // A disk is a folder of its own: not the system's disk under another name, and not the home folder again.
                if real == Path::new("/") || within(&home, &real) || !real.is_dir() {
                    continue;
                }
                // Linux keeps a person's disks one folder down (/media/<user>/<disk>).
                if depth > 0 && self.platform == "linux" && path != Path::new("/mnt") {
                    deeper.push((real, depth - 1));
                } else if !out.iter().any(|root| root.path == real) {
                    out.push(Root { name, path: real });
                }
            }
            // The folders below a disk place are looked at before the next place, as the nested walk did.
            for place in deeper.into_iter().rev() {
                places.insert(0, place);
            }
        }
        out
    }

    /// A folder that may be browsed or chosen, as its real path, with the place it is in. Anything
    /// else is refused in words: not a folder, outside the home folder and the plugged-in disks, or hidden.
    pub async fn allowed(&self, path: &Value) -> Result<(PathBuf, Root)> {
        let Some(text) = path.as_str().filter(|text| !text.is_empty() && !text.contains('\0') && crate::util::is_absolute(text)) else {
            return Err(Error::new("Choose a folder."));
        };
        let real = bk_base::os::realpath(text).ok().filter(|real| real.is_dir()).ok_or_else(|| Error::new("That folder doesn't exist on the computer."))?;
        let roots = self.roots().await;
        let Some(root) = roots.into_iter().find(|place| within(&real, &place.path)) else {
            return Err(Error::new(
                "Only folders in your home folder or on a plugged-in disk can be chosen from here. Choose another folder, or choose this one on the computer itself.",
            ));
        };
        let below: Vec<String> = real
            .strip_prefix(&root.path)
            .map(|rest| rest.components().map(|part| part.as_os_str().to_string_lossy().into_owned()).collect())
            .unwrap_or_default();
        if below.iter().any(|name| hidden(name)) || (self.platform == "darwin" && root.name == "Home" && below.first().is_some_and(|first| first == "Library"))
        {
            return Err(Error::new("Hidden folders can't be chosen from here. Choose this one on the computer itself."));
        }
        Ok((real, root))
    }

    /// The folders inside a folder: `{ path, parent, folders: [{ name, path }], more?, roots? }`.
    /// Without a path it is the home folder. `parent` is null at the top of a place; `roots` lists
    /// the places there are when there is more than the home folder.
    pub async fn list(&self, path: Option<&Value>) -> Result<Value> {
        let home = Value::from(self.home.to_string_lossy().into_owned());
        let wanted = path.filter(|path| !path.is_null() && path.as_str() != Some("")).unwrap_or(&home);
        let (at, root) = self.allowed(wanted).await?;
        let name = at.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
        let entries = match self.read(&at).await {
            Ok(entries) => entries,
            Err(error) => {
                return Err(Error::new(match error.kind() {
                    std::io::ErrorKind::TimedOut => {
                        format!("The computer is still deciding whether Botkins may look in “{name}”. If it is asking, answer on the computer, then try again.")
                    }
                    std::io::ErrorKind::PermissionDenied => {
                        format!(
                            "The computer hasn't let Botkins look in “{name}”. On a Mac, allow it under System Settings › Privacy & Security › Files and Folders."
                        )
                    }
                    _ => "That folder can't be read.".to_owned(),
                }));
            }
        };
        let mut folders: Vec<(String, PathBuf)> = Vec::new();
        for entry in entries {
            let name = entry.file_name().to_string_lossy().into_owned();
            if hidden(&name) || (self.platform == "darwin" && root.name == "Home" && at == root.path && name == "Library") {
                continue;
            }
            let full = at.join(&name);
            let Ok(kind) = entry.file_type() else { continue };
            if kind.is_dir() {
                folders.push((name, full));
            } else if kind.is_symlink() {
                // A link counts when it leads to a folder inside the same place; the folder is listed under the link's name.
                if let Ok(real) = bk_base::os::realpath(&full)
                    && within(&real, &root.path)
                    && real.is_dir()
                {
                    folders.push((name, real));
                }
            }
        }
        folders.sort_by(|a, b| by_name(&a.0, &b.0));
        let roots = self.roots().await;
        let more = folders.len() > MAX_FOLDERS;
        let shown: Vec<Value> = folders.into_iter().take(MAX_FOLDERS).map(|(name, path)| json!({ "name": name, "path": path.to_string_lossy() })).collect();
        let mut out = bk_base::Map::new();
        out.insert("path".into(), at.to_string_lossy().into_owned().into());
        out.insert("parent".into(), if at == root.path { Value::Null } else { at.parent().map(|parent| parent.to_string_lossy().into_owned()).into() });
        out.insert("folders".into(), Value::Array(shown));
        if more {
            out.insert("more".into(), true.into());
        }
        if roots.len() > 1 {
            out.insert("roots".into(), Value::Array(roots.iter().map(Root::to_value).collect()));
        }
        Ok(Value::Object(out))
    }
}

/// The arguments of an app call that came from a paired device, with any folder in them checked: a
/// project's folder set from a device must be one the browser could have shown, as for the calls
/// that pick a folder. Other calls pass as they are.
pub async fn device_args(folders: &Folders, name: &str, args: &[Value]) -> Result<Vec<Value>> {
    let at = |index: usize| args.get(index).unwrap_or(&Value::Null);
    let shown = |path: PathBuf| Value::from(path.to_string_lossy().into_owned());
    if name == "editProjectFolder" && at(1).as_str() == Some("add") {
        let (path, _) = folders.allowed(at(2)).await?;
        return Ok(vec![at(0).clone(), "add".into(), shown(path)]);
    }
    if name == "cloneProjectRepository" {
        let repo = repository_name(at(0))?;
        let leaf = repo.split('/').nth(1).unwrap_or_default().to_owned();
        let home = Value::from(folders.home.to_string_lossy().into_owned());
        let parent = folders.allowed(if bk_base::json::truthy(at(1)) { at(1) } else { &home }).await?;
        if hidden(&leaf) || (folders.platform == "darwin" && parent.1.name == "Home" && parent.0 == parent.1.path && leaf.to_lowercase() == "library") {
            return Err(Error::new("Choose a destination the computer's folder browser can show."));
        }
        let mut out = vec![repo.into(), shown(parent.0)];
        out.extend(args.iter().skip(2).cloned());
        return Ok(out);
    }
    if name == "updateProject" && at(1).is_object() && bk_base::json::truthy(at(1).at("folder")) {
        let (path, _) = folders.allowed(at(1).at("folder")).await?;
        let mut patch = at(1).clone();
        bk_base::JsonMut::put(&mut patch, "folder", shown(path));
        let mut out = vec![at(0).clone(), patch];
        out.extend(args.iter().skip(2).cloned());
        return Ok(out);
    }
    if name == "createProject" && at(0).is_object() && bk_base::json::truthy(at(0).at("folder")) {
        let (path, _) = folders.allowed(at(0).at("folder")).await?;
        let mut data = at(0).clone();
        bk_base::JsonMut::put(&mut data, "folder", shown(path));
        let mut out = vec![data];
        out.extend(args.iter().skip(1).cloned());
        return Ok(out);
    }
    Ok(args.to_vec())
}
