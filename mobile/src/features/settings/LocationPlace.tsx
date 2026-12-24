import { router, useLocalSearchParams } from "expo-router";
import { Crosshair, Trash2 } from "lucide-react-native";
import { useEffect, useRef, useState } from "react";
import { Alert, Switch, View } from "react-native";
import { readOneShotCoordinates, syncPhoneGeofences } from "@/device/geofences";
import {
  DEFAULT_GEOFENCE_RADIUS_M,
  MAX_GEOFENCE_RADIUS_M,
  MIN_GEOFENCE_RADIUS_M,
  PLACE_PRESETS,
  RADIUS_PRESETS,
} from "@/device/geofencesLogic";
import { useGeofencePrefs } from "@/state/geofencePrefs";
import { showToast } from "@/state/store";
import { Button, Chip, Field, Group, IconTile, Label, Page, Row, T, brand, space, switchColors, useTheme } from "@/ui";

export default function LocationPlaceEditor() {
  const { colors } = useTheme();
  const { id } = useLocalSearchParams<{ id?: string }>();
  const isNew = !id || id === "new";

  const places = useGeofencePrefs((s) => s.places);
  const loaded = useGeofencePrefs((s) => s.loaded);
  const load = useGeofencePrefs((s) => s.load);
  const savePlace = useGeofencePrefs((s) => s.savePlace);
  const deletePlace = useGeofencePrefs((s) => s.deletePlace);

  const existing = isNew ? undefined : places.find((p) => p.id === id);

  const [label, setLabel] = useState(existing?.label ?? "");
  const [latitude, setLatitude] = useState(existing ? String(existing.latitude) : "");
  const [longitude, setLongitude] = useState(existing ? String(existing.longitude) : "");
  const [radius, setRadius] = useState(String(existing?.radius ?? DEFAULT_GEOFENCE_RADIUS_M));
  const [notifyOnEnter, setNotifyOnEnter] = useState(existing?.notifyOnEnter ?? true);
  const [notifyOnExit, setNotifyOnExit] = useState(existing?.notifyOnExit ?? true);
  const [enabled, setEnabled] = useState(existing?.enabled ?? true);
  const [locating, setLocating] = useState(false);
  const [saving, setSaving] = useState(false);
  const hydratedIdRef = useRef<string | null>(existing?.id ?? null);

  useEffect(() => {
    if (!loaded) void load();
  }, [loaded, load]);

  useEffect(() => {
    if (existing && hydratedIdRef.current !== existing.id) {
      hydratedIdRef.current = existing.id;
      setLabel(existing.label);
      setLatitude(String(existing.latitude));
      setLongitude(String(existing.longitude));
      setRadius(String(existing.radius));
      setNotifyOnEnter(existing.notifyOnEnter);
      setNotifyOnExit(existing.notifyOnExit);
      setEnabled(existing.enabled);
    }
  }, [existing]);

  const fillCurrentLocation = async () => {
    if (locating) return;
    setLocating(true);
    try {
      const coords = await readOneShotCoordinates();
      setLatitude(String(coords.latitude));
      setLongitude(String(coords.longitude));
      showToast("Filled in where you are");
    } catch (error) {
      showToast(error instanceof Error ? error.message : "Couldn't read your current location.", "error");
    } finally {
      setLocating(false);
    }
  };

  const onSave = async () => {
    if (saving) return;
    setSaving(true);
    try {
      const result = await savePlace({
        id: existing?.id,
        label,
        latitude,
        longitude,
        radius,
        notifyOnEnter,
        notifyOnExit,
        enabled,
      });
      if (!result.ok) {
        showToast(result.error, "error");
        return;
      }
      await syncPhoneGeofences(result.state);
      showToast(existing ? "Place saved" : "Place added");
      router.back();
    } finally {
      setSaving(false);
    }
  };

  const onDelete = () => {
    if (!existing) return;
    Alert.alert(
      `Delete "${existing.label}"?`,
      "It is removed from this phone, and nothing starts when you arrive or leave.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Delete",
          style: "destructive",
          onPress: () => {
            void deletePlace(existing.id)
              .then((next) => syncPhoneGeofences(next))
              .then(() => {
                showToast("Place deleted");
                router.back();
              });
          },
        },
      ],
    );
  };

  return (
    <Page title={existing ? existing.label : "New place"} keyboard>
      <View>
        <Label>Name</Label>
        {isNew && (
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm, marginBottom: space.sm }}>
            {PLACE_PRESETS.map((preset) => (
              <Chip
                key={preset}
                label={preset}
                selected={label.trim().toLowerCase() === preset.toLowerCase()}
                onPress={() => setLabel(preset)}
              />
            ))}
          </View>
        )}
        <Field
          value={label}
          onChangeText={setLabel}
          placeholder="Home, Work, or Gym"
          autoCapitalize="words"
          accessibilityLabel="Place name"
        />
      </View>

      <View>
        <Label>Where it is</Label>
        <Group>
          <Row
            leading={<IconTile icon={Crosshair} color={brand.tide} />}
            title={locating ? "Reading current location…" : "Use current location"}
            onPress={() => void fillCurrentLocation()}
          />
        </Group>
        <View style={{ flexDirection: "row", gap: space.sm, marginTop: space.sm }}>
          <View style={{ flex: 1 }}>
            <Field
              label="Latitude"
              value={latitude}
              onChangeText={setLatitude}
              placeholder="37.7749"
              keyboardType="numbers-and-punctuation"
            />
          </View>
          <View style={{ flex: 1 }}>
            <Field
              label="Longitude"
              value={longitude}
              onChangeText={setLongitude}
              placeholder="-122.4194"
              keyboardType="numbers-and-punctuation"
            />
          </View>
        </View>
        <T variant="footnote" color="muted" style={{ paddingHorizontal: space.md, paddingTop: space.xs }}>
          This stays on this phone. Your computer and bots never get it.
        </T>
      </View>

      <View>
        <Label>{`Radius (${MIN_GEOFENCE_RADIUS_M} to ${MAX_GEOFENCE_RADIUS_M} m)`}</Label>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm, marginBottom: space.sm }}>
          {RADIUS_PRESETS.map((preset) => (
            <Chip
              key={preset}
              label={`${preset} m`}
              selected={Number(radius) === preset}
              onPress={() => setRadius(String(preset))}
            />
          ))}
        </View>
        <Field
          value={radius}
          onChangeText={setRadius}
          placeholder={String(DEFAULT_GEOFENCE_RADIUS_M)}
          keyboardType="number-pad"
          accessibilityLabel="Radius in meters"
        />
      </View>

      <View>
        <Label>Tell my computer</Label>
        <Group>
          <Row
            title="When I arrive"
            trailing={
              <Switch
                value={notifyOnEnter}
                onValueChange={setNotifyOnEnter}
                {...switchColors(colors, notifyOnEnter)}
                accessibilityLabel="When I arrive"
              />
            }
          />
          <Row
            title="When I leave"
            trailing={
              <Switch
                value={notifyOnExit}
                onValueChange={setNotifyOnExit}
                {...switchColors(colors, notifyOnExit)}
                accessibilityLabel="When I leave"
              />
            }
          />
          <Row
            title="Active"
            subtitle={enabled ? "Included when Places monitoring is on" : "Paused"}
            trailing={
              <Switch
                value={enabled}
                onValueChange={setEnabled}
                {...switchColors(colors, enabled)}
                accessibilityLabel="Place active"
              />
            }
          />
        </Group>
      </View>

      <Button title={saving ? "Saving…" : "Save place"} disabled={saving} onPress={() => void onSave()} />

      {existing && (
        <Group>
          <Row
            leading={<IconTile icon={Trash2} color={colors.danger} />}
            title="Delete place"
            tone="danger"
            onPress={onDelete}
          />
        </Group>
      )}
    </Page>
  );
}
