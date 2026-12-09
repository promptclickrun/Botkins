// The Botkins harness (Next) sessions the gateway serves, by the engine's own session id.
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

export class NextSessions {
  constructor() {
    this.byEngineId = new Map();
  }
  /**
   * Registers (or updates) one engine session.
   * @param {string} engineId  the engine's session id
   * @param {{ owner?: object, bridge: string, prompt: string, routes: Map<string, string>, maxOutputTokens?: number }} entry
   *   routes: each connection's name → the session's own gateway path for it (e.g. /claude/s/<chat>).
   */
  set(engineId, entry) {
    if (engineId) this.byEngineId.set(engineId, entry);
  }
  get(engineId) {
    return typeof engineId === "string" ? this.byEngineId.get(engineId) : undefined;
  }
  /** Updates the prompt of a registered session (its context and skills change from turn to turn). */
  setPrompt(engineId, prompt) {
    const entry = this.byEngineId.get(engineId);
    if (entry) entry.prompt = prompt;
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

/** The app's one registry: the Next engine registers its sessions, the gateway reads them. */
export const nextSessions = new NextSessions();

/** The gateway route a connection's provider entry points at: /next/c/<name>. */
export function connectionRoute(path) {
  const match = /^\/c\/([A-Za-z0-9_.-]+)(\/.*)?$/.exec(path);
  return match ? { connection: match[1], rest: match[2] ?? "" } : null;
}
