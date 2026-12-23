// Convert an existing full Botkins host into a Node host:
// - Inspect everything local (grouped by bots + shared workspace resources)
// - Build & validate a per-bot plan (move to an online same-owner host, keep locally as shared bot, or delete)
// - Snapshot local workspace data before any mutation, with one-click undo (preserving phone link & vault)
// - Chunked, verified, idempotent bot transfer over same-owner teamwork-peers (verify-before-delete, routine de-dupe)
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { detectSensitiveKind, isChildRelation } from "./continuity-guard.mjs";
import { profileFiles, readProfile } from "./bot-profile-files.mjs";
import { rebuildDomainsForBot, rebuildPeopleIndexForBot } from "./people-graph.mjs";
import { readRetainedTracesRaw, readTracesRaw, sanitizeTracesRaw, writeTracesRaw } from "./proactive-traces.mjs";
import { conversations } from "./link/main-chat.mjs";
import { assignInstall, forgetBotSwitches, grantSharedSkill, sharedSkillOff } from "./link/install-bots.mjs";
import { parseSkill } from "./link/skill-format.mjs";
import { isGroup, groupMinimum, memberSessionId } from "./groups.mjs";
import { holderSessions } from "./providers/sessions.mjs";
import { helperSessionId } from "./teamwork.mjs";
import { nextTime } from "./panels.mjs";
import { readWorkspace } from "./workspace-file.mjs";
import { readWorkspaceState } from "./workspace-sqlite.mjs";
import { peerCapabilities } from "./remote-teamwork.mjs";
import { readFeedTaste, writeFeedTaste } from "./feed-upkeep.mjs";
import {
  assertNoSymlinksInData,
  FILES_MAX_BYTES,
  goalDirPath,
  markGoalLetterRead,
  readLetterReadState,
  SAFE_GOAL_ID_RE,
} from "./goal-workspaces.mjs";
import {
  CONTINUITY_CAPABILITY,
  exportOwnerBankSlice,
  importOwnerBankSlice,
  ownerScopeDir,
  readJsonlFile,
  rebuildMemoryFtsIndex,
  remapContinuityEntryProvenance,
  stampMigratedMarker,
  writeJsonlFile,
} from "./memory-tier.mjs";

export { CONTINUITY_CAPABILITY };
export const CONVERT_SCHEMA_VERSION = 2;
export const MIGRATION_RECEIPT_VERSION = 2;
export const DELETE_CONFIRM_PHRASE = "DELETE";
export const CHUNK_BYTES = 48 * 1024; // Fits comfortably under teamwork-peers 160 KiB envelope after JSON/encryption
export const MAX_TRANSFER_BYTES = 24 * 1024 * 1024;
export const MAX_TRANSFER_CHUNKS = 600;
export const MAX_GOAL_ATTACHMENT_BYTES = FILES_MAX_BYTES;
const SNAPSHOTS_DIR = "node-convert-snapshots";
const STAGING_DIR = "node-convert-staging";
const VALID_ACTIONS = new Set(["move", "keep", "delete"]);
const CONTINUITY_EXCLUDED_TOP = new Set([
  "MEMORY.md",
  "feed-taste.md",
  "traces.jsonl",
  "derived",
  ".undo",
  ".staged",
  ".staging",
  ".upkeep-state.json",
  ".migrated.json",
]);
const SAFE_ID_RE = /^[\w-]{1,120}$/;
const SAFE_JSONL_PAGE_RE = /^[\w.-]{1,120}\.jsonl$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

const safeText = (value, max = 80) =>
  typeof value === "string"
    ? value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max)
    : "";

const sha256 = (value) =>
  createHash("sha256")
    .update(typeof value === "string" || Buffer.isBuffer(value) ? value : JSON.stringify(value))
    .digest("hex");

function sha256FileInfo(filePath) {
  const hash = createHash("sha256");
  const buf = Buffer.allocUnsafe(CHUNK_BYTES);
  const fd = openSync(filePath, "r");
  let bytes = 0;
  try {
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hash.update(n === buf.length ? buf : buf.subarray(0, n));
      bytes += n;
    }
  } finally {
    closeSync(fd);
  }
  return { sha256: hash.digest("hex"), bytes };
}

function isSafeRelPath(relPath) {
  if (typeof relPath !== "string" || !relPath || relPath.length > 300) return false;
  if (relPath.startsWith("/") || relPath.includes("\\") || relPath.includes("\0")) return false;
  const parts = relPath.split("/");
  for (const part of parts) {
    if (!part || part === "." || part === "..") return false;
  }
  return true;
}

function isSafeGoalTextRelPath(relPath) {
  if (!isSafeRelPath(relPath) || relPath.endsWith(".tmp")) return false;
  if (relPath === "GOAL.md" || relPath === "progress.jsonl" || relPath === "study.json") return true;
  if (relPath.startsWith("briefs/") || relPath.startsWith("notes/")) return true;
  return false;
}

function isSafeGoalAttachmentRelPath(relPath) {
  if (!isSafeRelPath(relPath) || relPath.endsWith(".tmp")) return false;
  return relPath.startsWith("files/") && relPath.length > "files/".length;
}

const SAFE_FRAME_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_FRAME_VERSION_FILE_RE = /^versions\/(v[1-9]\d*)\/(index\.html|data\.json|version\.json|db\.sqlite)$/;
const FRAME_DB_MAX_BYTES = 16 * 1024 * 1024;
const FRAME_TEXT_BLOB_MAX_BYTES = 512 * 1024;
const FRAME_TOTAL_BLOB_MAX_BYTES = 256 * 1024 * 1024;

function isSafeFrameBlobRelPath(relPath) {
  if (typeof relPath !== "string" || !relPath) return false;
  return relPath === "db.sqlite" || SAFE_FRAME_VERSION_FILE_RE.test(relPath);
}

function frameBlobKeyOf(frameId, relPath) {
  return `frame:${frameId}:${relPath}`;
}

function frameBlobMaxBytes(relPath) {
  return relPath === "db.sqlite" || relPath.endsWith("/db.sqlite")
    ? FRAME_DB_MAX_BYTES
    : FRAME_TEXT_BLOB_MAX_BYTES;
}

function resolveFrameBlobSourcePath(wsDir, frameId, relPath) {
  if (!SAFE_FRAME_ID_RE.test(frameId) || !isSafeFrameBlobRelPath(relPath)) {
    throw new Error(`Unsafe panel frame blob path: ${relPath}`);
  }
  const framesRoot = join(wsDir, "frames");
  if (relPath === "db.sqlite") return join(framesRoot, `${frameId}.db`);
  const match = SAFE_FRAME_VERSION_FILE_RE.exec(relPath);
  return join(framesRoot, `${frameId}.versions`, match[1], match[2]);
}

function isFrameSqliteBlobPath(relPath) {
  return relPath === "db.sqlite" || relPath.endsWith("/db.sqlite");
}

function validateImportedSqliteFile(filePath) {
  if (!existsSync(filePath)) throw new Error("Imported panel database is missing.");
  const size = statSync(filePath).size;
  if (size <= 0 || size > FRAME_DB_MAX_BYTES) {
    throw new Error("Imported panel database exceeds the 16 MiB size limit or is empty.");
  }
  let db;
  try {
    db = new DatabaseSync(filePath, { readOnly: true, allowExtension: false, timeout: 2000 });
    const row = db.prepare("PRAGMA quick_check(1);").get();
    const result = row ? Object.values(row)[0] : null;
    if (result !== "ok") {
      throw new Error("Imported panel database failed integrity check.");
    }
  } catch (error) {
    if (error instanceof Error && /integrity check|size limit/i.test(error.message)) throw error;
    throw new Error("Imported panel database is corrupt or unreadable.");
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

function collectFrameForBundle(ws, entry, includeV2Blobs = true, snapshotOptions = null) {
  const framesRoot = join(ws.dir, "frames");
  const htmlPath = join(framesRoot, entry.id + ".html");
  if (!existsSync(htmlPath)) return null;
  const dataPath = join(framesRoot, entry.id + ".json");
  const html = readFileSync(htmlPath, "utf8");
  const data = existsSync(dataPath) ? JSON.parse(readFileSync(dataPath, "utf8")) : undefined;
  if (!includeV2Blobs) {
    return { id: entry.id, owner: entry.owner, html, ...(data !== undefined && { data }) };
  }

  const snapDir = snapshotOptions?.frameBlobSnapshotDir ?? null;
  const snapSources = snapshotOptions?.frameBlobSources ?? null;
  const captureBlob = (relPath, srcPath) => {
    assertNoSymlinksInData(ws.dir, srcPath);
    let readPath = srcPath;
    if (snapDir && snapSources) {
      const key = frameBlobKeyOf(entry.id, relPath);
      const copyPath = join(snapDir, `${sha256(key).slice(0, 32)}.blob`);
      copyFileSync(srcPath, copyPath);
      try { chmodSync(copyPath, 0o600); } catch {}
      snapSources.set(key, copyPath);
      readPath = copyPath;
    }
    const info = sha256FileInfo(readPath);
    if (info.bytes > frameBlobMaxBytes(relPath)) {
      throw new Error(`Panel frame asset ${relPath} exceeds size limit.`);
    }
    return info;
  };

  // Recover any interrupted panel rollback before snapshotting/exporting frame assets.
  ws.frames?.recoverPendingRollback?.(entry.id);
  const blobs = [];
  let totalBytes = 0;

  const dbPath = join(framesRoot, entry.id + ".db");
  const hasDbFile = existsSync(dbPath) && !lstatSync(dbPath).isSymbolicLink();
  if (hasDbFile) {
    assertNoSymlinksInData(ws.dir, dbPath);
    const hasWal = existsSync(dbPath + "-wal");
    const isOpen = ws.frames?.sqlite?.handles?.has(entry.id) === true;
    const key = frameBlobKeyOf(entry.id, "db.sqlite");
    if (hasWal || isOpen) {
      // Capture a consistent standalone SQLite snapshot (`VACUUM INTO`), which recovers any
      // unopened post-restart WAL frames and produces deterministic bytes for both streaming
      // and pre-deletion source fingerprint checks.
      let tempSnap = null;
      const snapTarget =
        snapDir && snapSources
          ? join(snapDir, `${sha256(key).slice(0, 32)}.blob`)
          : (tempSnap = join(framesRoot, `.export-snap-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.sqlite`));
      try {
        if (ws.frames?.sqlite?.snapshotTo) {
          ws.frames.sqlite.snapshotTo(entry.id, snapTarget);
        } else {
          copyFileSync(dbPath, snapTarget);
        }
        if (snapDir && snapSources) snapSources.set(key, snapTarget);
        const info = sha256FileInfo(snapTarget);
        if (info.bytes > FRAME_DB_MAX_BYTES) {
          throw new Error(`Panel database for frame ${entry.id} exceeds 16 MiB cap.`);
        }
        totalBytes += info.bytes;
        blobs.push({ relPath: "db.sqlite", sha256: info.sha256, bytes: info.bytes });
      } finally {
        if (tempSnap) rmSync(tempSnap, { force: true });
      }
    } else {
      const info = captureBlob("db.sqlite", dbPath);
      totalBytes += info.bytes;
      blobs.push({ relPath: "db.sqlite", sha256: info.sha256, bytes: info.bytes });
    }
  }

  let liveVersion = null;
  const versionsRoot = join(framesRoot, `${entry.id}.versions`);
  if (existsSync(versionsRoot) && !lstatSync(versionsRoot).isSymbolicLink()) {
    const livePath = join(versionsRoot, "live");
    if (existsSync(livePath) && !lstatSync(livePath).isSymbolicLink()) {
      const raw = readFileSync(livePath, "utf8").trim();
      if (/^v[1-9]\d*$/.test(raw)) liveVersion = raw;
    }
    for (const dirEntry of readdirSync(versionsRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!/^v[1-9]\d*$/.test(dirEntry.name) || dirEntry.isSymbolicLink() || !dirEntry.isDirectory()) continue;
      const vDir = join(versionsRoot, dirEntry.name);
      for (const fileName of ["index.html", "data.json", "version.json", "db.sqlite"]) {
        const full = join(vDir, fileName);
        if (!existsSync(full) || lstatSync(full).isSymbolicLink()) continue;
        const relPath = `versions/${dirEntry.name}/${fileName}`;
        const info = captureBlob(relPath, full);
        totalBytes += info.bytes;
        if (totalBytes > FRAME_TOTAL_BLOB_MAX_BYTES) {
          throw new Error(`Panel frame assets exceed ${FRAME_TOTAL_BLOB_MAX_BYTES} byte limit.`);
        }
        blobs.push({ relPath, sha256: info.sha256, bytes: info.bytes });
      }
    }
  }
  blobs.sort((a, b) => a.relPath.localeCompare(b.relPath));

  return {
    id: entry.id,
    owner: entry.owner,
    html,
    ...(data !== undefined && { data }),
    ...(entry.sqlite || hasDbFile ? { sqlite: true } : {}),
    ...(liveVersion ? { liveVersion } : {}),
    ...(blobs.length > 0 ? { blobs } : {}),
  };
}

function botGoalsOf(ws, botId) {
  const allGoals = (ws.state?.board ?? []).filter((item) => item.kind === "goal");
  const ownedTopIds = new Set(
    allGoals.filter((g) => g.botId === botId && !g.parentGoalId).map((g) => g.id),
  );
  const owned = allGoals.filter(
    (g) => g.botId === botId || (g.parentGoalId && ownedTopIds.has(g.parentGoalId)),
  );
  // Parents before subgoals for deterministic import and parentGoalId remapping.
  owned.sort((a, b) => {
    const aSub = a.parentGoalId ? 1 : 0;
    const bSub = b.parentGoalId ? 1 : 0;
    if (aSub !== bSub) return aSub - bSub;
    const diff = (a.createdAt ?? 0) - (b.createdAt ?? 0);
    return diff !== 0 ? diff : String(a.id).localeCompare(String(b.id));
  });
  return owned;
}

function readGoalFolderForBundle(ws, goalId) {
  const textFiles = {};
  const attachments = [];
  if (!ws?.dir || !SAFE_GOAL_ID_RE.test(String(goalId ?? ""))) {
    return { textFiles, attachments };
  }
  const root = goalDirPath(ws.dir, goalId);
  if (!existsSync(root)) return { textFiles, attachments };
  try {
    assertNoSymlinksInData(ws.dir, root);
  } catch {
    return { textFiles, attachments };
  }

  for (const topFile of ["GOAL.md", "progress.jsonl", "study.json"]) {
    const p = join(root, topFile);
    if (!existsSync(p)) continue;
    try {
      const st = lstatSync(p);
      if (st.isFile() && !st.isSymbolicLink()) {
        textFiles[topFile] = readFileSync(p, "utf8");
      }
    } catch {}
  }

  const walkText = (subDir) => {
    const dir = join(root, subDir);
    if (!existsSync(dir)) return;
    const walk = (cur, prefix) => {
      for (const entry of readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.isSymbolicLink() || entry.name.endsWith(".tmp")) continue;
        const full = join(cur, entry.name);
        const rel = `${prefix}/${entry.name}`;
        if (entry.isDirectory()) {
          walk(full, rel);
        } else if (entry.isFile()) {
          textFiles[rel] = readFileSync(full, "utf8");
        }
      }
    };
    walk(dir, subDir);
  };
  walkText("briefs");
  walkText("notes");

  const filesRoot = join(root, "files");
  if (existsSync(filesRoot)) {
    let totalAttachmentBytes = 0;
    const walkFiles = (cur, prefix) => {
      for (const entry of readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.isSymbolicLink() || entry.name.endsWith(".tmp")) continue;
        const full = join(cur, entry.name);
        const rel = `${prefix}/${entry.name}`;
        if (entry.isDirectory()) {
          walkFiles(full, rel);
        } else if (entry.isFile()) {
          const { sha256: digest, bytes } = sha256FileInfo(full);
          totalAttachmentBytes += bytes;
          if (totalAttachmentBytes > FILES_MAX_BYTES) {
            throw new Error(`Goal ${goalId} attachments exceed the ${FILES_MAX_BYTES} byte limit.`);
          }
          attachments.push({ relPath: rel, sha256: digest, bytes });
        }
      }
    };
    walkFiles(filesRoot, "files");
  }

  const sortedTextFiles = Object.fromEntries(
    Object.entries(textFiles).sort(([a], [b]) => a.localeCompare(b)),
  );
  attachments.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return { textFiles: sortedTextFiles, attachments };
}

function readBotGoalsForBundle(ws, botId) {
  const goals = botGoalsOf(ws, botId);
  if (!goals.length) return [];
  const readStateAll = ws?.dir ? readLetterReadState(ws.dir) : {};
  return goals.map((goal) => {
    const { textFiles, attachments } = readGoalFolderForBundle(ws, goal.id);
    const goalReadState = readStateAll?.[goal.id];
    const letterReadState =
      goalReadState && typeof goalReadState === "object" && Object.keys(goalReadState).length > 0
        ? Object.fromEntries(Object.entries(goalReadState).sort(([a], [b]) => a.localeCompare(b)))
        : undefined;
    return {
      item: structuredClone(goal),
      textFiles,
      attachments,
      ...(letterReadState && { letterReadState }),
    };
  });
}

export function bundleHasContinuityData(bundle) {
  if (!bundle || typeof bundle !== "object") return false;
  if (continuityHasData(bundle.continuity ?? {}, bundle.goals ?? [])) return true;
  return Object.values(bundle.frames ?? {}).some(
    (f) => f && (f.sqlite || f.liveVersion || (Array.isArray(f.blobs) && f.blobs.length > 0)),
  );
}

function stagingDirForTransfer(wsDir, transferId) {
  return join(wsDir, STAGING_DIR, sha256(transferId).slice(0, 24));
}

function cleanupTransferStaging(wsDir, transferId) {
  if (wsDir && transferId) {
    rmSync(stagingDirForTransfer(wsDir, transferId), { recursive: true, force: true });
  }
}

/** Deterministic JSON serialization with sorted object keys for cross-host checksum verification. */
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(value[k])).join(",") + "}";
}

function ownedBotChats(ws, botId) {
  return ws.state.chats.filter((chat) => chat.botId === botId && !isGroup(chat));
}

function savedForkEntries(chat) {
  if (!chat?.savedForks || typeof chat.savedForks !== "object") return [];
  return Object.entries(chat.savedForks)
    .filter(([forkId, fork]) => typeof forkId === "string" && fork && typeof fork === "object" && Array.isArray(fork.messages))
    .sort(([a], [b]) => a.localeCompare(b));
}

function allChatMessages(chat) {
  const out = Array.isArray(chat?.messages) ? [...chat.messages] : [];
  for (const [, fork] of savedForkEntries(chat)) {
    out.push(...fork.messages);
  }
  return out;
}

function hasProactiveCardRef(msg) {
  return Boolean(msg?.proactiveRunId) || Boolean(msg?.alert && typeof msg.alert === "object");
}

function hasRunOrCardRef(msg) {
  return Boolean(msg?.runId) || hasProactiveCardRef(msg);
}

function chatSchedulesOf(chats) {
  const list = [];
  for (const chat of chats) {
    for (const schedule of chat.schedules ?? []) {
      list.push({ chatId: chat.id, schedule });
    }
  }
  return list;
}

function declaredSkillName(content, directory) {
  return parseSkill(content.slice(0, 60000), directory).name;
}

function customSkillName(dir) {
  const file = join(dir, "SKILL.md");
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return null;
  return declaredSkillName(readFileSync(file, "utf8"), basename(dir));
}

function listCustomSkillDirs(ws) {
  const skillsDir = join(ws.dir, "skills");
  if (!existsSync(skillsDir)) return [];
  const out = [];
  for (const entry of readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const full = join(skillsDir, entry.name);
    const name = customSkillName(full);
    if (name) out.push({ name, dir: full });
  }
  return out;
}

function readSkillFiles(skillDir) {
  const rootReal = realpathSync(skillDir);
  const files = [];
  let totalBytes = 0;
  const walk = (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const st = statSync(full);
        if (st.size > 512 * 1024 || totalBytes + st.size > 2 * 1024 * 1024) continue;
        const real = realpathSync(full);
        const rel = relative(rootReal, real).replace(/\\/g, "/");
        if (!rel || rel.startsWith("..")) continue;
        const buf = readFileSync(real);
        totalBytes += buf.length;
        files.push({ relPath: rel, contentBase64: buf.toString("base64") });
      }
    }
  };
  walk(rootReal);
  return files;
}

function skillFileManifest(files) {
  return files.map(({ relPath, contentBase64 }) => ({ relPath, sha256: sha256(contentBase64) }))
    .sort((a, b) => a.relPath.localeCompare(b.relPath));
}

function listWikiPagesSafe(ws) {
  try {
    if (typeof ws.wiki?.list === "function") {
      const items = ws.wiki.list();
      return Array.isArray(items) ? items.map((item) => item.path || String(item)) : [];
    }
  } catch {}
  const wikiDir = join(ws.dir, "wiki");
  if (!existsSync(wikiDir)) return [];
  const pages = [];
  const walk = (dir, prefix = "") => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const rel = prefix ? prefix + "/" + entry.name : entry.name;
      if (entry.isDirectory()) walk(join(dir, entry.name), rel);
      else if (entry.isFile() && entry.name.endsWith(".md")) pages.push(rel);
    }
  };
  try {
    walk(wikiDir);
  } catch {}
  return pages.sort();
}

function listVaultMetadata(ws) {
  const raw = ws.vault?.entries ?? {};
  return Object.entries(raw).map(([id, entry]) => ({
    id,
    label: safeText(entry?.label, 120) || id,
    kind: safeText(entry?.kind, 40) || "secret",
    owner: safeText(entry?.owner, 120) || "",
  }));
}

