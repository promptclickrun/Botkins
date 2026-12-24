//! `goal-study`: each night a bot studies the owner's open goals and what the owner said in chats only they read
//! (`createGoalStudyPass`). The questions and the answer's rules are in `bk_spaces::goal_study`; this is the pass around them.

use std::collections::HashSet;

use bk_base::{Json, Result, Value, json};
use bk_core::{Event, Tool};
use bk_memory::guard::is_bot_id;
use bk_spaces::goal_study::{
    ChangeSet, INSTRUCTIONS, LearningPrivate, MAX_INPUT_TOKENS, MAX_OUTPUT_TOKENS, Prepared, StudyContext, finish, goal_read_tool, goal_read_tool_spec,
    has_owner_chat_activity_since, letter_events, prepare,
};

use crate::{
    memory::{Env, with_env},
    passes::{Cadence, Ctx, DueCtx, Fut, Pass},
    runner::ModelAsk,
    staging::promote::Outcome,
};

/// The pass that studies goals.
pub struct GoalStudy;

fn context<'a>(env: &'a Env, ctx: &'a Ctx, bot_id: &'a str, review: bk_spaces::goal_study::ReviewFilter<'a>, erased: &'a HashSet<String>) -> StudyContext<'a> {
    StudyContext {
        bot_id,
        now: ctx.now,
        last_run_at: ctx.last_run_at,
        time_zone: Some(ctx.time_zone.as_str()).filter(|zone| !zone.is_empty()),
        host_key: env.ground.host_id(),
        learning: env.policy_on(),
        review: Some(review),
        erased,
    }
}

/// The tool the model reads goals with while it studies: only the goals it was shown.
fn read_tool(allowed: HashSet<String>) -> Tool {
    let spec = goal_read_tool_spec();
    let tool = Tool::new(
        spec.text("name").unwrap_or("goal_read").to_owned(),
        spec.text("description").unwrap_or_default().to_owned(),
        spec.at("parameters").clone(),
        move |used| {
            let allowed = allowed.clone();
            async move {
                let answer = {
                    let state = used.ws.read();
                    goal_read_tool(&state, used.ws.dir(), &allowed, &used.args)?
                };
                Ok(bk_core::Answer::Json(answer))
            }
        },
    );
    tool.family("board").reads()
}

fn change_set_value(set: &ChangeSet, cost: f64) -> Value {
    json!({
        "summary": set.summary,
        "targets": set.targets,
        "workspaceOps": set.workspace_ops,
        "_promotedLetters": set.promoted_letters,
        "cost": cost,
    })
}

impl Pass for GoalStudy {
    fn id(&self) -> &str {
        "goal-study"
    }

    fn scopes(&self) -> &[&'static str] {
        &["bot"]
    }

    fn cadence(&self) -> Cadence {
        Cadence::Nightly
    }

    fn due<'a>(&'a self, due: &'a DueCtx<'a>) -> Fut<'a, Result<bool>> {
        Box::pin(async move {
            let Some(bot_id) = due.bot_id.filter(|id| is_bot_id(id)) else { return Ok(false) };
            with_env(due.upkeep, |env| {
                let review = env.links.hill.review_filter(env.state, bot_id);
                Ok(has_owner_chat_activity_since(env.state, env.ground, bot_id, due.last_run_at, Some(&*review)))
            })
        })
    }

    fn run<'a>(&'a self, ctx: &'a Ctx) -> Fut<'a, Result<Option<Value>>> {
        Box::pin(async move {
            let Some(bot_id) = ctx.bot_id.as_deref().filter(|id| is_bot_id(id)) else { return Ok(None) };
            let prepared = with_env(&ctx.upkeep, |env| {
                let review = env.links.hill.review_filter(env.state, bot_id);
                let erased = env.erased_hashes();
                let study = context(env, ctx, bot_id, &*review, &erased);
                let private = |space: Option<&str>| space.is_some_and(|id| env.links.spaces.is_private(env.state, id));
                let learning_private: Option<LearningPrivate<'_>> = if env.policy_on() { Some(&private) } else { None };
                prepare(env.state, env.ground, env.ground.dir(), &study, learning_private)
            })?;
            let Some(prepared) = prepared else { return Ok(None) };
            let (reply, cost) = if prepared.ask {
                let allowed: HashSet<String> = prepared.goals.iter().filter_map(|goal| goal.text("id").map(str::to_owned)).collect();
                let answer = ctx
                    .ask_model(ModelAsk {
                        instructions: INSTRUCTIONS.into(),
                        prompt: prepared.prompt.clone(),
                        tools: vec![read_tool(allowed)],
                        max_input_tokens: Some(i64::from(MAX_INPUT_TOKENS)),
                        max_output_tokens: Some(i64::from(MAX_OUTPUT_TOKENS)),
                        routine: true,
                        ..ModelAsk::default()
                    })
                    .await?;
                (Some(answer.text), answer.api_cost)
            } else {
                (None, 0.0)
            };
            let set = with_env(&ctx.upkeep, |env| finish_with(env, ctx, bot_id, &prepared, reply.as_deref()))?;
            Ok(set.map(|set| change_set_value(&set, cost)))
        })
    }

    fn on_promoted<'a>(&'a self, ctx: &'a Ctx, promoted: &'a Outcome, change_set: &'a Value) -> Fut<'a, Result<()>> {
        Box::pin(async move {
            let (Some(bot_id), Some(letters)) = (ctx.bot_id.as_deref(), change_set.at("_promotedLetters").as_array().filter(|letters| !letters.is_empty()))
            else {
                return Ok(());
            };
            let paths: HashSet<String> = promoted
                .ledger_row
                .as_ref()
                .map(|row| row.list("targets"))
                .unwrap_or_default()
                .iter()
                .filter_map(|target| target.text("path").map(str::to_owned))
                .collect();
            let ws = ctx.upkeep.workspace()?;
            let bot = ws.read().bot(bot_id).and_then(|bot| serde_json::to_value(bot).ok()).unwrap_or(Value::Null);
            let held = ChangeSet { summary: String::new(), targets: Vec::new(), workspace_ops: Vec::new(), promoted_letters: letters.clone() };
            for about in letter_events(&held, &paths, bot_id, &bot) {
                ws.tell(Event::Told { name: "goal.letter", about });
            }
            Ok(())
        })
    }
}

fn finish_with(env: &Env, ctx: &Ctx, bot_id: &str, prepared: &Prepared, reply: Option<&str>) -> Result<Option<ChangeSet>> {
    let review = env.links.hill.review_filter(env.state, bot_id);
    let erased = env.erased_hashes();
    let study = context(env, ctx, bot_id, &*review, &erased);
    finish(env.ground, env.ground.dir(), &study, prepared, reply.map(|text| (text, None)))
}
