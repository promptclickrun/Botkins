// A file dialog for a call while another computer is in use (owner-calls.mjs DIALOG_CALLS). The person
// is at this computer, so the dialog opens here; the file's text goes over the Link by the call a phone
// uses for the same thing, and what comes back is saved here. Nothing of either computer's disk is read
// by the other: only the text of the one file the person chose.
import { readFile, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { pickedSkill } from "./link/skill-import.mjs";

const MAX_IMPORT = 2 * 1024 * 1024;

/** Reads a chosen file as text, refusing one too big to send. */
async function chosenText(path) {
  const info = await stat(path);
  if (!info.isFile()) throw new Error("Choose a file.");
  if (info.size > MAX_IMPORT) throw new Error("That file is too big to import (2 MB at most).");
  return readFile(path, "utf8");
}
/** Saves a file the other computer laid out ({ name, text } or { name, base64 }) where the person says. */
async function saveAnswer(dialogs, file, options) {
  const target = await dialogs.save({ ...options, defaultPath: join(options.folder ?? "", safe(file?.name) || options.fallback) });
  if (!target) return null;
  await writeFile(target, typeof file?.text === "string" ? file.text : Buffer.from(String(file?.base64 ?? ""), "base64"));
  return target;
}
const safe = (name) => (typeof name === "string" ? name.replace(/[\\/:*?"<>|\0-\x1f]+/g, " ").trim().slice(0, 120) : "");

/**
 * The dialog calls, each `(args) => answer` in the window's shape. `call(name, args)` reaches the
 * computer in use; `dialogs` and `documents` are this computer's.
 */
export function remoteDialogs({ call, dialogs, documents }) {
  return {
    workflowExport: async ([id]) => {
      const text = await call("workflowExportText", [id]);
      let name = "workflow";
      try {
        name = JSON.parse(text)?.workflow?.name || name;
      } catch {}
      const saved = await saveAnswer(dialogs, { name: safe(name) + ".botkins-workflow.json", text }, { title: "Export workflow", folder: documents(), fallback: "workflow.botkins-workflow.json", filters: [{ name: "Botkins Workflow", extensions: ["json"] }] });
      return !!saved;
    },
    workflowImport: async () => {
      const paths = await dialogs.open({ title: "Import workflow", properties: ["openFile"], filters: [{ name: "Botkins Workflow", extensions: ["json"] }] });
      if (!paths?.[0]) return null;
      return call("workflowImportText", [await chosenText(paths[0])]);
    },
    exportTemplate: async ([target]) => {
      const file = await call("exportTemplateText", [target ?? {}]);
      return !!(await saveAnswer(dialogs, file, { title: "Export bot template", folder: documents(), fallback: "template.json", filters: [{ name: "Bot template", extensions: ["json"] }] }));
    },
    importTemplate: async () => {
      const paths = await dialogs.open({ title: "Import a bot template", properties: ["openFile"], filters: [{ name: "Bot template", extensions: ["json"] }] });
      if (!paths?.[0]) return null;
      return call("importTemplateText", [{ name: basename(paths[0]), text: await chosenText(paths[0]) }]);
    },
    exportUsage: async ([days]) => {
      const file = await call("exportUsageText", [days]);
      return !!(await saveAnswer(dialogs, file, { title: "Export usage", folder: documents(), fallback: "botkins-usage.csv", filters: [{ name: "CSV", extensions: ["csv"] }] }));
    },
    // The other computer lays out the export from its own pages (a phone never sends the document itself).
    exportWiki: async ([request]) => {
      const given = request && typeof request === "object" ? request : {};
      const paths = Array.isArray(given.paths) ? given.paths : [];
      const file = await call("exportWikiFile", [{ format: given.format, paths, ...(typeof given.title === "string" && { title: given.title }), ...(given.everything === true && { everything: true }) }]);
      const kinds = { zip: ["Zip archive", "zip"], html: ["Web page", "html"], pdf: ["PDF", "pdf"] }[given.format] ?? ["File", "*"];
      return saveAnswer(dialogs, file, { title: "Export wiki", folder: documents(), fallback: "Wiki export." + kinds[1], filters: [{ name: kinds[0], extensions: [kinds[1]] }] });
    },
    importMcpServerFile: async () => {
      const paths = await dialogs.open({ title: "Import MCP servers", properties: ["openFile"], filters: [{ name: "MCP configuration", extensions: ["json"] }] });
      if (!paths?.[0]) return null;
      return call("importMcpServers", [(await chosenText(paths[0])).slice(0, 1_000_000)]);
    },
    // The file is read here; the window then sends it with "skills.upload", which is remote-allowed.
    pickSkillUpload: async () => {
      const paths = await dialogs.open({ title: "Upload skill", properties: ["openFile"], filters: [{ name: "Skills", extensions: ["md", "zip"] }] });
      return paths?.length ? pickedSkill(paths[0]) : null;
    },
  };
}
