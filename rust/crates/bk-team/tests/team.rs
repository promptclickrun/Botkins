//! team.mjs: roles, groups, invites, the cuts of the parts, and `authorize`, against what the JavaScript answers.

mod common;

use std::collections::{HashMap, HashSet};

use bk_base::{Map, Value, json};
use bk_team::{
    Extra, JsonLookups, authorize, filter, filter_parts, owner_parts, roles, space_rules,
    views::{self, ChatPeople},
    work,
};
use common::{Answer, check, load, read};

fn text(value: Option<&Value>) -> &str {
    value.and_then(Value::as_str).unwrap_or("\u{0}not a text")
}

fn some(value: Value) -> Answer {
    Ok(Some(value))
}

fn strings(value: Option<&Value>) -> Vec<String> {
    value.and_then(Value::as_array).map(|items| items.iter().filter_map(|item| item.as_str().map(str::to_owned)).collect()).unwrap_or_default()
}

fn people_value(people: ChatPeople) -> Value {
    json!({ "createdBy": people.created_by, "invited": people.invited })
}

/// The context of a space view the golden names.
struct Spec {
    names: Option<HashMap<String, String>>,
    here: Option<HashMap<String, Vec<Value>>>,
    link: Option<bool>,
    leaving: Option<HashSet<String>>,
    part_only: bool,
    server_id: Option<String>,
}

fn spec(value: Option<&Value>) -> Spec {
    let value = value.cloned().unwrap_or(Value::Null);
    Spec {
        names: value
            .get("names")
            .and_then(Value::as_object)
            .map(|names| names.iter().map(|(id, name)| (id.clone(), name.as_str().unwrap_or_default().to_owned())).collect()),
        here: value
            .get("here")
            .and_then(Value::as_object)
            .map(|here| here.iter().map(|(id, people)| (id.clone(), people.as_array().cloned().unwrap_or_default())).collect()),
        link: value.get("link").and_then(Value::as_str).map(|mode| mode == "on"),
        leaving: value.get("leaving").and_then(Value::as_array).map(|ids| ids.iter().filter_map(|id| id.as_str().map(str::to_owned)).collect()),
        part_only: value.get("partOnly").and_then(Value::as_bool).unwrap_or(false),
        server_id: value.get("serverId").and_then(Value::as_str).map(str::to_owned),
    }
}

fn link_address(share: &Value) -> Option<String> {
    Some(format!("https://relay.example/s/{}#{}", share.get("id").and_then(Value::as_str)?, share.get("key").and_then(Value::as_str)?))
}

fn space_view(team: &Value, records: &[Value], person: &str, context: Option<&Value>, role: Option<&Value>) -> Vec<Value> {
    let spec = spec(context);
    let link_on = |share: &Value| link_address(share);
    let link_off = |_: &Value| None;
    let link_of: Option<bk_team::space_rules::LinkOf> = match spec.link {
        None => None,
        Some(true) => Some(&link_on),
        Some(false) => Some(&link_off),
    };
    let context = space_rules::SpaceContext {
        role,
        names: spec.names.as_ref(),
        here: spec.here.as_ref(),
        link_of,
        leaving: spec.leaving.as_ref(),
        part_only: spec.part_only,
        server_id: spec.server_id.as_deref(),
    };
    space_rules::space_view(team, records, person, &context)
}

/// The extra the golden names, with the lists it holds.
fn with_extra<T>(extra: Option<&Value>, then: impl FnOnce(&Extra) -> T) -> T {
    let value = extra.cloned().unwrap_or(Value::Null);
    let spaces = value.get("spaces").and_then(Value::as_array).cloned();
    let spec = spec(Some(&value));
    let link_on = |share: &Value| link_address(share);
    let link_off = |_: &Value| None;
    let link_of: Option<bk_team::space_rules::LinkOf> = match spec.link {
        None => None,
        Some(true) => Some(&link_on),
        Some(false) => Some(&link_off),
    };
    let extra = Extra {
        spaces: spaces.as_deref(),
        names: spec.names.as_ref(),
        here: spec.here.as_ref(),
        link_of,
        leaving: spec.leaving.as_ref(),
        section_matches: value.get("sectionMatches"),
        member_devices: value.get("memberDevices"),
    };
    then(&extra)
}