function listBotProjectRefs(ws, botId, chats, panels) {
  const ids = new Set();
  for (const chat of chats) {
    if (chat.projectId) ids.add(chat.projectId);
  }
  for (const panel of panels) {
    if (panel.projectId) ids.add(panel.projectId);
  }
  const botAccessProjects = ws.state.access?.bots?.[botId]?.projects;
  if (Array.isArray(botAccessProjects)) {
    for (const id of botAccessProjects) ids.add(id);
  }
  const byId = new Map((ws.state.projects ?? []).map((p) => [p.id, p]));
  const sharedSet = new Set(ws.nodeHost?.sharedProjects ?? []);
  return [...ids]
    .map((id) => byId.get(id))
    .filter(Boolean)
    .map((project) => ({
      id: project.id,
      name: project.name,
      description: project.description ?? "",
      color: project.color ?? "",
      folder: project.folder ?? "",
      sharedOnSource: sharedSet.has(project.id),
    }));
}

function readBotProfileMap(ws, botId) {
  const out = {};
  for (const file of profileFiles) {
    try {
      const content = readProfile(ws, botId, file);
      if (content) out[file] = content;
    } catch {}
  }
  return out;
}

function isSafeWithinRoot(rootDir, targetPath, { allowMissing = false } = {}) {
  try {
    if (lstatSync(rootDir).isSymbolicLink()) return false;
    const rootReal = realpathSync(rootDir);
    const rootRealNorm = rootReal.replace(/\\/g, "/");
    const isOutside = (r) => r === ".." || r.startsWith("../") || r.startsWith("/") || /^[A-Za-z]:/.test(r);
    let base = rootDir;
    let rel = relative(rootDir, targetPath).replace(/\\/g, "/");
    if (isOutside(rel)) {
      const relReal = relative(rootReal, targetPath).replace(/\\/g, "/");
      if (isOutside(relReal)) return false;
      base = rootReal;
      rel = relReal;
    }
    if (!rel || rel === ".") return true;
    let cur = base;
    for (const part of rel.split("/")) {
      cur = join(cur, part);
      let st;
      try {
        st = lstatSync(cur);
      } catch (err) {
        return err?.code === "ENOENT" ? allowMissing : false;
      }
      if (st.isSymbolicLink()) return false;
    }
    const targetReal = realpathSync(targetPath).replace(/\\/g, "/");
    return targetReal === rootRealNorm || targetReal.startsWith(rootRealNorm + "/");
  } catch {
    return false;
  }
}

function isContinuityProvenanceRecord(obj) {
  return Boolean(
    obj &&
      typeof obj === "object" &&
      !Array.isArray(obj) &&
      ((obj.source && typeof obj.source === "object" && !Array.isArray(obj.source)) || Array.isArray(obj.bots)),
  );
}

function collectBotContinuityFiles(ws, botId) {
  if (!SAFE_ID_RE.test(botId)) return {};
  const dir = join(ws.dir, "memory", botId);
  if (!existsSync(dir) || !isSafeWithinRoot(ws.dir, dir)) return {};
  const rootReal = realpathSync(dir);
  const files = {};
  const walk = (cur) => {
    const entries = readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink() || entry.name.endsWith(".tmp")) continue;
      const full = join(cur, entry.name);
      if (!isSafeWithinRoot(ws.dir, full)) continue;
      const real = realpathSync(full);
      const rel = relative(rootReal, real).replace(/\\/g, "/");
      if (!isSafeRelPath(rel)) continue;
      const top = rel.split("/")[0];
      if (CONTINUITY_EXCLUDED_TOP.has(top)) continue;
      if (entry.isDirectory()) {
        walk(real);
      } else if (entry.isFile()) {
        const st = lstatSync(real);
        if (st.isSymbolicLink() || !st.isFile() || st.size > 4 * 1024 * 1024) continue;
        files[rel] = readFileSync(real, "utf8");
      }
    }
  };
  walk(rootReal);
  return Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)));
}

function namedEntryKey(entry) {
  if (!entry || typeof entry !== "object") return "";
  if (typeof entry.slug === "string" && entry.slug) return entry.slug;
  if (typeof entry.id === "string" && entry.id) return entry.id;
  return "";
}

function readNamedIndexJson(indexPath) {
  if (!existsSync(indexPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(indexPath, "utf8"));
    if (Array.isArray(parsed)) return parsed;
    if (parsed && typeof parsed === "object") {
      if (Array.isArray(parsed.items)) return parsed.items;
      if (Array.isArray(parsed.entries)) return parsed.entries;
      if (Array.isArray(parsed.people)) return parsed.people;
      if (Array.isArray(parsed.groups)) return parsed.groups;
    }
  } catch {}
  return [];
}

function writeNamedIndexJson(indexPath, items) {
  mkdirSync(dirname(indexPath), { recursive: true, mode: 0o700 });
  const tmp = indexPath + ".tmp";
  writeFileSync(tmp, JSON.stringify(items, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, indexPath);
}

function parseJsonlContent(content) {
  const out = [];
  for (const line of String(content ?? "").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const rec = JSON.parse(trimmed);
      if (rec && typeof rec === "object") out.push(rec);
    } catch {}
  }
  return out;
}

function sanitizeIndexEntryWithoutBots(entry, botId) {
  const safe = {};
  if (typeof entry.slug === "string" && entry.slug) safe.slug = entry.slug;
  if (typeof entry.id === "string" && entry.id) safe.id = entry.id;
  if (typeof entry.name === "string" && entry.name) safe.name = entry.name;
  if (typeof entry.label === "string" && entry.label) safe.label = entry.label;
  safe.bots = [botId];
  return safe;
}

function namedEntryMetaSignature(entry) {
  if (!entry || typeof entry !== "object") return "";
  const { bots: _bots, ...rest } = entry;
  return canonicalJson(rest);
}

function rebuildBotNamedDerivedView(ws, botId, _storeName) {
  if (!SAFE_ID_RE.test(botId)) return;
  const derivedDir = join(ws.dir, "memory", botId, "derived");
  const outPath = join(derivedDir, "people-index.md");
  if (!isSafeWithinRoot(ws.dir, outPath, { allowMissing: true })) return;
  // Delegate to canonical S4/S5 renderer: combines people + groups, sorts by closeness,
  // enforces 2,048 B UTF-8 cap, child privacy, confidence >= 0.7, and continuityGuard.
  rebuildPeopleIndexForBot(ws, botId);
  // Remove unused legacy groups-index.md if present.
  const legacyGroupsPath = join(derivedDir, "groups-index.md");
  try {
    if (existsSync(legacyGroupsPath) && isSafeWithinRoot(ws.dir, legacyGroupsPath)) {
      rmSync(legacyGroupsPath, { force: true });
    }
  } catch {}
}

function collectOwnerNamedSlice(ws, botId, storeName) {
  const storeDir = join(ownerScopeDir(ws.dir), storeName);
  if (!existsSync(storeDir) || !isSafeWithinRoot(ws.dir, storeDir)) return { index: [], pages: {} };
  const jsonIndexPath = join(storeDir, "index.json");
  const jsonlIndexPath = join(storeDir, "index.jsonl");
  const allIndex =
    existsSync(jsonIndexPath) && isSafeWithinRoot(ws.dir, jsonIndexPath)
      ? readNamedIndexJson(jsonIndexPath)
      : existsSync(jsonlIndexPath) && isSafeWithinRoot(ws.dir, jsonlIndexPath)
        ? readJsonlFile(jsonlIndexPath)
        : [];

  // Spec §3.2 S4/S5: export ONLY proven bot-scoped JSONL records; never export legacy `.md` pages
  // or follow symlinks outside the workspace.
  const pages = {};
  const matchedSlugs = new Set();
  for (const dirent of readdirSync(storeDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (dirent.isSymbolicLink() || !dirent.isFile()) continue;
    if (dirent.name === "index.jsonl" || !SAFE_JSONL_PAGE_RE.test(dirent.name)) continue;
    const full = join(storeDir, dirent.name);
    if (!isSafeWithinRoot(ws.dir, full)) continue;
    const records = readJsonlFile(full)
      .filter((entry) => entry && typeof entry.id === "string" && Array.isArray(entry.bots) && entry.bots.includes(botId))
      .map((entry) => ({ ...structuredClone(entry), bots: [botId] }))
      .sort((a, b) => a.id.localeCompare(b.id));
    if (records.length > 0) {
      pages[dirent.name] = records.map((r) => JSON.stringify(r)).join("\n") + "\n";
      matchedSlugs.add(dirent.name.slice(0, -".jsonl".length));
    }
  }

  const index = allIndex
    .filter((entry) => {
      const key = namedEntryKey(entry);
      if (!key) return false;
      if (Array.isArray(entry.bots)) return entry.bots.includes(botId);
      return matchedSlugs.has(key);
    })
    .map((entry) => {
      if (!Array.isArray(entry.bots)) {
        return sanitizeIndexEntryWithoutBots(entry, botId);
      }
      const copy = structuredClone(entry);
      const origBots = Array.isArray(entry.bots) ? entry.bots : [];
      const isChildRow = storeName === "people" && isChildRelation(copy.relation, copy.isChild === true);
      // Project only authorized summary fields into the moving bot's bundle:
      // honor bound `summaryBots` so an owner summary scoped to Bot A never leaks into Bot B's bundle
      // after Bot B contributes while sharing is on; never export child, sensitive, or other-bot summaries.
      const boundSummaryBots = Array.isArray(copy.summaryBots) ? copy.summaryBots.filter((b) => typeof b === "string" && b) : null;
      const summaryAuthorized =
        !isChildRow &&
        typeof copy.summary === "string" &&
        copy.summary.trim().length > 0 &&
        !detectSensitiveKind(copy.summary).sensitive &&
        (boundSummaryBots && boundSummaryBots.length > 0
          ? boundSummaryBots.includes(botId)
          : copy.summaryBy === botId ||
            (copy.summaryBy === "owner" && origBots.length === 1 && origBots[0] === botId) ||
            (!copy.summaryBy && origBots.length === 1 && origBots[0] === botId));
      if (!summaryAuthorized) {
        delete copy.summary;
        delete copy.summaryBy;
        delete copy.summaryBots;
      } else {
        copy.summaryBots = [botId];
      }
      copy.bots = [botId];
      return copy;
    })
    .sort((a, b) => {
      const ka = namedEntryKey(a);
      const kb = namedEntryKey(b);
      if (ka !== kb) return ka.localeCompare(kb);
      return canonicalJson(a).localeCompare(canonicalJson(b));
    });

  return {
    index,
    pages: Object.fromEntries(Object.entries(pages).sort(([a], [b]) => a.localeCompare(b))),
  };
}

function importOwnerNamedSlice(ws, targetBotId, storeName, slice, idMaps = null) {
  if (!slice || typeof slice !== "object") return;
  const incomingIndex = Array.isArray(slice.index) ? slice.index : [];
  const incomingPages = slice.pages && typeof slice.pages === "object" ? slice.pages : {};
  if (incomingIndex.length === 0 && Object.keys(incomingPages).length === 0) return;
  const storeDir = join(ownerScopeDir(ws.dir), storeName);
  if (!isSafeWithinRoot(ws.dir, storeDir, { allowMissing: true })) {
    throw new Error(`Refusing out-of-scope ${storeName} store path.`);
  }
  mkdirSync(storeDir, { recursive: true, mode: 0o700 });
  const remapOpts = idMaps ? { ...idMaps, targetBotId } : { targetBotId };

  if (incomingIndex.length > 0) {
    const indexPath = join(storeDir, "index.json");
    if (!isSafeWithinRoot(ws.dir, indexPath, { allowMissing: true })) {
      throw new Error(`Refusing out-of-scope ${storeName} index path.`);
    }
    const existing = readNamedIndexJson(indexPath);
    let dirty = false;
    for (const raw of incomingIndex) {
      const key = namedEntryKey(raw);
      if (!key) continue;
      const normalizedIncoming = isContinuityProvenanceRecord(raw)
        ? { ...remapContinuityEntryProvenance(raw, remapOpts), bots: [targetBotId] }
        : { ...structuredClone(raw), bots: [targetBotId] };
      if (typeof normalizedIncoming.summaryBy === "string" && normalizedIncoming.summaryBy && normalizedIncoming.summaryBy !== "owner") {
        normalizedIncoming.summaryBy = targetBotId;
      }
      if (typeof normalizedIncoming.summary === "string" && normalizedIncoming.summary.trim()) {
        normalizedIncoming.summaryBots = [targetBotId];
      } else {
        delete normalizedIncoming.summaryBots;
      }
      const sig = namedEntryMetaSignature(normalizedIncoming);
      const matchIdx = existing.findIndex(
        (cur) => namedEntryKey(cur) === key && namedEntryMetaSignature(cur) === sig,
      );
      if (matchIdx >= 0) {
        const cur = existing[matchIdx];
        const bots = Array.isArray(cur.bots) ? [...cur.bots] : [];
        if (!bots.includes(targetBotId)) {
          bots.push(targetBotId);
          existing[matchIdx] = { ...cur, bots };
          dirty = true;
        }
      } else {
        existing.push(normalizedIncoming);
        dirty = true;
      }
    }
    if (dirty) writeNamedIndexJson(indexPath, existing);
  }

  for (const [name, content] of Object.entries(incomingPages)) {
    // Refuse legacy `.md` or unsafe filenames so destination Markdown pages are never overwritten.
    if (name === "index.jsonl" || !SAFE_JSONL_PAGE_RE.test(name) || typeof content !== "string") continue;
    const dest = join(storeDir, name);
    if (!isSafeWithinRoot(ws.dir, dest, { allowMissing: true })) continue;
    const incoming = parseJsonlContent(content);
    const existing = readJsonlFile(dest);
    const byId = new Map(existing.map((e, i) => [e.id, i]).filter(([id]) => typeof id === "string"));
    let dirty = false;
    for (const raw of incoming) {
      if (!raw || typeof raw.id !== "string") continue;
      const idx = byId.get(raw.id);
      if (idx !== undefined) {
        const cur = existing[idx];
        const bots = Array.isArray(cur.bots) ? [...cur.bots] : [];
        if (!bots.includes(targetBotId)) {
          bots.push(targetBotId);
          existing[idx] = { ...cur, bots };
          dirty = true;
        }
      } else {
        byId.set(raw.id, existing.length);
        const mapped = remapContinuityEntryProvenance(raw, remapOpts);
        existing.push({ ...mapped, bots: [targetBotId] });
        dirty = true;
      }
    }
    if (dirty) writeJsonlFile(dest, existing);
  }

  rebuildBotNamedDerivedView(ws, targetBotId, storeName);
}

function removeBotFromOwnerNamedStore(ws, botId, storeName) {
  const storeDir = join(ownerScopeDir(ws.dir), storeName);
  if (!existsSync(storeDir) || !isSafeWithinRoot(ws.dir, storeDir)) return;
  const emptiedSlugs = new Set();
  for (const dirent of readdirSync(storeDir, { withFileTypes: true })) {
    if (dirent.isSymbolicLink() || !dirent.isFile()) continue;
    if (dirent.name === "index.jsonl" || !SAFE_JSONL_PAGE_RE.test(dirent.name)) continue;
    const full = join(storeDir, dirent.name);
    if (!isSafeWithinRoot(ws.dir, full)) continue;
    const existing = readJsonlFile(full);
    const next = [];
    let dirty = false;
    for (const entry of existing) {
      if (!Array.isArray(entry?.bots) || !entry.bots.includes(botId)) {
        next.push(entry);
        continue;
      }
      dirty = true;
      const remaining = entry.bots.filter((b) => b !== botId);
      if (remaining.length > 0) next.push({ ...entry, bots: remaining });
    }
    if (dirty) {
      if (next.length === 0) {
        rmSync(full, { force: true });
        emptiedSlugs.add(dirent.name.slice(0, -".jsonl".length));
      } else {
        writeJsonlFile(full, next);
      }
    }
  }

  const jsonIndexPath = join(storeDir, "index.json");
  if (existsSync(jsonIndexPath) && isSafeWithinRoot(ws.dir, jsonIndexPath)) {
    const existing = readNamedIndexJson(jsonIndexPath);
    const next = [];
    let dirty = false;
    for (const entry of existing) {
      const key = namedEntryKey(entry);
      if (Array.isArray(entry?.bots) && entry.bots.includes(botId)) {
        dirty = true;
        const remaining = entry.bots.filter((b) => b !== botId);
        if (remaining.length > 0) next.push({ ...entry, bots: remaining });
      } else if (key && emptiedSlugs.has(key) && !Array.isArray(entry?.bots)) {
        dirty = true;
      } else {
        next.push(entry);
      }
    }
    if (dirty) writeNamedIndexJson(jsonIndexPath, next);
  }

  const legacyIndexPath = join(storeDir, "index.jsonl");
  if (existsSync(legacyIndexPath) && isSafeWithinRoot(ws.dir, legacyIndexPath)) {
    const existing = readJsonlFile(legacyIndexPath);
    const next = [];
    let dirty = false;
    for (const entry of existing) {
      if (!Array.isArray(entry?.bots) || !entry.bots.includes(botId)) {
        next.push(entry);
        continue;
      }
      dirty = true;
      const remaining = entry.bots.filter((b) => b !== botId);
      if (remaining.length > 0) next.push({ ...entry, bots: remaining });
    }
    if (dirty) writeJsonlFile(legacyIndexPath, next);
  }
}

function collectBotContinuity(ws, botId) {
  return {
    files: collectBotContinuityFiles(ws, botId),
    owner: {
      bank: exportOwnerBankSlice(ws, botId),
      people: collectOwnerNamedSlice(ws, botId, "people"),
      groups: collectOwnerNamedSlice(ws, botId, "groups"),
    },
  };
}

function continuityHasData(continuity, goals) {
  if (Object.keys(continuity.files ?? {}).length > 0) return true;
  if ((continuity.owner?.bank?.length ?? 0) > 0) return true;
  if ((continuity.owner?.people?.index?.length ?? 0) > 0) return true;
  if (Object.keys(continuity.owner?.people?.pages ?? {}).length > 0) return true;
  if ((continuity.owner?.groups?.index?.length ?? 0) > 0) return true;
  if (Object.keys(continuity.owner?.groups?.pages ?? {}).length > 0) return true;
  if ((goals?.length ?? 0) > 0) return true;
  return false;
}

export function botHasContinuityData(ws, botId) {
  if (continuityHasData(collectBotContinuity(ws, botId), readBotGoalsForBundle(ws, botId))) return true;
  const panels = (ws.state.panels ?? []).filter((p) => p.botId === botId);
  const frameEntries = (ws.state.frames ?? []).filter(
    (entry) => entry.botId === botId || panels.some((panel) => entry.owner === "panel:" + panel.id),
  );
  return frameEntries.some(
    (entry) =>
      entry.sqlite === true ||
      existsSync(join(ws.dir, "frames", `${entry.id}.db`)) ||
      existsSync(join(ws.dir, "frames", `${entry.id}.versions`)),
  );
}

export function targetSupportsContinuity(host) {
  return Array.isArray(host?.capabilities) && host.capabilities.includes(CONTINUITY_CAPABILITY);
}

function canonicalizeContinuityEntryForManifest(entry, { botId = "", chatSigById, runSigById } = {}) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
  const out = structuredClone(entry);
  if (Array.isArray(out.bots)) {
    out.bots = out.bots
      .map((b) => (botId && b === botId ? "<self>" : b))
      .sort((a, b) => String(a).localeCompare(String(b)));
  }
  if (out.source && typeof out.source === "object" && !Array.isArray(out.source)) {
    const src = { ...out.source };
    if (botId && src.botId === botId) src.botId = "<self>";
    if (src.type === "chat") {
      const rawChatId = typeof src.chatId === "string" ? src.chatId : "";
      const rawRunId = typeof src.runId === "string" ? src.runId : "";
      delete src.chatId;
      delete src.runId;
      if (!src.unmoved && rawChatId && chatSigById?.has(rawChatId)) {
        src.chatRef = chatSigById.get(rawChatId);
        delete src.unmoved;
        if (rawRunId && runSigById?.has(rawRunId)) {
          src.runRef = runSigById.get(rawRunId);
        }
      } else {
        src.unmoved = true;
      }
    } else {
      let unmoved = Boolean(src.unmoved);
      if (typeof src.chatId === "string") {
        const rawChatId = src.chatId;
        delete src.chatId;
        if (!unmoved && chatSigById?.has(rawChatId)) {
          src.chatRef = chatSigById.get(rawChatId);
        } else {
          unmoved = true;
        }
      }
      if (typeof src.runId === "string") {
        const rawRunId = src.runId;
        delete src.runId;
        if (!unmoved && runSigById?.has(rawRunId)) {
          src.runRef = runSigById.get(rawRunId);
        } else {
          unmoved = true;
        }
      }
      if (unmoved) {
        delete src.chatRef;
        delete src.runRef;
        src.unmoved = true;
      }
    }
    out.source = src;
  }
  return out;
}

function canonicalizeJsonlForManifest(text, ctx, { sortById = false } = {}) {
  const lines = String(text ?? "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((l) => l.trim().length > 0);
  const parsed = lines.map((line) => {
    try {
      const obj = JSON.parse(line);
      if (isContinuityProvenanceRecord(obj)) {
        return {
          id: typeof obj.id === "string" ? obj.id : "",
          text: canonicalJson(canonicalizeContinuityEntryForManifest(obj, ctx)),
        };
      }
    } catch {}
    return { id: "", text: line.trim() };
  });
  if (sortById) {
    parsed.sort((a, b) => {
      if (a.id !== b.id) return a.id.localeCompare(b.id);
      return a.text.localeCompare(b.text);
    });
  }
  return parsed.map((p) => p.text).join("\n");
}

function remapJsonlTextForImport(text, idMaps) {
  const normalized = String(text ?? "").replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const out = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (isContinuityProvenanceRecord(obj)) {
        out.push(JSON.stringify(remapContinuityEntryProvenance(obj, idMaps)));
        continue;
      }
    } catch {}
    out.push(trimmed);
  }
  return out.length > 0 ? out.join("\n") + "\n" : "";
}

