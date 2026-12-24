//! Workflow, workspace, GitHub agent and wallet calls, cut to their shapes. They follow the
//! `workflowRetryRun` to `linkWalletAudit` branches of `remoteArgs` in `mobile/link-host/methods.mjs`.

use std::sync::LazyLock;

use bk_base::{Map, Result, Value, js};
use regex::Regex;

use crate::access::{A, MAX_SAFE, arg, coerced, g, is_safe_integer, len, nullish, num, number, obj, plain, refusal, s, text, whole, yes};
use crate::checks::{clean, only, re};

static REPO: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z0-9._-]{1,100}/[A-Za-z0-9._-]{1,100}$"));
static CURRENCY: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z]{3}$"));

const SHOP_WALLET_ACTIONS: [&str; 6] = ["connect", "disconnect", "refresh", "grant", "revoke", "verify"];
const SHOP_PERIODS: [&str; 3] = ["week", "month", "total"];
const SHOP_KEYS: [&str; 8] = ["action", "id", "shop", "currency", "limit", "perOrder", "period", "intent"];
const ADDRESS_KEYS: [&str; 9] = ["id", "label", "name", "line1", "line2", "city", "region", "postalCode", "country"];

/// The options object of a call: the argument when it is a plain object, otherwise nothing.
fn options(args: &[Value], index: usize) -> A<'_> {
    arg(args, index).filter(|options| plain(Some(options)))
}

/// `String(value ?? "").trim()` of each item, the empty ones left out.
fn trimmed_words(items: &[Value]) -> Vec<Value> {
    items
        .iter()
        .map(|item| if item.is_null() { String::new() } else { js::trim(&js::string(item)).to_owned() })
        .filter(|word| !word.is_empty())
        .map(Value::String)
        .collect()
}

/// A text with something in it once trimmed, at most `max` long, with no NUL.
fn word(value: A, max: usize) -> bool {
    text(value).is_some_and(|value| !js::trim(value).is_empty() && len(value) <= max && !value.contains('\0'))
}

/// A positive whole amount of money.
fn amount(value: A) -> bool {
    is_safe_integer(value) && number(value).is_some_and(|value| value > 0.0)
}

fn wallet_profile(args: &[Value]) -> Result<Vec<Value>> {
    let profile = arg(args, 0);
    let every_text = |value: A| value.and_then(Value::as_object).is_some_and(|map| map.values().all(Value::is_string));
    let contact = g(profile, "contact");
    let addresses = g(profile, "addresses").and_then(Value::as_array);
    let fine = args.len() == 1
        && plain(profile)
        && profile.is_some_and(|profile| only(profile, &["revision", "contact", "addresses", "defaultAddressId"]))
        && is_safe_integer(g(profile, "revision"))
        && number(g(profile, "revision")).is_some_and(|revision| revision >= 0.0)
        && plain(contact)
        && contact.is_some_and(|contact| only(contact, &["name", "email", "phone"]))
        && every_text(contact)
        && addresses.is_some_and(|addresses| addresses.iter().all(|address| plain(Some(address)) && only(address, &ADDRESS_KEYS) && every_text(Some(address))))
        && g(profile, "defaultAddressId").is_some_and(|id| id.is_null() || id.is_string());
    if !fine {
        return Err(refusal("Send one complete Wallet profile."));
    }
    Ok(vec![args[0].clone()])
}

fn shop_wallet_action(args: &[Value]) -> Result<Vec<Value>> {
    let input = arg(args, 0);
    let field = |key: &str| g(input, key);
    let fine = args.len() == 1
        && plain(input)
        && text(field("action")).is_some_and(|action| SHOP_WALLET_ACTIONS.contains(&action))
        && input.and_then(Value::as_object).is_some_and(|map| map.keys().all(|key| SHOP_KEYS.contains(&key.as_str())))
        && field("id").is_none_or(|id| word(Some(id), 200))
        && field("shop").is_none_or(|shop| word(Some(shop), 200))
        // `RegExp.test` makes a text of anything it is given.
        && field("currency").is_none_or(|currency| CURRENCY.is_match(&js::string(currency)))
        && field("limit").is_none_or(|limit| amount(Some(limit)))
        && field("perOrder").is_none_or(|per| amount(Some(per)))
        && field("period").is_none_or(|period| period.as_str().is_some_and(|period| SHOP_PERIODS.contains(&period)))
        && field("intent").is_none_or(|intent| word(Some(intent), 2000));
    if !fine {
        return Err(refusal("Send one Wallet shop action."));
    }
    Ok(vec![args[0].clone()])
}

