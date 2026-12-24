//! The tools of a bot in a project's chat: `project_info`, `todo_list`, `todo_add` and `todo_update`
//! (`tools` of desktop/projects.mjs).

use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

use bk_base::{Error, Json, JsonMut, Result, Value, js, json};
use bk_core::{Answer, Tool, ToolSource, Turn, Use, Workspace, rules};

use crate::{channel_repo::ChannelRepos, others::Others, projects, util::member_turn};

const ADDED_PER_TURN: usize = 20;

/// The to-do tools and the project's details.
pub struct ProjectTools {
    others: Others,
    repos: Arc<ChannelRepos>,
}

impl ProjectTools {
    /// Tools that keep the to-do list through `others.board`, and say what `repos` has under way.
    pub fn new(others: Others, repos: Arc<ChannelRepos>) -> Arc<Self> {
        Arc::new(Self { others, repos })
    }
}

fn view(todo: &Value) -> Value {
    let mut out = bk_base::Map::new();
    for key in ["id", "text", "done"] {
        if let Some(held) = todo.as_object().and_then(|map| map.get(key)) {
            out.insert(key.to_owned(), held.clone());
        }
    }
    Value::Object(out)
}

/// The project this turn's chat is in, while the bot may still use it.
fn current(used: &Use, state: &bk_state::State) -> Result<Value> {
    let project = used.turn.see(state, |chat| rules::project_of(state, chat).cloned()).ok_or_else(|| Error::new("This chat is no longer in a project."))?;
    let bot = rules::bot(state, &used.turn.speaking())?;
    match rules::project_refusal(state, bot, Some(&project)) {
        Some(refusal) => Err(Error::new(refusal)),
        None => Ok(project),
    }
}

fn guard(used: &Use) -> Result<()> {
    if !used.turn.is_live() || used.ws.is_closing() || used.turn.run(&used.ws.read(), |_| ()).is_none() {
        return Err(Error::new("This turn is no longer active"));
    }
    Ok(())
}

impl ToolSource for ProjectTools {
    fn tools(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Vec<Tool> {
        // A catalog lists what could ever be given, in a project or not.
        if !turn.state().more.yes("catalog") {
            let state = ws.read();
            if turn.see(&state, |chat| rules::project_of(&state, chat).is_none()) {
                return Vec::new();
            }
        }
        let added = Arc::new(AtomicUsize::new(0));
        let repos = self.repos.clone();
        let project_info = Tool::new(
            "project_info",
            "Read this chat's project: name, description, folder, to-do counts, its coordinator and its Brief.",
            json!({ "type": "object", "properties": {}, "required": [], "additionalProperties": false }),
            move |used| {
                let repos = repos.clone();
                async move {
                    guard(&used)?;
                    let state = used.ws.read();
                    let project = current(&used, &state)?;
                    let member = member_turn(&used.ws, &used.turn, &state);
                    let mut told = used.turn.see(&state, |chat| projects::info(&state, &project, Some(chat), member));
                    if repos.is_running(project.text("id").unwrap_or_default())
                        && let Some(repository) = told.get_mut("repository")
                    {
                        repository.put("state", "syncing");
                    }
                    Ok(Answer::Text(js::stringify(&told)))
                }
            },
        )
        .family("projects");
        let make = |name: &str, description: &str, properties: Value, required: Value, act: fn(&Others, &Use, &Value, &AtomicUsize) -> Result<Value>| {
            let (others, added) = (self.others.clone(), added.clone());
            Tool::new(
                name,
                description,
                json!({ "type": "object", "properties": properties, "required": required, "additionalProperties": false }),
                move |used| {
                    let (others, added) = (others.clone(), added.clone());
                    async move {
                        guard(&used)?;
                        let project = current(&used, &used.ws.read())?;
                        Ok(Answer::Text(js::stringify(&act(&others, &used, &project, &added)?)))
                    }
                },
            )
            .family("projects")
        };
        vec![
            project_info,
            make(
                "todo_list",
                "List this project's to-do items in order. Done items are included unless open_only is true.",
                json!({ "open_only": { "type": "boolean" } }),
                json!([]),
                |_, used, project, _| {
                    let open_only = bk_base::json::truthy(used.args.at("open_only"));
                    Ok(Value::Array(project.list("todos").iter().filter(|todo| !open_only || !todo.yes("done")).map(view).collect()))
                },
            ),
            make(
                "todo_add",
                "Add an item to this project's to-do list.",
                json!({ "text": { "type": "string" } }),
                json!(["text"]),
                |others, used, project, added| {
                    if added.fetch_add(1, Ordering::SeqCst) + 1 > ADDED_PER_TURN {
                        return Err(Error::new(format!("Add at most {ADDED_PER_TURN} to-dos per reply.")));
                    }
                    let todo =
                        projects::add_todo(&mut used.ws.write(), others, project.text("id").unwrap_or_default(), used.args.at("text"), bk_base::now_ms())?;
                    Ok(view(&todo))
                },
            ),
            make(
                "todo_update",
                "Check off, reopen or rename one of this project's to-dos. Use the id from todo_list.",
                json!({ "id": { "type": "string" }, "done": { "type": "boolean" }, "text": { "type": "string" } }),
                json!(["id"]),
                |others, used, project, _| {
                    let todo = projects::update_todo(
                        &mut used.ws.write(),
                        others,
                        project.text("id").unwrap_or_default(),
                        used.args.text("id").unwrap_or_default(),
                        Some(&used.args),
                        bk_base::now_ms(),
                    )?;
                    Ok(view(&todo))
                },
            ),
        ]
    }
}
