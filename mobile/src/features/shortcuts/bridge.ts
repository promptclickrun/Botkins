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
  if (fields.action === "voice") {
    const { startVoiceShortcut } = await import("./voice");
    await startVoiceShortcut(fields.host, fields.bot, signal);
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
export function listenForShortcuts(voice: boolean) {
  if (!native) return;
  const bridge = native;
  const active = new Map<string, AbortController>();
  async function drain() {
    if (voice && AppState.currentState !== "active") return;
    for (const request of await bridge.take(voice)) {
      const controller = new AbortController();
      active.set(request.id, controller);
      // A cancellation can arrive between the native claim and its delivery to JS.
      void (async () => {
        try {
          if (await bridge.isPending(request.id)) {
            const value = await run(request, controller.signal);
            await bridge.finish(request.id, value, null);
          }
        } catch (error) {
          await bridge.finish(request.id, "", error instanceof Error ? error.message : "The shortcut could not finish.");
        } finally {
          active.delete(request.id);
        }
      })();
    }
  }
  const sub = bridge.addListener("changed", event => {
    if (event.finished) active.get(event.finished)?.abort();
    else void drain();
  });
  const foreground = voice ? AppState.addEventListener("change", state => { if (state === "active") void drain(); }) : undefined;
  void drain();
  return () => {
    foreground?.remove();
    sub.remove();
  };
}
