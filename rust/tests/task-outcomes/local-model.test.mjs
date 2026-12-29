import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { once } from "node:events";
import { localServer } from "./local-model.mjs";

const config = { model: "sample", llama: "build", maxContext: 12, maxOutput: 5, cachePrompt: false, temperature: 0, seed: 107 };
const props = { model_alias: config.model, build_info: config.llama, total_slots: 1, default_generation_settings: { n_ctx: 12 } };

async function bind(t, handler) {
  const server = createServer(handler);
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

test("local inference uses the pinned loopback endpoint and accepts chunked UTF-8", async (t) => {
  const calls = [];
  const port = await bind(t, async (req, res) => {
    let body = "";
    req.setEncoding("utf8");
    for await (const part of req) body += part;
    calls.push([req.url, req.method, body && JSON.parse(body)]);
    if (req.url === "/props") return res.end(JSON.stringify(props));
    if (req.url === "/tokenize") return res.end('{"tokens":[1,2,3]}');
    const bytes = Buffer.from(
      JSON.stringify({
        content: "Olá",
        model: config.model,
        tokens_predicted: 2,
        timings: { cache_n: 0, prompt_n: 3, prompt_ms: 20, predicted_ms: 30 },
      }),
    );
    const i = bytes.indexOf("á") + 1;
    res.write(bytes.subarray(0, i));
    res.end(bytes.subarray(i));
  });
  const solver = await localServer(port, config);
  const { text, stats } = await solver.generate("¿Qué día?", "local");
  assert.equal(text, "Olá");
  assert.equal(stats.input, 3);
  assert.equal(stats.output, 2);
  assert.deepEqual(
    calls.map(([path, method]) => [path, method]),
    [
      ["/props", "GET"],
      ["/tokenize", "POST"],
      ["/completion", "POST"],
    ],
  );
  assert.equal(calls[2][2].prompt, "¿Qué día?");
  assert.equal(calls[2][2].cache_prompt, false);
});

test("local inference refuses redirects, redacts malformed responses and enforces a deadline", async (t) => {
  let count = 0;
  const port = await bind(t, (_req, res) => {
    if (++count === 1) return res.writeHead(302, { location: "/replay" }).end("private-content");
    if (count === 2) return res.end("private-content");
    // No headers for the third request.
  });
  await assert.rejects(localServer(port, config), /status 302/);
  assert.equal(count, 1);
  await assert.rejects(localServer(port, config), (e) => e.message === "invalid or interrupted local model response");
  await assert.rejects(localServer(port, config, 40), { name: "AbortError" });
});
