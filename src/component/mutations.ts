import { ConvexError, getDocumentSize, v } from "convex/values";
import { api, internal } from "./_generated/api.js";
import type { Doc } from "./_generated/dataModel.js";
import { internalMutation, mutation, type MutationCtx } from "./_generated/server.js";
import {
  DEFAULT_RETENTION_MS,
  MAX_ADDRESS_LENGTH,
  MAX_ERROR_LENGTH,
  MAX_ID_LENGTH,
  MAX_PRUNE_BATCH,
} from "../shared.js";
import { jsonValue } from "./validators.js";

/** Throw `INVALID_ARGUMENT` when `value` is longer than `max` UTF-16 code units. */
function assertMaxLength(name: string, value: string | undefined, max: number) {
  if (value !== undefined && value.length > max) {
    throw new ConvexError({
      code: "INVALID_ARGUMENT",
      message: `${name} must be at most ${max} UTF-16 code units`,
    });
  }
}

/** Cut `error` to `MAX_ERROR_LENGTH` code units without splitting a surrogate pair. */
function truncateError(error: string): string {
  if (error.length <= MAX_ERROR_LENGTH) {
    return error;
  }
  const last = error.charCodeAt(MAX_ERROR_LENGTH - 1);
  const highSurrogate = last >= 0xd800 && last <= 0xdbff;
  return error.slice(0, highSurrogate ? MAX_ERROR_LENGTH - 1 : MAX_ERROR_LENGTH);
}

/**
 * Enqueue an outbound message and return its id immediately — the durable queue
 * entry. The message is inserted in `queued` state with `attempts: 0`,
 * `createdAt`/`updatedAt` stamped from the server clock (`Date.now()` inside the
 * handler — never caller-supplied). The host owns the meaning of `to`/`from`, the
 * opaque `payload`, and the `transport` adapter name — the component records the
 * intent and never calls any provider. A transport sender later claims the
 * message ({@link markSending}) and reports the outcome ({@link markSent} /
 * {@link markFailed}).
 *
 * `messageId` is host-supplied (the host names its own message). The id must be
 * unique — re-using an existing id throws
 * `ConvexError({ code: "DUPLICATE_MESSAGE" })`. When `idempotencyKey` is supplied
 * and a message already carries it, the existing message's id is returned and no
 * new row is inserted — a retried enqueue (double-submit, at-least-once delivery)
 * can never produce a duplicate send.
 *
 * @throws `ConvexError({ code: "INVALID_ARGUMENT" })` when `messageId`, `to`,
 *   `from`, `transport`, or a supplied `idempotencyKey` is an empty string; when
 *   `messageId`, `transport`, `idempotencyKey` or `subjectRef` is longer than
 *   `MAX_ID_LENGTH` (512); or when `to` or `from` is longer than
 *   `MAX_ADDRESS_LENGTH` (4096). Lengths are UTF-16 code units, as JavaScript
 *   `length` counts them.
 * @throws `ConvexError({ code: "INVALID_MAX_ATTEMPTS" })` when `maxAttempts` is
 *   not a positive integer.
 */
export const enqueue = mutation({
  args: {
    messageId: v.string(),
    to: v.string(),
    from: v.string(),
    transport: v.string(),
    payload: v.optional(jsonValue),
    subjectRef: v.optional(v.string()),
    idempotencyKey: v.optional(v.string()),
    maxAttempts: v.number(),
  },
  returns: v.object({ messageId: v.string(), deduplicated: v.boolean() }),
  handler: async (ctx, args) => {
    const fields: Array<[string, string | undefined, number]> = [
      ["messageId", args.messageId, MAX_ID_LENGTH],
      ["to", args.to, MAX_ADDRESS_LENGTH],
      ["from", args.from, MAX_ADDRESS_LENGTH],
      ["transport", args.transport, MAX_ID_LENGTH],
      ["idempotencyKey", args.idempotencyKey, MAX_ID_LENGTH],
    ];
    for (const [name, value, max] of fields) {
      if (value === "") {
        throw new ConvexError({
          code: "INVALID_ARGUMENT",
          message: `${name} must not be empty`,
        });
      }
      assertMaxLength(name, value, max);
    }
    assertMaxLength("subjectRef", args.subjectRef, MAX_ID_LENGTH);
    if (!Number.isInteger(args.maxAttempts) || args.maxAttempts < 1) {
      throw new ConvexError({
        code: "INVALID_MAX_ATTEMPTS",
        message: "maxAttempts must be a positive integer",
      });
    }
    if (args.idempotencyKey !== undefined) {
      const dupe = await ctx.db
        .query("messages")
        .withIndex("by_idempotency_key", (q) =>
          q.eq("idempotencyKey", args.idempotencyKey),
        )
        .unique();
      if (dupe !== null) {
        return { messageId: dupe.messageId, deduplicated: true };
      }
    }

    const existing = await ctx.db
      .query("messages")
      .withIndex("by_message_id", (q) => q.eq("messageId", args.messageId))
      .unique();
    if (existing !== null) {
      throw new ConvexError({
        code: "DUPLICATE_MESSAGE",
        message: `message "${args.messageId}" already exists`,
      });
    }

    const now = Date.now();
    await ctx.db.insert("messages", {
      messageId: args.messageId,
      to: args.to,
      from: args.from,
      transport: args.transport,
      status: "queued",
      payload: args.payload,
      ...(args.subjectRef === undefined ? {} : { subjectRef: args.subjectRef }),
      ...(args.idempotencyKey === undefined
        ? {}
        : { idempotencyKey: args.idempotencyKey }),
      attempts: 0,
      maxAttempts: args.maxAttempts,
      createdAt: now,
      updatedAt: now,
    });
    return { messageId: args.messageId, deduplicated: false };
  },
});

