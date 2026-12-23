// What waits on the person, in the panel of a Main chat's pill (features/chat/Updates.tsx) and in the profile (Face spec pages 7, 28 and 40;
// the desktop's is desktop/src/face/FaceAttention.tsx). Every row stands for the original: it opens or
// answers that very request, flow, task or feed entry, so an answer anywhere clears it everywhere.
// Listing something never marks it read: opening its thread does.
import { type Href, router } from "expo-router";
import { ChevronRight, CircleAlert, CircleHelp, KeyRound, type LucideIcon, MessageCircle, Newspaper, Plug, ShieldCheck, SquareCheck, Workflow, X } from "lucide-react-native";
import { type ReactNode, useState } from "react";
import { useWindowDimensions, View } from "react-native";
import { openChat } from "@/features/chat/navigate";
import { RequestPanel } from "@/features/chat/RequestPanel";
import { isSecretField, looksSecret } from "@/features/chat/request/logic";
import type { Bot, WorkflowRun } from "@/link/types";
import { useCan } from "@/state/hooks";
import { useDismissals } from "@/state/dismissals";
import { api, attempt } from "@/state/link";
import { routeForPendingRequest } from "@/state/pushRouting";
import { BotAvatar, Button, Group, IconButton, IconTile, InlineCard, Label, Row, space, T, Tap, useTheme } from "@/ui";
import { shownText } from "@/ui/shownText";
import { type AttentionKind, attentionName, elsewhere, waitingBots } from "../../../../desktop/src/shared/faceAttention";
import { Dismissed, DismissButton } from "./Dismissed";
import { type PhoneAttention, useFaceAttention, useLooseAttention } from "./useFaceAttention";

const ICONS: Record<AttentionKind, LucideIcon> = {
  approval: ShieldCheck, question: CircleHelp, form: CircleHelp, secure: KeyRound, card: CircleHelp, connection: Plug, review: SquareCheck,
  workflow: Workflow, failure: CircleAlert, answer: MessageCircle, update: Newspaper,
};
/** Rows shown before "Show more": in a chat, and on a Home with no bots. */
const FIRST = 3;
const FIRST_HOME = 8;

/** What an item is called here. A request that asks for a secret never shows its words outside its own field. */
function titleOf({ request, title }: PhoneAttention): string {
  if (request && (request.kind === "secure" || (request.kind === "question" && looksSecret(request.title, request.label))
    || (request.kind === "form" && Object.entries(request.schema?.properties ?? {}).some(([name, field]) => isSecretField(name, field))))) return "Secure input";
  // Another computer or an agent can have written it.
  return shownText(title);
}

/** Opens the original, at its exact place. */
export function openAttention({ request, workflow, entry, task, chatId, chat, at }: PhoneAttention) {
  if (request) router.push(routeForPendingRequest(request) as unknown as Href);
  else if (workflow) router.push({ pathname: "/workflow/[id]", params: { id: workflow.workflowId, runId: workflow.id } });
  else if (entry) router.push({ pathname: "/inbox-update", params: { id: entry.id } });
  else if (task?.sharedReview) router.push({ pathname: "/work/tasks", params: { projectId: task.projectId, taskId: task.id } } as Href);
  else if (task) router.push({ pathname: "/task/[id]", params: { id: task.id } });
  else if (chatId && chat) openChat(chatId, at === undefined ? undefined : { at: String(at) });
}

/**
 * `mainId` is the Main chat it sits in: what that chat already shows is left out, and the primary's
 * also points at the other bots that need the person. Without it (the profile) everything is listed.
 */
export function FaceAttention({ bot, mainId, openBot, room, leave = (open) => open() }: {
  bot: Bot; mainId?: string; openBot?: (id: string) => void;
  /** The height its panel has: everything is listed, and the panel scrolls. */
  room?: number;
  /** Closes what it sits in before something opens. */
  leave?: (open: () => void) => void;
}) {
  const { attentionFor, dismissedFor, bots } = useFaceAttention();
  const { undo, dismiss } = useDismissals();
  const { height } = useWindowDimensions();
  const list = attentionFor(bot.id);
  const items = mainId ? elsewhere(list, mainId) : list;
  const others = mainId && openBot ? waitingBots(attentionFor, bots, bot.id) : [];
  // With nothing else to list, Main's panel keeps only Undo. The profile has Restore dismissed.
  const aside = dismissedFor(bot.id);
  const dismissed = !mainId ? aside : elsewhere(aside, mainId).filter((item) => items.length > 0 || others.length > 0 || undo.includes(item.ref!));
  if (!items.length && !others.length && !dismissed.length) return null;
  // The first decision is answered here. One on a computer that is away is a row until it is back.
  const [head] = items;
  const inline = head && head.group === "decision" && !head.offline && (head.request && !head.request.nodeJob || head.workflow) ? head : undefined;
  const rest = inline ? items.slice(1) : items;
  const asker = (item: PhoneAttention) => bots.find((entry) => entry.id === item.botId) ?? bot;
  return (
    <View accessibilityLabel="Waiting for you" style={{ gap: space.sm }}>
      {inline?.request && (
        <View>
          <RequestPanel key={inline.key} request={inline.request} bot={asker(inline)} maxHeight={room ?? Math.max(280, height * 0.55)} />
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between" }}>
            {!!inline.chat && inline.chatId !== mainId && <ThreadLink label={"Open in " + inline.chat.title} open={() => leave(() => openChat(inline.chatId!))} />}
            <DismissFirst dismiss={() => dismiss(inline.ref!)} />
          </View>
        </View>
      )}
      {inline?.workflow && <FlowDecision key={inline.key} run={inline.workflow} open={() => leave(() => openAttention(inline))} dismiss={() => dismiss(inline.ref!)} />}
      <AttentionRows items={rest} first={room ? rest.length : inline ? FIRST - 1 : FIRST} leave={leave}>
        {others.map(({ botId, count }) => {
          const other = bots.find((entry) => entry.id === botId)!;
          return <Row key={botId} leading={<BotAvatar bot={other} size={32} still state="waiting" />} title={other.name + " needs you"}
            subtitle={count > 1 ? count + " waiting" : undefined} chevron onPress={() => leave(() => openBot!(botId))} />;
        })}
      </AttentionRows>
      <Dismissed items={dismissed} />
    </View>
  );
}

