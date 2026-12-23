// Focused mobile tests for external-agent resource controls, Detail scheduled interval picker,
// and unavailable/revoked external actor fallbacks in TaskEditor and StepSheet.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement as el, type ReactNode } from "react";
import * as sharedExternalAgents from "../../desktop/src/shared/externalAgents";
import * as sharedExternalActors from "../../desktop/src/shared/externalActors";
import * as sharedTaskViews from "../../desktop/src/shared/taskViews";
import { mount, phoneModule } from "./render-phone";
import { requestPanel } from "./decision-kit";

const icons = new Proxy({}, { get: (_, key) => String(key) });

test("phone question panel sends only the selected external decision to the original request", async () => {
  const sent: unknown[] = [];
  const { "react-native": native, "@/ui": ui } = makeBaseImports();
  const { RequestPanel } = requestPanel({
    "expo-crypto": {},
    "react-native": { ...native, AccessibilityInfo: { announceForAccessibility() {} } },
    "react-native-reanimated": { default: { View: "View" }, __esModule: true, FadeInDown: { duration() {} } },
    "lucide-react-native": icons,
    "@/ui": { ...ui, haptic: { success() {} }, FrostLayer: "FrostLayer", BreathDot: "Dot" },
    "@/ui/shownText": { shownText: String },
    "@/state/store": { useApp: (select: (state: object) => unknown) => select({}) },
    "@/state/link": { api: { respond: async (...args: unknown[]) => { sent.push(args); } }, attempt: (p: Promise<boolean>) => p },
    "./request/focus": { useRequestFocus: () => 0 },
    "./request/SecureInput": {},
    "./request/parts": {
      Frame: ({ children, actions }: { children: ReactNode; actions: ReactNode }) => el("View", null, children, actions),
      Pair: ({ quiet, main }: Record<string, { render(): ReactNode }>) => el("View", null, quiet.render(), main.render()),
      ChoiceGroup: "ChoiceGroup", ChoiceRow: "ChoiceRow", useReveal: () => ({}),
    },
  });
  const request = { kind: "question", id: "inbox-q", chatId: "chat", botId: "pip", time: 1,
    title: "External agent Juniper asks: @Pip Choose a cover", choices: ["Blue", "Green"], freeform: false };
  const screen = await mount(el(RequestPanel, { request, count: 1, maxHeight: 640, onFold() {} }));
  let root = screen.root.root;
  const send = () => root.findAllByType("Button").find(button => button.props.title.startsWith("Send"))!;
  assert.ok(send().props.disabled);
  await act(async () => root.findAllByType("ChoiceRow")[1].props.onPress());
  await act(async () => send().props.onPress());
  assert.deepEqual(sent, [["inbox-q", { action: "answer", value: "Green" }]]);
  const multi = { ...request, id: "form", questions: [
    { id: "color", prompt: "Color?", options: [{ label: "Green" }], allowCustom: false },
    { id: "cover", prompt: "Cover?", options: [{ label: "Linen" }], allowCustom: false },
  ] };
  const render = (folded: boolean) => el(RequestPanel, { key: multi.id, request: multi, count: 1, maxHeight: 640, folded, onFold() {} });
  await act(async () => screen.root.update(render(false)));
  root = screen.root.root;
  assert.equal(root.findAllByType("ChoiceRow").length, 2);
  await act(async () => root.findAllByType("ChoiceRow")[1].props.onPress());
  assert.equal(send().props.disabled, true);
  await act(async () => screen.root.update(render(true)));
  await act(async () => screen.root.update(render(false)));
  assert.equal(root.findAllByType("ChoiceRow")[1].props.selected, true);
  await act(async () => root.findAllByType("ChoiceRow")[0].props.onPress());
  await act(async () => { send().props.onPress(); send().props.onPress(); });
  assert.deepEqual(sent.slice(1), [["form", { action: "answer", answers: { color: "Green", cover: "Linen" } }]]);
  await screen.unmount();
});

