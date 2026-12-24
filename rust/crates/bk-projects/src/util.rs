//! Small things the modules share: file names as JavaScript's `path` gives them, and the errors
//! JavaScript throws by itself.

use std::path::Path;

use bk_base::{Error, Map, Result, Value};

/// `path.basename`.
pub fn basename(path: &str) -> String {
    Path::new(path).file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default()
}

/// `path.isAbsolute`.
pub fn is_absolute(path: &str) -> bool {
    Path::new(path).is_absolute() || (cfg!(windows) && path.starts_with(['/', '\\']))
}

/// `path.resolve(path)` for an absolute path: its `.` and `..` steps folded, no trailing separator.
pub fn resolve(path: &str) -> String {
    #[cfg(windows)]
    let path = on_this_drive(path);
    crate::git::lexical(Path::new(&path)).to_string_lossy().into_owned()
}

/// A path from the root of no drive (`\code`) is on the drive the host runs on, as `path.resolve` has it. Without one it
/// would not be absolute here when it is read again.
#[cfg(windows)]
fn on_this_drive(path: &str) -> String {
    use std::path::Component;
    let rooted = path.starts_with(['/', '\\']) && !path.starts_with("//") && !path.starts_with(r"\\");
    let drive = std::env::current_dir().ok().and_then(|here| match here.components().next() {
        Some(Component::Prefix(drive)) => Some(drive.as_os_str().to_string_lossy().into_owned()),
        _ => None,
    });
    match drive {
        Some(drive) if rooted => format!("{drive}{path}"),
        _ => path.to_owned(),
    }
}

/// Whether the path is a folder (`statSync(path).isDirectory()`, false when it is not there).
pub fn is_dir(path: &str) -> bool {
    !path.is_empty() && Path::new(path).is_dir()
}

/// The place a folder name is a prefix of, as `startsWith(base + sep)`.
pub fn within(path: &Path, base: &Path) -> bool {
    path.starts_with(base) && path != base
}

/// V8's message for reading a field of null.
pub fn null_error(field: &str) -> Error {
    Error::new(format!("Cannot read properties of null (reading '{field}')"))
}

/// The fields of an argument that has a default of `{}`: nothing there is an empty object, null
/// throws when a field is read, and anything that is no object has no fields.
pub fn options<'a>(value: Option<&'a Value>, first_field: &str) -> Result<&'a Map> {
    static NONE: std::sync::LazyLock<Map> = std::sync::LazyLock::new(Map::new);
    match value {
        None => Ok(&NONE),
        Some(Value::Null) => Err(null_error(first_field)),
        Some(Value::Object(map)) => Ok(map),
        Some(_) => Ok(&NONE),
    }
}

/// `delete value[key]`.
pub fn delete(value: &mut Value, key: &str) {
    if let Value::Object(map) = value {
        map.shift_remove(key);
    }
}

/// Whether a turn runs under a member's limits (`accessForTurn(chat, task).member`).
pub fn member_turn(ws: &bk_core::Workspace, turn: &bk_core::Turn, state: &bk_state::State) -> bool {
    turn.see(state, |chat| ws.people(state).access(chat, &turn.sender).member)
}
