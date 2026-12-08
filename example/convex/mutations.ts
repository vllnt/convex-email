import { v } from "convex/values";

import type { MessageView } from "../../src/client/types";
import { sendViaJmap } from "../../src/jmap/send";
import { sendViaSmtp } from "../../src/smtp/send";

import { mutation, type MutationCtx } from "./_generated/server";
import { email, importEmail, strictEmail } from "./clients";
import { fakeJmapFetch, fakeSmtpTransport, jmapConfig } from "./helpers";
import { anyPayload } from "./validators";

export const enqueue = mutation({
  args: {
    from: v.string(),
    idempotencyKey: v.optional(v.string()),
    maxAttempts: v.optional(v.number()),
    messageId: v.string(),
    payload: v.optional(anyPayload),
    subjectRef: v.optional(v.string()),
    to: v.string(),
    transport: v.string(),
  },
  handler: (ctx, { from, messageId, to, transport, ...options }) =>
    email.enqueue(ctx, messageId, to, from, transport, options),
  returns: v.object({ deduplicated: v.boolean(), messageId: v.string() }),
});

export const markSending = mutation({
  args: { messageId: v.string() },
  handler: (ctx, a) => email.markSending(ctx, a.messageId),
  returns: v.object({ attempts: v.number() }),
});

export const markSent = mutation({
  args: { messageId: v.string(), providerId: v.optional(v.string()) },
  handler: (ctx, { messageId, ...options }) =>
    email.markSent(ctx, messageId, options),
  returns: v.null(),
});

export const markFailed = mutation({
  args: { error: v.optional(v.string()), messageId: v.string() },
  handler: (ctx, { messageId, ...options }) =>
    email.markFailed(ctx, messageId, options),
  returns: v.object({
    retried: v.boolean(),
    status: v.union(v.literal("queued"), v.literal("failed")),
  }),
});

export const prune = mutation({
  args: { batch: v.optional(v.number()), before: v.optional(v.number()) },
  handler: (ctx, a) => email.prune(ctx, a),
  returns: v.number(),
});

/** Named-mount variants — prove a second instance is independent. */
export const enqueueImport = mutation({
  args: { from: v.string(), messageId: v.string(), to: v.string() },
  handler: (ctx, a) =>
    importEmail.enqueue(ctx, a.messageId, a.to, a.from, "jmap"),
  returns: v.object({ deduplicated: v.boolean(), messageId: v.string() }),
});

export const pruneImport = mutation({
  args: {},
  handler: (ctx) => importEmail.prune(ctx),
  returns: v.number(),
});

/** Strict-client variants — exercise the payload validator and the retry budget. */
export const enqueueStrict = mutation({
  args: {
    idempotencyKey: v.optional(v.string()),
    messageId: v.string(),
    payload: anyPayload,
  },
  handler: (ctx, { messageId, ...options }) =>
    strictEmail.enqueue(
      ctx,
      messageId,
      "to@example.com",
      "from@example.com",
      "jmap",
      options,
    ),
  returns: v.object({ deduplicated: v.boolean(), messageId: v.string() }),
});

/**
 * Host-side note helper — writes the host's own `notes` table, outside
 * the component's sandbox, proving host/component table isolation.
 */
export const addNote = mutation({
  args: { messageId: v.string(), note: v.string() },
  handler: async (ctx, { messageId, note }) => {
    await ctx.db.insert("notes", { messageId, note });
    return null;
  },
  returns: v.null(),
});

/** One flushed message: sent or failed, plus the provider id of a sent one. */
type Outcome = {
  messageId: string;
  outcome: "failed" | "sent";
  providerId?: string;
};

/** An {@link Outcome} tagged with the transport the message went over. */
type RoutedOutcome = Outcome & { transport: string };

/** The message both adapters send, built from a queued row's payload. */
type Outgoing = { from: string; html: string; subject?: string; to: string };

const outcomeValidator = {
  messageId: v.string(),
  outcome: v.union(v.literal("sent"), v.literal("failed")),
  providerId: v.optional(v.string()),
};

/** The `subject` / `html` a queued message's payload carries, as a message to send. */
function outgoing(message: MessageView): Outgoing {
  const body =
    typeof message.payload === "object" && message.payload !== null
      ? (message.payload as { html?: string; subject?: string })
      : {};
  return {
    from: message.from,
    to: message.to,
    ...(body.subject === undefined ? {} : { subject: body.subject }),
    html: body.html ?? "<p></p>",
  };
}

