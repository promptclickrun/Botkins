//! What a session tells while a turn runs, written to the run, the chat and the live reply.
//!
//! An event is written down where it arrives, one after the other: the connection to the harness
//! gives an answer only when every event before it was handled. So when a message is answered,
//! everything that happened on the way to the answer is in the run already.
//!
//! Follows the event handlers of `executeTurn` and `memberTurn`, `sendTurn`, `sendOrRecover` and
//! `streamDelta` in desktop/desktop/workspace.mjs.

use std::sync::{Arc, LazyLock};

use bk_base::{Error, Json, JsonMut, Map, Value, js, json, now_ms};
use bk_core::{Said, Turn, Workspace, rules};
use bk_proto::session::{Sent, Told};
use bk_state::State;
use bk_talk::{
    activity::{is_reaction_call, record_activity_apart},
    canvas::{record_canvas, record_progress},
};
use regex::Regex;

use crate::{
    TurnEngine,
    harness::{Failure, Open},
    holder::Holder,
    session::{Session, drafting},
    start::Given,
};

/// What features add to a request when it is sent (`Registry::adds`), in this order.
pub const ADDED: [&str; 6] = ["recall", "dismissals", "dismissedCards", "teamHint", "noteHandoff", "goalLeads"];

/// How often a reply under way is saved, for a restart in the middle of it.
const CHECKPOINT_MS: i64 = 2000;

impl TurnEngine {
    /// Sends a turn's message, or goes on with one that a restart cut off. `note` is Botkins' own
    /// word to the bot: no speaker is put in front of it.
    pub(crate) async fn send_turn(
        self: &Arc<Self>,
        ws: &Arc<Workspace>,
        turn: &Arc<Turn>,
        session: &mut Session,
        bot: &str,
        input: Map,
        note: bool,
    ) -> Result<Sent, Failure> {
        ws.inbox().validate(&ws.read(), turn)?;
        let sent = self.send_or_recover(ws, turn, session, bot, input, note).await;
        self.steering_over(turn).await;
        {
            let mut state = turn.state();
            state.live.live_check = false;
            state.more.shift_remove("liveCheck");
        }
        ws.mark("live");
        sent
    }

