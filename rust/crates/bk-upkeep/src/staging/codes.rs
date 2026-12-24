//! The words a rejection may carry into the ledger. Free text, and anything the model wrote, always
//! collapses to "rejected" (`sanitizeRejectionCode` of `upkeep-staging.mjs`).

use std::sync::LazyLock;

use bk_base::js;
use regex::Regex;

const BOT_WRITTEN: &[&str] =
    &["none", "own", "temporary", "helper", "panel", "proactive", "reaction", "routine", "task", "workflow", "channel", "bot", "member", "other"];
const SECRET: &[&str] = &["credential", "ssn", "gov-id", "bank-account", "card-code", "payment-card"];
const INJECTION: &[&str] = &["role-tag", "prompt-template", "role-prefix", "role-heading", "ignore-previous", "imperative-rule", "tool-name", "exfil-link"];
const SOURCE: &[&str] = &[
    "invalid-chat-source",
    "missing-chat-id",
    "invalid-message-index",
    "invalid-bot-id",
    "chat-not-found",
    "not-owner-only-chat",
    "invalid-message-time",
    "source-no-longer-in-chat",
    "message-out-of-range",
    "source-not-user-message",
    "source-member-authored",
    "source-bot-written",
    "missing-source",
    "missing-workspace-for-chat-source",
    "invalid-import-id",
    "invalid-import-provider",
    "invalid-import-file",
    "invalid-import-line",
    "legacy-source-requires-migration",
    "invalid-legacy-file",
    "invalid-legacy-line",
    "invalid-legacy-bot",
    "empty-derived-from",
    "invalid-derived-ref",
    "unresolved-derived-ref",
    "tool-source-forbidden",
    "invalid-tool-name",
    "invalid-evidence-id",
    "invalid-tool-timestamp",
    "unsupported-source-type",
];
const SCHEMA: &[&str] = &[
    "entry-not-object",
    "invalid-schema-version",
    "invalid-entry-id",
    "invalid-entry-kind",
    "invalid-entry-text",
    "erased-entry-must-clear-text",
    "empty-entry-text",
    "entry-text-over-limit",
    "invalid-confidence",
    "invalid-sensitivity",
    "missing-source",
    "invalid-by",
    "invalid-bots",
    "invalid-createdAt",
    "invalid-observedAt",
    "invalid-updatedAt",
    "invalid-lastConfirmedAt",
    "invalid-subject",
    "invalid-subject-slug",
    "invalid-domain",
    "invalid-supersedes",
    "invalid-supersededBy",
    "invalid-tombstone",
    "invalid-textHash",
    "invalid-legacyKey",
];
const STATIC: &[&str] = &[
    "rejected",
    "budget",
    "verification-reserve",
    "disabled",
    "on-battery",
    "bot-busy",
    "stopped",
    "already-promoted",
    "undone",
    "invalid-text",
    "hidden-characters",
    "sensitive-forbidden",
    "sensitive-low-confidence",
    "sensitive-mislabeled",
    "unreviewed-import-confidence-over-cap",
    "invalid-path",
    "invalid-bot-id",
    "scope-missing-bot",
    "wrong-bot-scope",
    "scope-missing-owner",
    "identity-readonly",
    "disallowed-target-path",
    "unsafe-staging-path",
    "missing-changeset",
    "staging-run-over-4mib",
    "corrupt-changeset",
    "invalid-manifest-identifiers",
    "invalid-scopes",
    "invalid-scope",
    "invalid-manifest-collections",
    "invalid-target",
    "unsafe-target-path",
    "unsafe-staged-file",
    "missing-staged-file",
    "staged-hash-mismatch",
    "unknown-target-op",
    "stale-target",
    "target-already-exists",
    "base-hash-mismatch",
    "jsonl-op-on-non-jsonl",
    "invalid-jsonl-ops",
    "invalid-jsonl-ops-key",
    "invalid-jsonl-ops-append",
    "invalid-jsonl-ops-patch",
    "invalid-jsonl-append-ops",
    "empty-jsonl-patch-ops",
    "malformed-jsonl-append-item",
    "malformed-jsonl-patch-item",
    "malformed-jsonl-patch-id",
    "malformed-jsonl-patch-set",
    "patch-cannot-modify-tombstone",
    "empty-jsonl-patch-set",
    "patch-target-missing",
    "patch-target-tombstoned",
    "duplicate-entry-id",
    "duplicate-legacy-key",
    "erased-text-blocked",
    "live-jsonl-corrupt",
    "jsonl-noop",
    "erased-tombstone-removed",
    "wrong-bank-kind",
    "wrong-entry-kind",
    "goal-not-found",
    "goal-not-owner-space",
    "goal-wrong-bot",
    "cap-exceeded-bytes",
    "cap-exceeded-goal-notes",
    "memory-over-max",
    "cap-exceeded-entries",
    "cap-exceeded-open-repairs",
    "invalid-json",
    "cap-exceeded-items",
    "invalid-workspace-op",
    "missing-expectedUpdatedAt",
    "workspace-op-invalid-fields",
    "workspace-op-empty-fields",
    "workspace-op-disallowed-field",
    "workspace-op-invalid-status",
    "workspace-op-invalid-value",
    "workspace-op-missing-retire-status",
    "workspace-op-invalid-bot",
    "workspace-op-wrong-bot",
    "workspace-op-requires-bot-scope",
    "workspace-op-target-missing",
    "workspace-op-invalid-scope",
    "workspace-op-non-owner-space",
    "workspace-op-wrong-kind",
    "workspace-op-not-open",
    "stale-workspace-op",
    "dream-invalid-headings",
    "dream-empty",
    "synthesis-invalid-headings",
    "synthesis-volatile-line",
    "alignment-state-invalid-shape",
    "alignment-state-invalid-kind",
    "repair-invalid-record",
    "repair-disallowed-field",
    "repair-invalid-label",
    "repair-invalid-status",
    "repair-invalid-source",
    "repair-invalid-timestamp",
    "repair-invalid-changed",
];
const PROFILE_FILES: &[&str] = &["AGENTS.md", "USER.md", "TOOLS.md", "PROACTIVE_PREFERENCES.md", "IDENTITY.md", "PERSONALITY.md"];
const PROFILE_UNATTENDED: &[&str] =
    &["disallowed-file", "budget-exceeded", "proactive-rule-wrong-file", "cannot-remove-lines", "cross-file-duplicate", "rejected"];
