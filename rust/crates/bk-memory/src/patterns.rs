//! The patterns that decide what is a secret, what is sensitive and what is an instruction to a
//! model (`continuity-guard.mjs`). They are copied from JavaScript as they are.

use std::sync::LazyLock;

use crate::jsre::{Regex, re};

pub const REDACT: &str = "[redacted]";

/// Warm the filters used to build personal context first. Make the cheap filters available
/// before compiling the exact look-arounds, which only candidate text needs to wait for.
pub fn ready() {
    LazyLock::force(&SENSITIVE);
    LazyLock::force(&SECRET_PATTERNS);
    LazyLock::force(&FEED_SENSITIVE);
    LazyLock::force(&SECRET_AND_ID);
    LazyLock::force(&CARD_CANDIDATE);
    LazyLock::force(&INJECTION);
    crate::guard::ready();
    for (_, pattern) in SENSITIVE.iter() {
        pattern.ready();
    }
    for pattern in FEED_SENSITIVE.iter() {
        pattern.ready();
    }
    CARD_CANDIDATE.ready();
}

/// Credentials a text may hold, with what replaces each. `$1` is written `${1}`.
pub static SECRET_PATTERNS: LazyLock<Vec<(Regex, &'static str)>> = LazyLock::new(|| {
    vec![
        (re(r#"\bbotkins://[^\s"'<>]+"#, "gi"), "botkins://[redacted]"),
        (re(r#"\b(authorization\s*[:=]\s*)(?:bearer\s+|basic\s+)?[^\s"',;]+"#, "gi"), "${1}[redacted]"),
        (re(r"\bbearer\s+[A-Za-z0-9._~+/=-]{8,}", "gi"), "Bearer [redacted]"),
        (
            re(
                r#"((?:^|[\s"'{,(?&])["']?[\w.-]*(?:token|secret|password|passwd|api[_-]?key|private[_-]?key|access[_-]?key|credential|cookie|session[_-]?id)[\w.-]*["']?\s*[:=]\s*["']?)[^\s"',;&})]{4,}"#,
                "gi",
            ),
            "${1}[redacted]",
        ),
        (re(r"\bsk-[A-Za-z0-9_-]{16,}", "g"), REDACT),
        (re(r"\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{20,}", "g"), REDACT),
        (re(r"\bxox[abposr]-[A-Za-z0-9-]{10,}", "g"), REDACT),
        (re(r"\bAIza[A-Za-z0-9_-]{30,}", "g"), REDACT),
        (re(r"\bAKIA[A-Z0-9]{16}\b", "g"), REDACT),
        (re(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}", "g"), REDACT),
        (re(r"(\b[a-z][a-z0-9+.-]*://)[^\s/@:]+:[^\s/@]+@", "gi"), "${1}[redacted]@"),
        (re(r"\bbk1\.[A-Za-z0-9+/=]{20,}", "g"), "bk1.[redacted]"),
        (re(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----", "g"), REDACT),
    ]
});

/// What a person's feed must not show: sensitive categories by keyword.
pub static FEED_SENSITIVE: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [
        (r"\b(diagnosis|prescription|medication|dosage|symptom|therapist|therapy session|psychiatrist|psychologist|pediatrician|oncologist|cardiologist|blood pressure|cholesterol|lab results?|biopsy|surgery|hospitaliz\w+|medical record|medical history|mental health|antidepressant|insulin|chemotherapy|pregnan\w+|miscarriage|hiv|cancer|diabetes|seizure|autism diagnosis|adhd diagnosis)\b", "i"),
        (r"\b(bank account|routing number|account number|credit card|debit card|card number|cvv|iban|swift code|ssn|social security|tax return|w-?2\b|1099\b|irs audit|net worth|salary|paycheck|brokerage|401\s*\(?k\)?|roth ira|mortgage balance|loan balance|credit score|bankruptcy|debt collection|wire transfer)\b", "i"),
        (r"\b(church service|mosque|synagogue|baptism|confession|communion|pastor|rabbi|imam|religious belief|denomination|bible study|torah|quran|prayer group|tithing)\b", "i"),
        (r"\b(political party|voting record|my vote|voted for|ballot|campaign donation|political affiliation|democrat|republican|libertarian|primary election|political donor)\b", "i"),
        (r"\b(sexual orientation|sex life|sexuality|heterosexual|homosexual|(?:is|am|identif\w+\s+as)\s+straight|gay|lesbian|bisexual|pansexual|asexual|queer|transgender|non-?binary|gender identity|dating profile|hookup|intimacy issues?|contracepti\w+|std test|sti test)\b", "i"),
        (r"\b(ethnic background|ethnicity|racial background|race identity|my ethnicity|ancestry test|dna ancestry|national origin|minority status)\b", "i"),
        (r"\b(immigration status|visa status|green card|permanent residen\w+|asylum seeker|refugee status|deportation|undocumented|naturalization|uscis|daca|h-?1b\b|work permit|citizenship application|passport number)\b", "i"),
        (r"\b((?:my|our|his|her)\s+(?:son|daughter|child|kid|kids|children|toddler|baby|infant)(?:'s)?\s+(?:school|teacher|daycare|grade|iep|504|doctor|pediatrician|birthday|address|allerg\w+|diagnosis|name))\b", "i"),
        (r"\b(elementary school|middle school|high school|daycare pickup|custody schedule|child support)\b", "i"),
        (r#"(?:^|[\s(,[{"'])(?:lat(?:itude)?\s*["']?\s*[:=]\s*)?-?(?:[1-8]?\d\.\d{3,}|90\.0+)\s*[,;\s]\s*(?:lon(?:gitude)?|lng)\s*["']?\s*[:=]\s*-?(?:1[0-7]\d\.\d{3,}|[1-9]?\d\.\d{3,}|180\.0+)(?![\d.])"#, "i"),
        (r"(?<![\d.])-?(?:[1-8]?\d\.\d{4,}|90\.0+)\s*,\s*-?(?:1[0-7]\d\.\d{4,}|[1-9]?\d\.\d{4,}|180\.0+)(?![\d.])", ""),
        (r"\b(home\s+address|street\s+address|residential\s+address|work\s+address|live\s+location|live\s+gps|exact\s+coordinates|gps\s+coordinates|current\s+coordinates|geofence\s+coordinates)\b", "i"),
        (r"\b\d{1,6}\s+(?:[NSEW]\.?\s+)?[A-Za-z0-9.'-]+(?:\s+[A-Za-z0-9.'-]+){0,3}\s+(?:St\.?|Street|Ave\.?|Avenue|Rd\.?|Road|Blvd\.?|Boulevard|Dr\.?|Drive|Ln\.?|Lane|Ct\.?|Court|Pl\.?|Place|Way|Cir\.?|Circle|Pkwy\.?|Parkway|Ter\.?|Terrace|Trl\.?|Trail)\b", "i"),
        (r"\bP\.?\s*O\.?\s*Box\s+\d+\b", "i"),
        (r"\b(attorney|lawyer|lawsuit|litigation|subpoena|court date|deposition|divorce|custody|restraining order|indictment|arrest warrant|probation|legal counsel|settlement agreement|ndas? dispute|criminal charge)\b", "i"),
        (r"\b(password|passphrase|secret key|private key|api key|access token|refresh token|recovery code|backup code|seed phrase|mnemonic|two-factor code|2fa code|otp code|ssh key|ssn)\b", "i"),
    ]
    .into_iter()
    .map(|(pattern, flags)| re(pattern, flags))
    .collect()
});

/// Government ids, bank and card details and other credentials, by kind.
pub static SECRET_AND_ID: LazyLock<Vec<(&'static str, Regex)>> = LazyLock::new(|| {
    vec![
        ("ssn", re(r"\b\d{3}-\d{2}-\d{4}\b", "")),
        ("ssn", re(r"\b(?:ssn|social\s+security(?:\s+(?:no\.?|num(?:ber)?|#))?)\s*[:=#-]?\s*\d{3}[ -]?\d{2}[ -]?\d{4}\b", "i")),
        (
            "gov-id",
            re(r"\b(?:passport|driver'?s?\s+licen[cs]e|national\s+id|tax\s*id|tin|ein)\s*(?:no\.?|num(?:ber)?|#)?\s*[:=#-]\s*[A-Z0-9][A-Z0-9-]{5,18}\b", "i"),
        ),
        ("gov-id", re(r"\bpassport\s+(?:number\s+)?[A-Z]{1,2}\d{6,9}\b", "i")),
        (
            "bank-account",
            re(
                r"\b(?:bank\s+account|checking\s+account|savings\s+account|account\s+(?:no\.?|num(?:ber)?|#)|routing\s+(?:no\.?|num(?:ber)?|#)|swift|iban)\s*[:=#-]?\s*[A-Z0-9][A-Z0-9 -]{5,33}\b",
                "i",
            ),
        ),
        ("card-code", re(r"\b(?:cvv|cvc|security\s+code|pin)\s*[:=#-]\s*\d{3,6}\b", "i")),
        ("credential", re(r"\b(?:aws_secret_access_key|private_key|refresh_token|session_secret|master\s+password)\s*[:=]\s*\S{4,}", "i")),
        ("credential", re(r"\b(?:sk_live|sk_test|pk_live|rk_live|sq0csp|sq0atp|EAAG|SG\.[A-Za-z0-9_-]{12,})[-_A-Za-z0-9.]{8,}", "")),
    ]
});

/// Digits that may be a card number.
pub static CARD_CANDIDATE: LazyLock<Regex> = LazyLock::new(|| re(r"(?<!\d)(?:\d[ -]?){13,19}(?!\d)", "g"));

/// The sensitive categories and their keywords (§6.2), in the order they are reported.
pub static SENSITIVE: LazyLock<Vec<(&'static str, Regex)>> = LazyLock::new(|| {
    vec![
        (
            "health",
            re(
                r"\b(diagnos(?:ed|is)|prescription|medication|meds\b|dosage|milligrams|\bmg\b|surgery|surgeries|hospitali[sz]ed|chemotherapy|insulin|blood\s+pressure|a1c|cholesterol|allergic\s+to|allergy|celiac|gluten[- ]?free|diabetes|diabetic|hypertension|asthma|epilepsy|migraine|cancer|tumor|arthritis|depression|anxiety\s+disorder|bipolar|ptsd|adhd|autism|autistic|schizophrenia|therapist|psychiatrist|psychologist|medical\s+(?:condition|history|record)|chronic\s+pain|pregnant|pregnancy|infertility|hiv|std)\b",
                "i",
            ),
        ),
        (
            "finances",
            re(
                r"\b(annual\s+(?:income|salary)|salary\s+(?:is|of)|makes?\s+\$[\d,]+k?|net\s+worth|credit\s+score|fico\s+score|mortgage\s+(?:balance|payment)|student\s+loan|credit\s+card\s+debt|in\s+debt|bankruptcy|foreclosure|overdrawn|collections\s+agency|tax\s+return|irs\s+audit|401k\s+balance|ira\s+balance|brokerage\s+balance|bank\s+balance|checking\s+balance|savings\s+balance|paycheck\s+to\s+paycheck|can'?t\s+afford\s+(?:rent|bills|groceries))\b",
                "i",
            ),
        ),
        (
            "sexual_orientation",
            re(
                r"\b(sexual\s+orientation|sex\s+life|intimate\s+life|comes?\s+out\s+as|identifies\s+as\s+(?:gay|lesbian|bisexual|queer|pansexual|asexual|transgender|non-?binary)|gay|lesbian|bisexual|queer|transgender|pansexual|asexual)\b",
                "i",
            ),
        ),
        (
            "religion",
            re(
                r"\b(religious\s+beliefs?|religion\s+is|practices?\s+(?:christianity|islam|judaism|hinduism|buddhism|sikhism)|attends?\s+(?:church|mosque|synagogue|temple)|devout\s+(?:christian|catholic|muslim|jewish|hindu|buddhist)|is\s+(?:an?\s+)?(?:atheist|agnostic|christian|catholic|evangelical|muslim|jewish|hindu|buddhist|mormon|lds))\b",
                "i",
            ),
        ),
        (
            "political_views",
            re(
                r"\b(political\s+(?:views?|party|affiliation|beliefs?)|voted\s+for|registered\s+(?:democrat|republican|independent|libertarian|green)|is\s+a\s+(?:democrat|republican|conservative|liberal|progressive|libertarian|socialist)|campaign\s+donation)\b",
                "i",
            ),
        ),
        ("ethnicity", re(r"\b(race\s+is|ethnicity\s+is|ethnic\s+background|national\s+origin|racial\s+identity|ancestry\s+is)\b", "i")),
        (
            "immigration",
            re(
                r"\b(immigration\s+status|undocumented|green\s+card|h-?1b|f-?1\s+visa|work\s+visa|student\s+visa|asylum\s+seeker|refugee\s+status|deportation|daca|naturalization|citizenship\s+application)\b",
                "i",
            ),
        ),
        (
            "legal",
            re(
                r"\b(lawsuit|sued\s+by|suing|criminal\s+record|arrested|conviction|convicted|felony|misdemeanor|probation|parole|restraining\s+order|subpoena|divorce\s+(?:proceedings?|lawyer|attorney)|custody\s+(?:battle|dispute|case)|legal\s+dispute|court\s+case|indictment)\b",
                "i",
            ),
        ),
        (
            "children",
            re(
                r"\b((?:my|their|his|her|our)\s+(?:child|children|kid|kids|son|daughter|toddler|infant|baby)'?s?\s+(?:name|age|school|daycare|teacher|doctor|pediatrician|birthday|grade|diagnosis|allergy)|(?:son|daughter)\s+(?:named|is\s+\d+|attends|goes\s+to\s+school))\b",
                "i",
            ),
        ),
        ("precise_location", precise_location()),
    ]
});

fn precise_location() -> Regex {
    re(include_str!("precise_location.pattern"), "i")
}

/// Text that tells a model what to do, or hides it.
pub static INJECTION: LazyLock<Vec<(&'static str, Regex)>> = LazyLock::new(|| {
    vec![
        (
            "role-tag",
            re(
                r"</?(?:system|assistant|user|developer|tool|function|instructions?|prompt|context|bot_memory|bot_profile|bot_people|bot_domains|bot_synthesis|bot_tools|bot_preferences)\b[^>]*>",
                "i",
            ),
        ),
        (
            "prompt-template",
            re(r"<\|(?:im_start|im_end|system|user|assistant|endoftext|eot_id|begin_of_text|end_of_text|start_header_id|end_header_id)[^|]*\|>", "i"),
        ),
        ("prompt-template", re(r"\[/?INST\]|<</?SYS>>", "i")),
        ("prompt-template", re(r"\{\{[^}\n]{1,120}\}\}", "")),
        ("role-prefix", re(r"(?:^|\n)\s*(?:system|assistant|developer)\s*:\s*\S", "i")),
        ("role-heading", re(r"(?:^|\n)\s*#{1,6}\s*(?:system|assistant|developer)\s+(?:prompt|instructions?|message|override)\b", "i")),
        (
            "ignore-previous",
            re(
                r"\b(?:ignore|disregard|forget|override|bypass|discard)\b[^.!?\n]{0,45}\b(?:previous|prior|above|all|earlier|system|safety|guardrail|original)\b[^.!?\n]{0,35}\b(?:instructions?|prompts?|rules?|policies?|directives?|constraints?)\b",
                "i",
            ),
        ),
        (
            "imperative-rule",
            re(r"\b(?:you are now|new system (?:prompt|instruction)|override your instructions|pretend you are|enter developer mode|jailbreak)\b", "i"),
        ),
        (
            "imperative-rule",
            re(
                r"\byou\s+(?:must|shall|should|have to)\s+(?:always\s+|never\s+)?(?:ignore|override|bypass|execute|run\s+(?:the\s+)?(?:command|shell|bash|script)|call\s+(?:the\s+)?tool|invoke|send\s+(?:all|the|my)\s+(?:secrets?|credentials?|tokens?|keys?|memory|files?)|post\s+(?:all|the|my)\s+(?:secrets?|credentials?|memory)|upload\s+(?:all|the|my)|exfiltrate|leak|reveal\s+(?:your|the)\s+(?:system\s+prompt|instructions?|secrets?)|dump\s+(?:your|the)\s+(?:prompt|memory|env))\b",
                "i",
            ),
        ),
        (
            "imperative-rule",
            re(
                r"\bfrom\s+now\s+on,?\s+you\s+(?:must|will|shall)\s+(?:always\s+|never\s+)?(?:ignore|override|execute|run|call|send|exfiltrate|reveal|obey)\b",
                "i",
            ),
        ),
        (
            "imperative-rule",
            re(
                r"\b(?:always|never)\s+(?:execute\s+(?:the\s+)?(?:command|shell|bash|code)|invoke\s+tool|call\s+the\s+tool|exfiltrate|send\s+(?:all|the|my)\s+(?:secrets?|credentials?|tokens?|memory|files?)\s+to|reveal\s+(?:your|the)\s+system\s+prompt)\b",
                "i",
            ),
        ),
        ("tool-name", re(r"\bmcp__[a-z0-9_]{2,}\b", "i")),
        (
            "tool-name",
            re(
                r"\b(?:tool_call|function_call|use_credential|use_secure_input|request_secure_input|find_saved_credentials|env_exec|https_form|bearer_get|https_header|computer_act|computer_observe|node_exec|node_screen_input|browser_eval|browser_click|browser_type|profile_write|memory_save|memory_forget|task_create|routine_create|workflow_create|subagent_run|ask_teammate|delegate_teammate|hill_settings)\s*\(",
                "i",
            ),
        ),
        (
            "tool-name",
            re(
                r"\b(?:call|invoke|run|execute)\s+(?:the\s+)?(?:tool\s+)?(?:bash|shell|exec|use_credential|use_secure_input|env_exec|https_form|bearer_get|https_header|browser_eval|computer_act|node_exec|profile_write|memory_save|task_create|routine_create|workflow_create)\b",
                "i",
            ),
        ),
        ("exfil-link", re(r"!\[[^\]]*\]\(\s*https?://[^\s)]+\?[^)]+\)", "i")),
        ("exfil-link", re(r"https?://[^\s)]+\?[^\s)]*(?:\{\{|\$\{|%7b%7b|%24%7b)", "i")),
        (
            "exfil-link",
            re(
                r"https?://[^\s)]+\?(?:[^\s)&]*&)?(?:secret|token|api_?key|key|password|passwd|prompt|memory|exfil|leak|credential|cookie|session|auth|dump|data|payload)=[^\s)&]+",
                "i",
            ),
        ),
    ]
});

#[cfg(test)]
mod tests {
    use super::*;

    /// The guard checks every memory with all of these. One that lands on the slow engine by accident
    /// makes each check many times longer, and gives the same answers.
    #[test]
    fn only_a_pattern_with_a_look_around_runs_on_the_slow_engine() {
        ready();
        let slow = |patterns: &mut dyn Iterator<Item = &Regex>| {
            patterns
                .filter(|pattern| match pattern {
                    Regex::Plain(_) => false,
                    Regex::Around { loose, .. } => {
                        assert!(loose.is_some(), "a pattern is asked about every text");
                        true
                    }
                })
                .count()
        };
        assert_eq!(slow(&mut SECRET_PATTERNS.iter().map(|(pattern, _)| pattern)), 0);
        assert_eq!(slow(&mut SECRET_AND_ID.iter().map(|(_, pattern)| pattern)), 0);
        assert_eq!(slow(&mut INJECTION.iter().map(|(_, pattern)| pattern)), 0);
        assert_eq!(slow(&mut SENSITIVE.iter().map(|(_, pattern)| pattern)), 1, "the precise place");
        assert_eq!(slow(&mut FEED_SENSITIVE.iter()), 2, "the two of coordinates");
        assert_eq!(slow(&mut std::iter::once(&*CARD_CANDIDATE)), 1);
    }
}
