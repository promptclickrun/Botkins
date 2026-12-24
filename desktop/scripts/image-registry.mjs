// What the Docker registry holds of a published image, asked over its own API, so that no Docker is
// needed. It only reads.
//
//   node scripts/image-registry.mjs <tag> [--image <owner/name>]
//
// prints the tag's digest and the systems it is for. It exits 0 when the image is there for both
// processors, 3 when there is no such tag, 1 when it is there for one of them only, and 2 when the
// registry could not be read. GHCR_TOKEN, when set, is sent to sign in; a public image needs none.
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

export const IMAGE = "promptclickrun/botkins";
export const REGISTRY = "https://ghcr.io";
/** The systems a release's image is for. */
export const IMAGE_SYSTEMS = ["linux/amd64", "linux/arm64"];
const ACCEPT = ["application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json", "application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json"].join(", ");

/**
 * One tag of an image: { digest, systems }, or null when there is no such tag. Throws when the
 * registry does not say, which is never taken to mean that the tag is not there.
 */
export async function readImage(tag, { image = IMAGE, registry = REGISTRY, fetcher = fetch, token } = {}) {
  const ask = async (url, headers) => {
    try {
      return await fetcher(url, { headers, signal: AbortSignal.timeout(30_000) });
    } catch (error) {
      throw new Error("the registry could not be reached (" + (error.cause?.code ?? error.name ?? "no answer") + ")");
    }
  };
  const signIn = await ask(registry + "/token?service=" + new URL(registry).host + "&scope=repository:" + image + ":pull", token ? { Authorization: "Basic " + Buffer.from("token:" + token).toString("base64") } : {});
  if (!signIn.ok) throw new Error("the registry did not let " + image + " be read (HTTP " + signIn.status + ")");
  const response = await ask(registry + "/v2/" + image + "/manifests/" + tag, { Accept: ACCEPT, Authorization: "Bearer " + (await signIn.json()).token });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error("the registry answered HTTP " + response.status + " for " + image + ":" + tag);
  const body = Buffer.from(await response.arrayBuffer());
  // An image for several systems is a list of manifests. What attests how it was built is listed too, for no system.
  const systems = (JSON.parse(body).manifests ?? []).map(({ platform }) => platform && platform.os + "/" + platform.architecture).filter((system) => system && !system.startsWith("unknown/"));
  return { digest: response.headers.get("docker-content-digest") ?? "sha256:" + createHash("sha256").update(body).digest("hex"), systems };
}

/** The systems an image should be for and is not. */
export const missingSystems = (found) => IMAGE_SYSTEMS.filter((system) => !found.systems.includes(system));

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { image: { type: "string" } } });
  if (positionals.length !== 1) throw new Error("Usage: node scripts/image-registry.mjs <tag> [--image <owner/name>]");
  const image = values.image ?? IMAGE;
  const found = await readImage(positionals[0], { image, token: process.env.GHCR_TOKEN });
  if (!found) {
    console.log("There is no " + image + ":" + positionals[0] + ".");
    process.exitCode = 3;
    return;
  }
  console.log("digest=" + found.digest);
  console.log("systems=" + found.systems.join(","));
  const missing = missingSystems(found);
  if (missing.length) console.error(image + ":" + positionals[0] + " is not there for " + missing.join(" and ") + ".");
  process.exitCode = missing.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 2;
  });
}
