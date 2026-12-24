// Makes the golden vectors of bk-service: what the real JavaScript modules answer, for each input
// the Rust port is replayed on (tests/golden/*.json). Run it from anywhere:
//
//   /opt/homebrew/opt/node@24/bin/node rust/crates/bk-service/tests/generate.mjs
//
// It imports the modules by relative path and changes nothing outside tests/golden. A case is
// { f: function, in: its arguments, out: { ok } or { error, code? } }.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, symlinkSync, realpathSync, mkdirSync as mk } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const terminal = join(here, "../../../../desktop/desktop/terminal/");
const out = join(here, "golden");
mkdirSync(out, { recursive: true });

const units = await import(terminal + "units.mjs");
const install = await import(terminal + "update-install.mjs");
const reach = await import(terminal + "reach.mjs");
const policy = await import(terminal + "desktop-policy.mjs");
const watchdog = await import(terminal + "host-watchdog.mjs");

/** Runs one function on its arguments and keeps what it answered or why it refused. */
const answer = (fn, ...args) => {
  try {
    const value = fn(...args);
    return { ok: value === undefined ? null : value };
  } catch (error) {
    return { error: String(error?.message ?? error), ...(error?.code && { code: error.code }) };
  }
};
const cases = [];
// A case that names a recipe keeps the name, not the text it made.
const add = (f, input, fn) => {
  const { args, ...rest } = input;
  cases.push({ f, in: input.name !== undefined ? rest : input, out: answer(fn, ...(args ?? [input])) });
};
const save = (name, extra = {}) => {
  const text = JSON.stringify({ ...extra, cases: cases.splice(0) });
  writeFileSync(join(out, name + ".json"), text + "\n");
  console.log(name, text.length);
};

// ── units ────────────────────────────────────────────────────────────────────────────────────
const rust = ["/opt/botkins/current/bin/botkins"];
const odd1 = ["/usr/bin/node", "/srv/my botkins/cli/botkins.mjs"];
const dollar = ["/opt/a $b/100%/botkins", 'q"uote', "back\\slash", "two  spaces", "tab\there", "emoji 😀", "it's"];
const keys = [undefined, { file: "/etc/botkins/host.key" }, { encrypted: "/etc/botkins/host.key.cred" }, { groupFile: "/etc/botkins/host.key" }];
const systems = [];
for (const command of [rust, odd1, dollar]) for (const key of keys) systems.push({ command, dataDir: "/var/lib/botkins", key });
systems.push(
  { command: rust, dataDir: "/var/lib/bot kins", user: "bots", group: "staff", home: "/var/lib/bot kins/home", key: keys[1], allowPaths: ["/srv/my projects", "/srv/a$b%c", '/srv/quo"te', "/srv/plain"], env: {} },
  { command: rust, dataDir: "/var/lib/botkins", key: keys[1], allowPaths: ["/srv/projects", "/srv/my notes"] },
  { command: rust, dataDir: "/var/lib/botkins", key: keys[1], env: { NOTE: "100% $HOME", BOTKINS_DESKTOP: "managed", HOME: "/elsewhere" } },
  { command: rust, dataDir: "/var/lib/botkins", key: keys[3], env: { BOTKINS_KEY_SOURCE: "other", NODE_ENV: "development" } },
  { command: rust, dataDir: "/var/lib/botkins", key: keys[2], user: "a_b-c", group: "a" },
  { command: rust, dataDir: "/var/lib/botkins", key: { file: "" } },
  { command: rust, dataDir: "/var/lib/botkins", home: "/var/lib/botkins/other-home" },
  { command: rust, dataDir: "/var/lib/botkins", user: "x".repeat(32) },
  { command: rust, dataDir: "/var/lib/botkins", user: "x".repeat(33) },
  { command: rust, dataDir: "/var/lib/botkins", user: "Root" },
  { command: rust, dataDir: "/var/lib/botkins", user: "root; rm -rf /" },
  { command: rust, dataDir: "/var/lib/botkins", user: "ok", group: "Bad Group" },
  { command: rust, dataDir: "/var/lib/botkins", user: "9bad" },
  { command: rust, dataDir: "relative" },
  { command: rust, dataDir: "/var/lib/../etc" },
  { command: rust, dataDir: "/var/lib/botkins/.." },
  { command: rust, dataDir: "/var/lib/botkins", allowPaths: ["/srv\nExecStartPre=/bin/sh"] },
  { command: rust, dataDir: "/var/lib/botkins", allowPaths: ["/srv\rx"] },
  { command: rust, dataDir: "/var/lib/botkins", allowPaths: ["/srv/a\u0000b"] },
  { command: ["relative/botkins"], dataDir: "/var/lib/botkins" },
  { command: rust, dataDir: "/var/lib/botkins", key: { file: "key" } },
  { command: rust, dataDir: "/var/lib/botkins", key: { encrypted: "/a/../b" } },
  { command: rust, dataDir: "/var/lib/botkins", allowPaths: [""] },
  { command: rust, dataDir: "/var/lib/botkins", allowPaths: ["/..foo/bar", "/a/b..c"] },
);
for (const options of systems) add("systemUnit", { args: [options] }, units.systemUnit);

