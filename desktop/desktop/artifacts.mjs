import { roleOfMember, projectAllowed, hasAction } from "./link/team.mjs";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { accessSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { writeAtomic } from "./atomic-write.mjs";
import { tracked } from "./stall-watch.mjs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { absoluteFilePath, chunk, fileDetails, nameKind, publicFile, thumbnail } from "./artifact-files.mjs";
import { safeName } from "./link/uploads.mjs";
import { byFolderThenName, firstAfter } from "./link/workspace-paths.mjs";
import { MAX_MARKDOWN_BYTES } from "./link/methods.mjs";
import { profileFiles } from "./bot-profile-files.mjs";

const pageSize = 50;
const unavailable = () => new Error("This artifact is unavailable.");
const asKey = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
const fromKey = (token) => JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
const belongs = (chat, botId) => chat.botId === botId || chat.botIds?.includes(botId);
const media = (item) => ["image", "video", "audio"].includes(item.kind);
const markdownName = /\.(?:md|markdown|mdown|mdx|mkd|mkdn|mkdown|mdwn)$/i;
const byTime = (a, b) => b.time - a.time || a.id.localeCompare(b.id);
const beneath = (base, path) => {
  const rel = relative(base, path);
  return rel !== "" && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
};

// A new inode with the old mode alone would silently drop a file's ACL or change its group.
function replaceMarkdown(info, markdown, changed) {
  const original = lstatSync(info.path, { bigint: true });
  if (process.getuid && original.uid !== BigInt(process.getuid())) throw new Error("You don't own this file. Download a copy instead.");
  writeAtomic(info.path, markdown, { rename: (temp, path) => {
    if (process.platform === "linux") {
      execFileSync("/bin/cp", ["--attributes-only", "--preserve=mode,ownership", "--", path, temp], { stdio: "ignore" });
    } else {
      // CopyFileW copies security attributes on Windows. BSD cp -p preserves macOS ACLs.
      if (process.platform === "win32") copyFileSync(path, temp);
      else execFileSync("/bin/cp", ["-p", path, temp], { stdio: "ignore" });
      writeFileSync(temp, markdown, { flush: true });
    }
    const copy = lstatSync(temp, { bigint: true });
    if (copy.uid !== original.uid || copy.gid !== original.gid || copy.mode !== original.mode || copy.nlink !== 1n) {
      throw new Error("Can't preserve this file's permissions. Download a copy instead.");
    }
    const latest = fileDetails(path);
    if (latest?.identity !== info.identity || latest.path !== path || latest.version !== info.version || latest.links !== 1 ||
        lstatSync(path, { bigint: true }).ctimeNs !== original.ctimeNs) throw changed();
    renameSync(temp, path);
  } });
}

export class Artifacts {
  constructor(workspace) {
    this.ws = workspace;
    this.file = join(workspace.dir, "artifacts.json");
    this.revision = 0;
    this.db = workspace.sqlite?.db;
    this.dirty = new Set();
    this.deleted = new Set();
    this._knownCache = null;
    // The table and its initial import are one transaction. Keep the old file intact
    // for rollback, but never reimport it after deletion of the last indexed row.
    const migrated = this.db?.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='artifact_index'").get();
    this.indexed = Boolean(migrated || existsSync(this.file));
    this.rows = migrated
      ? Array.from(this.db.prepare("SELECT data FROM artifact_index ORDER BY rowid").iterate(), row => JSON.parse(row.data))
      : this.indexed ? JSON.parse(readFileSync(this.file, "utf8")) : [];
    if (this.db && !migrated && this.indexed) this.persist(true);
    this.reindex();
  }

  reindex() {
    this.indexedRows = this.rows;
    this.indexedLength = 0;
    this.byPath = new Map();
    this.positionById = new Map();
    for (const row of this.rows) this.indexRow(row);
  }

  indexRow(row) {
    this.positionById.set(row.id, this.indexedLength++);
    let rows = this.byPath.get(row.path);
    if (!rows) this.byPath.set(row.path, rows = []);
    rows.push(row);
  }

  // A replacement or prune can be visible to project reads before the next save.
  ensureIndex() {
    if (this.rows !== this.indexedRows || this.rows.length !== this.indexedLength) this.reindex();
  }

  rowById(id) {
    const position = this.positionById.get(id);
    const row = position === undefined ? undefined : this.rows[position];
    return row?.id === id ? row : undefined;
  }

  persist(replace) {
    const db = this.db;
    if (!db) return writeAtomic(this.file, JSON.stringify(this.rows));
    db.exec("SAVEPOINT artifact_write");
    try {
      if (!this.upsert) {
        db.exec(`CREATE TABLE IF NOT EXISTS artifact_index (id TEXT PRIMARY KEY, data TEXT NOT NULL)`);
        this.upsert = db.prepare("INSERT INTO artifact_index(id,data) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data");
      }
      if (replace) db.exec("DELETE FROM artifact_index");
      else if (this.deleted.size) {
        const remove = db.prepare("DELETE FROM artifact_index WHERE id=?");
        for (const id of this.deleted) remove.run(id);
      }
      for (const row of replace ? this.rows : this.dirty) this.upsert.run(row.id, JSON.stringify(row));
      db.exec("RELEASE artifact_write");
    } catch (error) {
      this.upsert = null;
      db.exec("ROLLBACK TO artifact_write; RELEASE artifact_write");
      throw error;
    }
  }

  save(row) {
    this._knownCache = null;
    if (row) this.dirty.add(row);
    else { this.replace = true; this.reindex(); }
    if (!this.collecting) this.flush();
  }

  flush() {
    if (!this.replace && !this.dirty.size && !this.deleted.size) return;
    tracked("artifacts.save", () => this.persist(this.replace));
    this.deleted.clear();
    this.dirty.clear();
    this.replace = false;
    this.revision++;
  }

  batch(fn) {
    if (this.collecting) return fn();
    this.collecting = true;
    try { return fn(); }
    finally {
      this.collecting = false;
      this.flush();
    }
  }

  chat(id) { return this.ws.state.chats.find((chat) => chat.id === id); }

  // A phone export returns bytes rather than a host file. Keep the generated
  // document by content so that repeated exports can reuse the same copy.
  exported(file, botId = this.ws.state.bots[0]?.id) {
    if (!botId) return file;
    const bytes = typeof file.text === "string" ? Buffer.from(file.text) : Buffer.from(file.base64, "base64");
    const digest = createHash("sha256").update(bytes).digest("hex");
    const base = join(fileDetails(this.ws.dir).path, "artifact-exports");
    mkdirSync(base, { recursive: true, mode: 0o700 });
    if (fileDetails(base)?.path !== base) throw unavailable();
    const folder = join(base, digest);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (fileDetails(folder)?.path !== folder) throw unavailable();
    const path = join(folder, safeName(file.name));
    try { writeFileSync(path, bytes, { mode: 0o600, flag: "wx" }); }
    catch (error) {
      if (error.code !== "EEXIST") throw error;
      const previous = fileDetails(path);
      if (!previous || previous.path !== path || previous.size !== bytes.length || !readFileSync(path).equals(bytes)) throw new Error("The saved export changed.");
    }
    this.record(path, { botId, source: "export" });
    this.ws.notify();
    return file;
  }

  record(path, { botId, chatId, messageIndex, source, time = Date.now(), url, title }) {
    const info = fileDetails(path);
    if (!info || !this.ws.state.bots.some((bot) => bot.id === botId)) return null;
    const chat = chatId && this.chat(chatId);
    if (chatId && (!chat || !belongs(chat, botId))) return null;
    this.ensureIndex();
    let row = this.byPath.get(info.path)?.find((r) => r.botId === botId && r.chatId === chatId && r.source === source && r.messageIndex === messageIndex);
    if (row && row.identity === info.identity && row.version === info.version && row.time === time && row.url === url && row.title === title) return this.describe(row, info);
    if (!row) {
      row = { id: randomUUID(), botId, ...(chatId && { chatId }), ...(Number.isInteger(messageIndex) && { messageIndex }), source };
      this.rows.push(row);
    }
    const fresh = !row.path;
    Object.assign(row, { ...publicFile(info), ...(title && { title }), ...(url && { url }), identity: info.identity, time });
    if (fresh) this.indexRow(row);
    this.save(row);
    return this.describe(row, info);
  }

  describe(row, info) {
    const chat = row.chatId && this.chat(row.chatId);
    const { identity, ...meta } = row;
    return { ...meta, ...(chat && { chatTitle: chat.title }), ...publicFile(info), ...(row.title && { name: row.title }), ...(row.url && { url: row.url }) };
  }

  root(row) {
    if (!row || !this.ws.state.bots.some((bot) => bot.id === row.botId) || (row.chatId && !this.chat(row.chatId))) return null;
    const info = fileDetails(row.path);
    if (!info || info.path !== row.path) return null;
    if (info.identity !== row.identity) {
      // Editors often replace a document with a temporary file on save. A new
      // directory or a hard link to another file needs separate provenance.
      if (!row.kind || row.kind === "folder" || info.kind === "folder" || info.links !== 1) return null;
    }
    return { info, artifact: this.describe(row, info) };
  }

  child(row, path) {
    const root = this.root(row);
    if (root?.info.kind !== "folder" || !beneath(row.path, path)) return null;
    const info = fileDetails(path);
    // A symlink in any directory component cannot extend a shared folder.
    if (!info || info.path !== path) return null;
    const relativePath = relative(row.path, path);
    const artifact = { ...this.describe(row, info), id: "child:" + asKey([row.id, relativePath]) };
    return { info, artifact };
  }

  entry(id, allowed = () => true, chatId) {
    if (typeof id !== "string" || id.length > 4096) return null;
    this.ensureIndex();
    if (id.startsWith("child:")) {
      let base, child;
      try {
        [base, child] = fromKey(id.slice(6));
      } catch { return null; }
      const row = this.rowById(base);
      if (!row || !allowed(row) || typeof child !== "string" || isAbsolute(child) || child.split(/[\\/]/).includes("..")) return null;
      return this.child(row, join(row.path, child));
    }
    const priority = (a, b) => (chatId ? Number(b.chatId === chatId) - Number(a.chatId === chatId) : 0) || byTime(a, b);
    const path = absoluteFilePath(id);
    const exact = path ? [...(this.byPath.get(path) ?? [])] : [];
    const named = this.rowById(id);
    if (named && named.path !== path) exact.push(named);
    for (const row of exact.sort(priority)) {
      if (!allowed(row)) continue;
      const found = this.root(row);
      if (found) return found;
    }
    if (!path) return null;
    const canonical = fileDetails(path)?.path;
    if (!canonical) return null;
    // System aliases may name an indexed root, but cannot extend a shared folder.
    if (canonical !== path) {
      const rows = this.byPath.get(canonical) ?? [];
      const row = (chatId ? rows.toSorted(priority) : rows).find(allowed);
      return row ? this.root(row) : null;
    }
    // Nested shares used to be visited in index order for open, chat order for resolve.
    const parents = [];
    for (let at = path; dirname(at) !== at; ) {
      at = dirname(at);
      for (const row of this.byPath.get(at) ?? []) parents.push(row);
    }
    parents.sort(chatId ? priority : (a, b) => this.positionById.get(a.id) - this.positionById.get(b.id));
    for (const row of parents) {
      if (!allowed(row)) continue;
      const entry = this.child(row, path);
      if (entry) return entry;
    }
    return null;
  }

  /** Direct owner-only access to any readable file or folder on the computer by absolute path. */
  direct(raw, chat, botId) {
    const path = absoluteFilePath(raw);
    if (!path) return null;
    const info = fileDetails(path);
    if (!info) return null;
    return { info, artifact: this.directArtifact(info, chat, botId) };
  }

  directArtifact(info, chat, botId) {
    const resolvedBotId = botId ?? chat?.botId ?? this.ws.state.bots[0]?.id ?? "";
    return {
      id: info.path,
      botId: resolvedBotId,
      ...(chat && { chatId: chat.id, chatTitle: chat.title }),
      source: "tool",
      time: Number.isFinite(info.mtime) ? Math.floor(info.mtime) : 0,
      ...publicFile(info),
    };
  }

  /**
   * A test for whether an id still names something in the index: (id) => boolean. It reads no
   * file, so it is cheap enough for every snapshot; `entry` is the check that looks at the disk.
   * Cached until `rows` or `revision` changes.
   */
  known() {
    const rows = this.rows;
    const len = rows.length;
    const first = len ? rows[0]?.id : undefined;
    const last = len ? rows[len - 1]?.id : undefined;
    const cached = this._knownCache;
    if (
      cached &&
      !this.collecting &&
      cached.rows === rows &&
      cached.len === len &&
      cached.first === first &&
      cached.last === last &&
      cached.revision === this.revision
    ) {
      return cached.fn;
    }
    const ids = new Set();
    for (let i = 0; i < len; i++) ids.add(rows[i].id);
    const fn = (id) => {
      if (typeof id !== "string") return false;
      if (!id.startsWith("child:")) return ids.has(id);
      try { return ids.has(fromKey(id.slice(6))[0]); }
      catch { return false; }
    };
    if (!this.collecting) this._knownCache = { rows, len, first, last, revision: this.revision, fn };
    return fn;
  }

  list({ botId, chatId, kind, folder, cursor } = {}) {
    if (typeof botId !== "string" || (kind !== undefined && !["files", "media"].includes(kind))) throw new Error("Choose a bot and a valid filter.");
    const allowed = (r) => r.botId === botId && (!chatId || r.chatId === chatId);
    if (folder) return this.folderPage({ botId, chatId, kind, folder, cursor, allowed });
    const items = [];
    const gone = new Set();
    for (const row of this.rows) {
      if (!allowed(row)) continue;
      const found = this.root(row);
      if (found) items.push(found.artifact);
      else gone.add(row.id);
    }
    if (gone.size) {
      this.rows = this.rows.filter((r) => {
        if (!gone.has(r.id)) return true;
        this.deleted.add(r.id);
        this.dirty.delete(r);
        return false;
      });
      this.reindex();
      this._knownCache = null;
      if (!this.collecting) this.flush();
    }
    let after;
    const scope = [botId, chatId || "", kind || "", ""];
    if (cursor) {
      try {
        const [key, time, id] = fromKey(cursor);
        if (JSON.stringify(key) !== JSON.stringify(scope) || !Number.isFinite(time) || typeof id !== "string") throw new Error();
        after = { time, id };
      } catch { throw new Error("Invalid artifact cursor."); }
    }
    const sorted = items.filter((item) => (!kind || media(item) === (kind === "media")) && (!after || byTime(item, after) > 0)).sort(byTime);
    const page = sorted.slice(0, pageSize);
    const last = page.at(-1);
    return { items: page, nextCursor: sorted.length > pageSize ? asKey([scope, last.time, last.id]) : null };
  }

  /**
   * One page of a folder: folders first, then names in natural order, 50 at a time. The order needs no
   * look at each entry, so the folder is read once (names and types) and only the page's entries are
   * looked at (fileDetails: kind, size, the no-link check). `remaining` counts the entries after the page.
   * The cursor names the last entry of the page ({ kind, name }): the next page starts at the first entry
   * after it in the order, so an entry removed or renamed above it moves nothing out of sight.
   */
  folderPage({ botId, chatId, kind, folder, cursor, allowed }) {
    const scope = [botId, chatId || "", kind || "", folder];
    let after = null;
    if (cursor) {
      try {
        const key = fromKey(cursor);
        const last = Array.isArray(key) && key.length === 3 ? { kind: key[1], name: key[2] } : null;
        if (!last || JSON.stringify(key[0]) !== JSON.stringify(scope) || (last.kind !== "file" && last.kind !== "folder") || typeof last.name !== "string" || !last.name) throw new Error();
        after = last;
      } catch { throw new Error("Invalid artifact cursor."); }
    }
    const indexed = this.entry(folder, allowed);
    let base;
    let describe;
    if (indexed?.info.kind === "folder") {
      const id = indexed.artifact.id;
      const row = this.rowById(id.startsWith("child:") ? fromKey(id.slice(6))[0] : id);
      // The shared folder itself, checked once for the whole page rather than once for each entry.
      const root = this.root(row);
      if (root?.info.kind !== "folder") throw unavailable();
      base = indexed.info.path;
      describe = (info) => ({ ...this.describe(row, info), id: "child:" + asKey([row.id, relative(row.path, info.path)]) });
    } else {
      const direct = this.direct(folder, chatId ? this.chat(chatId) : undefined, botId);
      if (direct?.info.kind !== "folder") throw unavailable();
      base = direct.info.path;
      const chat = chatId ? this.chat(chatId) : undefined;
      describe = (info) => this.directArtifact(info, chat, botId);
    }
    const names = [];
    for (const dirent of readdirSync(base, { withFileTypes: true })) {
      if (!dirent.isFile() && !dirent.isDirectory()) continue;
      const shown = nameKind(dirent.name, dirent.isDirectory());
      if (kind && media(shown) !== (kind === "media")) continue;
      names.push({ name: dirent.name, kind: shown.kind === "folder" ? "folder" : "file" });
    }
    names.sort(byFolderThenName);
    const from = after ? firstAfter(names, after) : 0;
    const page = names.slice(from, from + pageSize);
    const items = [];
    for (const { name } of page) {
      const path = join(base, name);
      const info = fileDetails(path);
      // Gone since the read, or a link in the way: left out, as before.
      if (!info || info.path !== path) continue;
      const item = describe(info);
      if (item) items.push(item);
    }
    const remaining = Math.max(0, names.length - from - page.length);
    const last = page.at(-1);
    return { items, nextCursor: remaining && last ? asKey([scope, last.kind, last.name]) : null, remaining };
  }

  // Invitations can change without an index revision. Share decisions only within one synchronous call.
  memberAccess(memberId) {
    const checked = new Map();
    return (chatId) => {
      if (!chatId) return false;
      if (!checked.has(chatId)) checked.set(chatId, this.ws.inChat(chatId, memberId));
      return checked.get(chatId);
    };
  }

  /** An indexed file, or for the owner any readable file by path. `memberId` limits it to that member's chats. */
  open(id, memberId) {
    if (!memberId) return this.entry(id) ?? this.direct(id);
    const role = roleOfMember(this.ws.teamOf?.(), memberId);
    if (hasAction(role?.perms, "projects", "files") &&
      this.ws.state.projects?.some(p => projectAllowed(role, p.id) && p.artifacts?.includes(id))) {
      return this.entry(id);
    }
    const inChat = this.memberAccess(memberId);
    return this.entry(id, row => inChat(row.chatId));
  }

  read(id, options, memberId) {
    const entry = this.open(id, memberId);
    if (!entry) throw unavailable();
    const result = chunk(entry.info, entry.artifact, options);
    if (!result.offset && markdownName.test(entry.info.name) && (memberId || !this.editableMarkdown(entry))) result.markdownReadOnly = true;
    return result;
  }

  editableMarkdown({ info, artifact }) {
    if (info.kind !== "file" || !markdownName.test(info.name) || artifact.url || info.links !== 1 || !(info.mode & 0o222) || (info.mode & 0o7000)) return false;
    if (process.getuid && lstatSync(info.path).uid !== process.getuid()) return false;
    // Managed documents (including approved plans and bot instructions) have their own save and revision rules.
    const home = realpathSync(this.ws.dir);
    if (!beneath(home, info.path)) return true;
    const parts = relative(home, info.path).split(sep);
    if (parts[0] === "link" && parts[1] === "uploads") return true;
    if (!["files", "uploads", "channel-attachments"].includes(parts[0])) return false;
    return !(parts[0] === "files" && parts.length === 3 && profileFiles.some(file => file.toUpperCase() === info.name.toUpperCase()));
  }

  saveMarkdown(id, { version, markdown } = {}) {
    const entry = this.open(id);
    if (!entry) throw unavailable();
    if (!this.editableMarkdown(entry)) throw new Error("This file is read-only here. Download a copy instead.");
    const { info } = entry;
    if (typeof markdown !== "string" || markdown.includes("\0")) throw new Error("Choose a Markdown document.");
    if (info.size > MAX_MARKDOWN_BYTES || Buffer.byteLength(markdown) > MAX_MARKDOWN_BYTES) throw new Error("Markdown files must fit in 2 MB.");
    const changed = () => new Error("The file changed. Download your edits before reopening it.");
    if (!version || info.version !== version) throw changed();
    accessSync(info.path, constants.W_OK);
    replaceMarkdown(info, markdown, changed);
    const saved = fileDetails(info.path);
    if (!saved?.version) throw unavailable();
    this.revision++;
    this.ws.notify();
    return { version: saved.version };
  }

  thumbnail(id, options, nativeImage, memberId) {
    const entry = this.open(id, memberId);
    return entry ? thumbnail(entry.info, options?.size ?? 160, nativeImage) : null;
  }

  resolve({ chatId, paths }, memberId) {
    const chat = this.chat(chatId);
    if (!chat || !Array.isArray(paths) || paths.length < 1 || paths.length > 20) throw new Error("Choose a chat and up to 20 paths.");
    const inChat = memberId && this.memberAccess(memberId);
    if (inChat && !inChat(chatId)) throw unavailable();
    const allowed = row => belongs(chat, row.botId) && (!inChat || inChat(row.chatId));
    const ownerChat = !memberId && (!chat.createdBy || chat.createdBy === "owner");
    return {
      items: paths.map((path) => {
        const indexed = this.entry(path, allowed, chatId);
        if (indexed) return indexed.artifact;
        return ownerChat ? this.direct(path, chat)?.artifact ?? null : null;
      }),
    };
  }
}
