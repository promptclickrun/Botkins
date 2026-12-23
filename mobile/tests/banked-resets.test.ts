// ChatGPT (Codex) banked resets on mobile: cleanUsage sanitization, Link host owner-only ACL +
// MockBackend redemption across all 4 outcomes, and Limits + ProviderPage UI behavior.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement as el } from "react";
import { act } from "react-test-renderer";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { remoteArgs } from "../link-host/methods.mjs";
import { authorize, OWNER_DEVICE_ONLY, TEAM_METHODS } from "../link-host/team.mjs";
import { cleanUsage, cleanUsageEntry } from "../src/features/models/limits";
import * as resetCredits from "../src/features/models/resetCredits";
import { mount, phoneModule } from "./render-phone";

const stub = (name: string) => name;

test("mobile cleanUsage preserves ordinaryUsageAllowed and resetCredits while stripping unknown fields", () => {
  const raw = [
    {
      provider: "codex",
      name: "ChatGPT",
      plan: "ChatGPT Pro",
      account: "subscription",
      ordinaryUsageAllowed: false,
      limits: [{ id: "weekly", label: "Weekly", percentUsed: 80, window: "week" }],
      resetCredits: {
        availableCount: 2,
        credits: [
          {
            id: "rc-1",
            resetType: "codexRateLimits",
            status: "available",
            grantedAt: 1_793_477_046,
            expiresAt: 1_796_069_046,
            title: "Full reset",
            description: "One reset.",
            email: "secret@example.com",
            token: "sk-secret",
          },
          { id: "rc-2", resetType: "weird", status: "other" },
        ],
        accountId: "acct-secret",
      },
      email: "secret@example.com",
    },
  ];
  const [entry] = cleanUsage(raw);
  assert.equal(entry.ordinaryUsageAllowed, false);
  assert.deepEqual(entry.resetCredits, {
    availableCount: 2,
    credits: [
      {
        id: "rc-1",
        resetType: "codexRateLimits",
        status: "available",
        grantedAt: 1_793_477_046_000,
        expiresAt: 1_796_069_046_000,
        title: "Full reset",
        description: "One reset.",
      },
      { id: "rc-2", resetType: "unknown", status: "unknown" },
    ],
  });
  assert.ok(!/secret@example\.com|sk-secret|acct-secret/.test(JSON.stringify(entry)));
  assert.deepEqual(cleanUsageEntry(raw[0]), entry);
});

test("link-host enforces owner-device-only ACL, validates args, and MockBackend exercises all 4 outcomes", async () => {
  assert.equal(TEAM_METHODS.consumeProviderResetCredit, "owner");
  assert.ok(OWNER_DEVICE_ONLY.has("consumeProviderResetCredit"));
  const team = {
    roles: [{ id: "r1", name: "Member", perms: { settings: ["view"] }, bots: "all" }],
    groups: [{ id: "g1", name: "Everyone", roleId: "r1" }],
    members: [{ id: "m1", name: "Pat", groupId: "g1" }],
  };
  assert.equal(authorize({ kind: "owner" }, team, "consumeProviderResetCredit", [{ provider: "codex" }]), "");
  assert.match(authorize({ kind: "member", memberId: "m1" }, team, "consumeProviderResetCredit", [{ provider: "codex" }]), /Only the owner/);
  assert.match(authorize({ kind: "owner" }, team, "consumeProviderResetCredit", [{ provider: "codex" }], { gadget: true }), /phone or computer/);
  assert.throws(() => remoteArgs("consumeProviderResetCredit", [{ provider: "claude" }]), /banked resets/);
  assert.throws(() => remoteArgs("consumeProviderResetCredit", [{ provider: "codex", creditId: "" }]), /Invalid reset credit ID/);
  assert.throws(() => remoteArgs("consumeProviderResetCredit", [{ provider: "codex", idempotencyKey: "k".repeat(129) }]), /Invalid idempotency key/);

  const backend = new MockBackend();
  assert.ok(backend.capabilities.includes("chatgpt-banked-resets-v1"));

  // First redemption resets limits and decrements availableCount from 2 -> 1.
  const first = await backend.handlers.consumeProviderResetCredit.call(backend, { provider: "codex", idempotencyKey: "k-1" });
  assert.equal(first.outcome, "reset");
  assert.equal(first.usage?.resetCredits?.availableCount, 1);
  assert.equal(first.usage?.limits[0]?.percentRemaining, 100);

  // Repeating the same idempotencyKey reports alreadyRedeemed.
  const replay = await backend.handlers.consumeProviderResetCredit.call(backend, { provider: "codex", idempotencyKey: "k-1" });
  assert.equal(replay.outcome, "alreadyRedeemed");

  // With limits already at 100% remaining, a fresh attempt reports nothingToReset.
  const nothing = await backend.handlers.consumeProviderResetCredit.call(backend, { provider: "codex", idempotencyKey: "k-2" });
  assert.equal(nothing.outcome, "nothingToReset");

  // Spend the remaining credit after simulated usage, then attempt once more for noCredit.
  backend.codexResetState.usedWeekly = 40;
  const second = await backend.handlers.consumeProviderResetCredit.call(backend, { provider: "codex", idempotencyKey: "k-3" });
  assert.equal(second.outcome, "reset");
  assert.equal(second.usage?.resetCredits?.availableCount, 0);

  backend.codexResetState.usedWeekly = 20;
  const empty = await backend.handlers.consumeProviderResetCredit.call(backend, { provider: "codex", idempotencyKey: "k-4" });
  assert.equal(empty.outcome, "noCredit");
});

