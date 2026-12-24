//! The commands of `desktop/cli/commands/link.mjs`.

use crate::args::Opt;
use crate::tree::Node;
use crate::{
    context::Context,
    datefmt,
    input::{confirm, secret},
    jsv::{self, at, cell, field, get, items, join, show, show_or},
    output::{CliError, Exit, Result, ago_now, table, usage},
};
use bk_base::{Map, Value, js, json, time};
use regex::Regex;

/// The commands of `cli/commands/link.mjs`.
pub fn commands() -> Vec<(&'static str, Node)> {
    vec![
        ("pair", Node::leaf("Show a pairing code (QR code, code and link) for a phone", "botkins pair [--ttl <minutes>] [--no-wait | --wait] [--no-qr]", pair)
                .options(vec![Opt::text("ttl", "minutes", "How long the code stays open, from 1 to 1440 minutes (5)"), Opt::flag("no-wait", "Print the code and return, without waiting for the phone"), Opt::flag("wait", "With --json: wait for the phone and print the device too"), Opt::flag("no-qr", "Leave the QR code out (for a terminal that can't draw it)")])
                .details("Open Botkins on the phone, choose to add a computer and scan the code, or type the address and the code. The code works once and for five minutes, or for as long as --ttl says when the phone's owner gets it later. It lets a phone in: show it only to the person whose phone it is.")),
        ("devices", Node::group("List, rename and remove paired devices", vec![
                ("list", Node::leaf("List the paired devices", "botkins devices list", devices_list)),
                ("rename", Node::leaf("Give a paired device another name", "botkins devices rename <device> <name>", devices_rename)),
                ("set-person", Node::leaf("Say whose device it is", "botkins devices set-person <device> <person>", devices_set_person)
                    .details("The person's name is shown with the device, on this host and on the phones. An empty name (\"\") clears it.")),
                ("remove", Node::leaf("Unpair a device", "botkins devices remove <device> [--yes]", devices_remove)
                    .options(vec![Opt::flag("yes", "Don't ask first").short('y')])),
            ])),
        ("alarms", Node::group("Manage Botkins alarms on a connected phone", vec![
                ("list", Node::leaf("List the phone's Botkins alarms", "botkins alarms list <device>", alarms_list)),
                ("create", Node::leaf("Set a one-time alarm on a phone", "botkins alarms create <device> --at <time> --title <title> [--yes]", alarms_create)
                    .options(vec![Opt::text("at", "time", "Future ISO date and time with Z or an offset, such as 2030-05-12T07:00:00-05:00"), Opt::text("title", "title", "What the alarm says"), Opt::flag("yes", "Set the alarm without asking first").short('y')])),
                ("cancel", Node::leaf("Cancel a Botkins alarm by ID", "botkins alarms cancel <device> <id> [--yes]", alarms_cancel)
                    .options(vec![Opt::flag("yes", "Cancel the alarm without asking first").short('y')])),
            ])
                .details("Use the phone's name or ID from `botkins devices list`. Turn on Alarms in Device access on that phone. Changes require Set and cancel.")),
        ("gadgets", Node::group("Set up a gadget: a small device that talks with a bot", vec![
                ("add", Node::leaf("Set up the gadget on a USB port of this computer", "botkins gadgets add <serial port> [--name <name>] [--bot <bot>] [--wifi <network>]", gadgets_add)
                    .options(vec![Opt::text("name", "name", "What to call the gadget (its board's name)"), Opt::text("bot", "bot", "The bot it talks with first (the first bot)"), Opt::text("wifi", "network", "The Wi-Fi network to give it. The password is asked for, hidden, or read from standard input")])
                    .details("The serial port is the gadget's USB port, such as /dev/cu.usbmodem101 on a Mac or /dev/ttyACM0 on Linux. Leave --wifi out for a gadget that already has its network. Pairing a gadget is a full-trust step, as pairing a phone is: whoever holds the gadget can talk to your bots until you remove it.")),
                ("set", Node::leaf("Show or change a gadget's volume, microphone, screen and bot", "botkins gadgets set <gadget> [--volume <0-100>] [--mic low|normal|high] [--mute | --unmute] [--brightness <5-100>] [--dim-after <seconds>] [--off-after <seconds>] [--bot <bot>]", gadgets_set)
                    .options(vec![Opt::text("volume", "0-100", "How loud it speaks"), Opt::text("mic", "level", "How sensitive the microphone is: low, normal or high"), Opt::flag("mute", "Turn the microphone off"), Opt::flag("unmute", "Turn the microphone on"), Opt::text("brightness", "5-100", "How bright the screen is"), Opt::text("dim-after", "seconds", "Idle time before the screen dims (0: never)"), Opt::text("off-after", "seconds", "Idle time before the screen goes dark (0: never)"), Opt::text("bot", "bot", "The bot it talks with, in a new chat")])
                    .details("With no option it shows the settings. The gadget takes a change at once when it is on, and when it next comes online otherwise.")),
                ("wifi", Node::leaf("Give a gadget a Wi-Fi network, or make it forget one", "botkins gadgets wifi <gadget> (--add <network> | --forget <network>)", gadgets_wifi)
                    .options(vec![Opt::text("add", "network", "A network to add. Its password is asked for, hidden, or read from standard input"), Opt::text("forget", "network", "A saved network to forget")])
                    .details("The gadget takes the change within ten minutes, when it next looks, and stays on the network it is on. The password goes to the gadget and is kept nowhere else.")),
                ("restart", Node::leaf("Restart a gadget", "botkins gadgets restart <gadget>", gadgets_restart)),
            ])
                .details("A gadget is paired over its USB cable, with no code. It then reaches this host over Wi-Fi, so both must be on the same network. A gadget is one of the owner's devices: `botkins devices list` shows it, and `botkins devices remove` unpairs it.")),
        ("relay", Node::group("Away from home: reach this host from another network, through the Botkins relay", vec![
                ("status", Node::leaf("Show whether the relay is on and connected", "botkins relay status", relay_status)),
                ("on", Node::leaf("Turn the relay on", "botkins relay on", relay_on)),
                ("off", Node::leaf("Turn the relay off", "botkins relay off", relay_off)),
                ("reset", Node::leaf("Take a new place on the relay (a new key)", "botkins relay reset [--yes]", relay_reset)
                    .options(vec![Opt::flag("yes", "Don't ask first").short('y')])),
            ])
                .details("With the relay on, the host keeps one outgoing connection to the relay, and a phone that isn't on this network goes through it. Messages are sealed between the phone and the host, so the relay can't read them.")),
    ]
}

