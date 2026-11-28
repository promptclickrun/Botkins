// Shared by the phone and desktop. Discovery runs only when the person opens More faces.
// The package digest is also its look id, so two revisions can never exchange artwork.
export const MARKET = "https://avatars-staging.botkins.app";
export const FACE_CAP = "downloadable-faces-v1";
export const faceId = (digest) => "face-" + digest;
export const isFaceId = (value) => typeof value === "string" && /^face-[0-9a-f]{64}$/.test(value);
const slug = /^[a-z][a-z0-9-]{0,39}$/;
const hash = /^[0-9a-f]{64}$/;
const color = /^#[0-9a-f]{6}$/i;
const maxBytes = 4 * 1024 * 1024;

function check(ok) {
  if (!ok) throw new Error("This face catalog or download could not be verified.");
}
function descriptor(ref, name, folder) {
  check(ref && hash.test(ref.sha256) && Number.isSafeInteger(ref.bytes) && ref.bytes > 0 && ref.bytes <= maxBytes);
  check(ref.url === "/" + folder + "/" + ref.sha256 + "/" + name);
  return ref;
}
async function get(path, limit) {
  const response = await fetch(MARKET + path, { redirect: "error" });
  if (!response.ok) throw new Error("The face store is unavailable (" + response.status + ").");
  check(!response.url || response.url === MARKET + path);
  check(Number(response.headers.get("content-length") || 0) <= limit);
  const data = new Uint8Array(await response.arrayBuffer());
  check(data.length <= limit);
  return data;
}
async function checked(ref, sha256) {
  const data = await get(ref.url, ref.bytes);
  check(data.length === ref.bytes && (await sha256(data)) === ref.sha256);
  return data;
}
const json = (data) => JSON.parse(new TextDecoder().decode(data));

export async function listFaces(sha256) {
  const root = json(await get("/v1/catalog.json", maxBytes));
  check(root.schemaVersion === 1 && Array.isArray(root.collections));
  const result = [];
  for (const group of root.collections) {
    check(slug.test(group.id));
    const ref = descriptor(group.manifest, group.id + ".json", "assets");
    const collection = json(await checked(ref, sha256));
    check(
      collection.schemaVersion === 1 && collection.id === group.id && collection.version === group.version && Array.isArray(collection.heads),
    );
    for (const item of collection.heads) {
      if (item.renderer !== "botkins-head-v1") continue;
      check(slug.test(item.id) && typeof item.name === "string" && item.name.length <= 100);
      descriptor(item.download, item.id + ".zip", "downloads");
      descriptor(item.preview, item.id + ".webp", "assets");
      descriptor(item.manifest, item.id + ".json", "assets");
      result.push({
        key: faceId(item.download.sha256),
        slug: item.id,
        name: item.name,
        collection: group.name,
        preview: MARKET + item.preview.url,
        manifest: item.manifest,
      });
    }
  }
  return result;
}

export async function readFace(item, sha256) {
  const doc = json(await checked(descriptor(item.manifest, item.slug + ".json", "assets"), sha256));
  check(doc.schemaVersion === 1 && doc.renderer === "botkins-head-v1" && doc.id === item.slug && doc.name === item.name);
  check(faceId(descriptor(doc.package, item.slug + ".zip", "downloads").sha256) === item.key);
  const geometry = doc.geometry;
  check(geometry && ["tx", "ty", "scale", "left", "right", "y"].every((k) => Number.isFinite(geometry[k])) && geometry.scale > 0);
  check(
    doc.colors &&
      color.test(doc.colors.shell) &&
      color.test(doc.colors.ink) &&
      Array.isArray(doc.colors.own) &&
      doc.colors.own.length === 4 &&
      doc.colors.own.every((v) => color.test(v)),
  );
  check(doc.vector === "head.svg" && doc.original === "original.webp" && doc.layers?.shell === "layers/shell.webp");
  for (const [role, path] of Object.entries(doc.layers))
    check(["shell", "accent", "paper", "shade", "rest"].includes(role) && path === "layers/" + role + ".webp");
  return doc;
}

export async function faceFile(doc, name, sha256) {
  check(/^(head\.svg|original\.webp|layers\/(shell|accent|paper|shade|rest)\.webp)$/.test(name));
  const info = doc.files[name];
  const file = name.split("/").pop();
  return checked(descriptor({ ...info, url: "/assets/" + info.sha256 + "/" + file }, file, "assets"), sha256);
}