const users = [
  { command: rust, dataDir: "/home/sam/.local/share/botkins", keyFile: "/home/sam/.config/botkins/host.key" },
  { command: rust, dataDir: "/data" },
  { command: odd1, dataDir: "/home/a b/.local/share/botkins", keyFile: "/home/a b/.config/botkins/host.key", env: { PATH: '/a:/b c:/d"e:/f$g' } },
  { command: dollar, dataDir: "/data", env: { PATH: "/usr/bin", OPENAI_BASE_URL: "http://localhost:1234", NODE_ENV: "development" } },
  { command: rust, dataDir: "/data", keyFile: "" },
  { command: rust, dataDir: "/data", env: { BOTKINS_DESKTOP: "managed", PATH: "/x:%h" } },
  { command: rust, dataDir: "relative" },
  { command: rust, dataDir: "/data", keyFile: "/a/../b" },
  { command: [], dataDir: "/data" },
];
for (const options of users) add("userUnit", { args: [options] }, units.userUnit);

for (const [command, dataDir] of [[rust, "/var/lib/botkins"], [odd1, "/var/lib/my botkins"], [dollar, "/data/100%"], [rust, "relative"], [["bad"], "/x"], [rust, "/a\nb"]]) add("updateUnits", { args: [{ command, dataDir }] }, ({ command, dataDir }) => units.updateUnits({ command, dataDir }));

const base = "/Users/sam/Library/Application Support/Botkins Terminal";
const agents = [
  { command: rust, dataDir: base, logFile: base + "/logs/launchd.log" },
  { command: ["/usr/local/bin/node", "/Users/sam/b&b/cli/botkins.mjs"], dataDir: base, logFile: base + "/logs/launchd.log", env: { PATH: "/a:/b<c>&d" } },
  { command: rust, dataDir: "/Library/Application Support/Botkins Terminal", logFile: "/Library/Application Support/Botkins Terminal/logs/launchd.log", user: "sam", env: { BOTKINS_KEY_FILE: "/etc/botkins/host.key", HOME: "/Users/sam" } },
  { command: rust, dataDir: base, logFile: base + "/logs/launchd.log", env: { PATH: "/usr/bin", HTTPS_PROXY: "http://proxy.example:3128", "ODD&NAME": "a<b", NODE_ENV: "development" } },
  { command: rust, dataDir: base, logFile: base + "/logs/launchd.log", user: "" },
  { command: ["/x/💥", "a'b\"c"], dataDir: base, logFile: base + "/l.log" },
  { command: rust, dataDir: "relative", logFile: "/x/l.log" },
  { command: rust, dataDir: base, logFile: "l.log" },
];
for (const options of agents) add("launchdJob", { args: [options] }, units.launchdJob);

