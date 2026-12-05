import { defineCapability } from "./index.mjs";

// The send loop calls these at the same boundaries as PiSession.send. SDK session_start
// happens during warmup, before the first prompt or its turn lease exists.
export const lifecycle = ctx => ({
  start: prompt => ctx.host("gate.sessionStart", { prompt }),
  prompt: prompt => ctx.host("gate.prompt", { prompt }),
  stop: () => ctx.host("gate.agentStop", {}),
  error: message => ctx.host("gate.errorOccurred", { message }),
});

// The IPC router passes the original sessionId and lease with the request arguments.
// Check again after an async hook so an answer cannot be delivered to a replacement turn.
const checked = fn => async (args, session) => {
  const gate = session.gate;
  if (!gate.matches(args)) throw Error("Expired gate request");
  const result = await fn(gate, args);
  if (!gate.matches(args)) throw Error("Expired gate request");
  return result;
};

export default defineCapability({
  id: "hooks",
  extension(pi, ctx) {
    pi.on("tool_call", async event => {
      const info = pi.getAllTools().find(tool => tool.name === event.toolName);
      try {
        const answer = await ctx.host("gate.before", { ...event, sourceInfo: info?.sourceInfo,
          managed: !!(event.managed || info?.managedApprovalRequired) });
        if (answer === true) return;
        if (answer?.input && !answer.deny) {
          for (const key of Object.keys(event.input)) delete event.input[key];
          Object.assign(event.input, answer.input);
          return { input: event.input };
        }
        return { block: true, reason: answer?.reason || "The person didn't allow this." };
      } catch { return { block: true, reason: "The tool approval is no longer active." }; }
    });
    pi.on("tool_result", async event => {
      try { return await ctx.host("gate.after", event) ?? undefined; }
      catch { return { content: [{ type: "text", text: "Tool output withheld." }], details: {}, isError: true }; }
    });
  },
  host: {
    "gate.before": checked((gate, args) => gate.before(args)),
    "gate.after": checked((gate, args) => gate.after(args)),
    "gate.prompt": checked((gate, { prompt }) => gate.prompt(prompt)),
    "gate.sessionStart": checked((gate, { prompt }) => gate.sessionStart(prompt)),
    "gate.agentStop": checked(gate => gate.agentStop()),
    "gate.errorOccurred": checked((gate, { message }) => gate.errorOccurred(message)),
    // Only the main process observes release or process death. The child cannot end a runtime.
  },
});
