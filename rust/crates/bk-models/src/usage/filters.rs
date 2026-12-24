//! The narrowing of a report (`usage.mjs` `usageFilters`): a harness, a bot, a chat, a billing kind.

use std::collections::HashMap;

use bk_base::{js, refuse};
use bk_state::Run;

use super::run::{billing_of_run, harness_of};
use crate::engines::normalize_harness_engine;

/// The billing kinds a report can be narrowed to. "unknown" is a turn from before billing kinds, or one with no provider.
pub const BILLING_KINDS: [&str; 5] = ["plan", "api", "credits", "local", "unknown"];

/// What a caller asks to narrow a report to. Nothing, null and "" all mean every one.
#[derive(Clone, Copy, Debug, Default)]
pub struct Filters<'a> {
    pub harness: Option<&'a str>,
    pub bot_id: Option<&'a str>,
    pub chat_id: Option<&'a str>,
    pub billing: Option<&'a str>,
    /// A filter a caller gave that isn't text, by place (harness, bot, chat, billing). Checked in that order.
    bad: [bool; 4],
}

impl<'a> Filters<'a> {
    pub fn with_harness(mut self, harness: &'a str) -> Self {
        self.harness = Some(harness);
        self
    }

    pub fn with_bot(mut self, bot_id: &'a str) -> Self {
        self.bot_id = Some(bot_id);
        self
    }

    pub fn with_chat(mut self, chat_id: &'a str) -> Self {
        self.chat_id = Some(chat_id);
        self
    }

    pub fn with_billing(mut self, billing: &'a str) -> Self {
        self.billing = Some(billing);
        self
    }

    /// The filters of a request's arguments (`harness`, `botId`, `chatId`, `billing`). What isn't text is refused by [`Filters::check`].
    pub fn from_json(args: &'a bk_base::Value) -> Self {
        use bk_base::Json;
        let field = |key: &str| {
            let value = args.at(key);
            (value.as_str(), !value.is_null() && !value.is_string())
        };
        let (harness, bad_harness) = field("harness");
        let (bot_id, bad_bot) = field("botId");
        let (chat_id, bad_chat) = field("chatId");
        let (billing, bad_billing) = field("billing");
        Self { harness, bot_id, chat_id, billing, bad: [bad_harness, bad_bot, bad_chat, bad_billing] }
    }
}

/// The narrowing of a report, checked.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct UsageFilters {
    pub harness: Option<String>,
    pub bot_id: Option<String>,
    pub chat_id: Option<String>,
    pub billing: Option<String>,
}

fn id_filter(value: Option<&str>, what: &str) -> bk_base::Result<Option<String>> {
    match value {
        None | Some("") => Ok(None),
        Some(value) if js::len(value) > 200 => refuse!("Choose a {what}"),
        Some(value) => Ok(Some(value.to_owned())),
    }
}

impl Filters<'_> {
    /// The filters, or why they can't be.
    pub fn check(&self) -> bk_base::Result<UsageFilters> {
        let harness = match self.harness {
            _ if self.bad[0] => refuse!("Choose a harness"),
            None | Some("") => None,
            Some(harness) if js::len(harness) > 64 => refuse!("Choose a harness"),
            Some(harness) => Some(normalize_harness_engine(harness).unwrap_or(harness).to_owned()),
        };
        if self.bad[1] {
            refuse!("Choose a bot");
        }
        let bot_id = id_filter(self.bot_id, "bot")?;
        if self.bad[2] {
            refuse!("Choose a chat");
        }
        let chat_id = id_filter(self.chat_id, "chat")?;
        let billing = match self.billing {
            _ if self.bad[3] => refuse!("Choose plan, api, credits, local or unknown billing"),
            None | Some("") => None,
            Some(billing) if BILLING_KINDS.contains(&billing) => Some(billing.to_owned()),
            Some(_) => refuse!("Choose plan, api, credits, local or unknown billing"),
        };
        Ok(UsageFilters { harness, bot_id, chat_id, billing })
    }
}

/// The bot a run belongs to: its chat's, else its own, else "".
pub fn bot_id_of<'a>(run: &'a Run, bot_of_chat: &HashMap<&'a str, &'a str>) -> &'a str {
    let chat = (!run.chat_id.is_empty()).then(|| bot_of_chat.get(run.chat_id.as_str()).copied()).flatten();
    chat.or(run.bot_id.as_deref()).unwrap_or("")
}

/// Whether a run is in what the filters narrow a report to.
pub fn matches(run: &Run, filters: &UsageFilters, bot_of_chat: &HashMap<&str, &str>) -> bool {
    if filters.harness.as_deref().is_some_and(|harness| harness_of(run) != harness) {
        return false;
    }
    if filters.chat_id.as_deref().is_some_and(|chat| run.chat_id != chat) {
        return false;
    }
    if filters.bot_id.as_deref().is_some_and(|bot| bot_id_of(run, bot_of_chat) != bot) {
        return false;
    }
    if filters.billing.as_deref().is_some_and(|billing| billing_of_run(run) != billing) {
        return false;
    }
    true
}
