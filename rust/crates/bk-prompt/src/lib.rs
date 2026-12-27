//! The system prompt of a Botkins session, byte-identical to what the JavaScript host builds
//! (`desktop/desktop/providers/botkins/{prompt,session-prompt,shell}.mjs`).
//!
//! The crate has no dependencies and does no I/O except [`project_context`], which reads the
//! person's `AGENTS.md` / `CLAUDE.md` files.

mod context;
mod harness;
mod js;
mod profile;
mod session;

pub use context::project_context;
pub use harness::HARNESS_IDENTITY;
pub use profile::{Family, ProgressStyle, PromptProfile, resolve_prompt_profile};
pub use session::{SHELL_GUIDELINES, SHELL_SNIPPET, native_session_prompt, session_prompt, uses_patch};

/// Everything the prompt depends on. All text is used verbatim.
#[derive(Clone, Debug, Default)]
pub struct PromptInput {
    /// The model id as the person chose it, e.g. "gpt-5.2-codex" (JS: options.model.model).
    pub model: String,
    /// What JS `transportLabel(options.model.source)` returned, already resolved by the caller
    /// ("ChatGPT", "Claude SDK", "GitHub Copilot", "OpenCode", a key provider's name), or None.
    pub transport: Option<String>,
    /// JS spec.folder.
    pub folder: String,
    /// JS `instructions` argument of sessionPrompt (the `extra` of botkinsHarnessPrompt).
    pub instructions: String,
    /// Names of the bridge tools (JS bridgeTools.map(t => t.name)), in any order.
    pub bridge_tools: Vec<String>,
    /// JS toolPrefix, e.g. "botkins_".
    pub tool_prefix: String,
    /// JS `project` (the result of project_context), or empty.
    pub project: String,
    /// JS spec.coding: Some(true|false) when the spec says it, None when it is undefined.
    pub coding: Option<bool>,
    pub sources_only: bool,
    pub unattended: bool,
    pub autonomous: bool,
    pub code_mode: bool,
    /// JS spec.profileTools (a Set of native tool names), or None when the spec has none.
    pub profile_tools: Option<Vec<String>>,
}
