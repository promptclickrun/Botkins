import { useState } from "react";
import { Modal, ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { CheckCircle2, ChevronDown, ChevronRight, Circle, CreditCard, Lock } from "lucide-react-native";
import { Button, radius, space, T, Tap, useTheme } from "@/ui";
import { initialWalletCard, type WalletSheet } from "../../../../desktop/src/shared/paymentReview";

export function WalletPanel({ view, decide }: WalletSheet) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const [selected, select] = useState(() => initialWalletCard(view));
  const [items, showItems] = useState(true);
  const [fees, showFees] = useState(false);
  const deny = () => decide(null);
  const disclosure = (title: string, expanded: boolean, toggle: () => void) => {
    const Chevron = expanded ? ChevronDown : ChevronRight;
    return (
      <Tap style={styles.row} accessibilityState={{ expanded }} onPress={toggle}>
        <T variant="headline" style={styles.flex}>{title}</T>
        <Chevron color={colors.muted} size={18} />
      </Tap>
    );
  };
  return (
    <Modal visible transparent animationType="none" onRequestClose={deny}>
      <View style={[styles.backdrop, { backgroundColor: colors.scrim }]}>
        <Tap style={StyleSheet.absoluteFill} accessibilityLabel="Dismiss and deny purchase" onPress={deny} />
        <View accessibilityViewIsModal style={[styles.sheet, { backgroundColor: colors.surface, paddingBottom: Math.max(insets.bottom, space.lg) }]}>
          <ScrollView style={{ flexShrink: 1 }} contentContainerStyle={{ gap: space.sm }}>
            <T variant="subhead" color="muted">{view.agent} requests one purchase</T>
            <T variant="title2">{view.merchant}</T>
            <T variant="subhead">{view.origin}</T>
            {disclosure(`Items (${view.items.length})`, items, () => showItems(!items))}
            {items && view.items.map((item, index) => (
              <View key={index} style={styles.row}>
                <View style={styles.flex}><T>{item.label}</T><T variant="subhead" color="muted">{item.detail}</T></View>
                <T weight="600">{item.amount}</T>
              </View>
            ))}
            <View style={styles.block}><T variant="subhead" color="muted">Delivery or pickup</T><T>{view.delivery}</T></View>
            <T variant="headline">Pay with Wallet</T>
            {view.cards.map(card => {
              const checked = selected === card.key;
              const Mark = checked ? CheckCircle2 : Circle;
              return (
                <Tap key={card.key} accessibilityRole="radio" disabled={!!card.unavailable} preserveOpacity
                  accessibilityState={{ checked, disabled: !!card.unavailable }} onPress={() => select(card.key)}
                  style={[styles.row, styles.card, checked && { backgroundColor: colors.sunken }]}>
                  <CreditCard color={colors.ink} size={20} />
                  <View style={styles.flex}>
                    <T weight="600">{card.nickname && `${card.nickname} · `}{card.brand.charAt(0).toUpperCase() + card.brand.slice(1)} •••• {card.last4}</T>
                    {!!card.unavailable && <T variant="subhead" color="muted">{card.unavailable}</T>}
                  </View>
                  <Mark color={checked ? colors.ink : colors.muted} size={20} />
                </Tap>
              );
            })}
            {disclosure("Taxes and fees", fees, () => showFees(!fees))}
            {fees && !view.costs.length && <T variant="subhead" color="muted">No separate charges listed.</T>}
            {fees && view.costs.map((row, index) => (
              <View key={index} style={styles.row}><T style={styles.flex}>{row.label}</T><T>{row.amount}</T></View>
            ))}
          </ScrollView>
          <View style={[styles.row, { borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.line }]}>
            <T variant="headline" style={styles.flex}>Total</T><T variant="title2">{view.total}</T>
          </View>
          <View style={styles.row}>
            <Button variant="secondary" title="Deny" size="lg" style={styles.flex} onPress={deny} />
            <Button title="Approve" icon={Lock} size="lg" disabled={!selected} style={styles.flex} onPress={() => decide(selected)} />
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  backdrop: { flex: 1, justifyContent: "flex-end" },
  sheet: { maxHeight: "90%", padding: space.xl, borderTopLeftRadius: radius.xl, borderTopRightRadius: radius.xl, gap: space.sm },
  row: { flexDirection: "row", alignItems: "center", minHeight: 44, gap: space.md },
  block: { paddingVertical: space.sm, gap: space.xs },
  card: { paddingHorizontal: space.md, borderRadius: radius.md },
});
