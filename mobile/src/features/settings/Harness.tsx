import { router } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { ChevronDown, Download, ExternalLink } from "lucide-react-native";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { ProviderCommand, useProviderCli } from "@/features/models/ProviderCommand";
import { offersInstall } from "@/features/models/providerCli";
import { SIGNIN_CAPABILITY } from "@/features/models/signin";
import type { HarnessStatus } from "@/link/types";
import { useCapability, useListHostMeta, useSettings } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { useApp } from "@/state/store";
import { Button, EmptyState, Group, Label, Loading, Page, Row, space, T, useOnShow, useTheme } from "@/ui";
import { ChoiceMenu } from "./Chat";
import { destinations, directory } from "./directory";
import { InstalledPi } from "./InstalledPi";
import {
  CACHE_WARMING_HELP,
  CODE_MODE_HELP,
  FEATURED_HARNESS,
  HARNESS_ENGINE_HELP,
  HARNESS_ENGINE_OPTIONS,
  HARNESS_MIGRATION_NOTICE_TEXT,
  harnessChoices,
  harnessEngineForHost,
  harnessEngineOf,
  hasHarnessMigrationNotice,
  isKnownHarness,
  OMP_MIGRATED_NOTICE,
  programAction,
  visibleHarnessPrograms,
} from "./harnessChoices";
import { DirectoryRows } from "./Settings";
import { useSettingsAccess } from "./SettingsGate";
import { ChoiceRow, useHeld } from "./shared";

export { HARNESSES, harnessName } from "./harnessChoices";

const TOOL_TIMEOUT_CHOICES = [0, 5, 10, 15, 30, 60, 120];
const toolTimeoutOption = (minutes: number) => ({
  value: String(minutes),
  label: minutes ? minutes + (minutes === 1 ? " minute" : " minutes") : "Off",
});
const TOOL_LOADING_OPTIONS = [
  { value: "auto", label: "Auto" },
  { value: "always", label: "Always" },
  { value: "deferred", label: "Deferred" },
];
// The model meter's choices and words, as Settings › General › Harness has them on the computer.
const MODEL_METER_OPTIONS = [
  { value: "auto", label: "Auto" },
  { value: "on", label: "On" },
  { value: "off", label: "Off" },
];
const MODEL_METER_HELP: Record<"auto" | "on" | "off", string> = {
  auto: "With the Botkins harness, frontier models see their context, tokens and API price after each tool round. You never see it.",
  on: "With the Botkins harness, every model sees its context, tokens and API price after each tool round. You never see it.",
  off: "Models don't see their own usage.",
};

// The Botkins harness's engines, as Settings › Harness has them on the computer (shared/harnessEngine.ts).
// An older computer reports and accepts "next" and "standard": the screen shows the new names and answers in its own.

