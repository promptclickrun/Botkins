import { useSettings } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { Group, Loading, More, Page, Row } from "@/ui";
import { CACHE_WARMING_HELP, CODE_MODE_HELP } from "../../../../desktop/src/shared/harnessEngine";
import { ChoiceMenu } from "./Chat";
import { destinations, directory } from "./directory";
import { DirectoryRows } from "./Settings";
import { useSettingsAccess } from "./SettingsGate";
import { useHeld } from "./shared";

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

/** Settings › Advanced › Tools and context. An undefined setting is one an older computer doesn't have. */
export default function ToolsAndContext() {
  const settings = useSettings();
  const pages = directory(useSettingsAccess());
  const [code, holdCode] = useHeld(settings && { codeMode: settings.codeMode });
  const [warming, holdWarming] = useHeld(settings && { cacheWarming: settings.cacheWarming });
  const [cache, holdCache] = useHeld(settings && { longPromptCache: settings.longPromptCache });
  if (!settings)
    return (
      <Page title="Tools and context">
        <Loading />
      </Page>
    );
  return (
    <Page title="Tools and context">
      <DirectoryRows rows={destinations(pages, "harness")} />
      {/* It can cost money, so it stays in sight. */}
      {settings.cacheWarming !== undefined && (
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
          {settings.toolLoading !== undefined && (
            <ChoiceMenu
              title="Tool loading"
              subtitle={TOOL_LOADING_HELP[settings.toolLoading]}
              value={settings.toolLoading}
              options={TOOL_LOADING_OPTIONS}
              onChange={(value) => void attempt(api.setPreferences({ toolLoading: value as "auto" | "always" | "deferred" }))}
            />
          )}
          {settings.codeMode !== undefined && (
            <Row
              title="Code Mode"
              subtitle={CODE_MODE_HELP}
              subtitleLines={0}
              toggled={code?.codeMode === true}
              onToggle={(codeMode) => void holdCode({ codeMode }, () => api.setPreferences({ codeMode }))}
            />
          )}
          {settings.longPromptCache !== undefined && (
            <Row
              title="Keep prompt cache longer"
              subtitle="An hour, where the provider allows it. Free on a plan."
              toggled={cache?.longPromptCache ?? true}
              onToggle={(longPromptCache) => void holdCache({ longPromptCache }, () => api.setPreferences({ longPromptCache }))}
            />
          )}
          {settings.modelMeter !== undefined && (
            <ChoiceMenu title="Model meter" subtitle={MODEL_METER_HELP[settings.modelMeter]} value={settings.modelMeter} options={MODEL_METER_OPTIONS} onChange={(value) => void attempt(api.setPreferences({ modelMeter: value as "auto" | "on" | "off" }))} />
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
      </More>
    </Page>
  );
}
