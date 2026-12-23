import { router } from "expo-router";
import { Clock, MapPin, Plus, Settings as SettingsIcon } from "lucide-react-native";
import { useCallback, useEffect, useState } from "react";
import { Alert, Linking, View } from "react-native";
import {
  getGeofencePermissionStatus,
  requestGeofencePermissions,
  syncPhoneGeofences,
} from "@/device/geofences";
import {
  GeofencePermissionState,
  MAX_GEOFENCE_PLACES,
  placeRowSubtitle,
} from "@/device/geofencesLogic";
import { useHostView } from "./useFleet";
import { settingsOnline, settingsTarget } from "./SettingsGate";
import { useGeofencePrefs } from "@/state/geofencePrefs";
import { describeTimeZone, detectClientTimeZone } from "@/state/timezones";
import { showToast, useApp } from "@/state/store";
import { Group, IconTile, Label, Page, Row, T, brand, space, useTheme } from "@/ui";

export default function LocationSettings() {
  const { colors } = useTheme();
  const targetHostId = useApp(settingsTarget) ?? "";
  const online = useApp(settingsOnline);
  const pairings = useApp((s) => s.pairings);
  const host = useHostView(targetHostId);
  const owner = online && !!host.pairing && !host.pairing.member && host.parts.meta?.you?.kind === "owner";
  const hasTimezonesCap = host.parts.meta?.capabilities.includes("timezones-v1");
  const hasGeofencesCap = host.parts.meta?.capabilities.includes("geofences-v1");
  const settings = host.parts.settings;

  const enabled = useGeofencePrefs((s) => s.enabled);
  const boundHostId = useGeofencePrefs((s) => s.boundHostId);
  const places = useGeofencePrefs((s) => s.places);
  const loaded = useGeofencePrefs((s) => s.loaded);
  const load = useGeofencePrefs((s) => s.load);
  const setEnabled = useGeofencePrefs((s) => s.setEnabled);

  const [permission, setPermission] = useState<GeofencePermissionState>("undetermined");
  const [busy, setBusy] = useState(false);

  const refreshPermission = useCallback(async () => {
    const status = await getGeofencePermissionStatus();
    setPermission(status);
  }, []);

  useEffect(() => {
    if (!loaded) void load();
    void refreshPermission();
  }, [loaded, load, refreshPermission]);

  const phoneZone = detectClientTimeZone();
  const homeZone = settings?.timezones?.home ?? null;
  const workZone = settings?.timezones?.work ?? null;
  const boundPairing = boundHostId ? pairings.find((p) => p.serverId === boundHostId) : undefined;
  const boundMissing = Boolean(enabled && boundHostId && !boundPairing);

  const enableGeofences = async () => {
    if (!owner || !targetHostId) {
      showToast("Connect to an owner computer before turning on Places.", "error");
      return;
    }
    setBusy(true);
    try {
      const result = await requestGeofencePermissions();
      setPermission(result.status);
      if (result.status !== "granted") {
        showToast("Allow Always location access to monitor places in the background.", "error");
        return;
      }
      const state = useApp.getState();
      if (settingsTarget(state) !== targetHostId || !settingsOnline(state) || state.parts.meta?.you?.kind !== "owner") {
        showToast("Reconnect to the selected owner computer to turn on Places.", "error");
        return;
      }
      const next = await setEnabled(true, targetHostId);
      await syncPhoneGeofences(next);
      showToast(
        next.places.some((p) => p.enabled)
          ? `Places monitoring is on for ${host.pairing?.name ?? "your computer"}`
          : "Places monitoring is on. Add a place below to begin.",
      );
    } catch {
      showToast("Couldn't turn on Places on this phone. Try again.", "error");
    } finally {
      setBusy(false);
    }
  };

  const onToggleGeofences = (want: boolean) => {
    if (busy) return;
    if (!want) {
      setBusy(true);
      void setEnabled(false, null)
        .then((next) => syncPhoneGeofences(next))
        .then(() => showToast("Places monitoring turned off"))
        .catch(() => showToast("Couldn't turn off Places on this phone. Try again.", "error"))
        .finally(() => setBusy(false));
      return;
    }
    if (!owner || !targetHostId) {
      showToast("Connect to a computer you own to use Places.", "error");
      return;
    }
    Alert.alert(
      "Turn on Places?",
      `Botkins uses your phone's low-power location, without constant GPS, to tell ${host.pairing?.name ?? "your computer"} when you arrive at or leave places you name. Where they are stays on this phone.`,
      [
        { text: "Cancel", style: "cancel" },
        { text: "Continue", onPress: () => void enableGeofences() },
      ],
    );
  };

  return (
    <Page title="Location">
      {owner && (
        <View>
          <Label>Time zones</Label>
          <Group>
            {hasTimezonesCap ? (
              <>
                <Row
                  leading={<IconTile icon={Clock} color={brand.tide} />}
                  title="Home time zone"
                  subtitle={homeZone ? describeTimeZone(homeZone) : "Same as your computer"}
                  chevron
                  onPress={() => router.push({ pathname: "/settings/location-timezone", params: { field: "home" } })}
                />
                <Row
                  leading={<IconTile icon={Clock} color={brand.fern} />}
                  title="Work time zone"
                  subtitle={workZone ? describeTimeZone(workZone) : "Not set"}
                  chevron
                  onPress={() => router.push({ pathname: "/settings/location-timezone", params: { field: "work" } })}
                />
              </>
            ) : (
              <Row
                leading={<IconTile icon={Clock} color={brand.tide} />}
                title="Home and work time zones"
                subtitle="Update the app on your computer to set them."
              />
            )}
          </Group>
          <T variant="footnote" color="muted" style={{ paddingHorizontal: space.md, paddingTop: space.xs }}>
            {phoneZone
              ? `This phone is in ${phoneZone.replace(/_/g, " ")}. Your messages use its time zone first, then your home one.`
              : "Your messages use this phone's time zone first, then your home one."}
          </T>
        </View>
      )}

      <View>
        <Label>Places</Label>
        {!owner && !enabled ? (
          <Group>
            <Row
              leading={<IconTile icon={MapPin} color={brand.tide} />}
              title="Places"
              subtitle={host.parts.meta?.you?.kind === "member" ? "The computer's owner can use Places." : "Connect to a computer you own to use Places."}
            />
          </Group>
        ) : (
          <>
            <Group>
              <Row
                leading={<IconTile icon={MapPin} color={brand.tide} />}
                title="Monitor places on this phone"
                subtitle={
                  enabled
                    ? boundPairing
                      ? `Tells ${boundPairing.name} when you arrive or leave`
                      : undefined
                    : "Can start a flow when you arrive or leave"
                }
                toggled={enabled}
                disabled={busy || !loaded}
                onToggle={onToggleGeofences}
              />
              {boundMissing && (
                <Row
                  title="The computer for your places isn't paired any more"
                  titleLines={2}
                  subtitle="Turn this off and on again to use the computer you have now."
                  subtitleLines={2}
                />
              )}
              {permission === "denied" && (
                <Row
                  leading={<IconTile icon={SettingsIcon} color={brand.honey} />}
                  title="Background location is off"
                  subtitle="Places needs Always location"
                  value="Open Settings"
                  chevron
                  onPress={() => void Linking.openSettings()}
                />
              )}
              {owner && !hasGeofencesCap && (
                <Row
                  title="Update your computer"
                  subtitle="Then a place can start a flow there."
                />
              )}
            </Group>
            <T variant="footnote" color="muted" style={{ paddingHorizontal: space.md, paddingTop: space.xs }}>
              Where a place is stays on this phone. Your computer hears only its name, and that you arrived or left. Your phone watches for this without constant GPS, so it uses little battery.
            </T>
          </>
        )}
      </View>

      {owner && (
        <View>
          <Label>{places.length ? `Your places · ${places.length} of ${MAX_GEOFENCE_PLACES}` : "Your places"}</Label>
          <Group>
            {places.length === 0 ? (
              <Row
                title="No places yet"
                subtitle="Home, work or the gym, for example"
              />
            ) : (
              places.map((place) => (
                <Row
                  key={place.id}
                  leading={<IconTile icon={MapPin} color={place.enabled ? brand.fern : colors.ink2} />}
                  title={place.label}
                  subtitle={placeRowSubtitle(place)}
                  chevron
                  onPress={() =>
                    router.push({ pathname: "/settings/location-place", params: { id: place.id } })
                  }
                />
              ))
            )}
            {places.length < MAX_GEOFENCE_PLACES && (
              <Row
                leading={<IconTile icon={Plus} color={brand.tide} />}
                title="Add place"
                chevron
                onPress={() =>
                  router.push({ pathname: "/settings/location-place", params: { id: "new" } })
                }
              />
            )}
          </Group>
          {places.length >= MAX_GEOFENCE_PLACES && (
            <T variant="footnote" color="muted" style={{ paddingHorizontal: space.md, paddingTop: space.xs }}>
              {`You reached the ${MAX_GEOFENCE_PLACES}-place OS monitoring limit. Delete a place to add another.`}
            </T>
          )}
        </View>
      )}
    </Page>
  );
}
