// The Botkins harness sessions the gateway serves, by the engine's own session id.
//
// The engine's config holds one provider per connection and one agent whose system text is
// PROMPT_PLACEHOLDER, so it changes only when connections do and is never rewritten per chat or
// per turn (each write makes the engine reload every folder it serves, seconds each). The
// engine sends `x-opencode-session-id` on every model request, in every format; the gateway
// looks the session up here to put its own prompt in place of the placeholder and to send the
// request on to its own address (its Claude session, its speed). A request from no known
// session is refused.

/** The header the engine names its session in, on every model request. */
export const SESSION_HEADER = "x-opencode-session-id";

/** The stable agent's system text in the engine's config; the gateway puts the session's prompt in its place. */
export const PROMPT_PLACEHOLDER = "<<botkins-session-prompt>>";

// The native warmer appends this transient user message in all three protocols.
// OpenCode 2.3.2 has no separate request-kind header for a keep-alive.
export const WARMING_PROMPT = "Botkins cache keep-alive. Do no work and use no tools. Reply only with OK.";

export function isWarmingRequest(body, api) {
  const history = api === "responses" ? body?.input : body?.messages;
  const last = Array.isArray(history) && history.at(-1);
  if (last?.role !== "user") return false;
  const content = last.content;
  return content === WARMING_PROMPT || (Array.isArray(content) && content.length === 1 &&
    (content[0]?.type === "text" || content[0]?.type === "input_text") && content[0].text === WARMING_PROMPT);
}

export class BotkinsSessions {
  constructor() {
    this.byEngineId = new Map();
  }
  /**
   * Registers (or updates) one engine session.
   * @param {string} engineId  the engine's session id
   * @param {{ owner?: object, bridge: string, prompt: string, compactionPrompt?: string, codeMode?: boolean, deniedNativeTools?: Set<string>, canWarm?: () => boolean, onWarm?: (usage: object) => void, routes: Map<string, string>, maxOutputTokens?: number, outputSchema?: object }} entry
   *   routes: each connection's name → the session's own gateway path for it (e.g. /claude/s/<chat>).
   */
  set(engineId, entry) {
    if (engineId) this.byEngineId.set(engineId, entry);
  }
  get(engineId) {
    return typeof engineId === "string" ? this.byEngineId.get(engineId) : undefined;
  }
  /** Removes a session's entry; given `owner`, only while that session still owns it (a newer one may have taken it). */
  delete(engineId, owner) {
    const entry = this.byEngineId.get(engineId);
    if (entry && (!owner || entry.owner === owner)) this.byEngineId.delete(engineId);
  }
  clear() {
    this.byEngineId.clear();
  }
}

/** The app's one registry: the Botkins harness registers its sessions, the gateway reads them. */
export const botkinsSessions = new BotkinsSessions();

/** The gateway route a connection's provider entry points at: /botkins/c/<name>. */
export function connectionRoute(path) {
  const match = /^\/c\/([A-Za-z0-9_.-]+)(\/.*)?$/.exec(path);
  return match ? { connection: match[1], rest: match[2] ?? "" } : null;
}
