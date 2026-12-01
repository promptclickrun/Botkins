// Device simulators CLI (`botkins simulators ...`): status, toolchain install, host/device listing,
// boot/shutdown, screenshots, input injection, and opening a simulator in a chat's side pane.
import { writeFileSync } from "node:fs";
import { table, usage } from "../output.mjs";

const safe = (value) => String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 200);

function formatStatus(status) {
  const rows = [
    ["Enabled", status.enabled ? "yes" : "no (turn on with `botkins preferences set deviceSimulators true`)"],
    ["Bot control", status.agentControl ? "yes (attended owner chats)" : "no"],
    ["Platform", `${safe(status.local?.platform)} (${safe(status.local?.arch)})`],
    ["iOS (xcrun simctl)", status.local?.ios?.available ? "ready" : safe(status.local?.ios?.reason || "unavailable")],
    ["Android (adb)", status.local?.android?.available ? `ready${status.local?.android?.avds?.length ? ` (${status.local.android.avds.length} AVD)` : ""}` : safe(status.local?.android?.reason || "unavailable")],
    ["MIT toolchain", status.toolchain?.installed ? `installed (${safe(status.toolchain.packages?.expoDeviceHub)})` : "not installed (run `botkins simulators install`)"],
    ["Paired Node Hosts", String(status.remoteHosts?.length ?? 0)],
  ];
  return table(["", ""], rows).split("\n").slice(1).join("\n");
}

function formatHosts(hosts) {
  if (!Array.isArray(hosts) || !hosts.length) return "No simulator hosts available.";
  return table(
    ["ID", "NAME", "WHERE", "IOS", "ANDROID", "STATE"],
    hosts.map((h) => [
      safe(h.id),
      safe(h.name),
      h.local ? "local" : "node",
      h.ios ? "yes" : "no",
      h.android ? "yes" : "no",
      h.online ? "online" : "offline",
    ]),
  );
}

function formatDevices(result) {
  const devices = result?.devices ?? [];
  const lines = [];
  if (!devices.length) {
    lines.push("No simulators found.");
  } else {
    lines.push(
      table(
        ["HOST", "PLATFORM", "STATE", "NAME", "ID"],
        devices.map((d) => [safe(d.hostName || d.hostId), safe(d.platform), safe(d.state), safe(d.name), safe(d.id)]),
      ),
    );
  }
  if (result?.errors?.length) {
    lines.push("", ...result.errors.map((e) => `Note (${safe(e.hostName)}): ${safe(e.error)}`));
  }
  return lines.join("\n");
}

function parsePair(raw, label) {
  const parts = String(raw || "").split(",").map((s) => Number(s.trim()));
  if (parts.length !== 2 || parts.some((n) => !Number.isFinite(n) || n < 0 || n > 1)) {
    throw usage(`Give ${label} as two normalized coordinates between 0 and 1 (for example 0.5,0.5).`);
  }
  return parts;
}

