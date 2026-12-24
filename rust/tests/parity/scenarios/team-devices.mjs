// The team, its devices, pairing, push and the link's own answers, as a phone and the window use them.
import { generateKeyPairSync } from "node:crypto";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { TEAM_METHODS } from "../../../../desktop/desktop/link/team.mjs";
import { ProfileManager } from "../../../../desktop/desktop/profile.mjs";
import { LinkClient } from "../../../../desktop/desktop/remote/link-client.mjs";
import { deviceOf, memberPhone, ownerPhone, own, scene } from "../team-lib.mjs";

// The team's own refusals, as written in team.mjs: a call that is answered by anything else got past the team's rules.
const REFUSALS = new Set([...readFileSync(new URL("../../../../desktop/desktop/link/team.mjs", import.meta.url), "utf8").matchAll(/"([A-Z][^"\\\n]{8,}\.)"/g)].map((found) => found[1]));
// A member's own device and the team's own calls change the phone that makes them: they have scenarios of their own.
const OWN = /^link\.(unpair|team\.|devices\.|host\.|profile\.|upload|gadgets?\.|device\.|browser\.|push\.)/;
// What goes to the internet, to a window or a microphone is not called: only refusals are compared.
const FAR = /^(workflowGithub|skillsCatalog\.|market\.|mcpCatalog\.|plugins\.|piPackages\.|agents\.browse|link\.voice\.|link\.screen\.|link\.credentials\.|link\.peer\.|link\.sync$|link\.push\.sealTest|link\.push\.test|testMcpServer|signInMcpServer|cancelMcpSignIn|link\.startMcpSignIn|link\.finishMcpSignIn|refreshPanel|recordVoiceLine|searchWiki|composio\.|link\.recipients|link\.otp|link\.pullRequest|mcpApps\.)/;


const HOST = { "screen\\.permissions\\.": "the Rust host reads this Mac's real permission; the Node host has no screen adapter to ask" };
const CAPS = { "meta\\.capabilities\\[(simulators-v1|node-remote-v1|memory-import-v1|pi-packages-v1|pi-packages-remove-v1|claude-artifacts-v1|simulator-touch-v1)\\]": "features the Rust host doesn't have yet are not offered (base area)" };

const b64 = (text) => Buffer.from(text).toString("base64");
/** An upload: what the phone is told (its random id and the folder aside) and what is then on disk. */
async function put(h, who, label, input) {
  let said;
  try {
    said = { ok: await who.client.call("link.upload", input) };
  } catch (error) {
    said = { error: error?.message ?? String(error) };
  }
  const answer = said.ok;
  if (answer?.path) {
    const folder = dirname(answer.path);
    const files = readdirSync(folder).map((name) => name.replace(/^[A-Za-z0-9_-]{12}-/, "").replace(/^[0-9a-f-]{36}-/, "<upload>-") + ":" + statSync(folder + "/" + name).size).sort();
    said = { ok: { name: answer.name, size: answer.size, hasId: typeof answer.id === "string", files } };
  }
  h.keep("upload " + label, said);
  return answer;
}

const jsonBody = (value) => ({ headers: { "content-type": "application/json" }, body: JSON.stringify(value) });

/** A request to the listener, as any program on the network could make it: its status, headers and body are kept. */
async function http(h, label, method, path, { headers = {}, body } = {}) {
  let said;
  try {
    const response = await fetch("http://127.0.0.1:" + h.host.port + path, { method, headers, body });
    const bytes = Buffer.from(await response.arrayBuffer());
    const text = bytes.toString("utf8");
    let parsed = text;
    try {
      parsed = JSON.parse(text);
    } catch {}
    const skipped = new Set(["date", "connection", "keep-alive", "transfer-encoding"]);
    said = { status: response.status, headers: Object.fromEntries([...response.headers].filter(([name]) => !skipped.has(name)).sort()), body: parsed };
  } catch (error) {
    said = { failed: String(error?.cause?.code ?? error?.message ?? error) };
  }
  h.keep("http " + label, said);
  return said;
}

/**
 * The profile's calls belong to the desktop app's window (main.mjs), which the headless Node host does not have, so
 * on that side they are made as main.mjs makes them: a ProfileManager of its own, signed out, whose service is never
 * reached. Only calls that end before the network are made here.
 */
function profileWindow(h) {
  if (h.host.kind === "rust") return (name, ...args) => h.host.call(name, args);
  const profile = new ProfileManager({ file: h.host.root + "/profile-window.json", lib: {}, local: () => ({}), remote: () => ({}) });
  const existing = () => !!h.parts.bots?.length || !!h.parts.chats?.length;
  const calls = {
    profileStatus: () => profile.status({ existing: existing() }),
    profileOpen: async () => {
      const url = profile.pendingUrl();
      if (!url || !url.startsWith("https://profile.botkins.app/#")) throw new Error("Start profile setup first.");
    },
    profileFinish: () => profile.finish(),
    profileRefresh: () => profile.refresh({ retry: true }),
    profileHome: () => profile.home(),
    profileUpdate: (name, avatar) => profile.update(name, avatar),
    profileDisconnect: () => profile.disconnectLocal(),
    profileReconnect: () => profile.reconnectLocal(),
    profileDeleteAccount: (email) => profile.deleteAccount(email),
    profileOptOut: () => profile.optOut(),
    profileSignOut: () => profile.signOut(),
    profileApprove: (id, code) => profile.approve(id, code),
    profileRevoke: (id) => profile.revoke(id),
    profileConnect: (id) => profile.connect(id),
    profileMarkMigrationPrompted: () => profile.markMigrationPrompted(),
  };
  return async (name, ...args) => calls[name](...args);
}

export default [
  {
    name: "team: roles, groups, invites",
    run: scene(async (h) => {
      await h.call("link.team.get");
      await own(h, "team");
      await h.call("link.team.rename", "Garden club");
      await h.try("link.team.rename", "");
      await h.try("link.team.rename", "x".repeat(61));
      await h.try("link.team.rename", 5);
      await h.try("link.team.rename", "   ");
      await h.try("link.team.rename", "Garden club");
      await h.try("link.team.rename", "a\u0001b");
    }),
  },
  {
    name: "team: roles and groups",
    run: scene(async (h) => {
      const perms = { agents: ["view", "chat"], today: ["view"], skills: ["read"], mcp: ["view"], plugins: ["view"], settings: [] };
      const role = { id: "r_ABCDEF1234", name: "Helper", perms, bots: [] };
      await h.call("link.team.saveRole", role);
      await own(h, "saveTeamRole", { ...role, id: "r_ABCDEF1235", name: "Second", perms: { ...perms, chats: ["create"], wiki: ["manage"], tasks: ["review", "create"] }, projects: ["p1", "p1"], pages: ["a/b", "a/b"], workflows: "all", isolated: true });
      await h.call("link.team.get");
      // A role edit: absent scopes keep what they had, a non-first action pulls its first in.
      await h.call("link.team.saveRole", { ...role, name: "Helper 2", perms: { ...perms, chats: ["export"], routines: ["create"] }, bots: ["b1", "b1"] });
      await h.call("link.team.saveRole", { ...role, name: "Helper 3", perms });
      await h.try("link.team.saveRole", { ...role, name: "Helper 3", perms: { ...perms, chats: [] }, bots: "all", projects: [], workflows: ["w1"], pages: "all", isolated: false });
      await h.try("link.team.saveRole");
      await h.try("link.team.saveRole", "role");
      await h.try("link.team.saveRole", []);
      await h.try("link.team.saveRole", { ...role, id: "r_short" });
      await h.try("link.team.saveRole", { ...role, id: 5 });
      await h.try("link.team.saveRole", { ...role, name: "" });
      await h.try("link.team.saveRole", { ...role, name: "x".repeat(41) });
      await h.try("link.team.saveRole", { ...role, name: "y".repeat(40) });
      await h.try("link.team.saveRole", { ...role, name: "a\u0007" });
      await h.try("link.team.saveRole", { ...role, perms: null });
      await h.try("link.team.saveRole", { ...role, perms: [] });
      await h.try("link.team.saveRole", { ...role, perms: { ...perms, secrets: ["view"] } });
      await h.try("link.team.saveRole", { ...role, perms: { ...perms, agents: ["fly"] } });
      await h.try("link.team.saveRole", { ...role, perms: { ...perms, agents: "view" } });
      await h.try("link.team.saveRole", { ...role, perms: { agents: ["view"] } });
      await h.try("link.team.saveRole", { ...role, bots: "some" });
      await h.try("link.team.saveRole", { ...role, bots: Array(201).fill("b") });
      await h.try("link.team.saveRole", { ...role, bots: [""] });
      await h.try("link.team.saveRole", { ...role, bots: ["x".repeat(201)] });
      await h.try("link.team.saveRole", { ...role, projects: "all" });
      await h.try("link.team.saveRole", { ...role, projects: Array(201).fill("p") });
      await h.try("link.team.saveRole", { ...role, pages: Array(501).fill("p") });
      await h.try("link.team.saveRole", { ...role, pages: [" "] });
      await h.try("link.team.saveRole", { ...role, pages: ["x".repeat(513)] });
      await h.try("link.team.saveRole", { ...role, workflows: ["a\nb"] });
      await h.try("link.team.saveRole", { ...role, workflows: "none" });
      await h.try("link.team.saveRole", { ...role, isolated: "yes" });
      await h.try("link.team.saveRole", { ...role, id: "r_guest", name: "Guest 2" });
      await h.try("link.team.saveRole", { ...role, id: "r_admin", name: "Admin", perms: { ...perms, agents: ["view"] } });
      // Groups.
      await h.call("link.team.saveGroup", { id: "g_crew", name: "Crew", roleId: "r_ABCDEF1234" });
      await own(h, "saveTeamGroup", { id: "g_two", name: "Two", roleId: "r_collab" });
      await h.call("link.team.saveGroup", { id: "g_crew", name: "Crew 2", roleId: "r_collab" });
      await h.try("link.team.saveGroup");
      await h.try("link.team.saveGroup", "g");
      await h.try("link.team.saveGroup", { id: "crew", name: "Crew", roleId: "r_collab" });
      await h.try("link.team.saveGroup", { id: "g_" + "x".repeat(46), name: "Crew", roleId: "r_collab" });
      await h.try("link.team.saveGroup", { id: "g_a b", name: "Crew", roleId: "r_collab" });
      await h.try("link.team.saveGroup", { id: "g_ok", name: "", roleId: "r_collab" });
      await h.try("link.team.saveGroup", { id: "g_ok", name: "n".repeat(41), roleId: "r_collab" });
      await h.try("link.team.saveGroup", { id: "g_ok", name: "Ok", roleId: "r_nothere" });
      await h.try("link.team.saveGroup", { id: "g_ok", name: "Ok", roleId: "r_ZZZZZZZZZZ" });
      await h.try("link.team.saveGroup", { id: "g_ok", name: "Ok", roleId: "r_AAAAAAAAAA" });
      await h.try("link.team.saveGroup", { id: "g_ok", name: "Ok", roleId: "r_ABCDEF1235" });
      await h.try("link.team.saveGroup", { id: "g_everyone", name: "All of us", roleId: "r_collab" });
      // Deleting.
      await h.try("link.team.deleteRole", "r_ABCDEF1235");
      await h.try("link.team.deleteRole", "r_ABCDEF1235");
      await h.try("link.team.deleteRole", "r_collab");
      await h.try("link.team.deleteRole", "r_guest");
      await h.try("link.team.deleteRole", 12);
      await h.try("link.team.deleteRole");
      await h.try("link.team.deleteGroup", "g_everyone");
      await h.try("link.team.deleteGroup", "g_missing");
      await h.try("link.team.deleteGroup", "g_two");
      await h.try("link.team.deleteGroup", "g_two");
      await h.try("link.team.deleteGroup");
      await h.call("link.team.get");
      await own(h, "deleteTeamGroup", "g_crew");
      await own(h, "deleteTeamRole", "r_ABCDEF1234");
      await own(h, "deleteTeamRole", "r_ABCDEF1234");
      await own(h, "deleteTeamGroup", "g_crew");
      await own(h, "renameTeam", "Window name");
      await own(h, "renameTeam", "");
      await h.call("link.team.get");
      await own(h, "team");
    }),
  },
  {
    name: "team: invites, requests and members",
    run: scene(async (h) => {
      const known = (name, value) => (h.known[name] = value);
      await h.try("link.team.createInvite", { days: 2 });
      await h.try("link.team.createInvite", { maxUses: 2 });
      await h.try("link.team.createInvite", { days: "7" });
      await h.try("link.team.createInvite", { groupId: "g_nope" });
      await h.try("link.team.createInvite", { groupId: 4 });
      await h.try("link.team.createInvite", null);
      known("<code0>", (await h.try("link.team.createInvite", "x"))?.code);
      const first = await h.call("link.team.createInvite");
      known("<code1>", first.code);
      const second = await h.call("link.team.createInvite", { days: 30, maxUses: 25, groupId: "g_everyone" });
      known("<code2>", second.code);
      const third = await own(h, "createTeamInvite", { days: 1, maxUses: 5 });
      known("<code3>", third.code);
      await h.try("link.team.revokeInvite", "i_nothing");
      await h.try("link.team.revokeInvite");
      await h.call("link.team.revokeInvite", third.id);
      await h.try("link.team.revokeInvite", third.id);
      await own(h, "revokeTeamInvite", third.id);
      // A wrong code, a revoked code, and a code that is right.
      const wrong = await memberPhone(h, { ...first, link: first.link.replace(/c=[^&]+/, "c=ABCDEFGHJK") }, "Nobody", { approve: false }).catch((error) => h.keep("wrong code", error.message));
      const revoked = await memberPhone(h, third, "Revoked", { approve: false }).catch((error) => h.keep("revoked code", error.message));
      const pending = await memberPhone(h, first, "Ann's phone", { approve: false, device: { name: "Ann's phone", platform: "ios", kind: "phone", person: "  Ann  " } });
      h.keep("pending", pending.started.result);
      await h.part("team", (team) => team.requests?.length === 1);
      await h.call("link.team.get");
      await own(h, "team");
      await h.try("link.team.approve", "q_nothing");
      await h.try("link.team.approve", pending.started.result.requestId, "g_missing");
      await h.try("link.team.approve");
      // The same request asked again says the same; a second request from the same key is not made.
      const again = await memberPhone(h, first, "Ann's phone", { approve: false, device: { name: "Ann's phone", platform: "ios" } });
      h.keep("asked again", again.started.result);
      await h.call("link.team.approve", pending.started.result.requestId);
      const annPhone = await pending.finish();
      await h.try("link.team.approve", pending.started.result.requestId);
      await h.try("link.team.deny", pending.started.result.requestId);
      const used = await memberPhone(h, first, "Late phone", { approve: false }).catch((error) => h.keep("used invite", error.message));
      // A denied request.
      const bob = await memberPhone(h, second, "Bob's tablet", { approve: false, device: { name: "Bob's tablet", platform: "android", kind: "phone" } });
      await h.call("link.team.deny", bob.started.result.requestId);
      await h.try("link.team.deny", bob.started.result.requestId);
      await own(h, "denyTeamRequest", "q_nothing");
      await h.try("link.team.deny");
      const denied = await memberPhone(h, second, "Bob's tablet", { approve: false, device: { name: "Bob's tablet", platform: "android", kind: "phone" } });
      h.keep("denied again", denied.started.result);
      // The window approves one into a group of its own.
      await h.call("link.team.saveGroup", { id: "g_crew", name: "Crew", roleId: "r_admin" });
      const cy = await memberPhone(h, second, "Cy's laptop", { approve: false, device: { name: "Cy\u0001 laptop " + "x".repeat(80), platform: "macos", kind: "computer", person: "Cy" } });
      await own(h, "approveTeamRequest", cy.started.result.requestId, "g_crew");
      const cyPhone = await cy.finish();
      await h.call("link.team.get");
      await h.part("team", (team) => team.members?.length === 2 && team.members[1].devices[0].connected);
      await own(h, "team");
      const team = h.parts.team;
      const [ann, cyMember] = team.members.length ? [team.members[0], team.members[1]] : [];
      // Members: rename, move, remove.
      await h.try("link.team.renameMember", ann.id, "");
      await h.try("link.team.renameMember", ann.id, "x".repeat(61));
      await h.try("link.team.renameMember", "m_nothing", "Zed");
      await h.try("link.team.renameMember", ann.id, 5);
      await h.try("link.team.renameMember", ann.id, "Ann\u0002");
      await h.call("link.team.renameMember", ann.id, "  Ann B  ");
      await own(h, "renameTeamMember", cyMember.id, "Cyrus");
      await h.try("link.team.moveMember", ann.id, "g_missing");
      await h.try("link.team.moveMember", "m_nothing", "g_crew");
      await h.call("link.team.moveMember", ann.id, "g_crew");
      await own(h, "moveTeamMember", cyMember.id, "g_everyone");
      await h.try("link.team.deleteGroup", "g_crew");
      await h.try("link.team.deleteGroup", "g_crew", "g_crew");
      await h.try("link.team.deleteGroup", "g_crew", "g_nope");
      await h.try("link.team.deleteRole", "r_admin");
      await h.try("link.team.removeMember", "m_nothing");
      await h.try("link.team.removeMember");
      await h.call("link.team.removeMember", ann.id);
      await h.try("link.team.removeMember", ann.id);
      await own(h, "removeTeamMember", cyMember.id);
      await own(h, "removeTeamMember", cyMember.id);
      await h.call("link.team.deleteGroup", "g_crew");
      await h.call("link.team.get");
      await h.call("link.devices.list");
      // The log is written right after the change it tells of, and a phone can be sent the one before the other.
      await h.part("team", (team) => !team.groups.some((group) => group.id === "g_crew") && team.audit[0].action === "Removed group");
    }),
  },
  {
    name: "team: what each kind of member may call",
    run: scene(async (h) => {
      const invite = await h.call("link.team.createInvite", { maxUses: 5 });
      h.known["<code>"] = invite.code;
      await h.call("link.team.saveGroup", { id: "g_admins", name: "Admins", roleId: "r_admin" });
      await h.call("link.team.saveRole", { id: "r_AB12CD34EF", name: "Isolated", perms: { agents: ["view", "chat"], today: ["view"], skills: ["read"], mcp: ["view"], plugins: ["view"], settings: [], chats: ["view", "create"] }, bots: "all", isolated: true });
      await h.call("link.team.saveGroup", { id: "g_isolated", name: "Isolated", roleId: "r_AB12CD34EF" });
      const few = await memberPhone(h, invite, "Few", { group: "g_everyone" });
      const many = await memberPhone(h, invite, "Many", { group: "g_admins" });
      const iso = await memberPhone(h, invite, "Iso", { group: "g_isolated" });
      await h.call("link.team.get");
      const names = Object.keys(TEAM_METHODS).filter((name) => !FAR.test(name) && !OWN.test(name));
      const tell = (said) => (said.error === undefined ? "past" : REFUSALS.has(said.error) ? said.error : "past");
      const ask = async (phone, method, args) => {
        if (process.env.TRACE) console.error(h.host.kind, phone.name, method);
        const one = await Promise.race([phone.client.call(method, ...args).then(() => ({ ok: 1 }), (error) => ({ error: error?.message ?? String(error) })), h.sleep(8000).then(() => ({ error: "(no answer)" }))]);
        return tell(one);
      };
      const shapes = [[], ["nothing", "nothing"]];
      for (const [label, phone] of [["few", few], ["many", many], ["iso", iso]]) {
        const rows = {};
        for (const method of names) {
          if (method === "link.team.get") continue;
          rows[method] = [];
          for (const args of shapes) rows[method].push(await ask(phone, method, args));
        }
        h.keep("every call as " + label, rows);
      }
      // Calls that are not on the team's table at all.
      for (const method of ["nothing.here", "link.nothing", "", "constructor", "__proto__", "toString"]) {
        const rows = {};
        for (const [label, phone] of [["few", few], ["many", many]]) rows[label] = await ask(phone, method, []);
        h.keep("unknown " + JSON.stringify(method), rows);
      }
      await h.call("link.team.get");
    }),
  },
  {
    name: "team: what each member is sent",
    ignore: { ...CAPS, "bots\\[\\d+\\]\\.look\\.head": "a new bot's head is picked at random" },
    run: scene(async (h) => {
      // The owner's things: two bots, chats, a project with a task and a to-do, a space, a routine, a workflow, wiki pages.
      const ada = await h.raw("addBot", { name: "Ada", role: "Answers", instructions: "You answer.", color: "blue" });
      const bea = await h.raw("addBot", { name: "Bea", role: "Codes", instructions: "You code.", color: "red" });
      const adaId = ada?.id ?? ada;
      const beaId = bea?.id ?? bea;
      const chatA = await h.raw("createChat", adaId);
      const chatB = await h.raw("createChat", beaId);
      const project = await h.raw("createProject", { name: "Greenhouse", description: "Glass and beams" });
      const other = await h.raw("createProject", { name: "Orchard" });
      const projectId = project?.id ?? project;
      const otherId = other?.id ?? other;
      await h.raw("addTodo", projectId, "Order glass");
      await h.raw("addTodo", otherId, "Plant trees");
      await h.try("saveTask", { title: "Frame it", projectId, botId: adaId });
      await h.try("saveTask", { title: "Prune", projectId: otherId, botId: beaId });
      await h.try("spaces.create", { name: "Garden" });
      await h.try("createRoutine", { botId: adaId, name: "Morning check", prompt: "Look around.", cadence: { kind: "daily", time: "07:30" }, timezone: "UTC" });
      await h.try("workflowCreate", { name: "Flow", nodes: [{ id: "a1", kind: "agent", config: { botId: adaId, prompt: "hi" } }] });
      await h.try("saveWikiPage", "goals/grow.md", "# Grow\n\nPlants.\n");
      await h.try("saveWikiPage", "secret/plan.md", "# Secret\n\nShh.\n");
      await h.try("setPreferences", { appearance: "dark", showThinking: false });
      await h.part("bots", (bots) => bots.length === 2);
      await h.part("projects", (list) => list.length === 2);
      // Roles: one that sees one bot and one project, one that sees everything, and the built-in two.
      const base = { agents: ["view", "chat", "create"], today: ["view", "use"], skills: ["read", "use"], mcp: ["view", "use"], plugins: ["view", "use"], settings: [] };
      await h.call("link.team.saveRole", { id: "r_7A8B9C0D1E", name: "Narrow", perms: { ...base, chats: ["view", "create", "invite", "export", "upload"], routines: ["view", "use", "create"], workflows: ["view"], projects: ["view", "contribute", "files"], tasks: ["view", "create"], wiki: ["view"] }, bots: [adaId], projects: [projectId], pages: ["goals/grow.md"], workflows: [] });
      await h.call("link.team.saveGroup", { id: "g_narrow", name: "Narrow", roleId: "r_7A8B9C0D1E" });
      await h.call("link.team.saveGroup", { id: "g_admins", name: "Admins", roleId: "r_admin" });
      const invite = await h.call("link.team.createInvite", { maxUses: 5 });
      h.known["<code>"] = invite.code;
      const few = await memberPhone(h, invite, "Few", { group: "g_everyone" });
      const narrow = await memberPhone(h, invite, "Narrow", { group: "g_narrow" });
      const many = await memberPhone(h, invite, "Many", { group: "g_admins" });
      // What they make for themselves, and what the owner lets them into.
      const mine = await narrow.call("createChat", adaId);
      await narrow.try("createChat", beaId);
      await few.try("createChat", adaId);
      const chatMany = await many.call("createChat", beaId);
      await h.try("link.team.inviteToChat", chatA?.id ?? chatA, narrow.pairing.deviceId);
      await h.try("link.team.inviteToChat", chatB?.id ?? chatB, "m_nothing");
      await h.until(() => h.parts.team?.members?.length === 3);
      const ids = Object.fromEntries(h.parts.team.members.map((member) => [member.name, member.id]));
      await h.call("link.team.inviteToChat", chatA?.id ?? chatA, ids.Narrow);
      await h.try("link.team.inviteToChat", chatB?.id ?? chatB, ids.Narrow);
      await h.call("link.team.inviteToChat", chatB?.id ?? chatB, ids.Many);
      await h.try("link.team.inviteToChat", chatA?.id ?? chatA, ids.Few);
      for (const phone of [few, narrow, many]) await phone.keepParts("parts");
      h.keep("owner parts", Object.fromEntries(Object.keys(h.parts).sort().map((name) => [name, h.parts[name]])));
      // The same after the roles change under them.
      await h.call("link.team.moveMember", ids.Narrow, "g_everyone");
      await h.call("link.team.moveMember", ids.Few, "g_narrow");
      for (const phone of [few, narrow]) await phone.keepParts("parts after a move");
    }),
  },
  {
    name: "team: people in chats, link sharing, admin mode",
    ignore: CAPS,
    run: scene(async (h) => {
      const ada = await h.raw("addBot", { name: "Ada", role: "Answers", instructions: "You answer.", color: "blue" });
      const bea = await h.raw("addBot", { name: "Bea", role: "Codes", instructions: "You code.", color: "red" });
      const [adaId, beaId] = [ada?.id ?? ada, bea?.id ?? bea];
      const chat = (await h.raw("createChat", adaId)), chatB = await h.raw("createChat", beaId);
      const [chatId, chatBId] = [chat?.id ?? chat, chatB?.id ?? chatB];
      await h.call("link.team.saveRole", { id: "r_7A8B9C0D1E", name: "Ada only", perms: { agents: ["view", "chat", "create"], today: ["view"], skills: ["read"], mcp: ["view"], plugins: ["view"], settings: [], chats: ["view", "create", "invite", "export"] }, bots: [adaId] });
      await h.call("link.team.saveGroup", { id: "g_ada", name: "Ada only", roleId: "r_7A8B9C0D1E" });
      await h.call("link.team.saveGroup", { id: "g_collab", name: "Collab", roleId: "r_collab" });
      const invite = await h.call("link.team.createInvite", { maxUses: 25, days: 30 });
      h.known["<code>"] = invite.code;
      const ann = await memberPhone(h, invite, "Ann", { group: "g_collab" });
      const bob = await memberPhone(h, invite, "Bob", { group: "g_ada" });
      const cy = await memberPhone(h, invite, "Cy", { group: "g_everyone" });
      await h.until(() => h.parts.team?.members?.length === 3);
      const ids = Object.fromEntries(h.parts.team.members.map((member) => [member.name, member.id]));
      await own(h, "chatPeople", chatId);
      await own(h, "chatPeople", "nothing");
      await own(h, "chatPeople");
      await h.call("link.team.inviteToChat", chatId, ids.Ann);
      await h.try("link.team.inviteToChat", chatId, ids.Ann);
      await h.try("link.team.inviteToChat", chatId, "owner");
      await h.try("link.team.inviteToChat", chatId, "m_nobody");
      await h.try("link.team.inviteToChat", "nothing", ids.Ann);
      await h.try("link.team.inviteToChat", chatId);
      await h.try("link.team.inviteToChat");
      await h.try("link.team.inviteToChat", chatId, ids.Cy);
      await h.try("link.team.inviteToChat", chatBId, ids.Bob);
      await h.call("link.team.inviteToChat", chatId, ids.Bob);
      await own(h, "inviteToChat", chatBId, ids.Ann);
      await own(h, "inviteToChat", chatBId, ids.Ann);
      await own(h, "inviteToChat", chatBId, ids.Bob);
      await own(h, "chatPeople", chatId);
      await own(h, "chatPeople", chatBId);
      // Both chats: the last invites went to the second one, and a part may arrive with the first chat's alone.
      const invited = (chats, id) => chats.find((one) => one.id === id)?.invited?.length;
      await h.part("chats", (chats) => invited(chats, chatId) === 2 && invited(chats, chatBId) === 1);
      for (const phone of [ann, bob, cy]) await phone.keepParts("sees", ["chats", "team"]);
      // Members invite and remove: the starter's own, the invited may leave.
      const annsChat = await ann.call("createChat", adaId);
      const annsId = annsChat?.id ?? annsChat;
      await ann.call("link.team.inviteToChat", annsId, ids.Bob);
      await ann.try("link.team.inviteToChat", annsId, ids.Cy);
      await ann.try("link.team.inviteToChat", annsId, "owner");
      await ann.try("link.team.inviteToChat", chatBId, ids.Bob);
      await bob.try("link.team.inviteToChat", annsId, ids.Cy);
      await bob.try("link.team.removeFromChat", annsId, ids.Ann);
      await bob.try("link.team.removeFromChat", chatId, ids.Ann);
      await cy.try("link.team.removeFromChat", annsId, ids.Bob);
      await cy.try("link.team.inviteToChat", annsId, ids.Cy);
      await ann.try("link.team.removeFromChat", annsId, ids.Cy);
      await bob.call("link.team.removeFromChat", annsId, ids.Bob);
      await bob.try("link.team.removeFromChat", annsId, ids.Bob);
      await ann.call("link.team.inviteToChat", annsId, ids.Bob);
      await ann.call("link.team.removeFromChat", annsId, ids.Bob);
      await h.try("link.team.removeFromChat", chatId, ids.Bob);
      await h.try("link.team.removeFromChat", chatId, ids.Bob);
      await h.try("link.team.removeFromChat", chatId);
      await h.try("link.team.removeFromChat", "nothing", ids.Ann);
      await own(h, "removeFromChat", chatBId, ids.Ann);
      await own(h, "removeFromChat", chatBId, "m_nobody");
      await own(h, "removeFromChat", "nothing", ids.Ann);
      await own(h, "chatPeople", chatBId);
      // A role that stops allowing the bot takes the chat away; chats that can't be shared.
      await h.call("link.team.moveMember", ids.Bob, "g_everyone");
      await h.try("link.team.inviteToChat", chatId, ids.Bob);
      await own(h, "chatPeople", chatId);
      const main = await h.try("mainChat", adaId);
      await h.try("link.team.inviteToChat", main?.id ?? main, ids.Ann);
      const routine = await h.try("createRoutine", { botId: adaId, name: "Check", prompt: "Look.", cadence: { kind: "daily", time: "07:30" }, timezone: "UTC" });
      await h.try("link.team.inviteToChat", routine?.id ?? routine, ids.Ann);
      // The limit of people in a chat: the starter and nineteen more.
      const many = [];
      for (let n = 0; n < 21; n++) {
        const pending = await memberPhone(h, invite, "Extra " + n, { approve: false, device: { name: "Extra " + n, platform: "ios", kind: "phone" } });
        await own(h, "approveTeamRequest", pending.started.result.requestId, "g_collab");
        await pending.learn();
        many.push(pending);
      }
      await h.until(() => h.parts.team?.members?.length === 24);
      const extras = h.parts.team.members.filter((member) => member.name.startsWith("Extra"));
      const whole = await h.raw("createChat", adaId);
      const wholeId = whole?.id ?? whole;
      for (const member of extras) await h.try("link.team.inviteToChat", wholeId, member.id);
      await own(h, "chatPeople", wholeId);
      await own(h, "removeFromChat", wholeId, extras[0].id);
      await h.try("link.team.inviteToChat", wholeId, extras[20].id);
      await own(h, "chatPeople", wholeId);
      // A member is removed: their place in chats goes.
      await h.call("link.team.removeMember", ids.Ann);
      await own(h, "chatPeople", chatId);
      // Sharing by link, and admin mode of this owner's phone.
      await h.try("link.team.setLinkSharing", true);
      await h.try("link.team.setLinkSharing", true);
      await h.try("link.team.setLinkSharing", "yes");
      await h.try("link.team.setLinkSharing");
      await h.try("link.team.setLinkSharing", false);
      await h.call("link.team.get");
      await h.call("link.team.setAdminMode", true);
      await h.try("link.team.setAdminMode", true);
      await h.try("link.team.setAdminMode", "yes");
      await h.call("link.team.setAdminMode", false);
      await h.try("link.team.setAdminMode");
      await cy.try("link.team.setAdminMode", true);
      await cy.try("link.team.setLinkSharing", true);
      await h.call("link.devices.list");
      await cy.try("link.devices.list");
      await h.call("link.team.get");
    }),
  },
  {
    name: "devices: list, rename, person, remove, host settings",
    ignore: {
      ...CAPS,
      "screen\\.permissions\\.": "the Rust host reads this Mac's real permission; the Node host has no screen adapter to ask",
      "\\.qr\\.d$": "the drawing of the QR code holds the made-up code",
      "window (setPhoneRelay|resetPhoneRelay|setPhoneLink|phoneLink|setPhoneScreen|startPhonePairing)\\.ok\\.(devices\\[\\d+\\]\\.connected|listening|addresses|port)": "a phone makes its session again at its own pace after the relay or the listener changes",
    },
    run: scene(async (h) => {
      await h.call("link.devices.list");
      await own(h, "phoneLink");
      const tablet = await ownerPhone(h, "Tablet", { name: "Tablet", platform: "android", kind: "phone", person: "  Jordan  " });
      const desk = await ownerPhone(h, "Desk", { name: "Desk", platform: "macos", kind: "desktop" });
      const odd = await ownerPhone(h, "Odd", { name: "x".repeat(100), platform: "plan9", kind: "toaster", person: "p".repeat(100) });
      await h.call("link.devices.list");
      await tablet.call("link.devices.list");
      const list = await h.call("link.devices.list");
      const ids = Object.fromEntries(list.map((device) => [device.name.slice(0, 6), device.id]));
      h.known["<device Tablet>"] = ids.Tablet;
      // Renaming.
      await h.call("link.devices.rename", ids.Tablet, "Jordan's tablet");
      await h.call("link.devices.rename", ids.Tablet, "Jordan's tablet");
      await h.try("link.devices.rename", ids.Tablet, "");
      await h.try("link.devices.rename", ids.Tablet, "   ");
      await h.try("link.devices.rename", ids.Tablet, "n".repeat(201));
      await h.try("link.devices.rename", ids.Tablet, "n".repeat(200));
      await h.try("link.devices.rename", ids.Tablet, 5);
      await h.try("link.devices.rename", ids.Tablet);
      await h.try("link.devices.rename", "nothing", "x");
      await h.try("link.devices.rename", 5, "x");
      await h.try("link.devices.rename");
      await tablet.call("link.devices.rename", ids.Desk, "  Study  ");
      await own(h, "renamePhone", ids.Desk, "Office");
      await own(h, "renamePhone", ids.Desk, "");
      await own(h, "renamePhone", "nothing", "x");
      // The person a device belongs to.
      await h.call("link.devices.setPerson", ids.Tablet, "Jordan Q");
      await h.try("link.devices.setPerson", ids.Tablet, "");
      await h.try("link.devices.setPerson", ids.Tablet, "  ");
      await h.try("link.devices.setPerson", ids.Tablet, "q".repeat(201));
      await h.try("link.devices.setPerson", ids.Tablet, "q".repeat(100));
      await h.try("link.devices.setPerson", ids.Tablet, 5);
      await h.try("link.devices.setPerson", ids.Tablet, "a\u0001b");
      await h.try("link.devices.setPerson", "nothing", "x");
      await h.try("link.devices.setPerson");
      await own(h, "setPhonePerson", ids.Desk, "Pat");
      await own(h, "setPhonePerson", ids.Desk, "");
      await own(h, "setPhonePerson", "nothing", "x");
      await h.call("link.team.get");
      // This computer: its name, the relay, the screen, the pairing code.
      await h.call("link.host.status");
      await tablet.call("link.host.status");
      await h.call("link.host.rename", "Garden computer");
      await h.call("link.host.rename", "Garden computer");
      await h.try("link.host.rename", "");
      await h.try("link.host.rename", "x".repeat(61));
      await h.try("link.host.rename", "x".repeat(60));
      await h.try("link.host.rename", "a\u0002");
      await h.try("link.host.rename", 5);
      await h.try("link.host.rename");
      await own(h, "renamePhoneLinkComputer", "Window name");
      await own(h, "renamePhoneLinkComputer", "");
      await own(h, "renamePhoneLinkComputer", "z".repeat(80));
      await h.call("link.host.status");
      for (const value of [true, false, true, "yes", 1, null]) await h.try("link.host.setRelay", value);
      await h.try("link.host.setRelay");
      await h.call("link.host.resetRelay");
      await own(h, "setPhoneRelay", true);
      await own(h, "setPhoneRelay", false);
      await own(h, "resetPhoneRelay");
      for (const mode of ["off", "view", "control", "view", "off", "nothing", ""]) await own(h, "setPhoneScreen", mode);
      await h.try("link.host.setScreen", "off");
      await h.try("link.host.setScreen", "view");
      await h.try("link.host.setScreen");
      await tablet.try("link.host.setScreen", "off");
      const first = await h.call("link.devices.pairStart");
      h.known["<pair code>"] = first.code;
      await h.call("link.devices.pairStart");
      await own(h, "startPhonePairing");
      await h.call("link.devices.pairCancel");
      await h.call("link.devices.pairCancel");
      await own(h, "cancelPhonePairing");
      await own(h, "phoneLink");
      // A member's phone, a gadget and a browser are not trusted owner devices.
      const invite = await h.call("link.team.createInvite");
      h.known["<code>"] = invite.code;
      const member = await memberPhone(h, invite, "Member", { device: { name: "Member phone", platform: "ios", kind: "phone", person: "Mia" } });
      for (const method of ["link.devices.pairStart", "link.devices.pairCancel", "link.host.status", "link.host.resetRelay"]) await member.try(method);
      await member.try("link.host.setRelay", true);
      await member.try("link.host.rename", "Mine now");
      await member.try("link.devices.list");
      await member.try("link.devices.rename", ids.Tablet, "Stolen");
      await member.try("link.devices.setPerson", ids.Tablet, "Stolen");
      await member.try("link.devices.remove", ids.Tablet);
      await member.try("link.devices.rename", member.pairing.deviceId, "My phone");
      await member.try("link.devices.setPerson", member.pairing.deviceId, "Mia M");
      await h.call("link.team.get");
      // Removing: another device, a missing one, one's own.
      await h.call("link.devices.remove", ids.xxxxxx);
      await h.try("link.devices.remove", ids.xxxxxx);
      await h.try("link.devices.remove", "nothing");
      await h.try("link.devices.remove");
      await own(h, "removePhone", ids.Desk);
      await own(h, "removePhone", ids.Desk);
      await h.call("link.devices.list");
      await tablet.call("link.devices.remove", tablet.pairing.deviceId);
      await h.try("link.devices.list");
      await h.sleep(300);
      // A member's last device leaving takes the member off the team.
      await member.call("link.unpair");
      await h.until(() => h.parts.team?.members?.length === 0, "the member to leave");
      await h.call("link.team.get");
      await h.call("link.devices.list");
      await own(h, "phoneLink");
      // Phone access off and on again: the listener closes and opens.
      await own(h, "setPhoneLink", false);
      await h.sleep(300);
      await own(h, "phoneLink");
      await own(h, "setPhoneLink", true);
      await h.sleep(800);
      await own(h, "phoneLink");
    }),
  },
  {
    name: "push: registering, preferences, activity, presence",
    ignore: { ...CAPS, ...HOST, "sealTest\\.ok\\.(sealed|fingerprint)": "sealed with the phone's own random key" },
    run: scene(async (h) => {
      const token = (n) => String(n).padStart(2, "0").repeat(32);
      const second = await ownerPhone(h, "Second", { name: "Second", platform: "ios", kind: "phone" });
      const invite = await h.call("link.team.createInvite");
      const member = await memberPhone(h, invite, "Member", { group: "g_everyone" });
      // Before there is an address.
      await h.try("link.push.prefs", { replies: false });
      await h.try("link.push.test");
      await h.try("link.push.activity", "chat1", token(1));
      await h.try("link.push.presence", true, "chat1");
      await h.try("link.push.sealTest");
      const seal = await h.raw("link.push.sealTest").catch((error) => ({ error: error.message }));
      h.keep("seal shape", { aad: seal.aad, sealed: typeof seal.sealed, fingerprint: seal.fingerprint?.length, keys: Object.keys(seal).sort(), same: seal.deviceId === h.pairing.deviceId, server: seal.serverId === h.parts.meta.serverId });
      // Addresses.
      for (const target of [undefined, null, {}, { token: "abc" }, { token: "G".repeat(64) }, { token: "a".repeat(63) }, { token: "a".repeat(201) }, { token: token(1), start: "zz" }, "text", 5, { token: 5 }])
        await h.try("link.push.register", target);
      await h.call("link.push.register", { token: token(1).toUpperCase(), env: "sandbox", start: token(2), cards: "bots", customWidget: true }, { replies: false, previews: false, bots: { mode: "only", ids: ["b1", " b2 ", "", "b1"] }, mutedBots: ["x"] });
      await h.call("link.host.status");
      await h.call("link.devices.list");
      await h.call("link.push.register", { token: token(1), cards: "nothing", env: "other" });
      await h.call("link.host.status");
      await h.call("link.push.register", { token: token(1) }, { requests: false });
      await h.call("link.host.status");
      // A second phone with the same address takes it over.
      await second.call("link.push.register", { token: token(1) });
      await h.call("link.host.status");
      await h.call("link.push.register", { token: token(3) });
      await second.call("link.push.register", { token: token(3), start: token(4) });
      await h.call("link.host.status");
      await second.call("link.push.unregister");
      await second.try("link.push.prefs", { replies: true });
      await second.try("link.push.test");
      await second.call("link.push.unregister");
      // Preferences.
      for (const prefs of [undefined, null, {}, 5, "x", { replies: "yes" }, { replies: false, requests: false, routines: false, previews: false, activities: false, updates: false, spaces: false, goalLetters: false }, { bots: "all" }, { bots: { mode: "weird" } }, { bots: { mode: "only" } }, { bots: { mode: "only", ids: "b1" } }, { bots: { mode: "only", ids: [5, "ok", "x".repeat(129), "a\u0000b"] } }, { mutedBots: Array.from({ length: 205 }, (_, n) => "m" + n) }, { mutedBots: "no" }, { unknown: true }])
        await h.try("link.push.prefs", prefs);
      await h.call("link.host.status");
      // Live Activities: up to four are kept, a token of null ends one.
      for (const [chat, tok] of [["chat1", token(10)], ["chat2", token(11)], ["chat3", token(12)], ["chat4", token(13)], ["chat5", token(14)], ["chat5", "nope"], [5, token(15)], ["", token(15)], ["c".repeat(201), token(15)], ["chat2", null], ["chat9", null], ["chat1"]])
        await h.try("link.push.activity", chat, tok);
      await h.try("link.push.activity");
      await h.call("link.host.status");
      for (const args of [[true, "chat1"], [false], [true], ["yes", 5], [null, null], []]) await h.try("link.push.presence", ...args);
      await h.try("link.push.test");
      // A member's phone: the same calls, and who may name a chat's card.
      await member.try("link.push.register", { token: token(20) }, { replies: false });
      await member.try("link.push.prefs", { replies: true });
      await member.try("link.push.activity", "chat1", token(21));
      await member.try("link.push.activity", "chat1", null);
      await member.try("link.push.activity", "chat1");
      await member.try("link.push.presence", true, "chat1");
      await member.try("link.push.test");
      await member.try("link.push.sealTest");
      await member.try("link.push.unregister");
      await h.call("link.team.get");
      await h.call("link.host.status");
      // A chat of the owner's: its card is for the people in it.
      const ada = await h.raw("addBot", { name: "Ada", role: "Answers", instructions: "You answer.", color: "blue" });
      const chat = await h.raw("createChat", ada?.id ?? ada);
      const chatId = chat?.id ?? chat;
      await h.try("link.push.activity", chatId, token(30));
      await member.try("link.push.activity", chatId, token(31));
      await member.try("link.push.activity", chatId, null);
      await h.call("link.host.status");
      await own(h, "testNotification");
      await own(h, "phoneLink");
    }),
  },
  {
    name: "gadgets, a browser extension and phone sources",
    ignore: {
      ...CAPS,
      ...HOST,
      "bot\\.look\\.head": "a new bot's head is picked at random",
      "face\\.look": "named from the look, whose head is picked at random",
      "wifi\\.changes\\[\\d+\\]\\.id": "an id made at random",
      "link\\.sync\\.ok\\.epoch": "new on every start",
      "link\\.sync\\.ok\\.v\\.(meta|asks)": "version counters count what the host did since it started",
    },
    run: scene(async (h) => {
      const keys = () => {
        const { publicKey, privateKey } = generateKeyPairSync("x25519");
        return { publicKey: publicKey.export({ format: "jwk" }).x, secretKey: privateKey.export({ format: "jwk" }).d };
      };
      const ada = await h.raw("addBot", { name: "Ada", role: "Answers", instructions: "You answer.", color: "blue" });
      const adaId = ada?.id ?? ada;
      // Introducing a gadget.
      for (const input of [undefined, null, {}, { publicKey: "short" }, { publicKey: Buffer.alloc(32).toString("base64url") }, { publicKey: "A".repeat(43) + "=" }, "key"])
        await h.try("link.gadgets.add", input);
      const gadgetKeys = keys();
      const added = await h.call("link.gadgets.add", { publicKey: gadgetKeys.publicKey, name: "Kitchen", board: "esp32 s3 ~~weird!", botId: adaId });
      h.known["<device Gadget first>"] = added.deviceId;
      const again = await h.try("link.gadgets.add", { publicKey: gadgetKeys.publicKey, name: "Kitchen again" });
      h.known["<device Gadget again>"] = again?.deviceId;
      const gid = again.deviceId;
      const second = keys();
      h.known["<device Gadget two>"] = (await h.call("link.gadgets.add", { publicKey: second.publicKey })).deviceId;
      await h.call("link.devices.list");
      await h.call("link.host.status");
      await own(h, "phoneLink");
      const gadget = deviceOf(h, { serverId: h.parts.meta.serverId, serverKey: h.pairing.serverKey, deviceId: gid, secretKey: gadgetKeys.secretKey, hosts: ["127.0.0.1:" + h.host.port], name: "Kitchen" }, "Gadget");
      await gadget.try("link.gadget.hello", {});
      await gadget.keepParts("sees");
      await gadget.try("link.gadget.hello", { board: "esp32", firmware: "1.2.3", rate: 16000, screen: { width: 240, height: 240, round: true }, mic: false, wifi: { network: "Home", saved: ["Home", "Work", "Home"], signal: -60 } });
      await gadget.try("link.gadget.hello", { rate: 12345, screen: { width: 0, height: 5000 }, wifi: { network: "", saved: "no", signal: 5 } });
      await gadget.try("link.gadget.hello");
      await gadget.try("link.gadget.hello", "text");
      for (const patch of [{ volume: 70 }, { volume: 101 }, { volume: 1.5 }, { mic: "high" }, { mic: "loud" }, { mute: true }, { mute: "yes" }, { brightness: 4 }, { brightness: 50 }, { dimAfter: 3601 }, { dimAfter: 0 }, { offAfter: 86401 }, { offAfter: 100 }, {}, null, [], "x"])
        await gadget.try("link.gadget.set", patch);
      await gadget.try("link.gadget.set");
      await gadget.try("link.gadget.say", {});
      await gadget.try("link.gadget.say", { text: "" });
      await gadget.try("link.gadget.say", { text: 5 });
      await gadget.try("link.gadget.hear", {});
      await gadget.try("link.gadget.hear");
      await gadget.try("link.gadget.speak", {});
      await gadget.try("link.gadget.speak", { id: "nothing", rate: 16000 });
      await gadget.try("link.gadget.speak");
      await gadget.try("link.gadget.face", {});
      await gadget.try("link.gadget.face", { pose: "nothing" });
      await gadget.try("link.gadget.face");
      await h.call("link.devices.list");
      // The owner's side: settings, Wi-Fi and a restart.
      await h.call("link.gadgets.configure", gid, { volume: 30, bot: adaId });
      await h.try("link.gadgets.configure", gid, { volume: 300 });
      await h.try("link.gadgets.configure", gid, { botId: "nothing" });
      await h.try("link.gadgets.configure", gid, { botId: adaId, mute: false });
      await h.try("link.gadgets.configure", "nothing", { volume: 1 });
      await h.try("link.gadgets.configure", h.pairing.deviceId, { volume: 1 });
      await h.try("link.gadgets.configure", gid);
      await own(h, "configureGadget", gid, { brightness: 10, mic: "low" });
      await own(h, "configureGadget", gid, { mic: "none" });
      await own(h, "configureGadget", "nothing", {});
      for (const change of [{ add: { ssid: "Home", password: "longenough" } }, { add: { ssid: "Cafe", password: "" } }, { add: { ssid: "Open" } }, { add: { ssid: "", password: "x" } }, { add: { ssid: "x".repeat(33), password: "longenough" } }, { add: { ssid: "ok", password: "short" } }, { add: { ssid: "ok", password: "p".repeat(64) } }, { add: { ssid: "ok", password: 5 } }, { forget: "Work" }, { forget: "" }, {}, null, "x", { add: { ssid: "a\u0001b", password: "longenough" } }, { add: { ssid: "Four", password: "longenough" } }, { add: { ssid: "Five", password: "longenough" } }, { add: { ssid: "Six", password: "longenough" } }])
        await h.try("link.gadgets.wifi", gid, change);
      await h.try("link.gadgets.wifi", "nothing", { forget: "x" });
      await own(h, "gadgetWifi", gid, { forget: "Home" });
      await own(h, "gadgetWifi", gid, { add: { ssid: "Nope", password: "p" } });
      await h.call("link.host.status");
      await gadget.keepParts("sees after");
      await h.try("link.gadgets.restart", gid);
      await h.try("link.gadgets.restart", gid);
      await h.try("link.gadgets.restart", "nothing");
      await h.try("link.gadgets.restart");
      await own(h, "restartGadget", gid);
      await own(h, "restartGadget", "nothing");
      await h.call("link.host.status");
      // What a gadget may and may not call.
      for (const method of ["link.devices.list", "link.team.get", "link.host.status", "link.host.rename", "link.devices.remove", "link.gadgets.add", "link.push.register", "link.upload", "link.device.sources", "link.browser.state", "link.unpair", "link.nothing", "mainChat", "createChat", "send"])
        await gadget.try(method, ...(method === "link.host.rename" ? ["x"] : []));
      await h.call("link.devices.list");
      // A browser extension.
      const browser = await ownerPhone(h, "Browser", { name: "Chrome", platform: "chrome", kind: "browser" }, "meta");
      await browser.keepParts("sees");
      for (const state of [{ enabled: true, mode: "all", browser: "Chrome 120", profile: "Work", version: "1.2", pinnedFill: true, batchV1: true, tabViewV1: true }, { enabled: false }, { mode: "one" }, {}, null, [], "x", { browser: "b".repeat(80), profile: "p\u0001q" }])
        await browser.try("link.browser.state", state);
      await browser.try("link.browser.state");
      await browser.try("link.browser.answer", "nothing", { ok: true });
      await browser.try("link.browser.answer");
      await h.try("link.browser.state", { enabled: true });
      await h.try("link.browser.answer", "nothing", { ok: false });
      for (const method of ["link.devices.list", "link.team.get", "link.host.status", "link.push.register", "link.device.sources", "link.nothing", "mainChat", "createChat", "link.sync", "link.follow", "link.unfollow"])
        await browser.try(method);
      await h.call("link.devices.list");
      await h.call("link.host.status");
      // A phone's sources and the answers to its asks.
      const phone = await ownerPhone(h, "Iphone", { name: "Iphone", platform: "ios", kind: "phone" });
      const android = await ownerPhone(h, "Droid", { name: "Droid", platform: "android", kind: "phone" });
      const invite = await h.call("link.team.createInvite");
      const member = await memberPhone(h, invite, "Member", { device: { name: "Member iPhone", platform: "ios", kind: "phone" } });
      const sources = { calendar: "read", contacts: "interact", location: "interact", mail: "read", messages: "read", alarms: "read", reminders: "read", homekit: "interact", health: "weird", nothing: "read", photos: 5 };
      await phone.try("link.device.sources", sources);
      await phone.try("link.device.sources", { alarms: "interact", calendar: "read" });
      await phone.try("link.device.sources", {});
      await phone.try("link.device.sources", null);
      await phone.try("link.device.sources");
      await phone.try("link.device.sources", { calendar: "read" }, null);
      await phone.try("link.device.sources", undefined, { version: 2, ceiling: {}, overrides: [] });
      await phone.try("link.device.sources", {}, { version: 2, ceiling: { calendar: "read", mail: "ask", screen: "ask", health: "interact" }, overrides: [{ source: "calendar", agent: "*", choice: "off" }, { source: "mail", agent: "b1", choice: "ask" }] });
      await phone.try("link.device.sources", {}, { version: 2, ceiling: { reminders: "read" }, overrides: [] });
      await phone.try("link.device.sources", {}, { version: 9 });
      await phone.try("link.device.sources", {}, "policy");
      await android.try("link.device.sources", { alarms: "read" });
      await android.try("link.device.sources", { reminders: "read" });
      await android.try("link.device.sources", { homekit: "read" });
      await android.try("link.device.sources", { calendar: "read", location: "read" });
      await member.try("link.device.sources", { calendar: "read", alarms: "read", reminders: "read" });
      await member.try("link.device.sources", { calendar: "interact" });
      for (const args of [["nothing", { ok: true }], ["nothing"], [], [5, {}], ["x".repeat(500), { ok: false, error: "no" }]]) {
        await phone.try("link.device.answer", ...args);
        await phone.try("link.device.file", args[0]);
      }
      await phone.try("link.device.file");
      await member.try("link.device.answer", "nothing", { ok: true });
      await member.try("link.device.file", "nothing");
      await h.try("link.device.sources", { calendar: "read" });
      await phone.try("link.device.geofence", {});
      await phone.try("link.device.geofence");
      await android.try("link.device.geofence", { kind: "enter" });
      await member.try("link.device.geofence", { kind: "enter" });
      await h.call("link.devices.list");
      await h.call("link.host.status");
    }),
  },
  {
    name: "uploads: sizes, types, parts, limits",
    run: scene(async (h) => {
      const phone = await ownerPhone(h, "Up", { name: "Up", platform: "ios", kind: "phone" });
      const other = await ownerPhone(h, "Other", { name: "Other", platform: "ios", kind: "phone" });
      // A small file, whole.
      const whole = await put(h, phone, "whole", { name: "hello.txt", type: "text/plain", data: b64("hello") });
      await put(h, phone, "whole again", { name: "hello.txt", data: b64("hello") });
      // Names a computer would not keep as they are.
      for (const name of ["../../etc/passwd", "..\\..\\x.txt", "con.txt", ".hidden", "a<b>c:d.txt", "trailing. ", "page.html", "page.HTM", "x.svg", "run.js", "mod.mjs", "tab\u0001.txt", "é.txt", "x".repeat(200) + ".png", "", "   ", 5, null, undefined])
        await put(h, phone, "named " + JSON.stringify(name)?.slice(0, 30), { name, data: b64("abc") });
      for (const type of ["text/html", "image/svg+xml; charset=utf-8", "application/xhtml+xml", "text/javascript", "application/x-ecmascript", "image/png", 5])
        await put(h, phone, "typed " + type, { name: "doc", type, data: b64("abc") });
      // Input that is not a file.
      for (const [label, input] of [["nothing", undefined], ["null", null], ["text", "abc"], ["number", 5], ["list", []], ["no data", { name: "a" }], ["data a number", { name: "a", data: 5 }], ["empty", { name: "a", data: "" }], ["bad characters", { name: "a", data: "@@@@" }], ["padding", { name: "a", data: "YQ==" }], ["url safe", { name: "a", data: "-_-_" }], ["spaces", { name: "a", data: "YW Jj" }]])
        await put(h, phone, label, input);
      // Four megabytes in a call, and a little more.
      await put(h, phone, "4 MB", { name: "four.bin", data: Buffer.alloc(4 * 1024 * 1024, 1).toString("base64") });
      await put(h, phone, "over 4 MB", { name: "five.bin", data: Buffer.alloc(4 * 1024 * 1024 + 1, 1).toString("base64") });
      // In parts, with an id.
      const first = await put(h, phone, "part 1", { name: "parts.txt", data: b64("one "), last: false });
      const id = first?.id;
      await put(h, phone, "part 2", { id, data: b64("two "), last: false });
      await put(h, phone, "part 3", { id, data: b64("three"), last: true });
      await put(h, phone, "after the end", { id, data: b64("more"), last: true });
      await put(h, phone, "unknown id", { id: "nothing", data: b64("x"), last: false });
      await put(h, phone, "id of a number", { id: 5, data: b64("x"), last: true });
      const ended = await put(h, phone, "empty part ends", { name: "end.txt", data: b64("abc"), last: false });
      await put(h, phone, "end with nothing", { id: ended?.id, data: "", last: true });
      await put(h, phone, "start with nothing", { name: "none.txt", data: "", last: false });
      // The other phone cannot use this phone's part.
      const mine = await put(h, phone, "mine", { name: "mine.txt", data: b64("a"), last: false });
      await put(h, other, "someone else's id", { id: mine?.id, data: b64("b"), last: true });
      await put(h, phone, "mine ends", { id: mine?.id, data: b64("c"), last: true });
      // Too many unfinished files.
      for (let n = 0; n < 9; n++) await put(h, phone, "open " + n, { name: "open" + n + ".txt", data: b64("x"), last: false });
      // A file over 25 MB, in parts of 4 MB.
      const big = await put(h, other, "big 1", { name: "big.bin", data: Buffer.alloc(4 * 1024 * 1024, 2).toString("base64"), last: false });
      for (let n = 2; n <= 7; n++) await put(h, other, "big " + n, { id: big?.id, data: Buffer.alloc(4 * 1024 * 1024, 2).toString("base64"), last: false });
      await put(h, other, "big after", { id: big?.id, data: b64("x"), last: true });
      // With an upload id of the phone's own (on a phone with nothing open).
      const staged = await ownerPhone(h, "Staged", { name: "Staged", platform: "ios", kind: "phone" });
      const uploadId = randomUUID();
      await put(h, staged, "staged", { uploadId, name: "staged.txt", data: b64("same") });
      await put(h, staged, "staged again", { uploadId, name: "staged.txt", data: b64("same") });
      await put(h, staged, "staged other bytes", { uploadId, name: "staged.txt", data: b64("different") });
      await put(h, staged, "staged bad id", { uploadId: "not-a-uuid", name: "s.txt", data: b64("x") });
      await put(h, staged, "staged empty", { uploadId: randomUUID(), name: "s.txt", data: "" });
      const partial = randomUUID();
      const started = await put(h, staged, "staged part 1", { uploadId: partial, name: "p.txt", data: b64("ab"), last: false });
      await put(h, staged, "staged part 2", { id: started?.id, data: b64("cd"), last: true });
      await put(h, staged, "staged part 3", { id: started?.id, data: b64("ef"), last: true });
      await put(h, staged, "staged part 1 again", { uploadId: partial, name: "p.txt", data: b64("ab"), last: false });
      // Cancelling.
      const cancelled = randomUUID();
      await put(h, staged, "to cancel", { uploadId: cancelled, name: "c.txt", data: b64("ab"), last: false });
      await put(h, staged, "cancel", { cancelUploadId: cancelled });
      await put(h, staged, "cancel again", { cancelUploadId: cancelled });
      await put(h, staged, "cancel bad id", { cancelUploadId: "nothing" });
      await put(h, staged, "cancel with data", { cancelUploadId: cancelled, data: b64("x") });
      // Declared sizes (a direct transfer).
      const MB4 = 4 * 1024 * 1024;
      const total = 26 * 1024 * 1024;
      const direct = randomUUID();
      const chunk = Buffer.alloc(MB4, 3).toString("base64");
      await put(h, staged, "total too small", { uploadId: randomUUID(), name: "t.bin", data: b64("ab"), totalBytes: 100 });
      await put(h, staged, "total not a number", { uploadId: randomUUID(), name: "t.bin", data: b64("ab"), totalBytes: "big" });
      await put(h, staged, "total fraction", { uploadId: randomUUID(), name: "t.bin", data: b64("ab"), totalBytes: total + 0.5 });
      const declared = await put(h, staged, "total 26 MB", { uploadId: direct, name: "t.bin", data: chunk, totalBytes: total, last: false });
      await put(h, staged, "total changed", { uploadId: direct, name: "t.bin", data: chunk, totalBytes: total + 1, last: false });
      await put(h, staged, "offset wrong", { id: declared?.id, data: b64("cd"), totalBytes: total, offset: 5 });
      await put(h, staged, "offset zero", { id: declared?.id, data: b64("cd"), totalBytes: total, offset: 0 });
      await put(h, staged, "offset no id", { data: b64("ef"), totalBytes: total, offset: MB4 });
      await put(h, staged, "offset size changed", { id: declared?.id, data: chunk, totalBytes: total - 1, offset: MB4 });
      await put(h, staged, "offset 1", { id: declared?.id, data: chunk, totalBytes: total, offset: MB4, last: false });
      await put(h, staged, "offset 1 again", { id: declared?.id, data: chunk, totalBytes: total, offset: MB4, last: false });
      await put(h, staged, "offset skipped", { id: declared?.id, data: chunk, totalBytes: total, offset: 3 * MB4, last: false });
      for (let n = 2; n <= 5; n++) await put(h, staged, "offset " + n, { id: declared?.id, data: chunk, totalBytes: total, offset: n * MB4, last: false });
      await put(h, staged, "offset last", { id: declared?.id, data: Buffer.alloc(2 * 1024 * 1024, 3).toString("base64"), totalBytes: total, offset: 6 * MB4, last: true });
      await put(h, staged, "offset last again", { id: declared?.id, data: Buffer.alloc(2 * 1024 * 1024, 3).toString("base64"), totalBytes: total, offset: 6 * MB4, last: true });
      await put(h, staged, "offset after the end", { id: declared?.id, data: b64("x"), totalBytes: total, offset: total, last: true });
      const cut = randomUUID();
      const second = await put(h, staged, "direct to cancel", { uploadId: cut, name: "cut.bin", data: chunk, totalBytes: total, last: false });
      await put(h, staged, "cancel direct", { cancelUploadId: cut });
      await put(h, staged, "after cancel", { id: second?.id, data: chunk, totalBytes: total, offset: MB4, last: false });
      // The same file read back is only the phone's own.
      await h.try("link.devices.remove", phone.pairing.deviceId);
      await h.sleep(300);
      await put(h, other, "other still", { name: "after.txt", data: b64("fine") });
      await h.call("link.devices.list");
      if (whole) h.keep("whole is a record", Object.keys(whole).sort());
    }),
  },
  {
    name: "http: what the listener answers",
    ignore: { "http hello[^.]*\\.body\\.(version|app)": "which build answers", "http hello[^.]*\\.body\\.teamworkBoot": "a random id that only the desktop app's Node host has (it hosts the teamwork peer)", "http .*\\.headers\\.content-length": "follows a body that is compared as it is" },
    run: scene(async (h) => {
      const phone = await ownerPhone(h, "Web", { name: "Web", platform: "ios", kind: "phone" });
      await http(h, "hello", "GET", "/botkins/v1/hello");
      await http(h, "hello with a query", "GET", "/botkins/v1/hello?x=1");
      await http(h, "hello from an extension", "GET", "/botkins/v1/hello", { headers: { origin: "chrome-extension://" + "a".repeat(32) } });
      await http(h, "hello from a page", "GET", "/botkins/v1/hello", { headers: { origin: "https://example.com" } });
      await http(h, "hello from a short extension", "GET", "/botkins/v1/hello", { headers: { origin: "chrome-extension://abc" } });
      await http(h, "hello posted", "POST", "/botkins/v1/hello", { body: "{}" });
      await http(h, "hello put", "PUT", "/botkins/v1/hello", { body: "{}" });
      await http(h, "hello deleted", "DELETE", "/botkins/v1/hello");
      await http(h, "root", "GET", "/");
      await http(h, "other path", "GET", "/botkins/v2/hello");
      await http(h, "nothing", "GET", "/botkins/v1/nothing");
      await http(h, "nothing posted", "POST", "/botkins/v1/nothing", { body: "{}" });
      await http(h, "no route", "GET", "/botkins/v1/");
      await http(h, "rpc got", "GET", "/botkins/v1/rpc");
      await http(h, "pair got", "GET", "/botkins/v1/pair");
      await http(h, "session got", "GET", "/botkins/v1/session");
      await http(h, "join got", "GET", "/botkins/v1/join");
      await http(h, "profile got", "GET", "/botkins/v1/profile");
      await http(h, "webhooks got", "GET", "/botkins/v1/webhooks/x");
      await http(h, "webhook none", "POST", "/botkins/v1/webhooks/", { body: "{}" });
      await http(h, "webhook unknown", "POST", "/botkins/v1/webhooks/nothing", { body: "{}" });
      await http(h, "webhook nested", "POST", "/botkins/v1/webhooks/a/b", { body: "{}" });
      await http(h, "webhook too large", "POST", "/botkins/v1/webhooks/nothing", { body: "x".repeat(64 * 1024 + 1) });
      // A call without a session, with a made-up one, and with bodies that don't fit.
      await http(h, "rpc without a session", "POST", "/botkins/v1/rpc", { body: "x".repeat(40) });
      await http(h, "rpc unknown session", "POST", "/botkins/v1/rpc", { headers: { "x-botkins-session": "nothing" }, body: "x".repeat(40) });
      await http(h, "rpc stream unknown session", "POST", "/botkins/v1/rpc", { headers: { "x-botkins-session": "nothing", "x-botkins-stream": "frames-v1" }, body: "x" });
      // A real session, and what is played to it.
      const seen = [];
      const recording = (url, init) => {
        if (String(url).includes("/botkins/v1/")) seen.push({ url: String(url), headers: { ...init?.headers }, body: init?.body });
        return fetch(url, init);
      };
      const client = new LinkClient(phone.pairing, { fetch: recording, onParts() {}, onState() {} });
      client.start();
      try {
        await phone.until(async () => {
          await client.call("link.host.status");
          return seen.some((request) => request.url.endsWith("/rpc"));
        }, "a recorded call");
        const handshake = seen.find((request) => request.url.endsWith("/session"));
        const call = seen.find((request) => request.url.endsWith("/rpc"));
        const session = call.headers["x-botkins-session"];
        await http(h, "session replayed", "POST", "/botkins/v1/session", { headers: { "content-type": "application/json" }, body: handshake.body });
        await http(h, "rpc replayed", "POST", "/botkins/v1/rpc", { headers: { "x-botkins-session": session }, body: call.body });
        await http(h, "rpc short", "POST", "/botkins/v1/rpc", { headers: { "x-botkins-session": session }, body: "x".repeat(23) });
        await http(h, "rpc empty", "POST", "/botkins/v1/rpc", { headers: { "x-botkins-session": session }, body: "" });
        const garbage = Buffer.alloc(80, 7);
        garbage.writeBigUInt64BE(900000000n, 0);
        await http(h, "rpc not sealed", "POST", "/botkins/v1/rpc", { headers: { "x-botkins-session": session }, body: garbage });
        const zero = Buffer.alloc(80, 7);
        zero.writeBigUInt64BE(0n, 0);
        await http(h, "rpc number zero", "POST", "/botkins/v1/rpc", { headers: { "x-botkins-session": session }, body: zero });
        const huge = Buffer.alloc(80, 7);
        huge.writeBigUInt64BE(2n ** 63n, 0);
        await http(h, "rpc number huge", "POST", "/botkins/v1/rpc", { headers: { "x-botkins-session": session }, body: huge });
        await http(h, "rpc too large", "POST", "/botkins/v1/rpc", { headers: { "x-botkins-session": session }, body: Buffer.alloc(6 * 1024 * 1024 + 1, 1) });
        // The handshake with parts of it wrong.
        const message = JSON.parse(handshake.body);
        const json = (value) => ({ headers: { "content-type": "application/json" }, body: JSON.stringify(value) });
        await http(h, "session no device", "POST", "/botkins/v1/session", json({ ...message, device: undefined }));
        await http(h, "session device a number", "POST", "/botkins/v1/session", json({ ...message, device: 5 }));
        await http(h, "session unknown device", "POST", "/botkins/v1/session", json({ ...message, device: "nothing" }));
        await http(h, "session wrong box", "POST", "/botkins/v1/session", json({ ...message, box: "AAAA" + String(message.box).slice(4) }));
        await http(h, "session no box", "POST", "/botkins/v1/session", json({ ...message, box: undefined }));
        await http(h, "session box a number", "POST", "/botkins/v1/session", json({ ...message, box: 5 }));
        await http(h, "session other key", "POST", "/botkins/v1/session", json({ ...message, eph: "A".repeat(43) }));
        await http(h, "session no key", "POST", "/botkins/v1/session", json({ ...message, eph: undefined }));
        await http(h, "session empty", "POST", "/botkins/v1/session", json({}));
        await http(h, "session list", "POST", "/botkins/v1/session", { body: "[]" });
        await http(h, "session null", "POST", "/botkins/v1/session", { body: "null" });
        await http(h, "session text", "POST", "/botkins/v1/session", { body: "nothing" });
        await http(h, "session empty body", "POST", "/botkins/v1/session", { body: "" });
        await http(h, "session too large", "POST", "/botkins/v1/session", { body: JSON.stringify({ pad: "x".repeat(64 * 1024) }) });
      } finally {
        client.stop();
      }
      // Pairing and joining when nothing is open, and with the wrong things.
      await http(h, "pair closed", "POST", "/botkins/v1/pair", jsonBody({}));
      await http(h, "pair text", "POST", "/botkins/v1/pair", { body: "nothing" });
      await http(h, "pair empty body", "POST", "/botkins/v1/pair", { body: "" });
      await http(h, "pair list", "POST", "/botkins/v1/pair", { body: "[]" });
      await http(h, "pair too large", "POST", "/botkins/v1/pair", { body: "x".repeat(64 * 1024 + 1) });
      await http(h, "join closed", "POST", "/botkins/v1/join", jsonBody({}));
      await http(h, "join text", "POST", "/botkins/v1/join", { body: "nothing" });
      await http(h, "join too large", "POST", "/botkins/v1/join", { body: "x".repeat(64 * 1024 + 1) });
      await http(h, "join with a code", "POST", "/botkins/v1/join", jsonBody({ code: "NOTACODE12", publicKey: "A".repeat(43), name: "x" }));
      // The teamwork profile route.
      await http(h, "profile text", "POST", "/botkins/v1/profile", { body: "nothing" });
      await http(h, "profile empty", "POST", "/botkins/v1/profile", jsonBody({}));
      await http(h, "profile teamwork", "POST", "/botkins/v1/profile", jsonBody({ teamwork: 1 }));
      await http(h, "profile null", "POST", "/botkins/v1/profile", { body: "null" });
      await http(h, "profile large", "POST", "/botkins/v1/profile", { body: JSON.stringify({ pad: "x".repeat(70 * 1024) }) });
      await http(h, "profile too large", "POST", "/botkins/v1/profile", { body: "x".repeat(512 * 1024 + 1) });
      await http(h, "hello at the end", "GET", "/botkins/v1/hello");
      await h.call("link.host.status");
    }),
  },
  {
    name: "feedback, profile, peers and leaving",
    ignore: { ...CAPS, ...HOST },
    run: scene(async (h) => {
      const phone = await ownerPhone(h, "Talk", { name: "Talk", platform: "ios", kind: "phone" });
      const invite = await h.call("link.team.createInvite");
      const member = await memberPhone(h, invite, "Guest", { device: { name: "Guest", platform: "ios", kind: "phone" } });
      const gadgetKeys = generateKeyPairSync("x25519");
      const lamp = await h.raw("link.gadgets.add", { name: "Lamp", publicKey: gadgetKeys.publicKey.export({ format: "jwk" }).x });
      h.known["<device Lamp>"] = lamp.deviceId;
      // A report: only what is refused before anything is sent (nothing may leave this computer).
      const long = (n) => "x".repeat(n);
      for (const input of [undefined, null, "bug", [], {}, { kind: "other", title: "A title", body: "A body" }, { kind: "bug" }, { kind: "bug", title: "abc", body: "A body" }, { kind: "bug", title: long(121), body: "A body" }, { kind: "bug", title: "A title", body: "abc" }, { kind: "bug", title: "A title", body: long(8001) }, { kind: "feature", title: 5, body: "A body" }, { kind: "bug", title: "   ab   ", body: "A body" }, { kind: "bug", title: "A title", body: "A body", publicClip: { publish: true } }, { kind: "bug", title: "A title", body: "A body", publicClip: null }, { kind: "feature", title: "A title", body: "A body", publicClip: {} }])
        await phone.try("link.feedback.send", input);
      await member.try("link.feedback.send", { kind: "bug", title: "A title", body: "A body", publicClip: { publish: true } });
      await member.try("link.feedback.send", { kind: "bug", title: "abc", body: "A body" });
      // A profile can be bound only with a ticket from the account service, so only what is refused before it is asked.
      for (const args of [[], [5], [null], [{}], ["a", "b"]]) {
        await phone.try("link.profile.bind", ...args);
        await phone.try("link.profile.unbind", ...args);
        await member.try("link.profile.bind", ...args);
        await member.try("link.profile.unbind", ...args);
      }
      await phone.try("link.profile.unbind", "nothing");
      await phone.try("link.profile.unbind", "x".repeat(300));
      // Peers: the configuration, and an offer that is no offer.
      for (const method of ["link.peer.config", "link.peer.close"]) {
        await phone.try(method);
        await member.try(method);
      }
      await phone.try("link.peer.close", "nothing");
      await phone.try("link.peer.close", 5);
      await phone.try("link.peer.candidate");
      await phone.try("link.peer.candidate", { peerId: "nothing", candidates: [] });
      for (const input of [undefined, null, "offer", [], {}, { type: "answer", sdp: "v=0" + long(30) }, { type: "offer" }, { type: "offer", sdp: "v=0" }, { type: "offer", sdp: long(40) }, { type: "offer", sdp: "v=0" + long(200000) }, { type: "offer", sdp: "v=0" + long(30), candidates: "x" }, { type: "offer", sdp: "v=0" + long(30), candidates: [5] }]) {
        await phone.try("link.peer.offer", input);
        await phone.try("link.peer.candidate", input);
      }
      await phone.try("link.peer.candidate");
      await phone.try("link.peer.candidate", { peerId: "nothing", candidates: [] });
      await phone.try("link.peer.close", { peerId: "nothing" });
      await phone.try("link.peer.close", {});
      await phone.try("link.peer.close", null);
      await h.try("link.peer.config");
      // Leaving: the owner's phone, then a member's only device.
      await h.call("link.devices.list");
      await member.call("link.unpair");
      await h.until(() => h.parts.team?.members?.length === 0, "the member to leave");
      await member.try("link.unpair");
      await member.try("mainChat");
      await h.call("link.team.get");
      await h.call("link.devices.list");
      await phone.call("link.unpair");
      await phone.try("link.unpair");
      await phone.try("mainChat");
      await h.sleep(200);
      await h.call("link.devices.list");
      await h.call("link.host.status");
    }),
  },
  {
    name: "profile: the window's calls while signed out",
    run: scene(async (h) => {
      const call = profileWindow(h);
      const say = async (name, ...args) => {
        let said;
        try {
          said = { ok: (await call(name, ...args)) ?? null };
        } catch (error) {
          said = { error: String(error?.message ?? error).replace(/^Error: /, "") };
        }
        h.keep("window " + name, said);
      };
      await say("profileStatus");
      await say("profileOpen");
      await say("profileFinish");
      await say("profileHome");
      await say("profileRefresh");
      await say("profileUpdate", "Sam", "");
      await say("profileUpdate", "", "nothing");
      await say("profileUpdate");
      await say("profileDisconnect");
      await say("profileReconnect");
      await say("profileDeleteAccount", "sam@example.com");
      await say("profileDeleteAccount");
      await say("profileApprove", "nothing", "123456");
      await say("profileApprove");
      await say("profileRevoke", "nothing");
      await say("profileRevoke");
      await say("profileConnect", "nothing");
      await say("profileConnect");
      await say("profileMarkMigrationPrompted");
      await say("profileStatus");
      await say("profileMarkMigrationPrompted");
      await say("profileOptOut");
      await say("profileStatus");
      await say("profileSignOut");
      await say("profileStatus");
      await say("profileOptOut");
      await say("profileOptOut");
      await say("profileStatus");
    }),
  },
];
