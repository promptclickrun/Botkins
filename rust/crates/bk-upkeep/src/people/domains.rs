//! `domains`, nightly: the people index a bot's prompt reads, and the domain views, rendered from what the
//! bot may see and staged as files (`createDomainsUpkeepPass`). Files that must go are removed after the promote.

use std::{fs, path::Path};

use bk_base::{Json, Result, Value, json};
use bk_memory::{
    files::{bot_memory_dir, is_safe_path},
    guard::is_bot_id,
    people::{PEOPLE_PROMPT_MAX_BYTES, PUBLIC_DOMAINS, SENSITIVE_DOMAINS, people_index_derived_path, render_domains_for_bot, render_people_index_for_bot},
};

use crate::{
    memory::{Env, valid_bot, with_copy},
    passes::{Cadence, Ctx, DueCtx, Fut, Pass},
    staging::promote::Outcome,
};

const DIGEST_MAX_BYTES: usize = 1024;
const DOMAIN_VIEW_MAX_BYTES: usize = 4 * 1024;

/// The pass that renders what each bot reads of the people graph and the domains.
pub struct Domains;

struct Planned {
    targets: Vec<Value>,
    stale: Vec<Stale>,
    digest: String,
}

struct Stale {
    name: String,
    path: std::path::PathBuf,
    sensitive: bool,
}

fn read_if_exists(path: &Path) -> Option<String> {
    if !path.exists() {
        return None;
    }
    fs::read_to_string(path).ok()
}

fn replace(path: String, content: &str) -> Value {
    json!({"path": path, "op": "replace", "content": content})
}

fn plan(env: &Env, bot_id: &str, now: i64) -> Result<Planned> {
    let wrong = bk_base::Error::new;
    let mut targets = Vec::new();
    let mut stale = Vec::new();
    let dir = env.dir();

    let people = render_people_index_for_bot(env.ground, bot_id, now, PEOPLE_PROMPT_MAX_BYTES).map_err(wrong)?;
    let desired_people = if people.is_empty() { String::new() } else { people + "\n" };
    let current_people = read_if_exists(&people_index_derived_path(&dir, bot_id).map_err(wrong)?);
    let people_path = format!("memory/{bot_id}/derived/people-index.md");
    if !desired_people.is_empty() {
        if current_people.as_deref() != Some(desired_people.as_str()) {
            targets.push(replace(people_path, &desired_people));
        }
    } else if current_people.as_deref().is_some_and(|text| !text.is_empty()) {
        targets.push(replace(people_path, ""));
    }

    let views = render_domains_for_bot(env.ground, bot_id, DIGEST_MAX_BYTES, DOMAIN_VIEW_MAX_BYTES).map_err(wrong)?;
    let root = bot_memory_dir(&dir, bot_id).map_err(wrong)?.join("derived");
    let desired_digest = if views.digest.is_empty() { String::new() } else { views.digest.clone() + "\n" };
    let current_digest = read_if_exists(&root.join("domains.md"));
    if !desired_digest.is_empty() {
        if current_digest.as_deref() != Some(desired_digest.as_str()) {
            targets.push(replace(format!("memory/{bot_id}/derived/domains.md"), &desired_digest));
        }
    } else if current_digest.as_deref().is_some_and(|text| !text.is_empty()) {
        targets.push(replace(format!("memory/{bot_id}/derived/domains.md"), ""));
    }

    let domains_dir = root.join("domains");
    for domain in PUBLIC_DOMAINS {
        let Some((_, page)) = views.pages.iter().find(|(name, _)| name == domain) else { continue };
        let desired = format!("{page}\n");
        if read_if_exists(&domains_dir.join(format!("{domain}.md"))).as_deref() != Some(desired.as_str()) {
            targets.push(replace(format!("memory/{bot_id}/derived/domains/{domain}.md"), &desired));
        }
    }

    if domains_dir.exists() && is_safe_path(&dir, &domains_dir, false) {
        let mut files: Vec<_> = fs::read_dir(&domains_dir).map(|entries| entries.flatten().collect()).unwrap_or_default();
        files.sort_by_key(fs::DirEntry::file_name);
        for file in files {
            let Ok(kind) = file.file_type() else { continue };
            let name = file.file_name().to_string_lossy().into_owned();
            let Some(name) = name.strip_suffix(".md").filter(|_| kind.is_file() && !kind.is_symlink()) else { continue };
            let active = views.pages.iter().any(|(domain, _)| domain == name);
            if !active || SENSITIVE_DOMAINS.contains(&name) {
                let path = file.path();
                if is_safe_path(&dir, &path, false) {
                    stale.push(Stale { name: name.to_owned(), path, sensitive: SENSITIVE_DOMAINS.contains(&name) });
                }
            }
        }
    }
    Ok(Planned { targets, stale, digest: desired_digest })
}

