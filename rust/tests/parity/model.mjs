// A model that says what a test tells it to, word by word: an OpenAI server on this computer.
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";

export const MODEL = "botkins-test-model";
const textOf = (content) => (typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join(""));

/** What the tool answered that the model called last, or nothing when the person spoke last. */
export function resultOf(body) {
  const last = body.messages.at(-1);
  return last?.role === "tool" ? textOf(last.content) : null;
}

/**
 * `answer(text, body)` gives what the model says to the person's last message: a text, or
 * `{ text, thinking, tools, pace, usage }` with the tools it calls (`[{ name, arguments }]`), the
 * milliseconds between two words and optional token counters, or `{ status, error }` to refuse. `body.messages` ends with the results of the tools it called
 * before (`resultOf`). Its third argument is what this server was asked so far: one list for each host.
 */
export async function startModel(answer = () => "Hello.", { port = 0, address = "127.0.0.1", border } = {}) {
  const asked = [];
  const decided = [];
  const sockets = new Set();
  const server = createServer(async (req, res) => {
    if (req.method === "GET") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ object: "list", data: [{ id: MODEL, object: "model", owned_by: "test" }] }));
    let body = "";
    for await (const chunk of req) body += chunk;
    body = JSON.parse(body);
    // A host under Wine names files its own way (lib.mjs): a scenario reads and says them this computer's way.
    if (border) body = border.here(body);
    // A decision model is asked at an address of its own: `answer.decide(body)` gives its answers.
    if (req.url.endsWith("/decisions")) {
      decided.push(body);
      const answers = answer.decide?.(body);
      return res.writeHead(answers ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify(answers ? { answers, usage: { input_tokens: 40 } } : {}));
    }
    const last = textOf(body.messages.findLast((message) => message.role === "user")?.content);
    // A title or side request can arrive while this answer streams. The response
    // and its calls still belong to this request and must keep their own ids.
    const number = asked.push({ last, body, headers: req.headers });
    const meant = await answer(last, body, asked);
    const said = border ? border.there(meant) : meant;
    const { text = "", thinking = "", tools = [], pace = 5, status, error, usage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } } = typeof said === "string" ? { text: said } : said;
    // A refusal as a provider gives it: `{ status: 429, error: { message, code } }`.
    if (status) return res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ error }));
    res.writeHead(200, { "content-type": "text/event-stream" });
    const id = "chatcmpl-" + number;
    const send = (delta, finish_reason = null) => res.write("data: " + JSON.stringify({ id, object: "chat.completion.chunk", created: 1, model: MODEL, choices: [{ index: 0, delta, finish_reason }] }) + "\n\n");
    send({ role: "assistant", content: "" });
    for (const word of thinking.match(/\S+\s*/g) ?? []) {
      send({ reasoning_content: word });
      await sleep(pace);
    }
    for (const word of text.match(/\S+\s*/g) ?? []) {
      if (res.destroyed) return;
      send({ content: word });
      await sleep(pace);
    }
    tools.forEach((tool, index) => send({ tool_calls: [{ index, id: "call_" + number + "_" + index, type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.arguments ?? {}) } }] }));
    send({}, tools.length ? "tool_calls" : "stop");
    res.write("data: " + JSON.stringify({ id, object: "chat.completion.chunk", created: 1, model: MODEL, choices: [], usage }) + "\n\n");
    res.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => (sockets.add(socket), socket.once("close", () => sockets.delete(socket))));
  await new Promise((done) => server.listen(port, address, done));
  return {
    asked,
    decided,
    baseUrl: "http://127.0.0.1:" + server.address().port + "/v1",
    close: () => (sockets.forEach((socket) => socket.destroy()), new Promise((done) => server.close(done))),
  };
}
