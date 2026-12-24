//! What voice needs of the host: its local speech programs (listing a model does not install or
//! launch it), Codex's live voice, and what the window does for it.
use bk_base::Result;
use bk_core::Workspace;
use bk_credentials::keystore::KeyStore;
use bk_voice::{
    bundle::{Places, resolve_ptts, resolve_sherpa},
    desk::Shell,
    feature::Config,
    installer::NetworkFetcher,
    local::{LocalOptions, LocalSpeech, Process},
    voice::{Adapter, CodexHelper, LocalHelper, LocalModels},
};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Weak},
};

struct Speech {
    ws: Weak<Workspace>,
    local: Arc<LocalSpeech>,
    codex: Option<Arc<dyn CodexHelper>>,
}

impl Adapter for Speech {
    fn local(&self) -> Option<Arc<dyn LocalHelper>> {
        Some(self.local.clone())
    }
    fn local_models(&self) -> Option<Arc<dyn LocalModels>> {
        Some(self.local.clone())
    }
    fn codex(&self) -> Option<Arc<dyn CodexHelper>> {
        self.codex.clone()
    }
    fn permit(&self) -> Result<()> {
        self.ws.upgrade().map_or(Ok(()), |ws| ws.require_ai_sharing())
    }
}

/// The window's part: the system's dictation, and peer to peer while a live call is open.
struct Window(Weak<Workspace>);

impl Shell for Window {
    fn dictate(&self) {
        if let Some(ws) = self.0.upgrade() {
            ws.host.start_dictation();
        }
    }
    fn peer_to_peer(&self, on: bool) {
        if let Some(ws) = self.0.upgrade() {
            ws.host.peer_to_peer(on);
        }
    }
}

fn programs(bin: &Path, ptts: Option<PathBuf>, sherpa: Option<PathBuf>) -> (Option<PathBuf>, Option<PathBuf>) {
    let places = |named| Places::here(named, bk_core::assets::resources(), bin.to_owned());
    (resolve_ptts(&places(ptts)), resolve_sherpa(&places(sherpa)))
}

pub fn config(ws: &Arc<Workspace>, keys: Option<Arc<dyn KeyStore>>, codex: Option<Arc<dyn CodexHelper>>) -> Result<Config> {
    let executable = std::env::current_exe()?;
    let named = |name| std::env::var_os(name).filter(|path| !path.is_empty()).map(PathBuf::from);
    let (ptts, sherpa) = programs(executable.parent().unwrap_or(&executable), named("BOTKINS_PTTS_BIN"), named("BOTKINS_SHERPA_BIN"));
    let owner = Arc::downgrade(ws);
    let config = Config { keys, ..Default::default() };
    let speech = LocalSpeech::new(LocalOptions {
        data_dir: ws.dir().to_owned(),
        fetcher: NetworkFetcher::new()?,
        ptts,
        sherpa,
        runner: Arc::new(Process),
        log: config.log.clone(),
        changed: Arc::new(move || {
            if let Some(ws) = owner.upgrade() {
                ws.mark("voice");
            }
        }),
    });
    Ok(Config { adapter: Arc::new(Speech { ws: Arc::downgrade(ws), local: speech, codex }), shell: Some(Arc::new(Window(Arc::downgrade(ws)))), ..config })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn uses_named_speech_programs_without_installing_or_running_them() {
        let temp = tempfile::tempdir().unwrap();
        let bin = temp.path();
        let ptts = bin.join("chosen-ptts");
        let sherpa = bin.join("chosen-sherpa");
        assert_eq!(programs(bin, None, None), (None, None));
        for file in [&ptts, &sherpa] {
            std::fs::write(file, b"test stub").unwrap();
        }
        assert_eq!(programs(bin, Some(ptts.clone()), Some(sherpa.clone())), (Some(ptts), Some(sherpa)));
    }
}
