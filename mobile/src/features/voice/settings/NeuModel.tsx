import { useState } from "react";
import { useBots, usePart } from "@/state/hooks";
import { More } from "@/ui";
import { usePhoneVoice } from "../prefs";
import { neuModule } from "../neu";
import { tinyModule } from "../tinyAsr";
import { VoiceSetup } from "./NeuPicker";
import { Choice } from "./shared";

export default function NeuModel() {
  const serverId = usePart("meta")?.serverId;
  const bots = useBots().filter(bot => !bot.hostId || bot.hostId === serverId);
  const [selected, select] = useState("");
  const bot = bots.find(b => b.id === selected) ?? bots[0];
  const saved = usePhoneVoice(p => bot && p.synthetic?.[bot.id]);
  if (!bot || !neuModule() || !tinyModule()) return null;
  return <More title="Text to speech · NeuTTS Mini 1">
    <Choice title="Bot" value={bot.id} options={bots.map(b => ({ value: b.id, label: b.name }))} onChange={select} />
    <VoiceSetup key={bot.id} bot={bot.id} saved={saved ?? ""} />
  </More>;
}
