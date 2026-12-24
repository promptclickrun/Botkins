//! The commands of `desktop/cli/commands/voice.mjs`.

use crate::args::Opt;
use crate::tree::Node;
use crate::{
    context::Context,
    input::{confirm, secret},
    jsv::{self, at, field, get, items, join, safe, show},
    output::{Exit, Result, pad_end, usage},
    text::shown_text,
};
use bk_base::{Map, Value, js, json};

/// The commands of `cli/commands/voice.mjs`.
pub fn commands() -> Vec<(&'static str, Node)> {
    vec![
        ("voice", Node::group("Choose the voices for speech to text, text to speech and live voice, and save a provider's key", vec![
                ("show", Node::leaf("Show the voice choices, and which providers have a key", "botkins voice show", voice_show)
                    .details("A key is never shown: only whether one is saved.")),
                ("options", Node::leaf("List the models and voices that a provider offers", "botkins voice options <kind> <provider>", voice_options)
                    .details("The kind is stt (speech to text), tts (text to speech) or live (live voice). The providers: stt device, openai, azure, elevenlabs, custom, local; tts device, openai, azure, elevenlabs, gemini, custom, local; live codex, openai, azure, gemini, elevenlabs.\nSome lists are built in and no request is made. For the others this computer asks the provider, with the key that is saved for it (save one with `botkins voice key`):\n  elevenlabs   its voices (and, for tts, its models), at api.elevenlabs.io\n  azure        its voices and models, for an Azure Speech setup: at the endpoint or region saved in the app's window\n  custom       its models and voices, at the server address saved in the app's window\n  live codex   the voices of the Codex program on this computer\nYou cannot choose the address. It is the one saved in the app's window.")
                    .arguments(json!([{"name":"kind","required":true},{"name":"provider","required":true}]))),
                ("set", Node::leaf("Change the voice choices", "botkins voice set [--stt <provider>] [--stt-model <model>] [--stt-language <code>] [--tts <provider>] [--tts-model <model>] [--tts-voice <voice>] [--tts-speed <0.5-2>] [--tts-auto <on|off>] [--live <provider>] [--live-model <model>] [--live-voice <voice>] [<provider> --address <url>] [--yes]", voice_set)
                    .options(vec![Opt::text("stt", "provider", "Speech to text: device, openai, azure, elevenlabs, custom, local"), Opt::text("stt-model", "model", "The speech to text model. \"\" clears it"), Opt::text("stt-language", "code", "The language, such as en or de. \"\" clears it"), Opt::text("tts", "provider", "Text to speech: device, openai, azure, elevenlabs, gemini, custom, local"), Opt::text("tts-model", "model", "The text to speech model. \"\" clears it"), Opt::text("tts-voice", "voice", "The voice. \"\" clears it"), Opt::text("tts-speed", "0.5-2", "How fast it speaks, from 0.5 to 2"), Opt::text("tts-auto", "on|off", "Read every reply aloud"), Opt::text("live", "provider", "Live voice: codex, openai, azure, gemini, elevenlabs, or none"), Opt::text("live-model", "model", "The realtime model ID or Azure deployment name. \"\" clears it"), Opt::text("live-voice", "voice", "The live voice. \"\" clears it"), Opt::text("address", "url", "Set the web address of openai, azure (its endpoint) or custom. \"\" takes it away"), Opt::flag("yes", "Do not ask first")])
                    .details("Only what you name changes. Choosing another provider drops the old model and voice. Live models in `voice options` are suggestions. On Azure, enter the deployment name.\n\nA provider's address: `botkins voice set openai --address https://example.com/v1`. A key is for the address that it was given for, so the key that is saved for the provider is removed when its address is set, changed or taken away. The command shows that first and asks (--yes when there is no terminal; it is printed on standard error with --yes and --json too). It sets the address, and then asks for the key for the new address, typed without being shown, or read from standard input. With no terminal and no key on standard input, the address is set, the provider has no key, and `botkins voice key <provider>` gives one. An address is set on its own: not with the other options.")
                    .arguments(json!([{"name":"provider","required":false}]))),
                ("key", Node::leaf("Save, replace or remove a provider's key", "botkins voice key <provider> [--remove] [--yes]", voice_key)
                    .options(vec![Opt::flag("remove", "Remove the saved key"), Opt::flag("yes", "Do not ask first")])
                    .details("The key is typed without being shown, or read from standard input (`echo \"$KEY\" | botkins voice key openai`). It is never a word on the command line, never printed and never in the log: the log names the provider only. The providers: openai, azure, elevenlabs, gemini, custom. Replacing or removing a saved key needs your yes (--yes when there is no terminal).")
                    .arguments(json!([{"name":"provider","required":true}]))),
                ("models", Node::group("List, install and remove the speech models that run on this computer", vec![
                    ("list", Node::leaf("List the local speech models, their size and license, and whether each is installed", "botkins voice models list", voice_models_list)),
                    ("install", Node::leaf("Download and install a local speech model (resumes a download that stopped)", "botkins voice models install <model>", voice_models_install)
                        .details("Every file is checked against the size and SHA-256 pinned in the app before the model is put in place. The command waits and shows the progress.")
                        .arguments(json!([{"name":"model","required":true}]))),
                    ("cancel", Node::leaf("Stop a model's download. What was fetched is kept, so installing again resumes it", "botkins voice models cancel <model>", voice_models_cancel)
                        .arguments(json!([{"name":"model","required":true}]))),
                    ("remove", Node::leaf("Delete a local speech model's files", "botkins voice models remove <model> [--yes]", voice_models_remove)
                        .options(vec![Opt::flag("yes", "Do not ask first")])
                        .arguments(json!([{"name":"model","required":true}]))),
                ])),
            ])),
    ]
}