// Readers: each input is a recipe, a base the writers make and the edits made to it, so that the
// Rust test makes the same text from its own (already checked) writers and the file stays small.
const sha = (text) => createHash("sha256").update(text).digest("hex");
const apply = (text, op) => {
  if (op.r) { const at = text.indexOf(op.r[0]); if (at < 0) throw new Error("no " + op.r[0]); return text.slice(0, at) + op.r[1] + text.slice(at + op.r[0].length); }
  if (op.ra) return text.split(op.ra[0]).join(op.ra[1]);
  if (op.dl !== undefined) return text.split("\n").filter((line) => !line.startsWith(op.dl)).join("\n");
  if (op.rx) { const re = new RegExp(op.rx[0], op.rx[1]); if (!re.test(text)) throw new Error("no " + op.rx[0]); return text.replace(re, () => op.rx[2]); }
  if (op.sfx !== undefined) return text + op.sfx;
  throw new Error("op");
};
const plainOptions = { command: rust, dataDir: "/var/lib/botkins", key: { file: "/etc/botkins/host.key" }, allowPaths: ["/srv/projects"] };
const bases = {
  plain: () => units.systemUnit(plainOptions),
  user: () => units.userUnit(users[0]),
  user2: () => units.userUnit(users[2]),
  job: () => units.launchdJob(agents[0]),
  daemon: () => units.launchdJob(agents[2]),
  proxied: () => units.launchdJob(agents[3]),
  watch: () => units.updateUnits({ command: rust, dataDir: "/var/lib/botkins" })["botkins-update.path"],
  updatejob: () => units.updateUnits({ command: rust, dataDir: "/var/lib/botkins" })["botkins-update.service"],
  encrypted: () => units.systemUnit({ ...plainOptions, key: { encrypted: "/etc/botkins/host.key.cred" } }),
  group: () => units.systemUnit({ ...plainOptions, key: { groupFile: "/etc/botkins/host.key" }, user: "bots", group: "staff", dataDir: "/var/lib/bot kins", home: "/var/lib/bot kins/home", allowPaths: ["/srv/my projects", "/srv/a$b%c", '/srv/quo"te'] }),
  odd: () => units.systemUnit({ ...plainOptions, command: odd1 }),
};
const recipes = {};
const R = (name, base, ...ops) => { recipes[name] = { base, ops }; };
for (const name of Object.keys(bases)) R(name, name);
const insert = (lines, at = "\nExecStart=") => ({ r: [at, "\n" + lines.join("\n") + at] });
R("theirs", "plain", insert(["Environment=HTTPS_PROXY=http://proxy.example:3128", 'Environment="NO_PROXY=localhost, 10.0.0.0/8" EXTRA=1']), { r: ["\nProtectHome=true\n", "\nReadWritePaths=/srv/more\nProtectHome=true\n"] });
R("kept", "plain", insert(['Environment="HTTPS_PROXY=http://proxy.example:3128"', "  Environment = PRICE=a%b RATE=100%%", 'Environment="NOTE=two words" OTHER=x']));
["Environment='HTTPS_PROXY=http://proxy.example:3128'", 'Environment="GREETING=hello\\nworld"', "Environment=HOME_OF=%h", "Environment=", "Environment=NOT_A_SETTING", "Environment=1ST=x", "ReadWritePaths=-/srv/maybe", "ReadWritePaths=+/srv/x", "ReadWritePaths=", "ReadWritePaths=relative/path", "ReadWritePaths=/a/../b", "this is no setting", "ExecStartPre=/bin/true \\", 'Environment=A="unterminated', "X-Note=mine", "[X-Mine]", "Restart = always", "  RestartSec=30", "MemoryMax=1G", "# note", "; note", "Environment=A=b\rc", "Name=a\u2028b", "= nothing", "[", "[]", "[a]b]", "Env-Name = x", "Environment=PRICE=%h/x", "Environment=A=1 B=2", "Environment=A=1 'B=2'", "Environment=A\\=1"].forEach((line, i) => R("odd" + i, "plain", insert([line])));
R("exec2", "plain", { r: ["\nExecStart=", "\nExecStart=/bin/true serve\nExecStart="] });
R("execDash", "plain", { r: ["ExecStart=/opt", "ExecStart=-/opt"] });
R("execOther", "plain", { rx: ["^ExecStart=.*$", "m", "ExecStart=/usr/bin/other"] });
R("execRel", "plain", { rx: ["^ExecStart=.*$", "m", "ExecStart=botkins serve"] });
R("execOne", "plain", { rx: ["^ExecStart=.*$", "m", "ExecStart=serve"] });
R("execDollar", "plain", { rx: ["^ExecStart=.*$", "m", "ExecStart=/opt/a$b/botkins serve"] });
R("credOther", "plain", { r: ["LoadCredential=botkins-key:", "LoadCredential=other-key:"] });
R("credRoot", "plain", { r: ["LoadCredential=botkins-key:/etc/botkins/host.key", "LoadCredential=botkins-key:/"] });
R("rwOther", "plain", { r: ["ReadWritePaths=/var/lib/botkins ", "ReadWritePaths=/elsewhere "] });
R("rwSplit", "plain", { r: ["ReadWritePaths=/var/lib/botkins /srv/projects", "ReadWritePaths=/srv/more /srv/projects /srv/more\nReadWritePaths=/var/lib/botkins /srv/projects"] });
R("groupSet", "plain", { r: ["Group=botkins", "Group=staff"] });
R("noGroup", "plain", { r: ["Group=botkins\n", ""] });
R("keyBoth", "plain", { r: ["LoadCredential=", "LoadCredentialEncrypted="] });
R("keyFileOnly", "plain", { rx: ["^LoadCredential=.*\\n", "m", ""] }, insert(["Environment=BOTKINS_KEY_SOURCE=file", "Environment=BOTKINS_KEY_FILE=/k"]));
R("keyFileNoSource", "plain", { rx: ["^LoadCredential=.*\\n", "m", ""] }, insert(["Environment=BOTKINS_KEY_FILE=/k"]));
for (const name of ["User", "Environment=BOTKINS_DATA_DIR=", "Environment=HOME=", "ReadWritePaths=", "LoadCredential=", "ExecStart="]) R("without " + name, "plain", { dl: name });
R("older", "plain", { r: ["\nProtectClock=true\n", "\n"] });
R("restart30", "plain", { r: ["RestartSec=3", "RestartSec=30"] });
R("nodeDev", "plain", { r: ["NODE_ENV=production", "NODE_ENV=development"] });
R("note", "plain", { r: ["\nProtectClock=true\n", "\n"] }, { rx: ["^# .*\\n", "", "# their own note\n"] });
R("spaced", "plain", { r: ["RestartSec=3", "  RestartSec = 3"] }, { r: ["[Service]", "  [Service]  "] }, { sfx: "; a note\n" });
R("install", "plain", { r: ["\n[Install]", "MemoryMax=1G\n\n[Install]"] });
R("sect", "plain", { r: ["\n[Install]", "\n[X-Mine]\nKey=1\n\n[Install]"] });
R("crlf", "plain", { ra: ["\n", "\r\n"] });
R("empty", "plain", { dl: "" }, { rx: ["^[\\s\\S]*$", "", ""] });
R("garbage", "plain", { rx: ["^[\\s\\S]*$", "", "this is not a unit\nat all"] });
R("userNoData", "plain", { rx: ["^[\\s\\S]*$", "", "[Service]\nExecStart=/x serve\n"] });
R("userEnvOdd", "user", { r: ["\nExecStart=", "\nEnvironment=X='y'\nExecStart="] });
R("userNoServe", "user", { r: [" serve\n", " other\n"] });
const jsub = (a, b) => ({ r: [a, b] });
R("jobEntities", "job", jsub("    <key>NODE_ENV</key>", "    <key>GREETING</key>\n    <string>&quot;hi&quot; &apos;there&apos; &#65;&#x42; a&amp;b &lt;c&gt; &bogus; &#0; &#x110000; &#99999999999999999999;</string>\n    <key>NODE_ENV</key>"));
R("jobComment", "job", jsub("<dict>", "<dict>\n  <!-- mine -->"));
R("jobReal", "job", jsub("  <key>RunAtLoad</key>", "  <key>Nice</key>\n  <real>1.5</real>\n  <key>RunAtLoad</key>"));
R("jobDate", "job", jsub("  <key>RunAtLoad</key>", "  <key>S</key>\n  <date>2026-01-01T00:00:00Z</date>\n  <key>RunAtLoad</key>"));
R("jobCdata", "job", jsub("<string>production</string>", "<string><![CDATA[production]]></string>"));
R("jobAfter", "job", jsub("</plist>", "</plist>\n<dict/>"));
R("jobMore", "job", jsub("</plist>", "<string>more</string>\n</plist>"));
R("jobNice", "job", jsub("  <key>RunAtLoad</key>", "  <key>Nice</key>\n  <integer>5</integer>\n  <key>RunAtLoad</key>"));
R("jobNice2", "job", jsub("  <key>RunAtLoad</key>", "  <key>Nice</key>\n  <integer> 0x10 </integer>\n  <key>X</key>\n  <integer></integer>\n  <key>Y</key>\n  <integer>1e3</integer>\n  <key>Z</key>\n  <integer>x</integer>\n  <key>RunAtLoad</key>"));
R("jobThrottle", "job", jsub("<integer>5</integer>", "<integer>60</integer>"));
R("jobDev", "job", jsub("<string>production</string>", "<string>development</string>"));
R("jobNoThrottle", "job", jsub("  <key>ThrottleInterval</key>\n  <integer>5</integer>\n", ""));
R("jobOther", "job", jsub("<string>serve</string>", "<string>other</string>"));
R("jobNoData", "job", jsub("BOTKINS_DATA_DIR", "OTHER"));
R("jobNoLog", "job", { rx: ["<key>StandardOutPath</key>\\s*<string>[^<]*</string>", "", ""] });
R("jobPlistOnly", "job", { rx: ["^[\\s\\S]*$", "", "<plist><dict></dict></plist>"] });
R("jobMismatch", "job", jsub("<key>Label</key>", "<key>Label</string>"));
R("jobArray", "job", { rx: ["^[\\s\\S]*$", "", "<plist><array><string>a</string></array></plist>"] });
R("jobString", "job", { rx: ["^[\\s\\S]*$", "", "<plist><string>a</string></plist>"] });
R("jobEmptyDict", "job", { rx: ["^[\\s\\S]*$", "", "<dict/>"] });
R("jobUnclosed", "job", { rx: ["^[\\s\\S]*$", "", "<plist><dict><key>a</key>"] });
R("jobEnvString", "job", { rx: ["<key>EnvironmentVariables</key>\\s*<dict>[\\s\\S]*?</dict>\\s*<key>WorkingDirectory", "", "<key>EnvironmentVariables</key>\n  <string>x</string>\n  <key>WorkingDirectory"] });
R("jobEnvArray", "job", { rx: ["<key>EnvironmentVariables</key>\\s*<dict>[\\s\\S]*?</dict>\\s*<key>WorkingDirectory", "", "<key>EnvironmentVariables</key>\n  <array><string>x</string></array>\n  <key>WorkingDirectory"] });
R("jobUserNum", "job", jsub("<key>Label</key>", "<key>UserName</key>\n  <integer>5</integer>\n  <key>Label</key>"));
R("jobArgNum", "job", jsub("<string>serve</string>", "<integer>1</integer>\n    <string>serve</string>"));
R("jobNested", "job", jsub("  <key>RunAtLoad</key>", "  <key>Deep</key>\n  <dict><key>a</key><array><true/><false/><string>x&lt;</string></array></dict>\n  <key>RunAtLoad</key>"));
R("jobDup", "job", jsub("  <key>RunAtLoad</key>", "  <key>Label</key>\n  <string>again</string>\n  <key>RunAtLoad</key>"));
R("jobEnvNum", "job", jsub("    <key>NODE_ENV</key>", "    <key>NUM</key>\n    <integer>5</integer>\n    <key>NODE_ENV</key>"));
const fixtures = join(here, "../../../../desktop/test/fixtures/service-files/");
const files = [];
for (const version of readdirSync(fixtures)) for (const name of readdirSync(join(fixtures, version))) files.push(version + "/" + name);
const build = (name) => {
  if (name.startsWith("fixture:")) return readFileSync(join(fixtures, name.slice(8)), "utf8");
  const { base, ops } = recipes[name];
  return ops.reduce(apply, bases[base]());
};
const isJob = (name) => name.startsWith("job") || ["job", "daemon", "proxied"].includes(name) || name.endsWith(".plist");
const names = [...Object.keys(recipes), ...files.map((file) => "fixture:" + file)];
for (const name of names) {
  const text = build(name);
  if (isJob(name)) {
    add("readLaunchdJob", { name, args: [text] }, units.readLaunchdJob);
    add("odd", { name, kind: "launchd", args: ["launchd", text] }, units.odd);
  } else if (!["watch", "updatejob"].includes(name)) {
    add("readSystemUnit", { name, args: [text] }, units.readSystemUnit);
    add("readUserUnit", { name, args: [text] }, units.readUserUnit);
    add("odd", { name, kind: "systemd", args: ["systemd", text] }, units.odd);
    const stripped = answer(units.withoutOdd, text);
    cases.push({ f: "withoutOdd", in: { name }, out: stripped.ok === text ? { same: true } : { sha: sha(stripped.ok) } });
  }
}
// What a file is made into again, and what is strange in it.
for (const name of names) {
  const text = build(name);
  const launchd = isJob(name);
  const kind = launchd ? "launchd" : "systemd";
  let made;
  try {
    made = launchd ? units.launchdJob(units.readLaunchdJob(text)) : name.startsWith("user") || name.endsWith("user.service") ? units.userUnit(units.readUserUnit(units.withoutOdd(text))) : units.systemUnit(units.readSystemUnit(units.withoutOdd(text)));
  } catch { continue; }
  cases.push({ f: "remade", in: { name, kind }, out: { ok: sha(made) } });
  add("strange", { name, kind, args: [kind, text, made] }, units.strange);
}
for (const [kind, a, b] of [["systemd", "plain", "plain"], ["systemd", "restart30", "plain"], ["systemd", "plain", "install"], ["launchd", "job", "jobThrottle"], ["launchd", "jobThrottle", "job"], ["systemd", "garbage", "plain"], ["launchd", "garbage", "job"], ["launchd", "job", "garbage"]]) {
  const x = build(a), y = build(b);
  cases.push({ f: "strangePair", in: { kind, a, b }, out: answer(units.strange, kind, x, y) });
}
for (const value of ["A=plain", '"B=two words"', '"A=plain"', "D=a$b", "E=a$$b", "F=100%%", '"G=q\\"uote"', '"H=back\\\\slash"', "J=one K=two", "'C=single quoted'", '"I=line\\nbreak"', "L=%n", '"M=a"b', '"N=open', "O=a\\b", "", "   ", '""', '"" a', 'a ""b', "\t a \t", "a\u00a0b", "a\u3000b", "%%%", "%%%%", "100%", 'a="b c" d=e', "/opt/a$$b/botkins serve", "/opt/a$b/botkins serve", '"/opt/a $$b" serve', "$$ $$$$ $", 'plain "two words" "a \\"quote\\" and a \\\\" $$HOME 100%%']) {
  for (const exec of [false, true]) {
    add("sameForm", { args: [value, exec] }, units.sameForm);
    add("unitWords", { args: [value, exec] }, (v, e) => units.unitWords(v, { exec: e }));
  }
}
const written = { systems, users, agents };
writeFileSync(join(out, "units.in.json"), "");
rmSync(join(out, "units.in.json"));
save("units", { recipes });




