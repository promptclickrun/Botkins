// The scenarios the profile manager is run through, by JavaScript (tests/generate.mjs) and by Rust (tests/golden.rs).
// A scenario names what the fakes do and lists steps. A fake's answer is a value, `{ throw: { status?, message } }`, or
// `{ seq: [...] }` whose answers are used in turn, the last one for good.

const session = { token: "tok-1", profileId: "profile-1", deviceId: "device-1", name: "Ada", email: "ada@example.com", avatar: "🦊" };
const signedIn = [{ call: "start", args: ["Mac"] }, { call: "finish" }];
const host = (id, extra = {}) => ({ serverId: id, serverKey: "key-" + id, name: "Host " + id, hosts: [id + ".local:47610"], ...extra });
const local = (extra = {}) => ({
  status: { enabled: true, listening: true, serverId: "server-1", name: "Mac", ...extra.status },
  storeKey: "store-key-1",
  hosts: ["192.0.2.4:47610", "relay!room@relay.example"],
  ...extra.rest,
});
const base = { protect: true, workspace: true, existing: true, device: { name: "Mac", platform: "darwin", kind: "desktop" }, api: { finish: session }, local: local(), remote: { ids: [], descriptors: {} } };
const make = (name, rest) => ({ name, ...base, ...rest, api: { ...base.api, ...rest.api } });

