import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

import { jsonValue, messageStatus } from "./validators.js";

/**
 * Sandboxed table — the outbound-email queue's own concern. A `messageId` is a
 * host-opaque string that uniquely names one queued message; `to`/`from` are the
 * opaque envelope addresses; `transport` names the host-configured adapter (never
 * a baked-in vendor); `status` tracks the lifecycle. `payload` carries the opaque
 * rendered message host data (never inspected). `subjectRef` is an opaque host
 * ref (e.g. the addressee subject) for subject-centric listing; `idempotencyKey`
 * deduplicates double-enqueue; `attempts`/`maxAttempts` drive retry-vs-terminal.
 *
 * Indexes: `by_message_id` (lookup), `by_idempotency_key` (dedup), `by_status`
 * (poll a status queue oldest-first), `by_subject` (subject-centric listing), and
 * `by_status_updated` (retention sweep — prune terminal rows oldest-first).
 */
export default defineSchema({
  messages: defineTable({
    attempts: v.number(),
    createdAt: v.number(),
    error: v.optional(v.string()),
    from: v.string(),
    idempotencyKey: v.optional(v.string()),
    maxAttempts: v.number(),
    messageId: v.string(),
    payload: v.optional(jsonValue),
    providerId: v.optional(v.string()),
    status: messageStatus,
    subjectRef: v.optional(v.string()),
    to: v.string(),
    transport: v.string(),
    updatedAt: v.number(),
  })
    .index("by_message_id", ["messageId"])
    .index("by_idempotency_key", ["idempotencyKey"])
    .index("by_status", ["status", "createdAt"])
    .index("by_subject", ["subjectRef", "createdAt"])
    .index("by_status_updated", ["status", "updatedAt"]),
});
