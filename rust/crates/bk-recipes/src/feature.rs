//! The recipes in the host: what a card's behaviour asks of them (`bk_cards::seams::Recipes`), the note
//! a request gets (`bk_core::Recipes`), the `recipe_library` tool, and the calls of the market, Card
//! Studio and a workflow request. This is `recipe-market-host.mjs`, `recipe-agent.mjs`,
//! `recipe-workflow.mjs` and the recipe parts of `a2ui-host.mjs` put together.

use std::sync::{Arc, LazyLock, OnceLock, Weak};

use bk_a2ui::{
    component::LegacyIds,
    consts::{A2UI_BOTKINS_CATALOG_VERSION, A2UI_VERSION},
};
use bk_base::{Json, Map, Result, Value, js, refuse, time};
use bk_cards::{
    a2ui_host::{A2ui, ApplyExtra, Who},
    seams, surfaces,
};
use bk_core::{Answer, Asking, Prompting, Registry, Tool, ToolSource, Turn, Use, Workspace};
use bk_state::{Run, State};
use serde_json::json;

use crate::{
    agent::{can_use_recipe_library, change_recipe, check_recipe_events, private_recipe_chat, recipe_suggestions, require_recipe_event, require_recipe_owner},
    library::{Ask, Library, Viewer, matches_pre_uax_pin},
    market_host::{Computer, RecipeMarketHost},
    recipe::{ExpandOptions, expand_recipe_to_a2ui_messages, resolve_recipe_studio, validate_recipe_live_data},
    workflow::{RecipeWorkflows, Tickets, confirm_recipe_workflow, recipe_request_marker, request_recipe_workflow},
};

static TEXTS: LazyLock<Value> = LazyLock::new(|| serde_json::from_str(include_str!("../data/recipe-tools.json")).unwrap_or_default());

/// Who this computer is to its paired devices, told once the Link knows.
type Name = Arc<OnceLock<Box<dyn Fn() -> String + Send + Sync>>>;

/// The bots and workflows of this computer, for the market host.
struct Here {
    ws: Weak<Workspace>,
    workflows: Arc<dyn RecipeWorkflows>,
    name: Name,
}

impl Computer for Here {
    /// The server id a phone names when it installs here, else the data folder.
    fn host_id(&self) -> String {
        let told = self.name.get().map(|name| name()).filter(|name| !name.is_empty());
        told.or_else(|| self.ws.upgrade().map(|ws| ws.dir().to_string_lossy().into_owned())).unwrap_or_else(|| "local".into())
    }

    fn bot_ids(&self) -> Vec<String> {
        self.ws.upgrade().map(|ws| ws.read().bots().iter().map(|bot| bot.id.clone()).collect()).unwrap_or_default()
    }

    fn workflows(&self) -> Vec<Value> {
        self.ws.upgrade().map(|ws| self.workflows.list(&ws)).unwrap_or_default()
    }
}

/// The recipes of one workspace.
pub struct Recipes {
    market: RecipeMarketHost,
    workflows: Arc<dyn RecipeWorkflows>,
    tickets: Tickets,
    a2ui: OnceLock<Weak<A2ui>>,
    name: Name,
}

impl Recipes {
    /// The recipes of this workspace. `workflows` is how a linked button reaches the workflows.
    pub fn new(ws: &Arc<Workspace>, workflows: Arc<dyn RecipeWorkflows>) -> Result<Arc<Self>> {
        let name = Name::default();
        let computer = Arc::new(Here { ws: Arc::downgrade(ws), workflows: workflows.clone(), name: name.clone() });
        let mut recipes = Self::with_market(RecipeMarketHost::new(ws.dir(), computer)?, workflows);
        recipes.name = name;
        Ok(Arc::new(recipes))
    }

    /// The same with a market host of its own (a market that isn't the real one, a clock for tests).
    pub fn with_market(market: RecipeMarketHost, workflows: Arc<dyn RecipeWorkflows>) -> Self {
        Self { market, workflows, tickets: Tickets::new(Arc::new(time::now_ms)), a2ui: OnceLock::new(), name: Name::default() }
    }

