//! The rules every command keeps, whatever it does: a secret is read and never shown, text from outside cannot take the
//! screen, a change asks first, `--json` is one document, a reader that goes away ends the program quietly, and Ctrl-C gives
//! the terminal back as it was.
//!
//! Commands run against a service that is a table of answers, in a temporary folder. The last tests run the built program
//! itself, on a pseudo terminal and into a pipe, against a socket that answers the same table.

use std::{
    collections::{HashMap, VecDeque},
    io::{self, Read, Write},
    os::{
        fd::{AsRawFd, FromRawFd, OwnedFd},
        unix::net::UnixListener,
    },
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use bk_base::{Value, json};
use bk_cli::{
    Io,
    context::{Capture, Client, Env, Input, Line, Output},
    output::CliError,
    run,
};

/// The service as a table of answers. A method with no answer is refused.
#[derive(Default)]
struct Service {
    replies: HashMap<&'static str, Value>,
    calls: Mutex<Vec<(String, Vec<Value>)>>,
}

impl Service {
    fn new(replies: impl IntoIterator<Item = (&'static str, Value)>) -> Arc<Self> {
        Arc::new(Self { replies: replies.into_iter().collect(), calls: Mutex::default() })
    }

    fn called(&self) -> Vec<String> {
        self.calls.lock().unwrap().iter().map(|(method, _)| method.clone()).collect()
    }

    /// Whether any argument of any call holds the text.
    fn was_sent(&self, text: &str) -> bool {
        self.calls.lock().unwrap().iter().any(|(_, args)| args.iter().any(|arg| arg.to_string().contains(text)))
    }
}

impl Client for Service {
    fn socket(&self) -> &Path {
        Path::new("/nowhere/botkins.sock")
    }
    fn hello(&self) -> Result<Value, CliError> {
        Ok(json!({ "app": "botkins" }))
    }
    fn call(&self, method: &str, args: &[Value]) -> Result<Value, CliError> {
        let mut calls = self.calls.lock().unwrap();
        calls.push((method.to_owned(), args.to_vec()));
        let reply = self.replies.get(method).ok_or_else(|| CliError::new(format!("No answer for {method}.")))?;
        if let Some(views) = reply.get("$seq").and_then(Value::as_array) {
            let index = calls.iter().filter(|(name, _)| name == method).count() - 1;
            return Ok(views[index].clone());
        }
        Ok(reply.clone())
    }
}

/// What a person types, or a pipe holds.
struct Typed {
    tty: bool,
    lines: VecDeque<String>,
    piped: String,
    /// The questions whose answers were typed without showing them.
    hidden: Arc<Mutex<Vec<String>>>,
    shown: Arc<Mutex<Vec<String>>>,
}

impl Typed {
    fn pipe(text: &str) -> Self {
        Self { tty: false, lines: text.lines().map(str::to_owned).collect(), piped: text.to_owned(), hidden: Arc::default(), shown: Arc::default() }
    }

    fn terminal(lines: &[&str]) -> Self {
        Self { tty: true, lines: lines.iter().map(|line| (*line).to_owned()).collect(), piped: String::new(), hidden: Arc::default(), shown: Arc::default() }
    }

    fn next(&mut self) -> Line {
        self.lines.pop_front().map_or(Line::Ended, Line::Answer)
    }
}

impl Input for Typed {
    fn is_tty(&self) -> bool {
        self.tty
    }
    fn read_all(&mut self) -> io::Result<String> {
        Ok(std::mem::take(&mut self.piped))
    }
    fn read_line(&mut self, question: &str, err: &mut dyn Output) -> io::Result<Line> {
        self.shown.lock().unwrap().push(question.to_owned());
        err.write(question);
        Ok(self.next())
    }
    fn read_hidden(&mut self, question: &str, err: &mut dyn Output) -> io::Result<Line> {
        self.hidden.lock().unwrap().push(question.to_owned());
        err.write(question);
        Ok(self.next())
    }
}

struct Outcome {
    code: i32,
    out: String,
    err: String,
}

fn botkins(service: &Arc<Service>, input: Typed, argv: &[&str]) -> Outcome {
    run_as(service, input, argv, Capture::new)
}

#[test]
fn enrollment_requires_confirmation_and_uses_the_member_id_reviewed() {
    let service = Service::new([
        ("team.look", json!({"id": "m_sam", "name": "Sam"})),
        ("team.setDeviceEnrollment", json!({"id": "m_sam", "name": "Sam", "canEnrollDevices": true})),
    ]);
    let mut args = vec!["team", "members", "enrollment", "Sam", "on", "--json"];
    assert_ne!(botkins(&service, Typed::pipe(""), &args).code, 0);
    assert_eq!(service.called(), ["team.look"]);
    args.push("--yes");
    let result = botkins(&service, Typed::pipe(""), &args);
    assert_eq!(result.code, 0, "{}", result.err);
    assert_eq!(serde_json::from_str::<Value>(&result.out).unwrap()["canEnrollDevices"], true);
    assert_eq!(service.calls.lock().unwrap()[2], ("team.setDeviceEnrollment".into(), vec![json!("m_sam"), json!(true), json!({"agreed": true})]));
}

/// The same, with what standard output and standard error are.
fn run_as(service: &Arc<Service>, input: Typed, argv: &[&str], stream: fn() -> Capture) -> Outcome {
    let folder = tempfile::tempdir().unwrap();
    let env = Env::default().with("HOME", folder.path().to_str().unwrap()).with("BOTKINS_DATA_DIR", folder.path().to_str().unwrap()).with("NO_COLOR", "1");
    let (out, err) = (stream(), stream());
    let io = Io {
        stdin: Box::new(input),
        stdout: Box::new(out.clone()),
        stderr: Box::new(err.clone()),
        env,
        client: Some(service.clone()),
        cwd: Some(folder.path().to_owned()),
        machine: None,
    };
    let argv: Vec<String> = argv.iter().map(|word| (*word).to_owned()).collect();
    let code = run(&argv, io);
    Outcome { code, out: out.text(), err: err.text() }
}

/// An answer may settle between two reads, or replace what looked like an answer while the host was working.
#[test]
fn chat_writes_all_and_only_the_finished_parts_to_standard_output() {
    let fixture: Value = serde_json::from_str(include_str!("../../../../contracts/answer-delivery.json")).unwrap();
    let part = |name: &str| {
        let text = fixture[name].as_str().unwrap_or(name);
        let len = fixture[format!("{name}Length")].as_u64().unwrap_or(text.len() as u64) as usize;
        text.repeat(len.div_ceil(text.len()))[..len].to_owned()
    };
    let mut cases: Vec<Vec<_>> = fixture["cases"]
        .as_array()
        .unwrap()
        .iter()
        .map(|case| case["visible"].as_array().unwrap().iter().map(|name| part(name.as_str().unwrap())).collect())
        .collect();
    cases.push(vec![part("Yes"), part("Yes")]);
    for parts in cases {
        let expected = parts.join("\n\n");
        let messages: Vec<_> = parts.iter().map(|text| json!({"role":"assistant","text":text})).collect();
        let done = json!({"working":false, "messages":messages, "run":{"status":"Completed"}});
        let draft = |stream: &str| json!({"working":true,"stream":stream,"provisional":true});
        for mut views in [vec![], vec![draft("A discarded draft"), draft(parts.last().map_or("partial", String::as_str))]] {
            views.push(done.clone());
            for json_output in [false, true] {
                let service = Service::new([
                    ("chat.main", json!({"chatId":"c1","bot":{"name":"Ada"}})),
                    ("chat.scriptCommand", Value::Null),
                    ("chat.send", json!({"after":4,"clientMessageId":"c1"})),
                    ("chat.read", json!({"$seq":views})),
                ]);
                let mut args = vec!["chat", "Ada", "-m", "hi"];
                if json_output {
                    args.push("--json");
                }
                let result = botkins(&service, Typed::pipe(""), &args);
                assert_eq!(result.code, 0, "{}", result.err);
                if json_output {
                    let response: Value = serde_json::from_str(&result.out).unwrap();
                    assert_eq!(response["reply"], expected);
                } else {
                    assert_eq!(result.out, format!("{expected}\n"));
                }
                assert_eq!(service.called().iter().filter(|m| *m == "chat.send").count(), 1);
            }
        }
    }
}

/// The service's answers, by method.
type Replies = Vec<(&'static str, Value)>;

/// Each command that takes a secret, with the answers it needs before it asks.
fn secret_commands() -> Vec<(Vec<&'static str>, Replies)> {
    vec![
        (vec!["tools", "mail", "gmail", "me@example.com"], vec![("mcpCatalog.addMail", json!({ "name": "Mail" }))]),
        (vec!["voice", "key", "gemini"], vec![("voice.get", json!({ "providers": [] })), ("voice.key", json!({ "hasKey": true }))]),
        (
            vec!["providers", "login", "openrouter", "--token"],
            vec![("providers.list", json!([{ "id": "openrouter", "name": "OpenRouter", "keyed": {} }])), ("providers.login", json!({}))],
        ),
        (
            vec!["workflows", "webhook", "w1", "--set-secret", "--node", "n1"],
            vec![("workflows.webhook", json!({ "name": "W", "nodeId": "n1", "hasSecret": true }))],
        ),
        (vec!["gadgets", "add", "/dev/ttyACM0", "--wifi", "home"], vec![("gadgets.add", json!({ "name": "G" }))]),
        (
            vec!["credentials", "save", "New key"],
            vec![("credentials.list", json!({ "entries": [] })), ("credentials.save", json!({ "id": "c1", "name": "New key" }))],
        ),
    ]
}

fn worker_cards() -> Value {
    json!([
        {"id":"q1","chatId":"primary","kind":"question","title":"Which accent?","choices":["Amber","Teal"],"freeform":false,
         "worker":{"name":"Rowan\u{1b}[2J","threadId":"one","jobId":"a","title":"Sidebar"}},
        {"id":"p1","chatId":"primary","kind":"permission","title":"Run command?","preview":"printf test",
         "worker":{"name":"Rowan","threadId":"two","jobId":"b","title":"Keyboard"}},
        {"id":"q2","chatId":"other","kind":"question","title":"Other private prompt","appOnly":true}
    ])
}

#[test]
fn workers_in_one_chat_use_their_own_request_ids() {
    let service = Service::new([("interactions.list", worker_cards()), ("chat.respond", json!({}))]);
    let shown = botkins(&service, Typed::pipe(""), &["chats", "pending", "--chat", "primary"]);
    assert_eq!(shown.code, 0, "{}", shown.err);
    assert!(
        shown.out.contains("q1") && shown.out.contains("p1") && shown.out.contains("Rowan") && !shown.out.contains('\u{1b}') && !shown.out.contains("Other")
    );
    let json = botkins(&service, Typed::pipe(""), &["chats", "pending", "--chat", "primary", "--json"]);
    let pending: Value = serde_json::from_str(&json.out).unwrap();
    assert_eq!(pending.as_array().unwrap().len(), 2);
    assert_eq!(pending[0]["worker"]["jobId"], "a");
    let ambiguous = botkins(&service, Typed::pipe(""), &["chats", "approve", "primary"]);
    assert_ne!(ambiguous.code, 0);
    let unattended = botkins(&service, Typed::pipe(""), &["chats", "approve", "p1"]);
    assert_ne!(unattended.code, 0);
    assert!(!service.called().contains(&"chat.respond".to_owned()));
    let answered = botkins(&service, Typed::terminal(&["Teal"]), &["chats", "answer", "q1"]);
    assert_eq!(answered.code, 0, "{}", answered.err);
    assert!(answered.err.contains("Rowan") && answered.err.contains("Which accent?") && answered.err.contains("Amber") && !answered.err.contains('\u{1b}'));
    assert_eq!(service.calls.lock().unwrap().last().unwrap().1, vec![json!("q1"), json!({"action":"answer","value":"Teal"})]);
    let denied = botkins(&service, Typed::terminal(&["n"]), &["chats", "approve", "p1"]);
    assert_eq!(denied.code, 0, "{}", denied.err);
    assert!(denied.err.contains("Keyboard") && denied.err.contains("printf test"));
    assert_eq!(service.calls.lock().unwrap().last().unwrap().1, vec![json!("p1"), json!({"action":"deny"})]);
}

#[test]
fn a_worker_question_stays_pending_without_a_person_or_an_exact_safe_match() {
    let service = Service::new([("interactions.list", worker_cards()), ("chat.respond", json!({}))]);
    for (input, words) in [
        (Typed::pipe("Teal"), vec!["chats", "answer", "q1"]),
        (Typed::terminal(&["Teal"]), vec!["chats", "answer", "q1", "--json"]),
        (Typed::terminal(&[""]), vec!["chats", "answer", "q1"]),
        (Typed::terminal(&["yes"]), vec!["chats", "answer", "p1"]),
        (Typed::terminal(&["Teal"]), vec!["chats", "answer", "q2"]),
        (Typed::terminal(&["Teal"]), vec!["chats", "answer", "primary"]),
        (Typed::terminal(&["Teal"]), vec!["chats", "answer", "stale"]),
    ] {
        let result = botkins(&service, input, &words);
        assert_ne!(result.code, 0, "{words:?}");
        assert!(!result.err.contains("Other private prompt"));
    }
    assert!(!service.called().contains(&"chat.respond".to_owned()));
}

#[test]
fn a_noninteractive_parent_does_not_dismiss_an_active_worker_request() {
    for request in worker_cards().as_array().unwrap().iter().take(2) {
        let service = Service::new([
            ("chat.main", json!({"chatId":"primary","bot":{"name":"Robin"}})),
            ("chat.scriptCommand", Value::Null),
            ("chat.send", json!({"chatId":"primary","after":0})),
            ("chat.read", json!({"request":request,"working":false,"messages":[],"run":{"status":"Done"}})),
        ]);
        let outcome = botkins(&service, Typed::pipe(""), &["chat", "Robin", "-m", "Start two checks", "--json"]);
        let view: Value = serde_json::from_str(&outcome.out).unwrap();
        assert_eq!(view["status"], "Needs you", "{}", outcome.out);
        assert_eq!(view["requestId"], request["id"]);
        assert!(!service.called().contains(&"chat.respond".to_owned()));
    }
}

const SECRET: &str = "made-up-secret-7f3a";

#[test]
fn a_secret_from_a_pipe_reaches_the_service_and_is_never_printed() {
    for (argv, replies) in secret_commands() {
        for json in [false, true] {
            let service = Service::new(replies.clone());
            let mut words = argv.clone();
            if json {
                words.push("--json");
            }
            let outcome = botkins(&service, Typed::pipe(&format!("{SECRET}\n")), &words);
            assert!(service.was_sent(SECRET), "{words:?} did not send the secret: {}{}", outcome.out, outcome.err);
            assert!(!outcome.out.contains(SECRET) && !outcome.err.contains(SECRET), "{words:?} printed the secret: {}{}", outcome.out, outcome.err);
        }
    }
}

#[test]
fn a_secret_at_a_terminal_is_typed_without_showing_it() {
    for (argv, replies) in secret_commands() {
        let service = Service::new(replies);
        let input = Typed::terminal(&[SECRET]);
        let (hidden, shown) = (input.hidden.clone(), input.shown.clone());
        let outcome = botkins(&service, input, &argv);
        assert!(service.was_sent(SECRET), "{argv:?} did not send the secret: {}{}", outcome.out, outcome.err);
        assert_eq!(hidden.lock().unwrap().len(), 1, "{argv:?} asked {:?} hidden and {:?} shown", hidden.lock().unwrap(), shown.lock().unwrap());
        assert!(!outcome.out.contains(SECRET) && !outcome.err.contains(SECRET), "{argv:?} printed the secret");
    }
}

#[test]
fn a_secret_given_as_an_argument_is_not_used() {
    for (argv, replies) in secret_commands() {
        let service = Service::new(replies);
        let mut words = argv.clone();
        words.push(SECRET);
        let outcome = botkins(&service, Typed::pipe(""), &words);
        // A command that takes more words (a name of several) may keep it as a word, never as the secret.
        let sent_as_secret = service.calls.lock().unwrap().iter().any(|(_, args)| {
            args.iter().any(|arg| ["secret", "token", "password", "key", "value"].iter().any(|field| arg.get(field).and_then(Value::as_str) == Some(SECRET)))
        });
        assert!(!sent_as_secret, "{words:?} took the secret from the command line: {}{}", outcome.out, outcome.err);
    }
}

/// desktop/test/terminal-cli.test.mjs: a model that Botkins lists itself says that nobody checked the
/// account can use it.
#[test]
fn a_supplemental_model_is_marked_access_unverified() {
    let row = |id: &str, supplemental: bool| {
        let mut row = json!({"ref": format!("claude/{id}"), "name": id, "provider": "claude", "providerName": "Claude", "available": true, "efforts": []});
        if supplemental {
            row["supplemental"] = json!(true);
            row["access"] = json!("unverified");
        }
        row
    };
    let service = Service::new([("models", json!([row("sonnet", false), row("claude-opus-5-6", true)]))]);
    let outcome = botkins(&service, Typed::pipe(""), &["models"]);
    let marked: Vec<&str> = outcome.out.lines().filter(|line| line.contains("access unverified")).collect();
    assert!(marked.len() == 1 && marked[0].contains("claude/claude-opus-5-6"), "{}{}", outcome.out, outcome.err);
}

/// Every character that moves the cursor, changes colours or turns text around.
const HOSTILE: &str = "bad\u{1b}[2J\u{1b}]0;title\u{7}\r\u{8}\u{9b}31m\u{202e}txt";

/// Whether the text moves the cursor, changes a colour or turns text around.
fn takes_the_screen(text: &str) -> bool {
    text.chars().any(|c| c != '\n' && (c.is_control() || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}' | '\u{200e}' | '\u{200f}')))
}

#[test]
fn text_from_a_bot_or_a_chat_cannot_take_the_screen() {
    let todo = json!({ "id": "t1", "position": 1, "text": HOSTILE, "done": false });
    let task = json!({ "id": "k1", "title": HOSTILE, "status": "ready", "priority": "high", "bot": HOSTILE, "createdBy": HOSTILE, "details": HOSTILE, "result": HOSTILE });
    let note = json!({ "id": "n1", "kind": "finding", "text": HOSTILE, "by": HOSTILE, "topic": HOSTILE, "project": HOSTILE, "at": "2025-01-02T03:04:05Z" });
    let cases: Vec<(Vec<&str>, &str, Value)> = vec![
        (vec!["tasks", "list"], "tasks.list", json!([task.clone()])),
        (vec!["tasks", "show", "x"], "tasks.get", task),
        (vec!["todos", "list", "p"], "todos.list", json!({ "project": { "name": HOSTILE }, "todos": [todo] })),
        (vec!["notes", "list"], "notes.list", json!([note])),
        (vec!["bots", "list"], "bots.list", json!([{ "id": "b1", "name": HOSTILE, "role": HOSTILE, "chats": 1 }])),
        (vec!["chats", "list"], "chats.list", json!([{ "id": "c1", "title": HOSTILE, "bot": HOSTILE, "messages": 1 }])),
        (
            vec!["tools", "list"],
            "tools.list",
            json!([{ "id": "t1", "name": HOSTILE, "kind": "http", "url": HOSTILE, "enabled": true, "env": [], "headers": [] }]),
        ),
    ];
    for (argv, method, reply) in cases {
        let service = Service::new([(method, reply)]);
        // At a terminal, whatever the command: `bots list` and `tools list` print names as they are in JavaScript.
        let outcome = run_as(&service, Typed::pipe(""), &argv, Capture::terminal);
        assert_eq!(outcome.code, 0, "{argv:?}: {}", outcome.err);
        assert!(outcome.out.contains("bad"), "{argv:?} did not show the text: {}", outcome.out);
        assert!(!takes_the_screen(&outcome.out) && !takes_the_screen(&outcome.err), "{argv:?} let a control character through: {:?}", outcome.out);
    }
}

#[test]
fn a_pipe_is_given_the_text_the_javascript_program_gives_it() {
    let service = Service::new([("bots.list", json!([{ "id": "b1", "name": "a\u{1b}[31mb", "role": "Coder", "chats": 0 }]))]);
    let outcome = botkins(&service, Typed::pipe(""), &["bots", "list"]);
    assert!(outcome.out.contains("a\u{1b}[31mb"), "{:?}", outcome.out);
}

#[test]
fn an_error_from_the_service_cannot_take_the_screen() {
    struct Failing;
    impl Client for Failing {
        fn socket(&self) -> &Path {
            Path::new("/nowhere")
        }
        fn hello(&self) -> Result<Value, CliError> {
            Ok(json!({}))
        }
        fn call(&self, _: &str, _: &[Value]) -> Result<Value, CliError> {
            Err(CliError::new(HOSTILE))
        }
    }
    let (out, err) = (Capture::new(), Capture::new());
    let io = Io {
        stdin: Box::new(Typed::pipe("")),
        stdout: Box::new(out.clone()),
        stderr: Box::new(err.clone()),
        env: Env::default(),
        client: Some(Arc::new(Failing)),
        cwd: None,
        machine: None,
    };
    let code = run(&["bots".to_owned(), "list".to_owned()], io);
    assert_ne!(code, 0);
    assert!(!takes_the_screen(&err.text()), "{:?}", err.text());
}

/// Each command that removes something, with what it reads first.
fn removals() -> Vec<(Vec<&'static str>, Replies)> {
    let project = json!({ "id": "p1", "name": "Site", "todos": { "open": 0, "done": 0 }, "chats": 0, "artifacts": 0 });
    vec![
        (vec!["projects", "remove", "Site"], vec![("projects.get", project)]),
        (vec!["tasks", "remove", "Fix"], vec![("tasks.get", json!({ "id": "k1", "title": "Fix", "status": "ready" }))]),
        (vec!["notes", "remove", "n1"], vec![("notes.get", json!({ "id": "n1", "by": "Ada", "text": "x" }))]),
        (vec!["todos", "remove", "Site", "1"], vec![("todos.get", json!({ "project": { "id": "p1", "name": "Site" }, "todo": { "id": "t1", "text": "x" } }))]),
        (vec!["tasks", "filter-remove", "Mine"], vec![]),
    ]
}

#[test]
fn a_removal_with_no_terminal_and_no_yes_fails_in_the_same_words_and_removes_nothing() {
    for (argv, replies) in removals() {
        for input in [Typed::pipe("y\n"), Typed::terminal(&["y"])] {
            // A terminal asks; a pipe cannot say yes, and neither can a program that reads JSON.
            let json = input.tty;
            let mut words = argv.clone();
            if json {
                words.push("--json");
            }
            let service = Service::new(replies.clone());
            let outcome = botkins(&service, input, &words);
            assert_eq!(outcome.code, bk_cli::output::Exit::USAGE, "{words:?}: {}{}", outcome.out, outcome.err);
            assert!(outcome.err.contains("This needs a yes. Run it again with --yes."), "{words:?}: {}", outcome.err);
            assert!(service.called().iter().all(|method| !method.to_lowercase().contains("remove")), "{words:?} called {:?}", service.called());
        }
    }
}

#[test]
fn a_no_at_the_terminal_removes_nothing() {
    for (argv, replies) in removals() {
        let service = Service::new(replies);
        let outcome = botkins(&service, Typed::terminal(&["n"]), &argv);
        assert_eq!(outcome.code, bk_cli::output::Exit::FAILED, "{argv:?}: {}{}", outcome.out, outcome.err);
        assert!(service.called().iter().all(|method| !method.to_lowercase().contains("remove")), "{argv:?} called {:?}", service.called());
    }
}

#[test]
fn json_output_is_one_document_and_nothing_else() {
    let cases: Vec<(Vec<&str>, Replies)> = vec![
        (vec!["tasks", "list", "--json"], vec![("tasks.list", json!([{ "id": "k1", "title": "a\nb" }]))]),
        (vec!["bots", "list", "--json"], vec![("bots.list", json!([]))]),
        (vec!["projects", "list", "--json"], vec![("projects.list", json!([]))]),
        (vec!["help", "--json"], vec![]),
        (vec!["--version", "--json"], vec![]),
        // A refusal is a document too.
        (vec!["tasks", "list", "--json"], vec![]),
        (vec!["tasks", "nothing", "--json"], vec![]),
    ];
    for (argv, replies) in cases {
        let service = Service::new(replies);
        let outcome = botkins(&service, Typed::pipe(""), &argv);
        let document = outcome.out.strip_suffix('\n').unwrap_or(&outcome.out);
        assert!(!document.contains('\n'), "{argv:?}: more than one line: {document}");
        serde_json::from_str::<Value>(document).unwrap_or_else(|error| panic!("{argv:?}: not a document ({error}): {document}"));
    }
}

/// A socket that answers each call with the value the table gives for its method. A method that waits (`events.wait`, a
/// waiting `logs.read`) is never answered.
fn serve(path: &Path, replies: HashMap<&'static str, Value>) {
    let listener = UnixListener::bind(path).unwrap();
    let replies = Arc::new(replies);
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { return };
            let replies = replies.clone();
            std::thread::spawn(move || {
                let mut request = Vec::new();
                let mut chunk = [0u8; 4096];
                let body = loop {
                    let Ok(count) = stream.read(&mut chunk) else { return };
                    if count == 0 {
                        return;
                    }
                    request.extend_from_slice(&chunk[..count]);
                    let text = String::from_utf8_lossy(&request).into_owned();
                    let Some((head, body)) = text.split_once("\r\n\r\n") else { continue };
                    let length = head
                        .lines()
                        .find_map(|line| line.to_ascii_lowercase().strip_prefix("content-length:").and_then(|n| n.trim().parse::<usize>().ok()))
                        .unwrap_or(0);
                    if body.len() >= length {
                        break body.to_owned();
                    }
                };
                let asked: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
                let method = asked["method"].as_str().unwrap_or("");
                if method == "events.wait" || (method == "logs.read" && asked["args"][0]["wait"] == json!(true)) {
                    std::thread::sleep(Duration::from_secs(60));
                    return;
                }
                let answer = json!({ "ok": true, "value": replies.get(method).cloned().unwrap_or(json!([])) }).to_string();
                let head = format!("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n", answer.len());
                let _ = stream.write_all(head.as_bytes());
                let _ = stream.write_all(answer.as_bytes());
            });
        }
    });
}

/// A folder whose socket path is short enough for the system.
fn socket_folder() -> (tempfile::TempDir, PathBuf) {
    let folder = tempfile::Builder::new().prefix("bk").tempdir_in("/tmp").unwrap();
    let socket = folder.path().join("s");
    (folder, socket)
}

fn program(folder: &Path, socket: &Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_botkins"));
    command.env_clear().env("HOME", folder).env("BOTKINS_DATA_DIR", folder).env("TERM", "xterm").env("TZ", "UTC").arg("--socket").arg(socket);
    command
}

#[test]
fn a_reader_that_goes_away_ends_the_program_quietly() {
    let (folder, socket) = socket_folder();
    let bots: Vec<Value> = (0..5000).map(|n| json!({ "id": format!("b{n}"), "name": format!("Bot number {n}"), "role": "Assistant", "chats": 0 })).collect();
    serve(&socket, HashMap::from([("bots.list", json!(bots))]));
    let mut child = program(folder.path(), &socket).args(["bots", "list"]).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
    let mut first = [0u8; 16];
    let mut out = child.stdout.take().unwrap();
    out.read_exact(&mut first).unwrap();
    drop(out);
    let ended = child.wait_with_output().unwrap();
    use std::os::unix::process::ExitStatusExt;
    assert!(ended.status.success() || ended.status.signal() == Some(libc::SIGPIPE), "{:?}", ended.status);
    assert_eq!(String::from_utf8_lossy(&ended.stderr), "");
}

/// A pseudo terminal: what the test reads and types at, and what the program has as its terminal.
struct Pty {
    master: std::fs::File,
    slave: OwnedFd,
    seen: Arc<Mutex<Vec<u8>>>,
}

impl Pty {
    fn open() -> Self {
        let (mut master, mut slave) = (0, 0);
        let mut size = libc::winsize { ws_row: 24, ws_col: 80, ws_xpixel: 0, ws_ypixel: 0 };
        // SAFETY: openpty writes two descriptors, and reads the size it is given.
        // macOS takes the size as `*mut`, where Linux takes `*const` and Clippy says so there.
        #[allow(clippy::unnecessary_mut_passed)]
        let status = unsafe { libc::openpty(&mut master, &mut slave, std::ptr::null_mut(), std::ptr::null_mut(), &mut size) };
        assert_eq!(status, 0, "{}", io::Error::last_os_error());
        // SAFETY: both descriptors are new and owned here from now on.
        let (master, slave) = unsafe { (std::fs::File::from_raw_fd(master), OwnedFd::from_raw_fd(slave)) };
        let seen = Arc::new(Mutex::new(Vec::new()));
        let (mut reader, keep) = (master.try_clone().unwrap(), seen.clone());
        std::thread::spawn(move || {
            let mut chunk = [0u8; 4096];
            while let Ok(count) = reader.read(&mut chunk) {
                if count == 0 {
                    break;
                }
                keep.lock().unwrap().extend_from_slice(&chunk[..count]);
            }
        });
        Self { master, slave, seen }
    }

    fn settings(&self) -> (libc::tcflag_t, libc::tcflag_t, libc::tcflag_t, libc::tcflag_t) {
        let mut term = std::mem::MaybeUninit::<libc::termios>::zeroed();
        // SAFETY: tcgetattr fills the structure on success, which is checked.
        assert_eq!(unsafe { libc::tcgetattr(self.slave.as_raw_fd(), term.as_mut_ptr()) }, 0);
        // SAFETY: filled by the call above.
        let term = unsafe { term.assume_init() };
        // (PENDIN is the system's own note that typed input waits to be read again, not a setting.)
        (term.c_iflag, term.c_oflag, term.c_cflag, term.c_lflag & !libc::PENDIN)
    }

    fn start(&self, command: &mut Command) -> std::process::Child {
        let copy = || Stdio::from(self.slave.try_clone().unwrap());
        command.stdin(copy()).stdout(copy()).stderr(copy()).spawn().unwrap()
    }

    fn text(&self) -> String {
        String::from_utf8_lossy(&self.seen.lock().unwrap()).into_owned()
    }

    fn wait_for(&self, what: &str) {
        let started = Instant::now();
        while !self.text().contains(what) {
            assert!(started.elapsed() < Duration::from_secs(30), "no {what:?} in {:?}", self.text());
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn type_keys(&mut self, keys: &[u8]) {
        self.master.write_all(keys).unwrap();
    }
}

fn end(mut child: std::process::Child) -> std::process::ExitStatus {
    let started = Instant::now();
    loop {
        if let Some(status) = child.try_wait().unwrap() {
            return status;
        }
        if started.elapsed() > Duration::from_secs(30) {
            let _ = child.kill();
            panic!("the program did not end");
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn ctrl_c_at_a_hidden_question_gives_the_terminal_back() {
    let (folder, socket) = socket_folder();
    serve(&socket, HashMap::from([("voice.get", json!({ "providers": [] }))]));
    let mut pty = Pty::open();
    let before = pty.settings();
    let child = pty.start(program(folder.path(), &socket).args(["voice", "key", "gemini"]));
    pty.wait_for("(not shown)");
    // The question is asked before the terminal is changed: give it the moment it takes.
    let started = Instant::now();
    while pty.settings() == before && started.elapsed() < Duration::from_secs(10) {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(pty.settings().3 & libc::ECHO, 0, "what is typed would be shown");
    pty.type_keys(b"half a key\x03");
    let status = end(child);
    assert!(!status.success());
    assert_eq!(pty.settings(), before);
    assert!(!pty.text().contains("half a key"), "{:?}", pty.text());
}

#[test]
fn ctrl_c_on_the_dashboard_gives_the_screen_and_the_terminal_back() {
    let (folder, socket) = socket_folder();
    serve(&socket, HashMap::from([("status", json!({ "version": "1", "uptimeSeconds": 1 }))]));
    let mut pty = Pty::open();
    let before = pty.settings();
    let child = pty.start(program(folder.path(), &socket).arg("tui"));
    pty.wait_for("Overview");
    pty.type_keys(b"\x03");
    assert!(end(child).success());
    assert_eq!(pty.settings(), before);
    pty.wait_for("\u{1b}[?25h\u{1b}[?1049l");
}

#[test]
fn a_request_to_end_closes_the_dashboard_the_same_way() {
    let (folder, socket) = socket_folder();
    serve(&socket, HashMap::new());
    let pty = Pty::open();
    let before = pty.settings();
    let child = pty.start(program(folder.path(), &socket).arg("tui"));
    pty.wait_for("Overview");
    // SAFETY: sends a signal to the program this test started.
    unsafe {
        libc::kill(child.id() as libc::pid_t, libc::SIGTERM);
    }
    let status = end(child);
    assert!(status.success(), "{status:?} {:?}", pty.text());
    assert_eq!(pty.settings(), before);
    pty.wait_for("\u{1b}[?25h\u{1b}[?1049l");
}

// "tables, times and durations read well" of desktop/test/terminal-cli.test.mjs.
#[test]
fn tables_times_and_durations_read_well() {
    use bk_cli::output::{ago, duration, table};
    assert_eq!(table(&["NAME", "N"], &[["a", "1"], ["longer", ""]].map(|row| row.map(str::to_owned))), "NAME    N\na       1\nlonger  -");
    let at = |time: &str| bk_base::time::parse(time).unwrap();
    assert_eq!(ago(&json!("2026-01-01T00:00:00Z"), at("2026-01-01T00:03:00Z")), "3 minutes ago");
    assert_eq!(ago(&json!("2026-01-01T02:00:00Z"), at("2026-01-01T00:00:00Z")), "in 2 hours");
    assert_eq!(ago(&Value::Null, 0), "never");
    assert_eq!([42, 125, 3725, 90000].map(duration), ["42s", "2m 5s", "1h 2m", "1d 1h"]);
}
