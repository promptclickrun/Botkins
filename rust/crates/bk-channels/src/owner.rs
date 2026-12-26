//! Which of a channel's senders is the person themself, by the accounts they entered for the
//! connection ("Your account"): a phone number or an Apple Account email on iMessage, an ID or a
//! username on Telegram and Discord, a member ID on Slack.
//!
//! A shown name is never compared: anyone can set one. A username can change hands, so the service's
//! fixed ID of the first message that matches it is kept with the account, and only that ID counts
//! from then on.

use bk_base::{Json, Value};

use crate::types::Inbound;

/// An account of the list that wrote a message, and the fixed ID to keep with it from now on.
#[derive(Debug, PartialEq)]
pub struct Matched {
    /// The account as the person typed it.
    pub account: String,
    pub pin: Option<String>,
}

/// What two entries of one account have in common: case and a leading "@" don't tell them apart.
pub(crate) fn account_key(account: &str) -> String {
    account.trim().trim_start_matches('@').to_lowercase()
}

/// The person's account that a message came from. Never one of a bot's messages, nor of the
/// connection's own.
///
/// An iMessage counts only when it is known to have come over iMessage: the number an SMS names as
/// its sender can be faked.
pub fn owner_account(kind: &str, accounts: &[Value], event: &Inbound) -> Option<Matched> {
    let sender = &event.sender;
    if event.is_self || sender.is_bot || sender.id.is_empty() || (kind == "imessage" && !event.service.eq_ignore_ascii_case("imessage")) {
        return None;
    }
    accounts.iter().find_map(|entry| {
        let account = entry.text("account").filter(|account| !account.is_empty())?;
        let matched = |pin: bool| Some(Matched { account: account.to_owned(), pin: pin.then(|| sender.id.clone()) });
        // Once an account has its ID, what it was typed as no longer counts.
        if let Some(id) = entry.text("id").filter(|id| !id.is_empty()) {
            return if id == sender.id { matched(false) } else { None };
        }
        let name = account.trim().trim_start_matches('@');
        let digits = !name.is_empty() && name.bytes().all(|byte| byte.is_ascii_digit());
        let named = || !sender.username.is_empty() && sender.username.eq_ignore_ascii_case(name);
        match kind {
            "imessage" if account.contains('@') => {
                if account.trim().to_lowercase() == sender.id.to_lowercase() {
                    matched(false)
                } else {
                    None
                }
            }
            "imessage" => same_number(account, &sender.id).and_then(|exact| matched(!exact)),
            // A Telegram username begins with a letter, so digits are always an ID.
            "telegram" if digits => (name == sender.id).then(|| matched(false)).flatten(),
            // A Discord username can be digits, but never as many as an ID has.
            "discord" if digits && name.len() >= 15 => (name == sender.id).then(|| matched(false)).flatten(),
            "telegram" | "discord" => named().then(|| matched(true)).flatten(),
            "slack" => {
                let id = account.trim().trim_start_matches("<@").trim_end_matches('>');
                id.eq_ignore_ascii_case(&sender.id).then(|| matched(false)).flatten()
            }
            _ => None,
        }
    })
}

/// A phone number's digits, and whether they begin with the country code ("+44 …", "0044 …").
/// Nothing for what has letters: that is a username or an address.
fn number(text: &str) -> Option<(String, bool)> {
    if text.chars().any(|c| c.is_alphabetic() || c == '@') {
        return None;
    }
    let plus = text.chars().take_while(|c| !c.is_ascii_digit()).any(|c| c == '+');
    // "+44 (0)7700 900123": the 0 in brackets is dialled at home only.
    let text = text.replace("(0)", "");
    let digits: String = text.chars().filter(char::is_ascii_digit).collect();
    match digits.strip_prefix("00") {
        Some(rest) if !plus => Some((rest.to_owned(), true)),
        _ => Some((digits, plus)),
    }
}

/// The country codes of two digits. 1 and 7 are a code by themselves, and every other one has three.
const TWO_DIGIT_CODES: [&str; 44] = [
    "20", "27", "30", "31", "32", "33", "34", "36", "39", "40", "41", "43", "44", "45", "46", "47", "48", "49", "51", "52", "53", "54", "55", "56", "57", "58",
    "60", "61", "62", "63", "64", "65", "66", "81", "82", "84", "86", "90", "91", "92", "93", "94", "95", "98",
];

/// A number without its country code.
fn national(digits: &str) -> &str {
    let code = if digits.starts_with(['1', '7']) {
        1
    } else if digits.get(..2).is_some_and(|two| TWO_DIGIT_CODES.contains(&two)) {
        2
    } else {
        3
    };
    digits.get(code..).unwrap_or_default()
}

/// Whether a typed number is the sender's. `Some(true)` when it names the whole number, `Some(false)`
/// when it was typed without the country code and matches the rest.
fn same_number(typed: &str, sender: &str) -> Option<bool> {
    let ((typed, whole), (digits, coded)) = (number(typed)?, number(sender)?);
    // Too short to be one person's number.
    if typed.len() < 7 {
        return None;
    }
    if typed == digits {
        return Some(true);
    }
    if whole || !coded {
        return None;
    }
    let rest = national(&digits);
    (typed == rest || typed.strip_prefix('0') == Some(rest)).then_some(false)
}

#[cfg(test)]
mod tests {
    use bk_base::json;

    use super::*;
    use crate::types::Writer;

