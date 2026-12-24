//! HTML apps: a small interactive page a bot hands the person, kept with the workspace and opened in a
//! window of its own. Follows `desktop/desktop/apps.mjs`.

use std::fs;
use std::path::PathBuf;
use std::sync::Arc;

use bk_base::{Json, JsonMut, Map, Result, Value, js, json, refuse, time::now_ms};
use bk_core::{Answer, Tool, Turn, Use, Workspace};
use bk_state::State;
use parking_lot::Mutex;

use crate::fsx::write_private;
use crate::pattern;

/// The longest page.
pub const MAX_HTML: usize = 600_000;
/// The most JSON an app's data takes.
pub const MAX_DATA: usize = 1_000_000;
/// The most apps a reply may show.
pub const MAX_PER_RUN: usize = 4;

pattern!(APP_ID, r"^[0-9a-f-]{36}$");

fn html_field(value: Option<&Value>) -> Result<String> {
    let Some(page) = value.and_then(Value::as_str).filter(|page| !js::trim(page).is_empty()) else { refuse!("Provide the app's HTML.") };
    if js::len(page) > MAX_HTML {
        refuse!("Keep the app under 600,000 characters.");
    }
    Ok(page.to_owned())
}

fn data_field(value: &Value) -> Result<String> {
    let text = js::stringify(value);
    if js::len(&text) > MAX_DATA {
        refuse!("Keep the app's data under 1,000,000 characters of JSON.");
    }
    Ok(text)
}

/// `textField` of the panels: text with something in it, at most `max` units, trimmed.
pub fn text_field(value: Option<&Value>, max: usize, name: &str) -> Result<String> {
    match value.and_then(Value::as_str) {
        Some(text) if !js::trim(text).is_empty() && js::len(text) <= max => Ok(js::trim(text).to_owned()),
        _ => refuse!("Invalid {name}"),
    }
}

/// What a bot gives to make an app.
#[derive(Clone, Debug, Default)]
pub struct NewApp {
    /// Its title.
    pub title: Value,
    /// A line about it.
    pub description: Value,
    /// Its page.
    pub html: Value,
    /// Its data, when it has any.
    pub data: Option<Value>,
    /// Whether it sends an answer into the message box.
    pub sends_answers: bool,
}

/// What a bot changes of an app it showed.
#[derive(Clone, Debug, Default)]
pub struct AppPatch {
    /// A new page.
    pub html: Option<Value>,
    /// New data.
    pub data: Option<Value>,
    /// A new title.
    pub title: Option<Value>,
    /// A new description.
    pub description: Option<Value>,
}

type Changed = Arc<dyn Fn(&Value, bool, bool) + Send + Sync>;
type Removed = Arc<dyn Fn(&[String]) + Send + Sync>;

/// The HTML apps of a workspace: records in the state under `apps`, pages in a folder.
pub struct Apps {
    dir: PathBuf,
    on_change: Mutex<Option<Changed>>,
    on_remove: Mutex<Option<Removed>>,
}

impl Apps {
    /// Apps kept under `<data>/apps`.
    pub fn new(data_dir: &std::path::Path) -> Self {
        Self { dir: data_dir.join("apps"), on_change: Mutex::new(None), on_remove: Mutex::new(None) }
    }

    /// The window that shows an app is told when its page or data changed (`html`, `data`).
    pub fn on_change(&self, listener: impl Fn(&Value, bool, bool) + Send + Sync + 'static) {
        *self.on_change.lock() = Some(Arc::new(listener));
    }

    /// The window is told which apps go with their chats.
    pub fn on_remove(&self, listener: impl Fn(&[String]) + Send + Sync + 'static) {
        *self.on_remove.lock() = Some(Arc::new(listener));
    }

    /// Makes sure the state has its list of apps.
    pub fn start(&self, state: &mut State) {
        if !state.key("apps").is_array() {
            *state.key_mut("apps") = Value::Array(Vec::new());
        }
    }

    /// The app records.
    pub fn all(state: &State) -> &[Value] {
        state.key("apps").as_array().map_or(&[], Vec::as_slice)
    }

    /// One app's record.
    pub fn get(state: &State, id: &str) -> Result<Value> {
        match Self::all(state).iter().find(|app| app.text("id") == Some(id)) {
            Some(app) => Ok(app.clone()),
            None => refuse!("This app no longer exists."),
        }
    }

