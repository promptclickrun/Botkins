//! The commands of `desktop/cli/commands/sharing.mjs`.

use crate::args::Opt;
use crate::tree::Node;
use crate::{
    context::Context,
    input::confirm,
    jsv::{self, field, get, items, show, yes},
    output::{CliError, Exit, Result, table, usage},
};
use bk_base::{Map, Value, json};

/// The commands of `cli/commands/sharing.mjs`.
pub fn commands() -> Vec<(&'static str, Node)> {
    vec![
        ("sharing", Node::group("Who can open a space: people, all members, or anyone with a link. Your order of spaces, and Notify me", vec![
                ("list", Node::leaf("List the spaces, in your order, with who can open each", "botkins sharing list", sharing_list)),
                ("show", Node::leaf("Show one space: who can open it, whether it has a link, and your Notify me", "botkins sharing show <space>", sharing_show)
                    .details("It says whether the space has a link, and does not print the link. A link is shown once, when it is made.")),
                ("set", Node::leaf("Share a space with people you pick or with all members, or make it private", "botkins sharing set <space> (--private | --view <person>… [--edit <person>…] | --all-members [--can <view|edit>]) [--yes]", sharing_set)
                    .options(vec![Opt::flag("private", "Only its maker can open it"), Opt::many("view", "person", "A member who can look at it (name or id). Give it for each person"), Opt::many("edit", "person", "A member who can look at it and change it (name or id). Give it for each person"), Opt::flag("all-members", "Every member can open it. This needs a yes"), Opt::text("can", "view|edit", "With --all-members: what members can do (view, or edit). Without it a space keeps what it had, and a new one is view"), Opt::flag("yes", "Do not ask first")])
                    .details("Give one of --private, --view and --edit, or --all-members. With --view and --edit you name every person who can open the space: the list replaces the one it had. A person is a member's name or id, and the owner can be named too. The maker needs no mention. A member whose role cannot open spaces is refused by the app. A space that was shared by link and gets one of these levels loses its link: the link stops working.\n--all-members shows the space and who it opens to first, and asks; with no terminal it needs --yes. --view and --edit ask too when they add a person who cannot open the space now, or give a person more to do (view to edit): the block says who is added and who gets more. A list that only takes people away, or gives them less, asks nothing. The block is printed on standard error with --yes and with --json too. --private asks nothing. To make a link, use `botkins sharing link`.")
                    .arguments(json!([{"name":"space","required":true}]))),
                ("link", Node::leaf("Make a link that opens a copy of a space for anyone, and print it", "botkins sharing link <space> [--new | --off] [--yes]", sharing_link)
                    .options(vec![Opt::flag("new", "Make another link: the old one stops working"), Opt::flag("off", "Revoke the link. A standalone app keeps its Team access"), Opt::flag("yes", "Do not ask first")])
                    .details("Anyone with the link can see a read-only copy on the relay without signing in. Turn on the relay with `botkins relay on`. The command prints a new link only once, on standard output. --new replaces the existing link. --off revokes the link. A standalone app keeps its Team access; a legacy page becomes private. Creating or replacing a link and revoking an app link require confirmation. Use --yes without a terminal. The log names the space, never the link.")
                    .arguments(json!([{"name":"space","required":true}]))),
                ("links", Node::leaf("Turn the team's switch \"Members may share by link\" on or off", "botkins sharing links [<on|off>] [--yes]", sharing_links)
                    .options(vec![Opt::flag("yes", "Do not ask first")])
                    .details("On: a member whose role can change spaces can make a link for a space that the member made. Anyone with such a link can see everything on that space, with no sign-in. On shows this first and asks; with no terminal it needs --yes. The block is printed on standard error with --yes and with --json too. Off asks nothing: members cannot make new links, and the links that exist stay as they are. Take one away with `botkins sharing link <space> --off`. The owner can make links with the switch off. With no word it shows the switch, when the phone link says what it is; an older link does not, and then the command says that it is not known.")
                    .arguments(json!([{"name":"state","required":false}]))),
                ("order", Node::leaf("Put spaces first, in the order you give. The rest follow", "botkins sharing order <space>…", sharing_order)
                    .details("This is your own order, as the Share list of the window and the phone shows it: pinned spaces first, then the others. The spaces you name come first, in your order; the spaces you leave out follow in the order they had. Pins stay as they are and follow the new order.")
                    .arguments(json!([{"name":"space","required":true,"many":true}]))),
                ("pin", Node::leaf("Pin a space, after the ones that are pinned", "botkins sharing pin <space>", sharing_pin)),
                ("unpin", Node::leaf("Take a space's pin away", "botkins sharing unpin <space>", sharing_unpin)),
                ("notify", Node::leaf("Say when you are told of a change in a space, or show it", "botkins sharing notify <space> [<off|daily|all>]", sharing_notify)
                    .details("off: never. daily: once a day, in the morning. all: at every change (at most once in 10 minutes for each space). Without a choice it shows the one the space has. It is your own choice, as the owner. Nothing is sent about your own change, or while you look at the space in the window.")
                    .arguments(json!([{"name":"space","required":true},{"name":"when","required":false}]))),
            ])
                .details("A space is private until its maker shares it. It is shared with people that the maker picks, with all members, or with anyone who has a link. A space is its name or its id (`botkins sharing list`). This is the owner's own view: it lists every space of this computer, the spaces of members too.\nA link opens a copy of the space for anyone, with no sign-in. It is a secret that is made to be handed on. `botkins sharing link` prints it when it makes the link, and no other command does. A link, a space shared with all members, picked people that add someone or give a person more to do, and the team's switch for links each make a space visible to more people: each shows what it opens, and to whom, and asks first; with no terminal it needs --yes.")),
    ]
}

