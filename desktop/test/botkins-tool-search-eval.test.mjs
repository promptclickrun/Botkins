// How well tool_search finds the right Botkins tool for a plain request (tool-defer.mjs bm25Search).
// The catalog is the real one: every tool the workspace's modules build (collectLiveToolDefinitions),
// as `rebuildToolCatalog` indexes it. Each query is worded the way a model asks, not as a tool name.
// The floors sit just under the measured hit rates, so a change that makes search worse fails here.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bm25Search } from "../desktop/tool-defer.mjs";
import { Workspace } from "./starter.mjs";

const root = mkdtempSync(join(tmpdir(), "botkins-tool-search-eval-"));
after(() => rmSync(root, { recursive: true, force: true }));

/** Measured 2026-12-04 over 161 tools: top-1 33/48 (68.8%), top-3 41/48 (85.4%). Each floor allows one query less. */
const TOP1_FLOOR = 32 / 48;
const TOP3_FLOOR = 40 / 48;

/** [query, the tool that answers it] */
export const LABELLED = [
  ["remind me every morning at 8 with the weather", "routine_create"],
  ["stop my daily digest for now", "routine_pause"],
  ["change the schedule of an existing routine", "routine_update"],
  ["which routines do I have", "routine_list"],
  ["when a github issue is opened run these steps", "workflow_create"],
  ["start a workflow run right now", "workflow_run"],
  ["remember that I prefer window seats", "memory_save"],
  ["forget what you know about my old address", "memory_forget"],
  ["search the team wiki for the onboarding page", "wiki_search"],
  ["write a new wiki page about our release process", "wiki_write"],
  ["what did we talk about last week about the budget", "session_search"],
  ["create a task on the board for Scout", "task_create"],
  ["show me my tasks on the board", "task_list"],
  ["ask Patch to review this code", "ask_teammate"],
  ["run a subagent in parallel to research this", "subagent_run"],
  ["put a dashboard panel on my Today page", "today_publish"],
  ["show a chart card inline in this message", "render_card"],
  ["open a website beside the chat", "side_pane_web"],
  ["react with a thumbs up emoji", "react"],
  ["post a news item to the person's feed", "board_post"],
  ["how do I set up the phone app", "how_to_botkins"],
  ["ask the person to choose between two options", "ask_person"],
  ["log in using my saved password", "use_credential"],
  ["pay for this order with Link", "payment_request"],
  ["is there a newer version of Botkins", "check_app_update"],
  ["send a text message to Mom", "imessage_send"],
  ["search my email for the flight confirmation", "mail_search"],
  ["what's on my calendar tomorrow", "phone_calendar_events"],
  ["add a dentist appointment to my calendar", "phone_calendar_create_event"],
  ["find Sarah's phone number in my contacts", "phone_contacts_search"],
  ["how many steps did I walk today", "phone_health_summary"],
  ["log 500 mL of water", "phone_health_log"],
  ["where is my phone right now", "phone_location"],
  ["play my running playlist", "phone_music_play"],
  ["skip to the next song", "phone_music_control"],
  ["open a web page in the browser", "browser_open"],
  ["take a screenshot of the browser tab", "browser_screenshot"],
  ["click the submit button on the page", "browser_click"],
  ["type my name into the form field", "browser_type"],
  ["list the running apps on this computer", "computer_apps"],
  ["click a button in a native mac app window", "computer_act"],
  ["boot an iOS simulator and show it", "simulator_open"],
  ["run a shell command on my other machine", "node_exec"],
  ["read a file on the Mac Studio node", "node_read_file"],
  ["connect my Gmail account", "request_app_connection"],
  ["install a plugin from the marketplace", "search_plugins"],
  ["add an item to the project's to-do list", "todo_add"],
  ["make a shareable prototype link for this design", "claude_artifact"],
];

/** The catalog a deferred tool_search sees: every live Botkins tool, without the bridge itself. */
function catalog() {
  const ws = new Workspace(mkdtempSync(join(root, "ws-")), null, () => {});
  return ws.collectLiveToolDefinitions().filter((tool) => !["tool_search", "tool_get", "tool_call"].includes(tool.name));
}

/** Top-1 and top-3 hit rates of `search` over LABELLED, and the queries that missed the top 3. */
export function evaluate(tools, search = bm25Search) {
  let top1 = 0;
  let top3 = 0;
  const misses = [];
  for (const [query, expected] of LABELLED) {
    const ranked = search(tools, query, { limit: 8 }).map((hit) => hit.name);
    if (ranked[0] === expected) top1++;
    if (ranked.slice(0, 3).includes(expected)) top3++;
    else misses.push({ query, expected, got: ranked.slice(0, 3), rank: ranked.indexOf(expected) + 1 || null });
  }
  return { total: LABELLED.length, top1: top1 / LABELLED.length, top3: top3 / LABELLED.length, misses };
}

test("tool_search ranks the right tool first or near it for plain requests", () => {
  const tools = catalog();
  const names = new Set(tools.map((tool) => tool.name));
  for (const [, expected] of LABELLED) assert.ok(names.has(expected), expected + " is in the catalog");

  const { total, top1, top3, misses } = evaluate(tools);
  console.log(`tool_search eval over ${tools.length} tools, ${total} queries: top-1 ${(top1 * 100).toFixed(1)}%, top-3 ${(top3 * 100).toFixed(1)}%`);
  for (const miss of misses) console.log(`  miss: ${JSON.stringify(miss.query)} -> ${miss.expected} (rank ${miss.rank ?? ">8"}); got ${miss.got.join(", ")}`);
  assert.ok(top1 >= TOP1_FLOOR, `top-1 ${top1} fell under ${TOP1_FLOOR}`);
  assert.ok(top3 >= TOP3_FLOOR, `top-3 ${top3} fell under ${TOP3_FLOOR}`);
});
