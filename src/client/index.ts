import type {
  FunctionArgs,
  FunctionReference,
  FunctionReturnType,
  PaginationOptions,
  PaginationResult,
} from "convex/server";

import { DEFAULT_MAX_ATTEMPTS, DEFAULT_PRUNE_BATCH } from "../shared.js";

import type {
  EmailOptions,
  EnqueueOptions,
  EnqueueResult,
  MarkFailedResult,
  MessageStatus,
  MessageView,
  Parser,
} from "./types.js";

/**
 * The component's raw message view, before the client narrows the opaque host
 * payload. `payload` is `unknown` here; the {@link Email} client runs the host
 * validator over it at its typed boundary.
 */
type RawView = {
  attempts: number;
  createdAt: number;
  error?: string;
  from: string;
  idempotencyKey?: string;
  maxAttempts: number;
  messageId: string;
  payload?: unknown;
  providerId?: string;
  status: MessageStatus;
  subjectRef?: string;
  to: string;
  transport: string;
  updatedAt: number;
};

/**
 * The email component's function references, as exposed on the host via
 * `components.email`. The host's stored `payload` is opaque here (`unknown`); the
 * {@link Email} client narrows it at its own typed boundary.
 */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- interface vs type alias is part of the published .d.ts; changing it waits for the next major
export interface EmailComponent {
  mutations: {
    enqueue: FunctionReference<
      "mutation",
      "internal",
      {
        from: string;
        idempotencyKey?: string;
        maxAttempts: number;
        messageId: string;
        payload?: unknown;
        subjectRef?: string;
        to: string;
        transport: string;
      },
      { deduplicated: boolean; messageId: string }
    >;
    markFailed: FunctionReference<
      "mutation",
      "internal",
      { error?: string; messageId: string },
      { retried: boolean; status: "failed" | "queued" }
    >;
    markSending: FunctionReference<
      "mutation",
      "internal",
      { messageId: string },
      { attempts: number }
    >;
    markSent: FunctionReference<
      "mutation",
      "internal",
      { messageId: string; providerId?: string },
      null
    >;
    prune: FunctionReference<
      "mutation",
      "internal",
      { batch: number; before?: number },
      number
    >;
  };
  queries: {
    get: FunctionReference<
      "query",
      "internal",
      { messageId: string },
      null | RawView
    >;
    listByStatus: FunctionReference<
      "query",
      "internal",
      { paginationOpts: PaginationOptions; status: MessageStatus },
      PaginationResult<RawView>
    >;
  };
}

// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- interface vs type alias is part of the published .d.ts; changing it waits for the next major
interface RunQueryCtx {
  // eslint-disable-next-line @typescript-eslint/naming-convention -- type parameter name is emitted into the published .d.ts
  runQuery<Q extends FunctionReference<"query", "internal">>(
    reference: Q,
    args: FunctionArgs<Q>,
  ): Promise<FunctionReturnType<Q>>;
}

// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- interface vs type alias is part of the published .d.ts; changing it waits for the next major
interface RunMutationCtx {
  // eslint-disable-next-line @typescript-eslint/naming-convention -- type parameter name is emitted into the published .d.ts
  runMutation<M extends FunctionReference<"mutation", "internal">>(
    reference: M,
    args: FunctionArgs<M>,
  ): Promise<FunctionReturnType<M>>;
}

