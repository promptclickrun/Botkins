//! A tool as the policy code looks at it: the JSON a tool-like object has in JavaScript.
//!
//! The JavaScript host passes tools around as objects with `name`, `family`, `description`,
//! `parameters` and a few optional fields. [`bk_core::Tool`] holds the first four as fields and the
//! rest in its `about`, so every function that follows tool-policy.mjs or tool-defer.mjs reads this
//! view instead.
//!
//! The keys a feature can put in `Tool::about`, and what each one means here:
//!
//! - `family`: the family when it is not one of the static names (`mcp:slug`, `composio`).
//! - `shortDescription`, `fullDescription`, `fullParameters`, `inputExamples`, `searchHint`: how the
//!   tool is told of when it is found on demand.
//! - `mcpServer`: the name of the MCP server the tool comes from.
//! - `annotations`, `sourceMeta`: the server's own hints (`readOnlyHint`, `destructiveHint`).
//! - `interactionScope`: when several calls of tools that ask the person may be asked on one card,
//!   the kind of what they ask (`"question"`, or the connector's key). See [`crate::services::Prepared`].

use bk_base::{Json, JsonMut, Map, Value};
use bk_core::Tool;

/// The tool as JSON, in the field order JavaScript objects of tools have.
pub fn view(tool: &Tool) -> Value {
    let mut out = Map::new();
    out.put("name", tool.name.clone());
    if let Some(family) = tool.about.get("family").cloned().or_else(|| tool.family.map(Value::from)) {
        out.put("family", family);
    }
    out.put("description", tool.description.clone());
    out.put("parameters", tool.parameters.clone());
    for (key, value) in &tool.about {
        if key != "family" && key != "interactionScope" {
            out.insert(key.clone(), value.clone());
        }
    }
    if let Some(read_only) = tool.read_only {
        out.put("readOnly", read_only);
    }
    Value::Object(out)
}

/// The tool's own name as the model is told it.
pub fn name_of(tool: &Value) -> &str {
    tool.text("name").unwrap_or_default()
}