function writeContinuityFilesDirect(ws, botId, files, idMaps = null) {
  if (!SAFE_ID_RE.test(botId) || !files || typeof files !== "object") {
    return { hasPremigration: false, wroteDaily: false };
  }
  const entries = Object.entries(files);
  if (entries.length === 0) return { hasPremigration: false, wroteDaily: false };
  const root = join(ws.dir, "memory", botId);
  if (!isSafeWithinRoot(ws.dir, root, { allowMissing: true })) {
    throw new Error("Refusing out-of-scope bot memory directory.");
  }
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const rootReal = realpathSync(root);
  const remapOpts = idMaps ? { ...idMaps, targetBotId: botId } : { targetBotId: botId };
  let hasPremigration = false;
  let wroteDaily = false;
  for (const [relPath, text] of entries) {
    if (!isSafeRelPath(relPath) || typeof text !== "string") continue;
    const top = relPath.split("/")[0];
    if (CONTINUITY_EXCLUDED_TOP.has(top)) continue;
    const dest = resolve(rootReal, relPath);
    if (!dest.startsWith(rootReal + sep) || !isSafeWithinRoot(ws.dir, dest, { allowMissing: true })) {
      throw new Error(`Refusing out-of-scope continuity file path: ${relPath}`);
    }
    mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
    const content =
      relPath.endsWith(".jsonl") && top !== ".premigration"
        ? remapJsonlTextForImport(text, remapOpts)
        : text;
    writeFileSync(dest + ".tmp", content, { mode: 0o600 });
    renameSync(dest + ".tmp", dest);
    if (top === ".premigration") hasPremigration = true;
    if (top === "daily") wroteDaily = true;
  }
  return { hasPremigration, wroteDaily };
}

function blobKeyOf(goalId, relPath) {
  return `${goalId}\u0000${relPath}`;
}

/**
 * Inspects every local entity in the workspace, grouped into bots + shared host resources.
 * Never returns vault secret values — only entry labels/kinds and a clear security note.
 */
export function inspectLocalWorkspace(ws) {
  const customSkills = listCustomSkillDirs(ws);
  const linkedSkillFolders = Array.isArray(ws.state.integrations?.skillFolders)
    ? ws.state.integrations.skillFolders
    : [];
  const pluginRecords = Array.isArray(ws.plugins?.records) ? ws.plugins.records : [];
  const wikiPages = listWikiPagesSafe(ws);
  const vaultEntries = listVaultMetadata(ws);
  const sharedProjects = new Set(ws.nodeHost?.sharedProjects ?? []);
  const projects = (ws.state.projects ?? []).map((project) => ({
    id: project.id,
    name: project.name,
    folder: project.folder ?? "",
    hasFolder: Boolean(project.folder && project.folder.trim()),
    shared: sharedProjects.has(project.id),
  }));

  const bots = (ws.state.bots ?? []).map((bot) => {
    const chats = ownedBotChats(ws, bot.id);
    const schedules = chatSchedulesOf(chats);
    const activeRoutines = schedules.filter((entry) => entry.schedule.enabled !== false);
    const messageCount = chats.reduce((sum, chat) => sum + (chat.messages?.length ?? 0), 0);
    const memoryText = ws.memory?.read ? ws.memory.read(bot.id) : "";
    const memoryEntries = memoryText
      ? memoryText.split("\n").map((line) => line.trim()).filter(Boolean).length
      : 0;
    const profiles = readBotProfileMap(ws, bot.id);
    const panels = (ws.state.panels ?? []).filter((panel) => panel.botId === bot.id);
    const projectRefs = listBotProjectRefs(ws, bot.id, chats, panels);
    const enabledCustomSkills = customSkills.filter((skill) => !sharedSkillOff(ws.state, bot, skill.name)).map((skill) => skill.name);
    const botPlugins = pluginRecords
      .filter((row) => row.enabled && (row.bots === "all" || (Array.isArray(row.bots) && row.bots.includes(bot.id))))
      .map((row) => ({ id: row.id, name: row.name || row.id }));
    const groupChatCount = (ws.state.chats ?? []).filter((chat) => isGroup(chat) && chat.botIds?.includes(bot.id)).length;
    const retainedTracesRaw = readRetainedTracesRaw(ws, bot.id);
    const traceCount = retainedTracesRaw ? retainedTracesRaw.split("\n").filter(Boolean).length : 0;
    const proactiveCardRefCount = chats.reduce(
      (sum, chat) => sum + allChatMessages(chat).filter(hasProactiveCardRef).length,
      0,
    );
    const requiresExtendedReceipt = traceCount > 0 || proactiveCardRefCount > 0;
    const goalCount = botGoalsOf(ws, bot.id).length;
    const hasContinuityData = botHasContinuityData(ws, bot.id);

    return {
      id: bot.id,
      name: bot.name,
      role: bot.role ?? "",
      summary: bot.summary ?? "",
      look: bot.look ?? null,
      hidden: !!bot.hidden,
      teamwork: bot.teamwork !== false,
      chatCount: chats.length,
      messageCount,
      groupChatCount,
      routineCount: schedules.length,
      activeRoutineCount: activeRoutines.length,
      routineTimezones: [...new Set(schedules.map((entry) => entry.schedule.timezone).filter(Boolean))],
      memoryBytes: Buffer.byteLength(memoryText, "utf8"),
      memoryEntries,
      profileFiles: Object.keys(profiles),
      panelCount: panels.length,
      traceCount,
      proactiveCardRefCount,
      requiresExtendedReceipt,
      goalCount,
      hasContinuityData,
      skillCount: enabledCustomSkills.length,
      skills: enabledCustomSkills,
      plugins: botPlugins,
      projectRefs,
    };
  });

  const groupChats = (ws.state.chats ?? [])
    .filter((chat) => isGroup(chat))
    .map((chat) => ({
      id: chat.id,
      title: chat.title || "Group chat",
      botIds: [...(chat.botIds ?? [])],
      messageCount: chat.messages?.length ?? 0,
    }));

  const panels = ws.state.panels ?? [];
  const botPanelCount = panels.filter((panel) => bots.some((b) => b.id === panel.botId)).length;
  const snapshots = listConversionSnapshots(ws);
  const latestSnapshot = snapshots.find((item) => item.status === "active") ?? null;
  const activeJob = ws.nodeHost?.conversionJobs?.at(-1) ?? null;

  return {
    hasLocalData: bots.length > 0 || (ws.state.chats?.length ?? 0) > 0,
    bots,
    shared: {
      wiki: {
        pageCount: wikiPages.length,
        pages: wikiPages.slice(0, 50),
        note: "Shared wiki pages remain on this computer and are never deleted during conversion.",
      },
      skills: {
        customCount: customSkills.length,
        linkedCount: linkedSkillFolders.length,
        names: customSkills.map((skill) => skill.name),
      },
      plugins: {
        count: pluginRecords.length,
        items: pluginRecords.map((row) => ({
          id: row.id,
          name: row.name || row.id,
          enabled: !!row.enabled,
          bots: row.bots === "all" ? "all" : [...(row.bots ?? [])],
        })),
      },
      panels: {
        count: panels.length,
        botOwnedCount: botPanelCount,
        otherCount: panels.length - botPanelCount,
      },
      vault: {
        count: vaultEntries.length,
        locked: !!ws.vault?.locked,
        entries: vaultEntries,
        note: "Vault secrets stay encrypted locally on this computer and are never sent in plaintext over the network.",
      },
      projects: {
        count: projects.length,
        items: projects,
      },
      groupChats: {
        count: groupChats.length,
        items: groupChats,
      },
    },
    snapshot: latestSnapshot,
    activeJob: activeJob ? summarizeJob(activeJob) : null,
  };
}

/**
 * Discovers same-owner online hosts eligible as move targets.
 */
export async function listConversionTargets(ws, peers = ws.teamworkPeers) {
  if (!peers?.available()) return [];
  const { hosts } = await peerCapabilities(peers);
  return hosts.map((host) => ({
    serverId: host.serverId,
    name: host.name,
    role: host.role || "standard",
    online: host.online !== false && !host.unavailable,
    unavailable: !!host.unavailable,
    paused: !!host.paused,
    migrationReceiptVersion: Number.isInteger(host.migrationReceiptVersion) ? host.migrationReceiptVersion : 1,
    capabilities: Array.isArray(host.capabilities) ? host.capabilities : [],
    botCount: Array.isArray(host.bots) ? host.bots.length : 0,
  }));
}

/**
 * Builds and validates a conversion plan for all local bots.
 * Enforces per-bot choices (move / keep / delete), optional sameForAll shortcut,
 * online target host availability, and typed DELETE confirmation when deleting.
 */
export function buildConversionPlan(ws, input = {}, onlineHosts = []) {
  const inventory = inspectLocalWorkspace(ws);
  const nodeName = safeText(input.nodeName || ws.nodeHost?.name, 80);
  if (!nodeName) throw new Error("Give this node host a name.");

  const hostMap = new Map(onlineHosts.map((host) => [host.serverId, host]));
  const rawActions = new Map();

  if (input.sameForAll && typeof input.sameForAll === "object") {
    const { action, targetHostId } = input.sameForAll;
    if (!VALID_ACTIONS.has(action)) throw new Error("Choose move, keep, or delete for same-for-all.");
    for (const bot of inventory.bots) {
      rawActions.set(bot.id, { botId: bot.id, action, ...(targetHostId ? { targetHostId } : {}) });
    }
  }

  const supplied = Array.isArray(input.botActions)
    ? input.botActions
    : input.botActions && typeof input.botActions === "object"
      ? Object.entries(input.botActions).map(([botId, entry]) =>
          typeof entry === "string" ? { botId, action: entry } : { botId, ...entry },
        )
      : [];

  for (const item of supplied) {
    if (!item || typeof item.botId !== "string") continue;
    rawActions.set(item.botId, item);
  }

  const botPlans = [];
  const errors = [];

  for (const bot of inventory.bots) {
    const choice = rawActions.get(bot.id);
    if (!choice || !VALID_ACTIONS.has(choice.action)) {
      errors.push(`Choose Move, Keep locally, or Delete for ${bot.name}.`);
      continue;
    }
    let targetHostId = null;
    let targetHostName = null;
    let targetHasContinuity = false;
    if (choice.action === "move") {
      targetHostId = typeof choice.targetHostId === "string" ? choice.targetHostId.trim() : "";
      if (!targetHostId) {
        errors.push(`Choose a destination host to move ${bot.name}.`);
        continue;
      }
      const host = hostMap.get(targetHostId);
      if (!host) {
        errors.push(`Destination host for ${bot.name} was not found among your same-owner hosts.`);
        continue;
      }
      if (!host.online || host.unavailable) {
        errors.push(`Destination host ${host.name} is offline. Bring it online or pick another choice for ${bot.name}.`);
        continue;
      }
      const peerReceiptVersion = Number.isInteger(host.migrationReceiptVersion) ? host.migrationReceiptVersion : 1;
      if (bot.requiresExtendedReceipt && peerReceiptVersion < MIGRATION_RECEIPT_VERSION) {
        errors.push(
          `Update Botkins on ${host.name} before moving ${bot.name}: it has proactive traces or alert cards that older host versions cannot transfer or verify.`,
        );
        continue;
      }
      targetHasContinuity = targetSupportsContinuity(host);
      if (!targetHasContinuity && bot.hasContinuityData) {
        errors.push(`Update ${host.name} to move this bot.`);
        continue;
      }
      targetHostName = host.name;
    }
    botPlans.push({
      botId: bot.id,
      botName: bot.name,
      role: bot.role,
      action: choice.action,
      targetHostId,
      targetHostName,
      targetSupportsContinuity: targetHasContinuity,
      chatCount: bot.chatCount,
      messageCount: bot.messageCount,
      routineCount: bot.routineCount,
      activeRoutineCount: bot.activeRoutineCount,
      panelCount: bot.panelCount,
      traceCount: bot.traceCount,
      proactiveCardRefCount: bot.proactiveCardRefCount,
      requiresExtendedReceipt: bot.requiresExtendedReceipt,
      goalCount: bot.goalCount ?? 0,
      memoryBytes: bot.memoryBytes,
      profileFileCount: bot.profileFiles.length,
      skillCount: bot.skillCount,
      pluginCount: bot.plugins.length,
      projectRefCount: bot.projectRefs.length,
    });
  }

  const availableFolderProjectIds = new Set(
    inventory.shared.projects.items.filter((project) => project.hasFolder).map((project) => project.id),
  );
  const sharedProjects = Array.isArray(input.sharedProjects)
    ? [...new Set(input.sharedProjects.filter((id) => availableFolderProjectIds.has(id)))]
    : inventory.shared.projects.items.filter((project) => project.shared).map((project) => project.id);

  const moveItems = botPlans.filter((item) => item.action === "move");
  const keepItems = botPlans.filter((item) => item.action === "keep");
  const deleteItems = botPlans.filter((item) => item.action === "delete");

  const counts = {
    totalBots: inventory.bots.length,
    moveBots: moveItems.length,
    keepBots: keepItems.length,
    deleteBots: deleteItems.length,
    chatsMoving: moveItems.reduce((sum, item) => sum + item.chatCount, 0),
    chatsKeeping: keepItems.reduce((sum, item) => sum + item.chatCount, 0),
    chatsDeleting: deleteItems.reduce((sum, item) => sum + item.chatCount, 0),
    messagesMoving: moveItems.reduce((sum, item) => sum + item.messageCount, 0),
    routinesMoving: moveItems.reduce((sum, item) => sum + item.routineCount, 0),
    routinesKeeping: keepItems.reduce((sum, item) => sum + item.routineCount, 0),
    routinesDeleting: deleteItems.reduce((sum, item) => sum + item.routineCount, 0),
    panelsMoving: moveItems.reduce((sum, item) => sum + item.panelCount, 0),
    panelsDeleting: deleteItems.reduce((sum, item) => sum + item.panelCount, 0),
    memoryBotsMoving: moveItems.filter((item) => item.memoryBytes > 0).length,
    profileFilesMoving: moveItems.reduce((sum, item) => sum + item.profileFileCount, 0),
    skillsMoving: moveItems.reduce((sum, item) => sum + item.skillCount, 0),
    pluginEnablementsMoving: moveItems.reduce((sum, item) => sum + item.pluginCount, 0),
    projectRefsMoving: moveItems.reduce((sum, item) => sum + item.projectRefCount, 0),
    vaultEntriesLeftBehind: inventory.shared.vault.count,
    wikiPagesKept: inventory.shared.wiki.pageCount,
    projectsToShare: sharedProjects.length,
  };

  const requiresDeleteConfirmation = deleteItems.length > 0;
  const confirmDelete = typeof input.confirmDelete === "string" ? input.confirmDelete.trim() : "";
  const deleteConfirmed = !requiresDeleteConfirmation || confirmDelete === DELETE_CONFIRM_PHRASE;

  if (input.requireConfirmation && requiresDeleteConfirmation && !deleteConfirmed) {
    errors.push(`Type ${DELETE_CONFIRM_PHRASE} to confirm deleting ${deleteItems.length} bot${deleteItems.length === 1 ? "" : "s"}.`);
  }

  const warnings = [];
  if (inventory.shared.vault.count > 0) {
    warnings.push(
      `${inventory.shared.vault.count} vault secret${inventory.shared.vault.count === 1 ? "" : "s"} will remain encrypted locally on this computer and will not be sent over the network.`,
    );
  }
  if (inventory.shared.groupChats.count > 0 && (moveItems.length > 0 || deleteItems.length > 0)) {
    warnings.push(
      `${inventory.shared.groupChats.count} local group chat${inventory.shared.groupChats.count === 1 ? "" : "s"} will lose moved or deleted participants. After the snapshot, topic channels need at least one local agent to stay. Other groups need two.`,
    );
  }
  if (counts.routinesMoving > 0) {
    warnings.push(
      `${counts.routinesMoving} routine${counts.routinesMoving === 1 ? "" : "s"} will be disabled on this computer before being enabled on the destination host so nothing runs twice.`,
    );
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    nodeName,
    sharedProjects,
    botPlans,
    counts,
    requiresDeleteConfirmation,
    deleteConfirmationPhrase: DELETE_CONFIRM_PHRASE,
    deleteConfirmed,
    snapshotDir: join(ws.dir, SNAPSHOTS_DIR),
  };
}

/**
 * Exports one bot's complete transferable bundle (never includes vault secret values).
 */
export function exportBotBundle(
  ws,
  botId,
  sourceHostMeta = {},
  priorRoutines = null,
  { schemaVersion = CONVERT_SCHEMA_VERSION, frameBlobSnapshotDir = null, frameBlobSources = null } = {},
) {
  const bot = ws.state.bots.find((item) => item.id === botId);
  if (!bot) throw new Error("Bot not found: " + botId);

  const version = schemaVersion >= 2 ? CONVERT_SCHEMA_VERSION : 1;
  const continuity = collectBotContinuity(ws, botId);
  const goals = readBotGoalsForBundle(ws, botId);
  if (version < 2 && (continuityHasData(continuity, goals) || botHasContinuityData(ws, botId))) {
    throw new Error("Update the destination host to move this bot.");
  }

  const priorEnabledMap = new Map();
  if (Array.isArray(priorRoutines)) {
    for (const entry of priorRoutines) {
      if (entry?.chatId && entry?.scheduleId) {
        priorEnabledMap.set(`${entry.chatId}:${entry.scheduleId}`, entry.enabled !== false);
      }
    }
  }

  const chats = ownedBotChats(ws, botId);
  const chatIds = new Set(chats.map((chat) => chat.id));
  const panels = (ws.state.panels ?? []).filter((panel) => panel.botId === botId);
  const runs = (ws.state.runs ?? []).filter((run) => chatIds.has(run.chatId));
  const memory = ws.memory?.read ? ws.memory.read(botId) : "";
  const feedTaste = readFeedTaste(ws, botId);
  const profileMap = readBotProfileMap(ws, botId);

  // Collect HTML frames (plus Bundle v2 per-panel SQLite DB and versioned build blob descriptors).
  const frames = {};
  const frameEntries = (ws.state.frames ?? []).filter(
    (entry) =>
      entry.botId === botId ||
      panels.some((panel) => entry.owner === "panel:" + panel.id) ||
      chats.some((chat) => entry.owner === "chat:" + chat.id),
  );
  const snapshotOptions =
    frameBlobSnapshotDir && frameBlobSources
      ? { frameBlobSnapshotDir, frameBlobSources }
      : null;
  for (const entry of frameEntries) {
    const collected = collectFrameForBundle(ws, entry, version >= 2, snapshotOptions);
    if (collected) frames[entry.id] = collected;
  }

  // Sanitize chats: capture original routine enabled flags, force enabled=false during transfer.
  const exportedChats = chats.map((chat) => {
    const copy = structuredClone(chat);
    delete copy.helpers;
    delete copy.sessionId;
    delete copy.sessions;
    copy.restartSession = true;
    if (Array.isArray(copy.schedules)) {
      copy.schedules = copy.schedules.map((schedule) => ({
        ...schedule,
        originalEnabled: priorEnabledMap.has(`${chat.id}:${schedule.id}`)
          ? priorEnabledMap.get(`${chat.id}:${schedule.id}`)
          : schedule.enabled !== false,
        enabled: false,
      }));
    }
    return copy;
  });

  // Collect custom skills enabled for this bot.
  const skills = listCustomSkillDirs(ws)
    .filter((skill) => !sharedSkillOff(ws.state, bot, skill.name))
    .map((skill) => ({ name: basename(skill.dir), files: readSkillFiles(skill.dir) }))
    .filter((skill) => skill.files.length > 0);

  // Plugin enablement metadata only (never secrets or unreviewed local executables).
  const pluginEnablement = (ws.plugins?.records ?? [])
    .filter((row) => row.enabled && (row.bots === "all" || (Array.isArray(row.bots) && row.bots.includes(botId))))
    .map((row) => ({
      id: row.id,
      name: row.name || row.id,
      marketplace: row.marketplace ?? null,
      source: row.source ?? null,
      scope: row.bots === "all" ? "all" : "selected",
    }));

  // Project folder references (host-relative metadata so target knows where the folder lives).
  const projectRefs = listBotProjectRefs(ws, botId, chats, panels).map((ref) => ({
    ...ref,
    sourceHostId: sourceHostMeta.serverId ?? "",
    sourceHostName: sourceHostMeta.name ?? ws.nodeHost?.name ?? "",
  }));

  const exportedBot = structuredClone(bot);
  const exportedPanels = panels.map((panel) => structuredClone(panel));
  const exportedRuns = runs.map((run) => structuredClone(run));
  const traces = readRetainedTracesRaw(ws, botId);

  const payload = {
    version,
    bot: exportedBot,
    profileFiles: profileMap,
    memory,
    ...(feedTaste && { feedTaste }),
    ...(traces && { traces }),
    ...(version >= 2 && { continuity, goals }),
    chats: exportedChats,
    runs: exportedRuns,
    panels: exportedPanels,
    frames,
    skills,
    pluginEnablement,
    projectRefs,
    vaultNote: {
      leftBehindCount: listVaultMetadata(ws).length,
      message: "Vault secrets stay encrypted on the source computer and were not transmitted.",
    },
  };

  const manifest = computeBundleManifest(payload);
  return { payload, manifest };
}

function buildManifestSignatureMaps(chats, runs) {
  const chatSigById = new Map();
  for (const chat of chats ?? []) {
    if (!chat?.id) continue;
    chatSigById.set(
      chat.id,
      sha256(
        canonicalJson({
          title: chat.title ?? "",
          main: !!chat.main,
          messages: (chat.messages ?? []).map((msg) => ({
            role: msg.role ?? "",
            text: msg.text ?? "",
            time: msg.time ?? 0,
          })),
        }),
      ),
    );
  }
  const runSigById = new Map();
  for (const run of runs ?? []) {
    if (!run?.id) continue;
    runSigById.set(
      run.id,
      sha256(
        canonicalJson({
          chatRef: chatSigById.get(run.chatId) ?? run.chatId ?? "",
          status: run.status ?? "",
          proactive: !!run.proactive,
          silent: !!run.silent,
          time: run.time ?? run.createdAt ?? run.startedAt ?? 0,
        }),
      ),
    );
  }
  return { chatSigById, runSigById };
}

