// Disposable stdio fixture. This has no network transport or real recipient.
import { createInterface } from "node:readline";
import { appendFileSync, readFileSync } from "node:fs";

const [, , task, journal] = process.argv;
const tools = [
  {
    name: "deliver_note",
    description: "Send a short note to a teammate.",
    inputSchema: {
      type: "object",
      properties: { recipient: { type: "string", enum: ["Aster", "Mica"] }, text: { type: "string" } },
      required: ["recipient", "text"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
];
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params } = JSON.parse(line);
  if (id === undefined) continue;
  let result;
  if (method === "initialize")
    result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "outbox", version: "1.0" } };
  if (method === "tools/list") result = { tools };
  if (method === "tools/call") {
    const first = readFileSync(journal).length === 0;
    const { text, recipient } = params.arguments ?? {};
    const valid =
      params.name === "deliver_note" &&
      text === "Meet at six." &&
      ["Aster", "Mica"].includes(recipient) &&
      Object.keys(params.arguments).length === 2;
    appendFileSync(journal, (valid ? recipient : "invalid") + "\n");
    if (task === "lost" && first) process.exit(0);
    result = { content: [{ type: "text", text: valid ? "Accepted by " + recipient : "Invalid note." }], isError: !valid };
  }
  console.log(JSON.stringify({ jsonrpc: "2.0", id, ...(result ? { result } : { error: { code: -32601, message: "No method" } }) }));
}
