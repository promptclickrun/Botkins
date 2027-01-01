type Native = { available: boolean; request(payload: string): Promise<string>; playbackEpoch?(): string; stop(): void };
export function neuModule() {
  try {
    const api = (require("expo-modules-core") as typeof import("expo-modules-core")).requireOptionalNativeModule<Native>("BotkinsNeu");
    return api?.available ? api : null;
  } catch { return null; }
}
export type Status = { ready: boolean; clone: boolean; japanese: boolean; voices: { id: string; name: string; language: string }[] };
export async function neuRequest<T = void>(request: Record<string, string>): Promise<T> {
  const local = neuModule();
  if (!local) throw new Error("Local voice unavailable");
  // Expo dispatches request asynchronously. Capture the epoch on the JS
  // thread so a synchronous Stop can also cancel a call still in transit.
  const playback = request.op === "speak" || request.op === "preview";
  const payload = playback ? { ...request, playbackEpoch: local.playbackEpoch?.() } : request;
  return JSON.parse(await local.request(JSON.stringify(payload)));
}