    fn event(sender: &str, username: &str, display: &str, service: &str) -> Inbound {
        Inbound {
            channel: String::new(),
            conversation_id: "c".into(),
            thread_id: None,
            sender: Writer { id: sender.into(), username: username.into(), display: display.into(), is_bot: false },
            is_direct: true,
            mentions_bot: false,
            is_self: false,
            service: service.into(),
            text: "hi".into(),
            attachments: Vec::new(),
            received_at: 0.0,
        }
    }

    fn found(kind: &str, account: &str, sender: &str, username: &str) -> Option<Matched> {
        owner_account(kind, &[json!({"account": account})], &event(sender, username, "Colt", "iMessage"))
    }

    #[test]
    fn a_phone_number_matches_however_it_is_typed() {
        for (typed, sender) in [
            ("+18165550100", "+18165550100"),
            ("+1 816 555 0100", "+18165550100"),
            ("+1 (816) 555-0100", "+18165550100"),
            ("1-816-555-0100", "+18165550100"),
            ("(816) 555-0100", "+18165550100"),
            ("816.555.0100", "+18165550100"),
            ("001 816 555 0100", "+18165550100"),
            ("\u{202d}+1\u{a0}(816) 555\u{2011}0100\u{202c}", "+18165550100"),
            ("07700 900123", "+447700900123"),
            ("+44 (0)7700 900123", "+447700900123"),
            ("+354 581 2345", "+3545812345"),
            ("581 2345", "+3545812345"),
        ] {
            assert!(found("imessage", typed, sender, "").is_some(), "{typed} for {sender}");
        }
        for (typed, sender) in [
            ("+18165550100", "+18165550101"),
            ("+1 816 555 0100", "+448165550100"),
            // Part of a number is not the number.
            ("555-0100", "+18165550100"),
            ("5550100", "+18165550100"),
            ("8165550100", "+18165550100123"),
            ("+8165550100", "+18165550100"),
            ("0100", "0100"),
        ] {
            assert_eq!(found("imessage", typed, sender, ""), None, "{typed} for {sender}");
        }
    }

    #[test]
    fn a_number_typed_without_its_country_code_is_kept_whole_from_then_on() {
        assert_eq!(found("imessage", "(816) 555-0100", "+18165550100", "").unwrap().pin.as_deref(), Some("+18165550100"));
        assert_eq!(found("imessage", "+1 816 555 0100", "+18165550100", "").unwrap().pin, None);
        let kept = [json!({"account": "8165550100", "id": "+18165550100"})];
        assert!(owner_account("imessage", &kept, &event("+18165550100", "", "", "iMessage")).is_some());
        assert_eq!(owner_account("imessage", &kept, &event("+448165550100", "", "", "iMessage")), None);
    }

    #[test]
    fn emails_and_usernames_match_without_regard_to_case() {
        assert!(found("imessage", "Colt@iCloud.com", "colt@icloud.com", "").is_some());
        assert_eq!(found("imessage", "colt@icloud.com", "other@icloud.com", ""), None);
        assert_eq!(found("telegram", "@Colt_C", "100", "colt_c").unwrap().pin.as_deref(), Some("100"));
        assert_eq!(found("discord", "Colt.C", "200000000000000001", "colt.c").unwrap().pin.as_deref(), Some("200000000000000001"));
        assert_eq!(found("telegram", "100", "100", "").unwrap().pin, None);
        assert!(found("discord", "200000000000000001", "200000000000000001", "").is_some());
        assert_eq!(found("discord", "200000000000000001", "300", "200000000000000001"), None, "a username that looks like an ID isn't it");
        assert_eq!(found("telegram", "100", "200", "100"), None);
        assert!(found("slack", "u012ab3cd", "U012AB3CD", "").is_some());
        assert_eq!(found("slack", "U012AB3CD", "U999", "U012AB3CD"), None);
    }

    #[test]
    fn a_shown_name_is_never_compared() {
        for kind in ["imessage", "telegram", "discord", "slack"] {
            assert_eq!(owner_account(kind, &[json!({"account": "Colt"})], &event("999", "", "Colt", "iMessage")), None, "{kind}");
        }
    }

    #[test]
    fn a_username_that_changes_hands_no_longer_counts() {
        let kept = [json!({"account": "@colt", "id": "100"})];
        assert!(owner_account("telegram", &kept, &event("100", "renamed", "", "")).is_some());
        assert_eq!(owner_account("telegram", &kept, &event("666", "colt", "Colt", "")), None);
    }

    #[test]
    fn only_a_message_known_to_be_an_imessage_is_the_persons() {
        let accounts = [json!({"account": "+18165550100"})];
        for service in ["SMS", "RCS", ""] {
            assert_eq!(owner_account("imessage", &accounts, &event("+18165550100", "", "", service)), None, "{service}");
        }
        assert!(owner_account("imessage", &accounts, &event("+18165550100", "", "", "iMessage")).is_some());
    }

    #[test]
    fn neither_a_bot_nor_the_connections_own_message_is_the_persons() {
        let accounts = [json!({"account": "100"})];
        let mut bot = event("100", "", "", "");
        bot.sender.is_bot = true;
        let mut own = event("100", "", "", "");
        own.is_self = true;
        assert_eq!(owner_account("telegram", &accounts, &bot), None);
        assert_eq!(owner_account("telegram", &accounts, &own), None);
    }
}
