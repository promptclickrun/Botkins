//! The commands of `desktop/cli/commands/images.mjs`.

use crate::args::Opt;
use crate::tree::Node;
use crate::{
    context::Context,
    input::{confirm, secret},
    jsv::{self, field, get, items, show, yes},
    output::{Exit, Result, pad_end, usage},
    shared::safe,
};
use bk_base::{Map, Value, js, json};

/// The commands of `cli/commands/images.mjs`.
pub fn commands() -> Vec<(&'static str, Node)> {
    vec![
        ("images", Node::group("Image generation: which provider makes pictures, its key, and a test picture", vec![
                ("show", Node::leaf("Show which provider makes pictures and what each one still needs", "botkins images show [--refresh]", images_show)
                    .options(vec![Opt::flag("refresh", "Ask Codex again whether it is signed in")])),
                ("set", Node::leaf("Choose the provider, its model, the default shape or a server's address", "botkins images set [--provider <provider>|none] [--aspect <shape>] [--model <provider>=<model>] [--server <provider>=<url>] [--azure-route auto|images|mai] [--yes]", images_set)
                    .options(vec![Opt::text("provider", "provider", "Who makes pictures: openai, chatgpt, foundry, gemini, fal, compatible, a1111, comfyui, or none"), Opt::text("aspect", "shape", "The default shape: 1:1, 3:2, 2:3, 16:9, 9:16"), Opt::many("model", "provider=model", "A provider's model (for Azure Foundry, the deployment's name). An empty model clears it"), Opt::many("server", "provider=url", "The address of compatible, a1111, comfyui. An empty address clears it"), Opt::text("azure-route", "route", "How Azure deployments are called: auto, images (GPT Image and FLUX) or mai (MAI image models)"), Opt::flag("yes", "Do not ask first")])
                    .details("Only what you name changes. A server's key is for the address it was given for, so setting or changing an address removes the key saved for that server: the command asks first (--yes when there is no terminal), and `botkins images key compatible` gives the new one.")),
                ("key", Node::leaf("Save, replace or remove a provider's key", "botkins images key <provider> [--remove] [--yes]", images_key)
                    .options(vec![Opt::flag("remove", "Remove the saved key"), Opt::flag("yes", "Do not ask first")])
                    .details("The key is typed without being shown, or read from standard input (`echo \"$KEY\" | botkins images key openai`). It is never a word on the command line, never printed and never in the log: the log names the provider only. The providers: openai, gemini, fal, compatible. Azure Foundry's key is the Azure Foundry model provider's (`botkins providers login foundry`); the ChatGPT subscription has none.")
                    .arguments(json!([{"name":"provider","required":true}]))),
                ("test", Node::leaf("Make one test picture with the chosen provider and say how it went", "botkins images test", images_test)
                    .details("The picture is not saved and not printed (with --json its base64 is in the answer when it is small).")),
                ("retry", Node::leaf("Make a chat's picture again, in the same place (its Try again)", "botkins images retry <chat> <turn> <item>", images_retry)
                    .details("The chat's id, the turn's (run's) id and the picture item's id, as `botkins chats get --json` shows them under the run's `images`.")
                    .arguments(json!([{"name":"chat","required":true},{"name":"turn","required":true},{"name":"item","required":true}]))),
            ])
                .details("Bots make pictures with the generate_image tool, on the provider chosen here. Keys are kept in the credential vault and never shown. Azure Foundry uses the Azure Foundry model provider's endpoint and key; the ChatGPT subscription uses the Codex sign-in (`botkins providers login codex`).")),
    ]
}

const PROVIDERS: [&str; 8] = ["openai", "chatgpt", "foundry", "gemini", "fal", "compatible", "a1111", "comfyui"];
const KEYED: [&str; 4] = ["openai", "gemini", "fal", "compatible"];
const SERVERS: [&str; 3] = ["compatible", "a1111", "comfyui"];
const ASPECTS: [&str; 5] = ["1:1", "3:2", "2:3", "16:9", "9:16"];

