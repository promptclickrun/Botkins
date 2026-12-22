import { useIsFocused } from 'expo-router';
import { LinearGradient } from 'expo-linear-gradient';
import { ChevronLeft, Cloud, CloudFog, CloudLightning, CloudRain, CloudSnow, CloudSun, type LucideIcon, MapPin, Moon, RefreshCw, Sun, TriangleAlert } from 'lucide-react-native';
import { type ComponentRef, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Linking, Modal, StyleSheet, View, useWindowDimensions } from 'react-native';
import { usePart } from '@/state/hooks';
import { useProfile } from '@/state/profile';
import { useApp } from '@/state/store';
import { useAppActive } from '@/state/useAppActive';
import { leaveFacePage } from '@/features/face/navigation';
import { Button, Group, IconButton, Sheet, T, Tap, brand, radius, space, useTheme } from '@/ui';
import { useMotion } from '@/ui/useMotion';
import { inboxClock, inboxHeader } from '../../../../desktop/src/shared/inboxSky';
import { weatherCredit } from '../../../../desktop/src/shared/inboxWeather';
import { weekView } from '../../../../desktop/src/shared/inboxWeek';
import { useInboxWeather } from './useInboxWeather';
import { InboxCoast } from './InboxCoast';

const icons: Record<string, LucideIcon> = {
  sun: Sun, partly: CloudSun, cloud: Cloud, fog: CloudFog, rain: CloudRain, snow: CloudSnow, storm: CloudLightning,
};