/** Settings › Advanced › Runtime: what runs a bot's turn around the model. The choice is the computer's. */
export default function HarnessSettings() {
  const settings = useSettings();
  const pages = directory(useSettingsAccess());
  const { colors } = useTheme();
  const shown = useOnShow();
  const revision = useApp((state) => state.parts.revs?.providers);
  const capable = useCapability(SIGNIN_CAPABILITY);
  const [code, holdCode] = useHeld(settings && { codeMode: settings.codeMode });
  const [warming, holdWarming] = useHeld(settings && { cacheWarming: settings.cacheWarming });
  const [cache, holdCache] = useHeld(settings && { longPromptCache: settings.longPromptCache });
  const [programs, setPrograms] = useState<HarnessStatus[]>([]);
  // "Other harnesses" starts open when one of them is in use, so a person never hunts for their own choice.
  const [othersOpen, setOthersOpen] = useState<boolean | null>(null);
  // Asked again when the screen shows, after an install, and when the computer's providers change.
  useEffect(() => {
    if (!shown) return;
    let live = true;
    api
      .harnesses()
      .then((list) => live && setPrograms(visibleHarnessPrograms(list)))
      .catch(() => live && setPrograms([]));
    return () => {
      live = false;
    };
  }, [shown, revision]);
  // After a change to a program's command: its status, read again.
  const reload = () =>
    api
      .harnesses()
      .then((list) => setPrograms(visibleHarnessPrograms(list)))
      .catch(() => {});
  if (!settings)
    return (
      <Page title="Runtime">
        <Loading />
      </Page>
    );
  if (!settings.harness)
    return (
      <Page title="Runtime">
        <EmptyState title="Not on this computer yet" text="Update the app on your computer." />
      </Page>
    );
  const shownPrograms = visibleHarnessPrograms(programs);
  const currentHarness = isKnownHarness(settings.harness) ? settings.harness : FEATURED_HARNESS;
  const engine = harnessEngineOf(settings.harnessEngine);
  const programOf = (id: string) => shownPrograms.find((program) => program.id === id);
  const selectedProgram = programOf(currentHarness);
  const choices = harnessChoices(currentHarness, shownPrograms);
  const featured = choices.filter((harness) => harness.value === FEATURED_HARNESS);
  const others = choices.filter((harness) => harness.value !== FEATURED_HARNESS);
  const otherInUse = others.find((harness) => harness.value === currentHarness);
  const open = othersOpen ?? !!otherInUse;
  const choiceRow = (harness: (typeof choices)[number]) => (
    <ChoiceRow
      key={harness.value}
      title={harness.title}
      subtitle={programOf(harness.value) && !programOf(harness.value)?.installed ? "Not installed on your computer" : harness.subtitle}
      selected={currentHarness === harness.value}
      warning={currentHarness === harness.value && !!selectedProgram && !selectedProgram.installed}
      onPress={() => currentHarness !== harness.value && void attempt(api.setPreferences({ harness: harness.value }))}
    />
  );
  return (
    <Page title="Runtime">
      {settings.ompMigrated ? (
        <Group>
          <View style={{ padding: space.lg, gap: space.md }}>
            <T variant="subhead">{OMP_MIGRATED_NOTICE}</T>
            <View style={{ flexDirection: "row", gap: space.sm }}>
              <Button
                title="Dismiss"
                variant="secondary"
                size="sm"
                onPress={() => void attempt(api.setPreferences({ ompMigrated: null }))}
              />
            </View>
          </View>
        </Group>
      ) : hasHarnessMigrationNotice(settings) && (
        <Group>
          <View style={{ padding: space.lg, gap: space.md }}>
            <T variant="subhead">{HARNESS_MIGRATION_NOTICE_TEXT}</T>
            <View style={{ flexDirection: "row", gap: space.sm }}>
              <Button
                title="Dismiss"
                variant="secondary"
                size="sm"
                onPress={() => void attempt(api.setPreferences({ harnessMigrationNotice: null }))}
              />
            </View>
          </View>
        </Group>
      )}
      <View>
        <Label>What runs your bots</Label>
        <Group>{featured.map(choiceRow)}</Group>
        <Group style={{ marginTop: 12 }}>
          <Row
            title="Other harnesses"
            value={!open && otherInUse ? otherInUse.title + " in use" : undefined}
            trailing={<ChevronDown size={18} color={colors.faint} strokeWidth={2.2} style={open ? { transform: [{ rotate: "180deg" }] } : undefined} />}
            onPress={() => setOthersOpen(!open)}
          />
          {open && others.map(choiceRow)}
        </Group>
        <T variant="footnote" color="muted" style={{ marginTop: 8, paddingHorizontal: 4 }}>
          A chat keeps its conversation when you switch. Its next reply starts on the other harness.
        </T>
      </View>
      {currentHarness === "botkins" && engine !== undefined && (
        <View>
          <Group>
            <ChoiceMenu title="Harness engine" value={engine} options={HARNESS_ENGINE_OPTIONS} onChange={(value) => void attempt(api.setPreferences({ harnessEngine: harnessEngineForHost(value, settings.harnessEngine) }))} />
          </Group>
          <T variant="footnote" color="muted" style={{ marginTop: 8, paddingHorizontal: 4 }}>
            {HARNESS_ENGINE_HELP[engine]}
          </T>
        </View>
      )}
      {currentHarness === "botkins" && engine === "botkins" && settings.codeMode !== undefined && (
        <View>
          <Group>
            <Row
              title="Code Mode"
              toggled={code?.codeMode === true}
              onToggle={(codeMode) => void holdCode({ codeMode }, () => api.setPreferences({ codeMode }))}
            />
          </Group>
          <T variant="footnote" color="muted" style={{ marginTop: 8, paddingHorizontal: 4 }}>
            {CODE_MODE_HELP}
          </T>
        </View>
      )}
      {currentHarness === "botkins" && engine === "botkins" && settings.cacheWarming !== undefined && (
        <View>
          <Group>
            <Row
              title="Keep chats warm"
              toggled={warming?.cacheWarming === true}
              onToggle={(cacheWarming) => void holdWarming({ cacheWarming }, () => api.setPreferences({ cacheWarming }))}
            />
          </Group>
          <T variant="footnote" color="muted" style={{ marginTop: 8, paddingHorizontal: 4 }}>
            {CACHE_WARMING_HELP}
          </T>
        </View>
      )}
      {settings.toolLoading !== undefined && (
        <View>
          <Group>
            <ChoiceMenu
              title="Tool loading"
              value={settings.toolLoading}
              options={TOOL_LOADING_OPTIONS}
              onChange={(value) => void attempt(api.setPreferences({ toolLoading: value as "auto" | "always" | "deferred" }))}
            />
          </Group>
          <T variant="footnote" color="muted" style={{ marginTop: 8, paddingHorizontal: 4 }}>
            {settings.toolLoading === "auto"
              ? "The Botkins harness loads extra tools only when a bot searches for them. Other harnesses load every allowed tool up front."
              : settings.toolLoading === "deferred"
              ? "Loads extra tools only when a bot searches for them."
              : "Loads every allowed tool up front. Tools you turned off stay off."}
          </T>
        </View>
      )}
      {settings.modelMeter !== undefined && (
        <View>
          <Group>
            <ChoiceMenu title="Model meter" value={settings.modelMeter} options={MODEL_METER_OPTIONS} onChange={(value) => void attempt(api.setPreferences({ modelMeter: value as "auto" | "on" | "off" }))} />
          </Group>
          <T variant="footnote" color="muted" style={{ marginTop: 8, paddingHorizontal: 4 }}>
            {MODEL_METER_HELP[settings.modelMeter]}
          </T>
        </View>
      )}
      <View>
        <Group>
          <Row
            title="Keep prompt cache longer"
            toggled={cache?.longPromptCache ?? true}
            onToggle={(longPromptCache) => void holdCache({ longPromptCache }, () => api.setPreferences({ longPromptCache }))}
          />
        </Group>
        <T variant="footnote" color="muted" style={{ marginTop: 8, paddingHorizontal: 4 }}>
          With Botkins or Pi, keeps a chat's cache for an hour instead of five minutes where the provider allows it. Free on a plan.
        </T>
      </View>
      {settings.toolCallTimeoutMinutes !== undefined && (
        <View>
          <Group>
            <ChoiceMenu
              title="Stop a tool that runs longer than"
              value={String(settings.toolCallTimeoutMinutes)}
              options={(TOOL_TIMEOUT_CHOICES.includes(settings.toolCallTimeoutMinutes)
                ? TOOL_TIMEOUT_CHOICES
                : [...TOOL_TIMEOUT_CHOICES, settings.toolCallTimeoutMinutes].sort((a, b) => a - b)
              ).map(toolTimeoutOption)}
              onChange={(minutes) => void attempt(api.setPreferences({ toolCallTimeoutMinutes: Number(minutes) }))}
            />
          </Group>
          <T variant="footnote" color="muted" style={{ marginTop: 8, paddingHorizontal: 4 }}>
            Fails a single tool call that makes no progress for this long, so a stuck tool cannot hold a chat open. Tools that stream output, wait on an approval or question, or run subagents or teammates are not stopped while active.
          </T>
        </View>
      )}
      {shownPrograms.map((program) => (
        <ProgramSetup key={program.id} program={program} capable={capable} reload={reload} />
      ))}
      <InstalledPi />
      <DirectoryRows rows={destinations(pages, "harness")} />
    </Page>
  );
}

