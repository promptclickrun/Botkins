//! What the host installs for pictures and faces: the calls, the `generate_image` tool, and what stops
//! and starts with the host. It joins `images/index.mjs`, `avatar-studio.mjs`, `downloaded-faces.mjs`
//! and the face calls of `main.mjs` to the workspace.
//!
//! Calls: `images.settings`, `images.set`, `images.setKey`, `images.test`, `images.retry`;
//! `avatars.generate`, `avatars.result`, `avatars.cancel`, `avatars.save`, `avatars.list`,
//! `avatars.read`; and, for the window of this computer only, `installedFaces`, `faceCatalog`,
//! `installFace`, `ensureFaces`, `removeFace`, `purgeFaces`, `renderGeneratedFace`.

use std::{
    path::PathBuf,
    sync::{Arc, Weak},
};

use bk_base::{Error, Json, Map, Result, Value, js, json};
use bk_core::{Answer, BoxFuture, Call, Feature, Registry, Tool, ToolSource, Turn, Use, Workspace};
use bk_state::State;
use tokio_util::sync::CancellationToken;

use crate::{
    avatar::{
        faces::DownloadedFaces,
        heads::HEAD_CAPABILITIES,
        kit::Botkin,
        market::Market,
        studio::{Studio, avatar_args, render_generated_face},
    },
    common::ASPECT_PARTS,
    maker::{IMAGE_GEN_CAPABILITY, IMAGE_METHODS, ImageMaker, Job, MAX_IMAGES, MAX_INPUTS, MAX_PROMPT, Place, Seams, settle},
    net::Network,
    settings::{IMAGE_ASPECTS, key_id},
};

/// The capability of saved generated avatars.
pub const GENERATED_AVATARS_CAPABILITY: &str = "generated-avatars-v1";
/// The capability of the avatar model setting.
pub const AVATAR_MODEL_CAPABILITY: &str = "avatar-generation-v2";
/// The avatar calls, which only the owner may make from a phone or another computer.
pub const AVATAR_METHODS: [&str; 6] = ["avatars.generate", "avatars.result", "avatars.cancel", "avatars.save", "avatars.list", "avatars.read"];
/// The calls of the window of this computer.
pub const FACE_METHODS: [&str; 7] = ["installedFaces", "faceCatalog", "installFace", "ensureFaces", "removeFace", "purgeFaces", "renderGeneratedFace"];

/// Every capability this feature announces, in the order the apps list them.
pub fn capabilities() -> Vec<&'static str> {
    let mut all = vec![IMAGE_GEN_CAPABILITY, GENERATED_AVATARS_CAPABILITY, AVATAR_MODEL_CAPABILITY];
    all.extend(HEAD_CAPABILITIES);
    all
}

/// What the host gives this feature: put one in the workspace's services before `install`, or the
/// real network, the market of the faces and no design kit are used.
#[derive(Clone)]
pub struct Setup {
    pub seams: Seams,
    pub market: Market,
    /// The folder of the design kit (`design/botkins-kit`), when there is one.
    pub kit: Option<PathBuf>,
    /// Where the faces are kept; the workspace's own folder when not given.
    pub data_dir: Option<PathBuf>,
}

impl Setup {
    /// The real network.
    pub fn new() -> Result<Self> {
        let network: Arc<dyn crate::net::Transport> = Arc::new(Network::new().map_err(Error::from)?);
        Ok(Self { seams: Seams::new(network.clone()), market: Market::new(network), kit: None, data_dir: None })
    }
}

/// The pictures and faces of a computer.
pub struct Images {
    pub maker: Arc<ImageMaker>,
    pub studio: Arc<Studio>,
    pub faces: Arc<DownloadedFaces>,
    /// Draws a Botkin for a gadget; nothing when there is no design kit.
    pub botkin: Option<Arc<Botkin>>,
    ws: Weak<Workspace>,
}

impl Feature for Images {
    fn migrate(&self, state: &mut State) {
        settle(state);
    }

    fn secrets(&self) -> Vec<String> {
        let Some(ws) = self.ws.upgrade() else { return Vec::new() };
        ["openai", "gemini", "fal", "compatible"]
            .iter()
            .filter_map(|id| key_id(id))
            .filter_map(|vault_id| ws.vault().get(vault_id))
            .filter(|key| !key.is_empty())
            .collect()
    }

    fn stop(&self, _ws: &Arc<Workspace>) -> BoxFuture<()> {
        self.studio.close();
        Box::pin(async {})
    }
}

