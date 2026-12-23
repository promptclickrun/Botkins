// Deleting a bot, from its menu or its page. Deleting the primary first asks which bot takes over
// (Takeover.tsx) when there is a choice.
import { type Href, router } from "expo-router";
import { Alert } from "react-native";
import type { Bot } from "@/link/types";
import { api, attempt } from "@/state/link";
import { useApp } from "@/state/store";
import { savePrimary, takeovers } from "./primary";

export function confirmDelete(bot: Bot, run: () => void, note = "") {
  Alert.alert("Delete " + bot.name + "?", "Its chats and history are deleted too." + note, [
    { text: "Cancel", style: "cancel" },
    { text: "Delete", style: "destructive", onPress: run },
  ]);
}

/** `page`: asked from the bot's own page, which closes with it. */
export function removeBot(bot: Bot, bots: readonly Bot[], canManage: boolean, page = false) {
  const next = bots[0]?.id === bot.id && canManage ? takeovers(bots, bot.id, useApp.getState().pairing?.serverId ?? null) : [];
  if (next.length > 1) return router.push({ pathname: "/bot/takeover", params: { id: bot.id, ...(page && { page: "1" }) } } as unknown as Href);
  const [only] = next;
  confirmDelete(bot, () => {
    if (page) router.dismissTo("/bots" as Href);
    void attempt(api.deleteBot(bot.id).then(() => only && savePrimary(only)), bot.name + " deleted");
  }, only && " " + only.name + " becomes your primary bot.");
}