// ── update-install: records, names, layout, folders, pruning ───────────────────────────────────
import { chmodSync, lstatSync, writeFileSync as put } from "node:fs";
const helper = await import(terminal + "../linux-service/botkins-update-helper.mjs");

const good = { at: "2025-03-04T05:06:07.000Z", from: "1.2.3", to: "1.3.0", ok: true };
const records = [
  good, { ...good, message: "  Service files could not be written.  " }, { ...good, message: "a\u0000b\tc\nd\u007fe" }, { ...good, message: "x".repeat(400) }, { ...good, message: "   " }, { ...good, message: 5 },
  { ...good, ok: false }, { ...good, ok: false, back: true }, { ...good, ok: true, back: true }, { ...good, ok: false, back: "yes" },
  { ...good, at: "2025-03-04T05:06:07Z" }, { ...good, at: "2025-03-04T05:06:07.12Z" }, { ...good, at: "2025-03-04T05:06:07.1234567Z" }, { ...good, at: "2025-03-04T05:06:07.Z" }, { ...good, at: "2025-02-31T05:06:07.000Z" },
  { ...good, at: "2025-04-31T05:06:07.000Z" }, { ...good, at: "2025-13-01T05:06:07.000Z" }, { ...good, at: "2025-00-01T05:06:07.000Z" }, { ...good, at: "2025-01-32T05:06:07.000Z" }, { ...good, at: "2025-01-00T05:06:07.000Z" },
  { ...good, at: "2025-03-04T24:00:00Z" }, { ...good, at: "2025-03-04T24:00:00.000Z" }, { ...good, at: "2025-03-04T24:00:01Z" }, { ...good, at: "2025-03-04T25:00:00Z" }, { ...good, at: "2025-03-04T05:60:00Z" }, { ...good, at: "2025-03-04T05:06:60Z" },
  { ...good, at: "2025-03-04T05:06Z" }, { ...good, at: "2025-03-04T05:06:07:08Z" }, { ...good, at: "2025-03-04t05:06:07Z" }, { ...good, at: "2025-03-04T05:06:07+00:00" }, { ...good, at: "2025-03-04T05:06:07..Z" }, { ...good, at: "2025-03-04T::Z" },
  { ...good, at: "0000-01-01T00:00:00.000Z" }, { ...good, at: "9999-12-31T23:59:59.999Z" }, { ...good, at: "2024-02-29T10:00:00.000Z" }, { ...good, at: "2023-02-29T10:00:00.000Z" }, { ...good, at: "x".repeat(41) }, { ...good, at: 5 }, { ...good, at: undefined },
  { ...good, from: "1.2" }, { ...good, from: "01.2.3" }, { ...good, from: "1.2.3-beta" }, { ...good, from: "1".repeat(10) + ".0.0" }, { ...good, from: "1.2.3".padEnd(33, "0") }, { ...good, to: "x" }, { ...good, to: 1 }, { ...good, ok: "true" }, { ...good, ok: 1 }, { ...good, ok: undefined },
  null, "text", 5, [], {}, { ...good, extra: 1 }, { message: "only" },
];
for (const record of records) add("cleanLastUpdate", { args: [record], record }, install.cleanLastUpdate);