/// The owner on this computer, or on a phone or computer that isn't a gadget or a browser.
fn may_manage_avatars(call: &Call) -> Result<()> {
    match &call.caller.device {
        None => Ok(()),
        Some(device) if call.caller.is_owner() && !matches!(device.kind.as_str(), "gadget" | "browser") => Ok(()),
        Some(_) => Err(Error::new("Only the owner can manage avatar generation from a phone or computer.")),
    }
}

fn window_only(call: &Call) -> Result<()> {
    if call.caller.is_local() { Ok(()) } else { Err(Error::coded("UNSUPPORTED", "That's not supported on this Botkins host yet.")) }
}

/// Installs the calls, the tool and the feature.
pub fn install_with(ws: &Arc<Workspace>, registry: &mut Registry, setup: Setup) -> Arc<Images> {
    let data_dir = setup.data_dir.clone().unwrap_or_else(|| ws.dir().to_path_buf());
    let faces = Arc::new(DownloadedFaces::new(&data_dir, setup.market.clone()));
    let source = faces.clone();
    let botkin = setup.kit.as_deref().and_then(|dir| Botkin::open(dir, Arc::new(move |id| source.source(id)))).map(Arc::new);
    let images = Arc::new(Images { maker: Arc::new(ImageMaker::new(setup.seams)), studio: Studio::new(&data_dir), faces, botkin, ws: Arc::downgrade(ws) });

    let maker = images.maker.clone();
    registry.call("images.settings", {
        let maker = maker.clone();
        move |call| {
            let maker = maker.clone();
            async move { Ok(maker.status(&call.ws, call.args.at(0) == &Value::Bool(true)).await) }
        }
    });
    registry.call("images.set", {
        let maker = maker.clone();
        move |call| {
            let maker = maker.clone();
            async move { maker.set(&call.ws, call.args.at(0)).await }
        }
    });
    registry.call("images.setKey", {
        let maker = maker.clone();
        move |call| {
            let maker = maker.clone();
            async move { maker.set_key(&call.ws, &call.args.string(0), call.args.at(1)).await }
        }
    });
    registry.call("images.test", {
        let maker = maker.clone();
        move |call| {
            let maker = maker.clone();
            async move { Ok(maker.test(&call.ws).await) }
        }
    });
    registry.answer("images.retry", {
        let maker = maker.clone();
        move |call| maker.retry(&call.ws, &call.args.string(0), &call.args.string(1), &call.args.string(2), None, &|_, _| true)
    });

    let studio = images.studio.clone();
    registry.answer("avatars.generate", {
        let studio = studio.clone();
        move |call| {
            may_manage_avatars(call)?;
            studio.generate(&call.ws, call.args.at(0))
        }
    });
    registry.call("avatars.result", {
        let studio = studio.clone();
        move |call| {
            let studio = studio.clone();
            async move {
                may_manage_avatars(&call)?;
                studio.result(call.args.at(0)).await
            }
        }
    });
    registry.answer("avatars.cancel", {
        let studio = studio.clone();
        move |call| {
            may_manage_avatars(call)?;
            avatar_args("avatars.cancel", &call.args.0)?;
            studio.cancel(call.args.at(0));
            Ok(Value::Null)
        }
    });
    registry.work("avatars.save", {
        let studio = studio.clone();
        move |call| {
            may_manage_avatars(call)?;
            studio.save(call.args.at(0))
        }
    });
    registry.work("avatars.list", {
        let studio = studio.clone();
        move |call| {
            may_manage_avatars(call)?;
            avatar_args("avatars.list", &call.args.0)?;
            Ok(studio.list())
        }
    });
    registry.work("avatars.read", {
        let studio = studio.clone();
        move |call| {
            may_manage_avatars(call)?;
            studio.read(call.args.at(0))
        }
    });

    let faces = images.faces.clone();
    registry.work("installedFaces", {
        let faces = faces.clone();
        move |call| {
            window_only(call)?;
            Ok(Value::Array(faces.installed()))
        }
    });
    registry.call("faceCatalog", {
        let faces = faces.clone();
        move |call| {
            let faces = faces.clone();
            async move {
                window_only(&call)?;
                Ok(Value::Array(faces.browse().await?))
            }
        }
    });
    registry.call("installFace", {
        let faces = faces.clone();
        move |call| {
            let faces = faces.clone();
            async move {
                window_only(&call)?;
                Ok(Value::Array(faces.install(&call.args.string(0)).await?))
            }
        }
    });
    registry.call("ensureFaces", {
        let faces = faces.clone();
        move |call| {
            let faces = faces.clone();
            async move {
                window_only(&call)?;
                let ids: Vec<String> = call.args.at(0).as_array().into_iter().flatten().filter_map(|id| id.as_str().map(str::to_owned)).collect();
                Ok(Value::Array(faces.ensure(&ids).await))
            }
        }
    });
    registry.call("removeFace", {
        let faces = faces.clone();
        move |call| {
            let faces = faces.clone();
            async move {
                window_only(&call)?;
                Ok(Value::Array(faces.remove(&call.args.string(0)).await?))
            }
        }
    });
    registry.call("purgeFaces", {
        let faces = faces.clone();
        move |call| {
            let faces = faces.clone();
            async move {
                window_only(&call)?;
                Ok(Value::Array(faces.purge().await))
            }
        }
    });
    registry.call("renderGeneratedFace", |call| async move {
        window_only(&call)?;
        render_generated_face(&call.args.string(0), call.args.at(1)).await
    });

    registry.tools(Arc::new(ImageTools { maker: images.maker.clone() }));
    ws.add_feature(images.clone());
    images
}

