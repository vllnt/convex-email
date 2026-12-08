import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";

import type { Doc } from "./_generated/dataModel.js";
import { query } from "./_generated/server.js";
import { messageStatus, messageView } from "./validators.js";

/** Project a stored message row to its public view (drops internal fields). */
function view(message: Doc<"messages">) {
  return {
    from: message.from,
    messageId: message.messageId,
    status: message.status,
    to: message.to,
    transport: message.transport,
    ...(message.payload === undefined ? {} : { payload: message.payload }),
    ...(message.subjectRef === undefined
      ? {}
      : { subjectRef: message.subjectRef }),
    ...(message.idempotencyKey === undefined
      ? {}
      : { idempotencyKey: message.idempotencyKey }),
    ...(message.providerId === undefined
      ? {}
      : { providerId: message.providerId }),
    attempts: message.attempts,
    maxAttempts: message.maxAttempts,
    ...(message.error === undefined ? {} : { error: message.error }),
    createdAt: message.createdAt,
    updatedAt: message.updatedAt,
  };
}

/** The current envelope for one message, or `null` if no such id is held. */
export const get = query({
  args: { messageId: v.string() },
  handler: async (ctx, args) => {
    const message = await ctx.db
      .query("messages")
      .withIndex("by_message_id", (q) => q.eq("messageId", args.messageId))
      .unique();
    return message === null ? null : view(message);
  },
  returns: v.union(v.null(), messageView),
});

/**
 * Page messages in one `status`, oldest first via the `by_status` index. Takes
 * the standard Convex `paginationOpts` and returns the standard paginated
 * envelope (`page`, `isDone`, `continueCursor`) so the host can poll the
 * `queued` backlog to flush, watch `sending`, or audit a terminal `sent`/`failed`
 * history reactively.
 */
export const listByStatus = query({
  args: { paginationOpts: paginationOptsValidator, status: messageStatus },
  handler: async (ctx, args) => {
    const result = await ctx.db
      .query("messages")
      .withIndex("by_status", (q) => q.eq("status", args.status))
      .order("asc")
      .paginate(args.paginationOpts);
    return { ...result, page: result.page.map(view) };
  },
  returns: v.object({
    continueCursor: v.string(),
    isDone: v.boolean(),
    page: v.array(messageView),
    pageStatus: v.optional(
      v.union(
        v.literal("SplitRecommended"),
        v.literal("SplitRequired"),
        v.null(),
      ),
    ),
    splitCursor: v.optional(v.union(v.string(), v.null())),
  }),
});
