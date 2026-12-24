import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

export const MODEL = "botkins-bench-model";
export const CHUNK_MS = 120;
export const TOOL_TURN_ID = 1;
const parts = id => [`Fixture bkbench-${id}:`, " scripted", " response."];
export const prompt = id => id === TOOL_TURN_ID
  ? `Use the native read tool once on the benchmark fixture, then reply with the scripted text for bkbench-${id}.`
  : `Reply with the scripted text for bkbench-${id}. Do not use tools.`;
export const reply = id => parts(id).join("");
export const FRAMES = parts(0).length;

const READ_CALL_ID = `call_bkbench_${TOOL_TURN_ID}`;
const TOOL_FRAMES = 2;
const normalize = text => text.replace(/\bbotkins-[0-9a-f]{16}_/g, "botkins_");
const hash = text => createHash("sha256").update(text).digest("hex");
const READ_NAME_DIGEST = hash("read");
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
// Turn zero measures an empty chat before the first tool continuation.
const isId = id => Number.isSafeInteger(id) && id >= 0;
const isChatIndex = index => Number.isSafeInteger(index) && index >= 0;
const textOf = content => typeof content === "string" ? content :
  Array.isArray(content) ? content.map(part => part?.type === "text" && typeof part.text === "string" ? part.text : "").join("") : "";
const marker = text => {
  const found = [...text.matchAll(/\bbkbench-(0|[1-9]\d*)\b/g)];
  return found.length === 1 ? Number(found[0][1]) : null;
};

function requireRequest(condition) {
  if (!condition) throw new Error("Unexpected benchmark request.");
}

function canonical(value) {
  if (typeof value === "string") return normalize(value);
  if (Array.isArray(value)) return value.map(canonical);
  if (isObject(value)) return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}

function toolInventory(tools) {
  requireRequest(Array.isArray(tools) && tools.length);
  const names = new Set();
  const proof = tools.map(tool => {
    const fn = tool?.function;
    requireRequest(tool?.type === "function" && typeof fn?.name === "string" && fn.name.trim() && isObject(fn.parameters));
    const name = normalize(fn.name);
    requireRequest(!names.has(name));
    names.add(name);
    return { nameDigest: hash(name), schemaDigest: hash(JSON.stringify(canonical(fn.parameters))) };
  });
  proof.sort((a, b) => a.nameDigest < b.nameDigest ? -1 : a.nameDigest > b.nameDigest ? 1 : 0);
  return { proof, nativeRead: tools.some(tool => tool.function.name === "read") };
}

function historyIds(messages, expected) {
  const found = [];
  for (const { role, content } of messages) {
    if (role !== "user" && role !== "assistant") continue;
    const text = textOf(content);
    if (!/\bbkbench-\d+\b/.test(text)) continue;
    const id = marker(text);
    requireRequest(isId(id) && (role === "user" ? text.includes(prompt(id)) : text.trim() === reply(id)));
    found.push([role, id]);
  }
  requireRequest(isDeepStrictEqual(found, expected.flatMap(id => [["user", id], ["assistant", id]])));
  return found.filter(([role]) => role === "user").map(([, id]) => id);
}

function checkReceipt(tail, path, canary, pathField) {
  const [assistant, receipt] = tail;
  const call = assistant?.tool_calls?.[0];
  requireRequest(tail.length === 2 && assistant?.role === "assistant" &&
    Array.isArray(assistant.tool_calls) && assistant.tool_calls.length === 1 &&
    call?.id === READ_CALL_ID && call.type === "function" && call.function?.name === "read" &&
    typeof call.function.arguments === "string" &&
    isDeepStrictEqual(JSON.parse(call.function.arguments), { [pathField]: path }) &&
    receipt?.role === "tool" && receipt.tool_call_id === READ_CALL_ID && textOf(receipt.content).includes(canary));
}

