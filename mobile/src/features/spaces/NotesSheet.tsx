// The notes of an opened panel, as a sheet the panel's floating bar opens: the panel's details,
// notes, the field to write one, and when the panel's routine refreshes it.
import { useLocalSearchParams } from "expo-router";
import { View } from "react-native";
import { myself } from "@/features/chat/people";
import { cronLabel } from "@/features/work/cron";
import { useBots, usePart } from "@/state/hooks";
import { ago } from "@/state/time";
import { EmptyState, Sheet, T } from "@/ui";
import { useSpace, useSpaceContent } from "./data";
import { lastLine } from "./logic";
import { Notes } from "./Notes";

export default function NotesSheet() {
  const { spaceId, panelId } = useLocalSearchParams<{ spaceId: string; panelId: string }>();
  const space = useSpace(spaceId);
  const panel = useSpaceContent(spaceId).content?.panels.find((one) => one.id === panelId);
  const bots = useBots();
  const me = myself(usePart("meta"));
  if (!space || !panel) return <Sheet title="Notes"><EmptyState title="This panel no longer exists." /></Sheet>;
  const bot = bots.find((one) => one.id === panel.botId);
  const routine = panel.routine;
  const meta = [bot?.name, "Updated " + ago(panel.updatedAt)].filter(Boolean).join(" · ");
  const last = lastLine(panel.last, ago);
  const empty = !(panel.notes?.length) && !(space.can === "own" || space.can === "edit");
  return (
    <Sheet title="Notes">
      <View style={{ gap: 2 }}>
        <T variant="headline" numberOfLines={2}>
          {panel.title}
        </T>
        <T variant="footnote" color="muted">
          {meta}
        </T>
        {!!last && (
          <T variant="footnote" color="faint">
            {last}
          </T>
        )}
        {!!routine && (
          <T variant="footnote" color="muted">
            {"Refreshes " + cronLabel(routine.cron).toLowerCase() + " · " + routine.timezone}
          </T>
        )}
      </View>
      {empty ? <EmptyState title="No notes yet." /> : <Notes panel={panel} space={space} me={me} label={false} />}
    </Sheet>
  );
}
