// What Read aloud says for a bot's message. A card-only message (`textFromCards`) already carries
// its cards' words as text (the computer's summarizeA2uiSurface). A message with words of its own
// says them, then each approval card it shows, so a decision is never left unheard. Other cards
// stay quiet: a status card read out each time is noise. Pure (no React Native), so
// tests/read-aloud-text.test.ts runs it.
import type { A2uiSurface, Message } from "@/link/types";
import { resolveDynamicString } from "../../../link-host/a2ui.mjs";

const said = (value: unknown, data: Record<string, unknown>) => (value === undefined ? "" : resolveDynamicString(value, data).trim());
const sentence = (text: string) => (/[.!?…]$/.test(text) ? text : text + ".");

/** "Approval: Ship relay v2. Deploy relay v2 to prod." for each approval card on the surfaces. */
export function approvalCardLines(surfaces: readonly A2uiSurface[] | undefined): string[] {
  const lines: string[] = [];
  for (const surface of surfaces ?? []) {
    if (!surface || (surface as { deleted?: boolean }).deleted || !Array.isArray(surface.components)) continue;
    const data = (surface.dataModel ?? {}) as Record<string, unknown>;
    for (const component of surface.components) {
      if (component?.component !== "ApprovalCard") continue;
      const card = component as Record<string, unknown>;
      const title = said(card.title, data);
      const summary = said(card.summary, data);
      if (!title && !summary) continue;
      lines.push(["Approval: " + sentence(title || "Approval needed"), summary && sentence(summary)].filter(Boolean).join(" "));
    }
  }
  return lines;
}

/** The text Read aloud speaks for `message` (empty when there is nothing to say). */
export function readAloudText(message: Pick<Message, "text" | "textFromCards" | "a2uiSurfaces">): string {
  const text = (message.text ?? "").trim();
  if (message.textFromCards) return text;
  const approvals = approvalCardLines(message.a2uiSurfaces);
  return [text, ...approvals].filter(Boolean).join("\n\n");
}
