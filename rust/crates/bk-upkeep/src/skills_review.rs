//! `skills-review`: each day, a learned skill whose review is due is kept, retired or given more time
//! (`createSkillsReviewUpkeepPass`). It asks no model.

use bk_base::{Result, Value, json};
use bk_learning::skills::{review_due, review_run};

use crate::passes::{Cadence, Ctx, DueCtx, Fut, Pass};

/// The pass that reviews the skills a bot has learned.
pub struct SkillsReview;

/// The skills a bot has learned, as the state holds them.
fn learned(upkeep: &std::sync::Arc<crate::runner::Upkeep>, bot_id: &str) -> Result<Vec<Value>> {
    let ws = upkeep.workspace()?;
    let state = ws.read();
    Ok(state.bot(bot_id).and_then(|bot| bot.extra.get("learnedSkills")).and_then(Value::as_array).cloned().unwrap_or_default())
}

impl Pass for SkillsReview {
    fn id(&self) -> &str {
        "skills-review"
    }

    fn scopes(&self) -> &[&'static str] {
        &["bot"]
    }

    fn cadence(&self) -> Cadence {
        Cadence::Daily
    }

    fn uses_model(&self) -> bool {
        false
    }

    fn due<'a>(&'a self, due: &'a DueCtx<'a>) -> Fut<'a, Result<bool>> {
        Box::pin(async move {
            let Some(bot_id) = due.bot_id else { return Ok(false) };
            Ok(review_due(&learned(due.upkeep, bot_id)?, due.now))
        })
    }

    fn run<'a>(&'a self, ctx: &'a Ctx) -> Fut<'a, Result<Option<Value>>> {
        Box::pin(async move {
            let Some(bot_id) = ctx.bot_id.as_deref() else { return Ok(None) };
            let skills = learned(&ctx.upkeep, bot_id)?;
            if !review_due(&skills, ctx.now) {
                return Ok(None);
            }
            let hill = &ctx.upkeep.links.hill;
            let (signals, ledger) = (hill.signals(bot_id), hill.ledger(bot_id));
            let turns = Some(hill.turns(bot_id)).filter(|turns| !turns.is_null()).unwrap_or_else(|| json!({}));
            let ran = crate::memory::with_copy(&ctx.upkeep, |env| review_run(Some(env.ground), bot_id, &skills, &signals, &turns, &ledger, ctx.now))?;
            if ran.operations.is_empty() {
                return Ok(None);
            }
            Ok(Some(json!({"summary": ran.summary.unwrap_or_default(), "workspaceOps": ran.operations})))
        })
    }
}
