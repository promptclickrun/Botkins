#!/usr/bin/env node
// Replays a recorded multi-turn Botkins session's tool set and reports input tokens per turn
// before (all tools eager with full definitions) vs after (PR 2: always-only + bridge / native deferral + trimmed schemas).
//
// Usage:
//   node desktop/scripts/measure-tool-policy-tokens.mjs
//   node desktop/scripts/measure-tool-policy-tokens.mjs --json

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Workspace } from "../desktop/workspace.mjs";
import { defineTool } from "../desktop/providers/provider.mjs";
import {
  createDeferralBridge,
  formatDeferredPromptLine,
  fullToolDefinition,
  searchDeferredTools,
} from "../desktop/tool-defer.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = resolve(__dirname, "../test/fixtures/tool-policy-session-replay.json");

/** Standard ~4 chars/token approximation for tool JSON schemas and prompt text. */
export const estimateTokens = (text) => Math.ceil(Buffer.byteLength(String(text ?? ""), "utf8") / 4);

/** Wire JSON representation sent to a model for one tool definition (pre-PR-2 eager full definition). */
function eagerFullSchema(tool) {
  return {
    name: tool.name,
    description: tool.fullDescription || tool.description || "",
    parameters: tool.fullParameters || tool.parameters || { type: "object", properties: {} },
  };
}

/** Wire JSON representation sent directly in PR 2 (compact description + parameters). */
function directSchema(tool) {
  return {
    name: tool.name,
    description: tool.description || "",
    parameters: tool.parameters || { type: "object", properties: {} },
  };
}

/** Realistic representative phone tools matching desktop/link/phone-tools.mjs when a phone is paired. */
function samplePhoneTools() {
  const mk = (name, description, properties) =>
    defineTool(name, {
      family: "phone",
      description,
      parameters: { type: "object", properties },
      handler: async () => ({ ok: true }),
    });
  return [
    mk("phone_calendar_list", "Lists the calendars on the person's phone.", {}),
    mk("phone_calendar_events", "Reads events from the calendars on the person's phone between two times.", {
      from: { type: "string", description: "Start ISO 8601 date-time or YYYY-MM-DD" },
      to: { type: "string", description: "End ISO 8601 date-time or YYYY-MM-DD" },
      calendar: { type: "string", description: "Optional calendar name or id" },
      query: { type: "string", description: "Optional title/location filter" },
      limit: { type: "number", description: "Max events (default 50)" },
    }),
    mk("phone_contacts_search", "Searches contacts on the person's phone by name, phone, or email.", {
      query: { type: "string" },
      limit: { type: "number" },
    }),
    mk("phone_contacts_get", "Reads one contact from the person's phone in full by id.", { id: { type: "string" } }),
    mk("phone_location", "Returns the person's phone location: latitude, longitude, accuracy, and street address.", {}),
    mk("phone_photos_recent", "Lists recent photos and videos on the person's phone, newest first.", {
      from: { type: "string" },
      to: { type: "string" },
      album: { type: "string" },
      limit: { type: "number" },
    }),
    mk("phone_photos_get", "Brings one photo from the person's phone to this computer.", {
      id: { type: "string" },
      maxSize: { type: "number" },
    }),
    mk("phone_health_summary", "Summarizes Health data from the person's phone for a span of days.", {
      from: { type: "string" },
      to: { type: "string" },
    }),
    mk("phone_health_samples", "Reads Health records of one kind from the person's phone between two times.", {
      type: { type: "string" },
      from: { type: "string" },
      to: { type: "string" },
      limit: { type: "number" },
    }),
    mk("phone_music_now_playing", "Reads the Apple Music item currently playing on the person's phone.", {}),
    mk("phone_music_search", "Searches Apple Music by title, artist, or playlist name.", {
      query: { type: "string" },
      limit: { type: "number" },
    }),
    mk("phone_music_library", "Lists Apple Music playlists or recently played songs.", {
      type: { type: "string" },
      limit: { type: "number" },
    }),
  ];
}