function makeBaseImports(alertCalls: { title: string; message?: string; buttons?: { text?: string; style?: string; onPress?: () => void }[] }[] = []) {
  const Alert = {
    alert(title: string, message?: string, buttons?: { text?: string; style?: string; onPress?: () => void }[]) {
      alertCalls.push({ title, message, buttons });
    },
  };
  const native = {
    ActivityIndicator: "ActivityIndicator",
    Alert,
    Linking: { openURL: () => {} },
    Modal: ({ visible, children }: { visible?: boolean; children?: ReactNode }) => (visible ? el("Modal", null, children) : null),
    ScrollView: "ScrollView",
    StyleSheet: { hairlineWidth: 0.5 },
    Switch: "Switch",
    View: "View",
  };
  const ui = {
    useTheme: () => ({
      colors: {
        accent: "#000",
        accentSoft: "#eee",
        danger: "#900",
        dangerSoft: "#fee",
        info: "#069",
        ink2: "#333",
        line: "#ddd",
        muted: "#666",
        sunken: "#f0f0f0",
        surface: "#fff",
        warning: "#960",
      },
      control: { row: 48, chip: 36, segmented: 40 },
    }),
    useOnShow: () => true,
    switchColors: () => ({}),
    space: { xs: 4, sm: 8, md: 12, lg: 16, xl: 20 },
    radius: { md: 14, lg: 20, pill: 999 },
    haptic: { select: () => {}, tap: () => {} },
    Badge: "Badge",
    BotAvatar: "BotAvatar",
    Button: "Button",
    Chip: "Chip",
    EmptyState: "EmptyState",
    Field: "Field",
    Group: ({ children }: { children?: ReactNode }) => el("Group", null, children),
    IconButton: "IconButton",
    IconTile: "IconTile",
    Label: ({ children }: { children?: ReactNode }) => el("Label", null, children),
    Loading: "Loading",
    LoadingGrid: "LoadingGrid",
    Markdown: "Markdown",
    Page: ({ title, caption, actions, children }: { title?: string; caption?: string; actions?: ReactNode; children?: ReactNode }) =>
      el("Page", { title, caption }, actions, children),
    Row: ({ trailing, leading, ...rest }: { trailing?: ReactNode; leading?: ReactNode; [key: string]: unknown }) =>
      el("Row", rest, leading, trailing),
    Segmented: "Segmented",
    Sheet: ({ title, action, onAction, actionDisabled, children }: { title?: string; action?: string; onAction?: () => void; actionDisabled?: boolean; children?: ReactNode }) =>
      el("Sheet", { title, action, onAction, actionDisabled }, children),
    T: "T",
    Tap: "Tap",
  };
  return { "react-native": native, "lucide-react-native": icons, "@/ui": ui };
}

function makeOverview(): sharedExternalAgents.ExternalAgentsOverview {
  const messengerPolicy = sharedExternalAgents.emptyExternalPolicy();
  return {
    listener: {
      active: true,
      stream: true,
      port: 4789,
      discoveryPath: "/.well-known/botkins-external",
      enrollPath: "/v1/enroll",
      inboxPath: "/v1/inbox",
      mcpPath: "/mcp",
    },
    roles: [
      { id: "xt_none", name: "No access", policy: sharedExternalAgents.emptyExternalPolicy(), template: true },
      { id: "xt_messenger", name: "Messenger", policy: messengerPolicy, template: true },
    ],
    principals: [],
    invitations: [],
    resources: {
      bots: [{ id: "alfie", name: "Alfie" }],
      chats: [{ id: "c_shared", title: "Launch room", botId: "alfie", shared: true }],
      projects: [{ id: "p_launch", name: "Launch" }],
      wiki: [{ path: "plans/launch.md", title: "Launch plan" }],
      tasks: [{ id: "t_1", title: "Verify copy", status: "ready" }],
      workflows: [{ id: "wf_1", name: "Release check" }],
    },
  };
}

function makePrincipal(overrides: Partial<sharedExternalAgents.ExternalPrincipalSummary> = {}): sharedExternalAgents.ExternalPrincipalSummary {
  return {
    id: "ext_juniper",
    profile: { name: "Juniper" },
    roleId: "xt_messenger",
    roleName: "Messenger",
    overrides: {},
    effective: sharedExternalAgents.emptyExternalPolicy(),
    status: "active",
    origin: "https://agents.example.org",
    createdAt: 1000,
    updatedAt: 2000,
    lastActivityAt: 2000,
    activeCredentials: 1,
    delivery: {
      observed: "unverified",
      streams: 0,
      webhooks: 0,
      queued: 0,
      client: "cli",
      pickup: "scheduled",
      intervalMinutes: 10,
    },
    queuedItems: [],
    botCount: 1,
    latestEvent: null,
    ...overrides,
  };
}

function makeExternalState(overview: sharedExternalAgents.ExternalAgentsOverview, details: Record<string, sharedExternalAgents.ExternalAgentDetail> = {}) {
  const state = { overview, details, loading: false, error: "" };
  return {
    ...sharedExternalAgents,
    useExternalAgentsStore: (selector: (s: typeof state) => unknown) => selector(state),
    refreshExternalAgentsOverview: async () => overview,
    refreshExternalAgentDetail: async (id: string) => details[id] ?? null,
    setExternalAgentDetail: (next: sharedExternalAgents.ExternalAgentDetail) => {
      details[next.principal.id] = next;
    },
    setExternalAgentsOverview: (next: sharedExternalAgents.ExternalAgentsOverview) => {
      state.overview = next;
    },
  };
}