/**
 * Claim a `queued` message for a send attempt: move it to `sending` and increment
 * `attempts`. A transport sender calls this before dispatching, so concurrent
 * flushers don't double-send the same row. Re-claiming an already-`sending`
 * message is rejected (another sender owns it). A terminal message is rejected.
 *
 * @throws `ConvexError({ code: "NOT_FOUND" })` when no message has `messageId`.
 * @throws `ConvexError({ code: "TERMINAL_STATE" })` when the message is terminal.
 * @throws `ConvexError({ code: "INVALID_TRANSITION" })` when the message is
 *   already `sending` (claimed by another sender).
 */
export const markSending = mutation({
  args: { messageId: v.string() },
  returns: v.object({ attempts: v.number() }),
  handler: async (ctx, args) => {
    const msg = await ctx.db
      .query("messages")
      .withIndex("by_message_id", (q) => q.eq("messageId", args.messageId))
      .unique();
    if (msg === null) {
      throw new ConvexError({
        code: "NOT_FOUND",
        message: `message "${args.messageId}" not found`,
      });
    }
    if (msg.status === "sent" || msg.status === "failed") {
      throw new ConvexError({
        code: "TERMINAL_STATE",
        message: `message "${args.messageId}" is already ${msg.status} and cannot transition`,
      });
    }
    if (msg.status === "sending") {
      throw new ConvexError({
        code: "INVALID_TRANSITION",
        message: `message "${args.messageId}" is already sending`,
      });
    }

    const attempts = msg.attempts + 1;
    await ctx.db.patch("messages", msg._id, {
      status: "sending",
      attempts,
      updatedAt: Date.now(),
    });
    return { attempts };
  },
});

/**
 * Record a successful send — the message moves to terminal `sent`, recording the
 * transport's own `providerId` (its message handle, opaque to the component) and
 * clearing any prior `error`. Idempotent against a replayed callback: re-marking
 * an already-`sent` message is a no-op (the recorded `providerId` is preserved).
 * Any other terminal state (`failed`) is rejected — a `failed` message is final.
 *
 * @throws `ConvexError({ code: "NOT_FOUND" })` when no message has `messageId`.
 * @throws `ConvexError({ code: "INVALID_ARGUMENT" })` when `providerId` is longer
 *   than `MAX_ID_LENGTH` (512 UTF-16 code units) and the message is `queued`
 *   or `sending` (a replay on a `sent` message stays a no-op; a `failed`
 *   message throws `TERMINAL_STATE`).
 * @throws `ConvexError({ code: "TERMINAL_STATE" })` when the message is already
 *   `failed` (a final state may not be transitioned out of).
 */
export const markSent = mutation({
  args: { messageId: v.string(), providerId: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const msg = await ctx.db
      .query("messages")
      .withIndex("by_message_id", (q) => q.eq("messageId", args.messageId))
      .unique();
    if (msg === null) {
      throw new ConvexError({
        code: "NOT_FOUND",
        message: `message "${args.messageId}" not found`,
      });
    }
    if (msg.status === "sent") {
      return null;
    }
    if (msg.status === "failed") {
      throw new ConvexError({
        code: "TERMINAL_STATE",
        message: `message "${args.messageId}" is already failed and cannot transition`,
      });
    }
    assertMaxLength("providerId", args.providerId, MAX_ID_LENGTH);

    await ctx.db.patch("messages", msg._id, {
      status: "sent",
      providerId: args.providerId,
      error: undefined,
      updatedAt: Date.now(),
    });
    return null;
  },
});

/**
 * Record a failed send attempt, recording the host-supplied `error` (cut to
 * `MAX_ERROR_LENGTH`, 2048 UTF-16 code units, without splitting a surrogate
 * pair, so a long provider error never leaves a message stuck). The outcome
 * depends on the retry budget: if `attempts < maxAttempts` the message returns to
 * `queued` for another attempt (`retried: true`); once attempts are exhausted it
 * lands in terminal `failed` (`retried: false`). The host's backoff scheduler
 * re-claims a re-queued message when ready. An already-`sent` message is rejected
 * (it succeeded); an already-`failed` message is rejected (it is terminal).
 *
 * @throws `ConvexError({ code: "NOT_FOUND" })` when no message has `messageId`.
 * @throws `ConvexError({ code: "TERMINAL_STATE" })` when the message is already
 *   `sent` or `failed`.
 */
