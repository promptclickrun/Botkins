// Himalaya Mail: mail from any IMAP/SMTP, JMAP or Maildir account, for providers without an API or
// MCP server of their own. Himalaya (https://github.com/pimalaya/himalaya, MIT/Apache-2.0) ships its
// own MCP server (`himalaya mcp`), so each mail account is one stdio tool server of the person who
// added it (Integrations.saveServer with `person` and `app: "himalaya"`).
//
// The program: a pinned release, downloaded once into <data>/tools/himalaya/<version>/ and checked
// against the SHA-256 below before it is unpacked. Nothing from PATH is ever run in its place.
//
// The account: <data>/people/<hash>/himalaya/<server id>.toml (0600) holds the servers and the
// login, never the password. The password is sealed in the vault as the server's environment value
// BOTKINS_MAIL_PASSWORD, and the config reads it with `password.command`, which Himalaya runs
// without a shell: the program prints that one value and exits.
//
// What bots may do is the server's arguments: read only by default; `organize` adds
// --allow-write (flag, move, file, delete, mailbox changes); `send` adds --allow-send.
// The host checks Send permission and applies the chat's approval policy to message_send.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const HIMALAYA_VERSION = "3.0.0";
export const HIMALAYA_APP = "himalaya";
export const PASSWORD_ENV = "BOTKINS_MAIL_PASSWORD";
export const isHimalayaServer = (server) => server?.app === HIMALAYA_APP;
const RELEASE = "https://github.com/pimalaya/himalaya/releases/download/v" + HIMALAYA_VERSION + "/";

/** The release archive of each platform, with its SHA-256 (checked 2026-12-18 against the v3.0.0 release). */
export const HIMALAYA_BUILDS = Object.freeze({
  "darwin-arm64": { file: "himalaya.aarch64-darwin.tgz", sha256: "9668e824c7d518ce0db4f01a10aa2f6a8d6c631b03a4ad20c4aba58f19d85ccb" },
  "darwin-x64": { file: "himalaya.x86_64-darwin.tgz", sha256: "1e25542b573d23072b03cf24869ecf44daad33ed5813f8fd4d6f8ca905e3c882" },
  "linux-x64": { file: "himalaya.x86_64-linux.tgz", sha256: "508514408465f03578b36d2c57e7ad5bbcfd023193931d7524a3a36664a2128b" },
  "linux-arm64": { file: "himalaya.aarch64-linux.tgz", sha256: "2045bb610f8c6829866a5f89f5e0e91606c3612c66533ff93c7eebbf36c1815f" },
  "win32-x64": { file: "himalaya.x86_64-windows.tgz", sha256: "07c8dcd7d5b01788661d3a2cb23aa4d683b14ff737370dad230df1a98480c103" },
});

/** Ready-made settings for common providers. Each needs an app password where the provider asks for one. */
export const MAIL_PROVIDERS = Object.freeze({
  gmail: { name: "Gmail", imap: "imap.gmail.com:993", smtp: "smtp.gmail.com:465", hint: "Use an app password from myaccount.google.com/apppasswords.", aliases: { sent: "[Gmail]/Sent Mail", drafts: "[Gmail]/Drafts", trash: "[Gmail]/Trash" } },
  icloud: { name: "iCloud", imap: "imap.mail.me.com:993", smtp: "smtp.mail.me.com:587", starttls: true, hint: "Use an app-specific password from account.apple.com." },
  fastmail: { name: "Fastmail", imap: "imap.fastmail.com:993", smtp: "smtp.fastmail.com:465", hint: "Use an app password from Fastmail's Privacy & Security settings." },
  yahoo: { name: "Yahoo", imap: "imap.mail.yahoo.com:993", smtp: "smtp.mail.yahoo.com:465", hint: "Use an app password from Yahoo's account security page." },
  posteo: { name: "Posteo", imap: "posteo.de:993", smtp: "posteo.de:465" },
  proton: { name: "Proton Bridge", imap: "127.0.0.1:1143", smtp: "127.0.0.1:1025", plain: true, hint: "Run Proton Bridge and use the password it shows, not your Proton password." },
  other: { name: "Other (IMAP)" },
});

/** The platform key of HIMALAYA_BUILDS for this computer, or null when Himalaya has no build for it. */
export const platformKey = (platform = process.platform, arch = process.arch) => (HIMALAYA_BUILDS[platform + "-" + arch] ? platform + "-" + arch : null);

