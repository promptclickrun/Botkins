//! Public native-client registrations installed by the administrator of this computer.
//!
//! Follows `desktop/desktop/oauth-clients.mjs`.

use std::path::{Path, PathBuf};

use bk_base::{Json, Result, Value, refuse};
use url::Url;

/// What the administrator registered for one server.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Approved {
    pub client_id: String,
    /// As it was written: it is sent as it is on both legs of the code exchange.
    pub redirect_uri: String,
    pub callback: Url,
    pub scope: String,
}

fn default_file() -> PathBuf {
    if cfg!(target_os = "macos") {
        PathBuf::from("/Library/Application Support/Botkins/mcp-oauth-clients.json")
    } else if cfg!(windows) {
        let base = std::env::var("ProgramData").ok().filter(|value| !value.is_empty()).unwrap_or_else(|| "C:\\ProgramData".to_owned());
        PathBuf::from(base).join("Botkins").join("mcp-oauth-clients.json")
    } else {
        PathBuf::from("/etc/botkins/mcp-oauth-clients.json")
    }
}

fn invalid() -> bk_base::Error {
    bk_base::Error::new("Ask your administrator to check the MCP OAuth client configuration.")
}

fn address(value: &Value) -> Option<String> {
    Url::parse(value.as_str()?).ok().map(|url| url.as_str().to_owned())
}

fn scope_token(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|byte| matches!(byte, 0x21 | 0x23..=0x5b | 0x5d..=0x7e))
}

/// The registration for a server at `server_url` whose sign-in is `issuer`'s, if the administrator made one.
/// The file is `BOTKINS_MCP_OAUTH_CLIENTS_FILE` when that is set, else the one for this system.
pub async fn approved_client(server_url: &str, issuer: &str) -> Result<Option<Approved>> {
    let over = std::env::var("BOTKINS_MCP_OAUTH_CLIENTS_FILE").ok().filter(|value| !value.is_empty());
    approved_client_in(over.as_deref(), server_url, issuer).await
}

/// [`approved_client`] with the file named by the caller.
pub async fn approved_client_in(over: Option<&str>, server_url: &str, issuer: &str) -> Result<Option<Approved>> {
    let file = over.map_or_else(default_file, PathBuf::from);
    if !Path::new(&file).is_absolute() {
        return Err(invalid());
    }
    let config: Value = match tokio::fs::read_to_string(&file).await {
        Ok(text) => serde_json::from_str(&text).map_err(|_| invalid())?,
        Err(error) if over.is_none() && error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(invalid()),
    };
    let Some(clients) = config.get("clients").and_then(Value::as_array) else { refuse!("Ask your administrator to check the MCP OAuth client configuration.") };
    let (server, issuer) = (address(&Value::from(server_url)), address(&Value::from(issuer)));
    let matches: Vec<&Value> = clients.iter().filter(|item| address(item.at("serverUrl")) == server && address(item.at("issuer")) == issuer).collect();
    let item = match matches.as_slice() {
        [] => return Ok(None),
        [one] => *one,
        _ => return Err(invalid()),
    };
    let client_id = item.text("clientId").unwrap_or("");
    let scopes = item.at("scopes").as_array();
    let valid_scopes = scopes.is_some_and(|scopes| scopes.iter().all(|scope| scope.as_str().is_some_and(scope_token)));
    if bk_base::js::trim(client_id).is_empty() || client_id.chars().any(|c| c.is_control() && (c as u32) < 0x20 || c == '\u{7f}') || !valid_scopes {
        return Err(invalid());
    }
    // Keep the registered spelling for both legs of the code exchange. Bind only a loopback socket.
    let redirect_uri = item.text("redirectUri").ok_or_else(invalid)?;
    let callback = Url::parse(redirect_uri).map_err(|_| invalid())?;
    let loopback = matches!(callback.host_str(), Some("127.0.0.1" | "[::1]" | "localhost"));
    if callback.scheme() != "http"
        || !loopback
        || !callback.username().is_empty()
        || callback.password().is_some()
        || redirect_uri.contains('?')
        || redirect_uri.contains('#')
        || callback.port() == Some(0)
    {
        return Err(invalid());
    }
    let mut scope: Vec<&str> = Vec::new();
    for item in scopes.into_iter().flatten().filter_map(Value::as_str) {
        if !scope.contains(&item) {
            scope.push(item);
        }
    }
    Ok(Some(Approved { client_id: client_id.to_owned(), redirect_uri: redirect_uri.to_owned(), callback, scope: scope.join(" ") }))
}

#[cfg(test)]
mod tests {
    use bk_base::json;

    use super::*;

    async fn with(config: &Value) -> (tempfile::TempDir, String) {
        let dir = tempfile::tempdir().expect("a folder");
        let file = dir.path().join("clients.json");
        std::fs::write(&file, config.to_string()).expect("a file");
        let name = file.to_string_lossy().into_owned();
        (dir, name)
    }

    fn client(extra: Value) -> Value {
        let mut base = json!({"serverUrl":"https://mcp.test/mcp","issuer":"https://login.test","clientId":"abc","redirectUri":"http://127.0.0.1:47000/cb","scopes":["a","b","a"]});
        for (name, value) in extra.as_object().into_iter().flatten() {
            base[name] = value.clone();
        }
        base
    }

    #[tokio::test]
    async fn a_registration_is_found_by_server_and_issuer() {
        let (_dir, file) = with(&json!({"clients":[client(json!({}))]})).await;
        let found = approved_client_in(Some(&file), "https://mcp.test/mcp", "https://login.test/").await.expect("valid").expect("found");
        assert_eq!((found.client_id.as_str(), found.scope.as_str(), found.redirect_uri.as_str()), ("abc", "a b", "http://127.0.0.1:47000/cb"));
        assert_eq!(approved_client_in(Some(&file), "https://other.test/", "https://login.test").await.expect("valid"), None);
    }

    #[tokio::test]
    async fn a_registration_that_could_leave_the_computer_is_refused() {
        for extra in [
            json!({"redirectUri":"https://127.0.0.1:1/cb"}),
            json!({"redirectUri":"http://evil.test/cb"}),
            json!({"redirectUri":"http://127.0.0.1:0/cb"}),
            json!({"redirectUri":"http://127.0.0.1:1/cb?x=1"}),
            json!({"clientId":"  "}),
            json!({"scopes":["a b"]}),
        ] {
            let (_dir, file) = with(&json!({"clients":[client(extra)]})).await;
            let error = approved_client_in(Some(&file), "https://mcp.test/mcp", "https://login.test").await.expect_err("refused");
            assert_eq!(error.message(), "Ask your administrator to check the MCP OAuth client configuration.");
        }
        let (_dir, file) = with(&json!({"clients":[client(json!({})), client(json!({}))]})).await;
        assert!(approved_client_in(Some(&file), "https://mcp.test/mcp", "https://login.test").await.is_err());
        assert!(approved_client_in(Some("relative.json"), "https://mcp.test/mcp", "https://login.test").await.is_err());
        assert!(approved_client_in(Some("/no/such/file.json"), "https://mcp.test/mcp", "https://login.test").await.is_err());
    }
}
