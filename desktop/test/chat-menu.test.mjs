// Desktop in-chat ⋯ menu (ChatOptions: Archive/Restore, never Delete), Main Chat archive transition,
// and Threads row menu (Pages.tsx rowMenuItems: keeps both Archive/Restore and Delete… with confirmation).
import test from "node:test";
import assert from "node:assert/strict";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "esbuild";
import { renderKitStub } from "./render-kit-stub.mjs";

globalThis.window ??= { botkins: {} };
globalThis.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
globalThis.window.matchMedia ??= globalThis.matchMedia;

const outFile = join(new URL(".", import.meta.url).pathname, `.chat-menu-bundle-${process.pid}.mjs`);
const srcDir = new URL("../src/", import.meta.url).pathname;

let capturedMenus = [];
globalThis.__capturedGlisseMenus = capturedMenus;

await build({
  stdin: {
    contents: `
      export { chatArchiveOption, runChatArchive, runChatRestore, confirmChatAction } from "./chatOptions";
      export { ChatOptions, chatOptionGroups } from "./ChatView";
      export { rowMenuItems } from "./Pages";
    `,
    resolveDir: srcDir,
    loader: "ts",
  },
  outfile: outFile,
  bundle: true,
  format: "esm",
  platform: "node",
  jsx: "automatic",
  external: ["react", "react-dom", "react-dom/server", "react/jsx-runtime", "lucide-react"],
  plugins: [
    renderKitStub,
    {
      name: "chat-menu-test-stubs",
      setup(b) {
        b.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }));
        b.onLoad({ filter: /\.(wav|mp3|png|svg)$/ }, () => ({ contents: 'export default "";', loader: "js" }));
        b.onResolve({ filter: /^\.\.?\/Avatar$/ }, () => ({ path: "avatar", namespace: "avatar-stub" }));
        b.onLoad({ filter: /.*/, namespace: "avatar-stub" }, () => ({
          contents: `export const BotAvatar = () => null; export const activityLabel = () => ""; export const botActivity = () => "idle"; export const chatActivity = () => "idle"; export const useOutcome = () => "idle"; export const Mascot = () => null; export const useAvatarAnimations = () => false;`,
          loader: "js",
        }));
        b.onResolve({ filter: /^glisse$/ }, () => ({ path: "glisse", namespace: "glisse-stub" }));
        b.onLoad({ filter: /.*/, namespace: "glisse-stub" }, () => ({
          contents: `
            import React from "react";
            const N = (p) => React.createElement("div", null, p?.children);
            export const Button = (p) => React.createElement("button", null, p.children);
            export const Glass = (props) => {
              if (props.role === 'menu') {
                const items = [];
                function walk(nodes) {
                  React.Children.forEach(nodes, child => {
                    if (!React.isValidElement(child)) return;
                    if (child.props.role === 'menuitem') items.push({label: child.props['aria-label'], onSelect: child.props.onClick});
                    else if (child.props.role === 'separator') items.push('separator');
                    else walk(child.props.children);
                  });
                }
                walk(props.children);
                globalThis.__capturedGlisseMenus.push({items});
              }
              return N(props);
            };
            export const Input = N;
            export const Menu = (props) => {
              globalThis.__capturedGlisseMenus.push(props);
              return React.createElement("div", { "data-menu": props["aria-label"] });
            };
            export const Pill = N;
            export const SearchField = N;
            export const Segmented = N;
            export const SegmentedControl = N;
            export const Slider = N;
            export const Switch = () => null;
            export const TabBar = N;
            export const Tabs = N;
            export const Tooltip = N;
          `,
          loader: "js",
        }));
        b.onResolve({ filter: /^@tanstack\/react-virtual$/ }, () => ({ path: "virtual", namespace: "noop-stub" }));
        b.onResolve({ filter: /^react-markdown$|^remark-gfm$|^rehype-highlight$/ }, () => ({ path: "md", namespace: "noop-stub" }));
        b.onLoad({ filter: /.*/, namespace: "noop-stub" }, () => ({
          contents: `export default function Noop() { return null; } export const defaultRangeExtractor = () => []; export const useVirtualizer = () => ({ getVirtualItems: () => [], getTotalSize: () => 0 });`,
          loader: "js",
        }));
      },
    },
  ],
});