for (const version of ["1.2.3", "0.0.0", "10.20.30", "1.2", "01.2.3", "1.2.3-rc1", "", "1.2.3.4", "v1.2.3", "1.2.x"])
  for (const platform of ["linux", "darwin", "win32", "freebsd"])
    for (const arch of ["x64", "arm64", "ia32"]) {
      add("folderName", { args: [version, platform, arch], version, platform, arch }, install.folderName);
      add("assetName", { args: [version, platform, arch], version, platform, arch }, install.assetName);
    }
for (const platform of ["linux", "darwin", "win32"]) add("systemName", { args: [platform], platform }, install.systemName);

for (const found of [
  { path: "/opt/botkins", uid: 1000, mode: 0o755 }, { path: "/opt/botkins", uid: 0, mode: 0o775 }, { path: "/opt/botkins", uid: 0, mode: 0o777 }, { path: "/opt/my botkins", uid: 1000, mode: 0o755 },
  { path: "/opt/it's", uid: 0, mode: 0o722 }, { path: "/opt/a-b_c.d/e", uid: 5, mode: 0o700 }, { path: "/nowhere", uid: -1, mode: 0 }, { path: "/opt/$x", uid: 0, mode: 0o2775 }, { path: "/opt/ü", uid: 0, mode: 0o022 },
]) for (const root of ["/opt/botkins", "/srv/my botkins"]) add("notRootOwnedWords", { args: [found, root], found, root }, install.notRootOwnedWords);

