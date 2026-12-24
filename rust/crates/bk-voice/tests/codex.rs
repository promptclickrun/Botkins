//! Live voice on the ChatGPT sign-in, ported from the Codex parts of `desktop/test/voicedesk.test.mjs`:
//! a stand-in `codex app-server` answers the calls the helper makes and sends the realtime events back.

use std::{sync::Arc, time::Duration};

use bk_base::{Json, Result, Value, json::json};
use bk_core::BoxFuture;
use bk_voice::{
    call::call_tools,
    codex::{Callbacks, CodexVoice, Connector, Event, Helper, Notified, Peer, PeerError, Served},
    desk::ask_bot,
    speak::live_instructions,
    voice::{CodexHelper, CodexLive},
};
use parking_lot::Mutex;
use tokio::sync::watch;

type Asked = Arc<dyn Fn(String, Value) -> BoxFuture<Served> + Send + Sync>;

struct Fake {
    seen: Mutex<Vec<(String, Value)>>,
    notified: Mutex<Option<Notified>>,
    asked: Mutex<Option<Asked>>,
    exit: watch::Sender<bool>,
    fail_start: bool,
    /// What the realtime start is answered with, once.
    answer_sdp: bool,
    /// How the person is signed in, as `account/read` says.
    account: Mutex<&'static str>,
}

impl Fake {
    fn new(fail_start: bool) -> Arc<Self> {
        Arc::new(Self {
            seen: Mutex::new(Vec::new()),
            notified: Mutex::new(None),
            asked: Mutex::new(None),
            exit: watch::channel(false).0,
            fail_start,
            answer_sdp: true,
            account: Mutex::new("chatgpt"),
        })
    }

    fn calls(&self, method: &str) -> Vec<Value> {
        self.seen.lock().iter().filter(|(name, _)| name == method).map(|(_, params)| params.clone()).collect()
    }

    fn send(&self, method: &str, params: Value) {
        let notified = self.notified.lock().clone().expect("a watcher");
        notified(method, &params);
    }

    async fn ask(&self, method: &str, params: Value) -> Served {
        let asked = self.asked.lock().clone().expect("a request handler");
        asked(method.to_owned(), params).await
    }

    fn closed(&self) -> bool {
        *self.exit.borrow()
    }
}

impl Peer for Fake {
    fn request(&self, method: &str, params: Value, _timeout: Duration) -> BoxFuture<std::result::Result<Value, PeerError>> {
        self.seen.lock().push((method.to_owned(), params.clone()));
        let answer = match method {
            "initialize" => Ok(json!({"userAgent": "codex/1.0.0"})),
            "account/read" => Ok(json!({"account": {"type": *self.account.lock()}})),
            "config/read" => Ok(json!({"config": {"mcp_servers": {"notes": {}, "mail": {}}}})),
            "thread/start" => Ok(json!({"thread": {"id": "thread-9"}})),
            "thread/realtime/listVoices" => {
                Ok(json!({"voices": {"v1": ["alloy"], "v2": ["marin"], "v3": ["juniper", "maple"], "defaultV1": "alloy", "defaultV2": "marin"}}))
            }
            "thread/realtime/start" if self.fail_start => Err(PeerError { message: "realtime is off".to_owned() }),
            "thread/realtime/start" => {
                if self.answer_sdp {
                    let notified = self.notified.lock().clone().expect("a watcher");
                    tokio::spawn(async move {
                        tokio::time::sleep(Duration::from_millis(5)).await;
                        notified("thread/realtime/transcript/delta", &json!({"threadId": "other", "role": "user", "delta": "not ours"}));
                        notified("thread/realtime/sdp", &json!({"threadId": "thread-9", "sdp": "v=0 codex answer"}));
                    });
                }
                Ok(json!({}))
            }
            _ => Ok(json!({})),
        };
        Box::pin(async move { answer })
    }

    fn notify(&self, method: &str, _params: Value) {
        self.seen.lock().push((method.to_owned(), Value::Null));
    }

    fn on_notification(&self, handler: Notified) {
        *self.notified.lock() = Some(handler);
    }

    fn on_request(&self, handler: Asked) {
        *self.asked.lock() = Some(handler);
    }