function ForecastDays({ days }: Pick<NonNullable<ReturnType<typeof weekView>>, 'days'>) {
  const { colors, control, dark, type } = useTheme();
  const { width, fontScale } = useWindowDimensions();
  const em = type.callout.fontSize * Math.min(fontScale, 1.35);
  const numberWidth = em * 2.6;
  // Move the range onto its own line before the text columns squeeze the bar away.
  const stacked = width - 2 * (space.xl + space.lg) < em * 6 + 2 * numberWidth + 78;
  return <Group>{days.map(day => {
    const Icon = day.icon && icons[day.icon];
    const color = day.icon === 'sun' || day.icon === 'partly' ? colors.warning :
      day.icon === 'cloud' || day.icon === 'fog' ? colors.muted : colors.info;
    return <View key={day.key} accessible accessibilityRole="text" accessibilityLabel={day.description}
      style={[styles.day, { minHeight: control.row }, (!stacked || !day.available) && styles.inline]}>
      <View style={[styles.inline, { justifyContent: 'space-between' }]}>
        <T variant="callout" weight="600" style={!stacked && { width: 3.4 * em }}>{day.label}</T>
        {day.available && <View style={stacked ? [styles.inline, { gap: space.sm }] : { alignItems: 'center', width: 2.6 * em }}>
          {Icon && <Icon size={Math.max(20, em)} color={color} strokeWidth={2.2} />}
          {!!day.chance && <T variant="caption" color="info" style={styles.numeric}>{day.chance}</T>}
        </View>}
      </View>
      {!day.available ? <T variant="subhead" color="muted" style={{ flexShrink: 1 }}>Not available</T> :
        <View style={[styles.inline, { gap: space.sm }, !stacked && { flex: 1 }]}>
          <T variant="callout" color="muted" numberOfLines={1} adjustsFontSizeToFit
            style={[styles.numeric, { width: numberWidth, textAlign: 'right' }]}>{day.low}</T>
          <View style={[styles.track, { backgroundColor: colors.line }]}>
            <LinearGradient colors={[colors.info, dark ? colors.success : brand.tide, dark ? colors.warning : brand.clay]}
              start={{ x: 0, y: 0 }} end={{ x: 1, y: 0 }}
              style={[styles.bar, { left: `${day.start * 100}%`, right: `${(1 - day.end) * 100}%` }]} />
            {day.current !== null && <View style={[styles.current, { left: `${day.current * 100}%`, borderColor: dark ? colors.canvas : colors.muted }]} />}
          </View>
          <T variant="callout" weight="600" numberOfLines={1} adjustsFontSizeToFit
            style={[styles.numeric, { width: numberWidth }]}>{day.high}</T>
        </View>}
    </View>;
  })}</Group>;
}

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
  const { colors, type } = useTheme();
  const focused = useIsFocused();
  const active = useAppActive(focused);
  const showing = active && viewport.visible;
  const [sheet, setSheet] = useState<'forecast' | 'alerts' | null>(null);
  const moving = useMotion(showing);
  const you = usePart('meta')?.you;
  const name = useProfile(s => s.session?.name);
  const zone = usePart('settings')?.timezones?.home;
  const demo = useApp(state => state.hostedDemo);
  const { weather, status, alerts, enable, disable, refresh, refreshing = false, refreshLimited = false } = useInboxWeather(active && !demo, viewport.visible || !!sheet);
  const [now, setNow] = useState(inboxClock);
  useEffect(() => {
    if (!showing) return;
    const tick = () => setNow(inboxClock());
    tick();
    const timer = setInterval(tick, 30000);
    return () => clearInterval(timer);
  }, [showing]);
  const person = you?.kind === 'member' ? you.name : name;
  const view = useMemo(() => inboxHeader(now, zone, person, weather, status, alerts), [now, zone, person, weather, status, alerts]);
  const week = useMemo(() => sheet === 'forecast' ? weekView(weather, now) : null, [sheet, weather, now]);
  const stamp = week && `${status === 'stale' ? 'Last known' : 'As of'} ${week.updated}`;
  const credit = weatherCredit(weather);
  const { frame } = view;
  const Icon = !weather ? MapPin : frame.storm ? CloudLightning : frame.snow ? CloudSnow : frame.rain ? CloudRain :
    frame.cloud > 0.5 || frame.fog ? Cloud : frame.daylight < 0.5 ? Moon : Sun;
  const close = () => setSheet(null);
  const allow = () => {
    if (status === 'denied') void Linking.openSettings().catch(() => Alert.alert("Couldn't open Settings."));
    else enable();
  };
  const turnOff = () => Alert.alert('Turn off location?', 'Inbox weather and bots will lose access to this device’s location.', [
    { text: 'Cancel', style: 'cancel' }, { text: 'Turn off', style: 'destructive', onPress: disable },
  ]);
  return <View ref={viewport.ref} collapsable={false} onLayout={viewport.measure} style={styles.hero}>
    <View pointerEvents="none" importantForAccessibility="no-hide-descendants" accessibilityElementsHidden style={StyleSheet.absoluteFill}>
      <InboxCoast frame={frame} active={moving && !sheet} />
      <LinearGradient colors={[colors.canvas, colors.canvas, 'transparent']} locations={[0, 0.37, 0.91]}
        start={{ x: 0.13, y: 0 }} end={{ x: 0.86, y: 0.78 }} style={[StyleSheet.absoluteFill, { opacity: 0.85 }]} />
    </View>
    <View style={styles.top}>
      <IconButton icon={ChevronLeft} label="Back" variant="soft" size={48} onPress={leaveFacePage} />
      <T variant="subhead" weight="600" style={{ flex: 1 }}>{view.date}</T>
      {children}
    </View>
    <T variant="title1" accessibilityRole="header" style={styles.title}>{view.title}</T>
    {!demo && <View style={[styles.weatherRow, !!view.warning && styles.besideTower]}>
      <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.canvas, opacity: 0.88, borderRadius: 22 }]} />
      <Tap onPress={() => setSheet('forecast')} hitSlop={0} sink={moving ? undefined : 1} style={[styles.weather, { flexShrink: 1 }]}
        accessibilityLabel={weather ? `Local weather, ${view.description}` : view.description} accessibilityHint="Opens the 7-day forecast and location controls">
        <Icon color={colors.ink} size={18} />
        <T variant="subhead" weight="600" style={{ flexShrink: 1 }}>{view.description}</T>
      </Tap>
      {weather && <>
        <View style={{ width: StyleSheet.hairlineWidth, height: 18, backgroundColor: colors.line }} />
        <Tap onPress={refresh} disabled={refreshing || refreshLimited} accessibilityLabel="Refresh weather"
          accessibilityHint={refreshLimited ? "Weather service busy. Try again later." : undefined}
          accessibilityState={{ busy: refreshing, disabled: refreshing || refreshLimited }}
          style={styles.refresh} hitSlop={0} sink={1}>
          {refreshing && moving ? <ActivityIndicator size="small" color={colors.ink} /> : <RefreshCw size={16} color={colors.ink} strokeWidth={2.2} />}
        </Tap>
      </>}
    </View>}
    {!demo && view.warning && <Tap onPress={() => setSheet('alerts')} style={[styles.weather, styles.besideTower, styles.warning]}
      sink={moving ? undefined : 1} accessibilityLabel={view.warning} accessibilityHint="Opens local weather alerts">
      <TriangleAlert size={18} color="#251805" />
      <T variant="subhead" weight="600" color="#251805" style={{ flexShrink: 1 }}>{view.warning}</T>
    </Tap>}
    {sheet && <Modal animationType={moving ? 'slide' : 'none'} presentationStyle="pageSheet" allowSwipeDismissal onRequestClose={close} visible>
      <View style={{ flex: 1, backgroundColor: colors.canvas }}>
        {sheet === 'alerts' ? <Sheet title="Weather alerts" onClose={close} contentStyle={{ gap: space.md }}>
          {!view.warnings.length && <T>Alerts are no longer available. Check the National Weather Service for updates.</T>}
          {view.warnings.map(alert => <View key={alert.id} style={{ gap: space.sm, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: colors.line, paddingBottom: space.lg }}>
            <T variant="title3" weight="600" color="warning">{alert.event}</T>
            <T weight="600">Until {alert.until}</T>
            <T color="muted">{alert.area}</T>
            {!!alert.instruction && <T weight="600" selectable>{alert.instruction}</T>}
            <T selectable>{alert.description}</T>
          </View>)}
          <Tap style={styles.link} accessibilityRole="link" onPress={() => void Linking.openURL('https://www.weather.gov/').catch(() => Alert.alert("Couldn't open the weather source."))}>
            <T center color="muted" variant="subhead" style={{ textDecorationLine: 'underline' }}>National Weather Service</T>
          </Tap>
        </Sheet> : <Sheet title="7-day forecast" onClose={close} contentStyle={{ gap: space.md }}>
          <View style={styles.conditions} accessible accessibilityRole="text"
            accessibilityLabel={week ? [stamp, week.temperature, week.condition, week.range].filter(Boolean).join(', ') : view.description}>
            <InboxCoast frame={frame} active={false} />
            <LinearGradient colors={['rgba(8,22,40,0.8)', 'rgba(8,22,40,0.62)', 'rgba(8,22,40,0.08)']}
              locations={[0, 0.65, 1]} start={{ x: 0, y: 0 }} end={{ x: 1, y: 0 }} style={StyleSheet.absoluteFill} />
            <View style={{ maxWidth: '65%' }}>
              {week ? <>
                <T variant="footnote" color="white" weight="500">{stamp}</T>
                <T color="white" numberOfLines={1} adjustsFontSizeToFit style={{ fontSize: type.display.fontSize * 1.85,
                  lineHeight: type.display.fontSize * 2.15, fontWeight: '300', letterSpacing: -1.5 }}>{week.temperature}</T>
                {!!week.condition && <T variant="title3" weight="600" color="white">{week.condition}</T>}
                {!!week.range && <T variant="subhead" color="white" style={styles.numeric}>{week.range}</T>}
              </> : <T variant="title2" color="white">{view.description}</T>}
            </View>
          </View>
          {!week ? <T color="muted" variant="subhead">{view.details}</T> : week.days.length ? <ForecastDays days={week.days} /> :
            <T color="muted" center variant="subhead">Daily forecast unavailable</T>}
          {!week && <T variant="footnote" color="muted">Allowing location here also lets bots use this device’s location while Botkins is open.</T>}
          {!!view.action && <Button wide wrapLabel onPress={allow}
            title={status === 'denied' ? 'Open Settings' : status === 'idle' ? 'Allow location' : view.action} />}
          <View>
            {status !== 'idle' && <Tap style={styles.link} sink={1} onPress={turnOff}><T center variant="subhead" weight="600">Turn off location</T></Tap>}
            {week && <Tap style={styles.link} sink={1} accessibilityRole="link" accessibilityLabel={credit.label}
              onPress={() => void Linking.openURL(credit.url).catch(() => Alert.alert("Couldn't open the weather source."))}>
              <T center variant="caption" weight="400" color="muted" numberOfLines={1} adjustsFontSizeToFit style={{ textDecorationLine: 'underline' }}>{credit.short}</T>
            </Tap>}
          </View>
        </Sheet>}
      </View>
    </Modal>}
  </View>;
}

