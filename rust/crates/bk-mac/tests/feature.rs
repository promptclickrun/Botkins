//! What the feature gives the host: every call under its JavaScript name, the two things it shows
//! and the saved choice of `setMacTool` (ported from the `setMacTool` test of
//! `desktop/test/mactools.test.mjs`). Every program is a stand-in.

mod common;

use bk_base::{Json, Value, json};
use bk_core::{Args, Call, Caller};
use common::world;

const SIP_ON: &str = r#"{"version":"0.21.1","sip":"enabled","basic_features":true,"advanced_features":false}"#;
const CALLS: [&str; 4] = ["computerAccess", "macToolsStatus", "setMacTool", "grantMacTool"];

async fn call(world: &common::World, method: &str, args: Vec<Value>) -> Result<Value, String> {
    let call =
        Call { ws: world.ws.clone(), method: method.into(), args: Args(args), caller: Caller::local(), cancel: tokio_util::sync::CancellationToken::new() };
    match world.registry.dispatch(call) {
        Some(answer) => answer.await.map_err(|error| error.message().to_owned()),
        None => Err(format!("no call named {method}")),
    }
}

#[test]
fn every_call_of_the_mac_tools_is_answered_under_its_javascript_name() {
    let world = world("{}", "darwin", &[], SIP_ON);
    for name in CALLS {
        assert!(world.registry.has(name), "{name}");
    }
    assert_eq!(world.registry.methods().len(), CALLS.len(), "and nothing else");
}

#[test]
fn the_host_shows_the_tool_summary_and_the_phone_revision() {
    let world = world("{}", "darwin", &[], SIP_ON);
    let shown: Vec<(&str, &[&str])> = world.registry.shown().iter().map(|shown| (shown.name, shown.from)).collect();
    assert_eq!(shown, [("macTools", &["settings"][..]), ("phones", &["phones"][..])]);
    world.mac.bump_phones(&world.ws);
    let phones = world.registry.shown().iter().find(|shown| shown.name == "phones").map(|shown| (shown.make)(&world.ws, &world.ws.read()));
    assert_eq!(phones.map(|value| value.at("revision").clone()), Some(json!(1)));
}

#[tokio::test]
async fn mac_permission_calls_require_local_control() {
    let world = world("{}", "darwin", &[], SIP_ON);
    for caller in [
        Caller { person: "owner".into(), device: Some(bk_core::Device { id: "paired".into(), kind: "phone".into() }) },
        Caller { person: "member".into(), device: None },
    ] {
        for method in CALLS {
            let call = Call {
                ws: world.ws.clone(),
                method: method.into(),
                args: Args(vec![json!("mail"), json!("read")]),
                caller: caller.clone(),
                cancel: tokio_util::sync::CancellationToken::new(),
            };
            let error = world.registry.dispatch(call).expect("installed").await.expect_err("local control only");
            assert!(error.message().contains("on this computer"), "{method}");
        }
    }
    assert!(world.rec.calls.lock().is_empty());
    assert_eq!(world.released.load(std::sync::atomic::Ordering::SeqCst), 0);
}

#[tokio::test]
async fn set_mac_tool_checks_its_arguments_refuses_off_a_mac_saves_and_reopens_sessions() {
    let world = world("{}", "darwin", &[], SIP_ON);
    let refused = |result: Result<Value, String>| result.expect_err("refused");
    assert!(refused(call(&world, "setMacTool", vec![json!("sms"), json!("read")]).await).contains("Unknown tool"));
    assert!(refused(call(&world, "setMacTool", vec![json!("imessage"), json!("write")]).await).contains("Choose Off, Read, or Read and interact"));
    assert!(refused(call(&world, "setMacTool", vec![json!("imessage")]).await).contains("Choose Off"));
    assert!(refused(call(&world, "setMacTool", vec![json!("__proto__"), json!("read")]).await).contains("Unknown tool"));
    assert_eq!(world.released.load(std::sync::atomic::Ordering::SeqCst), 0);
    let status = call(&world, "setMacTool", vec![json!("imessage"), json!("interact")]).await.expect("saved");
    assert_eq!(status.at("levels").at("imessage"), &json!("interact"));
    assert_eq!(world.ws.read().settings().at("macTools"), &json!({"imessage": "interact", "mail": "off"}));
    assert_eq!(world.released.load(std::sync::atomic::Ordering::SeqCst), 1);
    call(&world, "setMacTool", vec![json!("mail"), json!("read")]).await.expect("saved");
    assert_eq!(world.ws.read().settings().at("macTools"), &json!({"imessage": "interact", "mail": "read"}));
    // Nothing was started to answer any of it that looks at messages or mail.
    assert!(world.rec.calls.lock().iter().all(|asked| !format!("{asked:?}").contains("osascript")));
}

#[tokio::test]
async fn off_a_mac_anything_but_off_is_refused_and_off_clears_what_came_along() {
    let world = world(&json!({"imessage": "read", "mail": "off"}).to_string(), "win32", &[], SIP_ON);
    assert!(call(&world, "setMacTool", vec![json!("imessage"), json!("read")]).await.expect_err("refused").contains("only in Botkins on a Mac"));
    assert!(call(&world, "setMacTool", vec![json!("mail"), json!("interact")]).await.expect_err("refused").contains("only in Botkins on a Mac"));
    call(&world, "setMacTool", vec![json!("imessage"), json!("off")]).await.expect("cleared");
    assert_eq!(world.ws.read().settings().at("macTools").at("imessage"), &json!("off"));
}