/**
 * Page the `queued` backlog, claim each message (`markSending`), send it with
 * `send` (which returns the provider id), then record the outcome (`markSent`
 * with that id, or `markFailed`). Returns the per-message outcomes.
 */
async function flushQueued(
  ctx: MutationCtx,
  limit: number | undefined,
  send: (message: MessageView) => Promise<string>,
): Promise<RoutedOutcome[]> {
  const queued = await email.listByStatus(ctx, "queued", {
    cursor: null,
    numItems: limit ?? 50,
  });
  const outcomes: RoutedOutcome[] = [];
  for (const message of queued.page) {
    outcomes.push(await flushOne(ctx, message, send));
  }
  return outcomes;
}

/** Claim, send and record one queued message. */
async function flushOne(
  ctx: MutationCtx,
  message: MessageView,
  send: (message: MessageView) => Promise<string>,
): Promise<RoutedOutcome> {
  await email.markSending(ctx, message.messageId);
  try {
    const providerId = await send(message);
    await email.markSent(ctx, message.messageId, { providerId });
    return {
      messageId: message.messageId,
      outcome: "sent",
      providerId,
      transport: message.transport,
    };
  } catch (error) {
    await email.markFailed(ctx, message.messageId, { error: String(error) });
    return {
      messageId: message.messageId,
      outcome: "failed",
      transport: message.transport,
    };
  }
}

/** The outcome without its transport tag, for the single-transport flushes. */
function untagged({
  transport: _transport,
  ...outcome
}: RoutedOutcome): Outcome {
  return outcome;
}

/**
 * The host's transport sender, the wiring this component is built for: page the
 * `queued` backlog, claim each (`markSending`), send it over SMTP via the pure
 * `sendViaSmtp`, then record the outcome (`markSent` with the SMTP `providerId`,
 * or `markFailed`). In a real app this is a `"use node"` action driving
 * `createSmtpSender(config)`; here a mutation over a fake transport runs the
 * full loop under `convex-test`. Returns the per-message outcomes.
 */
export const flushQueuedOverSmtp = mutation({
  args: { limit: v.optional(v.number()) },
  handler: (ctx, { limit }) => {
    const transport = fakeSmtpTransport();
    return flushQueued(ctx, limit, (message) =>
      sendViaSmtp(transport, outgoing(message), {}).then((r) => r.messageId),
    ).then((outcomes) => outcomes.map((o) => untagged(o)));
  },
  returns: v.array(v.object(outcomeValidator)),
});

/**
 * The queue→JMAP send loop — the same wiring as `flushQueuedOverSmtp`, but over the
 * generic JMAP transport: page `queued`, claim each (`markSending`), send it over
 * JMAP via the pure `sendViaJmap`, then record the outcome. In a real app this is a
 * plain Convex action (no `"use node"`) driving `createJmapSender(config, fetch)`;
 * here a mutation over a fake `fetch` runs the full loop under `convex-test`.
 */
export const flushQueuedOverJmap = mutation({
  args: { limit: v.optional(v.number()) },
  handler: (ctx, { limit }) => {
    const fetchFn = fakeJmapFetch();
    return flushQueued(ctx, limit, (message) =>
      sendViaJmap(fetchFn, outgoing(message), jmapConfig).then(
        (r) => r.messageId,
      ),
    ).then((outcomes) => outcomes.map((o) => untagged(o)));
  },
  returns: v.array(v.object(outcomeValidator)),
});

/**
 * The multi-transport flush: one queue, routed per message by its `transport` tag
 * (`"smtp"` → the SMTP adapter, `"jmap"` → the JMAP adapter). This is the pattern a
 * host uses to support both at once — the component stores `transport` per message
 * so the sender can pick the adapter. Both fakes stand in for the real
 * host-side senders.
 */
export const flushQueuedRouted = mutation({
  args: { limit: v.optional(v.number()) },
  handler: (ctx, { limit }) => {
    const smtp = fakeSmtpTransport();
    const jmap = fakeJmapFetch();
    return flushQueued(ctx, limit, (message) =>
      (message.transport === "jmap"
        ? sendViaJmap(jmap, outgoing(message), jmapConfig)
        : sendViaSmtp(smtp, outgoing(message))
      ).then((r) => r.messageId),
    );
  },
  returns: v.array(v.object({ ...outcomeValidator, transport: v.string() })),
});
