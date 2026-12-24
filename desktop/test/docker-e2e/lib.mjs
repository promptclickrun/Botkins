// What the tests of the Docker image share: running a program, the address a container reaches this computer at, and the
// stand-in phone (test/fixtures/phone.mjs).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const phoneScript = fileURLToPath(new URL("../fixtures/phone.mjs", import.meta.url));

/** Runs a program to its end. Never the synchronous way: the model that it may need runs in the test's process. */
export function command(program, args, { input = "", env, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { env, cwd, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (data) => (out += data));
    child.stderr.on("data", (data) => (err += data));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(program + " " + args.join(" ") + " ended with " + code + ":\n" + err + out))));
    child.stdin.end(input);
  });
}

/**
 * This computer's address as a container reaches it, for the stand-in model. An address and not a name such as
 * host.docker.internal: a host takes a model at a plain http:// address only when the address is a private one.
 */
export const hostAddress = async (image) =>
  (await command("docker", ["run", "--rm", "--add-host", "gateway:host-gateway", "--entrypoint", "getent", image, "ahostsv4", "gateway"])).split(/\s/)[0];

/**
 * The phones of one run, whose pairing files go into `work`. A phone pairs with a new code the first time, and after
 * that goes on with what it has. `box` is the installation it talks to: `project` and `botkins(args)`.
 */
export const phones = (work) => (box, name) => {
  const pairing = join(work, box.project + "-" + name.replaceAll(" ", "-") + ".json");
  let paired = false;
  return async (message) => {
    const args = paired ? ["--pairing", pairing] : ["--link", JSON.parse(await box.botkins(["pair", "--json"])).url, "--save", pairing, "--name", name];
    const out = JSON.parse(await command(process.execPath, [phoneScript, ...args, "--via", "lan", "--bot", "Nova", "--message", message, "--timeout", "240"]));
    paired = true;
    assert.equal(out.chat.status, "Completed", "the turn: " + JSON.stringify(out.chat));
    return out;
  };
};
