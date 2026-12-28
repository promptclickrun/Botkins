//! A delegated question shares a chat with other people. Its recipient is narrower than that chat.
use bk_base::{Json, json};
use bk_team::{Extra, JsonLookups, authorize, filter_parts, owner_parts};

#[test]
fn a_worker_question_is_visible_and_answerable_only_by_its_caller_or_owner() {
    let team = json!({
        "members":[{"id":"a","groupId":"g"},{"id":"b","groupId":"g"}],
        "groups":[{"id":"g","roleId":"role"}],
        "roles":[{"id":"role","bots":"all","perms":{"agents":["view","chat"],"chats":["view"]}}],
        "chats":{"c":["b","owner"]}
    });
    let chats = json!([{"id":"c","createdBy":"a","botId":"lead"}]);
    let worker = json!({"jobId":"job","threadId":"thread","parentBotId":"lead"});
    let requests = json!([
        {"id":"q","chatId":"c","kind":"question","worker":worker,"askedBy":{"memberId":"a"},"title":"For A"},
        {"id":"p","chatId":"c","kind":"permission","worker":worker,"askedBy":{"memberId":"a"},"preview":"private command"},
        {"id":"s","chatId":"c","kind":"secure","worker":worker,"askedBy":{"memberId":"a"}},
        {"id":"o","chatId":"c","kind":"question","worker":worker},
        {"id":"ordinary","chatId":"c","kind":"question"}
    ]);
    let parts = json!({"chats":chats,"live":{"requests":requests},
        "childWork":[{"id":"job","chatId":"c","delegated":true,"requests":["q","p","s","o"]}]});
    let lookups = JsonLookups::new(json!({"chat":chats,"request":requests}));
    for person in ["a", "b"] {
        let principal = json!({"kind":"member","memberId":person});
        let shown = filter_parts(&parts, &principal, &team, &Extra::default());
        let visible = shown.at("live").list("requests");
        assert_eq!(visible.len(), if person == "a" { 2 } else { 1 });
        assert_eq!(shown["childWork"][0]["requests"], if person == "a" { json!(["q"]) } else { json!([]) });
        for id in ["q", "p", "s", "o", "ordinary"] {
            let allowed = id == "ordinary" || (person == "a" && id == "q");
            assert_eq!(visible.iter().any(|ask| ask.text("id") == Some(id)), allowed);
            let refusal = authorize(&principal, &team, "respond", &[json!(id), json!({"action":"answer","value":"yes"})], &lookups);
            assert_eq!(refusal.is_empty(), allowed, "{person} to {id} {refusal}");
        }
    }
    assert_eq!(owner_parts(&parts, &team, &Extra::default())["live"]["requests"], requests);
}

#[test]
fn only_the_owner_can_unblock_an_owner_only_worker_form_in_a_members_chat() {
    let request = json!({"id":"r","chatId":"c","kind":"form","worker":{"jobId":"job"},"ownerOnly":true});
    let parts = json!({"chats":[{"id":"c","createdBy":"a","botId":"lead"}],"live":{"requests":[request]}});
    let waiting = owner_parts(&parts, &json!({}), &Extra::default());
    assert_eq!(waiting["live"]["requests"][0], request);
    let mut after = parts;
    after["live"]["requests"] = json!([]);
    assert!(owner_parts(&after, &json!({}), &Extra::default()).list("chats").is_empty());
}
