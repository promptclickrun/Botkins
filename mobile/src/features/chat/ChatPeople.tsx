// "People in this chat" ("team-people-v1"), opened by "Invite" in a chat's menu. A chat's replies
// and questions go only to its people: who started it, and who was invited here. The chat's starter
// and the owner invite and remove; someone invited can leave. The words are the desktop app's.
import { useLocalSearchParams } from "expo-router";
import { backToChats } from "@/features/all/open";
import { Alert } from "react-native";
import { inviteStatus } from "@/state/team";
import { LogOut, User, UserCheck } from "lucide-react-native";
import { useState } from "react";
import { useCan, useCapability, useChat, useOnline, usePart } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { Button, EmptyState, Group, IconTile, Row, Sheet, space, T, useTheme } from "@/ui";
import { myPlace, myself, peopleRows } from "./people";

export default function People() {
  const { colors } = useTheme();
  const { id } = useLocalSearchParams<{ id: string }>();
  const chat = useChat(id);
  const canInvite = useCan("chats", "invite");
  const capable = useCapability("team-people-v1");
  const online = useOnline();
  const meta = usePart("meta");
  const team = usePart("team");
  const people = team?.people ?? [];
  const [busy, setBusy] = useState<string | null>(null);

  if (!chat || !capable || chat.hostDispatch)
    return (
      <Sheet title="People in this chat">
        <EmptyState title={chat?.hostDispatch ? "This Teamwork chat is private" : chat ? "Update the app on your computer" : "This chat is gone"} />
      </Sheet>
    );
  const me = myself(meta);
  const place = myPlace(chat, me);
  const rows = peopleRows(people, chat, me);
  const change = async (personId: string, invite: boolean) => {
    if (busy) return;
    setBusy(personId);
    await attempt(invite ? api["link.team.inviteToChat"](chat.id, personId) : api["link.team.removeFromChat"](chat.id, personId));
    setBusy(null);
  };
  const confirm = (title: string, body: string, label: string, action: () => void) =>
    Alert.alert(title, body, [{ text: "Cancel", style: "cancel" }, { text: label, style: "destructive", onPress: action }]);
  const leave = async () => {
    const left = await attempt(api["link.team.removeFromChat"](chat.id, me).then(() => true));
    if (left) backToChats();
  };
  return (
    <Sheet title="People in this chat">
      <T variant="callout" color="muted">
        Everyone you invite can read earlier messages. Only the owner can approve private requests.
      </T>
      <Group>
        {rows.map((row) => {
          // The starter is always in. The chat's starter and the owner switch the others; anyone else only reads the list.
          const access = inviteStatus(team && "members" in team ? team : undefined, row.id, chat);
          const fixed = (row.place === "out" && (!canInvite || access === "No access")) || row.place === "starter" || place !== "manages";
          return (
            <Row
              key={row.id}
              leading={<IconTile icon={row.place === "out" ? User : UserCheck} color={colors.ink2} />}
              title={row.name}
              subtitle={[row.note, access].filter(Boolean).join(" · ")}
              toggled={row.place !== "out"}
              disabled={fixed || !online || busy !== null}
              onToggle={(on) => on ? void change(row.id, true) : confirm("Remove " + row.name + "?", "They will lose access to this chat.", "Remove", () => void change(row.id, false))}
            />
          );
        })}
      </Group>
      {place === "manages" && rows.length <= 1 && (
        <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
          There is nobody else on the team yet. Invite people in Settings › Team.
        </T>
      )}
      {place === "invited" && <Button title="Leave chat" icon={LogOut} variant="secondary" wide disabled={!online} onPress={() => confirm("Leave chat?", "You will need another invitation to return.", "Leave", () => void leave())} />}
    </Sheet>
  );
}
