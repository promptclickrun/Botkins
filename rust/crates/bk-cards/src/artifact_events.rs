//! How files get into the index: what a message shows (`MEDIA:` lines, attachments), what a tool
//! wrote, and what a shell command left behind. Follows `desktop/desktop/artifact-events.mjs`.
//!
//! Only while a shell command runs is its folder watched (macOS and Windows, where a watch of a whole
//! tree is native). A command that ends has the folder looked at once more, for the writes a watcher
//! can miss.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::time::{Duration, Instant};

use bk_base::os::MetadataExt as _;
use bk_base::{Json, Value, js, json, now_ms};
use bk_core::{Turn, Workspace};
use bk_state::{Chat, State};
use bk_talk::tool_kind::tool_kind;
use bk_talk::transcript::set_raw_segment_text;
use notify::{RecursiveMode, Watcher as _};
use parking_lot::Mutex;

use crate::artifact_files::{absolute_file_path, file_details};
use crate::artifacts::{Artifacts, Ctx, Record};
use crate::path_detector::find_path_spans;
use crate::seams::Seams;
use crate::{fancy_pattern, pattern};

/// Only macOS and Windows watch a folder tree natively. Elsewhere the whole tree would be walked, each
/// folder with a blocking read, every time a watch starts, so only the scan at the end of a command is used.
pub const NATIVE_RECURSIVE_WATCH: bool = cfg!(any(target_os = "macos", target_os = "windows"));

/// The most files one shell command is credited with. Writes by tools and attachments are never capped.
const MAX_SHELL_OUTPUTS: usize = 128;
/// How long after a command ends a late notification still counts.
const UNWATCH_AFTER: Duration = Duration::from_millis(1500);

/// Raised when the rule for which `MEDIA:` files are a bot's own widens, so old messages are read once more.
/// 2: loosely written attachments in the bot's own folder count. 3: a picture, sound or video counts
/// wherever it is. 4: bare MEDIA: lines with spaces resolve to the end of the line. 5: in the owner's
/// own chat any file counts wherever it is.
const MEDIA_PASS: i64 = 5;

