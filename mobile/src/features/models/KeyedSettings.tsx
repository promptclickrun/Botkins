// A provider set up with a key ("keyed-providers-v1": OpenRouter, Azure Foundry, an OpenAI
// endpoint), on its page: the key, then the settings the provider takes (an endpoint, a base URL,
// its API, an API version and a list of models). The same choices and words as the computer's card
// (desktop/src/ProviderKeyed.tsx); the plain logic is keyed.ts.
import { router } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { ExternalLink, KeyRound, Plus, Trash2, X } from "lucide-react-native";
import { useState } from "react";
import { Alert, StyleSheet, View } from "react-native";
import type { KeyedProvider, ProviderStatus } from "@/link/types";
import { refresh } from "@/state/hooks";
import { api, callHost } from "@/state/link";
import { useApp } from "@/state/store";
import { Button, Field, Group, haptic, IconButton, IconTile, Label, radius, Row, Segmented, space, T, Tap, useTheme } from "@/ui";
import { API_CHOICES, configFromForm, EFFORT_CHOICES, formChanged, formFromConfig, formProblems, hasProblems, type KeyedForm, keyedParts, keyedWords, keyPage, MODEL_API_CHOICES, type ModelRow, newRow } from "./keyed";


/** The key: add it, replace it or remove it. It is typed only in its sheet and never shown again. */
export function KeyedKey({ provider, keyed, sourceHostId }: { provider: ProviderStatus; keyed: KeyedProvider; sourceHostId: string | null }) {
  const { colors } = useTheme();
  const words = keyedWords(provider.id, keyed);
  const page = keyPage(keyed);
  const openSheet = () => router.push({ pathname: "/models/signin", params: { id: provider.id, mode: "key" } });
  const remove = () =>
    Alert.alert("Remove the " + words.keyName + " for " + provider.name + "?", "Bots that use " + provider.name + " models can't reply until you add a key again. Your chats and bots stay here.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Remove key",
        style: "destructive",
        onPress: async () => {
          try {
            if (sourceHostId) await callHost(sourceHostId, "signOut", provider.id);
            else await api.signOut(provider.id);
            haptic.success();
          } catch {
            Alert.alert("The key wasn't removed", "Check your connection and try again.");
          }
          await refresh("providers", sourceHostId);
        },
      },
    ]);
  return (
    <View>
      <Label>{words.keyLabel}</Label>
      <Group>
        {keyed.hasKey ? (
          <>
            <Row leading={<IconTile icon={KeyRound} color={colors.success} />} title="Saved on your computer" subtitle="It isn't shown again." />
            <Row leading={<IconTile icon={KeyRound} color={colors.accent} />} title="Replace key" chevron onPress={openSheet} />
            <Row leading={<IconTile icon={Trash2} color={colors.danger} />} title="Remove key" tone="danger" onPress={remove} />
          </>
        ) : (
          <Row leading={<IconTile icon={KeyRound} color={colors.accent} />} title={"Add your " + words.keyName} subtitle={words.keyHint} subtitleLines={2} chevron onPress={openSheet} />
        )}
        {!!page && <Row leading={<IconTile icon={ExternalLink} color={colors.ink2} />} title="Get a key" onPress={() => void WebBrowser.openBrowserAsync(page)} />}
      </Group>
    </View>
  );
}

