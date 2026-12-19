// Settings › Hooks ("hooks-v1"): the computer's standalone hooks, each a command that runs there at a
// chat's event. The same list as the desktop app's Settings › Hooks (desktop/src/HooksSettings.tsx),
// in the same words: name, event and conditions, bots, the last run, and a switch. An empty list
// offers three starters; using one opens the editor with it filled in, and nothing is saved or run
// until Create. The owner's alone, on a computer that keeps hooks.
import { router, Stack } from "expo-router";
import { Plus, Webhook } from "lucide-react-native";
import { useState } from "react";
import { View } from "react-native";
import { api, attempt } from "@/state/link";
import { ago } from "@/state/time";
import { brand, Button, EmptyState, Group, IconButton, IconTile, Label, Page, Row, Skeleton, space, T, useTheme } from "@/ui";
import { keepHook, loadHooks, useHookBots, useHooks, useHostName } from "./data";
import { HOOK_STARTERS, type Hook, hookConditionsLine, hookEventLabel, hookRowLines, hooksTitle } from "./model";
import { OutcomeBadge } from "./parts";

export const hookHref = (id: string) => ({ pathname: "/hooks/[id]", params: { id } }) as const;
export const newHookHref = (starter?: string) => ({ pathname: "/hooks/[id]", params: { id: "new", ...(starter && { starter }) } }) as const;

/** The page for a phone or a computer that can't show hooks: a member, or an app from before them. */
export function HooksUnavailable({ gate, where, what = "set up hooks from here" }: { gate: "member" | "update"; where: string; what?: string }) {
  return gate === "member" ? (
    <EmptyState icon={Webhook} title="Only the owner can set up hooks" text={"A hook runs a command on " + where + " with the owner's access."} />
  ) : (
    <EmptyState icon={Webhook} title={"Update the app on " + where} text={"Update Botkins on " + where + " to " + what + "."} action="Open computer" onAction={() => router.push("/settings/computers")} />
  );
}

export default function Hooks() {
  const { colors } = useTheme();
  const { gate, online, hooks, error } = useHooks();
  const where = useHostName();
  const bots = useHookBots(undefined, () => {});
  const [busy, setBusy] = useState<string>();
  const [held, setHeld] = useState<Record<string, boolean>>({});

  const toggle = async (hook: Hook, on: boolean) => {
    setBusy(hook.id);
    // Shown at once; the list read after the call is what the computer kept.
    setHeld((was) => ({ ...was, [hook.id]: on }));
    const next = await attempt(api["hooks.setEnabled"](hook.id, on));
    if (next) keepHook(next);
    setHeld(({ [hook.id]: _, ...rest }) => rest);
    setBusy(undefined);
    void loadHooks();
  };

  const add = gate === "open" && !!hooks?.length && (
    <Stack.Screen options={{ headerRight: () => <IconButton icon={Plus} label="New hook" onPress={() => router.push(newHookHref())} /> }} />
  );

  return (
    <Page title="Hooks" caption={"Commands that run on " + where + " at chat events"} onRefresh={gate === "open" ? loadHooks : undefined}>
      {add}
      {gate !== "open" ? (
        <HooksUnavailable gate={gate} where={where} />
      ) : !hooks ? (
        error ? (
          <EmptyState icon={Webhook} title="The hooks didn't load" text={error} action="Try again" onAction={() => void loadHooks()} />
        ) : (
          <Group>
            <Skeleton rows={3} avatar={0} />
          </Group>
        )
      ) : hooks.length === 0 ? (
        <>
          <EmptyState
            icon={Webhook}
            title="No hooks yet"
            text="Format files after a bot edits them, block risky changes or remind a bot to run the tests."
            action="New hook"
            onAction={() => router.push(newHookHref())}
            style={{ paddingVertical: space.xl }}
          />
          <View>
            <Label>Start from an example</Label>
            <Group>
              {HOOK_STARTERS.map((starter) => (
                <Row
                  key={starter.id}
                  leading={<IconTile icon={Webhook} color={brand.clay} size={36} />}
                  title={starter.name}
                  titleLines={2}
                  subtitle={[[hookEventLabel(starter.event), hookConditionsLine({ tools: starter.tools, files: starter.files })].filter(Boolean).join(" · "), starter.description].join("\n")}
                  subtitleLines={6}
                  trailing={<Button title="Use" variant="secondary" size="sm" accessibilityLabel={"Use the example " + starter.name} onPress={() => router.push(newHookHref(starter.id))} />}
                />
              ))}
            </Group>
            <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs, paddingTop: space.sm }}>
              Nothing is saved or run until you review the hook and save it.
            </T>
          </View>
        </>
      ) : (
        <View>
          <Label>{hooksTitle(hooks)}</Label>
          <Group>
            {hooks.map((hook) => (
              <Row
                key={hook.id}
                leading={<IconTile icon={Webhook} color={hook.enabled ? brand.clay : colors.faint} size={36} />}
                title={hook.name}
                titleLines={2}
                subtitle={hookRowLines(hook, bots.name)}
                subtitleLines={4}
                value={hook.lastRun ? undefined : "Not run yet"}
                trailing={hook.lastRun ? <LastRun hook={hook} /> : undefined}
                toggled={held[hook.id] ?? hook.enabled}
                disabled={!online || busy === hook.id}
                onToggle={(on) => void toggle(hook, on)}
                onPress={() => router.push(hookHref(hook.id))}
              />
            ))}
          </Group>
        </View>
      )}
    </Page>
  );
}

function LastRun({ hook }: { hook: Hook }) {
  if (!hook.lastRun) return null;
  return (
    <View style={{ alignItems: "flex-end", gap: 2 }} accessibilityLabel={"Last run " + ago(hook.lastRun.started)}>
      <OutcomeBadge outcome={hook.lastRun.outcome} />
      <T variant="caption" color="muted">{ago(hook.lastRun.started)}</T>
    </View>
  );
}