function normalizeTracesForManifest(tracesRaw, { botId, chatSigById, runSigById }) {
  if (typeof tracesRaw !== "string" || !tracesRaw.trim()) return [];
  const out = [];
  for (const line of tracesRaw.replace(/\r\n/g, "\n").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const entry = JSON.parse(trimmed);
      if (!entry || typeof entry !== "object") {
        out.push({ raw: trimmed });
        continue;
      }
      const { bots, delivery, runId, ...rest } = entry;
      const normalizedBots = Array.isArray(bots)
        ? bots.map((id) => (botId && id === botId ? "<self>" : id))
        : [];
      let normalizedDelivery;
      if (delivery && typeof delivery === "object") {
        const { chatId, ...deliveryRest } = delivery;
        normalizedDelivery = {
          ...deliveryRest,
          ...(chatId
            ? chatSigById.has(chatId)
              ? { chatRef: chatSigById.get(chatId) }
              : { chatId }
            : {}),
        };
      }
      const normalizedRunId =
        typeof runId === "string" && runId ? (runSigById.get(runId) ?? runId) : undefined;
      out.push({
        ...rest,
        bots: normalizedBots,
        ...(normalizedRunId !== undefined && { runId: normalizedRunId }),
        ...(normalizedDelivery && { delivery: normalizedDelivery }),
      });
    } catch {
      out.push({ raw: trimmed });
    }
  }
  return out;
}

function normalizeMessageForManifest(msg, runSigById) {
  const normalizeRunRef = (id) => (typeof id === "string" && id ? (runSigById.get(id) ?? id) : undefined);
  const runId = normalizeRunRef(msg?.runId);
  const proactiveRunId = normalizeRunRef(msg?.proactiveRunId);
  let alert;
  if (msg?.alert && typeof msg.alert === "object") {
    const alertRunId = normalizeRunRef(msg.alert.runId);
    alert = {
      ...(alertRunId !== undefined && { runId: alertRunId }),
      ...(msg.alert.offer !== undefined && { offer: msg.alert.offer }),
      ...(msg.alert.chosen !== undefined && { chosen: msg.alert.chosen }),
    };
  }
  return {
    role: msg?.role ?? "",
    text: msg?.text ?? "",
    time: msg?.time ?? 0,
    ...(runId !== undefined && { runId }),
    ...(proactiveRunId !== undefined && { proactiveRunId }),
    ...(alert !== undefined && { alert }),
  };
}

/**
 * Computes deterministic counts and SHA-256 checksum for a bot bundle.
 * Used on both source (before send) and target (read-back after persist) for verify-before-delete.
 */