test("opening an agent cold loads both the directory and detail once in either response order", async () => {
  for (const detailFirst of [true, false]) {
    const base = makeBaseImports();
    const principal = makePrincipal();
    const overview = makeOverview();
    overview.principals.push(principal);
    const directory = Promise.withResolvers<typeof overview>();
    const detail = Promise.withResolvers<sharedExternalAgents.ExternalAgentDetail>();
    let reads = 0;
    let changeComputer!: () => void;
    const link = { api: {
      externalAgentsOverview: () => directory.promise,
      externalAgentDetail: () => { reads++; return detail.promise; },
    } };
    const store = phoneModule("../src/state/externalAgents", {
      "@/state/link": link,
      "@/state/store": { onComputerChange: (callback: () => void) => { changeComputer = callback; } },
    });
    const { default: Detail } = phoneModule("../src/features/settings/team/ExternalAgentDetail", {
      ...base,
      "expo-clipboard": {},
      "expo-router": { useLocalSearchParams: () => ({ id: principal.id, tab: "availability" }) },
      "@/features/credentials/shared": { GateView: "GateView", useGate: () => "open" },
      "@/state/hooks": { useCapability: () => true, useOnline: () => true, usePart: () => ({ name: "Studio" }) },
      "@/state/time": { ago: () => "just now" },
      "@/state/link": link,
      "@/state/externalAgents": store,
      "./ExternalAgentResourceEditor": phoneModule("../src/features/settings/team/ExternalAgentResourceEditor", { ...base, "@/state/externalAgents": store }),
    });
    const screen = await mount(el(Detail));
    const state = store.useExternalAgentsStore.getState;
    const resolveDetail = () => detail.resolve({ principal, roles: overview.roles, credentials: [], webhooks: [], events: [] });
    const resolveOverview = () => directory.resolve(overview);
    try {
      await act(async () => detailFirst ? resolveDetail() : resolveOverview());
      await act(async () => detailFirst ? resolveOverview() : resolveDetail());
      assert.equal(state().loading, false);
      assert.deepEqual(state().overview, overview);
      assert.equal(state().details[principal.id].principal, principal);
      assert.equal(reads, 1);
    } finally {
      await screen.unmount();
    }
    const old = Promise.all([store.refreshExternalAgentsOverview(), store.refreshExternalAgentDetail(principal.id)]);
    changeComputer();
    assert.deepEqual(await old, [null, null]);
    assert.equal(state().overview, null);
    assert.deepEqual(state().details, {});
  }
});

test("ExternalAgentConnect step 2 edits resource modes, actions, items, and custom wiki paths", async (t) => {
  const base = makeBaseImports();
  const overview = makeOverview();
  const externalState = makeExternalState(overview);
  const resourceEditor = phoneModule("../src/features/settings/team/ExternalAgentResourceEditor", {
    ...base,
    "@/state/externalAgents": externalState,
  });

  const createdCalls: unknown[] = [];
  const { default: ExternalAgentConnect } = phoneModule("../src/features/settings/team/ExternalAgentConnect", {
    ...base,
    "expo-clipboard": { setStringAsync: async () => {} },
    "expo-router": { router: { back: () => {} } },
    "@/features/credentials/shared": { GateView: "GateView", useGate: () => "open" },
    "@/state/hooks": { useCapability: () => true, useOnline: () => true, usePart: () => ({ name: "Studio" }) },
    "@/state/link": {
      attempt: (p: Promise<unknown>) => p,
      api: {
        externalAgentCreateInvitation: async (payload: unknown) => {
          createdCalls.push(payload);
          return {
            invitation: { id: "inv_1", roleId: "xt_messenger", roleName: "Messenger", overrides: {}, createdAt: 1, expiresAt: 2, state: "open" },
            code: "bkinv1_demo",
            setup: { client: "cli", pickup: "scheduled", intervalMinutes: 10 },
          };
        },
      },
    },
    "@/state/externalAgents": externalState,
    "./ExternalAgentResourceEditor": resourceEditor,
  });

  const screen = await mount(el(ExternalAgentConnect));
  t.after(screen.unmount);
  const root = screen.root.root;

  // Step 1 -> Step 2
  await act(async () => root.findByProps({ title: "Choose bots" }).props.onPress());

  // Enable Projects, switch to All mode, enable Write action.
  await act(async () => root.findByProps({ accessibilityLabel: "Projects" }).props.onValueChange(true));
  const projectMode = root.findAllByType("Segmented").find((node) => node.props.value === "selected" && node.props.options?.length === 3 && node !== root.findAllByType("Segmented")[0]);
  assert.ok(projectMode, "Projects mode selector should appear when Projects is turned on");
  await act(async () => projectMode!.props.onChange("all"));
  await act(async () => root.findByProps({ accessibilityLabel: "Projects: Write" }).props.onValueChange(true));

  // Enable Wiki, pick an existing page and add a custom folder path.
  await act(async () => root.findByProps({ accessibilityLabel: "Wiki" }).props.onValueChange(true));
  await act(async () => root.findByProps({ title: "Launch plan (plans/launch.md)" }).props.onPress());
  await act(async () => root.findByProps({ placeholder: "Add wiki page or folder/ (e.g. plans/)" }).props.onChangeText("notes/"));
  await act(async () => root.findByProps({ title: "Add wiki path" }).props.onPress());
  assert.ok(root.findByProps({ title: "notes/" }), "custom wiki path should appear as a selectable row");

  await act(async () => root.findByProps({ title: "Create invitation" }).props.onPress());
  assert.equal(createdCalls.length, 1);
  const payload = createdCalls[0] as { overrides: sharedExternalAgents.ExternalPolicyPartial };
  assert.deepEqual(payload.overrides.resources?.projects, { mode: "all", actions: ["read", "write"] });
  assert.deepEqual(payload.overrides.resources?.wiki, { mode: "selected", ids: ["notes/", "plans/launch.md"], actions: ["read"] });
});

