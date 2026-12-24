import { clone, expand, load, rep, run, write } from "../lib.mjs";

const { warmingUsage, cacheWriteReader } = await load("harness/botkins-cache-writes.mjs");

const seqs = {
  messages: [
    [{ type: "message_start", message: { usage: { input_tokens: 10, cache_read_input_tokens: 500, cache_creation_input_tokens: 40, cache_creation: { ephemeral_1h_input_tokens: 30, ephemeral_5m_input_tokens: 10 } } } }, { type: "message_delta", usage: { output_tokens: 5 } }, { type: "message_stop" }],
    [{ type: "message", stop_reason: "end_turn", usage: { input_tokens: 3, cache_read_input_tokens: 7.9, cache_creation_input_tokens: 5 } }],
    [{ type: "message", usage: { cache_read_input_tokens: 5 } }],
    [{ type: "message_start", message: { usage: { cache_read_input_tokens: 5 } } }, { type: "error", error: {} }, { type: "message_stop" }],
    [{ type: "message_start", message: { usage: { cache_creation: { ephemeral_1h_input_tokens: 9, ephemeral_5m_input_tokens: 4 }, cache_creation_input_tokens: 2 } } }, { type: "message_stop" }],
    [{ type: "message_start", message: { usage: { cache_read_input_tokens: -3, input_tokens: "x" } } }, { type: "message_stop" }],
    [{ type: "message_start", message: { usage: { cache_read_input_tokens: 1 } } }, { type: "message_delta", usage: { input_tokens: 4 } }, { type: "message_stop" }],
    [null, 5, "x", { type: "message_stop" }],
    [{ error: { message: "bad" }, type: "message_stop", usage: { cache_read_input_tokens: 1 } }],
    [{ type: "message_stop", usage: { cache_creation_input_tokens: 6, input_tokens: 1.5 } }],
  ],
  responses: [
    [{ type: "response.created", response: { usage: null } }, { type: "response.completed", response: { usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 60 } } } }],
    [{ status: "completed", usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 20 } } }],
    [{ type: "response.failed", response: { usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 5 } } } }, { type: "response.completed" }],
    [{ type: "response.incomplete" }, { status: "completed", usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 5 } } }],
    [{ type: "response.completed", response: { usage: { prompt_tokens: 50, prompt_tokens_details: { cached_tokens: 10 } } } }],
    [{ type: "response.completed", response: { usage: { input_tokens: 5 } } }],
    [{ type: "response.output_text.delta" }],
  ],
  chat: [
    [{ choices: [{ delta: { content: "x" } }] }, { choices: [{ finish_reason: "stop" }], usage: { prompt_tokens: 20, prompt_tokens_details: { cached_tokens: 8 } } }],
    [{ choices: [{ finish_reason: "length" }], usage: { prompt_tokens: 20, prompt_tokens_details: { cached_tokens: 8 } } }],
    [{ choices: [{ finish_reason: "stop" }] }],
    [{ choices: [], usage: { prompt_tokens: 3, prompt_tokens_details: { cached_tokens: 3 } } }, { choices: [{ finish_reason: "stop" }] }],
    [{ choices: [{ finish_reason: "stop" }], usage: { input_tokens: 9, prompt_tokens_details: { cached_tokens: 1 } } }],
    [{ choices: [{ finish_reason: "stop" }], error: { message: "x" }, usage: { prompt_tokens: 9, prompt_tokens_details: { cached_tokens: 1 } } }],
  ],
};
const warm = [];
for (const [api, list] of Object.entries(seqs)) for (const seq of list) warm.push({ i: { api, seq }, o: run(() => { const usage = warmingUsage(api); for (const data of seq) usage.observe(data); return usage.result(); }) });
write("usage-warming", warm.map((c) => ({ ...c, o: c.o.ok === undefined && !c.o.error ? { ok: null } : c.o })));