const NAME_THE_SPACE: &str = "Name the space (its name or id; see `botkins sharing list`).";

fn said(value: &Value, key: &str) -> String {
    jsv::safe(get(value, key))
}

fn value_of(value: &Value, key: &str) -> Value {
    get(value, key).cloned().unwrap_or(Value::Null)
}

fn is(value: &Value, key: &str, word: &str) -> bool {
    get(value, key).and_then(Value::as_str) == Some(word)
}

fn one(context: &Context, what: &str) -> Result<String> {
    if context.args.len() != 1 {
        return Err(usage(what));
    }
    Ok(context.args[0].clone())
}

// ── How a space is shown ──

/// The words for a "Notify me" choice; anything else as it came.
fn notify_word(space: &Value) -> String {
    match get(space, "notify").and_then(Value::as_str) {
        Some("off") => "Off".to_owned(),
        Some("daily") => "Once a day".to_owned(),
        Some("all") => "Every change".to_owned(),
        _ => show(get(space, "notify")),
    }
}

/// The people picked for a space, as the apps write them: "Maya", "Maya and Dev", "Maya, Dev and 2 more".
fn people_names(people: &[Value]) -> String {
    let names: Vec<String> = people.iter().map(|one| said(one, "name")).collect();
    match names.as_slice() {
        [] => "nobody yet".to_owned(),
        [first] => first.clone(),
        [first, second] => format!("{first} and {second}"),
        [first, second, rest @ ..] => format!("{first}, {second} and {} more", rest.len()),
    }
}

/// The name of who made a space, when the answer has one.
fn maker(space: &Value) -> Option<String> {
    let name = field(get(space, "by"), "name");
    yes(name).then(|| jsv::safe(name))
}

fn who(space: &Value) -> String {
    match get(space, "access").and_then(Value::as_str) {
        Some("members") => format!("Members picked: {}", people_names(items(get(space, "people")))),
        Some("team") => "All members".to_owned(),
        Some("link") => "Anyone with the link".to_owned(),
        _ if yes(get(space, "mine")) => "Only you".to_owned(),
        _ => format!("Only {}", maker(space).unwrap_or_else(|| "its maker".to_owned())),
    }
}

fn edits(value: &Value, key: &str) -> &'static str {
    if is(value, key, "edit") { "look at it and change it." } else { "only look at it." }
}

