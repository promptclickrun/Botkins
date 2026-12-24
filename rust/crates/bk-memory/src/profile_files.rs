//! The profile files of a bot (`files/<botId>/AGENTS.md` and the rest): what each is for, how they
//! are read and written safely, and how they go in the prompt. Follows `bot-profile-files.mjs`.

use std::{fs, io::Read as _, path::Path};

use bk_base::{Value, js};
use bk_state::Bot;

use crate::{
    files::{Failure, make_dirs},
    ground::{Ground, Neighbours},
    guard::strip_precise_location_lines,
};

/// Files in the static system prompt; an edit restarts the sessions.
pub const PROMPT_PROFILE_FILES: [&str; 4] = ["AGENTS.md", "USER.md", "IDENTITY.md", "PERSONALITY.md"];
/// Files delivered as live parts; an edit marks sessions stale and never restarts them.
pub const LIVE_PROFILE_FILES: [&str; 2] = ["TOOLS.md", "PROACTIVE_PREFERENCES.md"];
/// Every profile file, in the order the apps show them.
pub const PROFILE_FILES: [&str; 6] = ["AGENTS.md", "USER.md", "IDENTITY.md", "PERSONALITY.md", "TOOLS.md", "PROACTIVE_PREFERENCES.md"];
/// What the link names when the apps may read and edit profile files.
pub const BOT_PROFILE_FILES: &str = "bot-profile-files-v1";
/// The words a save shows when the file changed since it was opened.
pub const PROFILE_CONFLICT: &str = "This file changed since you opened it. Reload it to see the new text, then make your change again.";

/// What each file is for, in the words `profile_write` and the apps use.
pub fn profile_purpose(file: &str) -> &'static str {
    match file {
        "AGENTS.md" => "your operating procedures, habits and decision rules, including behavior corrections",
        "USER.md" => {
            "who the person is: name, location, background, relationships, interests, circumstances and personal preferences, never instructions for your style"
        }
        "IDENTITY.md" => "your name, role, purpose and responsibilities",
        "PERSONALITY.md" => "your voice, tone, humor, vocabulary, formatting and writing style, including corrections to how you write",
        "TOOLS.md" => "this computer, the person's devices and infrastructure, and their quirks",
        "PROACTIVE_PREFERENCES.md" => "what you tell the person about on your own: topics, exclusions, priorities and quiet hours",
        _ => "",
    }
}

/// One routing rule for every profile file, shared by the chat prompt and Hill Climber.
pub fn profile_routing() -> String {
    let files: Vec<String> = PROFILE_FILES.iter().map(|file| format!("{file} for {}", profile_purpose(file))).collect();
    format!(
        "Your profile files (profile_write): {}. Classify information by its subject, not by who said it. A correction to your behavior belongs in your instructions, not the person’s biography. Read first, edit only for durable or explicit changes, update rather than duplicate across memory and these files, and keep unrelated content.",
        files.join("; ")
    )
}

fn choose_file_error() -> Failure {
    format!("Choose a bot profile file: {}", PROFILE_FILES.join(", "))
}

