//! Replays every recorded call of the link: the arguments each of the calls gives back, or the sentence that refuses it.

mod common;

use bk_base::Value;
use bk_methods::context::{Context, Uploads};
use bk_methods::methods::{is_remote_method, remote_methods};
use bk_methods::remote::remote_args;

/// A phone's own uploads, as the generator's `ownFile` keeps them: one device's folder, and nothing else.
struct Own;

impl Uploads for Own {
    fn own_file(&self, device_id: Option<&str>, path: Option<&Value>) -> Option<String> {
        let path = path?.as_str()?;
        (device_id == Some("dev1") && path.starts_with("/uploads/dev1/")).then(|| format!("/real{path}"))
    }
}

fn context_of<'a>(name: &str, world: &'a Value, uploads: &'a Own, state: &'a (dyn Fn() -> Value + Sync)) -> Context<'a> {
    let principal = |kind: &str| &world["principals"][kind];
    match name {
        "none" => Context::default(),
        "owner" => Context {
            device_id: Some("dev1"),
            uploads: Some(uploads),
            state: Some(state),
            principal: Some(principal("owner")),
            device_kind: Some("phone"),
            ..Default::default()
        },
        "member" => Context {
            device_id: Some("dev1"),
            uploads: Some(uploads),
            state: Some(state),
            principal: Some(principal("member")),
            device_kind: Some("phone"),
            ..Default::default()
        },
        "gadget" => Context {
            device_id: Some("dev1"),
            uploads: Some(uploads),
            state: Some(state),
            principal: Some(principal("owner")),
            device_kind: Some("gadget"),
            gadget: true,
            ..Default::default()
        },
        "browser" => Context {
            device_id: Some("dev1"),
            uploads: Some(uploads),
            state: Some(state),
            principal: Some(principal("owner")),
            device_kind: Some("browser"),
            browser: true,
            ..Default::default()
        },
        "stranger" => Context {
            device_id: Some("dev2"),
            uploads: Some(uploads),
            state: Some(state),
            principal: Some(principal("owner")),
            device_kind: Some("desktop"),
            ..Default::default()
        },
        other => panic!("no context named {other}"),
    }
}

#[test]
fn the_list_of_calls_is_the_javascripts_in_its_order() {
    let golden = common::read("remote.json");
    let wanted: Vec<&str> = golden["methods"].as_array().expect("a list").iter().filter_map(Value::as_str).collect();
    assert_eq!(remote_methods(), wanted.as_slice());
    assert!(remote_methods().iter().all(|name| is_remote_method(name)));
}

#[test]
fn every_recorded_call_is_answered_as_the_javascript_answered_it() {
    let golden = common::read("remote.json");
    let world = &golden["world"];
    let names: Vec<&str> = golden["contexts"].as_array().expect("a list").iter().filter_map(Value::as_str).collect();
    let state = || world["state"].clone();
    let (mut seen, mut wrong) = (0, Vec::new());
    for (method, cases) in golden["cases"].as_object().expect("an object") {
        for case in cases.as_array().expect("a list") {
            let (context, args, expected) = (names[case[0].as_u64().expect("an index") as usize], case[1].as_array().expect("arguments"), &case[2]);
            // A call the link does not carry is written under its own name: the first case's fourth field.
            let method = case.get(3).and_then(Value::as_str).unwrap_or(method);
            let got = remote_args(method, args, &context_of(context, world, &Own, &state)).map(Value::Array);
            seen += 1;
            if let Some(problem) = common::differs(args, expected, &got) {
                wrong.push(format!("{method} in {context} with {}: {problem}", bk_base::js::stringify(&Value::Array(args.clone()))));
            }
        }
    }
    assert!(seen > 2000, "only {seen} cases");
    let shown: Vec<_> = wrong.iter().take(40).collect();
    assert!(wrong.is_empty(), "{} of {seen} calls differ:\n{}", wrong.len(), shown.iter().map(|line| line.as_str()).collect::<Vec<_>>().join("\n"));
}
