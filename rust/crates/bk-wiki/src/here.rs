//! What the published FAQ says that doesn't hold on this host.
//!
//! The page speaks for every version of Botkins: it has several harnesses to choose from, and a host
//! written in JavaScript. A bot that repeats it would offer a person what isn't here.

use crate::howto::Faq;

/// Answers of our own, by the id of the question.
const ANSWERS: [(&str, &str); 3] = [
    (
        "what-is-a-harness",
        "A harness runs a bot's turn around the model: the agent loop and the tools. Botkins has one, the Botkins harness, built on a customized OpenCode V2 engine. Every bot runs on it, with every model and plan. There is no other harness or engine to choose. The model transport, such as the Claude SDK, is separate from the harness.
Some models come with a program that runs its own conversation inside the Botkins harness: Grok, Kiro, Antigravity and fx, and Codex when it uses an OpenAI API key, Amazon Bedrock or Google Cloud. They get Botkins' tools and approval cards, but hooks don't run on their messages and tool calls. All of them except Codex take a message you send during a reply at the next turn.
Its settings are in Settings › Advanced › Tools and context, on the computer and the phone. Two of them are off until you turn them on: Code Mode (lets a bot combine allowed Botkins tools in a confined JavaScript program and return just the result) and Keep chats warm (sends a keep-alive every 5 minutes for up to an hour after the last regular request, up to 11 extra requests per idle chat, which use tokens and may cost extra).
Under Settings › Chat › When sending during a reply (synced across desktop, phone and CLI), choose Steer (default, guides an active reply), Queue (waits for the next turn), or Interrupt & send (stops the current reply and sends your message right away). The harness also runs approved plugin hooks and MCP servers.
Interactive bots try a suitable app connection or API first, then browser tools, local desktop tools and Node Host tools. Browser tools prefer the paired extension and can fall back to built-in Chromium when enabled. Bots are told to use screen coordinates only as a last resort.",
    ),
    (
        "runtime-architecture",
        "Both the desktop app and the headless server (botkins serve) run the same host, a program written in Rust. The desktop app adds its window (Electron with a local React UI); the headless server exposes the same workspace over a local socket and the encrypted Link protocol.
The host is a few processes that talk over one private local socket. A supervisor starts them, and starts one again that ended.
- Workspace. Manages bots, chats, approvals, routines, tasks, workflows, Spaces, memory and the wiki, holds the keys, and is the only one that writes the database, keeping desktop and phone in sync.
- Harness. Runs each turn on the engine, a server program that it starts when a turn needs it and stops when it has been idle.
- Link. Holds the network connections to phones and other computers. It has no key and can't read what it carries.
- ToolBridge (127.0.0.1). A localhost MCP server protected by a per-session Bearer secret. Botkins applies the bot's policy and the turn's access rules before exposing tools, and checks access again when a deferred tool runs.
- Gateway (127.0.0.1). A localhost HTTP proxy guarded by a per-run secret. The engine sends its model requests to the Gateway, which attaches your plan sign-in or API key and forwards them to the provider, so credentials never enter the engine.
- Isolated surfaces. Rich UI views (HTML frames, standalone HTML apps, MCP Apps) are served through custom sandboxed origins (botkins-app:// on desktop, isolated WebViews on mobile) with strict Content Security Policies and no access to host internals.",
    ),
    (
        "harness-and-tool-protocols",
        "- MCP (Model Context Protocol): Botkins acts as both an MCP client (over stdio, Streamable HTTP and SSE for user-added servers, Composio and bundled cua-driver) and a local MCP server via ToolBridge so the harness receives Botkins' own tools. Authenticated MCP servers use OAuth 2.1 with PKCE S256 and RFC 9728 / 8414 / 7591 discovery and dynamic registration.
- Harness: The Botkins harness runs a customized OpenCode V2 engine, a program of its own. The workspace process handles approvals and Botkins tools.
- Model APIs through the Gateway: The local Gateway translates the engine's requests into OpenAI Responses, OpenAI Chat Completions and Anthropic Messages formats so plan sign-ins and keys stay out of the engine.
- Channel Hooks and events: Native adapters bridge Slack, Telegram, Discord and macOS iMessage into chats, while HTTP webhooks and GitHub events trigger Workflows.",
    ),
];

/// Lines of other answers, by how they start, and what stands there instead (nothing: the line goes).
const LINES: [(&str, &str, Option<&str>); 1] =
    [("languages-and-frameworks", "- Runtime core, CLI and headless server:", Some("- Host, CLI and headless server: Rust, with SQLite built in."))];

/// Goes with the answers that compare harnesses.
pub(crate) const NOTE: &str = "This computer runs every bot on the Botkins harness. There is no other harness or engine to choose. Where an answer compares them, only what it says of the default, Botkins, holds here.";

/// The FAQ as it holds on this host.
pub(crate) fn corrected(mut faq: Faq) -> Faq {
    for item in faq.sections.iter_mut().flat_map(|section| section.items.iter_mut()) {
        if let Some((_, answer)) = ANSWERS.iter().find(|(id, _)| *id == item.id) {
            item.answer = (*answer).to_owned();
        }
        for (_, start, instead) in LINES.iter().filter(|(id, ..)| *id == item.id) {
            let lines = item.answer.split('\n').filter_map(|line| if line.starts_with(start) { *instead } else { Some(line) });
            item.answer = lines.collect::<Vec<_>>().join("\n");
        }
    }
    faq
}

/// Whether an answer needs the [`NOTE`]: it speaks of harnesses, and isn't one of ours.
pub(crate) fn compares(id: &str, answer: &str) -> bool {
    crate::rx::pattern!(HARNESS, r"(?i)harness|\bPi\b|Copilot SDK");
    !ANSWERS.iter().any(|(ours, _)| *ours == id) && HARNESS.is_match(answer)
}