const STALE: &[&str] = &["target-already-exists", "base-hash-mismatch", "jsonl-noop", "stale-workspace-op"];
const RECOVERY: &[&str] = &[
    "learning-disabled",
    "invalid-journal",
    "invalid-target",
    "unsafe-target-path",
    "diverged",
    "unsafe-staged-path",
    "missing-staged-copy",
    "invalid-workspace-op",
    "workspace-op-diverged",
];

fn re(pattern: &str) -> Regex {
    Regex::new(pattern).unwrap_or_else(|error| panic!("pattern {pattern}: {error}"))
}

static LINE: LazyLock<Regex> = LazyLock::new(|| re(r"(?s)^line-([1-9][0-9]{0,6}):(.+)$"));
static ITEM: LazyLock<Regex> = LazyLock::new(|| re(r"(?s)^item-([1-9][0-9]{0,6}):(.+)$"));
static JSONL_LINE: LazyLock<Regex> = LazyLock::new(|| re(r"^invalid-jsonl-line:[1-9][0-9]{0,6}$"));
static MEMORY_LINE: LazyLock<Regex> = LazyLock::new(|| re(r"^memory-line-over-600:line-[1-9][0-9]{0,6}$"));
static MEMORY_MAX: LazyLock<Regex> = LazyLock::new(|| re(r"^memory-exceeds-max:[0-9]{1,9}$"));
static MEMORY_REMOVE: LazyLock<Regex> = LazyLock::new(|| re(r"^memory-unattended:cannot-remove-lines:[1-9][0-9]{0,6}$"));
static PROFILE_UNATT: LazyLock<Regex> = LazyLock::new(|| re(r"^profile-unattended:([a-z-]+):([A-Z_]+\.md)$"));
static PROFILE_BUDGET: LazyLock<Regex> = LazyLock::new(|| re(r"^profile-budget-exceeded:([A-Z_]+\.md)$"));
static SKIPPED: LazyLock<Regex> = LazyLock::new(|| re(r"^rebased: skipped \(([a-z-]+)\)$"));
static RECOVERED: LazyLock<Regex> = LazyLock::new(|| re(r"^recovery: ([a-z-]+)$"));