    /// The folder of an app's files.
    pub fn folder(&self, id: &str) -> Result<PathBuf> {
        if !APP_ID.is_match(id) {
            refuse!("Invalid app");
        }
        Ok(self.dir.join(id))
    }

    /// `create`: checks everything, writes the page and its data, and records the app.
    pub fn create(&self, state: &mut State, bot_id: &str, chat_id: &str, run_id: &str, new: &NewApp) -> Result<Value> {
        let now = now_ms();
        let id = bk_base::uuid();
        let mut app = Map::new();
        app.insert("id".into(), json!(id));
        app.insert("botId".into(), json!(bot_id));
        app.insert("chatId".into(), json!(chat_id));
        app.insert("runId".into(), json!(run_id));
        app.insert("title".into(), json!(text_field(Some(&new.title), 80, "app title")?));
        app.insert("description".into(), json!(text_field(Some(&new.description), 240, "app description")?));
        app.insert("sendsAnswers".into(), json!(new.sends_answers));
        app.insert("createdAt".into(), json!(now));
        app.insert("updatedAt".into(), json!(now));
        let page = html_field(Some(&new.html))?;
        let data = new.data.as_ref().map(data_field).transpose()?;
        let folder = self.folder(&id)?;
        fs::create_dir_all(&folder)?;
        write_private(&folder.join("index.html"), page.as_bytes())?;
        write_private(&folder.join("data.json"), data.as_deref().unwrap_or("null").as_bytes())?;
        let app = Value::Object(app);
        match state.key_mut("apps") {
            Value::Array(items) => items.push(app.clone()),
            other => *other = Value::Array(vec![app.clone()]),
        }
        Ok(app)
    }

    /// `update`: a bot replaces its own app's page or data; an open window gets the new data at once.
    pub fn update(&self, state: &mut State, bot_id: &str, id: &str, patch: &AppPatch) -> Result<Value> {
        let app = Self::get(state, id)?;
        if app.text("botId") != Some(bot_id) {
            refuse!("You can only change your own apps.");
        }
        // Everything is checked before anything changes.
        let page = patch.html.as_ref().map(|html| html_field(Some(html))).transpose()?;
        let data = patch.data.as_ref().map(data_field).transpose()?;
        let name = patch.title.as_ref().map(|title| text_field(Some(title), 80, "app title")).transpose()?;
        let about = patch.description.as_ref().map(|description| text_field(Some(description), 240, "app description")).transpose()?;
        let folder = self.folder(id)?;
        if let Some(page) = &page {
            write_private(&folder.join("index.html"), page.as_bytes())?;
        }
        if let Some(data) = &data {
            write_private(&folder.join("data.json"), data.as_bytes())?;
        }
        let mut updated = Value::Null;
        if let Value::Array(items) = state.key_mut("apps")
            && let Some(record) = items.iter_mut().find(|record| record.text("id") == Some(id))
        {
            if let Some(name) = name {
                record.put("title", name);
            }
            if let Some(about) = about {
                record.put("description", about);
            }
            record.put("updatedAt", now_ms());
            updated = record.clone();
        }
        let listener = self.on_change.lock().clone();
        if let Some(listener) = listener {
            listener(&updated, patch.html.is_some(), patch.data.is_some());
        }
        Ok(updated)
    }

    /// An app's page.
    pub fn page(&self, state: &State, id: &str) -> Result<String> {
        Self::get(state, id)?;
        Ok(fs::read_to_string(self.folder(id)?.join("index.html"))?)
    }

    /// An app's data, or null.
    pub fn data(&self, state: &State, id: &str) -> Result<Value> {
        Self::get(state, id)?;
        Ok(self
            .folder(id)
            .ok()
            .and_then(|folder| fs::read_to_string(folder.join("data.json")).ok())
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or(Value::Null))
    }

    /// Takes the apps of these chats away, with their files.
    pub fn remove_chats(&self, state: &mut State, chat_ids: &[String]) {
        let going: Vec<String> = Self::all(state)
            .iter()
            .filter(|app| app.text("chatId").is_some_and(|chat| chat_ids.iter().any(|id| id == chat)))
            .filter_map(|app| app.text("id").map(str::to_owned))
            .collect();
        let listener = self.on_remove.lock().clone();
        if let Some(listener) = listener {
            listener(&going);
        }
        for id in &going {
            if let Ok(folder) = self.folder(id) {
                let _ = fs::remove_dir_all(folder);
            }
        }
        let kept: Vec<Value> = Self::all(state).iter().filter(|app| app.text("id").is_none_or(|id| !going.iter().any(|gone| gone == id))).cloned().collect();
        *state.key_mut("apps") = Value::Array(kept);
    }
}

