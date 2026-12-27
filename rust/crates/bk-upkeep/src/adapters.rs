//! What upkeep stands on, given by the crates that hold it: the learning policy, the hill climber, the spaces and the Proactive
//! agent. [`links_of`] makes the [`Links`] a host gives the runner, and [`install_all`] puts upkeep in the host with every pass of
//! this crate registered.
//!
//! What no crate holds yet keeps the answer of a host without it; the list is in the report of this crate.

use std::{path::Path, sync::Arc};

use bk_base::{Json, Result, Value, json};
use bk_core::{Registry, Workspace};
use bk_learning::{
    climber::Climber,
    lessons::valid_lesson,
    policy::LearningPolicy,
    profile::{BUDGET, unattended_write},
    skills::{Check, validate_skill_measure},
    text::cheap_model,
};
use bk_memory::{ground::Neighbours, live::Live};
use bk_proactive::agent::Agent;
use bk_spaces::{
    goal_workspaces::{BRIEF_MAX_LIVE, NoteList, list_goal_notes, rotate_goal_briefs},
    spaces::{Spaces, maker_of},
};
use bk_state::{Docs, State};
use bk_team::space_rules::space_share;

use crate::{
    feature::{Upkeeps, install_with},
    links::{FeedVotes, Hill, Links, MeasureCheck, Policy, Proactive, ReviewFilter, Spaces as SpaceLink},
    runner::Options,
};

/// Told the bot whose learned skills changed.
pub type Learned = Arc<dyn Fn(&str) + Send + Sync>;

/// The learning policy as upkeep reads it.
struct PolicyOf(Arc<LearningPolicy>);

impl Policy for PolicyOf {
    fn enabled(&self) -> bool {
        self.0.enabled()
    }
    fn epoch(&self) -> i64 {
        self.0.epoch()
    }
    fn allows(&self, state: &State, bot_id: &str) -> bool {
        self.0.allows(state, bot_id).unwrap_or(!self.0.enabled())
    }
    fn host_allows(&self) -> bool {
        self.0.host_on()
    }
}

/// The hill climber as upkeep reads it.
struct HillOf {
    ws: std::sync::Weak<Workspace>,
    climber: Arc<Climber>,
    learned: Option<Learned>,
}

impl Hill for HillOf {
    fn skills_changed(&self, bot_id: &str) {
        let (Some(learned), Ok(runtime)) = (self.learned.clone(), tokio::runtime::Handle::try_current()) else { return };
        let bot = bot_id.to_owned();
        runtime.spawn_blocking(move || learned(&bot));
    }

    fn valid_lesson(&self, row: &Value, slot: &str) -> bool {
        valid_lesson(row, Some(slot))
    }

    fn validate_skill_measure(&self, state: &State, measure: &Value, check: &MeasureCheck) -> std::result::Result<(), String> {
        let Some(ws) = self.ws.upgrade() else { return Err("workspace-op-invalid-value".into()) };
        let live = Live::new(&ws, state);
        let mode = if check.mode == "inverse" { Check::Inverse } else { Check::Patch };
        validate_skill_measure(measure, Some(&live), check.bot_id, check.existing, mode).map(|_| ())
    }

    fn unattended_write(&self, file: &str, before: &str, after: &str, undo_lines: &[String]) -> Option<String> {
        unattended_write(file, before, after, undo_lines, None)
    }

    fn profile_budget(&self, file: &str) -> Option<usize> {
        BUDGET.iter().find(|(name, _)| *name == file).map(|(_, lines)| *lines)
    }

    fn added_lines(&self, bot_id: &str) -> Vec<String> {
        self.climber.store().ledger(bot_id, usize::MAX, None).iter().filter_map(|change| change.text("change").map(str::to_owned)).collect()
    }

    fn goal_notes_bytes(&self, data: &Path, goal: &str) -> usize {
        list_goal_notes(data, goal, &NoteList::default()).ok().and_then(|notes| notes.number("totalBytes")).map_or(0, |bytes| bytes as usize)
    }

    fn rotate_goal_briefs(&self, data: &Path, goal: &str) {
        let _ = rotate_goal_briefs(data, goal, BRIEF_MAX_LIVE);
    }

    fn is_router_choice(&self, choice: &Value) -> bool {
        // `ROUTER_PROVIDER` of bk-router, which this crate does not need to build.
        choice.text("provider") == Some("botkins-router")
    }

    fn cheap_model(&self, choice: &Value, models: &[Value]) -> Option<Value> {
        Some(cheap_model(choice, models))
    }

    fn review_filter<'a>(&'a self, state: &'a State, bot_id: &'a str) -> ReviewFilter<'a> {
        self.climber.review_filter(state, bot_id)
    }

    fn memory_filter<'a>(&'a self, state: &'a State, bot_id: &'a str) -> ReviewFilter<'a> {
        self.climber.memory_filter(state, bot_id)
    }

    fn signals(&self, bot_id: &str) -> Vec<Value> {
        self.climber.store().signals(bot_id)
    }

    fn turns(&self, bot_id: &str) -> Value {
        self.climber.store().state(bot_id).at("turns").clone()
    }

    fn ledger(&self, bot_id: &str) -> Vec<Value> {
        self.climber.store().ledger(bot_id, usize::MAX, None)
    }

    fn open_repairs(&self, bot_id: &str) -> Vec<Value> {
        self.climber.store().open_repairs(bot_id)
    }

    fn feed_votes(&self, bot_id: &str) -> Option<FeedVotes> {
        let saved = self.climber.store().state(bot_id);
        let votes = saved.at("feedVotes");
        let epoch = bk_base::json::whole(votes.at("epoch"))?;
        let rows = votes.at("rows").as_array()?.iter().filter_map(|row| Some((row.text("id")?.to_owned(), row.text("key")?.to_owned()))).collect();
        Some(FeedVotes { epoch, rows })
    }

    fn save_feed_votes(&self, bot_id: &str, votes: FeedVotes) {
        let store = self.climber.store();
        let mut saved = store.state(bot_id);
        let rows: Vec<Value> = votes.rows.iter().map(|(id, key)| json!({"id": id.as_str(), "key": key.as_str()})).collect();
        saved["feedVotes"] = json!({"epoch": votes.epoch, "rows": rows});
        if let Err(error) = store.save_state(bot_id, &saved) {
            tracing::warn!("Upkeep could not keep the feed votes: {error}");
        }
    }

    fn retro_running(&self, bot_id: &str) -> bool {
        self.climber.is_running(bot_id)
    }
}

