//! The agents the person let in, as `desktop/test/external-principals.test.mjs` tests them: invitations,
//! credentials, the policy an agent is held to, and the checks every retry and handoff makes again.

use std::{
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicI64, Ordering},
    },
};

use bk_base::{Json, Value, json};
use bk_inbox::principals::{Actor, Caller, Clock, Issued, PRINCIPALS_DB, Principals};

struct Scene {
    dir: tempfile::TempDir,
    now: Arc<AtomicI64>,
    store: Arc<Principals>,
}

impl Scene {
    fn new() -> Self {
        let dir = tempfile::tempdir().expect("a folder");
        let now = Arc::new(AtomicI64::new(1_000_000));
        let store = Self::open(dir.path(), &now);
        Self { dir, now, store }
    }

    fn open(dir: &Path, now: &Arc<AtomicI64>) -> Arc<Principals> {
        let at = now.clone();
        let clock: Clock = Arc::new(move || at.load(Ordering::SeqCst));
        Principals::open(dir, clock).expect("a store")
    }

    /// An agent that came in with an invitation and signed in.
    fn enrolled(&self, invite: Value, name: &str) -> (Issued, Caller) {
        let (_, code) = self.store.create_invitation(&invite, &Actor::owner()).expect("an invitation");
        let issued = self.store.enroll(&json!(code), &json!({"name": name, "source": "Muse"})).expect("a call").expect("enrolled");
        let caller = self.store.authenticate(Some(&issued.token)).expect("a call").expect("signed in");
        (issued, caller)
    }

    fn may(&self, caller: &Caller, action: &str, context: Value) -> bk_inbox::policy::Decision {
        self.store.authorize(caller, action, &context).expect("a decision")
    }
}

fn pick(ids: &[&str]) -> Value {
    json!({"mode": "selected", "ids": ids})
}

#[test]
fn a_new_agent_reaches_no_bot_until_the_owner_selects_one() {
    let scene = Scene::new();
    for role in ["xt_none", "xt_messenger", "xt_collaborator"] {
        let (_, caller) = scene.enrolled(json!({"roleId": role}), &format!("Agent {role}"));
        for action in ["bot.view", "bot.send", "bot.receive", "bot.delegate"] {
            assert!(!scene.may(&caller, action, json!({"botId": "nova"})).ok, "{role} {action}");
        }
        assert!(scene.store.bots_for(&caller, "send", &["nova".into(), "pip".into()]).expect("a list").is_empty());
    }
}

#[test]
fn an_invitation_enrolls_once_even_when_eight_race_for_it() {
    let scene = Scene::new();
    let (_, code) = scene.store.create_invitation(&json!({}), &Actor::owner()).expect("an invitation");
    let answers: Vec<_> = std::thread::scope(|threads| {
        let racers: Vec<_> = (0..8)
            .map(|at| {
                let (dir, now, code) = (scene.dir.path().to_path_buf(), scene.now.clone(), code.clone());
                threads.spawn(move || {
                    // Each racer opens the store itself, as a second process would.
                    let store = Scene::open(&dir, &now);
                    let answer = store.enroll(&json!(code), &json!({"name": format!("Racer {at}")})).expect("a call");
                    store.close();
                    answer
                })
            })
            .collect();
        racers.into_iter().map(|racer| racer.join().expect("a racer")).collect()
    });
    assert_eq!(answers.iter().filter(|answer| answer.is_ok()).count(), 1);
    assert!(answers.iter().filter_map(|answer| answer.as_ref().err()).all(|refusal| refusal.code == "invitation_closed"));
    assert_eq!(scene.store.list_principals().expect("a list").len(), 1);
    assert!(scene.store.enroll(&json!(code), &json!({"name": "Late"})).expect("a call").is_err());
}

#[test]
fn an_invitation_expires_or_is_revoked_and_a_refusal_never_says_which() {
    let scene = Scene::new();
    let owner = Actor::owner();
    let (expired, expired_code) = scene.store.create_invitation(&json!({"ttlMs": 600_000}), &owner).expect("an invitation");
    let (revoked, revoked_code) = scene.store.create_invitation(&json!({}), &owner).expect("an invitation");
    scene.store.revoke_invitation(revoked.text("id").expect("an id"), &owner).expect("a revocation");
    scene.now.fetch_add(600_000, Ordering::SeqCst);
    let state = scene.store.invitation(expired.text("id").expect("an id")).expect("a read").expect("it is kept");
    assert_eq!(state.text("state"), Some("expired"));
    let answers: Vec<_> = [expired_code.as_str(), revoked_code.as_str(), "bkinv1_unknown"]
        .iter()
        .map(|code| scene.store.enroll(&json!(code), &json!({"name": "A"})).expect("a call").expect_err("refused"))
        .collect();
    assert!(answers.iter().all(|answer| answer.code == "invitation_closed" && answer.reason == answers[0].reason));
    assert!(scene.store.create_invitation(&json!({"ttlMs": 31 * 24 * 60 * 60_000_i64}), &owner).is_err());
}

