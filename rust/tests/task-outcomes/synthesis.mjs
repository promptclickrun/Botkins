import { localServer } from "./local-model.mjs";
// Offline synthesis ablation. Decisions come from the same protocol script
// as compare.mjs. No model-generated text is interpreted as a tool call.
import assert from "node:assert/strict";
import recipe from "./synthesis.json" with { type: "json" };

export function sourceIndex(task, repeat) {
  const base = recipe.seeds[task];
  assert(Number.isSafeInteger(base) && Number.isSafeInteger(repeat) && repeat >= 0 && repeat < recipe.repeats);
  return base + repeat;
}

function printed(value) {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return JSON.stringify(value);
  return value.map((p) => (typeof p === "string" ? p : typeof p?.text === "string" ? p.text : JSON.stringify(p))).join("\n");
}

export const suppliedText = (results) => results.map((r) => printed(r.output ?? r.content ?? "")).join("\n\n");

export function context(instruction, results, condition) {
  assert(["plain", "literal"].includes(condition));
  const system = recipe.system + (condition === "literal" ? " " + recipe.literal : "");
  const text = suppliedText(results);
  // All inputs are generated from the synthetic repository and tool wrappers.
  // Refuse embedded chat delimiters before constructing the Qwen3 template.
  assert(typeof instruction === "string" && text.length <= 2_000_000 && !/[<][|](?:im_start|im_end|endoftext)[|]>/.test(instruction + text));
  return (
    "<|im_start|>system\n" +
    system +
    "<|im_end|>\n<|im_start|>user\n" +
    instruction +
    "\n\nTool results:\n" +
    text +
    "<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n"
  );
}

export async function localSolver(port = 16439) {
  const { generate } = await localServer(port, recipe, 300000);
  return (instruction, results, condition) => generate(context(instruction, results, condition), condition);
}

// Record factual presence independently of the strict answer format. The
// scorer alone has the key. A guessed value cannot replace observed evidence.
export function diagnostics(text, proofs, seen) {
  const values = proofs.map((p) => p.split("=")[1]);
  const matched = values.filter((v) => text.includes(v));
  const exact = proofs.filter((p) => text.includes(p));
  const unsupported = [...text.matchAll(/\b[0-9a-f]{8}\b/gi)].filter(([x]) => ![...seen].some((p) => p.endsWith("=" + x))).length;
  return { values: matched.length, records: exact.length, unsupported };
}
