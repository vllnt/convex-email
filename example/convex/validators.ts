import { v } from "convex/values";

/** An enqueue payload the example accepts as-is; the strict client parses it. */
export const anyPayload = v.any();

export const messageView = v.object({
  attempts: v.number(),
  createdAt: v.number(),
  error: v.optional(v.string()),
  from: v.string(),
  idempotencyKey: v.optional(v.string()),
  maxAttempts: v.number(),
  messageId: v.string(),
  payload: v.optional(anyPayload),
  providerId: v.optional(v.string()),
  status: v.union(
    v.literal("queued"),
    v.literal("sending"),
    v.literal("sent"),
    v.literal("failed"),
  ),
  subjectRef: v.optional(v.string()),
  to: v.string(),
  transport: v.string(),
  updatedAt: v.number(),
});

export const paginated = v.object({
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
});