test("ExternalAgentRoleEditor reuses full resource controls (modes, actions, selected IDs)", async (t) => {
  const base = makeBaseImports();
  const overview = makeOverview();
  const externalState = makeExternalState(overview);
  const resourceEditor = phoneModule("../src/features/settings/team/ExternalAgentResourceEditor", {
    ...base,
    "@/state/externalAgents": externalState,
  });

  const savedCalls: unknown[] = [];
  const { default: ExternalAgentRoleEditor } = phoneModule("../src/features/settings/team/ExternalAgentRoleEditor", {
    ...base,
    "expo-router": { router: { back: () => {} }, useLocalSearchParams: () => ({ id: "new" }) },
    "@/features/credentials/shared": { GateView: "GateView", useGate: () => "open" },
    "@/state/hooks": { useCapability: () => true, useOnline: () => true, usePart: () => ({ name: "Studio" }) },
    "@/state/link": {
      attempt: (p: Promise<unknown>) => p,
      api: {
        externalAgentSaveRole: async (payload: unknown) => {
          savedCalls.push(payload);
          return { roles: overview.roles };
        },
        externalAgentDeleteRole: async () => ({ roles: overview.roles }),
      },
    },
    "@/state/externalAgents": externalState,
    "./ExternalAgentResourceEditor": resourceEditor,
  });

  const screen = await mount(el(ExternalAgentRoleEditor));
  t.after(screen.unmount);
  const root = screen.root.root;

  await act(async () => root.findByProps({ label: "Template name" }).props.onChangeText("Reviewer"));
  await act(async () => root.findByProps({ accessibilityLabel: "Tasks" }).props.onValueChange(true));
  await act(async () => root.findByProps({ accessibilityLabel: "Tasks: Write" }).props.onValueChange(true));
  await act(async () => root.findByProps({ title: "Verify copy" }).props.onPress());

  await act(async () => root.findByProps({ title: "Save template" }).props.onPress());
  assert.equal(savedCalls.length, 1);
  const payload = savedCalls[0] as { name: string; policy: sharedExternalAgents.ExternalPolicy };
  assert.equal(payload.name, "Reviewer");
  assert.deepEqual(payload.policy.resources.tasks, { mode: "selected", ids: ["t_1"], actions: ["read", "write"] });
});