    async fn send_or_recover(
        self: &Arc<Self>,
        ws: &Arc<Workspace>,
        turn: &Arc<Turn>,
        session: &mut Session,
        bot: &str,
        mut input: Map,
        note: bool,
    ) -> Result<Sent, Failure> {
        let cut = || ws.is_closing() || !turn.is_live();
        if cut() {
            return Ok(Sent::default());
        }
        let recovering = turn.recovering && !turn.state().more.truthy("continues");
        if !note {
            self.check_plan(ws, turn)?;
        }
        if !recovering && !note {
            match self.claim_reactions(ws, turn) {
                Claimed::Nothing => {}
                Claimed::Silent => return Ok(Sent { text: bk_talk::silent_reply::SILENT.into(), ..Sent::default() }),
                Claimed::Instead(prompt) => input.put("prompt", prompt),
                Claimed::After(context) => {
                    let prompt = input.text("prompt").unwrap_or_default().to_owned() + &context;
                    input.put("prompt", prompt);
                }
            }
        }
        let route = turn.state().more.at("route").clone();
        let checkpoint = turn.run(&ws.read(), |run| run.extra.at("recovery").clone()).unwrap_or_default();
        // An earlier version kept the message and where its turn began, but not what the model was
        // sent.
        let mut checkpoint = if recovering && checkpoint.is_null() { json!({"input": input, "botId": bot, "route": route}) } else { checkpoint };
        if recovering && checkpoint.at("input").is_object() && checkpoint.text("botId") == Some(bot) {
            match self.go_on(ws, turn, bot, &checkpoint, session.open.begun.native.get().is_some()).await? {
                GoesOn::Finished(text) => {
                    turn.state().live.stream.clear();
                    return Ok(Sent { text, ..Sent::default() });
                }
                GoesOn::With(message) => input = message,
            }
        } else {
            checkpoint = if checkpoint.is_object() { checkpoint } else { json!({}) };
            checkpoint.drop_field("draft");
            checkpoint.put("input", input.clone());
            checkpoint.put("botId", bot);
            checkpoint.put("route", route);
        }
        if cut() {
            return Ok(Sent::default());
        }
        if recovering {
            // Its files and the records it names have to be there still.
            let state = ws.read();
            let chat = rules::chat(&state, &turn.chat_id)?;
            let at = state.run(&turn.run_id).and_then(|run| rules::message_of_run(chat, run));
            if let Some(message) = at.and_then(|at| chat.messages.get(at)) {
                ws.mentions().resolve(ws, &state, chat, message.extra.at("mentions"), message.extra.object("author"))?;
                crate::options::attachments(&message.attachments.clone().map_or(Value::Null, Value::Array))?;
            }
        }
        checkpoint.drop_field("eventId");
        checkpoint.put(crate::cut_off::SEEN, now_ms());
        turn.change_run(&mut ws.write(), |run| {
            // A command in the background goes on beside another try of the same turn.
            run.extra.list_mut(crate::cut_off::OPEN_CALLS).retain(|call| call.truthy("left"));
            if run.extra.list(crate::cut_off::OPEN_CALLS).is_empty() {
                run.extra.shift_remove(crate::cut_off::OPEN_CALLS);
            }
            run.extra.put("recovery", checkpoint);
        });

        // Match the exact request before adding the local clock or speaker
        // context. Never strip user-supplied text to make a request eligible.
        input.set("goal", self.goal_for(ws, turn)?);
        if !recovering && !note {
            crate::harness::completion::start(ws, &session.open, &mut input);
        }
        let prompt = self.told_prompt(ws, turn, session, bot, input.text("prompt").unwrap_or_default(), note, recovering);
        input.put("prompt", prompt);
        // The wait for the first word is measured from here, the same way for every turn.
        let now = now_ms();
        let first = {
            let mut state = turn.state();
            let first = !state.more.has("sentAt");
            if first {
                state.more.put("sentAt", now);
            }
            first
        };
        if first {
            self.mark_time(turn, "sent");
        }
        input.set("meter", self.meter_for(ws, turn));
        session.send(ws, input).await
    }

