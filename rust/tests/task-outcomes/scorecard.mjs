// Usage: node scorecard.mjs TIMED_DIRECTORY REFERENCE_DIRECTORY [TRANSFER_FILE [LOG_FILE [QUESTIONS_FILE]]] > scorecard.html
// Re-run the accounting gates instead of trusting an edited summary.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { readResults, summarize } from "./report.mjs";
import { referenceReport } from "./reference-report.mjs";
import { readOrdinary } from "./ordinary.mjs";
import { readLogs } from "./loghub.mjs";
import { readTransfer } from "./transfer.mjs";
import { tables } from "./scorecard/tables.mjs";

const file = (path, encoding = "utf8") => readFile(new URL(path, import.meta.url), encoding);
const font = "../../../desktop/src/fonts/Gabarito";
export async function render(data) {
  const [template, style, code, type, rights] = await Promise.all([
    file("scorecard/page.html"),
    file("scorecard/style.css"),
    file("scorecard/viewer.js"),
    file(font + ".woff2", "base64"),
    file(font + "-LICENSE.txt"),
  ]);
  // The data is inert text. The browser runs only the inlined viewer.
  const assets = {
    style,
    code,
    font: type,
    license: rights.replaceAll("&", "&amp;").replaceAll("<", "&lt;"),
    json: JSON.stringify(data).replaceAll("<", "\\u003c").replaceAll("&", "\\u0026"),
    hash: createHash("sha256").update(code.replaceAll("\r\n", "\n")).digest("base64"),
  };
  return template.replace(/{{(\w+)}}/g, (_, key) => assets[key]);
}
export async function scorecard(measured, metered, conversations, logs, questions) {
  const timed = await readResults(measured);
  const price = await readResults(metered, { metered: true });
  const transfer = conversations && (await readTransfer(conversations));
  const study = logs && (await readLogs(logs));
  const ordinary = questions && (await readOrdinary(questions));
  return render(tables(timed, summarize(timed), referenceReport(price), transfer, study, ordinary));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (![4, 5, 6, 7].includes(process.argv.length))
    throw Error("Supply timed and reference result directories and optionally the conversation, log and first-reply replays");
  process.stdout.write(await scorecard(...process.argv.slice(2)));
}
