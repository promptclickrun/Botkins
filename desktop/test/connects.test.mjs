// A chat's Connect card (desktop/connects.mjs): the bot's tool, one shared attempt per app, the
// check that decides it is connected, the chat going on once, and what never leaves the host.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { ComposioError, MCP_URL } from "../desktop/composio.mjs";
import { ATTEMPT_MS, Connects } from "../desktop/connects.mjs";
import { REMOTE_METHODS } from "../desktop/link/methods.mjs";
import { chatPart, runPart } from "../desktop/link/parts.mjs";
import { authorize, defaultTeam } from "../desktop/link/team.mjs";
import { linkCapabilities } from "../desktop/runtime.mjs";

const PAGE = "https://connect.composio.dev/link/ln_secret";
const CATALOG = {
  revision: "r1",
  categories: [],
  toolkits: [
    { slug: "github", name: "GitHub", description: "", logo: "https://logos.composio.dev/api/github", categories: [], noAuth: false },
    { slug: "gmail", name: "Gmail", description: "", logo: null, categories: [], noAuth: false },
    { slug: "slack", name: "Slack", description: "", logo: null, categories: [], noAuth: false },
    { slug: "notion", name: "Notion", description: "", logo: null, categories: [], noAuth: false },
    { slug: "linear", name: "Linear", description: "", logo: null, categories: [], noAuth: false },
    { slug: "hackernews", name: "Hacker News", description: "", logo: null, categories: [], noAuth: true },
  ],
};

/** A stand-in for the workspace's Composio client, counting what it is asked. */
function fakeComposio() {
  const accounts = { github: [] };
  const calls = { connection: 0, connect: 0, removed: [], servers: [] };
  return {
    accounts,
    calls,
    signedIn: true,
    statusOnly: null,
    async catalog() {
      return CATALOG;
    },
    async connection(slug, serverId) {
      calls.connection++;
      calls.servers.push(serverId);
      if (!this.signedIn) throw new ComposioError("Sign in with Composio first.");
      return { status: this.statusOnly, accounts: (accounts[slug] ?? []).map((account) => ({ ...account })) };
    },
    async connect(slug, serverId) {
      calls.connect++;
      calls.servers.push(serverId);
      await new Promise((resolve) => setTimeout(resolve, 5));
      (accounts[slug] ??= []).push({ id: "ca_new", status: "pending" });
      return { redirectUrl: PAGE, pendingId: "ca_new", accounts: accounts[slug] };
    },
    async removeAccount(slug, id) {
      calls.removed.push(id);
      accounts[slug] = accounts[slug].filter((account) => account.id !== id);
    },
  };
}