test("ExternalAgentDetail edits resources via shared editor and exposes desktop scheduled interval values", async (t) => {
  const base = makeBaseImports();
  const overview = makeOverview();
  const principal = makePrincipal();
  const detail: sharedExternalAgents.ExternalAgentDetail = {
    principal,
    activity: [
      { eventId: "e1", threadId: "t1", actor: "Juniper", at: 1, type: "progress", text: "Checking totals", attachments: ["plan.txt"] },
      { eventId: "e2", threadId: "t2", actor: "Juniper", at: 2, type: "request", text: "Choose a cover", decision: true, attachments: [] },
    ],
    credentials: [],
    audit: [],
    webhooks: [],
  };
  const externalState = makeExternalState(overview, { [principal.id]: detail });
  const resourceEditor = phoneModule("../src/features/settings/team/ExternalAgentResourceEditor", {
    ...base,
    "@/state/externalAgents": externalState,
  });

  // Verify helper keeps desktop values [5, 10, 15, 30] and preserves valid CLI custom values (5..60).
  assert.deepEqual(
    resourceEditor.scheduledIntervalOptions(10).map((o: { value: string }) => o.value),
    ["5", "10", "15", "30"],
  );
  assert.deepEqual(
    resourceEditor.scheduledIntervalOptions(20).map((o: { value: string }) => o.value),
    ["5", "10", "15", "20", "30"],
  );

  const setupCalls: unknown[] = [];
  const overrideCalls: unknown[] = [];
  let params: { id?: string; tab?: string } = { id: principal.id, tab: "availability" };

  const { default: ExternalAgentDetail } = phoneModule("../src/features/settings/team/ExternalAgentDetail", {
    ...base,
    "expo-clipboard": { setStringAsync: async () => {} },
    "expo-router": { router: { back: () => {}, push: () => {} }, useLocalSearchParams: () => params },
    "@/features/credentials/shared": { GateView: "GateView", useGate: () => "open" },
    "@/state/hooks": { useCapability: () => true, useOnline: () => true, usePart: () => ({ name: "Studio" }) },
    "@/state/time": { ago: () => "just now" },
    "@/state/link": {
      attempt: (p: Promise<unknown>) => p,
      api: {
        externalAgentSetSetup: async (id: string, patch: unknown) => {
          setupCalls.push([id, patch]);
          return { ...detail, principal: { ...principal, delivery: { ...principal.delivery, ...(patch as object) } } };
        },
        externalAgentSetOverrides: async (id: string, overrides: unknown) => {
          overrideCalls.push([id, overrides]);
          return detail;
        },
      },
    },
    "@/state/externalAgents": externalState,
    "./ExternalAgentResourceEditor": resourceEditor,
  });

  // 1) Availability tab shows scheduled interval picker with desktop values and saves chosen interval.
  const availScreen = await mount(el(ExternalAgentDetail));
  t.after(availScreen.unmount);
  const availRoot = availScreen.root.root;
  const activity = availRoot.findAllByType("Row").map(node => node.props.subtitle).join(" ");
  assert.match(activity, /Checking totals/);
  assert.match(activity, /plan.txt/);
  assert.match(activity, /Choose a cover/);
  assert.ok(availRoot.findByProps({ label: "Needs your decision" }));
  const intervalLabel = availRoot.findAllByType("Label").find((node) => node.props.children === "Expected check interval");
  assert.ok(intervalLabel, "Expected check interval picker should show for scheduled pickup");
  const intervalSegmented = availRoot.findAllByType("Segmented").find((node) => node.props.value === "10");
  assert.ok(intervalSegmented);
  assert.deepEqual(
    intervalSegmented!.props.options.map((o: { value: string }) => o.value),
    ["5", "10", "15", "30"],
  );
  await act(async () => intervalSegmented!.props.onChange("30"));
  assert.deepEqual(setupCalls, [[principal.id, { intervalMinutes: 30 }]]);

  // 2) Resources tab edits mode, actions, and items via ExternalAgentResourceEditor.
  params = { id: principal.id, tab: "resources" };
  const resScreen = await mount(el(ExternalAgentDetail));
  t.after(resScreen.unmount);
  const resRoot = resScreen.root.root;
  await act(async () => resRoot.findByProps({ accessibilityLabel: "Workflows" }).props.onValueChange(true));
  await act(async () => resRoot.findByProps({ accessibilityLabel: "Workflows: Run" }).props.onValueChange(true));
  await act(async () => resRoot.findByProps({ title: "Release check" }).props.onPress());
  await act(async () => resRoot.findByProps({ title: "Save access" }).props.onPress());
  assert.equal(overrideCalls.length, 1);
  const [, sentOverrides] = overrideCalls[0] as [string, sharedExternalAgents.ExternalPolicyPartial];
  assert.deepEqual(sentOverrides.resources?.workflows, { mode: "selected", ids: ["wf_1"], actions: ["read", "run"] });

  // 3) Revoked agent hides the scheduled interval picker.
  const revokedPrincipal = makePrincipal({ id: "ext_rev", status: "revoked" });
  externalState.setExternalAgentDetail({ principal: revokedPrincipal, credentials: [], audit: [], webhooks: [] });
  params = { id: revokedPrincipal.id, tab: "availability" };
  const revScreen = await mount(el(ExternalAgentDetail));
  t.after(revScreen.unmount);
  assert.equal(
    revScreen.root.root.findAllByType("Label").some((node) => node.props.children === "Expected check interval"),
    false,
  );
});

