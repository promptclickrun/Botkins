//! The keeper of the skills: where they are, what it is told, and the list of every skill that is visible.
//!
//! Follows the constructor and the shared half of `Integrations` in `desktop/desktop/integrations.mjs`. The JavaScript changes the one `state`
//! in place, and reads folders as it goes. Here the state is held for moments only: a change is made on a [`Sheet`], a copy of the parts of the
//! state that skills use, with the state free, and what differs is written back when it is done. What a turn asks of the disk is answered from
//! the [`Catalog`](crate::catalog::Catalog), which the keeper keeps up to date after its own edits and on a thread of its own.

use std::{
    collections::{BTreeMap, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, Weak},
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, json};
use bk_core::Workspace;
use bk_plugins::{
    install_bots::assign_install,
    script_commands::{SCRIPT_FILE, SCRIPT_KIND, hash_script},
    util::{locale_compare, sha256_hex, system_join},
};
use bk_state::State;
use parking_lot::{Condvar, Mutex};

use crate::{
    catalog::{Catalog, Read},
    disk::{self, is_link, lstat},
    sheet::{Sheet, strings},
};

/// The built-in skill that teaches a bot the `botkins` command. It is only offered where a bot's shell can run that command.
pub const COMMAND_SKILL: &str = "use-botkins";
/// What the command-line skill says on a host without the command.
const NO_COMMAND: &str = "Needs the botkins command line on this host.";

/// What the keeper tells the rest of the host, and asks of it. Each has the answer of a host that has none of these.
pub trait Neighbours: Send + Sync {
    /// The skills or servers changed: menus are built per session, and a warm session keeps the old ones (`ws.clearCatalogs`).
    fn changed(&self) {}
    /// Closes the sessions of a bot, now or when each is idle (`ws.releaseBotSessions`).
    fn release_bot_sessions(&self, _bot: &str, _busy: bool) {}
    /// Marks what the sessions of this bot began with as out of date (`ws.sessionPrompts.staleWhere`).
    fn stale_prompts_of(&self, _bot: &str) {}
    /// Whether a bot's shell of this process can run `botkins` (`reachable()` of `terminal/reach.mjs`).
    fn reachable(&self) -> bool {
        let env: BTreeMap<String, String> = std::env::vars().collect();
        bk_service::reach::reachable(&env)
    }
}

/// A host that is told nothing.
pub struct Alone;

impl Neighbours for Alone {}

/// How the keeper is made.
pub struct Options {
    /// Where the skills that ship with the app may be, in the order they are looked at: the first folder that is there is used.
    pub bundled: Vec<PathBuf>,
    pub neighbours: Arc<dyn Neighbours>,
    /// The tool servers, for the part of `setBotIntegrations` that is theirs.
    pub mcp: Option<Arc<bk_mcp::integrations::Integrations>>,
}

impl Default for Options {
    fn default() -> Self {
        Self { bundled: default_bundled_places(), neighbours: Arc::new(Alone), mcp: None }
    }
}

/// Where the skills that ship with the app are: `BOTKINS_BUNDLED_SKILLS`, else among what ships with it.
pub fn default_bundled_places() -> Vec<PathBuf> {
    let chosen = std::env::var_os("BOTKINS_BUNDLED_SKILLS").filter(|chosen| !chosen.is_empty()).map(PathBuf::from);
    chosen.into_iter().chain(bk_core::assets::find("desktop/skills")).collect()
}

/// The shared skills, each bot's own, the folders they come from, and the script commands.
pub struct SkillKeeper {
    pub(crate) ws: Weak<Workspace>,
    pub(crate) me: Weak<SkillKeeper>,
    /// The data folder, as a text.
    pub(crate) data: String,
    /// `<data>/skills`: Botkins' own.
    pub(crate) skills_dir: String,
    /// The skills that ship with the app, with a slash at the end, or nothing when they are not found.
    pub(crate) bundled: Option<String>,
    pub(crate) neighbours: Arc<dyn Neighbours>,
    pub(crate) mcp: Option<Arc<bk_mcp::integrations::Integrations>>,
    /// What was seen of the disk, for the turns that may not look.
    pub(crate) catalog: Catalog,
    /// Edits of the keeper are made one at a time, so that what one changes is what the next starts from.
    serial: Mutex<()>,
    /// A look at the whole disk is made by one at a time.
    warming: Mutex<()>,
    /// The thread that looks at the disk on its own: whether one is running, and whether it is asked to go round again.
    job: Mutex<Job>,
    idle: Condvar,
    /// The bots that a turn found without a folder of their own skills, for the keeper's thread to make one for.
    wanted: Mutex<HashSet<String>>,
}

