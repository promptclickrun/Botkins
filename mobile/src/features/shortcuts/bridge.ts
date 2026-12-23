import { requireOptionalNativeModule, type EventSubscription } from "expo-modules-core";
import { AppState } from "react-native";
import type { ShortcutAttachment } from "./chat";

type Fields = {
  id: string;
  action: "hosts" | "catalog" | "send" | "voice" | "open" | "workflows" | "workflow";
  host?: string;
  bot?: string;
  botHost?: string;
  destination?: "latest" | "new";
  modelHost?: string;
  model?: string;
  effort?: string;
  prompt?: string;
  attachments?: string;
  workflow?: string;
  inputs?: string;
  wait?: string;
  notify?: string;
  models?: string;
};
type Native = {
  take(voice: boolean): Promise<Fields[]>;
  isPending(id: string): Promise<boolean>;
  finish(id: string, result: string, error: string | null): Promise<void>;
  addListener(name: "changed", fn: (event: { finished: string }) => void): EventSubscription;
};
const native = requireOptionalNativeModule<Native>("BotkinsShortcuts");

function parseAttachments(raw?: string): ShortcutAttachment[] {
  if (!raw?.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("The shortcut attachments could not be read.");
  }
  if (!Array.isArray(parsed)) throw new Error("The shortcut attachments could not be read.");
  const items: ShortcutAttachment[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object") continue;
    const { name, uri } = entry as Record<string, unknown>;
    if (typeof uri === "string" && uri.trim()) {
      items.push({ name: typeof name === "string" && name.trim() ? name.trim() : "attachment", uri });
    }
  }
  return items;
}

async function run(fields: Fields, signal: AbortSignal): Promise<string> {
  if (fields.action === "hosts") {
    const { shortcutHosts } = await import("@/state/link");
    return JSON.stringify(await shortcutHosts());
  }
  if (fields.action === "open") {
    const { startOpenShortcut } = await import("./open");
    await startOpenShortcut(fields.host, fields.bot, fields.destination ?? "latest", signal, fields.botHost);
    return "";
  }
  const { shortcutLink } = await import("@/state/link");
  const { host, name, link } = await shortcutLink(fields.host);
  try {
    signal.throwIfAborted();
    if (fields.action === "workflows") {
      const { shortcutWorkflows } = await import("./workflow");
      return JSON.stringify({ host, name, ...(await shortcutWorkflows(link)) });
    }
    if (fields.action === "workflow") {
      const { runWorkflowShortcut } = await import("./workflow");
      return await runWorkflowShortcut(link, { workflow: fields.workflow ?? "", inputs: fields.inputs, wait: fields.wait === "yes" }, signal);
    }
    const { sendShortcut, shortcutCatalog } = await import("./chat");
    if (fields.action === "catalog") return JSON.stringify({ host, name, ...(await shortcutCatalog(link, fields.models === "yes")) });
    if (fields.modelHost && fields.modelHost !== host) throw new Error("Choose a model from the agent’s computer.");
    // Before a file is uploaded or a chat is made: the shortcut answers with what to turn on.
    await (await import("@/state/aiPermit")).requireAI();
    return await sendShortcut(
      link,
      {
        ...fields,
        prompt: fields.prompt ?? "",
        attachments: parseAttachments(fields.attachments),
        wait: fields.wait === "yes",
        notify: fields.notify !== "no",
      },
      signal,
    );
  } finally {
    link.stop();
  }
}

/** Foreground navigation/voice requests are claimed only by a mounted scene. Other work may run with no window. */
export function listenForShortcuts(voice: boolean, onVoice?: () => void) {
  if (!native) return;
  const bridge = native;
  const active = new Map<string, AbortController>();
  let disposed = false;
  let generation = 0;
  async function drain() {
    if (disposed || (voice && AppState.currentState !== "active")) return;
    const epoch = generation;
    for (const request of await bridge.take(voice)) {
      if (disposed || epoch !== generation) {
        void bridge.finish(request.id, "", "Shortcut cancelled.");
        continue;
      }
      const controller = new AbortController();
      active.set(request.id, controller);
      // A cancellation can arrive between the native claim and its delivery to JS.
      void (async () => {
        const pending = () => bridge.isPending(request.id);
        const call = request.action === "voice";
        const timeout = call ? setTimeout(() => {
          if (controller.signal.aborted) return;
          controller.abort();
          void voiceError("Your computer could not be reached. Try again.");
        }, 9_000) : undefined;
        async function voiceError(message: string) {
          const { showToast } = await import("@/state/store");
          if (await pending() && !disposed && epoch === generation && AppState.currentState === "active") showToast(message, "error");
        }
        try {
          if (!(await pending()) || controller.signal.aborted) return;
          if (call) {
            onVoice?.();
            const { startVoiceShortcut } = await import("./voice");
            await startVoiceShortcut(request.host, request.bot, controller.signal, pending);
            await bridge.finish(request.id, "", null);
          } else {
            await bridge.finish(request.id, await run(request, controller.signal), null);
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : "The shortcut could not finish.";
          if (call && !controller.signal.aborted) await voiceError(message);
          await bridge.finish(request.id, "", message);
        } finally {
          clearTimeout(timeout);
          active.delete(request.id);
        }
      })();
    }
  }
  const sub = bridge.addListener("changed", event => {
    if (event.finished) active.get(event.finished)?.abort();
    else void drain();
  });
  function cancelForeground() {
    generation++;
    for (const [id, controller] of active) {
      controller.abort();
      void bridge.finish(id, "", "Shortcut cancelled.");
    }
  }
  const foreground = voice ? AppState.addEventListener("change", state => {
    if (state === "active") void drain();
    else if (state === "background") cancelForeground();
  }) : undefined;
  void drain();
  return () => {
    disposed = true;
    if (voice) cancelForeground();
    foreground?.remove();
    sub.remove();
  };
}
