import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  connectorShortLabel,
  formatOtpRemaining,
  permissionsRows,
  recipientChannelLabel,
  routineCapNote,
  scopeOptionAllowed,
} from "../src/features/settings/permissionsShared";
import { serializeBootCache } from "../src/state/bootCacheLogic";
import { LinkHost } from "../link-host/server.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { authorize, defaultTeam, OWNER_DEVICE_ONLY } from "../link-host/team.mjs";

describe("Continuity 14 — Mobile Permissions screen & Link parity", () => {
  it("enforces routine narrowing caps and renders clean grouped overview rows without digits", () => {
    assert.equal(scopeOptionAllowed("inherit", "off"), true);
    assert.equal(scopeOptionAllowed("off", "off"), true);
    assert.equal(scopeOptionAllowed("read", "off"), false);
    assert.equal(scopeOptionAllowed("write", "off"), false);
    assert.equal(scopeOptionAllowed("read", "read"), true);
    assert.equal(scopeOptionAllowed("write", "read"), false);
    assert.equal(scopeOptionAllowed("write", "write"), true);

    assert.equal(routineCapNote("off"), "Off for this bot (routines cannot widen)");
    assert.equal(routineCapNote("read"), "Read only in routines");
    assert.equal(routineCapNote("write"), null);

    assert.equal(recipientChannelLabel("imessage"), "iMessage");
    assert.equal(recipientChannelLabel("email"), "Email");
    assert.equal(connectorShortLabel("mac_mail"), "Mail (Mac)");
    assert.equal(connectorShortLabel("composio:gmail"), "Composio · gmail");

    const now = 1_700_000_000_000;
    assert.equal(formatOtpRemaining(now + 5 * 60_000, now), "Expires in 5 min");
    assert.equal(formatOtpRemaining(now - 1000, now), "Expired");

    const rows = permissionsRows({
      bots: { count: 3, allProjects: true },
      routines: { count: 2, scopedCount: 1 },
      spaces: { count: 4, scopedCount: 2 },
      recipients: { count: 1 },
      codes: { count: 0 },
    });
    assert.deepEqual(rows.map((r) => r.id), ["bots", "routines", "spaces", "recipients", "codes"]);
    assert.deepEqual(rows.map((r) => r.count), [3, 2, 4, 1, 0]);
  });

  it("advertises permissions-v1 on mock backend and enforces OWNER_DEVICE_ONLY on every new RPC", () => {
    const dir = mkdtempSync(join(tmpdir(), "botkins-mob-c14-"));
    try {
      const backend = new MockBackend();
      assert.ok(backend.capabilities.includes("permissions-v1"));

      const host = new LinkHost({ dir, backend });
      assert.ok(host);

      const overview = backend.handlers.permissionsOverview.call(backend);
      assert.equal(typeof overview.bots.count, "number");
      assert.equal(overview.recipients.count, 1);

      const firstSpace = backend.handlers.spaceToolScopes.call(backend).spaces[0];
      assert.ok(firstSpace);
      const updatedSpace = backend.handlers.setSpaceToolScope.call(backend, firstSpace.id, "mac_mail", "read");
      assert.equal(updatedSpace.scopes.mac_mail.scope, "read");

      const team = defaultTeam();
      const owner = { kind: "owner" };
      const member = { kind: "member", memberId: "m-1" };

      for (const method of [
        "permissionsOverview",
        "routineToolScopes",
        "setRoutineToolScope",
        "spaceToolScopes",
        "setSpaceToolScope",
        "link.recipients.grants",
        "link.recipients.setGrant",
        "link.recipients.revokeGrant",
        "link.recipients.audit",
        "link.otp.list",
        "link.otp.revoke",
      ]) {
        assert.equal(OWNER_DEVICE_ONLY.has(method), true, method);
        assert.equal(authorize(owner, team, method, [], {}), "", `owner allowed: ${method}`);
        assert.match(authorize(owner, team, method, [], { gadget: true }), /phone or computer/i, `gadget blocked: ${method}`);
        assert.ok(authorize(member, team, method, [], {}), `member blocked: ${method}`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never stores OTP handles or recipient approval grants in the mobile boot cache", () => {
    const serialized = serializeBootCache({
      version: 1,
      savedAt: Date.now(),
      hostId: "host-1",
      parts: {
        bots: [],
        chats: [],
        settings: {},
        spaces: [],
        tasks: [],
      },
      pages: {},
    } as never);
    assert.equal(serialized.includes("otpHandles"), false);
    assert.equal(serialized.includes("recipientGrants"), false);
  });

  it("retains Device Simulators controls and per-bot /bot/access navigation in mobile Permissions screens", async () => {
    const { readFileSync } = await import("node:fs");
    const accessSrc = readFileSync(new URL("../src/features/settings/Access.tsx", import.meta.url), "utf8");
    const sectionSrc = readFileSync(new URL("../src/features/settings/PermissionsSection.tsx", import.meta.url), "utf8");
    assert.ok(accessSrc.includes("simulators-v1"));
    assert.ok(accessSrc.includes("deviceSimulators"));
    assert.ok(sectionSrc.includes("deviceSimulatorAgentControl"));
    assert.ok(sectionSrc.includes('simulators.status'));
    assert.ok(sectionSrc.includes('simulators.install'));
    assert.ok(sectionSrc.includes('"/bot/access"'));
  });
});
