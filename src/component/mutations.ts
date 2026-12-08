import { ConvexError, getDocumentSize, v } from "convex/values";

import {
  DEFAULT_RETENTION_MS,
  MAX_ADDRESS_LENGTH,
  MAX_ERROR_LENGTH,
  MAX_ID_LENGTH,
  MAX_PRUNE_BATCH,
} from "../shared.js";

import { api, internal } from "./_generated/api.js";
import type { Doc } from "./_generated/dataModel.js";
import {
  internalMutation,
  mutation,
  type MutationCtx,
} from "./_generated/server.js";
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
  const cut = error.slice(0, MAX_ERROR_LENGTH);
  // A high surrogate left at the end lost its pair to the cut: drop it too.
  return /[\uD800-\uDBFF]$/u.test(cut) ? cut.slice(0, -1) : cut;
}

/** The message named `messageId`, or `NOT_FOUND`. */
async function requireMessage(
  ctx: MutationCtx,
  messageId: string,
): Promise<Doc<"messages">> {
  const message = await ctx.db
    .query("messages")
    .withIndex("by_message_id", (q) => q.eq("messageId", messageId))
    .unique();
  if (message === null) {
    throw new ConvexError({
      code: "NOT_FOUND",
      message: `message "${messageId}" not found`,
    });
  }
  return message;
}

/** The `enqueue` arguments the checks read. */
type EnqueueArgs = {
  from: string;
  idempotencyKey?: string;
  maxAttempts: number;
  messageId: string;
  subjectRef?: string;
  to: string;
  transport: string;
};

