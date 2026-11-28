import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { faceFile, isFaceId, listFaces, readFace } from "./link/face-market.mjs";

const sha256 = async (bytes) => createHash("sha256").update(bytes).digest("hex");

/** A device-local library. Discovery is lazy; opening a workspace only reads local files. */
export function downloadedFaces(dataDir) {
  const dir = join(dataDir, "downloaded-faces");
  const read = (id) => {
    if (!isFaceId(id) || !existsSync(join(dir, id + ".json"))) return null;
    return JSON.parse(readFileSync(join(dir, id + ".json"), "utf8"));
  };
  const installed = () =>
    existsSync(dir)
      ? readdirSync(dir)
          .filter((n) => n.endsWith(".json"))
          .map((n) => read(n.slice(0, -5)))
          .filter(Boolean)
      : [];
  let catalog = [];
  let tail = Promise.resolve();
  function change(action) {
    const result = tail.then(action).then(installed);
    tail = result.catch(() => {});
    return result;
  }
  return {
    installed,
    source: (id) => read(id)?.source ?? null,
    async browse() {
      catalog = await listFaces(sha256);
      return catalog;
    },
    install: (id) =>
      change(async () => {
        if (read(id)) return;
        const item = catalog.find((face) => face.key === id);
        if (!item) throw new Error("Open More faces to select a download.");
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
      }),
    remove: (id) =>
      change(() => {
        if (!isFaceId(id)) throw new Error("Invalid downloadable face.");
        rmSync(join(dir, id + ".json"), { force: true });
      }),
    purge: () => change(() => rmSync(dir, { force: true, recursive: true })),
  };
}
