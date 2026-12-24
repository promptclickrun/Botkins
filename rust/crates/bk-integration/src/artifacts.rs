//! The artifacts a project keeps (desktop/projects.mjs `addArtifact`, `artifacts`, `attached`),
//! served from the index of desktop/artifacts.mjs that the cards own.
//!
//! The index is shared, not copied. The state is never taken here: a lookup that needs it is given
//! the one its caller already holds, and one that needs the index alone does not ask for it.

use std::sync::{Arc, Weak};

use bk_base::Value;
use bk_cards::artifacts::{Artifacts as Index, Ctx};
use bk_core::Workspace;
use bk_projects::others::Artifacts;
use bk_state::State;

/// What a project asks of the artifact index.
pub struct ProjectArtifacts {
    index: Arc<Index>,
    /// Weak, so the workspace that owns the index is not kept alive by the project feature it hosts.
    ws: Weak<Workspace>,
}

impl ProjectArtifacts {
    pub fn new(index: Arc<Index>, ws: Weak<Workspace>) -> Self {
        Self { index, ws }
    }
}

impl Artifacts for ProjectArtifacts {
    fn indexed(&self, id: &str) -> bool {
        self.index.known().has_id(id)
    }

    fn entry(&self, state: &State, id: &str) -> Option<Value> {
        let ws = self.ws.upgrade()?;
        self.index.entry(&Ctx { ws: &ws, state }, id, &|_| true, None).map(|(_, artifact)| artifact)
    }

