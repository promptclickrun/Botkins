// The whole Botkins telemetry contract in one place: what a batch may carry, and nothing else.
// contracts/telemetry-v1.json is the same data for the apps to mirror.
// test/schema.test.mjs fails when the two drift apart.
//
// Never loosen a pattern to fit a client change without a privacy review. Add a new, narrower value instead.

export type Source = "desktop" | "host" | "mobile" | "relay";

export type ValueSpec =
  | { type: "ms" | "count" | "bool" | "version" | "code" | "uuid" | "hexuuid" | "frames"; required?: true }
  | { type: "enum"; values: readonly string[]; required?: true }
  | { type: "pattern"; pattern: string; required?: true };

export interface EventSpec {
  props: Readonly<Record<string, ValueSpec>>;
}

export const PUBLIC_SOURCES = ["desktop", "host", "mobile"] as const;

/** The places in the app a `feature.used` event may name. A fixed list: anything else is dropped. */
export const FEATURES = [
  "chat_sent",
  "chat_created",
  "bot_created",
  "routine_created",
  "routine_run",
  "task_created",
  "workflow_run",
  "space_opened",
  "panel_created",
  "wiki_edited",
  "voice_dictation",
  "voice_live",
  "voice_read_aloud",
  "screen_viewed",
  "computer_use",
  "browser_used",
  "plugin_installed",
  "skill_installed",
  "mcp_added",
  "marketplace_opened",
  "phone_paired",
  "team_invite",
  "feedback_sent",
  "settings_opened",
  "search_opened",
  "file_attached",
  "export_used",
  "widget_opened",
  "notification_opened",
  "share_sheet",
] as const;

const OS = ["macos", "windows", "linux", "ios", "ipados", "android", "other"] as const;
/** Known harnesses plus "custom" fallback. Enforced on both client and Worker so arbitrary names cannot leak. */
export const HARNESSES = ["botkins", "legacy", "copilot", "claude", "codex", "opencode", "pi", "gemini", "goose", "keyed", "acp", "hermes", "openclaw", "custom"] as const;
/** Standard POSIX/Node/JS error codes; anything else maps to "unknown" before leaving the device. */
export const ERROR_CODES = [
  "econnreset",
  "econnrefused",
  "etimedout",
  "enotfound",
  "ehostunreach",
  "enetunreach",
  "eai_again",
  "epipe",
  "enoent",
  "eacces",
  "eperm",
  "enospc",
  "ebusy",
  "eexist",
  "emfile",
  "enfile",
  "eisdir",
  "enotdir",
  "einval",
  "erofs",
  "ecanceled",
  "err_invalid_arg_type",
  "err_invalid_url",
  "err_network",
  "aborterror",
  "timeouterror",
  "typeerror",
  "rangeerror",
  "syntaxerror",
  "referenceerror",
  "urierror",
  "domexception",
  "error",
  "unknown",
] as const;
export const ERROR_STAGES = ["unhandled_rejection", "save", "load", "connect", "sync", "turn", "render", "startup", "shutdown", "other"] as const;
/** Electron render-process-gone reasons plus standard error codes for uncaught exceptions. */
export const CRASH_REASONS = [
  "abnormal_exit",
  "killed",
  "crashed",
  "oom",
  "launch_failed",
  "integrity_failure",
  ...ERROR_CODES,
] as const;
const CONTEXT = {
  appVersion: { type: "version" },
  build: { type: "pattern", pattern: "^[0-9]{1,7}$" },
  os: { type: "enum", values: OS },
  osVersion: { type: "version" },
  arch: { type: "enum", values: ["arm64", "x64", "other"] },
  deviceClass: { type: "enum", values: ["desktop", "server", "phone", "tablet"] },
  channel: { type: "enum", values: ["dev", "release", "testflight", "store"] },
} as const;

const NO_PROPS: EventSpec = { props: {} };
const OUTCOME = { type: "enum", values: ["ok", "failed", "stopped", "interrupted"] } as const;