fn space_text(space: &Value) -> String {
    let by = if yes(get(space, "mine")) { "you".to_owned() } else { maker(space).unwrap_or_else(|| "the owner".to_owned()) };
    let mut all = vec![format!("{}   {}", said(space, "name"), show(get(space, "id"))), format!("Made by: {by}."), format!("Who can open it: {}.", who(space))];
    if is(space, "access", "members") {
        all.extend(
            items(get(space, "people"))
                .iter()
                .map(|one| format!("  {}: can {}", said(one, "name"), if is(one, "can", "edit") { "change it" } else { "only look at it" })),
        );
    }
    if is(space, "access", "team") {
        all.push(format!("Members can {}", edits(space, "teamCan")));
    }
    if is(space, "access", "link") {
        all.push(format!(
            "They can see everything on it. They can't change it. Members who open the space itself can {}",
            if is(space, "teamCan", "edit") { "change it." } else { "only look at it." }
        ));
        all.push(match get(space, "linkState").and_then(Value::as_str) {
            Some("off") => "Links are off while the relay is off.".to_owned(),
            Some("leaving") => "An earlier link is being taken back.".to_owned(),
            _ => format!(
                "The link is not shown here. A link is shown once, when it is made. `botkins sharing link {} --new` makes a new one.",
                show(get(space, "id"))
            ),
        });
    }
    let changed = if yes(get(space, "changed")) { format!(", {} changed since you opened it", show(get(space, "changed"))) } else { String::new() };
    all.push(format!(
        "Notify me: {}. Pinned: {}. Panels: {}{changed}.",
        notify_word(space),
        if yes(get(space, "pinned")) { "yes" } else { "no" },
        show(get(space, "panels"))
    ));
    let here = items(get(space, "here"));
    if !here.is_empty() {
        all.push(format!("Looking at it now: {}.", here.iter().map(|one| said(one, "name")).collect::<Vec<_>>().join(", ")));
    }
    all.join("\n")
}

fn pinned(space: &Value) -> String {
    if yes(get(space, "pinned")) { "yes".to_owned() } else { String::new() }
}

fn sharing_list(context: &mut Context) -> Result<i32> {
    let list = context.call("sharing.list", [])?;
    context.print_with(&list, |list| {
        let spaces = items(Some(list));
        if spaces.is_empty() {
            return "No spaces yet.".to_owned();
        }
        let rows: Vec<Vec<String>> =
            spaces.iter().map(|space| vec![said(space, "name"), who(space), notify_word(space), pinned(space), jsv::cell(get(space, "id"))]).collect();
        table(&["NAME", "WHO CAN OPEN", "NOTIFY", "PINNED", "ID"], &rows)
    });
    Ok(Exit::OK)
}

fn sharing_show(context: &mut Context) -> Result<i32> {
    let reference = one(context, NAME_THE_SPACE)?;
    let space = context.call("sharing.get", [json!(reference)])?;
    context.print_with(&space, space_text);
    Ok(Exit::OK)
}

fn people(context: &Context, option: &str, can: &str) -> Vec<Value> {
    context.options.many(option).iter().map(|person| json!({"person": person, "can": can})).collect()
}

