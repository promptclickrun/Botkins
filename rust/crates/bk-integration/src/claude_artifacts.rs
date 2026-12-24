//! What the Claude artifacts feature reaches in the rest of the host (`bk_claude_artifacts::feature::Links`), as
//! `claude-artifacts.mjs` does in `recordPublished` and `setModel`: a published page is noted in the artifacts the
//! cards own, put in the chat's project, and the model is saved the way the preferences save a setting.
//!
//! Nothing is copied. The index is the one the cards and `artifacts::ProjectArtifacts` share, the project list is the
//! one `bk_projects::projects` keeps, and the setting goes through `PrefsFeature::set_preferences`.
//!
//! The state is held only for the one call into the index or the projects, never across another call and never
//! while the caller holds it: the feature does not hold it when it calls here. The projects and the preferences
//! are weak, and can be given after this is built, since the feature that owns it may be put in before them.

use std::{
    path::Path,
    sync::{Arc, OnceLock, Weak},
};

use bk_base::{Error, Json, Result, Value, json};
use bk_cards::artifacts::{Artifacts as Index, Ctx, Record};
use bk_claude_artifacts::feature::{Links, Recorded};
use bk_core::Workspace;
use bk_prefs::feature::PrefsFeature;
use bk_projects::feature::ProjectsFeature;

/// What the index calls a page published on claude.ai.
const SOURCE: &str = "claude";

/// The artifacts, the projects and the settings of the host, for the Claude artifacts feature.
pub struct ClaudeLinks {
    index: Arc<Index>,
    projects: OnceLock<Weak<ProjectsFeature>>,
    prefs: OnceLock<Weak<PrefsFeature>>,
}

impl ClaudeLinks {
    /// Records into this index. Without [`connect`](Self::connect) a page is recorded but not put in a project,
    /// and the model is not saved.
    pub fn new(index: Arc<Index>) -> Self {
        Self { index, projects: OnceLock::new(), prefs: OnceLock::new() }
    }

    /// Gives the projects and the preferences once they are installed. Only the first call counts.
    pub fn connect(&self, projects: &Arc<ProjectsFeature>, prefs: &Arc<PrefsFeature>) {
        let _ = self.projects.set(Arc::downgrade(projects));
        let _ = self.prefs.set(Arc::downgrade(prefs));
    }
}

fn held<T>(cell: &OnceLock<Weak<T>>, missing: &str) -> Result<Arc<T>> {
    cell.get().ok_or_else(|| Error::new(missing))?.upgrade().ok_or_else(|| Error::new("Botkins is closing"))
}

impl Links for ClaudeLinks {
    fn record(&self, ws: &Arc<Workspace>, path: &Path, entry: &Recorded) -> Option<String> {
        let record = Record {
            bot_id: entry.bot_id.clone(),
            chat_id: Some(entry.chat_id.clone()),
            message_index: i64::try_from(entry.message_index).ok(),
            source: SOURCE.into(),
            time: Some(entry.time),
            url: Some(entry.url.clone()),
            title: Some(entry.title.clone()),
        };
        let state = ws.read();
        let artifact = self.index.record(&Ctx { ws, state: &state }, &path.to_string_lossy(), &record)?;
        artifact.text("id").map(str::to_owned)
    }

    fn add_to_project(&self, ws: &Arc<Workspace>, project: &str, artifact: &str) -> Result<()> {
        let projects = held(&self.projects, "Projects are not available.")?;
        bk_projects::projects::add_artifact(&mut ws.write(), &projects.others, project, &Value::from(artifact), false, false)?;
        Ok(())
    }

