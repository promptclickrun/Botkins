import { router, useFocusEffect } from "expo-router";
import { useCallback, useState } from "react";
import { Alert } from "react-native";
import type { ModelHold } from "@/link/types";
import { useCapability, useMember, useModels } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { Button, EmptyState, Group, Loading, Page, ProviderIcon, Row, space, T } from "@/ui";
import { holdLine, holdTitle } from "./holdWords";

/**
 * Models › On hold ("model-failover-v1"): models that reached a usage limit and providers that
 * signed out. The computer doesn't ask them again until the hold ends. The owner can end one early,
 * after a confirmation, as on the computer's Settings › General.
 */
export default function Holds() {
  const supported = useCapability("model-failover-v1");
  const member = useMember();
  const models = useModels();
  const [holds, setHolds] = useState<ModelHold[]>();
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    if (!supported) return;
    const next = await attempt(api.modelHolds());
    if (next) setHolds(next);
  }, [supported]);
  useFocusEffect(useCallback(() => void load(), [load]));

  if (!supported) return <Page title="On hold"><EmptyState title="Update the app on your computer" /></Page>;

  const clear = (hold: ModelHold) =>
    Alert.alert("Clear the hold on " + holdTitle(hold, models ?? []) + "?", "The next turn tries it again, and it may fail the same way.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Clear",
        style: "destructive",
        onPress: async () => {
          const left = await attempt(api.clearModelHold(hold.key), "Hold cleared");
          if (left) setHolds(left);
        },
      },
    ]);

  return (
    <Page
      title="On hold"
      refreshing={refreshing}
      onRefresh={async () => {
        setRefreshing(true);
        await load();
        setRefreshing(false);
      }}
    >
      {!holds ? (
        <Loading />
      ) : !holds.length ? (
        <EmptyState title="Nothing is on hold" text="A model at its usage limit, or a provider that signed out, shows here until Botkins tries it again." />
      ) : (
        <Group>
          {holds.map((hold) => (
            <Row
              key={hold.key}
              leading={<ProviderIcon provider={hold.provider} name={hold.provider} size={36} tile />}
              title={holdTitle(hold, models ?? [])}
              subtitle={holdLine(hold, Date.now())}
              trailing={!member ? <Button title="Clear" variant="secondary" onPress={() => clear(hold)} /> : undefined}
            />
          ))}
        </Group>
      )}
      {!!holds?.length && (
        <T variant="footnote" color="muted" style={{ marginTop: -space.md, paddingHorizontal: space.lg }}>
          Until then, turns go to the Backup model if you set one.
        </T>
      )}
    </Page>
  );
}

/** Model defaults' first row while something is held, or when the computer couldn't say. Nothing on hold shows nothing. */
export function HeldModels() {
  const models = useModels();
  const [holds, setHolds] = useState<ModelHold[] | null>();
  useFocusEffect(useCallback(() => {
    let live = true;
    api.modelHolds().then((next) => live && setHolds(next), () => live && setHolds(null));
    return () => {
      live = false;
    };
  }, []));
  if (holds === undefined || holds?.length === 0) return null;
  const names = holds?.map((hold) => holdTitle(hold, models ?? [])).join(", ");
  return (
    <Group>
      <Row title="On hold" titleLines={0} subtitle={names ?? "Couldn't check. Open to try again."} subtitleLines={0} chevron onPress={() => router.push("/models/holds")} />
    </Group>
  );
}
