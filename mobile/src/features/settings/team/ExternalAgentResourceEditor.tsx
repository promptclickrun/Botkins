import { Check } from "lucide-react-native";
import { useState } from "react";
import { Switch, View } from "react-native";
import {
  EXTERNAL_OWNER_BOUNDARY_NOTE,
  EXTERNAL_RESOURCE_ACTION_LABELS,
  EXTERNAL_RESOURCE_KINDS,
  resourceEnabled,
  resourceSummary,
  scheduledIntervals,
  setResourceGrant,
  toggleResourceEnabled,
  toggleResourceId,
  type ExternalPolicy,
  type ExternalResourceCatalog,
  type ExternalResourceKind,
  type ExternalUiSelectorMode,
} from "@/state/externalAgents";
import { Button, Field, Group, Label, Row, Segmented, space, switchColors, T, useTheme } from "@/ui";

export function scheduledIntervalOptions(current?: number): { value: string; label: string }[] {
  return scheduledIntervals(current).map(minutes => ({ value: String(minutes), label: `${minutes}m` }));
}

/** Catalog items for one resource kind, appending any already-granted custom IDs (such as manual wiki paths). */
export function resourceCatalogItems(
  resources: ExternalResourceCatalog | null | undefined,
  kind: ExternalResourceKind,
  selectedIds: readonly string[] = [],
): { id: string; label: string }[] {
  let items: { id: string; label: string }[] = [];
  if (resources) {
    switch (kind) {
      case "chats":
        items = resources.chats.map((c) => ({ id: c.id, label: c.title }));
        break;
      case "projects":
        items = resources.projects.map((p) => ({ id: p.id, label: p.name }));
        break;
      case "wiki":
        items = resources.wiki.map((w) => ({ id: w.path, label: w.title === w.path ? w.path : `${w.title} (${w.path})` }));
        break;
      case "tasks":
        items = resources.tasks.map((t) => ({ id: t.id, label: t.title }));
        break;
      case "workflows":
        items = resources.workflows.map((w) => ({ id: w.id, label: w.name }));
        break;
      case "attachments":
        items = [];
        break;
    }
  }
  if (!selectedIds.length) return items;
  const known = new Set(items.map((item) => item.id));
  const extras = selectedIds.filter((id) => !known.has(id)).map((id) => ({ id, label: id }));
  return extras.length ? [...items, ...extras] : items;
}

export type ExternalAgentResourceEditorProps = {
  policy: ExternalPolicy;
  resources?: ExternalResourceCatalog | null;
  disabled?: boolean;
  onChange: (next: ExternalPolicy) => void;
  intro?: string;
  label?: string;
  footer?: string;
};

export function ExternalAgentResourceEditor({
  policy,
  resources,
  disabled = false,
  onChange,
  intro,
  label,
  footer = EXTERNAL_OWNER_BOUNDARY_NOTE,
}: ExternalAgentResourceEditorProps) {
  const { colors } = useTheme();
  const [wikiInput, setWikiInput] = useState("");

  return (
    <View style={{ gap: space.sm }}>
      {!!intro && (
        <T variant="subhead" color="muted" style={{ paddingHorizontal: space.xs }}>
          {intro}
        </T>
      )}
      {!!label && <Label>{label}</Label>}

      {EXTERNAL_RESOURCE_KINDS.map((kind) => {
        const grant = policy.resources[kind.id];
        const on = resourceEnabled(grant);
        const mode: ExternalUiSelectorMode = grant.mode === "none" ? "selected" : grant.mode;
        const items = resourceCatalogItems(resources, kind.id, grant.ids);
        return (
          <Group key={kind.id}>
            <Row
              title={kind.label}
              subtitle={on ? resourceSummary(grant) : kind.help}
              subtitleLines={2}
              trailing={
                <Switch
                  accessibilityLabel={kind.label}
                  value={on}
                  disabled={disabled}
                  onValueChange={(checked) => onChange(toggleResourceEnabled(policy, kind.id, checked))}
                  {...switchColors(colors, on)}
                />
              }
            />
            {on && (
              <View style={{ paddingHorizontal: space.md, paddingBottom: space.md, gap: space.sm }}>
                <View style={disabled ? { opacity: 0.5 } : undefined} pointerEvents={disabled ? "none" : "auto"}>
                  <Segmented
                    value={mode}
                    onChange={(v) => {
                      if (disabled) return;
                      onChange(setResourceGrant(policy, kind.id, { mode: v as ExternalUiSelectorMode }));
                    }}
                    options={[
                      { value: "selected", label: "Selected" },
                      { value: "all", label: "All" },
                      { value: "allExcept", label: "All except" },
                    ]}
                  />
                </View>
                {kind.actions.map((action) => {
                  const has = grant.actions.includes(action);
                  return (
                    <Row
                      key={action}
                      title={EXTERNAL_RESOURCE_ACTION_LABELS[action] ?? action}
                      trailing={
                        <Switch
                          accessibilityLabel={`${kind.label}: ${EXTERNAL_RESOURCE_ACTION_LABELS[action] ?? action}`}
                          value={has}
                          disabled={disabled}
                          onValueChange={(checked) => {
                            const nextActions = checked
                              ? [...new Set([...grant.actions, action])]
                              : grant.actions.filter((a) => a !== action);
                            onChange(setResourceGrant(policy, kind.id, { actions: nextActions }));
                          }}
                          {...switchColors(colors, has)}
                        />
                      }
                    />
                  );
                })}
                {(mode === "selected" || mode === "allExcept") &&
                  (items.length > 0 ? (
                    items.map((item) => {
                      const picked = grant.ids.includes(item.id);
                      return (
                        <Row
                          key={item.id}
                          title={item.label}
                          trailing={picked ? <Check size={17} color={colors.accent} /> : undefined}
                          disabled={disabled}
                          onPress={() => onChange(toggleResourceId(policy, kind.id, item.id, !picked))}
                        />
                      );
                    })
                  ) : (
                    <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
                      {kind.id === "attachments"
                        ? "Choose All to cover authorized thread attachments, or keep Selected empty."
                        : `No ${kind.label.toLowerCase()} found on this computer yet.`}
                    </T>
                  ))}
                {kind.id === "wiki" && (mode === "selected" || mode === "allExcept") && !disabled && (
                  <View style={{ gap: space.xs }}>
                    <Field
                      placeholder="Add wiki page or folder/ (e.g. plans/)"
                      value={wikiInput}
                      onChangeText={setWikiInput}
                    />
                    <Button
                      title="Add wiki path"
                      variant="secondary"
                      disabled={!wikiInput.trim()}
                      onPress={() => {
                        const raw = wikiInput.trim();
                        if (!raw) return;
                        onChange(toggleResourceId(policy, "wiki", raw, true));
                        setWikiInput("");
                      }}
                    />
                  </View>
                )}
              </View>
            )}
          </Group>
        );
      })}

      <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
        {footer}
      </T>
    </View>
  );
}
