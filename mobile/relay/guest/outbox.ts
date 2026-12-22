// Sending what a guest wrote, with its files. What was uploaded stays good for the next try: only when the computer says
// it let the files go (code "files": nobody sent them for a while, or it restarted) do they go up again, once.
import { Refusal } from "./client";

const PIECE = 192 * 1024;
export type Picked = { file: Pick<File, "name" | "type" | "size" | "slice">; id?: string; sent: number; done?: boolean };
export type Letter = { key: string; text: string; quote?: string; files: Picked[] };
export type Call = <T>(op: string, args: Record<string, unknown>) => Promise<T>;

async function put(call: Call, one: Picked) {
  while (!one.done) {
    const bytes = new Uint8Array(await one.file.slice(one.sent, one.sent + PIECE).arrayBuffer());
    let text = "";
    for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
    const last = one.sent + bytes.length >= one.file.size;
    const { id, size } = await call<{ id: string; size: number }>("upload", { id: one.id, name: one.file.name, type: one.file.type, at: one.sent, data: btoa(text), last });
    Object.assign(one, { id, sent: size, done: last });
  }
}

export async function post(call: Call, letter: Letter, again = true): Promise<void> {
  try {
    for (const one of letter.files) await put(call, one);
    await call("send", { key: letter.key, text: letter.text, files: letter.files.map((f) => f.id), quote: letter.quote });
  } catch (error) {
    if (!(error instanceof Refusal) || error.code !== "files") throw error;
    for (const one of letter.files) Object.assign(one, { id: undefined, sent: 0, done: false });
    if (!again) throw error;
    await post(call, letter, false);
  }
}
