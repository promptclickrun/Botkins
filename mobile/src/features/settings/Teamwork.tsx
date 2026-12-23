// Settings › Teamwork: the selected computer's switch for local and same-owner requests.
import { useSettings } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { Group, Page, Row } from "@/ui";

export default function Teamwork() {
  const settings = useSettings();
  return (
    <Page title="Teamwork">
      <Group>
        <Row
          title="Bots ask each other for help"
          subtitle="Includes bots on your linked computers. Each computer keeps its own tool approvals."
          subtitleLines={3}
          toggled={settings?.teamwork !== false}
          disabled={!settings}
          onToggle={(teamwork) => void attempt(api.setPreferences({ teamwork }))}
        />
      </Group>
    </Page>
  );
}
