import { useEffect, useRef, useState } from "react";
import { Alert } from "react-native";
import { Group, Row } from "@/ui";
import { asrId, checked, languageName, languages } from "../../../../../desktop/src/shared/tinyAsr";
import { setPhoneVoice, usePhoneVoice } from "../prefs";
import { bridge, tinyModule } from "../tinyAsr";
import { Choice } from "./shared";

export default function TinySettings() {
  const selected = usePhoneVoice(p => p.tiny);
  const [lang, change] = useState(selected === "zh" ? "zh-Hans" : selected || "en");
  const [note, show] = useState("");
  const [busy, setBusy] = useState(false);
  const job = useRef(0);
  function cancel() {
    if (job.current) void bridge({ op: "abort", id: job.current }).catch(() => {});
    job.current = 0;
    setBusy(false);
  }
  useEffect(() => cancel, []);
  async function run(op: "install" | "remove") {
    if (job.current) return;
    const id = job.current = asrId();
    setBusy(true);
    show("");
    try {
      await checked(bridge, { op, id, lang });
      if (job.current !== id) return;
      setPhoneVoice({ tiny: op === "install" ? lang : "" });
      show(op === "install" ? "Ready for offline dictation." : "Pack removed.");
    } catch { show("Couldn’t finish. To switch packs, remove the previous one first."); }
    finally { if (job.current === id) { job.current = 0; setBusy(false); } }
  }
  if (!tinyModule()) return selected ? <Group><Row title="Turn off TinyASR" subtitle="Unavailable in this build" onPress={() => setPhoneVoice({ tiny: "" })} /></Group> : null;
  return <Group>
    <Choice title="TinyASR" subtitle="Overrides dictation and Talk on this phone. Audio stays here. One pack at a time, up to 42 MB."
      disabled={busy} value={lang} options={languages.map(value => ({ value, label: languageName(value) }))} onChange={change} />
    <Row title={busy ? "Cancel" : "Download or use"} subtitle={note || (selected ? "Using TinyASR (" + selected + ")" : "Using the usual provider")}
      onPress={busy ? cancel : () => void run("install")} />
    {!busy && !!selected && <Row title="Turn off TinyASR" onPress={() => setPhoneVoice({ tiny: "" })} />}
    {!busy && <Row title="Remove pack" onPress={() => Alert.alert("Remove the TinyASR pack from this phone?", undefined, [
      { text: "Cancel", style: "cancel" }, { text: "Remove", style: "destructive", onPress: () => void run("remove") },
    ])} />}
  </Group>;
}