    /// Tells the marketplace this computer's server id, which a phone names with what it installs.
    pub fn names_computer(&self, name: impl Fn() -> String + Send + Sync + 'static) {
        let _ = self.name.set(Box::new(name));
    }

    /// Where recipe cards are drawn. The cards hold these recipes in their seams, so the cards are
    /// handed over once both exist.
    pub fn attach(&self, a2ui: Arc<A2ui>) {
        let _ = self.a2ui.set(Arc::downgrade(&a2ui));
    }

    /// The market host: the signed catalog, review tokens, installs and drafts.
    pub fn market(&self) -> &RecipeMarketHost {
        &self.market
    }

    fn bot_of(turn: &Arc<Turn>) -> String {
        turn.speaking()
    }

    /// `render_ui` with a recipe and a data model: expands it with the live data, never the sample's,
    /// and applies the messages with the recipe's provenance.
    fn render_recipe(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, args: &Value) -> Result<Value> {
        let reference = args.text("recipe").map(js::trim).unwrap_or_default();
        if reference.is_empty() {
            refuse!("render_ui recipe mode requires a non-empty string \"recipe\" ID.");
        }
        if !args.at("dataModel").is_object() {
            refuse!("render_ui recipe mode requires a live \"dataModel\" object matching the recipe dataSchema (sampleData is never substituted).");
        }
        if args.get("inlineCatalogs").is_some() {
            refuse!("Recipes only use Basic and Botkins catalogs; inlineCatalogs is not allowed in recipe mode.");
        }
        let bot = Self::bot_of(turn);
        let library = Library::new(ws.dir());
        let ask = Ask::bot(&bot);
        let Some(record) = library.get_recipe(&Value::String(reference.to_owned()), &ask)? else {
            refuse!("Recipe \"{reference}\" not found. Call recipe_library with op: \"list\" to browse available recipes.")
        };
        let envelope = record.at("envelope");
        let id = record.text("id").unwrap_or_default();
        let current = A2UI_BOTKINS_CATALOG_VERSION as f64;
        if envelope.at("minCatalogVersion").as_f64().is_some_and(|min| min > current) {
            refuse!(
                "Recipe \"{id}\" requires catalogVersion {}, but renderer advertises {}.",
                js::string(envelope.at("minCatalogVersion")),
                A2UI_BOTKINS_CATALOG_VERSION
            );
        }
        check_recipe_events(envelope.at("components"))?;
        let data = args.at("dataModel");
        let live = validate_recipe_live_data(envelope, data);
        if !live.valid() {
            // Every problem at once, so any model fixes them in one retry. The sample data stays behind
            // recipe_library get: a local recipe's sample may hold someone's data.
            let count = live.errors.len();
            let list: Vec<String> = live
                .errors
                .iter()
                .take(40)
                .enumerate()
                .map(|(at, e)| format!("{}. {}: {}", at + 1, if e.path.is_empty() { "/" } else { &e.path }, e.message))
                .collect();
            let more = if count > 40 { format!("\n…and {} more.", count - 40) } else { String::new() };
            refuse!(
                "Recipe \"{id}\" dataModel validation failed with {count} problem{}. Fix all of them, then send again:\n{}{more}\nrecipe_library op \"get\" with id \"{id}\" shows its dataSchema and a sample dataModel.",
                if count == 1 { "" } else { "s" },
                list.join("\n")
            );
        }
        let mut provenance = json!({ "recipeId": id, "version": record.get("version"), "sha256": record.get("sha256") });
        let studio = bk_base::json::truthy(envelope.at("studio"));
        if studio && let Some(fields) = provenance.as_object_mut() {
            fields.insert("studio".into(), Value::Bool(true));
        }
        let Some(a2ui) = self.a2ui.get().and_then(Weak::upgrade) else { refuse!("Recipe Library is unavailable in this turn.") };
        let who = Who { bot: bot.clone(), chat: turn.chat_id.clone(), run: turn.run_id.clone(), turn: turn.own_run.is_some().then(|| turn.clone()) };
        let allow_members = args.at("allowMembers") == &Value::Bool(true);
        let requested = args.text("surfaceId").map(js::trim).unwrap_or_default().to_owned();
        let stored = record.text("source") != Some("builtin");

        let existing = if requested.is_empty() {
            None
        } else {
            let state = ws.read();
            state.chat(&turn.chat_id).and_then(|chat| surfaces::find(&state, chat, &requested)).filter(|found| !found.surface.truthy("deleted"))
        };
        if let Some(existing) = existing {
            let surface = &existing.surface;
            if let Some(owner) = surface.text("ownerBotId").filter(|owner| !owner.is_empty())
                && owner != bot
            {
                refuse!("Surface \"{requested}\" belongs to another bot and cannot be updated.");
            }
            let pinned = surface.at("recipe");
            if matches_pre_uax_pin(&record, pinned)
                && let Some(fields) = provenance.as_object_mut()
            {
                fields.insert("version".into(), pinned.at("version").clone());
                fields.insert("sha256".into(), pinned.at("sha256").clone());
            }
            let same = ["recipeId", "version", "sha256"].iter().all(|key| pinned.get(key) == provenance.get(key));
            if pinned.is_null() || !same {
                let described = if pinned.is_object() && !pinned.is_null() {
                    let sha = js::string(pinned.at("sha256"));
                    format!("{}@{} ({})", js::string(pinned.at("recipeId")), js::string(pinned.at("version")), js::head(&sha, 12))
                } else {
                    "a non-recipe surface".to_owned()
                };
                let sha = provenance.text("sha256").unwrap_or_default();
                refuse!(
                    "Surface \"{requested}\" is pinned to {described} and cannot be updated with {}@{} ({}). Use a new surfaceId or deleteSurface first.",
                    provenance.text("recipeId").unwrap_or_default(),
                    provenance.text("version").unwrap_or_default(),
                    js::head(sha, 12)
                );
            }
            let messages = json!([{ "version": A2UI_VERSION, "updateDataModel": { "surfaceId": requested, "value": data } }]);
            let mut extra = ApplyExtra { allow_members, recipe_provenance: Some(provenance.clone()), ..ApplyExtra::default() };
            if studio {
                let components =
                    resolve_recipe_studio(envelope, data, pinned.get("stateId"), &crate::recipe::ValidateOptions { allowed_publishers: None, stored: true })?;
                extra.recipe_view = Some((requested.clone(), Value::Array(components)));
            }
            let mut result = a2ui.apply_messages(ws, &who, &messages, &extra)?;
            return Ok(finish(&mut result, &requested, "updateDataModel", provenance));
        }

        let surface_id = if requested.is_empty() { format!("{}-{}", id.replace('/', "-"), js::head(&bk_base::uuid(), 8)) } else { requested };
        let options = ExpandOptions { surface_id: surface_id.clone(), catalog_version: None, send_data_model: true, state_id: None, stored };
        let expanded = expand_recipe_to_a2ui_messages(envelope, data, &options)?;
        let request = {
            let state = ws.read();
            let run = turn.run(&state, Run::clone).unwrap_or_default();
            let sender = bk_core::Sender::of(&run.extra);
            match state.chat(&turn.chat_id) {
                Some(chat) => recipe_request_marker(ws, &state, id, record.text("sha256").unwrap_or_default(), chat, &sender, false)?,
                None => None,
            }
        };
        let legacy: Option<LegacyIds> = stored.then(|| envelope.list("components").iter().filter_map(|c| c.text("id").map(str::to_owned)).collect());
        let extra = ApplyExtra {
            allow_members,
            recipe_provenance: Some(provenance.clone()),
            legacy_component_ids: legacy,
            recipe_request: request,
            ..ApplyExtra::default()
        };
        let mut result = a2ui.apply_messages(ws, &who, &Value::Array(expanded.messages), &extra)?;
        Ok(finish(&mut result, &surface_id, "createSurface", provenance))
    }

