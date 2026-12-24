//! The models a bot answers a channel's guest with (bk-guests): the chat's own choice, as a workflow
//! step reads one, asked once with no tools, no session and no files.

use std::sync::{Arc, Weak};

use bk_base::{Error, Result, Value};
use bk_computer::{Signal, feature::ComputerFeature, inference::ModelRequest, inference::stream_computer_model};
use bk_core::{BoxFuture, Workspace};
use bk_guests::{Ask, Models};
use bk_workflows::Workflows;

pub struct GuestModels {
    workflows: Weak<Workflows>,
    computer: Weak<ComputerFeature>,
}

impl GuestModels {
    pub fn new(workflows: &Arc<Workflows>, computer: &Arc<ComputerFeature>) -> Arc<Self> {
        Arc::new(Self { workflows: Arc::downgrade(workflows), computer: Arc::downgrade(computer) })
    }
}

fn closing() -> Error {
    Error::new("Botkins is closing.")
}

impl Models for GuestModels {
    fn choose(&self, ws: &Arc<Workspace>, requested: Value) -> BoxFuture<Result<Option<Value>>> {
        let (workflows, ws) = (self.workflows.upgrade(), ws.clone());
        Box::pin(async move { workflows.ok_or_else(closing)?.resolve_model_selection(&ws, &requested).await })
    }

    fn ask(&self, ws: &Arc<Workspace>, ask: Ask) -> BoxFuture<Result<String>> {
        let (computer, ws) = (self.computer.upgrade(), ws.clone());
        Box::pin(async move {
            let computer = computer.ok_or_else(closing)?;
            let request = ModelRequest { system: Some(ask.system), prompt: ask.prompt, images: Vec::new(), bot_id: ask.bot_id, chat_id: ask.chat_id };
            // The request is the turn's own answer: what it cost is booked as that, not as a worker's.
            let mut stream = stream_computer_model(&ws, computer.neighbours(), ask.choice, request, Some(Signal::of(&ask.cancel))).as_reply();
            let mut said = String::new();
            while let Some(part) = stream.next().await? {
                said.push_str(&part);
            }
            Ok(said)
        })
    }
}