/// The longest a pairing code may stay open: a day (the service checks the same).
const MAX_PAIR_MINUTES: i64 = 24 * 60;
/// The longest an alarm's title may be.
const ALARM_TITLE_MAX: usize = 120;

fn gadget_lines(gadget: &Value) -> String {
    let none = Value::Null;
    let s = get(gadget, "settings").unwrap_or(&none);
    let seconds = |value: Option<&Value>| match value {
        Some(Value::Number(number)) if number.as_f64() == Some(0.0) => "never".to_owned(),
        other => format!("{} s", show(other)),
    };
    let wifi = get(gadget, "wifi");
    let mut lines = vec![
        format!("{}{}", show(get(gadget, "name")), if jsv::yes(get(gadget, "connected")) { " (connected)" } else { " (not connected)" }),
        format!("  Volume       {}", show(get(s, "volume"))),
        format!("  Microphone   {}{}", show(get(s, "mic")), if jsv::yes(get(s, "mute")) { ", off" } else { "" }),
        format!("  Brightness   {}", show(get(s, "brightness"))),
        format!("  Dims after   {}", seconds(get(s, "dimAfter"))),
        format!("  Dark after   {}", seconds(get(s, "offAfter"))),
    ];
    let saved = field(wifi, "saved");
    lines.push(format!(
        "  Wi-Fi        {}{}",
        show_or(field(wifi, "network"), "not reported"),
        if jsv::filled(saved) { format!(" (saved: {})", join(items(saved), ", ")) } else { String::new() }
    ));
    let waiting = items(get(gadget, "wifiWaiting"));
    if !waiting.is_empty() {
        let changes: Vec<String> = waiting
            .iter()
            .map(
                |change| {
                    if jsv::yes(get(change, "add")) { format!("add {}", show(get(change, "add"))) } else { format!("forget {}", show(get(change, "forget"))) }
                },
            )
            .collect();
        lines.push(format!("  Waiting      {}", changes.join(", ")));
    }
    if jsv::yes(get(gadget, "restarting")) {
        lines.push("  Restarting when it next looks".to_owned());
    }
    lines.join("\n")
}

