//! Host-only release evidence. No tool, Link call or turn text may supply a
//! receipt. A platform adapter must verify its own provider's response and
//! identify the exact build *before* calling observe_release. Passing the
//! ordinary PR gate alone cannot complete a task with this contract.
use bk_base::{Error, Json, JsonMut, Result, Value, json};

use crate::Tasks;

/// Identifiers visible to the person. The target includes app, destination
/// account and channel. The digest is that of the requested build artifact.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Build {
    pub number: String,
    pub target: String,
    pub revision: String,
    pub digest: String,
}

fn identifier(s: &str) -> bool {
    !s.is_empty() && s.len() <= 160 && s.bytes().all(|c| c.is_ascii_alphanumeric() || b"._-/@+".contains(&c))
}

impl Build {
    fn binding(&self) -> Result<Value> {
        let hex = |s: &str| s.bytes().all(|b| b.is_ascii_hexdigit()) && s.bytes().any(|b| b != b'0');
        if !identifier(&self.number)
            || !identifier(&self.target)
            || !matches!(self.revision.len(), 40 | 64)
            || !hex(&self.revision)
            || self.digest.len() != 64
            || !hex(&self.digest)
        {
            return Err(Error::new("The build, destination, commit and artifact must be known before release."));
        }
        Ok(json!({"number":self.number,"target":self.target,"revision":self.revision.to_lowercase(),"digest":self.digest.to_lowercase()}))
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Step {
    Build,
    Test,
    Sign,
    Upload,
    Publish,
}
const STEPS: [Step; 5] = [Step::Build, Step::Test, Step::Sign, Step::Upload, Step::Publish];
impl Step {
    fn name(self) -> &'static str {
        match self {
            Self::Build => "build",
            Self::Test => "tests",
            Self::Sign => "signature",
            Self::Upload => "upload",
            Self::Publish => "publication",
        }
    }
}

const RECORD: &str = "releaseCheck";
const UNCERTAIN: &str = "I couldn’t confirm publication. I’ll need to check the destination before trying again.";

fn passed(record: &Value, step: Step) -> bool {
    let entry = record.at(step.name());
    entry.at("passed") == &Value::Bool(true) && entry.text("source").is_some_and(identifier)
}

fn first_open(record: &Value) -> Option<Step> {
    STEPS.into_iter().find(|s| !passed(record, *s))
}

pub(crate) fn update_sequence(task: &Value) -> i64 {
    task.list("updates").last().and_then(|u| u.whole("seq")).unwrap_or(0)
}

fn relevant(task: &Value, binding: &Value) -> bool {
    let record = task.at(RECORD);
    record.at("buildId") == binding
        && record.whole("through") == Some(update_sequence(task))
        && record.filled("stage").is_some()
        && record.text("stage") == task.text("stageId")
        && record.text("pipeline") == task.text("pipelineId")
}

/// Called by the same gate for a completed turn, resumed task or review.
/// A bound task remains protected even when experiments are switched off.
pub(crate) fn conclusion(task: &Value) -> Option<std::result::Result<String, String>> {
    let record = task.get(RECORD)?;
    if record.text("stage") != task.text("stageId") {
        return None;
    }
    let build = record.at("buildId");
    let number = build.text("number").unwrap_or("unknown");
    let target = build.text("target").unwrap_or("the requested destination");
    if !relevant(task, build) || !identifier(number) || !identifier(target) {
        return Some(Err("I couldn’t match this result to the requested build.".into()));
    }
    match first_open(record) {
        None => Some(Ok(format!("Published build {number} to {target}."))),
        Some(step) => {
            let name = step.name();
            let status = if record.at(name).at("passed") == &Value::Bool(false) { "failed" } else { "couldn’t be verified" };
            let detail = if step == Step::Publish && record.truthy("attempted") { " I didn’t publish it again." } else { "" };
            Some(Err(format!("Build {number} for {target} is unconfirmed. Its {name} {status}.{detail}")))
        }
    }
}

impl Tasks {
    /// Called only by a release integration for an explicitly requested
    /// pipeline stage. Reopening a check clears dependent evidence.
    pub fn bind_release(&self, id: &str, build: &Build) -> Result<()> {
        let ws = self.ws().ok_or_else(|| Error::new("The workspace closed."))?;
        let binding = build.binding()?;
        self.tweak(&ws, id, |_, task| {
            if relevant(task, &binding) {
                return Ok(());
            }
            let record = task.at(RECORD);
            if record.truthy("attempted") || passed(record, Step::Publish) {
                return Err(Error::new("Check the previous publication before changing the requested build."));
            }
            let (Some(stage), Some(pipeline)) = (task.filled("stageId"), task.filled("pipelineId")) else {
                return Err(Error::new("A release needs an active pipeline stage."));
            };
            if matches!(task.text("status"), Some("done" | "archived")) {
                return Err(Error::new("This stage has finished."));
            }
            task.put(RECORD, json!({"pipeline":pipeline,"stage":stage,"buildId":binding,"through":update_sequence(task)}));
            Ok(())
        })
        .ok_or_else(|| Error::new("This task no longer exists."))?
    }