/** A folder tree from a list of steps; the same steps are made again by the Rust test. */
const tree = (base, ops) => {
  for (const [kind, a, b] of ops) {
    if (kind === "dir") mkdirSync(join(base, a), { recursive: true });
    else if (kind === "file") { mkdirSync(dirname(join(base, a)), { recursive: true }); put(join(base, a), b ?? "x"); }
    else if (kind === "exe") { mkdirSync(dirname(join(base, a)), { recursive: true }); put(join(base, a), "#!/bin/sh\n"); chmodSync(join(base, a), 0o755); }
    else if (kind === "link") { mkdirSync(dirname(join(base, a)), { recursive: true }); symlinkSync(b, join(base, a)); }
  }
};
const FOLDER1 = "botkins-terminal-1.2.3-linux-x64", FOLDER2 = "botkins-terminal-1.3.0-linux-x64", FOLDER3 = "botkins-terminal-1.0.0-macos-arm64";
const layouts = {
  proper: { ops: [["file", "i/" + FOLDER1 + "/bin/botkins"], ["link", "i/current", FOLDER1]], entry: "i/current/bin/botkins" },
  direct: { ops: [["file", "i/" + FOLDER1 + "/bin/botkins"], ["link", "i/current", FOLDER1]], entry: "i/" + FOLDER1 + "/bin/botkins" },
  otherVersion: { ops: [["file", "i/" + FOLDER1 + "/bin/botkins"], ["file", "i/" + FOLDER2 + "/bin/botkins"], ["link", "i/current", FOLDER2]], entry: "i/" + FOLDER1 + "/bin/botkins" },
  absoluteLink: { ops: [["file", "i/" + FOLDER3 + "/bin/botkins"], ["link", "i/current", "@/i/" + FOLDER3]], entry: "i/current/bin/botkins" },
  currentDir: { ops: [["file", "i/" + FOLDER1 + "/bin/botkins"], ["file", "i/current/bin/botkins"]], entry: "i/" + FOLDER1 + "/bin/botkins" },
  badName: { ops: [["file", "i/botkins-1.2.3/bin/botkins"], ["link", "i/current", "botkins-1.2.3"]], entry: "i/current/bin/botkins" },
  noCurrent: { ops: [["file", "i/" + FOLDER1 + "/bin/botkins"]], entry: "i/" + FOLDER1 + "/bin/botkins" },
  noEntry: { ops: [["dir", "i/" + FOLDER1], ["link", "i/current", FOLDER1]], entry: "i/current/bin/botkins" },
  viaLink: { ops: [["file", "i/" + FOLDER1 + "/bin/botkins"], ["link", "i/current", FOLDER1], ["link", "usr/bin/botkins", "@/i/current/bin/botkins"]], entry: "usr/bin/botkins" },
  checkout: { ops: [["file", "src/cli/botkins.mjs"]], entry: "src/cli/botkins.mjs" },
  suffixName: { ops: [["file", "i/" + FOLDER1 + "-x/bin/botkins"], ["link", "i/current", FOLDER1 + "-x"]], entry: "i/current/bin/botkins" },
  longVersion: { ops: [["file", "i/botkins-terminal-123.456.789-linux-arm64/bin/botkins"], ["link", "i/current", "botkins-terminal-123.456.789-linux-arm64"]], entry: "i/current/bin/botkins" },
};
const scratch = () => realpathSync(mkdtempSync(join(tmpdir(), "bk-service-golden-")));
const mark = (base, ops) => ops.map(([k, a, b]) => [k, a, typeof b === "string" ? b.replaceAll("@/", base + "/") : b]);
const relative = (base, value) => JSON.parse(JSON.stringify(value ?? null).replaceAll(base + "/", "").replaceAll(base, "."));
for (const [name, layout] of Object.entries(layouts)) {
  const base = scratch();
  tree(base, mark(base, layout.ops));
  cases.push({ f: "installLayout", in: { name, ops: layout.ops, entry: layout.entry }, out: { ok: relative(base, install.installLayout(join(base, layout.entry))) } });
  rmSync(base, { recursive: true, force: true });
}