#[derive(Default)]
struct Job {
    running: bool,
    again: bool,
}

impl SkillKeeper {
    /// Makes the keeper of a workspace.
    pub fn new(ws: &Arc<Workspace>, options: Options) -> Arc<Self> {
        let Options { bundled, neighbours, mcp } = options;
        let data = system_join(&[&ws.dir().to_string_lossy()]);
        let bundled = bundled.into_iter().find(|place| place.is_dir()).map(|place| {
            let place = place.to_string_lossy().into_owned();
            let place = system_join(&[&place]);
            if place.ends_with('/') { place } else { place + "/" }
        });
        Arc::new_cyclic(|me| Self {
            ws: Arc::downgrade(ws),
            me: me.clone(),
            skills_dir: system_join(&[&data, "skills"]),
            data,
            bundled,
            neighbours,
            mcp,
            catalog: Catalog::default(),
            serial: Mutex::new(()),
            warming: Mutex::new(()),
            job: Mutex::new(Job::default()),
            idle: Condvar::new(),
            wanted: Mutex::new(HashSet::new()),
        })
    }

    pub(crate) fn workspace(&self) -> Result<Arc<Workspace>> {
        self.ws.upgrade().ok_or_else(|| Error::new("Botkins is closing"))
    }

    /// The folder of the skills that ship with the app, without the slash at the end.
    pub fn bundled_folder(&self) -> Option<&str> {
        self.bundled.as_deref().map(|folder| folder.trim_end_matches('/'))
    }

    /// Botkins' own skills folder.
    pub fn skills_folder(&self) -> &Path {
        Path::new(&self.skills_dir)
    }

    /// Tells the host that the skills changed (`changed()` without the save, which the state does itself).
    pub fn changed(&self) {
        self.neighbours.changed();
    }

    /// Makes a change on a copy of the state's skill switches and writes it back. The state is held for the moment of the copy and the moment of
    /// the write and never in between, so the change may read and write files: what it changed in the copy is put into the state as it is then, and
    /// a part that something else changed meanwhile is not written over. A change that is refused is written back too, as far as it got: the
    /// JavaScript changes the state where it stands, and a refusal comes after the list of skills was read (which brings the switches of linked
    /// folders up to date) and before anything else is touched. Then the host is told, as `skills()` tells it, and the disk is looked at again so
    /// that the next turn has what the change did.
    pub(crate) fn edit<T>(&self, change: impl FnOnce(&Workspace, &mut Sheet) -> Result<T>) -> Result<T> {
        let ws = self.workspace()?;
        let out;
        let wrote;
        {
            let _alone = self.serial.lock();
            let mut sheet = Sheet::of(&ws.read());
            let base = sheet.doc.clone();
            out = change(&ws, &mut sheet);
            wrote = sheet.commit(&base, &mut ws.write());
        }
        self.rescan();
        if out.is_err() && wrote {
            self.changed();
        }
        out
    }

    /// Looks at the disk again, all of it that turns ask about, and keeps what it saw: the folders of skills, the folders of the bots, and the
    /// scripts. For a host that changed files itself, and the keeper after each edit.
    pub fn rescan(&self) {
        self.catalog.doubt();
        self.warm();
    }

    /// For edits made with the workspace state held. Coalesce them onto the
    /// same worker as catalog reads, which is joined by wait_idle at shutdown.
    pub fn rescan_later(&self) {
        self.catalog.doubt();
        self.look_later();
    }

    /// How many folders of skills were walked since the keeper was made.
    pub fn walks(&self) -> usize {
        self.catalog.walks()
    }

    /// Waits until the look at the disk that the keeper makes on its own thread has ended.
    pub fn wait_idle(&self) {
        let mut job = self.job.lock();
        while job.running {
            self.idle.wait(&mut job);
        }
    }