test("Mobile Limits and ProviderPage show banked resets, confirm with Alert, show Resetting..., and render outcome feedback", async (t) => {
  const alerts: Array<{ title: string; body?: string; buttons?: Array<{ text: string; onPress?: () => void }> }> = [];
  const toasts: Array<{ text: string; tone?: string }> = [];
  const calls: Array<{ provider: string; idempotencyKey?: string }> = [];
  let pendingResolve: ((value: { outcome: "reset" | "nothingToReset" | "noCredit" | "alreadyRedeemed" }) => void) | null = null;

  const ui = new Proxy(
    {
      space: { xs: 4, sm: 8, md: 12, lg: 16, xl: 24 },
      radius: { sm: 8, md: 10, lg: 14 },
      slopFor: () => 0,
      useTheme: () => ({
        colors: { ink: "#111", ink2: "#333", muted: "#666", line: "#ddd", sunken: "#eee", accent: "#007aff", accentText: "#007aff", danger: "#d00", dangerSoft: "#fee", warning: "#b80", success: "#080", surface: "#fff" },
        control: { button: { sm: 32 }, row: 44, size: "regular" },
      }),
    } as Record<string, unknown>,
    { get: (target, key: string) => (key in target ? target[key] : stub(key)) },
  );

  const sampleUsage = {
    provider: "codex",
    name: "ChatGPT",
    plan: "ChatGPT Pro",
    account: "subscription" as const,
    ordinaryUsageAllowed: true,
    limits: [{ id: "weekly", label: "Weekly", percentRemaining: 40, percentUsed: 60, window: "week" as const }],
    resetCredits: {
      availableCount: 2,
      credits: [{ id: "rc-1", resetType: "codexRateLimits" as const, status: "available" as const, expiresAt: Date.now() + 7 * 86_400_000 }],
    },
    updatedAt: Date.now(),
    source: "Codex",
  };

  const { Limits } = phoneModule("../src/features/settings/Limits", {
    "lucide-react-native": new Proxy({}, { get: (_t, key: string) => key }),
    "react-native": {
      ActivityIndicator: "ActivityIndicator",
      View: "View",
      StyleSheet: { hairlineWidth: 1 },
      Alert: { alert: (title: string, body?: string, buttons?: Array<{ text: string; onPress?: () => void }>) => alerts.push({ title, body, buttons }) },
    },
    "@/state/hooks": {
      useOnline: () => true,
      useProviders: () => [{ id: "codex", name: "ChatGPT", enabled: true, connected: true, plan: "ChatGPT Pro" }],
      useProvidersFor: (id: string) => ({ value: id === "host-b"
        ? [{ id: "claude", name: "Claude", enabled: true, connected: true, plan: "Computer B plan" }]
        : [{ id: "codex", name: "ChatGPT", enabled: true, connected: true, plan: "ChatGPT Pro" }] }),
    },
    "@/state/providerUsage": {},
    "@/state/store": { useApp: () => true, showToast: (text: string, tone?: string) => toasts.push({ text, tone }) },
    "@/ui": ui,
    "../models/limits": await import("../src/features/models/limits"),
    "../models/resetCredits": resetCredits,
  }) as { Limits: (props: { view: object }) => unknown };

  const consumeResetCredit = (opts: { provider: string; idempotencyKey?: string }) => {
    calls.push(opts);
    return new Promise<{ outcome: "reset" | "nothingToReset" | "noCredit" | "alreadyRedeemed" }>((resolve) => {
      pendingResolve = resolve;
    });
  };

  await t.test("the report filter selects the computer for both provider plans and quotas", async (t) => {
    const view = {
      hostId: "host-b", supported: true, loading: false,
      items: [{ provider: "claude", name: "Claude", limits: [{ id: "weekly", label: "Weekly", percentRemaining: 72, window: "week" }] }],
    };
    const other = await mount(el(Limits as never, { view }));
    t.after(() => other.unmount());
    const text = other.root.root.findAll((n) => (n.type as unknown) === "T").map((n) => n.props.children).join(" | ");
    assert.match(text, /Claude.*Computer B plan.*72% left/);
    assert.doesNotMatch(text, /ChatGPT/);
  });

  // Owner sees banked resets + Use banked reset button.
  const mounted = await mount(
    el(Limits as never, {
      view: {
        supported: true,
        canRedeemResetCredits: true,
        loading: false,
        items: [sampleUsage],
        refresh: async () => {},
        consumeResetCredit,
        of: (id: string) => (id === "codex" ? sampleUsage : undefined),
      },
    }),
  );
  const textOf = () => mounted.root.root.findAll((n) => (n.type as unknown) === "T").map((n) => String(n.props.children ?? "")).join(" | ");
  assert.match(textOf(), /Banked resets: 2 available/);
  assert.match(textOf(), /Expires /);
  assert.match(textOf(), /Use banked reset/);

  const button = mounted.root.root.find((n) => (n.type as unknown) === "Tap" && n.props.accessibilityLabel === "Use banked reset");
  act(() => {
    button.props.onPress();
  });
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].title, "Use a banked reset?");
  assert.match(alerts[0].body ?? "", /2 banked resets left/);
  act(() => alerts[0].buttons?.[0]?.onPress?.());
  assert.equal(calls.length, 0);
  act(() => button.props.onPress());

  // Confirming immediately enters Resetting… state and passes a UUID idempotencyKey.
  act(() => {
    alerts[1].buttons?.[1]?.onPress?.();
  });
  assert.match(textOf(), /Resetting…/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].provider, "codex");
  assert.match(calls[0].idempotencyKey ?? "", /^[0-9a-f-]{36}$/i);

  await act(async () => {
    pendingResolve?.({ outcome: "reset" });
    await Promise.resolve();
  });
  assert.match(textOf(), /ChatGPT usage limits reset\./);
  assert.equal(toasts.at(-1)?.text, "ChatGPT usage limits reset.");
  await mounted.unmount();

  // Member / unsupported host hides the Use banked reset button.
  const memberView = await mount(
    el(Limits as never, {
      view: {
        supported: true,
        canRedeemResetCredits: false,
        loading: false,
        items: [sampleUsage],
        refresh: async () => {},
        consumeResetCredit,
        of: (id: string) => (id === "codex" ? sampleUsage : undefined),
      },
    }),
  );
  const memberText = memberView.root.root.findAll((n) => (n.type as unknown) === "T").map((n) => String(n.props.children ?? "")).join(" | ");
  assert.match(memberText, /Banked resets: 2 available/);
  assert.doesNotMatch(memberText, /Use banked reset/);
  await memberView.unmount();

  // ProviderPage renders banked resets for connected ChatGPT and handles redemption outcomes.
  const { default: ProviderPage } = phoneModule("../src/features/models/ProviderPage", {
    "expo-clipboard": { setStringAsync: async () => {} },
    "expo-router": { router: { push() {} }, useLocalSearchParams: () => ({ id: "codex" }) },
    "expo-web-browser": { openBrowserAsync: async () => {} },
    "lucide-react-native": new Proxy({}, { get: (_t, key: string) => key }),
    "react-native": {
      ActivityIndicator: "ActivityIndicator",
      View: "View",
      StyleSheet: { hairlineWidth: 1 },
      Alert: { alert: (title: string, body?: string, buttons?: Array<{ text: string; onPress?: () => void }>) => alerts.push({ title, body, buttons }) },
    },
    "@/state/hooks": {
      MODELS_REFRESH_CAPABILITY: "models-refresh-v1",
      PROVIDER_CLI_UPDATE_CAPABILITY: "provider-cli-update-v1",
      refresh: async () => {},
      refreshModels: async () => [],
      updateProviderCli: async () => ({ id: "codex", name: "ChatGPT", state: "idle" }),
      useCapability: () => true,
      useHostCapability: () => true,
      useHostMember: () => false,
      useListHostMeta: () => ({ name: "Mac", disconnected: false }),
      useMember: () => false,
      useModelsFor: () => ({ value: [] }),
      useOnline: () => true,
      useProvidersFor: () => ({
        value: [{ id: "codex", name: "ChatGPT", enabled: true, installed: true, connected: true, signIn: "browser", signOut: true, plan: "ChatGPT Pro" }],
        loading: false,
        reload: async () => {},
      }),
      useProvidersHostId: () => null,
    },
    "@/state/hostListError": { hostListErrorMessage: () => ({ title: "Offline" }) },
    "@/state/link": { api: {}, attempt: (p: unknown) => p },
    "@/state/providerUsage": {
      useProviderUsage: () => ({
        supported: true,
        canRedeemResetCredits: true,
        loading: false,
        items: [sampleUsage],
        refresh: async () => {},
        consumeResetCredit: async (opts: { provider: string; idempotencyKey?: string }) => {
          calls.push(opts);
          return { outcome: "alreadyRedeemed" as const };
        },
        of: (id: string) => (id === "codex" ? sampleUsage : undefined),
      }),
    },
    "../settings/Limits": { Limits },
    "@/state/store": { useApp: () => true, showToast: (text: string, tone?: string) => toasts.push({ text, tone }) },
    "./ProviderCommand": { ProviderCommand: () => null, useProviderCli: () => ({ scan: null }) },
    "@/ui": ui,
    "./keyed": { KEYED_CAPABILITY: "keyed-providers-v1", keyedParts: () => ({ any: false }) },
    "./KeyedSettings": { KeyedKey: "KeyedKey", KeyedSettings: "KeyedSettings" },
    "./Services": { Services: "Services" },
    "./signin": { SIGNIN_CAPABILITY: "provider-signin-v1", providerAction: () => ({ kind: "none" }) },
    "./status": { cliUpdateLine: () => null, providerBadge: () => ({ label: "Connected", tone: "success" }) },
    "./resetCredits": resetCredits,
  }) as { default: () => unknown };

  const providerPage = await mount(el(ProviderPage as never));
  const rowTitles = providerPage.root.root.findAll((n) => (n.type as unknown) === "T").map((n) => String(n.props.children ?? ""));
  assert.ok(rowTitles.includes("Banked resets: 2 available"));
  const redeemRow = providerPage.root.root.findByProps({ accessibilityLabel: "Use banked reset" });
  act(() => {
    redeemRow.props.onPress();
  });
  await act(async () => {
    await alerts.at(-1)?.buttons?.[1]?.onPress?.();
  });
  const pageText = providerPage.root.root.findAll((n) => (n.type as unknown) === "T").map((n) => String(n.props.children ?? "")).join(" | ");
  assert.match(pageText, /That banked reset was already used\./);
  assert.equal(toasts.at(-1)?.text, "That banked reset was already used.");
  await providerPage.unmount();
});