/** Reject `enqueue` arguments: empty or over-long identifiers, a bad `maxAttempts`. */
function validateEnqueue(args: EnqueueArgs): void {
  const fields: [string, string | undefined, number][] = [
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
}

/**
 * The `messageId` already enqueued under `idempotencyKey`, if any. Otherwise
 * rejects (`DUPLICATE_MESSAGE`) a `messageId` that is already taken.
 */
async function findDuplicate(
  ctx: MutationCtx,
  args: { idempotencyKey?: string; messageId: string },
): Promise<string | undefined> {
  if (args.idempotencyKey !== undefined) {
    const dupe = await ctx.db
      .query("messages")
      .withIndex("by_idempotency_key", (q) =>
        q.eq("idempotencyKey", args.idempotencyKey),
      )
      .unique();
    if (dupe !== null) {
      return dupe.messageId;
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
  return undefined;
}

/**
 * Enqueue an outbound message and return its id without waiting for a send — the durable queue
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
    from: v.string(),
    idempotencyKey: v.optional(v.string()),
    maxAttempts: v.number(),
    messageId: v.string(),
    payload: v.optional(jsonValue),
    subjectRef: v.optional(v.string()),
    to: v.string(),
    transport: v.string(),
  },
  handler: async (ctx, args) => {
    validateEnqueue(args);
    const dupe = await findDuplicate(ctx, args);
    if (dupe !== undefined) {
      return { deduplicated: true, messageId: dupe };
    }

    const now = Date.now();
    await ctx.db.insert("messages", {
      from: args.from,
      messageId: args.messageId,
      payload: args.payload,
      status: "queued",
      to: args.to,
      transport: args.transport,
      ...(args.subjectRef === undefined ? {} : { subjectRef: args.subjectRef }),
      ...(args.idempotencyKey === undefined
        ? {}
        : { idempotencyKey: args.idempotencyKey }),
      attempts: 0,
      createdAt: now,
      maxAttempts: args.maxAttempts,
      updatedAt: now,
    });
    return { deduplicated: false, messageId: args.messageId };
  },
  returns: v.object({ deduplicated: v.boolean(), messageId: v.string() }),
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
  handler: async (ctx, args) => {
    const message = await requireMessage(ctx, args.messageId);
    if (message.status === "sent" || message.status === "failed") {
      throw new ConvexError({
        code: "TERMINAL_STATE",
        message: `message "${args.messageId}" is already ${message.status} and cannot transition`,
      });
    }
    if (message.status === "sending") {
      throw new ConvexError({
        code: "INVALID_TRANSITION",
        message: `message "${args.messageId}" is already sending`,
      });
    }

    const attempts = message.attempts + 1;
    await ctx.db.patch("messages", message._id, {
      attempts,
      status: "sending",
      updatedAt: Date.now(),
    });
    return { attempts };
  },
  returns: v.object({ attempts: v.number() }),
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
  handler: async (ctx, args) => {
    const message = await requireMessage(ctx, args.messageId);
    if (message.status === "sent") {
      return null;
    }
    if (message.status === "failed") {
      throw new ConvexError({
        code: "TERMINAL_STATE",
        message: `message "${args.messageId}" is already failed and cannot transition`,
      });
    }
    assertMaxLength("providerId", args.providerId, MAX_ID_LENGTH);

    await ctx.db.patch("messages", message._id, {
      error: undefined,
      providerId: args.providerId,
      status: "sent",
      updatedAt: Date.now(),
    });
    return null;
  },
  returns: v.null(),
});

/**
 * Record a failed send attempt, recording the host-supplied `error` (cut to
 * `MAX_ERROR_LENGTH`, 2048 UTF-16 code units, without splitting a surrogate
 * pair, so a long provider error never leaves a message stuck). The outcome
 * depends on the retry budget: if `attempts < maxAttempts` the message returns to
 * `queued` for another attempt (`retried: true`); once attempts are exhausted it
 * lands in terminal `failed` (`retried: false`). The host's backoff scheduler
 * re-claims a re-queued message when ready. An already-`sent` message is rejected
 * (it succeeded); an already-`failed` message is rejected (a final state).
 *
 * @throws `ConvexError({ code: "NOT_FOUND" })` when no message has `messageId`.
 * @throws `ConvexError({ code: "TERMINAL_STATE" })` when the message is already
 *   `sent` or `failed`.
 */
export const markFailed = mutation({
  args: { error: v.optional(v.string()), messageId: v.string() },
  handler: async (ctx, args) => {
    const message = await requireMessage(ctx, args.messageId);
    if (message.status === "sent" || message.status === "failed") {
      throw new ConvexError({
        code: "TERMINAL_STATE",
        message: `message "${args.messageId}" is already ${message.status} and cannot transition`,
      });
    }

    const retried = message.attempts < message.maxAttempts;
    const status = retried ? ("queued" as const) : ("failed" as const);
    await ctx.db.patch("messages", message._id, {
      error: args.error === undefined ? undefined : truncateError(args.error),
      status,
      updatedAt: Date.now(),
    });
    return { retried, status };
  },
  returns: v.object({
    retried: v.boolean(),
    status: v.union(v.literal("queued"), v.literal("failed")),
  }),
});

const pruneArgs = { batch: v.number(), before: v.optional(v.number()) };

/** Check `prune` arguments and resolve the default `before` cutoff. */
function pruneCutoff(args: { batch: number; before?: number }): number {
  if (
    !Number.isFinite(args.batch) ||
    !Number.isInteger(args.batch) ||
    args.batch < 1 ||
    args.batch > MAX_PRUNE_BATCH
  ) {
    throw new ConvexError({
      code: "INVALID_BATCH",
      message: `batch must be an integer between 1 and ${MAX_PRUNE_BATCH}`,
    });
  }
  if (args.before !== undefined && !Number.isFinite(args.before)) {
    throw new ConvexError({
      code: "INVALID_BEFORE",
      message: "before must be finite",
    });
  }
  return args.before ?? Date.now() - DEFAULT_RETENTION_MS;
}

/**
 * Read terminal rows older than `before`, oldest first — `sent` then `failed`,
 * each via the `by_status_updated` index. Rows are read one at a time and the read
 * stops at `batch` rows or once the rows read reach `maxBytes`, so a pass never
 * reads more than `maxBytes` plus one row. `full` says the read hit a limit
 * (there may be more).
 */
async function readTerminal(
  ctx: MutationCtx,
  before: number,
  { batch, maxBytes }: { batch: number; maxBytes: number },
): Promise<{ full: boolean; rows: Doc<"messages">[] }> {
  const rows: Doc<"messages">[] = [];
  let bytes = 0;
  const full = () => rows.length === batch || bytes >= maxBytes;
  // Queries are lazy: `failed` is read only if `sent` left room in the pass.
  const terminal = (status: "failed" | "sent") =>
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
  return { full: full(), rows };
}

/** Delete what {@link readTerminal} reads; returns the count of deleted rows and whether the pass hit a limit. */
async function pruneTerminal(
  ctx: MutationCtx,
  before: number,
  limits: { batch: number; maxBytes: number },
): Promise<{ full: boolean; removed: number }> {
  const { full, rows } = await readTerminal(ctx, before, limits);
  for (const row of rows) {
    await ctx.db.delete("messages", row._id);
  }
  return { full, removed: rows.length };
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
  handler: async (ctx, args) => {
    const before = pruneCutoff(args);
    const { full, removed } = await pruneTerminal(ctx, before, {
      batch: args.batch,
      maxBytes: Infinity,
    });
    if (full) {
      await ctx.scheduler.runAfter(0, api.mutations.prune, {
        batch: args.batch,
        before,
      });
    }
    return removed;
  },
  returns: v.number(),
});

/**
 * The built-in cron's prune: like {@link prune}, but a pass also stops once the
 * rows it read reach `maxBytes` (then self-reschedules), so large payloads cannot
 * push one pass over the Convex per-mutation read limit. Internal: the host's
 * `prune` keeps its batch-only behavior.
 */
export const pruneBounded = internalMutation({
  args: { ...pruneArgs, maxBytes: v.number() },
  handler: async (ctx, args) => {
    const before = pruneCutoff(args);
    const { full, removed } = await pruneTerminal(ctx, before, {
      batch: args.batch,
      maxBytes: args.maxBytes,
    });
    if (full) {
      await ctx.scheduler.runAfter(0, internal.mutations.pruneBounded, {
        batch: args.batch,
        before,
        maxBytes: args.maxBytes,
      });
    }
    return removed;
  },
  returns: v.number(),
});