/** Where the pinned program lives once installed. */
export const himalayaPath = (dataDir, platform = process.platform) => join(dataDir, "tools", "himalaya", HIMALAYA_VERSION, platform === "win32" ? "himalaya.exe" : "himalaya");

/**
 * Makes sure the pinned Himalaya is on this computer and returns its path. Downloads the release
 * archive for this platform, refuses it unless its SHA-256 matches, and unpacks only the program.
 */
export async function installHimalaya(dataDir, { fetch = globalThis.fetch, platform = process.platform, arch = process.arch, extract } = {}) {
  const target = himalayaPath(dataDir, platform);
  if (existsSync(target)) return target;
  const key = platformKey(platform, arch);
  if (!key) throw new Error("Himalaya Mail has no build for this computer (" + platform + " " + arch + ").");
  const build = HIMALAYA_BUILDS[key];
  const response = await fetch(RELEASE + build.file, { redirect: "follow" });
  if (!response.ok) throw new Error("Botkins couldn't download Himalaya " + HIMALAYA_VERSION + " (" + response.status + "). Try again.");
  const bytes = Buffer.from(await response.arrayBuffer());
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== build.sha256) throw new Error("The Himalaya download didn't match its checksum, so Botkins didn't install it.");
  const dir = join(dataDir, "tools", "himalaya", HIMALAYA_VERSION);
  const staging = dir + ".partial-" + process.pid;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true, mode: 0o700 });
  try {
    const name = platform === "win32" ? "himalaya.exe" : "himalaya";
    await (extract ?? extractProgram)(bytes, staging, name);
    if (!existsSync(join(staging, name))) throw new Error("The Himalaya download has no program in it.");
    if (platform !== "win32") chmodSync(join(staging, name), 0o755);
    rmSync(dir, { recursive: true, force: true });
    renameSync(staging, dir);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  return target;
}

/** Unpacks one file of a .tgz into `dir`. */
async function extractProgram(bytes, dir, name) {
  const { x } = await import("tar");
  const archive = join(dir, "release.tgz");
  writeFileSync(archive, bytes, { mode: 0o600 });
  try {
    await x({ file: archive, cwd: dir, filter: (path) => path === name || path === "./" + name, strict: true });
  } finally {
    rmSync(archive, { force: true });
  }
}