test("Mobile Limits and ProviderPage keep outcome feedback rendered when refreshed usage omits resetCredits", async () => {
  const alerts: Array<{ buttons?: Array<{ text: string; onPress?: () => void }> }> = [];
  const ui = new Proxy(
    {
      space: { xs: 4, sm: 8, md: 12, lg: 16, xl: 24 },
      radius: { sm: 8, md: 10, lg: 14 },
      slopFor: () => 0,
      useTheme: () => ({
        colors: { ink: "#111", ink2: "#333", muted: "#666", line: "#ddd", sunken: "#eee", accent: "#007aff", accentText: "#007aff", danger: "#d00", dangerSoft: "#fee", warning: "#b80", success: "#080", surface: "#fff" },
        control: { button: { sm: 32 }, row: 44, size: "regular" },
      }),
    } as Record<string, unknown>,
    { get: (target, key: string) => (key in target ? target[key] : stub(key)) },
  );

  const lastCreditUsage = {
    provider: "codex",
    name: "ChatGPT",
    plan: "ChatGPT Pro",
    account: "subscription" as const,
    limits: [{ id: "weekly", label: "Weekly", percentRemaining: 10, percentUsed: 90, window: "week" as const }],
    resetCredits: { availableCount: 1 },
    updatedAt: Date.now(),
    source: "Codex",
  };
  const clearedUsage = {
    ...lastCreditUsage,
    limits: [{ id: "weekly", label: "Weekly", percentRemaining: 100, percentUsed: 0, window: "week" as const }],
    resetCredits: undefined,
  };

  // 1. Limits: spending the last credit when Codex returns rateLimitResetCredits: null keeps "ChatGPT usage limits reset." visible.
  const { Limits } = phoneModule("../src/features/settings/Limits", {
    "lucide-react-native": new Proxy({}, { get: (_t, key: string) => key }),
    "react-native": {
      ActivityIndicator: "ActivityIndicator",
      View: "View",
      StyleSheet: { hairlineWidth: 1 },
      Alert: { alert: (_title: string, _body?: string, buttons?: Array<{ text: string; onPress?: () => void }>) => alerts.push({ buttons }) },
    },
    "@/state/hooks": { useOnline: () => true, useProvidersFor: () => ({ value: [{ id: "codex", name: "ChatGPT", enabled: true, connected: true, plan: "ChatGPT Pro" }] }) },
    "@/state/providerUsage": {},
    "@/state/store": { useApp: () => true, showToast: () => {} },
    "@/ui": ui,
    "../models/limits": await import("../src/features/models/limits"),
    "../models/resetCredits": resetCredits,
  }) as { Limits: (props: { view: object }) => unknown };

  const makeView = (usage: typeof lastCreditUsage | typeof clearedUsage) => ({
    supported: true,
    canRedeemResetCredits: true,
    loading: false,
    items: [usage],
    refresh: async () => {},
    consumeResetCredit: async () => ({ outcome: "reset" as const, usage: clearedUsage }),
    of: (id: string) => (id === "codex" ? usage : undefined),
  });

  const limits = await mount(el(Limits as never, { view: makeView(lastCreditUsage) }));
  const btn = limits.root.root.find((n) => (n.type as unknown) === "Tap" && n.props.accessibilityLabel === "Use banked reset");
  act(() => {
    btn.props.onPress();
  });
  await act(async () => {
    await alerts.at(-1)?.buttons?.[1]?.onPress?.();
  });
  act(() => {
    limits.root.update(el(Limits as never, { view: makeView(clearedUsage) }));
  });
  const limitsText = limits.root.root.findAll((n) => (n.type as unknown) === "T").map((n) => String(n.props.children ?? "")).join(" | ");
  assert.match(limitsText, /ChatGPT usage limits reset\./);
  assert.doesNotMatch(limitsText, /Use banked reset/);
  await limits.unmount();

  // 2. ProviderPage: spending the last credit keeps "ChatGPT usage limits reset." visible even after resetCredits becomes undefined.
  let currentUsage: typeof lastCreditUsage | typeof clearedUsage = lastCreditUsage;
  const { default: ProviderPage } = phoneModule("../src/features/models/ProviderPage", {
    "expo-clipboard": { setStringAsync: async () => {} },
    "expo-router": { router: { push() {} }, useLocalSearchParams: () => ({ id: "codex" }) },
    "expo-web-browser": { openBrowserAsync: async () => {} },
    "lucide-react-native": new Proxy({}, { get: (_t, key: string) => key }),
    "react-native": {
      ActivityIndicator: "ActivityIndicator",
      View: "View",
      StyleSheet: { hairlineWidth: 1 },
      Alert: { alert: (_title: string, _body?: string, buttons?: Array<{ text: string; onPress?: () => void }>) => alerts.push({ buttons }) },
    },
    "@/state/hooks": {
      MODELS_REFRESH_CAPABILITY: "models-refresh-v1",
      PROVIDER_CLI_UPDATE_CAPABILITY: "provider-cli-update-v1",
      refresh: async () => {},
      refreshModels: async () => [],
      updateProviderCli: async () => ({ id: "codex", name: "ChatGPT", state: "idle" }),
      useCapability: () => true,
      useHostCapability: () => true,
      useHostMember: () => false,
      useListHostMeta: () => ({ name: "Mac", disconnected: false }),
      useMember: () => false,
      useModelsFor: () => ({ value: [] }),
      useOnline: () => true,
      useProvidersFor: () => ({
        value: [{ id: "codex", name: "ChatGPT", enabled: true, installed: true, connected: true, signIn: "browser", signOut: true, plan: "ChatGPT Pro" }],
        loading: false,
        reload: async () => {},
      }),
      useProvidersHostId: () => null,
    },
    "@/state/hostListError": { hostListErrorMessage: () => ({ title: "Offline" }) },
    "@/state/link": { api: {}, attempt: (p: unknown) => p },
    "@/state/providerUsage": {
      useProviderUsage: () => ({
        supported: true,
        canRedeemResetCredits: true,
        loading: false,
        items: [currentUsage],
        refresh: async () => {},
        consumeResetCredit: async () => {
          currentUsage = clearedUsage;
          return { outcome: "reset" as const, usage: clearedUsage };
        },
        of: (id: string) => (id === "codex" ? currentUsage : undefined),
      }),
    },
    "../settings/Limits": { Limits },
    "@/state/store": { useApp: () => true, showToast: () => {} },
    "./ProviderCommand": { ProviderCommand: () => null, useProviderCli: () => ({ scan: null }) },
    "@/ui": ui,
    "./keyed": { KEYED_CAPABILITY: "keyed-providers-v1", keyedParts: () => ({ any: false }) },
    "./KeyedSettings": { KeyedKey: "KeyedKey", KeyedSettings: "KeyedSettings" },
    "./Services": { Services: "Services" },
    "./signin": { SIGNIN_CAPABILITY: "provider-signin-v1", providerAction: () => ({ kind: "none" }) },
    "./status": { cliUpdateLine: () => null, providerBadge: () => ({ label: "Connected", tone: "success" }) },
    "./resetCredits": resetCredits,
  }) as { default: () => unknown };

  const page = await mount(el(ProviderPage as never));
  const row = page.root.root.findByProps({ accessibilityLabel: "Use banked reset" });
  act(() => {
    row.props.onPress();
  });
  await act(async () => {
    await alerts.at(-1)?.buttons?.[1]?.onPress?.();
  });
  act(() => page.root.update(el(ProviderPage as never)));
  const pageText = page.root.root.findAll((n) => (n.type as unknown) === "T").map((n) => String(n.props.children ?? "")).join(" | ");
  assert.match(pageText, /ChatGPT usage limits reset\./);
  assert.equal(page.root.root.findAllByProps({ accessibilityLabel: "Use banked reset" }).length, 0);
  await page.unmount();
});

