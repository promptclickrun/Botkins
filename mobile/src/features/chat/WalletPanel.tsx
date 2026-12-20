import { useContext, useState } from "react";
import { StyleSheet, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { CheckCircle2, Circle, CreditCard } from "lucide-react-native";
import { Frame } from "./request/parts";
import { Button, DecisionModal, Markdown, radius, space, T, Tap, useTheme } from "@/ui";
import { WindowRegion } from "@/ui/windowRegion";
import { initialWalletCard, walletItem, walletNotices, type WalletSheet } from "../../../../desktop/src/shared/paymentReview";

export function WalletPanel({ view, decide }: WalletSheet) {
  const { colors } = useTheme();
  const screen = useWindowDimensions();
  const regular = useSafeAreaInsets();
  const { viewport } = useContext(WindowRegion);
  const insets = viewport?.insets ?? regular;
  const room = (viewport?.height ?? screen.height) - insets.top - Math.max(insets.bottom, space.md) - 64;
  const width = Math.min(560, viewport?.width ?? screen.width) - insets.left - insets.right - space.lg * 2;
  const narrow = width / screen.fontScale < 270;
  const [selected, select] = useState(() => initialWalletCard(view));
  const amountRow = narrow ? styles.stacked : styles.row;
  const labelStyle = narrow ? undefined : styles.flex;
  const section = { borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.lineStrong, paddingTop: space.sm };
  const pay = `${view.scheduled ? "Approve for later" : "Pay"} ${view.total}`;
  const deny = () => decide(null);
  return (
    <DecisionModal framed title={`${view.agent} · Checkout`} close={deny} closeLabel="Dismiss and deny purchase">
      <Frame review deny={deny} room={room} actions={
        <View style={styles.group}>
          <View style={amountRow}>
            <T variant="headline" style={labelStyle}>Total</T>
            <T variant="title3" weight="700" style={styles.price}>{view.total}</T>
          </View>
          <View style={styles.actions}>
            <Button variant="secondary" title="Deny" style={styles.button} onPress={deny} />
            <Button title={pay} wrapLabel disabled={!selected} style={[styles.button, styles.pay]} onPress={() => decide(selected)} />
          </View>
        </View>
      }>
        <View style={styles.group}>
          <View>
            <T variant="title3" weight="700">{view.merchant}</T>
            <T variant="footnote" color="muted">{view.origin}</T>
          </View>
          {view.items.map(walletItem).map((item, index) => (
            <View key={index} style={[amountRow, section]}>
              <View style={labelStyle}>
                <T variant="callout">{item.label}</T>
                {!!item.detail && <T variant="subhead" color="muted">{item.detail}</T>}
              </View>
              <T variant="callout" weight="600" style={styles.price}>{item.amount}</T>
            </View>
          ))}
          {!!view.costs.length && <View style={[styles.stacked, section]}>
            {view.costs.map((row, index) => (
              <View key={index} style={amountRow}>
                <T variant="subhead" color="ink2" style={labelStyle}>{row.label}</T>
                <T variant="subhead" style={styles.price}>{row.amount}</T>
              </View>
            ))}
          </View>}
          <View style={section}>
            <T variant="footnote" color="muted">Delivery or pickup</T>
            <T variant="subhead">{view.delivery}</T>
          </View>
          {view.processor && <View>
            <T variant="footnote" color="muted">Card details go to</T>
            <T variant="subhead" weight="600">{view.processor}</T>
          </View>}
          {walletNotices(view).map((text, index) => <Markdown key={index} text={text} />)}
          <View style={section} accessibilityRole="radiogroup">
            <T variant="footnote" color="muted">Pay with Wallet · This order only</T>
            {view.cards.map(card => {
              const checked = selected === card.key;
              const Mark = checked ? CheckCircle2 : Circle;
              return (
                <Tap key={card.key} hitSlop={0} accessibilityRole="radio" disabled={!!card.unavailable} preserveOpacity
                  accessibilityState={{ checked, disabled: !!card.unavailable }} onPress={() => select(card.key)}
                  style={[styles.row, styles.card]}>
                  {!narrow && <CreditCard color={colors.ink} size={18} />}
                  <View style={styles.flex}>
                    <T variant="callout" weight="600">{card.nickname && `${card.nickname} · `}{card.brand.charAt(0).toUpperCase() + card.brand.slice(1)} •••• {card.last4}</T>
                    {!!card.unavailable && <T variant="subhead" color="muted">{card.unavailable}</T>}
                  </View>
                  <Mark color={checked ? colors.ink : colors.muted} size={20} />
                </Tap>
              );
            })}
          </View>
        </View>
      </Frame>
    </DecisionModal>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, minWidth: 0 },
  group: { gap: space.sm },
  row: { flexDirection: "row", alignItems: "baseline", gap: space.sm },
  stacked: { gap: space.xs },
  price: { fontVariant: ["tabular-nums"], maxWidth: "100%" },
  card: { minHeight: 48, alignItems: "center", paddingVertical: space.xs },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: space.sm },
  button: { flexGrow: 1, flexShrink: 0, minHeight: 48, maxWidth: "100%", borderRadius: radius.pill },
  pay: { flexGrow: 2 },
});
