import { useEffect, useState } from "react";
import { getFaces, useFaces } from "@/data/downloadedFaces";
import { useHostCapability, useHostMember } from "./hooks";
import { useApp } from "./store";
import { callHost } from "./link";
import { installAvatar } from "./faceFiles";
import { AVATAR_CAP, generateAvatar, loadAvatarBatch, REFINE_CAP, type AvatarEntry, type AvatarInput, type AvatarLayers } from "../../../desktop/src/shared/generatedAvatar";

export async function fetchGeneratedAvatar(hostId: string, id: string) {
  if (getFaces().get(id)?.generated) return true;
  const face = await callHost<AvatarLayers | null>(hostId, "avatars.read", { id, format: "layers" });
  if (!face) return false;
  await installAvatar(id, face);
  return true;
}

export function useAvatarGenerator(computer?: string | null) {
  const primary = useApp(state => state.pairing?.serverId);
  // A missing New bot target (null) must never fall back to another computer.
  const hostId = computer === undefined ? primary : computer ?? undefined;
  const supported = useHostCapability(AVATAR_CAP, hostId);
  const canRefine = useHostCapability(REFINE_CAP, hostId);
  const member = useHostMember(hostId);
  const ready = useApp(state => !!hostId && !state.pendingBaselines?.includes(hostId) && (state.unified
    ? state.unifiedHosts.some(host => host.id === hostId && host.included && host.state === "online")
    : hostId === state.pairing?.serverId && state.link === "online" && state.synced));
  const available = !!hostId && supported && !member;
  const installed = useFaces();
  const [library, setLibrary] = useState<{ hostId: string; entries: AvatarEntry[] }>();
  useEffect(() => {
    if (!available || !hostId || !ready) return;
    let live = true;
    async function load(id: string) {
      const entries = await callHost<AvatarEntry[]>(id, "avatars.list", {});
      if (!live) return;
      setLibrary(current => {
        const rows = new Map(entries.map(entry => [entry.id, entry]));
        if (current?.hostId === id) for (const entry of current.entries) rows.set(entry.id, entry);
        return { hostId: id, entries: [...rows.values()] };
      });
      await loadAvatarBatch(entries, () => live, async entry => {
        await fetchGeneratedAvatar(id, entry.id);
      });
    }
    void load(hostId).catch(error => { if (live) console.warn("Cannot load saved avatars", error); });
    return () => { live = false; };
  }, [hostId, available, ready]);
  const yours = available && library?.hostId === hostId ? library.entries.filter(e => installed.has(e.id)) : [];
  function generate(input: AvatarInput, signal: AbortSignal, progress?: (step: number) => void) {
    if (!hostId || !available || (typeof input !== "string" && !canRefine)) throw Error("Reconnect to a computer that supports this avatar option.");
    return generateAvatar({
      "avatars.generate": input => callHost(hostId, "avatars.generate", input),
      "avatars.result": input => callHost(hostId, "avatars.result", input),
      "avatars.cancel": input => callHost(hostId, "avatars.cancel", input),
    }, {}, input, signal, progress);
  }
  async function save(token: string) {
    if (!hostId || !available) throw Error("Reconnect to the computer that drew this avatar.");
    const entry = await callHost<AvatarEntry>(hostId, "avatars.save", { token });
    if (!await fetchGeneratedAvatar(hostId, entry.id)) throw Error("Could not load the saved avatar.");
    setLibrary(current => ({ hostId, entries: [entry, ...(current?.hostId === hostId ? current.entries.filter(e => e.id !== entry.id) : [])] }));
    return entry.id;
  }
  return { hostId, available, canRefine: available && canRefine, yours, generate, save };
}