    /// What a turn that was cut off goes on with, or the reply it had finished after all.
    async fn go_on(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>, bot: &str, checkpoint: &Value, native: bool) -> Result<GoesOn, Failure> {
        let recovered = ws.asks.recover(ws, turn).await?;
        if let Some(terminal) = recovered.as_ref().and_then(|recovered| recovered.text("terminal")) {
            return Ok(GoesOn::Finished(terminal.to_owned()));
        }
        let state = ws.read();
        let no_output = state.run(&turn.run_id).is_some_and(|run| run.extra.truthy("noOutput"));
        let draft = checkpoint.text("draft").unwrap_or_default();
        {
            let mut held = turn.state();
            held.live.stream = if no_output { String::new() } else { draft.to_owned() };
            held.more.put("showingDraft", !no_output);
        }
        let mut told: Vec<String> = recovered.as_ref().and_then(|recovered| recovered.text("prompt")).map(str::to_owned).into_iter().collect();
        if let Some(chat) = state.chat(&turn.chat_id) {
            let added = |message: &&bk_state::Message| message.extra.text("steeredRunId") == Some(&turn.run_id) && !message.extra.truthy("joined");
            let from = turn.state().live.first;
            for message in chat.messages.since(from).filter(added) {
                let who =
                    Some(bk_core::people::agent_speaker(message.extra.object("from"))).filter(|who| !who.is_empty()).unwrap_or_else(|| "The person".into());
                let files: Vec<&str> = message.attachments.iter().flatten().filter_map(|file| file.text("path")).collect();
                let files = if files.is_empty() { String::new() } else { format!("\nAttached: {}", files.join(", ")) };
                let quoted = bk_talk::canvas::quoted_prompt(message.words(), message.extra.text("quote"));
                told.push(format!("{who} added during this turn: {quoted}{}{files}", message.extra.text("context").unwrap_or_default()));
            }
        }
        if checkpoint.truthy("waitingShells") {
            told.push("The reply was waiting for background work. A launch receipt is not completion. Verify the existing job and its output before taking further action.".into());
        }
        // Native recovery restores results only after verifying a receipt.
        // Never smuggle a restricted display string in through the user prompt.
        for job in checkpoint.list(crate::cut_off::ENDED_JOBS).iter().filter(|_| !native) {
            let (label, output) = (job.text("label").unwrap_or("a command"), job.text("output").unwrap_or_default());
            told.push(format!("This background work has ended. Do not start it again: {label}\n{output}"));
        }
        if !draft.is_empty() {
            told.push(format!("Earlier partial reply:\n{draft}"));
        }
        let progress: Vec<String> = state
            .run(&turn.run_id)
            .into_iter()
            .flat_map(|run| run.steps.iter())
            .filter(|step| !step.id.starts_with("plugin-note-") && !step.id.starts_with("botkins-note-"))
            .filter(|step| step.extra.text("botId").is_none_or(|of| of == bot))
            .map(|step| {
                if native {
                    return format!("{}: {}", step.status.as_deref().unwrap_or_default(), step.name.as_deref().unwrap_or("tool"));
                }
                let output = step.output.as_deref().filter(|output| !output.is_empty()).map(|output| format!(" — {}", js::tail(output, 300)));
                format!("{}: {}{}", step.status.as_deref().unwrap_or("undefined"), step.label.as_deref().unwrap_or("undefined"), output.unwrap_or_default())
            })
            .collect();
        if !progress.is_empty() {
            told.push(format!("Recorded tool activity:\n{}", progress[progress.len().saturating_sub(12)..].join("\n")));
        }
        let mut original = checkpoint.object("input").cloned().unwrap_or_default();
        original.shift_remove("fleet");
        let large = checkpoint.truthy("payloadStage") || checkpoint.at("payloadStages").truthy(bot);
        let switched = checkpoint.at("filtered").truthy(bot) || checkpoint.at("failover").truthy(bot);
        if (large || switched) && told.is_empty() {
            // Nothing was done yet: the request is sent again as it was.
            return Ok(GoesOn::With(original));
        }
        let asked = original.text("prompt").unwrap_or_default();
        let prompt = crate::recovery::unfinished(asked, &told.join("\n\n"));
        original.put("prompt", prompt);
        Ok(GoesOn::With(original))
    }

    /// The message as the model is told it: who it is from, what time it is, and what else a person's
    /// own request brings to mind.
    #[allow(clippy::too_many_arguments)]
    fn told_prompt(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, session: &Session, bot: &str, asked: &str, note: bool, recovering: bool) -> String {
        let state = ws.read();
        let Some(chat) = state.chat(&turn.chat_id) else { return asked.to_owned() };
        let run = state.run(&turn.run_id);
        let people = ws.people(&state);
        let agent = turn.sender.agent().is_some();
        let request = match run {
            Some(run) if !note && run.extra.truthy("planTurn") => self.plan_prompt(ws, &state, chat, run, asked),
            _ => asked.to_owned(),
        };
        let mut prompt =
            if note { request } else { people.speaker_prompt(&request, chat, run, &turn.sender, Said { labelled: rules::is_group(chat), ..Said::default() }) };
        if !note && !recovering && run.is_some_and(|r| r.extra.at("retriedRevision").as_u64().is_some_and(|v| v > 0)) {
            prompt.push_str("\n\n[Botkins] This is a retry. Follow the latest changes above. Verify earlier actions before continuing. If an action might have happened and you cannot check, ask before repeating it.");
        }
        let given = turn.parts.get::<Given>();
        let zone = given.as_ref().and_then(|given| given.message.extra.text("tz").map(str::to_owned));
        let zone = zone.or_else(|| run.and_then(|run| run.extra.at("recovery").text("tz").map(str::to_owned)));
        let clock = self.time_line(ws, &state, chat, zone.as_deref(), !note && !agent, &session.harness);
        if !clock.is_empty() {
            prompt += "\n\n";
            prompt += &clock;
        }
        if note {
            return prompt;
        }
        // Each is added to the live request alone, never to what is kept for a restart.
        let own = run.is_some_and(|run| run.panel_id.is_none());
        let wanted: Vec<&str> = ADDED
            .into_iter()
            .filter(|name| match *name {
                "recall" => !recovering && bot == chat.bot_id && !agent,
                "dismissals" | "dismissedCards" => !recovering && own && !agent,
                "noteHandoff" => !recovering && !agent,
                "goalLeads" => !agent,
                _ => true,
            })
            .collect();
        drop(state);
        let session = format!("{}\0{}", session.harness, session.open.id);
        let said = given.as_ref().and_then(|given| given.message.text.as_deref()).unwrap_or(asked);
        let sending = bk_core::Sending { ws, turn, bot, request: asked, said, session: &session };
        for name in wanted {
            prompt += &ws.registry().added(name, &sending);
        }
        prompt
    }

