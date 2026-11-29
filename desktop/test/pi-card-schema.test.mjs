// Model-visible schema normalization for Botkins' card tools (`render_card`, `today_publish`)
// and every Botkins tool served over ToolBridge and real bundled Pi (#326).
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineTool } from "../desktop/providers/provider.mjs";
import { sessionOptions } from "../desktop/providers/copilot/index.mjs";
import { bundledPi, PiProvider } from "../desktop/providers/pi/index.mjs";
import { ToolBridge } from "../desktop/providers/toolbridge.mjs";
import { Workspace } from "./starter.mjs";

const skip = !bundledPi() && "The bundled Pi isn't installed (npm ci).";
const root = mkdtempSync(join(tmpdir(), "botkins-pi-card-schema-"));
const bridge = new ToolBridge();
after(async () => {
  await bridge.stop();
  rmSync(root, { recursive: true, force: true });
});

const CARD_BLOCK_KINDS = ["markdown", "metric", "list", "table", "bars", "html", "progress", "badges", "line"];
const CARD_TOOLS = ["render_card", "today_publish"];
const SCHEMA_VALUES = new Set(["enum", "const", "default", "examples"]);
const SCHEMA_MAPS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);

/** Returns every path where a schema node has `enum` or `const` without a matching `type`. */
function untypedDiscriminators(schema, path = "$") {
  const missing = [];
  const walk = (node, at) => {
    if (Array.isArray(node)) return node.forEach((entry, index) => walk(entry, `${at}[${index}]`));
    if (!node || typeof node !== "object") return;
    if ((Array.isArray(node.enum) || Object.hasOwn(node, "const")) && !node.type) missing.push(at);
    for (const [key, value] of Object.entries(node)) {
      if (SCHEMA_VALUES.has(key)) continue;
      if (SCHEMA_MAPS.has(key) && value && typeof value === "object" && !Array.isArray(value)) {
        for (const [prop, entry] of Object.entries(value)) walk(entry, `${at}.${key}.${prop}`);
      } else {
        walk(value, `${at}.${key}`);
      }
    }
  };
  walk(schema, path);
  return missing;
}

/** Asserts that a card tool schema carries typed discriminators for every block variant (including `badges`). */
function assertCardSchema(schema, label) {
  assert.deepEqual(untypedDiscriminators(schema, label), [], `${label} should not contain untyped enum/const nodes`);
  const variants = schema?.properties?.blocks?.items?.anyOf;
  assert.ok(Array.isArray(variants) && variants.length === CARD_BLOCK_KINDS.length, `${label} should expose all ${CARD_BLOCK_KINDS.length} block variants`);
  const seenKinds = [];
  for (const [index, variant] of variants.entries()) {
    const disc = variant?.properties?.type;
    assert.ok(disc && typeof disc === "object", `${label} variant[${index}] should have a type discriminator`);
    assert.equal(disc.type, "string", `${label} variant[${index}] discriminator should declare type: "string"`);
    const permitted = Object.hasOwn(disc, "const") ? [disc.const] : Array.isArray(disc.enum) ? disc.enum : [];
    assert.equal(permitted.length, 1, `${label} variant[${index}] discriminator should permit exactly one block kind`);
    seenKinds.push(permitted[0]);
  }
  assert.deepEqual(seenKinds, CARD_BLOCK_KINDS, `${label} should preserve every block variant kind`);
  const badges = variants.find((variant) => {
    const disc = variant?.properties?.type;
    return disc?.const === "badges" || (Array.isArray(disc?.enum) && disc.enum[0] === "badges");
  });
  assert.ok(badges, `${label} should include the badges block variant`);
  const tone = badges.properties?.items?.items?.properties?.tone;
  assert.equal(tone?.type, "string", `${label} badges tone enum should declare type: "string"`);
  assert.deepEqual(tone?.enum, ["neutral", "positive", "warning", "negative", "accent"]);
}

