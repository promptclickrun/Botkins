import { mod, record, save } from "../lib.mjs";

const TEXTS = [
  '{"a":1}', 'Here you go:\n```json\n{"a":[1,2],"b":{"c":"}"}}\n```', "[1] {\"x\":true}", '["}" , {"a":1}]', '[{"a":1},{"b":2}]', '{"a":1', '{"a":"\\"}"}', "no object", "", '{"a": 1} trailing {"b":2}',
  '{"a":1,}', '{"notify":true,"prompt":"héllo 😀"}', '[1, "]", {"a":1}', '  {"a":{"b":{"c":[{}]}}}  ', '{"a":"\\\\"}', "{}", '}{"a":1}', '[ {"a":1}',
];
const REASONS = [undefined, null, "stop", "length", "max_tokens", "tool_use", "tool_calls", "content-filter", "content_filter", "weird", "aborted", "end_turn"];

export default async function () {
  const m = await mod("model-json.mjs");
  const list = [];
  for (const text of TEXTS) for (const reason of REASONS) record(list, "parseModelJson", [text, reason ?? null], () => m.parseModelJson(text, reason ?? undefined));
  for (const reason of REASONS) record(list, "safeStopReason", [reason ?? null], () => m.safeStopReason(reason ?? undefined));
  save("model", list);
}