    fn exited(&self) -> BoxFuture<()> {
        let mut exit = self.exit.subscribe();
        Box::pin(async move {
            let _ = exit.wait_for(|done| *done).await;
        })
    }

    fn close(&self) -> BoxFuture<()> {
        self.exit.send_replace(true);
        Box::pin(async {})
    }
}

struct Spawns {
    /// One stand-in process per connect, in order; the last one is handed out again.
    peers: Vec<Arc<Fake>>,
    connects: Mutex<usize>,
    signed_in: bool,
}

impl Connector for Spawns {
    fn connect(&self) -> BoxFuture<Result<Arc<dyn Peer>>> {
        let mut connects = self.connects.lock();
        let peer: Arc<dyn Peer> = self.peers[(*connects).min(self.peers.len() - 1)].clone();
        *connects += 1;
        Box::pin(async move { Ok(peer) })
    }

    fn signed_in(&self) -> BoxFuture<bool> {
        let signed = self.signed_in;
        Box::pin(async move { signed })
    }
}

struct Heard {
    events: Mutex<Vec<(String, Event)>>,
    tools: Mutex<Vec<(String, String, Value)>>,
    sessions: Mutex<Vec<(String, Value)>>,
}

fn voice(peer: &Arc<Fake>) -> (Arc<CodexVoice>, Arc<Heard>) {
    voices(vec![peer.clone()])
}

fn voices(peers: Vec<Arc<Fake>>) -> (Arc<CodexVoice>, Arc<Heard>) {
    let heard = Arc::new(Heard { events: Mutex::new(Vec::new()), tools: Mutex::new(Vec::new()), sessions: Mutex::new(Vec::new()) });
    let (tools, events, sessions) = (heard.clone(), heard.clone(), heard.clone());
    let callbacks = Callbacks {
        on_tool: Arc::new(move |id, name, args| {
            tools.tools.lock().push((id, name, args));
            Box::pin(async { Ok("It is sunny.".to_owned()) })
        }),
        on_event: Arc::new(move |id, event| events.events.lock().push((id.to_owned(), event))),
        on_session: Arc::new(move |id, about| sessions.sessions.lock().push((id.to_owned(), about))),
        bot_name: Arc::new(|| "Pip".to_owned()),
        log: Arc::new(|_| {}),
    };
    (CodexVoice::new(Arc::new(Spawns { peers, connects: Mutex::new(0), signed_in: true }), callbacks), heard)
}

fn request(voice: Option<&str>, chat: Option<&str>) -> CodexLive {
    let instructions = live_instructions(
        bk_voice::speak::BotInfo { name: Some("Pip"), role: Some("Writes"), instructions: Some("Be Pip.") },
        std::iter::empty(),
        &[],
        &Default::default(),
        None,
    );
    CodexLive {
        sdp: "v=0 offer".into(),
        voice: voice.map(str::to_owned),
        instructions,
        tools: vec![ask_bot()],
        chat_id: chat.map(str::to_owned),
        bot_id: Some("b1".into()),
        bot_name: Some("Pip".into()),
        author: None,
        delivery: None,
        drives: false,
    }
}

async fn settle() {
    tokio::time::sleep(Duration::from_millis(30)).await;
}

