//! Optional stricter pipeline path. Never turn a successful gh exit alone
//! into proof, or resubmit an ambiguous merge on restart.
use super::*;

const CHANGED: &str = "The branch or its destination changed. Check the current commit before merging.";
pub(super) const UNCONFIRMED: &str = "I couldn’t confirm the merge on GitHub. I left the worktree in place and didn’t try again.";

fn oid(value: Option<&str>) -> Option<&str> {
    value.filter(|s| matches!(s.len(), 40 | 64) && s.bytes().all(|b| b.is_ascii_hexdigit()) && !s.bytes().all(|b| b == b'0'))
}

fn blocked(reason: &str) -> Value {
    json!({"ok":false,"reason":reason})
}

fn target_of(job: &Value, pr: &Value, url: &str, repo: &str) -> Option<Value> {
    let number = pull_request_number_of(url)?;
    let branch = job.filled("branch")?;
    let base = pr.filled("baseRefName")?;
    let head = oid(pr.text("headRefOid"))?;
    let before = oid(pr.text("baseRefOid"))?;
    if !url.eq_ignore_ascii_case(&format!("https://github.com/{repo}/pull/{number}"))
        || !pr.text("url")?.eq_ignore_ascii_case(url)
        || pr.at("isCrossRepository") != &Value::Bool(false)
        || pr.text("headRefName") != Some(branch)
        || job.filled("base").is_some_and(|name| name != base)
        || job.filled("prRepo").is_some_and(|actual| !repo.eq_ignore_ascii_case(actual))
        || job.filled("prUrl").is_some_and(|actual| !url.eq_ignore_ascii_case(actual))
    {
        return None;
    }
    Some(json!({"repo":repo, "url":url, "head":head, "branch":branch, "base":base,"before":before}))
}

fn green(raw: &GhRan, result: &Value) -> bool {
    if result.text("state") != Some("passed") {
        return false;
    }
    let checks = result.list("checks");
    if checks.is_empty() {
        return result.at("required") == &Value::Bool(false)
            && (raw.code == 0 && js::trim(&raw.stdout) == "[]"
                || raw.code == 1 && raw.stdout.trim().is_empty() && NO_CHECKS.is_match(&raw.stderr) && !CHECKS_ERROR.is_match(&raw.stderr));
    }
    raw.code == 0
        && checks
            .iter()
            .all(|c| c.filled("name").is_some() && c.text("bucket") == Some("pass") && matches!(c.text("state"), Some("SUCCESS" | "success" | "PASS" | "pass")))
}

async fn local_matches(job: &Value, binding: &Value, path: &Path) -> bool {
    if job.text("state") != Some("open")
        || job.text("where") != Some("worktree")
        || job.text("branch") != binding.text("branch")
        || job_line(path, &words(["symbolic-ref", "--short", "HEAD"])).await.as_deref() != binding.text("branch")
        || job_line(path, &words(["rev-parse", "HEAD"])).await.as_deref() != binding.text("head")
    {
        return false;
    }
    let Ok(Some(status)) = job_git(path, &words(["status", "--porcelain=v1", "-z", "--untracked-files=all"]), false, false).await else { return false };
    status.split('\0').filter(|s| !s.is_empty()).all(|s| s.strip_prefix("?? ").is_some_and(|p| setup_only(job, p)))
}

impl Jobs {
    async fn checked_view(&self, path: &Path, url: &str, repo: &str) -> Option<Value> {
        let res = self
            .gh(
                args(&["pr", "view", url, "--repo", repo, "--json", "state,url,mergeCommit,headRefName,headRefOid,baseRefName,baseRefOid,isCrossRepository"]),
                Some(path),
            )
            .await;
        if res.code != 0 {
            return None;
        }
        serde_json::from_str(&res.stdout).ok()
    }

