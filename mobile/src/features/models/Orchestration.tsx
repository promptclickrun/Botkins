// Model defaults › Orchestration rules ("orchestration-rules-v1") on the phone: the same list, editor and
// computer preview as the computer's Settings › All defaults. The words and checks are shared
// (desktop/src/shared/orchestrationRules.ts). Choices open as menus, so they fit a phone's width.
import { router, useLocalSearchParams } from "expo-router";
import { Plus } from "lucide-react-native";
import { useEffect, useMemo, useState } from "react";
import { Alert, Switch, View } from "react-native";
import { useBots, useCapability, useMember, useModels, useOnline, useSettings } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { ChoiceMenu } from "@/features/settings/Chat";
import { Button, Chip, EmptyState, Field, Group, IconTile, Label, Page, Row, T, space, switchColors, useTheme } from "@/ui";
import {
  canDelegate, cleanRule, editorProblem, effortOptions, effortWord, matchedModels, newRuleId, ORCHESTRATION_RULES_CAP, previewLine, removeRule, ROLE_LABELS, RULE_ROLES,
  ruleAuthor, rulePreference, ruleScope, rulesProblem, upsertRule,
  type OrchestrationRule, type RuleRole,
} from "../../../../desktop/src/shared/orchestrationRules";

const FOOTER = "Subagents, teammate asks, tasks and pipeline stages follow these for every bot and provider. The main chat doesn't.";

function useRulesAccess() {
  const supported = useCapability(ORCHESTRATION_RULES_CAP);
  const member = useMember();
  const settings = useSettings();
  return { supported, owner: !member, rules: settings?.orchestrationRules ?? [] };
}

/** The list. */
export default function OrchestrationRules() {
  const { colors } = useTheme();
  const { supported, owner, rules } = useRulesAccess();
  const models = useModels() ?? [];
  const bots = useBots();
  const online = useOnline();
  const names = { models, bots };
  if (!owner) return <Page title="Orchestration rules"><EmptyState title="The computer's owner sets these" /></Page>;
  if (!supported) return <Page title="Orchestration rules"><EmptyState title="Update the app on your computer" text="Update your computer to do this from here." /></Page>;
  return (
    <Page title="Orchestration rules">
      <View>
        <Group>
          {!rules.length && <Row title="No rules yet" subtitle="Delegated work follows the model defaults." subtitleLines={0} />}
          {rules.map((rule) => (
            <Row
              key={rule.id}
              title={ruleScope(rule, names)}
              titleLines={0}
              subtitle={[...rulePreference(rule, names), rule.enabled === false ? "Off" : "", ruleAuthor(rule) ?? ""].filter(Boolean).join(" · ")}
              subtitleLines={0}
              chevron
              onPress={() => router.push({ pathname: "/models/orchestration-rule", params: { id: rule.id } })}
            />
          ))}
          <Row
            leading={<IconTile icon={Plus} color={colors.accent} />}
            title="Add rule"
            tone="accent"
            disabled={!online}
            onPress={() => router.push({ pathname: "/models/orchestration-rule", params: { id: "new" } })}
          />
        </Group>
        <T variant="footnote" color="muted" style={{ paddingHorizontal: space.lg, paddingTop: space.xs }}>{FOOTER}</T>
      </View>
    </Page>
  );
}

type Target = "any" | "model" | "family";

