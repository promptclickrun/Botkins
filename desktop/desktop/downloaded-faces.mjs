import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { faceFile, isFaceId, listFaces, readFace } from "./link/face-market.mjs";
import { hasSavedAvatar, savedAvatarFaces, savedAvatarSource } from "./avatar-studio.mjs";

const sha256 = async (bytes) => createHash("sha256").update(bytes).digest("hex");

/** A device-local library. Discovery is lazy; opening a workspace only reads local files. */
export function downloadedFaces(dataDir) {
  const dir = join(dataDir, "downloaded-faces");
  const read = (id) => {
    if (!isFaceId(id) || !existsSync(join(dir, id + ".json"))) return null;
    return JSON.parse(readFileSync(join(dir, id + ".json"), "utf8"));
  };
  const downloads = () =>
    existsSync(dir)
      ? readdirSync(dir)
          .filter((n) => n.endsWith(".json"))
          .map((n) => read(n.slice(0, -5)))
          .filter(Boolean)
      : [];
  const installed = () => [...downloads(), ...savedAvatarFaces(dataDir)];
  let catalog = [];
  let tail = Promise.resolve();
  const attempted = new Set();
  function change(action) {
    const result = tail.then(action).then(installed);
    tail = result.catch(() => {});
    return result;
  }
  async function installFromItem(id, item) {
    if (read(id)) return;
    const doc = await readFace(item, sha256);
    const bytes = await faceFile(doc, doc.vector, sha256);
    const row = {
      id,
      name: doc.name,
      shell: doc.colors.shell,
      own: doc.colors.own,
      geometry: doc.geometry,
      ink: doc.colors.ink,
      source: new TextDecoder().decode(bytes),
    };
    // A face is visible only after every byte has been verified and written.
    mkdirSync(dir, { recursive: true });
    const tmp = join(dir, randomUUID() + ".tmp");
    try {
      writeFileSync(tmp, JSON.stringify(row), { mode: 0o600 });
      renameSync(tmp, join(dir, id + ".json"));
    } finally {
      rmSync(tmp, { force: true });
    }
  }
  return {
    installed,
    source: (id) => read(id)?.source ?? savedAvatarSource(dataDir, id) ?? null,
    async browse() {
      catalog = await listFaces(sha256);
      return catalog;
    },
    install: (id) =>
      change(async () => {
        if (read(id)) return;
        const item = catalog.find((face) => face.key === id);
        if (!item) throw new Error("Open More faces to select a download.");
        await installFromItem(id, item);
      }),
    /**
     * Automatically fetches and verifies any missing downloadable face IDs referenced by synced bots.
     * Deduplicates attempts per session so offline/delisted IDs do not hammer the face store.
     */
    ensure: (ids) =>
      change(async () => {
        const wanted = [...new Set((Array.isArray(ids) ? ids : []).filter((id) => isFaceId(id) && !read(id) && !attempted.has(id) && !hasSavedAvatar(dataDir, id)))];
        if (!wanted.length) return;
        for (const id of wanted) attempted.add(id);
        let items = wanted.map((id) => catalog.find((face) => face.key === id)).filter(Boolean);
        if (items.length < wanted.length) {
          try {
            catalog = await listFaces(sha256);
            items = wanted.map((id) => catalog.find((face) => face.key === id)).filter(Boolean);
          } catch {
            // Offline or store unreachable: allow retry on a future sync.
            for (const id of wanted) attempted.delete(id);
            return;
          }
        }
        for (const item of items) {
          try {
            await installFromItem(item.key, item);
          } catch {
            // Allow retry if a transient network error occurred.
            attempted.delete(item.key);
          }
        }
      }),
    remove: (id) =>
      change(() => {
        if (!isFaceId(id)) throw new Error("Invalid downloadable face.");
        attempted.delete(id);
        rmSync(join(dir, id + ".json"), { force: true });
      }),
    purge: () =>
      change(() => {
        attempted.clear();
        rmSync(dir, { force: true, recursive: true });
      }),
  };
}
