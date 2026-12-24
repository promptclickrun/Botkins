//! Replays what the hours module answered to many moments, zones and windows.

mod common;

use bk_base::Value;
use bk_proactive::hours::*;
use common::{arg, opt, replay, text, whole};

fn some(value: &Value) -> Option<&Value> {
    (!value.is_null()).then_some(value)
}

#[test]
fn hours_do_what_javascript_did() {
    replay("hours", |case| {
        let a = &case.a;
        match case.f.as_str() {
            "dayOf" => Some(Ok(day_of(whole(a, 0), text(a, 1)).into())),
            "activeDay" => Some(Ok(opt(active_day(arg(a, 0), whole(a, 1), text(a, 2))))),
            "pauseReason" => Some(Ok(opt(pause_reason(some(arg(a, 0)), some(arg(a, 1)), whole(a, 2), text(a, 3))))),
            "nextEligible" => Some(Ok(opt(next_eligible(arg(a, 0), some(arg(a, 1)), whole(a, 2), text(a, 3))))),
            _ => None,
        }
    });
}
