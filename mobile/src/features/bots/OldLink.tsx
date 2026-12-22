// Today, Spaces, Tasks, Activity and Files have no page of their own any more: each thing is on the
// page of the bot that owns it. A link to one of the old pages waits for the computer, then goes to
// the new place (placeForOldLink in desktop/src/shared/botSpace.ts), and says so when it isn't here.
import { type Href, router, useIsFocused } from "expo-router";
import { useEffect, useRef } from "react";
import { FacePage } from "@/features/face/FacePage";
import { useApp } from "@/state/store";
import { EmptyState, Loading } from "@/ui";
import { type OldLink as Link, placeForOldLink } from "./botSpace";
import { placeHref } from "./links";

export function OldLink({ title, link }: { title: string; link: Link }) {
  const synced = useApp((state) => state.synced);
  const parts = useApp((state) => state.parts);
  // A tab that isn't open must not take the person anywhere.
  const focused = useIsFocused();
  const place = synced ? placeForOldLink(link, { bots: parts.bots ?? [], tasks: parts.tasks, board: parts.board, runs: parts.runs, chats: parts.chats, spaces: parts.spaces, panels: parts.panels }) : undefined;
  const target = place ? JSON.stringify(placeHref(place)) : undefined;
  const went = useRef(false);
  useEffect(() => {
    if (!target || !focused || went.current) return;
    went.current = true;
    router.replace(JSON.parse(target) as Href);
  }, [target, focused]);
  return (
    <FacePage title={title}>
      {place === null ? <EmptyState title="This isn't here" text="It was deleted, or it isn't shared with you." action="Open Bots" onAction={() => router.replace("/bots" as Href)} /> : <Loading />}
    </FacePage>
  );
}
