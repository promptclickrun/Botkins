/** Whether a tool name is a deferred-tool lookup (`tool_search`, `tool_get`, `ToolSearch`). */
export function isLookupTool(name: unknown): boolean;
/** What kind of work a tool call is, from its name ("command", "read", "edit", …); "tool" when unknown, null for bookkeeping. */
export function toolKind(name: unknown): string | null;