const prunes = {
  mixed: { ops: [...[FOLDER1, FOLDER2, FOLDER3, "botkins-terminal-0.9.0-linux-arm64"].map((n) => ["file", "i/" + n + "/bin/botkins"]), ["link", "i/current", FOLDER2], ["file", "i/last-update.json"], ["dir", "i/notes"], ["link", "i/botkins-terminal-0.8.0-linux-x64", FOLDER1], ["file", "i/botkins-terminal-0.7.0-linux-x64"]], keep: [FOLDER2, FOLDER1] },
  keepNone: { ops: [["file", "i/" + FOLDER1 + "/bin/botkins"], ["file", "i/" + FOLDER2 + "/bin/botkins"], ["link", "i/current", FOLDER1]], keep: [] },
  noCurrent: { ops: [["file", "i/" + FOLDER1 + "/bin/botkins"], ["file", "i/" + FOLDER2 + "/bin/botkins"]], keep: [] },
  brokenCurrent: { ops: [["file", "i/" + FOLDER1 + "/bin/botkins"], ["link", "i/current", "gone"]], keep: [] },
  other: { ops: [["file", "i/" + FOLDER1 + "/bin/botkins"], ["file", "i/botkins-terminal-1.2.3-linux-x64.tar.gz"], ["file", "i/Botkins-terminal-1.2.3-linux-x64/x"], ["link", "i/current", FOLDER1]], keep: [FOLDER3] },
};
const listing = (base, dir) => readdirSync(join(base, dir)).sort().map((name) => name + (lstatSync(join(base, dir, name)).isSymbolicLink() ? "@" : lstatSync(join(base, dir, name)).isDirectory() ? "/" : ""));
for (const [name, plan] of Object.entries(prunes)) {
  const base = scratch();
  tree(base, plan.ops);
  const result = await install.pruneVersions(join(base, "i"), plan.keep);
  cases.push({ f: "pruneVersions", in: { name, ops: plan.ops, keep: plan.keep }, out: { ok: { ...result, left: listing(base, "i") } } });
  rmSync(base, { recursive: true, force: true });
}
// The desktop app's own helper prunes by its own names.
const DESKTOP = ["botkins-desktop-1.2.3", "botkins-desktop-1.3.0", "botkins-desktop-1.0.0-arm64", "botkins-desktop-0.9.0"];
for (const [name, plan] of Object.entries({
  mixed: { ops: [...DESKTOP.map((n) => ["file", "i/" + n + "/x"]), ["link", "i/current", DESKTOP[1]], ["file", "i/other"], ["file", "i/botkins-desktop-0.1.0"]], keep: [DESKTOP[1], DESKTOP[0]] },
  noCurrent: { ops: DESKTOP.map((n) => ["file", "i/" + n + "/x"]), keep: [] },
})) {
  const base = scratch();
  tree(base, plan.ops);
  const result = helper.pruneVersions(join(base, "i"), join(base, "i", "current"), plan.keep);
  cases.push({ f: "helperPrune", in: { name, ops: plan.ops, keep: plan.keep }, out: { ok: { removed: result.sort(), left: listing(base, "i") } } });
  rmSync(base, { recursive: true, force: true });
}
save("install");

// ── reach: the launcher, and how a shell finds it ───────────────────────────────────────────────
for (const command of [["/usr/bin/node", "/opt/botkins/cli/botkins.mjs"], ["/opt/botkins/current/bin/botkins", "serve"], ["/opt/my botkins/it's/botkins", "it's"], ["/a b/$c/`d`", "e\"f"]])
  for (const app of [false, true]) cases.push({ f: "launcherText", in: { command, app }, out: { ok: reach.launcherText({ electron: false, node: command[0], cli: command[1], app }) } });
