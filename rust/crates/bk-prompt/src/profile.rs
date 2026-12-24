//! The prompt profile of a model (JS `resolvePromptProfile` and the helpers it calls).
//!
//! Each regular expression of the JavaScript is ported by hand, backtracking included: the
//! alternatives are tried in the order the regex engine would try them.

use crate::js::{digits, letters, no_line_terminator, parse_int, strip_sep};

/// The model family the profile belongs to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Family {
    Default,
    GptModern,
    ClaudeModern,
    Claude,
    Gemini,
}

/// Which `<user_progress_updates>` style a model gets.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProgressStyle {
    None,
    Gemini,
    Claude,
}

/// How the prompt is tuned for a model.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PromptProfile {
    pub family: Family,
    pub gpt_prose: bool,
    pub gpt_simplicity: bool,
    pub gpt_subagent_discipline: bool,
    pub tight_brevity: bool,
    pub progress_style: ProgressStyle,
    pub reduce_aggressive_edits: bool,
}

const DEFAULT: PromptProfile = PromptProfile {
    family: Family::Default,
    gpt_prose: false,
    gpt_simplicity: false,
    gpt_subagent_discipline: false,
    tight_brevity: true,
    progress_style: ProgressStyle::None,
    reduce_aggressive_edits: false,
};

#[derive(Clone, Copy, Debug)]
struct Version {
    major: f64,
    minor: f64,
}

/// JS `bareModelId`: lowercase, trimmed, without a provider prefix or a `:tag`.
fn bare_model_id(model: &str) -> String {
    let trimmed = crate::js::trim(model).to_lowercase();
    let after_slash = match trimmed.rfind('/') {
        Some(i) => &trimmed[i + 1..],
        None => trimmed.as_str(),
    };
    after_slash.split(':').next().unwrap_or("").to_string()
}

/// JS `parseVersion`.
fn parse_version(major: &str, minor: Option<&str>) -> Option<Version> {
    let major = parse_int(major)?;
    let minor = match minor {
        Some(m) if !m.is_empty() => parse_int(m).unwrap_or(0.0),
        _ => 0.0,
    };
    Some(Version { major, minor })
}

/// JS `versionAtLeast`.
fn version_at_least(ver: Option<Version>, min_major: f64, min_minor: f64) -> bool {
    match ver {
        None => false,
        Some(v) => v.major > min_major || (v.major == min_major && v.minor >= min_minor),
    }
}

/// `/^gpt-?(\d+)(?:[.-](\d+))?(?:[.-](.+))?$/`: major, minor and suffix.
fn match_gpt(id: &str) -> Option<(&str, Option<&str>, Option<&str>)> {
    let rest = id.strip_prefix("gpt")?;
    let rest = rest.strip_prefix('-').unwrap_or(rest);
    let (major, r) = digits(rest);
    if major.is_empty() {
        return None;
    }
    if let Some(r1) = strip_sep(r) {
        let (minor, r2) = digits(r1);
        if !minor.is_empty() {
            if let Some(r3) = strip_sep(r2)
                && !r3.is_empty()
                && no_line_terminator(r3)
            {
                return Some((major, Some(minor), Some(r3)));
            }
            if r2.is_empty() {
                return Some((major, Some(minor), None));
            }
        }
        // Backtrack: no minor, the separator starts the suffix.
        if !r1.is_empty() && no_line_terminator(r1) {
            return Some((major, None, Some(r1)));
        }
    }
    if r.is_empty() { Some((major, None, None)) } else { None }
}

/// `/\bcodex\b/.test(suffix)`: `\b` is ASCII word boundaries without the `u` flag.
fn has_codex_word(suffix: &str) -> bool {
    let is_word = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
    let bytes = suffix.as_bytes();
    suffix.match_indices("codex").any(|(i, m)| {
        let before = i == 0 || !is_word(bytes[i - 1]);
        let after = i + m.len() == bytes.len() || !is_word(bytes[i + m.len()]);
        before && after
    })
}

/// `/^name(?:[.-]|$)/`.
fn starts_with_word(id: &str, name: &str) -> bool {
    match id.strip_prefix(name) {
        Some(r) => r.is_empty() || strip_sep(r).is_some(),
        None => false,
    }
}