// (The service's own list of what is checked is `VOICE_PROVIDERS`; a test keeps them the same.)
const STT: [&str; 6] = ["device", "openai", "azure", "elevenlabs", "custom", "local"];
const TTS: [&str; 7] = ["device", "openai", "azure", "elevenlabs", "gemini", "custom", "local"];
const LIVE: [&str; 5] = ["codex", "openai", "azure", "gemini", "elevenlabs"];
const KEY: [&str; 5] = ["openai", "azure", "elevenlabs", "gemini", "custom"];

fn kinds(section: &str) -> &'static [&'static str] {
    match section {
        "stt" => &STT,
        "tts" => &TTS,
        "live" => &LIVE,
        _ => &KEY,
    }
}

fn provider_name(provider: &str) -> Option<&'static str> {
    Some(match provider {
        "openai" => "OpenAI",
        "azure" => "Azure",
        "elevenlabs" => "ElevenLabs",
        "gemini" => "Gemini",
        "custom" => "Custom server",
        "local" => "Local",
        "codex" => "Codex",
        "device" => "This computer",
        _ => return None,
    })
}

/// The providers that have a web address, and what each calls it.
const ADDRESS_PROVIDERS: [&str; 3] = ["openai", "azure", "custom"];

fn address_field(provider: &str) -> &'static str {
    if provider == "azure" { "endpoint" } else { "baseUrl" }
}

/// The options that choose something, in the order the options of `voice set` are listed.
const SECTION_OPTIONS: [&str; 11] =
    ["stt", "stt-model", "stt-language", "tts", "tts-model", "tts-voice", "tts-speed", "tts-auto", "live", "live-model", "live-voice"];

fn one(context: &Context, what: &str) -> Result<String> {
    if context.args.len() != 1 {
        return Err(usage(what));
    }
    Ok(context.args[0].clone())
}

fn part(label: &str, value: Option<&Value>) -> Option<String> {
    match value {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) if text.is_empty() => None,
        Some(value) => Some(format!("{label} {}", shown_text(&js::string(value)))),
    }
}

