export const PDF_LIMIT = 128 * 1024 * 1024;

export type EditorMessage =
  | { type: "ready" | "end" }
  | { type: "loaded"; readOnly: boolean }
  | { type: "dirty"; dirty: boolean }
  | { type: "error"; message: string }
  | { type: "start"; size: number }
  | { type: "chunk"; data: string };

export function editorMessage(data: unknown): EditorMessage | null {
  if (!data || typeof data !== "object" || !("type" in data)) return null;
  switch (data.type) {
    case "ready": case "end": return { type: data.type };
    case "start": return "size" in data && typeof data.size === "number" && Number.isSafeInteger(data.size) && data.size > 0 && data.size <= PDF_LIMIT ? { type: "start", size: data.size } : null;
    case "chunk": return "data" in data && typeof data.data === "string" && data.data.length > 0 && data.data.length <= 128 * 1024 ? { type: "chunk", data: data.data } : null;
    case "loaded": return "readOnly" in data && typeof data.readOnly === "boolean" ? { type: "loaded", readOnly: data.readOnly } : null;
    case "dirty": return "dirty" in data && typeof data.dirty === "boolean" ? { type: "dirty", dirty: data.dirty } : null;
    case "error": return { type: "error", message: "message" in data && typeof data.message === "string" && data.message ? data.message : "The editor couldn't finish." };
    default: return null;
  }
}
