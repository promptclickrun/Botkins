//! Evidence is recorded here after connector validation. The outer tool
//! wrapper or a program can transform a result, but cannot confer authority.
use super::*;
use bk_core::objective::{CheckGrant, Requirement};

pub(super) fn grant(turn: &Turned, tool: &Value) -> CheckGrant {
    let phones = turn.phones.clone();
    let bot = turn.bot.clone();
    let person = turn.person.clone();
    let tool = tool.clone();
    Arc::new(move || phones.listed(Some(&bot), &person).contains(&tool))
}

/// Only for a page already validated by Agenda, including its local dates.
pub(super) fn clear_tomorrow(args: &Value, page: &Value) -> bool {
    let coverage = page.at("coverage");
    args == &json!({"day":"tomorrow","view":"agenda"})
        && page.at("events").as_array().is_some_and(Vec::is_empty)
        && coverage.yes("complete")
        && !coverage.list("expected").is_empty()
        && coverage.list("expected").len() == coverage.list("checked").len()
        && coverage.list("unavailable").is_empty()
        && page.filled("sourceVersion").is_some()
        && !page.yes("partial")
        && !page.yes("truncated")
        && !page.has("gap")
        && !page.has("cursor")
        && (!page.has("more") || page["more"] == 0)
}

fn one<'a>(mut items: impl Iterator<Item = &'a Value>) -> Option<&'a Value> {
    let first = items.next()?;
    items.next().is_none().then_some(first)
}

/// Match the exact, sole power control against a complete, unfiltered
/// inventory. A second offline lamp is still a second plausible lamp.
pub(super) fn selected(want: &Requirement, tool: &Value, args: &Value, result: &Value) -> Option<Value> {
    let Requirement::Power { room, accessory, on } = want else { return None };
    let [phone] = tool.at("parameters").at("properties").at("deviceId").list("enum") else { return None };
    let id = phone.as_str()?;
    if result.filled("deviceId") != Some(id)
        || result.has("nextOffset")
        || result.yes("truncated")
        || result.yes("partial")
        || args.as_object()?.keys().any(|k| !matches!(k.as_str(), "deviceId" | "offset" | "limit"))
        || (args.has("deviceId") && args.at("deviceId") != phone)
        || (args.has("offset") && args["offset"] != 0)
    {
        return None;
    }
    let [home] = result.list("homes") else { return None };
    let rooms = home.list("rooms");
    let named = |item: &Value, name: &str| item.text("name").is_some_and(|s| s.trim().eq_ignore_ascii_case(name));
    let room_id = one(rooms.iter().filter(|r| named(r, room)))?.filled("id")?;
    one(rooms.iter().filter(|r| r.text("id") == Some(room_id)))?;
    let accessories = home.list("accessories");
    let lamp = one(accessories.iter().filter(|a| named(a, accessory) && a.text("roomId") == Some(room_id)))?;
    let lamp_id = lamp.filled("id")?;
    one(accessories.iter().filter(|a| a.text("id") == Some(lamp_id)))?;
    if !lamp.yes("reachable") {
        return None;
    }
    let services = lamp.list("services");
    let mut actions = services
        .iter()
        .flat_map(|service| service.list("characteristics").iter().map(move |c| (service, c)))
        .filter(|(_, c)| c.text("action") == Some("power"));
    let (service, power) = actions.next()?;
    if actions.next().is_some() || !power.yes("writable") || !power.yes("readable") || power.has("error") {
        return None;
    }
    let service_id = service.filled("id")?;
    let power_id = power.filled("id")?;
    one(services.iter().filter(|s| s.text("id") == Some(service_id)))?;
    one(service.list("characteristics").iter().filter(|c| c.text("id") == Some(power_id)))?;
    Some(json!({"deviceId":id,"homeId":home.filled("id")?,"accessoryId":lamp_id,
        "serviceId":service_id,"characteristicId":power_id,"action":"power","value":on}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn no_template_for_another_date_a_filter_or_a_missing_source() {
        let args = json!({"day":"tomorrow","view":"agenda"});
        let page = json!({"sourceVersion":"a","events":[],"coverage":{"complete":true,"expected":["a"],"checked":["a"]}});
        assert!(clear_tomorrow(&args, &page));
        assert!(!clear_tomorrow(&json!({"day":"tomorrow","view":"agenda","calendar":"work"}), &page));
        assert!(!clear_tomorrow(&json!({"day":"today","view":"agenda"}), &page));
        for (key, value) in [
            ("events", json!([{}])),
            ("cursor", json!("p2")),
            ("more", json!(2)),
            ("partial", json!(true)),
            ("truncated", json!(true)),
            ("coverage", json!({"complete":true,"expected":[],"checked":[]})),
            ("coverage", json!({"complete":false})),
        ] {
            let mut other = page.clone();
            other[key] = value;
            assert!(!clear_tomorrow(&args, &other), "{key}");
        }
    }

    #[test]
    fn duplicate_names_mixed_phones_unreachable_or_incomplete_lists_never_select_an_effect() {
        let want = Requirement::Power { room: "den".into(), accessory: "light".into(), on: false };
        let tool = json!({"parameters":{"properties":{"deviceId":{"enum":["p"]}}}});
        let light = json!({"id":"a","name":"Light","roomId":"r","reachable":true,"services":[{"id":"s","characteristics":[
          {"id":"c","action":"power","writable":true,"readable":true}]}]});
        let list = json!({"deviceId":"p","homes":[{"id":"h","rooms":[{"name":"Den","id":"r"}],"accessories":[light]}]});
        assert_eq!(
            selected(&want, &tool, &json!({}), &list).unwrap(),
            json!({"deviceId":"p","homeId":"h","accessoryId":"a","serviceId":"s","characteristicId":"c","action":"power","value":false})
        );
        for args in [json!({"deviceId":"other"}), json!({"homeId":"h"}), json!({"offset":1})] {
            assert!(selected(&want, &tool, &args, &list).is_none());
        }
        let mut multiple = tool.clone();
        multiple["parameters"]["properties"]["deviceId"]["enum"] = json!(["p", "p2"]);
        assert!(selected(&want, &multiple, &json!({}), &list).is_none());
        let mut second = light.clone();
        second["id"] = json!("b");
        second["reachable"] = json!(false);
        for (path, value) in [
            ("/deviceId", json!("q")),
            ("/homes/0/accessories/0/reachable", json!(false)),
            ("/homes/0/accessories", json!([light, second])),
            ("/homes/0/accessories/0/services/0/characteristics/0/readable", json!(false)),
            ("/homes/0/rooms", json!([{"id":"r","name":"Den"},{"id":"s","name":"den"}])),
        ] {
            let mut other = list.clone();
            *other.pointer_mut(path).unwrap() = value;
            assert!(selected(&want, &tool, &json!({}), &other).is_none(), "{path}");
        }
        let mut partial = list;
        partial["nextOffset"] = json!(50);
        assert!(selected(&want, &tool, &json!({}), &partial).is_none());
    }
}