function setup(t, { clock = { now: 1_000_000 } } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-connects-"));
  const ws = new Workspace(dir, async () => ({}), () => {});
  ws.state.mcpServers.push({ id: "composio", name: "composio", type: "http", url: MCP_URL, enabled: true, oauth: {} });
  ws.composio = fakeComposio();
  // The timers never fire in these tests: each look is asked for with check().
  const connects = new Connects(ws, { now: () => clock.now, delay: () => 60 * 60_000 });
  ws.connects = connects;
  const sent = [];
  ws.submit = (chatId, text, options) => sent.push({ chatId, text, options });
  t.after(() => {
    connects.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const bot = ws.state.bots[0];
  /** A chat whose turn is under way, with the tool the bot is given. */
  const turn = () => {
    const chatId = ws.createChat(bot.id);
    const run = { id: "run-" + chatId, chatId, status: "Working" };
    ws.state.runs.unshift(run);
    ws.chat(chatId).messages.push({ role: "user", text: "Show my open GitHub issues", runId: run.id, time: 1 });
    const task = { stopped: false };
    ws.active.set(chatId, task);
    const tools = connects.tools(bot, ws.chat(chatId), run, task);
    const call = async (app, more) => JSON.parse(await tools[0].handler({ app, ...more }));
    const withdraw = async (args) => JSON.parse(await tools[1].handler(args));
    return { chatId, run, task, tools, call, withdraw, done: () => ws.active.delete(chatId) };
  };
  return { ws, connects, composio: ws.composio, bot, turn, sent, clock };
}

function privateSetup(t, options) {
  const state = setup(t, options);
  const server = state.ws.state.mcpServers[0];
  Object.assign(server, { person: "owner", app: "composio" });
  const invited = new Map();
  state.ws.chatPeople = (id) => ({ createdBy: state.ws.chat(id)?.createdBy ?? "owner", invited: invited.get(id) ?? [] });
  return { ...state, server, invited };
}

test("the bot gets a card only for an app that needs connecting, and the card holds nothing private", async (t) => {
  const { composio, turn } = setup(t);
  const { run, call } = turn();
  assert.deepEqual((await call("hackernews")).status, "ready");
  composio.accounts.github = [{ id: "ca_1", status: "active" }];
  assert.equal((await call("github")).status, "connected");
  assert.equal(run.connects, undefined, "a connected app shows no card");

  composio.accounts.github = [];
  const asked = await call("GitHub ");
  assert.equal(asked.status, "needed");
  assert.match(asked.message, /press Connect/);
  assert.deepEqual(run.connects.map(({ toolkit, name, logo, status }) => ({ toolkit, name, logo, status })), [{ toolkit: "github", name: "GitHub", logo: "https://logos.composio.dev/api/github", status: "needed" }]);
  // Asking again in the same reply gives the same card.
  assert.equal((await call("github")).card, asked.card);
  assert.equal(run.connects.length, 1);
  await assert.rejects(call("not a slug!"), /toolkit slug/);
  await assert.rejects(call("nosuchapp"), /no app called nosuchapp/);
});

test("the tool is there only when this bot's turn may use the computer's Composio tool", (t) => {
  const { ws, connects, bot, turn } = setup(t);
  assert.deepEqual(turn().tools.map((tool) => tool.name), ["request_app_connection", "withdraw_app_connection"]);
  bot.mcpOff = ["composio"];
  assert.equal(turn().tools.length, 0);
  bot.mcpOff = [];
  ws.state.mcpServers[0].enabled = false;
  assert.equal(turn().tools.length, 0);
  ws.state.mcpServers[0].enabled = true;
  // A member whose role can't use tool servers wrote the message.
  ws.teamOf = () => ({ members: [{ id: "m1", groupId: "g" }], groups: [{ id: "g", roleId: "r" }], roles: [{ id: "r", perms: { mcp: ["view"] } }] });
  const { chatId, run, task } = turn();
  ws.chat(chatId).messages.at(-1).author = { memberId: "m1" };
  assert.equal(connects.tools(bot, ws.chat(chatId), run, task).length, 0);
});

test("Connect uses only the Composio account selected for the live audience", async (t) => {
  const { ws, connects, composio, bot } = setup(t);
  const shared = ws.state.mcpServers[0];
  const privateOwner = { id: "owner-composio", name: "owner-composio", type: "http", url: MCP_URL, enabled: true, oauth: {}, person: "owner", app: "composio" };
  ws.state.mcpServers.push(privateOwner);
  ws.teamOf = () => ({
    members: [{ id: "m_guest", groupId: "g" }],
    groups: [{ id: "g", roleId: "r" }],
    roles: [{ id: "r", bots: "all", perms: { mcp: ["use"] } }],
  });
  const invited = new Map();
  ws.chatPeople = (id) => ({ createdBy: ws.chat(id)?.createdBy ?? "owner", invited: invited.get(id) ?? [] });
  const chat = ws.chat(ws.createChat(bot.id, "Shared Connect"));
  invited.set(chat.id, ["m_guest"]);
  const run = { id: "shared-connect-run", chatId: chat.id, status: "Working" };
  const task = { run, stopped: false };
  ws.state.runs.unshift(run);
  ws.active.set(chat.id, task);
  chat.messages.push({ role: "user", text: "Connect GitHub", runId: run.id, time: 1 });

  const [tool] = connects.tools(bot, chat, run, task);
  assert.ok(tool, "the explicitly shared Composio server remains available");
  await tool.handler({ app: "github" });
  assert.equal(run.connects[0].serverId, shared.id);
  assert.ok(composio.calls.servers.every((id) => id === shared.id), "connection lookup never selects the owner's private server");

  shared.enabled = false;
  assert.equal(connects.tools(bot, chat, run, task).length, 0, "a private owner server is not a fallback in a shared turn");
});

test("a Connect lookup and poll stop when the audience changes away from their account", async (t) => {
  const { ws, connects, composio, bot } = setup(t);
  ws.state.mcpServers[0].person = "owner";
  const invited = new Map();
  ws.chatPeople = (id) => ({ createdBy: "owner", invited: invited.get(id) ?? [] });
  const chat = ws.chat(ws.createChat(bot.id, "Private Connect"));
  const run = { id: "private-connect-run", chatId: chat.id, status: "Working" };
  const task = { run, stopped: false };
  ws.state.runs.unshift(run);
  ws.active.set(chat.id, task);
  chat.messages.push({ role: "user", text: "Connect GitHub", runId: run.id, time: 1 });
  const originalCatalog = composio.catalog.bind(composio);
  composio.catalog = async () => {
    invited.set(chat.id, ["m_guest"]);
    return originalCatalog();
  };
  await assert.rejects(() => connects.tools(bot, chat, run, task)[0].handler({ app: "github" }), /can't use Composio any more/);
  assert.equal(composio.calls.connection, 0, "the private lookup did not start after catalog latency changed the audience");

  invited.set(chat.id, []);
  composio.catalog = originalCatalog;
  const card = JSON.parse(await connects.tools(bot, chat, run, task)[0].handler({ app: "github" })).card;
  await connects.open(chat.id, card);
  const before = composio.calls.connection;
  invited.set(chat.id, ["m_guest"]);
  await connects.look("github", ws.state.mcpServers[0].id);
  assert.equal(composio.calls.connection, before, "a pending private account is not polled for the widened chat");
});

test("shared private-account attempts complete and fail only the cards still authorized for that account", async (t) => {
  for (const outcome of ["active", "failed"]) {
    for (const unavailableIndex of [null, 0, 1]) {
      const { connects, composio, turn, sent, invited } = privateSetup(t);
      const turns = [turn(), turn()];
      const cards = await Promise.all(turns.map(async (current) => (await current.call("github")).card));
      for (const current of turns) current.done();
      const opened = await Promise.all(turns.map((current, index) => connects.open(current.chatId, cards[index])));
      assert.ok(opened.every((state) => state.status === "waiting"), "both private cards join the same pending attempt");

      if (unavailableIndex !== null) invited.set(turns[unavailableIndex].chatId, ["m_guest"]);
      composio.accounts.github[0].status = outcome;
      const availableIndex = unavailableIndex === null ? 0 : 1 - unavailableIndex;
      const available = await connects.check(turns[availableIndex].chatId, cards[availableIndex]);
      assert.equal(available.status, outcome === "active" ? "connected" : "failed");
      if (unavailableIndex === null) {
        assert.equal(turns[1].run.connects[0].status, available.status, "the stable private control updates both cards");
        assert.deepEqual(sent.map((item) => item.chatId).sort(), outcome === "active" ? turns.map((item) => item.chatId).sort() : []);
      } else {
        assert.equal(turns[unavailableIndex].run.connects[0].status, "unavailable", outcome + " completion leaves the unauthorized card unavailable");
        assert.deepEqual(sent.map((item) => item.chatId), outcome === "active" ? [turns[availableIndex].chatId] : []);
      }
      assert.deepEqual(composio.calls.removed, outcome === "active" ? [] : ["ca_new"]);
    }
  }
});

test("starting a Connect attempt rechecks private-account authority after its lookup but keeps an eligible joiner", async (t) => {
  {
    const { connects, composio, turn, invited } = privateSetup(t);
    const current = turn();
    const card = (await current.call("github")).card;
    current.done();
    composio.connection = async () => {
      invited.set(current.chatId, ["m_guest"]);
      return { status: null, accounts: [] };
    };
    assert.equal((await connects.open(current.chatId, card)).status, "unavailable");
    assert.equal(composio.calls.connect, 0, "a widened private chat does not start a connection page");
  }

  {
    const { connects, composio, turn, invited } = privateSetup(t);
    const turns = [turn(), turn()];
    const cards = await Promise.all(turns.map(async (current) => (await current.call("github")).card));
    for (const current of turns) current.done();
    const lookupStarted = Promise.withResolvers();
    const releaseLookup = Promise.withResolvers();
    composio.connection = async () => {
      lookupStarted.resolve();
      await releaseLookup.promise;
      return { status: null, accounts: [] };
    };
    const first = connects.open(turns[0].chatId, cards[0]);
    await lookupStarted.promise;
    const second = connects.open(turns[1].chatId, cards[1]);
    invited.set(turns[0].chatId, ["m_guest"]);
    releaseLookup.resolve();
    const [one, two] = await Promise.all([first, second]);
    assert.equal(one.status, "unavailable");
    assert.deepEqual([two.status, two.url], ["waiting", PAGE]);
    assert.equal(composio.calls.connect, 1, "the still-authorized joiner keeps the shared attempt");
  }
});

test("a stored waiting card is rechecked after a late active or sign-in lookup before committing", async (t) => {
  {
    const { connects, composio, turn, sent } = privateSetup(t);
    const current = turn();
    const card = (await current.call("github")).card;
    current.done();
    current.run.connects[0].status = "waiting";
    composio.statusOnly = "active";
    assert.equal((await connects.check(current.chatId, card)).status, "connected");
    assert.deepEqual(sent.map((item) => item.chatId), [current.chatId], "a still-private stored card has the existing stable behavior");
  }

  for (const outcome of ["active", "sign_in"]) {
    const { connects, composio, turn, sent, invited } = privateSetup(t);
    const current = turn();
    const card = (await current.call("github")).card;
    current.done();
    current.run.connects[0].status = "waiting";
    composio.connection = async () => {
      invited.set(current.chatId, ["m_guest"]);
      if (outcome === "sign_in") throw new ComposioError("Sign in with Composio first.");
      return { status: "active", accounts: [] };
    };
    assert.equal((await connects.check(current.chatId, card)).status, "unavailable");
    assert.equal(sent.length, 0, outcome + " cannot resume the widened chat");
  }
});

test("presses on two devices and in two chats share one attempt; connecting continues each chat once", async (t) => {
  const { ws, connects, composio, turn, sent } = setup(t);
  const first = turn();
  const second = turn();
  const a = (await first.call("github")).card;
  const b = (await second.call("github")).card;
  first.done();
  second.done();

  const [one, two, three] = await Promise.all([connects.open(first.chatId, a), connects.open(first.chatId, a), connects.open(second.chatId, b)]);
  assert.equal(composio.calls.connect, 1, "one sign-in page for the app");
  for (const state of [one, two, three]) assert.deepEqual([state.status, state.url], ["waiting", PAGE]);
  // The page and the account stay on the host: nothing of them is saved with the chat.
  const saved = JSON.stringify(ws.state);
  assert.ok(!saved.includes("ln_secret") && !saved.includes("ca_new"));

  // Not yet: the card waits.
  assert.equal((await connects.check(first.chatId, a)).status, "waiting");
  assert.equal(sent.length, 0);

  composio.accounts.github[0].status = "active";
  assert.equal((await connects.check(first.chatId, a)).status, "connected");
  assert.equal(second.run.connects[0].status, "connected");
  assert.deepEqual(sent.map((item) => [item.chatId, item.text]).sort(), [[first.chatId, "I connected GitHub. Go on with what I asked."], [second.chatId, "I connected GitHub. Go on with what I asked."]].sort());

  // Looking again, or pressing again, never sends a second message.
  await connects.check(first.chatId, a);
  assert.equal((await connects.open(first.chatId, a)).status, "connected");
  assert.equal(sent.length, 2);
  assert.deepEqual(composio.calls.removed, []);
});

test("a failed account or an expired page ends the attempt, removes its account and offers a retry", async (t) => {
  const clock = { now: 1_000_000 };
  const { connects, composio, turn } = setup(t, { clock });
  const { chatId, call, done } = turn();
  const card = (await call("github")).card;
  done();
  await connects.open(chatId, card);
  composio.accounts.github[0].status = "failed";
  const failed = await connects.check(chatId, card);
  assert.equal(failed.status, "failed");
  assert.match(failed.note, /didn't finish/);
  assert.deepEqual(composio.calls.removed, ["ca_new"]);

  // Try again: a new attempt, which expires when nobody finishes it.
  assert.equal((await connects.open(chatId, card)).status, "waiting");
  assert.equal(composio.calls.connect, 2);
  clock.now += ATTEMPT_MS;
  assert.equal((await connects.check(chatId, card)).status, "expired");
  assert.deepEqual(composio.calls.removed, ["ca_new", "ca_new"]);
});

test("a status-only reply that says active settles a card; a restart asks a waiting card to be pressed again", async (t) => {
  const { ws, composio, turn, sent } = setup(t);
  const { chatId, call, done } = turn();
  const card = (await call("github")).card;
  done();
  await ws.connects.open(chatId, card);

  // Botkins restarts: the attempt is gone with it.
  ws.connects.close();
  const after = new Connects(ws, { delay: () => 60 * 60_000 });
  t.after(() => after.close());
  composio.accounts.github = [];
  assert.equal((await after.check(chatId, card)).status, "needed");
  assert.equal(sent.length, 0);

  // Connected elsewhere meanwhile (Composio answers with the app's status and no accounts).
  composio.statusOnly = "active";
  await after.open(chatId, card);
  assert.equal(composio.calls.connect, 1, "no new page for an app that is active");
  assert.equal(sent.length, 1);
});

test("access taken away while the card shows: Connect does nothing, and says why", async (t) => {
  const { ws, connects, composio, bot, turn } = setup(t);
  const { chatId, call, done } = turn();
  const card = (await call("github")).card;
  done();
  bot.mcpOff = ["composio"];
  const before = composio.calls.connection;
  const state = await connects.open(chatId, card);
  assert.equal(state.status, "unavailable");
  assert.equal(state.url, undefined);
  assert.equal(composio.calls.connection, before, "Composio isn't asked");
  // Given back: the card can be pressed again.
  bot.mcpOff = [];
  assert.equal((await connects.open(chatId, card)).status, "waiting");
  assert.ok(ws.chat(chatId));
});

test("without Composio's sign-in the card says to sign in, and comes back once it is", async (t) => {
  const { connects, composio, turn } = setup(t);
  composio.signedIn = false;
  const { chatId, call, done } = turn();
  const asked = await call("github");
  done();
  assert.equal(asked.status, "sign_in");
  assert.match(asked.message, /Marketplace › Apps/);
  composio.signedIn = true;
  assert.equal((await connects.check(chatId, asked.card)).status, "needed");
  await assert.rejects(connects.open(chatId, "nope"), /can't be found/);
});

test("dismissing a card settles it for good: no look, lost access or restart brings Connect back", async (t) => {
  for (const from of ["needed", "sign_in", "failed", "expired", "unavailable"]) {
    const { ws, connects, composio, bot, turn, sent } = setup(t);
    const { chatId, run, call, done } = turn();
    const card = (await call("github")).card;
    done();
    run.connects[0].status = from;
    const answer = connects.dismiss(chatId, card);
    assert.deepEqual([answer.status, answer.closed], ["unavailable", "dismissed"], "the answer has a state older apps can draw");
    assert.equal(run.connects[0].status, "dismissed", "the saved card keeps the real one");

    const looks = composio.calls.connection;
    await connects.check(chatId, card);
    bot.mcpOff = ["composio"];
    await connects.check(chatId, card);
    bot.mcpOff = [];
    ws.connects.close();
    const after = new Connects(ws, { delay: () => 60 * 60_000 });
    t.after(() => after.close());
    assert.equal((await after.check(chatId, card)).closed, "dismissed");
    assert.equal(run.connects[0].status, "dismissed", "from " + from);
    assert.equal(composio.calls.connection, looks, "Composio isn't asked");
    assert.equal(sent.length, 0, "dismissing starts no turn");
  }
});

test("dismissing during sign-in stops the attempt; a sign-in that finishes late connects the app but never continues the chat", async (t) => {
  const { connects, composio, turn, sent } = setup(t);
  const { chatId, run, call, done } = turn();
  const card = (await call("github")).card;
  done();
  await connects.open(chatId, card);
  assert.equal(connects.attempts.size, 1);
  connects.dismiss(chatId, card);
  assert.equal(connects.attempts.size, 0);
  assert.deepEqual(composio.calls.removed, [], "the account is left alone: its page may be finishing now");

  composio.accounts.github[0].status = "active";
  await connects.look("github", "composio");
  await connects.check(chatId, card);
  assert.equal(run.connects[0].status, "dismissed");
  assert.equal(sent.length, 0);
  // The app is connected all the same: the bot's next request says so, and pressing Connect after all goes on.
  assert.equal((await turn().call("github")).status, "connected");
  assert.equal((await connects.open(chatId, card)).status, "connected");
  assert.equal(sent.length, 1);
  // Not now after that never disconnects it.
  assert.equal(connects.dismiss(chatId, card).status, "connected");
  assert.deepEqual(composio.calls.removed, []);
});

test("a look that is under way when the card is dismissed changes nothing", async (t) => {
  for (const pressed of [true, false]) {
    const { connects, composio, turn, sent } = setup(t);
    const { chatId, run, call, done } = turn();
    const card = (await call("github")).card;
    done();
    if (pressed) await connects.open(chatId, card);
    const release = Promise.withResolvers();
    composio.connection = async () => (await release.promise, { status: "active", accounts: [{ id: "ca_new", status: "active" }] });
    const look = connects.check(chatId, card);
    connects.dismiss(chatId, card);
    release.resolve();
    assert.equal((await look).closed, "dismissed");
    assert.equal(run.connects[0].status, "dismissed");
    assert.equal(sent.length, 0);
  }
});

test("two chats share one attempt: dismissing one card leaves the other's sign-in going", async (t) => {
  const { connects, composio, turn, sent } = setup(t);
  const first = turn();
  const second = turn();
  const a = (await first.call("github")).card;
  const b = (await second.call("github")).card;
  first.done();
  second.done();
  await Promise.all([connects.open(first.chatId, a), connects.open(second.chatId, b)]);
  connects.dismiss(first.chatId, a);
  assert.equal(connects.attempts.size, 1);
  composio.accounts.github[0].status = "active";
  assert.equal((await connects.check(second.chatId, b)).status, "connected");
  assert.equal(first.run.connects[0].status, "dismissed");
  assert.deepEqual(sent.map((item) => item.chatId), [second.chatId]);

});

test("Not now and Connect at the same moment: the later press decides", async (t) => {
  {
    const { connects, composio, turn, sent } = setup(t);
    const { chatId, run, call, done } = turn();
    const card = (await call("github")).card;
    done();
    const opening = connects.open(chatId, card);
    connects.dismiss(chatId, card);
    const state = await opening;
    assert.deepEqual([state.closed, state.url], ["dismissed", undefined], "no page opens for a dismissed card");
    assert.equal(composio.calls.connect, 0);
    assert.equal(run.connects[0].status, "dismissed");
    assert.equal(connects.attempts.size, 0);
    assert.equal(sent.length, 0);
  }
  {
    // Connect, Not now, then Connect again before the first press has its answer.
    const { connects, composio, turn } = setup(t);
    const { chatId, run, call, done } = turn();
    const card = (await call("github")).card;
    done();
    const first = connects.open(chatId, card);
    connects.dismiss(chatId, card);
    const second = connects.open(chatId, card);
    const [one, two] = await Promise.all([first, second]);
    assert.equal(one.url, undefined, "the press that was dismissed opens no page");
    assert.deepEqual([two.status, two.url], ["waiting", PAGE]);
    assert.equal(run.connects[0].status, "waiting");
    assert.equal(composio.calls.connect, 1);
  }
  {
    // Connected a moment before Not now arrives: it stays connected, and the chat continued once.
    const { connects, composio, turn, sent } = setup(t);
    const { chatId, call, done } = turn();
    const card = (await call("github")).card;
    done();
    await connects.open(chatId, card);
    composio.accounts.github[0].status = "active";
    await connects.check(chatId, card);
    assert.equal(connects.dismiss(chatId, card).status, "connected");
    assert.equal(sent.length, 1);
  }
});

test("the bot hears once that its card was dismissed, and asks again only when the person brings the app up", async (t) => {
  const clock = { now: 1_000_000 };
  const { ws, connects, bot, turn, sent } = setup(t, { clock });
  const { chatId, run, call } = turn();
  const chat = ws.chat(chatId);
  const card = (await call("github")).card;
  assert.equal(connects.dismissals(bot, chat), "");
  connects.dismiss(chatId, card);
  assert.equal(sent.length, 0);
  assert.equal(connects.dismissals({ id: "other-bot" }, chat), "", "another bot isn't told of it");
  assert.match(connects.dismissals(bot, chat), /dismissed your card to connect GitHub/);
  assert.equal(connects.dismissals(bot, chat), "", "once");

  const again = await call("github");
  assert.equal(again.status, "dismissed");
  assert.match(again.message, /person_asked/);
  // The bot can't claim it: the person hasn't written since.
  assert.equal((await call("github", { person_asked: true })).status, "dismissed");
  chat.messages.push({ role: "user", text: "Connect GitHub after all", time: clock.now + 1 });
  clock.now += 2;
  assert.equal((await call("github")).status, "dismissed");
  assert.equal((await call("github", { person_asked: true })).status, "needed");
  assert.deepEqual(run.connects.map((item) => item.status), ["dismissed", "needed"]);
  // Another chat was never told no.
  assert.equal((await turn().call("github")).status, "needed");
});

test("the bot takes back its own card in a later turn, and says why", async (t) => {
  const { ws, connects, composio, bot, turn, sent } = setup(t);
  const { chatId, run, call, done } = turn();
  const card = (await call("github")).card;
  done();
  await connects.open(chatId, card);
  const later = { id: "later", chatId, status: "Working" };
  ws.state.runs.unshift(later);
  const task = { stopped: false };
  ws.active.set(chatId, task);
  const [request, withdraw] = connects.tools(bot, ws.chat(chatId), later, task);
  assert.equal(JSON.parse(await withdraw.handler({ app: "github", reason: "You meant\nGmail." })).status, "withdrawn");
  assert.deepEqual([run.connects[0].status, run.connects[0].note], ["withdrawn", "No longer needed: You meant Gmail."]);
  assert.equal(connects.attempts.size, 0);
  // Its sign-in finishing late doesn't continue the chat, and an old Connect press does nothing.
  composio.accounts.github[0].status = "active";
  assert.equal((await connects.check(chatId, card)).closed, "withdrawn");
  assert.equal((await connects.open(chatId, card)).closed, "withdrawn");
  assert.equal(sent.length, 0);
  assert.equal(JSON.parse(await withdraw.handler({ card })).message, "That card is already closed.");
  // A card taken back is not a no from the person.
  composio.accounts.github = [];
  assert.equal(JSON.parse(await request.handler({ app: "github" })).status, "needed");
  ws.active.delete(chatId);
});

test("a correction leaves one card, and closed cards leave room for new ones", async (t) => {
  const { composio, turn } = setup(t);
  const { run, call, withdraw } = turn();
  const wrong = (await call("gmail")).card;
  assert.equal((await call("github", { replace: "gmail" })).status, "needed");
  assert.deepEqual(run.connects.map((card) => [card.toolkit, card.status]), [["gmail", "withdrawn"], ["github", "needed"]]);
  assert.equal(run.connects[0].id, wrong);
  // A correction to an app that is connected already leaves none.
  composio.accounts.slack = [{ id: "ca_s", status: "active" }];
  assert.equal((await call("slack", { replace: run.connects[1].id })).status, "connected");
  assert.ok(run.connects.every((card) => card.status === "withdrawn"));
  composio.accounts.slack = [];
  // One that can't be made leaves the first card where it was.
  await call("gmail");
  await assert.rejects(call("nosuchapp", { replace: "gmail" }), /no app called/);
  assert.equal(run.connects.at(-1).status, "needed");
  for (const app of ["github", "slack", "notion"]) await call(app);
  await assert.rejects(call("linear"), /at most four/);
  assert.equal((await call("linear", { replace: "notion" })).status, "needed", "a replacement takes the place of the card it closes");
  // Some models fill the options they don't use with an empty value.
  assert.equal((await withdraw({ card: "", app: "linear", reason: null })).status, "withdrawn");
  assert.equal((await call("notion", { replace: "" })).status, "needed");
  await withdraw({ card: null, app: "notion" });
  assert.equal((await call("notion", { replace: null })).status, "needed");
});

test("a bot can't take back or replace another bot's card, or one in another chat", async (t) => {
  const { ws, connects, bot, turn } = setup(t);
  const here = turn();
  const there = turn();
  const card = (await here.call("github")).card;
  await assert.rejects(there.withdraw({ card }), /no Connect card/);
  await assert.rejects(there.withdraw({ app: "github" }), /no Connect card/);
  await assert.rejects(there.call("gmail", { replace: card }), /no Connect card/);
  assert.equal(there.run.connects, undefined, "a refused correction shows no card");
  const chat = ws.chat(here.chatId);
  const other = { ...bot, id: "other-bot" };
  assert.throws(() => connects.withdraw(other, chat, "github"), /no Connect card/);
  await assert.rejects(here.withdraw({}), /Name the card/);
  // Cards from before they named their bot: a one-bot chat's are its bot's, a group's are nobody's.
  delete here.run.connects[0].botId;
  chat.botIds = [bot.id, other.id];
  assert.throws(() => connects.withdraw(bot, chat, "github"), /no Connect card/);
  delete chat.botIds;
  assert.throws(() => connects.withdraw(other, chat, "github"), /no Connect card/);
  assert.equal(connects.withdraw(bot, chat, "github").status, "withdrawn");
});

test("older apps are sent a closed card as one they draw without a Connect button", async (t) => {
  const { ws, connects, turn } = setup(t);
  const { chatId, run, call, withdraw, done } = turn();
  connects.dismiss(chatId, (await call("github")).card);
  await call("gmail");
  await withdraw({ app: "gmail" });
  await call("slack");
  connects.dismissals(ws.state.bots[0], ws.chat(chatId));
  const live = runPart(ws.state, chatId).connects;
  assert.deepEqual(live.map(({ status, closed, note }) => ({ status, closed, note })), [
    { status: "unavailable", closed: "dismissed", note: "Dismissed" },
    { status: "unavailable", closed: "withdrawn", note: "No longer needed" },
    { status: "needed", closed: undefined, note: undefined },
  ]);
  assert.ok(live.every((card) => !("told" in card)));
  done();
  run.status = "Done";
  ws.chat(chatId).messages.push({ role: "assistant", text: "Press Connect.", runId: run.id, time: 2 });
  assert.deepEqual(chatPart(ws.state, chatId).runs[0].connects, live, "the same in the transcript");
  assert.equal(run.connects[0].status, "dismissed", "the saved card is untouched");
});

test("Not now is the owner's alone, and only a computer that carries it says so", () => {
  const args = ["chat-1", "card-1"];
  assert.ok(REMOTE_METHODS.has("composio.cardDismiss"));
  const team = defaultTeam();
  team.members.push({ id: "m1", name: "Sam", groupId: team.groups[0].id });
  assert.match(authorize({ kind: "member", memberId: "m1", name: "Sam" }, team, "composio.cardDismiss", args), /owner/i);
  assert.equal(authorize({ kind: "owner" }, team, "composio.cardDismiss", args), "");
  assert.ok(linkCapabilities().includes("connect-dismiss-v1"));
  assert.ok(!linkCapabilities(new Set([...REMOTE_METHODS].filter((name) => name !== "composio.cardDismiss"))).includes("connect-dismiss-v1"));
});