export const simulatorsCommands = {
  simulators: {
    summary: "Run, inspect and control iOS Simulators and Android Emulators",
    commands: {
      status: {
        summary: "Show simulator status, local capabilities, MIT toolchain and paired Node Hosts",
        usage: "botkins simulators status",
        async run(context) {
          context.print(await context.client.call("simulators.status"), formatStatus);
        },
      },
      install: {
        summary: "Install the optional pinned MIT simulator toolchain (expo-device-hub + agent-device)",
        usage: "botkins simulators install",
        async run(context) {
          context.print(await context.client.call("simulators.install"), formatStatus);
        },
      },
      hosts: {
        summary: "List local and paired Node Hosts that can run simulators",
        usage: "botkins simulators hosts",
        async run(context) {
          context.print(await context.client.call("simulators.hosts"), formatHosts);
        },
      },
      list: {
        summary: "List available iOS Simulators and Android Emulators",
        usage: "botkins simulators list [--host <id|local|all>]",
        options: {
          host: { type: "string", value: "id", about: "Target host id, `local`, or `all`" },
        },
        async run(context) {
          const hostId = context.options.host || "all";
          context.print(await context.client.call("simulators.list", { hostId }), formatDevices);
        },
      },
      boot: {
        summary: "Boot an iOS Simulator or Android Emulator",
        usage: "botkins simulators boot <device-id> [--host <id>] [--platform ios|android]",
        options: {
          host: { type: "string", value: "id", about: "Target host id (default local)" },
          platform: { type: "string", value: "ios|android", about: "Device platform" },
        },
        async run(context) {
          if (context.args.length !== 1) throw usage("Give the device id to boot: `botkins simulators boot <device-id>`.");
          const result = await context.client.call("simulators.boot", {
            hostId: context.options.host || "local",
            deviceId: context.args[0],
            ...(context.options.platform && { platform: context.options.platform }),
          });
          context.print(result, (r) => `Booted ${safe(r.deviceId)} (${safe(r.platform)}).`);
        },
      },
      shutdown: {
        summary: "Shut down a running simulator or emulator",
        usage: "botkins simulators shutdown <device-id> [--host <id>] [--platform ios|android]",
        options: {
          host: { type: "string", value: "id", about: "Target host id (default local)" },
          platform: { type: "string", value: "ios|android", about: "Device platform" },
        },
        async run(context) {
          if (context.args.length !== 1) throw usage("Give the device id to shut down: `botkins simulators shutdown <device-id>`.");
          const result = await context.client.call("simulators.shutdown", {
            hostId: context.options.host || "local",
            deviceId: context.args[0],
            ...(context.options.platform && { platform: context.options.platform }),
          });
          context.print(result, (r) => `Shut down ${safe(r.deviceId)} (${safe(r.platform)}).`);
        },
      },
      frame: {
        summary: "Capture one frame from a booted simulator",
        usage: "botkins simulators frame <device-id> [--host <id>] [--platform ios|android] [--out <file>]",
        options: {
          host: { type: "string", value: "id", about: "Target host id (default local)" },
          platform: { type: "string", value: "ios|android", about: "Device platform" },
          out: { type: "string", value: "file", about: "Write the captured image bytes to this path" },
        },
        async run(context) {
          if (context.args.length !== 1) throw usage("Give the device id: `botkins simulators frame <device-id> [--out frame.jpg]`.");
          const frame = await context.client.call("simulators.frame", {
            hostId: context.options.host || "local",
            deviceId: context.args[0],
            ...(context.options.platform && { platform: context.options.platform }),
          });
          if (context.options.out) {
            const payload = frame.data ?? frame.dataBase64;
            if (typeof payload !== "string" || !payload.length) {
              throw new Error("Simulator frame response did not include image data.");
            }
            writeFileSync(context.options.out, Buffer.from(payload, "base64"));
          }
          context.print(frame, (f) => `Captured ${f.width}x${f.height} ${safe(f.mime)} (${f.bytes} bytes)${context.options.out ? ` -> ${context.options.out}` : ""}.`);
        },
      },
      input: {
        summary: "Send tap, swipe, text or hardware key input to a booted simulator",
        usage: "botkins simulators input <device-id> (--tap x,y | --swipe x1,y1,x2,y2 | --text <str> | --key <name>) [--host <id>] [--platform ios|android]",
        options: {
          host: { type: "string", value: "id", about: "Target host id (default local)" },
          platform: { type: "string", value: "ios|android", about: "Device platform" },
          tap: { type: "string", value: "x,y", about: "Normalized tap point (0..1,0..1)" },
          swipe: { type: "string", value: "x1,y1,x2,y2", about: "Normalized swipe endpoints" },
          text: { type: "string", value: "text", about: "Text to type" },
          key: { type: "string", value: "home|back|lock|enter|backspace|volume_up|volume_down", about: "Hardware key" },
        },
        async run(context) {
          if (context.args.length !== 1) throw usage("Give the device id and one of --tap, --swipe, --text or --key.");
          let action;
          if (context.options.tap) {
            const [x, y] = parsePair(context.options.tap, "--tap");
            action = { kind: "tap", x, y };
          } else if (context.options.swipe) {
            const parts = String(context.options.swipe).split(",").map((s) => Number(s.trim()));
            if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n) || n < 0 || n > 1)) {
              throw usage("Give --swipe as four normalized coordinates x1,y1,x2,y2 between 0 and 1.");
            }
            action = { kind: "swipe", x1: parts[0], y1: parts[1], x2: parts[2], y2: parts[3] };
          } else if (context.options.text !== undefined) {
            action = { kind: "text", text: context.options.text };
          } else if (context.options.key) {
            action = { kind: "key", key: context.options.key };
          } else {
            throw usage("Pass one of --tap, --swipe, --text or --key.");
          }
          const result = await context.client.call("simulators.input", {
            hostId: context.options.host || "local",
            deviceId: context.args[0],
            ...(context.options.platform && { platform: context.options.platform }),
            action,
          });
          context.print(result, () => `Sent ${action.kind} input to ${safe(context.args[0])}.`);
        },
      },
      open: {
        summary: "Open a live device simulator tab in a chat's side pane",
        usage: "botkins simulators open <chat-id> [--device <id>] [--host <id>] [--platform ios|android]",
        options: {
          device: { type: "string", value: "id", about: "Optional device id" },
          host: { type: "string", value: "id", about: "Target host id (default local)" },
          platform: { type: "string", value: "ios|android", about: "Device platform" },
        },
        async run(context) {
          if (context.args.length !== 1) throw usage("Give the chat id: `botkins simulators open <chat-id>`.");
          const result = await context.client.call("simulators.open", {
            chatId: context.args[0],
            hostId: context.options.host || "local",
            ...(context.options.device && { deviceId: context.options.device }),
            ...(context.options.platform && { platform: context.options.platform }),
          });
          context.print(result, (r) => `Opened simulator tab ${safe(r.panel?.id)} in chat ${safe(context.args[0])}.`);
        },
      },
    },
  },
};