    fn with_path(&self, path: &str) -> Vec<String> {
        self.index.ids_at(path)
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use bk_base::{Json, json};
    use bk_cards::artifacts::Record;
    use bk_core::{Headless, Opening};
    use bk_projects::{others::Others, projects};
    use bk_state::{Bot, Chat};
    use tempfile::TempDir;
    use tokio_util::sync::CancellationToken;

    use super::*;

    struct World {
        _dir: TempDir,
        root: PathBuf,
        ws: Arc<Workspace>,
        index: Arc<Index>,
        others: Others,
        project: String,
    }

    fn world() -> World {
        let dir = TempDir::new().unwrap();
        // As the product names a file: on Windows without the `\\?\` that `canonicalize` puts before it.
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
        let project = {
            let mut state = ws.write();
            state.bots_mut().push(Bot { id: "bot".into(), name: "Ada".into(), ..Bot::default() });
            state.push_chat(Chat { id: "chat".into(), bot_id: "bot".into(), ..Chat::default() });
            projects::create(&mut state, Some(&json!({ "name": "Launch", "folder": root.to_string_lossy() })), 1).unwrap()
        };
        World { _dir: dir, root, ws, index, others, project }
    }

    impl World {
        fn file(&self, name: &str) -> String {
            let path = self.root.join(name);
            std::fs::write(&path, name).unwrap();
            path.to_string_lossy().into_owned()
        }

        /// The artifact the bot showed in a message of its chat.
        fn record(&self, path: &str, message: i64) -> String {
            let state = self.ws.read();
            let record = Record {
                bot_id: "bot".into(),
                chat_id: Some("chat".into()),
                message_index: Some(message),
                source: "tool".into(),
                time: Some(message),
                ..Record::default()
            };
            let artifact = self.index.record(&Ctx { ws: &self.ws, state: &state }, path, &record).expect("a file of a bot of the chat");
            artifact.text("id").unwrap().to_owned()
        }

        fn attach(&self, id: &str, dedupe_path: bool) -> Vec<String> {
            projects::add_artifact(&mut self.ws.write(), &self.others, &self.project, &json!(id), false, dedupe_path).unwrap()
        }

        fn stored(&self) -> Vec<String> {
            projects::get(&self.ws.read(), &self.project).unwrap().texts("artifacts").into_iter().map(str::to_owned).collect()
        }
    }

    #[test]
    fn two_messages_showing_one_file_are_two_artifacts_at_one_path() {
        let w = world();
        let path = w.file("report.txt");
        let (first, second) = (w.record(&path, 1), w.record(&path, 2));
        assert_ne!(first, second);
        assert_eq!(w.others.artifacts.with_path(&path), vec![first, second]);
        assert!(w.others.artifacts.with_path(&w.file("other.txt")).is_empty());
    }

    #[test]
    fn attaching_puts_the_newest_first_and_a_repeat_moves_to_the_front() {
        let w = world();
        let (a, b) = (w.record(&w.file("a.txt"), 1), w.record(&w.file("b.txt"), 2));
        assert_eq!(w.attach(&a, false), vec![a.clone()]);
        assert_eq!(w.attach(&b, false), vec![b.clone(), a.clone()]);
        assert_eq!(w.attach(&a, false), vec![a.clone(), b.clone()]);
        assert_eq!(w.attach(&a, false), vec![a.clone(), b.clone()]);
        assert_eq!(w.stored(), vec![a, b]);
    }

    #[test]
    fn dedupe_path_replaces_the_other_messages_of_the_same_file_only() {
        let w = world();
        let path = w.file("report.txt");
        let (early, late) = (w.record(&path, 1), w.record(&path, 2));
        let other = w.record(&w.file("other.txt"), 3);
        assert_eq!(w.attach(&early, false), vec![early.clone()]);
        assert_eq!(w.attach(&other, false), vec![other.clone(), early.clone()]);
        assert_eq!(w.attach(&late, false), vec![late.clone(), other.clone(), early.clone()], "kept apart without dedupe");
        assert_eq!(w.attach(&early, true), vec![early.clone(), other.clone()], "the same file once");
    }

    #[test]
    fn a_file_that_is_gone_stays_indexed_until_the_artifacts_are_listed() {
        let w = world();
        let (kept, gone) = (w.record(&w.file("kept.txt"), 1), w.record(&w.file("gone.txt"), 2));
        w.attach(&kept, false);
        w.attach(&gone, false);
        std::fs::remove_file(w.root.join("gone.txt")).unwrap();

        let state = w.ws.read();
        assert!(w.others.artifacts.indexed(&gone), "the index is not told about the disk");
        assert!(w.others.artifacts.entry(&state, &gone).is_none());
        assert!(w.others.artifacts.entry(&state, &kept).is_some());
        let project = projects::get(&state, &w.project).unwrap();
        assert_eq!(projects::attached(project, &w.others), vec![gone.clone(), kept.clone()]);
        let shown = projects::listed(&state, &w.others);
        assert_eq!(shown[0].texts("artifacts"), vec![gone.as_str(), kept.as_str()]);
        drop(state);

        let items = projects::artifacts(&mut w.ws.write(), &w.others, &w.project).unwrap();
        let ids: Vec<&str> = items.list("items").iter().map(|item| item.text("id").unwrap()).collect();
        assert_eq!(ids, vec![kept.as_str()]);
        assert_eq!(w.stored(), vec![kept]);
    }

    #[test]
    fn a_bot_that_is_gone_takes_its_artifacts_off_the_list() {
        let w = world();
        let id = w.record(&w.file("a.txt"), 1);
        w.attach(&id, false);
        w.ws.write().bots_mut().clear();

        let items = projects::artifacts(&mut w.ws.write(), &w.others, &w.project).unwrap();
        assert!(items.list("items").is_empty());
        assert!(w.stored().is_empty());
        assert!(projects::get(&w.ws.read(), &w.project).unwrap().at("artifacts").is_null());
    }

    #[test]
    fn attaching_what_is_gone_is_refused_and_removing_what_is_not_attached_is_not() {
        let w = world();
        let (a, b) = (w.record(&w.file("a.txt"), 1), w.record(&w.file("b.txt"), 2));
        w.attach(&a, false);
        let refused = projects::add_artifact(&mut w.ws.write(), &w.others, &w.project, &json!("no-such-id"), false, false);
        assert_eq!(refused.unwrap_err().to_string(), "This artifact no longer exists.");
        assert_eq!(projects::add_artifact(&mut w.ws.write(), &w.others, &w.project, &json!("no-such-id"), true, false).unwrap(), vec![a.clone()]);
        assert_eq!(projects::remove_artifact(&mut w.ws.write(), &w.others, &w.project, &json!(b)).unwrap(), vec![a.clone()]);
        assert!(projects::remove_artifact(&mut w.ws.write(), &w.others, &w.project, &json!(a)).unwrap().is_empty());
        assert!(w.stored().is_empty());
    }

    #[test]
    fn without_its_workspace_the_adapter_finds_no_entry_but_still_knows_the_index() {
        let w = world();
        let id = w.record(&w.file("a.txt"), 1);
        let orphan = ProjectArtifacts::new(w.index.clone(), Weak::new());
        assert!(orphan.indexed(&id));
        assert!(orphan.entry(&w.ws.read(), &id).is_none());
    }
}
