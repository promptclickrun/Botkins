// Channel > Invite > Guest link, on the channel's page. It opens the guest links page (GuestLinks.tsx).
// Only for the owner, on a computer that has guest links; anyone else sees nothing here.
import { type Href, router } from "expo-router";
import { Link } from "lucide-react-native";
import { Button } from "@/ui";
import { guestMembers } from "../../../../../desktop/src/shared/guests";
import { useGuestLinks } from "./useGuestLinks";

/** Guests who are in now, for the channel's list of members. */
export const useChannelGuests = (id: string) => guestMembers(useGuestLinks(id)?.links ?? []);

export function GuestInvite({ channel }: { channel: { id: string; name: string } }) {
  const list = useGuestLinks(channel.id);
  if (!list) return null;
  const on = list.links.filter((l) => l.state === "on").length;
  return (
    <Button variant="secondary" size="sm" icon={Link} title={on ? "Guest links (" + on + ")" : "Guest link"}
      onPress={() => router.push({ pathname: "/channel-guests", params: { id: channel.id, name: channel.name } } as unknown as Href)} />
  );
}