pattern!(FENCE, r"^\s*(```|~~~)");
pattern!(BACKTICKED, r"(?i)`\s*MEDIA:\s?([^`\n]+?)\s*`");
pattern!(LABELLED, r"(?i)^(\s*(?:[-*+]|\d+[.)]|>)?\s*)(\*\*|__)?(media):(\*\*|__)?([ ]?)([^\n]+)$");
pattern!(ANYWHERE, r#"(^|[\s([{<"'“‘])MEDIA:([ ]?)(?:"([^"\n]+)"|'([^'\n]+)'|`([^`\n]+)`|([^\s`"']+))"#);
pattern!(LOWERCASE, r#"(?i)^(\s*(?:[-*+]|\d+[.)]|>)?\s*)(\*\*|__)?media:(\*\*|__)?[ ]?(?:"([^"\n]+)"|'([^'\n]+)'|`([^`\n]+)`|([^\s`"']+))"#);
pattern!(MARKDOWN_IMAGE, r#"!\[[^\]\n]*\]\((?:<([^>\n]+)>|([^)\n]+?))(?:\s+"[^"]*")?\)"#);
pattern!(TRAILING_PUNCTUATION, r"[.,;:!?)\]}>]+$");
pattern!(DRIVE_LETTER, r"^[A-Za-z]:[\\/]");
pattern!(WRITE_TOOL_NAME, r"(?i)^(multiedit|edit_file|writefile|create_directory|mkdir|notebookedit)$");
pattern!(MENTIONS_MEDIA, r"(?i)media:|!\[");
fancy_pattern!(PATCH_PATH, r"(?<![^\n\r\u{2028}\u{2029}])\*\*\* (?:Add File|Update File|Move to): ([^\n\r\u{2028}\u{2029}]+)");

/// Whether `path` is `root` or below it, by the names alone.
pub(crate) fn contained(root: &Path, path: &Path) -> bool {
    path.starts_with(root)
}

/// `path.resolve(folder, name)`: the steps `.` and `..` of a relative name taken out.
fn resolve_in(folder: &Path, name: &str) -> PathBuf {
    let mut out = folder.to_path_buf();
    for part in name.split(std::path::is_separator).filter(|part| !part.is_empty() && *part != ".") {
        if part == ".." {
            out.pop();
        } else {
            out.push(part);
        }
    }
    out
}

/// The file a written attachment names: a full path, or a name in the bot's own folder ("chart.png",
/// where its tools write by default). Only a file that is there counts. Gives the path as it is to be
/// written and what followed it.
fn media_file(raw: &str, folder: &Path) -> Option<(String, String)> {
    let name = TRAILING_PUNCTUATION.replace(raw, "").into_owned();
    if name.is_empty() || name.contains("://") {
        return None;
    }
    let relative = !Path::new(&name).has_root() && !name.starts_with('~') && !DRIVE_LETTER.is_match(&name);
    let path = if relative { resolve_in(folder, &name).to_string_lossy().into_owned() } else { name.clone() };
    if relative && !contained(folder, Path::new(&path)) {
        return None;
    }
    let found = file_details(&path)?;
    (!found.is_folder()).then(|| (if relative { path } else { name.clone() }, raw[name.len()..].to_owned()))
}

fn capture<'a>(caps: &'a regex::Captures, at: usize) -> Option<&'a str> {
    caps.get(at).map(|found| found.as_str())
}

/// The way a model writes an attachment that the apps would not show, written the one way they do
/// ("MEDIA: /full/path"), only where the file is there: a relative path, the whole line in backticks, a
/// bold or lowercase label, a Markdown image of a file here. Code blocks are left alone.
pub fn normalize_media(text: &str, folder: &Path) -> String {
    let mut fenced = false;
    let lines: Vec<String> = text
        .split('\n')
        .map(|line| {
            if FENCE.is_match(line) {
                fenced = !fenced;
                return line.to_owned();
            }
            if fenced {
                return line.to_owned();
            }
            let mut out = BACKTICKED
                .replace_all(line, |caps: &regex::Captures| match media_file(&caps[1], folder) {
                    Some((path, rest)) => format!("MEDIA: {path}{rest}"),
                    None => caps[0].to_owned(),
                })
                .into_owned();
            // A bare MEDIA: on a line (after a list or quote mark, a bold or lowercase label): the whole
            // rest of the line is tried as one path, so folders with spaces in their names work.
            out = LABELLED
                .replace(&out, |caps: &regex::Captures| {
                    let whole = caps[0].to_owned();
                    let (lead, open, label, close, space, rest) =
                        (&caps[1], capture(caps, 2).unwrap_or(""), &caps[3], capture(caps, 4).unwrap_or(""), capture(caps, 5).unwrap_or(""), &caps[6]);
                    if open != close {
                        return whole;
                    }
                    let separator = if !open.is_empty() || label != "MEDIA" || space.is_empty() { " " } else { space };
                    let trimmed = js::trim_end(rest);
                    if let Some(quoted) = quoted_rest(trimmed) {
                        let (quote, inner, after) = quoted;
                        return match media_file(&inner, folder) {
                            Some((path, rest)) => format!("{lead}MEDIA:{separator}{quote}{path}{quote}{rest}{after}"),
                            None => whole,
                        };
                    }
                    match media_file(trimmed, folder) {
                        Some((path, rest)) => format!("{lead}MEDIA:{separator}{path}{rest}"),
                        None => whole,
                    }
                })
                .into_owned();
            // "MEDIA:" anywhere in a line, in quotes or as one word.
            out = ANYWHERE
                .replace_all(&out, |caps: &regex::Captures| {
                    let before = &caps[1];
                    let space = capture(caps, 2).unwrap_or("");
                    let (quote, raw) = quoted_group(caps, 3);
                    match media_file(raw, folder) {
                        Some((path, rest)) => format!("{before}MEDIA:{}{quote}{path}{quote}{rest}", if space.is_empty() { " " } else { space }),
                        None => caps[0].to_owned(),
                    }
                })
                .into_owned();
            out = LOWERCASE
                .replace(&out, |caps: &regex::Captures| {
                    let (lead, open, close) = (&caps[1], capture(caps, 2).unwrap_or(""), capture(caps, 3).unwrap_or(""));
                    let whole = caps[0].to_owned();
                    if open != close || (open.is_empty() && whole.get(lead.len()..lead.len() + 6) == Some("MEDIA:")) {
                        return whole;
                    }
                    let (quote, raw) = quoted_group(caps, 4);
                    match media_file(raw, folder) {
                        Some((path, rest)) => format!("{lead}MEDIA: {quote}{path}{quote}{rest}"),
                        None => whole,
                    }
                })
                .into_owned();
            MARKDOWN_IMAGE
                .replace_all(&out, |caps: &regex::Captures| {
                    let raw = js::trim(capture(caps, 1).or_else(|| capture(caps, 2)).unwrap_or(""));
                    match media_file(raw, folder) {
                        Some((path, _)) => format!("MEDIA: {path}"),
                        None => caps[0].to_owned(),
                    }
                })
                .into_owned()
        })
        .collect();
    lines.join("\n")
}

/// `^([`"'])([^\n]+)\1(.*)$` on a text: the quote, the inside and what follows.
fn quoted_rest(text: &str) -> Option<(String, String, String)> {
    let chars: Vec<char> = text.chars().collect();
    let quote = *chars.first()?;
    if !['`', '"', '\''].contains(&quote) {
        return None;
    }
    // `^([`"'])([^\n]+)\1(.*)$`: the inside runs to the last closing quote on the line.
    let body = &chars[1..];
    let end = body.iter().rposition(|c| *c == quote)?;
    if end == 0 || body[..end].contains(&'\n') || body[end + 1..].contains(&'\n') {
        return None;
    }
    Some((quote.to_string(), body[..end].iter().collect(), body[end + 1..].iter().collect()))
}

/// The quote of a group of four alternatives (double, single, back-tick, bare) and its text.
fn quoted_group<'a>(caps: &'a regex::Captures, first: usize) -> (&'static str, &'a str) {
    for (offset, quote) in ['"', '\'', '`'].into_iter().enumerate() {
        if let Some(found) = caps.get(first + offset) {
            return (
                match quote {
                    '"' => "\"",
                    '\'' => "'",
                    _ => "`",
                },
                found.as_str(),
            );
        }
    }
    ("", capture(caps, first + 3).unwrap_or(""))
}