fn device_rows(devices: &[Value]) -> Vec<Vec<String>> {
    devices
        .iter()
        .map(|device| {
            let state = if jsv::yes(get(device, "connected")) {
                "connected".to_owned()
            } else {
                format!("last seen {}", ago_now(get(device, "lastSeenAt").unwrap_or(&Value::Null)))
            };
            let person = if matches!(get(device, "person"), None | Some(Value::Null)) { String::new() } else { cell(get(device, "person")) };
            vec![cell(get(device, "name")), person, cell(get(device, "kind")), cell(get(device, "platform")), state, cell(get(device, "id"))]
        })
        .collect()
}

fn pair(context: &mut Context) -> Result<i32> {
    let minutes = context.opt("ttl").map(js::parse_number);
    if let Some(minutes) = minutes
        && !(minutes.fract() == 0.0 && minutes >= 1.0 && minutes <= MAX_PAIR_MINUTES as f64)
    {
        return Err(usage(format!("--ttl takes a whole number of minutes from 1 to {MAX_PAIR_MINUTES}.")));
    }
    let before: Vec<Value> = context
        .call("devices.list", [])?
        .as_array()
        .map(|list| list.iter().map(|device| get(device, "id").cloned().unwrap_or(Value::Null)).collect())
        .unwrap_or_default();
    let pairing = context.call_with("pair.start", minutes.map(|minutes| json!({"minutes": bk_base::json::number(minutes)})).into_iter().collect())?;
    let status = context.call("status", [])?;
    let waits = if context.json { context.flag("wait") } else { !context.flag("no-wait") };
    if !context.json {
        let mut lines: Vec<String> = Vec::new();
        if !context.flag("no-qr") {
            lines.push(cell(get(&pairing, "qr")));
            lines.push(String::new());
        }
        let addresses = items(at(&status, &["link", "addresses"]));
        let expires = datefmt::time(datefmt::millis(get(&pairing, "expiresAt")));
        lines.push(format!("Pair a phone with “{}”", show(at(&status, &["link", "name"]))));
        lines.push(String::new());
        lines.push(format!("  Code      {}", context.color.bold(&show(get(&pairing, "code")))));
        lines.push(format!(
            "  Address   {}{}",
            if addresses.is_empty() { "(no network address found)".to_owned() } else { join(addresses, "  or  ") },
            if jsv::yes(at(&status, &["relay", "enabled"])) { "  (or from anywhere, through the relay)" } else { "" }
        ));
        lines.push(format!("  Link      {}", show(get(&pairing, "url"))));
        lines.push(String::new());
        lines.push(format!("The code works once, until {expires}. Keep it private: it lets a phone in."));
        context.stdout.write(&(lines.join("\n") + "\n"));
    }
    if !waits {
        if context.json {
            context.print(&pairing, None::<String>);
        }
        return Ok(0);
    }
    context.note("\nWaiting for the phone… (Ctrl-C to stop waiting; the code stays open)");
    let mut revision = json!(0);
    loop {
        let now = context.call("pair.status", [])?;
        let device = items(get(&now, "devices")).iter().find(|entry| !before.contains(get(entry, "id").unwrap_or(&Value::Null)));
        if let Some(device) = device {
            let mut merged = pairing.as_object().cloned().unwrap_or_default();
            merged.insert("device".into(), device.clone());
            let text = format!("{}{} ({})", context.color.green("Paired: "), show(get(device, "name")), show(get(device, "platform")));
            context.print(&Value::Object(merged), text);
            return Ok(0);
        }
        let same = at(&now, &["pairing", "code"]).is_some_and(|code| Some(code) == get(&pairing, "code"));
        if !jsv::yes(get(&now, "pairing")) || !same {
            return Err(CliError::coded("The pairing code ran out before a phone used it. Run `botkins pair` again.", "EXPIRED"));
        }
        revision = context.call("events.wait", [revision])?.get("revision").cloned().unwrap_or(Value::Null);
    }
}

