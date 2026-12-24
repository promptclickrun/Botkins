//! The Claude plan can discover the caller's tools, but cannot execute them. A capability
//! lives for one Claude run and is withdrawn even when a request is cancelled.

use bk_base::{Value, json};
use bk_claude::{
    bridge::{Endpoint, ToolBridge},
    error::PlanError,
    tools::ListedTool,
};
use bk_next::bridge::{Bridge, BridgeCall, ToolHandler};
use bk_proto::session::{ToolAnswer, ToolCard};
use futures_util::future::BoxFuture;
use std::sync::Arc;
use tokio::sync::OnceCell;
use tokio_util::sync::CancellationToken;

struct Refuse;
impl ToolHandler for Refuse {
    fn call(&self, _: BridgeCall, _: CancellationToken) -> BoxFuture<'static, ToolAnswer> {
        Box::pin(async { ToolAnswer { is_error: true, content: vec![json!({"type":"text","text":"The program that asked runs its own tools."})] } })
    }
}

struct Listing {
    server: Arc<Bridge>,
    name: String,
    url: String,
    headers: Value,
}

impl Endpoint for Listing {
    fn url(&self) -> &str {
        &self.url
    }
    fn headers(&self) -> &Value {
        &self.headers
    }
    fn close(&self) {
        self.server.close(&self.name);
    }
}

impl Drop for Listing {
    fn drop(&mut self) {
        self.close();
    }
}

#[derive(Default)]
pub struct ClaudeTools(OnceCell<Arc<Bridge>>);

impl ClaudeTools {
    pub async fn shutdown(&self) {
        if let Some(bridge) = self.0.get() {
            bridge.shutdown().await;
        }
    }
}

impl ToolBridge for ClaudeTools {
    fn open<'a>(&'a self, tools: &'a [ListedTool]) -> BoxFuture<'a, Result<Arc<dyn Endpoint>, PlanError>> {
        Box::pin(async move {
            let server = self
                .0
                .get_or_try_init(|| async { Bridge::start(Arc::new(Refuse)).await.map(Arc::new) })
                .await
                .map_err(|_| PlanError::api("Could not start the Claude tool bridge."))?;
            let name = format!("claude-{:032x}", u128::from_le_bytes(bk_base::random_bytes()));
            let cards = tools
                .iter()
                .map(|tool| ToolCard {
                    name: tool.name.clone(),
                    description: tool.description.clone(),
                    parameters: tool.parameters.clone(),
                    ..Default::default()
                })
                .collect();
            let endpoint = server.open(&name, cards, None);
            let headers = json!({"Authorization":endpoint.authorization()});
            Ok(Arc::new(Listing { server: server.clone(), name, url: endpoint.url, headers }) as Arc<dyn Endpoint>)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_run_can_only_list_its_own_tools_until_it_closes() {
        let bridge = ClaudeTools::default();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let tool =
            ListedTool { name: "fixture".into(), description: "test".into(), parameters: json!({"type":"object"}), defer_loading: false, input_examples: None };
        let first = bridge.open(&[tool]).await.unwrap();
        let second = bridge.open(&[]).await.unwrap();
        let post = |endpoint: &dyn Endpoint, method: &str| {
            client
                .post(endpoint.url())
                .header("Authorization", endpoint.headers()["Authorization"].as_str().unwrap())
                .json(&json!({"jsonrpc":"2.0","id":1,"method":method,"params":{"name":"fixture","arguments":{}}}))
        };
        let list = post(&*first, "tools/list").send().await.unwrap().json::<Value>().await.unwrap();
        assert_eq!(list["result"]["tools"][0]["name"], "fixture");
        let reply = post(&*first, "tools/call").send().await.unwrap().text().await.unwrap();
        assert!(reply.contains("runs its own tools"), "{reply}");
        first.close();
        assert!(!post(&*first, "tools/list").send().await.unwrap().status().is_success());
        let list = post(&*second, "tools/list").send().await.unwrap().json::<Value>().await.unwrap();
        assert_eq!(list["result"]["tools"], json!([]));
        bridge.shutdown().await;
    }
}
