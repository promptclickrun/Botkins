import { execFile } from "node:child_process";
import { mkdir, mkdtemp, open, unlink } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { safeFileName } from "./artifact-download.mjs";
import { sweepOld } from "./disk-health.mjs";

async function writeCopy(path, bytes) {
  // Even if the picker offered to replace an existing file, never truncate the source.
  const file = await open(path, "wx", 0o600).catch(error => {
    if (error.code === "EEXIST") throw new Error("That file already exists. Choose a new name for the copy.");
    throw error;
  });
  try {
    try { await file.writeFile(bytes); }
    finally { await file.close(); }
  } catch (error) {
    await unlink(path);
    throw error;
  }
}

/** The only inputs from the renderer are a suggested name, an edited PDF and an explicit action. */
export async function exportPdf(name, bytes, action, { downloads, dataDir, save, shareMenu, reveal }) {
  if (typeof name !== "string" || !["save", "share"].includes(action)) throw new Error("Choose a PDF and an action.");
  if (!(bytes instanceof Uint8Array) || bytes.length > 128 * 1024 * 1024 ||
      Buffer.from(bytes.subarray(0, 5)).toString() !== "%PDF-" ||
      !Buffer.from(bytes.subarray(-1024)).includes("%%EOF")) throw new Error("The PDF export is incomplete. Try again.");
  const base = safeFileName(name).replace(/\.pdf$/i, "").replace(/-signed$/i, "");
  const filename = `${base || "Document"}-signed.pdf`;
  if (action === "save") {
    const path = await save({ title: "Save a copy", defaultPath: join(downloads, filename), filters: [{ name: "PDF", extensions: ["pdf"] }] });
    if (!path) return { method: "cancelled" };
    const target = /\.pdf$/i.test(path) ? path : path + ".pdf";
    await writeCopy(target, bytes);
    return { method: "saved", path: target };
  }

  const root = join(dataDir, "scratch", "pdf-copies");
  await mkdir(root, { recursive: true, mode: 0o700 });
  sweepOld(root, { prefix: "share-" });
  const path = join(await mkdtemp(join(root, "share-")), filename);
  await writeCopy(path, bytes);
  if (shareMenu) {
    shareMenu(path);
    return { method: "share-menu" };
  }
  if (process.platform === "linux") {
    try {
      await promisify(execFile)("xdg-email", ["--attach", path]);
      return { method: "mail" };
    } catch (error) {
      console.warn("[pdf] No mail composer available; revealing the copy instead.", error.code);
    }
  }
  await reveal(path);
  return { method: "reveal", path };
}
