//! A narrow, turn-owned completion record. Only a connector can supply
//! evidence. The harness supplies digests of what survived result filtering.
//! Neither model prose, todo state nor an operation's success bit proves a task.
use std::{
    sync::Arc,
    time::{Duration, Instant},
};

use bk_base::Value;
use parking_lot::Mutex;

use crate::operations::fingerprint;

pub type CheckGrant = Arc<dyn Fn() -> bool + Send + Sync>;

#[derive(Debug, PartialEq)]
pub enum Requirement {
    Tomorrow,
    Power { room: String, accessory: String, on: bool },
}

impl Requirement {
    fn parse(prompt: &str) -> Option<Self> {
        if prompt.len() > 128 {
            return None;
        }
        let words = prompt.trim().to_ascii_lowercase().replace('’', "'");
        let question = words.strip_suffix('?').unwrap_or(&words);
        if matches!(question, "what's on my calendar tomorrow" | "what is on my calendar tomorrow") {
            return Some(Self::Tomorrow);
        }
        let request = words.strip_suffix('.').unwrap_or(&words);
        let mut parts = request.split(' ');
        let (Some("turn"), Some(power @ ("on" | "off")), Some("the"), Some(room), Some(accessory @ ("lamp" | "light")), None) =
            (parts.next(), parts.next(), parts.next(), parts.next(), parts.next(), parts.next())
        else {
            return None;
        };
        if room.is_empty() || room.len() > 32 || !room.bytes().all(|b| b.is_ascii_alphabetic()) {
            return None;
        }
        Some(Self::Power { room: room.into(), accessory: accessory.into(), on: power == "on" })
    }

    fn answer(&self) -> String {
        match self {
            Self::Tomorrow => "Your calendar is clear tomorrow.".into(),
            Self::Power { room, accessory, on } => format!("The {room} {accessory} is {}.", if *on { "on" } else { "off" }),
        }
    }
}

struct Fact {
    observed: Instant,
    result: [u8; 32],
    allowed: CheckGrant,
}

impl Fact {
    fn new(result: &Value, allowed: CheckGrant) -> Self {
        Self { observed: Instant::now(), result: fingerprint(result), allowed }
    }
    fn current(&self) -> bool {
        self.observed.elapsed() < Duration::from_secs(120) && (self.allowed)()
    }
}

#[derive(Default)]
struct Evidence {
    inventory: Option<Fact>,
    target: Option<[u8; 32]>,
    verified: Option<Fact>,
    conflict: bool,
    confirmed: bool,
}

pub struct Objective {
    pub requirement: Requirement,
    evidence: Mutex<Evidence>,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Obligations {
    pub revision: u64,
    pub changed: bool,
    pub decision: bool,
    pub pending: bool,
    pub missing_deliverable: bool,
}

#[derive(Debug, PartialEq)]
pub enum Disposition {
    Reconcile,
    Gate,
    Wait,
    Continue,
    Verified(String),
}

impl Objective {
    pub fn new(prompt: &str) -> Option<Self> {
        Some(Self { requirement: Requirement::parse(prompt)?, evidence: Mutex::default() })
    }

    /// Called only after the calendar adapter validated all pages, dates and sources.
    pub fn empty_agenda(&self, result: &Value, allowed: CheckGrant) {
        let mut evidence = self.evidence.lock();
        if self.requirement != Requirement::Tomorrow || evidence.verified.is_some() {
            evidence.conflict = true;
            return;
        }
        evidence.verified = Some(Fact::new(result, allowed));
    }

    /// The target includes the phone, home, accessory, service, characteristic
    /// and desired value. A later matching acknowledgment alone is insufficient.
    pub fn inventory(&self, result: &Value, target: Option<&Value>, allowed: CheckGrant) {
        let mut evidence = self.evidence.lock();
        if self.requirement == Requirement::Tomorrow || evidence.inventory.is_some() || evidence.verified.is_some() {
            evidence.conflict = true;
            return;
        }
        evidence.target = target.map(fingerprint);
        evidence.inventory = Some(Fact::new(result, allowed));
    }

    pub fn selected(&self, request: &Value) -> bool {
        let evidence = self.evidence.lock();
        !evidence.conflict && evidence.target == Some(fingerprint(request)) && evidence.inventory.as_ref().is_some_and(Fact::current)
    }

    pub fn applied(&self, request: &Value, result: &Value, allowed: CheckGrant) {
        let mut evidence = self.evidence.lock();
        if evidence.verified.is_some() || evidence.target != Some(fingerprint(request)) || result["status"] != "applied" {
            evidence.conflict = true;
            return;
        }
        evidence.verified = Some(Fact::new(result, allowed));
    }

    pub fn decide(&self, checks: Obligations, visible: &[[u8; 32]], confirm: bool) -> Disposition {
        if checks.changed || checks.revision != 0 {
            return Disposition::Reconcile;
        }
        if checks.decision {
            return Disposition::Gate;
        }
        if checks.pending {
            return Disposition::Wait;
        }
        let mut evidence = self.evidence.lock();
        if checks.missing_deliverable || evidence.conflict || evidence.confirmed {
            return Disposition::Continue;
        }
        let Some(verified) = evidence.verified.as_ref() else { return Disposition::Continue };
        if !verified.current() || evidence.inventory.as_ref().is_some_and(|f| !f.current()) {
            return Disposition::Reconcile;
        }
        if !evidence.inventory.iter().chain([verified]).map(|f| f.result).eq(visible.iter().copied()) {
            return Disposition::Continue;
        }
        evidence.confirmed = confirm;
        Disposition::Verified(self.requirement.answer())
    }

