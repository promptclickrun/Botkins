// Portable rasterizing and WebP encoding for generated avatars: resvg and libwebp as WebAssembly,
// loaded once per thread on first use. No native modules and no shell tools, so the same code runs
// in the terminal host and in Electron.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as resvgModule from "@resvg/resvg-wasm";

const require = createRequire(import.meta.url);
const { initWasm, Resvg } = resvgModule.initWasm ? resvgModule : resvgModule.default;

let ready;
function load() {
  ready ??= (async () => {
    // Another module on this thread (widget-raster.mjs) may have started resvg already.
    try {
      await initWasm(readFileSync(require.resolve("@resvg/resvg-wasm/index_bg.wasm")));
    } catch (error) {
      if (!/Already initialized/.test(error?.message ?? "")) throw error;
    }
    const wasm = new WebAssembly.Module(readFileSync(require.resolve("@jsquash/webp/codec/enc/webp_enc.wasm")));
    const factory = (await import("@jsquash/webp/codec/enc/webp_enc.js")).default;
    const { defaultOptions } = await import("@jsquash/webp/meta.js");
    // The glue would fetch the .wasm by URL. Hand it the module so Node and Electron read it from disk.
    const encoder = await factory({
      noInitialRun: true,
      instantiateWasm(imports, done) {
        const instance = new WebAssembly.Instance(wasm, imports);
        done(instance);
        return instance.exports;
      },
    });
    return { encoder, options: { ...defaultOptions, lossless: 1, quality: 100, method: 4, exact: 0 } };
  })();
  ready.catch(() => { ready = undefined; });
  return ready;
}

export async function rasterReady() {
  await load();
}

/** Premultiplied RGBA bytes (resvg's own order), or the PNG when `png` is set. Call rasterReady() first. */
export function rasterize(svg, png = false) {
  const renderer = new Resvg(svg, { background: "rgba(0,0,0,0)" });
  try {
    const image = renderer.render();
    try {
      return png ? Buffer.from(image.asPng()) : { width: image.width, height: image.height, pixels: Uint8Array.from(image.pixels) };
    } finally {
      image.free();
    }
  } finally {
    renderer.free();
  }
}

/** Lossless WebP from straight (not premultiplied) RGBA bytes. */
export async function encodeWebp(rgba, width, height) {
  const { encoder, options } = await load();
  const out = encoder.encode(rgba, width, height, options);
  if (!out) throw new Error("Could not encode the avatar image.");
  return Buffer.from(out);
}