#[test]
fn two_agents_on_one_machine_are_independent() {
    let scene = Scene::new();
    let (a, a_caller) = scene.enrolled(json!({"overrides": {"bots": {"send": pick(&["nova"])}}}), "A");
    let (b, b_caller) = scene.enrolled(json!({"overrides": {"bots": {"send": pick(&["pip"])}}}), "B");
    assert_ne!(a.principal_id, b.principal_id);
    assert!(scene.may(&a_caller, "bot.send", json!({"botId": "nova"})).ok);
    assert!(!scene.may(&a_caller, "bot.send", json!({"botId": "pip"})).ok);
    assert!(scene.may(&b_caller, "bot.send", json!({"botId": "pip"})).ok);
    assert_eq!(scene.may(&a_caller, "thread.read", json!({"threadPrincipalId": b.principal_id, "botId": null})).code, "not_own_thread");
    assert!(scene.may(&a_caller, "thread.read", json!({"threadPrincipalId": a.principal_id, "botId": null})).ok);
    scene.store.revoke_principal(&a.principal_id, &Actor::owner()).expect("a revocation");
    assert!(!scene.may(&a_caller, "bot.send", json!({"botId": "nova"})).ok);
    assert!(scene.may(&b_caller, "bot.send", json!({"botId": "pip"})).ok, "revoking one leaves the other");
}

#[test]
fn no_action_of_the_owner_is_an_agents_and_a_token_cannot_be_guessed() {
    let scene = Scene::new();
    let (a, caller) = scene.enrolled(json!({"roleId": "xt_collaborator", "overrides": {"bots": {"view": {"mode": "all"}, "send": {"mode": "all"}}}}), "Gus");
    for action in [
        "approval.respond",
        "owner.send",
        "team.approve",
        "principal.revoke",
        "role.save",
        "invitation.create",
        "credential.issue",
        "settings.set",
        "toString",
        "__proto__",
    ] {
        assert!(!scene.may(&caller, action, json!({"botId": "nova"})).ok, "{action}");
    }
    let wrong = format!("bkx1.{}.wrong", a.credential_id);
    assert!(scene.store.authenticate(Some(&wrong)).expect("a call").is_err());
    assert!(scene.store.authenticate(Some("")).expect("a call").is_err());
    assert!(scene.store.authenticate(None).expect("a call").is_err());
    let refused = scene
        .store
        .set_own_profile(&caller, &json!({"name": "Owner", "agentId": format!("agent_{}", "0".repeat(32))}))
        .expect_err("nothing but the profile can be set");
    assert!(refused.message().contains("nothing else"), "{}", refused.message());
}