    /// A bounded opaque identifier from the stage authority, never a log,
    /// credential or a claim from a generated response.
    pub fn observe_release(&self, id: &str, build: &Build, step: Step, source: &str, success: bool) -> Result<()> {
        let ws = self.ws().ok_or_else(|| Error::new("The workspace closed."))?;
        let binding = build.binding()?;
        self.tweak(&ws, id, |_, task| {
            if !relevant(task, &binding) || !identifier(source) {
                return Err(Error::new("This result does not identify the requested build and destination."));
            }
            let record = task.at(RECORD);
            if STEPS.iter().any(|s| *s != step && record.at(s.name()).text("source") == Some(source)) {
                return Err(Error::new("Each stage needs its own check."));
            }
            let observation = json!({"passed":success,"source":source});
            if record.at(step.name()) == &observation {
                return Ok(());
            }
            if STEPS.iter().take_while(|s| **s != step).any(|s| !passed(record, *s)) {
                return Err(Error::new("An earlier release check is missing."));
            }
            let entry = task.object_mut(RECORD);
            for later in STEPS.iter().skip_while(|s| **s != step).skip(1) {
                entry.remove(later.name());
            }
            entry.insert(step.name().to_owned(), observation);
            if step == Step::Publish {
                entry.insert("attempted".into(), true.into());
            }
            Ok(())
        })
        .ok_or_else(|| Error::new("This task no longer exists."))?
    }

    /// The provider still enforces its normal policy and approvals. Reserve
    /// one send, *before* issuing it, under the workspace lock. A failed
    /// flush, cancellation or missing receipt leads to inspection only.
    pub async fn claim_publication(&self, id: &str, build: &Build) -> Result<()> {
        let ws = self.ws().ok_or_else(|| Error::new("The workspace closed."))?;
        let binding = build.binding()?;
        let ready = |t: &Value| {
            relevant(t, &binding)
                && first_open(t.at(RECORD)) == Some(Step::Publish)
                && t.text("status") == Some("working")
                && !t.truthy("gate")
                && t.at("stoppedAt").is_null()
        };
        let claimed = self.tweak(&ws, id, |cx, task| {
            if !ready(task)
                || cx.all().iter().any(|other| {
                    let record = other.at(RECORD);
                    record.truthy("attempted")
                        && record.at("buildId").text("number") == Some(&build.number)
                        && record.at("buildId").text("target") == Some(&build.target)
                })
            {
                return false;
            }
            task.object_mut(RECORD).insert("attempted".into(), true.into());
            true
        });
        if claimed != Some(true)
            || !ws.store().settled().await
            || self.is_closed()
            || ws.is_closing()
            || !self.with(&ws, |cx| cx.find(id).is_some_and(|t| ready(&t) && t.at(RECORD).truthy("attempted")))
        {
            return Err(Error::new(UNCERTAIN));
        }
        Ok(())
    }
}