    /// The `recipe_library` tool, a model's way into the recipes.
    fn library_tool(self: &Arc<Self>) -> Tool {
        let spec = TEXTS.at("recipe_library");
        let this = self.clone();
        Tool::new("recipe_library", spec.text("description").unwrap_or_default(), spec.at("parameters").clone(), move |used: Use| {
            let this = this.clone();
            async move { this.library_call(used).await.map(|value| Answer::Text(js::stringify(&value))) }
        })
        .about("shortDescription", spec.at("shortDescription").clone())
        .family("a2ui")
    }

    async fn library_call(&self, used: Use) -> Result<Value> {
        let (ws, turn, args) = (&used.ws, &used.turn, &used.args);
        if !bk_cards::apps::turn_live(ws, turn) || turn.run(&ws.read(), |_| ()).is_none() {
            refuse!("This turn is no longer active");
        }
        let op = args.text("op").map(js::trim).unwrap_or_default().to_owned();
        let bot = Self::bot_of(turn);
        let (allowed, private) = {
            let state = ws.read();
            turn.see(&state, |chat| (can_use_recipe_library(ws, &state, chat, Some(turn), &bot), private_recipe_chat(ws, &state, chat, Some(turn))))
        };
        if !allowed {
            refuse!("Recipe Library is unavailable in this turn.");
        }
        let library = Library::new(ws.dir());
        let ask = Ask { viewer: Viewer::Bot(&bot), include_usage: private, query: args.text("query"), ..Ask::default() };
        match op.as_str() {
            "list" => {
                let recipes = library.list_recipes(&ask)?;
                Ok(json!({ "count": recipes.len(), "recipes": recipes }))
            }
            "get" => {
                let id = args.text("id").map(js::trim).unwrap_or_default();
                if id.is_empty() {
                    refuse!("recipe_library op \"get\" requires a non-empty \"id\".");
                }
                let Some(found) = library.get_recipe(&Value::String(id.to_owned()), &ask)? else { refuse!("Recipe \"{id}\" not found.") };
                Ok(json!({ "recipe": found }))
            }
            "design" | "save" | "import" => change_recipe(ws, &self.market, turn, &bot, &op, args).await,
            "publish" => self.publish(ws, turn, &bot, args, &ask).await,
            _ => refuse!("Unknown recipe_library op \"{op}\". Expected list, get, design, import, save or publish."),
        }
    }

