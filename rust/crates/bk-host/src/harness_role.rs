//! The sole Next harness process. The workspace owns the vault and sends complete key snapshots.
//! Provider CLI choices and endpoint settings are shared files; subprocesses and live keys aren't.

use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use bk_base::{Error, Result, Value, json};
use bk_claude::{
    disk::DiskReport,
    error::PlanError,
    service::{RunConfig, ServiceOptions},
};
use bk_gateway::GatewayOptions;
use bk_integration::{claude::ClaudeSeam, claude_tools::ClaudeTools, copilot, harness, opencode::Relay};
use bk_next::{
    gateway::GatewayPort,
    host::Launcher,
    keys::Keys,
    plans::{ModelSource, Plans},
    serve::{self, RunOptions},
    workspace::Billing,
};
use bk_plans::{
    copilot_cli::Shipped,
    copilot_runtime::Lender,
    held::Held,
    net::Net,
    opencode_server::{Server, Settings},
    provider::Provider,
    providers::{
        claude::Claude,
        copilot::{self as copilot_plan, Copilot},
        opencode::OpenCode,
    },
    resolver::{CliOptions, ProviderCli},
};
use bk_rt::RoleContext;
use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone)]
pub struct HarnessRole {
    pub connect_patience: Duration,
    pub download_engine: bool,
    /// A data folder named by hand, for a trial: Copilot never uses the sign-in in the keychain.
    pub trial: bool,
}

impl Default for HarnessRole {
    fn default() -> Self {
        let defaults = RunOptions::default();
        Self { connect_patience: defaults.connect_patience, download_engine: defaults.download_engine, trial: false }
    }
}

fn catalog(provider: Arc<dyn Provider>) -> ModelSource {
    Arc::new(move |refresh| {
        let provider = provider.clone();
        Box::pin(async move {
            if refresh {
                let _ = provider.refresh_models().await;
            }
            provider.models().await.unwrap_or_default()
        })
    })
}

/// What a run that couldn't write for the disk's sake says: the problem, which is told to the workspace
/// to show and to watch for room (`disk.report` in harness/claude.mjs).
fn disk_report(tell: impl Fn(Value) + Send + Sync + 'static) -> DiskReport {
    Arc::new(move |error, folder, from| {
        let problem = bk_claude::disk::problem_of(error, folder)?;
        tell(json!({ "folder": problem.folder, "code": problem.code, "from": from }));
        Some(problem)
    })
}

/// Claude Code as this process starts it: signed in with the token the person pasted, when there is one.
/// The workspace has the vault, and sends the token with the keys.
fn claude_cli(data: &Path, keys: &Keys) -> Arc<ProviderCli> {
    let keys = keys.clone();
    let mut options = CliOptions::new("claude", Some(&data.join("claude")));
    options.held = Held::claude(move || keys.get("claude"));
    ProviderCli::new(options)
}

fn claude_plan(claude: Arc<Claude>, cli: Arc<ProviderCli>, tools: Arc<ClaudeTools>, folder: PathBuf, notices: Billing) -> ClaudeSeam {
    let provider = Arc::new(move || {
        let (claude, cli, tools, folder) = (claude.clone(), cli.clone(), tools.clone(), folder.clone());
        Box::pin(async move {
            let file = cli.locate().await.map_err(|error| PlanError::api(error.message()))?;
            Ok(RunConfig {
                file,
                env: claude.env().await,
                cwd: folder.join("claude"),
                tmp: Some(folder.join("claude-tmp")),
                bridge: tools,
                report: Some(Arc::new(move |usage| {
                    claude.note_limits(&usage);
                })),
            })
        }) as _
    });
    let mut options = ServiceOptions::new(Arc::new(|line| tracing::debug!(target:"bk_claude", "{line}")));
    options.disk = Some(disk_report(move |problem| notices.disk_problem(&problem)));
    ClaudeSeam::with_provider(provider, options)
}

pub async fn run(ctx: RoleContext, options: HarnessRole, stop: CancellationToken) -> Result<()> {
    let gateway = GatewayOptions {
        version: crate::version().to_owned(),
        keyed_dir: Some(ctx.paths.data_dir().join("keyed")),
        contexts_dir: Some(bk_next::config::engine_data_dir(&ctx.paths.engine_dir()).join("contexts")),
        ..Default::default()
    };
    run_with(ctx, options, stop, gateway, |plans| (Arc::new(plans), None)).await
}