    /// A preview gives the first sufficient-evidence time only while the
    /// original source and its grant remain valid. Never revive a conflict.
    pub fn evidence_current(&self) -> bool {
        let evidence = self.evidence.lock();
        !evidence.conflict && evidence.verified.as_ref().is_some_and(Fact::current) && evidence.inventory.as_ref().is_none_or(Fact::current)
    }

    /// Only an exact committed final can suppress a heuristic continuation.
    pub fn delivered(&self, revision: u64, text: &str) -> bool {
        if revision != 0 || self.requirement.answer() != text.trim() {
            return false;
        }
        let evidence = self.evidence.lock();
        evidence.confirmed && !evidence.conflict
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bk_base::json;
    fn grant() -> CheckGrant {
        Arc::new(|| true)
    }

    #[test]
    fn more_work_or_a_different_scope_is_never_a_text_template() {
        for prompt in [
            "What’s on my calendar tomorrow? Make a card.",
            "What is on my work calendar tomorrow?",
            "Turn off the kitchen lamp and explain.",
            "Turn on the lights.",
            "Turn on the lamp.",
            "Turn off the kitchen lamp.\nAlso close the door.",
            "Turn off the - lamp.",
            "Turn off the kitchen lamp?",
        ] {
            assert!(Objective::new(prompt).is_none(), "{prompt}");
        }
        assert!(Objective::new("What’s on my calendar tomorrow?").is_some());
        assert!(Objective::new("Turn ON the office light.").is_some());
    }

    #[test]
    fn admission_decisions_effects_and_required_deliverables_precede_completion() {
        let task = Objective::new("What’s on my calendar tomorrow?").unwrap();
        let page = json!({"events":[]});
        let proof = [fingerprint(&page)];
        let ok = Obligations::default();
        let decide = |checks| task.decide(checks, &proof, false);
        assert_eq!(decide(ok), Disposition::Continue);
        task.empty_agenda(&page, grant());
        assert_eq!(decide(Obligations { revision: 1, decision: true, ..ok }), Disposition::Reconcile);
        assert_eq!(decide(Obligations { changed: true, ..ok }), Disposition::Reconcile);
        assert_eq!(decide(Obligations { decision: true, pending: true, ..ok }), Disposition::Gate);
        assert_eq!(decide(Obligations { pending: true, ..ok }), Disposition::Wait);
        assert_eq!(decide(Obligations { missing_deliverable: true, ..ok }), Disposition::Continue);
        assert_eq!(task.decide(ok, &[[0; 32]], false), Disposition::Continue);
        assert_eq!(task.decide(ok, &[], true), Disposition::Continue);
        let Disposition::Verified(reply) = decide(ok) else { panic!() };
        assert!(!task.delivered(0, &reply));
        // No artifact was requested. An optional presentation failure
        // does not make a verified empty day incomplete.
        assert_eq!(task.decide(ok, &proof, true), Disposition::Verified(reply.clone()));
        assert!(task.delivered(0, &reply));
        assert!(!task.delivered(1, &reply));
        assert!(!task.delivered(0, "I will check."));
        assert_eq!(task.decide(ok, &proof, true), Disposition::Continue);
    }

    #[test]
    fn a_grant_is_rechecked_after_preview_and_expired_evidence_cannot_complete() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let task = Objective::new("What is on my calendar tomorrow?").unwrap();
        let current = Arc::new(AtomicBool::new(true));
        let check = current.clone();
        task.empty_agenda(&Value::Null, Arc::new(move || check.load(Ordering::Acquire)));
        let decide = |confirm| task.decide(Obligations::default(), &[fingerprint(&Value::Null)], confirm);
        assert!(matches!(decide(false), Disposition::Verified(_)));
        assert!(task.evidence_current());
        current.store(false, Ordering::Release);
        assert!(!task.evidence_current());
        assert_eq!(decide(true), Disposition::Reconcile);
        current.store(true, Ordering::Release);
        task.evidence.lock().verified.as_mut().unwrap().observed -= Duration::from_secs(121);
        assert!(!task.evidence_current());
        assert_eq!(decide(true), Disposition::Reconcile);
    }

    #[test]
    fn power_proof_requires_ordered_results_and_the_selected_target() {
        let inv = json!({"homes":[]});
        let target = json!({"id":"kitchen","value":false});
        let other = json!({"id":"den","value":false});
        let done = json!({"status":"applied"});
        for (req, success) in [(&other, false), (&target, true)] {
            let task = Objective::new("Turn off the kitchen lamp.").unwrap();
            assert!(!task.selected(&target));
            task.inventory(&inv, Some(&target), grant());
            assert!(!task.selected(&other));
            assert!(task.selected(&target));
            task.applied(req, &done, grant());
            let check = |visible: &[_]| task.decide(Obligations::default(), visible, false);
            assert_eq!(check(&[fingerprint(&done)]), Disposition::Continue);
            assert_eq!(check(&[fingerprint(&done), fingerprint(&inv)]), Disposition::Continue);
            let proof = [fingerprint(&inv), fingerprint(&done)];
            let result = check(&proof);
            if success {
                assert_eq!(result, Disposition::Verified("The kitchen lamp is off.".into()))
            } else {
                assert_eq!(result, Disposition::Continue)
            }
            task.applied(&other, &done, grant());
            assert_eq!(check(&proof), Disposition::Continue);
        }
    }
}
