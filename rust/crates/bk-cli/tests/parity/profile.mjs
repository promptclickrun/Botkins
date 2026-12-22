// `botkins profile …`
const profile = { id: "p1", name: "Ann\u001b[2J", avatar: "data:x", createdAt: 1700000000000, email: "ann@example.com" };
const computer = { serverId: "s1", name: "Studio\u0007", online: true, current: true, hostRole: "host", role: "owner" };
const signedIn = { signedIn: true, profile, devices: [{ id: "d1", name: "Phone", kind: "phone", current: false, approved: true, revokedAt: null }], hosts: [computer, { serverId: "s2", name: "", online: false }], pending: null, syncedAt: 1700000000000 };
const status = (answer) => ({ "profile.status": answer });
const any = { ok: true, status: signedIn, profile, hosts: [computer], signedIn: true };
const commands = [
  ["status"], ["start"], ["finish"], ["refresh"], ["update"], ["disconnect"], ["reconnect"], ["delete"], ["sign-out"], ["opt-out"],
  ["devices", "approve"], ["devices", "revoke"], ["picture", "set"], ["picture", "clear"], ["computers", "list"], ["computers", "connect"],
];
const methods = ["profile.status", "profile.start", "profile.finish", "profile.refresh", "profile.update", "profile.disconnect", "profile.reconnect", "profile.deleteAccount", "profile.signOut", "profile.optOut", "profile.approve", "profile.revoke", "profile.picture", "profile.connect"];
const everything = (answer) => Object.fromEntries(methods.map((method) => [method, answer]));
export default [
  { name: "profile status signed in", argv: ["profile", "status"], replies: status(signedIn) },
  { name: "profile status signed in json", argv: ["profile", "status", "--json"], replies: status(signedIn) },
  { name: "profile status signed out", argv: ["profile", "status"], replies: status({ signedIn: false }) },
  { name: "profile status opted out", argv: ["profile", "status"], replies: status({ signedIn: false, optedOut: true }) },
  { name: "profile status empty", argv: ["profile", "status"], replies: status({}) },
  { name: "profile status refused", argv: ["profile", "status"], replies: status({ $error: { message: "No.", code: "DENIED" } }) },
  { name: "profile status stopped", argv: ["profile", "status"], noServer: true },
  ...commands.flatMap((path) => {
    const argv = ["profile", ...path];
    return [[], ["a"], ["a", "b"]].flatMap((extra) => [
      { name: "profile " + path.join(" ") + " " + extra.length, argv: [...argv, ...extra], replies: everything(any) },
      { name: "profile " + path.join(" ") + " " + extra.length + " empty", argv: [...argv, ...extra], stdin: "secret\n", replies: everything({}) },
      { name: "profile " + path.join(" ") + " " + extra.length + " yes", argv: [...argv, ...extra, "--yes"], stdin: "secret\n", replies: everything(any) },
      { name: "profile " + path.join(" ") + " " + extra.length + " refused", argv: [...argv, ...extra, "--yes", "--json"], stdin: "secret\n", replies: everything({ $error: { message: "Not now.", code: "DENIED" } }) },
    ]);
  }),
  { name: "profile start label", argv: ["profile", "start", "--label", "Work"], replies: { "profile.start": { code: "AB-CD", url: "https://x.example/c", expiresAt: 1900000000000 } } },
  { name: "profile start answer", argv: ["profile", "start"], replies: { "profile.start": { userCode: "AB-CD\u001b[2J", verificationUri: "https://x.example/c" } } },
  { name: "profile update name", argv: ["profile", "update", "--name", "Ann\u001b[2J", "--avatar", "🐸"], replies: { "profile.update": { profile: { name: "Ann" } } } },
  { name: "profile update bare", argv: ["profile", "update", "--name", "Bo"], replies: { "profile.update": {} } },
  { name: "profile computers list none", argv: ["profile", "computers", "list"], replies: { "profile.status": { hosts: [] } } },
  { name: "profile computers connect named", argv: ["profile", "computers", "connect", "s1"], replies: { "profile.connect": { name: "Studio\u0007" } } },
  { name: "profile picture set missing", argv: ["profile", "picture", "set", "nowhere.png"] },
  { name: "profile picture set png", argv: ["profile", "picture", "set", "p.png"], files: { "p.png": "\u0089PNG\r\n\u001a\n0000" }, replies: { "profile.picture": {} } },
  { name: "profile picture set jpg", argv: ["profile", "picture", "set", "p.jpg"], files: { "p.jpg": "hello" }, replies: { "profile.picture": {} } },
  { name: "profile picture set txt", argv: ["profile", "picture", "set", "p.txt"], files: { "p.txt": "hello" } },
  { name: "profile picture set folder", argv: ["profile", "picture", "set", "d"] },
  ...commands.map((path) => ({ name: "profile " + path.join(" ") + " null", argv: ["profile", ...path, "x", "--json"], stdin: "secret\n", replies: everything(null) })),
  ...commands.map((path) => ({ name: "profile " + path.join(" ") + " piped", argv: ["profile", ...path], stdin: "  token-123  \n", replies: everything(any) })),
];
