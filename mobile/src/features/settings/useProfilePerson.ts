// Use the same picture as the person's messages, with the signed-in profile's name and email.
import { myself, OWNER } from "@/features/chat/people";
import { isAvatar } from "@/features/chat/personLook";
import { usePart } from "@/state/hooks";
import { useProfile } from "@/state/profile";

export function useProfilePerson(fallback: string) {
  const meta = usePart("meta");
  const id = myself(meta);
  const person = usePart("team")?.people?.find(p => p.id === id);
  const profile = useProfile(s => s.session);
  const member = meta?.you?.kind === "member" ? meta.you : undefined;
  const name = profile?.name || person?.name || member?.name || fallback;
  const photo = person?.avatar ?? meta?.you?.avatar;
  const emoji = useProfile(s => id === OWNER ? s.home?.profile.avatar : undefined);
  return { id, name, avatar: isAvatar(photo) ? photo : undefined, emoji, subtitle: profile?.email || (member ? "Member" : undefined) };
}