fn voice_text(voice: &Value) -> String {
    let choice = |section: Option<&Value>, extra: Vec<Option<String>>| -> String {
        let provider = field(section, "provider");
        if !jsv::yes(provider) {
            return "not chosen".to_owned();
        }
        let name = match provider.and_then(Value::as_str).and_then(provider_name) {
            Some(name) => name.to_owned(),
            None => safe(provider),
        };
        let mut words = vec![name];
        words.extend(part("model", field(section, "model")));
        words.extend(extra.into_iter().flatten());
        words.join(", ")
    };
    let (stt, tts, live) = (get(voice, "stt"), get(voice, "tts"), get(voice, "live"));
    let mut lines = vec![
        format!("Speech to text: {}", choice(stt, vec![part("language", field(stt, "language"))])),
        format!(
            "Text to speech: {}",
            choice(
                tts,
                vec![
                    part("voice", field(tts, "voice")),
                    part("speed", field(tts, "speed")),
                    Some(format!("replies read aloud {}", if jsv::yes(field(tts, "auto")) { "on" } else { "off" }))
                ]
            )
        ),
        format!("Live voice: {}", choice(live, vec![part("voice", field(live, "voice"))])),
        String::new(),
        "Keys (a key is never shown):".to_owned(),
    ];
    for name in KEY {
        let held = at(voice, &["providers", name]);
        let has_key = jsv::yes(field(held, "hasKey"));
        let more: Vec<String> = held
            .and_then(Value::as_object)
            .map(|fields| {
                fields.iter().filter(|(key, _)| key.as_str() != "hasKey").map(|(key, value)| format!("{key} {}", shown_text(&js::string(value)))).collect()
            })
            .unwrap_or_default();
        lines.push(format!(
            "  {}{}{}",
            pad_end(provider_name(name).unwrap_or(name), 14),
            if has_key { "key set" } else { "no key" },
            if more.is_empty() { String::new() } else { format!("   {}", more.join(", ")) }
        ));
    }
    if get(voice, "ready") == Some(&json!(false)) {
        lines.push(String::new());
        lines.push(format!(
            "Not ready: {}",
            shown_text(&match get(voice, "problem") {
                None | Some(Value::Null) => String::new(),
                Some(problem) => js::string(problem),
            })
        ));
    }
    lines.join("\n")
}

/// The choices that were given, in the form `voice.set` takes.
fn voice_patch(context: &Context) -> Result<Map> {
    let mut patch = Map::new();
    for option in context.options.keys() {
        if !SECTION_OPTIONS.contains(&option) {
            continue;
        }
        let value = context.opt(option).unwrap_or_default();
        let (section, field) = option.split_once('-').unwrap_or((option, "provider"));
        let chosen = if field == "speed" {
            let speed = js::parse_number(value);
            if js::trim(value).is_empty() || !speed.is_finite() {
                return Err(usage("--tts-speed is a number from 0.5 to 2."));
            }
            bk_base::json::number(speed)
        } else if field == "auto" {
            let word = js::trim(value).to_lowercase();
            if !["on", "off", "true", "false", "yes", "no"].contains(&word.as_str()) {
                return Err(usage("--tts-auto is on or off."));
            }
            json!(["on", "true", "yes"].contains(&word.as_str()))
        } else if field == "provider" {
            let word = js::trim(value).to_lowercase();
            if section == "live" && word == "none" {
                Value::Null
            } else if !kinds(section).contains(&word.as_str()) {
                return Err(usage(format!("--{section} is one of {}{}.", kinds(section).join(", "), if section == "live" { ", or none" } else { "" })));
            } else {
                json!(word)
            }
        } else {
            json!(value)
        };
        let entry = patch.entry(section.to_owned()).or_insert_with(|| json!({}));
        if let Some(fields) = entry.as_object_mut() {
            fields.insert(field.to_owned(), chosen);
        }
    }
    Ok(patch)
}

