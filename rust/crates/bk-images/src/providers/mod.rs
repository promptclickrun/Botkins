//! The ways to make pictures, one module for each (`images/openai.mjs`, `azure.mjs`, `gemini.mjs`,
//! `fal.mjs`, `local.mjs`, `chatgpt.mjs`). Each takes what to make and where to make it, and gives
//! pictures as bytes. Whether those are pictures is checked by whoever called.

mod azure;
mod chatgpt;
mod fal;
mod gemini;
mod local;
mod openai;

use std::{sync::Arc, time::Duration};

use bk_core::BoxFuture;
use tokio_util::sync::CancellationToken;

pub use azure::{AZURE_EDIT_VERSION, azure, azure_origin, azure_route};
pub use chatgpt::{AppServer, Codex, RpcFailure, chatgpt, limit_words, picture_of};
pub use fal::{FAL_DEFAULT_MODEL, FAL_MODELS, FAL_QUEUE, fal};
pub use gemini::{GEMINI_BASE, GEMINI_DEFAULT_MODEL, GEMINI_MODELS, GEMINI_REVISION, gemini, pictures_of_interaction};
pub use local::{a1111, comfy_graph, comfyui};
pub use openai::{ApiRequest, EditForm, OPENAI_BASE, OPENAI_DEFAULT_MODEL, OPENAI_MODELS, Sizes, compatible, images_api, openai, pictures_of, refused_openai};

use crate::{error::ImageError, net::Transport};

/// A picture to change or to use as a reference.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Input {
    pub bytes: Vec<u8>,
    pub mime: String,
    pub name: String,
}

/// What to make.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Req {
    pub prompt: String,
    pub aspect: String,
    pub count: usize,
    pub model: String,
    pub inputs: Vec<Input>,
}

/// A picture as a provider gave it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Picture {
    pub bytes: Vec<u8>,
}

/// Says how far a picture is: some words, and a share from 0 to 1 when that is known.
pub type Progress = Arc<dyn Fn(&str, Option<f64>) + Send + Sync>;

/// Where and how a provider is reached.
#[derive(Clone)]
pub struct Ctx {
    pub transport: Arc<dyn Transport>,
    /// The provider's own key, or Azure Foundry's.
    pub key: Option<String>,
    /// The address of a server the person set; empty for a provider with its own.
    pub base: String,
    /// Whether that server is on this computer or the private network.
    pub local: bool,
    pub endpoint: String,
    pub api_version: String,
    /// Azure's route: "auto", "images" or "mai".
    pub route: String,
    /// Ends when the person stops the turn.
    pub cancel: CancellationToken,
    /// How long one request may take.
    pub timeout: Option<Duration>,
    pub progress: Progress,
    pub codex: Option<Arc<dyn Codex>>,
    /// How often a queue is looked at; each provider has its own default.
    pub poll: Option<Duration>,
    /// How long a queue may take; each provider has its own default.
    pub limit: Option<Duration>,
    /// ComfyUI's seed, which is random when none is given.
    pub seed: Option<u32>,
}

impl Ctx {
    /// A context that reaches nothing, for a provider that is told everything.
    pub fn new(transport: Arc<dyn Transport>) -> Self {
        Self {
            transport,
            key: None,
            base: String::new(),
            local: false,
            endpoint: String::new(),
            api_version: String::new(),
            route: "auto".into(),
            cancel: CancellationToken::new(),
            timeout: None,
            progress: Arc::new(|_, _| {}),
            codex: None,
            poll: None,
            limit: None,
            seed: None,
        }
    }

    pub(crate) fn limits(&self, secrets: &[String]) -> crate::net::Limits {
        crate::net::Limits::new(&self.cancel, self.timeout, secrets)
    }

    /// The address of a local server, which pictures it names must be on.
    pub(crate) fn local_base(&self) -> Option<&str> {
        (self.local && !self.base.is_empty()).then_some(self.base.as_str())
    }
}

/// A provider: what to make, and where, in; pictures out.
pub type Adapter = Arc<dyn Fn(Req, Ctx) -> BoxFuture<Result<Vec<Picture>, ImageError>> + Send + Sync>;

/// The provider for each id in settings.
pub fn adapters() -> Vec<(&'static str, Adapter)> {
    fn adapter<F, Fut>(run: F) -> Adapter
    where
        F: Fn(Req, Ctx) -> Fut + Send + Sync + 'static,
        Fut: std::future::Future<Output = Result<Vec<Picture>, ImageError>> + Send + 'static,
    {
        Arc::new(move |req, ctx| Box::pin(run(req, ctx)))
    }
    vec![
        ("openai", adapter(|req, ctx| async move { openai(&req, &ctx).await })),
        ("chatgpt", adapter(|req, ctx| async move { chatgpt(&req, &ctx).await })),
        ("foundry", adapter(|req, ctx| async move { azure(&req, &ctx).await })),
        ("gemini", adapter(|req, ctx| async move { gemini(&req, &ctx).await })),
        ("fal", adapter(|req, ctx| async move { fal(&req, &ctx).await })),
        ("compatible", adapter(|req, ctx| async move { compatible(&req, &ctx).await })),
        ("a1111", adapter(|req, ctx| async move { a1111(&req, &ctx).await })),
        ("comfyui", adapter(|req, ctx| async move { comfyui(&req, &ctx).await })),
    ]
}