const TIERS: [&str; 5] = ["opus", "sonnet", "haiku", "fable", "mythos"];

/// `claudeShort`: `/^(?:claude-)?(opus|sonnet|haiku|fable|mythos)(?:[.-](\d+)(?:[.-](\d+))?)?$/`.
/// The outer option is the match; the inner one is whether a version was given.
type ClaudeShort<'a> = (&'a str, Option<(&'a str, Option<&'a str>)>);

fn match_claude_short(id: &str) -> Option<ClaudeShort<'_>> {
    let mut starts = Vec::with_capacity(2);
    if let Some(r) = id.strip_prefix("claude-") {
        starts.push(r);
    }
    starts.push(id);
    for s in starts {
        for tier in TIERS {
            let Some(r) = s.strip_prefix(tier) else { continue };
            if r.is_empty() {
                return Some((tier, None));
            }
            let Some(r1) = strip_sep(r) else { continue };
            let (major, r2) = digits(r1);
            if major.is_empty() {
                continue;
            }
            if r2.is_empty() {
                return Some((tier, Some((major, None))));
            }
            if let Some(r3) = strip_sep(r2) {
                let (minor, r4) = digits(r3);
                if !minor.is_empty() && r4.is_empty() {
                    return Some((tier, Some((major, Some(minor)))));
                }
            }
        }
    }
    None
}

/// `claudeTierFirst`: `/^(?:claude-)?(opus|sonnet|haiku|fable|mythos|[a-z]+)-(\d+)(?:[.-](\d+))?(?:[.-].*)?$/`.
fn match_claude_tier_first(id: &str) -> Option<(&str, &str, Option<&str>)> {
    let mut starts = Vec::with_capacity(2);
    if let Some(r) = id.strip_prefix("claude-") {
        starts.push(r);
    }
    starts.push(id);
    for s in starts {
        let (tier, r) = letters(s);
        if tier.is_empty() {
            continue;
        }
        let Some(r) = r.strip_prefix('-') else { continue };
        let (major, r1) = digits(r);
        if major.is_empty() {
            continue;
        }
        if let Some(r2) = strip_sep(r1) {
            let (minor, r3) = digits(r2);
            if !minor.is_empty() {
                if let Some(r4) = strip_sep(r3)
                    && no_line_terminator(r4)
                {
                    return Some((tier, major, Some(minor)));
                }
                if r3.is_empty() {
                    return Some((tier, major, Some(minor)));
                }
            }
            // Backtrack: no minor, the separator starts the tail.
            if no_line_terminator(r2) {
                return Some((tier, major, None));
            }
        }
        if r1.is_empty() {
            return Some((tier, major, None));
        }
    }
    None
}

/// `claudeVerFirst`: `/^claude-(\d+)(?:[.-](\d+))?(?:[.-]([a-z]+))?/`: major, minor, tier.
fn match_claude_ver_first(id: &str) -> Option<(&str, Option<&str>, Option<&str>)> {
    let r = id.strip_prefix("claude-")?;
    let (major, r1) = digits(r);
    if major.is_empty() {
        return None;
    }
    let (minor, r2) = match strip_sep(r1) {
        Some(x) => match digits(x) {
            (m, rest) if !m.is_empty() => (Some(m), rest),
            _ => (None, r1),
        },
        None => (None, r1),
    };
    let tier = strip_sep(r2).map(letters).and_then(|(t, _)| if t.is_empty() { None } else { Some(t) });
    Some((major, minor, tier))
}

/// The compact form: `/^claude-([a-z]+?)(\d)(\d)?(?:[.-]|$)/`: tier, major digit, minor digit.
fn match_claude_compact(id: &str) -> Option<(&str, &str, Option<&str>)> {
    let r = id.strip_prefix("claude-")?;
    let (tier, r1) = letters(r);
    if tier.is_empty() || !r1.starts_with(|c: char| c.is_ascii_digit()) {
        return None;
    }
    let (d1, r2) = r1.split_at(1);
    let boundary = |s: &str| s.is_empty() || strip_sep(s).is_some();
    if r2.starts_with(|c: char| c.is_ascii_digit()) {
        let (d2, r3) = r2.split_at(1);
        if boundary(r3) {
            return Some((tier, d1, Some(d2)));
        }
    }
    if boundary(r2) { Some((tier, d1, None)) } else { None }
}