/**
 * Home while it shows no bots: what waits then has no band, Main or profile to be in. Every item is a
 * row. A request's own page checks again who may answer, and that its computer is there.
 */
export function HomeAttention() {
  const { items, dismissed } = useLooseAttention();
  if (!items.length && !dismissed.length) return null;
  return (
    <View>
      {items.length > 0 && <Label>{"Waiting for you · " + items.length}</Label>}
      <AttentionRows items={items} first={FIRST_HOME} />
      <Dismissed items={dismissed} />
    </View>
  );
}

/** The items as rows, each to its original, then `children`. Those are never folded: each is a bot that waits for the person. */
function AttentionRows({ items, first, leave = (open) => open(), children = [] }: { items: PhoneAttention[]; first: number; leave?: (open: () => void) => void; children?: ReactNode[] }) {
  const [all, setAll] = useState(false);
  const canUse = useCan("today", "use");
  const shown = all ? items : items.slice(0, first);
  const more = items.length - shown.length;
  if (!shown.length && !children.length) return null;
  return (
    <>
      <Group>
        {[
          ...shown.map((item) => {
            const title = titleOf(item);
            const from = [item.request?.sourceBotName, item.request?.sourceHostName].filter(Boolean).join(" on ");
            const where = from ? shownText(from) : item.workflow?.workflowName ?? (item.chat && item.chat.title !== title ? item.chat.title : undefined);
            const seen = item.offline ? undefined : item.kind === "answer" || item.kind === "failure" && !item.task ? () => api.setChatFlags(item.chatId!, { unread: false })
              : item.entry && canUse ? () => api.boardAct(item.entry!.id, "read") : undefined;
            return <Row key={item.key} leading={<IconTile icon={ICONS[item.kind]} />} title={title} titleLines={2}
              subtitle={[attentionName(item), where, item.hostName, item.offline && "Offline"].filter(Boolean).join(" · ")} subtitleLines={2} chevron={!seen && !item.ref}
              action={seen && <IconButton icon={X} size={44} label={"Mark " + title + " as read"} onPress={() => void attempt<unknown>(seen())} /> || item.ref && <DismissButton item={item} title={title} />}
              onPress={() => leave(() => openAttention(item))} />;
          }),
          ...children,
        ]}
      </Group>
      {(more > 0 || all) && <Button title={all ? "Show fewer" : `Show ${more} more`} variant="ghost" size="sm" style={{ minHeight: 44 }} onPress={() => setAll(!all)} />}
    </>
  );
}

/** Under the decision that is answered in place, where a row has its own button. */
function DismissFirst({ dismiss }: { dismiss: () => void }) {
  return <Button title="Dismiss for today" variant="ghost" size="sm" wrapLabel style={{ minHeight: 44, marginLeft: "auto" }} onPress={dismiss} />;
}

function ThreadLink({ label, open }: { label: string; open: () => void }) {
  const { colors } = useTheme();
  return (
    <Tap onPress={open} feel="select" accessibilityRole="link" accessibilityLabel={label}
      style={{ minHeight: 44, flexDirection: "row", alignItems: "center", gap: space.xs, paddingHorizontal: space.md }}>
      <T variant="footnote" weight="600" color="accentText" style={{ flexShrink: 1 }}>{label}</T>
      <ChevronRight size={14} color={colors.accentText} />
    </Tap>
  );
}

/** A flow that waits: what it asks, with its own Approve and Reject. A note is added on the run's page. */
function FlowDecision({ run, open, dismiss }: { run: WorkflowRun; open: () => void; dismiss: () => void }) {
  const [busy, setBusy] = useState<"approved" | "rejected">();
  const pending = run.pendingApproval;
  if (!pending) return null;
  const decide = async (decision: "approved" | "rejected") => {
    if (busy) return;
    setBusy(decision);
    await attempt(api.workflowRespondApproval(run.id, pending.nodeId, decision));
    setBusy(undefined);
  };
  return (
    <InlineCard>
      <T variant="headline" weight="700">{pending.label}</T>
      <T variant="footnote" color="muted">{[run.workflowName, run.hostName].filter(Boolean).join(" · ")}</T>
      {!!pending.message && <T variant="subhead">{pending.message}</T>}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
        <Button title="Reject" variant="secondary" disabled={!!busy} loading={busy === "rejected"} style={{ flexGrow: 1, minHeight: 48 }} onPress={() => void decide("rejected")} />
        <Button title="Approve" disabled={!!busy} loading={busy === "approved"} style={{ flexGrow: 1, minHeight: 48 }} onPress={() => void decide("approved")} />
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between" }}>
        <ThreadLink label={"Open " + run.workflowName} open={open} />
        <DismissFirst dismiss={dismiss} />
      </View>
    </InlineCard>
  );
}