let mod;
try {
  mod = await import(pathToFileURL(outFile).href);
} finally {
  try { unlinkSync(outFile); } catch {}
}

const { chatArchiveOption, runChatArchive, runChatRestore, ChatOptions, chatOptionGroups, rowMenuItems } = mod;

function makeState(overrides = {}) {
  return {
    bots: [{ id: "pip", name: "Pip", role: "Assistant", instructions: "" }],
    chats: [],
    runs: [],
    requests: [],
    streams: {},
    intents: {},
    settings: {},
    ...overrides,
  };
}

function makeChat(overrides = {}) {
  return {
    id: "c1",
    botId: "pip",
    title: "Project notes",
    time: 1000,
    messages: [{ role: "user", text: "hi" }],
    ...overrides,
  };
}

function memberState(perms, memberId = "m_1") {
  return makeState({
    team: {
      me: { memberId, name: "Ana", role: { id: "r1", name: "Member", perms } },
      people: [
        { id: "owner", name: "Owner" },
        { id: memberId, name: "Ana" },
      ],
    },
  });
}

function renderChatOptions(props) {
  capturedMenus.length = 0;
  const html = renderToStaticMarkup(React.createElement(ChatOptions, props));
  return { html, menu: capturedMenus[0] ?? null };
}

test("desktop in-chat ChatOptions offers Archive/Restore and never Delete for Main Chat and regular chat", () => {
  const state = makeState();
  const mainChat = makeChat({ id: "m1", title: "Main chat", main: true });
  const regular = makeChat({ id: "c1", title: "Design thread" });
  const archived = makeChat({ id: "c2", title: "Old thread", archived: true });

  // Main Chat: Archive present, Delete absent.
  const mainMenu = renderChatOptions({
    state,
    chat: mainChat,
    fail: () => {},
    onArchive: () => {},
    onRestore: () => {},
  }).menu;
  assert.ok(mainMenu, "ChatOptions renders menu for Main chat");
  const mainLabels = mainMenu.items.filter((i) => i !== "separator").map((i) => i.label);
  assert.ok(mainLabels.includes("Archive"), "Main chat in-chat menu offers Archive");
  assert.equal(mainLabels.some((l) => /delete/i.test(l)), false, "Main chat in-chat menu never offers Delete");

  // Regular chat: Archive present, Delete absent.
  const regMenu = renderChatOptions({
    state,
    chat: regular,
    fail: () => {},
    onArchive: () => {},
    onRestore: () => {},
  }).menu;
  const regLabels = regMenu.items.filter((i) => i !== "separator").map((i) => i.label);
  assert.ok(regLabels.includes("Archive"), "Regular chat in-chat menu offers Archive");
  assert.equal(regLabels.some((l) => /delete/i.test(l)), false, "Regular chat in-chat menu never offers Delete");

  // Archived chat: Restore present, Delete absent.
  const archMenu = renderChatOptions({
    state,
    chat: archived,
    fail: () => {},
    onArchive: () => {},
    onRestore: () => {},
  }).menu;
  const archLabels = archMenu.items.filter((i) => i !== "separator").map((i) => i.label);
  assert.ok(archLabels.includes("Restore"), "Archived chat in-chat menu offers Restore");
  assert.equal(archLabels.includes("Archive"), false);
  assert.equal(archLabels.some((l) => /delete/i.test(l)), false, "Archived chat in-chat menu never offers Delete");

  // Permission and ownership rules match mobile.
  const chatMember = memberState({ agents: ["view", "chat"] });
  const viewOnlyMember = memberState({ agents: ["view"] });
  const memberMain = makeChat({ id: "mm1", main: true, createdBy: "m_1" });
  const ownerThread = makeChat({ id: "o1", createdBy: undefined, invited: ["m_1"] });
  assert.deepEqual(chatArchiveOption(chatMember, memberMain), { kind: "archive", label: "Archive" });
  assert.equal(chatArchiveOption(state, memberMain), null, "owner viewing another member's Main chat cannot archive it");
  assert.equal(chatArchiveOption(chatMember, ownerThread), null, "invited member cannot archive starter's thread");
  assert.equal(chatArchiveOption(viewOnlyMember, memberMain), null, "view-only member cannot archive");
});