/// The spaces as upkeep reads them.
struct SpacesOf {
    ws: std::sync::Weak<Workspace>,
    spaces: Arc<Spaces>,
}

impl SpaceLink for SpacesOf {
    fn is_private(&self, state: &State, space_id: &str) -> bool {
        let Some(ws) = self.ws.upgrade() else { return false };
        let Some(space) = state.doc(Docs::Spaces, space_id) else { return false };
        let team = ws.team();
        maker_of(space) == "owner"
            && space_share(&team, space_id).access == "private"
            && !team.list("members").iter().any(|member| member.text("id").is_some_and(|id| id != "owner" && self.spaces.rules.can(space, id).is_some()))
    }

    fn touch(&self, state: &mut State, space_id: &str, at: i64) {
        bk_spaces::spaces::touch(state, space_id, at);
    }
}

/// The routine the Proactive agent keeps, as upkeep reads it.
struct ProactiveOf(Arc<Agent>);

impl Proactive for ProactiveOf {
    fn routine_chat(&self, state: &State, bot_id: &str, person: &str) -> Option<String> {
        let (chat, entry) = self.0.routine(state, bot_id, person)?;
        (entry.at("enabled") != &Value::Bool(false) && chat.bot_id == bot_id && chat.person() == person && !chat.is_archived()).then(|| chat.id.clone())
    }
}

/// The parts of the host that upkeep reads. A part that is not given answers as a host without it.
#[derive(Default, Clone)]
pub struct Parts {
    pub learning: Option<Arc<bk_learning::feature::Learns>>,
    pub spaces: Option<Arc<Spaces>>,
    pub proactive: Option<Arc<Agent>>,
    /// What memory asks of the host when it changes: sessions to close, prompts to rebuild, the voice context.
    pub neighbours: Option<Arc<dyn Neighbours>>,
    /// Makes the files of a bot's learned skills, and the menus that list them, again. Upkeep tells of a change with the
    /// state held, so this is run off the thread that holds it.
    pub learned: Option<Learned>,
}

/// The links of upkeep to the parts that are there.
pub fn links_of(ws: &Arc<Workspace>, parts: Parts) -> Links {
    let mut links = Links::default();
    if let Some(learning) = parts.learning {
        links.policy = Arc::new(PolicyOf(learning.policy.clone()));
        links.hill = Arc::new(HillOf { ws: Arc::downgrade(ws), climber: learning.climber.clone(), learned: parts.learned.clone() });
    }
    if let Some(spaces) = parts.spaces {
        links.spaces = Arc::new(SpacesOf { ws: Arc::downgrade(ws), spaces });
    }
    if let Some(agent) = parts.proactive {
        links.proactive = Arc::new(ProactiveOf(agent));
    }
    if let Some(neighbours) = parts.neighbours {
        links.neighbours = neighbours;
    }
    links
}

/// Puts upkeep in the host with the calls, and registers the passes of memory, people, dreaming and the feed on its runner.
pub fn install_all(ws: &Arc<Workspace>, registry: &mut Registry, parts: Parts, options: Options) -> Result<Arc<Upkeeps>> {
    let upkeeps = install_with(ws, registry, links_of(ws, parts), options);
    let passes = crate::memory::passes()
        .into_iter()
        .chain(crate::people::passes())
        .chain([
            Arc::new(crate::dreaming::Dream) as Arc<dyn crate::passes::Pass>,
            Arc::new(crate::skills_review::SkillsReview),
            Arc::new(crate::goal_study::GoalStudy),
        ])
        .chain(crate::feed::passes());
    for pass in passes {
        upkeeps.upkeep.register_pass(pass)?;
    }
    Ok(upkeeps)
}

#[cfg(test)]
mod tests {
    use std::{sync::mpsc, time::Duration};

    use bk_core::{Headless, Opening, Registry};
    use tokio_util::sync::CancellationToken;

    use super::*;

    #[tokio::test]
    async fn a_changed_learned_skill_is_passed_on_while_upkeep_holds_the_state() {
        let dir = tempfile::tempdir().expect("a folder");
        let opening =
            Opening { dir: dir.path().into(), version: "1.0.0".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() };
        let ws = Workspace::open(opening).expect("a workspace");
        let learning = bk_learning::feature::install(&ws, &mut Registry::default());
        let (tell, told) = mpsc::channel();
        let learned: Learned = Arc::new(move |bot| drop(tell.send(bot.to_owned())));
        let links = links_of(&ws, Parts { learning: Some(learning), learned: Some(learned), ..Parts::default() });
        let held = ws.write();
        links.hill.skills_changed("pip");
        drop(held);
        assert_eq!(told.recv_timeout(Duration::from_secs(10)).expect("told"), "pip");
    }
}