/// A GitHub repository's settings: what the person may change of it.
fn github_repo(args: &[Value]) -> Result<Vec<Value>> {
    let repo = text(arg(args, 0)).map(js::trim).filter(|repo| REPO.is_match(repo));
    let Some(repo) = repo else { return Err(refusal("Choose a valid GitHub repository (owner/repo).")) };
    let patch = options(args, 1);
    let mut out = Map::new();
    if let Some(mentions) = g(patch, "answerMentions") {
        out.insert("answerMentions".into(), Value::Bool(yes(Some(mentions))));
    }
    if let Some(bot) = g(patch, "defaultBotId") {
        let bot = text(Some(bot)).map(js::trim).filter(|bot| !bot.is_empty()).map_or(Value::Null, |bot| s(js::head(bot, 100)));
        out.insert("defaultBotId".into(), bot);
    }
    if let Some(allowlist) = g(patch, "allowlist") {
        let list = match allowlist {
            Value::Array(items) => Value::Array(trimmed_words(items).into_iter().take(100).collect()),
            Value::String(words) => s(js::head(words, 4000)),
            _ => Value::Array(Vec::new()),
        };
        out.insert("allowlist".into(), list);
    }
    Ok(vec![s(&repo.to_lowercase()), Value::Object(out)])
}