fn sharing_set(context: &mut Context) -> Result<i32> {
    let reference = one(context, NAME_THE_SPACE)?;
    let private = context.flag("private");
    let all_members = context.flag("all-members");
    let named = !context.options.many("view").is_empty() || !context.options.many("edit").is_empty();
    if [private, all_members, named].iter().filter(|picked| **picked).count() != 1 {
        return Err(usage("Give one of --private, --view or --edit, or --all-members."));
    }
    let can = context.opt("can").map(str::to_owned);
    if can.is_some() && !all_members {
        return Err(usage("--can goes with --all-members. For people, use --view and --edit."));
    }
    let found = context.call("sharing.get", [json!(reference)])?;
    let mut options = Map::new();
    if private {
        options.insert("access".to_owned(), json!("private"));
    } else if all_members {
        options.insert("access".to_owned(), json!("team"));
        if let Some(can) = &can {
            options.insert("can".to_owned(), json!(can));
        }
        let edit = match &can {
            Some(can) => can == "edit",
            None => is(&found, "teamCan", "edit"),
        };
        context.err(
            &[
                format!("This shares the space {} with all members.", said(&found, "name")),
                format!("Now: {}.", who(&found)),
                format!(
                    "Every member whose role can open spaces will be able to open it, and {}",
                    if edit { "look at it and change it." } else { "look at it. They will not be able to change it." }
                ),
            ]
            .join("\n"),
        );
        if !confirm(context, "Share the space with all members?")? {
            return Ok(Exit::FAILED);
        }
        options.insert("agreed".to_owned(), json!(true));
    } else {
        options.insert("access".to_owned(), json!("members"));
        let mut picked = people(context, "view", "view");
        picked.extend(people(context, "edit", "edit"));
        options.insert("people".to_owned(), Value::Array(picked));
        // The service works out who is new, and who gets more, compared with the space as it is now.
        let preview = context.call("sharing.preview", [value_of(&found, "id"), Value::Object(options.clone())])?;
        if yes(get(&preview, "widens")) {
            let mut all = vec![format!("This shares the space {} with more people.", said(&found, "name")), format!("Now: {}.", who(&found))];
            let added = items(get(&preview, "added"));
            if !added.is_empty() {
                let names: Vec<String> = added
                    .iter()
                    .map(|one| format!("{} (can {})", said(one, "name"), if is(one, "can", "edit") { "look at it and change it" } else { "only look at it" }))
                    .collect();
                all.push(format!("Added: {}.", names.join(", ")));
            }
            let more = items(get(&preview, "more"));
            if !more.is_empty() {
                let names: Vec<String> = more.iter().map(|one| format!("{} (can change it, and could only look at it)", said(one, "name"))).collect();
                all.push(format!("Gets more: {}.", names.join(", ")));
            }
            context.err(&all.join("\n"));
            if !confirm(context, "Share the space with these people?")? {
                return Ok(Exit::FAILED);
            }
            options.insert("agreed".to_owned(), json!(true));
        }
    }
    let done = context.call("sharing.set", [value_of(&found, "id"), Value::Object(options)])?;
    let linked = is(&found, "access", "link");
    context.print_with(&done, |space| {
        let taken = if linked { " Its link is taken back: it stops working." } else { "" };
        format!("The space {} is shared like this now. Who can open it: {}.{taken}", said(space, "name"), who(space))
    });
    Ok(Exit::OK)
}

fn sharing_link(context: &mut Context) -> Result<i32> {
    let reference = one(context, NAME_THE_SPACE)?;
    let new = context.flag("new");
    let off = context.flag("off");
    if new && off {
        return Err(usage("Give --new or --off, not both."));
    }
    let found = context.call("sharing.get", [json!(reference)])?;
    let id = value_of(&found, "id");
    if off {
        if yes(get(&found, "standalone")) && yes(get(&found, "external")) {
            if !confirm(context, "Revoke this link and keep Team access?")? {
                return Ok(Exit::FAILED);
            }
            let done = context.call("sharing.link", [id, json!({"off": true, "agreed": true})])?;
            context.print_with(&done, |space| format!("Revoked the link for {}. Team access is unchanged.", said(space, "name")));
            return Ok(Exit::OK);
        }
        if !is(&found, "access", "link") {
            return Err(CliError::new(format!("The space {} is not shared by link. Who can open it: {}.", said(&found, "name"), who(&found))));
        }
        let done = context.call("sharing.set", [id, json!({"access": "private"})])?;
        context.print_with(&done, |space| format!("The space {} is private now. Its link is taken back: it stops working.", said(space, "name")));
        return Ok(Exit::OK);
    }
    let making = !is(&found, "access", "link") && !yes(get(&found, "external"));
    let another = !making && new;
    let mut options = Map::new();
    if making || another {
        let which = if making { "This makes a link for the space " } else { "This makes a new link for the space " };
        context.err(
            &[
                format!("{which}{}.{}", said(&found, "name"), if making { "" } else { " The old link stops working." }),
                "Anyone with the link can see everything on this space. They can't change it.".to_owned(),
                "They need no sign-in, and they do not need to be on your team. Everything a panel says is public: its text, its page and its data. Notes and chats are not. A copy of the space is put on the relay and kept up to date.".to_owned(),
                format!(
                    "The link is a secret that is made to be handed on. Give it only to people who may see this space. To take it back: `botkins sharing link {} --off`.",
                    show(get(&found, "id"))
                ),
            ]
            .join("\n"),
        );
        if !confirm(context, if making { "Make the link?" } else { "Make a new link?" })? {
            return Ok(Exit::FAILED);
        }
        options.insert("agreed".to_owned(), json!(true));
    }
    if another {
        options.insert("new".to_owned(), json!(true));
    }
    let done = context.call("sharing.link", [id, Value::Object(options)])?;
    if get(&done, "link") == Some(&Value::Null) {
        // Nothing was made, so there is no link to print. The words go to standard error: standard output is for the link alone.
        if context.json {
            context.print(&done, "");
        } else {
            context.err(&format!(
                "The space {} has a link already. A link is shown only when it is made. Make a new link with --new (the old one then stops working), or copy the link in the app's window.",
                said(&done, "name")
            ));
        }
        return Ok(Exit::OK);
    }
    context.print_with(&done, |answer| jsv::cell(get(answer, "link")));
    Ok(Exit::OK)
}

