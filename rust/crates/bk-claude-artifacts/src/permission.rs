//! The check of every permission Claude Code asks for while it runs (`evaluateArtifactPermissionRequest` of `claude-artifacts.mjs`).
//!
//! Claude Code asks `can_use_tool` before each tool. The answer here is the list of what is allowed: reading the staged page, and
//! the one `Artifact` operation that was asked for, aimed at the requested place, which is private. Anything else is refused, with
//! the words of the refusal.

use crate::parse::parse_update_visibility_prompt;
use bk_base::{Json, Value, js};
use std::path::{Component, Path, PathBuf};

/// What was asked and where the staged file is.
#[derive(Clone, Copy, Debug, Default)]
pub struct Context<'a> {
    /// "publish", "update", "read" or "list".
    pub operation: Option<&'a str>,
    /// The artifact an update or a read is about.
    pub expected_url: Option<&'a str>,
    /// The folder that holds `artifact.html`.
    pub resolved_cwd: Option<&'a str>,
    /// How many writes were allowed already in this run.
    pub write_count: u32,
}

/// The answer to one permission request.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Decision {
    /// Whether the tool may run.
    pub allow: bool,
    /// The words told to Claude Code when it may not (empty when it may).
    pub deny_message: String,
    /// Whether this request is an upload.
    pub is_write: bool,
    /// What the place was reported to be: "private", "shared" or "unknown", when it was looked at.
    pub visibility: Option<&'static str>,
    /// The words told to the person when the refusal is about the operation asked for.
    pub refusal: Option<String>,
}

impl Decision {
    fn read(allow: bool, deny: &str) -> Self {
        Self { allow, deny_message: if allow { String::new() } else { deny.to_owned() }, is_write: false, visibility: None, refusal: None }
    }

    fn refuse(message: String, is_write: bool, visibility: Option<&'static str>) -> Self {
        Self { allow: false, refusal: Some(message.clone()), deny_message: message, is_write, visibility }
    }

    fn allowed() -> Self {
        Self { allow: true, deny_message: String::new(), is_write: true, visibility: Some("private"), refusal: None }
    }
}

/// `path.resolve(cwd, file)` followed by the cleaning of `.`, `..` and repeated slashes, on the POSIX form of a path.
pub(crate) fn resolve(cwd: &str, file: &str) -> PathBuf {
    let joined = if Path::new(file).is_absolute() { PathBuf::from(file) } else { Path::new(cwd).join(file) };
    clean(&joined)
}