/** One rule: new (`id` "new") or saved. */
export function OrchestrationRuleEditor() {
  const { colors } = useTheme();
  const { id } = useLocalSearchParams<{ id?: string }>();
  const { supported, owner, rules } = useRulesAccess();
  const models = useModels() ?? [];
  const bots = useBots();
  const online = useOnline();
  const saved = rules.find((rule) => rule.id === id);
  const [draft, setDraft] = useState<Partial<OrchestrationRule> & { id: string }>(() => saved ?? { id: newRuleId() });
  const [target, setTarget] = useState<Target>(saved?.model ? "model" : saved?.family ? "family" : "any");
  const [saving, setSaving] = useState(false);
  const [preview, setPreview] = useState<string>();
  const names = { models, bots };
  const set = (patch: Partial<OrchestrationRule>) => setDraft((d) => ({ ...d, ...patch }));
  const rule = cleanRule({ ...draft, model: target === "model" ? draft.model : undefined, family: target === "family" ? draft.family : undefined });
  const next = upsertRule(rules, rule);
  const problem = editorProblem(target, rule) ?? rulesProblem(next);
  const levels = effortOptions(rule, models);
  const allowed = draft.allowedEfforts ?? [];
  const providers = useMemo(() => [...new Map(models.filter((m) => m.provider).map((m) => [m.provider!, m.providerName ?? m.provider!])).entries()], [models]);
  const targetModels = models.filter((m) => canDelegate(m) && (!draft.provider || m.provider === draft.provider));
  const sample = rule.model ?? (rule.family ? matchedModels({ family: rule.family }, targetModels)[0]?.id : undefined);
  const key = JSON.stringify(next);
  useEffect(() => {
    setPreview(undefined);
    if (problem || !online || !owner || !supported) return;
    let live = true;
    const t = setTimeout(() => {
      api.previewOrchestration({ rules: next, botId: rule.botId, role: rule.role, workType: rule.workType, provider: rule.provider, model: sample })
        .then((p) => live && setPreview(previewLine(p, names)), (e: unknown) => live && setPreview(e instanceof Error ? e.message : "Couldn't preview this rule."));
    }, 300);
    return () => { live = false; clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, sample, online, owner, supported, problem]);

  if (!owner || !supported) return <Page title="Orchestration rules"><EmptyState title={owner ? "Update the app on your computer" : "The computer's owner sets these"} /></Page>;

  const save = async (list: OrchestrationRule[], done: string) => {
    if (saving) return;
    setSaving(true);
    try {
      // attempt() shows the computer's words on a failure; a save answers nothing, so success is marked here.
      if (await attempt(api.setPreferences({ orchestrationRules: list }).then(() => true), done)) router.back();
    } finally {
      setSaving(false);
    }
  };
  const remove = () =>
    Alert.alert("Remove this rule?", "Delegated work stops following it.", [
      { text: "Cancel", style: "cancel" },
      { text: "Remove", style: "destructive", onPress: () => void save(removeRule(rules, draft.id), "Rule removed") },
    ]);
  const any = (label: string) => ({ value: "", label });
  return (
    <Page title={saved ? "Edit rule" : "New rule"} keyboard>
      <View>
        <Label>Applies to</Label>
        <Group>
          <ChoiceMenu title="Work" value={draft.role ?? ""} options={[any("All delegated work"), ...RULE_ROLES.map((role) => ({ value: role, label: ROLE_LABELS[role] }))]}
            onChange={(role) => set({ role: (role || undefined) as RuleRole | undefined })} />
          <ChoiceMenu title="Bot" value={draft.botId ?? ""} options={[any("Any bot"), ...bots.map((b) => ({ value: b.id, label: b.name }))]}
            onChange={(botId) => set({ botId: botId || undefined })} />
          <ChoiceMenu title="Provider" value={draft.provider ?? ""} options={[any("Any provider"), ...providers.map(([pid, name]) => ({ value: pid, label: name }))]}
            onChange={(provider) => set({ provider: provider || undefined, model: undefined })} />
          <ChoiceMenu title="Model" value={target} options={[{ value: "any", label: "Any model" }, { value: "model", label: "Exactly" }, { value: "family", label: "Family" }]}
            onChange={(next) => setTarget(next as Target)} />
          {target === "model" && (
            <ChoiceMenu title="Which model" value={draft.model ?? ""} options={[any("Choose a model"), ...targetModels.map((m) => ({ value: m.id, label: m.name, subtitle: m.providerName }))]}
              onChange={(model) => set({ model: model || undefined })} />
          )}
        </Group>
        {target === "family" && <Field label="Family" hint="Match an ID or a prefix ending before a separator." autoCapitalize="none" autoCorrect={false} value={draft.family ?? ""} onChangeText={(family) => set({ family })} containerStyle={{ marginTop: space.sm }} />}
        <Field label="Work type" hint="A work type or stage ID. Leave blank for all." autoCapitalize="none" autoCorrect={false} value={draft.workType ?? ""} onChangeText={(workType) => set({ workType })} containerStyle={{ marginTop: space.sm }} />
      </View>
      <View>
        <Label>Prefers</Label>
        <Group>
          <ChoiceMenu title="Run on" value={draft.preferredModel ?? ""}
            options={[any("The model it asks for"), ...models.filter((m) => m.provider && canDelegate(m)).map((m) => ({ value: m.provider + "/" + m.id, label: m.name, subtitle: m.providerName }))]}
            onChange={(preferredModel) => set({ preferredModel: preferredModel || undefined, defaultEffort: undefined, allowedEfforts: undefined })} />
          {levels.length ? (
            <ChoiceMenu title="Default thinking" subtitle="When the work names no level" value={draft.defaultEffort ?? ""}
              options={[any("No default"), ...levels.map((level) => ({ value: level, label: effortWord(level) }))]}
              onChange={(defaultEffort) => set({ defaultEffort: defaultEffort || undefined })} />
          ) : <Row title="Default thinking" value="Provider manages it" />}
          <Row title="Rule is on" trailing={<Switch value={draft.enabled !== false} onValueChange={(on) => set({ enabled: on ? undefined : false })} {...switchColors(colors, draft.enabled !== false)} accessibilityLabel="Rule is on" />} />
        </Group>
        {levels.length > 0 && (
          <View style={{ marginTop: space.sm }}>
            <T variant="footnote" color="muted" style={{ paddingHorizontal: space.lg, paddingBottom: space.xs }}>
              {"Allowed thinking · " + (allowed.length ? "Others fall back to the default." : "Every level is allowed.")}
            </T>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }} accessibilityRole="none" accessibilityLabel="Allowed thinking">
              {levels.map((level) => (
                <Chip key={level} label={effortWord(level)} selected={allowed.includes(level)}
                  accessibilityLabel={"Allow " + effortWord(level)}
                  onPress={() => set({ allowedEfforts: allowed.includes(level) ? allowed.filter((l) => l !== level) : [...allowed, level] })} />
              ))}
            </View>
          </View>
        )}
      </View>
      <View>
        <Label>Preview</Label>
        <Group>
          <Row title={problem ?? preview ?? (online ? "Checking…" : "Preview when your computer is back")} titleLines={0} />
        </Group>
      </View>
      <Button title={saving ? "Saving…" : "Save"} loading={saving} disabled={!!problem || !online} wide onPress={() => void save(next, saved ? "Rule saved" : "Rule added")} />
      {saved && <Button title="Remove rule" variant="danger" disabled={!online || saving} wide onPress={remove} />}
    </Page>
  );
}
