import shutil,sys
def patch(p, a, b):
    s=open(p).read(); assert s.count(a)==1,(p,a); open(p,'w').write(s.replace(a,b))
shutil.copy('ci-tmp/keep.ts','mobile/src/state/keep.ts')
# Why a call failed, in its own words, for both versions.
patch('mobile/src/features/car/index.ts','''  const fail = (problem: unknown) => {
    if (over) return;
''','''  const fail = (problem: unknown) => {
    if (over) return;
    Car?.show("PROBE why " + String(problem instanceof Error ? problem.name + ": " + problem.message : problem).slice(0, 300));
''')
if len(sys.argv)>1: sys.exit()
M='mobile/modules/botkins-car/ios/BotkinsCarModule.swift'
patch(M,'''    Function("show") { (screen: String) in
''','''    Constant("probe") { () -> String in String(cString: getenv("PROBE") ?? strdup("")) }
    Function("show") { (screen: String) in
      let at = Int(Date().timeIntervalSince1970 * 1000)
      if screen.hasPrefix("PROBE") { FileHandle.standardError.write(Data(("PROBE \\(at)" + screen.dropFirst(5) + "\\n").utf8)); return }
      if let it = try? JSONSerialization.jsonObject(with: Data(screen.utf8)) as? [String: Any] {
        let words = ["kind", "state", "alert", "title"].compactMap { it[$0] as? String }.joined(separator: " | ")
        FileHandle.standardError.write(Data("PROBE \\(at) SCREEN \\(words)\\n".utf8))
      }
''')
patch(M,'''        CarBridge.send = { fields in self?.sendEvent("event", fields) }
''','''        CarBridge.send = { fields in self?.sendEvent("event", fields) }
        // What CarScene says when a person opens Botkins in the car, and "Try again" on its alert.
        if String(cString: getenv("PROBE") ?? strdup("")) == "open" {
          FileHandle.standardError.write(Data("PROBE \\(Int(Date().timeIntervalSince1970 * 1000)) OPENED\\n".utf8))
          CarBridge.tell(.init("opened", on: false))
          DispatchQueue.main.asyncAfter(deadline: .now() + 25) { MainActor.assumeIsolated {
            FileHandle.standardError.write(Data("PROBE \\(Int(Date().timeIntervalSince1970 * 1000)) RETRY\\n".utf8))
            CarBridge.tell(.init("retry"))
          } }
        }
''')
open('mobile/index.js','a').write('''
import { requireOptionalNativeModule } from "expo-modules-core";
const P = requireOptionalNativeModule("BotkinsCar");
const say = (text) => P.show("PROBE " + text);
say("started " + P.probe);
if (P.probe === "setup") (async () => {
  const link = require("./src/state/link"), { setPrefs } = require("./src/state/prefs"), { useApp } = require("./src/state/store");
  const nap = (ms) => new Promise((done) => setTimeout(done, ms));
  await link.boot();
  await require("./src/state/aiChoice").chooseAI("allow");
  const ids = [];
  for (const one of await (await fetch("http://127.0.0.1:47799/codes")).json()) {
    await link.pairWith(one);
    ids.push(useApp.getState().pairing.serverId);
    say("paired " + ids.length);
  }
  await setPrefs({ primaryHost: ids[0], carListens: true });
  if (useApp.getState().pairing.serverId !== ids[0]) await link.switchComputer(ids[0]);
  await link.setUnifiedHosts(true);
  let main;
  for (let i = 0; i < 100 && !main; i++) { await nap(200); main = useApp.getState().unified && (useApp.getState().parts.bots ?? []).find((bot) => bot.hostId === ids[1] && !bot.hidden); }
  if (!main) throw new Error("no bot of the second computer: " + JSON.stringify(useApp.getState().unifiedHosts));
  require("./src/features/bots/primary").savePrimary(main);
  await nap(3000);
  await link.flushBootCache();
  await nap(1000);
  say("ready " + main.id.includes(ids[1]));
})().catch((error) => say("setup failed " + error.stack));
''')
