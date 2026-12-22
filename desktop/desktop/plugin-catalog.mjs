/*
 * Marketplace and plugin materialization for the desktop host.
 *
 * This module is deliberately a file reader.  It never imports a plugin,
 * starts a command, or evaluates a manifest.  A reviewed plugin is an
 * immutable set of bytes identified by its SHA-256 revision; callers can
 * hand that revision to materialize() after the user has approved it.
 *
 * What a plugin starts (its tools and hooks) is not read here. The
 * description comes from pluginStarts (plugin-reading.mjs), which is the
 * call the runtime starts things from, so the two cannot say different
 * things.
 */
import {
  createHash,
  randomUUID,
} from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { configFile, declaredPath, dependencyFolder, describeStarts, filesReader, handedOn, lspNames, pluginStarts, startWarnings, STARTS } from "./plugin-reading.mjs";
import { parseTemplateFile, templateFields } from "./templates.mjs";
import { v2Entries } from "./catalog-v2.mjs";
import { bundledTemplates, contractOf, FIRST_PARTY_MARKETPLACE } from "./agent-templates-first-party.mjs";

/** The templates that come with the app (desktop/agent-templates-first-party.mjs), checked as an imported template is. */
const BUNDLED = bundledTemplates().map((entry) => ({ ...entry, template: { ...templateFields({ ...entry.template, instructions: entry.instructions }) } }));
/** A bundled template as a client lists it: a marketplace listing with the template contract's fields. */
function bundledListing(entry) {
  return {
    ...agentListing({ name: entry.name, category: entry.category, author: "Botkins", ...(entry.keywords && { keywords: entry.keywords }), template: entry.template }, FIRST_PARTY_MARKETPLACE),
    ...contractOf(entry),
    ...(entry.starter && { starter: true }),
  };
}

export const PLUGIN_CATALOG_VERSION = "plugins-v1";
export const MARKETPLACE_CACHE_TTL = 60 * 60 * 1000;
/**
 * A person can ask for the catalogs again before the hour is up ("market-refresh-v1": the
 * Marketplace's refresh button, a phone's pull down). A marketplace read this recently is not read again.
 */
export const MARKET_REFRESH = "market-refresh-v1";
export const MARKETPLACE_REFRESH_FLOOR = 15 * 1000;
export const MAX_PLUGIN_FILES = 1000;
export const MAX_PLUGIN_BYTES = 50 * 1024 * 1024;

/**
 * Agent templates in a marketplace ("agent-templates-v1"; the contract is the phone's
 * docs/agent-templates.md). A catalog lists them under `agents`, beside `plugins`; each names a bot
 * template file in the same repository or folder, the file "Export template…" writes. The files are
 * read when someone browses templates, at most once for each read of the catalog (an hour), and
 * only read: a template becomes a bot only when a person creates it in Create a bot.
 */
export const AGENT_TEMPLATES = "agent-templates-v1";
export const MAX_AGENT_TEMPLATES = 200;
export const MAX_AGENT_FILE = 256 * 1024;
const AGENT_FETCH_CONCURRENCY = 24;
/** The category words a catalog may use, with the words shown. Another word is shown as Other. */
export const AGENT_CATEGORIES = Object.freeze({
  writing: "Writing",
  research: "Research",
  productivity: "Productivity",
  work: "Work",
  dev: "Development",
  learning: "Learning",
  health: "Health",
  finance: "Finance",
  home: "Home",
  media: "Media",
  life: "Life",
  other: "Other",
});

const BUILT_INS = [
  {
    id: "botkins",
    name: "Botkins",
    source: "promptclickrun/botkins-marketplace",
    builtIn: true,
  },
  {
    id: "awesome-copilot",
    name: "GitHub",
    source: "github/awesome-copilot",
    builtIn: true,
  },
  {
    id: "copilot-plugins",
    name: "Copilot plugins",
    source: "github/copilot-plugins",
    builtIn: true,
  },
  {
    id: "claude-plugins-official",
    name: "Claude",
    source: "anthropics/claude-plugins-official",
    builtIn: true,
  },
  {
    id: "openai-curated",
    name: "Codex",
    source: "openai/plugins",
    builtIn: true,
  },
];

const MARKETPLACE_PATHS = [
  ".github/plugin/marketplace.json",
  ".plugin/marketplace.json",
  ".claude-plugin/marketplace.json",
  ".agents/plugins/marketplace.json",
  "marketplace.json",
];
const SUPPORTED_EXTENSIONS = new Set(["com.github.awesome-copilot"]);

function fail(message) {
  throw new Error(message);
}

function assertString(value, what, max = 300) {
  if (typeof value !== "string" || !value.trim() || value.includes("\0") || value.length > max)
    fail(`${what} must be a non-empty string of at most ${max} characters.`);
  return value.trim();
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function hashFiles(files) {
  const hash = createHash("sha256");
  for (const name of [...files.keys()].sort()) {
    const entry = files.get(name);
    const nameBytes = Buffer.from(name, "utf8");
    const nameLength = Buffer.allocUnsafe(4);
    nameLength.writeUInt32BE(nameBytes.length);
    hash.update(nameLength);
    hash.update(nameBytes);
    const mode = Buffer.allocUnsafe(4);
    mode.writeUInt32BE((entry.mode || 0) & 0o111 ? 1 : 0);
    hash.update(mode);
    const byteLength = Buffer.allocUnsafe(8);
    byteLength.writeBigUInt64BE(BigInt(entry.bytes.length));
    hash.update(byteLength);
    hash.update(entry.bytes);
  }
  return hash.digest("hex");
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function json(bytes, name) {
  try {
    return JSON.parse(Buffer.isBuffer(bytes) ? bytes.toString("utf8") : String(bytes));
  } catch (error) {
    fail(`Invalid JSON in ${name}: ${error.message}`);
  }
}

function safeRelativePath(input, what = "path") {
  if (typeof input !== "string" || !input || input.includes("\0") || input.includes("\\"))
    fail(`${what} is not a safe relative path.`);
  const value = input.replace(/^\.\//, "");
  if (value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value)) fail(`${what} must be relative.`);
  const parts = value.split("/");
  if (parts.some((part) => part === "..")) fail(`${what} may not escape its source folder.`);
  const normalized = normalize(value).replaceAll(sep, "/");
  if (!normalized || normalized === "." || normalized.startsWith("../") || normalized.includes("/../"))
    fail(`${what} is not a safe relative path.`);
  return normalized;
}

function safeId(input) {
  return String(input).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 160) || "plugin";
}

function isHttpsUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}

function isGithubRepo(value) {
  return typeof value === "string" && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value);
}

function githubRawUrl(repo, ref, path) {
  const [owner, name] = repo.split("/");
  return `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/${encodeURIComponent(ref)}/${path.split("/").map(encodeURIComponent).join("/")}`;
}

function githubApiTreeUrl(repo, ref) {
  const [owner, name] = repo.split("/");
  return `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/git/trees/${encodeURIComponent(ref)}?recursive=1`;
}

function githubApiCommitUrl(repo, ref) {
  const [owner, name] = repo.split("/");
  return `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/commits/${encodeURIComponent(ref)}`;
}

function githubRefFromUrl(url) {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:") fail("GitHub sources must use HTTPS.");
  if (parsed.hostname === "raw.githubusercontent.com") {
    const parts = parsed.pathname.split("/").filter(Boolean);
    if (parts.length < 4) fail("The GitHub raw URL is incomplete.");
    return {
      repo: `${parts[0]}/${parts[1]}`,
      ref: parts[2],
      path: parts.slice(3).join("/"),
    };
  }
  if (parsed.hostname !== "github.com") return null;
  const parts = parsed.pathname.split("/").filter(Boolean);
  if (parts.length < 2) fail("The GitHub URL is incomplete.");
  const repo = `${parts[0]}/${parts[1]}`;
  if (parts[2] === "blob" || parts[2] === "tree") {
    if (!parts[3]) fail("The GitHub URL has no ref.");
    return { repo, ref: parts[3], path: parts.slice(4).join("/") };
  }
  return { repo, ref: "HEAD", path: "" };
}



/**
 * Every regular file below a folder: Map of path → { bytes, mode }. A link is refused. A `.git`
 * entry is skipped by default (right for a source folder a person works in); with
 * `{ git: "refuse" }` it is an error, for an installed copy, where nothing may be named `.git`.
 */
function readLocalFiles(root, { git = "skip" } = {}) {
  const realRoot = realpathSync(root);
  const files = new Map();
  let total = 0;
  const visit = (current, prefix = "") => {
    const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      // In a copy, a disk that takes ".GIT" for ".git" would give git that entry too.
      if (git === "refuse" && entry.name.toLowerCase() === ".git") fail(`Plugin copy contains a .git entry: ${join(prefix, entry.name)}`);
      if (entry.name === ".git") continue;
      const path = join(current, entry.name);
      const info = lstatSync(path);
      if (info.isSymbolicLink()) fail(`Plugin source contains a symlink: ${join(prefix, entry.name)}`);
      const name = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (info.isDirectory()) visit(path, name);
      else if (info.isFile()) {
        if (files.size >= MAX_PLUGIN_FILES) fail(`Plugin has more than ${MAX_PLUGIN_FILES} files.`);
        total += info.size;
        if (total > MAX_PLUGIN_BYTES) fail(`Plugin is larger than ${MAX_PLUGIN_BYTES} bytes.`);
        files.set(name, { bytes: readFileSync(path), mode: info.mode & 0o777 });
      }
    }
  };
  visit(realRoot);
  return { root: realRoot, files };
}

