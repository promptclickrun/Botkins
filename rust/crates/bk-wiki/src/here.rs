//! What an older FAQ says that doesn't hold on this host.
//!
//! Before 0.18.3 the page had several harnesses to choose from, and a host written in JavaScript. A
//! bot that repeats it would offer a person what isn't here. From 0.18.3 on, the page speaks for this
//! host and is passed on as it is, so an edit on the website reaches bots.

use crate::howto::{Faq, parse_faq};

/// The first version whose FAQ describes this host.
const SINCE: [u64; 3] = [0, 18, 3];

/// The answers an older FAQ gets from the shipped copy, by the id of the question.
const ANSWERS: [&str; 4] = ["what-is-a-harness", "runtime-architecture", "languages-and-frameworks", "harness-and-tool-protocols"];

/// Goes with the older answers that compare harnesses.
pub(crate) const NOTE: &str = "This computer runs every bot on the Botkins harness. There is no other harness or engine to choose. Where an answer compares them, only what it says of the default, Botkins, holds here.";

/// Whether the FAQ is for this host. One without a plain version ("0.18.3") counts as older.
pub(crate) fn current(faq: &Faq) -> bool {
    let version: Option<Vec<u64>> = faq.botkins_version.as_deref().and_then(|version| version.split('.').map(|part| part.parse().ok()).collect());
    version.is_some_and(|version| version.as_slice() >= SINCE.as_slice())
}

/// The FAQ as it holds on this host. `shipped` is the copy in this version of Botkins.
pub(crate) fn corrected(mut faq: Faq, shipped: &str) -> Faq {
    if current(&faq) {
        return faq;
    }
    let ours: Vec<_> = parse_faq(shipped).into_iter().flat_map(|shipped| shipped.sections).flat_map(|section| section.items).collect();
    for item in faq.sections.iter_mut().flat_map(|section| section.items.iter_mut()).filter(|item| ANSWERS.contains(&item.id.as_str())) {
        if let Some(own) = ours.iter().find(|own| own.id == item.id) {
            item.answer.clone_from(&own.answer);
        }
    }
    faq
}

/// Whether an older answer needs the [`NOTE`]: it speaks of harnesses, and isn't one of ours.
pub(crate) fn compares(id: &str, answer: &str) -> bool {
    crate::rx::pattern!(HARNESS, r"(?i)harness|\bPi\b|Copilot SDK");
    !ANSWERS.contains(&id) && HARNESS.is_match(answer)
}