fn devices_list(context: &mut Context) -> Result<i32> {
    let devices = context.call("devices.list", [])?;
    context.print_with(&devices, |devices| match devices.as_array() {
        Some(list) if !list.is_empty() => table(&["NAME", "PERSON", "KIND", "PLATFORM", "STATE", "ID"], &device_rows(list)),
        _ => "No device is paired. Run `botkins pair`.".to_owned(),
    });
    Ok(0)
}

fn devices_rename(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage("Name the device (its name or id) and its new name."));
    }
    let device = context.call("devices.rename", [json!(context.args[0]), json!(context.args[1])])?;
    context.print_with(&device, |device| format!("Renamed to {}.", show(get(device, "name"))));
    Ok(0)
}

fn devices_set_person(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage("Name the device (its name or id) and the person who uses it."));
    }
    let device = context.call("devices.setPerson", [json!(context.args[0]), json!(context.args[1])])?;
    context.print_with(&device, |device| {
        if jsv::yes(get(device, "person")) {
            format!("{} is {}'s.", show(get(device, "name")), show(get(device, "person")))
        } else {
            format!("{} has no person's name.", show(get(device, "name")))
        }
    });
    Ok(0)
}

fn devices_remove(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Name the device (its name or id)."));
    }
    let question = format!("Unpair {}? It will have to pair again to use this host.", context.args[0]);
    if !confirm(context, &question)? {
        return Ok(Exit::FAILED);
    }
    let gone = context.call("devices.remove", [json!(context.args[0])])?;
    context.print_with(&gone, |gone| format!("Unpaired {}.", show(get(gone, "name"))));
    Ok(0)
}

fn alarms_list(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Name one connected phone."));
    }
    let data = context.call("alarms.list", [json!(context.args[0])])?;
    let mut failure = None;
    context.print_with(&data, |data| {
        let alarms = items(get(data, "alarms"));
        if alarms.is_empty() {
            return "No Botkins alarms on this phone.".to_owned();
        }
        let mut rows = Vec::new();
        for alarm in alarms {
            match jsv::iso(get(alarm, "at")) {
                Ok(time) => rows.push(vec![time, cell(get(alarm, "title")), cell(get(alarm, "id"))]),
                Err(error) => {
                    failure = Some(error);
                    return String::new();
                }
            }
        }
        table(&["TIME (UTC)", "TITLE", "ID"], &rows)
    });
    failure.map_or(Ok(0), Err)
}

/// `alarmTime`: the moment an ISO date and time with a zone names, or none.
fn alarm_time(value: Option<&str>) -> Option<i64> {
    let value = value?;
    let shape = Regex::new(
        r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T(?:[01][0-9]|2[0-3]):[0-5][0-9](?::[0-5][0-9](?:\.[0-9]{1,3})?)?(?:Z|[+-](?:(?:0[0-9]|1[0-3]):[0-5][0-9]|14:00))$",
    )
    .expect("a fixed pattern");
    if !shape.is_match(value) {
        return None;
    }
    // A day that is not on the calendar (February 30) is refused, not moved to March.
    let day = &value[..10];
    let date = time::parse(&format!("{day}T00:00:00Z"))?;
    if time::iso(date)[..10] != *day {
        return None;
    }
    time::parse(value)
}