#[tokio::test]
async fn a_session_is_an_ephemeral_thread_with_botkins_tool_only_over_webrtc_and_ends_cleanly() {
    let peer = Fake::new(false);
    let (codex, heard) = voice(&peer);
    let helper = Helper(codex.clone());
    assert!(!helper.signed_in());
    assert!(helper.refresh().await);
    assert!(helper.signed_in());
    let answer = helper.live(request(Some("juniper"), None)).await.unwrap();
    assert_eq!(answer.sdp, "v=0 codex answer");
    assert!(answer.id.starts_with("codex-"));

    let init = &peer.calls("initialize")[0];
    assert_eq!(init.at("capabilities").at("experimentalApi").as_bool(), Some(true));
    let thread = &peer.calls("thread/start")[0];
    assert_eq!(thread.at("ephemeral").as_bool(), Some(true));
    assert_eq!(thread.text("sandbox"), Some("read-only"));
    assert_eq!(thread.text("approvalPolicy"), Some("never"));
    assert!(thread.text("baseInstructions").unwrap().contains("Be Pip."));
    assert_eq!(thread.at("config").at("mcp_servers"), &json!({"notes": {"enabled": false}, "mail": {"enabled": false}}));
    assert_eq!(thread.at("config").at("features").at("shell_tool").as_bool(), Some(false));
    let tools = thread.at("dynamicTools")[0].at("tools").as_array().unwrap();
    assert_eq!(tools.len(), 1);
    assert_eq!(tools[0].text("name"), Some("ask_bot"));
    assert_eq!(tools[0].at("inputSchema"), ask_bot().at("parameters"));
    assert!(tools[0].text("description").unwrap().contains("Always speak first"), "Codex's voice is told to speak first too");

    let start = &peer.calls("thread/realtime/start")[0];
    assert_eq!(start.text("threadId"), Some("thread-9"));
    assert_eq!(start.text("outputModality"), Some("audio"));
    assert_eq!(start.at("transport"), &json!({"type": "webrtc", "sdp": "v=0 offer"}));
    assert_eq!(start.text("version"), Some("v3"));
    assert_eq!(start.at("includeStartupContext").as_bool(), Some(false));
    assert_eq!(start.at("delegationAckFiller").as_bool(), Some(true));
    assert_eq!(start.text("voice"), Some("juniper"));
    assert!(start.text("realtimeStartInstructions").unwrap().contains("Pip"));
    assert!(start.text("realtimeStartInstructions").unwrap().contains("botkins.ask_bot"));
    let items = start.at("initialItems").as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].text("role"), Some("developer"));
    assert!(items[0].text("text").unwrap().contains("voice of my bot \"Pip\""));
    assert!(items[0].text("text").unwrap().contains("Be Pip."));
    let said = items[0].text("text").unwrap();
    assert!(!said.contains("ask_bot") && !said.contains("Never call a tool silently"), "the v3 voice is not told of direct tools: {said}");
    assert!(peer.calls("thread/realtime/appendText").is_empty(), "startup uses developer initialItems instead of trailing user appendText");

    // A tool call from the voice, and one that isn't Botkins'.
    let result = peer
        .ask(
            "item/tool/call",
            json!({"threadId": "thread-9", "turnId": "t", "callId": "c", "namespace": "botkins", "tool": "ask_bot", "arguments": {"request": "weather?"}}),
        )
        .await;
    assert_eq!(result, Ok(json!({"contentItems": [{"type": "inputText", "text": "It is sunny."}], "success": true})));
    assert_eq!(heard.tools.lock()[0], (answer.id.clone(), "ask_bot".to_owned(), json!({"request": "weather?"})));
    let refused = peer.ask("item/tool/call", json!({"threadId": "thread-9", "namespace": "codex", "tool": "shell"})).await.unwrap_err();
    assert!(refused.1.contains("only Botkins' tools"));
    assert!(peer.ask("thread/start", json!({"threadId": "thread-9"})).await.is_err());

    // Transcripts reach the page; another thread's don't.
    peer.send("thread/realtime/transcript/done", json!({"threadId": "thread-9", "role": "assistant", "text": "Hello!"}));
    assert_eq!(heard.events.lock().len(), 1);
    assert_eq!(heard.events.lock()[0].1, Event::Transcript { role: "assistant".into(), item: None, text: "Hello!".into(), is_final: true, started: false });

    // Words for the voice to say later go into the session; once it ended they do not.
    assert!(helper.say(&answer.id, "More to say").await);
    assert_eq!(peer.calls("thread/realtime/appendText")[0], json!({"threadId": "thread-9", "text": "More to say", "role": "user"}));
    helper.end(&answer.id);
    settle().await;
    assert_eq!(peer.calls("thread/realtime/stop")[0].text("threadId"), Some("thread-9"));
    assert!(peer.closed());
    assert!(!helper.say(&answer.id, "Too late").await);
}

#[tokio::test]
async fn a_voice_that_realtime_does_not_list_is_left_for_codex_to_choose() {
    let peer = Fake::new(false);
    let (codex, _) = voice(&peer);
    let answer = codex.start(request(Some("marin"), None)).await.unwrap();
    assert!(peer.calls("thread/realtime/start")[0].get("voice").is_none());
    codex.stop_session(&answer.id);
    settle().await;
    assert!(peer.closed());
}

