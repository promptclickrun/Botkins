#!NODE
const fs = require("node:fs");
const [command, sub] = process.argv.slice(2);
const env = process.env;
const session = env.PROTON_PASS_SESSION_DIR?.startsWith(@DIR@) ? env.PROTON_PASS_SESSION_DIR : undefined;
const mode = @MODE@;
fs.appendFileSync(@CALLS@, JSON.stringify({argv: process.argv.slice(2),
  kind: env.PROTON_PASS_PERSONAL_ACCESS_TOKEN ? "agent" : session ? "private" : "legacy",
  reason: env.PROTON_PASS_AGENT_REASON, dir: session}) + "\n");
const print = (value) => console.log(JSON.stringify(value));
const fail = (message) => { console.error(message); process.exit(1); };
if (command === "login" && env.PROTON_PASS_PERSONAL_ACCESS_TOKEN) {
  if (env.PROTON_PASS_PERSONAL_ACCESS_TOKEN !== @TOKEN@) fail("invalid token");
  fs.writeFileSync(session + "/authed", "yes");
} else if (command === "login") {
  console.log(@URL@);
  if (mode === "offline") fail("Network is unreachable");
  if (mode === "plan") fail("This account requires a paid plan");
  if (mode === "hang") setInterval(() => {}, 1000);
  if (mode === "password") {
    for (let i = 0; i < 3; i++) {
      const supplied = fs.readFileSync(env.PROTON_PASS_EXTRA_PASSWORD_FILE, "utf8");
      if (supplied === @PASSWORD@) process.exit(0);
      console.error("incorrect extra password " + supplied);
    }
    fail("Wrong extra password");
  }
} else if (command === "--version") console.log("pass-cli 2.7.1");
else if (command === "info") console.log("- Email: example@proton.me");
else if (command === "vault" && sub === "create") fs.writeFileSync(session + "/new-vault", "");
else if (command === "vault" && sub === "list") {
  let vaults = [{share_id: "shared", vault_id: "v1", name: "Shared"}, {share_id: "private", vault_id: "v2", name: "Private"}];
  if (session && fs.existsSync(session + "/new-vault")) vaults.push({share_id: "dedicated", vault_id: "v3", name: "Botkins"});
  if (session && fs.existsSync(session + "/authed")) {
    vaults = [{share_id: "agent-share", vault_id: "v1", name: "Shared"}];
    if (mode === "dedicated") vaults.unshift({share_id: "agent-dedicated", vault_id: "v3", name: "Botkins"});
    if (mode === "wrong") vaults[0].vault_id = "v2";
    if (mode === "extra") vaults.push({share_id: "agent-private", vault_id: "v2", name: "Private"});
    if (mode === "missing") vaults = [];
  }
  print({vaults});
} else if (command === "agent" && sub === "create") {
  print({token: "PROTON_PASS_PERSONAL_ACCESS_TOKEN=" + @TOKEN@, instruction: "Not for display"});
} else if (command === "item") {
  if (session && !process.argv.includes("--share-id=agent-share") && !process.argv[4]?.startsWith("pass://agent-share/")) fail("wrong share for this session");
  if (session && !fs.existsSync(session + "/authed")) fail("requires an authenticated client");
  if (session && mode === "retry" && !fs.existsSync(@RETRY@)) {
    fs.writeFileSync(@RETRY@, "");
    fail("requires an authenticated client");
  }
  if (sub === "list") print({items: [{item_id: "item", title: "Example", content: {content: {Login: {username: "", email: "member@example.com", urls: ["https://example.com/login"]}}}}]});
  else if (process.argv[4]?.endsWith("/totp?totp=code")) console.log("123456");
  else if (process.argv.some(arg => arg.startsWith("--field="))) {
    console.log("linked-value");
  } else if (process.argv[4]?.startsWith("pass://")) print("linked-value");
  else print({title:"Example", login:{password:"linked-value", totp:"fixture"}});
} else if (command === "logout" && !process.argv.includes("--force")) fail("try --force");
