//! The send approval, as `desktop/test/continuity-permissions.test.mjs` and `agent-identity.test.mjs`
//! test it: mode, standing grants, asking, remembering, revoking and the turns that never get a
//! standing grant. The workspace is a small struct whose facts a test sets; the grants are real files in a temporary folder.

use std::sync::{Arc, Mutex};

use bk_base::{Json, Value, json};
use bk_credentials::recipients::{
    Approval, People, RecipientGrants, SendRequest, SendWorkspace, can_use_recipient_grants, can_use_recipient_grants_for_card,
    evaluate_recipient_send_approval, mode_allows_recipient_send,
};

/// The facts of one turn, and the answer the person gives when asked.
struct Turn {
    approves_all: bool,
    run_from_agent: bool,
    task_from_agent: bool,
    background: bool,
    automated: bool,
    special_chat: bool,
    member: bool,
    owner_only: bool,
    people: People,
    unattended: bool,
    over: Mutex<bool>,
    closing: bool,
    answer: Mutex<String>,
    asked: Mutex<Vec<Value>>,
}

impl Turn {
    fn new(answer: &str) -> Self {
        Self {
            approves_all: false,
            run_from_agent: false,
            task_from_agent: false,
            background: false,
            automated: false,
            special_chat: false,
            member: false,
            owner_only: true,
            people: People::Invited(0),
            unattended: false,
            over: Mutex::new(false),
            closing: false,
            answer: Mutex::new(answer.to_owned()),
            asked: Mutex::new(Vec::new()),
        }
    }

    fn will_answer(&self, answer: &str) {
        *self.answer.lock().expect("lock") = answer.to_owned();
    }

    fn asked(&self) -> Vec<Value> {
        self.asked.lock().expect("lock").clone()
    }
}

impl SendWorkspace for Turn {
    fn run_from_agent(&self) -> bool {
        self.run_from_agent
    }
    fn task_from_agent(&self) -> bool {
        self.task_from_agent
    }
    fn background_or_routine(&self) -> bool {
        self.background
    }
    fn run_is_automated(&self) -> bool {
        self.automated
    }
    fn chat_is_special(&self) -> bool {
        self.special_chat
    }
    fn caller_is_member(&self, _with_task: bool) -> bool {
        self.member
    }
    fn owner_only_chat(&self) -> bool {
        self.owner_only
    }
    fn people(&self) -> People {
        self.people
    }
    fn task_unattended(&self) -> bool {
        self.unattended
    }
    fn task_over(&self) -> bool {
        *self.over.lock().expect("lock")
    }
    fn closing(&self) -> bool {
        self.closing
    }
    fn approves_all(&self) -> bool {
        self.approves_all
    }
    fn ask(&self, card: Value) -> impl std::future::Future<Output = String> + Send {
        self.asked.lock().expect("lock").push(card);
        let answer = self.answer.lock().expect("lock").clone();
        async move { answer }
    }
}

fn grants(dir: &std::path::Path) -> Mutex<RecipientGrants> {
    Mutex::new(RecipientGrants::new(Some(dir), Some(Arc::new(|| 1_795_000_000_000)), None))
}

async fn send(turn: &Turn, grants: &Mutex<RecipientGrants>, channel: &str, connector: &str, args: Value, resolved_chat: Value) -> Approval {
    let bot = json!({ "id": "bot-1", "name": "Helper" });
    let null = Value::Null;
    let request = SendRequest {
        bot: &bot,
        channel,
        connector: &json!(connector),
        args: &args,
        title: None,
        label: Some(&json!("Mail / mail_send")),
        preview: None,
        resolved_chat: &resolved_chat,
        allow_angle_bracket: false,
        account_override: &null,
        mail_review: None,
    };
    evaluate_recipient_send_approval(turn, Some(grants), &request).await.expect("evaluates")
}

async fn email(turn: &Turn, grants: &Mutex<RecipientGrants>, args: Value) -> Approval {
    send(turn, grants, "email", "mac_mail", args, Value::Null).await
}