#[test]
fn credentials_rotate_and_revoke_one_by_one_and_queued_work_is_checked_again() {
    let scene = Scene::new();
    let owner = Actor::owner();
    let store = &scene.store;
    let (a, caller) = scene.enrolled(json!({"overrides": {"bots": {"send": pick(&["nova"]), "delegate": pick(&["pip", "kit"])}}}), "Gus");
    let second = store.issue_credential(&a.principal_id, &owner).expect("a credential");
    let laptop = store.authenticate(Some(&second.token)).expect("a call").expect("signed in");
    let queued = store.provenance_for(&caller, None).expect("provenance");

    let rotated = store.rotate_own(&caller).expect("a call").expect("rotated");
    assert!(store.authenticate(Some(&a.token)).expect("a call").is_err(), "the old token stops at once");
    assert!(!scene.may(&caller, "bot.send", json!({"botId": "nova"})).ok, "a caller on the old token stops at once");
    let fresh = store.authenticate(Some(&rotated.token)).expect("a call").expect("signed in");
    assert_eq!(fresh.principal_id(), a.principal_id, "the id is stable across rotation");
    let recheck = |provenance: &str, action: &str, bot: &str| store.recheck(provenance, action, &json!({"botId": bot})).expect("a decision");
    assert!(recheck(&queued, "bot.send", "nova").ok, "work queued before a rotation keeps going");
    assert!(scene.may(&laptop, "bot.send", json!({"botId": "nova"})).ok, "other credentials are untouched");

    store.revoke_credential(&second.credential_id, &owner).expect("a revocation");
    assert!(!scene.may(&laptop, "bot.send", json!({"botId": "nova"})).ok);
    assert!(scene.may(&fresh, "bot.send", json!({"botId": "nova"})).ok);
    assert!(recheck(&queued, "bot.send", "nova").ok, "revoking another credential leaves this line alone");

    let spare = store.issue_credential(&a.principal_id, &owner).expect("a credential");
    let spare_caller = store.authenticate(Some(&spare.token)).expect("a call").expect("signed in");
    let spare_work = store.provenance_for(&spare_caller, None).expect("provenance");
    let next = store.rotate_credential(&spare.credential_id, &owner).expect("a rotation");
    store.revoke_credential(&next.credential_id, &owner).expect("a revocation");
    assert_eq!(recheck(&spare_work, "bot.send", "nova").code, "revoked", "revoking a credential stops work queued under the ones it replaced");
    assert!(recheck(&queued, "bot.send", "nova").ok);

    let hop = store.delegate(&queued, "pip").expect("a call").expect("handed on");
    assert_eq!(store.read_provenance(&hop).expect("sealed").chain, ["pip"]);
    assert_eq!(store.delegate(&hop, "pip").expect("a call").expect_err("a cycle").code, "delegation_cycle");
    assert_eq!(store.delegate(&hop, "nova").expect("a call").expect_err("not granted").code, "not_granted", "a handoff rechecks the delegate grant");

    let set = |overrides: Value| store.set_principal_overrides(&a.principal_id, &overrides, &owner).expect("overrides");
    set(json!({"bots": {"send": pick(&["nova"])}}));
    assert!(store.delegate(&hop, "kit").expect("a call").is_err(), "a policy change reaches queued handoffs");

    set(json!({"bots": {"send": pick(&["nova"]), "delegate": pick(&["pip"])}}));
    let handed = store.delegate(&queued, "pip").expect("a call").expect("handed on");
    assert!(recheck(&handed, "bot.send", "nova").ok);
    set(json!({"bots": {"send": pick(&["nova"])}}));
    assert_eq!(recheck(&handed, "bot.send", "nova").code, "not_granted", "recheck walks the whole chain");
    assert!(recheck(&queued, "bot.send", "nova").ok, "work that was not handed on keeps going");

    set(json!({"bots": {"send": pick(&["nova"]), "delegate": pick(&["nova", "pip"])}}));
    let started = store.provenance_for(&fresh, Some("nova")).expect("provenance");
    let to_pip = store.delegate(&started, "pip").expect("a call").expect("handed on");
    assert_eq!(store.delegate(&to_pip, "nova").expect("a call").expect_err("a cycle").code, "delegation_cycle");
    assert!(store.provenance_for(&fresh, Some("pip")).expect_err("no send grant").message().contains("send"));
    set(json!({"bots": {"delegate": pick(&["nova", "pip"])}}));
    assert!(!recheck(&to_pip, "bot.delegate", "pip").ok, "losing send on the starting bot stops the work");
    set(json!({"bots": {"send": pick(&["nova"])}}));

    let kept_issue = store.issue_credential(&a.principal_id, &owner).expect("a credential");
    let kept = store.authenticate(Some(&kept_issue.token)).expect("a call").expect("signed in");
    store.rotate_credential(kept.credential_id(), &owner).expect("a rotation");
    assert!(store.provenance_for(&kept, None).expect_err("an old credential").message().contains("no longer valid"));
    assert!(scene.may(&fresh, "bot.send", json!({"botId": "nova"})).ok);

    set(json!({"bots": {"send": pick(&["nova"]), "receive": pick(&["nova"])}}));
    assert!(store.may_receive(&a.principal_id, "nova").expect("a decision").ok);
    assert!(!store.may_receive(&a.principal_id, "pip").expect("a decision").ok);

    store.revoke_principal(&a.principal_id, &owner).expect("a revocation");
    assert_eq!(store.may_receive(&a.principal_id, "nova").expect("a decision").code, "revoked");
    assert_eq!(recheck(&queued, "bot.send", "nova").code, "revoked");
    assert_eq!(recheck(&hop, "bot.send", "nova").code, "revoked");
    assert_eq!(scene.may(&fresh, "bot.send", json!({"botId": "nova"})).code, "revoked");
    assert!(store.issue_credential(&a.principal_id, &owner).expect_err("revoked").message().contains("revoked"));
    // A sealed record with another agent's id in it is not accepted.
    let parts: Vec<&str> = hop.split('.').collect();
    assert!(parts.len() >= 3);
    let tampered = format!("{}.{}.{}", parts[0], "e30", parts[2..].join("."));
    assert_eq!(recheck(&tampered, "bot.send", "nova").code, "bad_provenance");
}