/// The files a write or edit tool names, from its arguments: the only evidence that a file was made.
/// A read tool's arguments, and prose in output, never count.
pub fn destinations(name: &str, args: &Value) -> Vec<String> {
    let kind = tool_kind(name);
    if !matches!(kind, Some("write" | "edit")) && !WRITE_TOOL_NAME.is_match(name) {
        return Vec::new();
    }
    if matches!(args.text("command"), Some("view" | "undo_edit")) {
        return Vec::new();
    }
    let mut paths: Vec<Value> = ["path", "file_path", "filePath", "filename", "destination", "notebook_path"].iter().map(|key| args.at(key).clone()).collect();
    for change in args.list("changes") {
        if change.text("kind") != Some("delete") {
            paths.push(change.at("path").clone());
        }
    }
    let patch = match args {
        Value::String(text) => Some(text.as_str()),
        _ => ["patchText", "patch", "input"].iter().find_map(|key| args.get(key).filter(|value| !value.is_null())).and_then(Value::as_str),
    };
    if let Some(patch) = patch {
        for found in PATCH_PATH.captures_iter(patch).flatten() {
            if let Some(path) = found.get(1) {
                paths.push(json!(js::trim_end(path.as_str())));
            }
        }
    }
    let mut seen = HashSet::new();
    paths.iter().filter_map(Value::as_str).filter(|path| !path.is_empty()).filter(|path| seen.insert(path.to_string())).map(str::to_owned).collect()
}

// ── shell jobs ──────────────────────────────────────────────────────────────────────────────────

type Publish = Arc<dyn Fn(&str) + Send + Sync>;

/// What a tool call that may make files is doing.
struct Job {
    folder: String,
    run_id: String,
    started: i64,
    shell: bool,
    paths: Vec<String>,
    scoped: bool,
    finished: AtomicI64,
    overlap: AtomicBool,
    inner: Mutex<JobInner>,
}