export const scenarios = [
  make("sign in once, then refresh does not bind again", {
    steps: [{ call: "status" }, { call: "start", args: ["Mac"] }, { call: "pendingUrl" }, ...signedIn.slice(1), { call: "refresh" }, { call: "token" }, { call: "bindAll" }, { call: "reopen" }, { call: "status" }],
  }),
  make("labels and refused attempts", {
    api: { start: { seq: [{ id: " attempt_1 ", verifier: " v ", code: "12-34 56!" }, { id: "", verifier: "v", code: "1" }, { id: "a", verifier: "  ", code: "1" }, { throw: { message: "nope" } }, { id: "z", verifier: "v", code: "123456" }] } },
    steps: [
      { call: "start", args: ["  Work laptop  "] },
      { call: "status" },
      { call: "start", args: [null] },
      { call: "start", args: [7] },
      { call: "start", args: ["x".repeat(200)] },
      { call: "status" },
    ],
  }),
  make("finish: nothing, waiting, incomplete, refused", {
    api: { finish: { seq: [null, { token: "", profileId: "p" }, { token: "t".repeat(70), profileId: " " }, { throw: { status: 401, message: "expired" } }, session] } },
    steps: [{ call: "finish" }, { call: "start" }, { call: "finish" }, { call: "finish" }, { call: "finish" }, { call: "status" }, { call: "finish" }, { call: "start", args: ["again"] }, { call: "finish" }, { call: "status" }],
  }),
  make("finish: a failure that is not a sign-out keeps the attempt", {
    api: { finish: { seq: [{ throw: { status: 500, message: "busy" } }, session] } },
    steps: [{ call: "start" }, { call: "finish" }, { call: "status" }, { call: "finish" }],
  }),
  make("home: the directory as the service lists it", {
    api: {
      home: {
        profile: { id: "profile-1", name: "Ada Lovelace", email: "ADA@example.com", avatar: "🌊" },
        hosts: [host("a", { member: true }), host("b", { hosts: Array.from({ length: 20 }, (_, i) => "h" + i).concat([5, null]) }), { serverId: "c" }, null, "x", host("d", { name: "  " }), host("e", { name: "n".repeat(300) }), host("a")],
        devices: [{ id: "device-1", label: "Mac", current: true }, { id: "", label: "No id" }, { id: "d2" }, { label: "x" }, { id: "d3", label: " Phone ", current: "yes" }, 7],
        pending: [{ id: "p1", label: "New phone", code: "999999" }, { id: "p2" }, { nope: true }],
      },
    },
    steps: [...signedIn, { call: "home" }, { call: "status" }, { call: "reopen" }, { call: "status" }],
  }),
  make("home: no profile in the answer keeps the session's", {
    api: { home: { hosts: "nothing", devices: {}, pending: null } },
    steps: [...signedIn, { call: "home" }, { call: "status" }],
  }),
  make("home: signed out, expired and failing", {
    api: { home: { seq: [{ throw: { message: "down" } }, { throw: { status: 401, message: "expired" } }] } },
    steps: [{ call: "home" }, ...signedIn, { call: "home" }, { call: "status" }, { call: "home" }, { call: "status" }, { call: "home" }],
  }),
  make("sign out and opt out revoke this device, and keep going when the service is down", {
    api: { revoke: { seq: [{ throw: { status: 503, message: "offline" } }, {}] } },
    steps: [...signedIn, { call: "signOut" }, { call: "status", args: [{ existing: true }] }, ...signedIn, { call: "optOut" }, { call: "status", args: [{ existing: true }] }, { call: "signOut" }],
  }),
  make("sign out of a profile without a device id", {
    api: { finish: { token: "tok-2", profileId: "profile-2" } },
    steps: [...signedIn, { call: "signOut" }, { call: "status" }],
  }),
  make("delete the account", {
    api: { deleteAccount: { seq: [{ throw: { status: 403, message: "not yours" } }, {}] } },
    steps: [
      { call: "deleteAccount", args: ["ada@example.com"] },
      ...signedIn,
      { call: "deleteAccount", args: [null] },
      { call: "deleteAccount", args: ["other@example.com"] },
      { call: "deleteAccount", args: ["  ADA@Example.com "] },
      { call: "status" },
      { call: "deleteAccount", args: ["ada@example.com"] },
      { call: "status" },
      { call: "status", args: [{ existing: true }] },
    ],
  }),
  make("delete the account: the unbinding that fails is only logged", {
    local: local({ rest: { unbind: { throw: { message: "no way" } } } }),
    steps: [...signedIn, { call: "deleteAccount", args: ["ada@example.com"] }, { call: "status" }],
  }),
  make("delete the account after the local host was disconnected", {
    steps: [...signedIn, { call: "disconnectLocal" }, { call: "deleteAccount", args: ["ada@example.com"] }, { call: "status" }],
  }),
  make("update the profile", {
    api: { update: { seq: [{ throw: { status: 401, message: "expired" } }, {}] } },
    steps: [
      { call: "update", args: ["Grace", "🌱"] },
      ...signedIn,
      { call: "update", args: ["", "🌱"] },
      { call: "update", args: ["Grace", "💥"] },
      { call: "update", args: ["Grace", 5] },
      { call: "update", args: ["Grace", "🌱"] },
      { call: "status" },
      ...signedIn,
      { call: "update", args: ["G".repeat(80), ""] },
      { call: "update", args: [" Grace ", " 🌙 \u0007"] },
      { call: "update", args: ["Grace", null] },
      { call: "status" },
    ],
  }),
  make("the local link choice and the migration prompt", {
    steps: [
      { call: "status", args: [{ existing: true }] },
      { call: "noteLocalLinkSetting", args: [false] },
      { call: "noteLocalLinkSetting", args: [true] },
      { call: "noteLocalLinkSetting", args: ["yes"] },
      { call: "markMigrationPrompted" },
      { call: "status", args: [{ existing: true }] },
      { call: "reopen" },
      { call: "status", args: [{ existing: true }] },
    ],
  }),
  make("approve and revoke devices", {
    api: { approve: { seq: [{ throw: { status: 401, message: "expired" } }, {}] }, revoke: {} },
    steps: [{ call: "approve", args: ["d1", "123456"] }, { call: "revoke", args: ["d1"] }, ...signedIn, { call: "approve", args: [" d1 ", " 12-34!56 "] }, { call: "revoke", args: [" d2 "] }, { call: "approve", args: ["d1", "1"] }, { call: "status" }, { call: "revoke", args: ["d1"] }],
  }),
  make("this computer becomes a host once", {
    local: local({ status: { enabled: false, listening: false } }),
    steps: [...signedIn, { call: "status" }, { call: "ensureLocalHost" }, { call: "ensureLocalHost", args: [{ existing: true }] }, { call: "bindAll" }],
  }),
  make("this computer is not made a host when it must not be", {
    workspace: false,
    local: local({ status: { enabled: false, listening: false } }),
    steps: [
      ...signedIn,
      { call: "ensureLocalHost" },
      { call: "ensureLocalHost", args: [{ existing: false }] },
      { call: "set", path: ["local", "status", "locked"], value: true },
      { call: "ensureLocalHost", args: [{ existing: true }] },
      { call: "set", path: ["local", "status", "locked"], value: false },
      { call: "set", path: ["local", "status", "serverId"], value: "" },
      { call: "ensureLocalHost", args: [{ existing: true }] },
    ],
  }),
  make("this computer is not made a host when the person said no, or without a link", {
    local: null,
    steps: [...signedIn, { call: "ensureLocalHost", args: [{ existing: true }] }, { call: "disconnectLocal" }, { call: "reconnectLocal" }, { call: "status" }],
  }),
  make("the person's own choice of no phone link is kept", {
    local: local({ status: { enabled: false, listening: false } }),
    steps: [{ call: "noteLocalLinkSetting", args: [false] }, ...signedIn, { call: "status" }, { call: "refresh" }, { call: "ensureLocalHost", args: [{ existing: true }] }],
  }),
  make("turning the link on fails", {
    local: local({ status: { enabled: false, listening: false }, rest: { setEnabled: { throw: { message: "port in use" } } } }),
    steps: [...signedIn, { call: "ensureLocalHost", args: [{ existing: true }] }, { call: "status" }],
  }),
  make("disconnect and reconnect this computer", {
    steps: [
      { call: "disconnectLocal" },
      ...signedIn,
      { call: "disconnectLocal" },
      { call: "bindAll" },
      { call: "disconnectLocal" },
      { call: "status" },
      { call: "reconnectLocal" },
      { call: "set", path: ["local", "status", "enabled"], value: true },
      { call: "status" },
    ],
  }),
  make("disconnect: the unbinding fails, and the service refuses", {
    local: local({ rest: { unbind: { seq: [{ throw: { message: "link busy" } }, {}] } } }),
    api: { removeHost: { seq: [{ throw: { status: 500, message: "later" } }, {}] } },
    steps: [...signedIn, { call: "disconnectLocal" }, { call: "disconnectLocal" }, { call: "disconnectLocal" }, { call: "status" }],
  }),
  make("disconnect without a profile id or a server id", {
    local: local({ status: { serverId: "" } }),
    steps: [...signedIn, { call: "disconnectLocal" }],
  }),
  // Each computer answers with the name its pairing has. JavaScript binds one whose answer differs from its pairing again at every look,
  // so two hosts that bind each other never come to rest; this host binds it once (`two_hosts.rs`).
  make("binding: paired computers are bound once and retried when they fail", {
    remote: { ids: ["r1", "r2", "r3"], descriptors: { r1: host("r1"), r2: host("r2", { member: true }), r3: host("r3") }, bind: { r1: { seq: [{ throw: { message: "r1 can't be reached right now." } }, host("r1")] }, r2: host("r2", { member: true }) } },
    api: { proof: { seq: ["t-1", "t-2", { throw: { message: "service busy" } }, "t-4", "t-5", "t-6"] } },
    steps: [...signedIn, { call: "status" }, { call: "bindAll" }, { call: "bindAll" }, { call: "refresh" }, { call: "set", path: ["remote", "descriptors", "r2", "name"], value: "Other" }, { call: "set", path: ["remote", "bind", "r2", "name"], value: "Other" }, { call: "bindAll" }, { call: "bindAll" }, { call: "reopen" }, { call: "status" }],
  }),
  make("binding: a paired computer that is no longer paired, and answers without an identity", {
    remote: { ids: ["gone", "empty"], descriptors: { empty: host("empty") }, bind: { empty: {} } },
    steps: [...signedIn, { call: "bindAll" }, { call: "bindAll" }, { call: "bindRemote", args: ["gone"] }, { call: "bindRemote", args: ["empty"] }],
  }),
  make("binding: this computer is not up yet, and its bind is refused", {
    local: local({ status: { enabled: false, listening: false }, rest: { bind: { seq: [{ throw: { message: "That profile ticket is invalid." } }, { serverId: "server-1", serverKey: "store-key-1", name: "Mac", hosts: ["192.0.2.4:47610", "relay!room@relay.example"] }] } } }),
    steps: [...signedIn, { call: "bindAll" }, { call: "set", path: ["local", "status", "enabled"], value: true }, { call: "set", path: ["local", "status", "listening"], value: true }, { call: "bindAll" }, { call: "bindAll" }, { call: "status" }],
  }),
  make("binding: this computer returns no identity", {
    local: local({ rest: { bind: { serverId: "" } } }),
    steps: [...signedIn, { call: "bindAll" }, { call: "status" }],
  }),
  make("binding runs one at a time", {
    remote: { ids: ["r1"], descriptors: { r1: host("r1") }, bind: {} },
    steps: [...signedIn, { call: "parallel", steps: [{ call: "bindAll" }, { call: "bindAll" }, { call: "bindAll" }] }, { call: "bindAll" }],
  }),
  make("connect to a computer of the profile", {
    api: { home: { profile: { id: "profile-1", name: "Ada" }, hosts: [host("a"), host("b", { member: true })] }, proof: "ticket-9" },
    remote: { ids: [], descriptors: {}, connect: { seq: [{ throw: { message: "The profile computer refused this device." } }, {}] } },
    steps: [
      { call: "connect", args: ["a"] },
      ...signedIn,
      { call: "connect", args: ["a"] },
      { call: "home" },
      { call: "connect", args: ["zzz"] },
      { call: "connect", args: ["a"] },
      { call: "connect", args: ["b"] },
      { call: "connect", args: [5] },
    ],
  }),
  make("connect: two at once share one", {
    api: { home: { profile: { id: "profile-1", name: "Ada" }, hosts: [host("a")] }, proof: "ticket-9" },
    remote: { ids: [], descriptors: {}, connect: {} },
    steps: [...signedIn, { call: "home" }, { call: "parallel", steps: [{ call: "connect", args: ["a"] }, { call: "connect", args: ["a"] }] }, { call: "connect", args: ["a"] }],
  }),
  make("connect without computers to connect to", {
    remote: null,
    api: { home: { profile: { id: "profile-1", name: "Ada" }, hosts: [host("a")] } },
    steps: [...signedIn, { call: "home" }, { call: "connect", args: ["a"] }, { call: "signOut" }],
  }),
  make("without a keychain only the person's choices are kept", {
    protect: false,
    steps: [...signedIn, { call: "optOut" }, { call: "noteLocalLinkSetting", args: [false] }, { call: "markMigrationPrompted" }, { call: "file" }, { call: "reopen" }, { call: "status" }, { call: "file" }],
  }),
  make("a file written without a keychain, opened with one, and the other way round", {
    protect: false,
    steps: [{ call: "start" }, { call: "markMigrationPrompted" }, { call: "file" }, { call: "reopen", protect: true }, { call: "status" }, { call: "file" }, ...signedIn, { call: "reopen", protect: false }, { call: "status" }, { call: "file" }],
  }),
  make("a file that can't be read is left alone", {
    initial: "this is not json",
    steps: [{ call: "status" }, { call: "markMigrationPrompted" }, { call: "file" }],
  }),
  make("a locked file stays untouched and is read with the right key", {
    initial: JSON.stringify({ protected: "locked-with-another-key" }) + "\n",
    steps: [{ call: "status" }, { call: "file" }],
  }),
  make("what a saved file brings back", {
    initial: "SAVED",
    saved: {
      version: 1,
      session: { token: "tok-5", profileId: "p-5", name: "Saved", extra: [1, 2] },
      pending: { id: "att", verifier: "ver", code: "12 34", label: "Old" },
      optedOut: false,
      migrationPrompted: true,
      localLinkDisabled: true,
      localPublished: true,
      localDisconnected: true,
      pendingBindings: ["a", 5, "b"],
      boundHosts: { a: "x" },
    },
    steps: [{ call: "status", args: [{ existing: true }] }, { call: "token" }, { call: "pendingUrl" }, { call: "ensureLocalHost", args: [{ existing: true }] }, { call: "bindAll" }, { call: "signOut" }, { call: "file" }],
  }),
  make("a saved file with odd values", {
    initial: "SAVED",
    saved: { session: [], pending: "x", optedOut: "yes", pendingBindings: "a", boundHosts: [] },
    steps: [{ call: "status", args: [{ existing: true }] }, { call: "token" }],
  }),
  make("a saved file that holds null, a number or a list", {
    initial: "SAVED",
    saved: null,
    steps: [{ call: "status" }, { call: "file" }],
  }),
  make("the account's identity without a profile id uses id", {
    api: { finish: { token: "tok-7", id: "by-id", name: "  ", email: "a@b.c" } },
    steps: [...signedIn, { call: "status" }],
  }),
];