test("Stop task confirms the original chat and request, and needs chat control", async t => {
  const alerts: { buttons?: { text?: string; onPress?: () => void }[] }[] = [];
  const calls: unknown[][] = [];
  let control = true;
  let request = "attempt-1";
  const { StopExternalTask } = phoneModule("../src/features/work/StopExternalTask", {
    ...makeBaseImports(alerts),
    "@/state/hooks": { useCan: () => control, useChat: () => ({ externalTaskRequestId: request }) },
    "@/state/store": { useApp: (read: (s: { synced: boolean }) => unknown) => read({ synced: true }) },
    "@/state/link": { api: { stop: async (...args: unknown[]) => calls.push(args) }, attempt: (p: Promise<unknown>) => p },
  });
  const screen = await mount(el(StopExternalTask, { chatId: "task-chat" }));
  t.after(screen.unmount);
  await act(async () => screen.root.root.findByType("Button").props.onPress());
  assert.equal(calls.length, 0);
  request = "attempt-2";
  alerts[0]?.buttons?.find(b => b.text === "Stop task")?.onPress?.();
  assert.deepEqual(calls, [["task-chat", "attempt-1"]]);
  control = false;
  await act(async () => screen.root.update(el(StopExternalTask, { chatId: "task-chat" })));
  assert.equal(screen.root.root.findAllByType("Button").length, 0);
});