#[derive(Default)]
struct JobInner {
    outputs: Vec<String>,
    unwatch: Option<Arc<dyn Fn() + Send + Sync>>,
    publish: Option<Publish>,
}

impl Job {
    fn finished(&self) -> Option<i64> {
        Some(self.finished.load(Ordering::SeqCst)).filter(|at| *at != 0)
    }
    fn add_output(&self, path: &str) -> bool {
        let mut inner = self.inner.lock();
        if inner.outputs.len() >= MAX_SHELL_OUTPUTS || inner.outputs.iter().any(|held| held == path) {
            return false;
        }
        inner.outputs.push(path.to_owned());
        true
    }
}

/// A folder under watch and the commands that run in it.
struct Group {
    jobs: Vec<Arc<Job>>,
    /// Held so the watch lasts as long as the group; dropping it stops the watch.
    _watcher: Option<notify::RecommendedWatcher>,
}

type Groups = Arc<Mutex<HashMap<String, Group>>>;

/// The writes of the working tree a shell command made, found when it ends: some hosts coalesce or
/// omit notifications. The work is bounded: 5000 entries or 25 ms.
fn recent_writes(job: &Job) {
    let Some(root) = file_details(&job.folder).filter(|root| root.is_folder()) else { return };
    let finished = job.finished().unwrap_or(0);
    let mut queue = vec![PathBuf::from(&root.path)];
    let mut remaining = 5000;
    let until = Instant::now() + Duration::from_millis(25);
    let mut at = 0;
    while at < queue.len() && remaining > 0 {
        let directory = queue[at].clone();
        at += 1;
        let Ok(entries) = std::fs::read_dir(&directory) else { continue };
        for entry in entries.flatten() {
            if remaining == 0 {
                break;
            }
            if job.inner.lock().outputs.len() >= MAX_SHELL_OUTPUTS || Instant::now() >= until {
                return;
            }
            remaining -= 1;
            let path = directory.join(entry.file_name());
            let Ok(kind) = entry.file_type() else { continue };
            if kind.is_dir() {
                let name = entry.file_name();
                if name != ".git" && name != "node_modules" {
                    queue.push(path);
                }
            } else if kind.is_file()
                && let Ok(meta) = bk_base::os::lstat(&path)
            {
                let ctime = meta.ctime() as f64 * 1000.0 + meta.ctime_nsec() as f64 / 1e6;
                if ctime >= job.started as f64 && (ctime.floor() as i64) <= finished {
                    job.add_output(&path.to_string_lossy());
                }
            }
        }
    }
}

// ── the events ──────────────────────────────────────────────────────────────────────────────────

/// What makes the index: messages, tools and shell commands.
pub struct ArtifactEvents {
    artifacts: Arc<Artifacts>,
    seams: Seams,
    counts: Mutex<HashMap<String, usize>>,
    pending: Mutex<HashMap<String, Arc<Job>>>,
    watchers: Groups,
}

/// A message that was read: its new text, and the files to keep.
struct Planned {
    index: usize,
    text: Option<String>,
    raw_first: bool,
}

impl ArtifactEvents {
    /// Events for this index.
    pub fn new(artifacts: Arc<Artifacts>, seams: Seams) -> Self {
        Self { artifacts, seams, counts: Mutex::new(HashMap::new()), pending: Mutex::new(HashMap::new()), watchers: Arc::default() }
    }

    /// The folder a bot saves what it makes for this chat in.
    pub fn folder(&self, ws: &Workspace, state: &State, chat: &Chat, bot: &str) -> PathBuf {
        bk_core::rules::folder_for(state, chat).unwrap_or_else(|| ws.dir().join("files").join(bot))
    }

    /// The folders that are a bot's own in one chat: its project folder (or its files folder), and the
    /// folder the model's runtime gives that chat's session for its files. Nothing else on the computer is.
    pub fn roots(&self, ws: &Workspace, state: &State, chat: &Chat, bot: &str) -> Vec<String> {
        let own = chat.session_id.clone().unwrap_or_else(|| chat.id.clone());
        let sessions = [own.clone(), bk_talk::groups::member_session_id(chat, bot), format!("{own}-team-{bot}")];
        let mut folders = vec![self.folder(ws, state, chat, bot)];
        if let Some(provider) = &self.seams.session_folders {
            folders.extend(sessions.iter().flat_map(|session| provider.folders(ws, session)));
        }
        folders.iter().filter_map(|folder| file_details(&folder.to_string_lossy())).filter(|found| found.is_folder()).map(|found| found.path).collect()
    }

