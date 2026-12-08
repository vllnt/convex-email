import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";

import { query } from "./_generated/server";
import { email, importEmail, strictEmail } from "./clients";
import { messageView, paginated } from "./validators";

export const get = query({
  args: { messageId: v.string() },
  handler: (ctx, a) => email.get(ctx, a.messageId),
  returns: v.union(v.null(), messageView),
});

export const listByStatus = query({
  args: {
    paginationOpts: paginationOptsValidator,
    status: v.union(
      v.literal("queued"),
      v.literal("sending"),
      v.literal("sent"),
      v.literal("failed"),
    ),
  },
  handler: (ctx, a) => email.listByStatus(ctx, a.status, a.paginationOpts),
  returns: paginated,
});

export const getImport = query({
  args: { messageId: v.string() },
  handler: (ctx, a) => importEmail.get(ctx, a.messageId),
  returns: v.union(v.null(), messageView),
});

export const getStrict = query({
  args: { messageId: v.string() },
  handler: (ctx, a) => strictEmail.get(ctx, a.messageId),
  returns: v.union(v.null(), messageView),
});

export const getNote = query({
  args: { messageId: v.string() },
  handler: async (ctx, { messageId }) => {
    const row = await ctx.db
      .query("notes")
      .withIndex("by_message_id", (q) => q.eq("messageId", messageId))
      .unique();
    return row?.note ?? null;
  },
  returns: v.union(v.null(), v.string()),
});