/// Installs with what the workspace's services hold, or with the real network.
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry) -> Arc<Images> {
    let setup = ws.get::<Setup>().map(|setup| (*setup).clone()).or_else(|| Setup::new().ok());
    match setup {
        Some(setup) => install_with(ws, registry, setup),
        None => {
            // The network couldn't start: pictures say so when asked; the faces still work from disk.
            let closed: Arc<dyn crate::net::Transport> = Arc::new(crate::net::Closed);
            install_with(ws, registry, Setup { seams: Seams::new(closed.clone()), market: Market::new(closed), kit: None, data_dir: None })
        }
    }
}

/// What the tool is for, as a bot reads it.
const DESCRIPTION: &str = "Make pictures from a description, or change pictures you have (their absolute paths in `images`). The pictures appear in the chat where you call this, so never send them again with MEDIA: lines. It can take a minute; call it once per picture request, with a full, specific description.";

fn schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "prompt": {"type": "string", "description": "What the picture shows, in detail: subject, setting, style, light, and any text in it."},
            "aspect_ratio": {"type": "string", "enum": IMAGE_ASPECTS, "description": "The shape. Leave it out for the person's default."},
            "count": {"type": "integer", "minimum": 1, "maximum": MAX_IMAGES, "description": "How many pictures (1 to 4). Default 1."},
            "images": {"type": "array", "items": {"type": "string"}, "maxItems": MAX_INPUTS, "description": "Absolute paths of pictures to change or use as references (from this chat or your folders)."},
            "model": {"type": "string", "description": "A model of the chosen image provider. Leave it out for the person's choice."},
        },
        "required": ["prompt"],
        "additionalProperties": false,
    })
}

pub(crate) struct ImageTools {
    pub(crate) maker: Arc<ImageMaker>,
}