test("grouped menu keeps Main actions gated and Reset last", () => {
  const run = () => {};
  const props = { state: makeState(), fail: run, onArchive: run, find: run, threads: run, details: run, files: run, artifacts: run, pin: run,
    context: { percent: 38, open: run }, exportMarkdown: run, controls: { clearCanvas: run, compact: run, reset: run } };
  const labels = main => renderChatOptions({ ...props, chat: makeChat({main}) }).menu.items.map(i => i.label ?? i);
  const first = ["Find in chat", "Threads", "separator", "Files", "Artifacts", "separator", "Details and model", "Pin", "Archive", "More"];
  assert.deepEqual(labels(true), first);
  assert.deepEqual(labels(false), first);
  // The page behind More: what a person does now and then, and Reset by itself at the end.
  const more = (main, extra) => chatOptionGroups({ ...props, ...extra, chat: makeChat({main}) }).more.map(group => group.rows.map(row => row.label));
  const exports = ["Export as Markdown (.md)…", "Export as Plain text (.txt)…", "Export as CSV (.csv)…"];
  assert.deepEqual(more(true), [exports, ["Context window", "Compact context", "Clear chat"], ["Reset context"]]);
  assert.deepEqual(more(false), [["Regenerate title", ...exports], ["Context window", "Compact context"]]);
  const reset = chatOptionGroups({ ...props, chat: makeChat({main: true}) }).more.at(-1).rows[0];
  assert.equal(reset.danger, true);
  assert.equal(reset.hint, "Start fresh. Keep messages visible.");
  // How full the window is stays in sight, and a chat without details still has its context window on the first page.
  const about = extra => chatOptionGroups({ ...props, ...extra, chat: makeChat() }).first.at(-1).rows;
  assert.equal(about().find(row => row.label === "Details and model").hint, "38% of context used");
  assert.deepEqual(about({ details: undefined }).map(row => row.label), ["Context window", "Pin", "Archive"]);
});

test("Clear, Archive and Reset wait for approval; only Reset is destructive", async () => {
  for (const action of ["Clear chat", "Archive", "Reset context"]) {
    let runs = 0;
    for (const answer of [null, "ok"]) {
      await mod.confirmChatAction(action, true, async prompt => {
        assert.equal(prompt.confirm, action);
        assert.equal(!!prompt.danger, action === "Reset context");
        assert.match(prompt.body, action === "Reset context" ? /can’t undo/ : action === "Archive" ? /next Main chat/ : /keeps its context/);
        return answer;
      }, () => runs++);
      assert.equal(runs, answer ? 1 : 0);
    }
  }
});