    /// Prepares what would be public, shows the owner the exact bytes, and stages the submission only
    /// after they approve. The recipe is checked again after each wait.
    async fn publish(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, bot: &str, args: &Value, ask: &Ask<'_>) -> Result<Value> {
        let owner = || -> Result<()> {
            let state = ws.read();
            match state.chat(&turn.chat_id) {
                Some(chat) => require_recipe_owner(ws, &state, chat, turn, bot),
                None => refuse!("This turn is no longer active."),
            }
        };
        owner()?;
        let id = args.text("id").map(js::trim).unwrap_or_default();
        if id.is_empty() {
            refuse!("Provide the local recipe id (publisher/slug) to publish.");
        }
        let library = Library::new(ws.dir());
        let Some(local) = library.get_recipe(&Value::String(id.to_owned()), ask)? else { refuse!("Recipe not found.") };
        check_recipe_events(local.at("envelope").at("components"))?;
        let local_id = local.text("id").unwrap_or_default().to_owned();
        let given = |key: &str, otherwise: &'static str| args.text(key).map(js::trim).filter(|text| !text.is_empty()).unwrap_or(otherwise).to_owned();
        let prepared = self.market.prepare_publish(&local_id, Some(&given("license", "MIT")), Some(&given("destination", "botkins-marketplace")))?;
        let bundle = prepared.at("reviewBundle").clone();
        owner()?;
        let (bundle_id, sha) = (bundle.text("id").unwrap_or_default().to_owned(), bundle.text("sha256").unwrap_or_default().to_owned());
        if bundle_id != local_id || Some(sha.as_str()) != local.text("sha256") || library.recipe_access(&local_id, ask)?.is_none() {
            refuse!("Recipe changed or is no longer available. Start a new review.");
        }
        let author = bundle.at("author");
        let author_display = match author.as_str() {
            Some(text) => text.to_owned(),
            None => js::trim(&format!("{} ({})", author.text("name").unwrap_or_default(), author.text("id").unwrap_or_default())).to_owned(),
        };
        let version = bundle.text("version").unwrap_or_default().to_owned();
        let (license, destination, target) =
            (bundle.text("license").unwrap_or_default(), bundle.text("destination").unwrap_or_default(), bundle.text("targetPath").unwrap_or_default());
        let bytes = js::string(bundle.at("bytes"));
        let texts = bundle.list("componentText");
        let keys: Vec<Value> = bundle.at("sampleData").as_object().map(|fields| fields.keys().map(|key| json!(key)).collect()).unwrap_or_default();
        let detail = [
            format!("Recipe: {bundle_id}@{version}"),
            format!("Author: {}", js::stringify(&json!(author_display))),
            format!("License: {license}"),
            format!("Destination: {} ({target})", js::stringify(&json!(destination))),
            format!("SHA-256: {sha}"),
            format!("Size: {bytes} bytes"),
            format!("Component text ({} strings): {}", texts.len(), js::stringify(&Value::Array(texts.iter().take(6).cloned().collect()))),
            format!("Sample data keys: {}", js::stringify(&Value::Array(keys))),
            String::new(),
            "Exact public bytes:".to_owned(),
            bundle.text("publicJson").unwrap_or_default().to_owned(),
        ]
        .join("\n");
        let mut view = Map::new();
        for (key, value) in [
            ("kind", json!("permission")),
            ("review", json!(true)),
            ("title", json!(format!("Submit {bundle_id}@{version} for public review?"))),
            ("tool", json!("recipe_library")),
            ("summary", json!(format!("Review exact public bytes ({bytes} B, {license}) before submitting to {destination}."))),
            ("detail", json!(detail)),
            ("command", json!(format!("{target} ({})", js::head(&sha, 12)))),
        ] {
            view.insert(key.into(), value);
        }
        let answer = ws
            .asks
            .always_ask(
                ws,
                Asking { chat: turn.chat_id.clone(), bot: bot.to_owned(), turn: Some(turn.clone()), view, cancel: turn.cancel.clone(), ..Asking::default() },
                "what everybody can read goes out only after the person read it",
            )
            .await;
        if answer.text("action") != Some("approve") {
            return Ok(
                json!({ "status": "cancelled", "published": false, "id": bundle_id, "version": version, "sha256": sha, "message": "Publish cancelled before submission." }),
            );
        }
        owner()?;
        if library.get_recipe(&Value::String(local_id), ask)?.and_then(|now| now.text("sha256").map(str::to_owned)).as_deref() != Some(sha.as_str()) {
            refuse!("Recipe changed or is no longer available. Start a new review.");
        }
        self.market.submit_confirmed_publish(&bundle, true, &sha).await
    }
}