fn share_of(value: &Value) -> space_rules::Share {
    let access = ["private", "members", "team", "link"].into_iter().find(|access| value["access"] == *access).unwrap_or("private");
    let grants = value["grants"]
        .as_array()
        .map(|grants| {
            grants
                .iter()
                .map(|grant| space_rules::Grant {
                    id: grant["id"].as_str().unwrap_or_default().to_owned(),
                    can: if grant["can"] == "edit" { "edit" } else { "view" },
                })
                .collect()
        })
        .unwrap_or_default();
    space_rules::Share { access, grants, team_can: if value["teamCan"] == "edit" { "edit" } else { "view" }, share: None }
}

fn view_of(value: &Value) -> space_rules::SpacesView {
    let list =
        |key: &str| value.get(key).and_then(Value::as_array).map(|items| items.iter().filter_map(|item| item.as_str().map(str::to_owned)).collect::<Vec<_>>());
    let map = |key: &str| value.get(key).and_then(Value::as_object).cloned().unwrap_or_default();
    space_rules::SpacesView {
        order: list("order").unwrap_or_default(),
        pinned: list("pinned"),
        pin_order: list("pinOrder"),
        seen: map("seen"),
        seen_items: map("seenItems"),
        notify: map("notify"),
    }
}

fn run(name: &str, a: &[Value]) -> Answer {
    let arg = |index: usize| a.get(index);
    let null = Value::Null;
    let or_null = |index: usize| a.get(index).unwrap_or(&null);
    match name {
        "expandedRole" => some(roles::expanded_role(or_null(0), arg(1).filter(|value| !value.is_null()))),
        "builtinRoles" => some(Value::Array(roles::builtin_roles())),
        "everyoneGroup" => some(roles::everyone_group()),
        "defaultTeam" => some(roles::default_team()),
        "cleanRole" => roles::clean_role(or_null(0)).map(Some).map_err(|error| error.to_string()),
        "cleanGroup" => roles::clean_group(or_null(0)).map(Some).map_err(|error| error.to_string()),
        "normalizeCode" => some(roles::normalize_code(arg(0)).into()),
        "formatCode" => some(roles::format_code(arg(0)).into()),
        "inviteLookup" => some(roles::invite_lookup(arg(0)).into()),
        "inviteLink" => some(roles::invite_link(arg(0), text(arg(1)), arg(2).and_then(Value::as_str).unwrap_or(roles::DEFAULT_RELAY)).into()),
        "hasAction" => some(roles::has_action(or_null(0), text(arg(1)), text(arg(2))).into()),
        "bundleCreateRefusal" => some(roles::bundle_create_refusal(or_null(0), arg(1)).into()),
        "chatPeople" => some(people_value(views::chat_people(or_null(0), or_null(1)))),
        "inChat" => some(views::in_chat(or_null(0), or_null(1), text(arg(2))).into()),
        "viewOf" => some(views::view_of(or_null(0), text(arg(1)))),
        "chatSectionsOf" => {
            let (list, of) = views::chat_sections_of(or_null(0), text(arg(1)));
            some(json!({ "list": list, "of": of }))
        }
        "withChatSections" => {
            let of = a.get(1).and_then(|held| held.get("of")).and_then(Value::as_object).cloned().unwrap_or_default();
            some(Value::Array(views::with_chat_sections(a.first().and_then(Value::as_array).map_or(&[][..], Vec::as_slice), &of, arg(2))))
        }
        "messagePinsOf" => some(Value::Array(views::message_pins_of(or_null(0), text(arg(1)), text(arg(2))))),
        "messagePinsMapOf" => some(Value::Object(views::message_pins_map_of(or_null(0), text(arg(1))))),
        "withMessagePins" => {
            let by_chat = arg(1).and_then(Value::as_object).cloned().unwrap_or_default();
            some(Value::Array(views::with_message_pins(a.first().and_then(Value::as_array).map_or(&[][..], Vec::as_slice), &by_chat)))
        }
        "spaceShare" => some(space_rules::share_entry(&space_rules::space_share(or_null(0), text(arg(1))))),
        "spaceCan" => {
            let plain = arg(3).and_then(|options| options.get("plain")).and_then(Value::as_bool).unwrap_or(false);
            match arg(2).and_then(Value::as_str) {
                Some(person) => some(space_rules::space_can(or_null(0), arg(1), person, plain).map_or(Value::Null, Value::from)),
                None => some(Value::Null),
            }
        }
        "widensShare" => some(space_rules::widens_share(&share_of(or_null(0)), &share_of(or_null(1))).into()),
        "spacesViewOf" => some(space_rules::spaces_view_of(or_null(0), text(arg(1))).to_value()),
        "seenItemsOf" => {
            let view = view_of(or_null(0));
            some(Value::Object(space_rules::seen_items_of(&view, or_null(1))))
        }
        "itemSeenAt" => {
            let view = view_of(or_null(0));
            some(bk_base::json::number(space_rules::item_seen_at(&view, text(arg(1)), arg(2))))
        }
        "panelOfFrame" => Ok(space_rules::panel_of_frame(or_null(0), arg(1)).cloned()),
        "panelView" => {
            let options = or_null(1);
            let in_chats = strings(options.get("inChats"));
            let in_chat = |id: &Value| id.as_str().is_some_and(|id| in_chats.iter().any(|chat| chat == id));
            some(space_rules::panel_view(
                or_null(0),
                options.get("member").and_then(Value::as_bool).unwrap_or(false),
                &in_chat,
                options.get("mayChange").and_then(Value::as_bool).unwrap_or(false),
            ))
        }
        "withBotFlags" => some(views::with_bot_flags(or_null(0), text(arg(1)), arg(2))),
        "withChatFlags" => some(views::with_chat_flags(or_null(0), text(arg(1)), arg(2), arg(3).and_then(Value::as_f64))),
        "sharedBotFlags" => some(Value::Object(views::shared_bot_flags(arg(0)))),
        "privateProactiveChat" => some(filter::private_proactive_chat(or_null(0)).into()),
        "withoutProactiveAlerts" if arg(0).is_none() => Ok(None),
        "withoutProactiveAlerts" => some(filter::without_proactive_alerts(or_null(0), arg(1).and_then(Value::as_bool))),
        "ownerApprovalChats" => {
            let mut ids: Vec<Value> = Vec::new();
            for request in arg(0).and_then(|live| live.get("requests")).and_then(Value::as_array).map_or(&[][..], Vec::as_slice) {
                if matches!(request.get("kind").and_then(Value::as_str), Some("permission" | "secure")) {
                    let id = request.get("chatId").cloned();
                    let id = id.unwrap_or(Value::Null);
                    if !ids.contains(&id) {
                        ids.push(id);
                    }
                }
            }
            some(Value::Array(ids))
        }
        "memberVoice" => Ok(filter::member_voice(arg(0))),
        "roleOfMember" => some(roles::role_of_member(or_null(0), text(arg(1))).cloned().unwrap_or(Value::Null)),
        "visible" => some(roles::visible(or_null(0), or_null(1)).into()),
        "projectAllowed" => some(roles::project_allowed(arg(0), arg(1)).into()),
        "taskAllowed" => some(work::task_allowed(arg(0), arg(1)).into()),
        "roleLimits" => some(Value::Object(roles::role_limits(arg(0)))),
        "pageAllowed" => some(roles::page_allowed(arg(0), arg(1).and_then(Value::as_str)).into()),
        "memberPage" => work::member_page(or_null(0), arg(1)).map(Some).map_err(|error| error.to_string()),
        "memberTree" => work::member_tree(or_null(0), or_null(1)).map(Some).map_err(|error| error.to_string()),
        "workflowVisible" => {
            let readable = strings(arg(2));
            let can_read = |id: &Value| id.as_str().is_some_and(|id| readable.iter().any(|chat| chat == id));
            some(work::workflow_visible(or_null(0), arg(1), &can_read).into())
        }
        "memberWorkflows" => {
            let readable = strings(arg(3));
            let can_read = |id: &Value| id.as_str().is_some_and(|id| readable.iter().any(|chat| chat == id));
            let list = |index: usize| arg(index).and_then(Value::as_array).cloned().unwrap_or_default();
            let (workflows, runs) = work::member_workflows(or_null(0), &list(1), &list(2), &can_read);
            some(json!({ "workflows": workflows, "runs": runs }))
        }
        "cleanAvatar" => filter::clean_avatar(arg(0)).map(|kept| Some(kept.map_or(Value::Null, Value::from))).map_err(|error| error.to_string()),
        "cleanAvatars" => some(Value::Object(filter::clean_avatars(arg(0)))),
        "avatarOf" => Ok(arg(1).and_then(Value::as_str).and_then(|id| views::avatar_of(or_null(0), id)).map(Value::from)),
        "teamPeople" => some(Value::Array(views::team_people(or_null(0), arg(1)))),
        "teamPart" => {
            some(filter::team_part(or_null(0), arg(1).and_then(Value::as_bool).unwrap_or(false), arg(2).unwrap_or(&json!({ "kind": "owner" })), arg(3), arg(4)))
        }
        "memberProactive" => some(filter::member_proactive(arg(0), text(arg(1)), &strings(arg(2)).iter().map(|id| json!(id).to_string()).collect())),
        "ownerProactive" if arg(0).is_none() => Ok(None),
        "ownerProactive" => some(filter::owner_proactive(arg(0))),
        "spaceView" => some(Value::Array(space_view(
            or_null(0),
            arg(1).and_then(Value::as_array).map_or(&[][..], Vec::as_slice),
            text(arg(2)),
            arg(3),
            arg(4).filter(|role| !role.is_null()),
        ))),
        "spaceNews" => {
            let records = arg(1).and_then(Value::as_array).map_or(&[][..], Vec::as_slice);
            let spec_value = arg(3).cloned().unwrap_or(Value::Null);
            let parsed = spec(Some(&spec_value));
            let link_on = |share: &Value| link_address(share);
            let link_off = |_: &Value| None;
            let link_of: Option<bk_team::space_rules::LinkOf> = match parsed.link {
                None => None,
                Some(true) => Some(&link_on),
                Some(false) => Some(&link_off),
            };
            let context = space_rules::SpaceContext {
                role: arg(5).filter(|role| !role.is_null()),
                names: parsed.names.as_ref(),
                here: parsed.here.as_ref(),
                link_of,
                leaving: parsed.leaving.as_ref(),
                part_only: parsed.part_only,
                server_id: parsed.server_id.as_deref(),
            };
            let since = arg(4).map_or(0.0, |since| {
                let number = bk_base::js::to_number(since);
                if number.is_nan() { 0.0 } else { number }
            });
            let news = space_rules::space_news(or_null(0), records, text(arg(2)), &context, since);
            some(Value::Array(news.into_iter().map(|(space, items)| json!({ "space": space, "items": items })).collect()))
        }
        "filterParts" => some(with_extra(arg(3), |extra| filter_parts(or_null(0), or_null(1), or_null(2), extra))),
        "ownerParts" => some(with_extra(arg(2), |extra| owner_parts(or_null(0), or_null(1), extra))),
        other => panic!("no function named {other}"),
    }
}