fn outcomes(grants: &Mutex<RecipientGrants>) -> Vec<(String, String)> {
    grants.lock().expect("lock").audit(&json!({})).iter().map(|entry| (entry.recipient.clone(), entry.outcome.clone())).collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_remembered_recipient_is_allowed_next_time_until_revoked() {
    let dir = tempfile::tempdir().expect("dir");
    let grants = grants(dir.path());
    let turn = Turn::new("remember");

    // 1. An unknown single email recipient asks with a recipient grant to offer; "remember" saves it.
    let first = email(&turn, &grants, json!({ "to": "Taylor@Example.com", "subject": "Private subject", "body": "Confidential body text" })).await;
    assert!(first.allow && first.granted && first.interactive);
    let asked = turn.asked();
    assert_eq!(asked.len(), 1);
    assert!(asked[0].yes("recipientGrant"));
    assert_eq!(asked[0].text("recipient"), Some("taylor@example.com"));
    assert_eq!(asked[0].text("title"), Some("Send email?"));

    // 2. The same recipient again is allowed without asking.
    let second = email(&turn, &grants, json!({ "to": "taylor@example.com", "subject": "Follow-up", "body": "More" })).await;
    assert!(second.allow && second.standing);
    assert_eq!(turn.asked().len(), 1);

    // 3. An unknown CC asks, and offers no grant.
    turn.will_answer("deny");
    let with_cc = email(&turn, &grants, json!({ "to": "taylor@example.com", "cc": "stranger@example.com", "subject": "Hi", "body": "Body" })).await;
    assert!(!with_cc.allow);
    assert_eq!(turn.asked().len(), 2);
    assert!(turn.asked()[1].get("recipientGrant").is_none());
    assert_eq!(turn.asked()[1]["remember"], Value::Null);

    // 4. A shared chat with an invited member doesn't use a standing grant.
    let shared = Turn { people: People::Invited(1), ..Turn::new("deny") };
    let shared_try = email(&shared, &grants, json!({ "to": "taylor@example.com", "subject": "Hi", "body": "Body" })).await;
    assert!(!shared_try.allow);
    assert_eq!(shared.asked().len(), 1);
    assert!(shared.asked()[0].get("recipientGrant").is_none());

    // 5. Revoking takes effect at once.
    let id = grants.lock().expect("lock").list(&json!({}))[0].id.clone();
    assert!(grants.lock().expect("lock").revoke(&json!(id)).expect("revokes"));
    let after = email(&turn, &grants, json!({ "to": "taylor@example.com", "subject": "Hi", "body": "Body" })).await;
    assert!(!after.allow);
    assert_eq!(turn.asked().len(), 3);

    // The audit keeps recipients and outcomes, never the message.
    let text = std::fs::read_to_string(dir.path().join("recipient-grants.json")).expect("file");
    assert!(!text.contains("Confidential") && !text.contains("Private subject"));
    assert!(outcomes(&grants).iter().any(|(recipient, outcome)| recipient == "taylor@example.com" && outcome == "denied"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mode_approval_is_audited_and_never_becomes_a_grant_or_leaks_the_target() {
    let dir = tempfile::tempdir().expect("dir");
    let grants = grants(dir.path());
    let turn = Turn { approves_all: true, ..Turn::new("approve") };
    let approval = send(&turn, &grants, "imessage", "mac_imessage", json!({ "chat_id": 42, "text": "private text" }), Value::Null).await;
    assert!(approval.allow && approval.by_mode);
    assert!(turn.asked().is_empty());
    assert_eq!(outcomes(&grants), [("(unresolved)".to_owned(), "allowed_by_mode".to_owned())]);
    let text = std::fs::read_to_string(dir.path().join("recipient-grants.json")).expect("file");
    assert!(!text.contains("private text") && !text.contains("chat_id"));
    // Without "approve all" it asks, and offers no standing grant for an unresolved chat.
    let asking = Turn::new("approve");
    send(&asking, &grants, "imessage", "mac_imessage", json!({ "chat_id": 42, "text": "private text" }), Value::Null).await;
    assert_eq!(asking.asked()[0]["remember"], Value::Null);
    // An agent's turn never takes the mode's approval.
    let agent = Turn { approves_all: true, task_from_agent: true, ..Turn::new("approve") };
    assert!(!mode_allows_recipient_send(&agent));
    assert_eq!(email(&agent, &grants, json!({ "to": "a@example.com" })).await, Approval::default());
    assert!(agent.asked().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn turns_that_may_not_use_a_grant_and_a_turn_that_ends_while_asked() {
    let dir = tempfile::tempdir().expect("dir");
    let grants = grants(dir.path());
    let owner = Turn::new("remember");
    assert!(can_use_recipient_grants(&owner) && can_use_recipient_grants_for_card(&owner, "owner"));
    assert!(!can_use_recipient_grants_for_card(&owner, "member"));
    for (name, turn) in [
        ("background", Turn { background: true, ..Turn::new("") }),
        ("automated", Turn { automated: true, ..Turn::new("") }),
        ("special chat", Turn { special_chat: true, ..Turn::new("") }),
        ("member", Turn { member: true, ..Turn::new("") }),
        ("not the owner's alone", Turn { owner_only: false, ..Turn::new("") }),
        ("unknown people", Turn { people: People::Unknown, ..Turn::new("") }),
        ("unattended", Turn { unattended: true, ..Turn::new("") }),
        ("run from an agent", Turn { run_from_agent: true, ..Turn::new("") }),
    ] {
        assert!(!can_use_recipient_grants(&turn), "{name}");
    }
    // Remembering in a turn that can't hold a grant is a plain approval, not a grant.
    let background = Turn { background: true, ..Turn::new("remember") };
    assert_eq!(email(&background, &grants, json!({ "to": "a@example.com" })).await, Approval::default());
    assert!(grants.lock().expect("lock").list(&json!({})).is_empty());
    // A turn that is over or closing is refused without asking.
    let over = Turn::new("approve");
    *over.over.lock().expect("lock") = true;
    assert_eq!(email(&over, &grants, json!({ "to": "a@example.com" })).await, Approval::default());
    let closing = Turn { closing: true, ..Turn::new("approve") };
    assert_eq!(email(&closing, &grants, json!({ "to": "a@example.com" })).await, Approval::default());
    assert!(over.asked().is_empty() && closing.asked().is_empty());
    // One approval is "allowed once" in the audit and makes no grant.
    let once = Turn::new("approve");
    let approved = email(&once, &grants, json!({ "to": "once@example.com" })).await;
    assert!(approved.allow && approved.interactive && !approved.granted);
    // (The earlier "remember" in a turn that can't hold a grant was recorded as denied, as the JS does.)
    let audit = outcomes(&grants);
    assert!(audit.contains(&("once@example.com".to_owned(), "allowed_once".to_owned())));
    assert!(audit.contains(&("a@example.com".to_owned(), "denied".to_owned())));
}