fn status_text(status: &Value) -> String {
    let providers = items(get(status, "providers"));
    let chosen = if yes(get(status, "provider")) {
        let id = get(status, "provider");
        let name = providers.iter().find(|one| get(one, "id") == id).and_then(|one| get(one, "name")).filter(|name| !name.is_null());
        jsv::safe(name.or(id))
    } else {
        "nothing chosen".to_owned()
    };
    let not_ready = if yes(get(status, "ready")) { String::new() } else { format!(" (not ready: {})", safe(&jsv::show_or(get(status, "needs"), ""))) };
    let mut lines = vec![format!("Makes pictures: {chosen}{not_ready}"), format!("Default shape: {}", show(get(status, "aspect"))), String::new()];
    for one in providers {
        let mut facts = Vec::new();
        if yes(get(one, "model")) {
            facts.push(format!("model {}", jsv::safe(get(one, "model"))));
        }
        if let Some(server) = get(one, "server") {
            let address = [Some(server), get(one, "serverDefault")].into_iter().flatten().find(|value| yes(Some(value)));
            facts.push(format!("address {}", address.map_or_else(|| "none".to_owned(), |value| jsv::safe(Some(value)))));
        }
        if let Some(has) = get(one, "hasKey") {
            facts.push(if yes(Some(has)) { "key set" } else { "no key" }.to_owned());
        }
        let ready = if yes(get(one, "ready")) { "ready".to_owned() } else { format!("needs: {}", safe(&jsv::show_or(get(one, "needs"), ""))) };
        let facts = if facts.is_empty() { String::new() } else { format!("   {}", facts.join(", ")) };
        lines.push(format!("  {}{ready}{facts}", pad_end(&show(get(one, "id")), 11)));
    }
    lines.join("\n")
}

/// `--model openai=gpt-image-2` and `--server a1111=http://…`: a provider and a value ("" clears it).
fn pairs(values: &[String], allowed: &[&str], what: &str) -> Result<Map> {
    let mut all = Map::new();
    for value in values {
        let at = value.find('=').filter(|at| *at > 0);
        let id = at.map_or_else(String::new, |at| js::trim(&value[..at]).to_lowercase());
        let Some(at) = at.filter(|_| allowed.contains(&id.as_str())) else {
            return Err(usage(format!("--{what} is <provider>=<{what}>, for one of {}.", allowed.join(", "))));
        };
        let text = js::trim(&value[at + 1..]);
        all.insert(id, if text.is_empty() { Value::Null } else { json!(text) });
    }
    Ok(all)
}

fn many(context: &Context, name: &str) -> Vec<String> {
    context.options.many(name).iter().map(|value| (*value).to_owned()).collect()
}

fn images_show(context: &mut Context) -> Result<i32> {
    if !context.args.is_empty() {
        return Err(usage("`images show` takes no words."));
    }
    let status = context.call("images.get", [json!(context.flag("refresh"))])?;
    context.print_with(&status, status_text);
    Ok(Exit::OK)
}

fn images_set(context: &mut Context) -> Result<i32> {
    if !context.args.is_empty() {
        return Err(usage("`images set` takes options only. `botkins help images set` lists them."));
    }
    let mut patch = Map::new();
    if let Some(given) = context.opt("provider") {
        let word = js::trim(given).to_lowercase();
        if word != "none" && !PROVIDERS.contains(&word.as_str()) {
            return Err(usage(format!("--provider is one of {}, or none.", PROVIDERS.join(", "))));
        }
        patch.insert("provider".to_owned(), if word == "none" { Value::Null } else { json!(word) });
    }
    if let Some(aspect) = context.opt("aspect") {
        if !ASPECTS.contains(&aspect) {
            return Err(usage(format!("--aspect is one of {}.", ASPECTS.join(", "))));
        }
        patch.insert("aspect".to_owned(), json!(aspect));
    }
    let models = many(context, "model");
    if !models.is_empty() {
        let allowed: Vec<&str> = PROVIDERS.iter().copied().filter(|id| *id != "chatgpt").collect();
        patch.insert("models".to_owned(), Value::Object(pairs(&models, &allowed, "model")?));
    }
    let servers = many(context, "server");
    let mut keyed = Vec::new();
    if !servers.is_empty() {
        let all = pairs(&servers, &SERVERS, "server")?;
        keyed = all.keys().filter(|id| KEYED.contains(&id.as_str())).cloned().collect();
        patch.insert("servers".to_owned(), Value::Object(all));
    }
    if let Some(route) = context.opt("azure-route") {
        if !["auto", "images", "mai"].contains(&route) {
            return Err(usage("--azure-route is auto, images or mai."));
        }
        patch.insert("foundryRoute".to_owned(), json!(route));
    }
    if patch.is_empty() {
        return Err(usage("Say what to change. `botkins help images set` lists the options."));
    }
    let asked = patch.contains_key("servers");
    if !keyed.is_empty() && !confirm(context, &format!("Setting the address of {} removes the key saved for it. Go on?", keyed.join(", ")))? {
        return Ok(Exit::FAILED);
    }
    let mut args = vec![Value::Object(patch)];
    if asked {
        args.push(json!({"agreed": true}));
    }
    let status = context.call_with("images.set", args)?;
    context.print_with(&status, |status| format!("Saved.\n\n{}", status_text(status)));
    Ok(Exit::OK)
}