fn is_alarm_id(id: &str) -> bool {
    Regex::new(r"(?i)^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$").expect("a fixed pattern").is_match(id)
}

fn alarms_create(context: &mut Context) -> Result<i32> {
    let device = context.args.first().cloned().unwrap_or_default();
    let title = context.opt("title").map(str::to_owned);
    let at = context.opt("at").map(str::to_owned);
    let valid_title = title.as_deref().is_some_and(|title| !js::trim(title).is_empty() && js::len(title) <= ALARM_TITLE_MAX);
    if context.args.len() != 1 || !valid_title {
        return Err(usage(format!("Name one connected phone and give --title (1 to {ALARM_TITLE_MAX} characters).")));
    }
    if alarm_time(at.as_deref()).is_none_or(|moment| moment <= bk_base::now_ms()) {
        return Err(usage("Give --at a future ISO date and time with Z or an explicit offset."));
    }
    let (title, at) = (title.unwrap_or_default(), at.unwrap_or_default());
    if !confirm(context, &format!("Set {} for {at} on {device}?", js::quoted(&title)))? {
        return Ok(Exit::FAILED);
    }
    let alarm = context.call("alarms.create", [json!(device), json!(title), json!(at)])?;
    let mut failure = None;
    context.print_with(&alarm, |alarm| match jsv::iso(get(alarm, "at")) {
        Ok(time) => format!("Alarm set for {time} on {device} ({}).", show(get(alarm, "id"))),
        Err(error) => {
            failure = Some(error);
            String::new()
        }
    });
    failure.map_or(Ok(0), Err)
}

fn alarms_cancel(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 || !is_alarm_id(&context.args[1]) {
        return Err(usage("Name one phone and the ID from `botkins alarms list <device>`."));
    }
    let (device, id) = (context.args[0].clone(), context.args[1].clone());
    if !confirm(context, &format!("Cancel alarm {id} on {device}?"))? {
        return Ok(Exit::FAILED);
    }
    let result = context.call("alarms.cancel", [json!(device), json!(id)])?;
    context.print_with(&result, |result| format!("Cancelled alarm {} on {device}.", show(get(result, "id"))));
    Ok(0)
}

fn gadgets_add(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Name the gadget's serial port."));
    }
    let wifi = match context.opt("wifi").map(str::to_owned) {
        Some(ssid) => {
            let password = secret(context, &format!("Password for {ssid}"))?;
            Some(json!({"ssid": ssid, "password": password}))
        }
        None => None,
    };
    let mut body = Map::new();
    body.insert("port".into(), json!(context.args[0]));
    for (option, key) in [("name", "name"), ("bot", "bot")] {
        if let Some(value) = context.opt(option) {
            body.insert(key.into(), json!(value));
        }
    }
    if let Some(wifi) = wifi {
        body.insert("wifi".into(), wifi);
    }
    let added = context.call("gadgets.add", [Value::Object(body)])?;
    context.print_with(&added, |gadget| {
        let mut facts = Vec::new();
        if jsv::yes(get(gadget, "board")) {
            facts.push(show(get(gadget, "board")));
        }
        if jsv::yes(get(gadget, "firmware")) {
            facts.push(format!("firmware {}", show(get(gadget, "firmware"))));
        }
        format!("{} is set up and online ({}).", show(get(gadget, "name")), facts.join(", "))
    });
    Ok(0)
}