/// `/^claude-(?:opus|sonnet|haiku|fable|mythos)-latest$/`.
fn is_claude_latest(id: &str) -> bool {
    id.strip_prefix("claude-").and_then(|r| r.strip_suffix("-latest")).is_some_and(|tier| TIERS.contains(&tier))
}

/// Classifies a model into its prompt profile (JS `resolvePromptProfile`). `model` is the id as
/// the person chose it.
pub fn resolve_prompt_profile(model: &str) -> PromptProfile {
    let id = bare_model_id(model);
    if id.is_empty() {
        return DEFAULT;
    }

    // 1. OpenAI GPT family.
    if let Some((major, minor, suffix)) = match_gpt(&id) {
        let ver = parse_version(major, minor);
        let is_codex = has_codex_word(suffix.unwrap_or(""));
        let gpt_prose = is_gpt_prose(ver, is_codex);
        if gpt_prose {
            return PromptProfile {
                family: Family::GptModern,
                gpt_prose: true,
                gpt_simplicity: version_at_least(ver, 6.0, 0.0),
                gpt_subagent_discipline: version_at_least(ver, 5.0, 6.0),
                tight_brevity: false,
                progress_style: ProgressStyle::None,
                reduce_aggressive_edits: false,
            };
        }
        return DEFAULT;
    }

    // Standalone codex model ids.
    if starts_with_word(&id, "codex") {
        return PromptProfile { family: Family::GptModern, gpt_prose: true, tight_brevity: false, ..DEFAULT };
    }

    // 2. Gemini family.
    if starts_with_word(&id, "gemini") {
        let rest = &id["gemini".len()..];
        let rest = rest.strip_prefix('-').unwrap_or(rest);
        let (major, r) = digits(rest);
        let ver = if major.is_empty() {
            None
        } else {
            let minor = strip_sep(r).map(digits).and_then(|(m, _)| if m.is_empty() { None } else { Some(m) });
            parse_version(major, minor)
        };
        let modern = ver.is_none() || version_at_least(ver, 3.0, 5.0);
        return PromptProfile {
            family: Family::Gemini,
            tight_brevity: false,
            progress_style: if modern { ProgressStyle::Gemini } else { ProgressStyle::None },
            reduce_aggressive_edits: modern,
            ..DEFAULT
        };
    }

    // 3. Claude family.
    let short = match_claude_short(&id);
    if id.starts_with("claude") || short.is_some() {
        let mut tier = "";
        let mut ver = None;
        if let Some((t, v)) = short {
            tier = t;
            ver = v.and_then(|(major, minor)| parse_version(major, minor));
        } else if let Some((t, major, minor)) = id.starts_with("claude-").then(|| match_claude_tier_first(&id)).flatten() {
            tier = t;
            ver = parse_version(major, minor);
        } else if let Some((major, minor, t)) = match_claude_ver_first(&id) {
            tier = t.unwrap_or("");
            ver = parse_version(major, minor);
        } else if let Some((t, d1, d2)) = match_claude_compact(&id) {
            tier = t;
            ver = parse_version(d1, d2);
        }

        let family_alias = matches!(short, Some((_, None))) || is_claude_latest(&id);
        let modern = family_alias
            || version_at_least(ver, 5.0, 0.0)
            || (tier == "opus" && version_at_least(ver, 4.0, 8.0))
            || ((tier == "fable" || tier == "mythos") && ver.is_none());
        return PromptProfile {
            family: if modern { Family::ClaudeModern } else { Family::Claude },
            tight_brevity: modern,
            progress_style: if modern { ProgressStyle::Claude } else { ProgressStyle::None },
            ..DEFAULT
        };
    }

    DEFAULT
}

/// Copilot CLI's rule: gpt-5-codex, gpt-5.3+ and every gpt-6+.
fn is_gpt_prose(ver: Option<Version>, is_codex: bool) -> bool {
    version_at_least(ver, 6.0, 0.0) || version_at_least(ver, 5.0, 3.0) || (ver.is_some_and(|v| v.major == 5.0) && is_codex)
}
