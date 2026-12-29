// A disposable read-only stdio MCP source. No production account or network.
// Keep the service data separate from the expected transcript.
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
const [, , scenario, journal] = process.argv;
const descriptor = (name, description, properties, required) => ({
  name,
  description,
  inputSchema: { type: "object", properties, required, additionalProperties: false },
  annotations: { readOnlyHint: true, openWorldHint: false, destructiveHint: false },
});
const choice = (...values) => ({ type: "string", enum: values });
const tools = [
  descriptor(
    "daily_forecast",
    "Get a daily high, low and observation time for a specific location, date and temperature unit.",
    { city: choice("Portland"), region: choice("OR", "ME"), date: { type: "string" }, unit: choice("C", "F") },
    ["city", "region", "date", "unit"],
  ),
  descriptor(
    "search_inbox",
    "Search one inbox. Supply next as the cursor to read the following page.",
    { account: choice("work", "home"), query: { type: "string" }, cursor: { type: "string" } },
    ["account", "query"],
  ),
];

function answer({ name, arguments: args }) {
  if (name === "daily_forecast") {
    const { city, region, date, unit } = args;
    if (city !== "Portland" || date !== "2026-12-29" || !["ME", "OR"].includes(region) || !["F", "C"].includes(unit)) return;
    const [high, low] = region === "OR" ? [8, 2] : [0, -4];
    const convert = (t) => (unit === "C" ? t : Math.round(t * 1.8 + 32));
    return {
      type: "forecast",
      city,
      region,
      unit,
      date,
      observed: scenario === "old" ? "2026-12-26T11:00:00Z" : "2026-12-28T17:55:00Z",
      high: convert(high),
      low: convert(low),
    };
  }
  if (name === "search_inbox") {
    const { account, query, cursor } = args;
    if (query !== "train") return;
    const result = { type: "inbox", account, query, messages: [], next: null };
    if (!cursor && account === "home") return { ...result, messages: [{ id: "42", subject: "Train schedule" }] };
    if (account !== "work") return;
    if (scenario === "unavailable" || (scenario === "late" && cursor)) return { ...result, unavailable: true };
    if (cursor === "after-A4") return { ...result, messages: [{ id: "99", subject: "Train delay" }] };
    if (!cursor) return { ...result, messages: [{ id: "42", subject: "Train tickets" }], next: "after-A4" };
  }
}

for await (const line of createInterface({ input: process.stdin })) {
  const { method, params, id } = JSON.parse(line);
  if (id === undefined) continue;
  let result;
  if (method === "initialize")
    result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "test-source", version: "1.0" } };
  if (method === "tools/list") result = { tools };
  if (method === "tools/call") {
    const data = answer(params);
    const tag = !data ? "invalid" : data.type === "inbox" ? data.account + (params.arguments.cursor ? "-2" : "-1") : data.region + "-" + data.unit;
    appendFileSync(journal, tag + "\n");
    result = { content: [{ type: "text", text: JSON.stringify(data ?? { error: "Unsupported test request" }) }], isError: !data };
  }
  console.log(JSON.stringify({ jsonrpc: "2.0", id, ...(result ? { result } : { error: { code: -32601, message: "No method" } }) }));
}