impl ToolSource for ImageTools {
    fn tools(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Vec<Tool> {
        // A turn that can't show the item (no chat, a helper's chat, a panel's turn) has no tool.
        let shown = turn.with_chat(ws, |chat| !chat.extra.truthy("helper"));
        let panel = turn.run(&ws.read(), |run| run.panel_id.is_some());
        if !shown || panel != Some(false) {
            return Vec::new();
        }
        let maker = self.maker.clone();
        vec![Tool::new("generate_image", DESCRIPTION, schema(), move |used| generate(maker.clone(), used)).family("images").deferred()]
    }
}

/// Whether this turn may still change anything: it isn't stopped, the host isn't closing, and its chat
/// still has it as its turn (a helper's turn is its own).
fn turn_live(ws: &Workspace, turn: &Arc<Turn>) -> bool {
    turn.is_live() && !ws.is_closing() && (turn.child_id.is_some() || ws.active.is(turn))
}

fn refuse<T>(text: impl Into<String>) -> Result<T> {
    Err(Error::new(text))
}

/// The tool: checks what the bot gave, adds the item to the run, makes the pictures and tells what was made.
async fn generate(maker: Arc<ImageMaker>, used: Use) -> Result<Answer> {
    let (ws, turn, args) = (used.ws.clone(), used.turn.clone(), &used.args);
    let prompt = args.text("prompt").map(js::trim).unwrap_or("");
    if prompt.is_empty() {
        return refuse("Give a prompt: what the picture shows.");
    }
    if js::len(prompt) > MAX_PROMPT {
        return refuse(format!("The prompt is at most {MAX_PROMPT} characters."));
    }
    let count = if args.has("count") { js::to_number(args.at("count")) } else { 1.0 };
    if count.fract() != 0.0 || !(1.0..=MAX_IMAGES as f64).contains(&count) {
        return refuse(format!("count is a whole number from 1 to {MAX_IMAGES}."));
    }
    let count = count as usize;
    let aspect = if args.has("aspect_ratio") { args.at("aspect_ratio").as_str().unwrap_or("").to_owned() } else { maker.settings(&ws).aspect };
    if !IMAGE_ASPECTS.contains(&aspect.as_str()) {
        return refuse(format!("aspect_ratio is one of {}.", IMAGE_ASPECTS.join(", ")));
    }
    let paths: Vec<String> = match args.at("images") {
        Value::Null if !args.has("images") => Vec::new(),
        Value::Array(list) if list.len() <= MAX_INPUTS && list.iter().all(Value::is_string) => {
            list.iter().filter_map(|path| path.as_str().map(str::to_owned)).collect()
        }
        _ => return refuse(format!("images is a list of at most {MAX_INPUTS} absolute paths.")),
    };
    let model = args.text("model").map(|model| js::head(js::trim(model), 160).to_owned()).unwrap_or_default();
    if !turn_live(&ws, &turn) {
        return refuse("This turn is no longer active.");
    }
    let bot = turn.speaking();
    let chat = turn.with_chat(&ws, Clone::clone);
    let inputs = {
        let (maker, paths, chat, bot) = (maker.clone(), paths.clone(), chat.clone(), bot.clone());
        tokio::task::spawn_blocking(move || maker.inputs(&paths, &chat, &bot)).await.map_err(|_| Error::new("The pictures couldn't be read."))??
    };
    let (w, h) = ASPECT_PARTS.iter().find(|(name, _)| *name == aspect).map_or((1, 1), |(_, parts)| *parts);
    let id = bk_base::uuid();
    let mut item = Map::new();
    item.insert("id".into(), json!(id));
    item.insert("at".into(), json!(bk_base::now_ms()));
    item.insert("prompt".into(), json!(prompt));
    item.insert("status".into(), json!("working"));
    item.insert("width".into(), json!(w));
    item.insert("height".into(), json!(h));
    item.insert("count".into(), json!(count));
    item.insert("botId".into(), json!(bot));
    if !model.is_empty() {
        item.insert("model".into(), json!(model));
    }
    if !paths.is_empty() {
        item.insert("edit".into(), json!(true));
        item.insert("inputs".into(), json!(paths));
    }
    let place = Place { turn: Some(turn.clone()), run_id: turn.run_id.clone() };
    place.change(&ws, |jobs| jobs.push(Value::Object(item)));
    // Stop: the harness's signal and the turn's own end, in every harness.
    let stop = CancellationToken::new();
    let watching = (stop.clone(), used.cancel.clone(), turn.cancel.clone());
    let finished = CancellationToken::new();
    let done = finished.clone();
    tokio::spawn(async move {
        tokio::select! {
            () = watching.1.cancelled() => watching.0.cancel(),
            () = watching.2.cancelled() => watching.0.cancel(),
            () = done.cancelled() => {}
        }
    });
    let job = Job { place, id, prompt: prompt.to_owned(), aspect, count, model, bot, chat: chat.id.clone() };
    let made = maker.run(&ws, &job, inputs, stop).await;
    finished.cancel();
    match made {
        Ok(images) => {
            let (provider, model) = job_result(&ws, &turn, &job);
            let paths: Vec<&str> = images.iter().filter_map(|image| image.text("path")).collect();
            let model = if model.is_empty() { String::new() } else { format!(" ({model})") };
            let many = if images.len() == 1 { "picture" } else { "pictures" };
            Ok(Answer::Text(format!(
                "Made {} {many} with {provider}{model}. They are already shown in the chat where you called this tool, so don't send them again with MEDIA: lines. Saved as:\n{}",
                images.len(),
                paths.join("\n")
            )))
        }
        Err(failure) => refuse(failure.told()),
    }
}

/// The provider and model an item names after it was made.
fn job_result(ws: &Workspace, turn: &Arc<Turn>, job: &Job) -> (String, String) {
    let state = ws.read();
    turn.run(&state, |run| {
        run.extra
            .list("images")
            .iter()
            .find(|item| item.text("id") == Some(&job.id))
            .map(|item| (item.text("provider").unwrap_or("").to_owned(), item.text("model").unwrap_or("").to_owned()))
    })
    .flatten()
    .unwrap_or_default()
}

/// The calls this feature answers, for the coverage lists.
pub fn methods() -> Vec<&'static str> {
    IMAGE_METHODS.iter().chain(AVATAR_METHODS.iter()).chain(FACE_METHODS.iter()).copied().collect()
}
