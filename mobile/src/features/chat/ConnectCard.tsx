// A chat's Connect card: a bot asked the person to connect a Composio app (the computer's
// desktop/connects.mjs), with the desktop's words. The computer's own Composio account is used, so
// only its owner presses Connect; a member sees that the owner is asked. Connect asks the computer to
// start or join the app's sign-in and opens the page it answers; coming back looks again, and the
// computer goes on with the chat once the app is connected.
import * as WebBrowser from "expo-web-browser";
import { A2uiSurface } from "./A2uiSurface";
import { statusSurface } from "../../../../desktop/src/shared/statusSurface";
import { useEffect, useState } from "react";
import { AppState, StyleSheet, View } from "react-native";
import type { ConnectCard as Card, ConnectStatus } from "@/link/types";
import { useHostMember, useOnline } from "@/state/hooks";
import { parseScopedId } from "@/state/unified";
import { api, attempt } from "@/state/link";
import { AppLogo, Button, DecisionModal, ReviewSheet, space, T, useTheme } from "@/ui";

/** What the card says under the app's name, and its button, for each state (the desktop's words). */
const WORDS: Record<ConnectStatus, { line: (name: string) => string; button?: string }> = {
  needed: { line: (name) => "Connect your " + name + " account so the bot can go on.", button: "Connect" },
  waiting: { line: (name) => "Finish signing in to " + name + " in your browser.", button: "Open page again" },
  connected: { line: () => "Connected" },
  failed: { line: (name) => "Connecting " + name + " didn't finish.", button: "Try again" },
  expired: { line: () => "The sign-in page expired.", button: "Try again" },
  sign_in: { line: () => "Sign in with Composio in Marketplace › Apps on the computer first.", button: "Check again" },
  unavailable: { line: () => "This bot can't use Composio in this chat any more." },
};

export function ConnectCard({ chatId, card, close }: { chatId: string; card: Card; close?: () => void }) {
  const { colors } = useTheme();
  const member = useHostMember(parseScopedId(chatId)?.hostId);
  const online = useOnline();
  const [busy, setBusy] = useState(false);
  const words = WORDS[card.status] ?? WORDS.needed;
  const look = () => void api["composio.cardCheck"](chatId, card.id).catch(() => {});

  // Back in the app from the browser: the computer looks at Composio again at once.
  useEffect(() => {
    if (member || card.status !== "waiting") return;
    const subscription = AppState.addEventListener("change", (next) => {
      if (next === "active") void api["composio.cardCheck"](chatId, card.id).catch(() => {});
    });
    return () => subscription.remove();
  }, [member, chatId, card.id, card.status]);

  const press = async () => {
    setBusy(true);
    try {
      if (card.status === "sign_in") return void (await attempt(api["composio.cardCheck"](chatId, card.id)));
      const state = await attempt(api["composio.cardOpen"](chatId, card.id));
      if (!state?.url) return;
      await WebBrowser.openBrowserAsync(state.url).catch(() => {});
      look();
    } finally {
      setBusy(false);
    }
  };

  const done = card.status === "connected";
  const line = member && !done && card.status !== "unavailable" ? "Waiting for the computer's owner to connect " + card.name + "." : card.note || words.line(card.name);
  const body = (
    <View
      accessible={false}
      style={{ flexDirection: "row", alignItems: "center", gap: space.md, borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.line, paddingVertical: space.md }}
    >
      <AppLogo name={card.name} uri={card.logo} size={40} />
      <View style={{ flex: 1 }} accessibilityLiveRegion="polite">
        <A2uiSurface inlineStatus rich chatId={chatId} surface={statusSurface({ id: `connect-${card.id}`, title: done ? card.name : "Connect " + card.name,
          caption: line, ...(done && { badge: { label: "Connected", tone: "positive" } }) })} />
      </View>
    </View>
  );
  if (member || !words.button) return body;
  const actions = <Button title={words.button} loading={busy} disabled={busy || !online} onPress={() => void press()} accessibilityLabel={words.button + ", " + card.name} />;
  if (close) return <DecisionModal title="" close={close} actions={actions}>{body}</DecisionModal>;
  return <ReviewSheet title={`Connect ${card.name}`} bodyHasTitle preview={<T variant="subhead">{line}</T>} choices={[words.button]} actions={actions}>{body}</ReviewSheet>;
}
