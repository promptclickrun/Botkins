import { Directory, File, Paths } from "expo-file-system";
import { CryptoDigestAlgorithm, digest } from "expo-crypto";
import { faceFile, isFaceId, listFaces, readFace, type Digest, type FaceManifest, type MarketFace } from "../../link-host/face-market.mjs";
import { setFaces, type FaceLayers, type InstalledFace } from "@/data/downloadedFaces";

const root = () => new Directory(Paths.document, "downloaded-faces");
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
  const folder = root();
  const rows: InstalledFace[] = [];
  for (const dir of folder.exists ? folder.list() : []) {
    if (!(dir instanceof Directory)) continue;
    if (!isFaceId(dir.name)) continue;
    try {
      rows.push(load(dir));
    } catch {
      /* Reinstall repairs an incomplete library entry. */
    }
  }
  setFaces(rows);
}

// Serializing mutations makes a purge requested during an install take effect after that install.
let tail = Promise.resolve();
function change(action: () => Promise<void> | void) {
  const result = tail.then(action).then(loadFaces);
  tail = result.catch(() => {});
  return result;
}
export function installFace(item: MarketFace) {
  return change(async () => {
    if (!isFaceId(item.key)) throw Error("Invalid face.");
    const folder = root();
    folder.create({ idempotent: true, intermediates: true });
    const dest = new Directory(folder, item.key);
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
      await temp.move(dest);
    } finally {
      const scratch = new Directory(folder, "installing");
      if (scratch.exists) scratch.delete();
    }
  });
}
export function removeFace(id: string) {
  return change(() => {
    if (!isFaceId(id)) throw Error("Invalid face.");
    const face = new Directory(root(), id);
    if (face.exists) face.delete();
  });
}
export const purgeFaces = () =>
  change(() => {
    const folder = root();
    if (folder.exists) folder.delete();
  });
