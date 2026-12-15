import { useState } from "react";
import { Modal, StyleSheet, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { CheckCircle2, ChevronDown, ChevronRight, Circle, CreditCard, Package, ShoppingBag } from "lucide-react-native";
import { Frame, Pair } from "./request/parts";
import { Button, Markdown, radius, space, T, Tap, useTheme } from "@/ui";
import { initialWalletCard, type WalletSheet } from "../../../../desktop/src/shared/paymentReview";

export function WalletPanel({ view, decide }: WalletSheet) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const [selected, select] = useState(() => initialWalletCard(view));
  const [items, showItems] = useState(view.items.length <= 2);
  const { height, fontScale } = useWindowDimensions();
  const room = height - insets.top - Math.max(insets.bottom, space.md) - 32;
  const amountRow = fontScale > 1.35 ? styles.stacked : styles.row;
  const labelStyle = fontScale > 1.35 ? undefined : styles.flex;
  const inset = { backgroundColor: colors.sunken, borderRadius: radius.lg, paddingHorizontal: space.md, paddingVertical: space.sm };
  const pay = `${view.scheduled ? "Approve for later" : "Pay"} ${view.total}`;
  const [fees, showFees] = useState(false);
  const deny = () => decide(null);
  const disclosure = (title: string, expanded: boolean, toggle: () => void) => {
    const Chevron = expanded ? ChevronDown : ChevronRight;
    return (
      <Tap style={[styles.row, inset]} hitSlop={0} accessibilityRole="button" accessibilityLabel={title} accessibilityState={{ expanded }} onPress={toggle}>
        <T variant="headline" style={styles.flex}>{title}</T>
        <Chevron color={colors.muted} size={18} />
      </Tap>
    );
  };
  return (
    <Modal visible transparent animationType="none" onRequestClose={deny}>
      <View style={[styles.backdrop, { backgroundColor: colors.scrim, paddingBottom: Math.max(insets.bottom, space.md) }]}>
        <Tap style={StyleSheet.absoluteFill} accessibilityLabel="Dismiss and deny purchase" onPress={deny} />
        <View accessibilityViewIsModal style={[styles.sheet, { backgroundColor: colors.raised, maxHeight: room + 21 }]}>
          <View style={{ width: 46, height: 5, borderRadius: radius.pill, backgroundColor: colors.lineStrong, alignSelf: "center", marginVertical: space.sm }} />
          <Frame review deny={deny} room={room} actions={
            <View style={{ gap: space.md }}>
              <View style={[amountRow, inset]}>
                <T variant="headline" style={labelStyle}>Total</T><T variant="title2">{view.total}</T>
              </View>
              <Pair quiet={{ label: "Deny", render: style => <Button variant="secondary" title="Deny" style={style} onPress={deny} /> }}
                main={{ label: pay, render: style => <Button title={pay} wrapLabel disabled={!selected} style={style} onPress={() => decide(selected)} /> }} />
              <T variant="footnote" center color="muted">Only this order is authorized.</T>
            </View>
          }>
            <View style={{ gap: space.xs }}>
              <T variant="subhead" color="muted">{view.agent} · Checkout</T>
              <T variant="title2">Order from {view.merchant}?</T>
              <T variant="subhead" color="muted">{view.origin}</T>
            </View>
            {view.items.length > 1 && disclosure(`Items (${view.items.length})`, items, () => showItems(!items))}
            {items && view.items.map((item, index) => (
              <View key={index} style={[amountRow, inset]}>
                {fontScale <= 1.35 && <ShoppingBag size={20} color={colors.ink} />}
                <View style={labelStyle}><T>{item.label}</T><T variant="subhead" color="muted">{item.detail}</T></View>
                <T weight="600">{item.amount}</T>
              </View>
            ))}
            <View style={[styles.row, inset]}><Package size={20} color={colors.ink} /><View style={styles.flex}><T variant="subhead" color="muted">Delivery or pickup</T><T>{view.delivery}</T></View></View>
            {view.disclosures?.map((text, index) => <Markdown key={index} text={text} />)}
            {view.cards.length > 1 && <T variant="headline">Pay with Wallet</T>}
            {view.cards.map(card => {
              const checked = selected === card.key;
              const Mark = checked ? CheckCircle2 : Circle;
              return (
                <Tap key={card.key} hitSlop={0} accessibilityRole="radio" disabled={!!card.unavailable} preserveOpacity
                  accessibilityState={{ checked, disabled: !!card.unavailable }} onPress={() => select(card.key)}
                  style={[styles.row, inset]}>
                  <CreditCard color={colors.ink} size={20} />
                  <View style={styles.flex}>
                    <T weight="600">{card.nickname && `${card.nickname} · `}{card.brand.charAt(0).toUpperCase() + card.brand.slice(1)} •••• {card.last4}</T>
                    {!!card.unavailable && <T variant="subhead" color="muted">{card.unavailable}</T>}
                  </View>
                  <Mark color={checked ? colors.ink : colors.muted} size={20} />
                </Tap>
              );
            })}
            {view.costs.length > 0 && disclosure("Taxes and fees", fees, () => showFees(!fees))}
            {fees && view.costs.map((row, index) => (
              <View key={index} style={amountRow}><T style={labelStyle}>{row.label}</T><T>{row.amount}</T></View>
            ))}
          </Frame>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  backdrop: { flex: 1, justifyContent: "flex-end", alignItems: "center", paddingHorizontal: space.sm },
  sheet: { width: "100%", maxWidth: 560, borderRadius: radius.xl, overflow: "hidden" },
  row: { flexDirection: "row", alignItems: "center", minHeight: 48, gap: space.md },
  stacked: { gap: space.xs },
});
