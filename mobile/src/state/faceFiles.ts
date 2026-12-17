import { Directory, File, Paths } from "expo-file-system";
import { CryptoDigestAlgorithm, digest } from "expo-crypto";
import { faceFile, isFaceId, listFaces, readFace, type Digest, type FaceManifest, type MarketFace } from "../../link-host/face-market.mjs";
import { setFaces, getFaces, type FaceLayers, type InstalledFace } from "@/data/downloadedFaces";
import type { AvatarLayers } from "../../../desktop/src/shared/generatedAvatar";

const root = () => new Directory(Paths.document, "downloaded-faces");
const personal = () => new Directory(Paths.document, "generated-avatars");
const sha256: Digest = async (bytes) =>
  Array.from(new Uint8Array(await digest(CryptoDigestAlgorithm.SHA256, bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
export const faceCatalog = () => listFaces(sha256);

function load(dir: Directory): InstalledFace {
  const doc: FaceManifest = JSON.parse(new File(dir, "manifest.json").textSync());
  const local = (file: string) => {
    const path = new File(dir, file.split("/").pop()!);
    if (!path.exists) throw Error("A downloaded file is missing.");
    return { uri: path.uri };
  };
  const layers: FaceLayers = { shell: null, accent: null, paper: null, shade: null, rest: null };
  for (const role of Object.keys(layers) as (keyof FaceLayers)[]) {
    const file = doc.layers[role];
    if (file) layers[role] = local(file);
  }
  return { head: { id: dir.name, name: doc.name, ...doc.geometry, ...doc.colors }, image: local(doc.original), layers };
}

export function loadFaces() {
  const rows: InstalledFace[] = [];
  for (const folder of [root(), personal()]) {
    for (const dir of folder.exists ? folder.list() : []) {
      if (!(dir instanceof Directory) || !isFaceId(dir.name)) continue;
      try {
        rows.push({ ...load(dir), generated: folder.name === "generated-avatars" });
      } catch (error) {
        console.warn("Could not open a cached avatar", error);
      }
    }
  }
  setFaces(rows);
}

// Serializing mutations makes a purge requested during an install take effect after that install.
let tail = Promise.resolve();
let cachedCatalog: MarketFace[] = [];
const attempted = new Set<string>();
function change(action: () => Promise<void> | void) {
  const result = tail.then(action).then(loadFaces);
  tail = result.catch(() => {});
  return result;
}
async function install(folder: Directory, id: string, write: (temp: Directory) => Promise<void>) {
  if (!isFaceId(id)) throw Error("Invalid face.");
  folder.create({ idempotent: true, intermediates: true });
  const dest = new Directory(folder, id);
  if (dest.exists) {
    try {
      load(dest);
      return;
    } catch {
      dest.delete();
    }
  }
  // A terminated install can only leave this unlisted scratch directory. Reuse it on retry.
  const temp = new Directory(folder, "installing");
  if (temp.exists) temp.delete();
  temp.create();
  try {
    await write(temp);
    await temp.move(dest);
  } finally {
    const scratch = new Directory(folder, "installing");
    if (scratch.exists) scratch.delete();
  }
}

function writeFaceItem(item: MarketFace) {
  return install(root(), item.key, async temp => {
    const doc = await readFace(item, sha256);
    for (const name of [doc.original, ...Object.values(doc.layers)]) {
      const bytes = await faceFile(doc, name, sha256);
      const file = new File(temp, name.split("/").pop()!);
      file.create();
      await file.write(bytes);
    }
    const manifest = new File(temp, "manifest.json");
    manifest.create();
    await manifest.write(JSON.stringify(doc));
  });
}

// Use local filenames only. A host supplies pixels, never SVG, URLs or filesystem paths.
export function installAvatar(id: string, face: AvatarLayers) {
  return change(() => install(personal(), id, async temp => {
    const { geometry, colors, name, layers } = face;
    if (id !== face.id || typeof name !== "string" || !name.trim() || name.length > 64 || !layers?.shell || !layers.paper || !geometry || !Array.isArray(colors?.own) ||
        ![geometry.left, geometry.right, geometry.y, geometry.scale, geometry.tx, geometry.ty].every(n => Number.isFinite(n) && Math.abs(n) <= 256) ||
        geometry.scale <= 0 || geometry.left >= geometry.right || colors.own.length !== 4 ||
        ![...colors.own, colors.shell, colors.ink].every(c => /^#[0-9a-f]{6}$/i.test(c))) {
      throw Error("The saved avatar is invalid.");
    }
    let total = 0;
    async function pixels(key: string, data: string) {
      if (typeof data !== "string" || data.length > 400 * 1024 || !/^[a-z0-9+/]+={0,2}$/i.test(data)) throw Error("Invalid avatar image.");
      total += data.length;
      if (total > 1200 * 1024) throw Error("The saved avatar is too large.");
      const binary = atob(data);
      if (!binary.startsWith("RIFF") || binary.slice(8, 16) !== "WEBPVP8L" || binary.charCodeAt(20) !== 0x2f) throw Error("Unsupported avatar image.");
      const bits = binary.charCodeAt(21) | binary.charCodeAt(22) << 8 | binary.charCodeAt(23) << 16 | binary.charCodeAt(24) << 24;
      if (binary.length < 25 || (bits & 0x3fff) >= 512 || ((bits >>> 14) & 0x3fff) >= 512) throw Error("Invalid avatar dimensions.");
      const filename = `${key}.webp`;
      const file = new File(temp, filename);
      file.create();
      await file.write(Uint8Array.from(binary, ch => ch.charCodeAt(0)));
      return filename;
    }
    const original = await pixels("original", face.original);
    const files: FaceManifest["layers"] = {};
    for (const role of ["shell", "accent", "paper", "shade", "rest"] as const) {
      const data = layers[role];
      if (data) files[role] = await pixels(role, data);
    }
    const manifest = new File(temp, "manifest.json");
    manifest.create();
    await manifest.write(JSON.stringify({ id, name, geometry, colors, original, layers: files }));
  }));
}
export function installFace(item: MarketFace) {
  return change(() => writeFaceItem(item));
}
/**
 * Automatically downloads and verifies any missing downloadable face IDs referenced by synced bots.
 * Deduplicates attempts per session so offline or removed catalog IDs don't cause repeated fetches.
 */
export function ensureFaces(ids: readonly string[]) {
  const installed = getFaces();
  const wanted = [...new Set(ids.filter((id) => isFaceId(id) && !installed.has(id) && !attempted.has(id)))];
  if (!wanted.length) return Promise.resolve();
  return change(async () => {
    const stillWanted = wanted.filter((id) => !getFaces().has(id) && !attempted.has(id));
    if (!stillWanted.length) return;
    for (const id of stillWanted) attempted.add(id);
    let items = stillWanted.map((id) => cachedCatalog.find((face) => face.key === id)).filter((item): item is MarketFace => !!item);
    if (items.length < stillWanted.length) {
      try {
        cachedCatalog = await listFaces(sha256);
        items = stillWanted.map((id) => cachedCatalog.find((face) => face.key === id)).filter((item): item is MarketFace => !!item);
      } catch {
        for (const id of stillWanted) attempted.delete(id);
        return;
      }
    }
    for (const item of items) {
      try {
        await writeFaceItem(item);
      } catch {
        attempted.delete(item.key);
      }
    }
  });
}
export function removeFace(id: string) {
  return change(() => {
    if (!isFaceId(id)) throw Error("Invalid face.");
    attempted.delete(id);
    const face = new Directory(root(), id);
    if (face.exists) face.delete();
  });
}
export const purgeFaces = () =>
  change(() => {
    attempted.clear();
    const folder = root();
    if (folder.exists) folder.delete();
  });