test("TaskEditor keeps unavailable/revoked external actors visible and requires confirmation to remove revoked reviewers", async (t) => {
  const alerts: { title: string; message?: string; buttons?: { text?: string; style?: string; onPress?: () => void }[] }[] = [];
  const base = makeBaseImports(alerts);
  const bots = [{ id: "alfie", name: "Alfie" }];
  const revokedAgent = makePrincipal({ id: "ext_juniper", profile: { name: "Juniper" }, status: "revoked", activeCredentials: 0 });
  const task = {
    id: "task_1",
    kind: "task",
    title: "Check release",
    body: "",
    botId: null,
    assignee: { kind: "external", id: "ext_juniper" },
    reviewers: [
      { kind: "external", id: "ext_juniper" },
      { kind: "external", id: "ext_gone9999" },
      { kind: "person", id: "owner" },
    ],
    reviewRule: "all",
    priority: "normal",
    status: "ready",
    createdBy: "owner",
    updatedAt: 1000,
  };
  const saved: unknown[] = [];

  let guarded = false;
  const { default: TaskEditor } = phoneModule("../src/features/work/TaskEditor", {
    "@/features/bots/FaceScroll": { FaceScroll: "FaceScroll" }, "@/features/face/FacePage": { FacePage: ({ actions, children }) => el("Page", null, actions, children) },
    ...base,
    "@/features/chat/A2uiSurface": { A2uiSurface: "A2uiSurface" },
    "@/ui/useDraftExit": { useDraftExit: (dirty: boolean) => { guarded = dirty; return { finish: () => { guarded = false; } }; } },
    "expo-router": {
      router: { back: () => {} },
      useLocalSearchParams: () => ({ id: "task_1" }),
      useNavigation: () => ({ isFocused: () => true, canGoBack: () => true, goBack: () => {} }),
    },
    "@/features/chat/navigate": { openChat: () => {} },
    "@/features/chat/native": { documentPickerModule: () => null },
    "@/features/chat/uploads": { MAX_BYTES: 10, MAX_FILES: 5, sizeOf: () => 0, upload: async () => ({}) },
    "@/state/hooks": {
      useBots: () => bots,
      useCapability: () => false,
      useMember: () => false,
      usePart: (name: string) => (name === "tasks" ? [task] : name === "projects" ? [] : name === "team" ? { people: [{ id: "owner", name: "You" }] } : {}),
      useWorkflows: () => [],
    },
    "@/state/link": {
      attempt: (p: Promise<unknown>) => p,
      api: {
        saveTask: async (payload: unknown) => {
          saved.push(payload);
          return payload;
        },
        taskNotes: async () => [],
      },
    },
    "@/state/store": { showToast: () => {}, useApp: (read: (s: { synced: boolean }) => unknown) => read({ synced: true }) },
    "@/state/time": { ago: () => "1m ago" },
    "./bits": { STATUS_LABEL: { ready: "Ready" }, STATUS_TONE: { ready: "neutral" } },
    "./taskViews": sharedTaskViews,
    "./pipelines": { canOfferEnableBypassAndRetry: () => false, findPipeline: () => null, pipelineIdOf: () => null },
    "./TaskPipeline": { PipelineChips: "PipelineChips", TaskPipelinePanel: "TaskPipelinePanel" },
    "./useExternalActors": { useExternalActors: () => [revokedAgent] },
    "./StopExternalTask": { StopExternalTask: "StopExternalTask" },
    "../../../../desktop/src/shared/externalActors": sharedExternalActors,
  });

  const screen = await mount(el(TaskEditor));
  t.after(screen.unmount);
  const root = screen.root.root;

  // Both Assignee and Reviewers display selected fallback chips for revoked/unknown external actors.
  assert.equal(guarded, false);
  const revokedChips = root.findAllByProps({ label: "Juniper (revoked)", selected: true });
  assert.equal(revokedChips.length, 2, "revoked external agent should stay visible in both Assignee and Reviewers");
  const unknownReviewerChip = root.findByProps({ label: "External agent gone9999 (unavailable)", selected: true });
  assert.ok(unknownReviewerChip, "unknown external reviewer should render an unavailable fallback chip");

  // Tapping the revoked reviewer asks for confirmation first and does NOT remove on cancel.
  const revokedReviewerChip = root.findByProps({ accessibilityLabel: "Remove reviewer Juniper (revoked)" });
  await act(async () => revokedReviewerChip.props.onPress());
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0]!.title, "Remove Juniper?");
  const keepBtn = alerts[0]!.buttons?.find((b) => b.style === "cancel");
  const removeBtn = alerts[0]!.buttons?.find((b) => b.style === "destructive");
  assert.ok(keepBtn && removeBtn);
  assert.equal(removeBtn!.text, "Remove reviewer");
  await act(async () => keepBtn!.onPress?.());
  assert.equal(root.findAllByProps({ accessibilityLabel: "Remove reviewer Juniper (revoked)" }).length, 1);

  // Confirming removal drops Juniper from reviewers.
  await act(async () => removeBtn!.onPress?.());
  assert.equal(guarded, true);
  assert.equal(root.findAllByProps({ accessibilityLabel: "Remove reviewer Juniper (revoked)" }).length, 0);

  // Tapping Auto-accept while another unavailable external reviewer remains also asks for confirmation.
  await act(async () => root.findByProps({ label: "Auto-accept" }).props.onPress());
  assert.equal(alerts.length, 2);
  assert.match(alerts[1]!.title, /External agent gone9999/);
  // Cancel Auto-accept, then individually remove the unknown reviewer with confirmation.
  await act(async () => unknownReviewerChip.props.onPress());
  assert.equal(alerts.length, 3);
  await act(async () => alerts[2]!.buttons?.find((b) => b.style === "destructive")?.onPress?.());
  assert.equal(root.findAllByProps({ label: "External agent gone9999 (unavailable)" }).length, 0);

  // Reassign Assignee to Alfie and save.
  const assigneeAlfie = root.findAllByProps({ label: "Alfie" })[0]!;
  await act(async () => assigneeAlfie.props.onPress());
  assert.equal(root.findAllByProps({ label: "Juniper (revoked)" }).length, 0);

  await act(async () => root.findByProps({ title: "Save" }).props.onPress());
  assert.equal(saved.length, 1);
  const payload = saved[0] as { assignee: sharedTaskViews.TaskActor | null; reviewers: sharedTaskViews.TaskActor[] };
  assert.deepEqual(payload.assignee, { kind: "bot", id: "alfie" });
  assert.deepEqual(payload.reviewers, [{ kind: "person", id: "owner" }]);
});

