// Disposable, tool-free calls for workflow Model steps and routine setup. The caller owns the auxiliary slot.
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

export async function automationReply(ws, choice, { prompt, instructions, deadlineAt, signal }) {
  signal?.throwIfAborted();
  // runnerFor resolves a router internally but doesn't return the concrete choice to native sessions.
  if (typeof choice === "string" || choice?.provider === "botkins-router") {
    choice = await ws.workflows.resolveModelSelection(choice);
    signal?.throwIfAborted();
    if (!choice?.model || choice.provider === "botkins-router") throw new Error("No model available for this check.");
  }
  const { provider, hosted } = await ws.runnerFor(choice);
  signal?.throwIfAborted();
  if (!provider?.openSession) throw new Error("Model provider is unavailable.");
  const folder = join(ws.dir, "files", "workflows");
  mkdirSync(folder, { recursive: true });
  const session = await provider.openSession({
    sessionId: "wf-model-" + randomUUID(),
    established: false,
    hasReplies: false,
    temporary: true,
    sourcesOnly: true,
    unattended: true,
    folder,
    coding: false,
    model: hosted?.model ?? choice,
    ...(hosted && { inference: hosted.inference }),
    approval: "ask",
    instructions,
    context: "",
    tools: [],
    skills: { directories: [], disabled: [] },
    mcpServers: {},
    plugins: [],
    history: () => [],
    handlers: {
      permission: () => ({ allow: false }),
      question: () => { throw new Error("Nobody is watching this step."); },
      planExit: () => ({ approved: false }),
      autoSwitch: () => "no",
      form: () => ({ action: "cancel" }),
    },
  });
  let stop;
  try {
    signal?.throwIfAborted();
    const timeout = deadlineAt === undefined ? 120000 : deadlineAt - Date.now();
    if (timeout <= 0) throw new Error("The check timed out before the model was ready.");
    const stopped = signal && new Promise((_, reject) => {
      stop = () => {
        void Promise.resolve().then(() => session.abort?.()).catch(() => {});
        reject(signal.reason);
      };
      signal.addEventListener("abort", stop, { once: true });
    });
    const response = session.send({ prompt }, timeout);
    const { text } = await (stopped ? Promise.race([response, stopped]) : response);
    return String(text ?? "").trim();
  } finally {
    if (stop) signal.removeEventListener("abort", stop);
    await Promise.resolve().then(() => session.close?.({ discard: true })).catch(() => {});
  }
}