/// `voice set <provider> --address <url>`: what happens is shown and asked first, then the address is set, then its key is taken.
fn set_address(context: &mut Context) -> Result<i32> {
    let address = context.opt("address").unwrap_or_default().to_owned();
    if context.options.keys().any(|name| name != "address" && SECTION_OPTIONS.contains(&name)) {
        return Err(usage("Set an address on its own. Run `voice set` again for the other choices."));
    }
    if context.args.len() != 1 {
        return Err(usage(format!("Name the provider whose address it is: {}.", ADDRESS_PROVIDERS.join(", "))));
    }
    let word = js::trim(&context.args[0]).to_lowercase();
    if !ADDRESS_PROVIDERS.contains(&word.as_str()) {
        return Err(usage(format!("A provider that has an address is one of {}.", ADDRESS_PROVIDERS.join(", "))));
    }
    let name = provider_name(&word).unwrap_or(&word).to_owned();
    let voice = context.call("voice.get", [])?;
    let has = at(&voice, &["providers", &word, "hasKey"]) == Some(&json!(true));
    // Shown with --yes and with --json too: it is in the caller's own record. (The address is not repeated: it can carry a token.)
    let said = if has { format!("The key that is saved for {name} is removed.") } else { format!("No key is saved for {name}.") };
    context.stderr.write(&format!("{said} A key is for the address that it was given for. The command asks for the key for the new address next.\n"));
    if !confirm(context, &format!("Set the address of {name}{}?", if address.is_empty() { " to none" } else { "" }))? {
        context.note("The address is not set.");
        return Ok(Exit::FAILED);
    }
    let value = if address.is_empty() { Value::Null } else { json!(address) };
    context.call("voice.set", [json!({"providers": {word.clone(): {address_field(&word): value}}}), json!({"agreed": true})])?;
    // The key for the new address: a hidden question or standard input. With neither, the provider is left with no key, and this says so.
    let mut key = None;
    if !address.is_empty() {
        match secret(context, &format!("The {name} key for the new address (not shown): ")) {
            Ok(text) => key = Some(text),
            Err(error) if error.is("USAGE") => {}
            Err(error) => return Err(error),
        }
    }
    if let Some(key) = &key {
        context.call("voice.key", [json!(word), json!(key)])?;
    }
    let has_key = key.is_some();
    let result = json!({"provider": word, "addressChanged": true, "hasKey": has_key});
    context.print_with(&result, |_| {
        format!(
            "Set the address of {name}.{}",
            if has_key { format!(" Saved the {name} key for it.") } else { format!(" {name} has no key now. Give one with `botkins voice key {word}`.") }
        )
    });
    Ok(0)
}

fn voice_show(context: &mut Context) -> Result<i32> {
    let voice = context.call("voice.get", [])?;
    context.print_with(&voice, voice_text);
    Ok(0)
}

fn voice_options(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage("Give the kind (stt, tts or live) and the provider."));
    }
    let found = context.call("voice.options", [json!(context.args[0]), json!(context.args[1])])?;
    let heading = if js::trim(&context.args[0]).to_lowercase() == "live" { "Model suggestions" } else { "Models" };
    context.print_with(&found, |options| {
        let entry = |item: &Value| {
            let name = get(item, "name");
            let extra = if jsv::yes(name) && name != get(item, "id") { format!("   {}", safe(name)) } else { String::new() };
            format!("  {}{extra}", safe(get(item, "id")))
        };
        let models = items(get(options, "models"));
        let mut parts = vec![if models.is_empty() {
            format!("No {}.", heading.to_lowercase())
        } else {
            format!("{heading}:\n{}", models.iter().map(entry).collect::<Vec<_>>().join("\n"))
        }];
        let voices = items(get(options, "voices"));
        if !voices.is_empty() {
            parts.push(String::new());
            parts.push("Voices:".to_owned());
            parts.extend(voices.iter().map(entry));
        }
        parts.join("\n")
    });
    Ok(0)
}

fn voice_set(context: &mut Context) -> Result<i32> {
    if context.opt("address").is_some() {
        return set_address(context);
    }
    if !context.args.is_empty() {
        return Err(usage("`voice set` takes options only. `botkins help voice set` lists them."));
    }
    let patch = voice_patch(context)?;
    if patch.is_empty() {
        return Err(usage("Say what to change. `botkins help voice set` lists the options."));
    }
    let voice = context.call("voice.set", [Value::Object(patch)])?;
    context.print_with(&voice, |voice| format!("Saved the {} choices.\n\n{}", join(items(get(voice, "changed")), ", "), voice_text(voice)));
    Ok(0)
}

fn voice_key(context: &mut Context) -> Result<i32> {
    let word = js::trim(&one(context, &format!("Name the provider: {}.", KEY.join(", ")))?).to_lowercase();
    if !KEY.contains(&word.as_str()) {
        return Err(usage(format!("A key is for one of {}.", KEY.join(", "))));
    }
    let name = provider_name(&word).unwrap_or(&word).to_owned();
    let voice = context.call("voice.get", [])?;
    let has = at(&voice, &["providers", &word, "hasKey"]) == Some(&json!(true));
    let mut key = Value::Null;
    if context.flag("remove") {
        if !has {
            let result = json!({"provider": word, "hasKey": false});
            context.print_with(&result, |_| format!("There is no {name} key to remove."));
            return Ok(0);
        }
        if !confirm(context, &format!("Remove the {name} key?"))? {
            return Ok(Exit::FAILED);
        }
    } else {
        if has && !confirm(context, &format!("Replace the {name} key?"))? {
            return Ok(Exit::FAILED);
        }
        key = json!(secret(context, &format!("The {name} key (not shown): "))?);
    }
    let mut args = vec![json!(word), key];
    if has {
        args.push(json!({"agreed": true}));
    }
    let done = context.call_with("voice.key", args)?;
    context.print_with(&done, |now| if jsv::yes(get(now, "hasKey")) { format!("Saved the {name} key.") } else { format!("Removed the {name} key.") });
    Ok(0)
}

