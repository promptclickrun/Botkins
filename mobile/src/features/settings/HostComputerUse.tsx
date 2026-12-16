// Real-time computer use and the Default computer-use model ("computer-use-model-v1") on one
// computer's page, under its Computer use switch (HostRunning). Like HostRunning, it reads that
// computer's own link (`useHostView`) and calls only over it (`callHost`). Neither control grants
// access; the computer enforces the rules (desktop/workspace.mjs) and these words say what runs.
import { Cpu, Radio } from "lucide-react-native";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { defaultProviderOf, describeChoice } from "@/features/models/shared";
import { useModelsFor, useProvidersFor } from "@/state/hooks";
import { attempt, callHost } from "@/state/link";
import { Group, IconTile, Label, Row, space, T, useTheme } from "@/ui";
import {
  COMPUTER_USE_MODEL_CAP, computerTransport, computerUseMode, LIVE_CAVEAT, LIVE_HELP, LIVE_TITLE, liveBlocker, MODE_HELP, MODE_LABELS,
  MODEL_INHERIT, MODEL_TITLE, MODEL_UNAVAILABLE,
} from "../../../../desktop/src/shared/computerUseMode";
import { useHostView } from "./useFleet";

/** The Settings pages these rows open. Both are pages of this computer's Settings. */
export type ComputerUsePage = "model" | "decision";

/**
 * `open` shows the Default computer-use model picker or the Decision model page. They are Settings
 * pages, so the caller points Settings at this computer first, like Storage on the computer's page.
 */
export function HostComputerUse({ serverId, name, open }: { serverId: string; name: string; open?: (page: ComputerUsePage) => void }) {
  const { colors } = useTheme();
  const view = useHostView(serverId);
  const models = useModelsFor(serverId, view.parts.meta?.capabilities.includes(COMPUTER_USE_MODEL_CAP)).value;
  const providers = useProvidersFor(serverId).value;
  const settings = view.parts.settings;
  const meta = view.parts.meta;
  const online = view.link === "online";
  const [held, setHeld] = useState<boolean | null>(null);
  // A newer value from the computer replaces a held one.
  useEffect(() => setHeld(null), [settings?.realtimeComputerUse]);
  // Only the owner gets this capability (link-host/team.mjs filterParts), and only Computer use on shows it.
  if (!settings || settings.computerUse !== true || meta?.you?.kind === "member") return null;
  if (!meta?.capabilities.includes(COMPUTER_USE_MODEL_CAP)) {
    return (
      <View style={{ paddingTop: space.md }}>
        <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>{"Update " + name + " to use real-time computer use."}</T>
      </View>
    );
  }
  const on = held ?? settings.realtimeComputerUse === true;
  const mode = computerUseMode({ ...settings, realtimeComputerUse: on });
  const model = settings.computerUseModel;
  const shown = describeChoice(model, models, defaultProviderOf(providers));
  const unavailable = !!model && !!models && !shown.model?.available;
  const blocker = liveBlocker(settings) || (unavailable ? MODEL_UNAVAILABLE : model && shown.model?.vision === false ? computerTransport(shown.model) : "");
  const change = async (next: boolean) => {
    setHeld(next);
    try {
      await attempt(callHost(serverId, "setPreferences", { realtimeComputerUse: next }));
    } finally {
      setHeld(null);
    }
  };
  return (
    <View style={{ paddingTop: space.md }}>
      <Label>Computer use mode</Label>
      <Group>
        <Row leading={<IconTile icon={Radio} color={colors.ink2} />} title="Mode" value={MODE_LABELS[mode]} subtitle={MODE_HELP[mode]} subtitleLines={3} />
        <Row
          leading={<IconTile icon={Radio} color={colors.ink2} />}
          title={LIVE_TITLE}
          titleLines={2}
          subtitle={!on && blocker ? blocker : LIVE_HELP}
          subtitleLines={4}
          toggled={on}
          disabled={!online || held !== null || (!on && !!blocker)}
          onToggle={(next) => void change(next)}
        />
        {!on && blocker.includes("Decision") && open && <Row title="Choose a Decision model" chevron disabled={!online} onPress={() => open("decision")} />}
        <Row
          leading={<IconTile icon={Cpu} color={colors.ink2} />}
          title={MODEL_TITLE}
          titleLines={2}
          subtitle={model ? [shown.label, unavailable ? MODEL_UNAVAILABLE : computerTransport(shown.model)].filter(Boolean).join(" · ") : MODEL_INHERIT}
          subtitleLines={0}
          chevron={!!open}
          disabled={!online}
          onPress={open && (() => open("model"))}
        />
      </Group>
      <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs, paddingTop: space.sm }}>{LIVE_CAVEAT}</T>
    </View>
  );
}
