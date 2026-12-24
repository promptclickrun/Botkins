// The programs of the Windows app that electron-builder leaves unsigned (scripts/after-pack.mjs,
// scripts/sign-windows-programs.mjs), with a stand-in for the signing step. Nothing is signed here.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { test } from "node:test";
import afterPack from "../scripts/after-pack.mjs";
import { isSigned, programsIn, signPrograms } from "../scripts/sign-windows-programs.mjs";
import { verifyWindowsSignatures } from "../scripts/release-draft.mjs";
import { program } from "./fixtures/windows-programs.mjs";

/** Our programs, as the app carries them, beside one that somebody else signed and one that is not a program. */
const OURS = ["host/bk-exec.exe", "host/botkins-host.exe", "ptts/ptts.exe", "sherpa/sherpa-onnx-offline.exe"];
function packed(t) {
  const app = mkdtempSync(join(tmpdir(), "bk-app-"));
  t.after(() => rmSync(app, { recursive: true, force: true }));
  const put = (name, bytes) => {
    mkdirSync(dirname(join(app, name)), { recursive: true });
    writeFileSync(join(app, name), bytes);
  };
  for (const name of OURS) put("resources/" + name, program({ signed: false }));
  put("resources/cua-driver/cua-driver.exe", program({ signed: true }));
  put("resources/app.asar.unpacked/tool.exe", program({ signed: false }));
  put("resources/host/notes.txt", "not a program");
  return { app, resources: join(app, "resources"), put };
}
/** A signer that records what it was given, and signs it as jsign would: in place. */
function signer(app, { fail } = {}) {
  const given = [];
  return {
    given,
    async sign({ path }) {
      const name = relative(join(app, "resources"), path).split(sep).join("/");
      given.push(name);
      if (name === fail) throw new Error("jsign: the signature failed");
      writeFileSync(path, program({ signed: true }));
    },
  };
}

test("a signature is told from a program's own headers", (t) => {
  const { app, put } = packed(t);
  for (const bits of [32, 64]) {
    put("a.exe", program({ signed: true, bits }));
    put("b.exe", program({ signed: false, bits }));
    assert.equal(isSigned(join(app, "a.exe")), true);
    assert.equal(isSigned(join(app, "b.exe")), false);
  }
  for (const bytes of ["", "MZ", "not a program at all, and long enough to be read as one".repeat(8)]) {
    put("c.exe", bytes);
    assert.equal(isSigned(join(app, "c.exe")), false);
  }
});

test("every unsigned program of ours is signed exactly once, and no other", async (t) => {
  const { app, resources } = packed(t);
  const { given, sign } = signer(app);
  await signPrograms(resources, { sign });
  assert.deepEqual(given, OURS);
  // Signed now, so there is nothing left to do.
  await signPrograms(resources, { sign });
  assert.deepEqual(given, OURS);
});

test("a signature that fails stops the package", async (t) => {
  const { app, resources } = packed(t);
  const { given, sign } = signer(app, { fail: "host/botkins-host.exe" });
  await assert.rejects(signPrograms(resources, { sign }), /the signature failed/);
  assert.deepEqual(given, OURS.slice(0, 2));
});

test("after packing, a Windows app's programs are signed, unless signing is off or it is not Windows", async (t) => {
  const skips = { BOTKINS_SKIP_HOST_BUNDLE: "1", BOTKINS_SKIP_PTTS_DOWNLOAD: "1", BOTKINS_SKIP_SHERPA_DOWNLOAD: "1", BOTKINS_SKIP_CUA_DRIVER_DOWNLOAD: "1" };
  const before = { ...process.env };
  t.after(() => {
    for (const name of [...Object.keys(skips), "BOTKINS_SIGN", "BOTKINS_SIGN_ACCOUNT", "BOTKINS_SIGN_PROFILE"]) {
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
    }
  });
  Object.assign(process.env, skips);
  // The real signing step is loaded by one case below: without an account it stops before any tool.
  delete process.env.BOTKINS_SIGN_ACCOUNT;
  delete process.env.BOTKINS_SIGN_PROFILE;
  const pack = (app, platform, options) => afterPack({ appOutDir: app, electronPlatformName: platform, arch: 1 }, options);

  process.env.BOTKINS_SIGN = "off";
  const off = packed(t);
  const none = signer(off.app);
  await pack(off.app, "win32", { sign: none.sign });
  assert.deepEqual(none.given, []);

  delete process.env.BOTKINS_SIGN;
  const on = packed(t);
  const record = signer(on.app);
  await pack(on.app, "win32", { sign: record.sign });
  assert.deepEqual(record.given, OURS);

  const linux = packed(t);
  const other = signer(linux.app);
  await pack(linux.app, "linux", { sign: other.sign });
  assert.deepEqual(other.given, []);

  // With no stand-in it is electron-builder's own step (scripts/sign-windows.cjs).
  await assert.rejects(pack(packed(t).app, "win32"), /BOTKINS_SIGN_ACCOUNT/);
});

test("the draft is refused when a program in the Windows zip is not signed, or ours does not verify", (t) => {
  const ours = ["Botkins.exe", ...OURS.map((name) => "resources/" + name)];
  const check = ({ unsigned, missing, bad } = {}) => {
    const temp = mkdtempSync(join(tmpdir(), "bk-zip-"));
    t.after(() => rmSync(temp, { recursive: true, force: true }));
    const verified = [];
    const run = (tool, args) => {
      if (tool === "unzip") {
        assert.deepEqual(args, ["-q", "the.zip", "*.exe", "-d", temp]);
        for (const name of [...ours, "resources/cua-driver/cua-driver.exe", "resources/copilot/tool.exe"]) {
          if (name === missing) continue;
          mkdirSync(dirname(join(temp, name)), { recursive: true });
          writeFileSync(join(temp, name), program({ signed: name !== unsigned }));
        }
        return;
      }
      assert.equal(tool, "osslsigncode");
      assert.deepEqual(args.slice(0, 5), ["verify", "-CAfile", "ca.pem", "-TSA-CAfile", "ca.pem"]);
      const name = relative(temp, args.at(-1)).split(sep).join("/");
      if (name === bad) throw new Error("Signature verification: failed");
      verified.push(name);
    };
    verifyWindowsSignatures("the.zip", temp, run, { ca: "ca.pem" });
    return verified;
  };
  assert.deepEqual(check().sort(), [...ours].sort());
  assert.throws(() => check({ unsigned: "resources/host/bk-exec.exe" }), /Not signed in the Windows zip: resources\/host\/bk-exec\.exe\./);
  assert.throws(() => check({ unsigned: "resources/copilot/tool.exe" }), /Not signed in the Windows zip: resources\/copilot\/tool\.exe\./);
  assert.throws(() => check({ missing: "resources/host/botkins-host.exe" }), /Missing resources\/host\/botkins-host\.exe/);
  assert.throws(() => check({ bad: "resources/ptts/ptts.exe" }), /verification: failed/);
});