    /// The first start of a workspace: what was said and done before there was an index is read. After an
    /// update that widened the rule for `MEDIA:` lines, once more over what was said.
    pub fn restore(&self, ws: &Arc<Workspace>) {
        let indexed = self.artifacts.was_indexed();
        {
            let mut state = ws.write();
            let again = state.key("mediaPass").as_i64() != Some(MEDIA_PASS);
            if indexed {
                let mut counts = self.counts.lock();
                for chat in state.chats() {
                    counts.insert(chat.id.clone(), if again { 0 } else { chat.messages.len() });
                }
            }
            if !indexed || again {
                if !indexed {
                    *state.key_mut("mediaPass") = json!(MEDIA_PASS);
                    self.history(ws, &state);
                }
                let ids: Vec<String> = state.chats().iter().map(|chat| chat.id.clone()).collect();
                for id in ids {
                    self.messages(ws, &mut state, &id);
                }
            }
            if state.key("mediaPass").as_i64() != Some(MEDIA_PASS) {
                *state.key_mut("mediaPass") = json!(MEDIA_PASS);
            }
        }
        self.artifacts.flush(ws);
    }

    /// Reads the messages of one chat that were not read yet: attachments and `MEDIA:` files are kept
    /// and loose lines are written the one way. An interim message still being written is read again
    /// when its turn ends.
    pub fn messages(&self, ws: &Workspace, state: &mut State, chat_id: &str) {
        let Some(chat) = state.chat(chat_id) else { return };
        let total = chat.messages.len();
        let start = self.counts.lock().get(chat_id).copied().filter(|start| *start <= total).unwrap_or(0);
        // A chat a member started is theirs; the owner's has no creator or names the owner.
        let owner_chat = chat.created_by.as_deref().is_none_or(|by| by.is_empty() || by == "owner");
        let mut done = total;
        let mut plan: Vec<Planned> = Vec::new();
        let mut attach: Vec<(String, String)> = Vec::new();
        let cx = Ctx { ws, state };
        for (index, message) in chat.messages.scan_from(start) {
            let assistant = message.role == "assistant";
            let writing = message.interim == Some(true)
                && assistant
                && message.run_id.as_deref().is_some_and(|run| state.run(run).is_some_and(|candidate| candidate.status == "Working"));
            if writing {
                done = done.min(index);
            }
            if message.attachments.as_ref().is_none_or(Vec::is_empty) && !(assistant && MENTIONS_MEDIA.is_match(message.words())) {
                continue;
            }
            let bots: Vec<String> = match &message.bot_id {
                Some(bot) => vec![bot.clone()],
                None if message.role == "user" => chat.bot_ids.clone().unwrap_or_else(|| vec![chat.bot_id.clone()]),
                None => vec![chat.bot_id.clone()],
            };
            let project = chat.extra.truthy("projectChat").then(|| chat.project_id.clone()).flatten().filter(|id| !id.is_empty());
            let project_bot = project.as_ref().map(|_| {
                message
                    .extra
                    .at("agent")
                    .text("botId")
                    .map(str::to_owned)
                    .or_else(|| message.bot_id.clone())
                    .or_else(|| bots.first().cloned())
                    .unwrap_or_default()
            });
            let mut text = message.text.clone().unwrap_or_default();
            if assistant && !text.is_empty() && MENTIONS_MEDIA.is_match(&text) {
                let normalized = normalize_media(&text, &self.folder(ws, state, chat, bots.first().map_or("", String::as_str)));
                if normalized != text {
                    plan.push(Planned { index, text: Some(normalized.clone()), raw_first: writing });
                    text = normalized;
                }
            }
            for bot in &bots {
                let time =
                    message.time.or_else(|| message.run_id.as_deref().and_then(|run| state.run(run)).map(|run| run.time)).or(Some(chat.time)).unwrap_or(0);
                let mut record =
                    Record { bot_id: bot.clone(), chat_id: Some(chat.id.clone()), message_index: Some(index as i64), time: Some(time), ..Record::default() };
                let mut keep = |recorded: Option<Value>| {
                    if let (Some(recorded), Some(project), Some(project_bot)) = (recorded, &project, &project_bot)
                        && project_bot == bot
                        && let Some(id) = recorded.text("id")
                    {
                        attach.push((project.clone(), id.to_owned()));
                    }
                };
                for file in message.attachments.iter().flatten() {
                    let Some(path) = file.text("path") else { continue };
                    record.source = if message.role == "user" { "upload" } else { "media" }.to_owned();
                    keep(self.artifacts.record(&cx, path, &record));
                }
                if !assistant || !text.contains("MEDIA:") {
                    continue;
                }
                let roots = self.roots(ws, state, chat, bot);
                record.source = "media".to_owned();
                for span in find_path_spans(&text) {
                    if !span.media {
                        continue;
                    }
                    let Some(file) = file_details(&span.path) else { continue };
                    // In the owner's own chat any file a bot sends shows wherever it is. In a chat a
                    // member started it must be in the bot's own folders for this chat, or already
                    // a file of this bot, so a member can't have a bot show any file of the host.
                    let own = owner_chat
                        || roots.iter().any(|root| contained(Path::new(root), Path::new(&file.path)))
                        || self.artifacts.has_row_for(&file.path, bot, &file.identity);
                    if !file.is_folder() && own {
                        keep(self.artifacts.record(&cx, &file.path, &record));
                    }
                }
            }
        }
        for planned in plan {
            let Some(text) = planned.text else { continue };
            if planned.raw_first
                && let Some(turn) = ws.active.get(chat_id)
                && let Some(old) = state.chat(chat_id).and_then(|chat| chat.messages.get(planned.index)).and_then(|message| message.text.clone())
            {
                set_raw_segment_text(&mut turn.state().live, planned.index, &old);
            }
            if let Some(message) = state.chat_mut(chat_id).and_then(|chat| chat.messages.get_mut(planned.index)) {
                message.text = Some(text);
            }
        }
        if let Some(files) = &self.seams.project_files {
            for (project, artifact) in attach {
                files.add_artifact(state, &project, &artifact);
            }
        }
        self.counts.lock().insert(chat_id.to_owned(), done);
    }

