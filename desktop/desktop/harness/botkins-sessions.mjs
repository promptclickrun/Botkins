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

// Once a call reaches the engine it may start immediately, before its tool event reaches the host.
const endings = new Set(["error", "message_stop", "message_delta", "response.completed", "response.incomplete", "response.failed"]);

/** Expose the current response to steering until a tool or terminal frame goes through. */
export function trackGeneration(session, response) {
  const clear = () => {
    if (session.generation === generation) delete session.generation;
  };
  const generation = {
    hold() {
      if (session.generation !== generation || response.destroyed || response.writableEnded) return;
      clear();
      // Hold back a racing tool call until the local interrupt is acknowledged.
      // end() normally uncorks a ServerResponse even when its caller corked it.
      const end = response.end;
      let ending;
      response.cork();
      response.end = (...args) => { ending = args; return response; };
      return interrupted => {
        response.end = end;
        if (response.destroyed) return;
        if (interrupted) return response.destroy();
        response.uncork();
        if (ending) response.end(...ending);
      };
    },
  };
  session.generation = generation;
  response.once("finish", clear);
  response.once("close", clear);
  return event => {
    if (session.generation !== generation) return;
    if (!event || event.error || endings.has(event.type) || event.content_block?.type?.includes("tool") ||
        event.item?.type?.includes("call") || event.type?.includes("call") ||
        event.choices?.some(choice => choice?.finish_reason || choice?.delta?.tool_calls || choice?.delta?.function_call)) clear();
  };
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