export const markFailed = mutation({
  args: { messageId: v.string(), error: v.optional(v.string()) },
  returns: v.object({ status: v.union(v.literal("queued"), v.literal("failed")), retried: v.boolean() }),
  handler: async (ctx, args) => {
    const msg = await ctx.db
      .query("messages")
      .withIndex("by_message_id", (q) => q.eq("messageId", args.messageId))
      .unique();
    if (msg === null) {
      throw new ConvexError({
        code: "NOT_FOUND",
        message: `message "${args.messageId}" not found`,
      });
    }
    if (msg.status === "sent" || msg.status === "failed") {
      throw new ConvexError({
        code: "TERMINAL_STATE",
        message: `message "${args.messageId}" is already ${msg.status} and cannot transition`,
      });
    }

    const retried = msg.attempts < msg.maxAttempts;
    const status = retried ? ("queued" as const) : ("failed" as const);
    await ctx.db.patch("messages", msg._id, {
      status,
      error: args.error === undefined ? undefined : truncateError(args.error),
      updatedAt: Date.now(),
    });
    return { status, retried };
  },
});

const pruneArgs = { before: v.optional(v.number()), batch: v.number() };

/** Check `prune` arguments and resolve the default `before` cutoff. */
function pruneCutoff(args: { before?: number; batch: number }): number {
  if (!Number.isFinite(args.batch) || !Number.isInteger(args.batch) || args.batch < 1 || args.batch > MAX_PRUNE_BATCH) {
    throw new ConvexError({ code: "INVALID_BATCH", message: `batch must be an integer between 1 and ${MAX_PRUNE_BATCH}` });
  }
  if (args.before !== undefined && !Number.isFinite(args.before)) {
    throw new ConvexError({ code: "INVALID_BEFORE", message: "before must be finite" });
  }
  return args.before ?? Date.now() - DEFAULT_RETENTION_MS;
}

/**
 * Delete terminal rows older than `before`, oldest first — `sent` then `failed`,
 * each via the `by_status_updated` index. Rows are read one at a time and the read
 * stops at `batch` rows or once the rows read reach `maxBytes`, so a pass never
 * reads more than `maxBytes` plus one row. Returns how many rows were deleted and
 * whether the pass stopped early (there may be more).
 */
async function pruneTerminal(
  ctx: MutationCtx,
  before: number,
  batch: number,
  maxBytes: number,
): Promise<{ removed: number; full: boolean }> {
  const rows: Doc<"messages">[] = [];
  let bytes = 0;
  const full = () => rows.length === batch || bytes >= maxBytes;
  // Queries are lazy: `failed` is read only if `sent` left room in the pass.
  const terminal = (status: "sent" | "failed") =>
    ctx.db
      .query("messages")
      .withIndex("by_status_updated", (q) =>
        q.eq("status", status).lt("updatedAt", before),
      );
  for (const query of [terminal("sent"), terminal("failed")]) {
    if (full()) {
      break;
    }
    for await (const row of query) {
      rows.push(row);
      bytes += getDocumentSize(row);
      if (full()) {
        break;
      }
    }
  }
  for (const row of rows) {
    await ctx.db.delete("messages", row._id);
  }
  return { removed: rows.length, full: full() };
}

/**
 * Delete up to `batch` terminal messages whose `updatedAt < before`, oldest first
 * — `sent` then `failed`, each via the `by_status_updated` index. `before`
 * defaults to `Date.now() - DEFAULT_RETENTION_MS` (30 days) when omitted. If a full
 * batch was removed there may be more, so the sweep self-reschedules through
 * `ctx.scheduler` until a short batch signals the tail is clean. Idempotent: only
 * ever removes already-terminal, past-retention rows. Queued and sending messages
 * are never pruned.
 */
export const prune = mutation({
  args: pruneArgs,
  returns: v.number(),
  handler: async (ctx, args) => {
    const before = pruneCutoff(args);
    const { removed, full } = await pruneTerminal(ctx, before, args.batch, Infinity);
    if (full) {
      await ctx.scheduler.runAfter(0, api.mutations.prune, {
        before,
        batch: args.batch,
      });
    }
    return removed;
  },
});

/**
 * The built-in cron's prune: like {@link prune}, but a pass also stops once the
 * rows it read reach `maxBytes` (then self-reschedules), so large payloads cannot
 * push one pass over the Convex per-mutation read limit. Internal: the host's
 * `prune` keeps its batch-only behavior.
 */
export const pruneBounded = internalMutation({
  args: { ...pruneArgs, maxBytes: v.number() },
  returns: v.number(),
  handler: async (ctx, args) => {
    const before = pruneCutoff(args);
    const { removed, full } = await pruneTerminal(ctx, before, args.batch, args.maxBytes);
    if (full) {
      await ctx.scheduler.runAfter(0, internal.mutations.pruneBounded, {
        before,
        batch: args.batch,
        maxBytes: args.maxBytes,
      });
    }
    return removed;
  },
});