fn sharing_links(context: &mut Context) -> Result<i32> {
    if context.args.len() > 1 {
        return Err(usage("Give on or off, or no word to see the switch."));
    }
    let Some(state) = context.args.first().cloned() else {
        // The link's answer for the team may have no field for this switch (an older link): then it is not known.
        let now = context.call("sharing.getLinks", [])?;
        context.print_with(&now, |answer| {
            match get(answer, "on") {
                Some(Value::Bool(true)) => "Members may share by link.",
                Some(Value::Bool(false)) => "Members may not share by link.",
                _ => "This copy of Botkins cannot say what the switch is now. Its phone link does not tell. Set it with `botkins sharing links on` or `off`.",
            }
            .to_owned()
        });
        return Ok(Exit::OK);
    };
    if state != "on" && state != "off" {
        return Err(usage("Give on or off, or no word to see the switch."));
    }
    let mut options = Map::new();
    if state == "on" {
        context.err(
            "This lets members share by link.\nA member whose role can change spaces will be able to make a link for a space that the member made, with no question to you. Anyone with such a link can see everything on that space. They can't change it.",
        );
        if !confirm(context, "Let members share by link?")? {
            return Ok(Exit::FAILED);
        }
        options.insert("agreed".to_owned(), json!(true));
    }
    let done = context.call("sharing.setLinks", [json!(state == "on"), Value::Object(options)])?;
    context.print_with(&done, |answer| {
        if yes(get(answer, "on")) { "Members may share by link now." } else { "Members may not make new links now. The links that exist stay as they are." }
            .to_owned()
    });
    Ok(Exit::OK)
}

fn sharing_order(context: &mut Context) -> Result<i32> {
    if context.args.is_empty() {
        return Err(usage(NAME_THE_SPACE));
    }
    let list = context.call("sharing.order", [json!(context.args)])?;
    context.print_with(&list, |list| {
        let rows: Vec<Vec<String>> = items(Some(list)).iter().map(|space| vec![said(space, "name"), pinned(space), jsv::cell(get(space, "id"))]).collect();
        table(&["NAME", "PINNED", "ID"], &rows)
    });
    Ok(Exit::OK)
}

fn pin(context: &mut Context, on: bool) -> Result<i32> {
    let reference = one(context, NAME_THE_SPACE)?;
    let space = context.call("sharing.pin", [json!(reference), json!(on)])?;
    context.print_with(&space, |space| {
        let name = said(space, "name");
        if on { format!("Pinned the space {name}.") } else { format!("The space {name} is not pinned now.") }
    });
    Ok(Exit::OK)
}

fn sharing_pin(context: &mut Context) -> Result<i32> {
    pin(context, true)
}

fn sharing_unpin(context: &mut Context) -> Result<i32> {
    pin(context, false)
}

fn sharing_notify(context: &mut Context) -> Result<i32> {
    if !(1..=2).contains(&context.args.len()) {
        return Err(usage(NAME_THE_SPACE));
    }
    let reference = context.args[0].clone();
    let Some(when) = context.args.get(1).cloned() else {
        let space = context.call("sharing.get", [json!(reference)])?;
        context.print_with(&space, |space| format!("Notify me for {}: {}.", said(space, "name"), notify_word(space)));
        return Ok(Exit::OK);
    };
    if !["off", "daily", "all"].contains(&when.as_str()) {
        return Err(usage("Say off, daily or all."));
    }
    let space = context.call("sharing.notify", [json!(reference), json!(when)])?;
    context.print_with(&space, |space| format!("Notify me for {} is now: {}.", said(space, "name"), notify_word(space)));
    Ok(Exit::OK)
}
