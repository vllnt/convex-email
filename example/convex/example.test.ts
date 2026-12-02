import { convexTest } from "convex-test";
import type { FunctionReference } from "convex/server";
import { ConvexError, v, type Infer } from "convex/values";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, components } from "./_generated/api";
import schema from "./schema";
import { Email } from "../../src/client";
import { register } from "../../src/test";
import crons, { PRUNE_BATCH, PRUNE_INTERVAL, PRUNE_MAX_BYTES } from "../../src/component/crons";
import componentSchema from "../../src/component/schema";
import { internalMutation } from "../../src/component/_generated/server";
import {
  DEFAULT_RETENTION_MS,
  MAX_ADDRESS_LENGTH,
  MAX_ERROR_LENGTH,
  MAX_ID_LENGTH,
} from "../../src/shared";

const modules = import.meta.glob("./**/*.ts");
const componentModules = import.meta.glob("../../src/component/**/*.ts");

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
    const { messageId, deduplicated } = await t.mutation(api.example.enqueue, {
      messageId: "m1",
      to: "user@example.com",
      from: "no-reply@example.org",
      transport: "jmap",
      payload: { subject: "Hi", html: "<p>Welcome</p>" },
      subjectRef: "subject_42",
    });
    expect(messageId).toBe("m1");
    expect(deduplicated).toBe(false);

    const queued = await t.query(api.example.get, { messageId: "m1" });
    expect(queued?.status).toBe("queued");
    expect(queued?.to).toBe("user@example.com");
    expect(queued?.from).toBe("no-reply@example.org");
    expect(queued?.transport).toBe("jmap");
    expect(queued?.payload).toEqual({ subject: "Hi", html: "<p>Welcome</p>" });
    expect(queued?.subjectRef).toBe("subject_42");
    expect(queued?.attempts).toBe(0);
    expect(queued?.maxAttempts).toBe(5);
    expect(queued?.providerId).toBeUndefined();
    expect(queued?.createdAt).toBe(0);

    vi.setSystemTime(1_000);
    const claim = await t.mutation(api.example.markSending, { messageId: "m1" });
    expect(claim.attempts).toBe(1);
    const sending = await t.query(api.example.get, { messageId: "m1" });
    expect(sending?.status).toBe("sending");
    expect(sending?.attempts).toBe(1);
    expect(sending?.updatedAt).toBe(1_000);

    vi.setSystemTime(2_000);
    await t.mutation(api.example.markSent, {
      messageId: "m1",
      providerId: "jmap-abc",
    });
    const sent = await t.query(api.example.get, { messageId: "m1" });
    expect(sent?.status).toBe("sent");
    expect(sent?.providerId).toBe("jmap-abc");
    expect(sent?.error).toBeUndefined();
    expect(sent?.updatedAt).toBe(2_000);
  });

  test("markSent clears a prior error from an earlier failed attempt", async () => {
    const t = setup();
    await t.mutation(api.example.enqueue, {
      messageId: "m_retry",
      to: "u@example.com",
      from: "f@example.com",
      transport: "jmap",
    });
    await t.mutation(api.example.markSending, { messageId: "m_retry" });
    const failed = await t.mutation(api.example.markFailed, {
      messageId: "m_retry",
      error: "transient 421",
    });
    expect(failed.status).toBe("queued");
    expect(failed.retried).toBe(true);
    // second attempt succeeds
    await t.mutation(api.example.markSending, { messageId: "m_retry" });
    await t.mutation(api.example.markSent, { messageId: "m_retry" });
    const msg = await t.query(api.example.get, { messageId: "m_retry" });
    expect(msg?.status).toBe("sent");
    expect(msg?.error).toBeUndefined();
    expect(msg?.attempts).toBe(2);
  });

  test("markSent is idempotent on an already-sent message (replayed callback)", async () => {
    const t = setup();
    await t.mutation(api.example.enqueue, {
      messageId: "m_dup_sent",
      to: "u@example.com",
      from: "f@example.com",
      transport: "jmap",
    });
    await t.mutation(api.example.markSending, { messageId: "m_dup_sent" });
    await t.mutation(api.example.markSent, {
      messageId: "m_dup_sent",
      providerId: "p1",
    });
    const first = await t.query(api.example.get, { messageId: "m_dup_sent" });
    vi.setSystemTime(500);
    await t.mutation(api.example.markSent, {
      messageId: "m_dup_sent",
      providerId: "p2",
    });
    const msg = await t.query(api.example.get, { messageId: "m_dup_sent" });
    expect(msg?.status).toBe("sent");
    // the original providerId is preserved; the no-op did not overwrite or advance time
    expect(msg?.providerId).toBe("p1");
    expect(msg?.updatedAt).toBe(first?.updatedAt);
    expect(msg?.updatedAt).toBeLessThan(500);
  });

  test("enqueue with no payload records an undefined payload", async () => {
    const t = setup();
    await t.mutation(api.example.enqueue, {
      messageId: "m_nopay",
      to: "u@example.com",
      from: "f@example.com",
      transport: "jmap",
    });
    const msg = await t.query(api.example.get, { messageId: "m_nopay" });
    expect(msg?.payload).toBeUndefined();
  });

  test("the client view leaves unset optional fields out", async () => {
    const t = setup();
    await t.mutation(api.example.enqueue, {
      messageId: "m_bare",
      to: "u@example.com",
      from: "f@example.com",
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
      const msg = await client.get(ctx, "m_bare");
      const listed = await client.listByStatus(ctx, "queued", {
        numItems: 10,
        cursor: null,
      });
      return [msg, listed.page[0]].map((view) => ({
        messageId: view?.messageId,
        keys: optional.filter((key) => key in (view ?? {})),
      }));
    });
    expect(present).toEqual([
      { messageId: "m_bare", keys: [] },
      { messageId: "m_bare", keys: [] },
    ]);
  });
});