#[tokio::test]
async fn a_refused_start_is_an_error_and_the_process_is_closed() {
    let peer = Fake::new(true);
    let (codex, _) = voice(&peer);
    let error = codex.start(request(None, None)).await.unwrap_err();
    assert!(error.message().contains("realtime is off"));
    settle().await;
    assert!(peer.closed());
    assert!(!codex.say_to("anything", "x").await);
}

#[tokio::test]
async fn the_voices_are_asked_of_codex_in_a_run_of_their_own_that_is_closed_and_remembered() {
    let peer = Fake::new(false);
    let (codex, _) = voice(&peer);
    let voices = codex.listed_voices().await;
    assert_eq!(voices, vec![json!({"id": "juniper", "name": "Juniper"}), json!({"id": "maple", "name": "Maple"})]);
    assert!(peer.closed());
    assert_eq!(peer.calls("thread/realtime/listVoices").len(), 1);
    // Remembered for a while: a second ask does not start another run.
    assert_eq!(codex.listed_voices().await, voices);
    assert_eq!(peer.calls("thread/realtime/listVoices").len(), 1);
}

#[tokio::test]
async fn the_page_is_told_when_codex_ends_a_session_and_the_process_is_closed() {
    let peer = Fake::new(false);
    let (codex, heard) = voice(&peer);
    let answer = codex.start(request(None, None)).await.unwrap();
    peer.send("thread/realtime/closed", json!({"threadId": "thread-9"}));
    settle().await;
    assert_eq!(heard.events.lock().last().unwrap(), &(answer.id.clone(), Event::Ended { reason: None }));
    assert!(peer.closed());

    let again = Fake::new(false);
    let (codex, heard) = voice(&again);
    codex.start(request(None, None)).await.unwrap();
    again.send("thread/realtime/error", json!({"threadId": "thread-9", "message": "quota"}));
    settle().await;
    assert_eq!(heard.events.lock().len(), 1);
    assert!(matches!(&heard.events.lock()[0].1, Event::Ended { reason: Some(reason) } if reason == "Codex ended the live voice."));
    // Told once, however many times it is said.
    again.send("thread/realtime/closed", json!({"threadId": "thread-9"}));
    settle().await;
    assert_eq!(heard.events.lock().len(), 1);
}

#[tokio::test]
async fn a_process_that_exits_ends_its_session_with_a_reason() {
    let peer = Fake::new(false);
    let (codex, heard) = voice(&peer);
    codex.start(request(None, None)).await.unwrap();
    peer.exit.send_replace(true);
    settle().await;
    assert!(matches!(&heard.events.lock()[0].1, Event::Ended { reason: Some(reason) } if reason == "Codex stopped."));
}

#[tokio::test]
async fn transcript_items_stream_once_when_the_flat_events_are_also_delivered() {
    let peer = Fake::new(false);
    let (codex, heard) = voice(&peer);
    codex.start(request(None, None)).await.unwrap();
    let item = |kind: &str, id: &str, role: &str, text: &str| json!({"threadId": "thread-9", "item": {"type": kind, "id": id, "role": role, "text": text}});
    peer.send("thread/realtime/item/started", item("transcriptSegment", "i1", "user", "Hel"));
    peer.send("thread/realtime/item/transcript/delta", json!({"threadId": "thread-9", "itemId": "i1", "delta": "lo"}));
    // The same words as the older flat stream: not said twice.
    peer.send("thread/realtime/transcript/delta", json!({"threadId": "thread-9", "role": "user", "delta": "Hello"}));
    peer.send("thread/realtime/transcript/done", json!({"threadId": "thread-9", "role": "user", "text": "Hello"}));
    peer.send("thread/realtime/item/completed", item("transcriptSegment", "i1", "user", "Hello"));
    // Not a transcript, and not a role that speaks.
    peer.send("thread/realtime/item/completed", item("message", "i2", "user", "x"));
    peer.send("thread/realtime/item/completed", item("transcriptSegment", "i3", "system", "x"));
    let events: Vec<Event> = heard.events.lock().iter().map(|(_, event)| event.clone()).collect();
    assert_eq!(
        events,
        vec![
            Event::Transcript { role: "user".into(), item: Some("i1".into()), text: "Hel".into(), is_final: false, started: true },
            Event::Transcript { role: "user".into(), item: Some("i1".into()), text: "lo".into(), is_final: false, started: false },
            Event::Transcript { role: "user".into(), item: Some("i1".into()), text: "Hello".into(), is_final: true, started: false },
        ]
    );
}

