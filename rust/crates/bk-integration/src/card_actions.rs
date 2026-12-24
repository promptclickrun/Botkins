//! Route each card action to the feature that owns its state and permission checks.
use std::{
    path::PathBuf,
    sync::{Arc, OnceLock, Weak},
};

use bk_base::{Error, Map, Result, Value};
use bk_cards::seams;
use bk_core::{Sent, Workspace};
use bk_engine::TurnEngine;
use bk_projects::feature::ProjectsFeature;
use bk_spaces::Spaces;
use bk_state::State;
use bk_workflows::{Manual, Workflows};

pub struct Plans(pub Weak<TurnEngine>);

impl seams::Plans for Plans {
    fn act(&self, ws: &Arc<Workspace>, chat: &str, _surface: &Value, action: &Value, actor: &str) -> Result<(Value, Option<Sent>)> {
        self.0.upgrade().ok_or_else(|| Error::new("Plans are not available."))?.plan_action(ws, chat, action, actor)
    }
}

pub struct WorkflowActions(pub Weak<Workflows>);

impl WorkflowActions {
    fn engine(&self) -> Result<Arc<Workflows>> {
        self.0.upgrade().ok_or_else(|| Error::new("Workflows are not available."))
    }
}

impl seams::Workflows for WorkflowActions {
    fn available(&self) -> bool {
        self.0.strong_count() != 0
    }

    fn find_run(&self, _ws: &Arc<Workspace>, id: &str) -> Option<Value> {
        self.engine().ok()?.get_run(id).ok()
    }

    fn respond_approval(&self, _ws: &Arc<Workspace>, run: &str, node: Option<&str>, decision: &str, note: &str) -> Result<()> {
        self.engine()?.respond_approval(run, node, &decision.into(), &note.into(), None).map(|_| ())
    }

    fn run_manual(&self, _ws: &Arc<Workspace>, workflow: &str, inputs: Map, triggered_by: &str) -> Result<Value> {
        let manual = Manual { inputs: Value::Object(inputs), triggered_by: Some(triggered_by.into()), trigger_node_id: None };
        self.engine()?.run_manual(workflow, &manual, None)
    }
}

#[derive(Default)]
pub struct GoalLetters(pub OnceLock<Weak<Spaces>>);

impl seams::Board for GoalLetters {
    fn read_goal_brief(&self, ws: &Arc<Workspace>, goal: &str, date: &str, actor: &str) -> Option<Value> {
        self.0.get()?.upgrade()?.read_goal_brief(ws, &ws.read(), goal, date, actor).ok()
    }

    fn mark_goal_letter_read(&self, ws: &Arc<Workspace>, goal: &str, date: &str, read: bool, actor: &str) -> Result<Value> {
        let board = self.0.get().and_then(Weak::upgrade).ok_or_else(|| Error::new("Goals are not available."))?;
        board.mark_goal_letter_read(ws, &ws.read(), goal, date, read, actor)
    }
}

#[derive(Default)]
pub struct ProjectFiles(pub OnceLock<Weak<ProjectsFeature>>);

impl seams::ProjectFiles for ProjectFiles {
    fn add_artifact(&self, state: &mut State, project: &str, artifact: &str) {
        if let Some(projects) = self.0.get().and_then(Weak::upgrade) {
            // Only a newly recorded result attaches automatically. Across messages the
            // index retains each id, but a project points at the newest one at this path.
            let _ = bk_projects::projects::add_artifact(state, &projects.others, project, &artifact.into(), true, true);
        }
    }
}

/// Existing Copilot sessions can have attachments even though all new turns use Next.
/// The historical workspace-owned location is the only provider-specific root.
pub struct SessionFiles;

impl seams::SessionFolders for SessionFiles {
    fn folders(&self, ws: &Workspace, session: &str) -> Vec<PathBuf> {
        if session.len() > 200
            || !session.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
            || !session.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        {
            return Vec::new();
        }
        let mut path = ws.dir().to_path_buf();
        for part in ["copilot", "session-state", session, "files"] {
            path.push(part);
            if !path.symlink_metadata().is_ok_and(|meta| meta.is_dir()) {
                return Vec::new();
            }
        }
        vec![path]
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bk_cards::seams::{Board, Plans as _, SessionFolders, Workflows as _};
    use bk_core::{Headless, Opening};
    use std::fs;
    use tempfile::TempDir;
    use tokio_util::sync::CancellationToken;

    fn workspace(dir: &TempDir) -> Arc<Workspace> {
        Workspace::open(Opening {
            dir: dir.path().join("data"),
            version: "test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .unwrap()
    }

    #[test]
    fn session_roots_are_existing_directories_with_a_single_provider_id() {
        let dir = TempDir::new().unwrap();
        let ws = workspace(&dir);
        let base = ws.dir().join("copilot/session-state");
        let files = |id: &str| SessionFiles.folders(&ws, id);
        assert!(files("new").is_empty());
        assert!(!base.exists());
        for id in ["chat-team-1.a_B", &"x".repeat(200)] {
            let folder = base.join(id).join("files");
            fs::create_dir_all(&folder).unwrap();
            assert_eq!(files(id), [folder]);
        }
        for id in ["", ".", "..", ".hidden", "-id", "parent/sub", "a\\b", "x y", &"z".repeat(201)] {
            fs::create_dir_all(base.join(id).join("files")).unwrap();
            assert!(files(id).is_empty(), "{id}");
        }
        assert!(files("a:b").is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn a_link_in_any_part_of_the_session_root_cannot_grant_access() {
        use std::os::unix::fs::symlink;
        let parts = ["copilot", "session-state", "a", "files"];
        for (index, name) in parts.iter().enumerate() {
            let dir = TempDir::new().unwrap();
            let ws = workspace(&dir);
            let parent = ws.dir().join(parts[..index].iter().collect::<PathBuf>());
            fs::create_dir_all(&parent).unwrap();
            let target = dir.path().join("other");
            fs::create_dir_all(target.join(parts[index + 1..].iter().collect::<PathBuf>())).unwrap();
            symlink(&target, parent.join(name)).unwrap();
            assert!(SessionFiles.folders(&ws, "a").is_empty(), "{name}");
        }
    }

    #[test]
    fn unavailable_services_never_report_a_successful_action() {
        let dir = TempDir::new().unwrap();
        let ws = workspace(&dir);
        let workflows = WorkflowActions(Weak::new());
        assert!(!workflows.available());
        assert!(workflows.run_manual(&ws, "workflow", Map::new(), "owner").is_err());
        assert!(workflows.respond_approval(&ws, "run", None, "approve", "").is_err());
        assert!(GoalLetters::default().mark_goal_letter_read(&ws, "goal", "2026-12-08", true, "owner").is_err());
        assert!(Plans(Weak::new()).act(&ws, "chat", &Value::Null, &Value::Null, "owner").is_err());
    }
}