#[test]
fn team_goldens() {
    check(&load("team.json"), run);
}

struct World {
    team: Value,
    principals: Map,
    lookups: Value,
}

fn world() -> World {
    let world = read("world.json");
    World { team: world["team"].clone(), principals: world["principals"].as_object().cloned().expect("principals"), lookups: world["lookups"].clone() }
}

/// The lookups of one mode: a computer with spaces, one from before them, a gadget, a browser extension.
fn lookups(world: &World, mode: &str) -> JsonLookups {
    let mut document = world.lookups.as_object().cloned().expect("lookups");
    match mode {
        "old" => {
            for key in ["space", "routineOwners", "workflow"] {
                document.shift_remove(key);
            }
        }
        "gadget" => {
            document.insert("gadget".into(), true.into());
        }
        "browser" => {
            document = Map::new();
            document.insert("browser".into(), true.into());
        }
        _ => {}
    }
    JsonLookups::new(Value::Object(document))
}

const CODES: &str = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_";

#[test]
fn authorize_every_call_for_every_person() {
    let world = world();
    let golden = read("authorize.json");
    let methods = strings(Some(&golden["methods"]));
    let sentences = strings(Some(&golden["sentences"]));
    let argument_sets = golden["argSets"].as_array().expect("argument sets");
    let people = strings(Some(&golden["principals"]));
    let mut wrong = Vec::new();
    let mut count = 0;
    for (mode, sets) in golden["modes"].as_object().expect("modes") {
        let lookups = lookups(&world, mode);
        let rows = golden["rows"][mode].as_array().expect("rows");
        for (method, row) in methods.iter().zip(rows) {
            let row = row.as_str().expect("a row");
            for (set, outcomes) in argument_sets.iter().take(sets.as_u64().expect("count") as usize).zip(row.split(' ')) {
                for (person, code) in people.iter().zip(outcomes.chars()) {
                    let want = &sentences[CODES.find(code).expect("a known code")];
                    let have = authorize(&world.principals[person], &world.team, method, set.as_array().expect("arguments"), &lookups);
                    count += 1;
                    if have != want {
                        wrong.push(format!("{mode} {person} {method} {set}\n  JS:   {want:?}\n  Rust: {have:?}"));
                    }
                }
            }
        }
    }
    assert!(wrong.is_empty(), "{} of {count} differ:\n{}", wrong.len(), wrong.iter().take(40).cloned().collect::<Vec<_>>().join("\n"));
}