fn is_bot_dir_name(id: &str) -> bool {
    (1..=80).contains(&js::len(id)) && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// A failure of the disk. A missing file is told apart, because a missing profile file is empty.
enum Read {
    Missing,
    Failed(Failure),
}

impl From<std::io::Error> for Read {
    fn from(error: std::io::Error) -> Self {
        if error.kind() == std::io::ErrorKind::NotFound { Self::Missing } else { Self::Failed(error.to_string()) }
    }
}

impl From<Failure> for Read {
    fn from(message: Failure) -> Self {
        Self::Failed(message)
    }
}

fn profile_path(ws: &dyn Ground, bot_id: &str, file: &str, create: bool) -> Result<std::path::PathBuf, Read> {
    if ws.bot(bot_id).is_none() {
        return Err(Read::Failed("Unknown bot".to_owned()));
    }
    path_in(ws.dir(), bot_id, file, create)
}

fn path_in(root: &Path, bot_id: &str, file: &str, create: bool) -> Result<std::path::PathBuf, Read> {
    if !is_bot_dir_name(bot_id) || !PROFILE_FILES.contains(&file) {
        return Err(Read::Failed(choose_file_error()));
    }
    let base = bk_base::os::realpath(root)?.join("files");
    let folder = base.join(bot_id);
    for dir in [&base, &folder] {
        if create {
            make_dirs(dir, Some(0o700))?;
        }
        if bk_base::os::realpath(dir)? != *dir {
            return Err(Read::Failed("The bot profile folder must be inside its own workspace.".to_owned()));
        }
    }
    Ok(folder.join(file))
}

fn read_regular(path: &Path) -> Result<String, Read> {
    let meta = fs::symlink_metadata(path)?;
    if !meta.is_file() {
        return Err(Read::Failed("Use a regular profile file.".to_owned()));
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
    }
    let mut handle = options.open(path)?;
    let stat = bk_base::os::fstat(&handle)?;
    if !stat.is_file() || bk_base::os::MetadataExt::nlink(&stat) != 1 {
        return Err(Read::Failed("Use a regular profile file.".to_owned()));
    }
    let mut bytes = Vec::new();
    handle.read_to_end(&mut bytes)?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// The text of a profile file; empty when there is none.
pub fn read_profile(ws: &dyn Ground, bot_id: &str, file: &str) -> Result<String, Failure> {
    if ws.bot(bot_id).is_none() {
        return Err("Unknown bot".to_owned());
    }
    read_known_profile(ws.dir(), bot_id, file)
}

/// For a caller that already checked the bot and released its workspace guard before disk I/O.
pub fn read_known_profile(root: &Path, bot_id: &str, file: &str) -> Result<String, Failure> {
    match path_in(root, bot_id, file, false).and_then(|path| read_regular(&path)) {
        Ok(text) => Ok(text),
        Err(Read::Missing) => Ok(String::new()),
        Err(Read::Failed(message)) => Err(message),
    }
}

/// A profile file saved. `expected` is the text the file must still have, when the caller holds one.
pub fn write_profile(ws: &dyn Ground, neighbours: &dyn Neighbours, bot_id: &str, file: &str, text: &str, expected: Option<&str>) -> Result<Value, Failure> {
    let current = read_profile(ws, bot_id, file)?;
    if expected.is_some_and(|expected| current != expected) {
        return Err(PROFILE_CONFLICT.to_owned());
    }
    let path = match profile_path(ws, bot_id, file, true) {
        Ok(path) => path,
        Err(Read::Missing) => return Err("No such file or folder".to_owned()),
        Err(Read::Failed(message)) => return Err(message),
    };
    let mut tmp = path.clone().into_os_string();
    tmp.push(format!(".{}.tmp", bk_base::uuid()));
    let tmp = std::path::PathBuf::from(tmp);
    let written = (|| {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            options.mode(0o600);
        }
        use std::io::Write as _;
        options.open(&tmp)?.write_all(text.as_bytes())?;
        fs::rename(&tmp, &path)
    })();
    let _ = fs::remove_file(&tmp);
    written.map_err(|e| e.to_string())?;
    if PROMPT_PROFILE_FILES.contains(&file) {
        neighbours.release_bot_sessions(bot_id, true);
    } else {
        neighbours.stale_for_bot(bot_id);
    }
    if matches!(file, "IDENTITY.md" | "USER.md" | "PROACTIVE_PREFERENCES.md") {
        neighbours.schedule_voice_context(bot_id);
    }
    Ok(bk_base::json::json!({"saved": file}))
}

/// Each profile file as the apps show it: `{files: [{file, purpose, text, error?}]}`.
pub fn bot_profile_view(ws: &dyn Ground, bot_id: &str) -> Result<Value, Failure> {
    if ws.bot(bot_id).is_none() {
        return Err("Unknown bot".to_owned());
    }
    let files: Vec<Value> = PROFILE_FILES
        .iter()
        .map(|file| match read_profile(ws, bot_id, file) {
            Ok(text) => bk_base::json::json!({"file": file, "purpose": profile_purpose(file), "text": text}),
            Err(error) => bk_base::json::json!({"file": file, "purpose": profile_purpose(file), "text": "", "error": error}),
        })
        .collect();
    Ok(bk_base::json::json!({"files": files}))
}

/// One profile file saved from an app, over the text it was shown. Answers the file as it now is.
pub fn set_bot_profile_file(
    ws: &dyn Ground,
    neighbours: &dyn Neighbours,
    bot_id: &str,
    file: &str,
    previous: Option<&str>,
    text: Option<&str>,
) -> Result<Value, Failure> {
    let Some(previous) = previous else { return Err("Give the text the file had when you opened it.".to_owned()) };
    if !PROFILE_FILES.contains(&file) {
        return Err(choose_file_error());
    }
    let Some(text) = text else { return Err("Use Markdown text.".to_owned()) };
    write_profile(ws, neighbours, bot_id, file, text, Some(previous))?;
    Ok(bk_base::json::json!({"file": file, "text": read_profile(ws, bot_id, file)?}))
}

/// The files of the system prompt, as the prompt carries them. A file that can't be read is said so
/// and doesn't stop the turn.
pub fn profile_context(ws: &dyn Ground, bot_id: &str, skip: &[&str], files: &[&str]) -> String {
    let mut parts: Vec<String> = Vec::new();
    for file in files {
        if skip.contains(file) {
            continue;
        }
        match read_profile(ws, bot_id, file) {
            Ok(text) => {
                let text = strip_precise_location_lines(js::trim(&text));
                if text.is_empty() {
                    continue;
                }
                let guidance = if *file == "PERSONALITY.md" {
                    "Use this for voice, tone and style, including in place of older style notes in IDENTITY.md. Keep your role, permissions and the person's instructions unchanged.\n"
                } else {
                    ""
                };
                parts.push(format!("{guidance}<bot_profile_file name=\"{file}\">\n{text}\n</bot_profile_file>"));
            }
            Err(_) => parts.push(format!("<bot_profile_file name=\"{file}\" status=\"unreadable\">\n{file} could not be read.\n</bot_profile_file>")),
        }
    }
    if parts.is_empty() { String::new() } else { format!("\n\n## Bot profile\n{}", parts.join("\n\n")) }
}

/// A bot's profile files that are in the system prompt, with none skipped.
pub fn prompt_profile_context(ws: &dyn Ground, bot_id: &str, skip: &[&str]) -> String {
    profile_context(ws, bot_id, skip, &PROMPT_PROFILE_FILES)
}

/// The bot, when it exists.
pub fn bot_of<'a>(ws: &'a dyn Ground, bot_id: &str) -> Option<&'a Bot> {
    ws.bot(bot_id)
}