describe("email — retry / backoff budget", () => {
  test("markFailed re-queues until maxAttempts is exhausted, then is terminal", async () => {
    const t = setup();
    // strict client caps maxAttempts at 2
    await t.mutation(api.example.enqueueStrict, {
      messageId: "m_burn",
      payload: { subject: "s", html: "h" },
    });
    // attempt 1 fails → re-queued
    await t.mutation(api.example.markSending, { messageId: "m_burn" });
    const first = await t.mutation(api.example.markFailed, {
      messageId: "m_burn",
      error: "e1",
    });
    expect(first).toEqual({ status: "queued", retried: true });
    // attempt 2 fails → attempts (2) === maxAttempts (2) → terminal failed
    await t.mutation(api.example.markSending, { messageId: "m_burn" });
    const second = await t.mutation(api.example.markFailed, {
      messageId: "m_burn",
      error: "e2",
    });
    expect(second).toEqual({ status: "failed", retried: false });
    const msg = await t.query(api.example.getStrict, { messageId: "m_burn" });
    expect(msg?.status).toBe("failed");
    expect(msg?.error).toBe("e2");
    expect(msg?.attempts).toBe(2);
  });
});

describe("email — idempotency (dedup prevents double-enqueue)", () => {
  test("a second enqueue with the same idempotencyKey returns the existing message", async () => {
    const t = setup();
    const first = await t.mutation(api.example.enqueue, {
      messageId: "m_idem_1",
      to: "u@example.com",
      from: "f@example.com",
      transport: "jmap",
      idempotencyKey: "welcome:user_7",
    });
    expect(first.deduplicated).toBe(false);
    // a retried submit under a different messageId, same key → no new row
    const second = await t.mutation(api.example.enqueue, {
      messageId: "m_idem_2",
      to: "u@example.com",
      from: "f@example.com",
      transport: "jmap",
      idempotencyKey: "welcome:user_7",
    });
    expect(second).toEqual({ messageId: "m_idem_1", deduplicated: true });
    // the second id never landed
    expect(await t.query(api.example.get, { messageId: "m_idem_2" })).toBeNull();
    // exactly one queued message
    const queued = await t.query(api.example.listByStatus, {
      status: "queued",
      paginationOpts: { cursor: null, numItems: 10 },
    });
    expect(queued.page).toHaveLength(1);
  });

  test("dedup works through the strict client too", async () => {
    const t = setup();
    await t.mutation(api.example.enqueueStrict, {
      messageId: "s_idem_1",
      payload: { subject: "s", html: "h" },
      idempotencyKey: "k",
    });
    const again = await t.mutation(api.example.enqueueStrict, {
      messageId: "s_idem_2",
      payload: { subject: "s", html: "h" },
      idempotencyKey: "k",
    });
    expect(again).toEqual({ messageId: "s_idem_1", deduplicated: true });
  });
});

describe("email — adversarial transitions", () => {
  test("get on a missing id returns null", async () => {
    const t = setup();
    expect(await t.query(api.example.get, { messageId: "ghost" })).toBeNull();
  });

  test("markSent on a missing id throws NOT_FOUND", async () => {
    const t = setup();
    await expect(
      t.mutation(api.example.markSent, { messageId: "ghost" }),
    ).rejects.toThrow(/not found/);
  });

  test("markSending on a missing id throws NOT_FOUND", async () => {
    const t = setup();
    await expect(
      t.mutation(api.example.markSending, { messageId: "ghost" }),
    ).rejects.toThrow(/not found/);
  });

  test("markFailed on a missing id throws NOT_FOUND", async () => {
    const t = setup();
    await expect(
      t.mutation(api.example.markFailed, { messageId: "ghost" }),
    ).rejects.toThrow(/not found/);
  });

  test("a duplicate enqueue (no key) throws DUPLICATE_MESSAGE", async () => {
    const t = setup();
    await t.mutation(api.example.enqueue, {
      messageId: "dup",
      to: "u@example.com",
      from: "f@example.com",
      transport: "jmap",
    });
    await expect(
      t.mutation(api.example.enqueue, {
        messageId: "dup",
        to: "u@example.com",
        from: "f@example.com",
        transport: "jmap",
      }),
    ).rejects.toThrow(/already exists/);
  });

  test("markSending a second time is rejected (another sender owns it)", async () => {
    const t = setup();
    await t.mutation(api.example.enqueue, {
      messageId: "m_claim",
      to: "u@example.com",
      from: "f@example.com",
      transport: "jmap",
    });
    await t.mutation(api.example.markSending, { messageId: "m_claim" });
    await expect(
      t.mutation(api.example.markSending, { messageId: "m_claim" }),
    ).rejects.toThrow(/already sending/);
  });

  test("markSent out of a failed (terminal) state is rejected", async () => {
    const t = setup();
    await t.mutation(api.example.enqueueStrict, {
      messageId: "term_f",
      payload: { subject: "s", html: "h" },
    });
    // burn both attempts → terminal failed
    await t.mutation(api.example.markSending, { messageId: "term_f" });
    await t.mutation(api.example.markFailed, { messageId: "term_f" });
    await t.mutation(api.example.markSending, { messageId: "term_f" });
    await t.mutation(api.example.markFailed, { messageId: "term_f" });
    await expect(
      t.mutation(api.example.markSent, { messageId: "term_f" }),
    ).rejects.toThrow(/already failed/);
  });

  test("markFailed out of a sent (terminal) state is rejected", async () => {
    const t = setup();
    await t.mutation(api.example.enqueue, {
      messageId: "term_s",
      to: "u@example.com",
      from: "f@example.com",
      transport: "jmap",
    });
    await t.mutation(api.example.markSending, { messageId: "term_s" });
    await t.mutation(api.example.markSent, { messageId: "term_s" });
    await expect(
      t.mutation(api.example.markFailed, { messageId: "term_s", error: "late" }),
    ).rejects.toThrow(/already sent/);
    // the original outcome is preserved
    const msg = await t.query(api.example.get, { messageId: "term_s" });
    expect(msg?.status).toBe("sent");
  });

  test("markSending on a terminal message is rejected", async () => {
    const t = setup();
    await t.mutation(api.example.enqueue, {
      messageId: "term_r",
      to: "u@example.com",
      from: "f@example.com",
      transport: "jmap",
    });
    await t.mutation(api.example.markSending, { messageId: "term_r" });
    await t.mutation(api.example.markSent, { messageId: "term_r" });
    await expect(
      t.mutation(api.example.markSending, { messageId: "term_r" }),
    ).rejects.toThrow(/already sent/);
  });
});