test("StepSheet renders fallback for unavailable/revoked external workflow teammate without corrupting botId", async (t) => {
  const asked: { title: string; message?: string; buttons?: { text?: string; style?: string; onPress?: () => void }[] }[] = [];
  const base = makeBaseImports(asked);
  const bots = [{ id: "alfie", name: "Alfie" }];
  const revokedAgent = makePrincipal({ id: "ext_juniper", profile: { name: "Juniper" }, status: "revoked", activeCredentials: 0 });
  const parts = phoneModule("../src/features/workflows/parts", base);

  const { StepSheet, unavailableWorkflowExternalActor } = phoneModule("../src/features/workflows/StepSheet", {
    ...base,
    "expo-clipboard": { setStringAsync: async () => {} },
    "@/state/hooks": {
      useBots: () => bots,
      useCapability: () => false,
      useChats: () => [],
      useModelsFor: () => ({ value: [] }),
      usePart: () => undefined,
      useRoutines: () => [],
      useWorkflows: () => [{ id: "wf_1", name: "Release check", projectId: "p_launch" }],
    },
    "@/state/link": { api: {}, attempt: (p: Promise<unknown>) => p },
    "@/state/store": { showToast: () => {} },
    "@/features/work/ChannelTargets": { ChannelTargets: "ChannelTargets", useChannelDestinations: () => ({ list: [], loaded: true }) },
    "@/features/work/channelNotify": { CHANNEL_NOTIFY: "channel-notify-v1" },
    "../work/useExternalActors": { useExternalActors: () => [revokedAgent] },
    "../../../../desktop/src/shared/externalActors": sharedExternalActors,
    "./github": {
      deriveGithubAccessAlerts: () => [],
      extractCanonicalEvents: () => [],
      extractConfiguredRepos: () => [],
      GITHUB_UNCERTAIN_WARNING: "",
      isIssueOnlyGithubTrigger: () => false,
      latestGithubUncertainRunForNode: () => null,
      normalizeLabelColor: () => "#000",
      PR_ONLY_ACTIONS: [],
      resolveGithubUncertainDetails: () => null,
      resolveOutputTargetRepos: () => [],
      shouldClearLabelsOnRepoChange: () => false,
      WORKFLOW_GITHUB_ACTION_OPTIONS: [],
      WORKFLOW_GITHUB_EVENT_GROUPS: [],
    },
    "./GithubPickers": {
      GithubAccessAlertsMobile: "GithubAccessAlertsMobile",
      GithubDeliveriesModal: "GithubDeliveriesModal",
      GithubDeliveryPreviewCard: "GithubDeliveryPreviewCard",
      GithubLabelPickerModal: "GithubLabelPickerModal",
      GithubPeoplePickerModal: "GithubPeoplePickerModal",
      GithubRepoPickerModal: "GithubRepoPickerModal",
      SelectedChipRow: "SelectedChipRow",
    },
    "./graph": {
      CONDITION_OPS: [],
      DAYS: [],
      DESTINATIONS: [],
      GOAL_CATEGORIES: [],
      KIND_LABEL: { agent: "Ask a bot" },
      newTrigger: () => ({ config: {} }),
      OP_LABEL: {},
      OPS_WITHOUT_VALUE: [],
      TASK_STATUSES: [],
      TRIGGER_KINDS: [],
      TRIGGER_LABEL: { manual: "Manual" },
    },
    "./parts": parts,
    "./CredentialsSection": { CredentialsSection: "CredentialsSection" },
  });

  // Unknown external ID without saved name falls back to desktop wording.
  assert.equal(
    unavailableWorkflowExternalActor("ext_missing", undefined, [], [])?.label,
    "External agent unavailable",
  );

  const changes: unknown[] = [];
  let removed = 0;
  const node = {
    id: "n_1",
    kind: "agent",
    label: "Review step",
    config: { actor: { kind: "external", id: "ext_juniper" }, externalAgentName: "Juniper", prompt: "Check PR" },
  };
  const screen = await mount(
    el(StepSheet, {
      workflowId: "wf_1",
      triggerNodes: [],
      node,
      canRemove: true,
      onChange: (next: unknown) => changes.push(next),
      onRemove: () => void removed++,
      onClose: () => {},
    }),
  );
  t.after(screen.unmount);
  const root = screen.root.root;

  // Fallback chip is visible and selected.
  const revokedChip = root.findByProps({ label: "Juniper (revoked)", selected: true });
  assert.ok(revokedChip);

  // Tapping the unavailable fallback chip must NOT corrupt botId into "external:ext_juniper".
  await act(async () => revokedChip.props.onPress());
  await act(async () => root.findByType("Sheet").props.onAction());
  assert.equal(changes.length, 1);
  assert.deepEqual((changes[0] as { config: Record<string, unknown> }).config.actor, { kind: "external", id: "ext_juniper" });
  assert.equal((changes[0] as { config: Record<string, unknown> }).config.botId, undefined);

  // Switching to Alfie clears actor + externalAgentName and removes the fallback chip.
  await act(async () => root.findByProps({ label: "Alfie" }).props.onPress());
  assert.equal(root.findAllByProps({ label: "Juniper (revoked)" }).length, 0);
  await act(async () => root.findByType("Sheet").props.onAction());
  const updatedCfg = (changes[1] as { config: Record<string, unknown> }).config;
  assert.equal(updatedCfg.actor, undefined);
  assert.equal(updatedCfg.externalAgentName, undefined);
  assert.equal(updatedCfg.botId, "alfie");
  assert.equal(updatedCfg.botName, "Alfie");

  // Removing a step takes its settings with it, so it asks first.
  await act(async () => root.findByProps({ title: "Remove step" }).props.onPress());
  assert.equal(removed, 0);
  assert.equal(asked[0]?.title, "Remove “Review step”?");
  await act(async () => asked[0]!.buttons!.find((button) => button.style === "destructive")!.onPress!());
  assert.equal(removed, 1);
});
