// `botkins hosts …`
const dirty = "\u001b[2J\u0007";
const view = { unified: false, unifiedEnabled: false, localName: "Mini" + dirty, hosts: [{ id: "h1", name: "Studio" + dirty, current: true, state: "online", included: true, bots: 3, requests: 2 }, { id: "h2", name: "Desk", state: "", included: false, bots: 0, requests: 0 }, { id: "h3" }], synced: true };
const calls = { list: "hosts.status", unified: "hosts.unified", include: "hosts.include", rename: "hosts.rename", focus: "hosts.focus" };
const good = { list: [], unified: ["on"], include: ["h1", "off"], rename: ["local", "Studio server"], focus: ["local"] };
const refusal = { $error: { message: "Not paired.", code: "NOT_FOUND" } };
export default [
  ...Object.entries(calls).flatMap(([word, method]) => {
    const argv = ["hosts", word, ...good[word]];
    return [
      { name: "hosts " + word, argv, replies: { [method]: view } },
      { name: "hosts " + word + " json", argv: [...argv, "--json"], replies: { [method]: view } },
      { name: "hosts " + word + " unified", argv, replies: { [method]: { unified: true, hosts: [], synced: false } } },
      { name: "hosts " + word + " enabled", argv, replies: { [method]: { unifiedEnabled: true, hosts: [] } } },
      { name: "hosts " + word + " using", argv, replies: { [method]: { using: { name: "Desk" + dirty }, hosts: [] } } },
      { name: "hosts " + word + " empty", argv, replies: { [method]: {} } },
      { name: "hosts " + word + " null", argv, replies: { [method]: null } },
      { name: "hosts " + word + " refused", argv, replies: { [method]: refusal } },
      { name: "hosts " + word + " stopped", argv, noServer: true },
    ];
  }),
  { name: "hosts unified none", argv: ["hosts", "unified"] },
  { name: "hosts unified maybe", argv: ["hosts", "unified", "maybe"] },
  { name: "hosts unified spaced", argv: ["hosts", "unified", " NO "], replies: { "hosts.unified": view } },
  { name: "hosts include one", argv: ["hosts", "include", "h1"] },
  { name: "hosts include maybe", argv: ["hosts", "include", "h1", "maybe"] },
  { name: "hosts rename one", argv: ["hosts", "rename", "h1"] },
  { name: "hosts focus none", argv: ["hosts", "focus"] },
  { name: "hosts bare", argv: ["hosts"] },
];