test("desktop archiving a Main Chat retires it and opens the fresh Main Chat; errors stay in place", async () => {
  const mainChat = makeChat({ id: "main-1", botId: "pip", main: true });
  const calls = [];
  const notices = [];
  const errors = [];
  let left = 0;

  const ok = await runChatArchive(mainChat, {
    setChatFlags: async (id, flags) => void calls.push(["setChatFlags", id, flags]),
    mainChat: async (botId) => {
      calls.push(["mainChat", botId]);
      return "main-2";
    },
    openFreshMainChat: async (id) => void calls.push(["openFreshMainChat", id]),
    leave: () => void left++,
    notice: (msg) => void notices.push(msg),
    fail: (err) => void errors.push(err),
  });
  assert.equal(ok, true);
  assert.deepEqual(calls, [
    ["setChatFlags", "main-1", { archived: true }],
    ["mainChat", "pip"],
    ["openFreshMainChat", "main-2"],
  ]);
  assert.deepEqual(notices, ["Archived"]);
  assert.equal(errors.length, 0);
  assert.equal(left, 0);

  // Busy Main chat error keeps the user on the chat and never calls mainChat.
  calls.length = 0;
  notices.length = 0;
  const busyOk = await runChatArchive(mainChat, {
    setChatFlags: async () => {
      throw new Error("This chat is busy.");
    },
    mainChat: async (botId) => {
      calls.push(["mainChat", botId]);
      return "never";
    },
    openFreshMainChat: () => void calls.push(["openFreshMainChat"]),
    leave: () => void left++,
    notice: (msg) => void notices.push(msg),
    fail: (err) => void errors.push(err.message),
  });
  assert.equal(busyOk, false);
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, ["This chat is busy."]);
  assert.equal(left, 0);

  // Regular chat archive leaves cleanly.
  const regular = makeChat({ id: "c-reg", botId: "pip" });
  const regOk = await runChatArchive(regular, {
    setChatFlags: async (id, flags) => void calls.push(["setChatFlags", id, flags]),
    mainChat: async () => {
      calls.push(["mainChat"]);
      return "never";
    },
    openFreshMainChat: () => void calls.push(["openFreshMainChat"]),
    leave: () => void left++,
    notice: (msg) => void notices.push(msg),
    fail: (err) => void errors.push(err),
  });
  assert.equal(regOk, true);
  assert.deepEqual(calls, [["setChatFlags", "c-reg", { archived: true }]]);
  assert.equal(left, 1);

  // Restore clears archived flag and notices "Restored".
  calls.length = 0;
  notices.length = 0;
  const restored = await runChatRestore(regular, {
    setChatFlags: async (id, flags) => void calls.push(["setChatFlags", id, flags]),
    notice: (msg) => void notices.push(msg),
    fail: (err) => void errors.push(err),
  });
  assert.equal(restored, true);
  assert.deepEqual(calls, [["setChatFlags", "c-reg", { archived: false }]]);
  assert.deepEqual(notices, ["Restored"]);
});

test("desktop Threads row menu (Pages.tsx rowMenuItems) keeps both Archive/Restore and Delete… with confirmation", async () => {
  const deleted = [];
  const flags = [];
  const asks = [];
  globalThis.window.botkins = {
    setChatFlags: async (id, patch) => void flags.push([id, patch]),
    deleteChat: async (id) => void deleted.push(id),
  };
  const state = makeState();
  const actions = { fail: () => {} };
  const ask = async (opts) => {
    asks.push(opts);
    return true;
  };
  const openSection = () => {};

  // Main chat row menu keeps Archive and Delete… with confirmation.
  const mainChat = makeChat({ id: "m1", title: "Main chat", main: true });
  const mainItems = rowMenuItems(state, mainChat, actions, ask, openSection).filter((i) => i !== "separator");
  const mainArchive = mainItems.find((i) => i.label === "Archive");
  const mainDelete = mainItems.find((i) => i.label === "Delete…");
  assert.ok(mainArchive, "Threads Main chat row menu keeps Archive");
  assert.ok(mainDelete && mainDelete.danger, "Threads Main chat row menu keeps dangerous Delete…");

  mainDelete.run();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(asks.length, 1);
  assert.equal(asks[0].title, "Delete this Main chat?");
  assert.equal(asks[0].danger, true);
  assert.deepEqual(deleted, ["m1"]);

  // Regular chat row menu keeps Archive and Delete… with confirmation.
  const regular = makeChat({ id: "c1", title: "Weekly plan" });
  const regItems = rowMenuItems(state, regular, actions, ask, openSection).filter((i) => i !== "separator");
  assert.ok(regItems.some((i) => i.label === "Archive"), "Threads regular chat row menu keeps Archive");
  const regDelete = regItems.find((i) => i.label === "Delete…");
  assert.ok(regDelete && regDelete.danger, "Threads regular chat row menu keeps dangerous Delete…");
  regItems.find((i) => i.label === "Archive").run();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(flags, [["c1", { archived: true }]]);

  // Archived chat row menu keeps Restore and Delete….
  const archived = makeChat({ id: "c2", title: "Old plan", archived: true });
  const archItems = rowMenuItems(state, archived, actions, ask, openSection).filter((i) => i !== "separator");
  assert.ok(archItems.some((i) => i.label === "Restore"), "Threads archived chat row menu keeps Restore");
  assert.ok(archItems.some((i) => i.label === "Delete…" && i.danger), "Threads archived chat row menu keeps Delete…");
});