#[test]
fn authorize_the_calls_that_name_things() {
    let world = world();
    let golden = read("authorize-cases.json");
    let sentences = strings(Some(&golden["sentences"]));
    let people = strings(Some(&golden["principals"]));
    let arguments = golden["args"].as_array().expect("args");
    let mut wrong = Vec::new();
    let mut count = 0;
    for case in golden["cases"].as_array().expect("cases") {
        let method = case[0].as_str().expect("a method");
        let args = arguments[case[1].as_u64().expect("an index") as usize].as_array().expect("arguments");
        let mode = case[2].as_str().expect("a mode");
        let lookups = lookups(&world, mode);
        for (person, code) in people.iter().zip(case[3].as_str().expect("outcomes").chars()) {
            let want = &sentences[CODES.find(code).expect("a known code")];
            let have = authorize(&world.principals[person], &world.team, method, args, &lookups);
            count += 1;
            if have != want {
                wrong.push(format!("{mode} {person} {method} {}\n  JS:   {want:?}\n  Rust: {have:?}", Value::Array(args.clone())));
            }
        }
    }
    assert!(wrong.is_empty(), "{} of {count} differ:\n{}", wrong.len(), wrong.iter().take(40).cloned().collect::<Vec<_>>().join("\n"));
}

/// An invite code is random, so only its shape can be checked: ten characters of the Crockford alphabet, and
/// the JavaScript's own code has the same shape (so its lookup key takes both).
#[test]
fn invite_codes_have_the_javascripts_shape() {
    let mut seen = std::collections::HashSet::new();
    for _ in 0..200 {
        let code = bk_team::roles::new_invite_code();
        assert_eq!(code.len(), 10, "{code}");
        assert!(code.bytes().all(|b| b"0123456789ABCDEFGHJKMNPQRSTVWXYZ".contains(&b)), "{code}");
        assert!(seen.insert(code.clone()), "{code} came twice");
        assert_eq!(bk_team::roles::invite_lookup(Some(&Value::from(code.to_lowercase()))), bk_team::roles::invite_lookup(Some(&Value::from(code))));
    }
}

/// A guest link is an open door to a channel: the owner's own phone or computer makes one, and nobody else.
#[test]
fn only_the_owners_own_device_makes_and_ends_guest_links() {
    let team = json!({
        "roles": [{"id": "r", "perms": {"projects": ["view", "manage"], "chats": ["view", "manage"]}, "bots": "all", "projects": ["p"]}],
        "groups": [{"id": "g", "roleId": "r"}], "members": [{"id": "m", "groupId": "g"}], "chats": {},
    });
    let args = [json!("p"), json!("l".repeat(16))];
    let lookups = JsonLookups::default();
    for method in ["guestLinks", "createGuestLink", "updateGuestLink", "renewGuestLink", "turnOffGuestLink", "previewGuests"] {
        assert_eq!(authorize(&json!({"kind": "owner"}), &team, method, &args, &lookups), "", "{method}");
        assert_ne!(authorize(&json!({"kind": "member", "memberId": "m"}), &team, method, &args, &lookups), "", "{method}");
        assert!(authorize::owner_device_only(method), "{method}");
    }
}