/// Supply a local model transport and an attached engine to exercise the complete role without
/// a provider sign-in. The socket, setup, key and billing paths are the same as in `run`.
pub async fn run_with(
    ctx: RoleContext,
    options: HarnessRole,
    stop: CancellationToken,
    gateway: GatewayOptions,
    configure: impl FnOnce(Plans) -> (Arc<Plans>, Option<Arc<dyn Launcher>>),
) -> Result<()> {
    let data = ctx.paths.data_dir();
    let codex_home = bk_gateway::chatgpt::codex_home(gateway.codex_home.as_deref());
    let folder = ctx.paths.harness_dir();
    let keys = Keys::default();
    let cli = |name: &str| ProviderCli::new(CliOptions::new(name, Some(&data.join(name))));
    let claude_cli = claude_cli(&data, &keys);
    let claude = Arc::new(Claude::new(claude_cli.clone(), Some(data.join("claude/model-limits.json"))));
    let tools = Arc::new(ClaudeTools::default());
    let notices = Billing::default();
    let seam = claude_plan(claude.clone(), claude_cli, tools.clone(), folder.clone(), notices.clone());
    // The workspace signs Copilot in; this process follows it, and gets a pasted token with the keys.
    let pasted = {
        let keys = keys.clone();
        Arc::new(move || keys.get("copilot"))
    };
    let copilot_host = copilot_plan::Host { shipped: Shipped::find(), trial: options.trial, token: Some(pasted), follows_account: true };
    let copilot = Arc::new(Copilot::new(cli("copilot"), Some(data.join("copilot")), Some(data.clone()), copilot_host));
    let lender = Arc::new(Lender::new(copilot.lending()));
    let opencode_cli = cli("opencode");
    let server = Server::new(opencode_cli.clone(), Settings::new(data.join("opencode")));
    let opencode = Arc::new(OpenCode::new(opencode_cli, server.clone()));
    let relay = Arc::new(Relay::new(server.clone(), folder));
    let allowed = std::env::var("BOTKINS_PROVIDERS").unwrap_or_default();
    let enabled = |name: &str| allowed.trim().is_empty() || allowed.split(',').any(|id| id.trim() == name);
    let setup = harness::setup(
        enabled("copilot").then(|| copilot::relay(lender.clone(), Net::shared())),
        enabled("claude").then(|| seam.plan()),
        enabled("opencode").then(|| relay.clone() as _),
    );
    // Whose own program runs the conversation: the ACP programs, and Codex for the sign-ins the gateway can't use (an API key
    // or a cloud).
    let mut agents =
        bk_acp::agents(bk_acp::AgentOptions { data_dir: data.clone(), version: crate::version().to_owned(), machine: bk_plans::cli::Machine::current() });
    agents.push(Arc::new(bk_codex::CodexAgent::new(bk_codex::Options {
        cli: cli("codex"),
        home: Some(codex_home),
        data_dir: Some(data.join("codex")),
        version: crate::version().to_owned(),
    })));
    agents.retain(|agent| enabled(agent.id()));
    let options = RunOptions {
        connect_patience: options.connect_patience,
        download_engine: options.download_engine,
        keys,
        billing: notices,
        supervise_commands: true,
        agents,
    };
    let plans = Plans::with_setup(gateway, options.keys.clone(), options.billing.clone(), setup)
        .with_models("claude", catalog(claude.clone()))
        .with_models("copilot", catalog(copilot.clone()))
        .with_models("opencode", catalog(opencode));
    let (plans, launcher) = configure(plans);
    let result = match launcher {
        None => serve::run(ctx, options, plans.clone(), stop).await,
        Some(launcher) => serve::run_with_launcher(ctx, options, plans.clone(), stop, Some(launcher)).await,
    };
    // The normal path already shut down the gateway with the host. Cover startup failures too.
    plans.shutdown().await;
    relay.shutdown().await;
    server.stop().await;
    lender.stop().await;
    copilot.stop().await;
    seam.stop().await;
    tools.shutdown().await;
    claude.stop().await;
    result.map_err(|error| Error::new(error.message))
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::*;

    /// 0.18.2 put a pasted token in the environment of every tool. The chats' process has no vault, so
    /// without this a person with only a pasted token was signed in and no chat answered.
    #[tokio::test]
    async fn a_pasted_claude_token_reaches_the_claude_code_that_runs_the_chats() {
        let dir = tempfile::tempdir().unwrap();
        let keys = Keys::default();
        let cli = claude_cli(dir.path(), &keys);
        let claude = Claude::new(cli, None);
        let held = |env: std::collections::BTreeMap<String, String>| {
            ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"].map(|name| env.get(name).filter(|value| value.contains("made-up")).cloned())
        };
        assert_eq!(held(claude.env().await), [None, None]);
        keys.replace(&json!({"keys": {"claude": "made-up-plan-token"}}));
        assert_eq!(held(claude.env().await), [Some("made-up-plan-token".into()), None]);
        keys.replace(&json!({"keys": {"claude": "sk-ant-api-made-up"}}));
        assert_eq!(held(claude.env().await), [None, Some("sk-ant-api-made-up".into())]);
        keys.replace(&json!({"keys": {}}));
        assert_eq!(held(claude.env().await), [None, None], "signed out");
    }

    #[test]
    fn a_run_that_cannot_write_for_the_disks_sake_tells_the_workspace() {
        let told = Arc::new(Mutex::new(Vec::new()));
        let heard = told.clone();
        let report = disk_report(move |problem| heard.lock().unwrap().push(problem));
        let full = std::io::Error::from(std::io::ErrorKind::StorageFull);
        assert_eq!(report(&full, "/scratch/claude-tmp/", "Claude Code runs").unwrap().code, "ENOSPC");
        assert!(report(&std::io::Error::from(std::io::ErrorKind::NotFound), "/scratch/", "Claude Code runs").is_none());
        assert_eq!(*told.lock().unwrap(), [json!({"folder": "/scratch/claude-tmp", "code": "ENOSPC", "from": "Claude Code runs"})]);
    }
}