/// The workflow, workspace, GitHub agent and wallet calls, or nothing when `method` is not one.
pub fn workflow_args(method: &str, args: &[Value]) -> Result<Option<Vec<Value>>> {
    let first = arg(args, 0);
    let opts = options(args, 0);
    Ok(Some(match method {
        "workflowRetryRun" => {
            let (run, node, given) = (first, arg(args, 1), options(args, 2));
            if !clean(run) || (!nullish(node) && !clean(node)) {
                return Err(refusal("Choose a workflow run to retry."));
            }
            let run = args[0].clone();
            if given.is_some_and(|given| yes(g(Some(given), "allowUncertainRetry"))) {
                vec![run, node.cloned().unwrap_or(Value::Null), obj([("allowUncertainRetry", Value::Bool(true))])]
            } else if nullish(node) {
                vec![run]
            } else {
                vec![run, args[1].clone()]
            }
        }
        "workflowGithubStatus" => vec![obj([("includeRepos", Value::Bool(yes(g(opts, "includeRepos"))))])],
        "workflowCredentialChoices" => {
            let query = text(g(opts, "query")).map_or("", |query| js::head(js::trim(query), 200));
            let mut out = Map::new();
            if !query.is_empty() {
                out.insert("query".into(), s(query));
            }
            if yes(g(opts, "refresh")) {
                out.insert("refresh".into(), Value::Bool(true));
            }
            vec![Value::Object(out)]
        }
        "workflowGithubSignInStart"
        | "workflowGithubSignInCancel"
        | "workspaceStats"
        | "githubAgentStatus"
        | "githubAgentInstallUrl"
        | "githubAgentRefresh" => Vec::new(),
        "workspacePrune" => {
            let mut out = Map::new();
            if let Some(days) = g(opts, "keepDays") {
                if !whole(Some(days), 1.0, 3650.0) {
                    return Err(refusal("Choose 1 to 3,650 days to keep."));
                }
                out.insert("keepDays".into(), days.clone());
            }
            if let Some(runs) = g(opts, "keepRuns") {
                if !whole(Some(runs), 0.0, 100_000.0) {
                    return Err(refusal("Choose 0 to 100,000 runs to keep."));
                }
                out.insert("keepRuns".into(), runs.clone());
            }
            if let Some(mode) = g(opts, "mode") {
                if !matches!(mode.as_str(), Some("trim" | "delete")) {
                    return Err(refusal("Choose trim or delete."));
                }
                out.insert("mode".into(), mode.clone());
            }
            if let Some(dry) = g(opts, "dryRun") {
                if !dry.is_boolean() {
                    return Err(refusal("Choose whether to preview."));
                }
                out.insert("dryRun".into(), dry.clone());
            }
            vec![Value::Object(out)]
        }
        "workflowGithubCatalog" => {
            let repos: Vec<Value> =
                g(opts, "repos").and_then(Value::as_array).map(|repos| trimmed_words(repos).into_iter().take(10).collect()).unwrap_or_default();
            let repo = text(g(opts, "repo")).map(js::trim).filter(|repo| !repo.is_empty());
            let mut out = Map::new();
            if !repos.is_empty() {
                out.insert("repos".into(), Value::Array(repos));
            }
            if let Some(repo) = repo {
                out.insert("repo".into(), s(repo));
            }
            out.insert("includeLabels".into(), Value::Bool(g(opts, "includeLabels") != Some(&Value::Bool(false))));
            out.insert("includeAssignees".into(), Value::Bool(g(opts, "includeAssignees") != Some(&Value::Bool(false))));
            vec![Value::Object(out)]
        }
        "workflowGithubDeliveries" | "workflowGithubReplayLast" => {
            let node = arg(args, 1);
            if !clean(first) || (!nullish(node) && !clean(node)) {
                return Err(refusal("Choose a workflow to inspect or replay GitHub deliveries."));
            }
            // A node that is an empty text cannot get past `clean`, so any that remains is a name.
            if nullish(node) { vec![args[0].clone()] } else { vec![args[0].clone(), args[1].clone()] }
        }
        "githubAgentUnbind" => {
            let id = coerced(first);
            if !(id.is_finite() && id.fract() == 0.0 && id > 0.0 && id <= MAX_SAFE) {
                return Err(refusal("Choose a GitHub installation to disconnect."));
            }
            vec![num(id)]
        }
        "githubAgentSetSettings" => {
            let mut out = Map::new();
            if let Some(fallback) = g(opts, "relayUserTokenFallback") {
                out.insert("relayUserTokenFallback".into(), Value::Bool(yes(Some(fallback))));
            }
            vec![Value::Object(out)]
        }
        "githubAgentSetRepo" => github_repo(args)?,
        "walletProfile" => {
            if !args.is_empty() {
                return Err(refusal("walletProfile takes no arguments."));
            }
            Vec::new()
        }
        "walletSaveProfile" => wallet_profile(args)?,
        "shopWalletStatus" => {
            if !args.is_empty() {
                return Err(refusal("shopWalletStatus takes no arguments."));
            }
            Vec::new()
        }
        "shopWalletAction" => shop_wallet_action(args)?,
        "linkWalletStatus" => vec![obj([("refresh", Value::Bool(yes(g(opts, "refresh"))))])],
        "linkWalletConnectStart" | "linkWalletConnectCancel" | "linkWalletDisconnect" => Vec::new(),
        // An id left out is `undefined`, which a list writes as null.
        "linkWalletConnectPoll" => vec![text(first).map(js::trim).filter(|id| !id.is_empty()).map_or(Value::Null, |id| s(js::head(id, 120)))],
        "linkWalletList" => vec![obj([("includeHistory", Value::Bool(g(opts, "includeHistory") != Some(&Value::Bool(false))))])],
        "linkWalletCancel" => {
            let id = text(first).map_or("", js::trim);
            if id.is_empty() || len(id) > 120 {
                return Err(refusal("Provide a spend request ID to cancel."));
            }
            vec![s(id)]
        }
        "linkWalletAudit" => {
            let limit = number(g(opts, "limit")).map_or(100.0, |limit| limit.floor().clamp(1.0, 200.0));
            vec![obj([("limit", num(limit))])]
        }
        _ => return Ok(None),
    }))
}
