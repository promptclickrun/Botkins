import type { ComponentProps } from "react";
import Composer from "./Composer";
import { useDraft, type DraftStore } from "./draftStore";

/** The message box, reading its chat's draft itself: typing draws the box again, not the whole window. */
export default function DraftComposer({ drafts, draftKey, ...props }: Omit<ComponentProps<typeof Composer>, "draft"> & { drafts: DraftStore; draftKey: string }) {
  const draft = useDraft(drafts, draftKey);
  return <Composer {...props} draft={draft} />;
}
