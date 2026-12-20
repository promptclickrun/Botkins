export const AVATAR_CAP = "generated-avatars-v1";
export const REFINE_CAP = "avatar-generation-v2";
export const DESCRIPTION_MAX = 200;
export const IDEAS = [
  { name: "Ginger kitten", text: "A sleepy ginger kitten with a curled tail" },
  { name: "Pocket whale", text: "A tiny blue whale with a happy spout" },
  { name: "Bumblebee", text: "A fuzzy bumblebee with soft wings" },
  { name: "Friendly ghost", text: "A friendly little ghost with a wavy hem" },
] as const;
export const STEPS = ["Drawing the shapes", "Checking the drawing", "Placing the eyes"] as const;
export type AvatarTarget = { hostId?: string };
export type AvatarJob = { token: string };
export type AvatarInput = string | { refine: string };
export type AvatarEntry = { id: string; name: string };
export type AvatarResult = { pending: true; stage: 0 | 1 } | (AvatarEntry & { pending: false; preview: string });
export type AvatarLayers = AvatarEntry & {
  geometry: { tx: number; ty: number; scale: number; left: number; right: number; y: number };
  colors: { shell: string; ink: string; own: [string, string, string, string] };
  original: string;
  layers: Partial<Record<"shell" | "accent" | "paper" | "shade" | "rest", string>>;
};

export type AvatarAPI = {
  "avatars.generate": (input: AvatarTarget & ({ description: string } | { refine: string })) => Promise<AvatarJob>;
  "avatars.result": (input: AvatarTarget & AvatarJob & { stage: number }) => Promise<AvatarResult>;
  "avatars.cancel": (input: AvatarTarget & AvatarJob) => Promise<void>;
  "avatars.save": (input: AvatarTarget & AvatarJob) => Promise<AvatarEntry>;
  "avatars.list": (input: AvatarTarget) => Promise<AvatarEntry[]>;
  "avatars.read": (input: AvatarTarget & { id: string; format: "drawing" | "layers" }) => Promise<unknown>;
};

// Load saved faces independently. Only an explicit miss can fall back to the public catalog.
export async function loadAvatarBatch<T>(items: readonly T[], active: (item: T) => boolean, load: (item: T) => Promise<void>) {
  let failure: Error | undefined;
  for (const item of items) {
    if (!active(item)) continue;
    try {
      await load(item);
    } catch (error) {
      console.warn("Could not load a saved avatar", error);
      failure ??= error instanceof Error ? error : new Error("Could not load a saved avatar.");
    }
  }
  return failure;
}

// Result waits on the host, not on a client timer. Only unfinished requests repeat.
export async function generateAvatar(api: Pick<AvatarAPI, "avatars.generate" | "avatars.cancel" | "avatars.result">, target: AvatarTarget, input: AvatarInput, signal: AbortSignal, progress?: (step: number) => void) {
  if (typeof input === "string" && (!input.trim() || input.length > DESCRIPTION_MAX)) throw new Error("Describe the avatar in up to 200 characters.");
  if (signal.aborted) throw new Error("Drawing canceled.");
  const { token } = await api["avatars.generate"](typeof input === "string" ? { ...target, description: input.trim() } : { ...target, refine: input.refine });
  const job = { ...target, token };
  let released = false;
  const cancel = () => {
    if (released) return;
    released = true;
    void api["avatars.cancel"](job).catch(e => console.warn("Could not discard the avatar preview", e));
  };
  if (signal.aborted) {
    cancel();
    throw new Error("Drawing canceled.");
  }
  signal.addEventListener("abort", cancel, { once: true });
  try {
    let stage = 0;
    while (!signal.aborted) {
      const result = await api["avatars.result"]({ ...job, stage });
      if (signal.aborted) break;
      if (result.pending) {
        stage = result.stage;
        progress?.(stage);
        continue;
      }
      if (!/^face-[0-9a-f]{64}$/.test(result.id) || !result.name || result.preview.length > 410_000 || !/^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]+={0,2}$/.test(result.preview)) throw new Error("The avatar preview is invalid.");
      if (stage === 0) progress?.(1);
      progress?.(2);
      return { token, id: result.id, name: result.name, preview: result.preview, discard: cancel };
    }
    throw new Error("Drawing canceled.");
  } catch (error) {
    cancel();
    throw error;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