fn leaf(code: &str) -> Option<&str> {
    if STATIC.contains(&code) || SCHEMA.contains(&code) {
        return Some(code);
    }
    if let Some(rest) = code.strip_prefix("secret-or-id:") {
        return SECRET.contains(&rest).then_some(code);
    }
    if let Some(rest) = code.strip_prefix("injection:") {
        return INJECTION.contains(&rest).then_some(code);
    }
    if let Some(rest) = code.strip_prefix("schema:") {
        return SCHEMA.contains(&rest).then_some(code);
    }
    if let Some(sub) = code.strip_prefix("invalid-source:") {
        if SOURCE.contains(&sub) {
            return Some(code);
        }
        return sub.strip_prefix("source-bot-written:").filter(|kind| BOT_WRITTEN.contains(kind)).map(|_| code);
    }
    if let Some(kind) = code.strip_prefix("source-bot-written:") {
        return BOT_WRITTEN.contains(&kind).then_some(code);
    }
    None
}

/// Keeps a reason within the codes that are listed, and numbers that are checked. Anything else is "rejected".
pub fn sanitize_rejection_code(reason: &str) -> String {
    let raw = js::trim(reason);
    if raw.is_empty() {
        return "rejected".into();
    }
    if let Some(code) = leaf(raw) {
        return code.to_owned();
    }
    for (pattern, name) in [(&*LINE, "line"), (&*ITEM, "item")] {
        if let Some(m) = pattern.captures(raw) {
            return match leaf(&m[2]) {
                Some(nested) => format!("{name}-{}:{nested}", &m[1]),
                None => "rejected".into(),
            };
        }
    }
    if JSONL_LINE.is_match(raw) || MEMORY_LINE.is_match(raw) || MEMORY_MAX.is_match(raw) || MEMORY_REMOVE.is_match(raw) {
        return raw.to_owned();
    }
    if let Some(m) = PROFILE_UNATT.captures(raw)
        && PROFILE_UNATTENDED.contains(&&m[1])
        && PROFILE_FILES.contains(&&m[2])
    {
        return raw.to_owned();
    }
    if let Some(m) = PROFILE_BUDGET.captures(raw)
        && PROFILE_FILES.contains(&&m[1])
    {
        return raw.to_owned();
    }
    if raw == "rebased: skipped" {
        return raw.to_owned();
    }
    if let Some(m) = SKIPPED.captures(raw)
        && STALE.contains(&&m[1])
    {
        return raw.to_owned();
    }
    if let Some(m) = RECOVERED.captures(raw)
        && RECOVERY.contains(&&m[1])
    {
        return raw.to_owned();
    }
    "rejected".into()
}

/// A line of the Learning inspector for a run that changed nothing, in words from the codes only.
pub fn controlled_status_summary(status: &str, code: &str, targets: i64, ops: i64) -> String {
    let prefix = match status {
        "skipped" => "Skipped",
        "quarantined" => "Quarantined",
        _ => "Rejected",
    };
    let text = format!("{prefix} ({}): {} target(s), {} op(s)", sanitize_rejection_code(code), targets.max(0), ops.max(0));
    js::head(&text, 140).to_owned()
}