impl Pass for Domains {
    fn id(&self) -> &str {
        "domains"
    }

    fn scopes(&self) -> &[&'static str] {
        &["bot"]
    }

    fn cadence(&self) -> Cadence {
        Cadence::Nightly
    }

    fn uses_model(&self) -> bool {
        false
    }

    fn due<'a>(&'a self, due: &'a DueCtx<'a>) -> Fut<'a, Result<bool>> {
        Box::pin(async move {
            let Some(bot_id) = valid_bot(due.bot_id) else { return Ok(false) };
            with_copy(due.upkeep, |env| plan(env, bot_id, due.now).map(|planned| !planned.targets.is_empty() || !planned.stale.is_empty()))
        })
    }

    fn run<'a>(&'a self, ctx: &'a Ctx) -> Fut<'a, Result<Option<Value>>> {
        Box::pin(async move {
            let Some(bot_id) = valid_bot(ctx.bot_id.as_deref()) else { return Ok(None) };
            let Planned { mut targets, stale, digest } = with_copy(&ctx.upkeep, |env| plan(env, bot_id, ctx.now))?;
            // Nothing live is removed before staging has checked and promoted: a stale public view is staged empty, and when only
            // views that must never exist are left, the digest is staged again so the promote has something to carry the clean-up.
            for old in stale.iter().filter(|old| !old.sensitive) {
                targets.push(replace(format!("memory/{bot_id}/derived/domains/{}.md", old.name), ""));
            }
            if targets.is_empty() && !stale.is_empty() {
                targets.push(replace(format!("memory/{bot_id}/derived/domains.md"), &digest));
            }
            if targets.is_empty() {
                return Ok(None);
            }
            let count = targets.len();
            Ok(Some(json!({
                "summary": format!("Updated derived people index and domain views for {bot_id} ({count} file{}).", if count == 1 { "" } else { "s" }),
                "targets": targets,
                "pruneFiles": stale.iter().map(|old| old.path.to_string_lossy().into_owned()).collect::<Vec<_>>(),
            })))
        })
    }

    fn on_promoted<'a>(&'a self, ctx: &'a Ctx, _promoted: &'a Outcome, change_set: &'a Value) -> Fut<'a, Result<()>> {
        Box::pin(async move {
            let Some(bot_id) = ctx.bot_id.as_deref().filter(|id| is_bot_id(id)) else { return Ok(()) };
            let ws = ctx.upkeep.workspace()?;
            let Ok(root) = bot_memory_dir(ws.dir(), bot_id) else { return Ok(()) };
            let allowed = format!("{}/", root.join("derived").join("domains").to_string_lossy().replace('\\', "/"));
            for path in change_set.list("pruneFiles").iter().filter_map(Value::as_str) {
                if !path.replace('\\', "/").starts_with(&allowed) || !is_safe_path(ws.dir(), Path::new(path), false) {
                    continue;
                }
                let _ = fs::remove_file(path);
            }
            Ok(())
        })
    }
}
