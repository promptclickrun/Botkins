//! A batch stays with one session, principal and view until the phone takes it whole.
mod common;

use bk_base::{Json, Result, Value, json};
use bk_linksync::side::Principal;
use bk_state::Docs;
use common::{
    Phone,
    host::{says, start},
    link,
};
use tokio_util::sync::CancellationToken;

async fn ask(phone: &Phone, request: &Value) -> Result<Value> {
    let text = phone.link.sync(phone.asking(CancellationToken::new()), request).await?;
    assert!(text.len() + 6 + 16 + 15 < 8 * 1024 * 1024);
    Ok(serde_json::from_str(&text).unwrap())
}

#[track_caller]
fn next(page: &Value) -> Value {
    assert!(page.has("index"));
    json!({"pages": true, "batch":page["batch"], "index":page.whole("index").unwrap()+1})
}

#[tokio::test]
async fn pages_are_frozen_authorized_and_replaced_together() {
    let folder = tempfile::tempdir().unwrap();
    let link = link(start(folder.path(), &["a"], |_, _| says("Fine.")));
    let ws = &link.host.ws;
    let member = Principal { value: json!({"kind":"member", "memberId":"m", "name":"Tester"}) };
    link.desk.people.lock().insert("member".into(), member.clone());
    let visible = json!({"id":"a","createdBy":"m","body":"🌱".repeat(600_000),"title":"Before","status":"done"});
    ws.write().docs_mut(Docs::Tasks).extend([visible.clone(), json!({"id":"b","title":"Private","createdBy":"owner"})]);
    let phone = Phone::new(&link, "member", &[]);
    let other = Phone::new(&link, "phone", &[]);
    let request = json!({"pages": true, "taskRows": "delta","epoch":"e"});
    let first = ask(&phone, &request).await.unwrap();
    assert_eq!(first.whole("index"), Some(0));
    assert!(first.no("last") && !first.has("v") && !first.has("parts"));
    assert!(ask(&other, &next(&first)).await.is_err());
    assert!(ask(&phone, &json!({"pages":true,"batch":first["batch"],"index":2})).await.is_err());

    // An edit meanwhile is delivered by the next sync, never spliced into the old batch.
    ws.write().doc_mut(Docs::Tasks, "a").unwrap()["title"] = "After".into();
    let last = ask(&phone, &next(&first)).await.unwrap();
    assert!(last.yes("last"));
    assert!(ask(&phone, &next(&first)).await.is_err());
    let text = [first.text("slice").unwrap(), last.text("slice").unwrap()].concat();
    let held: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(held["parts"]["tasks"], json!([visible]));
    let updated = json!({"pages":true,"taskRows":"delta","epoch":"e","have":held["v"],"wait":5_000});
    let broken = ask(&phone, &updated).await.unwrap();
    let replacement = ask(&phone, &updated).await.unwrap();
    assert!(ask(&phone, &next(&broken)).await.is_err());
    let end = ask(&phone, &next(&replacement)).await.unwrap();
    let text = [replacement.text("slice").unwrap(), end.text("slice").unwrap()].concat();
    let changed: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(changed["parts"]["tasks"][0]["title"], "After");
    assert_eq!(changed["parts"]["tasks"].as_array().unwrap().len(), 1);

    let pending = ask(&phone, &request).await.unwrap();
    link.desk.people.lock().insert("member".into(), Principal::owner(false));
    assert!(ask(&phone, &next(&pending)).await.is_err());
    link.desk.people.lock().insert("member".into(), member);
    let pending = ask(&phone, &request).await.unwrap();
    link.desk.change(json!({"members":[],"groups":[],"roles":[{"id":"changed"}]}));
    assert!(ask(&phone, &next(&pending)).await.is_err());

    ws.write().doc_mut(Docs::Tasks, "a").unwrap()["createdBy"] = "owner".into();
    let withdrawn = ask(&phone, &updated).await.unwrap();
    assert_eq!(withdrawn["parts"]["tasks"], json!([]));
    assert!(withdrawn["v"].has("tasks"));
    assert_ne!(withdrawn["v"]["tasks"], held["v"]["tasks"]);
}

#[tokio::test(start_paused = true)]
async fn an_abandoned_batch_expires_and_a_probe_does_not_take_a_snapshot() {
    let folder = tempfile::tempdir().unwrap();
    let link = link(start(folder.path(), &["a"], |_, _| says("Fine.")));
    let phone = Phone::new(&link, "phone", &[]);
    let before = link.sync.builds();
    assert_eq!(ask(&phone, &json!({"pages":true,"probe":true})).await.unwrap(), json!({"awake":true}));
    assert_eq!(link.sync.builds(), before);
    link.host.ws.write().docs_mut(Docs::Tasks).push(json!({"id":"a","body":"\\".repeat(1_100_000)}));
    let first = ask(&phone, &json!({"pages":true})).await.unwrap();
    tokio::time::advance(std::time::Duration::from_secs(61)).await;
    assert!(ask(&phone, &next(&first)).await.is_err());
}
