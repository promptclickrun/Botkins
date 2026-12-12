import { useIsFocused } from 'expo-router';
import { LinearGradient } from 'expo-linear-gradient';
import { CloudRain, CloudSnow, CloudLightning, Cloud, Moon, Sun, MapPin } from 'lucide-react-native';
import { type ComponentRef, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Linking, Modal, StyleSheet, View, useWindowDimensions } from 'react-native';
import { usePart } from '@/state/hooks';
import { useProfile } from '@/state/profile';
import { useAppActive } from '@/state/useAppActive';
import { Sheet, T, Tap, space, useTheme } from '@/ui';
import { useMotion } from '@/ui/useMotion';
import { inboxHeader } from '../../../../desktop/src/shared/inboxSky';
import { INBOX_WEATHER_CREDIT } from '../../../../desktop/src/shared/inboxWeather';
import { useInboxWeather } from './useInboxWeather';
import { InboxCoast } from './InboxCoast';

export function useCoastViewport() {
  const ref = useRef<ComponentRef<typeof View>>(null);
  const { height } = useWindowDimensions();
  const [visible, setVisible] = useState(false);
  const measure = useCallback(() => {
    ref.current?.measureInWindow((_x, y, w, h) => setVisible(w > 0 && h > 0 && y < height && y + h > 0));
  }, [height]);
  useEffect(measure, [measure]);
  return { ref, visible, measure };
}

export function InboxDaybreak({ viewport, children }: { viewport: ReturnType<typeof useCoastViewport>; children?: ReactNode }) {
  const { colors } = useTheme();
  const focused = useIsFocused();
  const active = useAppActive(focused && viewport.visible);
  const [sheet, setSheet] = useState(false);
  const moving = useMotion(active);
  const you = usePart('meta')?.you;
  const name = useProfile(s => s.session?.name);
  const zone = usePart('settings')?.timezones?.home;
  const { weather, status, enable, disable } = useInboxWeather(active);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    const tick = () => setNow(Date.now());
    tick();
    const timer = setInterval(tick, 30000);
    return () => clearInterval(timer);
  }, [active]);
  const person = you?.kind === 'member' ? you.name : name;
  const view = useMemo(() => inboxHeader(now, zone, person, weather, status), [now, zone, person, weather, status]);
  const { frame } = view;
  const Icon = !weather ? MapPin : frame.storm ? CloudLightning : frame.snow ? CloudSnow : frame.rain ? CloudRain :
    frame.cloud > 0.5 || frame.fog ? Cloud : frame.daylight < 0.5 ? Moon : Sun;
  const close = () => setSheet(false);
  const credit = <Tap accessibilityRole="link" style={styles.link} onPress={() => void Linking.openURL(INBOX_WEATHER_CREDIT.url).catch(() => {})}>
    <T variant="caption" style={{ backgroundColor: colors.canvas, borderRadius: 9, padding: 4, overflow: 'hidden', textDecorationLine: 'underline' }}>{INBOX_WEATHER_CREDIT.label}</T>
  </Tap>;
  const allow = () => {
    close();
    if (status === 'denied') void Linking.openSettings().catch(() => {});
    else enable();
  };
  return <View ref={viewport.ref} collapsable={false} onLayout={viewport.measure} style={styles.hero}>
    <View pointerEvents="none" importantForAccessibility="no-hide-descendants" accessibilityElementsHidden style={StyleSheet.absoluteFill}>
      <InboxCoast frame={frame} active={moving && !sheet} />
      <LinearGradient colors={[colors.canvas, colors.canvas, 'transparent']} locations={[0, 0.37, 0.91]}
        start={{ x: 0.13, y: 0 }} end={{ x: 0.86, y: 0.78 }} style={[StyleSheet.absoluteFill, { opacity: 0.85 }]} />
    </View>
    <View style={styles.top}>
      <T variant="subhead" weight="600" style={{ flex: 1 }}>{view.date}</T>
      {children}
    </View>
    <T variant="title1" accessibilityRole="header" style={styles.title}>{view.title}</T>
    <Tap onPress={() => setSheet(true)} accessibilityLabel={weather ? `Local weather, ${view.description}` : view.description} style={styles.weather}>
      <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.canvas, opacity: 0.88, borderRadius: 22 }]} />
      <Icon color={colors.ink} size={18} />
      <T variant="subhead" weight="600" style={{ flexShrink: 1 }}>{view.description}</T>
    </Tap>
    {weather && <View style={{ marginBottom: -36, alignSelf: 'flex-start' }}>{credit}</View>}
    {sheet && <Modal animationType={moving ? 'slide' : 'none'} presentationStyle="pageSheet" onRequestClose={close} visible>
      <View style={{ flex: 1, backgroundColor: colors.canvas }}>
        <Sheet title="Local weather" onClose={close}>
          <T variant="title2">{view.description}</T>
          <T color="muted">{view.details}</T>
          {!!view.action && <Tap onPress={allow} style={styles.link}><T weight="600">{status === 'denied' ? 'Open Settings' : view.action}</T></Tap>}
          {status !== 'idle' && <Tap style={styles.link} onPress={disable}><T>Turn off local weather</T></Tap>}
          {credit}
        </Sheet>
      </View>
    </Modal>}
  </View>;
}

const styles = StyleSheet.create({
  hero: { paddingHorizontal: space.xl, paddingTop: space.sm, paddingBottom: 60, marginHorizontal: -space.xl, minHeight: 185 },
  top: { flexDirection: 'row', minHeight: 44, gap: space.sm, alignItems: 'center' },
  title: { marginTop: 2, marginBottom: space.md, letterSpacing: -0.85 },
  weather: { minHeight: 44, maxWidth: '100%', alignSelf: 'flex-start', gap: space.sm, flexDirection: 'row', alignItems: 'center', paddingHorizontal: space.md, paddingVertical: space.xs },
  link: { justifyContent: 'center', minHeight: 44 },
});