const styles = StyleSheet.create({
  hero: { paddingHorizontal: space.xl, paddingTop: 0, paddingBottom: 60, marginHorizontal: -space.xl, minHeight: 185 },
  top: { flexDirection: 'row', marginLeft: -space.sm, minHeight: 50, gap: space.sm, alignItems: 'center' },
  title: { marginTop: 2, marginBottom: space.md, letterSpacing: -0.85 },
  warning: { marginTop: space.xs, borderRadius: 22, backgroundColor: '#ffcf72' },
  besideTower: { maxWidth: '80%' },
  weatherRow: { maxWidth: '100%', alignSelf: 'flex-start', flexDirection: 'row', alignItems: 'center' },
  refresh: { minWidth: 44, minHeight: 44, justifyContent: 'center', alignItems: 'center' },
  weather: { minHeight: 44, maxWidth: '100%', alignSelf: 'flex-start', gap: space.sm, flexDirection: 'row', alignItems: 'center', paddingHorizontal: space.md, paddingVertical: space.xs },
  conditions: { minHeight: 164, justifyContent: 'center', overflow: 'hidden', borderRadius: radius.lg, borderCurve: 'continuous', paddingHorizontal: space.xl, paddingVertical: space.lg },
  day: { paddingHorizontal: space.lg, paddingVertical: space.sm, justifyContent: 'space-between', gap: space.xs },
  inline: { flexDirection: 'row', alignItems: 'center' },
  track: { flex: 1, height: 5, borderRadius: 3 },
  // Round caps leave even a single-temperature day visible at its exact position.
  bar: { position: 'absolute', height: 5, marginHorizontal: -2.5, borderRadius: 3 },
  current: { position: 'absolute', width: 10, height: 10, borderRadius: 5, top: -2.5, marginLeft: -5, backgroundColor: 'white', borderWidth: 1.5 },
  numeric: { fontVariant: ['tabular-nums'] },
  link: { justifyContent: 'center', minHeight: 44 },
});
