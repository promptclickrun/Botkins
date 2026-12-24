//! OpenCode as a model provider: the model services the person connected in their own OpenCode. The plan
//! side of `desktop/desktop/providers/opencode/index.mjs`; the server and its services are
//! [`crate::opencode_server`], which the relay for other harnesses shares.

use std::sync::Arc;

use bk_base::{Result, Value};
use bk_core::BoxFuture;

use crate::{
    opencode_server::{Server, install_channel},
    provider::{CliInfo, Provider, ServiceOptions, ready},
    resolver::ProviderCli,
    updates::Install,
};

/// How OpenCode is installed.
pub fn install() -> Install {
    Install {
        command: Some("curl -fsSL https://opencode.ai/install | bash".to_owned()),
        url: Some("https://opencode.ai".to_owned()),
        npm_package: Some("opencode-ai".to_owned()),
        self_update_args: Vec::new(),
        channel: Some(install_channel()),
    }
}

/// The person's own OpenCode.
pub struct OpenCode {
    cli: Arc<ProviderCli>,
    server: Server,
}

impl OpenCode {
    pub fn new(cli: Arc<ProviderCli>, server: Server) -> Self {
        Self { cli, server }
    }

    /// The server, which the relay for other harnesses uses too.
    pub fn server(&self) -> Server {
        self.server.clone()
    }
}

impl Provider for OpenCode {
    fn id(&self) -> &str {
        "opencode"
    }

    fn name(&self) -> String {
        "OpenCode".to_owned()
    }

    fn description(&self) -> String {
        "Any model you connect in OpenCode: its own free and paid models, API keys and other plans.".to_owned()
    }

    // The person adds OpenCode themselves: it starts a server of its own, and its list of models can be long.
    fn default_enabled(&self) -> bool {
        false
    }

    fn status(&self) -> BoxFuture<Result<Value>> {
        let server = self.server.clone();
        Box::pin(async move { server.status().await })
    }

    fn models(&self) -> BoxFuture<Result<Vec<Value>>> {
        let server = self.server.clone();
        Box::pin(async move { server.models().await })
    }

    fn refresh_models(&self) -> BoxFuture<Result<()>> {
        self.server.refresh_models();
        ready(Ok(()))
    }

    fn services(&self, query: &str) -> BoxFuture<Result<Value>> {
        let (server, query) = (self.server.clone(), query.to_owned());
        Box::pin(async move { server.services(&query).await })
    }

    fn connect_service(&self, service: &str, options: ServiceOptions) -> BoxFuture<Result<Value>> {
        let (server, service) = (self.server.clone(), service.to_owned());
        Box::pin(async move { server.connect_service(&service, options.key.as_deref(), options.method.as_deref(), options.open.as_ref()).await })
    }

    fn finish_service(&self, service: &str, attempt: &str, code: &Value) -> BoxFuture<Result<Value>> {
        let (server, service, attempt, code) = (self.server.clone(), service.to_owned(), attempt.to_owned(), code.clone());
        Box::pin(async move { server.finish_service(&service, &attempt, &code).await })
    }

    fn cancel_service(&self, service: &str) -> BoxFuture<Result<()>> {
        self.server.cancel_service(service);
        ready(Ok(()))
    }

    fn disconnect_service(&self, service: &str) -> BoxFuture<Result<()>> {
        let (server, service) = (self.server.clone(), service.to_owned());
        Box::pin(async move { server.disconnect_service(&service).await })
    }

    fn is_busy(&self) -> bool {
        self.server.is_busy()
    }

    fn cli(&self) -> Option<Arc<ProviderCli>> {
        Some(self.cli.clone())
    }

    fn cli_info(&self) -> Option<CliInfo> {
        Some(CliInfo { command: "opencode".to_owned(), bundled: false, install: install(), version_args: Vec::new() })
    }

    /// Switched off: the server is let go; the next use starts it again.
    fn stop(&self) -> BoxFuture<()> {
        let server = self.server.clone();
        Box::pin(async move { server.stop().await })
    }
}