/**
 * Consumer-facing client for the durable, transport-agnostic outbound email
 * queue. A host mutation enqueues a message with `enqueue` and gets its id back;
 * the host's own transport sender (JMAP, an HTTP API, an SMTP-relay shim — never
 * a vendor baked into this component) claims it (`markSending`), dispatches it,
 * and reports the outcome (`markSent` / `markFailed`); `markFailed` retries until
 * the attempt budget is spent. The component records intent and status — it never
 * calls a provider. The host owns meaning and auth: it passes opaque `to`/`from`
 * addresses, a `transport` adapter name, and an opaque `payload` the component
 * stores without inspecting. Pass `payloadValidator` to narrow that opaque data
 * to `TPayload` at the boundary — there is no unchecked cast.
 *
 * @typeParam TPayload - The host's rendered message payload type (defaults to `unknown`).
 *
 * @example
 * ```ts
 * const email = new Email<{ subject: string }>(components.email, {
 *   payloadValidator: (value) => {
 *     if (typeof value !== "object" || value === null || !("subject" in value) || typeof value.subject !== "string") {
 *       throw new Error("Expected { subject: string }");
 *     }
 *     return { subject: value.subject };
 *   },
 * });
 * const { messageId } = await email.enqueue(ctx, id, "user@example.com", "no-reply@example.org", "jmap", {
 *   payload: { subject: "Hi" },
 *   idempotencyKey: `welcome:${userId}`,
 * });
 * // ... the host's transport sender:
 * await email.markSending(ctx, messageId);
 * await email.markSent(ctx, messageId, { providerId: "jmap-123" });
 * // ... clients poll:
 * const msg = await email.get(ctx, messageId);   // typed payload
 * ```
 *
 * @see https://oss.vllnt.com/packages/convex-email
 */
export class Email<TPayload = unknown> {
  private readonly payloadValidator: Parser<TPayload> | undefined;
  private readonly maxAttempts: number;

  constructor(
    private readonly component: EmailComponent,
    options: EmailOptions<TPayload> = {},
  ) {
    this.payloadValidator = options.payloadValidator;
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  }

  /** Narrow a set opaque value through the host parser; pass it through when no parser is set. */
  private parse(value: unknown): TPayload {
    if (this.payloadValidator === undefined) {
      return value as TPayload;
    }
    return this.payloadValidator(value);
  }

  /** Project a raw component view into the typed, validated client view. */
  private view(raw: RawView): MessageView<TPayload> {
    return {
      messageId: raw.messageId,
      to: raw.to,
      // eslint-disable-next-line perfectionist/sort-objects -- callers get this view with its key order from main (Object.keys, JSON.stringify)
      from: raw.from,
      transport: raw.transport,
      // eslint-disable-next-line perfectionist/sort-objects -- callers get this view with its key order from main (Object.keys, JSON.stringify)
      status: raw.status,
      ...(raw.payload === undefined
        ? {}
        : { payload: this.parse(raw.payload) }),
      ...(raw.subjectRef === undefined ? {} : { subjectRef: raw.subjectRef }),
      ...(raw.idempotencyKey === undefined
        ? {}
        : { idempotencyKey: raw.idempotencyKey }),
      ...(raw.providerId === undefined ? {} : { providerId: raw.providerId }),
      attempts: raw.attempts,
      maxAttempts: raw.maxAttempts,
      ...(raw.error === undefined ? {} : { error: raw.error }),
      createdAt: raw.createdAt,
      updatedAt: raw.updatedAt,
    };
  }

  // eslint-disable-next-line write-good-comments/write-good-comments -- this TSDoc ships in the published .d.ts, which this change keeps identical
  /**
   * Enqueue an outbound message and return its id immediately. `messageId` is
   * host-supplied and must be unique; `to`/`from` are opaque addresses;
   * `transport` names the host-configured adapter. `opts.payload` is opaque host
   * data validated against `payloadValidator` before storage. When
   * `opts.idempotencyKey` matches an existing message the existing id is returned
   * (`deduplicated: true`) and no new row is inserted. The message starts
   * `queued`. Rejects (`INVALID_ARGUMENT`) a `messageId`, `transport`,
   * `idempotencyKey` or `subjectRef` over 512 and a `to` or `from` over 4096
   * UTF-16 code units, as JavaScript `length` counts them.
   */
  // eslint-disable-next-line max-params -- published positional signature; an options object waits for the next major
  enqueue(
    ctx: RunMutationCtx,
    messageId: string,
    to: string,
    from: string,
    transport: string,
    // eslint-disable-next-line unicorn/prevent-abbreviations -- parameter name is emitted into the published .d.ts and named in its docs
    opts: EnqueueOptions<TPayload> = {},
  ): Promise<EnqueueResult> {
    return ctx.runMutation(this.component.mutations.enqueue, {
      from,
      messageId,
      to,
      transport,
      ...(opts.payload === undefined
        ? {}
        : { payload: this.parse(opts.payload) }),
      ...(opts.subjectRef === undefined ? {} : { subjectRef: opts.subjectRef }),
      ...(opts.idempotencyKey === undefined
        ? {}
        : { idempotencyKey: opts.idempotencyKey }),
      maxAttempts: opts.maxAttempts ?? this.maxAttempts,
    });
  }