    /// Finds the outputs of the structured writes of old workspaces, from their runs' steps.
    fn history(&self, ws: &Workspace, state: &State) {
        let cx = Ctx { ws, state };
        for run in state.runs() {
            let Some(chat) = state.chat(&run.chat_id) else { continue };
            for (_, step) in run.steps.scan_from(0) {
                if step.status.as_deref() != Some("Done") {
                    continue;
                }
                let Some(input) = step.input.as_deref().filter(|input| !input.is_empty()) else { continue };
                let Ok(args) = serde_json::from_str::<Value>(input) else { continue };
                let bot = step.extra.filled("botId").map(str::to_owned).unwrap_or_else(|| chat.bot_id.clone());
                let folder = self.folder(ws, state, chat, &bot);
                for path in destinations(step.name.as_deref().unwrap_or(""), &args) {
                    record_output(&self.artifacts, &cx, chat, &bot, &run.id, &folder, &path, step.finished.unwrap_or(run.time), true);
                }
            }
        }
    }

    /// Watches the working folder of a shell command while it runs. Commands that overlap in one folder
    /// can't be told apart: neither is credited with what appears.
    fn watch_shell(&self, job: &Arc<Job>) {
        let Some(root) = file_details(&job.folder).map(|details| details.path) else { return };
        let mut groups = self.watchers.lock();
        if !groups.contains_key(&root) {
            let watcher = if NATIVE_RECURSIVE_WATCH {
                let (groups_again, base) = (self.watchers.clone(), root.clone());
                let handler = move |event: notify::Result<notify::Event>| {
                    let Ok(event) = event else { return };
                    for path in event.paths {
                        changed(&groups_again, &base, &path);
                    }
                };
                let Ok(mut watcher) = notify::recommended_watcher(handler) else { return };
                if watcher.watch(Path::new(&root), RecursiveMode::Recursive).is_err() {
                    return;
                }
                Some(watcher)
            } else {
                None
            };
            groups.insert(root.clone(), Group { jobs: Vec::new(), _watcher: watcher });
        }
        let Some(group) = groups.get_mut(&root) else { return };
        for active in &group.jobs {
            if active.finished().is_none() {
                active.overlap.store(true, Ordering::SeqCst);
                job.overlap.store(true, Ordering::SeqCst);
            }
        }
        group.jobs.push(job.clone());
        let (groups_again, mine, key) = (self.watchers.clone(), Arc::downgrade(job), root);
        job.inner.lock().unwatch = Some(Arc::new(move || {
            let mut groups = groups_again.lock();
            if let Some(group) = groups.get_mut(&key) {
                group.jobs.retain(|held| mine.upgrade().is_none_or(|job| !Arc::ptr_eq(held, &job)));
                if group.jobs.is_empty() {
                    groups.remove(&key);
                }
            }
        }));
    }

