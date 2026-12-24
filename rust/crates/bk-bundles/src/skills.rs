//! The custom skills of a workspace as a bundle carries them, and the switches that say which bot
//! may use which. Follows `listCustomSkillDirs`, `readSkillFiles`, `writeImportedSkill` and their
//! helpers in `node-convert.mjs`.

use std::{
    fs,
    path::{Path, PathBuf},
};

use base64::{Engine, engine::general_purpose::STANDARD};
use bk_base::{Json, Result, Value, js, json, refuse};
use bk_convert::text::{canonical_json, locale_compare, sha256_hex};
use bk_plugins::install_bots::{Who, assign_install, grant_shared_skill, shared_skill_off};
use bk_state::State;

use crate::fsx::{io, is_plain_file, mkdirs, sorted_entries};

/// What one skill may weigh: a file, and all its files.
const FILE_MAX: u64 = 512 * 1024;
const TOTAL_MAX: u64 = 2 * 1024 * 1024;

/// The name a `SKILL.md` declares, or the folder's when it declares none.
pub fn declared_skill_name(content: &str, directory: &str) -> String {
    let parsed = bk_plugins::skill_format::parse_skill(js::head(content, 60_000), Some(directory));
    parsed.text("name").unwrap_or_default().to_owned()
}

fn custom_skill_name(dir: &Path) -> Option<String> {
    let file = dir.join("SKILL.md");
    if !is_plain_file(&file) {
        return None;
    }
    let base = dir.file_name()?.to_string_lossy().into_owned();
    let name = declared_skill_name(&crate::fsx::read_text(&file).ok()?, &base);
    (!name.is_empty()).then_some(name)
}

/// The skills Botkins keeps in `<data>/skills`: the name each declares and its folder.
pub fn list_custom_skill_dirs(ws_dir: &Path) -> Vec<(String, PathBuf)> {
    let skills = ws_dir.join("skills");
    let mut out = Vec::new();
    for entry in sorted_entries(&skills) {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !entry.file_type().is_ok_and(|kind| kind.is_dir()) || name.starts_with('.') {
            continue;
        }
        let full = skills.join(&name);
        if let Some(declared) = custom_skill_name(&full) {
            out.push((declared, full));
        }
    }
    out
}

/// One file of a skill: its path below the skill's folder and its bytes.
pub struct SkillFile {
    pub rel_path: String,
    pub bytes: Vec<u8>,
}

/// The files of a skill, in name order: no hidden files, no links, none over 512 KiB, 2 MiB in all.
pub fn read_skill_files(skill_dir: &Path) -> Result<Vec<SkillFile>> {
    let root = bk_base::os::realpath(skill_dir).map_err(io)?;
    let mut files = Vec::new();
    let mut total = 0u64;
    walk(&root, &root, &mut total, &mut files)?;
    Ok(files)
}

fn walk(root: &Path, dir: &Path, total: &mut u64, files: &mut Vec<SkillFile>) -> Result<()> {
    for entry in sorted_entries(dir) {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        let full = dir.join(&name);
        let Ok(kind) = entry.file_type() else { continue };
        if kind.is_symlink() {
            continue;
        }
        if kind.is_dir() {
            walk(root, &full, total, files)?;
        } else if kind.is_file() {
            let size = fs::metadata(&full).map_err(io)?.len();
            if size > FILE_MAX || *total + size > TOTAL_MAX {
                continue;
            }
            let real = bk_base::os::realpath(&full).map_err(io)?;
            let Some(rel) = crate::fsx::below(root, &real).filter(|rel| !rel.is_empty()) else { continue };
            let bytes = fs::read(&real).map_err(io)?;
            *total += bytes.len() as u64;
            files.push(SkillFile { rel_path: rel, bytes });
        }
    }
    Ok(())
}

/// The files as a bundle names them: `{ relPath, contentBase64 }`.
pub fn files_json(files: &[SkillFile]) -> Vec<Value> {
    files.iter().map(|file| json!({ "relPath": file.rel_path, "contentBase64": STANDARD.encode(&file.bytes) })).collect()
}

/// A skill's files by checksum, to tell whether two copies are the same.
pub fn file_manifest(files: &[Value]) -> String {
    let mut rows: Vec<Value> =
        files.iter().map(|file| json!({ "relPath": file.at("relPath").clone(), "sha256": sha256_hex(js::string(file.at("contentBase64"))) })).collect();
    rows.sort_by(|a, b| locale_compare(&js::string(a.at("relPath")), &js::string(b.at("relPath"))));
    canonical_json(&Value::Array(rows))
}

/// The switches that say which bot has which skill, as a document the plugins' helpers work on.
/// `commit` writes back what they changed.
pub struct Switches {
    doc: Value,
}

/// The fields of a bot the switches change.
const OWN: [&str; 2] = ["skillsOff", "mcpOff"];

