import type { FunctionReference } from "convex/server";
import { ConvexError, type Infer, v } from "convex/values";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { Email } from "../../src/client";
import { internalMutation } from "../../src/component/_generated/server";
import crons, {
  PRUNE_BATCH,
  PRUNE_INTERVAL,
  PRUNE_MAX_BYTES,
} from "../../src/component/crons";
import componentSchema from "../../src/component/schema";
import {
  DEFAULT_RETENTION_MS,
  MAX_ADDRESS_LENGTH,
  MAX_ERROR_LENGTH,
  MAX_ID_LENGTH,
} from "../../src/shared";
import { register } from "../../src/test";

import { api, components } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
const componentModules = import.meta.glob("../../src/component/**/*.ts");

/** Valid `enqueue` arguments; a test spreads these, then overrides one field. */
const ENQUEUE_DEFAULTS = {
  from: "no-reply@example.org",
  messageId: "m1",
  to: "user@example.com",
  transport: "jmap",
};

function setup() {
  const t = convexTest(schema, modules);
  register(t); // default "email" mount
  register(t, "imports"); // second named mount — proves mount-safety
  return t;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("email — happy path (the durable send queue)", () => {
  test("enqueue → markSending → markSent walks the full lifecycle", async () => {
    const t = setup();
    const { deduplicated, messageId } = await t.mutation(
      api.mutations.enqueue,
      {
        from: "no-reply@example.org",
        messageId: "m1",
        payload: { html: "<p>Welcome</p>", subject: "Hi" },
        subjectRef: "subject_42",
        to: "user@example.com",
        transport: "jmap",
      },
    );
    expect(messageId).toBe("m1");
    expect(deduplicated).toBe(false);

    const queued = await t.query(api.queries.get, { messageId: "m1" });
    expect(queued?.status).toBe("queued");
    expect(queued?.to).toBe("user@example.com");
    expect(queued?.from).toBe("no-reply@example.org");
    expect(queued?.transport).toBe("jmap");
    expect(queued?.payload).toEqual({ html: "<p>Welcome</p>", subject: "Hi" });
    expect(queued?.subjectRef).toBe("subject_42");
    expect(queued?.attempts).toBe(0);
    expect(queued?.maxAttempts).toBe(5);
    expect(queued?.providerId).toBeUndefined();
    expect(queued?.createdAt).toBe(0);

    vi.setSystemTime(1000);
    const claim = await t.mutation(api.mutations.markSending, {
      messageId: "m1",
    });
    expect(claim.attempts).toBe(1);
    const sending = await t.query(api.queries.get, { messageId: "m1" });
    expect(sending?.status).toBe("sending");
    expect(sending?.attempts).toBe(1);
    expect(sending?.updatedAt).toBe(1000);

    vi.setSystemTime(2000);
    await t.mutation(api.mutations.markSent, {
      messageId: "m1",
      providerId: "jmap-abc",
    });
    const sent = await t.query(api.queries.get, { messageId: "m1" });
    expect(sent?.status).toBe("sent");
    expect(sent?.providerId).toBe("jmap-abc");
    expect(sent?.error).toBeUndefined();
    expect(sent?.updatedAt).toBe(2000);
  });

  test("markSent clears a prior error from an earlier failed attempt", async () => {
    const t = setup();
    await t.mutation(api.mutations.enqueue, {
      from: "f@example.com",
      messageId: "m_retry",
      to: "u@example.com",
      transport: "jmap",
    });
    await t.mutation(api.mutations.markSending, { messageId: "m_retry" });
    const failed = await t.mutation(api.mutations.markFailed, {
      error: "transient 421",
      messageId: "m_retry",
    });
    expect(failed.status).toBe("queued");
    expect(failed.retried).toBe(true);
    // second attempt succeeds
    await t.mutation(api.mutations.markSending, { messageId: "m_retry" });
    await t.mutation(api.mutations.markSent, { messageId: "m_retry" });
    const message = await t.query(api.queries.get, { messageId: "m_retry" });
    expect(message?.status).toBe("sent");
    expect(message?.error).toBeUndefined();
    expect(message?.attempts).toBe(2);
  });

  test("markSent is idempotent on an already-sent message (replayed callback)", async () => {
    const t = setup();
    await t.mutation(api.mutations.enqueue, {
      from: "f@example.com",
      messageId: "m_dup_sent",
      to: "u@example.com",
      transport: "jmap",
    });
    await t.mutation(api.mutations.markSending, { messageId: "m_dup_sent" });
    await t.mutation(api.mutations.markSent, {
      messageId: "m_dup_sent",
      providerId: "p1",
    });
    const first = await t.query(api.queries.get, { messageId: "m_dup_sent" });
    vi.setSystemTime(500);
    await t.mutation(api.mutations.markSent, {
      messageId: "m_dup_sent",
      providerId: "p2",
    });
    const message = await t.query(api.queries.get, { messageId: "m_dup_sent" });
    expect(message?.status).toBe("sent");
    // the original providerId is preserved; the no-op did not overwrite or advance time
    expect(message?.providerId).toBe("p1");
    expect(message?.updatedAt).toBe(first?.updatedAt);
    expect(message?.updatedAt).toBeLessThan(500);
  });

  test("enqueue with no payload records an undefined payload", async () => {
    const t = setup();
    await t.mutation(api.mutations.enqueue, {
      from: "f@example.com",
      messageId: "m_nopay",
      to: "u@example.com",
      transport: "jmap",
    });
    const message = await t.query(api.queries.get, { messageId: "m_nopay" });
    expect(message?.payload).toBeUndefined();
  });

  test("the client view leaves unset optional fields out", async () => {
    const t = setup();
    await t.mutation(api.mutations.enqueue, {
      from: "f@example.com",
      messageId: "m_bare",
      to: "u@example.com",
      transport: "jmap",
    });
    const optional = [
      "payload",
      "subjectRef",
      "idempotencyKey",
      "providerId",
      "error",
    ];
    const present = await t.run(async (ctx) => {
      const client = new Email(components.email);
      const message = await client.get(ctx, "m_bare");
      const listed = await client.listByStatus(ctx, "queued", {
        cursor: null,
        numItems: 10,
      });
      return [message, listed.page[0]].map((view) => ({
        keys: optional.filter((key) => key in (view ?? {})),
        messageId: view?.messageId,
      }));
    });
    expect(present).toEqual([
      { keys: [], messageId: "m_bare" },
      { keys: [], messageId: "m_bare" },
    ]);
  });
});

describe("email — client view key order", () => {
  test("get and listByStatus return the view keys in main's order", async () => {
    const t = setup();
    await t.mutation(api.mutations.enqueue, {
      ...ENQUEUE_DEFAULTS,
      idempotencyKey: "k_order",
      payload: { html: "<p>h</p>", subject: "s" },
      subjectRef: "user:1",
    });
    await t.mutation(api.mutations.markSending, { messageId: "m1" });
    await t.mutation(api.mutations.markFailed, {
      error: "boom",
      messageId: "m1",
    });
    await t.mutation(api.mutations.markSending, { messageId: "m1" });
    await t.mutation(api.mutations.markSent, {
      messageId: "m1",
      providerId: "p1",
    });
    // The order `view()` builds on main; a key a view lacks is skipped.
    const order = [
      "messageId",
      "to",
      "from",
      "transport",
      "status",
      "payload",
      "subjectRef",
      "idempotencyKey",
      "providerId",
      "attempts",
      "maxAttempts",
      "error",
      "createdAt",
      "updatedAt",
    ];
    const keys = await t.run(async (ctx) => {
      const client = new Email(components.email);
      const message = await client.get(ctx, "m1");
      const listed = await client.listByStatus(ctx, "sent", {
        cursor: null,
        numItems: 10,
      });
      return [message, listed.page[0]].map((view) => Object.keys(view ?? {}));
    });
    const [fromGet = [], fromList = []] = keys;
    expect(fromGet).toEqual(order.filter((key) => fromGet.includes(key)));
    expect(fromList).toEqual(fromGet);
    expect(fromGet).toEqual(expect.arrayContaining(["payload", "providerId"]));
  });
});

describe("email — retry / backoff budget", () => {
  test("markFailed re-queues until maxAttempts is exhausted, then is terminal", async () => {
    const t = setup();
    // strict client caps maxAttempts at 2
    await t.mutation(api.mutations.enqueueStrict, {
      messageId: "m_burn",
      payload: { html: "h", subject: "s" },
    });
    // attempt 1 fails → re-queued
    await t.mutation(api.mutations.markSending, { messageId: "m_burn" });
    const first = await t.mutation(api.mutations.markFailed, {
      error: "e1",
      messageId: "m_burn",
    });
    expect(first).toEqual({ retried: true, status: "queued" });
    // attempt 2 fails → attempts (2) === maxAttempts (2) → terminal failed
    await t.mutation(api.mutations.markSending, { messageId: "m_burn" });
    const second = await t.mutation(api.mutations.markFailed, {
      error: "e2",
      messageId: "m_burn",
    });
    expect(second).toEqual({ retried: false, status: "failed" });
    const message = await t.query(api.queries.getStrict, {
      messageId: "m_burn",
    });
    expect(message?.status).toBe("failed");
    expect(message?.error).toBe("e2");
    expect(message?.attempts).toBe(2);
  });
});

describe("email — idempotency (dedup prevents double-enqueue)", () => {
  test("a second enqueue with the same idempotencyKey returns the existing message", async () => {
    const t = setup();
    const first = await t.mutation(api.mutations.enqueue, {
      from: "f@example.com",
      idempotencyKey: "welcome:user_7",
      messageId: "m_idem_1",
      to: "u@example.com",
      transport: "jmap",
    });
    expect(first.deduplicated).toBe(false);
    // a retried submit under a different messageId, same key → no new row
    const second = await t.mutation(api.mutations.enqueue, {
      from: "f@example.com",
      idempotencyKey: "welcome:user_7",
      messageId: "m_idem_2",
      to: "u@example.com",
      transport: "jmap",
    });
    expect(second).toEqual({ deduplicated: true, messageId: "m_idem_1" });
    // the second id never landed
    expect(
      await t.query(api.queries.get, { messageId: "m_idem_2" }),
    ).toBeNull();
    // one queued message only
    const queued = await t.query(api.queries.listByStatus, {
      paginationOpts: { cursor: null, numItems: 10 },
      status: "queued",
    });
    expect(queued.page).toHaveLength(1);
  });

  test("dedup works through the strict client too", async () => {
    const t = setup();
    await t.mutation(api.mutations.enqueueStrict, {
      idempotencyKey: "k",
      messageId: "s_idem_1",
      payload: { html: "h", subject: "s" },
    });
    const again = await t.mutation(api.mutations.enqueueStrict, {
      idempotencyKey: "k",
      messageId: "s_idem_2",
      payload: { html: "h", subject: "s" },
    });
    expect(again).toEqual({ deduplicated: true, messageId: "s_idem_1" });
  });
});

describe("email — adversarial transitions", () => {
  test("get on a missing id returns null", async () => {
    const t = setup();
    expect(await t.query(api.queries.get, { messageId: "ghost" })).toBeNull();
  });

  test("markSent on a missing id throws NOT_FOUND", async () => {
    const t = setup();
    await expect(
      t.mutation(api.mutations.markSent, { messageId: "ghost" }),
    ).rejects.toThrow(/not found/);
  });

  test("markSending on a missing id throws NOT_FOUND", async () => {
    const t = setup();
    await expect(
      t.mutation(api.mutations.markSending, { messageId: "ghost" }),
    ).rejects.toThrow(/not found/);
  });

  test("markFailed on a missing id throws NOT_FOUND", async () => {
    const t = setup();
    await expect(
      t.mutation(api.mutations.markFailed, { messageId: "ghost" }),
    ).rejects.toThrow(/not found/);
  });

  test("a duplicate enqueue (no key) throws DUPLICATE_MESSAGE", async () => {
    const t = setup();
    await t.mutation(api.mutations.enqueue, {
      from: "f@example.com",
      messageId: "dup",
      to: "u@example.com",
      transport: "jmap",
    });
    await expect(
      t.mutation(api.mutations.enqueue, {
        from: "f@example.com",
        messageId: "dup",
        to: "u@example.com",
        transport: "jmap",
      }),
    ).rejects.toThrow(/already exists/);
  });

  test("markSending a second time is rejected (another sender owns it)", async () => {
    const t = setup();
    await t.mutation(api.mutations.enqueue, {
      from: "f@example.com",
      messageId: "m_claim",
      to: "u@example.com",
      transport: "jmap",
    });
    await t.mutation(api.mutations.markSending, { messageId: "m_claim" });
    await expect(
      t.mutation(api.mutations.markSending, { messageId: "m_claim" }),
    ).rejects.toThrow(/already sending/);
  });

  test("markSent out of a failed (terminal) state is rejected", async () => {
    const t = setup();
    await t.mutation(api.mutations.enqueueStrict, {
      messageId: "term_f",
      payload: { html: "h", subject: "s" },
    });
    // burn both attempts → terminal failed
    await t.mutation(api.mutations.markSending, { messageId: "term_f" });
    await t.mutation(api.mutations.markFailed, { messageId: "term_f" });
    await t.mutation(api.mutations.markSending, { messageId: "term_f" });
    await t.mutation(api.mutations.markFailed, { messageId: "term_f" });
    await expect(
      t.mutation(api.mutations.markSent, { messageId: "term_f" }),
    ).rejects.toThrow(/already failed/);
  });

  test("markFailed out of a sent (terminal) state is rejected", async () => {
    const t = setup();
    await t.mutation(api.mutations.enqueue, {
      from: "f@example.com",
      messageId: "term_s",
      to: "u@example.com",
      transport: "jmap",
    });
    await t.mutation(api.mutations.markSending, { messageId: "term_s" });
    await t.mutation(api.mutations.markSent, { messageId: "term_s" });
    await expect(
      t.mutation(api.mutations.markFailed, {
        error: "late",
        messageId: "term_s",
      }),
    ).rejects.toThrow(/already sent/);
    // the original outcome is preserved
    const message = await t.query(api.queries.get, { messageId: "term_s" });
    expect(message?.status).toBe("sent");
  });

  test("markSending on a terminal message is rejected", async () => {
    const t = setup();
    await t.mutation(api.mutations.enqueue, {
      from: "f@example.com",
      messageId: "term_r",
      to: "u@example.com",
      transport: "jmap",
    });
    await t.mutation(api.mutations.markSending, { messageId: "term_r" });
    await t.mutation(api.mutations.markSent, { messageId: "term_r" });
    await expect(
      t.mutation(api.mutations.markSending, { messageId: "term_r" }),
    ).rejects.toThrow(/already sent/);
  });
});

describe("email — concurrency", () => {
  test("two senders claiming the same queued message yield one winner", async () => {
    const t = setup();
    await t.mutation(api.mutations.enqueue, {
      from: "f@example.com",
      messageId: "race",
      to: "u@example.com",
      transport: "jmap",
    });
    const results = await Promise.allSettled([
      t.mutation(api.mutations.markSending, { messageId: "race" }),
      t.mutation(api.mutations.markSending, { messageId: "race" }),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
  });
});

describe("email — listByStatus (paginated polling)", () => {
  test("pages messages in one status, oldest first", async () => {
    const t = setup();
    await t.mutation(api.mutations.enqueue, {
      from: "f@example.com",
      messageId: "p1",
      to: "u@example.com",
      transport: "jmap",
    });
    vi.setSystemTime(10);
    await t.mutation(api.mutations.enqueue, {
      from: "f@example.com",
      messageId: "p2",
      to: "u@example.com",
      transport: "jmap",
    });
    vi.setSystemTime(20);
    await t.mutation(api.mutations.enqueue, {
      from: "f@example.com",
      messageId: "p3",
      to: "u@example.com",
      transport: "jmap",
    });
    // move one out of queued
    await t.mutation(api.mutations.markSending, { messageId: "p2" });

    const queued = await t.query(api.queries.listByStatus, {
      paginationOpts: { cursor: null, numItems: 10 },
      status: "queued",
    });
    expect(queued.page.map((m) => m.messageId)).toEqual(["p1", "p3"]);
    expect(queued.isDone).toBe(true);

    const sending = await t.query(api.queries.listByStatus, {
      paginationOpts: { cursor: null, numItems: 10 },
      status: "sending",
    });
    expect(sending.page.map((m) => m.messageId)).toEqual(["p2"]);
  });

  test("respects the page size and returns a continue cursor", async () => {
    const t = setup();
    for (const index of Array.from({ length: 3 }).keys()) {
      vi.setSystemTime(index);
      await t.mutation(api.mutations.enqueue, {
        from: "f@example.com",
        messageId: `q${index}`,
        to: "u@example.com",
        transport: "jmap",
      });
    }
    const first = await t.query(api.queries.listByStatus, {
      paginationOpts: { cursor: null, numItems: 2 },
      status: "queued",
    });
    expect(first.page).toHaveLength(2);
    expect(first.isDone).toBe(false);
    const second = await t.query(api.queries.listByStatus, {
      paginationOpts: { cursor: first.continueCursor, numItems: 2 },
      status: "queued",
    });
    expect(second.page).toHaveLength(1);
    expect(second.isDone).toBe(true);
  });

  test("listByStatus on an empty status returns an empty done page", async () => {
    const t = setup();
    const r = await t.query(api.queries.listByStatus, {
      paginationOpts: { cursor: null, numItems: 10 },
      status: "sent",
    });
    expect(r.page).toEqual([]);
    expect(r.isDone).toBe(true);
  });
});

describe("email — host payload validator (strict client)", () => {
  test("a valid payload round-trips through the strict client", async () => {
    const t = setup();
    await t.mutation(api.mutations.enqueueStrict, {
      messageId: "s_ok",
      payload: { html: "<p>x</p>", subject: "Hello" },
    });
    const message = await t.query(api.queries.getStrict, { messageId: "s_ok" });
    expect(message?.payload).toEqual({ html: "<p>x</p>", subject: "Hello" });
  });

  test("a payload failing the host validator is rejected before storage", async () => {
    const t = setup();
    await expect(
      t.mutation(api.mutations.enqueueStrict, {
        messageId: "s_bad",
        payload: { subject: "no html" },
      }),
    ).rejects.toThrow(/invalid payload/);
    expect(await t.query(api.queries.get, { messageId: "s_bad" })).toBeNull();
  });
});

describe("email — mount-safety (independent named mount)", () => {
  test("the same messageId in two mounts is independent", async () => {
    const t = setup();
    await t.mutation(api.mutations.enqueue, {
      from: "f@example.com",
      messageId: "shared",
      to: "main@example.com",
      transport: "jmap",
    });
    const r = await t.mutation(api.mutations.enqueueImport, {
      from: "f@example.com",
      messageId: "shared",
      to: "import@example.com",
    });
    expect(r.messageId).toBe("shared");
    expect(r.deduplicated).toBe(false);
    await expect(
      t.query(api.queries.get, { messageId: "shared" }),
    ).resolves.toHaveProperty("to", "main@example.com");
    await expect(
      t
        .query(api.queries.getImport, { messageId: "shared" })
        .then((result) => result?.to),
    ).resolves.toBe("import@example.com");
    expect(await t.mutation(api.mutations.pruneImport, {})).toBe(0);
  });
});

describe("email — prune (bounded + self-rescheduling)", () => {
  test("prunes only terminal messages past the cutoff", async () => {
    const t = setup();
    // terminal sent + old
    await t.mutation(api.mutations.enqueue, {
      from: "f@example.com",
      messageId: "old_sent",
      to: "u@example.com",
      transport: "jmap",
    });
    await t.mutation(api.mutations.markSending, { messageId: "old_sent" });
    await t.mutation(api.mutations.markSent, { messageId: "old_sent" });
    // terminal failed + old (cap attempts at 1 via the strict client's budget=2: two fails)
    await t.mutation(api.mutations.enqueueStrict, {
      messageId: "old_fail",
      payload: { html: "h", subject: "s" },
    });
    await t.mutation(api.mutations.markSending, { messageId: "old_fail" });
    await t.mutation(api.mutations.markFailed, { messageId: "old_fail" });
    await t.mutation(api.mutations.markSending, { messageId: "old_fail" });
    await t.mutation(api.mutations.markFailed, { messageId: "old_fail" });
    // queued (never pruned) + a fresh terminal after the cutoff
    await t.mutation(api.mutations.enqueue, {
      from: "f@example.com",
      messageId: "still_queued",
      to: "u@example.com",
      transport: "jmap",
    });
    vi.setSystemTime(1000);
    await t.mutation(api.mutations.enqueue, {
      from: "f@example.com",
      messageId: "new_sent",
      to: "u@example.com",
      transport: "jmap",
    });
    await t.mutation(api.mutations.markSending, { messageId: "new_sent" });
    await t.mutation(api.mutations.markSent, { messageId: "new_sent" });

    const removed = await t.mutation(api.mutations.prune, {
      batch: 200,
      before: 100,
    });
    expect(removed).toBe(2);
    expect(
      await t.query(api.queries.get, { messageId: "old_sent" }),
    ).toBeNull();
    expect(
      await t.query(api.queries.get, { messageId: "old_fail" }),
    ).toBeNull();
    expect(
      await t.query(api.queries.get, { messageId: "still_queued" }),
    ).not.toBeNull();
    expect(
      await t.query(api.queries.get, { messageId: "new_sent" }),
    ).not.toBeNull();
  });

  test("prune with no cutoff honors the 30-day retention window", async () => {
    const t = setup();
    await t.mutation(api.mutations.enqueue, {
      from: "f@example.com",
      messageId: "d",
      to: "u@example.com",
      transport: "jmap",
    });
    await t.mutation(api.mutations.markSending, { messageId: "d" });
    await t.mutation(api.mutations.markSent, { messageId: "d" });
    const sent = await t.query(api.queries.get, { messageId: "d" });
    expect(sent?.status).toBe("sent");
    const sentAt = sent?.updatedAt ?? Number.NaN;
    vi.setSystemTime(sentAt + 2_592_000_000);
    expect(await t.mutation(api.mutations.prune, {})).toBe(0);
    vi.setSystemTime(sentAt + 2_592_000_001);
    expect(await t.mutation(api.mutations.prune, {})).toBe(1);
  });

  test.each(["messageId", "to", "from", "transport", "idempotencyKey"])(
    "enqueue rejects an empty %s",
    async (field) => {
      const t = setup();
      const args = { ...ENQUEUE_DEFAULTS, [field]: "" };
      await expect(t.mutation(api.mutations.enqueue, args)).rejects.toThrow(
        /INVALID_ARGUMENT/,
      );
      expect(await t.query(api.queries.get, { messageId: "m1" })).toBeNull();
    },
  );

  test.each([Number.NaN, 0, -1, 1.5])(
    "enqueue rejects invalid maxAttempts %s",
    async (maxAttempts) => {
      const t = setup();
      await expect(
        t.mutation(api.mutations.enqueue, {
          from: "no-reply@example.org",
          maxAttempts,
          messageId: "m1",
          to: "user@example.com",
          transport: "jmap",
        }),
      ).rejects.toThrow(/INVALID_MAX_ATTEMPTS/);
    },
  );

  test.each([Number.NaN, 0, -1, 1.5, 501])(
    "rejects invalid batch %s",
    async (batch) => {
      const t = setup();
      await expect(t.mutation(api.mutations.prune, { batch })).rejects.toThrow(
        /INVALID_BATCH|integer between/,
      );
    },
  );

  test("rejects a non-finite cutoff", async () => {
    const t = setup();
    await expect(
      t.mutation(api.mutations.prune, { before: Number.NaN }),
    ).rejects.toThrow(/INVALID_BEFORE|finite/);
  });

  test("prune on an empty table returns 0", async () => {
    const t = setup();
    expect(
      await t.mutation(api.mutations.prune, { batch: 200, before: 9_999_999 }),
    ).toBe(0);
  });

  test("prune above the batch size self-reschedules and clears the whole tail", async () => {
    const t = setup();
    for (const index of Array.from({ length: 5 }).keys()) {
      await t.mutation(api.mutations.enqueue, {
        from: "f@example.com",
        messageId: `t${index}`,
        to: "u@example.com",
        transport: "jmap",
      });
      await t.mutation(api.mutations.markSending, { messageId: `t${index}` });
      await t.mutation(api.mutations.markSent, { messageId: `t${index}` });
    }
    vi.setSystemTime(1000);
    const firstPass = await t.mutation(api.mutations.prune, {
      batch: 2,
      before: 1000,
    });
    expect(firstPass).toBe(2);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    for (const index of Array.from({ length: 5 }).keys()) {
      expect(
        await t.query(api.queries.get, { messageId: `t${index}` }),
      ).toBeNull();
    }
  });

  test("prune fills a batch across both terminal states", async () => {
    const t = setup();
    await t.mutation(api.mutations.enqueue, {
      from: "f@example.com",
      messageId: "b_s",
      to: "u@example.com",
      transport: "jmap",
    });
    await t.mutation(api.mutations.markSending, { messageId: "b_s" });
    await t.mutation(api.mutations.markSent, { messageId: "b_s" });
    await t.mutation(api.mutations.enqueueStrict, {
      messageId: "b_f",
      payload: { html: "h", subject: "s" },
    });
    await t.mutation(api.mutations.markSending, { messageId: "b_f" });
    await t.mutation(api.mutations.markFailed, { messageId: "b_f" });
    await t.mutation(api.mutations.markSending, { messageId: "b_f" });
    await t.mutation(api.mutations.markFailed, { messageId: "b_f" });
    vi.setSystemTime(1000);
    // batch=1 → first pass removes one sent, self-reschedules for the failed
    const firstPass = await t.mutation(api.mutations.prune, {
      batch: 1,
      before: 1000,
    });
    expect(firstPass).toBe(1);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await t.query(api.queries.get, { messageId: "b_s" })).toBeNull();
    expect(await t.query(api.queries.get, { messageId: "b_f" })).toBeNull();
  });
});

describe("email — built-in prune cron", () => {
  test("registers a daily self-rescheduling prune job with the default page size", () => {
    expect(PRUNE_INTERVAL).toEqual({ hours: 24 });
    expect(PRUNE_BATCH).toBe(200);
    expect(Object.keys(crons.crons)).toContain("email:prune");
    const job = crons.crons["email:prune"];
    expect(job?.name).toBe("mutations:pruneBounded");
    expect(PRUNE_MAX_BYTES).toBe(4 * 1024 * 1024);
    expect(job?.args).toEqual([{ batch: 200, maxBytes: PRUNE_MAX_BYTES }]);
  });

  // Convex caps the data one mutation reads (16 MiB on every plan); convex-test
  // does not, so the test counts the rows one cron pass deletes. Before the byte
  // budget, the cron's pass read all 200 rows of its batch, payload included.
  test("one cron pass stays under the read limit when payloads are large", async () => {
    const t = convexTest(schema, modules);
    const email = t.registerComponent<CronModules>(
      "email",
      componentSchema,
      componentModules,
    );
    const payload = { html: "x".repeat(900_000), subject: "s" };
    for (const index of Array.from({ length: 20 }).keys()) {
      await t.mutation(api.mutations.enqueue, {
        from: "f@example.com",
        messageId: `big${String(index)}`,
        payload,
        to: "u@example.com",
        transport: "jmap",
      });
      await t.mutation(api.mutations.markSent, {
        messageId: `big${String(index)}`,
      });
    }
    await t.mutation(api.mutations.enqueue, {
      from: "f@example.com",
      messageId: "big_queued",
      payload,
      to: "u@example.com",
      transport: "jmap",
    });
    vi.setSystemTime(DEFAULT_RETENTION_MS + 1000);

    const job = crons.crons["email:prune"];
    const [moduleName = "", functionName = ""] = (job?.name ?? "").split(":");
    const cronFn = email[moduleName]?.[functionName];
    expect(cronFn).toBeDefined();
    const [cronArgs] = job?.args as [Record<string, unknown>];
    const removed = await t.mutation(defined(cronFn), cronArgs);
    const readLimitRows = Math.floor((16 * 1024 * 1024) / 900_000);
    expect(removed).toBeGreaterThan(0);
    expect(removed).toBeLessThan(readLimitRows);

    await t.finishAllScheduledFunctions(vi.runAllTimers);
    for (const index of Array.from({ length: 20 }).keys()) {
      expect(
        await t.query(api.queries.get, { messageId: `big${String(index)}` }),
      ).toBeNull();
    }
    await expect(
      t
        .query(api.queries.get, { messageId: "big_queued" })
        .then((result) => result?.status),
    ).resolves.toBe("queued");
  });

  test("the bounded pass stops at its batch and fills it across both terminal states", async () => {
    const t = convexTest(schema, modules);
    const email = t.registerComponent<CronModules>(
      "email",
      componentSchema,
      componentModules,
    );
    const pruneBounded = email.mutations?.pruneBounded;
    expect(pruneBounded).toBeDefined();
    for (const id of ["s1", "s2", "s3"]) {
      await t.mutation(api.mutations.enqueue, {
        from: "f@example.com",
        messageId: id,
        to: "u@example.com",
        transport: "jmap",
      });
      await t.mutation(api.mutations.markSent, { messageId: id });
    }
    await t.mutation(api.mutations.enqueue, {
      from: "f@example.com",
      maxAttempts: 1,
      messageId: "f1",
      to: "u@example.com",
      transport: "jmap",
    });
    await t.mutation(api.mutations.markSending, { messageId: "f1" });
    await t.mutation(api.mutations.markFailed, { messageId: "f1" });
    vi.setSystemTime(1000);
    expect(
      await t.mutation(defined(pruneBounded), {
        batch: 2,
        before: 1000,
        maxBytes: PRUNE_MAX_BYTES,
      }),
    ).toBe(2);
    expect(
      await t.mutation(defined(pruneBounded), {
        batch: 5,
        before: 1000,
        maxBytes: PRUNE_MAX_BYTES,
      }),
    ).toBe(2);
    expect(await t.query(api.queries.get, { messageId: "f1" })).toBeNull();
    expect(
      await t.mutation(defined(pruneBounded), {
        batch: 5,
        maxBytes: PRUNE_MAX_BYTES,
      }),
    ).toBe(0);
    await expect(
      t.mutation(defined(pruneBounded), {
        batch: 0,
        maxBytes: PRUNE_MAX_BYTES,
      }),
    ).rejects.toThrow(/INVALID_BATCH/);
  });
});

type CronModules = Record<
  string,
  | Record<
      string,
      FunctionReference<"mutation", "internal", Record<string, unknown>, number>
    >
  | undefined
>;

describe("email — queue → SMTP send wiring (flushQueuedOverSmtp)", () => {
  test("flushes queued messages over the (fake) SMTP transport and records the outcome", async () => {
    const t = setup();
    await t.mutation(api.mutations.enqueue, {
      from: "no-reply@example.org",
      messageId: "ok1",
      payload: { html: "<p>Welcome</p>", subject: "Hi" },
      to: "user@example.com",
      transport: "smtp",
    });
    await t.mutation(api.mutations.enqueue, {
      from: "no-reply@example.org",
      messageId: "bad1",
      to: "bounce@example.com",
      transport: "smtp",
    });

    const outcomes = await t.mutation(api.mutations.flushQueuedOverSmtp, {});
    expect(outcomes).toContainEqual({
      messageId: "ok1",
      outcome: "sent",
      providerId: "<smtp-user@example.com>",
    });
    expect(outcomes).toContainEqual({ messageId: "bad1", outcome: "failed" });

    const sent = await t.query(api.queries.get, { messageId: "ok1" });
    expect(sent?.status).toBe("sent");
    expect(sent?.providerId).toBe("<smtp-user@example.com>");

    // the bounce re-queued (attempts remain under the default budget of 5)
    const bounced = await t.query(api.queries.get, { messageId: "bad1" });
    expect(bounced?.status).toBe("queued");
    expect(bounced?.attempts).toBe(1);
    expect(bounced?.error).toMatch(/550 mailbox unavailable/);
  });

  test("flush on an empty queue is a no-op", async () => {
    const t = setup();
    expect(await t.mutation(api.mutations.flushQueuedOverSmtp, {})).toEqual([]);
  });

  test("flush respects the limit", async () => {
    const t = setup();
    for (const index of Array.from({ length: 3 }).keys()) {
      vi.setSystemTime(index);
      await t.mutation(api.mutations.enqueue, {
        from: "no-reply@example.org",
        messageId: `f${index}`,
        payload: { html: "<p>h</p>", subject: "s" },
        to: "user@example.com",
        transport: "smtp",
      });
    }
    const outcomes = await t.mutation(api.mutations.flushQueuedOverSmtp, {
      limit: 2,
    });
    expect(outcomes).toHaveLength(2);
    expect(outcomes.map((o) => o.messageId)).toEqual(["f0", "f1"]);
  });
});

describe("email — queue → JMAP send wiring (flushQueuedOverJmap)", () => {
  test("flushes queued messages over the (fake) JMAP fetch and records the outcome", async () => {
    const t = setup();
    await t.mutation(api.mutations.enqueue, {
      from: "no-reply@example.org",
      messageId: "j_ok",
      payload: { html: "<p>Welcome</p>", subject: "Hi" },
      to: "user@example.com",
      transport: "jmap",
    });
    await t.mutation(api.mutations.enqueue, {
      from: "no-reply@example.org",
      messageId: "j_bad",
      to: "bounce@example.com",
      transport: "jmap",
    });

    const outcomes = await t.mutation(api.mutations.flushQueuedOverJmap, {});
    expect(outcomes).toContainEqual({
      messageId: "j_ok",
      outcome: "sent",
      providerId: "jmap-user@example.com",
    });
    expect(outcomes).toContainEqual({ messageId: "j_bad", outcome: "failed" });

    const sent = await t.query(api.queries.get, { messageId: "j_ok" });
    expect(sent?.status).toBe("sent");
    expect(sent?.providerId).toBe("jmap-user@example.com");

    // the bounce re-queued (attempts remain under the default budget of 5)
    const bounced = await t.query(api.queries.get, { messageId: "j_bad" });
    expect(bounced?.status).toBe("queued");
    expect(bounced?.attempts).toBe(1);
    expect(bounced?.error).toMatch(/HTTP 550/);
  });

  test("flush on an empty queue is a no-op", async () => {
    const t = setup();
    expect(await t.mutation(api.mutations.flushQueuedOverJmap, {})).toEqual([]);
  });
});

describe("email — multi-transport routing (flushQueuedRouted)", () => {
  test("routes each queued message to the adapter named by its transport tag", async () => {
    const t = setup();
    await t.mutation(api.mutations.enqueue, {
      from: "no-reply@example.org",
      messageId: "r_smtp",
      payload: { html: "<p>via smtp</p>", subject: "S" },
      to: "user@example.com",
      transport: "smtp",
    });
    await t.mutation(api.mutations.enqueue, {
      from: "no-reply@example.org",
      messageId: "r_jmap",
      payload: { html: "<p>via jmap</p>", subject: "J" },
      to: "user2@example.com",
      transport: "jmap",
    });

    const outcomes = await t.mutation(api.mutations.flushQueuedRouted, {});
    expect(outcomes).toContainEqual({
      messageId: "r_smtp",
      outcome: "sent",
      providerId: "<smtp-user@example.com>",
      transport: "smtp",
    });
    expect(outcomes).toContainEqual({
      messageId: "r_jmap",
      outcome: "sent",
      providerId: "jmap-user2@example.com",
      transport: "jmap",
    });

    const smtpMessage = await t.query(api.queries.get, { messageId: "r_smtp" });
    expect(smtpMessage?.providerId).toBe("<smtp-user@example.com>");
    const jmapMessage = await t.query(api.queries.get, { messageId: "r_jmap" });
    expect(jmapMessage?.providerId).toBe("jmap-user2@example.com");
  });
});

describe("email — host/component table isolation", () => {
  test("a host note lives in the host table, separate from the component", async () => {
    const t = setup();
    await t.mutation(api.mutations.enqueue, {
      from: "f@example.com",
      messageId: "iso",
      to: "u@example.com",
      transport: "jmap",
    });
    await t.mutation(api.mutations.addNote, { messageId: "iso", note: "hi" });
    expect(await t.query(api.queries.getNote, { messageId: "iso" })).toBe("hi");
    await expect(
      t.query(api.queries.get, { messageId: "iso" }),
    ).resolves.toHaveProperty("status", "queued");
    // a note for a message with no component row is fine — fully decoupled
    await t.mutation(api.mutations.addNote, { messageId: "orphan", note: "x" });
    expect(await t.query(api.queries.getNote, { messageId: "orphan" })).toBe(
      "x",
    );
    expect(await t.query(api.queries.get, { messageId: "orphan" })).toBeNull();
  });
});

/** Enqueue, claim and fail a message with `error`; returns the stored error. */
async function failWith(error: string): Promise<string | undefined> {
  const t = setup();
  await t.mutation(api.mutations.enqueue, { messageId: "m_err", ...BASE });
  await t.mutation(api.mutations.markSending, { messageId: "m_err" });
  expect(
    await t.mutation(api.mutations.markFailed, { error, messageId: "m_err" }),
  ).toEqual({
    retried: true,
    status: "queued",
  });
  return t
    .query(api.queries.get, { messageId: "m_err" })
    .then((row) => row?.error);
}

/** `value`, or a test failure when `value` is undefined. */
function defined<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("expected a value");
  return value;
}

/** Settle `promise` and return the `data` of the `ConvexError` it rejected with. */
async function convexErrorData(promise: Promise<unknown>): Promise<unknown> {
  const error = await promise.then(
    () => "resolved",
    (error_: unknown) => error_,
  );
  expect(error).toBeInstanceOf(ConvexError);
  return error instanceof ConvexError ? error.data : undefined;
}

/** A host parser that accepts only `{ subject: string; html: string }`. */
function receiptParser(value: unknown): { html: string; subject: string } {
  if (
    typeof value !== "object" ||
    value === null ||
    !("subject" in value) ||
    !("html" in value) ||
    typeof value.subject !== "string" ||
    typeof value.html !== "string"
  ) {
    throw new Error("invalid payload: expected { subject, html }");
  }
  return { html: value.html, subject: value.subject };
}

const BASE = {
  from: "f@example.com",
  to: "u@example.com",
  transport: "jmap",
} as const;

describe("email — transitions from queued without a claim", () => {
  test("markSent on a queued message is accepted", async () => {
    const t = setup();
    await t.mutation(api.mutations.enqueue, { messageId: "q_sent", ...BASE });
    await t.mutation(api.mutations.markSent, {
      messageId: "q_sent",
      providerId: "p1",
    });
    const message = await t.query(api.queries.get, { messageId: "q_sent" });
    expect(message?.status).toBe("sent");
    expect(message?.providerId).toBe("p1");
    expect(message?.attempts).toBe(0);
  });

  test("markFailed on a queued message keeps attempts and records error", async () => {
    const t = setup();
    await t.mutation(api.mutations.enqueue, { messageId: "q_fail", ...BASE });
    const result = await t.mutation(api.mutations.markFailed, {
      error: "rejected before send",
      messageId: "q_fail",
    });
    expect(result).toEqual({ retried: true, status: "queued" });
    const message = await t.query(api.queries.get, { messageId: "q_fail" });
    expect(message?.status).toBe("queued");
    expect(message?.attempts).toBe(0);
    expect(message?.error).toBe("rejected before send");
  });
});

describe("email — listByStatus ordering", () => {
  test("a re-queued message keeps its place (ordered by createdAt)", async () => {
    const t = setup();
    for (const [index, messageId] of ["o1", "o2", "o3"].entries()) {
      vi.setSystemTime(index * 10);
      await t.mutation(api.mutations.enqueue, { messageId, ...BASE });
    }
    vi.setSystemTime(100);
    await t.mutation(api.mutations.markSending, { messageId: "o1" });
    await t.mutation(api.mutations.markFailed, {
      error: "421",
      messageId: "o1",
    });
    const queued = await t.query(api.queries.listByStatus, {
      paginationOpts: { cursor: null, numItems: 10 },
      status: "queued",
    });
    expect(queued.page.map((m) => m.messageId)).toEqual(["o1", "o2", "o3"]);
    expect(queued.page[0]?.updatedAt).toBe(100);
  });
});

describe("email — prune frees ids and keys", () => {
  test("a pruned messageId and idempotencyKey can be used again", async () => {
    const t = setup();
    const args = { messageId: "reuse", ...BASE, idempotencyKey: "k:reuse" };
    await t.mutation(api.mutations.enqueue, args);
    await t.mutation(api.mutations.markSending, { messageId: "reuse" });
    await t.mutation(api.mutations.markSent, { messageId: "reuse" });
    vi.setSystemTime(1000);
    expect(await t.mutation(api.mutations.prune, { before: 1000 })).toBe(1);
    expect(await t.mutation(api.mutations.enqueue, args)).toEqual({
      deduplicated: false,
      messageId: "reuse",
    });
    const message = await t.query(api.queries.get, { messageId: "reuse" });
    expect(message?.status).toBe("queued");
    expect(message?.idempotencyKey).toBe("k:reuse");
    expect(message?.createdAt).toBe(1000);
  });
});

describe("email — prune argument bounds", () => {
  test("batch 500 (the maximum) is accepted", async () => {
    const t = setup();
    expect(await t.mutation(api.mutations.prune, { batch: 500 })).toBe(0);
  });

  test.each([Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "before %s gives INVALID_BEFORE",
    async (before) => {
      const t = setup();
      expect(
        await convexErrorData(t.mutation(api.mutations.prune, { before })),
      ).toEqual({ code: "INVALID_BEFORE", message: "before must be finite" });
    },
  );
});

describe("email — maxAttempts validation", () => {
  const invalid = {
    code: "INVALID_MAX_ATTEMPTS",
    message: "maxAttempts must be a positive integer",
  };

  test.each([0, Number.POSITIVE_INFINITY])(
    "a client default maxAttempts of %s gives INVALID_MAX_ATTEMPTS",
    async (maxAttempts) => {
      const t = setup();
      const data = await t.run((ctx) =>
        convexErrorData(
          new Email(components.email, { maxAttempts }).enqueue(
            ctx,
            "bad_default",
            BASE.to,
            BASE.from,
            BASE.transport,
          ),
        ),
      );
      expect(data).toEqual(invalid);
      expect(
        await t.query(api.queries.get, { messageId: "bad_default" }),
      ).toBeNull();
    },
  );

  test("a per-call maxAttempts of Infinity gives INVALID_MAX_ATTEMPTS", async () => {
    const t = setup();
    expect(
      await convexErrorData(
        t.mutation(api.mutations.enqueue, {
          messageId: "inf",
          ...BASE,
          maxAttempts: Number.POSITIVE_INFINITY,
        }),
      ),
    ).toEqual(invalid);
  });
});

describe("email — payloadValidator on read", () => {
  test("get and listByStatus throw when a stored payload no longer matches", async () => {
    const t = setup();
    await t.mutation(api.mutations.enqueue, {
      messageId: "stale",
      ...BASE,
      payload: { subject: "old shape" },
    });
    await expect(
      t.query(api.queries.getStrict, { messageId: "stale" }),
    ).rejects.toThrow("invalid payload: expected { subject, html }");
    const outcome = await t.run(async (ctx) => {
      const strict = new Email(components.email, {
        payloadValidator: receiptParser,
      });
      return strict
        .listByStatus(ctx, "queued", { cursor: null, numItems: 10 })
        .then(
          () => "resolved",
          (error: unknown) => (error instanceof Error ? error.message : "?"),
        );
    });
    expect(outcome).toBe("invalid payload: expected { subject, html }");
  });
});

describe("email — error shape (ConvexError data)", () => {
  test("INVALID_ARGUMENT", async () => {
    const t = setup();
    expect(
      await convexErrorData(
        t.mutation(api.mutations.enqueue, { ...BASE, messageId: "" }),
      ),
    ).toEqual({
      code: "INVALID_ARGUMENT",
      message: "messageId must not be empty",
    });
  });

  test("INVALID_MAX_ATTEMPTS", async () => {
    const t = setup();
    expect(
      await convexErrorData(
        t.mutation(api.mutations.enqueue, {
          messageId: "m",
          ...BASE,
          maxAttempts: 0,
        }),
      ),
    ).toEqual({
      code: "INVALID_MAX_ATTEMPTS",
      message: "maxAttempts must be a positive integer",
    });
  });

  test("DUPLICATE_MESSAGE", async () => {
    const t = setup();
    await t.mutation(api.mutations.enqueue, { messageId: "dup", ...BASE });
    expect(
      await convexErrorData(
        t.mutation(api.mutations.enqueue, { messageId: "dup", ...BASE }),
      ),
    ).toEqual({
      code: "DUPLICATE_MESSAGE",
      message: 'message "dup" already exists',
    });
  });

  test("NOT_FOUND", async () => {
    const t = setup();
    expect(
      await convexErrorData(
        t.mutation(api.mutations.markSending, { messageId: "ghost" }),
      ),
    ).toEqual({ code: "NOT_FOUND", message: 'message "ghost" not found' });
  });

  test("TERMINAL_STATE", async () => {
    const t = setup();
    await t.mutation(api.mutations.enqueue, { messageId: "done", ...BASE });
    await t.mutation(api.mutations.markSent, { messageId: "done" });
    expect(
      await convexErrorData(
        t.mutation(api.mutations.markFailed, { messageId: "done" }),
      ),
    ).toEqual({
      code: "TERMINAL_STATE",
      message: 'message "done" is already sent and cannot transition',
    });
  });

  test("INVALID_TRANSITION", async () => {
    const t = setup();
    await t.mutation(api.mutations.enqueue, { messageId: "busy", ...BASE });
    await t.mutation(api.mutations.markSending, { messageId: "busy" });
    expect(
      await convexErrorData(
        t.mutation(api.mutations.markSending, { messageId: "busy" }),
      ),
    ).toEqual({
      code: "INVALID_TRANSITION",
      message: 'message "busy" is already sending',
    });
  });

  test("INVALID_BATCH", async () => {
    const t = setup();
    expect(
      await convexErrorData(t.mutation(api.mutations.prune, { batch: 0 })),
    ).toEqual({
      code: "INVALID_BATCH",
      message: "batch must be an integer between 1 and 500",
    });
  });

  test("INVALID_BEFORE", async () => {
    const t = setup();
    expect(
      await convexErrorData(
        t.mutation(api.mutations.prune, { before: Number.NaN }),
      ),
    ).toEqual({ code: "INVALID_BEFORE", message: "before must be finite" });
  });
});

describe("email — input length caps (UTF-16 code units)", () => {
  const capped = [
    ["messageId", MAX_ID_LENGTH],
    ["transport", MAX_ID_LENGTH],
    ["idempotencyKey", MAX_ID_LENGTH],
    ["subjectRef", MAX_ID_LENGTH],
    ["to", MAX_ADDRESS_LENGTH],
    ["from", MAX_ADDRESS_LENGTH],
  ] as const;

  test.each(capped)(
    "enqueue accepts %s at %d and rejects one more",
    async (field, max) => {
      const t = setup();
      const atLimit = { messageId: "m_cap", ...BASE, [field]: "a".repeat(max) };
      await t.mutation(api.mutations.enqueue, atLimit);
      const stored = await t.query(api.queries.get, {
        messageId: atLimit.messageId,
      });
      expect(stored?.[field]).toBe("a".repeat(max));

      const over = {
        messageId: "m_over",
        ...BASE,
        [field]: "b".repeat(max + 1),
      };
      expect(
        await convexErrorData(t.mutation(api.mutations.enqueue, over)),
      ).toEqual({
        code: "INVALID_ARGUMENT",
        message: `${field} must be at most ${String(max)} UTF-16 code units`,
      });
      expect(
        await t.query(api.queries.get, { messageId: over.messageId }),
      ).toBeNull();
    },
  );

  test("length counts UTF-16 code units: 256 emoji (512 units) pass, 513 units fail", async () => {
    const t = setup();
    const emoji = "\u{1F600}".repeat(MAX_ID_LENGTH / 2);
    expect(emoji.length).toBe(MAX_ID_LENGTH);
    // eslint-disable-next-line @typescript-eslint/no-misused-spread -- the test counts code points, which is what spreading a string yields
    expect([...emoji]).toHaveLength(MAX_ID_LENGTH / 2);
    expect(new TextEncoder().encode(emoji).length).toBe(MAX_ID_LENGTH * 2);
    await t.mutation(api.mutations.enqueue, { messageId: emoji, ...BASE });
    await expect(
      t
        .query(api.queries.get, { messageId: emoji })
        .then((result) => result?.messageId),
    ).resolves.toBe(emoji);

    const oneMore = `a${emoji}`;
    expect(oneMore.length).toBe(MAX_ID_LENGTH + 1);
    expect(
      await convexErrorData(
        t.mutation(api.mutations.enqueue, { messageId: oneMore, ...BASE }),
      ),
    ).toEqual({
      code: "INVALID_ARGUMENT",
      message: `messageId must be at most ${String(MAX_ID_LENGTH)} UTF-16 code units`,
    });
  });

  test("markSent accepts providerId at 512, rejects 513, and a replay on sent stays a no-op", async () => {
    const t = setup();
    await t.mutation(api.mutations.enqueue, { messageId: "m_over", ...BASE });
    await t.mutation(api.mutations.markSending, { messageId: "m_over" });
    expect(
      await convexErrorData(
        t.mutation(api.mutations.markSent, {
          messageId: "m_over",
          providerId: "p".repeat(MAX_ID_LENGTH + 1),
        }),
      ),
    ).toEqual({
      code: "INVALID_ARGUMENT",
      message: `providerId must be at most ${String(MAX_ID_LENGTH)} UTF-16 code units`,
    });
    await expect(
      t
        .query(api.queries.get, { messageId: "m_over" })
        .then((result) => result?.status),
    ).resolves.toBe("sending");

    const atLimit = "q".repeat(MAX_ID_LENGTH);
    await t.mutation(api.mutations.markSent, {
      messageId: "m_over",
      providerId: atLimit,
    });
    await t.mutation(api.mutations.markSent, {
      messageId: "m_over",
      providerId: "r".repeat(MAX_ID_LENGTH + 1),
    });
    const sent = await t.query(api.queries.get, { messageId: "m_over" });
    expect(sent?.status).toBe("sent");
    expect(sent?.providerId).toBe(atLimit);
  });

  test("markSent on a failed message with a providerId over 512 is TERMINAL_STATE", async () => {
    const t = setup();
    await t.mutation(api.mutations.enqueueStrict, {
      messageId: "m_failed_cap",
      payload: { html: "h", subject: "s" },
    });
    const failOnce = async (): Promise<void> => {
      await t.mutation(api.mutations.markSending, {
        messageId: "m_failed_cap",
      });
      await t.mutation(api.mutations.markFailed, { messageId: "m_failed_cap" });
    };
    await failOnce();
    await failOnce();
    expect(
      await convexErrorData(
        t.mutation(api.mutations.markSent, {
          messageId: "m_failed_cap",
          providerId: "p".repeat(MAX_ID_LENGTH + 1),
        }),
      ),
    ).toMatchObject({ code: "TERMINAL_STATE" });
  });

  test("markFailed stores an error of exactly 2048 units unchanged", async () => {
    const error = "e".repeat(MAX_ERROR_LENGTH);
    expect(await failWith(error)).toBe(error);
  });

  test("markFailed truncates an error of 2049 units to 2048", async () => {
    expect(await failWith("e".repeat(MAX_ERROR_LENGTH + 1))).toBe(
      "e".repeat(MAX_ERROR_LENGTH),
    );
  });

  test("markFailed never splits a surrogate pair at the 2048 boundary", async () => {
    const prefix = "a".repeat(MAX_ERROR_LENGTH - 1);
    expect(await failWith(`${prefix}\u{1F600}tail`)).toBe(prefix);
  });

  test("markFailed keeps a surrogate pair that ends exactly at 2048", async () => {
    const kept = `${"a".repeat(MAX_ERROR_LENGTH - 2)}\u{1F600}`;
    expect(await failWith(`${kept}tail`)).toBe(kept);
  });
});

const legacyRow = componentSchema.tables.messages.validator;
/** The module path convex-test serves the legacy-row seeding mutation from. */
const LEGACY_SEED_MODULE = "../../src/component/legacySeed.ts";
const insertLegacyRow = internalMutation({
  args: { row: legacyRow },
  handler: async (ctx, { row }) => {
    await ctx.db.insert("messages", row);
    return null;
  },
  returns: v.null(),
});

type LegacySeed = {
  legacySeed: {
    insert: FunctionReference<
      "mutation",
      "internal",
      { row: Infer<typeof legacyRow> },
      null
    >;
  };
};

describe("email — rows stored by 0.1.0 with over-limit values", () => {
  test("stay readable and still transition; the old idempotencyKey no longer dedups", async () => {
    const t = convexTest(schema, modules);
    const seed = t.registerComponent<LegacySeed>("email", componentSchema, {
      ...componentModules,
      [LEGACY_SEED_MODULE]: () => Promise.resolve({ insert: insertLegacyRow }),
    });
    const longId = "i".repeat(MAX_ID_LENGTH + 1);
    const longAddress = `${"a".repeat(MAX_ADDRESS_LENGTH)}@example.com`;
    const longError = "e".repeat(MAX_ERROR_LENGTH + 100);
    const row = {
      attempts: 0,
      createdAt: 0,
      from: longAddress,
      maxAttempts: 3,
      to: longAddress,
      transport: longId,
      updatedAt: 0,
    };
    await t.mutation(seed.legacySeed.insert, {
      row: {
        ...row,
        error: longError,
        idempotencyKey: longId,
        messageId: longId,
        status: "queued",
        subjectRef: longId,
      },
    });
    await t.mutation(seed.legacySeed.insert, {
      row: {
        ...row,
        attempts: 1,
        messageId: "legacy_sent",
        providerId: longId,
        status: "sent",
      },
    });

    const read = await t.query(api.queries.get, { messageId: longId });
    expect(read).toMatchObject({
      error: longError,
      from: longAddress,
      idempotencyKey: longId,
      messageId: longId,
      status: "queued",
      subjectRef: longId,
      to: longAddress,
      transport: longId,
    });
    const listed = await t.query(api.queries.listByStatus, {
      paginationOpts: { cursor: null, numItems: 10 },
      status: "queued",
    });
    expect(listed.page.map((m) => m.messageId)).toEqual([longId]);

    expect(
      await t.mutation(api.mutations.markSending, { messageId: longId }),
    ).toEqual({ attempts: 1 });
    expect(
      await t.mutation(api.mutations.markFailed, {
        error: longError,
        messageId: longId,
      }),
    ).toEqual({
      retried: true,
      status: "queued",
    });
    const failed = await t.query(api.queries.get, { messageId: longId });
    expect(failed?.error).toBe(longError.slice(0, MAX_ERROR_LENGTH));
    expect(failed?.to).toBe(longAddress);

    await t.mutation(api.mutations.markSending, { messageId: longId });
    await t.mutation(api.mutations.markSent, {
      messageId: longId,
      providerId: "p1",
    });
    const sent = await t.query(api.queries.get, { messageId: longId });
    expect(sent).toMatchObject({
      providerId: "p1",
      status: "sent",
      to: longAddress,
      transport: longId,
    });
    expect(sent?.error).toBeUndefined();

    await t.mutation(api.mutations.markSent, {
      messageId: "legacy_sent",
      providerId: "p2",
    });
    await expect(
      t
        .query(api.queries.get, { messageId: "legacy_sent" })
        .then((result) => result?.providerId),
    ).resolves.toBe(longId);

    expect(
      await convexErrorData(
        t.mutation(api.mutations.enqueue, {
          messageId: "m_new",
          ...BASE,
          idempotencyKey: longId,
        }),
      ),
    ).toEqual({
      code: "INVALID_ARGUMENT",
      message: `idempotencyKey must be at most ${String(MAX_ID_LENGTH)} UTF-16 code units`,
    });
  });
});