test("useProviderUsage isolates secondary hosts from primary meta/pairing and avoids host-switch clobber during redemption", async () => {
  const hostCalls: Array<{ hostId: string; method: string; args: unknown[] }> = [];
  let resolveConsume!: (v: unknown) => void;
  const views: Record<string, { parts: { meta?: { capabilities: string[]; you?: { kind: string } } }; pairing?: { serverId: string; member?: boolean } }> = {
    "host-primary": {
      parts: { meta: { capabilities: ["provider-usage-v1", "chatgpt-banked-resets-v1"], you: { kind: "owner" } } },
      pairing: { serverId: "host-primary", member: false },
    },
    "host-offline": {
      parts: {},
      pairing: undefined,
    },
    "host-member": {
      parts: { meta: { capabilities: ["provider-usage-v1", "chatgpt-banked-resets-v1"], you: { kind: "member" } } },
      pairing: { serverId: "host-member", member: true },
    },
    "host-a": {
      parts: { meta: { capabilities: ["provider-usage-v1", "chatgpt-banked-resets-v1"], you: { kind: "owner" } } },
      pairing: { serverId: "host-a", member: false },
    },
    "host-b": {
      parts: { meta: { capabilities: ["provider-usage-v1", "chatgpt-banked-resets-v1"], you: { kind: "owner" } } },
      pairing: { serverId: "host-b", member: false },
    },
  };

  let activeSettingsHost: string | null = "host-b";
  const mod = phoneModule("../src/state/providerUsage", {
    "react-native": { AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) } },
    "@/ui/cover": { useModalCovered: () => false },
    "@/ui/useOnShow": { useOnShow: (enabled: boolean) => enabled },
    "@/features/models/limits": await import("../src/features/models/limits"),
    "@/features/models/resetCredits": resetCredits,
    "./store": {
      onComputerChange: () => {},
      useApp: (selector: (s: unknown) => unknown) =>
        selector({ pairing: views["host-primary"].pairing, unifiedHosts: {} }),
    },
    "./hooks": {
      usePart: () => views["host-primary"].parts.meta,
    },
    "./prefs": {
      usePrefs: Object.assign(
        (selector: (s: { settingsHost: string | null }) => unknown) => selector({ settingsHost: activeSettingsHost }),
        { getState: () => ({ settingsHost: activeSettingsHost }) },
      ),
    },
    "./link": {
      hostView: (id: string) => views[id],
      api: {
        providerUsage: async () => [],
        consumeProviderResetCredit: async () => ({ outcome: "reset" }),
      },
      callHost: (hostId: string, method: string, ...args: unknown[]) => {
        hostCalls.push({ hostId, method, args });
        if (method === "consumeProviderResetCredit") {
          return new Promise((resolve) => {
            resolveConsume = resolve;
          });
        }
        return Promise.resolve([
          {
            provider: "codex",
            name: "ChatGPT",
            plan: hostId === "host-b" ? "Host B Plan" : "Host A Plan",
            account: "subscription",
            limits: [{ id: "weekly", label: "Weekly", percentRemaining: hostId === "host-b" ? 77 : 20, window: "week" }],
            resetCredits: { availableCount: hostId === "host-b" ? 3 : 1 },
          },
        ]);
      },
    },
  }) as typeof import("../src/state/providerUsage");

  // 1. Secondary host without meta does NOT inherit primary's supported / canRedeemResetCredits.
  let seen: import("../src/state/providerUsage").ProviderUsageView | undefined;
  const Probe = ({ hostId, visible }: { hostId?: string | null; visible?: boolean }) => {
    seen = mod.useProviderUsage(hostId, visible);
    return null;
  };
  const offline = await mount(el(Probe, { hostId: "host-offline" }));
  assert.equal(seen?.supported, undefined, "offline secondary host does not inherit primary supported");
  assert.equal(seen?.canRedeemResetCredits, false, "offline secondary host does not inherit primary capability/owner");
  await offline.unmount();

  const member = await mount(el(Probe, { hostId: "host-member" }));
  assert.equal(seen?.hostId, "host-member");
  assert.equal(seen?.supported, true);
  assert.equal(seen?.canRedeemResetCredits, false, "member secondary host cannot redeem");
  assert.equal(seen?.items, undefined, "a computer joined as a member cannot supply owner limits");
  assert.ok(!hostCalls.some((call) => call.hostId === "host-member"), "do not ask a member computer for provider usage");
  await member.unmount();

  // A pushed report reads B while the summary for A is mounted but covered.
  const summary = await mount(el(Probe, { hostId: "host-a" }));
  await act(async () => summary.root.update(el(Probe, { hostId: "host-a", visible: false })));
  await act(async () => mod.loadProviderUsage(false, "host-b"));
  assert.equal(seen?.items, undefined);
  await act(async () => summary.root.update(el(Probe, { hostId: "host-a", visible: true })));
  assert.equal(seen?.of("codex")?.plan, "Host A Plan");
  await summary.unmount();

  const primary = await mount(el(Probe, { hostId: null }));
  assert.equal(seen?.supported, true);
  assert.equal(seen?.canRedeemResetCredits, true, "primary owner host can redeem");
  await primary.unmount();

  // 2. Switching hosts while consumeProviderResetCredit is in flight does not clobber loadedHost or host-b's limits.
  mod.resetProviderUsage();
  hostCalls.length = 0;
  await mod.loadProviderUsage(false, "host-a");
  const inFlight = mod.consumeProviderResetCredit({ provider: "codex", idempotencyKey: "k-race" }, "host-a");

  // User switches to host-b while host-a redemption is still in flight.
  activeSettingsHost = "host-b";
  const switching = mod.loadProviderUsage(false, "host-b");
  assert.equal(mod.providerUsageNow().items, undefined, "host B cannot inherit A's plan during a refresh");
  await switching;
  const callsBeforeResolve = hostCalls.length;
  assert.equal(mod.providerUsageNow().items?.[0]?.plan, "Host B Plan");

  // Resolve host-a's redemption after switching to host-b.
  resolveConsume({
    outcome: "reset",
    usage: { provider: "codex", name: "ChatGPT", plan: "Host A Plan", limits: [], resetCredits: { availableCount: 0 } },
  });
  await inFlight;

  assert.equal(hostCalls.length, callsBeforeResolve, "stale host-a redemption does not trigger loadProviderUsage for host-a");
  assert.equal(mod.providerUsageNow().items?.[0]?.plan, "Host B Plan", "host-b limits stay intact and loadedHost is not clobbered");
});