#[tokio::test]
async fn a_newer_session_for_the_same_chat_stops_the_first_and_the_chat_is_known_before_the_voice_speaks() {
    let (first, second) = (Fake::new(false), Fake::new(false));
    let (codex, heard) = voices(vec![first.clone(), second.clone()]);
    let one = codex.start(request(None, Some("c1"))).await.unwrap();
    assert_eq!(heard.sessions.lock()[0].0, one.id);
    assert_eq!(heard.sessions.lock()[0].1.text("chatId"), Some("c1"));
    let two = codex.start(request(None, Some("c1"))).await.unwrap();
    settle().await;
    assert!(first.closed(), "the older session's process was closed");
    assert!(!second.closed());
    assert_eq!(first.calls("thread/realtime/stop").len(), 1);
    assert_eq!(heard.sessions.lock().len(), 2);
    assert_ne!(one.id, two.id);
}

#[tokio::test]
async fn a_preview_has_no_tools_and_no_filler_and_is_zero_cost_to_stop() {
    let peer = Fake::new(false);
    let (codex, heard) = voice(&peer);
    let answer = codex.start_preview("v=0 offer".into(), Some("maple".into())).await.unwrap();
    assert!(answer.id.starts_with("codex-preview-"));
    let thread = &peer.calls("thread/start")[0];
    assert_eq!(thread.at("dynamicTools"), &json!([]));
    assert!(thread.text("baseInstructions").unwrap().contains("demonstrating your voice"));
    let start = &peer.calls("thread/realtime/start")[0];
    assert_eq!(start.at("delegationAckFiller").as_bool(), Some(false));
    assert_eq!(start.text("voice"), Some("maple"));
    // A preview takes no tool call and no transcript.
    let refused = peer.ask("item/tool/call", json!({"threadId": "thread-9", "namespace": "botkins", "tool": "ask_bot"})).await.unwrap_err();
    assert!(refused.1.contains("no tools"));
    peer.send("thread/realtime/transcript/done", json!({"threadId": "thread-9", "role": "assistant", "text": "x"}));
    assert!(heard.events.lock().is_empty());
    codex.stop_session(&answer.id);
    settle().await;
    assert!(peer.closed());
    assert_eq!(peer.calls("thread/realtime/stop").len(), 1);
}

#[tokio::test]
async fn closing_ends_every_session() {
    let peer = Fake::new(false);
    let (codex, _) = voice(&peer);
    let answer = codex.start(request(None, None)).await.unwrap();
    codex.close().await;
    assert!(peer.closed());
    assert!(!codex.say_to(&answer.id, "x").await);
}

#[tokio::test]
async fn a_computer_session_has_no_tools_no_sound_and_tells_its_holder_when_it_ends() {
    let peer = Fake::new(false);
    let (codex, heard) = voice(&peer);
    let ended = Arc::new(Mutex::new(0));
    let count = ended.clone();
    let answer = codex.computer("v=0 offer".into(), "Look only.".into(), Arc::new(move || *count.lock() += 1)).await.unwrap();
    assert!(answer.id.starts_with("codex-computer-"));
    assert_eq!(answer.sdp, "v=0 codex answer");
    let thread = &peer.calls("thread/start")[0];
    assert_eq!(thread.at("dynamicTools"), &json!([]));
    assert_eq!(thread.text("baseInstructions"), Some("Look only."));
    assert_eq!(thread.at("config").at("mcp_servers"), &json!({"notes": {"enabled": false}, "mail": {"enabled": false}}));
    let start = &peer.calls("thread/realtime/start")[0];
    assert_eq!(start.text("outputModality"), Some("text"));
    assert_eq!(start.list("initialItems")[0].text("text"), Some("Look only."));
    // It is not a voice: nothing is put into it, and the voice's stop doesn't end it.
    assert!(!codex.say_to(&answer.id, "x").await);
    assert!(peer.ask("item/tool/call", json!({"threadId": "thread-9"})).await.unwrap_err().1.contains("no tools"));
    peer.send("thread/realtime/closed", json!({"threadId": "thread-9"}));
    settle().await;
    assert_eq!(*ended.lock(), 1);
    assert!(heard.events.lock().is_empty());
    assert!(peer.closed());
}