    /// Bind required checks to a single, clean worktree, head and destination.
    pub async fn bound_checks(&self, id: &str, url: &str, repo: &str) -> Value {
        let unclear = || json!({"state":"error","message":CHANGED});
        let Ok(job) = self.job(id) else { return unclear() };
        let Some(path) = job.filled("path").map(Path::new) else { return unclear() };
        let Some(first) = self.checked_view(path, url, repo).await else { return unclear() };
        let Some(binding) = target_of(&job, &first, url, repo) else { return unclear() };
        if first.text("state") != Some("OPEN") || !local_matches(&job, &binding, path).await {
            return unclear();
        }
        let raw =
            self.gh(args(&["pr", "checks", url, "--repo", repo, "--required", "--json", "name,state,bucket,description,link,workflow"]), Some(path)).await;
        let mut result = parse_pull_request_checks(&raw);
        let Some(last) = self.checked_view(path, url, repo).await else { return unclear() };
        if last.text("state") != Some("OPEN") || target_of(&job, &last, url, repo).as_ref() != Some(&binding) {
            return unclear();
        }
        if result.text("state") == Some("passed") {
            if !green(&raw, &result) {
                return json!({"state":"error","message":"GitHub didn’t confirm that all required checks passed."});
            }
            result.put("checked", binding);
        }
        result
    }

    /// Normal GitHub merge only. No administrative or REST retry can race
    /// the pinned head. A lost response is reconciled by a read.
    pub async fn merge_checked(&self, id: &str, url: &str, repo: &str, checks: &Value, current: impl Fn() -> bool + Send + Sync) -> Result<Value> {
        let binding = checks.at("checked");
        let Some(head) = oid(binding.text("head")) else { return Ok(blocked(CHANGED)) };
        if checks.text("state") != Some("passed") || binding.text("url") != Some(url) || binding.text("repo") != Some(repo) {
            return Ok(blocked(CHANGED));
        }
        let _held = self.hold(id)?;
        let ws = self.ws()?;
        let job = self.job(id)?;
        let Some(path) = job.filled("path").map(Path::new) else { return Ok(blocked(CHANGED)) };
        let info = self.repo_merge_info(repo, path).await;
        let Some(pr) = self.checked_view(path, url, repo).await else { return Ok(blocked(UNCONFIRMED)) };
        if target_of(&job, &pr, url, repo).as_ref() != Some(binding) || !local_matches(&job, binding, path).await {
            return Ok(blocked(CHANGED));
        }
        if pr.text("state") != Some("OPEN") {
            return Ok(blocked(UNCONFIRMED));
        }
        if !current() {
            return Ok(blocked("Shipping stopped before the merge."));
        }
        let claimed = self.edit(id, |j| {
            if !j.at("mergeAttempt").is_null() {
                return false;
            }
            j.put("mergeAttempt", binding.clone());
            true
        });
        if claimed != Some(true) || !ws.store().settled().await || ws.is_closing() || self.job(id)?.at("mergeAttempt") != binding || !current() {
            return Ok(blocked(UNCONFIRMED));
        }
        let _sent = self.gh(args(&["pr", "merge", url, "--repo", repo, info.merge_flag, "--match-head-commit", head]), Some(path)).await;
        let observed = self.reconcile(&self.job(id)?, Some(repo), Some(url)).await;
        let Some(commit) = observed.filled("mergeCommit") else { return Ok(blocked(UNCONFIRMED)) };
        self.mark_merged_held(id, Some(url), Some(repo), Some(commit)).await;
        Ok(json!({"ok":true,"url":url,"mergeCommit":commit,"checked":binding}))
    }

    /// Restart and rollback never cross an outstanding merge without its
    /// own remote confirmation. No fallback to an ancestor or a different PR.
    pub(super) async fn reconcile(&self, job: &Value, expected_repo: Option<&str>, expected_url: Option<&str>) -> Value {
        let pending = || json!({"merged":false,"unconfirmed":true});
        let binding = job.at("mergeAttempt");
        let (Some(url), Some(repo), Some(path)) = (binding.filled("url"), binding.filled("repo"), job.filled("path").map(Path::new)) else { return pending() };
        if expected_repo.is_some_and(|s| !s.eq_ignore_ascii_case(repo)) || expected_url.is_some_and(|s| !s.eq_ignore_ascii_case(url)) {
            return pending();
        }
        let Some(after) = self.checked_view(path, url, repo).await else { return pending() };
        let Some(commit) = oid(after.at("mergeCommit").text("oid")) else { return pending() };
        // A merge can itself advance the base. Match its name, and the
        // original PR and head, before removing *any* local files.
        let Some(mut confirmed) = target_of(job, &after, url, repo) else { return pending() };
        confirmed.put("before", binding.at("before").clone());
        if after.text("state") != Some("MERGED") || &confirmed != binding || !local_matches(job, binding, path).await {
            return pending();
        }
        json!({"merged":true,"url":url,"mergeCommit":commit,"checked":binding})
    }
}