describe("email — concurrency", () => {
  test("two senders claiming the same queued message yield one winner", async () => {
    const t = setup();
    await t.mutation(api.example.enqueue, {
      messageId: "race",
      to: "u@example.com",
      from: "f@example.com",
      transport: "jmap",
    });
    const results = await Promise.allSettled([
      t.mutation(api.example.markSending, { messageId: "race" }),
      t.mutation(api.example.markSending, { messageId: "race" }),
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
    await t.mutation(api.example.enqueue, {
      messageId: "p1",
      to: "u@example.com",
      from: "f@example.com",
      transport: "jmap",
    });
    vi.setSystemTime(10);
    await t.mutation(api.example.enqueue, {
      messageId: "p2",
      to: "u@example.com",
      from: "f@example.com",
      transport: "jmap",
    });
    vi.setSystemTime(20);
    await t.mutation(api.example.enqueue, {
      messageId: "p3",
      to: "u@example.com",
      from: "f@example.com",
      transport: "jmap",
    });
    // move one out of queued
    await t.mutation(api.example.markSending, { messageId: "p2" });

    const queued = await t.query(api.example.listByStatus, {
      status: "queued",
      paginationOpts: { cursor: null, numItems: 10 },
    });
    expect(queued.page.map((m) => m.messageId)).toEqual(["p1", "p3"]);
    expect(queued.isDone).toBe(true);

    const sending = await t.query(api.example.listByStatus, {
      status: "sending",
      paginationOpts: { cursor: null, numItems: 10 },
    });
    expect(sending.page.map((m) => m.messageId)).toEqual(["p2"]);
  });

  test("respects the page size and returns a continue cursor", async () => {
    const t = setup();
    for (let i = 0; i < 3; i++) {
      vi.setSystemTime(i);
      await t.mutation(api.example.enqueue, {
        messageId: `q${i}`,
        to: "u@example.com",
        from: "f@example.com",
        transport: "jmap",
      });
    }
    const first = await t.query(api.example.listByStatus, {
      status: "queued",
      paginationOpts: { cursor: null, numItems: 2 },
    });
    expect(first.page).toHaveLength(2);
    expect(first.isDone).toBe(false);
    const second = await t.query(api.example.listByStatus, {
      status: "queued",
      paginationOpts: { cursor: first.continueCursor, numItems: 2 },
    });
    expect(second.page).toHaveLength(1);
    expect(second.isDone).toBe(true);
  });

  test("listByStatus on an empty status returns an empty done page", async () => {
    const t = setup();
    const r = await t.query(api.example.listByStatus, {
      status: "sent",
      paginationOpts: { cursor: null, numItems: 10 },
    });
    expect(r.page).toEqual([]);
    expect(r.isDone).toBe(true);
  });
});

describe("email — host payload validator (strict client)", () => {
  test("a valid payload round-trips through the strict client", async () => {
    const t = setup();
    await t.mutation(api.example.enqueueStrict, {
      messageId: "s_ok",
      payload: { subject: "Hello", html: "<p>x</p>" },
    });
    const msg = await t.query(api.example.getStrict, { messageId: "s_ok" });
    expect(msg?.payload).toEqual({ subject: "Hello", html: "<p>x</p>" });
  });

  test("a payload failing the host validator is rejected before storage", async () => {
    const t = setup();
    await expect(
      t.mutation(api.example.enqueueStrict, {
        messageId: "s_bad",
        payload: { subject: "no html" },
      }),
    ).rejects.toThrow(/invalid payload/);
    expect(await t.query(api.example.get, { messageId: "s_bad" })).toBeNull();
  });
});

describe("email — mount-safety (independent named mount)", () => {
  test("the same messageId in two mounts is independent", async () => {
    const t = setup();
    await t.mutation(api.example.enqueue, {
      messageId: "shared",
      to: "main@example.com",
      from: "f@example.com",
      transport: "jmap",
    });
    const r = await t.mutation(api.example.enqueueImport, {
      messageId: "shared",
      to: "import@example.com",
      from: "f@example.com",
    });
    expect(r.messageId).toBe("shared");
    expect(r.deduplicated).toBe(false);
    expect((await t.query(api.example.get, { messageId: "shared" }))?.to).toBe(
      "main@example.com",
    );
    expect(
      (await t.query(api.example.getImport, { messageId: "shared" }))?.to,
    ).toBe("import@example.com");
    expect(await t.mutation(api.example.pruneImport, {})).toBe(0);
  });
});

describe("email — prune (bounded + self-rescheduling)", () => {
  test("prunes only terminal messages past the cutoff", async () => {
    const t = setup();
    // terminal sent + old
    await t.mutation(api.example.enqueue, {
      messageId: "old_sent",
      to: "u@example.com",
      from: "f@example.com",
      transport: "jmap",
    });
    await t.mutation(api.example.markSending, { messageId: "old_sent" });
    await t.mutation(api.example.markSent, { messageId: "old_sent" });
    // terminal failed + old (cap attempts at 1 via the strict client's budget=2: two fails)
    await t.mutation(api.example.enqueueStrict, {
      messageId: "old_fail",
      payload: { subject: "s", html: "h" },
    });
    await t.mutation(api.example.markSending, { messageId: "old_fail" });
    await t.mutation(api.example.markFailed, { messageId: "old_fail" });
    await t.mutation(api.example.markSending, { messageId: "old_fail" });
    await t.mutation(api.example.markFailed, { messageId: "old_fail" });
    // queued (never pruned) + a fresh terminal after the cutoff
    await t.mutation(api.example.enqueue, {
      messageId: "still_queued",
      to: "u@example.com",
      from: "f@example.com",
      transport: "jmap",
    });
    vi.setSystemTime(1_000);
    await t.mutation(api.example.enqueue, {
      messageId: "new_sent",
      to: "u@example.com",
      from: "f@example.com",
      transport: "jmap",
    });
    await t.mutation(api.example.markSending, { messageId: "new_sent" });
    await t.mutation(api.example.markSent, { messageId: "new_sent" });

    const removed = await t.mutation(api.example.prune, {
      before: 100,
      batch: 200,
    });
    expect(removed).toBe(2);
    expect(await t.query(api.example.get, { messageId: "old_sent" })).toBeNull();
    expect(await t.query(api.example.get, { messageId: "old_fail" })).toBeNull();
    expect(
      await t.query(api.example.get, { messageId: "still_queued" }),
    ).not.toBeNull();
    expect(
      await t.query(api.example.get, { messageId: "new_sent" }),
    ).not.toBeNull();
  });

  test("prune with no cutoff honors the 30-day retention window", async () => {
    const t = setup();
    await t.mutation(api.example.enqueue, {
      messageId: "d",
      to: "u@example.com",
      from: "f@example.com",
      transport: "jmap",
    });
    await t.mutation(api.example.markSending, { messageId: "d" });
    await t.mutation(api.example.markSent, { messageId: "d" });
    const sent = await t.query(api.example.get, { messageId: "d" });
    expect(sent?.status).toBe("sent");
    const sentAt = sent?.updatedAt ?? Number.NaN;
    vi.setSystemTime(sentAt + 2_592_000_000);
    expect(await t.mutation(api.example.prune, {})).toBe(0);
    vi.setSystemTime(sentAt + 2_592_000_001);
    expect(await t.mutation(api.example.prune, {})).toBe(1);
  });

  test.each(["messageId", "to", "from", "transport", "idempotencyKey"])(
    "enqueue rejects an empty %s",
    async (field) => {
      const t = setup();
      const args = {
        messageId: "m1",
        to: "user@example.com",
        from: "no-reply@example.org",
        transport: "jmap",
        [field]: "",
      };
      await expect(t.mutation(api.example.enqueue, args)).rejects.toThrow(
        /INVALID_ARGUMENT/,
      );
      expect(await t.query(api.example.get, { messageId: "m1" })).toBeNull();
    },
  );

  test.each([Number.NaN, 0, -1, 1.5])(
    "enqueue rejects invalid maxAttempts %s",
    async (maxAttempts) => {
      const t = setup();
      await expect(
        t.mutation(api.example.enqueue, {
          messageId: "m1",
          to: "user@example.com",
          from: "no-reply@example.org",
          transport: "jmap",
          maxAttempts,
        }),
      ).rejects.toThrow(/INVALID_MAX_ATTEMPTS/);
    },
  );

  test.each([Number.NaN, 0, -1, 1.5, 501])("rejects invalid batch %s", async (batch) => {
    const t = setup();
    await expect(t.mutation(api.example.prune, { batch })).rejects.toThrow(
      /INVALID_BATCH|integer between/,
    );
  });

  test("rejects a non-finite cutoff", async () => {
    const t = setup();
    await expect(
      t.mutation(api.example.prune, { before: Number.NaN }),
    ).rejects.toThrow(/INVALID_BEFORE|finite/);
  });

  test("prune on an empty table returns 0", async () => {
    const t = setup();
    expect(
      await t.mutation(api.example.prune, { before: 9_999_999, batch: 200 }),
    ).toBe(0);
  });

  test("prune above the batch size self-reschedules and clears the whole tail", async () => {
    const t = setup();
    for (let i = 0; i < 5; i++) {
      await t.mutation(api.example.enqueue, {
        messageId: `t${i}`,
        to: "u@example.com",
        from: "f@example.com",
        transport: "jmap",
      });
      await t.mutation(api.example.markSending, { messageId: `t${i}` });
      await t.mutation(api.example.markSent, { messageId: `t${i}` });
    }
    vi.setSystemTime(1_000);
    const firstPass = await t.mutation(api.example.prune, {
      before: 1_000,
      batch: 2,
    });
    expect(firstPass).toBe(2);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    for (let i = 0; i < 5; i++) {
      expect(await t.query(api.example.get, { messageId: `t${i}` })).toBeNull();
    }
  });

  test("prune fills a batch across both terminal states", async () => {
    const t = setup();
    await t.mutation(api.example.enqueue, {
      messageId: "b_s",
      to: "u@example.com",
      from: "f@example.com",
      transport: "jmap",
    });
    await t.mutation(api.example.markSending, { messageId: "b_s" });
    await t.mutation(api.example.markSent, { messageId: "b_s" });
    await t.mutation(api.example.enqueueStrict, {
      messageId: "b_f",
      payload: { subject: "s", html: "h" },
    });
    await t.mutation(api.example.markSending, { messageId: "b_f" });
    await t.mutation(api.example.markFailed, { messageId: "b_f" });
    await t.mutation(api.example.markSending, { messageId: "b_f" });
    await t.mutation(api.example.markFailed, { messageId: "b_f" });
    vi.setSystemTime(1_000);
    // batch=1 → first pass removes one sent, self-reschedules for the failed
    const firstPass = await t.mutation(api.example.prune, {
      before: 1_000,
      batch: 1,
    });
    expect(firstPass).toBe(1);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await t.query(api.example.get, { messageId: "b_s" })).toBeNull();
    expect(await t.query(api.example.get, { messageId: "b_f" })).toBeNull();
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

  // Convex caps the data one mutation reads (8 MiB on the smallest plan); convex-test
  // does not, so the test counts the rows one cron pass deletes. Before the byte
  // budget, the cron's pass read all 200 rows of its batch, payload included.
  test("one cron pass stays under the read limit when payloads are large", async () => {
    const t = convexTest(schema, modules);
    const email = t.registerComponent<CronModules>("email", componentSchema, componentModules);
    const payload = { subject: "s", html: "x".repeat(900_000) };
    for (let i = 0; i < 20; i++) {
      await t.mutation(api.example.enqueue, {
        messageId: `big${String(i)}`,
        to: "u@example.com",
        from: "f@example.com",
        transport: "jmap",
        payload,
      });
      await t.mutation(api.example.markSent, { messageId: `big${String(i)}` });
    }
    await t.mutation(api.example.enqueue, {
      messageId: "big_queued",
      to: "u@example.com",
      from: "f@example.com",
      transport: "jmap",
      payload,
    });
    vi.setSystemTime(DEFAULT_RETENTION_MS + 1_000);

    const job = crons.crons["email:prune"];
    const [moduleName = "", functionName = ""] = (job?.name ?? "").split(":");
    const cronFn = email[moduleName]?.[functionName];
    expect(cronFn).toBeDefined();
    const [cronArgs] = job?.args as [Record<string, unknown>];
    const removed = await t.mutation(cronFn!, cronArgs);
    const readLimitRows = Math.floor((8 * 1024 * 1024) / 900_000);
    expect(removed).toBeGreaterThan(0);
    expect(removed).toBeLessThan(readLimitRows);

    await t.finishAllScheduledFunctions(vi.runAllTimers);
    for (let i = 0; i < 20; i++) {
      expect(await t.query(api.example.get, { messageId: `big${String(i)}` })).toBeNull();
    }
    expect((await t.query(api.example.get, { messageId: "big_queued" }))?.status).toBe("queued");
  });

  test("the bounded pass stops at its batch and fills it across both terminal states", async () => {
    const t = convexTest(schema, modules);
    const email = t.registerComponent<CronModules>("email", componentSchema, componentModules);
    const pruneBounded = email.mutations?.pruneBounded;
    expect(pruneBounded).toBeDefined();
    for (const id of ["s1", "s2", "s3"]) {
      await t.mutation(api.example.enqueue, { messageId: id, to: "u@example.com", from: "f@example.com", transport: "jmap" });
      await t.mutation(api.example.markSent, { messageId: id });
    }
    await t.mutation(api.example.enqueue, {
      messageId: "f1",
      to: "u@example.com",
      from: "f@example.com",
      transport: "jmap",
      maxAttempts: 1,
    });
    await t.mutation(api.example.markSending, { messageId: "f1" });
    await t.mutation(api.example.markFailed, { messageId: "f1" });
    vi.setSystemTime(1_000);
    expect(await t.mutation(pruneBounded!, { before: 1_000, batch: 2, maxBytes: PRUNE_MAX_BYTES })).toBe(2);
    expect(await t.mutation(pruneBounded!, { before: 1_000, batch: 5, maxBytes: PRUNE_MAX_BYTES })).toBe(2);
    expect(await t.query(api.example.get, { messageId: "f1" })).toBeNull();
    expect(await t.mutation(pruneBounded!, { batch: 5, maxBytes: PRUNE_MAX_BYTES })).toBe(0);
    await expect(t.mutation(pruneBounded!, { batch: 0, maxBytes: PRUNE_MAX_BYTES })).rejects.toThrow(/INVALID_BATCH/);
  });
});

type CronModules = Record<
  string,
  Record<string, FunctionReference<"mutation", "internal", Record<string, unknown>, number>> | undefined
>;

describe("email — queue → SMTP send wiring (flushQueuedOverSmtp)", () => {
  test("flushes queued messages over the (fake) SMTP transport and records the outcome", async () => {
    const t = setup();
    await t.mutation(api.example.enqueue, {
      messageId: "ok1",
      to: "user@example.com",
      from: "no-reply@example.org",
      transport: "smtp",
      payload: { subject: "Hi", html: "<p>Welcome</p>" },
    });
    await t.mutation(api.example.enqueue, {
      messageId: "bad1",
      to: "bounce@example.com",
      from: "no-reply@example.org",
      transport: "smtp",
    });

    const outcomes = await t.mutation(api.example.flushQueuedOverSmtp, {});
    expect(outcomes).toContainEqual({
      messageId: "ok1",
      outcome: "sent",
      providerId: "<smtp-user@example.com>",
    });
    expect(outcomes).toContainEqual({ messageId: "bad1", outcome: "failed" });

    const sent = await t.query(api.example.get, { messageId: "ok1" });
    expect(sent?.status).toBe("sent");
    expect(sent?.providerId).toBe("<smtp-user@example.com>");

    // the bounce re-queued (attempts remain under the default budget of 5)
    const bounced = await t.query(api.example.get, { messageId: "bad1" });
    expect(bounced?.status).toBe("queued");
    expect(bounced?.attempts).toBe(1);
    expect(bounced?.error).toMatch(/550 mailbox unavailable/);
  });

  test("flush on an empty queue is a no-op", async () => {
    const t = setup();
    expect(await t.mutation(api.example.flushQueuedOverSmtp, {})).toEqual([]);
  });

  test("flush respects the limit", async () => {
    const t = setup();
    for (let i = 0; i < 3; i++) {
      vi.setSystemTime(i);
      await t.mutation(api.example.enqueue, {
        messageId: `f${i}`,
        to: "user@example.com",
        from: "no-reply@example.org",
        transport: "smtp",
        payload: { subject: "s", html: "<p>h</p>" },
      });
    }
    const outcomes = await t.mutation(api.example.flushQueuedOverSmtp, {
      limit: 2,
    });
    expect(outcomes).toHaveLength(2);
    expect(outcomes.map((o) => o.messageId)).toEqual(["f0", "f1"]);
  });
});

describe("email — queue → JMAP send wiring (flushQueuedOverJmap)", () => {
  test("flushes queued messages over the (fake) JMAP fetch and records the outcome", async () => {
    const t = setup();
    await t.mutation(api.example.enqueue, {
      messageId: "j_ok",
      to: "user@example.com",
      from: "no-reply@example.org",
      transport: "jmap",
      payload: { subject: "Hi", html: "<p>Welcome</p>" },
    });
    await t.mutation(api.example.enqueue, {
      messageId: "j_bad",
      to: "bounce@example.com",
      from: "no-reply@example.org",
      transport: "jmap",
    });

    const outcomes = await t.mutation(api.example.flushQueuedOverJmap, {});
    expect(outcomes).toContainEqual({
      messageId: "j_ok",
      outcome: "sent",
      providerId: "jmap-user@example.com",
    });
    expect(outcomes).toContainEqual({ messageId: "j_bad", outcome: "failed" });

    const sent = await t.query(api.example.get, { messageId: "j_ok" });
    expect(sent?.status).toBe("sent");
    expect(sent?.providerId).toBe("jmap-user@example.com");

    // the bounce re-queued (attempts remain under the default budget of 5)
    const bounced = await t.query(api.example.get, { messageId: "j_bad" });
    expect(bounced?.status).toBe("queued");
    expect(bounced?.attempts).toBe(1);
    expect(bounced?.error).toMatch(/HTTP 550/);
  });

  test("flush on an empty queue is a no-op", async () => {
    const t = setup();
    expect(await t.mutation(api.example.flushQueuedOverJmap, {})).toEqual([]);
  });
});

describe("email — multi-transport routing (flushQueuedRouted)", () => {
  test("routes each queued message to the adapter named by its transport tag", async () => {
    const t = setup();
    await t.mutation(api.example.enqueue, {
      messageId: "r_smtp",
      to: "user@example.com",
      from: "no-reply@example.org",
      transport: "smtp",
      payload: { subject: "S", html: "<p>via smtp</p>" },
    });
    await t.mutation(api.example.enqueue, {
      messageId: "r_jmap",
      to: "user2@example.com",
      from: "no-reply@example.org",
      transport: "jmap",
      payload: { subject: "J", html: "<p>via jmap</p>" },
    });

    const outcomes = await t.mutation(api.example.flushQueuedRouted, {});
    expect(outcomes).toContainEqual({
      messageId: "r_smtp",
      transport: "smtp",
      outcome: "sent",
      providerId: "<smtp-user@example.com>",
    });
    expect(outcomes).toContainEqual({
      messageId: "r_jmap",
      transport: "jmap",
      outcome: "sent",
      providerId: "jmap-user2@example.com",
    });

    const smtpMsg = await t.query(api.example.get, { messageId: "r_smtp" });
    expect(smtpMsg?.providerId).toBe("<smtp-user@example.com>");
    const jmapMsg = await t.query(api.example.get, { messageId: "r_jmap" });
    expect(jmapMsg?.providerId).toBe("jmap-user2@example.com");
  });
});

describe("email — host/component table isolation", () => {
  test("a host note lives in the host table, separate from the component", async () => {
    const t = setup();
    await t.mutation(api.example.enqueue, {
      messageId: "iso",
      to: "u@example.com",
      from: "f@example.com",
      transport: "jmap",
    });
    await t.mutation(api.example.addNote, { messageId: "iso", note: "hi" });
    expect(await t.query(api.example.getNote, { messageId: "iso" })).toBe("hi");
    expect((await t.query(api.example.get, { messageId: "iso" }))?.status).toBe(
      "queued",
    );
    // a note for a message with no component row is fine — fully decoupled
    await t.mutation(api.example.addNote, { messageId: "orphan", note: "x" });
    expect(await t.query(api.example.getNote, { messageId: "orphan" })).toBe("x");
    expect(await t.query(api.example.get, { messageId: "orphan" })).toBeNull();
  });
});

/** Settle `promise` and return the `data` of the `ConvexError` it rejected with. */
async function convexErrorData(promise: Promise<unknown>): Promise<unknown> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(ConvexError);
  return error instanceof ConvexError ? error.data : undefined;
}

/** A host parser that accepts only `{ subject: string; html: string }`. */
function receiptParser(value: unknown): { subject: string; html: string } {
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
  return { subject: value.subject, html: value.html };
}

const BASE = {
  to: "u@example.com",
  from: "f@example.com",
  transport: "jmap",
} as const;

describe("email — transitions from queued without a claim", () => {
  test("markSent on a queued message is accepted", async () => {
    const t = setup();
    await t.mutation(api.example.enqueue, { messageId: "q_sent", ...BASE });
    await t.mutation(api.example.markSent, {
      messageId: "q_sent",
      providerId: "p1",
    });
    const msg = await t.query(api.example.get, { messageId: "q_sent" });
    expect(msg?.status).toBe("sent");
    expect(msg?.providerId).toBe("p1");
    expect(msg?.attempts).toBe(0);
  });

  test("markFailed on a queued message keeps attempts and records error", async () => {
    const t = setup();
    await t.mutation(api.example.enqueue, { messageId: "q_fail", ...BASE });
    const result = await t.mutation(api.example.markFailed, {
      messageId: "q_fail",
      error: "rejected before send",
    });
    expect(result).toEqual({ status: "queued", retried: true });
    const msg = await t.query(api.example.get, { messageId: "q_fail" });
    expect(msg?.status).toBe("queued");
    expect(msg?.attempts).toBe(0);
    expect(msg?.error).toBe("rejected before send");
  });
});

describe("email — listByStatus ordering", () => {
  test("a re-queued message keeps its place (ordered by createdAt)", async () => {
    const t = setup();
    for (const [index, messageId] of ["o1", "o2", "o3"].entries()) {
      vi.setSystemTime(index * 10);
      await t.mutation(api.example.enqueue, { messageId, ...BASE });
    }
    vi.setSystemTime(100);
    await t.mutation(api.example.markSending, { messageId: "o1" });
    await t.mutation(api.example.markFailed, { messageId: "o1", error: "421" });
    const queued = await t.query(api.example.listByStatus, {
      status: "queued",
      paginationOpts: { cursor: null, numItems: 10 },
    });
    expect(queued.page.map((m) => m.messageId)).toEqual(["o1", "o2", "o3"]);
    expect(queued.page[0]?.updatedAt).toBe(100);
  });
});

describe("email — prune frees ids and keys", () => {
  test("a pruned messageId and idempotencyKey can be used again", async () => {
    const t = setup();
    const args = { messageId: "reuse", ...BASE, idempotencyKey: "k:reuse" };
    await t.mutation(api.example.enqueue, args);
    await t.mutation(api.example.markSending, { messageId: "reuse" });
    await t.mutation(api.example.markSent, { messageId: "reuse" });
    vi.setSystemTime(1_000);
    expect(await t.mutation(api.example.prune, { before: 1_000 })).toBe(1);
    expect(await t.mutation(api.example.enqueue, args)).toEqual({
      messageId: "reuse",
      deduplicated: false,
    });
    const msg = await t.query(api.example.get, { messageId: "reuse" });
    expect(msg?.status).toBe("queued");
    expect(msg?.idempotencyKey).toBe("k:reuse");
    expect(msg?.createdAt).toBe(1_000);
  });
});

describe("email — prune argument bounds", () => {
  test("batch 500 (the maximum) is accepted", async () => {
    const t = setup();
    expect(await t.mutation(api.example.prune, { batch: 500 })).toBe(0);
  });

  test.each([Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "before %s gives INVALID_BEFORE",
    async (before) => {
      const t = setup();
      expect(
        await convexErrorData(t.mutation(api.example.prune, { before })),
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
      expect(await t.query(api.example.get, { messageId: "bad_default" })).toBeNull();
    },
  );

  test("a per-call maxAttempts of Infinity gives INVALID_MAX_ATTEMPTS", async () => {
    const t = setup();
    expect(
      await convexErrorData(
        t.mutation(api.example.enqueue, {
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
    await t.mutation(api.example.enqueue, {
      messageId: "stale",
      ...BASE,
      payload: { subject: "old shape" },
    });
    await expect(
      t.query(api.example.getStrict, { messageId: "stale" }),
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
        t.mutation(api.example.enqueue, { ...BASE, messageId: "" }),
      ),
    ).toEqual({ code: "INVALID_ARGUMENT", message: "messageId must not be empty" });
  });

  test("INVALID_MAX_ATTEMPTS", async () => {
    const t = setup();
    expect(
      await convexErrorData(
        t.mutation(api.example.enqueue, { messageId: "m", ...BASE, maxAttempts: 0 }),
      ),
    ).toEqual({
      code: "INVALID_MAX_ATTEMPTS",
      message: "maxAttempts must be a positive integer",
    });
  });

  test("DUPLICATE_MESSAGE", async () => {
    const t = setup();
    await t.mutation(api.example.enqueue, { messageId: "dup", ...BASE });
    expect(
      await convexErrorData(
        t.mutation(api.example.enqueue, { messageId: "dup", ...BASE }),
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
        t.mutation(api.example.markSending, { messageId: "ghost" }),
      ),
    ).toEqual({ code: "NOT_FOUND", message: 'message "ghost" not found' });
  });

  test("TERMINAL_STATE", async () => {
    const t = setup();
    await t.mutation(api.example.enqueue, { messageId: "done", ...BASE });
    await t.mutation(api.example.markSent, { messageId: "done" });
    expect(
      await convexErrorData(
        t.mutation(api.example.markFailed, { messageId: "done" }),
      ),
    ).toEqual({
      code: "TERMINAL_STATE",
      message: 'message "done" is already sent and cannot transition',
    });
  });

  test("INVALID_TRANSITION", async () => {
    const t = setup();
    await t.mutation(api.example.enqueue, { messageId: "busy", ...BASE });
    await t.mutation(api.example.markSending, { messageId: "busy" });
    expect(
      await convexErrorData(
        t.mutation(api.example.markSending, { messageId: "busy" }),
      ),
    ).toEqual({
      code: "INVALID_TRANSITION",
      message: 'message "busy" is already sending',
    });
  });

  test("INVALID_BATCH", async () => {
    const t = setup();
    expect(
      await convexErrorData(t.mutation(api.example.prune, { batch: 0 })),
    ).toEqual({
      code: "INVALID_BATCH",
      message: "batch must be an integer between 1 and 500",
    });
  });

  test("INVALID_BEFORE", async () => {
    const t = setup();
    expect(
      await convexErrorData(t.mutation(api.example.prune, { before: Number.NaN })),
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

  test.each(capped)("enqueue accepts %s at %d and rejects one more", async (field, max) => {
    const t = setup();
    const atLimit = { messageId: "m_cap", ...BASE, [field]: "a".repeat(max) };
    await t.mutation(api.example.enqueue, atLimit);
    const stored = await t.query(api.example.get, { messageId: atLimit.messageId });
    expect(stored?.[field]).toBe("a".repeat(max));

    const over = { messageId: "m_over", ...BASE, [field]: "b".repeat(max + 1) };
    expect(await convexErrorData(t.mutation(api.example.enqueue, over))).toEqual({
      code: "INVALID_ARGUMENT",
      message: `${field} must be at most ${String(max)} UTF-16 code units`,
    });
    expect(await t.query(api.example.get, { messageId: over.messageId })).toBeNull();
  });

  test("length counts UTF-16 code units: 256 emoji (512 units) pass, 513 units fail", async () => {
    const t = setup();
    const emoji = "\u{1F600}".repeat(MAX_ID_LENGTH / 2);
    expect(emoji.length).toBe(MAX_ID_LENGTH);
    expect([...emoji]).toHaveLength(MAX_ID_LENGTH / 2);
    expect(new TextEncoder().encode(emoji).length).toBe(MAX_ID_LENGTH * 2);
    await t.mutation(api.example.enqueue, { messageId: emoji, ...BASE });
    expect((await t.query(api.example.get, { messageId: emoji }))?.messageId).toBe(emoji);

    const oneMore = `a${emoji}`;
    expect(oneMore.length).toBe(MAX_ID_LENGTH + 1);
    expect(await convexErrorData(t.mutation(api.example.enqueue, { messageId: oneMore, ...BASE }))).toEqual({
      code: "INVALID_ARGUMENT",
      message: `messageId must be at most ${String(MAX_ID_LENGTH)} UTF-16 code units`,
    });
  });

  test("markSent accepts providerId at 512, rejects 513, and a replay on sent stays a no-op", async () => {
    const t = setup();
    await t.mutation(api.example.enqueue, { messageId: "m_over", ...BASE });
    await t.mutation(api.example.markSending, { messageId: "m_over" });
    expect(
      await convexErrorData(
        t.mutation(api.example.markSent, {
          messageId: "m_over",
          providerId: "p".repeat(MAX_ID_LENGTH + 1),
        }),
      ),
    ).toEqual({
      code: "INVALID_ARGUMENT",
      message: `providerId must be at most ${String(MAX_ID_LENGTH)} UTF-16 code units`,
    });
    expect((await t.query(api.example.get, { messageId: "m_over" }))?.status).toBe("sending");

    const atLimit = "q".repeat(MAX_ID_LENGTH);
    await t.mutation(api.example.markSent, { messageId: "m_over", providerId: atLimit });
    await t.mutation(api.example.markSent, {
      messageId: "m_over",
      providerId: "r".repeat(MAX_ID_LENGTH + 1),
    });
    const sent = await t.query(api.example.get, { messageId: "m_over" });
    expect(sent?.status).toBe("sent");
    expect(sent?.providerId).toBe(atLimit);
  });

  test("markSent on a failed message with a providerId over 512 is TERMINAL_STATE", async () => {
    const t = setup();
    await t.mutation(api.example.enqueueStrict, {
      messageId: "m_failed_cap",
      payload: { subject: "s", html: "h" },
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      await t.mutation(api.example.markSending, { messageId: "m_failed_cap" });
      await t.mutation(api.example.markFailed, { messageId: "m_failed_cap" });
    }
    expect(
      await convexErrorData(
        t.mutation(api.example.markSent, {
          messageId: "m_failed_cap",
          providerId: "p".repeat(MAX_ID_LENGTH + 1),
        }),
      ),
    ).toMatchObject({ code: "TERMINAL_STATE" });
  });

  async function failWith(error: string): Promise<string | undefined> {
    const t = setup();
    await t.mutation(api.example.enqueue, { messageId: "m_err", ...BASE });
    await t.mutation(api.example.markSending, { messageId: "m_err" });
    expect(await t.mutation(api.example.markFailed, { messageId: "m_err", error })).toEqual({
      status: "queued",
      retried: true,
    });
    return (await t.query(api.example.get, { messageId: "m_err" }))?.error;
  }

  test("markFailed stores an error of exactly 2048 units unchanged", async () => {
    const error = "e".repeat(MAX_ERROR_LENGTH);
    expect(await failWith(error)).toBe(error);
  });

  test("markFailed truncates an error of 2049 units to 2048", async () => {
    expect(await failWith("e".repeat(MAX_ERROR_LENGTH + 1))).toBe("e".repeat(MAX_ERROR_LENGTH));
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
const insertLegacyRow = internalMutation({
  args: { row: legacyRow },
  returns: v.null(),
  handler: async (ctx, { row }) => {
    await ctx.db.insert("messages", row);
    return null;
  },
});

interface LegacySeed {
  legacySeed: {
    insert: FunctionReference<"mutation", "internal", { row: Infer<typeof legacyRow> }, null>;
  };
}

describe("email — rows stored by 0.1.0 with over-limit values", () => {
  test("stay readable and still transition; the old idempotencyKey no longer dedups", async () => {
    const t = convexTest(schema, modules);
    const seed = t.registerComponent<LegacySeed>("email", componentSchema, {
      ...componentModules,
      "../../src/component/legacySeed.ts": () => Promise.resolve({ insert: insertLegacyRow }),
    });
    const longId = "i".repeat(MAX_ID_LENGTH + 1);
    const longAddress = `${"a".repeat(MAX_ADDRESS_LENGTH)}@example.com`;
    const longError = "e".repeat(MAX_ERROR_LENGTH + 100);
    const row = {
      to: longAddress,
      from: longAddress,
      transport: longId,
      attempts: 0,
      maxAttempts: 3,
      createdAt: 0,
      updatedAt: 0,
    };
    await t.mutation(seed.legacySeed.insert, {
      row: {
        ...row,
        messageId: longId,
        status: "queued",
        subjectRef: longId,
        idempotencyKey: longId,
        error: longError,
      },
    });
    await t.mutation(seed.legacySeed.insert, {
      row: { ...row, messageId: "legacy_sent", status: "sent", providerId: longId, attempts: 1 },
    });

    const read = await t.query(api.example.get, { messageId: longId });
    expect(read).toMatchObject({
      messageId: longId,
      to: longAddress,
      from: longAddress,
      transport: longId,
      subjectRef: longId,
      idempotencyKey: longId,
      error: longError,
      status: "queued",
    });
    const listed = await t.query(api.example.listByStatus, {
      status: "queued",
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(listed.page.map((m) => m.messageId)).toEqual([longId]);

    expect(await t.mutation(api.example.markSending, { messageId: longId })).toEqual({ attempts: 1 });
    expect(await t.mutation(api.example.markFailed, { messageId: longId, error: longError })).toEqual({
      status: "queued",
      retried: true,
    });
    const failed = await t.query(api.example.get, { messageId: longId });
    expect(failed?.error).toBe(longError.slice(0, MAX_ERROR_LENGTH));
    expect(failed?.to).toBe(longAddress);

    await t.mutation(api.example.markSending, { messageId: longId });
    await t.mutation(api.example.markSent, { messageId: longId, providerId: "p1" });
    const sent = await t.query(api.example.get, { messageId: longId });
    expect(sent).toMatchObject({ status: "sent", providerId: "p1", to: longAddress, transport: longId });
    expect(sent?.error).toBeUndefined();

    await t.mutation(api.example.markSent, { messageId: "legacy_sent", providerId: "p2" });
    expect((await t.query(api.example.get, { messageId: "legacy_sent" }))?.providerId).toBe(longId);

    expect(
      await convexErrorData(
        t.mutation(api.example.enqueue, { messageId: "m_new", ...BASE, idempotencyKey: longId }),
      ),
    ).toEqual({
      code: "INVALID_ARGUMENT",
      message: `idempotencyKey must be at most ${String(MAX_ID_LENGTH)} UTF-16 code units`,
    });
  });
});