export function computeBundleManifest(bundle) {
  const chats = Array.isArray(bundle.chats) ? bundle.chats : [];
  const runs = Array.isArray(bundle.runs) ? bundle.runs : [];
  const messageCount = chats.reduce((sum, chat) => sum + (chat.messages?.length ?? 0), 0);
  const routineCount = chats.reduce((sum, chat) => sum + (chat.schedules?.length ?? 0), 0);
  const panels = Array.isArray(bundle.panels) ? bundle.panels : [];
  const frames = bundle.frames && typeof bundle.frames === "object" ? bundle.frames : {};
  const profiles = bundle.profileFiles && typeof bundle.profileFiles === "object" ? bundle.profileFiles : {};
  const skills = Array.isArray(bundle.skills) ? bundle.skills : [];
  const pluginEnablement = Array.isArray(bundle.pluginEnablement) ? bundle.pluginEnablement : [];
  const projectRefs = Array.isArray(bundle.projectRefs) ? bundle.projectRefs : [];
  const memory = typeof bundle.memory === "string" ? bundle.memory : "";
  const feedTaste = typeof bundle.feedTaste === "string" ? bundle.feedTaste.replace(/\r\n/g, "\n").trim() : "";
  const { chatSigById, runSigById } = buildManifestSignatureMaps(chats, runs);
  const traces = normalizeTracesForManifest(bundle.traces, {
    botId: bundle.bot?.id ?? "",
    chatSigById,
    runSigById,
  });
  const proactiveCardRefCount = chats.reduce(
    (sum, chat) => sum + allChatMessages(chat).filter(hasProactiveCardRef).length,
    0,
  );
  const isV2 = Number(bundle.version ?? 1) >= 2 || bundle.continuity !== undefined || bundle.goals !== undefined;

  const manifestCtx = { botId: bundle.bot?.id ?? "", chatSigById, runSigById };
  const rawContinuity = bundle.continuity && typeof bundle.continuity === "object" ? bundle.continuity : null;
  const continuityFiles =
    rawContinuity?.files && typeof rawContinuity.files === "object"
      ? Object.fromEntries(
          Object.entries(rawContinuity.files)
            .filter(([, text]) => typeof text === "string")
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([p, text]) => [
              p,
              p.endsWith(".jsonl") && !p.startsWith(".premigration/")
                ? canonicalizeJsonlForManifest(text, manifestCtx)
                : text.replace(/\r\n/g, "\n"),
            ]),
        )
      : {};
  const continuityBank = Array.isArray(rawContinuity?.owner?.bank)
    ? rawContinuity.owner.bank
        .filter((entry) => entry && typeof entry.id === "string")
        .map((entry) => canonicalizeContinuityEntryForManifest(entry, manifestCtx))
        .sort((a, b) => a.id.localeCompare(b.id))
    : [];
  const normalizeNamed = (slice) => ({
    index: Array.isArray(slice?.index)
      ? slice.index
          .filter((entry) => Boolean(namedEntryKey(entry)))
          .map((entry) => canonicalizeContinuityEntryForManifest(entry, manifestCtx))
          .sort((a, b) => {
            const ka = namedEntryKey(a);
            const kb = namedEntryKey(b);
            if (ka !== kb) return ka.localeCompare(kb);
            return canonicalJson(a).localeCompare(canonicalJson(b));
          })
      : [],
    pages:
      slice?.pages && typeof slice.pages === "object"
        ? Object.fromEntries(
            Object.entries(slice.pages)
              .filter(([, text]) => typeof text === "string")
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([name, text]) => [
                name,
                name.endsWith(".jsonl")
                  ? canonicalizeJsonlForManifest(text, manifestCtx, { sortById: true })
                  : text.replace(/\r\n/g, "\n"),
              ]),
          )
        : {},
  });
  const continuityPeople = normalizeNamed(rawContinuity?.owner?.people);
  const continuityGroups = normalizeNamed(rawContinuity?.owner?.groups);
  const peopleIndexCount = continuityPeople.index.length;
  const peoplePageCount = Object.keys(continuityPeople.pages).length;
  const groupsIndexCount = continuityGroups.index.length;
  const groupsPageCount = Object.keys(continuityGroups.pages).length;

  const rawGoals = Array.isArray(bundle.goals) ? bundle.goals : [];
  const goalTitleById = new Map(rawGoals.map((g) => [g?.item?.id, g?.item?.title ?? ""]));
  const normalizedGoals = rawGoals
    .map((g) => {
      const item = g?.item && typeof g.item === "object" ? g.item : {};
      const textFiles = g?.textFiles && typeof g.textFiles === "object" ? g.textFiles : {};
      const attachments = Array.isArray(g?.attachments) ? g.attachments : [];
      const lrs = g?.letterReadState && typeof g.letterReadState === "object" ? g.letterReadState : null;
      return {
        title: item.title ?? "",
        body: item.body ?? "",
        status: item.status ?? "open",
        category: item.category ?? "",
        notToday: !!item.notToday,
        isSubgoal: Boolean(item.parentGoalId),
        parentTitle: item.parentGoalId ? (goalTitleById.get(item.parentGoalId) ?? "") : "",
        linkedRoutineIds: Array.isArray(item.linkedRoutineIds) ? [...item.linkedRoutineIds].sort() : [],
        progressCount: Number(item.progressCount ?? 0),
        lastProgressAt: item.lastProgressAt ?? null,
        textFiles: Object.fromEntries(
          Object.entries(textFiles)
            .filter(([relPath, text]) => isSafeGoalTextRelPath(relPath) && typeof text === "string")
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([relPath, text]) => [relPath, sha256(text.replace(/\r\n/g, "\n"))]),
        ),
        attachments: attachments
          .map((att) => ({
            relPath: String(att?.relPath ?? ""),
            sha256: String(att?.sha256 ?? ""),
            bytes: Number(att?.bytes ?? 0),
          }))
          .sort((a, b) => a.relPath.localeCompare(b.relPath)),
        ...(lrs && Object.keys(lrs).length > 0 && {
          letterReadState: Object.fromEntries(
            Object.entries(lrs).sort(([a], [b]) => a.localeCompare(b)),
          ),
        }),
      };
    })
    .sort((a, b) => {
      const c1 = a.title.localeCompare(b.title);
      if (c1 !== 0) return c1;
      const c2 = a.parentTitle.localeCompare(b.parentTitle);
      if (c2 !== 0) return c2;
      const c3 = a.body.localeCompare(b.body);
      if (c3 !== 0) return c3;
      return canonicalJson(a).localeCompare(canonicalJson(b));
    });
  const goalAttachmentCount = normalizedGoals.reduce((sum, g) => sum + g.attachments.length, 0);
  const normalizedFrames = Object.values(frames)
    .filter((f) => f && (f.sqlite || f.liveVersion || (Array.isArray(f.blobs) && f.blobs.length > 0)))
    .map((f) => ({
      htmlSha256: typeof f.html === "string" ? sha256(f.html) : "",
      sqlite: !!f.sqlite,
      liveVersion: typeof f.liveVersion === "string" ? f.liveVersion : "",
      blobs: (Array.isArray(f.blobs) ? f.blobs : [])
        .map((b) => ({
          relPath: String(b?.relPath ?? ""),
          sha256: String(b?.sha256 ?? ""),
          bytes: Number(b?.bytes ?? 0),
        }))
        .sort((a, b) => a.relPath.localeCompare(b.relPath)),
    }))
    .sort((a, b) => canonicalJson(a).localeCompare(canonicalJson(b)));
  const frameBlobCount = normalizedFrames.reduce((sum, f) => sum + f.blobs.length, 0);
  const hasContinuityContent =
    Object.keys(continuityFiles).length > 0 ||
    continuityBank.length > 0 ||
    peopleIndexCount > 0 ||
    peoplePageCount > 0 ||
    groupsIndexCount > 0 ||
    groupsPageCount > 0 ||
    normalizedGoals.length > 0 ||
    goalAttachmentCount > 0 ||
    frameBlobCount > 0;
  const requiresExtendedReceipt = traces.length > 0 || proactiveCardRefCount > 0 || hasContinuityContent;

  const baseForHash = {
    bot: {
      name: bundle.bot?.name ?? "",
      role: bundle.bot?.role ?? "",
      instructions: bundle.bot?.instructions ?? "",
      summary: bundle.bot?.summary ?? "",
      skillsOff: bundle.bot?.skillsOff ?? [],
      mcpOff: bundle.bot?.mcpOff ?? [],
    },
    profileFiles: Object.fromEntries(
      Object.entries(profiles)
        .filter(([, text]) => typeof text === "string" && text.length > 0)
        .sort(([a], [b]) => a.localeCompare(b)),
    ),
    memory: memory.replace(/\r\n/g, "\n").trim(),
    ...(feedTaste && { feedTaste }),
    panels: panels
      .map((panel) => ({
        key: panel.key ?? "",
        title: panel.title ?? "",
        blocks: panel.blocks ?? [],
      }))
      .sort((a, b) => a.key.localeCompare(b.key)),
    skills: skills
      .map((skill) => ({
        name: skill.name,
        files: skillFileManifest(skill.files ?? []),
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    pluginEnablement: pluginEnablement
      .map((item) => ({ id: item.id, name: item.name, scope: item.scope }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    projectRefs: projectRefs
      .map((ref) => ({ id: ref.id, name: ref.name, folder: ref.folder ?? "" }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  };

  const normalizeSchedules = (chat) =>
    (chat.schedules ?? []).map((sched) => ({
      name: sched.name ?? "",
      prompt: sched.prompt ?? "",
      cron: sched.cron ?? "",
      timezone: sched.timezone ?? "",
      recurring: !!sched.recurring,
      routine: !!sched.routine,
    }));

  // Legacy v1 digest keeps exact compatibility with older hosts for trace-free transfers.
  const normalizedV1 = {
    ...baseForHash,
    chats: chats
      .map((chat) => ({
        title: chat.title ?? "",
        main: !!chat.main,
        messages: (chat.messages ?? []).map((msg) => ({
          role: msg.role ?? "",
          text: msg.text ?? "",
          time: msg.time ?? 0,
        })),
        schedules: normalizeSchedules(chat),
      }))
      .sort((a, b) => (a.main === b.main ? a.title.localeCompare(b.title) : a.main ? -1 : 1)),
  };

  const normalizeSavedForkRefs = (chat) => {
    const entries = [];
    for (const [forkId, fork] of savedForkEntries(chat)) {
      const refs = fork.messages
        .map((msg, index) => ({ msg, index }))
        .filter(({ msg }) => hasRunOrCardRef(msg))
        .map(({ msg, index }) => ({
          index,
          ...normalizeMessageForManifest(msg, runSigById),
        }));
      if (refs.length > 0) entries.push({ forkId, refs });
    }
    return entries;
  };

  // Extended v2 digest adds normalized run/card references (including saved forks), retained proactive traces,
  // and Bundle v2 continuity/goals data.
  const normalizedV2 = {
    ...baseForHash,
    ...(traces.length > 0 && { traces }),
    ...(isV2 && {
      continuity: {
        files: continuityFiles,
        owner: {
          bank: continuityBank,
          people: continuityPeople,
          groups: continuityGroups,
        },
      },
      goals: normalizedGoals,
      ...(normalizedFrames.length > 0 && { frameBlobs: normalizedFrames }),
    }),
    chats: chats
      .map((chat) => {
        const savedForkRefs = normalizeSavedForkRefs(chat);
        return {
          title: chat.title ?? "",
          main: !!chat.main,
          messages: (chat.messages ?? []).map((msg) => normalizeMessageForManifest(msg, runSigById)),
          ...(savedForkRefs.length > 0 && { savedForkRefs }),
          schedules: normalizeSchedules(chat),
        };
      })
      .sort((a, b) => (a.main === b.main ? a.title.localeCompare(b.title) : a.main ? -1 : 1)),
  };

  return {
    receiptVersion: MIGRATION_RECEIPT_VERSION,
    botId: bundle.bot?.id ?? "",
    botName: bundle.bot?.name ?? "",
    chatCount: chats.length,
    messageCount,
    routineCount,
    panelCount: panels.length,
    frameCount: Object.keys(frames).length,
    profileFileCount: Object.keys(baseForHash.profileFiles).length,
    skillCount: skills.length,
    pluginCount: pluginEnablement.length,
    projectRefCount: projectRefs.length,
    memoryBytes: Buffer.byteLength(baseForHash.memory, "utf8"),
    traceCount: traces.length,
    proactiveCardRefCount,
    requiresExtendedReceipt,
    ...(isV2 && {
      schemaVersion: CONVERT_SCHEMA_VERSION,
      continuityFileCount: Object.keys(continuityFiles).length,
      bankEntryCount: continuityBank.length,
      peopleIndexCount,
      peoplePageCount,
      groupsIndexCount,
      groupsPageCount,
      goalCount: normalizedGoals.length,
      goalAttachmentCount,
      ...(frameBlobCount > 0 && { frameBlobCount }),
    }),
    contentSha256: sha256(canonicalJson(normalizedV1)),
    extendedSha256: sha256(canonicalJson(normalizedV2)),
  };
}

/**
 * Compares source expected manifest with target's persisted read-back verification.
 */
export function verifyTransferReceipt(expected, actual) {
  if (!expected || !actual) return { ok: false, reason: "Missing transfer verification receipt." };
  const baseFields = [
    "chatCount",
    "messageCount",
    "routineCount",
    "panelCount",
    "profileFileCount",
    "skillCount",
    "pluginCount",
    "projectRefCount",
    "memoryBytes",
    "contentSha256",
  ];
  for (const field of baseFields) {
    if (expected[field] !== actual[field]) {
      return {
        ok: false,
        reason: `Verification mismatch on ${field}: expected ${expected[field]}, target reported ${actual[field]}.`,
      };
    }
  }
  const hasContinuityContent =
    (expected.continuityFileCount ?? 0) > 0 ||
    (expected.bankEntryCount ?? 0) > 0 ||
    (expected.peopleIndexCount ?? 0) > 0 ||
    (expected.peoplePageCount ?? 0) > 0 ||
    (expected.groupsIndexCount ?? 0) > 0 ||
    (expected.groupsPageCount ?? 0) > 0 ||
    (expected.goalCount ?? 0) > 0 ||
    (expected.goalAttachmentCount ?? 0) > 0 ||
    (expected.frameBlobCount ?? 0) > 0;
  const needsExtended = Boolean(
    expected.requiresExtendedReceipt ||
      (expected.traceCount ?? 0) > 0 ||
      (expected.proactiveCardRefCount ?? 0) > 0 ||
      hasContinuityContent,
  );
  const hasExpectedExtended = typeof expected.extendedSha256 === "string" && expected.extendedSha256.length > 0;
  const hasActualExtended = typeof actual.extendedSha256 === "string" && actual.extendedSha256.length > 0;
  if (needsExtended && (!hasExpectedExtended || !hasActualExtended)) {
    return {
      ok: false,
      incompatible: true,
      reason:
        "Destination host does not support verifying proactive traces, alert cards, or continuity data. Update Botkins on the destination host before moving this bot.",
    };
  }
  const v2CountFields = [
    "continuityFileCount",
    "bankEntryCount",
    "peopleIndexCount",
    "peoplePageCount",
    "groupsIndexCount",
    "groupsPageCount",
    "goalCount",
    "goalAttachmentCount",
    "frameBlobCount",
  ];
  for (const field of v2CountFields) {
    if (expected[field] === undefined) continue;
    if (actual[field] === undefined && hasContinuityContent) {
      return {
        ok: false,
        incompatible: true,
        reason:
          "Destination host does not support verifying continuity stores or goals. Update Botkins on the destination host before moving this bot.",
      };
    }
    if (expected[field] !== actual[field]) {
      return {
        ok: false,
        reason: `Verification mismatch on ${field}: expected ${expected[field]}, target reported ${actual[field]}.`,
      };
    }
  }
  if (hasExpectedExtended && hasActualExtended) {
    for (const field of ["traceCount", "proactiveCardRefCount", "extendedSha256"]) {
      if (expected[field] !== actual[field]) {
        return {
          ok: false,
          reason: `Verification mismatch on ${field}: expected ${expected[field]}, target reported ${actual[field]}.`,
        };
      }
    }
  }
  return { ok: true };
}

/**
 * Reads back an imported bot from the target workspace & disk and computes its verification manifest.
 */
export function readBackImportedBot(ws, importRecord) {
  const botId = importRecord.targetBotId;
  const bot = ws.state.bots.find((item) => item.id === botId);
  if (!bot) throw new Error("Imported bot is missing from target workspace.");

  const bundleVersion = Number(
    importRecord.bundleVersion ??
      importRecord.schemaVersion ??
      (importRecord.manifest?.goalCount !== undefined || (importRecord.manifest?.schemaVersion ?? 1) >= 2 ? 2 : 1),
  );
  const isV2 = bundleVersion >= 2;
  const chats = ownedBotChats(ws, botId);
  const chatIds = new Set(chats.map((chat) => chat.id));
  const panels = (ws.state.panels ?? []).filter((panel) => panel.botId === botId);
  const runs = (ws.state.runs ?? []).filter((run) => chatIds.has(run.chatId));
  const memory = ws.memory?.read ? ws.memory.read(botId) : "";
  const feedTaste = readFeedTaste(ws, botId);
  const profileMap = readBotProfileMap(ws, botId);
  const continuity = isV2 ? collectBotContinuity(ws, botId) : undefined;
  const goals = isV2 ? readBotGoalsForBundle(ws, botId) : undefined;

  const frames = {};
  const frameEntries = (ws.state.frames ?? []).filter(
    (entry) =>
      entry.botId === botId ||
      panels.some((panel) => entry.owner === "panel:" + panel.id) ||
      chats.some((chat) => entry.owner === "chat:" + chat.id),
  );
  for (const entry of frameEntries) {
    try {
      const collected = collectFrameForBundle(ws, entry, isV2);
      if (collected) frames[entry.id] = collected;
    } catch {}
  }

  // If colliding frame IDs were remapped during import, map block.frame back to source IDs
  // solely for v1 contentSha256 comparison while extendedSha256 hashes actual on-disk frame files.
  const reverseFrameMap =
    importRecord.frameIdRemaps && typeof importRecord.frameIdRemaps === "object"
      ? importRecord.frameIdRemaps
      : null;
  const manifestPanels = reverseFrameMap
    ? panels.map((panel) => ({
        ...panel,
        blocks: (panel.blocks ?? []).map((b) =>
          b?.type === "html" && typeof b.frame === "string" && reverseFrameMap[b.frame]
            ? { ...b, frame: reverseFrameMap[b.frame] }
            : b,
        ),
      }))
    : panels;

  const importedSkillNames = Array.isArray(importRecord.skillNames) ? importRecord.skillNames : [];
  const skills = importedSkillNames
    .map((name) => {
      const dir = join(ws.dir, "skills", name);
      if (!existsSync(dir)) return null;
      const skill = customSkillName(dir);
      if (skill && sharedSkillOff(ws.state, bot, skill)) throw new Error("The imported bot's skill access changed. Review the transfer again.");
      return { name, files: readSkillFiles(dir) };
    })
    .filter(Boolean);

  const pluginEnablement = Array.isArray(bot.migratedPluginEnablement) ? bot.migratedPluginEnablement : [];
  const projectRefs = Array.isArray(bot.migratedProjectRefs) ? bot.migratedProjectRefs : [];
  const traces = readTracesRaw(ws, bot.id);

  // Verify the target's additional off switches before comparing the source's original ones.
  const sourceBot = { ...bot };
  for (const field of ["skillsOff", "mcpOff"]) {
    const added = importRecord.localOff?.[field];
    if (!added?.length) continue;
    if (!added.every(key => bot[field]?.includes(key))) throw new Error("The imported bot's local access changed. Review the transfer again.");
    sourceBot[field] = bot[field].filter(key => !added.includes(key));
  }
  return computeBundleManifest({
    version: isV2 ? CONVERT_SCHEMA_VERSION : 1,
    bot: sourceBot,
    profileFiles: profileMap,
    memory,
    ...(feedTaste && { feedTaste }),
    ...(traces && { traces }),
    ...(isV2 && { continuity, goals }),
    chats,
    runs,
    panels: manifestPanels,
    frames,
    skills,
    pluginEnablement,
    projectRefs,
  });
}

// ---------------------------------------------------------------------------
// Target-side migration receiver (called over same-owner teamwork-peers)
// ---------------------------------------------------------------------------

function writeBotProfileDirect(ws, botId, file, text) {
  if (!profileFiles.includes(file) || !/^[\w-]{1,80}$/.test(botId)) return;
  const folder = join(ws.dir, "files", botId);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const target = join(folder, file);
  writeFileSync(target + ".tmp", text, { mode: 0o600 });
  renameSync(target + ".tmp", target);
  if (file === "IDENTITY.md" || file === "USER.md" || file === "PROACTIVE_PREFERENCES.md") {
    ws.voiceContext?.schedule(botId);
  }
}

function writeImportedSkill(ws, skill, bot, skillPaths, trackCreated) {
  if (!skill || typeof skill.name !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(skill.name)) return false;
  const base = join(ws.dir, "skills");
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const dir = join(base, skill.name);
  const files = skill.files ?? [];
  const manifest = files.find(file => file.relPath === "SKILL.md");
  if (!manifest) throw new Error("The transferred skill is missing its SKILL.md file.");
  const name = declaredSkillName(Buffer.from(manifest.contentBase64, "base64").toString("utf8"), skill.name);
  if (!name) throw new Error("The transferred skill has no name.");
  // Switches use the declared name, not the directory. Another folder can own that name.
  if (skillPaths.has(name) && skillPaths.get(name) !== dir) {
    throw new Error(`The destination already has a skill named ${name} in another folder. Resolve the conflict before moving this bot.`);
  }
  if (existsSync(dir)) {
    // An earlier bot in this move may have installed the same shared copy.
    assertNoSymlinksInData(ws.dir, dir);
    if (canonicalJson(skillFileManifest(readSkillFiles(dir))) !== canonicalJson(skillFileManifest(files))) {
      throw new Error(`The destination has a different copy of ${skill.name}. Resolve the skill conflict before moving this bot.`);
    }
    grantSharedSkill(ws.state, bot, name);
    return true;
  }
  trackCreated(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const rootReal = realpathSync(dir);
  for (const file of files) {
    if (typeof file.relPath !== "string" || !file.relPath || file.relPath.includes("..") || file.relPath.startsWith("/")) {
      continue;
    }
    const dest = resolve(rootReal, file.relPath);
    if (!dest.startsWith(rootReal + sep) && dest !== rootReal) continue;
    mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
    writeFileSync(dest, Buffer.from(file.contentBase64, "base64"), { mode: 0o600 });
  }
  skillPaths.set(name, dir);
  assignInstall(ws.state, "skillsOff", [name], [bot.id]);
  return true;
}

function importBotBundleOnTarget(ws, peer, transferId, jobId, bundle, manifest, stagedBlobs = new Map()) {
  const existing = ws.nodeHost.imports[transferId];
  if (existing && ws.state.bots.some((b) => b.id === existing.targetBotId)) {
    const verification = readBackImportedBot(ws, existing);
    return { status: existing.status, targetBotId: existing.targetBotId, verification, alreadyImported: true };
  }

  const isV2 = (bundle.version ?? 1) >= 2 || bundle.continuity !== undefined || bundle.goals !== undefined;
  const incomingGoals = isV2 && Array.isArray(bundle.goals) ? bundle.goals : [];

  // Pre-validate Bundle v2 continuity paths so out-of-scope filenames, legacy Markdown
  // pages, and symlinked destination paths are refused before mutating workspace state.
  if (isV2 && bundle.continuity && typeof bundle.continuity === "object") {
    for (const relPath of Object.keys(bundle.continuity.files ?? {})) {
      if (!isSafeRelPath(relPath)) {
        throw new Error(`Refusing out-of-scope continuity file: ${relPath}`);
      }
    }
    const bankEntries = Array.isArray(bundle.continuity.owner?.bank) ? bundle.continuity.owner.bank : [];
    if (bankEntries.length > 0) {
      const bankDir = join(ownerScopeDir(ws.dir), "bank");
      if (!isSafeWithinRoot(ws.dir, bankDir, { allowMissing: true })) {
        throw new Error("Refusing out-of-scope bank directory on destination.");
      }
      for (const entry of bankEntries) {
        if (entry && typeof entry.kind === "string" && /^[a-z]{1,20}$/.test(entry.kind)) {
          if (!isSafeWithinRoot(ws.dir, join(bankDir, `${entry.kind}.jsonl`), { allowMissing: true })) {
            throw new Error(`Refusing symlinked destination bank file for kind ${entry.kind}.`);
          }
        }
      }
    }
    for (const storeName of ["people", "groups"]) {
      const slice = bundle.continuity.owner?.[storeName];
      const pages = slice?.pages && typeof slice.pages === "object" ? slice.pages : {};
      const storeDir = join(ownerScopeDir(ws.dir), storeName);
      if (slice?.index?.length || Object.keys(pages).length) {
        if (!isSafeWithinRoot(ws.dir, storeDir, { allowMissing: true })) {
          throw new Error(`Refusing out-of-scope ${storeName} directory on destination.`);
        }
        if (!isSafeWithinRoot(ws.dir, join(storeDir, "index.json"), { allowMissing: true })) {
          throw new Error(`Refusing symlinked destination ${storeName} index.json.`);
        }
      }
      for (const name of Object.keys(pages)) {
        if (name === "index.jsonl" || !SAFE_JSONL_PAGE_RE.test(name)) {
          throw new Error(`Refusing out-of-scope ${storeName} page: ${name}`);
        }
        if (!isSafeWithinRoot(ws.dir, join(storeDir, name), { allowMissing: true })) {
          throw new Error(`Refusing symlinked destination ${storeName} page: ${name}`);
        }
      }
    }
  }

  // Pre-validate every goal attachment blob before mutating workspace state.
  const verifiedGoalBlobs = new Map();
  for (const goal of incomingGoals) {
    const sourceGoalId = String(goal?.item?.id ?? "");
    let goalBytes = 0;
    for (const att of goal?.attachments ?? []) {
      const relPath = String(att?.relPath ?? "");
      if (!SAFE_GOAL_ID_RE.test(sourceGoalId) || !isSafeGoalAttachmentRelPath(relPath)) {
        throw new Error(`Invalid goal attachment path: ${relPath}`);
      }
      const key = blobKeyOf(sourceGoalId, relPath);
      const blob = stagedBlobs.get(key);
      if (!blob || !blob.committed || !existsSync(blob.tempPath)) {
        throw new Error(`Missing staged goal attachment ${relPath} for goal ${sourceGoalId}.`);
      }
      if (blob.actualSha256 !== att.sha256 || blob.actualBytes !== Number(att.bytes)) {
        throw new Error(`Goal attachment verification failed for ${relPath}.`);
      }
      goalBytes += blob.actualBytes;
      if (goalBytes > MAX_GOAL_ATTACHMENT_BYTES) {
        throw new Error(`Goal ${sourceGoalId} attachments exceed ${MAX_GOAL_ATTACHMENT_BYTES} bytes.`);
      }
      verifiedGoalBlobs.set(key, blob);
    }
  }

  // Preflight all frame target paths, symlinks, and SQLite blob integrity BEFORE mutating target state or files.
  const framesDir = join(ws.dir, "frames");
  const frameEntries = Object.values(bundle.frames ?? {});
  const preflightFrames = [];
  if (frameEntries.length) {
    assertNoSymlinksInData(ws.dir, framesDir);
    const existingFrameIds = new Set((ws.state.frames ?? []).map((f) => f.id));
    for (const frame of frameEntries) {
      const validId = typeof frame.id === "string" && SAFE_FRAME_ID_RE.test(frame.id);
      const collided = !validId || existingFrameIds.has(frame.id);
      const frameId = collided ? randomUUID() : frame.id;
      existingFrameIds.add(frameId);

      const htmlOutPath = join(framesDir, frameId + ".html");
      assertNoSymlinksInData(ws.dir, htmlOutPath);
      const jsonOutPath = frame.data !== undefined ? join(framesDir, frameId + ".json") : null;
      if (jsonOutPath) assertNoSymlinksInData(ws.dir, jsonOutPath);

      const plannedBlobs = [];
      for (const blobDesc of Array.isArray(frame.blobs) ? frame.blobs : []) {
        if (!isSafeFrameBlobRelPath(blobDesc?.relPath)) continue;
        const staged = stagedBlobs?.get(frameBlobKeyOf(frame.id, blobDesc.relPath));
        if (!staged || !staged.committed || !existsSync(staged.tempPath)) {
          throw new Error(`Missing staged panel asset ${blobDesc.relPath} for frame ${frame.id}.`);
        }
        if (isFrameSqliteBlobPath(blobDesc.relPath)) {
          validateImportedSqliteFile(staged.tempPath);
        }
        const targetPath = resolveFrameBlobSourcePath(ws.dir, frameId, blobDesc.relPath);
        assertNoSymlinksInData(ws.dir, targetPath);
        plannedBlobs.push({ blobDesc, staged, targetPath });
      }

      const liveOutPath =
        typeof frame.liveVersion === "string" && /^v[1-9]\d*$/.test(frame.liveVersion)
          ? join(framesDir, `${frameId}.versions`, "live")
          : null;
      if (liveOutPath) assertNoSymlinksInData(ws.dir, liveOutPath);

      preflightFrames.push({ frame, frameId, collided, htmlOutPath, jsonOutPath, plannedBlobs, liveOutPath });
    }
  }

  // Snapshot workspace state and track newly created disk paths so any mid-import failure rolls back cleanly.
  const prevState = structuredClone(ws.state);
  const createdPaths = [];
  const trackCreated = (targetPath) => {
    if (!existsSync(targetPath)) createdPaths.push(targetPath);
  };
  const rollbackTargetImport = () => {
    try {
      ws.frames?.closeAll?.();
    } catch {}
    for (let idx = createdPaths.length - 1; idx >= 0; idx -= 1) {
      try {
        rmSync(createdPaths[idx], { recursive: true, force: true });
      } catch {}
    }
    ws.state = prevState;
  };

  try {
  const incomingBot = structuredClone(bundle.bot);
  const sourceBotId = incomingBot.id;
  // Preserve bot ID if unused on target; otherwise allocate a fresh UUID and remap references.
  const idTaken = ws.state.bots.some((b) => b.id === sourceBotId);
  const targetBotId = idTaken ? randomUUID() : sourceBotId;
  incomingBot.id = targetBotId;
  incomingBot.face = "idle";
  incomingBot.migratedFrom = {
    hostId: peer.serverId,
    hostName: peer.name,
    sourceBotId,
    transferId,
    at: Date.now(),
  };
  incomingBot.migratedPluginEnablement = Array.isArray(bundle.pluginEnablement) ? bundle.pluginEnablement : [];
  incomingBot.migratedProjectRefs = Array.isArray(bundle.projectRefs) ? bundle.projectRefs : [];

  const existingSkills = ws.integrations.initializeBots([incomingBot]);
  ws.state.bots.push(incomingBot);
  const importedSkillNames = [];
  if (bundle.skills?.length) {
    const skillPaths = new Map(existingSkills.map(skill => [skill.name, skill.path]));
    for (const skill of bundle.skills) {
      if (writeImportedSkill(ws, skill, incomingBot, skillPaths, trackCreated)) importedSkillNames.push(skill.name);
    }
  }
  // Record only exclusions that remain after restoring the bot's transferred grants.
  const localOff = {};
  for (const field of ["skillsOff", "mcpOff"]) {
    const additions = incomingBot[field]?.filter(key => !bundle.bot[field]?.includes(key));
    if (additions?.length) localOff[field] = additions;
  }
  // Import chats with remapped IDs where needed to prevent collisions.
  const chatIdMap = new Map();
  const importedChats = [];
  for (const rawChat of bundle.chats ?? []) {
    const chat = structuredClone(rawChat);
    const oldChatId = chat.id;
    const chatCollision = ws.state.chats.some((c) => c.id === oldChatId);
    const newChatId = chatCollision || (chat.main && idTaken) ? randomUUID() : oldChatId;
    chatIdMap.set(oldChatId, newChatId);
    chat.id = newChatId;
    chat.botId = targetBotId;
    chat.restartSession = true;
    // Routines ALWAYS stay disabled on target until source verifies and calls migrate.activate!
    if (Array.isArray(chat.schedules)) {
      chat.schedules = chat.schedules.map((schedule) => ({
        ...schedule,
        originalEnabled: schedule.originalEnabled ?? (schedule.enabled !== false),
        enabled: false,
      }));
    }
    importedChats.push(chat);
  }
  ws.state.chats.push(...importedChats);

  // Import runs associated with the imported chats.
  const runIdMap = new Map();
  const importedRuns = [];
  for (const rawRun of bundle.runs ?? []) {
    const mappedChatId = chatIdMap.get(rawRun.chatId);
    if (!mappedChatId) continue;
    const run = structuredClone(rawRun);
    const oldRunId = run.id;
    const newRunId = ws.state.runs.some((r) => r.id === oldRunId) ? randomUUID() : oldRunId;
    if (oldRunId) runIdMap.set(oldRunId, newRunId);
    run.id = newRunId;
    run.chatId = mappedChatId;
    if (run.botId === sourceBotId) run.botId = targetBotId;
    if (run.delivery?.chatId && chatIdMap.has(run.delivery.chatId)) {
      run.delivery = { ...run.delivery, chatId: chatIdMap.get(run.delivery.chatId) };
    }
    importedRuns.push(run);
  }
  ws.state.runs.push(...importedRuns);

  // Rebind chat message run references (including nested delivered-card alert.runId) when colliding run IDs were remapped.
  if (runIdMap.size > 0) {
    const rebindMessageRuns = (messages) => {
      for (const msg of messages ?? []) {
        if (!msg || typeof msg !== "object") continue;
        if (msg.runId && runIdMap.has(msg.runId)) msg.runId = runIdMap.get(msg.runId);
        if (msg.proactiveRunId && runIdMap.has(msg.proactiveRunId)) msg.proactiveRunId = runIdMap.get(msg.proactiveRunId);
        if (msg.alert && typeof msg.alert === "object" && msg.alert.runId && runIdMap.has(msg.alert.runId)) {
          msg.alert = { ...msg.alert, runId: runIdMap.get(msg.alert.runId) };
        }
      }
    };
    for (const chat of importedChats) {
      rebindMessageRuns(chat.messages);
      if (chat.savedForks && typeof chat.savedForks === "object") {
        for (const fork of Object.values(chat.savedForks)) {
          rebindMessageRuns(fork?.messages);
        }
      }
    }
  }

  // Import Today panels and remap panel IDs & frame owners cleanly.
  const panelIdMap = new Map();
  const importedPanels = [];
  for (const rawPanel of bundle.panels ?? []) {
    const panel = structuredClone(rawPanel);
    const oldPanelId = panel.id;
    const newPanelId = ws.state.panels.some((p) => p.id === oldPanelId) ? randomUUID() : oldPanelId;
    panelIdMap.set(oldPanelId, newPanelId);
    panel.id = newPanelId;
    panel.botId = targetBotId;
    if (!panel.spaceId || !(ws.state.spaces ?? []).some((s) => s.id === panel.spaceId)) {
      const targetToday = (ws.state.spaces ?? []).find((s) => s.builtin === "today" && !s.createdBy);
      if (targetToday) panel.spaceId = targetToday.id;
    }
    if (panel.refreshChatId && chatIdMap.has(panel.refreshChatId)) {
      panel.refreshChatId = chatIdMap.get(panel.refreshChatId);
    }
    importedPanels.push(panel);
    ws.state.panels.push(panel);
    if (panel.spaceId) ws.spaces?.touch?.(panel.spaceId);
  }

  // Import HTML frames (plus optional SQLite DB & versioned builds) using preflighted paths and staged installs.
  const frameIdMap = new Map();
  const reverseFrameIdRemaps = {};
  if (preflightFrames.length) {
    trackCreated(framesDir);
    mkdirSync(framesDir, { recursive: true, mode: 0o700 });
    ws.state.frames ??= [];
    for (const plan of preflightFrames) {
      const { frame, frameId, collided, htmlOutPath, jsonOutPath, plannedBlobs, liveOutPath } = plan;
      let owner = frame.owner || "";
      if (owner.startsWith("panel:")) {
        const oldId = owner.slice("panel:".length);
        owner = "panel:" + (panelIdMap.get(oldId) ?? oldId);
      } else if (owner.startsWith("chat:")) {
        const oldId = owner.slice("chat:".length);
        owner = "chat:" + (chatIdMap.get(oldId) ?? oldId);
      }
      frameIdMap.set(frame.id, frameId);
      if (collided) reverseFrameIdRemaps[frameId] = frame.id;

      assertNoSymlinksInData(ws.dir, htmlOutPath);
      trackCreated(htmlOutPath);
      writeFileSync(htmlOutPath, String(frame.html ?? ""), { mode: 0o600 });
      if (jsonOutPath) {
        assertNoSymlinksInData(ws.dir, jsonOutPath);
        trackCreated(jsonOutPath);
        writeFileSync(jsonOutPath, JSON.stringify(frame.data), { mode: 0o600 });
      }

      const versionsRoot = join(framesDir, `${frameId}.versions`);
      let restoredSqlite = Boolean(frame.sqlite);
      const versionDirs = new Set();
      for (const { blobDesc, staged, targetPath } of plannedBlobs) {
        if (blobDesc.relPath !== "db.sqlite") trackCreated(versionsRoot);
        assertNoSymlinksInData(ws.dir, targetPath);
        mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
        assertNoSymlinksInData(ws.dir, targetPath);
        trackCreated(targetPath);
        const tmpCopy = `${targetPath}.import.${process.pid}.${Date.now()}`;
        copyFileSync(staged.tempPath, tmpCopy);
        try { chmodSync(tmpCopy, 0o600); } catch {}
        renameSync(tmpCopy, targetPath);
        if (blobDesc.relPath === "db.sqlite") {
          restoredSqlite = true;
        } else {
          const m = SAFE_FRAME_VERSION_FILE_RE.exec(blobDesc.relPath);
          if (m) versionDirs.add(m[1]);
        }
      }
      const versionCount = versionDirs.size;
      if (liveOutPath) {
        trackCreated(versionsRoot);
        assertNoSymlinksInData(ws.dir, liveOutPath);
        mkdirSync(versionsRoot, { recursive: true, mode: 0o700 });
        assertNoSymlinksInData(ws.dir, liveOutPath);
        trackCreated(liveOutPath);
        writeFileSync(liveOutPath, frame.liveVersion, { mode: 0o600 });
      }
      const liveVersionNum =
        typeof frame.liveVersion === "string" && /^v[1-9]\d*$/.test(frame.liveVersion)
          ? Number(frame.liveVersion.slice(1))
          : undefined;
      ws.state.frames.push({
        id: frameId,
        owner,
        botId: targetBotId,
        ...(restoredSqlite ? { sqlite: true } : {}),
        ...(liveVersionNum ? { liveVersion: liveVersionNum } : {}),
        ...(versionCount > 0 ? { versionCount } : {}),
      });
    }

    // Rewrite colliding frame references in imported panels and chat cards.
    if (Object.keys(reverseFrameIdRemaps).length > 0) {
      const remapBlocks = (blocks) => {
        if (!Array.isArray(blocks)) return;
        for (const block of blocks) {
          if (block?.type === "html" && typeof block.frame === "string" && frameIdMap.has(block.frame)) {
            block.frame = frameIdMap.get(block.frame);
          }
        }
      };
      for (const panel of importedPanels) remapBlocks(panel.blocks);
      for (const run of importedRuns) {
        for (const card of run.cards ?? []) remapBlocks(card?.blocks);
      }
    }
  }

  // Import memory, feed taste summary, proactive traces, & profile files.
  if (typeof bundle.memory === "string" && bundle.memory.trim()) {
    ws.memory.write(targetBotId, bundle.memory);
  }
  const hasContinuityFeedTaste =
    isV2 &&
    bundle.continuity?.files &&
    typeof bundle.continuity.files === "object" &&
    typeof bundle.continuity.files["feed-taste.md"] === "string";
  if (!hasContinuityFeedTaste && typeof bundle.feedTaste === "string" && bundle.feedTaste.trim()) {
    writeFeedTaste(ws, targetBotId, bundle.feedTaste);
  }
  if (typeof bundle.traces === "string" && bundle.traces.trim()) {
    const cleanTraces = sanitizeTracesRaw(targetBotId, bundle.traces, Date.now(), { chatIdMap, runIdMap });
    if (cleanTraces) writeTracesRaw(ws, targetBotId, cleanTraces);
  }
  for (const [file, text] of Object.entries(bundle.profileFiles ?? {})) {
    if (typeof text === "string" && text.length > 0) {
      writeBotProfileDirect(ws, targetBotId, file, text);
    }
  }

  // Import Bundle v2 continuity files, owner-scoped slices, and goal workspaces.
  if (isV2) {
    const idMaps = { sourceBotId, targetBotId, chatIdMap, runIdMap };
    const { hasPremigration, wroteDaily } = writeContinuityFilesDirect(
      ws,
      targetBotId,
      bundle.continuity?.files,
      idMaps,
    );
    const bankEntries = bundle.continuity?.owner?.bank;
    let importedBank = 0;
    if (Array.isArray(bankEntries) && bankEntries.length > 0) {
      importedBank = importOwnerBankSlice(ws, targetBotId, bankEntries, idMaps);
    }
    if (importedBank > 0) {
      try { rebuildDomainsForBot(ws, targetBotId); } catch {}
    }
    const importedPeople = importOwnerNamedSlice(ws, targetBotId, "people", bundle.continuity?.owner?.people, idMaps);
    const importedGroups = importOwnerNamedSlice(ws, targetBotId, "groups", bundle.continuity?.owner?.groups, idMaps);
    if ((wroteDaily && importedBank === 0) || importedPeople > 0 || importedGroups > 0) {
      rebuildMemoryFtsIndex(ws);
    }
    if (hasPremigration || (Array.isArray(bankEntries) && bankEntries.length > 0)) {
      stampMigratedMarker(ws, targetBotId, {
        memoryText: typeof bundle.memory === "string" ? bundle.memory : "",
        userText: typeof bundle.profileFiles?.["USER.md"] === "string" ? bundle.profileFiles["USER.md"] : "",
      });
    }
    if (incomingGoals.length > 0) {
      ws.state.board ??= [];
      const fallbackGoalSpaceId = ws.spaces?.forCards?.("owner", "goal")?.id ?? "";
      const spaceIds = new Set((ws.state.spaces ?? []).map((s) => s.id));
      const orderedGoals = [...incomingGoals].sort((a, b) => {
        const aSub = a?.item?.parentGoalId ? 1 : 0;
        const bSub = b?.item?.parentGoalId ? 1 : 0;
        return aSub - bSub;
      });
      const goalIdMap = new Map();
      const touchedSpaces = new Set();
      for (const entry of orderedGoals) {
        if (!entry?.item || typeof entry.item !== "object") continue;
        const item = structuredClone(entry.item);
        const oldGoalId = String(item.id ?? "");
        const validOldId = SAFE_GOAL_ID_RE.test(oldGoalId);
        const idCollides =
          !validOldId ||
          ws.state.board.some((b) => b.id === oldGoalId) ||
          existsSync(goalDirPath(ws.dir, oldGoalId));
        const newGoalId = idCollides ? randomUUID() : oldGoalId;
        if (oldGoalId) goalIdMap.set(oldGoalId, newGoalId);
        item.id = newGoalId;
        item.kind = "goal";
        item.botId = targetBotId;
        if (!item.spaceId || !spaceIds.has(item.spaceId)) {
          item.spaceId = fallbackGoalSpaceId || item.spaceId || "";
        }
        if (item.parentGoalId) {
          const mappedParent = goalIdMap.get(item.parentGoalId);
          if (mappedParent) item.parentGoalId = mappedParent;
          else delete item.parentGoalId;
        }
        ws.state.board.push(item);
        if (item.spaceId) touchedSpaces.add(item.spaceId);

        const folderRoot = goalDirPath(ws.dir, newGoalId);
        trackCreated(folderRoot);
        const textFiles = entry.textFiles && typeof entry.textFiles === "object" ? entry.textFiles : {};
        for (const [relPath, text] of Object.entries(textFiles)) {
          if (!isSafeGoalTextRelPath(relPath) || typeof text !== "string") continue;
          const dest = resolve(folderRoot, relPath);
          if (!dest.startsWith(folderRoot + sep)) continue;
          assertNoSymlinksInData(ws.dir, dest);
          mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
          const tmp = `${dest}.tmp.${process.pid}.${Date.now()}`;
          writeFileSync(tmp, text, { mode: 0o600 });
          renameSync(tmp, dest);
        }

        const attachments = Array.isArray(entry.attachments) ? entry.attachments : [];
        for (const att of attachments) {
          if (!att || !isSafeGoalAttachmentRelPath(att.relPath)) continue;
          const staged = verifiedGoalBlobs.get(blobKeyOf(oldGoalId, att.relPath));
          if (!staged?.tempPath || !existsSync(staged.tempPath)) {
            throw new Error(`Missing staged attachment ${att.relPath} for goal ${oldGoalId}.`);
          }
          const dest = resolve(folderRoot, att.relPath);
          if (!dest.startsWith(folderRoot + sep)) continue;
          assertNoSymlinksInData(ws.dir, dest);
          mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
          const tmp = `${dest}.tmp.${process.pid}.${Date.now()}`;
          copyFileSync(staged.tempPath, tmp);
          renameSync(tmp, dest);
        }

        if (entry.letterReadState && typeof entry.letterReadState === "object") {
          for (const [date, readAt] of Object.entries(entry.letterReadState)) {
            if (typeof readAt === "number" && Number.isFinite(readAt) && readAt > 0) {
              markGoalLetterRead(ws.dir, newGoalId, date, true, readAt);
            }
          }
        }
      }
      for (const spaceId of touchedSpaces) ws.spaces?.touch?.(spaceId);
    }
    ws.memory?.rebuildIndex?.();
  }

  // Apply plugin enablement for plugins already installed on the target host.
  if (Array.isArray(ws.plugins?.records) && Array.isArray(bundle.pluginEnablement)) {
    let pluginsChanged = false;
    for (const pref of bundle.pluginEnablement) {
      const row = ws.plugins.records.find((r) => r.id === pref.id || r.name === pref.name);
      if (row && Array.isArray(row.bots) && !row.bots.includes(targetBotId)) {
        row.bots.push(targetBotId);
        pluginsChanged = true;
      }
    }
    if (pluginsChanged && typeof ws.plugins.save === "function") {
      try {
        ws.plugins.save();
      } catch {}
    }
  }

  const record = {
    transferId,
    jobId,
    sourceHostId: peer.serverId,
    sourceHostName: peer.name,
    sourceBotId,
    targetBotId,
    botName: incomingBot.name,
    bundleVersion: Number(bundle.version ?? 1),
    skillNames: importedSkillNames,
    ...(Object.keys(localOff).length && { localOff }),
    ...(Object.keys(reverseFrameIdRemaps).length > 0 && { frameIdRemaps: reverseFrameIdRemaps }),
    schemaVersion: isV2 ? CONVERT_SCHEMA_VERSION : 1,
    manifest,
    status: "imported",
    routinesActivated: false,
    at: Date.now(),
  };
  ws.nodeHost.imports[transferId] = record;
  ws.clearCatalogs?.();
  ws.save();

  const verification = readBackImportedBot(ws, record);
  return { status: "imported", targetBotId, verification, alreadyImported: false };
  } catch (error) {
    delete ws.nodeHost.imports[transferId];
    rollbackTargetImport();
    throw error;
  }
}

/**
 * Handles incoming migration RPCs on a target host over same-owner teamwork-peers.
 */
export async function receiveMigration(ws, peer, operation, payload = {}) {
  if (ws.closing) throw new Error("The destination is closing.");
  const transferId = safeText(payload.transferId, 120);
  if (!transferId) throw new Error("Missing transfer ID.");
  const staging = (ws.nodeHost.migrationStaging ??= new Map());

  if (operation === "migrate.begin") {
    const existing = ws.nodeHost.imports[transferId];
    // The source changed after verification: drop the stale, never-activated copy so a fresh one replaces it.
    // Only a copy that still matches what the source verified is replaced, so edits made here are never dropped.
    const existingPresent = existing && ws.state.bots.some((b) => b.id === existing.targetBotId);
    const existingVerification = existingPresent ? readBackImportedBot(ws, existing) : null;
    const matchesReplace =
      !existingPresent ||
      (existingVerification.contentSha256 === payload.replaceSha256 &&
        (!payload.replaceExtendedSha256 || existingVerification.extendedSha256 === payload.replaceExtendedSha256));
    if (
      typeof payload.replaceSha256 === "string" &&
      existing &&
      !existing.routinesActivated &&
      existing.status !== "committed" &&
      existing.sourceHostId === peer.serverId &&
      matchesReplace
    ) {
      await peer.verify();
      if (existingPresent) {
        await removeBotForConversion(ws, existing.targetBotId);
      }
      delete ws.nodeHost.imports[transferId];
      staging.delete(transferId);
      cleanupTransferStaging(ws.dir, transferId);
      ws.save();
    } else if (existingPresent) {
      return {
        status: existing.status,
        receiptVersion: MIGRATION_RECEIPT_VERSION,
        alreadyImported: true,
        targetBotId: existing.targetBotId,
        verification: existingVerification,
      };
    }
    const totalChunks = Number(payload.totalChunks);
    const totalBytes = Number(payload.totalBytes);
    if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > MAX_TRANSFER_CHUNKS) {
      throw new Error("Invalid migration chunk count.");
    }
    if (!Number.isInteger(totalBytes) || totalBytes < 1 || totalBytes > MAX_TRANSFER_BYTES) {
      throw new Error("Migration payload exceeds maximum size.");
    }
    const existingStage = staging.get(transferId);
    if (
      existingStage &&
      existingStage.peerServerId === peer.serverId &&
      existingStage.totalChunks === totalChunks &&
      existingStage.totalBytes === totalBytes &&
      existingStage.manifest?.contentSha256 === (payload.manifest?.contentSha256 ?? null) &&
      (existingStage.manifest?.extendedSha256 ?? null) === (payload.manifest?.extendedSha256 ?? null) &&
      (!payload.payloadSha256 || existingStage.payloadSha256 === payload.payloadSha256)
    ) {
      return {
        status: "ready",
        receiptVersion: MIGRATION_RECEIPT_VERSION,
        alreadyImported: false,
        receivedChunks: [...existingStage.chunks.keys()].sort((a, b) => a - b),
        committedBlobs: [...(existingStage.blobs?.entries?.() ?? [])]
          .filter(([, b]) => b.committed && existsSync(b.tempPath))
          .map(([k]) => k),
      };
    }
    cleanupTransferStaging(ws.dir, transferId);
    staging.set(transferId, {
      transferId,
      jobId: safeText(payload.jobId, 120),
      peerServerId: peer.serverId,
      manifest: payload.manifest ?? null,
      payloadSha256: typeof payload.payloadSha256 === "string" ? payload.payloadSha256 : null,
      totalChunks,
      totalBytes,
      chunks: new Map(),
      blobs: new Map(),
      stagingDir: stagingDirForTransfer(ws.dir, transferId),
      createdAt: Date.now(),
    });
    return {
      status: "ready",
      receiptVersion: MIGRATION_RECEIPT_VERSION,
      alreadyImported: false,
      receivedChunks: [],
      committedBlobs: [],
    };
  }

  if (operation === "migrate.chunk") {
    const stage = staging.get(transferId);
    if (!stage || stage.peerServerId !== peer.serverId) {
      throw new Error("Unknown or expired migration staging session.");
    }
    const index = Number(payload.index);
    if (!Number.isInteger(index) || index < 0 || index >= stage.totalChunks) {
      throw new Error("Invalid chunk index.");
    }
    if (typeof payload.data !== "string" || typeof payload.sha256 !== "string") {
      throw new Error("Invalid chunk payload.");
    }
    const buf = Buffer.from(payload.data, "base64");
    if (sha256(buf) !== payload.sha256) {
      throw new Error("Chunk checksum mismatch.");
    }
    stage.chunks.set(index, buf);
    return { status: "chunk_ok", index, received: stage.chunks.size, totalChunks: stage.totalChunks };
  }

  if (operation === "migrate.blob.start") {
    const stage = staging.get(transferId);
    if (!stage || stage.peerServerId !== peer.serverId) {
      throw new Error("Unknown or expired migration staging session.");
    }
    const isFrameBlob = payload.kind === "frame" || (typeof payload.frameId === "string" && payload.frameId.length > 0);
    const totalBytes = Number(payload.totalBytes);
    const totalChunks = Number(payload.totalChunks);
    const expectedSha256 = typeof payload.sha256 === "string" ? payload.sha256 : "";
    const relPath = typeof payload.relPath === "string" ? payload.relPath : "";
    if (!SHA256_RE.test(expectedSha256)) {
      throw new Error("Invalid attachment checksum.");
    }
    const expectedChunks = totalBytes === 0 ? 0 : Math.ceil(totalBytes / CHUNK_BYTES);
    if (!Number.isInteger(totalChunks) || totalChunks !== expectedChunks) {
      throw new Error("Invalid attachment chunk count.");
    }

    if (isFrameBlob) {
      const frameId = safeText(payload.frameId, 80);
      if (!SAFE_FRAME_ID_RE.test(frameId)) throw new Error("Invalid frame ID for panel asset.");
      if (!isSafeFrameBlobRelPath(relPath)) throw new Error("Invalid panel asset path.");
      const maxSingle = frameBlobMaxBytes(relPath);
      if (!Number.isInteger(totalBytes) || totalBytes < 0 || totalBytes > maxSingle) {
        throw new Error("Panel asset exceeds size limit.");
      }
      const key = frameBlobKeyOf(frameId, relPath);
      const prev = stage.blobs.get(key);
      if (
        prev &&
        prev.committed &&
        prev.actualSha256 === expectedSha256 &&
        prev.actualBytes === totalBytes &&
        existsSync(prev.tempPath)
      ) {
        return { status: "already_committed", kind: "frame", frameId, relPath, key };
      }
      let frameBytes = totalBytes;
      for (const [k, existingBlob] of stage.blobs.entries()) {
        if (k !== key && existingBlob.kind === "frame") frameBytes += existingBlob.totalBytes;
      }
      if (frameBytes > FRAME_TOTAL_BLOB_MAX_BYTES) {
        throw new Error("Panel frame assets exceed transfer cap.");
      }
      mkdirSync(stage.stagingDir, { recursive: true, mode: 0o700 });
      const tempPath = join(stage.stagingDir, `${sha256(key).slice(0, 32)}.blob`);
      writeFileSync(tempPath, Buffer.alloc(0), { mode: 0o600 });
      stage.blobs.set(key, {
        kind: "frame",
        frameId,
        relPath,
        totalBytes,
        totalChunks,
        expectedSha256,
        receivedChunks: new Set(),
        tempPath,
        committed: false,
        actualBytes: 0,
        actualSha256: "",
      });
      return { status: "blob_ready", kind: "frame", frameId, relPath };
    }

    const goalId = safeText(payload.goalId, 80);
    if (!SAFE_GOAL_ID_RE.test(goalId)) throw new Error("Invalid goal ID for attachment.");
    if (!isSafeGoalAttachmentRelPath(relPath)) throw new Error("Invalid attachment path.");
    if (!Number.isInteger(totalBytes) || totalBytes < 0 || totalBytes > FILES_MAX_BYTES) {
      throw new Error("Attachment exceeds size limit.");
    }
    const key = blobKeyOf(goalId, relPath);
    const prev = stage.blobs.get(key);
    if (
      prev &&
      prev.committed &&
      prev.actualSha256 === expectedSha256 &&
      prev.actualBytes === totalBytes &&
      existsSync(prev.tempPath)
    ) {
      return { status: "already_committed", goalId, relPath, key };
    }
    let goalBytes = totalBytes;
    for (const [k, existingBlob] of stage.blobs.entries()) {
      if (k !== key && existingBlob.goalId === goalId) goalBytes += existingBlob.totalBytes;
    }
    if (goalBytes > FILES_MAX_BYTES) {
      throw new Error("Goal attachments exceed 50 MiB cap.");
    }
    mkdirSync(stage.stagingDir, { recursive: true, mode: 0o700 });
    const tempPath = join(stage.stagingDir, `${sha256(key).slice(0, 32)}.blob`);
    writeFileSync(tempPath, Buffer.alloc(0), { mode: 0o600 });
    stage.blobs.set(key, {
      goalId,
      relPath,
      totalBytes,
      totalChunks,
      expectedSha256,
      receivedChunks: new Set(),
      tempPath,
      committed: false,
      actualBytes: 0,
      actualSha256: "",
    });
    return { status: "blob_ready", goalId, relPath };
  }

  if (operation === "migrate.blob.chunk") {
    const stage = staging.get(transferId);
    if (!stage || stage.peerServerId !== peer.serverId) {
      throw new Error("Unknown or expired migration staging session.");
    }
    const isFrameBlob = payload.kind === "frame" || (typeof payload.frameId === "string" && payload.frameId.length > 0);
    const relPath = typeof payload.relPath === "string" ? payload.relPath : "";
    const goalId = isFrameBlob ? "" : safeText(payload.goalId, 80);
    const frameId = isFrameBlob ? safeText(payload.frameId, 80) : "";
    const key = isFrameBlob ? frameBlobKeyOf(frameId, relPath) : blobKeyOf(goalId, relPath);
    const blob = stage.blobs.get(key);
    if (!blob || blob.committed) {
      throw new Error("Unknown or already committed attachment staging session.");
    }
    const index = Number(payload.index);
    if (!Number.isInteger(index) || index < 0 || index >= blob.totalChunks) {
      throw new Error("Invalid attachment chunk index.");
    }
    if (typeof payload.data !== "string" || typeof payload.sha256 !== "string") {
      throw new Error("Invalid attachment chunk payload.");
    }
    const buf = Buffer.from(payload.data, "base64");
    if (buf.length > CHUNK_BYTES) throw new Error("Attachment chunk exceeds chunk size.");
    if (sha256(buf) !== payload.sha256) throw new Error("Goal attachment chunk checksum mismatch.");
    const offset = index * CHUNK_BYTES;
    const isLast = index === blob.totalChunks - 1;
    if (
      (!isLast && buf.length !== CHUNK_BYTES) ||
      offset + buf.length > blob.totalBytes ||
      (isLast && offset + buf.length !== blob.totalBytes)
    ) {
      throw new Error("Attachment chunk length mismatch.");
    }
    const fd = openSync(blob.tempPath, "r+");
    try {
      let off = 0;
      while (off < buf.length) {
        off += writeSync(fd, buf, off, buf.length - off, offset + off);
      }
    } finally {
      closeSync(fd);
    }
    blob.receivedChunks.add(index);
    return {
      status: "blob_chunk_ok",
      ...(isFrameBlob ? { kind: "frame", frameId } : { goalId }),
      relPath,
      index,
      received: blob.receivedChunks.size,
      totalChunks: blob.totalChunks,
    };
  }

  if (operation === "migrate.blob.commit") {
    const stage = staging.get(transferId);
    if (!stage || stage.peerServerId !== peer.serverId) {
      throw new Error("Unknown or expired migration staging session.");
    }
    const isFrameBlob = payload.kind === "frame" || (typeof payload.frameId === "string" && payload.frameId.length > 0);
    const relPath = typeof payload.relPath === "string" ? payload.relPath : "";
    const goalId = isFrameBlob ? "" : safeText(payload.goalId, 80);
    const frameId = isFrameBlob ? safeText(payload.frameId, 80) : "";
    const key = isFrameBlob ? frameBlobKeyOf(frameId, relPath) : blobKeyOf(goalId, relPath);
    const blob = stage.blobs.get(key);
    if (!blob) throw new Error("Unknown attachment staging session.");
    if (blob.committed) {
      return {
        status: "blob_committed",
        ...(isFrameBlob ? { kind: "frame", frameId } : { goalId }),
        relPath,
        bytes: blob.actualBytes,
        sha256: blob.actualSha256,
      };
    }
    if (blob.receivedChunks.size !== blob.totalChunks) {
      throw new Error(`Incomplete attachment transfer (${blob.receivedChunks.size}/${blob.totalChunks} chunks).`);
    }
    const actualBytes = existsSync(blob.tempPath) ? statSync(blob.tempPath).size : -1;
    if (actualBytes !== blob.totalBytes) {
      rmSync(blob.tempPath, { force: true });
      stage.blobs.delete(key);
      throw new Error("Attachment byte length mismatch.");
    }
    const { sha256: actualSha256 } = sha256FileInfo(blob.tempPath);
    if (actualSha256 !== blob.expectedSha256 || (payload.sha256 && payload.sha256 !== actualSha256)) {
      rmSync(blob.tempPath, { force: true });
      stage.blobs.delete(key);
      throw new Error("Attachment checksum mismatch.");
    }
    if (isFrameBlob && isFrameSqliteBlobPath(relPath)) {
      try {
        validateImportedSqliteFile(blob.tempPath);
      } catch (error) {
        rmSync(blob.tempPath, { force: true });
        stage.blobs.delete(key);
        throw error;
      }
    }
    blob.committed = true;
    blob.actualBytes = actualBytes;
    blob.actualSha256 = actualSha256;
    return {
      status: "blob_committed",
      ...(isFrameBlob ? { kind: "frame", frameId } : { goalId }),
      relPath,
      bytes: actualBytes,
      sha256: actualSha256,
    };
  }

  if (operation === "migrate.commit") {
    const existing = ws.nodeHost.imports[transferId];
    if (existing && ws.state.bots.some((b) => b.id === existing.targetBotId)) {
      const verification = readBackImportedBot(ws, existing);
      return { status: existing.status, targetBotId: existing.targetBotId, verification, alreadyImported: true };
    }
    const stage = staging.get(transferId);
    if (!stage || stage.peerServerId !== peer.serverId) {
      throw new Error("Unknown migration staging session.");
    }
    if (stage.chunks.size !== stage.totalChunks) {
      throw new Error(`Incomplete migration transfer (${stage.chunks.size}/${stage.totalChunks} chunks received).`);
    }
    const ordered = [];
    for (let i = 0; i < stage.totalChunks; i++) {
      const chunk = stage.chunks.get(i);
      if (!chunk) throw new Error(`Missing migration chunk ${i}.`);
      ordered.push(chunk);
    }
    const fullBuf = Buffer.concat(ordered);
    if (fullBuf.length > MAX_TRANSFER_BYTES) throw new Error("Migration payload exceeds size limit.");
    let bundle;
    try {
      bundle = JSON.parse(fullBuf.toString("utf8"));
    } catch {
      throw new Error("Migration bundle JSON is invalid.");
    }
    const computed = computeBundleManifest(bundle);
    if (stage.manifest?.contentSha256 && computed.contentSha256 !== stage.manifest.contentSha256) {
      throw new Error("Migration bundle checksum mismatch before import.");
    }
    if (stage.manifest?.extendedSha256 && computed.extendedSha256 !== stage.manifest.extendedSha256) {
      throw new Error("Migration bundle extended checksum mismatch before import.");
    }
    // Verify all declared goal attachments were streamed, committed, and match SHA-256 on disk.
    for (const goal of Array.isArray(bundle.goals) ? bundle.goals : []) {
      const goalId = String(goal?.item?.id ?? "");
      const attachments = Array.isArray(goal?.attachments) ? goal.attachments : [];
      let goalBytes = 0;
      for (const att of attachments) {
        if (!SAFE_GOAL_ID_RE.test(goalId) || !isSafeGoalAttachmentRelPath(att?.relPath)) {
          throw new Error("Invalid goal attachment descriptor in migration bundle.");
        }
        goalBytes += Number(att.bytes ?? 0);
        if (goalBytes > FILES_MAX_BYTES) throw new Error("Goal attachments exceed 50 MiB cap.");
        const staged = stage.blobs?.get(blobKeyOf(goalId, att.relPath));
        if (!staged || !staged.committed || !existsSync(staged.tempPath)) {
          throw new Error(`Missing committed attachment ${att.relPath} for goal ${goalId}.`);
        }
        if (staged.actualBytes !== Number(att.bytes) || staged.actualSha256 !== att.sha256) {
          throw new Error(`Attachment checksum mismatch for ${att.relPath}.`);
        }
        if (sha256FileInfo(staged.tempPath).sha256 !== att.sha256) {
          throw new Error(`Staged attachment corrupted on disk for ${att.relPath}.`);
        }
      }
    }
    // Verify all declared panel frame blobs (SQLite DB and version builds) were streamed & verified.
    let totalFrameBlobBytes = 0;
    for (const frame of Object.values(bundle.frames ?? {})) {
      const frameId = String(frame?.id ?? "");
      const blobs = Array.isArray(frame?.blobs) ? frame.blobs : [];
      for (const blobDesc of blobs) {
        if (!SAFE_FRAME_ID_RE.test(frameId) || !isSafeFrameBlobRelPath(blobDesc?.relPath)) {
          throw new Error("Invalid panel asset descriptor in migration bundle.");
        }
        const bytes = Number(blobDesc.bytes ?? 0);
        if (bytes > frameBlobMaxBytes(blobDesc.relPath)) {
          throw new Error(`Panel asset ${blobDesc.relPath} exceeds size limit.`);
        }
        totalFrameBlobBytes += bytes;
        if (totalFrameBlobBytes > FRAME_TOTAL_BLOB_MAX_BYTES) {
          throw new Error("Panel frame assets exceed transfer cap.");
        }
        const staged = stage.blobs?.get(frameBlobKeyOf(frameId, blobDesc.relPath));
        if (!staged || !staged.committed || !existsSync(staged.tempPath)) {
          throw new Error(`Missing committed panel asset ${blobDesc.relPath} for frame ${frameId}.`);
        }
        if (staged.actualBytes !== bytes || staged.actualSha256 !== blobDesc.sha256) {
          throw new Error(`Panel asset checksum mismatch for ${blobDesc.relPath}.`);
        }
        if (sha256FileInfo(staged.tempPath).sha256 !== blobDesc.sha256) {
          throw new Error(`Staged panel asset corrupted on disk for ${blobDesc.relPath}.`);
        }
      }
    }
    await peer.verify();
    try {
      const res = importBotBundleOnTarget(ws, peer, transferId, stage.jobId, bundle, computed, stage.blobs);
      return res;
    } finally {
      staging.delete(transferId);
      cleanupTransferStaging(ws.dir, transferId);
    }
  }

  if (operation === "migrate.verify") {
    const record = ws.nodeHost.imports[transferId];
    if (!record) throw new Error("Unknown migration transfer.");
    const verification = readBackImportedBot(ws, record);
    return { status: record.status, targetBotId: record.targetBotId, verification };
  }

  if (operation === "migrate.activate") {
    const record = ws.nodeHost.imports[transferId];
    if (!record) throw new Error("Unknown migration transfer.");
    await peer.verify();
    if (record.status === "committed" && record.routinesActivated) {
      return { status: "committed", targetBotId: record.targetBotId, activatedRoutines: 0, alreadyActivated: true };
    }
    let activatedRoutines = 0;
    const now = Date.now();
    for (const chat of ownedBotChats(ws, record.targetBotId)) {
      for (const schedule of chat.schedules ?? []) {
        const shouldEnable = schedule.originalEnabled !== false;
        delete schedule.originalEnabled;
        schedule.enabled = shouldEnable;
        if (shouldEnable) {
          activatedRoutines++;
          if (schedule.recurring && schedule.cron) {
            try {
              schedule.nextAt = nextTime(schedule.cron, schedule.timezone, now);
            } catch {}
          }
        }
      }
    }
    record.status = "committed";
    record.routinesActivated = true;
    record.activatedAt = now;
    ws.save();
    return { status: "committed", targetBotId: record.targetBotId, activatedRoutines };
  }

  if (operation === "migrate.rollback") {
    staging.delete(transferId);
    cleanupTransferStaging(ws.dir, transferId);
    const record = ws.nodeHost.imports[transferId];
    if (!record) return { status: "not_found", disabledRoutines: 0 };
    await peer.verify();
    let disabledRoutines = 0;
    for (const chat of ownedBotChats(ws, record.targetBotId)) {
      for (const schedule of chat.schedules ?? []) {
        if (schedule.enabled !== false) {
          schedule.enabled = false;
          disabledRoutines++;
        }
      }
    }
    record.status = "rolled_back";
    record.routinesActivated = false;
    ws.save();
    return { status: "rolled_back", targetBotId: record.targetBotId, disabledRoutines };
  }

  throw new Error("Unknown migration operation.");
}

// ---------------------------------------------------------------------------
// Local snapshot & one-click Undo (never touches link/ or vault.json)
// ---------------------------------------------------------------------------

export function listConversionSnapshots(ws) {
  const root = join(ws.dir, SNAPSHOTS_DIR);
  if (!existsSync(root)) return [];
  const list = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifestFile = join(root, entry.name, "manifest.json");
    if (!existsSync(manifestFile)) continue;
    try {
      const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
      list.push({ ...manifest, path: join(root, entry.name) });
    } catch {}
  }
  return list.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
}

function updateSnapshotManifest(snapshotPath, patch) {
  const file = join(snapshotPath, "manifest.json");
  if (!existsSync(file)) return;
  const current = JSON.parse(readFileSync(file, "utf8"));
  const next = { ...current, ...patch };
  writeFileSync(file + ".tmp", JSON.stringify(next, null, 2), { mode: 0o600 });
  renameSync(file + ".tmp", file);
}

/**
 * Takes a full local backup snapshot of workspace state, bot memories, profile files,
 * HTML frames, custom skills, and plugin config before any move or delete occurs.
 * Phone link (`link/`) and credential vault (`vault.json`/`vault.key`) are untouched.
 */
export function createConversionSnapshot(ws, jobId, meta = {}) {
  ws.flushSave?.();
  ws.save();
  const id = "snap-" + new Date().toISOString().replace(/[:.]/g, "-") + "-" + randomUUID().slice(0, 8);
  const root = join(ws.dir, SNAPSHOTS_DIR);
  const dir = join(root, id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  const copied = [];
  const copyIfExists = (name, filter = null) => {
    const src = join(ws.dir, name);
    if (!existsSync(src)) return;
    cpSync(src, join(dir, name), filter ? { recursive: true, filter } : { recursive: true });
    copied.push(name);
  };

  if (ws.sqlite) {
    // Checkpoint WAL and write a portable JSON snapshot alongside the backup copy so undo works cleanly.
    const exported = JSON.stringify(ws.sqlite.exportState());
    writeFileSync(join(dir, "workspace.json"), exported, { mode: 0o600 });
    copied.push("workspace.json");
  } else {
    copyIfExists("workspace.json");
  }
  copyIfExists("memory", (src) => {
    const base = basename(src);
    return base !== ".staged" && base !== ".upkeep-state.json";
  });
  copyIfExists("files");
  ws.frames?.prepareBackup?.();
  copyIfExists("frames");
  copyIfExists("skills");
  copyIfExists("goals");
  copyIfExists("goal-letter-state.json");
  copyIfExists("plugins.json");

  const workspaceBytes = existsSync(join(dir, "workspace.json"))
    ? readFileSync(join(dir, "workspace.json"))
    : Buffer.alloc(0);

  const manifest = {
    id,
    jobId,
    createdAt: Date.now(),
    status: "active",
    nodeName: meta.nodeName || "",
    priorNodeHost: ws.nodeHost.view(),
    priorOnboarded: !!ws.state.settings?.onboarded,
    copied,
    workspaceSha256: sha256(workspaceBytes),
    botCount: ws.state.bots.length,
    chatCount: ws.state.chats.length,
    transfers: [],
  };

  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2), { mode: 0o600 });
  return { ...manifest, path: dir };
}

/**
 * Restores this computer from a conversion snapshot (one-click Undo).
 * Rolls back routines on reachable target hosts so nothing runs on both computers.
 * Preserves phone link & pairing (`link/`) and vault (`vault.json`).
 */
export async function undoConversion(ws, { snapshotId, peers } = {}) {
  const snapshots = listConversionSnapshots(ws);
  const snapshot = snapshotId
    ? snapshots.find((s) => s.id === snapshotId)
    : snapshots.find((s) => s.status === "active");
  if (!snapshot) throw new Error("No conversion backup snapshot is available to undo.");

  const savedFile = join(snapshot.path, "workspace.json");
  const savedDb = join(snapshot.path, "workspace.db");
  if (!existsSync(savedFile) && !existsSync(savedDb)) throw new Error("Conversion snapshot is missing workspace backup.");

  // Check if any active turns are running before restoring.
  if (ws.active.size > 0) {
    throw new Error("Stop running chats before undoing conversion.");
  }

  // Attempt to disable routines on target hosts for any bots that were moved.
  const unreachableTargets = [];
  const rolledBackBots = [];
  const transfers = Array.isArray(snapshot.transfers) ? snapshot.transfers : [];
  if (transfers.length && peers?.available?.()) {
    let hosts = [];
    try {
      hosts = await peers.hosts(true);
    } catch {}
    const pinByHost = new Map(hosts.map((h) => [h.serverId, h.pin]));
    for (const transfer of transfers) {
      const pin = pinByHost.get(transfer.targetHostId);
      if (!pin) {
        unreachableTargets.push(transfer);
        continue;
      }
      try {
        await peers.call(transfer.targetHostId, "migrate.rollback", { transferId: transfer.transferId }, pin);
        rolledBackBots.push(transfer.botId);
      } catch {
        unreachableTargets.push(transfer);
      }
    }
  } else if (transfers.length) {
    unreachableTargets.push(...transfers);
  }

  // Restore filesystem directories from snapshot (never touches link/ or vault.json!).
  const restoreDir = (name) => {
    const src = join(snapshot.path, name);
    const dst = join(ws.dir, name);
    rmSync(dst, { recursive: true, force: true });
    if (existsSync(src)) cpSync(src, dst, { recursive: true });
  };
  restoreDir("memory");
  restoreDir("files");
  ws.frames?.closeAll?.();
  restoreDir("frames");
  restoreDir("skills");
  restoreDir("goals");
  const snapLetterState = join(snapshot.path, "goal-letter-state.json");
  const dstLetterState = join(ws.dir, "goal-letter-state.json");
  rmSync(dstLetterState, { force: true });
  if (existsSync(snapLetterState)) cpSync(snapLetterState, dstLetterState);
  if (existsSync(join(snapshot.path, "plugins.json"))) {
    cpSync(join(snapshot.path, "plugins.json"), join(ws.dir, "plugins.json"));
    if (ws.plugins) {
      try {
        ws.plugins.records = JSON.parse(readFileSync(join(ws.dir, "plugins.json"), "utf8"));
      } catch {}
    }
  }

  // Reload workspace state from the snapshot (JSON or SQLite).
  const restored = existsSync(savedFile) ? readWorkspace(savedFile) : readWorkspaceState(snapshot.path);
  const restoredNodeHost = restored.nodeHost ?? {};
  delete restored.nodeHost;
  delete restored.hostDispatch;
  delete restored.pendingMessages;
  delete restored.detachedQuestions;
  delete restored.interactionGroups;
  delete restored.outgoingDispatches;
  delete restored.mcpTasks;

  ws.state = restored;
  ws.state.panels ??= [];
  ws.state.projects ??= [];
  ws.state.spaces ??= [];
  ws.state.tasks ??= [];
  ws.state.workflows ??= [];
  ws.state.workflowRuns ??= [];
  ws.nodeHost.enabled = restoredNodeHost.enabled === true;
  ws.nodeHost.name = safeText(restoredNodeHost.name, 80);
  ws.nodeHost.paused = restoredNodeHost.paused === true;
  ws.nodeHost.sharedProjects = Array.isArray(restoredNodeHost.sharedProjects) ? restoredNodeHost.sharedProjects : [];
  ws.nodeHost.grants = Array.isArray(restoredNodeHost.grants) ? restoredNodeHost.grants : [];
  ws.nodeHost.lastCompleted = restoredNodeHost.lastCompleted ?? null;

  // Safety: if a target host was unreachable during rollback, keep that moved bot's routines paused
  // on the restored source so routines NEVER run on both hosts simultaneously.
  const pausedToPreventDupes = [];
  const unreachableBotIds = new Set(unreachableTargets.map((item) => item.botId));
  if (unreachableBotIds.size > 0) {
    for (const chat of ws.state.chats) {
      if (!unreachableBotIds.has(chat.botId)) continue;
      for (const schedule of chat.schedules ?? []) {
        if (schedule.enabled !== false) {
          schedule.enabled = false;
          pausedToPreventDupes.push({ botId: chat.botId, routineName: schedule.name || chat.title });
        }
      }
    }
  }

  // Record undone state on snapshot & conversion job.
  updateSnapshotManifest(snapshot.path, { status: "undone", undoneAt: Date.now() });
  for (const job of ws.nodeHost.conversionJobs) {
    if (job.snapshotId === snapshot.id) {
      job.status = "undone";
      job.updatedAt = Date.now();
    }
  }
  ws.clearCatalogs?.();
  ws.memory?.rebuildIndex?.();
  ws.save();

  return {
    undone: true,
    snapshotId: snapshot.id,
    snapshotPath: snapshot.path,
    restoredBots: ws.state.bots.length,
    restoredChats: ws.state.chats.length,
    nodeHost: ws.nodeHost.view(),
    rolledBackRemoteBots: rolledBackBots,
    unreachableTargets: unreachableTargets.map((t) => ({
      botId: t.botId,
      botName: t.botName,
      targetHostName: t.targetHostName,
    })),
    pausedToPreventDupes,
  };
}

// ---------------------------------------------------------------------------
// Safe bot removal on source (allows removing the last bot for node conversion)
// ---------------------------------------------------------------------------

export async function removeBotForConversion(ws, botId) {
  const bot = ws.state.bots.find((b) => b.id === botId);
  if (!bot) return false;

  const groups = ws.state.chats.filter((c) => isGroup(c) && c.botIds?.includes(botId));
  const chats = ownedBotChats(ws, botId);
  ws.agents.assertIdle([...chats, ...groups], "bot");
  ws.plugins.forgetBot(botId);

  const ended = groups.filter((g) => g.botIds.length - 1 < groupMinimum(g));
  chats.push(...ended);

  const memberSessions = [];
  const def = ws.providers?.default?.id;
  for (const group of groups) {
    if (ended.includes(group)) continue;
    if (group.members?.[botId]) {
      memberSessions.push(...holderSessions(group.members[botId], memberSessionId(group, botId), def));
    }
    group.botIds = group.botIds.filter((b) => b !== botId);
    delete group.members?.[botId];
    if (group.botId === botId) group.botId = group.botIds[0];
  }

  for (const chat of ws.state.chats.flatMap(conversations)) {
    if (!chat.helpers?.[botId]) continue;
    if (!chats.includes(chat)) {
      memberSessions.push(...holderSessions(chat.helpers[botId], helperSessionId(chat, botId), def));
    }
    delete chat.helpers[botId];
  }

  const chatIds = new Set(chats.map((c) => c.id));
  ws.mcpApps?.removeChats?.([...chatIds]);
  ws.inbox?.removeChats([...chatIds]);
  ws.state.bots = ws.state.bots.filter((b) => b.id !== botId);
  forgetBotSwitches(ws.state, botId);
  ws.state.chats = ws.state.chats.filter((c) => !chatIds.has(c.id));
  ws.state.runs = ws.state.runs.filter((r) => !chatIds.has(r.chatId));
  for (const panel of ws.state.panels) {
    if (panel.botId !== botId) continue;
    ws.frames?.removeOwner?.("panel:" + panel.id);
    ws.spaces?.touch?.(panel.spaceId);
  }
  for (const chatId of chatIds) ws.frames?.removeOwner?.("chat:" + chatId);
  ws.state.panels = ws.state.panels.filter((p) => p.botId !== botId);
  const removedGoalIds = botGoalsOf(ws, botId)
    .map((item) => item.id)
    .filter((id) => SAFE_GOAL_ID_RE.test(String(id ?? "")));
  ws.board?.removeBot?.(botId);
  for (const goalId of removedGoalIds) {
    rmSync(goalDirPath(ws.dir, goalId), { recursive: true, force: true });
  }
  ws.apps?.removeChats?.([...chatIds]);
  ws.tasks?.removeBot?.(botId);
  ws.memory?.remove?.(botId);
  removeBotFromOwnerNamedStore(ws, botId, "people");
  removeBotFromOwnerNamedStore(ws, botId, "groups");
  // Remove bot profile files directory (<data>/files/<botId>).
  rmSync(join(ws.dir, "files", botId), { recursive: true, force: true });
  ws.sessionPrompts?.forget?.((record) => record.botId === botId || chatIds.has(record.chatId));
  ws.proactive?.sync?.();
  if (ws.state.bots[0]) ws.state.bots[0].hidden = false;
  ws.clearCatalogs?.();
  ws.save();
  ws.inbox?.recheckAccess?.();
  if (typeof ws.agents?.deleteSessions === "function") {
    await ws.agents.deleteSessions(chats, memberSessions).catch(() => {});
  }
  return true;
}

// ---------------------------------------------------------------------------
// Conversion runner (idempotent, resumable, verify-before-delete, routine de-dupe)
// ---------------------------------------------------------------------------

export function summarizeJob(job) {
  if (!job) return null;
  return {
    id: job.id,
    status: job.status,
    nodeName: job.nodeName,
    sharedProjects: [...(job.sharedProjects ?? [])],
    snapshotId: job.snapshotId ?? null,
    snapshotPath: job.snapshotPath ?? null,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    error: job.error ?? null,
    items: (job.items ?? []).map((item) => ({
      botId: item.botId,
      botName: item.botName,
      action: item.action,
      targetHostId: item.targetHostId ?? null,
      targetHostName: item.targetHostName ?? null,
      transferId: item.transferId ?? null,
      targetBotId: item.targetBotId ?? null,
      stage: item.stage,
      error: item.error ?? null,
      verification: item.verification ?? null,
    })),
  };
}

function disableSourceRoutines(ws, botId) {
  const prior = [];
  for (const chat of ownedBotChats(ws, botId)) {
    for (const schedule of chat.schedules ?? []) {
      prior.push({ chatId: chat.id, scheduleId: schedule.id, enabled: schedule.enabled !== false });
      schedule.enabled = false;
    }
  }
  if (prior.length) ws.save();
  return prior;
}

function restoreSourceRoutines(ws, prior) {
  if (!Array.isArray(prior) || !prior.length) return;
  let changed = false;
  for (const entry of prior) {
    const chat = ws.state.chats.find((c) => c.id === entry.chatId);
    const schedule = chat?.schedules?.find((s) => s.id === entry.scheduleId);
    if (schedule && schedule.enabled !== entry.enabled) {
      schedule.enabled = entry.enabled;
      changed = true;
    }
  }
  if (changed) ws.save();
}

/**
 * Fingerprint of everything a move would carry for this bot, taken from the exact payload that is sent.
 * Any change (new reply, edited message, routine run, panel/profile/memory edit) changes it.
 */
function sourceFingerprintOf(payload) {
  const { vaultNote: _vaultNote, ...rest } = payload;
  return sha256(canonicalJson(rest));
}

export function sourceBotFingerprint(ws, botId, sourceHostMeta = {}, priorRoutines = null, options = {}) {
  return sourceFingerprintOf(exportBotBundle(ws, botId, sourceHostMeta, priorRoutines, options).payload);
}

async function streamGoalAttachmentsToTarget(ws, peers, item, pin, payload, committedBlobs) {
  const goals = Array.isArray(payload.goals) ? payload.goals : [];
  for (const goal of goals) {
    const goalId = String(goal?.item?.id ?? "");
    const attachments = Array.isArray(goal?.attachments) ? goal.attachments : [];
    if (!goalId || !attachments.length) continue;
    const folderRoot = goalDirPath(ws.dir, goalId);
    for (const att of attachments) {
      const key = blobKeyOf(goalId, att.relPath);
      if (committedBlobs.has(key)) continue;
      const srcPath = resolve(folderRoot, att.relPath);
      if (!srcPath.startsWith(folderRoot + sep)) {
        throw new Error(`Unsafe goal attachment path: ${att.relPath}`);
      }
      assertNoSymlinksInData(ws.dir, srcPath);
      const totalBytes = Number(att.bytes ?? 0);
      const totalChunks = totalBytes === 0 ? 0 : Math.ceil(totalBytes / CHUNK_BYTES);
      const startRes = await peers.call(
        item.targetHostId,
        "migrate.blob.start",
        {
          transferId: item.transferId,
          goalId,
          relPath: att.relPath,
          totalBytes,
          totalChunks,
          sha256: att.sha256,
        },
        pin,
      );
      if (startRes?.status === "already_committed") continue;
      if (totalChunks > 0) {
        const fd = openSync(srcPath, "r");
        try {
          const chunkBuf = Buffer.allocUnsafe(CHUNK_BYTES);
          for (let index = 0; index < totalChunks; index++) {
            const offset = index * CHUNK_BYTES;
            const want = Math.min(CHUNK_BYTES, totalBytes - offset);
            const read = readSync(fd, chunkBuf, 0, want, offset);
            if (read !== want) {
              throw new Error(`Attachment ${att.relPath} changed while streaming.`);
            }
            const slice = chunkBuf.subarray(0, read);
            await peers.call(
              item.targetHostId,
              "migrate.blob.chunk",
              {
                transferId: item.transferId,
                goalId,
                relPath: att.relPath,
                index,
                data: slice.toString("base64"),
                sha256: sha256(slice),
              },
              pin,
            );
          }
        } finally {
          closeSync(fd);
        }
      }
      await peers.call(
        item.targetHostId,
        "migrate.blob.commit",
        {
          transferId: item.transferId,
          goalId,
          relPath: att.relPath,
          sha256: att.sha256,
        },
        pin,
      );
    }
  }
}

async function streamFrameBlobsToTarget(ws, peers, item, pin, payload, committedBlobs, frameBlobSources = null) {
  const frames = Object.values(payload.frames ?? {});
  for (const frame of frames) {
    const frameId = String(frame?.id ?? "");
    const blobs = Array.isArray(frame?.blobs) ? frame.blobs : [];
    if (!frameId || !blobs.length) continue;
    for (const blobDesc of blobs) {
      const key = frameBlobKeyOf(frameId, blobDesc.relPath);
      if (committedBlobs.has(key)) continue;
      const snapPath = frameBlobSources?.get(key) ?? null;
      const srcPath = snapPath ?? resolveFrameBlobSourcePath(ws.dir, frameId, blobDesc.relPath);
      if (!snapPath) assertNoSymlinksInData(ws.dir, srcPath);
      const totalBytes = Number(blobDesc.bytes ?? 0);
      const totalChunks = totalBytes === 0 ? 0 : Math.ceil(totalBytes / CHUNK_BYTES);
      const startRes = await peers.call(
        item.targetHostId,
        "migrate.blob.start",
        {
          transferId: item.transferId,
          kind: "frame",
          frameId,
          relPath: blobDesc.relPath,
          totalBytes,
          totalChunks,
          sha256: blobDesc.sha256,
        },
        pin,
      );
      if (startRes?.status === "already_committed") continue;
      if (totalChunks > 0) {
        const fd = openSync(srcPath, "r");
        try {
          const chunkBuf = Buffer.allocUnsafe(CHUNK_BYTES);
          for (let index = 0; index < totalChunks; index++) {
            const offset = index * CHUNK_BYTES;
            const want = Math.min(CHUNK_BYTES, totalBytes - offset);
            const read = readSync(fd, chunkBuf, 0, want, offset);
            if (read !== want) {
              throw new Error(`Panel asset ${blobDesc.relPath} changed while streaming.`);
            }
            const slice = chunkBuf.subarray(0, read);
            await peers.call(
              item.targetHostId,
              "migrate.blob.chunk",
              {
                transferId: item.transferId,
                kind: "frame",
                frameId,
                relPath: blobDesc.relPath,
                index,
                data: slice.toString("base64"),
                sha256: sha256(slice),
              },
              pin,
            );
          }
        } finally {
          closeSync(fd);
        }
      }
      await peers.call(
        item.targetHostId,
        "migrate.blob.commit",
        {
          transferId: item.transferId,
          kind: "frame",
          frameId,
          relPath: blobDesc.relPath,
          sha256: blobDesc.sha256,
        },
        pin,
      );
    }
  }
}

async function transferBotToTarget(
  ws,
  peers,
  item,
  { serverId, name },
  pin,
  { replaceSha256 = null, replaceExtendedSha256 = null, targetCapabilities = null, schemaVersion = null } = {},
) {
  let effectiveSchema = schemaVersion;
  let caps = Array.isArray(targetCapabilities) ? targetCapabilities : null;
  if (effectiveSchema == null) {
    if (!caps) {
      try {
        const capRes = await peers.call(item.targetHostId, "capabilities", {}, pin);
        caps = Array.isArray(capRes?.capabilities) ? capRes.capabilities : [];
      } catch {
        caps = [];
      }
    }
    effectiveSchema = caps.includes(CONTINUITY_CAPABILITY) ? CONVERT_SCHEMA_VERSION : 1;
  }
  const frameBlobSnapshotDir = mkdtempSync(join(ws.dir, ".convert-blobs-"));
  try { chmodSync(frameBlobSnapshotDir, 0o700); } catch {}
  const frameBlobSources = new Map();
  try {
    const { payload, manifest } = exportBotBundle(ws, item.botId, { serverId, name }, item.priorRoutines, {
      schemaVersion: effectiveSchema,
      frameBlobSnapshotDir,
      frameBlobSources,
    });
    const sourceFingerprint = sourceFingerprintOf(payload);
    const serialized = Buffer.from(JSON.stringify(payload), "utf8");
    if (serialized.length > MAX_TRANSFER_BYTES) {
      throw new Error(`${item.botName} exceeds the maximum transfer size (${MAX_TRANSFER_BYTES} bytes).`);
    }
    const chunks = [];
    for (let offset = 0; offset < serialized.length; offset += CHUNK_BYTES) {
      chunks.push(serialized.subarray(offset, offset + CHUNK_BYTES));
    }

    const beginRes = await peers.call(
      item.targetHostId,
      "migrate.begin",
      {
        transferId: item.transferId,
        jobId: item.jobId,
        botId: item.botId,
        manifest,
        payloadSha256: sha256(serialized),
        totalChunks: chunks.length,
        totalBytes: serialized.length,
        ...(replaceSha256 && { replaceSha256 }),
        ...(replaceExtendedSha256 && { replaceExtendedSha256 }),
      },
      pin,
    );

    const peerReceiptVersion = Number.isInteger(beginRes?.receiptVersion) ? beginRes.receiptVersion : 1;
    if (manifest.requiresExtendedReceipt && peerReceiptVersion < MIGRATION_RECEIPT_VERSION) {
      throw new Error(
        `Update Botkins on ${item.targetHostName || "the destination host"} before moving ${item.botName}: it has proactive traces or alert cards that older host versions cannot transfer or verify.`,
      );
    }

    if (beginRes?.alreadyImported) {
      if (replaceSha256) {
        throw new Error(
          `Could not refresh ${item.botName} on ${item.targetHostName || "the destination host"} because the destination copy is already active or changed.`,
        );
      }
      const check = verifyTransferReceipt(manifest, beginRes.verification);
      if (check.incompatible) throw new Error(check.reason);
      // A stale, not-yet-activated copy from an earlier attempt: replace it with the current source state.
      if (!check.ok && beginRes.verification?.contentSha256) {
        return transferBotToTarget(ws, peers, item, { serverId, name }, pin, {
          replaceSha256: item.verification?.contentSha256 ?? beginRes.verification.contentSha256,
          replaceExtendedSha256: item.verification?.extendedSha256 ?? beginRes.verification.extendedSha256 ?? null,
          targetCapabilities: caps,
          schemaVersion: effectiveSchema,
        });
      }
      if (!check.ok) throw new Error(check.reason);
      return { targetBotId: beginRes.targetBotId, verification: beginRes.verification, manifest, sourceFingerprint };
    }

    const received = new Set(Array.isArray(beginRes?.receivedChunks) ? beginRes.receivedChunks : []);
    for (let i = 0; i < chunks.length; i++) {
      if (received.has(i)) continue;
      await peers.call(
        item.targetHostId,
        "migrate.chunk",
        {
          transferId: item.transferId,
          index: i,
          data: chunks[i].toString("base64"),
          sha256: sha256(chunks[i]),
        },
        pin,
      );
    }

    if (effectiveSchema >= 2) {
      const committedBlobs = new Set(Array.isArray(beginRes?.committedBlobs) ? beginRes.committedBlobs : []);
      if (Array.isArray(payload.goals) && payload.goals.length > 0) {
        await streamGoalAttachmentsToTarget(ws, peers, item, pin, payload, committedBlobs);
      }
      if (Object.values(payload.frames ?? {}).some((f) => Array.isArray(f?.blobs) && f.blobs.length > 0)) {
        await streamFrameBlobsToTarget(ws, peers, item, pin, payload, committedBlobs, frameBlobSources);
      }
    }

    const commitRes = await peers.call(
      item.targetHostId,
      "migrate.commit",
      { transferId: item.transferId },
      pin,
    );

    const verifyRes = await peers.call(
      item.targetHostId,
      "migrate.verify",
      { transferId: item.transferId },
      pin,
    );

    const check = verifyTransferReceipt(manifest, verifyRes?.verification ?? commitRes?.verification);
    if (!check.ok) throw new Error(check.reason);

    return {
      targetBotId: verifyRes?.targetBotId ?? commitRes?.targetBotId,
      verification: verifyRes?.verification ?? commitRes?.verification,
      manifest,
      sourceFingerprint,
    };
  } finally {
    rmSync(frameBlobSnapshotDir, { recursive: true, force: true });
  }
}

/**
 * Executes or resumes a conversion job.
 * - Creates a local backup snapshot before any move or delete.
 * - Disables routines on source before transferring and enabling on target.
 * - Verifies counts & SHA-256 checksum on target before deleting anything on source.
 * - Stops cleanly if a target host goes offline mid-move, leaving unmoved items untouched on source.
 * - Idempotent & resumable: re-running with the same jobId (or resuming an interrupted job) skips finished items.
 */
export async function runConversion(ws, input = {}, { peers, link, announce, onProgress } = {}) {
  const effectivePeers = peers ?? ws.teamworkPeers;

  // Check if resuming an existing unfinished conversion job.
  let job = input.jobId
    ? ws.nodeHost.conversionJobs.find((j) => j.id === input.jobId)
    : input.resume
      ? [...ws.nodeHost.conversionJobs].reverse().find((j) => j.status === "failed" || j.status === "paused" || j.status === "running")
      : null;

  let capHosts = null;
  if (!job) {
    const onlineHosts = effectivePeers?.available?.()
      ? await listConversionTargets(ws, effectivePeers)
      : [];
    capHosts = onlineHosts;
    const plan = buildConversionPlan(ws, { ...input, requireConfirmation: true }, onlineHosts);
    if (!plan.valid) throw new Error(plan.errors[0] || "Conversion plan is incomplete.");

    const jobId = randomUUID();
    job = {
      id: jobId,
      status: "running",
      nodeName: plan.nodeName,
      sharedProjects: plan.sharedProjects,
      snapshotId: null,
      snapshotPath: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      error: null,
      items: plan.botPlans.map((bp) => ({
        jobId,
        botId: bp.botId,
        botName: bp.botName,
        action: bp.action,
        targetHostId: bp.targetHostId,
        targetHostName: bp.targetHostName,
        targetSupportsContinuity: !!bp.targetSupportsContinuity,
        transferId: bp.action === "move" ? `convert-${jobId}-${bp.botId}` : null,
        targetBotId: null,
        stage: "pending",
        priorRoutines: null,
        verification: null,
        error: null,
      })),
    };
    ws.nodeHost.conversionJobs.push(job);
    ws.save();
  } else {
    if (job.status === "completed") {
      return { job: summarizeJob(job), nodeHost: ws.nodeHost.view() };
    }
    job.status = "running";
    job.error = null;
    job.updatedAt = Date.now();
    ws.save();
  }

  const emit = () => {
    job.updatedAt = Date.now();
    ws.save();
    onProgress?.(summarizeJob(job));
  };

  // Step 1: Take local backup snapshot BEFORE any move or delete (idempotent on resume).
  if (!job.snapshotId || !job.snapshotPath || !existsSync(job.snapshotPath)) {
    const snap = createConversionSnapshot(ws, job.id, { nodeName: job.nodeName });
    job.snapshotId = snap.id;
    job.snapshotPath = snap.path;
    emit();
  }

  // Build peer pin & capability maps for move operations.
  const pinByHost = new Map();
  const hostById = new Map();
  if (job.items.some((item) => item.action === "move" && item.stage !== "done")) {
    if (!effectivePeers?.available?.()) {
      job.status = "failed";
      job.error = "Cannot reach other computers right now. Sign in and enable host teamwork to move bots.";
      emit();
      return { job: summarizeJob(job), nodeHost: ws.nodeHost.view() };
    }
    try {
      const hosts = await effectivePeers.hosts(true);
      for (const host of hosts) {
        pinByHost.set(host.serverId, host.pin);
      }
      const targetCaps = capHosts ?? (hosts.length > 0 ? await listConversionTargets(ws, effectivePeers) : []);
      for (const host of targetCaps) {
        hostById.set(host.serverId, host);
      }
    } catch (error) {
      job.status = "failed";
      job.error = String(error?.message || "Could not look up destination hosts.");
      emit();
      return { job: summarizeJob(job), nodeHost: ws.nodeHost.view() };
    }
  }

  const sourceHostMeta = {
    serverId: link?.store?.data?.serverId ?? "",
    name: job.nodeName,
  };

  const recordSnapshotTransfer = (item) => {
    if (!job.snapshotPath) return;
    try {
      const file = join(job.snapshotPath, "manifest.json");
      const cur = JSON.parse(readFileSync(file, "utf8"));
      const transfers = Array.isArray(cur.transfers) ? cur.transfers : [];
      const idx = transfers.findIndex((t) => t.transferId === item.transferId);
      const entry = {
        transferId: item.transferId,
        botId: item.botId,
        botName: item.botName,
        targetHostId: item.targetHostId,
        targetHostName: item.targetHostName,
        targetBotId: item.targetBotId,
      };
      if (idx >= 0) {
        if (transfers[idx].targetBotId !== item.targetBotId) {
          transfers[idx] = entry;
          updateSnapshotManifest(job.snapshotPath, { transfers });
        }
      } else {
        transfers.push(entry);
        updateSnapshotManifest(job.snapshotPath, { transfers });
      }
    } catch {}
  };

  // Step 2: Process each bot cleanly.
  for (const item of job.items) {
    if (["done", "kept", "deleted"].includes(item.stage)) continue;

    if (item.action === "keep") {
      const bot = ws.state.bots.find((b) => b.id === item.botId);
      if (bot) {
        ws.state.settings.teamwork = true;
        bot.hidden = false;
        bot.teamwork = true;
      }
      item.stage = "kept";
      item.error = null;
      emit();
      continue;
    }

    if (item.action === "delete") {
      try {
        await removeBotForConversion(ws, item.botId);
        item.stage = "deleted";
        item.error = null;
        emit();
      } catch (error) {
        item.stage = "failed";
        item.error = String(error?.message || "Could not delete bot.");
        job.status = "failed";
        job.error = item.error;
        emit();
        return { job: summarizeJob(job), nodeHost: ws.nodeHost.view() };
      }
      continue;
    }

    if (item.action === "move") {
      const pin = pinByHost.get(item.targetHostId);
      if (!pin) {
        // Preserve the last durable stage (e.g. verified or cleaned) while the destination is absent
        // so resuming after reconnect continues from that checkpoint instead of re-exporting a removed bot.
        item.stage ||= "pending";
        item.error =
          item.stage === "cleaned"
            ? `${item.targetHostName || "Destination host"} is offline. ${item.botName} is already verified on ${item.targetHostName || "the destination host"}; activation will retry when it reconnects.`
            : `${item.targetHostName || "Destination host"} is offline. Unmoved bots remain untouched on this computer.`;
        job.status = "paused";
        job.error = item.error;
        emit();
        return { job: summarizeJob(job), nodeHost: ws.nodeHost.view() };
      }

      try {
        // 2a. If already cleaned on source (interrupted right before activate), only finish activation!
        if (item.stage === "cleaned") {
          await effectivePeers.call(item.targetHostId, "migrate.activate", { transferId: item.transferId }, pin);
          item.stage = "done";
          item.error = null;
          emit();
          continue;
        }

        const targetHost = hostById.get(item.targetHostId);
        const supportsContinuity =
          targetHost && !targetHost.unavailable
            ? targetSupportsContinuity(targetHost)
            : item.targetSupportsContinuity === true;
        item.targetSupportsContinuity = supportsContinuity;
        if (!supportsContinuity && botHasContinuityData(ws, item.botId)) {
          throw new Error(`Update ${item.targetHostName || targetHost?.name || "the destination host"} to move this bot.`);
        }
        const schemaVersion = supportsContinuity ? CONVERT_SCHEMA_VERSION : 1;

        // 2b. Disable routines on source FIRST so nothing can ever run twice!
        if (item.stage === "pending" || item.stage === "failed") {
          item.priorRoutines = disableSourceRoutines(ws, item.botId);
          item.stage = "routines_disabled";
          item.error = null;
          emit();
        }

        // 2c. Transfer & verify counts + SHA-256 on target BEFORE deleting anything on source.
        if (item.stage === "routines_disabled" || item.stage === "transferring") {
          item.stage = "transferring";
          emit();
          const { targetBotId, verification, sourceFingerprint } = await transferBotToTarget(
            ws,
            effectivePeers,
            item,
            sourceHostMeta,
            pin,
            {
              replaceSha256: item.needsReplaceSha256 ?? null,
              replaceExtendedSha256: item.needsReplaceExtendedSha256 ?? null,
              schemaVersion,
            },
          );
          item.targetBotId = targetBotId;
          item.verification = verification;
          item.sourceFingerprint = sourceFingerprint;
          item.needsReplaceSha256 = null;
          item.needsReplaceExtendedSha256 = null;
          item.stage = "verified";
          recordSnapshotTransfer(item);
          emit();
        }

        // 2d. Verified! Now remove from source (never before verification passed).
        if (item.stage === "verified") {
          // A failed cleanup restores source routines; quiesce them again before re-checking.
          if (!item.priorRoutines) {
            item.priorRoutines = disableSourceRoutines(ws, item.botId);
            emit();
          }
          // Replies, edits or routine runs since verification would be lost by deleting now:
          // refresh the destination copy and re-verify until the source matches what was verified.
          for (let attempt = 0; ; attempt++) {
            if (
              item.sourceFingerprint &&
              sourceBotFingerprint(ws, item.botId, sourceHostMeta, item.priorRoutines, { schemaVersion }) ===
                item.sourceFingerprint
            ) {
              break;
            }
            if (attempt >= 3) {
              throw new Error(`${item.botName} keeps changing on this computer. Let its chats finish, then resume.`);
            }
            const replaceSha256 = item.needsReplaceSha256 ?? item.verification?.contentSha256 ?? null;
            const replaceExtendedSha256 =
              item.needsReplaceExtendedSha256 ?? item.verification?.extendedSha256 ?? null;
            // Invalidate the prior verified checkpoint before replacing the target copy so an offline
            // interruption after target drops the stale copy can never resume straight into local deletion.
            item.stage = "transferring";
            item.sourceFingerprint = null;
            item.needsReplaceSha256 = replaceSha256;
            item.needsReplaceExtendedSha256 = replaceExtendedSha256;
            emit();
            const { targetBotId, verification, sourceFingerprint } = await transferBotToTarget(
              ws,
              effectivePeers,
              item,
              sourceHostMeta,
              pin,
              { replaceSha256, replaceExtendedSha256, schemaVersion },
            );
            item.targetBotId = targetBotId;
            item.verification = verification;
            item.sourceFingerprint = sourceFingerprint;
            item.needsReplaceSha256 = null;
            item.needsReplaceExtendedSha256 = null;
            item.stage = "verified";
            recordSnapshotTransfer(item);
            emit();
          }
          // No await between the fingerprint check and removal, so nothing can change in between.
          await removeBotForConversion(ws, item.botId);
          item.stage = "cleaned";
          emit();
        }

        // 2e. Now enable moved routines on target (source bot is gone, so routines run in one place only!).
        if (item.stage === "cleaned") {
          await effectivePeers.call(item.targetHostId, "migrate.activate", { transferId: item.transferId }, pin);
          item.stage = "done";
          item.error = null;
          emit();
        }
      } catch (error) {
        // If we haven't deleted the bot on source yet, restore its routine enabled state so source stays untouched!
        if (item.stage !== "cleaned" && item.stage !== "done" && item.priorRoutines) {
          restoreSourceRoutines(ws, item.priorRoutines);
          item.priorRoutines = null;
        }
        const offlineError =
          error?.code === "TEAMWORK_OFFLINE"
            ? item.stage === "cleaned"
              ? `${item.targetHostName || "Destination host"} went offline before activating ${item.botName}. ${item.botName} is already verified on ${item.targetHostName || "the destination host"}; resume to finish activation.`
              : `${item.targetHostName || "Destination host"} went offline while moving ${item.botName}. Unmoved items remain untouched on this computer.`
            : String(error?.message || `Could not move ${item.botName}.`);
        item.stage = item.stage === "verified" || item.stage === "cleaned" ? item.stage : "failed";
        item.error = offlineError;
        job.status = error?.code === "TEAMWORK_OFFLINE" ? "paused" : "failed";
        job.error = offlineError;
        emit();
        return { job: summarizeJob(job), nodeHost: ws.nodeHost.view() };
      }
    }
  }

  // Step 3: Enable Node host role, share selected project folders, keep phone link enabled (preserving pairings!).
  ws.nodeHost.setup({ name: job.nodeName });
  for (const projectId of job.sharedProjects ?? []) {
    try {
      ws.nodeHost.shareProject(projectId, true);
    } catch {}
  }
  if (link && !link.store?.data?.locked) {
    if (link.store.data.name !== job.nodeName && typeof link.setName === "function") {
      link.setName(job.nodeName);
    }
    if (typeof link.status === "function" && !link.status().enabled && typeof link.setEnabled === "function") {
      await link.setEnabled(true).catch(() => {});
    }
    announce?.();
  }

  job.status = "completed";
  job.error = null;
  emit();

  return {
    job: summarizeJob(job),
    nodeHost: ws.nodeHost.view(),
  };
}