/** The settings besides the key; Save sends them whole (providerConfigure) strictly to the recorded `sourceHostId` that supplied this form. */
export function KeyedSettings({ provider, keyed, sourceHostId }: { provider: ProviderStatus; keyed: KeyedProvider; sourceHostId?: string | null }) {
  const { colors } = useTheme();
  const unified = useApp((s) => s.unified);
  // Always save to the exact host recorded alongside the loaded provider list (never re-reading mutable settingsHost pref).
  const boundHostId = sourceHostId ?? null;
  const parts = keyedParts(keyed);
  const words = keyedWords(provider.id, keyed);
  const [form, setForm] = useState<KeyedForm>(() => formFromConfig(keyed.config));
  // Problems show once the person tries to save, then follow each change.
  const [tried, setTried] = useState(false);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string>();
  const problems = formProblems(provider.id, keyed, form);
  const shown = tried ? problems : {};
  const changed = formChanged(keyed, form);
  const set = (next: Partial<KeyedForm>) => setForm((f) => ({ ...f, ...next }));
  const setRow = (row: string, next: Partial<ModelRow>) => set({ models: form.models.map((r) => (r.row === row ? { ...r, ...next } : r)) });
  const toggleEffort = (row: ModelRow, level: string) => {
    const has = row.efforts.includes(level);
    const next = has ? row.efforts.filter((e) => e !== level) : EFFORT_CHOICES.filter((e) => e === level || row.efforts.includes(e));
    setRow(row.row, { efforts: next });
  };

  const save = async () => {
    setTried(true);
    if (hasProblems(problems)) {
      haptic.warn();
      return;
    }
    setSaving(true);
    setProblem(undefined);
    try {
      const payload = configFromForm(keyed, form);
      if (unified) {
        if (!boundHostId) throw new Error("Computer changed while loading. Reopen this page and try again.");
        await callHost(boundHostId, "providerConfigure", provider.id, payload);
        haptic.success();
        await refresh("providers", boundHostId);
      } else {
        await api.providerConfigure(provider.id, payload);
        haptic.success();
        await refresh("providers");
      }
    } catch {
      haptic.warn();
      setProblem("The settings weren't saved. Check the provider settings and try again.");
    } finally {
      setSaving(false);
    }
  };

  const url = { autoCapitalize: "none", autoCorrect: false, autoComplete: "off", keyboardType: "url" } as const;
  return (
    <View style={{ gap: space.lg }}>
      <View>
        <Label>Settings</Label>
        <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.line }]}>
          {parts.name && <Field label={words.name.label} placeholder={words.name.placeholder} value={form.name} onChangeText={(name) => set({ name })} error={shown.name} autoCorrect={false} />}
          {parts.endpoint && <Field label={words.endpoint.label} placeholder={words.endpoint.placeholder} value={form.endpoint} onChangeText={(endpoint) => set({ endpoint })} error={shown.endpoint} {...url} />}
          {parts.baseUrl && <Field label={words.baseUrl.label} placeholder={words.baseUrl.placeholder} value={form.baseUrl} onChangeText={(baseUrl) => set({ baseUrl })} error={shown.baseUrl} {...url} />}
          {parts.api && (
            <View style={{ gap: 6 }}>
              <T variant="label" color="muted" style={{ paddingHorizontal: space.xs }}>
                {words.api.label}
              </T>
              <Segmented options={API_CHOICES} value={form.api} onChange={(value) => set({ api: value })} />
            </View>
          )}
          {parts.apiVersion && (
            <Field label={words.apiVersion.label} placeholder={words.apiVersion.placeholder} value={form.apiVersion} onChangeText={(apiVersion) => set({ apiVersion })} error={shown.apiVersion} autoCapitalize="none" autoCorrect={false} autoComplete="off" />
          )}
        </View>
      </View>

      {parts.models && (
        <View>
          <Label>{words.models.label}</Label>
          <T variant="footnote" color="muted" style={{ paddingHorizontal: space.lg, marginBottom: space.sm }}>
            {words.models.hint}
          </T>
          <View style={{ gap: space.md }}>
            {form.models.map((r, i) => (
              <View key={r.row} style={[styles.card, { backgroundColor: colors.surface, borderColor: shown.models?.[r.row] ? colors.danger : colors.line }]}>
                <View style={{ flexDirection: "row", alignItems: "center" }}>
                  <T variant="subhead" weight="600" style={{ flex: 1 }} numberOfLines={1}>
                    {r.name.trim() || r.id.trim() || "Model " + (i + 1)}
                  </T>
                  <IconButton icon={X} label={"Remove " + (r.id.trim() || "model " + (i + 1))} size={44} color={colors.muted} onPress={() => set({ models: form.models.filter((x) => x.row !== r.row) })} />
                </View>
                <Field
                  label={words.models.id}
                  placeholder={words.models.idPlaceholder}
                  value={r.id}
                  onChangeText={(id) => setRow(r.row, { id })}
                  error={shown.models?.[r.row]}
                  autoCapitalize="none"
                  autoCorrect={false}
                  autoComplete="off"
                  autoFocus={!r.id && !r.name && i > 0 && i === form.models.length - 1}
                />
                <Field label={words.models.name} placeholder={words.models.namePlaceholder} value={r.name} onChangeText={(name) => setRow(r.row, { name })} autoCorrect={false} />
                {parts.modelApi && r.api !== "realtime" && (
                  <View style={{ gap: 6 }}>
                    <T variant="label" color="muted" style={{ paddingHorizontal: space.xs }}>
                      API
                    </T>
                    <Segmented options={MODEL_API_CHOICES} value={r.api} onChange={(value) => setRow(r.row, { api: value })} />
                  </View>
                )}
                {keyed.realtime && r.api !== "decisions" && (
                  <Row title="Realtime API" subtitle="For models that accept screen updates and return commands." subtitleLines={0}
                    value={r.api === "realtime" ? "On" : "Off"} onPress={() => setRow(r.row, {api: r.api === "realtime" ? "completions" : "realtime"})} />
                )}
                {r.api !== "decisions" && r.api !== "realtime" && (
                  <View style={{ gap: 6 }}>
                    <T variant="label" color="muted" style={{ paddingHorizontal: space.xs }}>
                      {words.models.reasoning}
                    </T>
                    <View style={styles.efforts}>
                      {EFFORT_CHOICES.map((level) => {
                        const active = r.efforts.includes(level);
                        return (
                          <Tap
                            key={level}
                            onPress={() => toggleEffort(r, level)}
                            accessibilityRole="button"
                            accessibilityState={{ selected: active }}
                            style={[
                              styles.effortChip,
                              {
                                borderColor: active ? colors.accent : colors.line,
                                backgroundColor: active ? colors.accentSoft : colors.canvas,
                              },
                            ]}
                          >
                            <T variant="footnote" weight={active ? "600" : "400"} color={active ? "accent" : "muted"}>
                              {level}
                            </T>
                          </Tap>
                        );
                      })}
                    </View>
                  </View>
                )}
              </View>
            ))}
            <Button title={words.models.add} icon={Plus} variant="secondary" wide onPress={() => set({ models: [...form.models, newRow()] })} />
          </View>
        </View>
      )}

      {!!problem && (
        <T variant="footnote" color="danger" accessibilityLiveRegion="polite">
          {problem}
        </T>
      )}
      {tried && hasProblems(problems) && (
        <T variant="footnote" color="danger" accessibilityLiveRegion="polite">
          Fix what's marked, then save again.
        </T>
      )}
      <Button title="Save" size="lg" wide loading={saving} disabled={!changed} onPress={() => void save()} />
    </View>
  );
}

const styles = StyleSheet.create({
  card: { gap: space.md, padding: space.lg, borderRadius: radius.lg, borderWidth: StyleSheet.hairlineWidth },
  efforts: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  effortChip: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: 999, borderWidth: StyleSheet.hairlineWidth },
});