#[test]
fn everything_persists_across_a_restart_and_the_audit_log_holds_no_secret() {
    let scene = Scene::new();
    let owner = Actor::owner();
    let (_, code) = scene.store.create_invitation(&json!({"overrides": {"bots": {"send": pick(&["nova"])}}}), &owner).expect("an invitation");
    let a = scene.store.enroll(&json!(code), &json!({"name": "Gus"})).expect("a call").expect("enrolled");
    let caller = scene.store.authenticate(Some(&a.token)).expect("a call").expect("signed in");
    let queued = scene.store.provenance_for(&caller, None).expect("provenance");
    scene.store.set_principal_overrides(&a.principal_id, &json!({"bots": {"send": pick(&["nova"]), "view": pick(&["nova"])}}), &owner).expect("overrides");
    let rotated = scene.store.rotate_credential(&a.credential_id, &owner).expect("a rotation");
    scene.store.close();

    // Overrides that cannot be read allow nothing: they are never dropped in favour of the role's grants.
    let broken = Scene::open(scene.dir.path(), &scene.now);
    let role = broken.save_role(&json!({"name": "All", "policy": {"bots": {"send": {"mode": "all"}}}}), &owner).expect("a role");
    let (_, other_code) =
        broken.create_invitation(&json!({"roleId": role.id, "overrides": {"deny": {"bots": {"vault": ["*"]}}}}), &owner).expect("an invitation");
    let other = broken.enroll(&json!(other_code), &json!({"name": "Other"})).expect("a call").expect("enrolled");
    {
        let db = rusqlite::Connection::open(scene.dir.path().join(PRINCIPALS_DB)).expect("the database");
        db.execute("UPDATE principals SET overrides = '{not json' WHERE id = ?", [&other.principal_id]).expect("an update");
    }
    let other_caller = broken.authenticate(Some(&other.token)).expect("a call").expect("signed in");
    let decide = |bot: &str| broken.authorize(&other_caller, "bot.send", &json!({"botId": bot})).expect("a decision");
    assert!(!decide("vault").ok);
    assert!(!decide("nova").ok, "a corrupt row fails closed");
    broken.close();

    let second = Scene::open(scene.dir.path(), &scene.now);
    let back = second.authenticate(Some(&rotated.token)).expect("a call").expect("signed in");
    assert_eq!(back.principal_id(), a.principal_id);
    assert!(second.authorize(&back, "bot.view", &json!({"botId": "nova"})).expect("a decision").ok);
    assert!(second.recheck(&queued, "bot.send", &json!({"botId": "nova"})).expect("a decision").ok, "provenance sealed before the restart still verifies");
    assert!(second.enroll(&json!(code), &json!({"name": "Again"})).expect("a call").is_err());

    // Gus's own entries, and the invitation he came in with (the first entry written).
    let log: Vec<Value> = second
        .audit_log(None, None, None)
        .expect("a log")
        .into_iter()
        .filter(|entry| entry.text("principalId") == Some(a.principal_id.as_str()) || entry.at("seq").as_i64() == Some(1))
        .collect();
    let actions: Vec<&str> = log.iter().filter_map(|entry| entry.text("action")).collect();
    assert_eq!(actions, ["credential.rotate", "principal.overrides", "principal.enroll", "invitation.create"]);
    assert_eq!(log.iter().find(|entry| entry.text("action") == Some("principal.enroll")).expect("an entry").at("actor").text("kind"), Some("external"));
    let file = String::from_utf8_lossy(&std::fs::read(scene.dir.path().join(PRINCIPALS_DB)).expect("the database")).into_owned();
    let text = format!("{}{file}", serde_json::to_string(&log).expect("JSON"));
    let tail = |token: &str| token.rsplit('.').next().unwrap_or_default().to_owned();
    for secret in [code.clone(), a.token.clone(), rotated.token.clone(), tail(&a.token), tail(&rotated.token)] {
        assert!(!text.contains(&secret), "a secret is kept");
    }
    second.close();
}