    /// The pass over the disk, with the state free: the skills of every folder, the folders each bot has (which are made when they are missing),
    /// each bot's list as its turn asks for it. Says whether the switches of linked folders are out of date, which is for an edit to write.
    pub(crate) fn warm(&self) -> bool {
        let Ok(ws) = self.workspace() else { return false };
        let _one = self.warming.lock();
        let mut sheet = Sheet::of(&ws.read());
        self.catalog.begin();
        let (_, changed) = self.skills_read(&mut sheet.doc, Read::Fresh);
        for row in sheet.doc.list("bots").to_vec() {
            let Some(id) = row.text("id") else { continue };
            self.effective_of(Read::Fresh, sheet.single(&row), id);
            self.skills_for_of(Read::Fresh, false, sheet.single(&row), &row, false);
        }
        self.catalog.finish();
        changed
    }

    /// What a turn has done after it asked from memory: it looks at the disk on its own thread when a question was new, the switches of a linked
    /// folder are out of date, or it has been a while.
    pub(crate) fn settle(&self, changed: bool) {
        if self.catalog.take_cold() || changed || self.catalog.due() {
            self.look_later();
        }
    }

    /// Looks at the disk on a thread of its own, one at a time: a call while one is running asks it to go round once more. When the switches of
    /// linked folders were out of date they are written.
    pub(crate) fn look_later(&self) {
        let Some(me) = self.me.upgrade() else { return };
        {
            let mut job = me.job.lock();
            if job.running {
                job.again = true;
                return;
            }
            job.running = true;
        }
        let keeper = me.clone();
        let started = std::thread::Builder::new().name("skills-catalog".into()).spawn(move || {
            loop {
                keeper.make_wanted();
                if keeper.warm() && keeper.edit(|_, sheet| Ok(keeper.skills_of(&mut sheet.doc).1)) == Ok(true) {
                    keeper.changed();
                }
                let mut job = keeper.job.lock();
                if std::mem::take(&mut job.again) {
                    continue;
                }
                job.running = false;
                keeper.idle.notify_all();
                break;
            }
        });
        if started.is_err() {
            me.job.lock().running = false;
            me.idle.notify_all();
        }
    }

    /// A turn found that the folder of a bot's skills is missing: the keeper's thread is to make it.
    pub(crate) fn wanted_for(&self, read: Read, bot_id: &str) {
        if read == Read::Cached {
            self.wanted.lock().insert(bot_id.to_owned());
        }
    }

    /// Makes the folders of the bots that turns found them missing for.
    fn make_wanted(&self) {
        let ids: Vec<String> = std::mem::take(&mut *self.wanted.lock()).into_iter().collect();
        let Ok(ws) = self.workspace() else { return };
        for id in ids {
            let state = ws.read();
            let Some(row) = state.bot(&id).and_then(|bot| serde_json::to_value(bot).ok()) else { continue };
            let sheet = Sheet::light(&state, Some(&row));
            drop(state);
            self.skills_for_of(Read::Fresh, true, sheet, &row, false);
            self.effective_of(Read::Fresh, Sheet::light(&ws.read(), Some(&row)), &id);
        }
    }

    /// Whether a bot's shell can run `botkins`, as the host tells it, or as it last did when a turn may not ask.
    pub(crate) fn reachable(&self, read: Read) -> bool {
        self.catalog.reachable(read, || self.neighbours.reachable())
    }

    /// The paths of the skills that are a folder of their own (`standaloneSkills`).
    pub(crate) fn standalone_paths(&self, skills: &Value) -> Vec<String> {
        strings(skills.at("standalone")).into_iter().map(|name| system_join(&[&self.skills_dir, &name])).collect()
    }

    /// Where one bot's skills of a kind are: a folder named for the bot's id under `root`, which is never a link.
    fn bot_folder(&self, root: &str, bot_id: &str, refused: &str) -> Result<PathBuf> {
        let root = system_join(&[&self.data, root]);
        if is_link(Path::new(&root)) {
            return Err(Error::new(refused));
        }
        Ok(PathBuf::from(system_join(&[&root, &sha256_hex(bot_id)])))
    }

    /// Where each bot's portable skill definitions are projected, outside every shared skills directory.
    pub fn bot_skill_directory(&self, bot_id: &str) -> Result<PathBuf> {
        self.bot_folder(".agent-skills", bot_id, "The agent skills folder cannot be a symbolic link.")
    }