function makeWorkspaceTools() {
  const dir = mkdtempSync(join(root, "ws-"));
  const ws = new Workspace(dir, null, () => {});
  const chat = ws.chat(ws.createChat("pip"));
  const task = { stopped: false };
  ws.active.set(chat.id, task);
  const run = { id: "run-1", chatId: chat.id, status: "Working" };
  ws.state.runs.push(run);
  return ws.sessionTools(ws.bot("pip"), chat, run, task);
}

const readBody = async (request) => {
  let text = "";
  for await (const chunk of request) text += chunk;
  return JSON.parse(text);
};

test("Botkins card tools and all session tools carry explicit types on every nested const/enum", () => {
  const tools = makeWorkspaceTools();
  for (const tool of tools) {
    assert.deepEqual(
      untypedDiscriminators(tool.parameters, tool.name),
      [],
      `${tool.name} has untyped enum/const in its source schema`,
    );
  }
  for (const name of CARD_TOOLS) {
    const tool = tools.find((entry) => entry.name === name);
    assert.ok(tool, `workspace should expose ${name}`);
    assertCardSchema(tool.parameters, `source:${name}`);
  }
  const copilotOpts = sessionOptions(
    {
      sessionId: "copilot-schema-check",
      folder: root,
      model: { model: "gemini-2.5-pro" },
      instructions: "You are Pip.",
      tools,
      mcpServers: {},
    },
    { handlers: { permission: async () => ({ allow: true }), question: async () => ({ answer: "" }) } },
  );
  for (const tool of copilotOpts.tools.definitions) {
    assert.deepEqual(
      untypedDiscriminators(tool.parameters, `copilot:${tool.name}`),
      [],
      `Copilot model-visible schema for ${tool.name} has untyped enum/const`,
    );
  }
  for (const name of CARD_TOOLS) {
    const tool = copilotOpts.tools.definitions.find((entry) => entry.name === name);
    assert.ok(tool, `Copilot sessionOptions should expose ${name}`);
    assertCardSchema(tool.parameters, `copilot:${name}`);
  }
});