// What the computer (the desktop app or the terminal host) and the phone all send.
const COMMON = {
  "app.opened": { props: { coldStart: { type: "bool" } } },
  "session.ended": { props: { durationMs: { type: "ms" }, foregroundMs: { type: "ms" } } },
  "feature.used": { props: { feature: { type: "enum", required: true, values: FEATURES } } },
  "perf.launch": { props: { ms: { type: "ms", required: true } } },
  "perf.reconnect": {
    props: { ms: { type: "ms" }, attempts: { type: "count" }, outcome: { type: "enum", values: ["ok", "failed"] }, route: { type: "enum", values: ["direct", "relay"] } },
  },
  error: { props: { code: { type: "enum", required: true, values: ERROR_CODES }, stage: { type: "enum", values: ERROR_STAGES } } },
  crash: {
    props: {
      kind: { type: "enum", required: true, values: ["main", "renderer", "gpu", "utility", "host", "js", "native"] },
      reason: { type: "enum", values: CRASH_REASONS },
      exceptionType: { type: "count" },
      exceptionCode: { type: "count" },
      signal: { type: "count" },
      frames: { type: "frames" },
    },
  },
  hang: {
    props: {
      kind: { type: "enum", required: true, values: ["event_loop", "renderer", "js", "native"] },
      durationMs: { type: "ms" },
      frames: { type: "frames" },
    },
  },
  "telemetry.toggled": { props: { enabled: { type: "bool" } } },
} as const;

// A turn or a run on the computer. The harness is a short identifier the computer maps to a fixed
// list (or "custom") before it sends it.
const COMPUTER = {
  "host.started": NO_PROPS,
  "turn.completed": {
    props: {
      durationMs: { type: "ms" },
      firstTokenMs: { type: "ms" },
      toolCalls: { type: "count" },
      toolFailures: { type: "count" },
      outcome: OUTCOME,
      harness: { type: "enum", values: HARNESSES },
      kind: { type: "enum", values: ["chat", "group", "routine", "task", "panel", "workflow", "other"] },
    },
  },
} as const;

export const SCHEMA = {
  version: 1,
  limits: {
    minEvents: 1,
    maxEvents: 50,
    maxWireBytes: 65_536,
    maxDecompressedBytes: 262_144,
    maxAgeMs: 604_800_000,
    maxFutureMs: 3_600_000,
    maxFrames: 64,
    maxFramesJsonChars: 8_192,
  },
  publicSources: PUBLIC_SOURCES,
  // Reachable only through the TelemetryIngest RPC entrypoint (a service binding from botkins-relay), never over HTTP.
  rpcOnlySources: ["relay"],
  types: {
    ms: { kind: "integer", min: 0, max: 86_400_000 },
    count: { kind: "integer", min: 0, max: 100_000 },
    bool: { kind: "boolean" },
    version: { kind: "pattern", pattern: "^[0-9]{1,4}(\\.[0-9]{1,4}){0,3}$" },
    code: { kind: "pattern", pattern: "^[a-z0-9_]{1,64}$" },
    uuid: { kind: "pattern", pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$" },
    hexuuid: { kind: "pattern", pattern: "^[0-9a-fA-F-]{32,36}$", normalize: "lowercase" },
    frames: {
      kind: "frames",
      entry: {
        b: { type: "hexuuid" },
        o: { type: "offset", min: 0 },
      },
    },
  },
  context: {
    desktop: CONTEXT,
    host: CONTEXT,
    mobile: CONTEXT,
  },
  events: {
    desktop: { ...COMMON, ...COMPUTER },
    host: { ...COMMON, ...COMPUTER },
    mobile: {
      ...COMMON,
      "app.backgrounded": { props: { foregroundMs: { type: "ms" } } },
    },
    relay: {
      "feedback.sent": { props: { result: { type: "code", required: true }, status: { type: "count" }, source: { type: "enum", values: ["app", "website"] } } },
      "push.sent": { props: { result: { type: "code", required: true }, count: { type: "count" } } },
    },
  },
} as const;
