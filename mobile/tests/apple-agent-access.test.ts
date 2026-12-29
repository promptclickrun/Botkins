// Exercise the real Link request pump, agent policy, tool runner and HomeKit adapter. Stand
// in only for the native framework, OS, paired computer and persisted configuration.
import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import { test } from "node:test";
import { create } from "zustand";
import type { DeviceAsk, DeviceAnswer, DeviceSources } from "../src/link/types";
import type { Limit } from "../src/state/devicePrefs";

const load = createRequire(__filename);
function fake(path: string, exports: unknown) {
  const id = load.resolve(path);
  const mod = new Module(id);
  mod.exports = exports;
  mod.loaded = true;
  load.cache[id] = mod;
}

test("one grant runs multiple commands; off, per-agent limits, consent and host identity are enforced at execution", async () => {
  const commands: unknown[] = [];
  const activity: string[] = [];
  let writes=0, reads=0;
  let cut = () => {};
  const target = { homeId:"h", accessoryId:"a", serviceId:"s", characteristicId:"c", action:"power", value:false };
  const answers: { host: string; id: string; answer: DeviceAnswer }[] = [];
  const alerts: string[] = [];
  const app = { currentState: "active" };
  const platform = { OS: "ios" };
  let approved = true;
  fake("react-native", { AppState: app, Platform: platform, Alert: { alert: (name: string, _: string, buttons: { onPress(): void }[]) => {
    alerts.push(name);
    buttons[approved ? 1 : 0].onPress();
  } } });
  fake("expo-modules-core", { requireOptionalNativeModule: (name: string) => name === "BotkinsHome" ? {
    request: () => assert.fail("a command cannot request system access"),
    requestControl: async (command: unknown) => { commands.push(command); return true; },
    cancel: () => {},
    status: async () => "granted",
    runScene: async () => false,
    setValue: async () => assert.fail("a typed write cannot fall back to a second write"),
    setVerified: async () => { writes++; cut(); throw Error("lost after applying"); },
    snapshot: async () => {
      reads++;
      return {homes:[{id:"h",name:"Home",rooms:[],scenes:[],accessories:[{id:"a",name:"Desk",reachable:true,
        services:[{id:"s",name:"Lamp",type:"light",characteristics:[{id:"c",action:"power",type:"power",readable:true,writable:true,value:false}]}]}]}]};
    },
  } : null });
  fake("../src/state/keep", { readKept: async () => JSON.stringify({ v: 2, app: "allow" }), keep: async () => {} });
  for (const source of ["alarms", "calendar", "contacts", "health", "location", "mail", "music", "photos"]) {
    fake("../src/device/" + source, { [source + "Tools"]: {} });
  }
  const pref = create<{ loaded: boolean; sources: DeviceSources; limits: Limit[]; homekitV2?: boolean }>(() => ({ loaded: true, sources: { homekit: "interact" }, limits: [] }));
  fake("../src/state/devicePrefs", { useDevicePrefs: pref, loadDevicePrefs: async () => {}, recordActivity(item: { id:string }) { activity.push(item.id); } });
  const hosts = ["primary", "other"].map(serverId => ({
    pairing: { serverId, deviceId: "ios-" + serverId }, link: "online", synced: true,
    parts: {
      meta: { capabilities: ["device-homekit-v1", "device-policy-v1"] },
      asks: [] as DeviceAsk[], chats: [{ id: "chat", invited: [] as string[] }],
    },
  }));
  const useApp = create(() => ({ ...hosts[0], unified: true, settingsHostId: "primary", parts: { asks: [] as DeviceAsk[] } }));
  fake("../src/state/store", { useApp });
  fake("../src/state/link", { pooledEntries: () => hosts, callHost: async (host: string, method: string, id: string, answer: DeviceAnswer) => {
    assert.equal(method, "link.device.answer");
    answers.push({ host, id, answer });
  } });
  fake("../src/state/unified", { parseScopedId: (v: string) => v?.includes("|") ? { hostId: v.split("|")[0], rawId: v.split("|")[1] } : null });
  const { answerPendingAsks } = load("../src/state/device") as typeof import("../src/state/device");
  const dispatch = async (id: string, host = hosts[0], override: Partial<DeviceAsk> = {}) => {
    const deviceId = host.pairing.deviceId;
    const prefix = host === hosts[0] ? "" : "other|";
    const ask: DeviceAsk = { id: prefix + id, deviceId, tool: "phone_home_control", args: { accessory: "Lamp", power: true, deviceId },
      at: Date.now(), chatId: "chat", botId: prefix + "bot", attended: true, ...override };
    host.parts.asks = [ask];
    useApp.setState({ parts: { asks: [ask] } });
    return answerPendingAsks();
  };
  assert.equal(await dispatch("first"), 1);
  assert.deepEqual(answers[0].answer, { ok: true, result: { status: "applied" } });
  assert.equal(await dispatch("first"), 0, "a replayed request never executes twice");
  assert.equal(await dispatch("second"), 1);
  assert.equal(commands.length, 2);
  assert.deepEqual(alerts, [], "no per-command approval on the normal grant");
  app.currentState = "background";
  assert.equal(await dispatch("background"), 0);
  app.currentState = "active";
  assert.equal(commands.length, 2, "a background pump cannot invoke HomeKit");
  pref.setState({ sources: {} });
  await dispatch("off");
  assert.equal(answers.at(-1)?.answer.ok, false);
  const scope = { host: "primary", person: "owner" as const, agent: "bot", source: "homekit" as const };
  pref.setState({ sources: { homekit: "interact" }, limits: [{ ...scope, choice: "off" }] });
  await dispatch("denied");
  assert.equal(commands.length, 2);
  pref.setState({ limits: [{ ...scope, choice: "ask" }] });
  approved = false;
  await dispatch("ask-no");
  assert.equal(commands.length, 2);
  approved = true;
  await dispatch("ask-yes");
  assert.equal(commands.length, 3);
  assert.equal(alerts.length, 2);
  assert.equal(await dispatch("wrong", hosts[1]), 0);
  useApp.setState({ settingsHostId: "other" });
  assert.equal(await dispatch("secondary", hosts[1]), 1);
  assert.equal(answers.at(-1)?.id, "secondary");
  assert.equal(answers.at(-1)?.host, "other");
  assert.equal(alerts.length, 2, "the primary host's override cannot affect another host");
  assert.equal(commands.length, 4);
  assert.equal(await dispatch("forged", hosts[1], { botId: "primary|bot" }), 0);
  hosts[1].parts.chats[0].invited.push("other-person");
  assert.equal(await dispatch("shared", hosts[1]), 0);
  hosts[1].parts.chats[0].invited = [];
  hosts[1].parts.meta.capabilities.pop();
  assert.equal(await dispatch("legacy", hosts[1]), 0);
  hosts[1].parts.meta.capabilities.push("device-policy-v1");
  platform.OS = "android";
  assert.equal(await dispatch("wrong-platform", hosts[1]), 0);
  platform.OS = "ios";
  // Lose Link after the native call has taken effect. Only the still-open
  // original request may resume, and only by reading the exact target.
  useApp.setState({settingsHostId:"primary"});
  hosts[0].parts.meta.capabilities.push("device-homekit-v2");
  pref.setState({homekitV2:true});
  const before = alerts.length;
  const restart = { tool:"phone_home_set",homeCheck:"nonce",args:{deviceId:hosts[0].pairing.deviceId,...target} };
  cut = () => {
    hosts[0].link="offline";
    useApp.setState({link:"offline"});
  };
  assert.equal(await dispatch("lost",hosts[0],restart),0);
  assert.equal(writes,1);
  assert.equal(reads,0);
  hosts[0].link="online";
  useApp.setState({link:"online"});
  assert.equal(await answerPendingAsks(),1);
  assert.deepEqual(answers.at(-1)?.answer,{ok:true,result:{status:"applied"},homeCheck:"nonce"});
  assert.equal(alerts.length,before+1,"one necessary confirmation across reconnect");
  assert.equal(activity.filter(id=>id==="lost").length,1);
  assert.equal(writes,1);
  assert.equal(reads,1);
  assert.equal(await answerPendingAsks(),0);
  useApp.setState({settingsHostId:"other"});
  await (await import("../src/state/aiChoice")).withdrawAI();
  await dispatch("withdrawn", hosts[1]);
  assert.equal(answers.at(-1)?.answer.ok, false);
  assert.equal(commands.length, 4);
});