export async function startFixture({ readFile, scenario } = {}) {
  const canary = typeof readFile?.contents === "string" ? readFile.contents.trimEnd() : "";
  if (readFile !== undefined && (typeof readFile?.path !== "string" || !readFile.path || !canary)) {
    throw new Error("Invalid benchmark read fixture.");
  }
  const readPath = readFile?.path;
  const turns = new Map();
  const chats = new Map();
  let invalid = 0, active = 0, modelLists = 0, rejection;
  const shutdown = new AbortController();
  const server = createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/v1/models") {
      modelLists++;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        object: "list", data: [{ id: MODEL, object: "model", owned_by: "fixture" }],
      }));
      return;
    }
    let stage = "envelope";
    try {
      if (req.method !== "POST" || req.url !== "/v1/chat/completions") throw new Error();
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 2_000_000) throw new Error();
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString());
      requireRequest(body?.model === MODEL && body.stream === true && Array.isArray(body.messages) &&
        body.messages.every(message => isObject(message)));
      const messages = body.messages;
      // Only the separate host recovery test provides additional scripted turns.
      if (scenario?.(body, res)) return;
      stage = "prompt";
      const user = messages.findLastIndex(message => message.role === "user");
      const text = textOf(messages[user]?.content);
      const id = marker(text);
      const turn = turns.get(id);
      requireRequest(turn && text.includes(prompt(id)));
      const readTurn = id === TOOL_TURN_ID;
      const callRead = readTurn && turn.requests === 0;
      const continuation = readTurn && turn.requests === 1 && turn.proof.toolCalls === 1;
      if (turn.requests && !continuation) {
        const system = textOf(messages[0].content).toLowerCase();
        stage = "extra request, steps " + turn.requests + ", tools " + (body.tools?.length ?? 0) + ", user length " + text.length
          + ", fields " + Object.keys(body).join(",") + ", user markers "
          + ["title", "memory", "summar", "answer", "suggest", "review", "assistant", "botkins", "extract", "chat", "read"].filter(s => text.toLowerCase().includes(s)).join(",")
          + ", system flags " + ["title", "memory", "summar", "answer", "suggest", "review", "assistant", "botkins", "extract"].filter(s => system.includes(s)).join(",");
      }
      requireRequest(turn.requests === 0 || continuation);
      stage = "read contents outside receipt";
      requireRequest(!canary || messages.every(message => message.role === "tool" || !textOf(message.content).includes(canary)));
      const tail = messages.slice(user + 1);
      stage = continuation ? "read receipt" : "unexpected tail";
      if (continuation) checkReceipt(tail, readPath, canary, turn.pathField);
      else requireRequest(tail.length === 0);
      stage = "history";
      const history = historyIds(messages.slice(0, user), turn.prior);
      stage = "tools";
      const { proof: tools, nativeRead } = toolInventory(body.tools);
      const chat = chats.get(turn.proof.chatIndex);
      stage = nativeRead ? "changed tools" : "missing read";
      requireRequest((!readTurn || nativeRead) && (!chat.tools || isDeepStrictEqual(chat.tools, tools)));
      chat.tools ??= tools;
      turn.requests++;
      turn.proof.steps.push({ history, tools });
      if (continuation) turn.proof.receipts++;

      stage = "stream";
      const phase = turn.phase;
      phase.peakRequests = Math.max(phase.peakRequests, ++active);
      const emit = (delta, finish = null, usage) => res.write(`data: ${JSON.stringify({
        id: `bench-${id}${callRead ? "-read" : ""}`, object: "chat.completion.chunk", created: 1, model: MODEL,
        choices: [{ index: 0, delta, finish_reason: finish }], ...(usage && { usage }),
      })}\n\n`);
      const pause = async () => {
        await sleep(CHUNK_MS, undefined, { signal: shutdown.signal });
        if (res.destroyed) throw new Error();
      };
      try {
        res.writeHead(200, { "content-type": "text/event-stream" }).flushHeaders();
        if (callRead) {
          const read = body.tools.find(tool => tool.function.name === "read").function.parameters;
          turn.pathField = ["path", "filePath"].find(key => read.properties?.[key]?.type === "string");
          stage = "unknown read schema";
          requireRequest(turn.pathField);
          stage = "tool stream";
          const args = [`{"${turn.pathField}":`, `${JSON.stringify(readPath)}}`];
          for (const [index, fragment] of args.entries()) {
            await pause();
            emit({
              ...(index === 0 && { role: "assistant" }),
              tool_calls: [{ index: 0, ...(index === 0 && { id: READ_CALL_ID, type: "function" }),
                function: { ...(index === 0 && { name: "read" }), arguments: fragment } }],
            });
            turn.proof.toolFrames++;
          }
          turn.proof.toolCalls++;
        } else {
          for (const [index, content] of parts(id).entries()) {
            await pause();
            emit({ ...(index === 0 && { role: "assistant" }), content });
            turn.frames++;
          }
        }
        emit({}, callRead ? "tool_calls" : "stop", { prompt_tokens: 32, completion_tokens: 12, total_tokens: 44 });
        res.end("data: [DONE]\n\n");
      } finally {
        active--;
      }
    } catch {
      if (!shutdown.signal.aborted) {
        rejection ??= stage;
        invalid++;
      }
      if (!res.headersSent && !res.destroyed) res.writeHead(400).end();
      else res.destroy();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    expect(id, phase, syntheticChatIndex) {
      if (!isId(id) || !isChatIndex(syntheticChatIndex) || turns.has(id)) throw new Error("Invalid or duplicate benchmark turn.");
      if (id === TOOL_TURN_ID && !readPath) throw new Error("The tool turn needs a benchmark read fixture.");
      const chat = chats.get(syntheticChatIndex) ?? { ids: [], tools: null };
      const turn = {
        id, requests: 0, frames: 0, phase, prior: [...chat.ids],
        proof: { chatIndex: syntheticChatIndex, steps: [], toolCalls: 0, toolFrames: 0, receipts: 0 },
      };
      chat.ids.push(id);
      chats.set(syntheticChatIndex, chat);
      turns.set(id, turn);
      return turn;
    },
    get invalid() { return invalid; },
    get rejection() { return rejection; },
    get modelLists() { return modelLists; },
    close() {
      shutdown.abort();
      server.closeAllConnections();
      return new Promise(resolve => server.close(resolve));
    },
  };
}

