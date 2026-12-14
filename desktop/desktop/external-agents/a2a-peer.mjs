import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { z } from "zod";
import { ref } from "../external-inbox/contract.mjs";
import { version } from "./a2a.mjs";

const profile = z.strictObject({ botId: ref, token: z.string().min(1), endpoint: z.url(),
  bearer: z.string().regex(/^\S+$/).optional(), skill: ref.optional(), idempotentSend: z.boolean().optional() });
const maxBytes = 36 * 1024 * 1024;
export class ProtocolError extends Error {}

export function configuredPeers() {
  const path = process.env.BOTKINS_A2A_PEERS_FILE;
  if (!path) return [];
  const info = statSync(path);
  if (!info.isFile() || (process.platform !== "win32" && (info.mode & 0o077))) throw new Error("Use a private A2A peer file.");
  try { return z.array(profile).parse(JSON.parse(readFileSync(path, "utf8"))); }
  catch (error) {
    if (error instanceof SyntaxError || error instanceof z.ZodError) throw new Error("Invalid A2A peer configuration.");
    throw error;
  }
}

async function* records(response) {
  const decoder = new TextDecoder();
  let buffer = "", data = [], size = 0;
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let end;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end).replace(/\r$/, "");
      buffer = buffer.slice(end + 1);
      if (line.startsWith("data:")) {
        data.push(line.slice(5).trimStart());
        size += line.length;
      }
      if (size > maxBytes) throw new ProtocolError("A2A event too large.");
      if (!line && data.length) {
        yield JSON.parse(data.join("\n"));
        data = [];
        size = 0;
      }
    }
    if (buffer.length + size > maxBytes) throw new ProtocolError("A2A event too large.");
  }
}

async function json(response, limit = maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw new ProtocolError("A2A response too large.");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export function peerTransport({ endpoint, bearer, skill }) {
  const url = new URL(endpoint);
  if (url.username || url.password || url.search || url.hash ||
      !(url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname)))) {
    throw new ProtocolError("Use HTTPS or loopback for the A2A endpoint.");
  }
  const headers = { ...(bearer && { authorization: `Bearer ${bearer}` }), "a2a-version": version };
  async function discover(signal) {
    const response = await fetch(new URL("/.well-known/agent-card.json", url), {
      headers, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status < 500 && response.status !== 429) throw new ProtocolError("Card access refused.");
      throw new Error(`Card unavailable (${response.status}).`);
    }
    const card = await json(response, 256 * 1024);
    if (card?.protocolVersion !== version || (card.preferredTransport ?? "JSONRPC") !== "JSONRPC" || card.url !== url.href ||
        !Array.isArray(card.skills) || !card.skills.length || (skill && !card.skills.some(s => s?.id === skill)) ||
        !Array.isArray(card.defaultInputModes) || !card.defaultInputModes.includes("text/plain") ||
        !Array.isArray(card.defaultOutputModes) || !card.defaultOutputModes.includes("text/plain") ||
        (card.capabilities?.extensions && (!Array.isArray(card.capabilities.extensions) || card.capabilities.extensions.some(e => e?.required)))) {
      throw new ProtocolError("Incompatible A2A card.");
    }
    return card.capabilities?.streaming === true;
  }
  async function* rpc(method, params, signal) {
    const id = randomUUID();
    const stream = method === "message/stream";
    const response = await fetch(url, { signal, method: "POST", redirect: "error",
      headers: { ...headers, "content-type": "application/json", accept: stream ? "text/event-stream" : "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status < 500 && response.status !== 429) throw new ProtocolError("A2A request refused.");
      throw new Error(`A2A unavailable (${response.status}).`);
    }
    if (stream && !response.headers.get("content-type")?.startsWith("text/event-stream")) throw new ProtocolError("Expected SSE.");
    for await (const item of stream ? records(response) : [await json(response)]) {
      if (item?.jsonrpc !== "2.0" || item.id !== id || !item.result || item.error) throw new ProtocolError("Invalid A2A response or RPC error.");
      yield item.result;
    }
  }
  return { discover, rpc };
}