  /**
   * Claim a `queued` message for a send attempt (move it to `sending`, increment
   * `attempts`). Returns the new attempt count. Rejects a missing id, a terminal
   * message, and an already-`sending` message (claimed by another sender).
   */
  markSending(
    ctx: RunMutationCtx,
    messageId: string,
  ): Promise<{ attempts: number }> {
    return ctx.runMutation(this.component.mutations.markSending, { messageId });
  }

  /**
   * Record a successful send — the message moves to terminal `sent`, recording
   * the transport's `opts.providerId`. Idempotent against a replayed callback.
   * Rejects a missing id, an already-`failed` message, and a `providerId` over
   * 512 UTF-16 code units (`INVALID_ARGUMENT`) unless the message is already `sent`.
   */
  markSent(
    ctx: RunMutationCtx,
    messageId: string,
    // eslint-disable-next-line unicorn/prevent-abbreviations -- parameter name is emitted into the published .d.ts and named in its docs
    opts: { providerId?: string } = {},
  ): Promise<null> {
    return ctx.runMutation(this.component.mutations.markSent, {
      messageId,
      ...(opts.providerId === undefined ? {} : { providerId: opts.providerId }),
    });
  }

  /**
   * Record a failed send attempt, recording `opts.error` (cut to 2048 UTF-16 code
   * units without splitting a surrogate pair). The message returns to
   * `queued` for another attempt while attempts remain, or lands in terminal
   * `failed` once exhausted (see the returned `retried` flag). Rejects a missing
   * id and an already-terminal message.
   */
  markFailed(
    ctx: RunMutationCtx,
    messageId: string,
    // eslint-disable-next-line unicorn/prevent-abbreviations -- parameter name is emitted into the published .d.ts and named in its docs
    opts: { error?: string } = {},
  ): Promise<MarkFailedResult> {
    return ctx.runMutation(this.component.mutations.markFailed, {
      messageId,
      ...(opts.error === undefined ? {} : { error: opts.error }),
    });
  }

  /** The current envelope for `messageId`, or `null` if no such message is held. */
  async get(
    ctx: RunQueryCtx,
    messageId: string,
  ): Promise<MessageView<TPayload> | null> {
    const raw = await ctx.runQuery(this.component.queries.get, { messageId });
    // eslint-disable-next-line unicorn/no-null -- the published return type is `| null`
    return raw === null ? null : this.view(raw);
  }

  /**
   * Page messages in one `status`, oldest first. Returns the standard Convex
   * pagination envelope with each row narrowed to the typed view.
   */
  async listByStatus(
    ctx: RunQueryCtx,
    status: MessageStatus,
    paginationOpts: PaginationOptions,
  ): Promise<PaginationResult<MessageView<TPayload>>> {
    const result = await ctx.runQuery(this.component.queries.listByStatus, {
      paginationOpts,
      status,
    });
    return { ...result, page: result.page.map((raw) => this.view(raw)) };
  }

  /**
   * Delete terminal messages whose `updatedAt < before` in bounded batches,
   * oldest first. `before` defaults to 30 days before the server clock; `batch` caps each pass
   * and the sweep self-reschedules until the tail is clean. Returns the count
   * removed in the first pass. The built-in daily cron drives this automatically.
   */
  prune(
    ctx: RunMutationCtx,
    // eslint-disable-next-line unicorn/prevent-abbreviations -- parameter name is emitted into the published .d.ts and named in its docs
    opts: { batch?: number; before?: number } = {},
  ): Promise<number> {
    return ctx.runMutation(this.component.mutations.prune, {
      ...(opts.before === undefined ? {} : { before: opts.before }),
      batch: opts.batch ?? DEFAULT_PRUNE_BATCH,
    });
  }
}

export {
  type EmailOptions,
  type EnqueueOptions,
  type EnqueueResult,
  type MarkFailedResult,
  type MessageStatus,
  type MessageView,
  type Parser,
} from "./types.js";
