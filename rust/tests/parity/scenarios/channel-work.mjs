// Channels that hold shared work ("channel-work-v1"): goals, a Lead, a Brief and history, the repository a channel
// follows, the bots' goal tools, and who may do what. The same calls from the command line are in
// crates/bk-control/tests/parity.mjs.
//
// "GitHub" is a bare repository on this computer, one for each host, reached by git over a stand-in for ssh
// (fixtures/ssh-github) and cloned by the stand-in for gh. Nothing reaches the real one.
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resultOf } from "../model.mjs";
import { memberPhone, own, scene } from "../team-lib.mjs";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures");
const GITHUB = (() => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "bk-parity-github-")));
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  // No maintenance in the background: it would still be writing when a host's folder is copied.
  writeFileSync(join(dir, "gitconfig"), '[url "git@github.com:"]\n\tinsteadOf = https://github.com/\n[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n');
  return dir;
})();
// Both hosts' git processes get the same author and times, so a commit has the same id on both.
const WHO = { GIT_AUTHOR_NAME: "Parity", GIT_AUTHOR_EMAIL: "parity@example.com", GIT_COMMITTER_NAME: "Parity", GIT_COMMITTER_EMAIL: "parity@example.com", GIT_AUTHOR_DATE: "2030-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2030-01-01T00:00:00Z" };
const ENV = {
  ...WHO,
  PATH: FIXTURES + ":" + process.env.PATH,
  GH_FAKE_SIGNED_IN: "1",
  GH_FAKE_GITHUB: GITHUB,
  GH_FAKE_SSH: join(FIXTURES, "ssh-github"),
  GH_FAKE_CLONE_BASE: "git@github.com:",
  GIT_SSH_COMMAND: join(FIXTURES, "ssh-github"),
  GIT_SSH_VARIANT: "ssh",
  GIT_CONFIG_GLOBAL: join(GITHUB, "gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
};
const git = (cwd, ...args) =>
  execFileSync("git", ["-C", cwd, "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...WHO, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_EDITOR: "true" } }).trim();
const commit = (dir, file, text) => {
  writeFileSync(join(dir, file), text);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "change " + file);
  return git(dir, "rev-parse", "HEAD");
};

/** The repository this host's channel follows, and what someone else does to it. */
function github(h) {
  const owner = "acme-" + h.host.kind;
  h.known["<owner>"] = owner;
  const dir = join(GITHUB, owner);
  rmSync(dir, { recursive: true, force: true });
  rmSync(dir + ".down", { force: true });
  const work = join(dir, "work");
  const bare = join(dir, "site.git");
  mkdirSync(work, { recursive: true });
  git(work, "init", "-q", "-b", "main");
  commit(work, "shared.txt", "one\ntwo\nthree\n");
  execFileSync("git", ["clone", "-q", "--bare", work, bare], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
  git(work, "remote", "add", "origin", bare);
  return {
    repository: owner + "/site",
    head: () => git(work, "rev-parse", "HEAD"),
    move(file, text) {
      const sha = commit(work, file, text);
      git(work, "push", "-q", "origin", "main");
      return sha;
    },
    rewrite() {
      git(work, "commit", "-q", "--amend", "-m", "rewritten");
      git(work, "push", "-q", "--force", "origin", "main");
    },
    down(on) {
      if (on) appendFileSync(dir + ".down", "x");
      else rmSync(dir + ".down", { force: true });
    },
    gone(on) {
      renameSync(on ? bare : bare + ".gone", on ? bare + ".gone" : bare);
    },
  };
}

/** Where a branch of the channel's repository is checked out. The phones are not told. */
const worktreeOf = (folder, branch) => git(folder, "worktree", "list", "--porcelain").split("\n\n").find((block) => block.includes("branch refs/heads/" + branch + "\n") || block.endsWith("branch refs/heads/" + branch)).split("\n")[0].slice("worktree ".length);

const bots = async (h) => {
  const ids = {};
  for (const [name, role] of [["Pip", "Assistant"], ["Scout", "Researcher"], ["Patch", "Engineer"]]) {
    ids[name] = await h.raw("addBot", { name, role, instructions: "You help." });
    await h.until(() => h.parts.bots?.some((one) => one.id === ids[name]), "bot " + name);
  }
  return ids;
};
const projectOf = (h, id) => h.parts.projects?.find((one) => one.id === id);
/** Waits for the channel's repository to be at rest and as expected, and keeps how it looks. */
const rests = async (h, id, label, check) => {
  await h.until(() => {
    const repo = projectOf(h, id)?.repo;
    return repo && repo.state !== "syncing" && check(repo);
  }, "the repository: " + label, 60000);
  // What a turn's end or a second look brings a moment later.
  await h.sleep(700);
  await h.until(() => projectOf(h, id)?.repo?.state !== "syncing", "the repository to rest: " + label, 60000);
  h.keep(label, projectOf(h, id).repo);
};
const contentOf = (message) => (typeof message?.content === "string" ? message.content : (message?.content ?? []).map((part) => part.text ?? "").join(""));
const named = (body, name) => body.tools?.find((one) => one.function.name.replace(/^botkins(?:-[0-9a-f]{16})?_/, "") === name)?.function;
const isTitle = (text) => text.startsWith("<conversation>") && text.endsWith("Reply with the title.");

/** A bot that does with the channel's goals what the latest line says. The goal tools are loaded on demand. */
const goalBot = (text, body) => {
  if (isTitle(text)) return "A title";
  const result = resultOf(body);
  if (result !== null) return "Seen.";
  const bridge = (tool, args) => ({ tools: [{ name: named(body, tool)?.name ?? tool, arguments: args }] });
  const call = (name, args) => bridge("tool_call", { name, args });
  const does = {
    "Show the goal list tool": () => bridge("tool_get", { name: "channel_goals" }),
    "Show the goal tool": () => bridge("tool_get", { name: "channel_goal" }),
    "Add a goal": () => call("channel_goal", { text: "Paint the shed" }),
    "List the goals": () => call("channel_goals", {}),
    "Change a gone goal": () => call("channel_goal", { id: "gone", text: "x" }),
    "Add an empty goal": () => call("channel_goal", { text: " " }),
  };
  // A channel that grew tells its bot the earlier messages again, so the last one asked for wins.
  const [asked] = Object.keys(does).filter((one) => text.includes(one)).sort((a, b) => text.lastIndexOf(b) - text.lastIndexOf(a));
  return asked ? does[asked]() : "ok";
};

export default [
  {
    name: "goals, Lead, Brief and history of a channel, with two people editing",
    async run(h) {
      const ids = await bots(h);
      const topic = await h.call("createTopicChannel", [ids.Pip, ids.Scout], "Launch", "Plan the launch");
      const site = await h.call("createProject", { name: "Site", description: "The website" });
      await h.until(() => h.chat(topic) && projectOf(h, site), "both channels");
      for (const args of [["nothing", { text: "x" }], [topic, { text: "" }], [topic, { text: "x".repeat(501) }], [topic, { text: 5 }], [topic, "x"], [topic, {}], [topic], [], [5, { text: "x" }]]) {
        await h.try("channelWork.saveGoal", ...args);
      }
      const goal = await h.call("channelWork.saveGoal", topic, { text: "  Ship it  " });
      await h.part("projects", (list) => list.some((one) => one.channel?.chatId === topic && one.goals?.length === 1));
      const project = h.parts.projects.find((one) => one.channel?.chatId === topic).id;
      const first = await h.call("channelWork.saveGoal", topic, { id: goal.id, text: "Ship on Monday", base: goal.updatedAt });
      await h.try("channelWork.saveGoal", project, { id: goal.id, text: "Ship on Friday", base: goal.updatedAt - 1 });
      await h.try("channelWork.saveGoal", project, { id: goal.id, done: true, base: first.updatedAt });
      await h.try("channelWork.saveGoal", project, { id: goal.id, done: true });
      await h.try("channelWork.saveGoal", project, { id: "gone", text: "x" });
      await h.try("channelWork.saveGoal", project, { id: goal.id, text: "" });
      const second = await own(h, "channelWork.saveGoal", project, { text: "From the window", done: true });
      await own(h, "channelWork.saveGoal", project, { text: "" });
      await h.try("channelWork.removeGoal", topic, second.id, second.updatedAt + 1);
      await h.try("channelWork.removeGoal", topic, second.id, second.updatedAt);
      await h.try("channelWork.removeGoal", topic, second.id);
      await h.try("channelWork.removeGoal", "nothing", second.id);

      const brief = await h.call("channelWork.saveBrief", topic, "Keep it small.", null);
      await h.call("channelWork.saveBrief", topic, "Keep it very small.", brief.updatedAt);
      await h.try("channelWork.saveBrief", topic, "Three", brief.updatedAt);
      await h.try("channelWork.saveBrief", topic, "Three", null);
      await h.try("channelWork.saveBrief", topic, "x".repeat(20001));
      await h.try("channelWork.saveBrief", topic, 5);
      await h.try("projectBrief", project);
      await h.try("setProjectBrief", project, "From the project page");

      const base = { title: "Launch", purpose: "Plan the launch" };
      await h.try("channelWork.update", topic, { title: "Launch day" }, base);
      await h.try("channelWork.update", topic, { title: "Liftoff" }, base);
      await h.try("channelWork.update", topic, { purpose: "Ship" }, base);
      await h.try("channelWork.update", topic, { botIds: [ids.Scout, ids.Patch] });
      await h.try("channelWork.update", topic, { botIds: [] });
      await h.try("channelWork.update", topic, { botIds: [ids.Pip, "missing"] });
      await h.try("channelWork.update", topic, { botIds: [ids.Scout, ids.Patch], leadId: ids.Patch }, { botIds: [ids.Scout, ids.Pip], leadId: ids.Pip });
      await h.try("channelWork.update", topic, { leadId: "missing" });
      await h.try("channelWork.update", topic, { title: "" });
      await h.try("channelWork.update", topic, { title: "x".repeat(121) });
      await h.try("channelWork.update", topic, {});
      await h.try("channelWork.update", site, { botIds: [ids.Pip, ids.Scout], leadId: ids.Scout });
      await h.try("channelWork.update", site, { title: "Site two", purpose: "Both" }, { title: "Site", purpose: "The website" });
      await h.try("updateProject", project, { name: "Renamed from Projects", description: "Too" });
      await h.try("renameChat", topic, "Renamed chat");
      await h.try("updateTopicChannel", topic, [ids.Patch, ids.Scout], "Liftoff", "Go");
      await h.try("deleteBot", ids.Scout);
      await h.try("deleteBot", ids.Patch);
      await h.try("projectChat", site);
      await h.try("channelWork.update", site, { botIds: [ids.Scout] });
      await h.try("channelWork.grow", topic);
      await h.try("channelWork.grow", "nothing");
      await h.part("chats", (list) => list.some((one) => one.id === topic && one.title === "Liftoff") && list.some((one) => one.projectChat && one.title === "Site two"));
      await h.part("projects", (list) => list.find((one) => one.id === project)?.name === "Liftoff" && list.find((one) => one.id === site)?.channel?.botIds?.length === 1);

      const history = await h.call("channelWork.history", topic);
      const entry = (test) => history.find(test)?.id;
      await h.try("channelWork.restore", topic, entry((e) => e.what === "brief" && e.after === "Keep it very small."));
      await h.try("channelWork.restore", topic, entry((e) => e.what === "details" && e.after?.title === "Launch day"));
      await h.try("channelWork.restore", topic, entry((e) => e.what === "goal" && e.after === null));
      await h.try("channelWork.restore", topic, entry((e) => e.what === "goal" && e.before === null));
      await h.try("channelWork.restore", topic, "gone");
      await h.try("channelWork.history", "nothing");
      await h.try("channelWork.history", topic);
      await h.try("channelWork.history", site);

      // A chat that goes takes nothing the channel holds with it, and a project that goes leaves its chat.
      await h.try("deleteChat", topic);
      await h.part("projects", (list) => !list.find((one) => one.id === project)?.channel?.chatId);
      await h.try("projectChat", project);
      await h.try("channelWork.history", project);
      const other = await h.call("createTopicChannel", [ids.Pip], "Trip", "Somewhere");
      const grown = await h.call("channelWork.grow", other);
      await h.part("projects", (list) => list.some((one) => one.id === grown));
      await h.try("removeProject", grown);
      await h.part("chats", (list) => list.some((one) => one.id === other && !one.projectId));
      await h.part("projects", (list) => !list.some((one) => one.id === grown));
    },
  },
  {
    name: "a channel follows a repository",
    host: { env: ENV },
    model: (text) => (isTitle(text) ? "A title" : text.includes("slowly") ? { text: "I am working on it now, and it takes a while to say.", pace: 500 } : "ok"),
    async run(h) {
      const gh = github(h);
      const ids = await bots(h);
      const site = await h.call("createProject", { name: "Site" });
      await h.until(() => projectOf(h, site), "the project");
      await h.call("channelWork.saveGoal", site, { text: "Ship the site" });
      await h.call("channelWork.saveBrief", site, "Keep it small.", null);
      await h.try("channelWork.repositories", site);
      await own(h, "channelWork.repositories", site);
      for (const input of [{}, { repository: "nope" }, { repository: gh.repository, base: "-x" }, { repository: gh.repository, base: "a b" }, { repository: 5 }]) {
        await h.try("channelWork.attachRepo", site, input);
      }
      await h.try("channelWork.attachRepo", "nothing", { repository: gh.repository });
      await h.try("channelWork.syncRepo", site);
      await h.try("channelWork.detachRepo", site);
      await h.try("channelWork.resolveConflict", site, "x");
      await h.try("channelWork.attachRepo", site, { repository: gh.repository, base: "trunk" });
      await h.try("channelWork.attachRepo", site, { repository: "https://github.com/" + gh.repository + ".git" });
      await rests(h, site, "attached", (repo) => repo.state === "synced");
      await h.part("projects", (list) => list[0]?.repo?.state === "synced");

      const started = await h.call("startProjectJob", site, { botIds: [ids.Scout], prompt: "Fix the header" });
      const thread = started[0];
      // The reply, and then the thread's title.
      await h.until(() => h.chat(thread)?.title === "A title" && h.parts.runs?.some((run) => run.chatId === thread && run.status !== "Working"), "the first reply", 60000);
      await h.idle(thread);
      const path = worktreeOf(projectOf(h, site).folder, h.chat(thread).job.branch);
      h.keep("starts at", [git(path, "rev-parse", "HEAD") === gh.head(), gh.head().startsWith(h.chat(thread).job.baseSha)]);
      await rests(h, site, "after the first reply", (repo) => repo.branches[0]?.state === "synced");
      commit(path, "mine.txt", "mine\n");
      gh.move("new.txt", "new\n");
      await h.try("channelWork.syncRepo", site);
      await rests(h, site, "a clean branch follows", (repo) => repo.tip === gh.head() && repo.branches[0]?.tip === gh.head());
      h.keep("its history", git(path, "log", "--format=%s", "-4"));

      // A change that isn't committed stays as it is.
      writeFileSync(join(path, "mine.txt"), "half an edit\n");
      writeFileSync(join(path, "notes.txt"), "not added\n");
      gh.move("a.txt", "a\n");
      await h.try("channelWork.syncRepo", site);
      await rests(h, site, "uncommitted work", (repo) => repo.branches[0]?.pause?.reason === "dirty");
      git(path, "add", "-A");
      git(path, "commit", "-q", "-m", "done");
      await h.try("channelWork.syncRepo", site);
      await rests(h, site, "committed", (repo) => repo.state === "synced");

      // A branch whose bot is working waits, and follows when the turn ends.
      await h.raw("send", thread, "Take it slowly");
      await h.until(() => h.parts.live?.streams?.[thread], "the reply to begin", 30000);
      gh.move("b.txt", "b\n");
      await h.try("channelWork.syncRepo", site);
      await h.until(() => projectOf(h, site)?.repo?.branches?.[0]?.state === "waiting", "the branch to wait");
      h.keep("while its bot works", projectOf(h, site).repo.branches[0]);
      await h.idle(thread);
      await rests(h, site, "after the turn", (repo) => repo.state === "synced" && repo.tip === gh.head());

      // The same lines on both sides: the branch stays as it was, and the Lead is asked.
      commit(path, "shared.txt", "one\nMINE\nthree\n");
      gh.move("shared.txt", "one\nTHEIRS\nthree\n");
      await h.try("channelWork.syncRepo", site);
      await rests(h, site, "a conflict", (repo) => repo.branches[0]?.pause?.reason === "conflict");
      h.keep("left as it was", git(path, "status", "--porcelain"));
      await h.try("bringInJob", thread);
      const helper = await h.call("channelWork.resolveConflict", site, thread);
      await h.until(() => h.chat(helper), "the Lead's chat");
      await h.idle(helper);
      await rests(h, site, "asked the Lead", (repo) => repo.branches[0]?.pause?.reason === "conflict");
      h.keep("the Lead's chat", h.chat(helper));
      h.keep("the Lead was asked", h.model.asked.map((one) => one.last).filter((last) => last.includes("conflicts with")).map((last) => last.replace(/^[^\]]*\]\s*/, "")));
      try {
        git(path, "merge", "origin/main");
      } catch {}
      writeFileSync(join(path, "shared.txt"), "one\nBOTH\nthree\n");
      git(path, "add", "-A");
      git(path, "commit", "-q", "-m", "resolve");
      await h.try("channelWork.syncRepo", site);
      await rests(h, site, "resolved", (repo) => repo.state === "synced");

      // A rewritten base is taken only when the owner accepts it.
      gh.rewrite();
      await h.try("channelWork.syncRepo", site);
      await rests(h, site, "rewritten", (repo) => repo.pause?.reason === "rewritten");
      await h.try("channelWork.syncRepo", site, "yes");
      await rests(h, site, "rewritten still", (repo) => repo.pause?.reason === "rewritten");
      await h.try("channelWork.syncRepo", site, true);
      await rests(h, site, "accepted", (repo) => !repo.pause && repo.branches[0]?.state !== "waiting");

      // No network, then no repository: paused, nothing lost.
      gh.down(true);
      await h.try("channelWork.syncRepo", site);
      await rests(h, site, "offline", (repo) => repo.pause?.reason === "offline");
      await h.try("startProjectJob", site, { botIds: [ids.Patch], prompt: "Another thing" });
      await h.try("channelWork.attachRepo", site, { repository: gh.repository });
      gh.down(false);
      await h.try("channelWork.syncRepo", site);
      await rests(h, site, "back online", (repo) => !repo.pause);
      gh.gone(true);
      await h.try("channelWork.syncRepo", site);
      await rests(h, site, "gone", (repo) => repo.pause?.reason === "access");
      gh.gone(false);
      await h.try("channelWork.syncRepo", site);
      await rests(h, site, "found again", (repo) => !repo.pause);

      await h.try("channelWork.detachRepo", site);
      await h.part("projects", (list) => list[0] && !list[0].repo);
      h.keep("the folder stays", git(path, "rev-parse", "--is-inside-work-tree"));
      // Attached again, the checkout made before is used.
      await h.try("channelWork.attachRepo", site, { repository: gh.repository });
      await rests(h, site, "attached again", (repo) => repo.state === "synced" || repo.state === "paused");
    },
    // Whoever opens the folder goes on: it reads the history, reaches the goal and syncs again. Each is done
    // the same way twice over, so that what one host leaves the next finds as it did.
    reads: async (client, parts) => {
      const read = {};
      for (const project of parts.projects ?? []) {
        const [goal] = project.goals ?? [];
        if (goal) read["goal of " + project.name + " reached"] = await client.call("channelWork.saveGoal", project.id, { id: goal.id, done: true });
        read["history of " + project.name] = await client.call("channelWork.history", project.id);
        if (!project.repo) continue;
        const checked = project.repo.checkedAt;
        await client.call("channelWork.syncRepo", project.id);
        const now = () => parts.projects.find((one) => one.id === project.id)?.repo;
        for (let tries = 0; tries < 300 && (now().state === "syncing" || now().checkedAt === checked); tries++) await new Promise((done) => setTimeout(done, 100));
        read["repository of " + project.name] = now();
      }
      return read;
    },
  },
  {
    name: "a bot in a channel lists, adds and changes its goals",
    model: goalBot,
    async run(h) {
      const ids = await bots(h);
      const topic = await h.call("createTopicChannel", [ids.Pip], "Garden", "The shed");
      await h.until(() => h.chat(topic), "the channel");
      const results = () => h.model.asked.map(({ body }) => resultOf(body)).filter((result) => result !== null);
      for (const text of ["Show the goal list tool", "Show the goal tool", "Add a goal", "List the goals", "Change a gone goal", "Add an empty goal"]) await h.turn(topic, text);
      h.keep("what the tools answered", results());
      await h.part("projects", (list) => list[0]?.goals?.length === 1);
      // What the bot knows in private stays out of the channel's instructions.
      h.keep("memory in the channel", h.model.asked.some(({ body }) => /about the person|What you know about/i.test(contentOf(body.messages[0]))));
      const chat = await h.raw("createChat", ids.Pip);
      await h.until(() => h.chat(chat?.id ?? chat), "a private chat");
      await h.turn(chat?.id ?? chat, "List the goals");
      h.keep("what a private chat is told", results().at(-1));
    },
  },
  {
    name: "a member with the right to a project's channel, one without, and the owner",
    run: scene(async (h) => {
      const ids = await bots(h);
      const site = await h.call("createProject", { name: "Site", description: "The website" });
      const other = await h.call("createProject", { name: "Private" });
      const topic = await h.call("createTopicChannel", [ids.Pip], "Plans", "Ours");
      await h.until(() => projectOf(h, site) && projectOf(h, other), "the projects");
      const goal = await h.call("channelWork.saveGoal", site, { text: "Ship it" });
      await h.call("channelWork.saveGoal", other, { text: "Secret" });
      await h.call("channelWork.saveBrief", site, "Keep it small.", null);
      await h.call("channelWork.update", site, { botIds: [ids.Pip, ids.Scout], leadId: ids.Pip });
      const base = { agents: ["view", "chat"], today: ["view"], skills: ["read"], mcp: ["view"], plugins: ["view"], settings: [] };
      await h.call("link.team.saveRole", { id: "r_7A8B9C0D1E", name: "Writes", perms: { ...base, chats: ["view", "create"], projects: ["view", "contribute"] }, bots: "all", projects: [site] });
      await h.call("link.team.saveGroup", { id: "g_writes", name: "Writers", roleId: "r_7A8B9C0D1E" });
      await h.call("link.team.saveRole", { id: "r_AB12CD34EF", name: "Reads", perms: { ...base, chats: ["view"], projects: ["view"] }, bots: "all", projects: [site] });
      await h.call("link.team.saveGroup", { id: "g_reads", name: "Readers", roleId: "r_AB12CD34EF" });
      const invite = await h.call("link.team.createInvite", { maxUses: 5 });
      h.known["<code>"] = invite.code;
      const writer = await memberPhone(h, invite, "Writer", { group: "g_writes" });
      const reader = await memberPhone(h, invite, "Reader", { group: "g_reads" });
      for (const phone of [writer, reader]) {
        await phone.part("projects", (list) => list.length === 1);
        for (const [method, ...args] of [
          ["channelWork.saveGoal", site, { text: "From " + phone.name }],
          ["channelWork.saveGoal", site, { id: goal.id, done: true }],
          ["channelWork.saveGoal", site, { id: goal.id, text: "Ship on Friday", base: 1 }],
          ["channelWork.saveGoal", other, { text: "Not mine" }],
          ["channelWork.saveGoal", topic, { text: "Not a project" }],
          ["channelWork.removeGoal", other, "x"],
          ["channelWork.removeGoal", topic, "x"],
          ["channelWork.removeGoal", site, "nothing"],
          ["channelWork.update", site, { title: "Mine now" }],
          ["channelWork.grow", topic],
          ["channelWork.saveBrief", site, "Mine"],
          ["channelWork.history", site],
          ["channelWork.restore", site, "x"],
          ["channelWork.repositories", site],
          ["channelWork.attachRepo", site, { repository: "acme/site" }],
          ["channelWork.detachRepo", site],
          ["channelWork.syncRepo", site],
          ["channelWork.resolveConflict", site, "x"],
        ]) await phone.try(method, ...args);
      }
      const mine = (projectOf(h, site)?.goals ?? []).find((one) => one.text === "From Writer");
      await writer.try("channelWork.removeGoal", site, mine?.id);
      // Whoever asks can't say they are someone else.
      await writer.try("channelWork.saveGoal", site, { text: "Signed" }, "owner");
      await h.sleep(600);
      await writer.keepParts("what a writer holds", ["projects"]);
      await reader.keepParts("what a reader holds", ["projects"]);
      await h.part("projects", (list) => list.length >= 2);
      await h.try("channelWork.history", site);
    }),
  },
];