const e = (obj, name) => (name ? `event: ${name}\n` : "") + "data: " + JSON.stringify(obj) + "\n\n";
const start = (creation, extra = {}) => e({ type: "message_start", message: { usage: { input_tokens: 1, ...extra, ...(creation && { cache_creation: creation }) } } }, "message_start");
const delta = (usage) => e({ type: "message_delta", delta: {}, usage }, "message_delta");
const bodies = {
  stream: start({ ephemeral_1h_input_tokens: 100, ephemeral_5m_input_tokens: 20 }) + e({ type: "content_block_delta" }) + delta({ output_tokens: 3 }) + e({ type: "message_stop" }),
  streamDeltaWins: start({ ephemeral_1h_input_tokens: 100, ephemeral_5m_input_tokens: 20 }) + delta({ cache_creation: { ephemeral_1h_input_tokens: 7, ephemeral_5m_input_tokens: 8.9 } }),
  noDelta: start({ ephemeral_1h_input_tokens: 4, ephemeral_5m_input_tokens: 5 }) + e({ type: "message_stop" }),
  noCreation: start(null) + delta({ output_tokens: 1 }),
  partial: start({ ephemeral_5m_input_tokens: 5 }) + delta({}),
  partial1h: start({ ephemeral_1h_input_tokens: 5 }) + delta({}),
  junkCreation: start({ ephemeral_1h_input_tokens: "x", ephemeral_5m_input_tokens: null }) + delta({}),
  negative: start({ ephemeral_1h_input_tokens: -5, ephemeral_5m_input_tokens: 5 }) + delta({}),
  crlf: start({ ephemeral_1h_input_tokens: 1, ephemeral_5m_input_tokens: 2 }).replace(/\n/g, "\r\n") + delta({}).replace(/\n/g, "\r\n"),
  badJson: "data: {bad\n\n" + start({ ephemeral_1h_input_tokens: 1, ephemeral_5m_input_tokens: 2 }) + delta({}),
  multiData: 'event: x\ndata: {"type":"message_start",\ndata: "message":{"usage":{"cache_creation":{"ephemeral_1h_input_tokens":3,"ephemeral_5m_input_tokens":4}}}}\n\n' + delta({}),
  noSpace: 'data:{"type":"message_start","message":{"usage":{"cache_creation":{"ephemeral_1h_input_tokens":3,"ephemeral_5m_input_tokens":4}}}}\n\ndata:{"type":"message_delta","usage":{}}\n\n',
  tailEvent: start({ ephemeral_1h_input_tokens: 1, ephemeral_5m_input_tokens: 2 }) + delta({}).replace(/\n\n$/, ""),
  twice: start({ ephemeral_1h_input_tokens: 1, ephemeral_5m_input_tokens: 2 }) + delta({}) + start({ ephemeral_1h_input_tokens: 9, ephemeral_5m_input_tokens: 9 }) + delta({}),
  utf8: e({ type: "content_block_delta", delta: { text: "日本語 🌍 é" } }) + start({ ephemeral_1h_input_tokens: 1, ephemeral_5m_input_tokens: 2 }) + delta({}),
  json: JSON.stringify({ id: "m", usage: { cache_creation: { ephemeral_1h_input_tokens: 11, ephemeral_5m_input_tokens: 12 } } }),
  jsonNone: JSON.stringify({ id: "m", usage: { input_tokens: 1 } }),
  jsonBad: "{not json",
  jsonStreamLike: "  \n  data: {\"type\":\"message_start\"}\n\n",
  empty: "",
  jsonSpaced: "\n  " + JSON.stringify({ usage: { cache_creation: { ephemeral_1h_input_tokens: 1, ephemeral_5m_input_tokens: 2 } } }),
};
const splitAt = (buffer, cuts) => { const pieces = []; let last = 0; for (const cut of [...cuts, buffer.length]) { pieces.push(buffer.subarray(last, cut)); last = cut; } return pieces; };
const readerCases = [];
const reader = (name, text, type, cuts) => {
  const buffer = Buffer.from(expand(text));
  const reports = [];
  const r = cacheWriteReader((split) => reports.push(clone(split)));
  r.type(type);
  const afterPush = [];
  for (const piece of splitAt(buffer, cuts)) { r.push(piece); afterPush.push(reports.length); }
  r.end();
  r.end();
  readerCases.push({ i: { name, text, type: type ?? null, cuts }, o: { reports, afterPush, final: reports.length } });
};
for (const [name, text] of Object.entries(bodies)) {
  const buffer = Buffer.from(text);
  const half = [Math.floor(buffer.length / 2)];
  const many = Array.from({ length: 6 }, (_, k) => Math.floor(((k + 1) * buffer.length) / 7));
  for (const type of ["text/event-stream", "application/json", undefined]) for (const cuts of [[], half, ...(type === "text/event-stream" || type === undefined ? [many] : [])]) reader(name, text, type, cuts);
}
reader("utf8 bytes", bodies.utf8, "text/event-stream", Array.from({ length: 30 }, (_, k) => (k + 1) * 3));
reader("overflow", { $rep: ["x", 17 * 1024 * 1024] }, undefined, []);
reader("overflow json", { $rep: ["x", 17 * 1024 * 1024] }, "application/json", []);
reader("type later", bodies.stream, "Application/JSON", []);
write("usage-reader", readerCases);
