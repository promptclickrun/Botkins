// A file dialog for a call while another computer is in use (owner-calls.mjs DIALOG_CALLS). The person
// is at this computer, so the dialog opens here; the file's text goes over the Link by the call a phone
// uses for the same thing, and what comes back is saved here. Nothing of either computer's disk is read
// by the other: only the text of the one file the person chose.
//
// Each call is bound to the computer in use when it starts (remotehosts.mjs `bind`). If the window moves
// to another computer, or the session reconnects, while the dialog is open, the call stops: the chosen
// file is not read, and nothing is sent to either computer.
import { randomUUID } from "node:crypto";
import { lstat, open, readFile, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { pickedSkill } from "./link/skill-import.mjs";

const MAX_IMPORT = 2 * 1024 * 1024;
const MAX_MEMORY_ZIP = 100 * 1024 * 1024;
const MEMORY_ZIP_CHUNK = 2 * 1024 * 1024;
export const SWITCHED = "You switched computers, so nothing was sent. Try again.";

/** Reads a chosen file as text, refusing one too big to send. */
async function chosenText(path) {
  const info = await stat(path);
  if (!info.isFile()) throw new Error("Choose a file.");
  if (info.size > MAX_IMPORT) throw new Error("That file is too big to import (2 MB at most).");
  return readFile(path, "utf8");
}
const safe = (name) => (typeof name === "string" ? name.replace(/[\\/:*?"<>|\0-\x1f]+/g, " ").trim().slice(0, 120) : "");

/**
 * The dialog calls, each `(args) => answer` in the window's shape. `bind()` holds the computer in use:
 * `{ call(name, args), still() }`. `dialogs` and `documents` are this computer's.
 */
export function remoteDialogs({ bind, dialogs, documents, pdf = null }) {
  /** Opens a file and reads it, for the bound computer: stops if the window moved on while the dialog was open. */
  async function chooseFile(bound, options) {
    const paths = await dialogs.open({ ...options, properties: ["openFile"] });
    if (!paths?.[0]) return null;
    if (!bound.still()) throw new Error(SWITCHED);
    return paths[0];
  }
  /** Saves a file the computer laid out ({ name, text } or { name, base64 }) where the person says. */
  async function saveAnswer(file, options) {
    const target = await dialogs.save({ ...options, defaultPath: join(documents(), safe(file?.name) || options.fallback) });
    if (!target) return null;
    await writeFile(target, typeof file?.text === "string" ? file.text : Buffer.from(String(file?.base64 ?? ""), "base64"));
    return target;
  }
  const calls = {
    workflowExport: async (bound, [id]) => {
      const text = await bound.call("workflowExportText", [id]);
      let name = "workflow";
      try {
        name = JSON.parse(text)?.workflow?.name || name;
      } catch {}
      return !!(await saveAnswer({ name: safe(name) + ".botkins-workflow.json", text }, { title: "Export workflow", fallback: "workflow.botkins-workflow.json", filters: [{ name: "Botkins Workflow", extensions: ["json"] }] }));
    },
    workflowImport: async (bound) => {
      const path = await chooseFile(bound, { title: "Import workflow", filters: [{ name: "Botkins Workflow", extensions: ["json"] }] });
      return path ? bound.call("workflowImportText", [await chosenText(path)]) : null;
    },
    exportTemplate: async (bound, [target]) => {
      const file = await bound.call("exportTemplateText", [target ?? {}]);
      return !!(await saveAnswer(file, { title: "Export bot template", fallback: "template.json", filters: [{ name: "Bot template", extensions: ["json"] }] }));
    },
    importTemplate: async (bound) => {
      const path = await chooseFile(bound, { title: "Import a bot template", filters: [{ name: "Bot template", extensions: ["json"] }] });
      return path ? bound.call("importTemplateText", [{ name: basename(path), text: await chosenText(path) }]) : null;
    },
    exportUsage: async (bound, [days, filter]) => {
      const file = await bound.call("exportUsageText", filter ? [days, filter] : [days]);
      return !!(await saveAnswer(file, { title: "Export usage", fallback: "botkins-usage.csv", filters: [{ name: "CSV", extensions: ["csv"] }] }));
    },
    // The Usage screen's export ("usage-export-v1"): the computer lays the file out, and it is saved here.
    saveUsageExport: async (bound, [request]) => {
      const file = await bound.call("exportUsageFile", [request ?? {}]);
      const ext = String(file?.name ?? "").split(".").pop() || "csv";
      const kinds = { csv: ["CSV", "csv"], png: ["PNG image", "png"], html: ["Web page", "html"] }[ext] ?? ["File", ext];
      const path = await saveAnswer(file, { title: "Export usage", fallback: "botkins-usage." + ext, filters: [{ name: kinds[0], extensions: [kinds[1]] }] });
      return !!path;
    },
    // The computer lays out the export from its own pages (a phone never sends the document itself).
    // A PDF is printed here from the HTML the computer laid out: a computer with no screen of its own (a server)
    // can lay out HTML but has nothing to print a PDF with.
    exportWiki: async (bound, [request]) => {
      const given = request && typeof request === "object" ? request : {};
      const paths = Array.isArray(given.paths) ? given.paths : [];
      const printHere = given.format === "pdf" && typeof pdf === "function";
      const asked = await bound.call("exportWikiFile", [{ format: printHere ? "html" : given.format, paths, ...(typeof given.title === "string" && { title: given.title }), ...(given.everything === true && { everything: true }) }]);
      const file = printHere ? { name: String(asked?.name ?? "Wiki export.html").replace(/\.html$/i, ".pdf"), base64: Buffer.from(await pdf(String(asked?.text ?? ""))).toString("base64") } : asked;
      const kinds = { zip: ["Zip archive", "zip"], html: ["Web page", "html"], pdf: ["PDF", "pdf"] }[given.format] ?? ["File", "*"];
      return saveAnswer(file, { title: "Export wiki", fallback: "Wiki export." + kinds[1], filters: [{ name: kinds[0], extensions: [kinds[1]] }] });
    },
    importMcpServerFile: async (bound, [options]) => {
      const path = await chooseFile(bound, { title: "Import MCP servers", filters: [{ name: "MCP configuration", extensions: ["json"] }] });
      if (!path) return null;
      const json = (await chosenText(path)).slice(0, 1_000_000);
      return bound.call("importMcpServers", options ? [json, options] : [json]);
    },
    // A skill file is read here and uploaded, with its replace step, to the same computer (uploadSkill below).
    pickSkillUpload: async (bound) => {
      const path = await chooseFile(bound, { title: "Upload skill", filters: [{ name: "Skills", extensions: ["md", "zip"] }] });
      return path ? { ...pickedSkill(path), hostId: bound.hostId } : null;
    },
    // A memory export ZIP (up to 100 MiB) is chosen here and streamed in 2 MiB chunks to the bound computer.
    pickMemoryImportZip: async (bound, [botId]) => {
      if (typeof botId !== "string" || !botId.trim()) throw new Error("Choose a bot first.");
      const path = await chooseFile(bound, { title: "Choose an AI data export ZIP", filters: [{ name: "ZIP archive", extensions: ["zip"] }] });
      if (!path) return null;
      const info = await lstat(path);
      if (info.isSymbolicLink() || !info.isFile()) throw new Error("Choose a regular .zip file.");
      if (info.size <= 0) throw new Error("That ZIP file is empty.");
      if (info.size > MAX_MEMORY_ZIP) throw new Error("That ZIP file is too big to import (100 MiB at most).");
      const name = safe(basename(path)) || "export.zip";
      const uploadId = randomUUID();
      const handle = await open(path, "r");
      let offset = 0;
      try {
        const buf = Buffer.allocUnsafe(Math.min(MEMORY_ZIP_CHUNK, info.size));
        while (offset < info.size) {
          if (!bound.still()) {
            await bound.call("botMemoryImportCancel", [botId, uploadId]).catch(() => {});
            throw new Error(SWITCHED);
          }
          const toRead = Math.min(buf.length, info.size - offset);
          const { bytesRead } = await handle.read(buf, 0, toRead, offset);
          if (bytesRead <= 0) break;
          const last = offset + bytesRead >= info.size;
          await bound.call("botMemoryImportUploadChunk", [
            botId,
            { uploadId, name, offset, data: buf.subarray(0, bytesRead).toString("base64"), last },
          ]);
          offset += bytesRead;
        }
      } catch (err) {
        await bound.call("botMemoryImportCancel", [botId, uploadId]).catch(() => {});
        throw err;
      } finally {
        await handle.close().catch(() => {});
      }
      return { uploadId, name, size: info.size, hostId: bound.hostId };
    },
  };
  return Object.fromEntries(Object.entries(calls).map(([name, run]) => [name, (args) => run(bind(), args ?? [])]));
}
