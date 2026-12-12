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
      showToast("Places can only be bound to an owner computer.", "error");
      return;
    }
    Alert.alert(
      "Turn on Places?",
      `Botkins uses your phone's low-power region monitoring (not continuous GPS) to notify ${host.pairing?.name ?? "your computer"} when you enter or leave places you name. Coordinates stay on this phone.`,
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
                  subtitle={homeZone ? describeTimeZone(homeZone) : "Falls back to your computer's time zone"}
                  chevron
                  onPress={() => router.push({ pathname: "/settings/location-timezone", params: { field: "home" } })}
                />
                <Row
                  leading={<IconTile icon={Clock} color={brand.fern} />}
                  title="Work time zone"
                  subtitle={workZone ? describeTimeZone(workZone) : "Optional"}
                  chevron
                  onPress={() => router.push({ pathname: "/settings/location-timezone", params: { field: "work" } })}
                />
              </>
            ) : (
              <Row
                leading={<IconTile icon={Clock} color={brand.tide} />}
                title="Home and work time zones"
                subtitle="Update the app on your computer to configure home and work time zones."
              />
            )}
          </Group>
          <T variant="caption" color="muted" style={{ paddingHorizontal: space.md, paddingTop: space.xs }}>
            {phoneZone
              ? `This phone is in ${phoneZone}. Your messages use this phone's time zone first, then your home time zone.`
              : "Messages use your device's time zone first, then your home time zone."}
          </T>
        </View>
      )}

      <View>
        <Label>Places (geofences)</Label>
        {!owner && !enabled ? (
          <Group>
            <Row
              leading={<IconTile icon={MapPin} color={brand.tide} />}
              title="Places"
              subtitle={host.parts.meta?.you?.kind === "member" ? "Opt-in geofences are available to the computer's owner." : "Select an online owner computer to configure Places."}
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
                      ? `On · bound to ${boundPairing.name}`
                      : "On · low-power region monitoring"
                    : "Off by default"
                }
                toggled={enabled}
                disabled={busy || !loaded}
                onToggle={onToggleGeofences}
              />
              {boundMissing && (
                <Row
                  title="Bound computer is no longer paired"
                  subtitle="Turn Places off and back on to bind monitoring to this computer."
                />
              )}
              {permission === "denied" && (
                <Row
                  leading={<IconTile icon={SettingsIcon} color={brand.honey} />}
                  title="Background location is off"
                  subtitle="Allow Always location in Settings to detect arrivals and departures."
                  value="Open Settings"
                  chevron
                  onPress={() => void Linking.openSettings()}
                />
              )}
              {owner && !hasGeofencesCap && (
                <Row
                  title="Update your computer"
                  subtitle="Update the app on your computer so place transitions can trigger routines."
                />
              )}
            </Group>
            <T variant="caption" color="muted" style={{ paddingHorizontal: space.md, paddingTop: space.xs }}>
              Uses OS region monitoring, not continuous GPS, so battery impact stays minimal. Place coordinates and radii stay on this phone; only the place name and enter or exit event are sent to your bound computer.
            </T>
          </>
        )}
      </View>

      {owner && (
        <View>
          <Label>{`Named places · ${places.length} of ${MAX_GEOFENCE_PLACES}`}</Label>
          <Group>
            {places.length === 0 ? (
              <Row
                title="No places yet"
                subtitle="Name places like Home, Work, or Gym to trigger routines when you arrive or leave."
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
            <T variant="caption" color="muted" style={{ paddingHorizontal: space.md, paddingTop: space.xs }}>
              {`You reached the ${MAX_GEOFENCE_PLACES}-place OS monitoring limit. Delete a place to add another.`}
            </T>
          )}
        </View>
      )}
    </Page>
  );
}
