// `/settings/desktop`: the page of the computer Settings is for. It was a page of its own (Running)
// and is now the computer's page (`Host.tsx`), so links to it from a notification, the remote screen,
// Home or the side menu keep working and land on the one page every computer has.
import { HostPage } from "./Host";
import { useApp } from "@/state/store";
import { Page, space, T } from "@/ui";

export default function Desktop() {
  // The computer whose `meta` the phone holds is the one the rest of Settings is for.
  const id = useApp((state) => state.parts.meta?.serverId ?? state.pairing?.serverId);
  if (!id)
    return (
      <Page title="Computer">
        <T variant="callout" color="muted" center style={{ paddingVertical: space.xl }}>
          Pair with your computer first.
        </T>
      </Page>
    );
  // Keyed by the computer: after a switch, nothing of the last computer's page shows.
  return <HostPage key={id} id={id} />;
}
