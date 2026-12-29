// Fixed local model only. Never follow redirects or change serving settings
// to rescue a failed request. A context limit counts as a missing answer.
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";

export async function localServer(port, recipe, timeoutMs = 50000) {
  assert(Number.isSafeInteger(port) && port > 0 && port <= 65535, "expected local port");
  assert(Number.isSafeInteger(timeoutMs) && timeoutMs > 0);
  // A full local prefill can exceed fetch's separate headers deadline.
  // Use just the explicit deadline for both headers and the body. Never
  // reflect the input or arbitrary response content in a benchmark log.
  const request = (path, data) =>
    new Promise((resolve, reject) => {
      const payload = data ? JSON.stringify(data) : undefined;
      const req = httpRequest({
        hostname: "127.0.0.1",
        port,
        path,
        agent: false,
        signal: AbortSignal.timeout(timeoutMs),
        ...(payload ? { method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } } : {}),
      });
      req.on("error", reject);
      req.on("response", async (res) => {
        if (res.statusCode !== 200) {
          res.destroy();
          return reject(new Error("local model failed with status " + res.statusCode));
        }
        try {
          const parts = [];
          let size = 0;
          for await (const data of res) {
            size += data.length;
            if (size > 4 * 1024 * 1024) throw new Error();
            parts.push(data);
          }
          resolve(JSON.parse(Buffer.concat(parts).toString("utf8")));
        } catch {
          reject(new Error("invalid or interrupted local model response"));
        }
      });
      req.end(payload);
    });
  const props = await request("/props");
  assert.equal(props.model_alias, recipe.model);
  assert.equal(props.build_info, recipe.llama);
  assert.equal(props.total_slots, 1);
  assert.equal(props.default_generation_settings?.n_ctx, recipe.maxContext);
  const generate = async (prompt, condition) => {
    const { tokens } = await request("/tokenize", { content: prompt, add_special: false, parse_special: true });
    assert(Array.isArray(tokens) && tokens.length > 0);
    const stats = { condition, input: tokens.length, cache: 0, output: 0, overflow: tokens.length + recipe.maxOutput > recipe.maxContext };
    if (stats.overflow) return { stats, text: "The tool results exceed this model's context." };
    const r = await request("/completion", {
      prompt,
      seed: recipe.seed,
      temperature: recipe.temperature,
      n_predict: recipe.maxOutput,
      cache_prompt: recipe.cachePrompt,
      stop: ["<|im_end|>"],
      stream: false,
    });
    assert.equal(r.model, recipe.model);
    assert.equal(r.timings.cache_n, 0, "unexpected prompt reuse");
    assert.equal(r.timings.prompt_n, tokens.length, "unexpected prompt change");
    assert(Number.isSafeInteger(r.tokens_predicted) && r.tokens_predicted >= 0 && r.tokens_predicted <= recipe.maxOutput && !r.truncated);
    Object.assign(stats, {
      output: r.tokens_predicted,
      promptMs: r.timings.prompt_ms,
      generationMs: r.timings.predicted_ms,
      exhausted: r.stop_type === "limit",
    });
    assert(typeof r.content === "string");
    return { stats, text: r.content };
  };
  return { generate, request };
}