/** Measure before/after input tokens across a recorded multi-turn session. */
export async function measureSession(fixturePath = FIXTURE_PATH) {
  const fixture = JSON.parse(readFileSync(fixturePath, "utf8"));
  const dir = mkdtempSync(join(tmpdir(), "botkins-measure-tokens-"));
  const fakeClient = {
    start: async () => {},
    stop: async () => {},
    listModels: async () => [],
    createSession: async () => ({ sendAndWait: async () => ({}), destroy: async () => {}, on: () => () => {} }),
  };
  const ws = new Workspace(dir, () => fakeClient, () => {});
  try {
    if (!ws.state.bots.length) ws.addBot({ name: "MeasureBot", role: "Assistant", instructions: "Help manage tasks and household schedules." });
    const bot = ws.state.bots[0];
    const chatId = ws.createChat(bot.id);
    const chat = ws.chat(chatId);
    const run = { id: "r-measure", chatId: chat.id, botId: bot.id, status: "Working", steps: [] };

    // Build full live tool surface from Workspace + realistic paired phone tools.
    const liveTools = [...ws.sessionTools(bot, chat, run), ...samplePhoneTools()];
    const dedup = new Map();
    for (const t of liveTools) {
      if (!dedup.has(t.name)) dedup.set(t.name, t);
    }
    const allTools = [...dedup.values()];

    // Split by real policyFor decisions.
    const alwaysTools = [];
    const deferredTools = [];
    const deferredMap = new Map();
    for (const tool of allTools) {
      const decision = ws.policyFor(bot, chat, run, null, tool.name, { tool, family: tool.family });
      if (decision === "always") alwaysTools.push(tool);
      else if (decision === "deferred") {
        deferredTools.push(tool);
        deferredMap.set(tool.name, tool);
      }
    }

    // Build bridge tools and cache-stable prompt line.
    const bridgeTools = createDeferralBridge({
      ws,
      bot,
      chat,
      run,
      deferredTools,
      turnTools: allTools,
    });
    const promptLine = formatDeferredPromptLine(deferredTools);
    const directBridgeSet = [...alwaysTools, ...bridgeTools];

    // Measure trimmed vs full definitions for the 6 oversized tools.
    const trimmedTargets = ["routine_create", "routine_update", "today_publish", "workflow_create", "render_card", "render_ui"];
    const definitionTrims = trimmedTargets
      .map((name) => allTools.find((t) => t.name === name))
      .filter(Boolean)
      .map((tool) => {
        const beforeChars = JSON.stringify(eagerFullSchema(tool)).length;
        const afterDirectChars = JSON.stringify(directSchema(tool)).length;
        const searchRowChars = JSON.stringify({
          name: tool.name,
          family: tool.family,
          description: tool.shortDescription || tool.description,
        }).length;
        return {
          name: tool.name,
          beforeChars,
          afterDirectChars,
          searchRowChars,
          savedDirectPct: Math.round(((beforeChars - afterDirectChars) / beforeChars) * 1000) / 10,
        };
      });

    // Baseline static per-turn overhead (all tools sent eager with full un-trimmed definitions).
    const beforeToolsJson = JSON.stringify(allTools.map(eagerFullSchema));
    const beforePerTurnTokens = estimateTokens(beforeToolsJson);

    // Bridge mode static per-turn overhead (always tools + 3 bridge tools + fixed prompt line).
    const afterBridgeStaticJson = JSON.stringify(directBridgeSet.map(directSchema));
    const promptLineTokens = estimateTokens(promptLine);
    const afterBridgeStaticTokens = estimateTokens(afterBridgeStaticJson) + promptLineTokens;

    // Native deferral mode static per-turn overhead (always tools sent full + deferred tools as compact name/hint stubs; no bridge tools, no prompt line).
    const nativeStub = (tool) => ({
      name: tool.name,
      description: tool.shortDescription || String(tool.description || "").slice(0, 120),
      defer: "auto",
    });
    const afterNativeStaticJson = JSON.stringify([
      ...alwaysTools.map(directSchema),
      ...deferredTools.map(nativeStub),
    ]);
    const afterNativeStaticTokens = estimateTokens(afterNativeStaticJson);

    // Replay each turn in the recorded session and accumulate on-demand search/get payloads.
    const seenBridgeGets = new Set();
    const seenNativeGets = new Set();
    let cumulativeConversationBridgeTokens = 0;
    let cumulativeConversationNativeTokens = 0;
    const turnRows = [];
    const promptPrefixes = [];

    for (const turn of fixture.turns) {
      // Prompt prefix stays identical across every turn (cache stability check).
      promptPrefixes.push(afterBridgeStaticJson + "\n" + promptLine);

      let turnSearchTokens = 0;
      for (const s of turn.searches ?? []) {
        const hits = searchDeferredTools({
          sqlite: ws.sqlite,
          deferredTools,
          query: s.query,
          family: s.family ?? null,
          usageCounts: ws.getToolUsage(bot.id),
        });
        turnSearchTokens += estimateTokens(JSON.stringify({ query: s.query, results: hits }));
      }

      let turnGetBridgeTokens = 0;
      let turnGetNativeTokens = 0;
      for (const name of turn.gets ?? []) {
        const tool = deferredMap.get(name);
        if (!tool) continue;
        const fullPayload = JSON.stringify(fullToolDefinition(tool));
        if (!seenBridgeGets.has(name)) {
          seenBridgeGets.add(name);
          turnGetBridgeTokens += estimateTokens(fullPayload);
        }
        if (!seenNativeGets.has(name)) {
          seenNativeGets.add(name);
          turnGetNativeTokens += estimateTokens(JSON.stringify(directSchema(tool)));
        }
      }

      cumulativeConversationBridgeTokens += turnSearchTokens + turnGetBridgeTokens;
      cumulativeConversationNativeTokens += turnGetNativeTokens;

      const userTokens = estimateTokens(turn.userPrompt || "");
      const beforeTurn = beforePerTurnTokens + userTokens;
      const afterBridgeTurn = afterBridgeStaticTokens + cumulativeConversationBridgeTokens + userTokens;
      const afterNativeTurn = afterNativeStaticTokens + cumulativeConversationNativeTokens + userTokens;

      turnRows.push({
        turn: turn.turn,
        label: turn.label,
        beforeTokens: beforeTurn,
        afterBridgeTokens: afterBridgeTurn,
        afterNativeTokens: afterNativeTurn,
        bridgeDeltaPct: Math.round(((afterBridgeTurn - beforeTurn) / beforeTurn) * 1000) / 10,
        nativeDeltaPct: Math.round(((afterNativeTurn - beforeTurn) / beforeTurn) * 1000) / 10,
        onDemandToolsLoaded: (turn.gets ?? []).filter((n) => deferredMap.has(n)),
      });
    }

    const totalBefore = turnRows.reduce((s, r) => s + r.beforeTokens, 0);
    const totalAfterBridge = turnRows.reduce((s, r) => s + r.afterBridgeTokens, 0);
    const totalAfterNative = turnRows.reduce((s, r) => s + r.afterNativeTokens, 0);
    const prefixStable = promptPrefixes.every((p) => p === promptPrefixes[0]);

    return {
      fixture: fixture.name,
      toolCounts: {
        total: allTools.length,
        always: alwaysTools.length,
        deferred: deferredTools.length,
        bridgeSentPerTurn: directBridgeSet.length,
      },
      promptLine,
      promptLineTokens,
      prefixStable,
      staticPerTurn: {
        beforeTokens: beforePerTurnTokens,
        afterBridgeTokens: afterBridgeStaticTokens,
        afterNativeTokens: afterNativeStaticTokens,
        bridgeReductionPct: Math.round(((beforePerTurnTokens - afterBridgeStaticTokens) / beforePerTurnTokens) * 1000) / 10,
        nativeReductionPct: Math.round(((beforePerTurnTokens - afterNativeStaticTokens) / beforePerTurnTokens) * 1000) / 10,
      },
      definitionTrims,
      turns: turnRows,
      totals: {
        beforeTokens: totalBefore,
        afterBridgeTokens: totalAfterBridge,
        afterNativeTokens: totalAfterNative,
        bridgeReductionPct: Math.round(((totalBefore - totalAfterBridge) / totalBefore) * 1000) / 10,
        nativeReductionPct: Math.round(((totalBefore - totalAfterNative) / totalBefore) * 1000) / 10,
      },
    };
  } finally {
    ws.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = await measureSession();
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`Fixture: ${report.fixture}`);
    console.log(
      `Tools: ${report.toolCounts.total} total -> ${report.toolCounts.always} always + ${report.toolCounts.deferred} deferred (${report.toolCounts.bridgeSentPerTurn} sent directly in bridge mode)`,
    );
    console.log(`Fixed prompt line (${report.promptLineTokens} tokens, cache-stable across all turns: ${report.prefixStable}):`);
    console.log(`  ${report.promptLine}`);
    console.log("");
    console.log("Static per-turn tool schema input tokens:");
    console.log(`  Before (all eager):   ${report.staticPerTurn.beforeTokens} tokens`);
    console.log(`  After (bridge mode):  ${report.staticPerTurn.afterBridgeTokens} tokens (-${report.staticPerTurn.bridgeReductionPct}%)`);
    console.log(`  After (native defer): ${report.staticPerTurn.afterNativeTokens} tokens (-${report.staticPerTurn.nativeReductionPct}%)`);
    console.log("");
    console.log("Per-turn replay (input tokens including cumulative on-demand tool definitions):");
    for (const row of report.turns) {
      console.log(
        `  Turn ${row.turn}: before=${row.beforeTokens} | bridge=${row.afterBridgeTokens} (${row.bridgeDeltaPct}%) | native=${row.afterNativeTokens} (${row.nativeDeltaPct}%) — ${row.label}`,
      );
    }
    console.log("");
    console.log(
      `6-turn total: before=${report.totals.beforeTokens} | bridge=${report.totals.afterBridgeTokens} (-${report.totals.bridgeReductionPct}%) | native=${report.totals.afterNativeTokens} (-${report.totals.nativeReductionPct}%)`,
    );
    console.log("");
    console.log("Oversized definition trims (JSON chars):");
    for (const d of report.definitionTrims) {
      console.log(`  ${d.name}: full=${d.beforeChars} -> direct=${d.afterDirectChars} (-${d.savedDirectPct}%), search row=${d.searchRowChars}`);
    }
  }
}
