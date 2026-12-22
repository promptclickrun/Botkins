//! A server's working folder that an imported file gives from its own folder.

use bk_mcp::servers::parse_servers;
use serde_json::json;

#[test]
fn a_relative_working_folder_is_read_from_the_files_folder() {
    let base = std::env::temp_dir().join("an import");
    let given = json!({"mcpServers": {"near": {"command": "node", "cwd": "sub/../bin"}}});
    let parsed = parse_servers(&given, Some(&base), &mut |_, _, value, _, _| Ok(value.to_owned())).expect("the servers");
    assert_eq!(parsed[0].server.get("cwd").and_then(|cwd| cwd.as_str()), base.join("bin").to_str());
}
