// A chat's Connect card: a bot asked the person to connect a Composio app (the computer's
// desktop/connects.mjs), with the desktop's words. The computer's own Composio account is used, so
// only its owner presses Connect; a member sees that the owner is asked. Connect asks the computer to
// start or join the app's sign-in and opens the page it answers; coming back looks again, and the
// computer goes on with the chat once the app is connected. Not now closes the card on every device,
// and leaves a quiet line that can still connect the app.
import * as WebBrowser from "expo-web-browser";
import { A2uiSurface } from "./A2uiSurface";
import { statusSurface } from "../../../../desktop/src/shared/statusSurface";
import { connectView, NOT_NOW } from "../../../../desktop/src/shared/connectCard";
import { useEffect, useState } from "react";
import { AppState, StyleSheet, View } from "react-native";
import type { ConnectCard as Card } from "@/link/types";
import { useHostMember, useOnline } from "@/state/hooks";
import { parseScopedId } from "@/state/unified";
import { api, attempt } from "@/state/link";
import { AppLogo, Button, DecisionModal, ReviewSheet, space, T, Tap, useTheme } from "@/ui";

export function ConnectCard({ chatId, card, close }: { chatId: string; card: Card; close?: () => void }) {
  const { colors } = useTheme();
  const member = useHostMember(parseScopedId(chatId)?.hostId);
  const online = useOnline();
  const [busy, setBusy] = useState<"connect" | "dismiss">();
  const view = connectView(card);
  const { state } = view;
  const look = () => void api["composio.cardCheck"](chatId, card.id).catch(() => {});

  // Back in the app from the browser: the computer looks at Composio again at once.
  useEffect(() => {
    if (member || state !== "waiting") return;
    const subscription = AppState.addEventListener("change", (next) => {
      if (next === "active") void api["composio.cardCheck"](chatId, card.id).catch(() => {});
    });
    return () => subscription.remove();
  }, [member, chatId, card.id, state]);

  const connect = async () => {
    setBusy("connect");
    try {
      if (state === "sign_in") return void (await attempt(api["composio.cardCheck"](chatId, card.id)));
      const opened = await attempt(api["composio.cardOpen"](chatId, card.id));
      if (!opened?.url) return;
      await WebBrowser.openBrowserAsync(opened.url).catch(() => {});
      look();
    } finally {
      setBusy(undefined);
    }
  };
  const dismiss = async () => {
    setBusy("dismiss");
    try {
      if (await attempt(api["composio.cardDismiss"](chatId, card.id))) close?.();
    } finally {
      setBusy(undefined);
    }
  };

  if (state === "dismissed" || state === "withdrawn") return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: space.md, minHeight: 44 }}>
      <T variant="footnote" color="ink2" accessibilityLiveRegion="polite" style={{ flexShrink: 1 }}><T variant="footnote" weight="600" color="ink2">{view.title}</T> {view.line}</T>
      {!member && view.button && (
        <Tap accessibilityRole="button" accessibilityLabel={view.button + ", " + card.name} disabled={!!busy || !online} onPress={() => void connect()}
          style={{ minHeight: 44, justifyContent: "center", opacity: busy || !online ? 0.6 : 1 }}>
          <T variant="footnote" weight="600" color="accentText">{view.button}</T>
        </Tap>
      )}
    </View>
  );
  const done = state === "connected";
  const line = member && view.button ? "Waiting for the computer's owner to connect " + card.name + "."
    : state === "sign_in" && !card.note ? "Sign in with Composio in Marketplace › Apps on the computer first." : view.line;
  const body = (
    <View
      accessible={false}
      style={{ flexDirection: "row", alignItems: "center", gap: space.md, borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.line, paddingVertical: space.md }}
    >
      <AppLogo name={card.name} uri={card.logo} size={40} />
      <View style={{ flex: 1 }} accessibilityLiveRegion="polite">
        <A2uiSurface inlineStatus rich chatId={chatId} surface={statusSurface({ id: `connect-${card.id}`, title: view.title,
          caption: line, ...(done && { badge: { label: "Connected", tone: "positive" } }) })} />
      </View>
    </View>
  );
  if (member || !view.dismiss) return body;
  // Not held back by Connect: the person can change their mind while the page is being made.
  const notNow = <Button wide={!!view.button} title={NOT_NOW} variant="secondary" loading={busy === "dismiss"} disabled={busy === "dismiss" || !online}
    onPress={() => void dismiss()} accessibilityLabel={NOT_NOW + ", " + card.name} />;
  if (!view.button) return <View>{body}<View style={{ alignItems: "flex-end" }}>{notNow}</View></View>;
  const actions = <>
    <Button wide title={view.button} loading={busy === "connect"} disabled={!!busy || !online} onPress={() => void connect()} accessibilityLabel={view.button + ", " + card.name} />
    {notNow}
  </>;
  if (close) return <DecisionModal title="" close={close} actions={actions}>{body}</DecisionModal>;
  return <ReviewSheet title={view.title} bodyHasTitle preview={<T variant="subhead">{line}</T>} choices={[view.button, NOT_NOW]} actions={actions}>{body}</ReviewSheet>;
}