fn gadgets_set(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Name the gadget (its name or id)."));
    }
    if context.flag("mute") && context.flag("unmute") {
        return Err(usage("Give --mute or --unmute, not both."));
    }
    let number = |context: &Context, name: &str| -> Result<Option<Value>> {
        let Some(text) = context.opt(name) else { return Ok(None) };
        let value = js::parse_number(text);
        if !(value.is_finite() && value.fract() == 0.0) {
            return Err(usage(format!("--{name} takes a whole number.")));
        }
        Ok(Some(bk_base::json::number(value)))
    };
    let mut patch = Map::new();
    if let Some(volume) = number(context, "volume")? {
        patch.insert("volume".into(), volume);
    }
    if let Some(mic) = context.opt("mic") {
        patch.insert("mic".into(), json!(mic));
    }
    if context.flag("mute") {
        patch.insert("mute".into(), json!(true));
    }
    if context.flag("unmute") {
        patch.insert("mute".into(), json!(false));
    }
    for (name, key) in [("brightness", "brightness"), ("dim-after", "dimAfter"), ("off-after", "offAfter")] {
        if let Some(value) = number(context, name)? {
            patch.insert(key.into(), value);
        }
    }
    if let Some(bot) = context.opt("bot") {
        patch.insert("bot".into(), json!(bot));
    }
    let gadget = json!(context.args[0]);
    let shown = if patch.is_empty() { context.call("gadgets.get", [gadget])? } else { context.call("gadgets.set", [gadget, Value::Object(patch)])? };
    context.print_with(&shown, gadget_lines);
    Ok(0)
}

fn gadgets_wifi(context: &mut Context) -> Result<i32> {
    let add = context.opt("add").map(str::to_owned);
    let forget = context.opt("forget").map(str::to_owned);
    if context.args.len() != 1 || add.is_none() == forget.is_none() {
        return Err(usage("Name the gadget, and give --add or --forget."));
    }
    let change = match (&add, &forget) {
        (Some(ssid), _) => {
            let password = secret(context, &format!("Password for {ssid} (empty for an open network)")).unwrap_or_default();
            json!({"add": {"ssid": ssid, "password": password}})
        }
        (None, Some(network)) => json!({"forget": network}),
        (None, None) => Value::Null,
    };
    let gadget = context.call("gadgets.wifi", [json!(context.args[0]), change])?;
    context.print_with(&gadget, |gadget| match (&add, &forget) {
        (Some(network), _) => format!("{} will add {network} when it next looks.", show(get(gadget, "name"))),
        (None, network) => format!("{} will forget {} when it next looks.", show(get(gadget, "name")), network.clone().unwrap_or_default()),
    });
    Ok(0)
}

fn gadgets_restart(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Name the gadget (its name or id)."));
    }
    let gadget = context.call("gadgets.restart", [json!(context.args[0])])?;
    context.print_with(&gadget, |gadget| format!("{} restarts when it next looks.", show(get(gadget, "name"))));
    Ok(0)
}

fn relay_status(context: &mut Context) -> Result<i32> {
    let relay = context.call("relay.status", [])?;
    context.print_with(&relay, |relay| {
        let url = show(get(relay, "url"));
        let state = if !jsv::yes(get(relay, "enabled")) {
            "off.".to_owned()
        } else if jsv::yes(get(relay, "connected")) {
            format!("on and connected ({url}).")
        } else if get(relay, "problem") == Some(&json!("taken")) {
            "on, and not connected: another computer holds this host's place. Run `botkins relay reset`.".to_owned()
        } else {
            format!("on, and not connected yet ({url}).")
        };
        format!("The relay is {state}")
    });
    Ok(0)
}

fn relay_on(context: &mut Context) -> Result<i32> {
    let result = context.call("relay.set", [json!(true)])?;
    context.print(&result, "The relay is on. Phones learn of it the next time they connect on this network.");
    Ok(0)
}

fn relay_off(context: &mut Context) -> Result<i32> {
    let result = context.call("relay.set", [json!(false)])?;
    context.print(&result, "The relay is off. Phones reach this host on its own network only.");
    Ok(0)
}

fn relay_reset(context: &mut Context) -> Result<i32> {
    if !confirm(context, "Take a new place on the relay? Phones that are away find this host again once they have been on its network.")? {
        return Ok(Exit::FAILED);
    }
    let result = context.call("relay.reset", [])?;
    context.print(&result, "This host has a new place on the relay.");
    Ok(0)
}