const isDigest = value => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

export function paritySignature(phases, invalid) {
  if (invalid) throw new Error("Unexpected inference traffic reached the fixture.");
  const seen = new Set(), chats = new Map();
  const signature = phases.map(({ name, turns, peakRequests, width }) => {
    if (peakRequests !== width || Boolean(width) !== Boolean(turns.length) ||
      turns.some(turn => turn.frames !== FRAMES ||
        !Number.isFinite(turn.firstTextMs) || !Number.isFinite(turn.completedMs) || turn.firstTextMs >= turn.completedMs)) {
      throw new Error("Missing scripted inference, streaming, or concurrency proof.");
    }
    return { name, peakRequests, turns: turns.map(({ id, requests, frames, proof }) => {
      const readTurn = id === TOOL_TURN_ID;
      const expectedRequests = readTurn ? 2 : 1;
      const { chatIndex, steps, toolCalls, toolFrames, receipts } = proof ?? {};
      if (!isId(id) || seen.has(id) || !isChatIndex(chatIndex) || requests !== expectedRequests ||
        !Array.isArray(steps) || steps.length !== expectedRequests || toolCalls !== Number(readTurn) ||
        toolFrames !== (readTurn ? TOOL_FRAMES : 0) || receipts !== Number(readTurn)) {
        throw new Error("Missing scripted request, tool call, or receipt proof.");
      }
      const chat = chats.get(chatIndex) ?? { ids: [], tools: null };
      const checkedSteps = steps.map(({ history, tools }) => {
        if (!isDeepStrictEqual(history, chat.ids) || !Array.isArray(tools) || !tools.length ||
          tools.some((tool, i) => !isDigest(tool?.nameDigest) || !isDigest(tool?.schemaDigest) ||
            (i > 0 && tools[i - 1].nameDigest >= tool.nameDigest)) ||
          (chat.tools && !isDeepStrictEqual(chat.tools, tools)) ||
          (readTurn && !tools.some(tool => tool.nameDigest === READ_NAME_DIGEST))) {
          throw new Error("Missing ordered context or advertised tool proof.");
        }
        chat.tools ??= tools;
        return { history, tools: tools.map(({ nameDigest, schemaDigest }) => ({ nameDigest, schemaDigest })) };
      });
      chat.ids.push(id);
      chats.set(chatIndex, chat);
      seen.add(id);
      return { id, requests, frames, proof: { chatIndex, steps: checkedSteps, toolCalls, toolFrames, receipts } };
    }) };
  });
  if (!seen.has(TOOL_TURN_ID)) throw new Error("Missing benchmark read turn.");
  return signature;
}