fn percent(job: Option<&Value>) -> f64 {
    let received = jsv::number(field(job, "received"));
    let total = jsv::number(field(job, "total"));
    ((100.0 * received) / total.max(1.0)).floor()
}

fn models_text(models: &Value) -> String {
    let Some(list) = models.as_array() else { return String::new() };
    list.iter()
        .map(|model| {
            let job = get(model, "job").filter(|job| jsv::yes(Some(job)));
            let state = if jsv::yes(get(model, "installed")) {
                "installed".to_owned()
            } else if let Some(job) = job {
                format!("{} {}%", show(get(job, "state")), js::number(percent(Some(job))))
            } else if jsv::yes(get(model, "supported")) {
                "not installed".to_owned()
            } else {
                "not on this computer yet".to_owned()
            };
            [
                pad_end(&safe(get(model, "id")), 24),
                pad_end(if get(model, "kind") == Some(&json!("stt")) { "dictation" } else { "reading" }, 10),
                pad_end(&format!("{} MB", show(get(model, "sizeMB"))), 9),
                pad_end(&safe(get(model, "license")), 12),
                state,
            ]
            .join(" ")
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn voice_models_list(context: &mut Context) -> Result<i32> {
    let models = context.call("voice.models.list", [])?;
    context.print_with(&models, models_text);
    Ok(0)
}

fn voice_models_install(context: &mut Context) -> Result<i32> {
    let id = one(context, "Name the model (see `botkins voice models list`).")?;
    let started = context.call("voice.models.install", [json!(id)])?;
    if jsv::yes(get(&started, "installed")) {
        context.print_with(&json!({"id": id, "installed": true}), |_| "It is installed already.".to_owned());
        return Ok(0);
    }
    let mut last = -1.0;
    loop {
        std::thread::sleep(std::time::Duration::from_millis(500));
        let models = context.call("voice.models.list", [])?;
        let model = items(Some(&models)).iter().find(|item| get(item, "id") == Some(&json!(id)));
        if let Some(model) = model.filter(|model| jsv::yes(get(model, "installed"))) {
            context.print_with(&json!({"id": id, "installed": true}), |_| format!("Installed {}.", show(get(model, "name"))));
            return Ok(0);
        }
        let Some(model) = model.filter(|model| jsv::yes(get(model, "job"))) else {
            context.print_with(&json!({"id": id, "installed": false}), |_| "The install stopped.".to_owned());
            return Ok(0);
        };
        let job = get(model, "job");
        if field(job, "state") == Some(&json!("failed")) {
            let error = match field(job, "error") {
                None | Some(Value::Null) => "The install failed.".to_owned(),
                Some(error) => js::string(error),
            };
            context.note(&error);
            return Ok(Exit::FAILED);
        }
        let pct = percent(job);
        if pct != last && !context.json {
            context.stderr.write(&format!("\r{}: {}%", show(get(model, "name")), js::number(pct)));
        }
        last = pct;
    }
}

fn voice_models_cancel(context: &mut Context) -> Result<i32> {
    let id = one(context, "Name the model.")?;
    let done = context.call("voice.models.cancel", [json!(id)])?;
    context.print_with(&done, |done| if jsv::yes(get(done, "canceled")) { "Stopped the download.".to_owned() } else { "No download was running.".to_owned() });
    Ok(0)
}

fn voice_models_remove(context: &mut Context) -> Result<i32> {
    let id = one(context, "Name the model.")?;
    if !confirm(context, &format!("Remove {id} and delete its files?"))? {
        return Ok(Exit::FAILED);
    }
    let done = context.call("voice.models.remove", [json!(id), json!({"agreed": true})])?;
    context.print_with(&done, |_| format!("Removed {id}."));
    Ok(0)
}