/// `{ ...result, surfaceId, mode, recipe }`.
fn finish(result: &mut Value, surface_id: &str, mode: &str, recipe: Value) -> Value {
    if let Some(fields) = result.as_object_mut() {
        fields.insert("surfaceId".into(), json!(surface_id));
        fields.insert("mode".into(), json!(mode));
        fields.insert("recipe".into(), recipe);
    }
    result.clone()
}

impl seams::Recipes for Recipes {
    fn can_use(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> bool {
        let state = ws.read();
        turn.see(&state, |chat| can_use_recipe_library(ws, &state, chat, Some(turn), &Self::bot_of(turn)))
    }

    fn render(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, args: &Value) -> Result<Value> {
        self.render_recipe(ws, turn, args)
    }

    fn require_event(&self, ws: &Arc<Workspace>, state: &State, chat: &str, surface: &Value, action: &Value) -> Result<String> {
        require_recipe_event(ws, state, chat, surface, action)
    }

    fn request_workflow(&self, ws: &Arc<Workspace>, chat: &str, surface: &Value, action: &Value, actor: &str) -> Option<Result<Value>> {
        Some(request_recipe_workflow(ws, self.workflows.as_ref(), &self.tickets, chat, surface, action, actor))
    }

    fn studio(&self, ws: &Arc<Workspace>, surface: &Value, data: &Value, source: Option<&str>, action: Option<&str>) -> Result<(Option<String>, Value)> {
        let recipe = Library::new(ws.dir()).pinned_studio_recipe(surface)?;
        let to = match (source, action) {
            (Some(source), Some(action)) => crate::recipe::recipe_studio_transition(&recipe, source, action),
            _ => None,
        };
        let state_id = match &to {
            Some(to) => Some(Value::String(to.clone())),
            None => surface.at("recipe").get("stateId").cloned(),
        };
        let components = resolve_recipe_studio(&recipe, data, state_id.as_ref(), &crate::recipe::ValidateOptions { allowed_publishers: None, stored: true })?;
        Ok((to, Value::Array(components)))
    }
}

impl bk_core::Recipes for Recipes {
    fn suggestions(&self, prompting: &Prompting, prompt: &str) -> String {
        recipe_suggestions(prompting.ws, prompting.state, prompting.chat, prompting.turn, &prompting.bot.id, prompt)
    }
}

/// The tools the recipes give a bot.
struct Tools(Arc<Recipes>);

impl ToolSource for Tools {
    fn tools(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Vec<Tool> {
        // A panel's refresh turn has none.
        if turn.run(&ws.read(), |run| run.panel_id.as_deref().is_some_and(|id| !id.is_empty())).unwrap_or(false) {
            return Vec::new();
        }
        vec![self.0.library_tool()]
    }
}

/// Puts the recipes in the host: the calls they answer and the tool they give, and the feature slot the
/// workspace asks for the notes of a request. Call it once, before the host starts.
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry, workflows: Arc<dyn RecipeWorkflows>) -> Result<Arc<Recipes>> {
    let recipes = Recipes::new(ws, workflows)?;
    register(ws, registry, &recipes);
    Ok(recipes)
}

/// [`install`] for recipes that are made already.
pub fn register(ws: &Arc<Workspace>, registry: &mut Registry, recipes: &Arc<Recipes>) {
    ws.put_recipes(recipes.clone());
    registry.tools(Arc::new(Tools(recipes.clone())));

    let r = recipes.clone();
    registry.call("market.recipeList", move |call| {
        let r = r.clone();
        async move { Ok(r.market.list(call.args.options(0)).await) }
    });
    let r = recipes.clone();
    registry.call("market.recipePreview", move |call| {
        let r = r.clone();
        async move { r.market.preview(call.args.at(0), call.args.at(1), &call.caller.person).await }
    });
    let r = recipes.clone();
    registry.call("market.recipeInstall", move |call| {
        let r = r.clone();
        async move { r.market.install(call.args.at(0), call.args.options(1), &call.caller.person).await }
    });
    let r = recipes.clone();
    registry.answer("market.recipeUninstall", move |call| r.market.uninstall(call.args.at(0), &call.caller.person));
    let r = recipes.clone();
    registry.answer("market.recipeDraftPreview", move |call| r.market.draft_preview(call.args.at(0), &call.caller.person));
    let r = recipes.clone();
    registry.answer("market.recipeDraftInstall", move |call| {
        r.market.draft_install(call.args.text(0).unwrap_or_default(), call.args.options(1), &call.caller.person)
    });
    let r = recipes.clone();
    registry.call("market.recipeDraftExport", move |call| {
        let r = r.clone();
        async move { r.market.draft_export(call.args.at(0), &call.caller.person).await }
    });
    let r = recipes.clone();
    registry.answer("chat.confirmRecipeWorkflow", move |call| {
        confirm_recipe_workflow(&call.ws, r.workflows.as_ref(), &r.tickets, &call.args.string(0), &call.args.string(1), call.args.at(2), &call.caller.person)
    });
}
