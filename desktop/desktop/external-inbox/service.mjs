import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { decide } from "../external-agents/policy.mjs";
import { InboxBlobs } from "./blobs.mjs";
import { a2aBindings } from "./a2a-bindings.mjs";
import { caller, command, InboxError } from "./contract.mjs";
import { InboxRoutes } from "./routes.mjs";
import { openDatabase } from "./schema.mjs";
import { InboxStore } from "./store.mjs";
import { inboxWebhooks } from "./webhooks.mjs";

export const INBOX_DB = "external-inbox.db";
export function check(decision) {
  if (!decision.ok) throw new InboxError("FORBIDDEN", decision.reason);
  return decision;
}
function missing() { throw new InboxError("NOT_FOUND", "Inbox item not found."); }

export function mentioned(text, name) {
  const target = "@" + name.toLowerCase();
  const input = text.trimStart().toLowerCase();
  return input.startsWith(target) && (!input[target.length] || /[\s,:;.!?]/u.test(input[target.length]));
}

export function createInboxService({ dataDir, principals, botName, chatAccess, now = Date.now }) {
  const db = openDatabase(join(dataDir, INBOX_DB));
  const store = new InboxStore(db, { now });
  const routes = new InboxRoutes(db);
  const a2a = a2aBindings(db);
  const listeners = new Set();
  const accessListeners = new Set();
  const context = (principalId, botId, actor = "bot") => ({ principalId, botId, actor });
  const thread = ctx => ({ botId: ctx.botId, threadPrincipalId: ctx.principalId });
  const blobs = (ctx, actor = ctx.actor) => {
    const folder = createHash("sha256").update(caller(ctx).scope).digest("hex");
    return new InboxBlobs(join(dataDir, "external-inbox-files", folder, actor));
  };

  function externalContext(user, botId, write = false) {
    const ctx = context(user?.principalId, botId, "external");
    check(principals.authorize(user, write ? "thread.write" : "thread.read", thread(ctx)));
    if (!write) check(principals.mayReceive(ctx.principalId, botId));
    if (!botName(botId)) missing();
    return ctx;
  }
  function hostContext(principalId, botId) {
    check(principals.mayReceive(principalId, botId));
    if (!botName(botId)) missing();
    return context(principalId, botId);
  }
  const webhooks = inboxWebhooks(db, ({ principalId, botId, provenance }) => {
    const ctx = hostContext(principalId, botId);
    check(principals.recheck(provenance, "thread.read", thread(ctx)));
    return ctx;
  });
  function outboundAccess(principalId, botId, needsReply = false, chatId) {
    if (!botName(botId)) return { ok: false, reason: "This bot is no longer available." };
    const receive = principals.mayReceive(principalId, botId);
    if (!receive.ok) return receive;
    const policy = principals.effectivePolicy(principalId);
    if (chatId && chatAccess) {
      const access = chatAccess(chatId, botId, (action, id) => decide(policy, principalId, action, { id }));
      if (!access.ok) return access;
    }
    const view = decide(policy, principalId, "bot.view", { botId });
    return view.ok && needsReply ? decide(policy, principalId, "bot.send", { botId }) : view;
  }
  function resource(ctx, action, id) {
    check(decide(principals.effectivePolicy(ctx.principalId), ctx.principalId, action, { id }));
  }
  function canDeliver(provenance, event, botId) {
    const send = principals.recheck(provenance, "bot.send", { botId });
    if (!send.ok) return send;
    const id = routes.originChat(event.conversationId);
    if (id) {
      const access = outboundAccess(principals.readProvenance(provenance).principalId, botId, true, id);
      if (!access.ok || event.type !== "request") return access;
      return principals.recheck(provenance, "chat.write", { id });
    }
    const bound = routes.chatOf(event.conversationId);
    if (!bound || !chatAccess) return send;
    return chatAccess(bound, botId, (action, target) => principals.recheck(provenance, action, { id: target }));
  }
  function upload(ctx, bytes) {
    if (!(bytes instanceof Uint8Array)) throw new InboxError("INVALID_INPUT", "Attachment bytes are required.");
    const hash = createHash("sha256").update(bytes).digest("hex");
    resource(ctx, ctx.actor === "external" ? "attachment.write" : "attachment.read", hash);
    return blobs(ctx).put(bytes);
  }
  function attachment(ctx, eventId, attachmentId, requestId) {
    const row = routes.event(caller(ctx).scope, eventId);
    if (!row || (requestId && row.event.requestId !== requestId)) missing();
    const { event, provenance } = row;
    const file = event.message?.attachments.find(file => file.attachmentId === attachmentId);
    if (!file) missing();
    if (provenance) check(principals.recheck(provenance, "bot.send", thread(ctx)));
    const action = ctx.actor === "bot" && event.sender.kind === "external" ? "attachment.write" : "attachment.read";
    resource(ctx, action, file.sha256);
    resource(ctx, action, file.attachmentId);
    return { name: file.name, mediaType: file.mediaType, bytes: blobs(ctx, event.sender.kind).read(file.sha256) };
  }
  function mutate(ctx, cmd, provenance, binding, outcome) {
    if (cmd.choices) {
      if (ctx.actor !== "external" || binding || cmd.text.length > 500 || cmd.attachments?.length) {
        throw new InboxError("INVALID_INPUT", "Send a short decision with no attachments.");
      }
      check(outboundAccess(ctx.principalId, ctx.botId, true));
    }
    if (cmd.text) {
      const name = ctx.actor === "external" ? botName(ctx.botId) : principals.messageFrom(ctx.principalId)?.name;
      if (!name) missing();
      if (!mentioned(cmd.text, name)) throw new InboxError("INVALID_INPUT", `Start the message with @${name}.`);
    }
    for (const file of cmd.attachments ?? []) {
      resource(ctx, ctx.actor === "external" ? "attachment.write" : "attachment.read", file.sha256);
      if (!blobs(ctx).has(file)) throw new InboxError("INVALID_INPUT", "Upload each attachment before sending it.");
      blobs(ctx).read(file.sha256);
    }
    let appended = false;
    const result = store.mutate(ctx, cmd, receipt => {
      if (binding) a2a.bind(caller(ctx).scope, receipt, binding);
      if (outcome) a2a.answer(receipt.requestId, outcome, receipt.eventId);
      if (provenance) {
        check(canDeliver(provenance, { type: cmd.type, conversationId: receipt.conversationId }, ctx.botId));
        routes.record(receipt.eventId, provenance);
        // Later grants must not turn a one-way submission into a request for a reply.
        if (cmd.type === "request" && !outboundAccess(ctx.principalId, ctx.botId).ok) routes.keepLocal(receipt.requestId);
      }
      if (ctx.origin) routes.bind(receipt.conversationId, ctx.origin.chatId);
      appended = true;
    });
    if (appended) notify(ctx, result.eventId, cmd.type === "cancel" ? cmd.requestId : undefined);
    return result;
  }
  function notify({ principalId, botId }, eventId, cancelledRequestId) {
    for (const listener of listeners) {
      try { listener({ principalId, botId, eventId, ...(cancelledRequestId && { cancelledRequestId }) }); }
      catch (error) { console.error("Inbox notification:", error.message); }
    }
  }

  function accessChanged(removedConversationId) {
    webhooks.recheck();
    for (const listener of accessListeners) {
      try { listener(removedConversationId); }
      catch (error) { console.error("Inbox access change:", error.code ?? "INTERNAL"); }
    }
  }

  const external = Object.freeze({
    subscribeWebhook(user, botId, options, target) {
      const ctx = externalContext(user, botId);
      return webhooks.add(ctx, options, principals.provenanceFor(user), target);
    },
    unsubscribeWebhook(user, subscriptionId) {
      const row = webhooks.get(subscriptionId);
      if (!row || row.principalId !== user.principalId) missing();
      externalContext(user, row.botId);
      webhooks.remove(subscriptionId);
    },
    endRemote(user, botId, requestId, leaseId, outcome) {
      const ctx = externalContext(user, botId, true);
      externalContext(user, botId);
      recheckWaits(caller(ctx).scope);
      const provenance = principals.provenanceFor(user, { botId });
      const eventId = store.endRemote(ctx, requestId, leaseId, outcome, id => routes.record(id, provenance));
      notify(ctx, eventId, outcome === "canceled" ? requestId : undefined);
    },
    rounds: (user, botId, taskId) => a2a.rounds(caller(externalContext(user, botId)).scope, taskId),
    a2aRequest(user, botId, input, binding) {
      const ctx = externalContext(user, botId, true);
      const scope = caller(externalContext(user, botId)).scope;
      const cmd = command(input);
      if (cmd.type !== "request") throw new InboxError("INVALID_INPUT", "Expected a request.");
      const prior = a2a.message(scope, binding.messageId);
      if (prior && (prior.requestId === prior.taskId ? undefined : prior.taskId) !== binding.taskId) {
        throw new InboxError("IDEMPOTENCY_CONFLICT", "Message belongs to another task.");
      }
      const receipt = mutate(ctx, cmd, principals.provenanceFor(user, { botId }), binding);
      return a2a.lookup(receipt.requestId) ?? missing();
    },
    cancelInput(user, botId, requestId) {
      const ctx = externalContext(user, botId, true);
      externalContext(user, botId);
      a2a.cancel(caller(ctx).scope, requestId);
    },
    mutate(user, botId, input) {
      const ctx = externalContext(user, botId, true);
      const cmd = command(input);
      if (cmd.type !== "request" && cmd.type !== "cancel") check(principals.mayReceive(ctx.principalId, botId));
      try {
        return mutate(ctx, cmd, principals.provenanceFor(user, { botId }));
      } catch (error) {
        if (cmd.type !== "request" && error instanceof InboxError && error.code === "FORBIDDEN") {
          recheckWaits(caller(ctx).scope);
        }
        throw error;
      }
    },
    get: (user, botId, requestId) => store.get(externalContext(user, botId), requestId),
    read: (user, botId, options) => store.read(externalContext(user, botId), options),
    available(user, botId, options) {
      const ctx = externalContext(user, botId);
      recheckWaits(caller(ctx).scope);
      return store.available(ctx, options);
    },
    upload: (user, botId, bytes) => upload(externalContext(user, botId, true), bytes),
    attachment: (user, botId, eventId, attachmentId) => attachment(externalContext(user, botId), eventId, attachmentId),
  });

  function validate(ref) {
    const { principalId, botId, requestId, eventId } = ref;
    if (!botName(botId)) missing();
    const ctx = context(principalId, botId);
    const row = routes.event(caller(ctx).scope, eventId);
    if (!row?.provenance || row.event.requestId !== requestId || row.event.threadId !== ref.threadId ||
        row.event.conversationId !== ref.conversationId) missing();
    check(canDeliver(row.provenance, row.event, botId));
    const status = store.wait(ctx, requestId);
    if (status.state === "cancelled") throw new InboxError("INVALID_STATE", "The request was cancelled.");
    const canReply = status.requestedBy === "external" && !row.localOnly && outboundAccess(principalId, botId).ok;
    return { ...row, status, canReply };
  }
  function eligible({ event, provenance, botId, origin }) {
    if (botName(botId) && canDeliver(provenance, event, botId).ok &&
        (!event.message?.choices || outboundAccess(event.sender.id, botId, true).ok)) return true;
    // A filter alone would revive this work if the owner restored access.
    const ctx = context(event.sender.id, botId);
    if (origin) store.discardResume(ctx, event.eventId);
    else {
      const eventId = store.retireInbound(ctx, event.requestId);
      if (eventId) notify(ctx, eventId);
    }
    return false;
  }

  function recheckWaits(onlyScope) {
    let changed = false;
    // An unanswered request has no reply event to recheck. Cancel it as the original bot.
    for (const { scope, requestId, chatId } of routes.openWaits()) {
      if (onlyScope && scope !== onlyScope) continue;
      const [principalId, botId] = JSON.parse(scope);
      if (outboundAccess(principalId, botId, true, chatId).ok) continue;
      try {
        mutate(context(principalId, botId), { version: 1, type: "cancel", requestId, idempotencyKey: randomUUID() });
        changed = true;
      } catch (error) {
        // A concurrent terminal event or deletion may already have settled this request.
        if (!(error instanceof InboxError) || !["INVALID_STATE", "NOT_FOUND"].includes(error.code)) throw error;
      }
    }
    return changed;
  }
  function recheckPending() {
    let changed = recheckWaits();
    for (const item of routes.pending()) {
      if (!eligible(item)) changed = true;
    }
    return changed;
  }
  function recheck() {
    recheckPending();
    accessChanged();
  }
  try { webhooks.recheck(); recheckPending(); }
  catch (error) { store.close(); throw error; }
  const offPending = principals.onChange(recheckPending);
  const unsubscribe = principals.onChange(accessChanged);
  const host = Object.freeze({
    webhooks,
    recheckPending,
    recheck,
    canRequest: (principalId, botId, chatId) => !!botName(botId) && outboundAccess(principalId, botId, true, chatId).ok,
    send({ principalId, botId, origin }, input) {
      check(outboundAccess(principalId, botId, true, origin?.chatId));
      if (!botName(botId)) missing();
      const ctx = context(principalId, botId);
      const cmd = command(input);
      if (cmd.type !== "request" || !origin) throw new InboxError("INVALID_INPUT", "Send a request from a chat turn.");
      return mutate({ ...ctx, origin }, cmd);
    },
    cancel({ principalId, botId, chatId }, input) {
      const ctx = hostContext(principalId, botId);
      const cmd = command(input);
      if (cmd.type !== "cancel" || routes.chatOf(store.get(ctx, cmd.requestId).conversationId) !== chatId) missing();
      return mutate(ctx, cmd);
    },
    isA2A: ref => !!a2a.lookup(ref.requestId),
    respond(ref, input, outcome) {
      const { status, canReply } = validate(ref);
      const cmd = command(input);
      if (status.requestedBy !== "external" || cmd.requestId !== ref.requestId) missing();
      if ((cmd.text || cmd.attachments?.length) && !canReply) {
        throw new InboxError("FORBIDDEN", "This request cannot receive a reply.");
      }
      return mutate(context(ref.principalId, ref.botId), cmd, undefined, undefined, outcome);
    },
    wait: (principalId, botId, requestId) => store.wait(hostContext(principalId, botId), requestId),
    update(principalId, botId, requestId, origin) {
      check(outboundAccess(principalId, botId, true, origin.chatId));
      const ctx = context(principalId, botId);
      const { origin: stored } = store.wait(ctx, requestId);
      if (stored?.chatId !== origin.chatId || stored.turnId !== origin.turnId) missing();
      return routes.latestUpdate(caller(ctx).scope, requestId);
    },
    waitingTurns: () => routes.waitingTurns(),
    activity: (principalId, botIds) => routes.activity(botIds.map(id => caller(context(principalId, id)).scope)),
    openRequests: () => routes.openWaits().map(({ scope, ...item }) => {
      const [principalId, botId] = JSON.parse(scope);
      return { ...item, principalId, botId };
    }),
    upload: (principalId, botId, bytes) => upload(hostContext(principalId, botId), bytes),
    attachment(ref, attachmentId) {
      validate(ref);
      return attachment(context(ref.principalId, ref.botId), ref.eventId, attachmentId, ref.requestId);
    },
    validate,
    pending() {
      return routes.pending().filter(eligible).map(({ event, provenance, botId, ...work }) => {
        const { eventId, requestId, conversationId, threadId, requestMessageId } = event;
        const ref = { principalId: event.sender.id, botId, eventId, requestId, conversationId, threadId, requestMessageId };
        return { ...work, event, ref, chatId: routes.chatOf(conversationId) };
      });
    },
    markResumed(ref) {
      validate(ref);
      store.markResumed(context(ref.principalId, ref.botId), ref.eventId);
    },
    bind: (ref, chatId) => routes.bind(ref.conversationId, chatId),
    removeChats(chatIds) {
      for (const id of chatIds) for (const { conversationId, scope } of routes.conversations(id)) {
        const [principalId, botId] = JSON.parse(scope);
        store.removeConversation(context(principalId, botId), conversationId);
        accessChanged(conversationId);
        notify({ principalId, botId }, null);
      }
    },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    onAccessChange(fn) { accessListeners.add(fn); return () => accessListeners.delete(fn); },
  });
  return Object.freeze({ external, host, close() {
    unsubscribe();
    offPending();
    listeners.clear();
    accessListeners.clear();
    store.close();
  } });
}