#[tokio::test]
async fn a_computer_session_needs_a_chatgpt_subscription_and_is_stopped_by_its_id() {
    let keyed = Fake::new(false);
    *keyed.account.lock() = "apikey";
    let (codex, _) = voice(&keyed);
    let refused = codex.computer("v=0 offer".into(), "Look only.".into(), Arc::new(|| {})).await.unwrap_err();
    assert_eq!(refused.message(), "The signed-in ChatGPT account did not start a real-time computer session.");
    assert!(keyed.calls("thread/start").is_empty());
    settle().await;
    assert!(keyed.closed());

    let peer = Fake::new(false);
    let (codex, _) = voice(&peer);
    let answer = codex.computer("v=0 offer".into(), "Look only.".into(), Arc::new(|| {})).await.unwrap();
    codex.stop_computer(&answer.id);
    settle().await;
    assert!(peer.closed());
    assert_eq!(peer.calls("thread/realtime/stop").len(), 1);
}

#[tokio::test]
async fn a_call_beside_the_bots_work_gives_the_backend_three_tools_and_says_the_phones_busy_setting() {
    let peer = Fake::new(false);
    let (codex, heard) = voice(&peer);
    let helper = Helper(codex.clone());
    assert!(helper.refresh().await);
    let mut call = request(Some("juniper"), Some("c1"));
    call.tools.extend(call_tools());
    call.delivery = Some("queue".into());
    call.instructions.push_str("\n\nFor how it is going, call bot_status.\n\nCall stop_bot only when they clearly ask.\n\nAn ordinary paragraph that stays.");
    helper.live(call).await.unwrap();

    let tools = peer.calls("thread/start")[0].at("dynamicTools")[0].at("tools").as_array().unwrap().clone();
    let names: Vec<_> = tools.iter().filter_map(|tool| tool.text("name")).collect();
    assert_eq!(names, ["ask_bot", "bot_status", "stop_bot"]);

    let start = &peer.calls("thread/realtime/start")[0];
    let backend = start.text("realtimeStartInstructions").unwrap();
    assert!(backend.contains("call botkins.bot_status and nothing else") && backend.contains("call botkins.stop_bot"), "{backend}");
    assert!(backend.contains("For every other delegated user request") && backend.contains("without calling one of these tools"), "{backend}");
    let said = start.at("initialItems")[0].text("text").unwrap();
    assert!(said.contains("That includes how the work is going, a correction to it, and a request to stop it."), "{said}");
    assert!(said.contains("An ordinary paragraph that stays.") && !said.contains("bot_status") && !said.contains("stop_bot"), "{said}");

    assert_eq!(heard.sessions.lock()[0].1, json!({"chatId": "c1", "botId": "b1", "delivery": "queue"}));
}

#[tokio::test]
async fn a_call_from_a_car_says_so_to_the_desk_and_keeps_it_for_the_voice_however_long_the_chat_is() {
    let peer = Fake::new(false);
    let (codex, heard) = voice(&peer);
    let helper = Helper(codex.clone());
    assert!(helper.refresh().await);
    let mut call = request(Some("juniper"), Some("c1"));
    call.drives = true;
    call.instructions = format!("The person is driving.\n\n{}\n\n{}", call.instructions, "One more line of the chat.\n".repeat(1000));
    helper.live(call).await.unwrap();

    assert_eq!(heard.sessions.lock()[0].1, json!({"chatId": "c1", "botId": "b1", "place": "car"}));
    let said = peer.calls("thread/realtime/start")[0].at("initialItems")[0].text("text").unwrap().to_owned();
    assert!(said.contains("The person is driving."), "{said}");
    assert!(peer.calls("thread/start")[0].text("baseInstructions").unwrap().starts_with("The person is driving."));
}
