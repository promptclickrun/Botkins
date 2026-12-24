//! What the host and the phone agree on before they talk: the cryptography of the link, and the
//! address in a pairing code.

pub mod crypto;

/// The address that a pairing code stands for. The phone app reads it (`parsePairingUrl`).
pub fn pairing_url(server_id: &str, public_key: &str, code: &str, hosts: &[String], name: &str) -> String {
    let mut query = url::form_urlencoded::Serializer::new(String::new());
    query.append_pair("v", "1");
    query.append_pair("s", server_id);
    query.append_pair("k", public_key);
    query.append_pair("c", code);
    query.append_pair("h", &hosts.join(","));
    query.append_pair("n", name);
    format!("botkins://pair?{}", query.finish())
}
