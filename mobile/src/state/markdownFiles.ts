// Markdown files opened in the Plan reader: read whole and saved back by the computer that holds them.
// Calls go to the one computer the file's id names, with the id it uses itself, so a path inside a file
// can never route a call elsewhere.
import { unb64u } from "@/link/crypto";
import type { ArtifactChunk } from "@/link/types";
import { readMarkdownFile } from "../../../desktop/src/shared/markdownFile";
import { callHost, hostView } from "./link";
import { hostOfId, unscopeId } from "./unified";
import { useApp } from "./store";

export function markdownTarget(id: string) {
  const serverId = hostOfId(id, useApp.getState().pairing?.serverId ?? null);
  return serverId ? { id, serverId, rawId: unscopeId(id) } : undefined;
}

type Target = NonNullable<ReturnType<typeof markdownTarget>>;

function connected(target: Target) {
  const state = useApp.getState();
  const host = hostView(target.serverId);
  if (markdownTarget(target.id)?.serverId !== target.serverId || host.link !== "online" || !state.synced || state.pendingBaselines?.includes(target.serverId)) {
    throw new Error("Reconnect to the original computer to open or save this file.");
  }
  return host;
}

/** The whole file as text, with the version the computer read it at. Throws past 2 MiB. */
export function readMarkdownArtifact(target: Target, active: () => boolean) {
  return readMarkdownFile(async (offset, length) => {
    if (!active()) throw new Error("The file closed.");
    connected(target);
    return callHost<ArtifactChunk>(target.serverId, "artifacts.read", target.rawId, { offset, length });
  }, unb64u);
}

export async function saveMarkdownArtifact(target: Target, version: string, markdown: string) {
  const host = connected(target);
  if (!host.parts.meta?.capabilities.includes("markdown-files-v1")) throw new Error("Update the app on your computer to save Markdown.");
  const saved = await callHost<{ version: string }>(target.serverId, "artifacts.saveMarkdown", target.rawId, { version, markdown });
  if (!saved?.version) throw new Error("The computer did not confirm the save.");
  return saved;
}
