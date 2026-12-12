// Decision-model routing on the phone ("decision-routing-v1"): the link carries its calls for the owner alone, the
// shared trace words match the computer's, and the demo computer sets a Decision model, a project's routing and
// answers Test routing over a real pairing.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { LinkHost } from "../link-host/index.mjs";
import { decisionArgs, REMOTE_METHODS } from "../link-host/methods.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { TEAM_METHODS } from "../link-host/team.mjs";
import { routedLabel, routingSummary, SENSITIVITY_OPTIONS } from "../src/features/projects/coordinator";
import { LEVEL_TEXT, ROUTER_LEVELS, ROUTER_TIERS, routerSetupNote, TIER_TEXT } from "../src/features/models/modelRouter";
import { type FetchLike, LinkClient, pair } from "../src/link/client";
import type { Bot, CoordinatorSetting, DecisionModelEntry, Project, RoutingTest } from "../src/link/types";
import { activeSettingsHostId, idForHost, routeMobileCall, shouldCommitHostList } from "../src/state/unified";

const folders: string[] = [];
after(() => folders.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const real: FetchLike = (url, init) => fetch(url, init as RequestInit) as ReturnType<FetchLike>;

test("the link carries the decision calls for the owner alone, cut to their shape", () => {
  for (const method of ["decisionModels", "testProjectRouting"]) {
    assert.ok(REMOTE_METHODS.has(method), method);
    assert.equal((TEAM_METHODS as Record<string, string>)[method], "owner", method);
  }
  assert.deepEqual(decisionArgs("testProjectRouting", ["p", "hi", { provider: "openrouter", model: "a/b", x: 1 }]), ["p", "hi", { provider: "openrouter", model: "a/b" }]);
});

test("the trace reads the same on the phone", () => {
  assert.equal(routedLabel({ botId: "g", model: "microsoft/microsoft-decision-1.1", confidence: 0.94, specialist: true, reason: "confident" }, () => "Glory"), "Routed to Glory · microsoft-decision-1.1 · 94%");
  assert.match(routingSummary({ model: "off" }, null), /^Off for this project/);
});

test("mobile decision menu keys never contain NUL bytes so UIMenu on iOS NewArch never truncates or collides models", () => {
  const { readFileSync } = require("node:fs") as typeof import("node:fs");
  const routingSrc = readFileSync(join(__dirname, "../src/features/projects/DecisionRouting.tsx"), "utf8");
  const coordSrc = readFileSync(join(__dirname, "../src/features/projects/ProjectCoordinatorPage.tsx"), "utf8");
  assert.equal(routingSrc.includes("\\u0000"), false, "DecisionRouting.tsx must not use NUL in MenuView action IDs");
  assert.equal(coordSrc.includes("\\u0000"), false, "ProjectCoordinatorPage.tsx must not use NUL in MenuView action IDs");
  assert.equal(routingSrc.includes("\u0000"), false, "DecisionRouting.tsx must not contain raw NUL bytes");
  assert.equal(coordSrc.includes("\u0000"), false, "ProjectCoordinatorPage.tsx must not contain raw NUL bytes");
});

test("router and decision copy stays tight for mobile controls without truncating", () => {
  for (const tier of ROUTER_TIERS) {
    assert.ok(TIER_TEXT[tier].label.length <= 12, "tier label too wide: " + TIER_TEXT[tier].label);
    assert.ok(TIER_TEXT[tier].about.length <= 45, "tier about too long: " + TIER_TEXT[tier].about);
  }
  for (const level of ROUTER_LEVELS) {
    assert.ok(LEVEL_TEXT[level].label.length <= 12, "level label too wide: " + LEVEL_TEXT[level].label);
    assert.ok(LEVEL_TEXT[level].about.length <= 45, "level about too long: " + LEVEL_TEXT[level].about);
  }
  for (const opt of SENSITIVITY_OPTIONS) {
    assert.ok(opt.label.length <= 14, "sensitivity label too wide: " + opt.label);
    assert.ok(opt.detail.length <= 45, "sensitivity detail too long: " + opt.detail);
  }
  assert.ok(routerSetupNote({ enabled: false, pool: [], decisionModel: null }).length <= 65);
  assert.ok(routerSetupNote({ enabled: true, pool: [{ provider: "claude", model: "a", tier: "balanced" }], decisionModel: null }).length <= 65);
  assert.ok(routerSetupNote({ enabled: true, pool: [{ provider: "claude", model: "a", tier: "balanced" }], decisionModel: { provider: "openrouter", model: "m" } }).length <= 65);
  assert.equal(routerSetupNote({ enabled: true, pool: [{ provider: "claude", model: "a", tier: "frontier" }], decisionModel: { provider: "openrouter", model: "m" } }), "");
});

test("mobile router routes are wired and pool removal confirms before deleting", () => {
  const { readFileSync } = require("node:fs") as typeof import("node:fs");
  const layoutSrc = readFileSync(join(__dirname, "../src/app/_layout.tsx"), "utf8");
  const routerSrc = readFileSync(join(__dirname, "../src/features/models/Router.tsx"), "utf8");
  const pickerSrc = readFileSync(join(__dirname, "../src/features/models/ModelPicker.tsx"), "utf8");
  assert.ok(layoutSrc.includes('name="models/router"'), "models/router screen registered");
  assert.ok(layoutSrc.includes('name="models/router-pool"'), "models/router-pool screen registered");
  assert.ok(routerSrc.includes("Alert.alert("), "removing a pool model asks for confirmation");
  assert.ok(routerSrc.includes('pathname: "/models/router-pool"'), "pool providers drill into router-pool");
  assert.ok(pickerSrc.includes("isRouterChoice(slider.model)"), "ModelPicker detects Botkins Router for Level control");
  assert.ok(pickerSrc.includes('<ThinkingSlider label="Level" levels={slider.levels}') && pickerSrc.includes("LEVEL_TEXT[routerLevel].about"), "Router keeps its hint and uses the model's effort stops");
});

test("routeMobileCall routes testProjectRouting solely by projectId, never inspecting sample text", () => {
  const ctx = { primaryId: "hostA", poolIds: ["hostA", "hostB"], settingsHostId: "hostA" };
  const sampleWithScopedId = idForHost("hostB", "proj99", "hostA") + " look at this sample";
  const localRouted = routeMobileCall("testProjectRouting", ["proj1", sampleWithScopedId], ctx);
  assert.deepEqual(localRouted, { kind: "single", hostId: "hostA", args: ["proj1", sampleWithScopedId] });
  const remoteProjectId = idForHost("hostB", "proj2", "hostA");
  const remoteRouted = routeMobileCall("testProjectRouting", [remoteProjectId, "plain sample"], ctx);
  assert.deepEqual(remoteRouted, { kind: "single", hostId: "hostB", args: ["proj2", "plain sample"] });
  // Scoped host absent from pool must keep hostId="hostB" (never falling back to primaryId="hostA") so link.ts rejects with offline before any RPC.
  const onlyA = { primaryId: "hostA", poolIds: ["hostA"], settingsHostId: "hostA" };
  const absentRouted = routeMobileCall("testProjectRouting", [remoteProjectId, "sensitive sample"], onlyA);
  assert.deepEqual(absentRouted, { kind: "single", hostId: "hostB", args: ["proj2", "sensitive sample"] });

  // Unified mode: `decisionModels`, `providerConfigure`, and `setModel("decision", ...)` must all follow settingsHostId
  // so Settings › Model providers targets the selected settings host instead of primaryId.
  const pinnedB = { primaryId: "hostA", poolIds: ["hostA", "hostB"], settingsHostId: "hostB" };
  assert.deepEqual(routeMobileCall("decisionModels", [], pinnedB), { kind: "single", hostId: "hostB", args: [] });
  assert.deepEqual(routeMobileCall("providerConfigure", ["foundry", { endpoint: "https://example.services.ai.azure.com" }], pinnedB), {
    kind: "single",
    hostId: "hostB",
    args: ["foundry", { endpoint: "https://example.services.ai.azure.com" }],
  });
  assert.deepEqual(routeMobileCall("setModel", ["decision", null, { provider: "foundry", model: "Decision-1.1" }], pinnedB), {
    kind: "single",
    hostId: "hostB",
    args: ["decision", null, { provider: "foundry", model: "Decision-1.1" }],
  });

  // P0 regression: when Settings is pinned to hostB and hostB leaves the pool (only hostA remains),
  // routeMobileCall MUST keep hostId="hostB" (NEVER falling back to hostA) so link.ts rejects offline with zero calls to hostA.
  const pinnedBOffline = { primaryId: "hostA", poolIds: ["hostA"], settingsHostId: "hostB" };
  assert.deepEqual(routeMobileCall("decisionModels", [], pinnedBOffline), { kind: "single", hostId: "hostB", args: [] });
  assert.deepEqual(routeMobileCall("providerConfigure", ["foundry", { endpoint: "https://host-b.services.ai.azure.com" }], pinnedBOffline), {
    kind: "single",
    hostId: "hostB",
    args: ["foundry", { endpoint: "https://host-b.services.ai.azure.com" }],
  });
  assert.deepEqual(routeMobileCall("setModel", ["decision", null, { provider: "foundry", model: "Decision-1.1" }], pinnedBOffline), {
    kind: "single",
    hostId: "hostB",
    args: ["decision", null, { provider: "foundry", model: "Decision-1.1" }],
  });
  // Host-wide setModel scopes (global, routines, subagents, backup, compaction) from ModelPicker must also honor pinned hostB without falling back to hostA.
  for (const scope of ["global", "routines", "subagents", "backup", "compaction"]) {
    assert.deepEqual(
      routeMobileCall("setModel", [scope, null, { provider: "botkins-router", model: "router", reasoningEffort: "balanced" }], pinnedBOffline),
      {
        kind: "single",
        hostId: "hostB",
        args: [scope, null, { provider: "botkins-router", model: "router", reasoningEffort: "balanced" }],
      },
      scope,
    );
  }
  assert.deepEqual(routeMobileCall("routerStatus", [], pinnedBOffline), { kind: "single", hostId: "hostB", args: [] });
  assert.deepEqual(
    routeMobileCall("setRouter", [{ enabled: true, pool: [{ provider: "copilot", model: idForHost("hostA", "m", "hostB"), tier: "frontier" }] }], pinnedBOffline),
    {
      kind: "single",
      hostId: "hostB",
      args: [{ enabled: true, pool: [{ provider: "copilot", model: idForHost("hostA", "m", "hostB"), tier: "frontier" }] }],
    },
  );
  // Even if args accidentally contain a scoped ID pointing to hostA, providerConfigure stays pinned to hostB.
  assert.deepEqual(
    routeMobileCall("providerConfigure", ["foundry", { name: idForHost("hostA", "x", "hostB"), endpoint: "https://host-b.services.ai.azure.com" }], pinnedBOffline),
    {
      kind: "single",
      hostId: "hostB",
      args: ["foundry", { name: idForHost("hostA", "x", "hostB"), endpoint: "https://host-b.services.ai.azure.com" }],
    },
  );
  // Only when settingsHostId is unset (null) do these Settings calls use primaryId.
  const unsetPin = { primaryId: "hostA", poolIds: ["hostA"], settingsHostId: null };
  assert.deepEqual(routeMobileCall("decisionModels", [], unsetPin), { kind: "single", hostId: "hostA", args: [] });
  assert.deepEqual(routeMobileCall("providerConfigure", ["foundry", { endpoint: "https://host-a.services.ai.azure.com" }], unsetPin), {
    kind: "single",
    hostId: "hostA",
    args: ["foundry", { endpoint: "https://host-a.services.ai.azure.com" }],
  });
});

test("out-of-order provider read from hostA is discarded after switching settingsHost to hostB so hostB never receives hostA's endpoint", async () => {
  // Simulate the exact race: Settings starts on hostA, fires providers(hostA), user switches settingsHost to hostB,
  // then hostA's slow response resolves late.
  let currentSettingsHost: string | null = "hostA";
  let latestSeq = 0;
  let storedProviders: { endpoint: string }[] | undefined;
  let storedHostId: string | null = null;
  const savedWrites: { hostId: string; endpoint: string }[] = [];

  const currentHost = () => activeSettingsHostId({ unified: true, settingsHost: currentSettingsHost, primaryHostId: "hostA" });

  let resolveA!: (rows: { endpoint: string }[]) => void;
  const reqASeq = ++latestSeq;
  const reqAHost = currentHost();
  const reqAPromise = new Promise<{ endpoint: string }[]>((r) => (resolveA = r)).then((rows) => {
    if (shouldCommitHostList({ requestHostId: reqAHost, currentHostId: currentHost(), requestSeq: reqASeq, latestSeq })) {
      storedProviders = rows;
      storedHostId = reqAHost;
    }
  });

  // Switch to hostB before hostA answers: clears cache and increments sequence for hostB.
  currentSettingsHost = "hostB";
  storedProviders = undefined;
  storedHostId = null;
  const reqBSeq = ++latestSeq;
  const reqBHost = currentHost();

  // hostA's stale response arrives late: MUST be discarded.
  resolveA([{ endpoint: "https://host-a.services.ai.azure.com" }]);
  await reqAPromise;
  assert.equal(storedProviders, undefined, "stale hostA response must not populate cache while on hostB");
  assert.equal(storedHostId, null);

  // hostB responds: populates cache tagged with sourceHostId="hostB", and Save writes only to storedHostId ("hostB") with hostB's endpoint.
  if (shouldCommitHostList({ requestHostId: reqBHost, currentHostId: currentHost(), requestSeq: reqBSeq, latestSeq })) {
    storedProviders = [{ endpoint: "https://host-b.services.ai.azure.com" }];
    storedHostId = reqBHost;
  }
  assert.equal(storedHostId, "hostB");
  if (storedHostId && storedProviders?.[0]) {
    savedWrites.push({ hostId: storedHostId, endpoint: storedProviders[0].endpoint });
  }
  assert.deepEqual(savedWrites, [{ hostId: "hostB", endpoint: "https://host-b.services.ai.azure.com" }]);
  assert.equal(
    savedWrites.some((w) => w.hostId === "hostB" && w.endpoint.includes("host-a")),
    false,
    "hostB must never receive hostA's endpoint",
  );
});

test("the demo: a Decision model, a project's routing and Test routing over the link", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "botkins-decisions-")));
  folders.push(dir);
  const backend = new MockBackend({ speed: 0.01 });
  const link = new LinkHost({ dir, backend, port: 0, extraHosts: ["127.0.0.1"], relay: false });
  await link.setEnabled(true);
  const paired = await pair(real, { hosts: ["127.0.0.1:" + link.port], code: link.startPairing().code }, { name: "Owner phone", platform: "ios" });
  const client = new LinkClient(paired, { fetch: real, onParts() {}, onState() {} });
  t.after(async () => {
    client.stop();
    await link.stop();
  });
  assert.ok(backend.capabilities.includes("decision-routing-v1"));
  const models = await client.call<DecisionModelEntry[]>("decisionModels");
  assert.ok(models.some((m) => m.model === "microsoft/microsoft-decision-1.1"));
  await client.call("setModel", "decision", null, { provider: "openrouter", model: "microsoft/microsoft-decision-1.1" });
  assert.deepEqual(backend.state.settings.decisionModel, { provider: "openrouter", model: "microsoft/microsoft-decision-1.1" });
  const project = backend.state.projects[0] as Project;
  const [first] = (backend.state.bots as Bot[]).filter((b) => !b.hidden);
  const saved = await client.call<CoordinatorSetting>("setProjectCoordinator", project.id, { botId: first.id, routing: { sensitivity: "balanced", gateWakes: true } });
  assert.deepEqual(saved.routing, { sensitivity: "balanced", gateWakes: true });
  const result = await client.call<RoutingTest>("testProjectRouting", project.id, "write the release notes");
  assert.equal(result.threshold, 0.75);
  assert.ok(result.options.length > 1 && result.options.some((o) => o.coordinator));
  await client.call("setModel", "decision", null, null);
  assert.equal(backend.state.settings.decisionModel, undefined);
});
