//! The model provider owns Foundry credentials. Cards owns the index of files shared with a chat.

use std::{
    path::{Path, PathBuf},
    sync::{Arc, Weak},
};

use bk_base::{Json, Result};
use bk_cards::{
    Cards,
    artifact_events::ArtifactEvents,
    artifacts::{Artifacts, Ctx, Record},
};
use bk_core::Workspace;
use bk_images::{
    feature::Setup,
    seams::{Foundry, Pictures},
};
use bk_plans::Plans;
use bk_state::Chat;

struct Azure(Weak<Plans>);

impl Azure {
    fn field(&self, name: &str) -> String {
        self.0.upgrade().and_then(|plans| plans.foundry_config().text(name).map(str::to_owned)).unwrap_or_default()
    }
}

impl Foundry for Azure {
    fn endpoint(&self) -> String {
        self.field("endpoint")
    }
    fn api_version(&self) -> String {
        self.field("apiVersion")
    }
    fn has_key(&self) -> bool {
        self.0.upgrade().is_some_and(|p| p.signins().has_token("foundry"))
    }
    fn key(&self) -> Option<String> {
        self.0.upgrade()?.signins().token("foundry").filter(|k| !k.is_empty())
    }
}

struct Files {
    ws: Weak<Workspace>,
    events: Arc<ArtifactEvents>,
    index: Arc<Artifacts>,
}

impl Files {
    fn new(ws: &Arc<Workspace>, cards: &Cards) -> Self {
        Self { ws: Arc::downgrade(ws), events: cards.events.clone(), index: cards.artifacts.clone() }
    }
}

impl Pictures for Files {
    fn roots(&self, chat: &Chat, bot: &str) -> Vec<PathBuf> {
        let Some(ws) = self.ws.upgrade() else { return Vec::new() };
        let state = ws.read();
        self.events.roots(&ws, &state, chat, bot).into_iter().map(PathBuf::from).collect()
    }

    fn recorded_in(&self, chat: &str, path: &Path) -> bool {
        path.to_str().is_some_and(|path| self.index.recorded_in(path, chat))
    }

    fn record(&self, path: &Path, bot: &str, chat: &str) {
        let (Some(ws), Some(path)) = (self.ws.upgrade(), path.to_str()) else { return };
        let record = Record { bot_id: bot.to_owned(), chat_id: Some(chat.to_owned()), source: "media".into(), ..Record::default() };
        self.index.record(&Ctx { ws: &ws, state: &ws.read() }, path, &record);
    }
}

pub fn setup(ws: &Arc<Workspace>, plans: &Arc<Plans>, cards: &Cards) -> Result<Setup> {
    let mut setup = Setup::new()?;
    setup.seams.foundry = Some(Arc::new(Azure(Arc::downgrade(plans))));
    setup.seams.codex = Some(Arc::new(crate::image_codex::PlansCodex::of(plans)));
    setup.seams.pictures = Arc::new(Files::new(ws, cards));
    setup.kit = bk_core::assets::find("design/botkins-kit");
    Ok(setup)
}

#[cfg(test)]
mod tests {
    use super::*;
    use bk_core::{Headless, Opening, Registry};
    use bk_images::{
        maker::{ImageMaker, Seams},
        net::Closed,
    };
    use bk_state::Bot;
    use tokio_util::sync::CancellationToken;

    #[tokio::test]
    async fn a_file_in_another_folder_has_to_be_recorded_in_the_same_chat() {
        let root = tempfile::tempdir().unwrap();
        let ws = Workspace::open(Opening {
            dir: root.path().join("data"),
            version: "test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .unwrap();
        let cards = bk_cards::install(&ws, &mut Registry::default()).unwrap();
        let files = Arc::new(Files::new(&ws, &cards));
        let mut seams = Seams::new(Arc::new(Closed));
        seams.pictures = files.clone();
        let maker = ImageMaker::new(seams);
        let chat = |id: &str| Chat { id: id.into(), bot_id: "bot".into(), ..Default::default() };
        {
            let mut state = ws.write();
            state.bots_mut().push(Bot { id: "bot".into(), name: "Ada".into(), ..Default::default() });
            state.push_chat(chat("one"));
            state.push_chat(chat("two"));
        }
        let folder = ws.dir().join("files/bot");
        std::fs::create_dir_all(&folder).unwrap();
        let picture = root.path().join("picture.png");
        let own = folder.join("own.png");
        let mut png = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x04\0\0\0\x04".to_vec();
        png.resize(45, 0);
        for path in [&picture, &own] {
            std::fs::write(path, &png).unwrap()
        }
        let accepts = |id: &str, path: &Path| maker.inputs(&[path.to_string_lossy().into_owned()], &chat(id), "bot").is_ok();
        assert!(accepts("two", &own));
        assert!(!accepts("one", &picture));
        files.record(&picture, "bot", "one");
        assert!(accepts("one", &picture));
        assert!(!accepts("two", &picture));
        #[cfg(unix)]
        {
            let alias = folder.join("alias.png");
            std::os::unix::fs::symlink(&picture, &alias).unwrap();
            assert!(accepts("one", &alias));
            assert!(!accepts("two", &alias));
        }
        let path = bk_base::os::realpath(&picture).unwrap();
        assert_eq!(cards.artifacts.ids_at(path.to_str().unwrap()).len(), 1);
    }
}
