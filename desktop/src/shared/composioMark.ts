// Which apps a Composio call works in. Composio has a few tools for thousands of apps (COMPOSIO_MULTI_EXECUTE_TOOL
// and so on), so the app is in the call's input: GMAIL_FETCH_EMAILS is Gmail. Both apps use it for the typing
// bubble. Only a name in the catalog of the Apps screen counts, so nothing a model writes becomes an address.
export type ComposioKit = { slug: string; name: string; logo: string | null };
export type ComposioKits = ReadonlyMap<string, ComposioKit>;
type Call = { name: string; input?: string };

const TOOL = "[A-Z0-9_]{3,120}";
const matches = (text: string, pattern: RegExp) => [...text.matchAll(pattern)].map((match) => match[1]);

/** The Composio tool a call runs, such as COMPOSIO_SEARCH_TOOLS or, on a server with an app's own tools, GMAIL_SEND_EMAIL. */
function toolOf({ name }: Call): string | undefined {
  const meta = /(?:^|_)(COMPOSIO_[A-Z_]+)$/.exec(name);
  return meta?.[1] ?? /(?:^|__)composio__([A-Z0-9_]+)$/.exec(name)?.[1];
}
export const isComposioCall = (call: Call) => toolOf(call) !== undefined;

/** The app a tool belongs to: the longest name in the catalog it starts with, so REDDIT_ADS_* isn't Reddit. */
function kitOf(tool: string, kits: ComposioKits): ComposioKit | undefined {
  const parts = tool.toLowerCase().split("_");
  for (let end = parts.length; end > 0; end--) {
    const kit = kits.get(parts.slice(0, end).join("_"));
    if (kit) return kit;
  }
}

/** The apps a call works in, in the call's order. Composio itself while it searches or sets up, and none for any other call. */
export function composioApps(call: Call, kits: ComposioKits): ComposioKit[] {
  const tool = toolOf(call);
  if (!tool) return [];
  // The input may be cut short, so it is searched, not parsed.
  const input = call.input ?? "";
  const names = !tool.startsWith("COMPOSIO_") ? [tool]
    : tool === "COMPOSIO_MULTI_EXECUTE_TOOL" ? matches(input, new RegExp(`"tool_slug"\\s*:\\s*"(${TOOL})"`, "g"))
    : tool === "COMPOSIO_GET_TOOL_SCHEMAS" ? matches(/"tool_slugs"\s*:\s*\[([^\]]*)/.exec(input)?.[1] ?? "", new RegExp(`"(${TOOL})"`, "g"))
    : tool === "COMPOSIO_REMOTE_WORKBENCH" ? matches(input, new RegExp(`run_composio_tool\\(\\s*\\\\?["'](${TOOL})`, "g"))
    : tool === "COMPOSIO_PROXY_EXECUTE" ? matches(input, /"toolkit_slug"\s*:\s*"([a-z0-9_]{1,64})"/gi)
    : tool === "COMPOSIO_MANAGE_CONNECTIONS" ? matches(input, /"name"\s*:\s*"([a-z0-9_]{1,64})"/gi)
    : [];
  const found = new Map<string, ComposioKit>();
  for (const name of names) {
    const kit = kitOf(name, kits);
    if (kit) found.set(kit.slug, kit);
  }
  const itself = kits.get("composio");
  return found.size ? [...found.values()] : itself ? [itself] : [];
}
