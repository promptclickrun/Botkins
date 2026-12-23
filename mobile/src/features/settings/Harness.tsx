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
import { Button, EmptyState, Group, Label, Loading, More, Page, Row, space, T, useOnShow, useTheme } from "@/ui";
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
const TOOL_LOADING_HELP: Record<"auto" | "always" | "deferred", string> = {
  auto: "Loads extra tools when a bot searches for them",
  always: "Loads every allowed tool up front",
  deferred: "Loads extra tools when a bot searches for them",
};
const MODEL_METER_OPTIONS = [
  { value: "auto", label: "Auto" },
  { value: "on", label: "On" },
  { value: "off", label: "Off" },
];
const MODEL_METER_HELP: Record<"auto" | "on" | "off", string | undefined> = {
  auto: "Frontier models see their own context, tokens and price",
  on: "Every model sees its own context, tokens and price",
  off: undefined,
};

// The engines are the computer's (shared/harnessEngine.ts). An older computer reports and accepts "next" and
// "standard": the screen shows the new names and answers in its own.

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
  // Stays in place after its install, so the result does too.
  const [kept, setKept] = useState<string>();
  const inUse = programs.find((program) => program.id === settings?.harness);
  const failing = inUse && (!inUse.installed || !!inUse.message) ? inUse.id : undefined;
  useEffect(() => {
    if (failing) setKept(failing);
  }, [failing]);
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
  const botkins = currentHarness === "botkins";
  // The program behind the harness in use is dealt with here, outside More, when it is missing or failing.
  const beside = selectedProgram && (!selectedProgram.installed || selectedProgram.message || kept === selectedProgram.id) ? selectedProgram : undefined;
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
          A chat keeps its conversation when you switch.
        </T>
      </View>
      {beside && <ProgramSetup key={beside.id} program={beside} capable={capable} reload={reload} inUse />}
      <DirectoryRows rows={destinations(pages, "harness")} />
      {/* It can cost money, so it stays in sight. */}
      {botkins && engine === "botkins" && settings.cacheWarming !== undefined && (
        <Group>
          <Row
            title="Keep chats warm"
            subtitle={CACHE_WARMING_HELP}
            subtitleLines={0}
            toggled={warming?.cacheWarming === true}
            onToggle={(cacheWarming) => void holdWarming({ cacheWarming }, () => api.setPreferences({ cacheWarming }))}
          />
        </Group>
      )}
      <More>
        <Group>
          {botkins && engine !== undefined && (
            <ChoiceMenu title="Harness engine" subtitle={HARNESS_ENGINE_HELP[engine]} subtitleLines={0} value={engine} options={HARNESS_ENGINE_OPTIONS} onChange={(value) => void attempt(api.setPreferences({ harnessEngine: harnessEngineForHost(value, settings.harnessEngine) }))} />
          )}
          {settings.toolLoading !== undefined && (
            <ChoiceMenu
              title="Tool loading"
              subtitle={TOOL_LOADING_HELP[settings.toolLoading === "auto" && !botkins ? "always" : settings.toolLoading]}
              value={settings.toolLoading}
              options={TOOL_LOADING_OPTIONS}
              onChange={(value) => void attempt(api.setPreferences({ toolLoading: value as "auto" | "always" | "deferred" }))}
            />
          )}
          {botkins && engine === "botkins" && settings.codeMode !== undefined && (
            <Row
              title="Code Mode"
              subtitle={CODE_MODE_HELP}
              subtitleLines={0}
              toggled={code?.codeMode === true}
              onToggle={(codeMode) => void holdCode({ codeMode }, () => api.setPreferences({ codeMode }))}
            />
          )}
          <Row
            title="Keep prompt cache longer"
            subtitle={botkins || currentHarness === "pi" ? "An hour, where the provider allows it. Free on a plan." : "Only with Botkins or Pi"}
            toggled={cache?.longPromptCache ?? true}
            onToggle={(longPromptCache) => void holdCache({ longPromptCache }, () => api.setPreferences({ longPromptCache }))}
          />
          {settings.modelMeter !== undefined && (
            <ChoiceMenu title="Model meter" subtitle={botkins ? MODEL_METER_HELP[settings.modelMeter] : "Only with the Botkins harness"} value={settings.modelMeter} options={MODEL_METER_OPTIONS} onChange={(value) => void attempt(api.setPreferences({ modelMeter: value as "auto" | "on" | "off" }))} />
          )}
          {settings.toolCallTimeoutMinutes !== undefined && (
            <ChoiceMenu
              title="Stop a tool that runs longer than"
              subtitle="Only when it makes no progress. Busy tools keep going."
              value={String(settings.toolCallTimeoutMinutes)}
              options={(TOOL_TIMEOUT_CHOICES.includes(settings.toolCallTimeoutMinutes)
                ? TOOL_TIMEOUT_CHOICES
                : [...TOOL_TIMEOUT_CHOICES, settings.toolCallTimeoutMinutes].sort((a, b) => a - b)
              ).map(toolTimeoutOption)}
              onChange={(minutes) => void attempt(api.setPreferences({ toolCallTimeoutMinutes: Number(minutes) }))}
            />
          )}
        </Group>
        {shownPrograms.filter((program) => program !== beside).map((program) => (
          <ProgramSetup key={program.id} program={program} capable={capable} reload={reload} />
        ))}
        <InstalledPi />
      </More>
    </Page>
  );
}

/**
 * A harness that is a program of its own (Pi). With "provider-cli-setup-v1" the computer looks for
 * its command first: Install shows only when it is missing, and the command's copy can be chosen here.
 */
function ProgramSetup({ program, capable, reload, inUse }: { program: HarnessStatus; capable: boolean; reload: () => Promise<unknown>; inUse?: boolean }) {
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
              variant={inUse ? undefined : "secondary"}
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
