// Disposable, tool-free calls for workflow Model steps and routine setup. The caller owns the auxiliary slot.
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

export async function automationReply(ws, choice, { prompt, instructions, timeout = 120000, signal }) {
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
  const stop = () => { void Promise.resolve().then(() => session.abort?.()).catch(() => {}); };
  try {
    signal?.throwIfAborted();
    signal?.addEventListener("abort", stop, { once: true });
    const { text } = await session.send({ prompt }, timeout);
    return String(text ?? "").trim();
  } finally {
    signal?.removeEventListener("abort", stop);
    await session.close?.({ discard: true }).catch(() => {});
  }
}
