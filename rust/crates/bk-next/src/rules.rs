//! The permission rules an engine session runs under. Follows `sessionRules` of
//! `providers/opencode/index.mjs` and `rules`, `baseEffect`, `deniedTools` and `hookRules` of
//! `providers/botkins/default/index.mjs`. The last matching rule wins.

use serde_json::{Value, json};

use crate::jsre;

/// The engine's own tools that a plugin pre-tool hook sees before they run.
pub const NATIVE_TOOLS: [&str; 8] = ["read", "grep", "glob", "list", "shell", "edit", "patch", "write"];
/// Native read-only file inspection tools; they ask in "ask" mode.
pub const NATIVE_READ_TOOLS: [&str; 4] = ["read", "grep", "glob", "list"];
const FILE_CHANGES: [&str; 3] = ["edit", "write", "patch"];

/// The engine's own tools that reach past Botkins: its code runner, skills, web search, web fetch,
/// browser and subagents, and its own namespace.
pub const ENGINE_DENIED: [&str; 10] = ["execute", "skill", "websearch", "webfetch", "browser", "subagent", "task", "todowrite", "question", "opencode_*"];

/// What a bridge name starts with.
pub const BRIDGE_PREFIX: &str = "botkins-";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Effect {
    Allow,
    Ask,
    Deny,
}

impl Effect {
    fn word(self) -> &'static str {
        match self {
            Effect::Allow => "allow",
            Effect::Ask => "ask",
            Effect::Deny => "deny",
        }
    }
}

/// What the rules depend on.
#[derive(Clone, Debug, Default)]
pub struct Basis<'a> {
    /// "ask", "read", "assisted" or "all".
    pub approval: &'a str,
    pub sources_only: bool,
    pub plan: bool,
    /// The session's bridge name, when it has a bridge.
    pub bridge: Option<&'a str>,
    /// The MCP servers the session was given.
    pub servers: Vec<String>,
    /// MCP servers other sessions put in the same folder: closed to this one.
    pub others: Vec<String>,
    pub model: &'a str,
    pub profile_tools: Option<&'a [String]>,
    /// Whether a plugin has a hook before tools.
    pub pre_tool_hook: bool,
    /// The engine's own shell is admitted through its ask, whatever the approval says.
    pub native_admission: bool,
    /// The workspace saves a call's start before the call acts. What the engine runs itself asks first, so that it waits.
    pub saves_first: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Rule {
    pub action: String,
    pub effect: Effect,
}

fn rule(action: impl Into<String>, effect: Effect) -> Rule {
    Rule { action: action.into(), effect }
}

fn matches(pattern: &str, action: &str) -> bool {
    if bk_base::experiments::enabled("literal-rules")
        && let Some(found) = literal_match(pattern, action)
    {
        return found;
    }
    regex_match(pattern, action)
}

/// Built-in, bridge and server rules use literal names or one trailing
/// wildcard. Keep the existing matcher for other shapes and newline handling.
fn literal_match(pattern: &str, action: &str) -> Option<bool> {
    if !pattern.contains('*') {
        return Some(pattern == action);
    }
    let prefix = pattern.strip_suffix('*')?;
    if prefix.contains('*') || action.contains('\n') {
        return None;
    }
    Some(action.starts_with(prefix))
}

fn regex_match(pattern: &str, action: &str) -> bool {
    let source = format!("^{}$", pattern.split('*').map(regex::escape).collect::<Vec<_>>().join(".*"));
    jsre::pattern(&source, false).is_match(action)
}