    /// A tool of a turn started or ended. Write and edit tools name what they made; a shell command's
    /// outputs are what appeared in its folder while it ran.
    pub fn tool(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, bot: &str, event: &Value) {
        let kind = event.text("type").unwrap_or("");
        let data = event.at("data");
        let Some(call) = data.get("toolCallId").filter(|call| bk_base::json::truthy(call)) else { return };
        if !["tool.execution_start", "tool.execution_complete"].contains(&kind) {
            return;
        }
        let key = js::stringify(&json!([turn.run_id, bot, turn.child_id, call]));
        if kind == "tool.execution_start" {
            if self.pending.lock().contains_key(&key) {
                return;
            }
            let name = data.filled("mcpToolName").or_else(|| data.text("toolName")).unwrap_or("");
            let shell = !data.truthy("mcpServerName") && tool_kind(name) == Some("command");
            let paths = destinations(name, data.at("arguments"));
            if paths.is_empty() && !shell {
                return;
            }
            let folder = {
                let state = ws.read();
                match state.chat(&turn.chat_id) {
                    Some(chat) => self.folder(ws, &state, chat, bot),
                    None => return,
                }
            };
            let job = Arc::new(Job {
                folder: folder.to_string_lossy().into_owned(),
                run_id: turn.run_id.clone(),
                started: now_ms(),
                shell,
                paths,
                scoped: data.truthy("mcpServerName"),
                finished: AtomicI64::new(0),
                overlap: AtomicBool::new(false),
                inner: Mutex::new(JobInner::default()),
            });
            self.pending.lock().insert(key, job.clone());
            if shell {
                self.watch_shell(&job);
            }
            return;
        }
        let Some(job) = self.pending.lock().remove(&key) else { return };
        let unwatch = || job.inner.lock().unwatch.clone();
        if !data.truthy("success") {
            if let Some(unwatch) = unwatch() {
                unwatch();
            }
            return;
        }
        let at = now_ms();
        job.finished.store(at, Ordering::SeqCst);
        if job.shell && !job.overlap.load(Ordering::SeqCst) {
            recent_writes(&job);
        }
        if let Some(stop) = unwatch() {
            // Notifications can arrive after the provider reports the end. Late ones count only for
            // writes inside the command's own lifetime.
            let (events, ws_again, turn_again, bot_again, job_again) = (self.artifacts.clone(), ws.clone(), turn.clone(), bot.to_owned(), job.clone());
            job.inner.lock().publish = Some(Arc::new(move |path: &str| {
                if file_details(path).is_none_or(|details| details.path != path) {
                    return;
                }
                let before = events.revision();
                {
                    let state = ws_again.read();
                    if let Some(chat) = state.chat(&turn_again.chat_id) {
                        let cx = Ctx { ws: &ws_again, state: &state };
                        record_output(&events, &cx, chat, &bot_again, &turn_again.run_id, Path::new(&job_again.folder), path, at, true);
                    }
                }
                events.flush(&ws_again);
                if events.revision() != before {
                    ws_again.mark("artifacts");
                }
            }));
            crate::timers::later(UNWATCH_AFTER, move || stop());
        }
        {
            let state = ws.read();
            let Some(chat) = state.chat(&turn.chat_id) else { return };
            let cx = Ctx { ws, state: &state };
            let folder = PathBuf::from(&job.folder);
            for path in &job.paths {
                record_output(&self.artifacts, &cx, chat, bot, &turn.run_id, &folder, path, at, job.scoped);
            }
            let outputs = job.inner.lock().outputs.clone();
            for path in outputs {
                if let Some(info) = file_details(&path).filter(|info| !info.is_folder() && info.path == path) {
                    let _ = info;
                    record_output(&self.artifacts, &cx, chat, bot, &turn.run_id, &folder, &path, at, false);
                }
            }
        }
        self.artifacts.flush(ws);
    }