impl Switches {
    pub fn of(state: &State) -> Self {
        let bots: Vec<Value> = state.bots().iter().filter_map(|bot| serde_json::to_value(bot).ok()).collect();
        Self { doc: json!({ "bots": bots, "newBotOff": state.key("newBotOff").clone() }) }
    }

    /// Whether the bot has the shared skill switched off.
    pub fn is_off(&mut self, bot: &str, name: &str) -> bool {
        shared_skill_off(&mut self.doc, Who::Bot(bot), name)
    }

    /// Lets the bot use a shared copy that is there, changing no one else.
    pub fn grant(&mut self, bot: &str, name: &str) {
        grant_shared_skill(&mut self.doc, bot, name);
    }

    /// A new skill is for this bot alone.
    pub fn assign_to(&mut self, bot: &str, name: &str) {
        assign_install(&mut self.doc, "skillsOff", &[name.to_owned()], &json!([bot]), false);
    }

    /// Writes what changed back to the state, and only that.
    pub fn commit(&self, state: &mut State) {
        let defaults = self.doc.at("newBotOff");
        if defaults.is_object() && state.key("newBotOff") != defaults {
            *state.key_mut("newBotOff") = defaults.clone();
        }
        for row in self.doc.list("bots") {
            let Some(id) = row.text("id") else { continue };
            let Some(bot) = state.bot(id) else { continue };
            if !OWN.iter().any(|key| bot.extra.get(*key) != row.get(*key)) {
                continue;
            }
            if let Some(bot) = state.bot_mut(id) {
                for key in OWN {
                    match row.get(key) {
                        Some(value) => {
                            bot.extra.insert(key.to_owned(), value.clone());
                        }
                        None => {
                            bot.extra.shift_remove(key);
                        }
                    }
                }
            }
        }
    }
}

/// Where a skill written on this computer is, by the name it declares.
pub type SkillPaths = std::collections::HashMap<String, PathBuf>;

/// Whether a name may be a folder of Botkins' own skills.
fn is_folder_name(name: &str) -> bool {
    let mut chars = name.chars();
    let first_ok = chars.next().is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit());
    first_ok && name.len() <= 64 && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// What `write_imported_skill` did.
pub enum Written {
    /// The name or the files were not a skill's: it is left out.
    Skipped,
    /// The skill is there for the bot, new or the same as one already there.
    Granted,
}

/// Puts a transferred skill in `<data>/skills` for the bot. A copy that is already there must be the same bytes. A folder that was
/// made is told to `created`, so a failed import can take it away again.
pub fn write_imported_skill(
    ws_dir: &Path,
    skill: &Value,
    bot: &str,
    paths: &mut SkillPaths,
    switches: &mut Switches,
    created: &mut dyn FnMut(&Path),
) -> Result<Written> {
    let Some(skill_name) = skill.text("name").filter(|name| is_folder_name(name)) else { return Ok(Written::Skipped) };
    let base = ws_dir.join("skills");
    mkdirs(&base)?;
    let dir = base.join(skill_name);
    let files = skill.list("files");
    let Some(manifest) = files.iter().find(|file| file.text("relPath") == Some("SKILL.md")) else {
        refuse!("The transferred skill is missing its SKILL.md file.");
    };
    let content = String::from_utf8_lossy(&bk_convert::receive::decode_base64(manifest.text("contentBase64").unwrap_or_default())).into_owned();
    let name = declared_skill_name(&content, skill_name);
    if name.is_empty() {
        refuse!("The transferred skill has no name.");
    }
    // Switches use the declared name, not the folder. Another folder can own that name.
    if paths.get(&name).is_some_and(|held| *held != dir) {
        refuse!("The destination already has a skill named {name} in another folder. Resolve the conflict before moving this bot.");
    }
    if dir.exists() {
        // An earlier bot in this move may have installed the same shared copy.
        bk_spaces::goal_workspaces::assert_no_symlinks_in_data(ws_dir, &dir)?;
        let held = files_json(&read_skill_files(&dir)?);
        if file_manifest(&held) != file_manifest(files) {
            refuse!("The destination has a different copy of {skill_name}. Resolve the skill conflict before moving this bot.");
        }
        switches.grant(bot, &name);
        return Ok(Written::Granted);
    }
    created(&dir);
    mkdirs(&dir)?;
    let root = bk_base::os::realpath(&dir).map_err(io)?;
    for file in files {
        let Some(rel) = file.text("relPath").filter(|rel| !rel.is_empty() && !rel.contains("..") && !rel.starts_with('/')) else { continue };
        let dest = bk_convert::text::normalize_path(&root.join(rel));
        if !dest.starts_with(&root) {
            continue;
        }
        if let Some(parent) = dest.parent() {
            mkdirs(parent)?;
        }
        fs::write(&dest, bk_convert::receive::decode_base64(file.text("contentBase64").unwrap_or_default())).map_err(io)?;
        crate::fsx::chmod(&dest, 0o600);
    }
    paths.insert(name.clone(), dir);
    switches.assign_to(bot, &name);
    Ok(Written::Granted)
}