function readLocalFile(root, name) {
  const realRoot = realpathSync(root);
  if (realRoot !== root) fail("Marketplace source contains a symlink.");
  const safe = safeRelativePath(name, "marketplace path");
  let current = realRoot;
  for (const part of safe.split("/")) {
    current = join(current, part);
    const info = lstatSync(current);
    if (info.isSymbolicLink()) fail(`Marketplace source contains a symlink: ${safe}`);
    if (part !== safe.split("/").at(-1) && !info.isDirectory()) fail(`Marketplace path is not a file: ${safe}`);
    if (part === safe.split("/").at(-1)) {
      if (!info.isFile()) fail(`Marketplace path is not a regular file: ${safe}`);
      if (info.size > MAX_PLUGIN_BYTES) fail(`Marketplace file is larger than ${MAX_PLUGIN_BYTES} bytes.`);
    }
  }
  return { name: safe, bytes: readFileSync(current) };
}

function assertNoSymlinkPath(path, stopAt = undefined) {
  let current = resolve(path);
  const boundary = stopAt ? resolve(stopAt) : undefined;
  while (true) {
    if (existsSync(current) && lstatSync(current).isSymbolicLink()) fail(`Host-owned plugin path contains a symlink: ${current}`);
    if (boundary && current === boundary) break;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

function collectFiles(files, directory) {
  const prefix = `${directory}/`;
  return [...files.keys()].filter((name) => name.startsWith(prefix)).sort();
}

function readableKey(key) {
  return String(key)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function looksSecret(key) {
  return /(?:KEY|TOKEN|SECRET|PASSWORD|AUTH)/i.test(key);
}

function fieldsFromManifest(userConfig) {
  const result = new Map();
  if (!userConfig) return result;
  const values = Array.isArray(userConfig)
    ? userConfig.map((entry) => [entry?.key ?? entry?.name, entry])
    : Object.entries(userConfig).map(([key, value]) => [key, value]);
  for (const [key, raw] of values) {
    if (typeof key !== "string" || !key) continue;
    const value = raw && typeof raw === "object" ? raw : {};
    const secret = Boolean(value.sensitive ?? value.secret) || looksSecret(key);
    result.set(key, {
      key,
      label: String(value.title ?? value.label ?? readableKey(key)),
      ...(value.description ? { description: String(value.description) } : {}),
      secret,
      required: Boolean(value.required),
      ...(!secret && value.default !== undefined ? { default: String(value.default) } : {}),
    });
  }
  return result;
}

function normalizeAuthor(author) {
  if (typeof author === "string") return author;
  if (author && typeof author === "object") return author.name || author.login || undefined;
  return undefined;
}

function normalizeMetadata(entry) {
  const metadata = {};
  // A value of another type is left out: one odd entry must not break the whole list.
  for (const key of ["description", "version", "license"]) if (["string", "number"].includes(typeof entry[key])) metadata[key] = String(entry[key]);
  const author = normalizeAuthor(entry.author);
  if (author && typeof author === "string") metadata.author = author;
  for (const key of ["homepage", "repository"]) if (isHttpsUrl(entry[key])) metadata[key] = entry[key];
  if (Array.isArray(entry.keywords)) metadata.keywords = entry.keywords.filter((k) => ["string", "number"].includes(typeof k)).map(String).slice(0, 100);
  return metadata;
}

/**
 * A plugin's name, or null. A name is one word of letters, digits, dots, dashes and underscores, with
 * a letter or a digit first. The id (`name@marketplace`) is printed inside commands that a person or an
 * agent is told to run; a name with a space, a quote, a semicolon, a `$` or a leading dash would be more
 * than a name once it is pasted into a shell. The text is trimmed first, as the manifest's name always was.
 */
function pluginName(value) {
  if (typeof value !== "string") return null;
  const name = value.trim();
  return name.length >= 1 && name.length <= 200 && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) ? name : null;
}

const NAME_REFUSED = "This plugin's name is not one word of letters, digits, dots, dashes and underscores, so Botkins does not install it.";

function listingFromEntry(entry, marketplace) {
  if (!entry || typeof entry !== "object") return null;
  const name = pluginName(entry.name);
  if (!name || !entry.source) return null;
  // A source Botkins can't read (another Git host, a command to run) would only fail at its review.
  if (typeof entry.source === "object" && entry.source.source !== "local" && !sourceRepo(entry.source)) return null;
  return {
    id: `${name}@${marketplace.id}`,
    name,
    marketplace: marketplace.id,
    ...normalizeMetadata(entry),
  };
}

/**
 * Codex's catalog names its plugins and nothing more: what each one is stands in its manifest. An
 * entry with no description, in the catalog's own repository, gets the manifest's. One that can't be
 * read keeps its bare name; `complete` is false when a later try may do better (a timeout, a rate limit).
 */
async function describeEntries(entries, catalogSource) {
  if (catalogSource.type !== "github") return { entries, complete: true };
  let complete = true;
  const out = [...entries];
  const bare = entries.flatMap((entry, i) => {
    if (!entry || typeof entry !== "object" || entry.description || entry.source?.source !== "local") return [];
    try {
      return [{ i, path: normalizeGithubSource(entry.source, catalogSource).path }];
    } catch {
      return [];
    }
  }).slice(0, 200);
  const read = async () => {
    for (let next = bare.pop(); next; next = bare.pop()) {
      const url = githubRawUrl(catalogSource.repo, catalogSource.ref, `${next.path}/.codex-plugin/plugin.json`);
      let bytes;
      try {
        bytes = await fetchBytes(url, { json: true, limit: MAX_AGENT_FILE });
      } catch (error) {
        if (error.status !== 404 && !error.tooLarge) complete = false;
        continue;
      }
      let manifest;
      try {
        manifest = json(bytes, url);
      } catch {
        continue;
      }
      if (typeof manifest?.description !== "string") continue;
      const author = normalizeAuthor(manifest.author);
      const keywords = Array.isArray(manifest.keywords) ? manifest.keywords.filter((k) => typeof k === "string" && k.trim()).map((k) => k.trim().slice(0, 40)).slice(0, 12) : [];
      out[next.i] = { ...out[next.i], description: manifest.description.slice(0, 1000), ...(keywords.length && { keywords }), ...(typeof author === "string" && { author: author.slice(0, 80) }) };
    }
  };
  await Promise.all(Array.from({ length: 8 }, read));
  return { entries: out, complete };
}

/** A catalog's agent entry, cut to what is shown and where its file is, or null when it isn't one. */
function agentEntry(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const name = typeof entry.name === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(entry.name) ? entry.name : null;
  const source = typeof entry.source === "string" ? entry.source.replace(/^\.\//, "") : "";
  if (!name || !/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\.json$/.test(source) || source.split("/").some((part) => part === ".." || part === ".")) return null;
  const word = typeof entry.category === "string" ? entry.category.trim().toLowerCase() : "";
  const author = normalizeAuthor(entry.author);
  const keywords = Array.isArray(entry.keywords) ? entry.keywords.filter((k) => typeof k === "string" && k.trim()).map((k) => k.trim().slice(0, 40)).slice(0, 12) : [];
  return {
    name,
    source,
    ...(word && { category: Object.hasOwn(AGENT_CATEGORIES, word) ? word : "other" }),
    ...(typeof entry.version === "string" && entry.version.trim() && { version: entry.version.trim().slice(0, 40) }),
    ...(typeof author === "string" && author.trim() && { author: author.trim().slice(0, 80) }),
    ...(keywords.length && { keywords }),
  };
}

/** The agent entries of a catalog, each once, at most MAX_AGENT_TEMPLATES. */
function agentEntries(value) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(value?.agents) ? value.agents : []) {
    const entry = agentEntry(raw);
    if (!entry || seen.has(entry.name)) continue;
    seen.add(entry.name);
    out.push(entry);
    if (out.length >= MAX_AGENT_TEMPLATES) break;
  }
  return out;
}

/** What a client shows of a template that was read (`agent`: the entry with its `template`). */
function agentListing(agent, marketplace) {
  const { template } = agent;
  return {
    id: `${agent.name}@${marketplace.id}`,
    name: template.name,
    role: template.role,
    summary: template.summary ?? "",
    ...(template.look && { look: template.look }),
    ...(agent.category && { category: agent.category, categoryName: AGENT_CATEGORIES[agent.category] }),
    marketplace: marketplace.id,
    marketplaceName: marketplace.name,
    builtIn: Boolean(marketplace.builtIn),
    ...(agent.version && { version: agent.version }),
    ...(agent.author && { author: agent.author }),
    ...(agent.keywords && { keywords: [...agent.keywords] }),
  };
}

function catalogEntries(value) {
  if (Array.isArray(value?.plugins)) return value.plugins;
  if (Array.isArray(value?.entries)) return value.entries;
  if (Array.isArray(value)) return value;
  return [];
}

function extensionPaths(manifest) {
  const requested = [];
  const unsupported = [];
  if (!manifest?.extensions || typeof manifest.extensions !== "object") return { requested, unsupported };
  for (const [extension, value] of Object.entries(manifest.extensions)) {
    if (!SUPPORTED_EXTENSIONS.has(extension)) {
      unsupported.push(extension);
      continue;
    }
    if (!value || typeof value !== "object") continue;
    for (const [component, entries] of Object.entries(value)) {
      if (!["skills", "agents", "commands", "hooks", "lspServers"].includes(component)) continue;
      const values = Array.isArray(entries) ? entries : [entries];
      for (const item of values) if (typeof item === "string") requested.push(item);
    }
  }
  return { requested: [...new Set(requested)], unsupported: [...new Set(unsupported)] };
}

/**
 * A plugin's file names, checked: each in its one form, and no two that a disk could take for
 * the same file. The installed copy is read by exact name; without this, a disk that takes
 * "A" for "a" could keep one file where the reviewed plugin had two.
 */
function assertPlainNames(files) {
  const seen = new Map();
  for (const name of files.keys()) {
    if (declaredPath(name) !== name) fail(`Plugin has a file with an unsafe name: ${JSON.stringify(name).slice(0, 200)}`);
    // A copy with a .git entry is never seen as the reviewed one (verifySnapshot), so it is not made.
    if (name.split("/").some((part) => part.toLowerCase() === ".git")) fail(`Plugin has a .git entry: ${JSON.stringify(name).slice(0, 200)}`);
    for (let at = name.indexOf("/"); ; at = name.indexOf("/", at + 1)) {
      const path = at < 0 ? name : name.slice(0, at);
      const folded = path.normalize("NFC").toLowerCase();
      if (seen.has(folded) && seen.get(folded) !== path) fail(`Plugin has two names that differ only by case or accent form: ${JSON.stringify(path).slice(0, 200)}`);
      seen.set(folded, path);
      if (at < 0) break;
    }
  }
}

/** How many rows of the plugin's other files are listed. The totals count all of the files. */
const MAX_OTHER_FILES = 40;
/**
 * The plugin's files that are not handed on as skills, agents or commands: the manifest, the hook
 * and tool files, scripts, dotfiles, a `node_modules`. A command runs in the plugin's folder, so
 * these files decide what it does; the person sees at least that they are there.
 *   - `count` and `bytes` are totals over the files that are NOT in the three lists, so that the
 *     numbers keep their meaning;
 *   - the rows are those files, plus every file anywhere that a tool reads by itself (`config`),
 *     also below `skills/`, `agents/` and `commands/`: a `package.json` there would change what
 *     `npm test` does, and its place in a list does not say so;
 *   - all files below a folder of dependencies (`node_modules/`, `vendor/` ...) are one row for the
 *     top-most such folder, with their total and their number, so that they cannot push out the
 *     other rows;
 *   - the marked rows come first, then the rest, each group by path; at most 40 rows.
 */
function otherFiles(files, handed) {
  let count = 0;
  let bytes = 0;
  const rows = [];
  const folders = new Map();
  for (const [path, entry] of files) {
    const size = entry.bytes.length;
    const outside = !handed.has(path);
    if (outside) {
      count++;
      bytes += size;
    }
    const folder = dependencyFolder(path);
    if (folder) {
      const row = folders.get(folder) ?? { path: folder, bytes: 0, files: 0, config: true };
      row.bytes += size;
      row.files++;
      folders.set(folder, row);
    } else if (outside || configFile(path)) rows.push({ path, bytes: size, ...(configFile(path) && { config: true }) });
  }
  const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const all = [...rows, ...folders.values()];
  const listed = [...all.filter((row) => row.config).sort(byPath), ...all.filter((row) => !row.config).sort(byPath)].slice(0, MAX_OTHER_FILES);
  return { count, bytes, files: listed };
}

function parsePluginFiles(files, folder = undefined) {
  assertPlainNames(files);
  const starts = pluginStarts(filesReader(files));
  if (!starts.manifestPath) fail("Plugin has no supported plugin.json manifest.");
  const { manifest } = starts;
  if (!manifest) fail(`The plugin's manifest (${starts.manifestPath}) is not a JSON object.`);
  const named = typeof manifest.name === "string" && manifest.name.trim() ? manifest.name.trim() : undefined;
  if (!named) fail("Plugin manifest is missing a name.");
  const name = pluginName(named);
  if (!name) fail(NAME_REFUSED);
  // What is shown is shown whole. A plugin with a command too long to show is not installed.
  if (starts.refused.length) fail(`This plugin cannot be shown whole, so Botkins does not install it. ${starts.refused[0].why}`);
  const { mcpServers, hooks, sentTo, notRun } = describeStarts(starts);
  const config = fieldsFromManifest(manifest.userConfig ?? manifest.settings);
  // A setting the plugin uses and does not declare is asked for too.
  for (const key of sentTo.keys()) {
    if (!config.has(key)) config.set(key, { key, label: readableKey(key), secret: looksSecret(key), required: true });
  }
  // Where each setting's value goes: the environment names and headers that get it.
  for (const [key, places] of sentTo) config.set(key, { ...config.get(key), sentTo: places });
  // Only the names of language servers are listed. Nothing is started from them.
  const lspServers = lspNames(filesReader(files));
  // The files that go on to the runtime, and no others (handedOn is the one rule for them).
  const handed = (directory) => collectFiles(files, directory).filter((name) => handedOn(name, files.get(name).bytes.length));
  const skills = handed("skills");
  const agents = handed("agents");
  const commands = handed("commands");
  const contents = {
    skills,
    agents,
    commands,
    mcpServers: clone(mcpServers),
    hooks: clone(hooks),
    ...(notRun ? { notRun: clone(notRun) } : {}),
    ...(lspServers.length ? { lspServers } : {}),
    otherFiles: otherFiles(files, new Set([...skills, ...agents, ...commands])),
  };
  const extensionInfo = extensionPaths(manifest);
  const others = extensionInfo.unsupported.length ? [`Uses unsupported plugin extensions: ${extensionInfo.unsupported.join(", ")}.`] : [];
  // A Codex plugin's "apps" are ChatGPT connectors: only Codex can sign in to them.
  if (manifest.apps) others.push("Uses a ChatGPT app connection that works only in Codex. To connect the app to your bots, look in Marketplace › Apps.");
  if (![skills, agents, commands, Object.keys(mcpServers ?? {}), Object.keys(hooks ?? {})].some((list) => list.length)) others.push("Botkins finds nothing in this plugin that a bot can use.");
  const warnings = startWarnings(mcpServers, hooks, others, notRun);
  const postInstallMessage = manifest.postInstallMessage ?? manifest.postInstall;
  return {
    ...(folder ? { folder } : {}),
    manifest,
    manifestPath: starts.manifestPath,
    name,
    contents,
    config: [...config.values()],
    hooks: clone(hooks),
    mcpServers: clone(mcpServers),
    ...(lspServers.length ? { lspServers } : {}),
    ...(extensionInfo.unsupported.length ? { unsupportedExtensions: extensionInfo.unsupported } : {}),
    ...(typeof postInstallMessage === "string" && postInstallMessage ? { postInstallMessage } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}

function publicPreview(parsed, listing, revision) {
  const preview = {
    ...listing,
    name: listing.name || parsed.name,
    contents: clone(parsed.contents),
    config: clone(parsed.config),
    ...(parsed.postInstallMessage ? { postInstallMessage: parsed.postInstallMessage } : {}),
    ...(parsed.warnings?.length ? { warnings: [...parsed.warnings] } : {}),
    revision,
    // Only this reading makes the mark: an older app's description has none.
    starts: STARTS,
  };
  return preview;
}

function sourceKey(source) {
  return typeof source === "string" ? source : JSON.stringify(source);
}

/**
 * The GitHub repository a source object names, or null. Copilot writes { source: "github", repo };
 * Claude and Codex catalogs write the clone URL, as { source: "url" | "git-subdir", url }.
 */
function sourceRepo(source) {
  if (source.source === "github") return isGithubRepo(source.repo) ? source.repo : null;
  if (!["url", "git-subdir"].includes(source.source) || typeof source.url !== "string") return null;
  const repo = source.url.replace(/^https:\/\/github\.com\//, "").replace(/\/$/, "").replace(/\.git$/, "");
  return isGithubRepo(repo) ? repo : null;
}

/** Whether a marketplace source a person typed (owner/repo or its GitHub address, no other ref) is this repository. */
const sameRepo = (source, repo) => typeof source === "string" &&
  source.trim().replace(/^https:\/\/github\.com\//i, "").replace(/\/$/, "").replace(/\.git$/, "").replace(/\/tree\/main$/, "").toLowerCase() === repo.toLowerCase();

function normalizeGithubSource(source, catalogSource) {
  // Codex writes a folder of the catalog's own repository as { source: "local", path }.
  if (source?.source === "local") return normalizeGithubSource(source.path, catalogSource);
  if (source && typeof source === "object") {
    const repo = sourceRepo(source);
    if (!repo) fail("Plugin GitHub source must name a public owner/repo.");
    const ref = source.sha || source.ref || "HEAD";
    if (typeof ref !== "string" || !/^[A-Za-z0-9._\/-]+$/.test(ref) || ref.includes("..")) fail("Plugin GitHub ref is invalid.");
    return { type: "github", repo, ref, path: source.path ? safeRelativePath(source.path, "plugin source") : "" };
  }
  if (typeof source !== "string") fail("Plugin source must be a path, URL, or GitHub source.");
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(source) && !isHttpsUrl(source)) fail("Plugin sources must use HTTPS.");
  if (isHttpsUrl(source)) {
    const github = githubRefFromUrl(source);
    if (github) return { type: "github", ...github, path: github.path ? safeRelativePath(github.path, "plugin source") : "" };
    return { type: "url", url: source };
  }
  // Marketplace entries normally use a path in the catalog repository.  A
  // shorthand GitHub ref is unambiguous only when it includes #ref; treating
  // every owner/repo-shaped path as a repository would misread common paths
  // such as `plugins/memory`.
  if (source.includes("#")) {
    const [repo, ref] = source.split("#", 2);
    if (isGithubRepo(repo)) return { type: "github", repo, ref: ref || "HEAD", path: "" };
  }
  const path = safeRelativePath(source, "plugin source");
  if (catalogSource.type === "github") return { type: "github", repo: catalogSource.repo, ref: catalogSource.ref, path };
  if (catalogSource.type === "local") return { type: "local", path: resolve(catalogSource.root, path) };
  const base = new URL(catalogSource.url);
  base.pathname = `${base.pathname.slice(0, base.pathname.lastIndexOf("/") + 1)}${path}`;
  return { type: "url", url: base.toString() };
}

const tooLarge = () => Object.assign(new Error("Remote plugin content exceeds the download limit."), { tooLarge: true });

/**
 * Where GitHub's API sends a request for a repository that was renamed or moved: the same path and
 * query under `/repositories/<id>`. Any other redirect is null, and refused.
 */
function renamedRepoUrl(url, location) {
  const from = new URL(url);
  const rest = /^\/repos\/[^/]+\/[^/]+(\/.*)$/.exec(from.pathname)?.[1];
  if (from.origin !== "https://api.github.com" || !rest || !location || !URL.canParse(location, url)) return null;
  const to = new URL(location, url);
  const id = /^\/repositories\/\d+(\/.*)$/.exec(to.pathname);
  return to.origin === from.origin && !to.username && !to.password && id?.[1] === rest && to.search === from.search ? to.href : null;
}

async function fetchBytes(url, options = {}) {
  if (!isHttpsUrl(url)) fail("Only HTTPS plugin sources are allowed.");
  const signal = AbortSignal.timeout(30_000);
  const request = (address) => fetch(address, {
    redirect: "manual",
    signal,
    headers: {
      Accept: options.json ? "application/vnd.github+json, application/json" : "application/octet-stream",
      "User-Agent": "Botkins-plugin-catalog/1.0",
      ...(options.etag ? { "If-None-Match": options.etag } : {}),
    },
  });
  let response = await request(url);
  const renamed = [301, 302, 307, 308].includes(response.status) && renamedRepoUrl(url, response.headers.get("location"));
  if (renamed) {
    await response.body?.cancel();
    // Once only: a second redirect is not a success status, so it is refused below.
    response = await request(renamed);
  }
  if (options.etag && response.status === 304) {
    await response.body?.cancel();
    return { notModified: true, etag: response.headers.get("etag") || options.etag };
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw Object.assign(new Error(`Could not read ${url} (HTTP ${response.status}).`), { status: response.status });
  }
  const limit = options.limit ?? MAX_PLUGIN_BYTES;
  if (Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    throw tooLarge();
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body ?? []) {
    total += chunk.length;
    if (total > limit) throw tooLarge();
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks, total);
  if (options.withMeta) return { notModified: false, bytes, etag: response.headers.get("etag") || undefined };
  return bytes;
}

async function fetchJson(url) {
  return json(await fetchBytes(url, { json: true }), url);
}

async function fetchJsonConditional(url, etag) {
  const result = await fetchBytes(url, { json: true, withMeta: true, ...(etag ? { etag } : {}) });
  if (result.notModified) return { notModified: true, etag: result.etag };
  return { notModified: false, value: json(result.bytes, url), etag: result.etag };
}

async function githubPinned(source) {
  if (/^[a-f0-9]{40}$/i.test(source.ref)) return source;
  const commit = await fetchJson(githubApiCommitUrl(source.repo, source.ref));
  if (!/^[a-f0-9]{40}$/i.test(commit?.sha)) fail("GitHub did not return a commit for this ref.");
  return { ...source, ref: commit.sha };
}

function githubExtensionMatches(path, candidate, prefix) {
  const names = [candidate.path];
  // The current awesome-copilot tree uses .agent.md while older manifests
  // declare the same file as .md.  Accept that published spelling without
  // inventing or renaming any bytes.
  if (candidate.path.startsWith("agents/") && candidate.path.endsWith(".md")) names.push(candidate.path.slice(0, -3) + ".agent.md");
  return names.some((name) => path === name
    || (candidate.trailing && path.startsWith(`${name}/`))
    || (prefix && (path === `${prefix.slice(0, -1)}/${name}` || (candidate.trailing && path.startsWith(`${prefix}${name}/`)))));
}

async function githubTree(source, extraPaths = [], treeOverride = undefined, includeBase = true) {
  const pinned = await githubPinned(source);
  const value = treeOverride || await fetchJson(githubApiTreeUrl(pinned.repo, pinned.ref));
  if (!Array.isArray(value?.tree) || value.truncated) fail("The GitHub plugin tree is unavailable or too large.");
  const prefix = pinned.path ? `${safeRelativePath(pinned.path, "plugin source")}/` : "";
  const extras = extraPaths.map((raw) => {
    const trailing = raw.endsWith("/");
    const path = safeRelativePath(raw.replace(/^\.\//, ""), "plugin extension path").replace(/\/$/, "");
    return { path, trailing };
  });
  const rows = [];
  for (const item of value.tree) {
    if (item.type !== "blob" && item.type !== "commit" && item.type !== "tree" && item.type !== "symlink") continue;
    const path = String(item.path || "");
    if (!path) continue;
    let relativePath;
    if (includeBase && (!prefix || path.startsWith(prefix))) relativePath = prefix ? path.slice(prefix.length) : path;
    else {
      const extra = extras.find((candidate) => githubExtensionMatches(path, candidate, prefix));
      if (!extra) continue;
      relativePath = prefix && path.startsWith(`${prefix.slice(0, -1)}/`) ? path.slice(prefix.length) : path;
    }
    if (item.type === "symlink" || item.mode === "120000") fail(`Plugin source contains a symlink: ${path}`);
    if (item.type !== "blob") continue;
    if (!relativePath || relativePath.includes("..")) fail("GitHub plugin tree contains an unsafe path.");
    rows.push({ path: relativePath, mode: Number.parseInt(item.mode || "100644", 8), url: githubRawUrl(pinned.repo, pinned.ref, path) });
  }
  if (!rows.length) fail("The GitHub plugin source folder is empty.");
  if (rows.length > MAX_PLUGIN_FILES) fail(`Plugin has more than ${MAX_PLUGIN_FILES} files.`);
  const files = new Map();
  let total = 0;
  // Fetch in small batches, which avoids opening hundreds of sockets at once.
  for (let index = 0; index < rows.length; index += 8) {
    const batch = rows.slice(index, index + 8);
    const fetched = await Promise.all(batch.map(async (row) => ({ ...row, bytes: await fetchBytes(row.url) })));
    for (const row of fetched) {
      total += row.bytes.length;
      if (total > MAX_PLUGIN_BYTES) fail(`Plugin is larger than ${MAX_PLUGIN_BYTES} bytes.`);
      files.set(row.path, { bytes: row.bytes, mode: row.mode & 0o777 });
    }
  }
  return { root: undefined, files, source: pinned, tree: value };
}

async function remoteSource(source, extraPaths = [], treeOverride = undefined, includeBase = true) {
  if (source.type === "local") {
    // The stored root is canonical. Recheck it on every preview and install, since a
    // folder or any ancestor may have been replaced by a link since selection.
    if (realpathSync(source.path) !== source.path) fail("Plugin source contains a symlink.");
    return readLocalFiles(source.path);
  }
  if (source.type === "github") return githubTree(source, extraPaths, treeOverride, includeBase);
  // A generic HTTPS source is useful for a manifest-only URL, but it cannot
  // safely provide a directory listing.  Support a manifest at the URL and
  // fail with a useful message if it does not include all component files.
  const bytes = await fetchBytes(source.url);
  const path = source.url.split("?")[0].split("#")[0];
  const name = path.endsWith("/") ? "plugin.json" : path.split("/").pop();
  return { root: undefined, files: new Map([[name || "plugin.json", { bytes, mode: 0o644 }]]) };
}

async function readPluginSource(source) {
  const loaded = await remoteSource(source);
  let parsed = parsePluginFiles(loaded.files, loaded.root);
  if (source.type === "github" && loaded.source) {
    const extensions = extensionPaths(parsed.manifest);
    if (extensions.requested.length) {
      const extra = await remoteSource(loaded.source, extensions.requested, loaded.tree, false);
      for (const [name, entry] of extra.files) loaded.files.set(name, entry);
      if (loaded.files.size > MAX_PLUGIN_FILES) fail(`Plugin has more than ${MAX_PLUGIN_FILES} files.`);
      let total = 0;
      for (const entry of loaded.files.values()) total += entry.bytes.length;
      if (total > MAX_PLUGIN_BYTES) fail(`Plugin is larger than ${MAX_PLUGIN_BYTES} bytes.`);
      parsed = parsePluginFiles(loaded.files, loaded.root);
    }
  }
  return { ...loaded, parsed };
}

function listingDetails(listing, entry) {
  return {
    ...listing,
    ...(entry ? normalizeMetadata(entry) : {}),
  };
}

function localPathIsWithin(child, parent) {
  const rel = relative(parent, child);
  return rel === "" || (rel && !rel.startsWith(`..${sep}`) && rel !== "..");
}

/**
 * Whether an installed copy is still the bytes that were reviewed: the hash of its files is its
 * revision.
 *   true   it is
 *   false  it is not: another hash, a link in it, a `.git` in it, too many files or bytes, a file
 *          added, changed or taken away, or the folder is not there
 *   null   the check could not be done (the system said "too many open files", an I/O error, no
 *          right to read a file ...). That says nothing about the copy, so it is not "changed".
 */
export function verifySnapshot(folder, revision) {
  try {
    // A `.git` folder or file in the copy is seen, not skipped: a command shown as `git status` would take its config.
    return typeof revision === "string" && hashFiles(readLocalFiles(folder, { git: "refuse" }).files) === revision;
  } catch (error) {
    // The errors that fail() throws have no code and mean the copy is not the reviewed one; so do a missing folder and a link loop.
    if (typeof error?.code === "string" && !["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code)) return null;
    return false;
  }
}

/**
 * A mark of a folder's state that reads no file: it is another one when a file or a folder below
 * is added, taken away, written or given other rights (the times, sizes and rights of all of
 * them). Null when the folder cannot be walked. An installed copy is hashed again only when its
 * mark is not the one it had at the last hash.
 */
export function snapshotStamp(folder) {
  const hash = createHash("sha256");
  let count = 0;
  const visit = (current, prefix) => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (++count > MAX_PLUGIN_FILES * 4) fail("too many entries");
      const path = join(current, entry.name);
      const info = lstatSync(path, { bigint: true });
      const name = prefix ? `${prefix}/${entry.name}` : entry.name;
      hash.update(JSON.stringify([name, info.isDirectory() ? "d" : info.isFile() ? "f" : "x", String(info.size), String(info.mtimeNs), String(info.ctimeNs), String(info.mode), String(info.ino)]));
      if (info.isDirectory()) visit(path, name);
    }
  };
  try {
    const top = lstatSync(folder, { bigint: true });
    if (!top.isDirectory()) return null;
    hash.update(JSON.stringify([String(top.mtimeNs), String(top.ctimeNs), String(top.mode), String(top.ino)]));
    visit(folder, "");
    return hash.digest("hex");
  } catch {
    return null;
  }
}

export function inspectPlugin(folder) {
  assertString(folder, "Plugin folder", 2000);
  if (!isAbsolute(folder)) fail("Plugin folders must use an absolute path.");
  const info = lstatSync(folder);
  if (!info.isDirectory() || info.isSymbolicLink()) fail("Plugin folder must be a real directory.");
  const local = readLocalFiles(folder);
  const parsed = parsePluginFiles(local.files, local.root);
  return {
    ...parsed,
    contents: clone(parsed.contents),
    config: clone(parsed.config),
    hooks: clone(parsed.hooks),
    mcpServers: clone(parsed.mcpServers),
  };
}

export class PluginCatalog {
  constructor(dir) {
    assertString(dir, "Plugin catalog folder", 2000);
    this.dir = resolve(dir);
    this.marketplaceDir = join(this.dir, "marketplaces");
    this.pluginDir = join(this.dir, "plugins");
    this.statePath = join(this.dir, "catalog.json");
    this.activeSnapshots = new Set();
    this.marketplacesById = new Map(BUILT_INS.map((item) => [item.id, { ...item }]));
    this.folderPlugins = new Map();
    this.loaded = false;
    this.loadingMarketplaces = new Map();
    this.loadingAgents = new Map();
    this.warming = null;
  }

  async _init() {
    if (this.loaded) return;
    mkdirSync(this.dir, { recursive: true });
    const root = realpathSync(this.dir);
    if (root !== this.dir) this.dir = root;
    this.marketplaceDir = join(this.dir, "marketplaces");
    this.pluginDir = join(this.dir, "plugins");
    this.statePath = join(this.dir, "catalog.json");
    mkdirSync(this.marketplaceDir, { recursive: true });
    mkdirSync(this.pluginDir, { recursive: true });
    for (const owned of [this.marketplaceDir, this.pluginDir]) {
      if (lstatSync(owned).isSymbolicLink()) fail(`Host-owned plugin path contains a symlink: ${owned}`);
    }
    if (existsSync(this.statePath)) {
      try {
        const saved = JSON.parse(readFileSync(this.statePath, "utf8"));
        for (const item of Array.isArray(saved.marketplaces) ? saved.marketplaces : []) {
          if (!item || typeof item.id !== "string") continue;
          const kept = {
            _entries: item.entries,
            _agentEntries: item.agentEntries,
            _agents: item.agents,
            _agentsAt: item.agentsAt,
            ...(typeof item.agentsCommit === "string" && { _agentsCommit: item.agentsCommit }),
            ...(typeof item.catalogPath === "string" && { _catalogPath: item.catalogPath }),
            ...(typeof item.etag === "string" && { _etag: item.etag }),
            ...(item.v2 && { _v2: item.v2 }),
            ...(item.v2Templates && typeof item.v2Templates.commit === "string" && Array.isArray(item.v2Templates.list) && { _v2Templates: item.v2Templates }),
          };
          const builtIn = this.marketplacesById.get(item.id);
          // One a person added before it came with the app becomes the built-in one, when it is the same repository.
          const adopted = builtIn && !item.builtIn && sameRepo(item.source, builtIn.source);
          if (builtIn && (item.builtIn || adopted)) this.marketplacesById.set(item.id, { ...builtIn, ...item, ...(adopted && { name: builtIn.name, source: builtIn.source }), builtIn: true, ...kept });
          else if (!item.builtIn) this.marketplacesById.set(item.id, { ...item, ...kept });
        }
        for (const item of Array.isArray(saved.folders) ? saved.folders : []) {
          if (item && typeof item.id === "string" && typeof item.path === "string") this.folderPlugins.set(item.id, item);
        }
      } catch {
        // A corrupt cache should not prevent the user from seeing built-ins.
      }
    }
    this.loaded = true;
  }

  async _save() {
    const state = {
      version: 1,
      marketplaces: [...this.marketplacesById.values()].map((item) => ({
        id: item.id,
        name: item.name,
        source: item.source,
        builtIn: Boolean(item.builtIn),
        ...(item.updatedAt ? { updatedAt: item.updatedAt } : {}),
        ...(item.count !== undefined ? { count: item.count } : {}),
        ...(item.error ? { error: item.error } : {}),
        ...(item._catalogPath ? { catalogPath: item._catalogPath } : {}),
        ...(item._etag ? { etag: item._etag } : {}),
        ...(item._entries ? { entries: item._entries } : {}),
        ...(item._agentEntries?.length ? { agentEntries: item._agentEntries } : {}),
        ...(item._agents?.length ? { agents: item._agents, agentsAt: item._agentsAt, ...(item._agentsCommit ? { agentsCommit: item._agentsCommit } : {}) } : {}),
        ...(item._v2 ? { v2: item._v2 } : {}),
        ...(item._v2Templates ? { v2Templates: item._v2Templates } : {}),
      })),
      folders: [...this.folderPlugins.values()],
    };
    const temp = `${this.statePath}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(temp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
    renameSync(temp, this.statePath);
  }

  async _marketplaceSource(source) {
    assertString(source, "Marketplace source");
    if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(source) && !isHttpsUrl(source)) fail("Marketplace sources must use HTTPS.");
    if (isHttpsUrl(source)) {
      const github = githubRefFromUrl(source);
      if (github && github.path) {
        return { type: "github", repo: github.repo, ref: github.ref, path: github.path, url: source };
      }
      if (github) return { type: "github", repo: github.repo, ref: github.ref };
      return { type: "url", url: source };
    }
    const [repo, ref] = source.split("#", 2);
    if (isGithubRepo(repo)) {
      const selectedRef = ref || "HEAD";
      if (!/^[A-Za-z0-9._\/-]+$/.test(selectedRef) || selectedRef.includes("..")) fail("Marketplace GitHub ref is invalid.");
      return { type: "github", repo, ref: selectedRef };
    }
    if (!isAbsolute(source)) fail("Marketplace folders must use an absolute path.");
    const input = resolve(source);
    const info = lstatSync(input);
    if (info.isSymbolicLink() || !info.isDirectory()) fail("Marketplace folder must be a real directory.");
    const real = realpathSync(input);
    let found;
    for (const candidate of MARKETPLACE_PATHS) {
      try {
        found = readLocalFile(real, candidate);
        break;
      } catch (error) {
        if (!/ENOENT|not found|doesn't exist/i.test(error.message)) throw error;
      }
    }
    if (!found) fail("Marketplace folder has no marketplace.json.");
    return { type: "local", root: real, path: found.name };
  }

  async _readMarketplace(record, sourceInfo, { force = false } = {}) {
    let value;
    let catalogPath;
    let bytes;
    let etag;
    if (sourceInfo.type === "local") {
      const file = readLocalFile(sourceInfo.root, sourceInfo.path);
      bytes = file.bytes;
      value = json(file.bytes, sourceInfo.path);
      catalogPath = sourceInfo.path;
    } else if (sourceInfo.type === "github") {
      const candidates = sourceInfo.path
        ? [sourceInfo.path]
        : (record._catalogPath ? [record._catalogPath, ...MARKETPLACE_PATHS.filter((p) => p !== record._catalogPath)] : MARKETPLACE_PATHS);
      for (const path of candidates) {
        try {
          const useEtag = !force && record._entries && record._etag && path === record._catalogPath ? record._etag : undefined;
          const result = await fetchJsonConditional(githubRawUrl(sourceInfo.repo, sourceInfo.ref, path), useEtag);
          catalogPath = path;
          etag = result.etag;
          if (result.notModified) {
            return { notModified: true, updatedAt: Date.now(), _catalogPath: catalogPath, _etag: etag, _sourceInfo: sourceInfo };
          }
          value = result.value;
          break;
        } catch (error) {
          if (error.status !== 404) throw error;
        }
      }
      if (!value) fail("This repository has no marketplace.json.");
    } else {
      const useEtag = !force && record._entries && record._etag ? record._etag : undefined;
      const result = await fetchJsonConditional(sourceInfo.url, useEtag);
      etag = result.etag;
      if (result.notModified) {
        return { notModified: true, updatedAt: Date.now(), _etag: etag, _sourceInfo: sourceInfo };
      }
      value = result.value;
    }
    // Format version 2 (desktop/catalog-v2.mjs): the listing is read again at one commit, so each
    // skill folder and template file is read from the same commit as the listing that names it.
    let v2;
    let v2Error;
    if (v2Entries(value)) {
      try {
        if (sourceInfo.type === "github") {
          const pinned = await githubPinned({ repo: sourceInfo.repo, ref: sourceInfo.ref });
          if (pinned.ref === record._v2?.commit && record._v2.personalities && record._entries && record._agentEntries) {
            return { notModified: true, updatedAt: Date.now(), _catalogPath: catalogPath, _etag: etag, _sourceInfo: sourceInfo };
          }
          const atCommit = pinned.ref === sourceInfo.ref ? value : await fetchJson(githubRawUrl(sourceInfo.repo, pinned.ref, catalogPath));
          value = atCommit;
          v2 = { commit: pinned.ref, ...v2Entries(atCommit) };
        } else if (sourceInfo.type === "local") {
          // A folder has no commit: the hash of its catalog file stands for one.
          v2 = { commit: sha256(bytes).slice(0, 40), ...v2Entries(value) };
        } else v2Error = "Skills, packs and templates are read only from a GitHub repository or a folder.";
      } catch (error) {
        v2Error = error.message;
      }
    }
    const { entries, complete } = await describeEntries(catalogEntries(value), sourceInfo);
    const marketplace = {
      id: typeof value?.name === "string" && value.name.trim() ? value.name.trim() : record.id,
      name: record.builtIn
        ? record.name
        : (typeof value?.displayName === "string" ? value.displayName : (typeof value?.name === "string" ? value.name : record.name)),
      source: record.source,
      builtIn: Boolean(record.builtIn),
      count: entries.length,
      updatedAt: Date.now(),
      _entries: entries,
      _agentEntries: agentEntries(value),
      _sourceInfo: sourceInfo,
      _catalogPath: catalogPath,
      // Without its tag the catalog is read whole next time, with the descriptions that failed.
      _etag: complete ? etag : undefined,
      _v2: v2,
      _v2Error: v2Error,
    };
    return marketplace;
  }

  async _ensureMarketplace(record, force = false, { waitForRevalidate = false } = {}) {
    await this._init();
    const now = Date.now();
    // Older caches may have seen the same commit without parsing its personality listings.
    if (record._v2 && !record._v2.personalities) force = true;
    if (!force && record._entries && record.updatedAt && now - record.updatedAt < MARKETPLACE_CACHE_TTL) return record;
    const hasCachedData = Boolean(
      record._entries && record.updatedAt && (record._entries.length > 0 || (record._agentEntries?.length > 0 && record._agents?.length > 0) || !record.error),
    );
    const startRefresh = (background = false) => {
      if (this.loadingMarketplaces.has(record.id)) return this.loadingMarketplaces.get(record.id);
      const loading = (async () => {
        try {
          const sourceInfo = record._sourceInfo || await this._marketplaceSource(record.source);
          const refreshed = await this._readMarketplace(record, sourceInfo, { force });
          if (refreshed.notModified) {
            record.updatedAt = refreshed.updatedAt;
            record._sourceInfo = refreshed._sourceInfo;
            if (refreshed._catalogPath) record._catalogPath = refreshed._catalogPath;
            if (refreshed._etag) record._etag = refreshed._etag;
            // Catalog did not change: keep cached agent templates fresh without re-downloading.
            if (record._agents && record._agentsAt) record._agentsAt = refreshed.updatedAt;
            delete record.error;
            await this._save();
          } else {
            const { id: _catalogId, ...metadata } = refreshed;
            Object.assign(record, metadata);
            if (record._agents && record._agentsCommit && record._v2?.commit === record._agentsCommit && record._agents.length === (record._agentEntries?.length || 0)) {
              record._agentsAt = refreshed.updatedAt;
            }
            delete record.error;
            await this._save();
            // After a background SWR refresh picks up catalog changes, warm updated agents silently too.
            if (background && record._agentEntries?.length && (!record._agentsAt || record._agentsAt < record.updatedAt)) {
              void this._ensureAgents(record, { waitForRevalidate: true }).catch(() => {});
            }
          }
        } catch (error) {
          record.error = error.message;
          record.updatedAt = now;
          if (!record._entries) record._entries = [];
          await this._save();
        } finally {
          this.loadingMarketplaces.delete(record.id);
        }
        return record;
      })();
      this.loadingMarketplaces.set(record.id, loading);
      return loading;
    };
    if (!force && !waitForRevalidate && hasCachedData) {
      void startRefresh(true).catch(() => {});
      return record;
    }
    return startRefresh(false);
  }

  /**
   * Warms every marketplace, its agent templates and v2 templates in the background so the first
   * Marketplace open is instant. Safe to call repeatedly; concurrent calls share one run.
   */
  warm() {
    if (this.warming) return this.warming;
    this.warming = (async () => {
      await this._init();
      await Promise.allSettled(
        [...this.marketplacesById.values()].map(async (record) => {
          await this._ensureMarketplace(record, false, { waitForRevalidate: true });
          await Promise.allSettled([
            this._ensureAgents(record, { waitForRevalidate: true }),
            this.v2Templates(record),
          ]);
        }),
      );
    })().finally(() => {
      this.warming = null;
    });
    return this.warming;
  }

  /**
   * Reads every marketplace again now, without waiting for the hour (MARKET_REFRESH). One read in
   * the last few seconds is not repeated. A marketplace that can't be read keeps what it listed
   * before, with its error, as after an hourly read; its agent templates are read again at the
   * next browse. Resolves to the marketplaces, as `marketplaces()` lists them.
   */
  async refresh() {
    await this._init();
    const now = Date.now();
    const recent = (record) => record._entries && record.updatedAt && !record.error && now - record.updatedAt < MARKETPLACE_REFRESH_FLOOR;
    await Promise.all([...this.marketplacesById.values()].map((record) => this._ensureMarketplace(record, !recent(record), { waitForRevalidate: true })));
    return this.marketplaces();
  }

  async marketplaces() {
    await this._init();
    const items = await Promise.all([...this.marketplacesById.values()].map((record) => this._ensureMarketplace(record)));
    return items.map((item) => ({
      id: item.id,
      name: item.name,
      source: item.source,
      builtIn: Boolean(item.builtIn),
      ...(item.count !== undefined ? { count: item.count } : {}),
      ...(item.updatedAt ? { updatedAt: item.updatedAt } : {}),
      ...(item.error ? { error: item.error } : {}),
    }));
  }

  async addMarketplace(source) {
    await this._init();
    const sourceInfo = await this._marketplaceSource(source);
    const temporary = { id: sha256(source).slice(0, 16), name: source, source, builtIn: false };
    const loaded = await this._readMarketplace(temporary, sourceInfo, { force: true });
    const id = loaded.id;
    // The marketplace's id goes after the @ in every plugin id, so it is one word too.
    if (!pluginName(id)) fail("This marketplace's name is not one word of letters, digits, dots, dashes and underscores, so Botkins does not add it.");
    const existing = this.marketplacesById.get(id);
    if (existing && (existing.builtIn || existing.source !== source)) fail(`Marketplace id ${id} is already registered from another source.`);
    const record = {
      ...(existing || {}),
      id,
      name: loaded.name,
      source,
      builtIn: Boolean(existing?.builtIn),
      count: loaded.count,
      updatedAt: loaded.updatedAt,
      _entries: loaded._entries,
      _agentEntries: loaded._agentEntries,
      _sourceInfo: sourceInfo,
      _catalogPath: loaded._catalogPath,
      _etag: loaded._etag,
      _v2: loaded._v2,
      _v2Error: loaded._v2Error,
    };
    delete record._agents;
    delete record._agentsAt;
    delete record._agentsCommit;
    delete record._v2Templates;
    this.marketplacesById.set(id, record);
    await this._save();
    return {
      id: record.id,
      name: record.name,
      source: record.source,
      builtIn: record.builtIn,
      count: record.count,
      updatedAt: record.updatedAt,
    };
  }

  async removeMarketplace(id) {
    await this._init();
    assertString(id, "Marketplace id");
    const record = this.marketplacesById.get(id);
    if (!record) return;
    if (record.builtIn) fail("Built-in marketplaces cannot be removed.");
    this.marketplacesById.delete(id);
    await this._save();
  }

  /** One template file of a marketplace, read and checked as an imported template is. */
  async _readAgentFile(sourceInfo, path) {
    let bytes;
    if (sourceInfo.type === "local") bytes = readLocalFile(sourceInfo.root, path).bytes;
    else if (sourceInfo.type === "github") bytes = await fetchBytes(githubRawUrl(sourceInfo.repo, sourceInfo.ref, path), { limit: MAX_AGENT_FILE });
    else {
      const base = new URL(sourceInfo.url);
      base.pathname = `${base.pathname.slice(0, base.pathname.lastIndexOf("/") + 1)}${path}`;
      bytes = await fetchBytes(base.toString(), { limit: MAX_AGENT_FILE });
    }
    if (bytes.length > MAX_AGENT_FILE) fail("That template file is too large.");
    // `agents` stays format versions 1 and 2: version 3 is listed under `templates` (FORMAT.md).
    return parseTemplateFile(bytes.toString("utf8"), [1, 2]);
  }

  // ── Format version 2 (desktop/catalog-v2.mjs): skills, packs and templates at the catalog's commit ──

  /** Every marketplace, read as `marketplaces()` reads them, the built-in Botkins one first. */
  async v2Records() {
    await this._init();
    return Promise.all([...this.marketplacesById.values()].map((record) => this._ensureMarketplace(record)));
  }
  async v2Record(id) {
    await this._init();
    const record = typeof id === "string" ? this.marketplacesById.get(id) : undefined;
    if (!record) fail("That marketplace can't be found.");
    const loaded = await this._ensureMarketplace(record);
    if (!loaded._sourceInfo) loaded._sourceInfo = await this._marketplaceSource(loaded.source);
    return loaded;
  }
  /** One file of a version 2 catalog at the commit its listing was read at. */
  async v2File(record, path, limit = MAX_AGENT_FILE) {
    const info = record._sourceInfo || await this._marketplaceSource(record.source);
    const safe = safeRelativePath(path, "catalog path");
    let bytes;
    if (info.type === "local") bytes = readLocalFile(info.root, safe).bytes;
    else if (info.type === "github") bytes = await fetchBytes(githubRawUrl(info.repo, record._v2.commit, safe), { limit });
    else fail("This marketplace's files can't be read.");
    if (bytes.length > limit) fail("That catalog file is too large.");
    return bytes;
  }
  /** The catalog's plugins by name, for a pack's or a template's `name@range`. */
  pluginIndex(record) {
    const index = new Map();
    for (const entry of record._entries || []) {
      const name = pluginName(entry?.name);
      if (name && !index.has(name)) index.set(name, { name, ...(typeof entry.version === "string" && { version: entry.version }) });
    }
    return index;
  }
  /** One `templates` file: a format version 3 template, checked as an imported template is. */
  async v2TemplateFile(record, entry) {
    const bytes = await this.v2File(record, entry.source, MAX_AGENT_FILE);
    const template = parseTemplateFile(bytes.toString("utf8"), [3]);
    return template;
  }
  /** A marketplace's `templates` as the Bots list shows them, read once for each commit. A file that can't be read is left out. */
  async v2Templates(record) {
    if (!record._v2?.templates?.length) return [];
    if (record._v2Templates?.commit === record._v2.commit) return record._v2Templates.list;
    const settled = await Promise.all(
      record._v2.templates.map(async (entry) => {
        try {
          const template = await this.v2TemplateFile(record, entry);
          return {
            ...agentListing({ ...entry, template }, record),
            kind: "template",
            format: 3,
            commit: record._v2.commit,
            ...(template.requires && { requires: template.requires }),
            ...(template.bundle?.routines && { routines: template.bundle.routines.length }),
          };
        } catch {
          // A template that can't be read is not listed; the next read of the catalog tries it again.
          return null;
        }
      }),
    );
    const list = settled.filter(Boolean);
    record._v2Templates = { commit: record._v2.commit, list };
    await this._save();
    return list;
  }

  /**
   * The templates a marketplace offers, read once for each read of its catalog. A file that can't be
   * read now keeps the copy read before, if there is one; one that was never read is left out.
   */
  async _ensureAgents(record, { waitForRevalidate = false } = {}) {
    await this._ensureMarketplace(record, false, { waitForRevalidate });
    const entries = record._agentEntries || [];
    if (!entries.length) return [];
    if (record._agents && record._agentsAt && record._agentsAt >= (record.updatedAt || 0)) return record._agents;
    if (record._agents && record._agentsCommit && record._v2?.commit && record._agentsCommit === record._v2.commit && record._agents.length === entries.length) {
      record._agentsAt = Date.now();
      return record._agents;
    }
    if (this.loadingAgents.has(record.id)) return this.loadingAgents.get(record.id);
    const loading = (async () => {
      const before = new Map((record._agents || []).map((agent) => [agent.name + "\0" + agent.source, agent]));
      let sourceInfo;
      try {
        sourceInfo = record._sourceInfo || await this._marketplaceSource(record.source);
      } catch {
        return record._agents || [];
      }
      const pinnedCommit = sourceInfo.type === "github" && record._v2?.commit ? record._v2.commit : undefined;
      const readSource = pinnedCommit ? { ...sourceInfo, ref: pinnedCommit } : sourceInfo;
      const read = new Array(entries.length);
      let cursor = 0;
      const workerCount = Math.min(AGENT_FETCH_CONCURRENCY, entries.length);
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (cursor < entries.length) {
            const index = cursor++;
            const entry = entries[index];
            try {
              read[index] = { ...entry, template: await this._readAgentFile(readSource, entry.source) };
            } catch {
              const kept = before.get(entry.name + "\0" + entry.source);
              read[index] = kept ? { ...entry, template: kept.template } : null;
            }
          }
        }),
      );
      record._agents = read.filter(Boolean);
      record._agentsAt = Date.now();
      if (pinnedCommit) record._agentsCommit = pinnedCommit;
      else delete record._agentsCommit;
      await this._save();
      return record._agents;
    })().finally(() => this.loadingAgents.delete(record.id));
    this.loadingAgents.set(record.id, loading);
    return loading;
  }

  /**
   * The agent templates of every marketplace (the built-in Botkins catalog first), each in its
   * catalog's own order: { agents, categories }. `categories` counts what the search and the
   * marketplace leave, before the category itself narrows the list.
   */
  async agents(query = {}) {
    await this._init();
    const options = query && typeof query === "object" ? query : {};
    if (options.query !== undefined && (typeof options.query !== "string" || options.query.length > 200 || options.query.includes("\0"))) fail("That search is too long.");
    const text = typeof options.query === "string" ? options.query.trim().toLowerCase() : "";
    const marketplaceFilter = options.marketplace ? assertString(options.marketplace, "Marketplace id") : undefined;
    const category = options.category ? assertString(options.category, "Category") : undefined;
    const found = [];
    const matches = (listing) => !text || [listing.name, listing.role, listing.summary, listing.categoryName, ...(listing.keywords || [])].filter(Boolean).join(" ").toLowerCase().includes(text);
    // The app's own templates come first, the Home starters before the rest.
    if (!marketplaceFilter || marketplaceFilter === FIRST_PARTY_MARKETPLACE.id) for (const entry of BUNDLED) {
      const listing = bundledListing(entry);
      if (matches(listing)) found.push(listing);
    }
    const targets = [...this.marketplacesById.values()].filter((record) => !marketplaceFilter || record.id === marketplaceFilter);
    const loaded = await Promise.all(targets.map((record) => this._ensureAgents(record)));
    for (let i = 0; i < targets.length; i++) {
      const record = targets[i];
      for (const agent of loaded[i]) {
        const listing = agentListing(agent, record);
        const haystack = [listing.name, listing.role, listing.summary, listing.categoryName, ...(listing.keywords || [])].filter(Boolean).join(" ").toLowerCase();
        if (!text || haystack.includes(text)) found.push(listing);
      }
    }
    const counts = new Map();
    for (const listing of found) counts.set(listing.category ?? "other", (counts.get(listing.category ?? "other") ?? 0) + 1);
    const categories = [...counts]
      .map(([id, count]) => ({ id, name: AGENT_CATEGORIES[id] ?? AGENT_CATEGORIES.other, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    return { agents: category ? found.filter((listing) => (listing.category ?? "other") === category) : found, categories };
  }

  /** One template with the instructions and any skill and routine definitions Create a bot shows. */
  async agentTemplate(id) {
    await this._init();
    assertString(id, "Template id");
    const at = id.lastIndexOf("@");
    if (id.slice(at + 1) === FIRST_PARTY_MARKETPLACE.id) {
      const entry = BUNDLED.find((item) => item.name === id.slice(0, at));
      if (!entry) fail("That template is no longer in Botkins.");
      return { ...bundledListing(entry), instructions: entry.template.instructions, ...(entry.template.bundle && { bundle: clone(entry.template.bundle) }) };
    }
    const record = at > 0 ? this.marketplacesById.get(id.slice(at + 1)) : undefined;
    if (!record) fail("That template can't be found.");
    const agent = (await this._ensureAgents(record)).find((item) => item.name === id.slice(0, at));
    if (!agent) fail("That template is no longer in " + record.name + ".");
    return { ...agentListing(agent, record), instructions: agent.template.instructions, ...(agent.template.bundle && { bundle: clone(agent.template.bundle) }) };
  }

  _folderListing(record) {
    return {
      id: record.id,
      name: record.name,
      marketplace: "folder",
      ...(record.description ? { description: record.description } : {}),
      ...(record.version ? { version: record.version } : {}),
      ...(record.author ? { author: record.author } : {}),
      ...(record.homepage ? { homepage: record.homepage } : {}),
      ...(record.repository ? { repository: record.repository } : {}),
      ...(record.license ? { license: record.license } : {}),
      ...(record.keywords ? { keywords: record.keywords } : {}),
      installed: true,
    };
  }

  async browse(query = {}) {
    await this._init();
    const options = typeof query === "string" ? { query } : (query || {});
    const text = options.query === undefined ? "" : (() => {
      if (typeof options.query !== "string" || options.query.includes("\0") || options.query.length > 200)
        fail("Plugin query must be at most 200 characters.");
      return options.query;
    })();
    const marketplaceFilter = options.marketplace ? assertString(options.marketplace, "Marketplace id") : undefined;
    const cursor = options.cursor ? Number.parseInt(String(options.cursor), 10) : 0;
    const offset = Number.isFinite(cursor) && cursor >= 0 ? cursor : 0;
    const records = [];
    const targets = [...this.marketplacesById.values()].filter((marketplace) => !marketplaceFilter || marketplace.id === marketplaceFilter);
    const loadedMarkets = await Promise.all(targets.map((marketplace) => this._ensureMarketplace(marketplace)));
    for (const loaded of loadedMarkets) {
      for (const entry of loaded._entries || []) {
        const listing = listingFromEntry(entry, loaded);
        if (!listing) continue;
        const haystack = [listing.name, listing.description, ...(listing.keywords || [])].filter(Boolean).join(" ").toLowerCase();
        if (text && !haystack.includes(text.toLowerCase())) continue;
        records.push(listing);
      }
    }
    for (const folder of this.folderPlugins.values()) {
      const listing = this._folderListing(folder);
      const haystack = [listing.name, listing.description, ...(listing.keywords || [])].filter(Boolean).join(" ").toLowerCase();
      if ((!text || haystack.includes(text.toLowerCase())) && (!marketplaceFilter || marketplaceFilter === "folder")) records.push(listing);
    }
    records.sort((a, b) => a.name.localeCompare(b.name) || a.marketplace.localeCompare(b.marketplace));
    const page = records.slice(offset, offset + 50);
    return {
      plugins: page,
      ...(offset + page.length < records.length ? { cursor: String(offset + page.length) } : {}),
    };
  }

  async _resolveListing(id) {
    assertString(id, "Plugin id");
    const folder = this.folderPlugins.get(id);
    if (folder) return { listing: this._folderListing(folder), entry: folder.entry, source: { type: "local", path: folder.path }, folder };
    const at = id.lastIndexOf("@");
    if (at <= 0) fail("Plugin id must be name@marketplace.");
    const marketplaceId = id.slice(at + 1);
    const marketplace = this.marketplacesById.get(marketplaceId);
    if (!marketplace) fail(`Unknown marketplace: ${marketplaceId}`);
    await this._ensureMarketplace(marketplace);
    // The same reading as the listing: an entry that the listing leaves out cannot be resolved.
    const wanted = id.slice(0, at);
    const entry = (marketplace._entries || []).find((candidate) => listingFromEntry(candidate, marketplace)?.name === wanted);
    if (!entry) fail(`Unknown plugin: ${id}`);
    const listing = listingFromEntry(entry, marketplace);
    const source = normalizeGithubSource(entry.source, marketplace._sourceInfo || await this._marketplaceSource(marketplace.source));
    return { listing, entry, source, marketplace };
  }

  async _review(id) {
    const resolved = await this._resolveListing(id);
    const local = await readPluginSource(resolved.source);
    const parsed = local.parsed;
    const revision = hashFiles(local.files);
    const listing = {
      ...listingDetails(resolved.listing, resolved.entry),
      name: parsed.name,
      ...normalizeMetadata(parsed.manifest),
    };
    const preview = publicPreview(parsed, listing, revision);
    const review = { id, revision, files: local.files, parsed, preview, source: local.source || resolved.source };
    return review;
  }

  async preview(id) {
    await this._init();
    const review = await this._review(id);
    return clone(review.preview);
  }

  async _writeSnapshot(id, revision, files) {
    const destination = join(this.pluginDir, safeId(id), revision);
    assertNoSymlinkPath(destination, this.dir);
    if (existsSync(destination)) {
      if (verifySnapshot(destination, revision) === true) return destination;
      // A copy that is no longer the reviewed bytes, or that could not be checked, is taken away, and the reviewed bytes are written again.
      rmSync(destination, { recursive: true, force: true });
    }
    const parent = dirname(destination);
    mkdirSync(parent, { recursive: true });
    const temp = join(parent, `.${revision}.${process.pid}.${randomUUID()}`);
    mkdirSync(temp, { recursive: true });
    try {
      for (const [name, entry] of files) {
        const output = join(temp, ...name.split("/"));
        mkdirSync(dirname(output), { recursive: true });
        writeFileSync(output, entry.bytes, { mode: (entry.mode || 0o644) & 0o777 });
        // Keep snapshots read-only after writing.  The containing directory is
        // still writable by the host for later, distinct revisions.
        chmodSync(output, (entry.mode || 0) & 0o111 ? 0o555 : 0o444);
      }
      const directories = new Set([temp]);
      for (const name of files.keys()) {
        let current = dirname(join(temp, ...name.split("/")));
        while (current.startsWith(`${temp}${sep}`)) {
          directories.add(current);
          current = dirname(current);
        }
      }
      // Keep directories owner-writable so normal host cleanup works.  File
      // bytes remain read-only and every reuse verifies the content digest.
      for (const directory of [...directories].sort((a, b) => b.length - a.length)) chmodSync(directory, 0o700);
      renameSync(temp, destination);
    } catch (error) {
      rmSync(temp, { recursive: true, force: true });
      throw error;
    }
    return destination;
  }

  async materialize(id, revision = undefined) {
    await this._init();
    if (revision !== undefined && (typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision)))
      fail("Plugin revision must be a SHA-256 hash.");
    // Hash and install the same in-memory bytes. A preview does not need to retain
    // a second copy of every file or hold an entire plugin in memory indefinitely.
    const review = await this._review(id);
    if (revision !== undefined && review.revision !== revision)
      fail(`Plugin ${id} changed after revision ${revision} was reviewed; preview it again.`);
    const folder = await this._writeSnapshot(id, review.revision, review.files);
    this.activeSnapshots.add(folder);
    return { folder, preview: clone(review.preview), revision: review.revision };
  }

  async addFolder(folder) {
    await this._init();
    assertString(folder, "Plugin folder", 2000);
    if (!isAbsolute(folder)) fail("Plugin folders must use an absolute path.");
    const source = resolve(folder);
    const info = lstatSync(source);
    if (info.isSymbolicLink() || !info.isDirectory()) fail("Plugin folder must be a real directory.");
    const real = realpathSync(source);
    if (localPathIsWithin(real, this.dir)) fail("A plugin folder must be outside the catalog's host-owned folder.");
    const local = readLocalFiles(real);
    const parsed = parsePluginFiles(local.files, real);
    const pathId = sha256(real).slice(0, 12);
    const listing = listingDetails({ id: `${parsed.name}@folder-${pathId}`, name: parsed.name, marketplace: "folder" }, parsed.manifest);
    const id = listing.id;
    const revision = hashFiles(local.files);
    const preview = publicPreview(parsed, listing, revision);
    const materialized = await this._writeSnapshot(id, revision, local.files);
    this.activeSnapshots.add(materialized);
    this.folderPlugins.set(id, {
      id,
      path: real,
      entry: { name: parsed.name, source: "." },
      name: parsed.name,
      ...normalizeMetadata(parsed.manifest),
      installedAt: Date.now(),
    });
    await this._save();
    return { folder: materialized, preview: clone(preview), revision };
  }

  /** Forget a folder plugin's listing after the host has uninstalled it.
   * Reviewed and materialized bytes remain available to already-running
   * sessions; a later addFolder() creates the listing again with the same ID.
   */
  async forgetFolder(id) {
    await this._init();
    assertString(id, "Plugin id");
    if (!this.folderPlugins.delete(id)) return;
    await this._save();
  }

  /** Remove unreferenced immutable snapshots under this catalog's own root.
   * Callers should pass snapshots still used by running sessions.  Reviews and
   * snapshots materialized by this instance are also retained, so an in-flight
   * confirmation cannot lose its bytes; a fresh catalog instance can prune on
   * startup once it has restored its active session folders.
   */
  async pruneSnapshots(currentFolders = []) {
    await this._init();
    if (!Array.isArray(currentFolders)) fail("Current snapshot folders must be an array.");
    const keep = new Set(this.activeSnapshots);
    for (const folder of currentFolders) {
      assertString(folder, "Snapshot folder", 2000);
      const real = resolve(folder);
      if (!localPathIsWithin(real, this.pluginDir)) fail("Snapshot cleanup may only use folders in the catalog's host-owned folder.");
      assertNoSymlinkPath(real, this.dir);
      keep.add(real);
    }
    const removed = [];
    for (const pluginEntry of readdirSync(this.pluginDir, { withFileTypes: true })) {
      if (pluginEntry.isSymbolicLink()) fail(`Host-owned plugin path contains a symlink: ${pluginEntry.name}`);
      if (!pluginEntry.isDirectory()) continue;
      const pluginFolder = join(this.pluginDir, pluginEntry.name);
      for (const revisionEntry of readdirSync(pluginFolder, { withFileTypes: true })) {
        if (revisionEntry.isSymbolicLink()) fail(`Host-owned plugin path contains a symlink: ${revisionEntry.name}`);
        if (!revisionEntry.isDirectory()) continue;
        const snapshot = join(pluginFolder, revisionEntry.name);
        if (keep.has(snapshot)) continue;
        rmSync(snapshot, { recursive: true, force: true });
        removed.push(snapshot);
      }
    }
    return removed;
  }
}

export default PluginCatalog;