/// Whether this turn may still change anything: it isn't stopped, the host isn't closing, and its chat
/// still has it as its turn (a helper's turn is its own).
pub fn turn_live(ws: &Workspace, turn: &Arc<Turn>) -> bool {
    turn.is_live() && !ws.is_closing() && (turn.child_id.is_some() || ws.active.is(turn))
}

fn schema(properties: Value, required: &[&str]) -> Value {
    json!({"type": "object", "properties": properties, "required": required, "additionalProperties": false})
}

fn tool(
    name: &str,
    description: &str,
    parameters: Value,
    work: impl Fn(&Arc<Workspace>, &Arc<Turn>, &Value) -> Result<Value> + Send + Sync + Clone + 'static,
) -> Tool {
    Tool::new(name, description, parameters, move |used: Use| {
        let work = work.clone();
        async move {
            let live = turn_live(&used.ws, &used.turn) && used.turn.run(&used.ws.read(), |_| ()).is_some();
            if !live {
                refuse!("This turn is no longer active");
            }
            Ok(Answer::Json(work(&used.ws, &used.turn, &used.args)?))
        }
    })
    .family("apps")
}

impl Apps {
    /// The tools of the `apps` family: `show_app` and `update_app`.
    pub fn tools(self: &Arc<Self>) -> Vec<Tool> {
        let string = json!({"type": "string"});
        let show = self.clone();
        let update = self.clone();
        vec![
            tool(
                "show_app",
                "Launch a standalone interactive HTML app from this chat in its own sandboxed window (not an inline render_card, side pane tab, or persistent Today panel), such as a calculator, form, checklist, picker or visualization. Write one self-contained HTML document with inline CSS and JavaScript. The page has no network access and cannot load outside scripts, styles, fonts or images (use inline SVG or data: URLs). Read data with `await window.botkins.getData()` and live updates with `window.botkins.onData(fn)`. When the person finishes, call `window.botkins.sendAnswer(text)`: the text goes into the person's message box for them to review and send. Set sends_answers when the app does that.",
                schema(
                    json!({"title": string, "description": string, "html": string, "data": {}, "sends_answers": {"type": "boolean"}}),
                    &["title", "description", "html"],
                ),
                move |ws, turn, args| {
                    let bot = turn.speaking();
                    let mut state = ws.write();
                    let shown = turn.run(&state, |run| run.extra.list("apps").len()).unwrap_or(0);
                    if shown >= MAX_PER_RUN {
                        refuse!("Show at most four apps per reply.");
                    }
                    let new = NewApp {
                        title: args.at("title").clone(),
                        description: args.at("description").clone(),
                        html: args.at("html").clone(),
                        data: args.get("data").cloned(),
                        sends_answers: args.truthy("sends_answers"),
                    };
                    let app = show.create(&mut state, &bot, &turn.chat_id, &turn.run_id, &new)?;
                    let entry = json!({"id": app["id"], "title": app["title"], "description": app["description"], "sendsAnswers": app["sendsAnswers"]});
                    turn.change_run(&mut state, |run| run.extra.list_mut("apps").push(entry));
                    Ok(json!({"shown": app["id"], "title": app["title"]}))
                },
            ),
            tool(
                "update_app",
                "Replace the HTML or the data of an app you showed earlier. New data reaches an open app at once through onData.",
                schema(json!({"id": string, "html": string, "data": {}, "title": string, "description": string}), &["id"]),
                move |ws, turn, args| {
                    let bot = turn.speaking();
                    let mut state = ws.write();
                    let patch = AppPatch {
                        html: args.get("html").cloned(),
                        data: args.get("data").cloned(),
                        title: args.get("title").cloned(),
                        description: args.get("description").cloned(),
                    };
                    let app = update.update(&mut state, &bot, args.text("id").unwrap_or_default(), &patch)?;
                    Ok(json!({"updated": app["id"]}))
                },
            ),
        ]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PAGE: &str = "<!doctype html><h1>Hi</h1>";

    fn new_app(title: &str, html: &str, data: Option<Value>) -> NewApp {
        NewApp { title: json!(title), description: json!("d"), html: json!(html), data, sends_answers: false }
    }

    #[test]
    fn apps_store_their_page_and_data_and_validate_input() {
        let dir = tempfile::tempdir().unwrap();
        let (apps, mut state) = (Apps::new(dir.path()), State::default());
        apps.start(&mut state);
        let app = apps.create(&mut state, "b1", "c1", "r1", &new_app("Tip calculator", PAGE, Some(json!({"total": 42})))).unwrap();
        let id = app.text("id").unwrap().to_owned();
        assert_eq!(apps.page(&state, &id).unwrap(), PAGE);
        assert_eq!(apps.data(&state, &id).unwrap(), json!({"total": 42}));
        let plain = apps.create(&mut state, "b1", "c1", "r1", &new_app("No data", PAGE, None)).unwrap();
        assert_eq!(plain["sendsAnswers"], json!(false));
        assert_eq!(apps.data(&state, plain.text("id").unwrap()).unwrap(), Value::Null);
        let refused =
            |title: &str, html: &str| apps.create(&mut State::default(), "b1", "c1", "r1", &new_app(title, html, None)).unwrap_err().message().to_owned();
        assert_eq!(refused("x", " "), "Provide the app's HTML.");
        assert_eq!(refused("x", &"x".repeat(600_001)), "Keep the app under 600,000 characters.");
        assert_eq!(refused("", PAGE), "Invalid app title");
        assert_eq!(Apps::get(&state, "../../etc").unwrap_err().message(), "This app no longer exists.");
        assert_eq!(apps.folder("../x").unwrap_err().message(), "Invalid app");
        assert_eq!(app.keys_of(), ["id", "botId", "chatId", "runId", "title", "description", "sendsAnswers", "createdAt", "updatedAt"]);
    }

    trait Keys {
        fn keys_of(&self) -> Vec<String>;
    }
    impl Keys for Value {
        fn keys_of(&self) -> Vec<String> {
            self.as_object().map(|map| map.keys().cloned().collect()).unwrap_or_default()
        }
    }

    #[test]
    fn only_the_owning_bot_updates_an_app_and_open_windows_hear_about_it() {
        let dir = tempfile::tempdir().unwrap();
        let (apps, mut state) = (Apps::new(dir.path()), State::default());
        let app = apps.create(&mut state, "b1", "c1", "r1", &new_app("Chart", PAGE, None)).unwrap();
        let id = app.text("id").unwrap().to_owned();
        let heard = Arc::new(Mutex::new(Vec::new()));
        let sink = heard.clone();
        apps.on_change(move |app, html, data| sink.lock().push((app.text("id").unwrap_or_default().to_owned(), html, data)));
        apps.update(&mut state, "b1", &id, &AppPatch { data: Some(json!([1, 2, 3])), ..Default::default() }).unwrap();
        assert_eq!(apps.data(&state, &id).unwrap(), json!([1, 2, 3]));
        assert_eq!(*heard.lock(), [(id.clone(), false, true)]);
        let other = apps.update(&mut state, "b2", &id, &AppPatch { data: Some(json!([])), ..Default::default() });
        assert_eq!(other.unwrap_err().message(), "You can only change your own apps.");
        let patch = AppPatch { html: Some(json!("<p>v2</p>")), title: Some(json!("Chart v2")), ..Default::default() };
        let updated = apps.update(&mut state, "b1", &id, &patch).unwrap();
        assert_eq!(apps.page(&state, &id).unwrap(), "<p>v2</p>");
        assert_eq!(updated["title"], json!("Chart v2"));
    }

    #[test]
    fn removing_a_chat_removes_its_apps_and_their_files() {
        let dir = tempfile::tempdir().unwrap();
        let (apps, mut state) = (Apps::new(dir.path()), State::default());
        let app = apps.create(&mut state, "b1", "c1", "r1", &new_app("Chart", PAGE, None)).unwrap();
        let folder = apps.folder(app.text("id").unwrap()).unwrap();
        assert!(folder.exists());
        apps.remove_chats(&mut state, &["c1".to_owned()]);
        assert!(Apps::all(&state).is_empty() && !folder.exists());
    }
}