    fn set_model(&self, ws: &Arc<Workspace>, model: &str) -> Result<()> {
        held(&self.prefs, "Settings are not available.")?.set_preferences(ws, &json!({ "claudeArtifactModel": model }), None)
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use bk_base::json;
    use bk_core::{Event, Headless, Opening, Registry};
    use bk_prefs::{feature::Setup, neighbours::Alone};
    use bk_projects::{browse::Folders, others::Others, projects, prs::PullRequests};
    use bk_state::{Bot, Chat};
    use tempfile::TempDir;
    use tokio_util::sync::CancellationToken;

    use super::*;
    use crate::artifacts::ProjectArtifacts;

    struct World {
        _dir: TempDir,
        ws: Arc<Workspace>,
        index: Arc<Index>,
        links: ClaudeLinks,
        projects: Arc<ProjectsFeature>,
        project: String,
    }

    fn world() -> World {
        let dir = TempDir::new().unwrap();
        let root = bk_base::os::realpath(dir.path()).unwrap();
        let ws = Workspace::open(Opening {
            dir: root.join("data"),
            version: "test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .unwrap();
        let index = Arc::new(Index::new(&ws).unwrap());
        let others = Others { artifacts: Arc::new(ProjectArtifacts::new(index.clone(), Arc::downgrade(&ws))), ..Others::default() };
        std::fs::create_dir_all(root.join("home")).unwrap();
        let mut registry = Registry::default();
        let folders = Folders::new(root.join("home"), "linux", Some(Vec::new()));
        let projects = bk_projects::feature::install_with(&ws, &mut registry, others, folders, PullRequests::new(None, Some(Vec::new())));
        let prefs = bk_prefs::feature::install(&ws, &mut registry, Setup { neighbours: Arc::new(Alone), native_browser_default: false, link_looks: json!({}) });
        let links = ClaudeLinks::new(index.clone());
        links.connect(&projects, &prefs);
        let project = {
            let mut state = ws.write();
            state.bots_mut().push(Bot { id: "bot".into(), name: "Ada".into(), ..Bot::default() });
            state.push_chat(Chat { id: "chat".into(), bot_id: "bot".into(), ..Chat::default() });
            projects::create(&mut state, Some(&json!({ "name": "Launch", "folder": root.to_string_lossy() })), 1).unwrap()
        };
        World { _dir: dir, ws, index, links, projects, project }
    }

    impl World {
        /// A local copy of a page, where the feature keeps them.
        fn page(&self, name: &str) -> PathBuf {
            let folder = self.ws.dir().join("claude-artifacts");
            std::fs::create_dir_all(&folder).unwrap();
            let path = folder.join(name);
            std::fs::write(&path, "<html></html>").unwrap();
            bk_base::os::realpath(path).unwrap()
        }

        fn published(&self, title: &str, message: usize) -> Recorded {
            Recorded {
                bot_id: "bot".into(),
                chat_id: "chat".into(),
                message_index: message,
                time: 1_000,
                title: title.into(),
                url: format!("https://claude.ai/public/artifacts/{title}"),
            }
        }

        fn record(&self, title: &str, message: usize) -> String {
            let path = self.page(&format!("{title}.html"));
            self.links.record(&self.ws, &path, &self.published(title, message)).expect("a page of a bot of the chat")
        }

        fn stored(&self) -> Vec<String> {
            projects::get(&self.ws.read(), &self.project).unwrap().texts("artifacts").into_iter().map(str::to_owned).collect()
        }

        fn model(&self) -> Option<String> {
            self.ws.read().settings().text("claudeArtifactModel").map(str::to_owned)
        }
    }

    #[test]
    fn the_index_and_the_project_get_the_same_artifact_id() {
        let w = world();
        let path = w.page("report.html");
        let id = w.links.record(&w.ws, &path, &w.published("Report", 3)).expect("recorded");
        w.links.add_to_project(&w.ws, &w.project, &id).unwrap();

        assert!(w.index.known().has_id(&id));
        assert_eq!(w.index.ids_at(&path.to_string_lossy()), vec![id.clone()]);
        assert_eq!(w.stored(), vec![id.clone()]);

        let state = w.ws.read();
        let (_, shown) = w.index.entry(&Ctx { ws: &w.ws, state: &state }, &id, &|_| true, None).expect("its file is there");
        assert_eq!(shown.text("id"), Some(id.as_str()));
        assert_eq!(shown.text("source"), Some("claude"));
        assert_eq!(shown.text("botId"), Some("bot"));
        assert_eq!(shown.text("chatId"), Some("chat"));
        assert_eq!(shown.whole("messageIndex"), Some(3));
        assert_eq!(shown.text("name"), Some("Report"));
        assert_eq!(shown.text("url"), Some("https://claude.ai/public/artifacts/Report"));
        let through_the_project = w.projects.others.artifacts.entry(&state, &id);
        assert_eq!(through_the_project.as_ref().and_then(|artifact| artifact.text("id")), Some(id.as_str()));
    }

    #[test]
    fn recording_a_message_again_keeps_its_artifact_and_another_message_makes_another() {
        let w = world();
        let path = w.page("report.html");
        let first = w.links.record(&w.ws, &path, &w.published("Report", 3)).unwrap();
        assert_eq!(w.links.record(&w.ws, &path, &w.published("Report", 3)).as_deref(), Some(first.as_str()));
        let later = w.links.record(&w.ws, &path, &w.published("Report", 4)).unwrap();
        assert_ne!(first, later);
        assert_eq!(w.index.ids_at(&path.to_string_lossy()), vec![first.clone(), later.clone()]);

        w.links.add_to_project(&w.ws, &w.project, &first).unwrap();
        w.links.add_to_project(&w.ws, &w.project, &later).unwrap();
        w.links.add_to_project(&w.ws, &w.project, &first).unwrap();
        assert_eq!(w.stored(), vec![first, later]);
    }

    #[test]
    fn what_is_not_there_is_not_recorded_and_changes_nothing() {
        let w = world();
        w.ws.write().bots_mut().push(Bot { id: "other".into(), name: "Bo".into(), ..Bot::default() });
        let path = w.page("report.html");
        let said = |recorded: Recorded| w.links.record(&w.ws, &path, &recorded);

        assert!(said(Recorded { bot_id: "nobody".into(), ..w.published("Report", 1) }).is_none(), "no such bot");
        assert!(said(Recorded { bot_id: "other".into(), ..w.published("Report", 1) }).is_none(), "a bot that is not in the chat");
        assert!(said(Recorded { chat_id: "no-chat".into(), ..w.published("Report", 1) }).is_none(), "no such chat");
        let gone = w.ws.dir().join("claude-artifacts").join("gone.html");
        assert!(w.links.record(&w.ws, &gone, &w.published("Gone", 1)).is_none(), "no such file");
        assert!(w.index.ids_at(&path.to_string_lossy()).is_empty());
        assert!(w.index.ids_at(&gone.to_string_lossy()).is_empty());

        let id = said(w.published("Report", 1)).unwrap();
        let unknown_project = w.links.add_to_project(&w.ws, "no-project", &id).unwrap_err();
        assert_eq!(unknown_project.to_string(), "Unknown project");
        let unknown_artifact = w.links.add_to_project(&w.ws, &w.project, "no-such-id").unwrap_err();
        assert_eq!(unknown_artifact.to_string(), "This artifact no longer exists.");
        assert!(w.stored().is_empty());
    }

    #[test]
    fn a_project_at_its_limit_refuses_and_the_page_stays_recorded() {
        let w = world();
        let mut kept = Vec::new();
        for number in 0..projects::MAX_PROJECT_ARTIFACTS {
            let id = w.record(&format!("page-{number}"), number);
            w.links.add_to_project(&w.ws, &w.project, &id).unwrap();
            kept.push(id);
        }
        let extra = w.record("one-too-many", projects::MAX_PROJECT_ARTIFACTS);
        let refused = w.links.add_to_project(&w.ws, &w.project, &extra).unwrap_err();
        assert_eq!(refused.to_string(), "A project holds up to 200 artifacts. Remove one first.");
        assert!(w.index.known().has_id(&extra));
        assert_eq!(w.stored().len(), projects::MAX_PROJECT_ARTIFACTS);
        assert!(!w.stored().contains(&extra));
    }

    #[test]
    fn the_model_is_saved_as_a_setting_and_a_wrong_one_is_refused() {
        let w = world();
        let heard = Arc::new(parking_lot::Mutex::new(Vec::<String>::new()));
        let told = heard.clone();
        let _listening = w.ws.events.on(move |_, event| {
            if let Event::Told { name: "settings", about } = event {
                told.lock().push(about.to_string());
            }
        });

        w.links.set_model(&w.ws, "opus").unwrap();
        assert_eq!(w.model().as_deref(), Some("opus"));
        assert_eq!(*heard.lock(), vec![r#"["claudeArtifactModel"]"#.to_owned()], "told like any setting");

        let refused = w.links.set_model(&w.ws, "gpt-4").unwrap_err();
        assert_eq!(refused.to_string(), "Choose haiku, sonnet, or opus for Claude artifacts.");
        assert_eq!(w.model().as_deref(), Some("opus"));
        assert_eq!(heard.lock().len(), 1);
    }

    #[test]
    fn before_it_is_connected_a_page_is_recorded_and_the_rest_is_refused() {
        let w = world();
        let alone = ClaudeLinks::new(w.index.clone());
        let path = w.page("report.html");
        let id = alone.record(&w.ws, &path, &w.published("Report", 1)).expect("the index is all it needs");
        assert!(w.index.known().has_id(&id));
        assert_eq!(alone.add_to_project(&w.ws, &w.project, &id).unwrap_err().to_string(), "Projects are not available.");
        assert_eq!(alone.set_model(&w.ws, "sonnet").unwrap_err().to_string(), "Settings are not available.");
        assert!(w.stored().is_empty());
        assert_ne!(w.model().as_deref(), Some("sonnet"));
    }
}
