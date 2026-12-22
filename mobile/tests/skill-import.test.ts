import assert from "node:assert/strict";
import test from "node:test";
import { finishSkillImport } from "../src/features/skills/importSkill";
import { authorize } from "../link-host/team.mjs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LinkHost } from "../link-host/index.mjs";
import { pair, LinkClient, type FetchLike } from "../src/link/client";
import { MockBackend } from "../link-host/mock-backend.mjs";
import type { SkillImportResult } from "../src/link/types";

test("replacing skills needs the named conflicts, a yes, and the same computer", async () => {
  const sent: (string[] | undefined)[] = [];
  const send = async (replace?: string[]) => {
    sent.push(replace);
    return replace ? { added: ["notes"], conflicts: [] } : { added: [], conflicts: ["notes"] };
  };
  assert.equal(
    await finishSkillImport(
      send,
      async () => false,
      () => true,
    ),
    undefined,
  );
  assert.deepEqual(sent, [undefined]);
  let connected = true;
  await assert.rejects(
    finishSkillImport(
      send,
      async () => {
        connected = false;
        return true;
      },
      () => connected,
    ),
    /Reconnect/,
  );
  assert.deepEqual(
    await finishSkillImport(
      send,
      async (names) => names[0] === "notes",
      () => true,
    ),
    ["notes"],
  );
  assert.deepEqual(sent, [undefined, undefined, undefined, ["notes"]]);
});

test("link permissions distinguish reading, adding and replacing", () => {
  const perms: {skills: string[]} = { skills: [] };
  const team = { roles: [{ id: "r", perms, bots: "all" }], groups: [{ id: "g", roleId: "r" }], members: [{ id: "m", groupId: "g" }] };
  const member = { kind: "member", memberId: "m" };
  perms.skills.push("read");
  assert.match(authorize(member, team, "skills.upload", []), /role/);
  perms.skills.push("create");
  assert.equal(authorize(member, team, "skills.upload", [{}]), "");
  assert.match(authorize(member, team, "skills.upload", [{ replace: ["notes"] }]), /replace/);
  const limited = { ...team, roles: [{ id: "r", bots: ["pip"], perms: { ...perms, mcp: ["create"], plugins: ["install", "manage"] } }] };
  assert.match(authorize(member, limited, "plugins.install", ["notes", { bots: "all" }]), /role/);
  assert.match(authorize(member, limited, "plugins.setBots", ["notes", "all"]), /role/);
  for (const method of ["saveSkill", "skills.upload", "saveMcpServer"]) {
    const args = (bots: string[] | "all") => [{ bots }];
    assert.equal(authorize(member, limited, method, args(["pip"])), "");
    assert.match(authorize(member, limited, method, args(["pip", "other"])), /role/);
    assert.match(authorize(member, limited, method, args("all")), /role/);
  }
});

test("the demo accepts a phone upload for the chosen bots, and the removed skills catalog answers nothing", async (t) => {
  const backend = new MockBackend();
  const dir = mkdtempSync(join(tmpdir(), "botkins-skills-link-"));
  const host = new LinkHost({ relay: false, dir, backend, port: 0, extraHosts: ["127.0.0.1"] });
  t.after(async () => {
    await host.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  await host.setEnabled(true);
  const localFetch = fetch as unknown as FetchLike;
  const pairing = await pair(localFetch, { hosts: ["127.0.0.1:" + host.port], code: host.startPairing().code }, { name: "Phone", platform: "ios" });
  const client = new LinkClient(pairing, { fetch: localFetch, onParts() {}, onState() {} });
  t.after(() => client.stop());
  const [first, second] = backend.state.bots;
  const upload: SkillImportResult = await client.call<SkillImportResult>("skills.upload", {
    bots: [first.id],
    filename: "Field Notes.md",
    data: Buffer.from("Write a note.").toString("base64"),
  });
  assert.deepEqual(upload.added, ["field-notes"]);
  assert.ok(!first.skillsOff?.includes("field-notes"));
  assert.ok(second.skillsOff.includes("field-notes"));
  // Marketplace › Skills and its skills.sh search are gone: an older phone can't reach them.
  for (const [method, args] of [["search", ["design"]], ["featured", []], ["preview", ["demo/skills/design-review"]], ["install", ["token", [], { bots: [second.id] }]]] as const)
    await assert.rejects(client.call("skillsCatalog." + method, ...args), method);
});
