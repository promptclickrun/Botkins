//! What the program is told and started with (`buildFixedPrompt`, `validateArtifactUrl`, `buildCliArgs`, `buildArtifactEnv`,
//! `ARTIFACT_PERMISSION_SETTINGS` of `claude-artifacts.mjs`).
//!
//! The prompt is a template with only the clean title, the clean icon and the checked URL put in, each in quotes. The page is never in
//! it: it lies in a staged file, and the program is told not to read it.

use std::sync::LazyLock;

use bk_base::{Error, Json, Result, Value, js};
use bk_claude::command::{DROPPED, Env, QUIET};
use regex::Regex;

use crate::text::{FIXED_SYSTEM_PROMPT, pattern, sanitize_icon, sanitize_meta};

/// A claude.ai artifact link inside a text.
pub static ARTIFACT_URL: LazyLock<Regex> = LazyLock::new(|| pattern(r"https://claude\.ai/(?:code/)?artifact/[A-Za-z0-9_-]{8,128}"));
/// A claude.ai artifact link and nothing else.
pub static EXACT_ARTIFACT_URL: LazyLock<Regex> = LazyLock::new(|| pattern(r"\Ahttps://claude\.ai/(?:code/)?artifact/[A-Za-z0-9_-]{8,128}\z"));

/// What a run of Claude Code is asked to do.
#[derive(Clone, Copy, Debug)]
pub struct Params<'a> {
    pub title: &'a Value,
    pub icon: &'a Value,
    pub url: &'a Value,
    pub limit: &'a Value,
}

/// An artifact link, checked and trimmed.
pub fn validate_artifact_url(raw: &Value) -> Result<String> {
    let Some(text) = raw.as_str() else { return Err(Error::new("Provide a valid https://claude.ai/artifact/... URL.")) };
    let trimmed = js::trim(text);
    if !EXACT_ARTIFACT_URL.is_match(trimmed) {
        return Err(Error::new("URL must be a claude.ai artifact link (https://claude.ai/artifact/...)."));
    }
    Ok(trimmed.to_owned())
}

/// The one message a run is given for an action: `publish`, `update`, `list` or `read`.
pub fn build_fixed_prompt(action: &str, params: &Params<'_>) -> Result<String> {
    match action {
        "publish" => {
            let title = Some(sanitize_meta(params.title, 120)).filter(|title| !title.is_empty()).unwrap_or_else(|| "Untitled artifact".to_owned());
            let icon = sanitize_icon(params.icon);
            let mut args = vec!["action=\"publish\"".to_owned(), "file_path=\"artifact.html\"".to_owned(), format!("title={}", js::quoted(&title))];
            if !icon.is_empty() {
                args.push(format!("icon={}", js::quoted(&icon)));
            }
            let args = args.join(", ");
            Ok(format!(
                "Publish the exact local file artifact.html unchanged by calling the Artifact tool once with {args}. Do not read, edit, or modify artifact.html. Reply with ONLY the published https://claude.ai/artifact/... URL."
            ))
        }
        "update" => {
            let url = validate_artifact_url(params.url)?;
            let title = sanitize_meta(params.title, 120);
            let mut args = vec!["action=\"publish\"".to_owned(), format!("url={}", js::quoted(&url)), "file_path=\"artifact.html\"".to_owned()];
            if !title.is_empty() {
                args.push(format!("title={}", js::quoted(&title)));
            }
            let args = args.join(", ");
            let quoted = js::quoted(&url);
            Ok(format!(
                "Update the existing artifact at {url} with the exact local file artifact.html unchanged. Step 1: call Artifact with action=\"read\", url={quoted}, page=true (ignore the returned HTML contents completely). Step 2: call Artifact with {args}. Do not edit artifact.html. Reply with ONLY the published https://claude.ai/artifact/... URL."
            ))
        }
        "list" => {
            let limit = params.limit.as_f64().filter(|limit| limit.fract() == 0.0).map_or(25.0, |limit| limit.clamp(1.0, 200.0));
            Ok(format!(
                "Call the Artifact tool once with action=\"list\", scope=\"mine\", limit={}. Do not call any other tool. Reply with ONLY the word \"done\".",
                js::number(limit)
            ))
        }
        "read" => {
            let url = validate_artifact_url(params.url)?;
            Ok(format!(
                "Call the Artifact tool once with action=\"read\", url={}, page=true. Do not call any other tool. Reply with ONLY the word \"done\".",
                js::quoted(&url)
            ))
        }
        _ => Err(Error::new("Unknown Claude artifact action.")),
    }
}

/// The settings that send every use of the Artifact tool through the permission check over stdio, and keep the tools beside it away.
pub const PERMISSION_SETTINGS: &str = r#"{"permissions":{"ask":["Artifact"],"deny":["ArtifactComments","ArtifactData","ArtifactCheck"]}}"#;

/// The arguments of a headless run: only the Artifact tool (and Read of the staged file when something is written), no connectors,
/// slash commands or settings of the person, every permission asked over stdio, no session kept.
pub fn build_cli_args(model: &str, allow_read: bool) -> Vec<String> {
    let tools = if allow_read { "Artifact,Read" } else { "Artifact" };
    [
        "-p",
        "--output-format",
        "stream-json",
        "--input-format",
        "stream-json",
        "--verbose",
        "--model",
        model,
        "--tools",
        tools,
        "--strict-mcp-config",
        "--disable-slash-commands",
        "--setting-sources",
        "",
        "--settings",
        PERMISSION_SETTINGS,
        "--permission-mode",
        "manual",
        "--no-session-persistence",
        "--permission-prompt-tool",
        "stdio",
        "--system-prompt",
        FIXED_SYSTEM_PROMPT,
    ]
    .iter()
    .map(|arg| (*arg).to_owned())
    .collect()
}

/// The environment of a run: the clean base of Claude Code's own provider, with its extras off, named for Botkins, with the artifact
/// tool on (the chat's runs switch it off) and without what a surrounding Claude Code left.
pub fn build_artifact_env(base: &Env) -> Env {
    let mut environment = base.clone();
    environment.extend(QUIET.iter().map(|(name, value)| ((*name).to_owned(), (*value).to_owned())));
    for (name, value) in [
        ("ENABLE_CLAUDEAI_MCP_SERVERS", "false"),
        ("CLAUDE_CODE_AUTO_CONNECT_IDE", "0"),
        ("CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL", "1"),
        ("CLAUDE_CODE_ENTRYPOINT", "botkins"),
        ("CLAUDE_CODE_ARTIFACT_AUTO_OPEN", "0"),
    ] {
        environment.insert(name.to_owned(), value.to_owned());
    }
    environment.remove("CLAUDE_CODE_DISABLE_ARTIFACT");
    for name in DROPPED {
        environment.remove(name);
    }
    environment
}

/// `params` from the JSON a bot gave.
pub fn params_of(input: &Value) -> Params<'_> {
    Params { title: input.at("title"), icon: input.at("icon"), url: input.at("url"), limit: input.at("limit") }
}