const reaches = {
  found: { ops: [["exe", "a/run/bin/botkins"]], path: ["a/run/bin"] },
  second: { ops: [["exe", "b/run/bin/botkins"]], path: ["x/none", "b/run/bin"] },
  notExecutable: { ops: [["file", "a/run/bin/botkins"]], path: ["a/run/bin"] },
  wrongFolder: { ops: [["exe", "a/bin/botkins"]], path: ["a/bin"] },
  wrongParent: { ops: [["exe", "a/sbin/run/bin/x"], ["exe", "a/lib/bin/botkins"]], path: ["a/lib/bin"] },
  directory: { ops: [["dir", "a/run/bin/botkins"]], path: ["a/run/bin"] },
  empty: { ops: [], path: ["", "a/run/bin"] },
  viaLink: { ops: [["exe", "real/botkins"], ["link", "a/run/bin/botkins", "@/real/botkins"]], path: ["a/run/bin"] },
};
for (const [name, plan] of Object.entries(reaches))
  for (const socket of [undefined, "", "/run/x.sock"]) {
    const base = scratch();
    tree(base, mark(base, plan.ops));
    const env = { PATH: plan.path.map((entry) => (entry ? join(base, entry) : "")).join(":"), ...(socket !== undefined && { BOTKINS_SOCKET: socket }) };
    cases.push({ f: "reach", in: { name, ops: plan.ops, path: plan.path, socket }, out: { ok: { launcher: relative(base, reach.launcherOn(env)), reachable: reach.reachable(env) } } });
    rmSync(base, { recursive: true, force: true });
  }
for (const env of [{}, { BOTKINS_BOT_SHELL: "1" }, { BOTKINS_BOT_SHELL: "0" }, { BOTKINS_LAUNCHED_BY: "app" }, { BOTKINS_LAUNCHED_BY: "x" }])
  cases.push({ f: "flags", in: { env }, out: { ok: { shell: reach.inBotShell(env), app: reach.launchedByApp(env) } } });
save("reach");

// ── desktop-policy ──────────────────────────────────────────────────────────────────────────────
const places = {
  none: {}, azureTerminal: { "/etc/botkins-server/server.env": "A=1\nMODE=terminal\nB=2" }, azureScreen: { "/etc/botkins-server/server.env": "MODE=screen" }, azureOdd: { "/etc/botkins-server/server.env": "XMODE=screen\n MODE=screen\nMODE=other" },
  lockXvfb: { "/tmp/.X99-lock": "  4242\n", "/proc/4242/comm": "Xvfb\n", "/proc/4242/cgroup": "0::/system.slice/botkins.service\n" },
  lockOwn: { "/tmp/.X99-lock": "4242", "/proc/4242/comm": "Xvnc", "/proc/4242/cgroup": "0::/system.slice/bot-display.service/x" },
  lockPersonal: { "/tmp/.X99-lock": "4242", "/proc/4242/comm": "Xvfb", "/proc/4242/cgroup": "0::/user.slice/user-1000.slice/session-2.scope" },
  lockOther: { "/tmp/.X99-lock": "4242", "/proc/4242/comm": "Xorg", "/proc/4242/cgroup": "0::/system.slice/botkins.service" },
  lockBad: { "/tmp/.X99-lock": "abc", "/proc/4242/comm": "Xvfb" },
  lockBotkinsOther: { "/tmp/.X99-lock": "4242", "/proc/4242/comm": "Xtigervnc", "/proc/4242/cgroup": "0::/system.slice/mybotkins.service" },
  lockSuffix: { "/tmp/.X99-lock": "4242", "/proc/4242/comm": "Xvfb", "/proc/4242/cgroup": "0::/system.slice/botkins.service.d/x\n" },
};
const envs = [{}, { BOTKINS_DESKTOP: "managed" }, { BOTKINS_DESKTOP: "off" }, { BOTKINS_DESKTOP: "auto" }, { BOTKINS_DESKTOP: "other" }, { DISPLAY: ":99" }, { DISPLAY: ":99.0" }, { DISPLAY: ":20", XAUTHORITY: "/var/lib/botkins/display/Xauthority" }, { DISPLAY: ":20", XAUTHORITY: "/x" },
  { DISPLAY: "host:0" }, { DISPLAY: ":0" }, { WAYLAND_DISPLAY: "wayland-0" }, { XDG_SESSION_TYPE: "wayland" }, { XDG_SESSION_TYPE: "x11" }, { XDG_SESSION_TYPE: "tty" }, { DISPLAY: "" }, { BOTKINS_DESKTOP: "" }, { DISPLAY: ":99", WAYLAND_DISPLAY: "w" }, { DISPLAY: ":7" }];
for (const [fileName, held] of Object.entries(places))
  for (const env of envs)
    for (const trial of [false, true]) cases.push({ f: "wantsManagedDesktop", in: { files: fileName, env, trial }, out: { ok: policy.wantsManagedDesktop(env, trial, (path) => held[path] ?? "") } });
save("policy", { files: places });

// ── host-watchdog: the beat counter ─────────────────────────────────────────────────────────────
for (const [limit, beats] of [[3, [1, 1, 1, 1]], [3, [1, 2, 2, 2, 2, 3, 3]], [12, Array(14).fill(5)], [1, [0, 0]], [2, [-1, -1, -1]], [2, [1, 2, 3]], [2, [0, 0, 1, 1, 1]]]) {
  const hung = watchdog.missedBeats(limit);
  cases.push({ f: "missedBeats", in: { limit, beats }, out: { ok: beats.map((beat) => hung(beat)) } });
}
save("misc");
