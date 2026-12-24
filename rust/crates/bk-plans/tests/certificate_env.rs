//! Codex, Copilot, Grok, Kiro, Antigravity, fx and OpenCode are started with this environment. A company's
//! certificate file that the person names in their own must reach them, as it did from the JavaScript host.

use std::collections::BTreeMap;

use bk_plans::cli::{Login, Machine, cli_env};

#[tokio::test]
async fn the_certificate_files_a_person_names_reach_the_programs() {
    let named = [("NODE_EXTRA_CA_CERTS", "/company/extra.pem"), ("SSL_CERT_FILE", "/company/store.pem"), ("SSL_CERT_DIR", "/company/certs")];
    let env = named.iter().chain(&[("PATH", ""), ("HOME", "/nobody")]).map(|&(name, value)| (name.to_owned(), value.to_owned())).collect();
    let machine =
        Machine { env, home: "/nobody".into(), platform: bk_core::platform().to_owned(), system_dirs: Some(Vec::new()), login: Some(Login::default()) };
    let given: BTreeMap<String, String> = cli_env(&machine, &[("BOTKINS_BOT_ID", Some("a-bot"))]).await;
    for (name, value) in named {
        assert_eq!(given.get(name).map(String::as_str), Some(value), "{name}");
    }
}
