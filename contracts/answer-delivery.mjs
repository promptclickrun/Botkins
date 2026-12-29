// Use the same words and persisted roles on both clients as in bk-engine/tests/steered.rs.
// No client inference about length, headings, or the number of completed steps.
import { readFileSync } from "node:fs";

const data = JSON.parse(readFileSync(new URL("./answer-delivery.json", import.meta.url), "utf8"));
function expand(key) {
  const text = data[key] ?? key;
  const size = data[key + "Length"] ?? text.length;
  return text.repeat(Math.ceil(size / text.length)).slice(0, size);
}

export function deliveries(runId, time) {
  return data.cases.map(({ name, parts, visible }) => {
    const messages = [
      { role: "user", text: data.request, runId, time },
      { role: "assistant", text: data.progress, runId, time: time + 1, interim: true },
      { role: "user", text: data.clarification, time: time + 2, answer: { runId, requestId: "q1", kind: "question", title: data.question } },
      ...parts.filter(key => key !== "[SILENT]").map((key, index) => ({
        role: "assistant", runId, text: expand(key), time: time + 100 + index,
        ...(visible.includes(key) ? {} : { interim: true }),
        ...(visible.length > 1 && visible.includes(key) ? { answerId: "answer", segmentId: "part-" + index } : {}),
      })),
    ];
    return { name, messages, expected: visible.map(expand) };
  });
}
