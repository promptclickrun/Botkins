//! A job's setup commands run under this computer's watch, as its other commands do (`runSetup` of `jobs.mjs`,
//! through `supervisedRun`): they wait their turn, count, show in the list of running commands and can be stopped.

use std::{path::Path, sync::Arc, time::Duration};

use bk_base::{Json, Map};
use bk_compute::{
    host::{Compute, Request},
    supervise::{Supervise, supervised_run},
};
use bk_core::BoxFuture;
use bk_projects::others::{SetupRan, Supervisor};

pub struct SetupRuns {
    compute: Arc<Compute>,
}

impl SetupRuns {
    pub fn new(compute: Arc<Compute>) -> Arc<Self> {
        Arc::new(Self { compute })
    }
}

impl Supervisor for SetupRuns {
    fn run(&self, command: &str, cwd: &Path, env: &[(String, String)], context: &Map) -> Option<BoxFuture<bk_base::Result<SetupRan>>> {
        let (file, flags): (&str, &[&str]) = if cfg!(windows) { ("cmd.exe", &["/d", "/s", "/c"]) } else { ("/bin/sh", &["-c"]) };
        let args: Vec<String> = flags.iter().map(|flag| (*flag).to_owned()).chain([command.to_owned()]).collect();
        let text = |key: &str| context.text(key).map(str::to_owned);
        let options = Supervise {
            command: Some(command.to_owned()),
            cwd: Some(cwd.to_path_buf()),
            env: Some(
                std::env::vars_os().filter_map(|(key, value)| Some((key.into_string().ok()?, value.into_string().ok()?))).chain(env.iter().cloned()).collect(),
            ),
            timeout: context.get("timeoutMs").and_then(bk_base::Value::as_u64).map(Duration::from_millis),
            request: Request { project: text("project"), bot: text("bot"), chat: text("chat"), tool: text("tool"), ..Request::default() },
            ..Supervise::default()
        };
        let compute = self.compute.clone();
        Some(Box::pin(async move {
            let ran = supervised_run(&compute, file, &args, options).await?;
            Ok(SetupRan { code: ran.outcome.code.map_or(1, i64::from), stdout: ran.stdout, stderr: ran.stderr })
        }))
    }
}