    /// Where one bot's learned skills are projected: apart from every shared folder and from its template's skills.
    pub fn learned_skill_directory(&self, bot_id: &str) -> Result<PathBuf> {
        self.bot_folder(".agent-learned-skills", bot_id, "The learned skills folder cannot be a symbolic link.")
    }

    /// Where one bot's own marketplace skills are: beside its private skills, apart from the shared ones.
    pub fn bot_catalog_directory(&self, bot_id: &str) -> Result<PathBuf> {
        self.bot_folder(".agent-catalog-skills", bot_id, "The agent skills folder cannot be a symbolic link.")
    }

    /// Every skill Botkins can see, with where it comes from and whether it is on. Brings the switches of linked folders up to date in `doc`
    /// and says whether that changed anything.
    pub(crate) fn skills_of(&self, doc: &mut Value) -> (Vec<Value>, bool) {
        self.skills_read(doc, Read::Fresh)
    }

    /// [`skills_of`](Self::skills_of), from what was seen of the disk when `read` says a turn may not look.
    pub(crate) fn skills_read(&self, doc: &mut Value, read: Read) -> (Vec<Value>, bool) {
        let disabled: Vec<String> = strings(doc.at("skills").at("disabled"));
        let mut sources: BTreeMap<String, Option<String>> = BTreeMap::new();
        let mut active: BTreeMap<String, Vec<String>> = BTreeMap::new();
        let mut out: Vec<Value> = Vec::new();
        let mut add = |list: Vec<Value>, folder: Option<&str>, editable: bool| {
            if let Some(id) = folder {
                active.insert(id.to_owned(), Vec::new());
            }
            for skill in list {
                let name = skill.text("name").unwrap_or_default().to_owned();
                if sources.contains_key(&name) {
                    continue;
                }
                sources.insert(name.clone(), folder.map(str::to_owned));
                if let Some(id) = folder {
                    active.entry(id.to_owned()).or_default().push(name.clone());
                }
                let mut row = skill;
                if editable {
                    row.put("editable", true);
                }
                if let Some(id) = folder {
                    row.put("folderId", id);
                }
                row.put("enabled", !disabled.contains(&name));
                out.push(row);
            }
        };
        let standalone = self.standalone_paths(doc.at("skills"));
        add(self.catalog.skills_in(read, &self.skills_dir, "botkins", &standalone), None, true);
        if let Some(bundled) = &self.bundled {
            add(self.catalog.skills_in(read, bundled, "built-in", &[]), None, false);
        }
        for folder in doc.at("skills").list("folders") {
            if let (Some(path), Some(id)) = (folder.text("path"), folder.text("id"))
                && !self.catalog.is_plugin(read, path)
            {
                add(self.catalog.skills_in(read, path, "folder", &[]), Some(id), false);
            }
        }
        // Only the folder currently supplying a name can seed its switches. Keep overrides through a temporary disconnect, but not when
        // another source has taken its place.
        let mut changed = false;
        let scope_ids: Vec<String> = doc.at("newBotOff").object("folders").map(|scopes| scopes.keys().cloned().collect()).unwrap_or_default();
        for id in scope_ids {
            let scope = doc.at("newBotOff").at("folders").at(&id).clone();
            let names = strings(scope.at("names"));
            let fresh: Vec<String> = active.get(&id).into_iter().flatten().filter(|name| !names.contains(name)).cloned().collect();
            let retained: Vec<String> =
                names.iter().filter(|name| !sources.contains_key(*name) || sources.get(*name) == Some(&Some(id.clone()))).cloned().collect();
            if fresh.is_empty() && retained.len() == names.len() {
                continue;
            }
            let next: Vec<Value> = retained.iter().chain(fresh.iter()).map(|name| Value::from(name.as_str())).collect();
            if let Some(held) =
                doc.fields().get_mut("newBotOff").and_then(|defaults| defaults.fields().get_mut("folders")).and_then(|folders| folders.fields().get_mut(&id))
            {
                held.put("names", Value::Array(next));
            }
            assign_install(doc, "skillsOff", &fresh, scope.at("bots"), bk_base::json::truthy(scope.at("legacy")));
            changed = true;
        }
        let no_command = !self.reachable(read);
        let scripts = doc.at("skills").at("scripts").clone();
        let mut shown: Vec<Value> = out
            .into_iter()
            .map(|mut skill| {
                skill.drop_field("command");
                // Only a skill that Botkins saved as a script command is one. The header alone, in a linked or imported folder, is not.
                let script = if skill.text("origin") == Some("botkins") { self.script_state(&scripts, &skill, read) } else { None };
                if let Some(problem) = script {
                    skill.put("command", SCRIPT_KIND);
                    if let Some(problem) = problem {
                        skill.put("unavailable", problem);
                    }
                    skill
                } else if no_command && skill.text("name") == Some(COMMAND_SKILL) && skill.text("origin") == Some("built-in") {
                    skill.put("unavailable", NO_COMMAND);
                    skill
                } else {
                    skill
                }
            })
            .collect();
        shown.sort_by(|a, b| locale_compare(a.text("name").unwrap_or_default(), b.text("name").unwrap_or_default()));
        (shown, changed)
    }

