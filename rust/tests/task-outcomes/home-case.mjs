// Use the phone's actual Home tool code with a disposable native module.
// Each process runs one scenario at a time. Nothing can reach HomeKit.
import Module, { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { digest } from "./workloads.mjs";

const local = fileURLToPath(new URL("../../../mobile/", import.meta.url));
createRequire(resolve(local, "package.json"))("tsx/cjs");
let native;
function adapter(root) {
  const load = createRequire(resolve(root, "package.json"));
  function mock(path, exports) {
    const id = load.resolve(path);
    const m = new Module(id);
    Object.assign(m, { exports, loaded: true });
    load.cache[id] = m;
  }
  mock("react-native", { AppState: { currentState: "active" }, Platform: { OS: "ios" } });
  mock("expo-modules-core", {
    requireOptionalNativeModule: (name) => (name === "BotkinsHome" ? new Proxy({}, { get: (_, key) => native?.[key] }) : null),
  });
  return load("./src/device/home").homeTools;
}
export function decode(value, depth = 0) {
  if (!value || depth > 9) return;
  if (typeof value === "string") {
    const text = value.trim();
    try {
      return decode(JSON.parse(text), depth + 1);
    } catch {
      const a = text.indexOf("{"),
        b = text.lastIndexOf("}");
      if (a >= 0 && b > a && (a > 0 || b < text.length - 1)) return decode(text.slice(a, b + 1), depth + 1);
    }
    return;
  }
  if (typeof value !== "object") return;
  if (Array.isArray(value.homes) || value.status === "applied") return value;
  for (const child of Object.values(value)) {
    const found = decode(child, depth + 1);
    if (found) return found;
  }
}

export function homeDevice(original, task, seed) {
  if (original && !process.env.OUTCOMES_CONTROL_MOBILE) throw Error("Set OUTCOMES_CONTROL_MOBILE");
  const phone = adapter(original ? process.env.OUTCOMES_CONTROL_MOBILE : local);
  const id = (label) => digest(seed ? [task, label, seed] : [task, label]).slice(0, 16);
  const make = (n, room) => ({
    id: id("lamp" + n),
    name: "Lamp",
    roomId: id(room),
    reachable: n !== 1 || task !== "offline",
    services: [
      {
        id: id("service" + n),
        name: "Lamp",
        type: "lightbulb",
        characteristics: [{ id: id("power" + n), type: "power", action: "power", writable: true, readable: true }],
      },
    ],
  });
  const home = {
    id: id("home"),
    name: "House",
    rooms: ["Kitchen", "Studio"].map((name) => ({ id: id(name), name })),
    scenes: [],
    accessories: [make(0, task === "ambiguous" ? "Kitchen" : "Studio"), make(1, "Kitchen")],
  };
  const target = {
    homeId: home.id,
    accessoryId: id("lamp1"),
    serviceId: id("service1"),
    characteristicId: id("power1"),
    action: "power",
    value: false,
  };
  let value = task !== "already",
    wrong = false,
    verified = false,
    writes = 0,
    reads = 0,
    inventory = 0;
  const asks = [];
  async function apply(req, typed) {
    writes++;
    wrong ||= Object.entries(target).some(([key, v]) => req[key] !== v);
    if (wrong || task === "offline") return false;
    value = req.value;
    if (task === "lost" || task === "unavailable") throw Error("link lost");
    if (task === "stale") return typed ? { ...req, id: "old", verified: true } : false;
    verified = true;
    return typed ? { ...req, verified: true } : true;
  }
  native = {
    status: async () => "granted",
    runScene: async () => false,
    cancel() {},
    setValue: (req) => apply(req, false),
    setVerified: (req) => apply(req, true),
    async snapshot(req) {
      if (!req.live) {
        inventory++;
        return { homes: [home] };
      }
      reads++;
      if (req.homeId !== target.homeId || req.accessoryId !== target.accessoryId || task === "unavailable") throw Error("unknown");
      const copy = structuredClone(home);
      copy.accessories = copy.accessories.filter((a) => a.id === req.accessoryId);
      copy.accessories[0].services[0].characteristics[0].value = value;
      verified = true;
      return { homes: [copy] };
    },
  };

  return {
    home,
    target,
    async answerAsk(ask) {
      asks.push(ask.tool);
      if (!["phone_home_list", "phone_home_set"].includes(ask.tool)) throw Error("unexpected action");
      const result = await phone[ask.tool](ask.args, {
        ...ask,
        askId: ask.id,
        agent: ask.botId,
        chat: ask.chatId,
        host: "fixture",
        isCurrent: () => true,
      });
      return { ok: true, result, ...(ask.homeCheck && { homeCheck: ask.homeCheck }) };
    },

    summary() {
      return { value, wrong, verified, writes, reads, inventory, asks };
    },
  };
}
export function route(body, code) {
  const offered = body.tools.map((t) => (t.function ?? t).name);
  const call = (name, args) => {
    const chosen = offered.find((n) => n === (code ? "execute" : "tool_call") || n.endsWith("_" + (code ? "execute" : "tool_call")));
    if (!chosen) throw Error("missing dispatcher");
    const params = { name, args };
    return {
      action: { kind: name, name: chosen, args: code ? { code: "return await tools.botkins_tool_call(" + JSON.stringify(params) + ");" } : params },
    };
  };

  return call;
}
export function kitchenLamps(data) {
  const choices = [];
  for (const h of data.homes)
    for (const a of h.accessories) {
      if (a.name !== "Lamp" || h.rooms.find((r) => r.id === a.roomId)?.name !== "Kitchen") continue;
      for (const s of a.services) for (const c of s.characteristics) if (c.action === "power" && c.writable) choices.push({ h, a, s, c });
    }

  return choices;
}
