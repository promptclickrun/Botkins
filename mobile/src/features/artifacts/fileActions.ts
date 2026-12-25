// What a file's page offers besides showing it: Share, Open chat and Add to a project.
import { Alert } from "react-native";
import { openChat as openChatRoute } from "@/features/chat/navigate";
import type { Artifact } from "@/link/types";
import { downloadMarkdown, shareLocalFile } from "@/state/files";
import { useCapability, usePart } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { showToast } from "@/state/store";
import { cachedUri, download } from "./data";
import { isBig, previewKind, sizeWords } from "./logic";

export const errorText = (error: unknown, fallback: string) => (error instanceof Error && error.message ? error.message : fallback);

/** Downloads the whole file, asking first when it is big. Resolves undefined when the person said no. */
export function fetchFile(artifact: Artifact): Promise<string | undefined> {
  if (!isBig(artifact) || cachedUri(artifact)) return download(artifact);
  return new Promise((resolve, reject) =>
    Alert.alert("Download " + sizeWords(artifact.size) + "?", undefined, [
      { text: "Cancel", style: "cancel", onPress: () => resolve(undefined) },
      { text: "Download", onPress: () => download(artifact).then(resolve, reject) },
    ]),
  );
}

export async function shareArtifact(artifact: Artifact) {
  try {
    const uri = await fetchFile(artifact);
    if (!uri) return;
    if (previewKind(artifact) === "markdown") await downloadMarkdown({ name: artifact.name, uri });
    else await shareLocalFile(uri);
  } catch (error) {
    showToast(errorText(error, "Couldn't share that file."), "error");
  }
}

export function openChat(artifact: Artifact) {
  if (!artifact.chatId) return;
  // `at` lands on the message that made it, when the computer knows which.
  openChatRoute(artifact.chatId, artifact.messageIndex !== undefined ? { at: String(artifact.messageIndex) } : undefined);
}

/** "Add to a project…" ("project-artifacts-v1"): the projects last used, and which have the file. None: nothing to offer. */
export function useProjectChoices(artifact: Artifact | undefined) {
  const capable = useCapability("project-artifacts-v1");
  const projects = usePart("projects");
  if (!artifact || !capable || !projects?.length) return null;
  const sorted = [...projects].sort((a, b) => b.lastUsed - a.lastUsed).slice(0, 30);
  return {
    items: sorted.map((project) => ({ id: project.id, title: project.name, state: project.artifacts?.includes(artifact.id) ? ("on" as const) : ("off" as const) })),
    pick: (id: string) => {
      const project = sorted.find((item) => item.id === id);
      if (!project) return;
      if (project.artifacts?.includes(artifact.id)) void attempt(api.removeProjectArtifact(project.id, artifact.id), "Removed from " + project.name);
      else void attempt(api.addProjectArtifact(project.id, artifact.id), "Added to " + project.name);
    },
  };
}