fn clean(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::ParentDir => {
                if !out.pop() && !path.has_root() {
                    out.push("..");
                }
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Whether two paths are the same file, as the file system says (a symlinked temp folder gives two names to one file).
fn same_file(a: &Path, b: &Path) -> bool {
    use bk_base::os::MetadataExt as _;
    let (Ok(x), Ok(y)) = (bk_base::os::stat(a), bk_base::os::stat(b)) else { return false };
    x.ino() == y.ino() && x.dev() == y.dev()
}

/// Whether a tool input value is unset: absent, null or a blank string.
fn is_unset(value: &Value) -> bool {
    match value {
        Value::Null => true,
        Value::String(text) => js::trim(text).is_empty(),
        _ => false,
    }
}

/// Decides one permission request from Claude Code against the operation asked for, the staged page, the place and the rule that a
/// write goes only to a private place.
pub fn evaluate_artifact_permission_request(request: &Value, context: &Context<'_>) -> Decision {
    let tool_name = request.at("tool_name").as_str();
    let none = Value::Object(Default::default());
    let input = match request.at("input") {
        object @ Value::Object(_) => object,
        _ => &none,
    };
    let operation = context.operation.filter(|name| !name.is_empty());
    let expected = context.expected_url.filter(|url| !url.is_empty());
    let staged: Option<PathBuf> = context.resolved_cwd.filter(|cwd| !cwd.is_empty()).map(|cwd| clean(&Path::new(cwd).join("artifact.html")));
    let cwd = context.resolved_cwd.unwrap_or("");
    let is_staged = |file: &Value| -> bool {
        let (Some(staged), Some(text)) = (&staged, file.as_str()) else { return false };
        if js::trim(text).is_empty() {
            return false;
        }
        let target = resolve(cwd, text);
        target == *staged || (target.exists() && staged.exists() && same_file(&target, staged))
    };
    let url_matches = |value: &Value| expected.is_some_and(|url| value.as_str() == Some(url));

    if tool_name == Some("Read") {
        let allow = matches!(operation, Some("publish" | "update")) && is_staged(input.at("file_path"));
        return Decision::read(allow, "Only reading the staged artifact.html file is permitted.");
    }
    if tool_name != Some("Artifact") {
        return Decision::read(false, "Only Artifact operations on the staged file are permitted.");
    }

    let action = input.at("action").as_str().unwrap_or("publish");
    if operation == Some("list") {
        return Decision::read(action == "list", "Only listing artifacts is permitted for this request.");
    }
    if operation == Some("read") {
        let allow = action == "read" && (expected.is_none() || url_matches(input.at("url")));
        return Decision::read(allow, "Only reading the requested artifact URL is permitted for this request.");
    }
    if operation == Some("update") && action == "read" {
        let allow = expected.is_none() || url_matches(input.at("url"));
        let deny = "Refused to update: read target URL did not match the requested artifact.";
        return Decision {
            allow,
            deny_message: if allow { String::new() } else { deny.to_owned() },
            is_write: false,
            visibility: None,
            refusal: (!allow).then(|| deny.to_owned()),
        };
    }
    if action != "publish" || !matches!(operation, Some("publish" | "update")) {
        let verb = if operation == Some("update") { "update" } else { "publish" };
        let message = format!(r#"Refused to {verb}: unexpected Artifact action "{action}" for requested operation "{}"."#, operation.unwrap_or("unknown"));
        let tell = matches!(operation, Some("publish" | "update"));
        return Decision { allow: false, deny_message: message.clone(), is_write: false, visibility: None, refusal: tell.then_some(message) };
    }

    let verb = if operation == Some("update") { "update" } else { "publish" };
    if context.write_count >= 1 {
        return Decision::refuse(format!("Refused to {verb}: only one authorized Artifact write is permitted per request."), true, None);
    }
    // The source is bound to the staged artifact.html; every other file, edit, asset, copy or type parameter is refused.
    if !is_staged(input.at("file_path")) {
        return Decision::refuse(format!("Refused to {verb}: file_path did not match the staged artifact.html file."), true, None);
    }
    let pin = input.at("__artifactPublishSourcePin");
    if let Some(path) = pin.at("path").as_str().map(|_| pin.at("path"))
        && !is_staged(path)
    {
        return Decision::refuse(format!("Refused to {verb}: pinned source file did not match the staged artifact.html file."), true, None);
    }
    if pin.at("redirected") == &Value::Bool(true) {
        return Decision::refuse(format!("Refused to {verb}: staged source file was redirected."), true, None);
    }
    let unsupported = input.at("asset") == &Value::Bool(true)
        || ["from_url", "type_url", "root", "files", "file_paths", "edits", "asset_ids", "capabilities", "contract"].iter().any(|key| !is_unset(input.at(key)))
        || input.at("pin") == &Value::Bool(true);
    if unsupported {
        return Decision::refuse(format!("Refused to {verb}: unsupported Artifact publish fields are not permitted."), true, None);
    }

    let pinned_target = input.at("__artifactPublishTarget");
    if operation == Some("publish") {
        // A new publish must never overwrite an existing artifact URL, whether given directly or pinned by the program.
        if !is_unset(input.at("url")) || !is_unset(pinned_target) {
            return Decision::refuse("Refused to publish: new publish approval cannot update an existing artifact URL.".to_owned(), true, None);
        }
        let visibility = parse_update_visibility_prompt(request);
        if visibility != "private" {
            let message = if visibility == "shared" {
                "Refused to publish: destination was reported as shared rather than private."
            } else {
                "Refused to publish: could not confirm this new Claude artifact starts private before uploading."
            };
            return Decision::refuse(message.to_owned(), true, Some(visibility));
        }
        return Decision::allowed();
    }

    // An update must name the exact requested artifact and be confirmed private before the upload.
    if !url_matches(input.at("url")) {
        return Decision::refuse("Refused to update: target URL did not match the requested artifact.".to_owned(), true, None);
    }
    if let Some(target) = pinned_target.as_str()
        && Some(target) != expected
    {
        return Decision::refuse("Refused to update: resolved target URL did not match the requested artifact.".to_owned(), true, None);
    }
    let visibility = parse_update_visibility_prompt(request);
    if visibility == "private" {
        return Decision::allowed();
    }
    let message = if visibility == "shared" {
        "Refused to update: this Claude artifact is shared. Private-only updates cannot overwrite shared artifacts."
    } else {
        "Refused to update: could not confirm this Claude artifact is private before uploading."
    };
    Decision::refuse(message.to_owned(), true, Some(visibility))
}