test("ToolBridge normalizes untyped nested const and enum discriminators without mutating source schemas", async () => {
  const rawSchema = {
    type: "object",
    properties: {
      blocks: {
        type: "array",
        items: {
          anyOf: [
            {
              type: "object",
              properties: {
                type: { const: "badges" },
                priority: { const: 1 },
                active: { const: true },
                tone: { enum: ["neutral", "positive"] },
              },
              required: ["type"],
            },
          ],
        },
      },
    },
    required: ["blocks"],
  };
  const endpoint = await bridge.open([
    defineTool("external_card", {
      description: "Synthetic MCP tool with untyped nested discriminators.",
      parameters: rawSchema,
      handler: async () => "ok",
    }),
  ]);
  try {
    const response = await fetch(endpoint.url, {
      method: "POST",
      headers: { ...endpoint.headers, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(response.status, 200);
    const { result } = await response.json();
    const listed = result.tools.find((entry) => entry.name === "external_card");
    assert.ok(listed, "ToolBridge should list external_card");
    assert.deepEqual(untypedDiscriminators(listed.inputSchema, "toolbridge:external_card"), []);
    const props = listed.inputSchema.properties.blocks.items.anyOf[0].properties;
    assert.deepEqual(props.type, { type: "string", const: "badges" });
    assert.deepEqual(props.priority, { type: "integer", const: 1 });
    assert.deepEqual(props.active, { type: "boolean", const: true });
    assert.deepEqual(props.tone, { type: "string", enum: ["neutral", "positive"] });
    assert.equal(rawSchema.properties.blocks.items.anyOf[0].properties.type.type, undefined, "source schema must not be mutated");
  } finally {
    endpoint.close();
  }
});

test("Bundled Pi sends normalized model-visible card schemas over both OpenAI-completions and Google Gemini wires", { skip, timeout: 120_000 }, async () => {
  const tools = makeWorkspaceTools();
  const captured = { openai: null, google: null };
  const server = createServer(async (request, response) => {
    const body = await readBody(request);
    if (request.url.startsWith("/openai/")) {
      captured.openai = body;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("data: " + JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "ok" } }] }) + "\n\n");
      response.write("data: " + JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + "\n\n");
      response.end("data: [DONE]\n\n");
      return;
    }
    if (request.url.startsWith("/google/")) {
      captured.google = body;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("data: " + JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }] }) + "\n\n");
      response.end();
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + server.address().port;
  const pi = new PiProvider({ dataDir: join(root, "pi-wire"), bridge });
  const sessions = [];
  try {
    const runProbe = async (sessionId, providerName, { api, baseUrl, model }) => {
      const session = await pi.openSession({
        sessionId,
        established: false,
        hasReplies: false,
        folder: root,
        model: { source: providerName, model },
        inference: {
          providers: [
            {
              name: providerName,
              config: {
                baseUrl,
                apiKey: "test-key",
                api,
                models: [
                  {
                    id: model,
                    name: model,
                    reasoning: false,
                    input: ["text"],
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                    contextWindow: 128000,
                    maxTokens: 4096,
                  },
                ],
              },
            },
          ],
        },
        instructions: "You are Pip.",
        context: "",
        tools,
        skills: { directories: [], disabled: [] },
        mcpServers: {},
        history: () => [],
        handlers: { permission: async () => ({ allow: true }), question: async () => ({ answer: "" }) },
      });
      sessions.push(session);
      const reply = await session.send({ prompt: "Say ok." });
      assert.match(reply.text, /ok/i);
    };

    await runProbe("pi-openai-schema", "mock-openai", {
      api: "openai-completions",
      baseUrl: origin + "/openai",
      model: "mock-openai",
    });
    assert.ok(captured.openai?.tools?.length, "Pi should send tools to the OpenAI-completions model");
    for (const tool of captured.openai.tools) {
      const name = tool.function?.name ?? tool.name;
      const schema = tool.function?.parameters ?? tool.parameters;
      assert.deepEqual(untypedDiscriminators(schema, `pi-openai:${name}`), [], `Pi OpenAI-wire schema for ${name} has untyped enum/const`);
    }
    for (const cardTool of CARD_TOOLS) {
      const offered = captured.openai.tools.find((tool) => (tool.function?.name ?? tool.name)?.endsWith(cardTool));
      assert.ok(offered, `Pi OpenAI-wire request should include ${cardTool}`);
      assertCardSchema(offered.function?.parameters ?? offered.parameters, `pi-openai:${cardTool}`);
    }

    await runProbe("pi-google-schema", "mock-google", {
      api: "google-generative-ai",
      baseUrl: origin + "/google",
      model: "gemini-2.5-flash",
    });
    const decls = captured.google?.tools?.flatMap((entry) => entry.functionDeclarations ?? []) ?? [];
    assert.ok(decls.length > 0, "Pi should send functionDeclarations to the Google Gemini model");
    for (const decl of decls) {
      const schema = decl.parametersJsonSchema ?? decl.parameters;
      assert.deepEqual(untypedDiscriminators(schema, `pi-google:${decl.name}`), [], `Pi Google-wire schema for ${decl.name} has untyped enum/const`);
    }
    for (const cardTool of CARD_TOOLS) {
      const offered = decls.find((decl) => decl.name?.endsWith(cardTool));
      assert.ok(offered, `Pi Google-wire request should include ${cardTool}`);
      assertCardSchema(offered.parametersJsonSchema ?? offered.parameters, `pi-google:${cardTool}`);
    }
  } finally {
    await Promise.all(sessions.map((session) => session.close().catch(() => {})));
    await pi.stop();
    server.closeAllConnections();
    server.close();
  }
});