impl Basis<'_> {
    fn allows_profile(&self, name: &str) -> bool {
        self.profile_tools.is_none_or(|tools| tools.iter().any(|tool| tool == name))
    }

    /// `sessionRules` of the base provider.
    fn session_rules(&self) -> Vec<Rule> {
        if self.sources_only {
            let mut rules = vec![rule("*", Effect::Deny)];
            if let Some(bridge) = self.bridge {
                rules.push(rule(format!("{bridge}_*"), Effect::Allow));
            }
            return rules;
        }
        let own = |name: &str| self.servers.iter().any(|server| server == name);
        let closed: Vec<&String> = self.others.iter().filter(|name| !own(name) && !name.starts_with(BRIDGE_PREFIX)).collect();
        let own_rule = |name: &String| rule(format!("{name}_*"), if self.approval == "all" { Effect::Allow } else { Effect::Ask });
        let mut rules = Vec::new();
        if self.approval == "all" {
            rules.push(rule("*", Effect::Allow));
        } else {
            rules.extend([rule("shell", Effect::Ask), rule("edit", Effect::Ask), rule("external_directory", Effect::Ask)]);
            rules.extend(self.servers.iter().map(|name| rule(format!("{name}_*"), Effect::Ask)));
        }
        rules.extend(closed.iter().map(|name| rule(format!("{name}_*"), Effect::Deny)));
        // A closed server's name can begin one of this session's own (git, git_hub): its own come after.
        if !closed.is_empty() {
            rules.extend(self.servers.iter().filter(|name| closed.iter().any(|other| name.starts_with(&format!("{other}_")))).map(own_rule));
        }
        if self.plan {
            rules.push(rule("edit", Effect::Deny));
        }
        // Other sessions' bridges are in the same folder: closed to this one. Its own never asks.
        rules.push(rule(format!("{BRIDGE_PREFIX}*"), Effect::Deny));
        if let Some(bridge) = self.bridge {
            rules.push(rule(format!("{bridge}_*"), Effect::Allow));
        }
        rules
    }

    fn read_asks(&self) -> Vec<Rule> {
        if !self.sources_only && self.approval == "ask" { NATIVE_READ_TOOLS.iter().map(|name| rule(*name, Effect::Ask)).collect() } else { Vec::new() }
    }

    /// The engine tools Botkins turns off for this session.
    pub fn denied_tools(&self) -> Vec<String> {
        let mut denied: Vec<String> = ENGINE_DENIED.iter().map(|name| (*name).to_owned()).collect();
        let Some(allowed) = self.profile_tools else { return denied };
        let changes = FILE_CHANGES.iter().any(|name| allowed.iter().any(|tool| tool == name));
        denied.extend(
            NATIVE_TOOLS
                .iter()
                .filter(|name| {
                    if FILE_CHANGES.contains(name) && (self.plan || self.sources_only) {
                        return true;
                    }
                    if **name == "edit" { !changes } else { !allowed.iter().any(|tool| tool == **name) }
                })
                .map(|name| (*name).to_owned()),
        );
        denied
    }

    /// What the session's rules say for an action without the hook's asks.
    pub fn base_effect(&self, action: &str) -> Effect {
        let mut effect = Effect::Ask;
        let mut all = self.session_rules();
        all.extend(self.read_asks());
        all.extend(self.denied_tools().into_iter().map(|name| rule(name, Effect::Deny)));
        for each in all {
            if matches(&each.action, action) {
                effect = each.effect;
            }
        }
        effect
    }

    fn hook_rules(&self) -> Vec<Rule> {
        if !self.pre_tool_hook || self.sources_only {
            return Vec::new();
        }
        NATIVE_TOOLS
            .iter()
            .map(|name| (*name).to_owned())
            .chain(self.servers.iter().map(|name| format!("{name}_*")))
            .filter(|action| self.base_effect(action) != Effect::Deny)
            .map(|action| rule(action, Effect::Ask))
            .collect()
    }

    /// The whole list of rules the engine session gets.
    pub fn rules(&self) -> Vec<Rule> {
        if self.sources_only {
            return self.session_rules();
        }
        if self.plan {
            let mut rules = vec![rule("*", Effect::Deny)];
            let reads = NATIVE_READ_TOOLS.iter().filter(|name| self.allows_profile(name));
            rules.extend(reads.map(|name| rule(*name, if self.approval == "ask" { Effect::Ask } else { Effect::Allow })));
            rules.extend([rule("edit", Effect::Deny), rule("shell", Effect::Deny)]);
            return rules;
        }
        let guarded: &[&str] = if self.profile_tools.is_some() {
            &FILE_CHANGES
        } else if bk_prompt::uses_patch(self.model) {
            &["patch", "edit"]
        } else {
            &[]
        };
        let check: Vec<Rule> = if self.pre_tool_hook {
            Vec::new()
        } else {
            guarded
                .iter()
                .filter(
                    |action| if self.profile_tools.is_some() { self.base_effect(action) != Effect::Deny } else { self.base_effect(action) == Effect::Allow },
                )
                .map(|action| rule(*action, Effect::Ask))
                .collect()
        };
        let mut check = check;
        if self.native_admission && self.base_effect("shell") != Effect::Deny {
            check.push(rule("shell", Effect::Ask));
        }
        if self.saves_first {
            let acting = std::iter::once("shell").chain(FILE_CHANGES).map(str::to_owned).chain(self.servers.iter().map(|name| format!("{name}_*")));
            check.extend(acting.filter(|action| self.base_effect(action) == Effect::Allow).map(|action| rule(action, Effect::Ask)));
        }
        let mut rules = self.session_rules();
        rules.extend(self.read_asks());
        rules.extend(check);
        rules.extend(self.hook_rules());
        rules.extend(self.denied_tools().into_iter().map(|name| rule(name, Effect::Deny)));
        rules
    }

    /// The rules as the engine takes them.
    pub fn to_value(&self) -> Value {
        Value::Array(self.rules().iter().map(|each| json!({"action": each.action, "resource": "*", "effect": each.effect.word()})).collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn basis<'a>(approval: &'a str, model: &'a str) -> Basis<'a> {
        Basis { approval, model, bridge: Some("botkins-aaaaaaaaaaaaaaaa"), ..Basis::default() }
    }

    #[test]
    fn approve_all_allows_everything_but_what_botkins_denies() {
        let all = basis("all", "claude-opus-5");
        assert_eq!(all.base_effect("shell"), Effect::Allow);
        assert_eq!(all.base_effect("subagent"), Effect::Deny);
        assert_eq!(all.base_effect("opencode_sessions"), Effect::Deny);
        assert_eq!(all.base_effect("botkins-bbbbbbbbbbbbbbbb_read"), Effect::Deny);
        assert_eq!(all.base_effect("botkins-aaaaaaaaaaaaaaaa_read"), Effect::Allow);
    }

    #[test]
    fn common_rules_match_the_existing_decision_including_escaped_names_and_fallthroughs() {
        let names =
            ["", "git", "git_", "git_hub_push", "git_☀", "git_\n", "git_\r", "g.it+[]$", r"g\d", "g.你好", "botkins-bridge_1", "opencode_", "file", "✶"];
        for pattern in names.into_iter().chain(["*", "git_*", "botkins-*", "opencode_*", "g.*", r"g\d*", "git**", "g*t*", "*file", "✶*"]) {
            for name in names {
                let slow = regex_match(pattern, name);
                assert_eq!(literal_match(pattern, name).unwrap_or(slow), slow, "{pattern:?} against {name:?}");
            }
        }
        for pattern in ["g*t", "g**", "file*x*", "git*push"] {
            assert_eq!(literal_match(pattern, "git"), None);
        }
    }

    #[test]
    fn ask_mode_asks_for_reads_and_changes() {
        let ask = basis("ask", "gpt-6");
        assert_eq!((ask.base_effect("read"), ask.base_effect("shell"), ask.base_effect("edit")), (Effect::Ask, Effect::Ask, Effect::Ask));
    }

    #[test]
    fn plan_mode_allows_only_reads() {
        let mut plan = basis("all", "gpt-6");
        plan.plan = true;
        assert_eq!(plan.rules().first().map(|rule| (rule.action.as_str(), rule.effect)), Some(("*", Effect::Deny)));
        assert_eq!(plan.base_effect("edit"), Effect::Deny);
    }

    #[test]
    fn a_patch_model_has_its_edits_checked_and_a_hook_asks_for_every_tool() {
        let patch = basis("all", "gpt-5.2-codex");
        let rules = patch.rules();
        let checked: Vec<_> = rules.iter().filter(|rule| rule.effect == Effect::Ask).map(|rule| rule.action.as_str()).collect();
        assert_eq!(checked, ["patch", "edit"]);
        let mut hooked = basis("all", "gpt-6");
        hooked.pre_tool_hook = true;
        hooked.servers = vec!["git".into()];
        let asked: Vec<_> = hooked.rules().into_iter().filter(|rule| rule.effect == Effect::Ask).map(|rule| rule.action).collect();
        assert!(asked.contains(&"git_*".to_owned()) && asked.contains(&"shell".to_owned()));
    }

    #[test]
    fn what_acts_asks_first_where_its_start_is_saved() {
        let asked = |basis: &Basis<'_>| -> Vec<String> {
            // The last rule that fits an action is the one that counts.
            let rules = basis.rules();
            let effect = |action: &str| rules.iter().rev().find(|rule| matches(&rule.action, action)).map(|rule| rule.effect);
            let actions =
                ["shell", "edit", "write", "patch", "git_push", "read", "grep", "webfetch", "subagent", "other_push", "botkins-aaaaaaaaaaaaaaaa_send"];
            actions.into_iter().filter(|action| effect(action) == Some(Effect::Ask)).map(str::to_owned).collect()
        };
        let mut all = basis("all", "claude-opus-5");
        all.servers = vec!["git".into()];
        all.others = vec!["other".into()];
        assert!(asked(&all).is_empty());
        all.saves_first = true;
        assert_eq!(asked(&all), ["shell", "edit", "write", "patch", "git_push"]);
        // It opens nothing that is closed: not to a profile, not in plan mode, not to a session with only its sources.
        let tools = vec!["read".to_owned(), "shell".to_owned()];
        let profile = Basis { profile_tools: Some(&tools), ..all.clone() };
        assert_eq!(asked(&profile), ["shell", "git_push"]);
        assert!(asked(&Basis { plan: true, ..all.clone() }).is_empty());
        assert!(asked(&Basis { sources_only: true, ..all }).is_empty());
    }

    #[test]
    fn a_profile_denies_the_native_tools_it_leaves_out() {
        let tools = vec!["read".to_owned()];
        let mut profile = basis("all", "gpt-6");
        profile.profile_tools = Some(&tools);
        let denied = profile.denied_tools();
        assert!(denied.contains(&"shell".to_owned()) && denied.contains(&"edit".to_owned()) && !denied.contains(&"read".to_owned()));
    }
}