    /// A turn is over: what its tools had not finished is dropped.
    pub fn end(&self, run: &str) {
        let gone: Vec<(String, Arc<Job>)> =
            self.pending.lock().iter().filter(|(_, job)| job.run_id == run).map(|(key, job)| (key.clone(), job.clone())).collect();
        for (key, job) in gone {
            let stop = job.inner.lock().unwatch.clone();
            if let Some(stop) = stop {
                stop();
            }
            self.pending.lock().remove(&key);
        }
    }
}

/// Keeps the file a tool made, when it is inside the folder the bot works in (and, for a tool that gave
/// the path itself, when `scoped` asks for that).
#[allow(clippy::too_many_arguments)]
fn record_output(artifacts: &Artifacts, cx: &Ctx, chat: &Chat, bot: &str, run: &str, folder: &Path, raw: &str, time: i64, scoped: bool) {
    let path = absolute_file_path(raw).or_else(|| (!Path::new(raw).has_root()).then(|| resolve_in(folder, raw)));
    let Some(path) = path else { return };
    let Some(target) = file_details(&path.to_string_lossy()) else { return };
    if scoped || target.is_folder() {
        let Some(root) = file_details(&folder.to_string_lossy()).map(|root| root.path) else { return };
        if !contained(Path::new(&root), Path::new(&target.path)) || (target.is_folder() && root == target.path) {
            return;
        }
    }
    let index = cx.ws.store().prompt_index(chat, run);
    artifacts.record(
        cx,
        &path.to_string_lossy(),
        &Record {
            bot_id: bot.to_owned(),
            chat_id: Some(chat.id.clone()),
            message_index: index.map(|index| index as i64),
            source: "tool".into(),
            time: Some(time),
            ..Record::default()
        },
    );
}

/// A file changed under a watched folder: it is the output of the one command that was running when it
/// was written, if exactly one was.
fn changed(groups: &Groups, root: &str, path: &Path) {
    let Ok(relative) = path.strip_prefix(root) else { return };
    if relative.components().any(|part| part.as_os_str() == ".git" || part.as_os_str() == "node_modules") {
        return;
    }
    let Ok(meta) = bk_base::os::lstat(path) else { return };
    if !meta.is_file() {
        return;
    }
    let modified = meta.mtime() * 1000 + meta.mtime_nsec() / 1_000_000;
    let job = {
        let groups = groups.lock();
        let Some(group) = groups.get(root) else { return };
        let candidates: Vec<&Arc<Job>> =
            group.jobs.iter().filter(|job| job.started <= modified && job.finished().is_none_or(|finished| modified <= finished)).collect();
        if candidates.len() != 1 {
            return;
        }
        candidates[0].clone()
    };
    let text = path.to_string_lossy();
    if !job.add_output(&text) {
        return;
    }
    if job.finished().is_some() {
        let publish = job.inner.lock().publish.clone();
        if let Some(publish) = publish {
            publish(&text);
        }
    }
}

impl bk_core::Artifacts for ArtifactEvents {
    fn said(&self, ws: &Arc<Workspace>, chat: &str) {
        {
            let mut state = ws.write();
            self.messages(ws, &mut state, chat);
        }
        self.artifacts.flush(ws);
    }

    fn tool(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, bot: &str, event: &Value) {
        ArtifactEvents::tool(self, ws, turn, bot, event);
    }

    fn turn_over(&self, run: &str) {
        self.end(run);
    }

    fn folder(&self, ws: &Workspace, state: &State, chat: &Chat, bot: &str) -> PathBuf {
        ArtifactEvents::folder(self, ws, state, chat, bot)
    }
}