/**
 * A harness that is a program of its own (Pi). With "provider-cli-setup-v1" the computer looks for
 * its command first: Install shows only when it is missing, and the command's copy can be chosen here.
 */
function ProgramSetup({ program, capable, reload }: { program: HarnessStatus; capable: boolean; reload: () => Promise<unknown> }) {
  const host = useApp((s) => (s.unified ? (s.settingsHostId ?? s.pairing?.serverId) : s.pairing?.serverId));
  const computer = useListHostMeta(host).name ?? "Your computer";
  const command = useProviderCli(host, program.id);
  const missing = !command.busy && !command.problem && offersInstall(command.scan, program.installed);
  const action = missing ? programAction({ ...program, installed: false }, capable) : null;
  return (
    <View style={{ gap: 8 }}>
      <Label>{program.name}</Label>
      {missing ? (
        <View style={{ gap: 8 }}>
          <T variant="footnote" color="muted" style={{ paddingHorizontal: 4 }}>
            {program.message || program.name + " isn't on your computer yet."}
          </T>
          {action === "install" && (
            <Button
              title={"Install " + program.name + " on your computer"}
              icon={Download}
              size="lg"
              wide
              onPress={() => router.push({ pathname: "/models/signin", params: { id: program.id, mode: "install", label: program.name, hostId: host } })}
            />
          )}
          {action === "guide" && (
            <Button title="Install guide" icon={ExternalLink} variant="secondary" size="sm" onPress={() => void WebBrowser.openBrowserAsync(program.install!.url)} />
          )}
        </View>
      ) : (
        program.installed && (
          <Group>
            <Row title="Installed on your computer" value={program.version} />
          </Group>
        )
      )}
      <ProviderCommand cli={command} computer={computer} onChanged={reload} />
    </View>
  );
}