fn images_key(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage(format!("Name the provider: {}.", KEYED.join(", "))));
    }
    let id = js::trim(&context.args[0]).to_lowercase();
    if !KEYED.contains(&id.as_str()) {
        return Err(usage(format!("A key is for one of {}.", KEYED.join(", "))));
    }
    let status = context.call("images.get", [])?;
    let has =
        items(get(&status, "providers")).iter().find(|one| get(one, "id").and_then(Value::as_str) == Some(id.as_str())).and_then(|one| get(one, "hasKey"))
            == Some(&Value::Bool(true));
    let mut key = Value::Null;
    if context.flag("remove") {
        if !has {
            context.print(&json!({"provider": id, "hasKey": false}), format!("There is no {id} key to remove."));
            return Ok(Exit::OK);
        }
        if !confirm(context, &format!("Remove the {id} key?"))? {
            return Ok(Exit::FAILED);
        }
    } else {
        if has && !confirm(context, &format!("Replace the {id} key?"))? {
            return Ok(Exit::FAILED);
        }
        key = json!(secret(context, &format!("The {id} key (not shown): "))?);
    }
    let mut args = vec![json!(id), key];
    if has {
        args.push(json!({"agreed": true}));
    }
    let done = context.call_with("images.key", args)?;
    context.print_with(&done, |now| if yes(get(now, "hasKey")) { format!("Saved the {id} key.") } else { format!("Removed the {id} key.") });
    Ok(Exit::OK)
}

fn images_test(context: &mut Context) -> Result<i32> {
    if !context.args.is_empty() {
        return Err(usage("`images test` takes no words."));
    }
    let result = context.call("images.test", [])?;
    context.print_with(&result, |result| {
        if !yes(get(result, "ok")) {
            let failure = get(result, "failure");
            let detail = field(failure, "detail");
            let said = if yes(detail) { format!("\nThe provider said: {}", jsv::safe(detail)) } else { String::new() };
            return format!("It didn't work: {}{said}", jsv::safe(field(failure, "message")));
        }
        let model = if yes(get(result, "model")) { format!(" ({})", jsv::safe(get(result, "model"))) } else { String::new() };
        let seconds = js::number(js::round(jsv::number(get(result, "ms")) / 100.0) / 10.0);
        let image = get(result, "image");
        let size = if yes(field(image, "width")) { format!(", {}×{}", show(field(image, "width")), show(field(image, "height"))) } else { String::new() };
        format!("Made a test picture with {}{model} in {seconds} s{size}.", jsv::safe(get(result, "provider")))
    });
    Ok(if yes(get(&result, "ok")) { Exit::OK } else { Exit::FAILED })
}

fn images_retry(context: &mut Context) -> Result<i32> {
    if context.args.len() != 3 {
        return Err(usage("Give the chat, the turn and the picture's item."));
    }
    let args: Vec<Value> = context.args.iter().map(|word| json!(word)).collect();
    let done = context.call_with("images.retry", args)?;
    context.print(&done, "Making it again.");
    Ok(Exit::OK)
}
