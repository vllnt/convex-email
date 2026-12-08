/** Public TypeScript surface for the email client. */

/** The four lifecycle states a message moves through. */
export type MessageStatus = "failed" | "queued" | "sending" | "sent";

/**
 * Validates and narrows the opaque stored `payload` to a host type `T` at the
 * client boundary. Receives the raw value the component returned (`unknown`) and
 * MUST return a typed `T` or throw. A Zod schema's `.parse` fits directly; a
 * `convex/values` validator has no `.parse`, so write a type guard instead. Omit
 * it to keep the value unvalidated.
 *
 * @typeParam T - The host's stored message `payload` type.
 */
export type Parser<T> = (value: unknown) => T;

/** The public envelope returned by {@link Email.get}. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- interface vs type alias is part of the published .d.ts; changing it waits for the next major
export interface MessageView<TPayload = unknown> {
  /** The number of send attempts made so far. */
  attempts: number;
  /** Absolute ms timestamp the message was enqueued. */
  createdAt: number;
  /** The host-supplied failure reason from the last failed attempt. */
  error?: string;
  /** The opaque sender address. */
  from: string;
  /** The dedup key, if the message was enqueued with one. */
  idempotencyKey?: string;
  // eslint-disable-next-line write-good-comments/write-good-comments -- this TSDoc ships in the published .d.ts, which this change keeps identical
  /** The maximum send attempts before a failure is terminal. */
  maxAttempts: number;
  /** The host-supplied id naming this message. */
  messageId: string;
  /** The opaque rendered message payload (narrowed if a `payloadValidator` is set). */
  payload?: TPayload;
  /** The transport's own message handle, recorded once `sent`. */
  providerId?: string;
  /** The current lifecycle status. */
  status: MessageStatus;
  /** An opaque host ref stored with the message (e.g. the addressee subject). No client method lists by it. */
  subjectRef?: string;
  /** The opaque destination address. */
  to: string;
  /** The host-configured transport adapter this message is routed through. */
  transport: string;
  /** Absolute ms timestamp of the last transition. */
  updatedAt: number;
}

/** The result of {@link Email.enqueue}. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- interface vs type alias is part of the published .d.ts; changing it waits for the next major
export interface EnqueueResult {
  /** True when an existing `idempotencyKey` matched and no new row was inserted. */
  deduplicated: boolean;
  /** The id of the queued message — the existing one when `deduplicated`. */
  messageId: string;
}

/** Per-call options for {@link Email.enqueue}. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- interface vs type alias is part of the published .d.ts; changing it waits for the next major
export interface EnqueueOptions<TPayload> {
  /** A dedup key — a second enqueue carrying the same key returns the existing message. */
  idempotencyKey?: string;
  /** Override the client-level `maxAttempts` for this message. */
  maxAttempts?: number;
  /** The opaque rendered message payload (validated against `payloadValidator` before storage). */
  payload?: TPayload;
  /** An opaque host ref stored with the message. No client method lists by it. */
  subjectRef?: string;
}

/** The result of {@link Email.markFailed}. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- interface vs type alias is part of the published .d.ts; changing it waits for the next major
export interface MarkFailedResult {
  /** True when the message was re-queued (attempts remained), false when terminal. */
  retried: boolean;
  /** `queued` when the message was re-queued for retry, `failed` when terminal. */
  status: "failed" | "queued";
}

/** Construction options for the {@link Email} client. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- interface vs type alias is part of the published .d.ts; changing it waits for the next major
export interface EmailOptions<TPayload> {
  // eslint-disable-next-line write-good-comments/write-good-comments -- this TSDoc ships in the published .d.ts, which this change keeps identical
  /**
   * The default maximum send attempts before a `markFailed` is terminal. Per-call
   * `enqueue` `maxAttempts` overrides it. Defaults to `DEFAULT_MAX_ATTEMPTS` (5).
   */
  maxAttempts?: number;
  /**
   * Validates/narrows a stored `payload` to `TPayload` at the boundary — applied
   * to the `payload` passed into `enqueue` (before storage) and the `payload`
   * returned by `get` / `listByStatus`. Throws on a mismatch. Omit to leave the
   * payload unvalidated.
   */
  payloadValidator?: Parser<TPayload>;
}