    /// Whether a skill of Botkins' own folder is a script command that Botkins saved, and whether it can run. Nothing when it is not one;
    /// `Some(None)` when it can run, and `Some(Some(reason))` when the script changed outside Botkins.
    fn script_state(&self, scripts: &Value, skill: &Value, read: Read) -> Option<Option<&'static str>> {
        let name = skill.text("name")?;
        let saved = scripts.get(name).filter(|saved| bk_base::json::truthy(saved))?;
        if skill.text("path") != Some(system_join(&[&self.skills_dir, name]).as_str()) {
            return None;
        }
        let Some(text) = self.catalog.script(read, skill.text("path").unwrap_or_default()) else {
            return Some(Some("The script is missing. Save the command again."));
        };
        if saved.as_str() != Some(hash_script(&text).as_str()) {
            return Some(Some("The script was changed outside Botkins. Open the command and save it again to use it."));
        }
        Some(None)
    }

    /// The linked folders and the plugin folders as Settings lists them, with how many skills each folder has.
    pub(crate) fn folders_of(&self, skills: &Value) -> Value {
        let view = |folder: &Value| {
            let mut row = Map::new();
            if let Some(id) = folder.get("id").filter(|id| !id.is_null()) {
                row.insert("id".into(), id.clone());
            }
            if let Some(path) = folder.get("path").filter(|path| !path.is_null()) {
                row.insert("path".into(), path.clone());
            }
            row.insert("missing".into(), Value::Bool(!folder.text("path").is_some_and(|path| self.catalog.exists(Read::Fresh, Path::new(path)))));
            row
        };
        let folders: Vec<Value> = skills
            .list("folders")
            .iter()
            .map(|folder| {
                let mut row = view(folder);
                row.insert("skills".into(), json!(folder.text("path").map_or(0, |path| self.catalog.skills_in(Read::Fresh, path, "folder", &[]).len())));
                Value::Object(row)
            })
            .collect();
        let plugins: Vec<Value> = skills.list("plugins").iter().map(|folder| Value::Object(view(folder))).collect();
        json!({ "folders": folders, "plugins": plugins })
    }
}

/// The script in a command's folder; nothing when there is no plain file there (a link is never followed).
pub fn script_text(dir: &str) -> Option<String> {
    let folder = Path::new(dir);
    let file = folder.join(SCRIPT_FILE);
    if lstat(folder)?.file_type().is_symlink() || !lstat(&file)?.is_file() {
        return None;
    }
    disk::read_text(&file).ok()
}

/// Whether the state's `skills.scripts` names this skill (`Object.hasOwn(skillState.scripts ?? {}, name)`).
pub(crate) fn is_script(skills: &Value, name: &str) -> bool {
    skills.at("scripts").as_object().is_some_and(|scripts| scripts.contains_key(name))
}

/// The names of the saved script commands.
pub(crate) fn script_names_of(skills: &Value) -> Vec<String> {
    skills.at("scripts").as_object().map(|scripts| scripts.keys().cloned().collect()).unwrap_or_default()
}

/// `state.skills` of a state, in the shape the constructor keeps it.
pub fn skills_state(state: &State) -> Value {
    crate::sheet::held(state.key("skills"))
}