    /// Writes one event down.
    pub(crate) fn happened(self: &Arc<Self>, ws: &Arc<Workspace>, open: &Arc<Open>, told: &Told) {
        let turn = &open.turn;
        // The people of the chat changed while something ran: nothing of it is theirs to see.
        if turn.state().more.truthy("discardPrivateOutput") {
            return;
        }
        let Told { kind, data, id, agent_id, .. } = told;
        let kind = kind.as_str();
        let agent = agent_id.as_deref();
        let own = agent.is_none();
        if own && open.begun.native.get().is_some() && told.turn == turn.run_id {
            crate::outcomes::observe(turn, kind, data);
        }
        // The text of a plan belongs to its reader, not to the live reply.
        if matches!(kind, "assistant.message_delta" | "assistant.message") && turn.run(&ws.read(), drafting).unwrap_or(false) {
            return;
        }
        if kind == "session.compaction_complete" && own {
            self.compacted(ws, turn, open);
        }
        if own && data.at("parentToolCallId").is_null() {
            match kind {
                "tool.execution_start" | "session.background_wait" => self.text_before_work(ws, turn, data, kind == "session.background_wait"),
                "assistant.message_boundary" => {
                    // A completed native output item is still unmarked. Leave
                    // it in work until the turn succeeds without new work or
                    // steering. A late boundary cannot cut another item.
                    let current = {
                        let held = turn.state();
                        !held.more.truthy("routerHold")
                            && !held.live.stream.is_empty()
                            && data.filled("messageId").is_some_and(|id| held.live.source_message_id.as_ref().and_then(Value::as_str) == Some(id))
                    };
                    if current {
                        let event = turn.cut_in(&mut ws.write(), bk_talk::transcript::Boundary::Message);
                        if let Some(said) = event {
                            ws.tell(said);
                        }
                    }
                }
                "assistant.message_phase" => {
                    let current = bk_talk::transcript::observe_source(&mut turn.state().live, data);
                    if current && data.text("phase") == Some("commentary") {
                        self.text_before_work(ws, turn, data, true);
                    }
                }
                "assistant.message" => {
                    let mut state = ws.write();
                    let mut split = None;
                    if turn.run(&state, |run| run.extra.truthy("noOutput")) == Some(false) {
                        let changed = {
                            let mut held = turn.state();
                            if !held.more.truthy("routerHold") && held.live.split_before(data) {
                                drop(held);
                                split = turn.cut_in(&mut state, bk_talk::transcript::Boundary::Message);
                                held = turn.state();
                            }
                            let before = held.live.stream.len();
                            bk_talk::transcript::whole_message(&mut held.live, data);
                            let changed = held.live.stream.len() != before;
                            if changed {
                                record_progress(&mut held.live, false);
                            }
                            changed
                        };
                        if changed {
                            self.keep_draft(&mut state, turn, true);
                        }
                    }
                    drop(state);
                    if let Some(said) = split {
                        ws.tell(said);
                    }
                    self.reveal(ws, turn);
                    ws.mark("live");
                }
                _ => {}
            }
        }
        if matches!(kind, "tool.execution_start" | "tool.execution_complete" | "tool.shell_output") {
            let event = json!({"type": kind, "data": data, "agentId": agent});
            ws.artifacts().tool(ws, turn, &open.bot, &event);
        }
        if own && matches!(kind, "assistant.message_delta" | "assistant.reasoning_delta" | "tool.execution_start" | "assistant.message") {
            self.first_token(ws, turn);
            if matches!(kind, "assistant.message_delta" | "assistant.message")
                && data.filled(if kind == "assistant.message_delta" { "deltaContent" } else { "content" }).is_some()
            {
                self.mark_time(turn, "firstText");
            }
        }
        match kind {
            "assistant.message_delta" => {
                if own {
                    self.stream(ws, turn, data);
                }
            }
            "assistant.intent" if own => {
                turn.state().intent = data.text("intent").unwrap_or_default().to_owned();
                ws.mark("live");
            }
            "user.message" if own => {
                self.preview_cache(ws, turn);
                let steering = data.text("delivery") == Some("steering");
                if steering {
                    self.steer_read(ws, turn, data.yes("interrupted"));
                } else {
                    crate::steer::nothing_added(turn);
                }
                turn.change_run(&mut ws.write(), |run| {
                    // The first one of a turn is where a fork of the chat can begin.
                    if !run.extra.has("eventId") {
                        run.extra.set("eventId", id.clone());
                    }
                    if run.extra.at("recovery").at("input").is_object() && !steering {
                        run.extra.object_mut("recovery").set("eventId", id.clone());
                    }
                });
            }
            "session.todos_changed" => {
                let (engine, ws, turn, session) = (self.clone(), ws.clone(), turn.clone(), open.id.clone());
                tokio::spawn(async move { engine.read_todos(&ws, &turn, &session).await });
            }
            "turn.timing" => {
                if own {
                    self.merge_times(turn, data.at("phases"));
                    self.record_tool_schema(ws, turn, data);
                }
            }
            "session.goal" => self.goal_moved(ws, turn, data),
            "native.receipt" if own && open.begun.native.get().is_some() && told.turn == turn.run_id => {
                if let (Some(access), Some(id), Some(digest)) = (open.begun.access.get(), data.filled("toolCallId"), data.filled("digest"))
                    && digest.len() == 64
                    && digest.bytes().all(|byte| byte.is_ascii_hexdigit())
                {
                    turn.change_run(&mut ws.write(), |run| {
                        if run.extra.at("recovery").is_object() {
                            run.extra.object_mut("recovery").object_mut("nativeReceipts").put(id, json!({"digest":digest,"access":access}));
                        }
                    });
                }
            }
            // The harness says it before the call's own receipt, so the call is never seen as done in between.
            "job.left_running" => {
                turn.change_run(&mut ws.write(), |run| crate::cut_off::note_left_running(run, data.text("toolCallId").unwrap_or_default()));
            }
            "job.ended" => {
                let output = ws.scrub(data.at("result").text("content").unwrap_or_default());
                turn.change_run(&mut ws.write(), |run| crate::cut_off::note_ended(run, data.text("toolCallId").unwrap_or_default(), &output));
            }
            _ => self.write_activity(ws, turn, open, kind, data, agent),
        }
        if kind == "session.background_wait" || kind == "session.background_resumed" {
            // The live engine owns the job. After a restart its command can't be run again safely.
            turn.change_run(&mut ws.write(), |run| {
                if run.extra.at("recovery").is_object() {
                    run.extra.object_mut("recovery").set("waitingShells", (kind == "session.background_wait").then_some(true));
                }
            });
        }
        static STOPPABLE: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"^(?:subagent\.|tool\.(?:execution_(?:start|complete)|backgrounded)|task\.)").expect("a fixed pattern"));
        if STOPPABLE.is_match(kind) {
            self.mark_stoppable(ws, turn, open);
        }
    }

    /// Writes down a tool event that didn't come from the session itself: of one call among several
    /// that a tool made for the model.
    pub fn inner_event(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>, event: &Value) {
        let open = self.open.lock().values().find(|open| Arc::ptr_eq(&open.turn, turn)).cloned();
        let Some(open) = open.filter(|_| turn.is_live()) else { return };
        let told = Told {
            session_id: open.id.clone(),
            turn: turn.run_id.clone(),
            kind: event.text("type").unwrap_or_default().to_owned(),
            data: event.at("data").clone(),
            id: event.text("id").map(str::to_owned),
            agent_id: event.text("agentId").map(str::to_owned),
        };
        match &open.hears {
            crate::harness::Hears::Turn => self.happened(ws, &open, &told),
            crate::harness::Hears::Told(tell) => tell(event),
            _ => {}
        }
    }

    /// Text before a tool call is an update of its own. A reaction's turn that really works is shown.
    fn text_before_work(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>, data: &Value, waiting: bool) {
        static SERVER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^mcp__[^_]+__").expect("a fixed pattern"));
        let name = SERVER.replace(data.text("toolName").unwrap_or_default(), "").into_owned();
        let works = !name.is_empty() && !is_reaction_call(data) && name != "emote";
        let hidden = turn.run(&ws.read(), crate::send::hidden).unwrap_or(false);
        if hidden && works {
            self.show_reaction(ws, turn);
        }
        if turn.state().more.truthy("routerHold") {
            crate::steer::hold_interim(turn);
        } else if self.reveal(ws, turn) {
            // Some providers only label the preceding message at the cut.
            if let Some(phase @ ("commentary" | "final_answer")) = data.text("phase") {
                bk_talk::transcript::observe_source(&mut turn.state().live, &bk_base::json!({"phase":phase}));
            }
            let boundary = if waiting {
                bk_talk::transcript::Boundary::Wait { progress_only: data.yes("progressOnly") || data.yes("progress") }
            } else {
                bk_talk::transcript::tool_boundary(&name)
            };
            let said = turn.cut_in(&mut ws.write(), boundary);
            if let Some(said) = said {
                ws.tell(said);
                ws.channels().interim(ws, turn);
            }
        } else {
            turn.state().live.stream.clear();
        }
    }

    fn show_reaction(&self, ws: &Workspace, turn: &Turn) {
        turn.change_run(&mut ws.write(), |run| {
            run.extra.put("revealed", true);
            if !run.extra.truthy("inbox") {
                run.extra.shift_remove("notify");
            }
        });
        ws.mark("live");
    }

    /// Whether a turn may be shown now: a reaction's once its text can no longer be an answer of
    /// nothing, every other one always.
    fn reveal(&self, ws: &Workspace, turn: &Turn) -> bool {
        if !turn.run(&ws.read(), crate::send::hidden).unwrap_or(false) {
            return true;
        }
        if bk_talk::silent_reply::may_be_silent(&turn.state().live.stream) {
            return false;
        }
        self.show_reaction(ws, turn);
        true
    }

    /// Adds a piece of the reply. Each message of a turn is a paragraph of its own.
    fn stream(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, data: &Value) {
        if turn.run(&ws.read(), |run| run.extra.truthy("noOutput")).unwrap_or(true) {
            return;
        }
        let piece = data.text("deltaContent").unwrap_or_default();
        let held_back = {
            let mut state = turn.state();
            if !state.more.truthy("routerHold") && state.live.split_before(data) {
                drop(state);
                let event = turn.cut_in(&mut ws.write(), bk_talk::transcript::Boundary::Message);
                if let Some(said) = event {
                    ws.tell(said);
                }
                state = turn.state();
            }
            if !bk_talk::transcript::observe_source(&mut state.live, data) {
                return;
            }
            if !piece.is_empty() && state.more.truthy("showingDraft") {
                state.live.stream.clear();
                state.more.put("showingDraft", false);
            }
            let live = &mut state.live;
            let message = data.at("messageId");
            if !message.is_null() {
                if live.source_message_id.as_ref() != Some(message) {
                    live.source_text = Some(String::new());
                }
                live.source_message_id = Some(message.clone());
                live.source_text.get_or_insert_default().push_str(piece);
            }
            if !js::trim(piece).is_empty() {
                live.stream_time.get_or_insert_with(now_ms);
                record_progress(live, true);
            }
            // The break waits for the new message's first words: a message may begin with nothing.
            let mut breaks = false;
            if !message.is_null() {
                breaks = live.stream_message.as_ref().is_some_and(|held| held != message);
                live.stream_message = Some(message.clone());
            }
            if breaks {
                state.more.put("streamBreak", true);
            }
            if !piece.is_empty() {
                let breaks = state.more.shift_remove("streamBreak").is_some_and(|breaks| breaks == true);
                let stream = &mut state.live.stream;
                if breaks && !stream.is_empty() && !ends_paragraph(stream) {
                    stream.push_str("\n\n");
                }
                stream.push_str(piece);
            }
            state.more.truthy("routerHold")
        };
        if held_back || !self.reveal(ws, turn) {
            return;
        }
        let now = now_ms();
        let due = {
            let mut state = turn.state();
            let due = now >= state.more.whole("nextCheckpoint").unwrap_or(0);
            if due {
                state.more.put("nextCheckpoint", now + CHECKPOINT_MS);
            }
            due
        };
        if due {
            self.keep_draft(&mut ws.write(), turn, false);
        }
        ws.mark("stream");
    }

    /// Keeps the reply so far with the run, so a restart can go on from it.
    pub(crate) fn keep_draft(&self, state: &mut State, turn: &Turn, always: bool) {
        let (draft, hold) = {
            let held = turn.state();
            (held.live.stream.clone(), held.more.truthy("routerHold"))
        };
        if hold {
            return;
        }
        turn.change_run(state, |run| {
            if run.extra.at("recovery").is_object() && (always || !draft.is_empty()) {
                let recovery = run.extra.object_mut("recovery");
                recovery.put("draft", draft);
                recovery.put(crate::cut_off::SEEN, now_ms());
            }
        });
    }

    /// The first word, thought or tool call: what a person waits for.
    fn first_token(&self, ws: &Arc<Workspace>, turn: &Turn) {
        // Take the timestamp just once. The key stays in place so later sends on the same
        // turn don't restart the clock, and later deltas needn't look up the run.
        let sent = turn.state().more.get_mut("sentAt").and_then(|at| at.take().as_i64());
        let Some(sent) = sent else { return };
        self.mark_time(turn, "firstToken");
        turn.change_run(&mut ws.write(), |run| {
            run.first_token_ms.get_or_insert_with(|| (now_ms() - sent) as f64);
        });
        crate::start::start_pending_title(ws, turn);
    }

    /// Thoughts, tools, helpers and what they used.
    fn write_activity(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>, open: &Arc<Open>, kind: &str, data: &Value, agent: Option<&str>) {
        let choice = turn.run(&ws.read(), |run| run.model.clone()).flatten().or_else(|| turn.state().more.at("route").at("choice").as_object().cloned());
        let data = if kind == "session.usage_info" && agent.is_none() && data.is_object() {
            let metered = self.metered(turn, choice.as_ref(), data);
            turn.state().more.put("lastUsageInfo", metered.clone());
            metered
        } else {
            data.clone()
        };
        let on_canvas = {
            let mut state = ws.write();
            let Some((chat, run)) = state.chat_and_run_mut(&turn.chat_id, &turn.run_id) else { return };
            record_canvas(run, Some(chat), Some(&mut turn.state().live), kind, &data, agent)
        };
        if on_canvas {
            if kind == "assistant.usage" {
                self.record_cache_usage(ws, turn, &data, agent);
            }
            return ws.mark("live");
        }
        let member = matches!(open.holder, Holder::Member(_)).then_some(open.bot.as_str());
        let step = data.text("toolCallId");
        let mut changed = false;
        {
            // Secrets are taken out while nothing is held: every other chat goes on meanwhile.
            let _recording = turn.recording.lock();
            record_activity_apart(
                |look| {
                    let state = ws.read();
                    if let Some(run) = state.run(&turn.run_id) {
                        look(run, &turn.state().live);
                    }
                },
                |record| {
                    let mut state = ws.write();
                    // The people of the chat may have changed while the words were cleaned.
                    let mut held = turn.state();
                    if held.more.truthy("discardPrivateOutput") {
                        return;
                    }
                    let Some(run) = state.run_mut(&turn.run_id) else { return };
                    record(run, &mut held.live);
                    if let (Some(bot), Some(step)) = (member, step)
                        && let Some(step) = run.steps.find_last_mut(|held| held.id == step)
                        && !step.extra.has("botId")
                    {
                        step.extra.put("botId", bot);
                    }
                },
                kind,
                &data,
                agent,
                &mut || changed = true,
                &|text| ws.scrub(text),
            );
        }
        if changed {
            let mut held = turn.state();
            match kind {
                "tool.execution_start" | "tool.execution_complete" | "tool.backgrounded" => record_progress(&mut held.live, false),
                _ if ["text", "partialOutput", "progressMessage"].iter().any(|key| data.truthy(key)) => record_progress(&mut held.live, true),
                _ => {}
            }
        }
    }

    /// Reads the model's own list of steps for this turn.
    pub(crate) async fn read_todos(&self, ws: &Workspace, turn: &Turn, session: &str) {
        let read = {
            let mut state = turn.state();
            let read = state.more.whole("todoRead").unwrap_or(0) + 1;
            state.more.put("todoRead", read);
            read
        };
        let params = json!({"sessionId": session});
        let Ok(result) = self.harness.call(bk_proto::session::call::TODOS, params, tokio_util::sync::CancellationToken::new()).await else { return };
        if result.is_null() || turn.state().more.whole("todoRead") != Some(read) {
            return;
        }
        let todos = bk_talk::canvas::map_todos(&result);
        let mut state = ws.write();
        // A late answer belongs to its own turn. Only the latest one owns the chat's list.
        let latest = state.runs().iter().find(|run| run.chat_id == turn.chat_id).is_some_and(|run| run.id == turn.run_id);
        if let Some(run) = state.run_mut(&turn.run_id) {
            run.extra.put("todos", todos.clone());
        }
        if latest && let Some(chat) = state.chat_mut(&turn.chat_id) {
            chat.extra.put("todos", todos);
        }
    }

    /// Hands a session the chat's open steps when it doesn't have them: once for each session and
    /// each state of the list.
    pub(crate) async fn todo_handoff(&self, ws: &Workspace, turn: &Turn, session: &Session) -> String {
        let todos = {
            let state = ws.read();
            let own = state.chat(&turn.chat_id).map(|chat| chat.extra.at("todos").clone()).filter(|todos| !todos.is_null());
            own.or_else(|| state.runs().iter().find(|run| run.chat_id == turn.chat_id && run.extra.truthy("todos")).map(|run| run.extra.at("todos").clone()))
                .unwrap_or_default()
        };
        let open = |todo: &Value| !matches!(todo.text("status"), Some("done" | "cancelled" | "failed"));
        if !todos.as_array().is_some_and(|todos| todos.iter().any(open)) {
            return String::new();
        }
        let snapshot = js::stringify(&todos);
        let has = session.todos().await;
        if !has.is_null() && js::stringify(&Value::Array(bk_talk::canvas::map_todos(&has))) == snapshot {
            return String::new();
        }
        let told = (session.id().to_owned(), snapshot);
        if self.handed_todos.lock().insert(turn.chat_id.clone(), told.clone()).is_some_and(|before| before == told) {
            return String::new();
        }
        crate::recovery::checklist(&told.1)
    }
}

fn ends_paragraph(text: &str) -> bool {
    text.trim_end_matches(|c: char| js::is_space(c) && c != '\n').ends_with('\n')
}

enum GoesOn {
    /// It had finished: this is the reply.
    Finished(String),
    With(Map),
}

/// What the reactions that wait for a turn become in this one.
pub(crate) enum Claimed {
    Nothing,
    /// The turn was for reactions that are gone.
    Silent,
    /// They are what the turn is about.
    Instead(String),
    /// They are told after the person's own message.
    After(String),
}

impl From<Claimed> for Result<(), Error> {
    fn from(_: Claimed) -> Self {
        Ok(())
    }
}