const HOST = /^[A-Za-z0-9.-]{1,253}$/;
const EMAIL = /^[^\s@"\\]{1,64}@[A-Za-z0-9.-]{1,253}$/;

/** "host:port" checked, as { host, port }. */
function endpoint(value, fallbackPort, label) {
  const [host, port = String(fallbackPort)] = String(value ?? "").trim().split(":");
  if (!HOST.test(host ?? "") || !/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new Error("Enter the " + label + " server as host:port, such as " + label.toLowerCase() + ".example.com:" + fallbackPort + ".");
  return { host, port: Number(port) };
}

const tomlString = (value) => JSON.stringify(String(value));

/**
 * The account's settings as a person gives them, checked: `provider` (MAIL_PROVIDERS), `email`, and
 * for "other" `imap` and `smtp` as host:port, with `starttls` for SMTP on 587. Returns what the
 * config file is written from. Never takes the password: that goes to the vault.
 */
export function mailSettings(input) {
  const provider = MAIL_PROVIDERS[input?.provider] ? input.provider : null;
  if (!provider) throw new Error("Choose your mail provider.");
  const preset = MAIL_PROVIDERS[provider];
  const email = String(input?.email ?? "").trim();
  if (!EMAIL.test(email)) throw new Error("Enter the email address of the account.");
  const username = String(input?.username ?? "").trim() || email;
  if (username.length > 254 || /[\0\r\n"]/.test(username)) throw new Error("That username can't be used.");
  const imap = endpoint(preset.imap ?? input?.imap, 993, "IMAP");
  const smtp = endpoint(preset.smtp ?? input?.smtp, 465, "SMTP");
  const starttls = preset.starttls ?? (input?.starttls === true || smtp.port === 587);
  return { provider, email, username, imap, smtp, starttls, plain: preset.plain === true, aliases: preset.aliases ?? {} };
}

/** The TOML of one account. The password is read by running the program in `passwordCommand`. */
export function accountToml(settings, passwordCommand) {
  const { email, username, imap, smtp, starttls, plain, aliases } = settings;
  const scheme = (kind, tls) => (plain ? kind + "://" : tls ? kind + "s://" : kind + "://");
  const command = "[" + passwordCommand.map(tomlString).join(", ") + "]";
  const lines = [
    "[accounts.mail]",
    "default = true",
    "email = " + tomlString(email),
    "imap.server = " + tomlString(scheme("imap", true) + imap.host + ":" + imap.port),
    "imap.sasl.plain.username = " + tomlString(username),
    "imap.sasl.plain.password.command = " + command,
    "smtp.server = " + tomlString(scheme("smtp", !starttls) + smtp.host + ":" + smtp.port),
    ...(starttls && !plain ? ["smtp.starttls = true"] : []),
    "smtp.sasl.plain.username = " + tomlString(username),
    "smtp.sasl.plain.password.command = " + command,
    ...Object.entries(aliases).map(([role, name]) => "mailbox.alias." + role + " = " + tomlString(name)),
  ];
  return lines.join("\n") + "\n";
}

/**
 * The program that prints the account's password from its environment, word by word. Himalaya runs
 * a command given as a list without a shell. On Windows it is PowerShell reading the same value.
 */
export function passwordCommand(platform = process.platform) {
  return platform === "win32"
    ? ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", "[Console]::Out.Write($env:" + PASSWORD_ENV + ")"]
    : ["/usr/bin/printenv", PASSWORD_ENV];
}

/** The arguments of an account's server: the config, then what bots may do. */
export function serverArgs(configPath, { organize = false, send = false } = {}) {
  return ["-c", configPath, "mcp", ...(organize ? ["--allow-write"] : []), ...(send ? ["--allow-send"] : [])];
}

/** What an existing account's server lets bots do, read from its arguments. */
export const allowsOf = (args = []) => ({ read: true, organize: args.includes("--allow-write"), send: args.includes("--allow-send") });

/** Where an account's config file goes: in the person's own folder of the data folder. */
export function configPath(dataDir, person, serverId) {
  const who = createHash("sha256").update("person:" + (person || "owner")).digest("hex").slice(0, 32);
  return join(dataDir, "people", who, "himalaya", serverId + ".toml");
}

/** Writes an account's config (0600, in a 0700 folder). */
export function writeAccount(path, toml) {
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  const staged = path + "." + process.pid + ".tmp";
  writeFileSync(staged, toml, { mode: 0o600 });
  renameSync(staged, path);
}

/**
 * Reads back the settings a config was written from, for editing, never a secret: { provider, email,
 * username, imap, smtp, starttls } with servers as host:port. The provider is the preset whose
 * servers match, else "other".
 */
export function readAccount(path) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  return accountFields(text);
}

function accountFields(text) {
  const pick = (key) => text.match(new RegExp("^" + key.replace(/\./g, "\\.") + ' = "([^"]*)"', "m"))?.[1];
  const hostPort = (url) => url?.replace(/^[a-z]+:\/\//, "") ?? null;
  const imap = hostPort(pick("imap.server"));
  const smtp = hostPort(pick("smtp.server"));
  const provider = Object.entries(MAIL_PROVIDERS).find(([, p]) => p.imap && p.imap === imap && p.smtp === smtp)?.[0] ?? "other";
  return { provider, email: pick("email") ?? null, username: pick("imap.sasl.plain.username") ?? null, imap, smtp, starttls: /^smtp\.starttls = true$/m.test(text) };
}

const DUAL_USE = new Set(["message_compose", "message_reply", "message_forward", "message_add"]);

/** Himalaya 3.0.0: openWorldHint also marks draft tools that *can* send, depending on the arguments. */
export function himalayaSendKind(tool, args) {
  if (tool.name === "message_send") return "message";
  if (tool.name === "vacation_set") return "automatic";
  if (DUAL_USE.has(tool.name)) {
    return ["send", "no-save"].some((key) => args && Object.hasOwn(args, key) && args[key] !== false) ? "implicit" : "";
  }
  return tool.annotations?.openWorldHint === true ? "implicit" : "";
}

// Accept an unambiguous subset of RFC 5322 mailboxes so the preview cannot disagree with the SMTP
// envelope. Groups, comments, quoted local parts and duplicate address fields are not reviewable here.
const ATOM = "[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+";
const DNS_LABEL = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?";
const MAILBOX = new RegExp(`^${ATOM}(?:\\.${ATOM})*@${DNS_LABEL}(?:\\.${DNS_LABEL})*$`);
const safeAddress = (value) => typeof value === "string" && value.length <= 254 && value.indexOf("@") <= 64 && MAILBOX.test(value);
const UNSAFE_TEXT = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069\ud800-\udfff]/u;
const MAX_REVIEW = 32_000;
const trimOws = (value) => value.replace(/^[ \t]+|[ \t]+$/g, "");

/** The configured account, not a sender, label or account identifier supplied by tool arguments. */
export function himalayaSendAccount(dataDir, server) {
  if (!isHimalayaServer(server) || server.type !== "stdio" || server.command !== himalayaPath(dataDir) || !/^[0-9a-f-]{36}$/.test(server.id)) return null;
  const path = configPath(dataDir, server.person ?? "shared", server.id);
  const expectedArgs = serverArgs(path, allowsOf(server.args));
  if (server.args?.length !== expectedArgs.length || expectedArgs.some((arg, index) => arg !== server.args[index])) return null;
  try {
    const text = readFileSync(path, "utf8");
    if (!text.startsWith("[accounts.mail]\ndefault = true\nemail = ")) return null;
    const { email, smtp } = accountFields(text);
    if (!safeAddress(email) || !/^[A-Za-z0-9.-]+:\d{1,5}$/.test(smtp ?? "")) return null;
    return { email, smtp, key: createHash("sha256").update(text).digest("hex") };
  } catch {
    return null;
  }
}

/** Snapshot the exact raw message and its filing options. Refuse an envelope the host can't fully show. */
export function himalayaMessageReview(args, organize) {
  const invalid = () => new Error("Use message-raw with one From and explicit To, Cc or Bcc email addresses that can be reviewed.");
  const mail = args?.["message-raw"];
  const parts = typeof mail === "string" ? [mail] : mail;
  if (!Array.isArray(parts) || !parts.length || !Array.from(parts).every((part) => typeof part === "string")) throw invalid();
  if (Object.keys(args).some((key) => !["message-raw", "save", "no-save"].includes(key)) ||
      (args["no-save"] !== undefined && typeof args["no-save"] !== "boolean") ||
      (args.save !== undefined && (!organize || typeof args.save !== "string" || !args.save.trim() || args.save.length > 254 || /[\n\t]/.test(args.save) || UNSAFE_TEXT.test(args.save)))) {
    throw new Error("Those Himalaya Mail send options cannot be reviewed.");
  }
  // Match MessageArg's joining and escape handling. Send one positional so only reviewed message bytes
  // reach the parser, and let Himalaya do the actual decoding and CRLF normalization once.
  const raw = parts.join(" ");
  const message = raw.replaceAll("\\r", "").replaceAll("\\n", "\r\n").replaceAll("\r\n", "\n");
  if (message.length > MAX_REVIEW || UNSAFE_TEXT.test(message)) throw new Error("The entire mail message must be readable in the approval. Use a shorter message without control characters.");
  const end = message.indexOf("\n\n");
  if (end < 0) throw invalid();
  const fields = new Map();
  let field;
  for (const line of message.slice(0, end).split("\n")) {
    if (/^[ \t]/.test(line) && field) {
      if (!trimOws(line)) throw invalid();
      fields.set(field, fields.get(field) + " " + trimOws(line));
      continue;
    }
    const match = /^([A-Za-z0-9][A-Za-z0-9._-]*):([^\n]*)$/.exec(line);
    if (!match) throw invalid();
    field = match[1].toLowerCase();
    if (field.startsWith("resent-") || (fields.has(field) && ["from", "to", "cc", "bcc"].includes(field))) throw invalid();
    fields.set(field, trimOws(match[2]));
  }
  const addresses = (field) => (fields.get(field) || "").split(",").map((item) => {
    const value = trimOws(item);
    const address = /^(?:[A-Za-z0-9 .'-]+ )?<([^<>]+)>$/.exec(value)?.[1] ?? value;
    if (!safeAddress(address)) throw invalid();
    return address;
  });
  if (addresses("from").length !== 1) throw invalid();
  // The policy and the review must see exactly the same envelope, including blind copies.
  const envelope = {};
  const recipients = [];
  for (const field of ["To", "Cc", "Bcc"]) {
    const key = field.toLowerCase();
    if (!fields.get(key)) continue;
    envelope[key] = addresses(key);
    recipients.push(field + ": " + envelope[key].join(", "));
  }
  if (!recipients.length) throw invalid();
  const filing = args.save !== undefined ? "\nSave sent copy to: " + args.save : args["no-save"] ? "\nDo not save a sent copy." : "";
  return { envelope, detail: recipients.join("\n") + filing + "\n\nMessage:\n" + message, args: { ...args, "message-raw": [raw] } };
}
