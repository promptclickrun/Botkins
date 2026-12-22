// The first look: a phone's own client against the Rust host.
import { hostFor, startRust } from "../parity/lib.mjs";
const host = await startRust();
console.log("port", host.port, host.url.slice(0, 60) + "…");
try {
  const h = await hostFor(host);
  console.log("parts:", Object.keys(h.parts).join(" "));
  console.log("meta:", JSON.stringify({ ...h.parts.meta, capabilities: h.parts.meta.capabilities.length }));
  h.client.stop();
} catch (error) {
  console.error(error);
  console.error(host.log().slice(-6000));
} finally {
  await host.stop();
}
