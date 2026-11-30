import addressparser from "nodemailer/lib/addressparser";
import { describe, expect, test } from "vitest";
import {
  buildEmailCreate,
  buildSubmitRequest,
  createJmapSender,
  discoverJmapSession,
  parseSubmitResponse,
  sendViaJmap,
  validateJmapConfig,
} from "./send.js";
import type {
  JmapConfig,
  JmapFetch,
  JmapRequestInit,
  JmapResponse,
} from "./types.js";

const CONFIG: JmapConfig = {
  endpoint: "https://mail.example.com/jmap",
  token: "tok",
  accountId: "acc1",
  identityId: "id1",
  mailboxId: "mb1",
};

/** A canned JMAP HTTP response. */
function res(
  body: unknown,
  init?: { ok?: boolean; status?: number },
): JmapResponse {
  return {
    ok: init?.ok ?? true,
    status: init?.status ?? 200,
    json: () => Promise.resolve(body),
  };
}

/** A fake fetch that returns canned responses in order and records the requests. */
function queueFetch(responses: JmapResponse[]): {
  fetchFn: JmapFetch;
  calls: Array<{ url: string; init: JmapRequestInit }>;
} {
  const calls: Array<{ url: string; init: JmapRequestInit }> = [];
  let i = 0;
  const fetchFn: JmapFetch = (url, init) => {
    calls.push({ url, init });
    const next = responses[i];
    i += 1;
    return next === undefined
      ? Promise.reject(new Error("No queued JMAP response"))
      : Promise.resolve(next);
  };
  return { fetchFn, calls };
}

/** A successful Email/set + EmailSubmission/set response body. */
function sendOkBody(emailId = "E1", subId = "S1"): unknown {
  return {
    methodResponses: [
      ["Email/set", { created: { draft: { id: emailId } } }, "0"],
      ["EmailSubmission/set", { created: { sub: { id: subId } } }, "1"],
    ],
  };
}

describe("validateJmapConfig", () => {
  test("returns a fully valid config unchanged", () => {
    expect(validateJmapConfig(CONFIG)).toBe(CONFIG);
  });

  test("rejects a whitespace-only id", () => {
    expect(() => validateJmapConfig({ ...CONFIG, endpoint: "  " })).toThrow(
      /endpoint/,
    );
  });

  test("rejects a non-string id", () => {
    expect(() =>
      validateJmapConfig({ ...CONFIG, token: 123 as unknown as string }),
    ).toThrow(/token/);
  });

  test("rejects each missing required id", () => {
    expect(() => validateJmapConfig({ ...CONFIG, accountId: "" })).toThrow(
      /accountId/,
    );
    expect(() => validateJmapConfig({ ...CONFIG, identityId: "" })).toThrow(
      /identityId/,
    );
    expect(() => validateJmapConfig({ ...CONFIG, mailboxId: "" })).toThrow(
      /mailboxId/,
    );
  });
});

describe("buildEmailCreate", () => {
  const BUILD_CONFIG = { mailboxId: "mb1" };

  test("builds a multipart/alternative body when text and html are both set", () => {
    const { email, envelope } = buildEmailCreate(
      {
        to: "to@example.com",
        from: "from@example.com",
        subject: "Hi",
        text: "plain",
        html: "<p>h</p>",
        replyTo: "r@example.com",
        headers: { "X-Tag": "welcome" },
      },
      { mailboxId: "mb1" },
    );
    expect(email.mailboxIds).toEqual({ mb1: true });
    expect(email.from).toEqual([{ email: "from@example.com" }]);
    expect(email.to).toEqual([{ email: "to@example.com" }]);
    expect(email.subject).toBe("Hi");
    expect(email.replyTo).toEqual([{ email: "r@example.com" }]);
    expect(email["header:X-Tag:asText"]).toBe("welcome");
    const structure = email.bodyStructure as { type: string };
    expect(structure.type).toBe("multipart/alternative");
    expect(email.bodyValues).toEqual({
      text: { value: "plain" },
      html: { value: "<p>h</p>" },
    });
    expect(envelope).toEqual({
      mailFrom: { email: "from@example.com" },
      rcptTo: [{ email: "to@example.com" }],
    });
  });

  test("builds an html-only body and omits subject/replyTo/headers when absent", () => {
    const { email } = buildEmailCreate(
      { to: "to@example.com", from: "f@example.com", html: "<p>h</p>" },
      BUILD_CONFIG,
    );
    expect((email.bodyStructure as { type: string }).type).toBe("text/html");
    expect(email.bodyValues).toEqual({ html: { value: "<p>h</p>" } });
    expect(email.subject).toBeUndefined();
    expect(email.replyTo).toBeUndefined();
    expect(email["header:X:asText"]).toBeUndefined();
  });

  test("builds a text-only body", () => {
    const { email } = buildEmailCreate(
      { to: "to@example.com", from: "f@example.com", text: "plain" },
      BUILD_CONFIG,
    );
    expect((email.bodyStructure as { type: string }).type).toBe("text/plain");
    expect(email.bodyValues).toEqual({ text: { value: "plain" } });
  });

  test("falls back to config.from and splits a comma-separated recipient list", () => {
    const { email, envelope } = buildEmailCreate(
      { to: "a@example.com, b@example.com ,c@example.com", text: "x" },
      { ...BUILD_CONFIG, from: "cfg@example.com" },
    );
    expect(email.from).toEqual([{ email: "cfg@example.com" }]);
    expect(email.to).toEqual([
      { email: "a@example.com" },
      { email: "b@example.com" },
      { email: "c@example.com" },
    ]);
    expect(envelope.rcptTo).toHaveLength(3);
  });

  test("rejects an empty or non-string `to`", () => {
    expect(() =>
      buildEmailCreate(
        { to: "", text: "x" },
        { ...BUILD_CONFIG, from: "f@example.com" },
      ),
    ).toThrow(/`to`/);
    expect(() =>
      buildEmailCreate(
        { to: 5 as unknown as string, text: "x" },
        { ...BUILD_CONFIG, from: "f@example.com" },
      ),
    ).toThrow(/`to`/);
  });

  test("rejects a missing from (neither message nor config)", () => {
    expect(() =>
      buildEmailCreate({ to: "t@example.com", text: "x" }, BUILD_CONFIG),
    ).toThrow(/`from`/);
    expect(() =>
      buildEmailCreate({ to: "t@example.com", from: "  ", text: "x" }, BUILD_CONFIG),
    ).toThrow(/`from`/);
  });

  test("rejects a body with neither text nor html", () => {
    expect(() =>
      buildEmailCreate({ to: "t@example.com", from: "f@example.com" }, BUILD_CONFIG),
    ).toThrow(/text.*html/);
  });

  test("rejects a recipient list that resolves to no addresses", () => {
    expect(() =>
      buildEmailCreate(
        { to: " , , ", from: "f@example.com", text: "x" },
        BUILD_CONFIG,
      ),
    ).toThrow(/at least one address/);
  });

  test("rejects a from that resolves to no address", () => {
    expect(() =>
      buildEmailCreate({ to: "t@example.com", from: " , ", text: "x" }, BUILD_CONFIG),
    ).toThrow(/`from` must contain an address/);
  });

  test("splits display-name addresses into name and bare email, like the SMTP adapter", () => {
    const { email, envelope } = buildEmailCreate(
      {
        from: "Acme <no-reply@acme.test>",
        to: 'Doe, Jane <jane@x.test>, "Roe, \\"Rick\\"" <rick@x.test>, <ann@x.test>, bob@x.test',
        replyTo: "Support <help@acme.test>",
        text: "hi",
      },
      BUILD_CONFIG,
    );
    expect(email.from).toEqual([{ name: "Acme", email: "no-reply@acme.test" }]);
    expect(email.to).toEqual([
      { name: "Doe, Jane", email: "jane@x.test" },
      { name: 'Roe, "Rick"', email: "rick@x.test" },
      { email: "ann@x.test" },
      { email: "bob@x.test" },
    ]);
    expect(email.replyTo).toEqual([{ name: "Support", email: "help@acme.test" }]);
    expect(envelope).toEqual({
      mailFrom: { email: "no-reply@acme.test" },
      rcptTo: [
        { email: "jane@x.test" },
        { email: "rick@x.test" },
        { email: "ann@x.test" },
        { email: "bob@x.test" },
      ],
    });
  });

  test("passes a name with no address through unchanged, for the server to reject", () => {
    const { envelope } = buildEmailCreate({ to: "a@x.test, Jane", from: "f@x.test", text: "x" }, BUILD_CONFIG);
    expect(envelope.rcptTo).toEqual([{ email: "a@x.test" }, { email: "Jane" }]);
  });

  test("a stray name does not join a later display name across another entry", () => {
    const to = (list: string) => buildEmailCreate({ to: list, from: "f@x.test", text: "x" }, BUILD_CONFIG).email.to;
    expect(to("Doe, a@x.test, Jane <j@x.test>")).toEqual([{ email: "a@x.test" }, { name: "Jane", email: "j@x.test" }]);
    expect(to("Doe, a@x.test, X, Jane <j@x.test>")).toEqual([
      { email: "a@x.test" },
      { name: "X, Jane", email: "j@x.test" },
    ]);
    expect(to('Doe, "Bob", <b@x.test>')).toEqual([{ email: '"Bob"' }, { email: "b@x.test" }]);
    const { email } = buildEmailCreate(
      { to: "t@x.test", from: "Doe, f@x.test, Acme <no-reply@x.test>", text: "x" },
      BUILD_CONFIG,
    );
    expect(email.from).toEqual([{ email: "f@x.test" }, { name: "Acme", email: "no-reply@x.test" }]);
  });

  test("a name with no `<address>` after it is still passed through as an address", () => {
    const rcpt = (list: string) =>
      buildEmailCreate({ to: list, from: "f@x.test", text: "x" }, BUILD_CONFIG).envelope.rcptTo.map((r) => r.email);
    expect(rcpt("a@x.test, bobx.test, c@x.test")).toEqual(["a@x.test", "c@x.test", "bobx.test"]);
    expect(rcpt("bob at x.test, c@x.test")).toEqual(["c@x.test", "bob at x.test"]);
    expect(rcpt('a@x.test, "Bob Smith", c@x.test')).toEqual(["a@x.test", '"Bob Smith"', "c@x.test"]);
    expect(rcpt("Doe, a@x.test")).toEqual(["a@x.test", "Doe"]);
  });

  test("names the addresses as the SMTP adapter (nodemailer) does when every name has an address", () => {
    const inputs = [
      'Doe, Jane <jane@x.test>, "Roe, \\"Rick\\"" <rick@x.test>, <ann@x.test>, bob@x.test',
      "Doe, a@x.test, Jane <j@x.test>",
      "a, b, Jane <j@x.test>",
    ];
    for (const list of inputs) {
      // nodemailer also lists a stray name as `{ name, address: "" }`; compare the addressed entries.
      const expected = addressparser(list, { flatten: true })
        .filter(({ address }) => address !== "")
        .map(({ name, address }) => (name === "" ? { email: address } : { name, email: address }));
      expect(buildEmailCreate({ to: list, from: "f@x.test", text: "x" }, BUILD_CONFIG).email.to, list).toEqual(
        expected,
      );
    }
  });

  test("matches the previous parser on every input except a stray name folded into a later name", () => {
    // The parser before this fix, for inputs whose commas all separate entries.
    const previous = (parts: string[]) => {
      const out: Array<{ name?: string; email: string }> = [];
      let pending: string[] = [];
      for (const part of parts) {
        const open = part.lastIndexOf("<");
        if (open !== -1 && part.endsWith(">")) {
          const raw = [...pending, part.slice(0, open)].join(", ").trim();
          const name = raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1).replace(/\\(.)/g, "$1") : raw;
          const email = part.slice(open + 1, -1).trim();
          out.push(name === "" ? { email } : { name, email });
          pending = [];
        } else if (!part.includes("@") && !part.startsWith('"')) {
          pending.push(part);
        } else {
          out.push({ email: part });
        }
      }
      return [...out, ...pending.map((email) => ({ email }))];
    };
    const isName = (part: string) => !part.includes("<") && !part.includes("@") && !part.startsWith('"');
    // A fold: an unquoted name, then another non-`<address>` entry, then an `<address>` part.
    const folds = (parts: string[]) => {
      let pending = false;
      let stray = false;
      for (const part of parts) {
        if (part.endsWith(">")) {
          if (stray) return true;
          pending = false;
        } else if (isName(part)) {
          pending = true;
        } else if (pending) {
          stray = true;
        }
      }
      return false;
    };
    const tokens = ["a@x.test", "<b@x.test>", "Jane <j@x.test>", "Doe", '"Bob Smith"', "bobx.test", '"Roe, R" <r@x.test>'];
    const lists: string[][] = [[]];
    for (let size = 1; size <= 4; size++) {
      for (const list of lists.filter((l) => l.length === size - 1)) {
        for (const token of tokens) lists.push([...list, token]);
      }
    }
    let folded = 0;
    for (const parts of lists.filter((l) => l.length > 0)) {
      const to = parts.join(", ");
      const now = buildEmailCreate({ to, from: "f@x.test", text: "x" }, BUILD_CONFIG);
      const before = previous(parts);
      // Recipients are always the same as before.
      expect(now.envelope.rcptTo.map((r) => r.email), to).toEqual(before.map((e) => e.email));
      if (folds(parts)) {
        folded++;
        expect(now.email.to, to).not.toEqual(before);
      } else {
        expect(now.email.to, to).toEqual(before);
      }
    }
    expect(folded).toBeGreaterThan(100);
  });

  test("rejects CRLF injection in from, to, replyTo, subject, and headers", () => {
    const base = { to: "t@example.com", from: "f@example.com", text: "x" };
    expect(() =>
      buildEmailCreate({ ...base, from: "f@example.com\r\nX" }, BUILD_CONFIG),
    ).toThrow(/`from`/);
    expect(() =>
      buildEmailCreate({ ...base, to: "t@example.com\nBcc: e" }, BUILD_CONFIG),
    ).toThrow(/`to`/);
    expect(() =>
      buildEmailCreate({ ...base, replyTo: "r@example.com\rX" }, BUILD_CONFIG),
    ).toThrow(/`replyTo`/);
    expect(() =>
      buildEmailCreate({ ...base, subject: "Hi\r\nInjected" }, BUILD_CONFIG),
    ).toThrow(/`subject`/);
    expect(() =>
      buildEmailCreate({ ...base, headers: { "X-A\nB": "v" } }, BUILD_CONFIG),
    ).toThrow(/headers/);
    expect(() =>
      buildEmailCreate({ ...base, headers: { "X-A": "v\r\nC" } }, BUILD_CONFIG),
    ).toThrow(/headers/);
  });

  test.each(["a@example.com,\r\nb@example.com", "a@example.com\r\n"])(
    "rejects CR/LF that the address split would trim away (%j)",
    (to) => {
      expect(() =>
        buildEmailCreate({ to, from: "f@example.com", text: "x" }, BUILD_CONFIG),
      ).toThrow("jmap message: `to` must not contain CR or LF");
    },
  );

  test("treats explicitly undefined optional fields as absent", () => {
    const { email } = buildEmailCreate(
      {
        to: "t@example.com",
        from: undefined,
        subject: undefined,
        text: undefined,
        html: "<p>h</p>",
        replyTo: undefined,
        headers: undefined,
      },
      { ...BUILD_CONFIG, from: "cfg@example.com" },
    );
    expect(email.from).toEqual([{ email: "cfg@example.com" }]);
    expect("subject" in email).toBe(false);
    expect("replyTo" in email).toBe(false);
    expect(email.bodyStructure).toEqual({ type: "text/html", partId: "html" });
    expect(Object.keys(email).filter((key) => key.startsWith("header:"))).toEqual(
      [],
    );
  });
});

describe("buildSubmitRequest", () => {
  test("assembles the Email/set + EmailSubmission/set two-call batch", () => {
    const req = buildSubmitRequest(
      { to: "to@example.com", from: "f@example.com", html: "<p>h</p>" },
      CONFIG,
    );
    expect(req.using).toEqual([
      "urn:ietf:params:jmap:core",
      "urn:ietf:params:jmap:mail",
      "urn:ietf:params:jmap:submission",
    ]);
    const [emailCall, subCall] = req.methodCalls as [
      [string, Record<string, unknown>, string],
      [string, Record<string, unknown>, string],
    ];
    expect(emailCall[0]).toBe("Email/set");
    expect(emailCall[1].accountId).toBe("acc1");
    expect(subCall[0]).toBe("EmailSubmission/set");
    const create = subCall[1].create as {
      sub: { emailId: string; identityId: string };
    };
    expect(create.sub.emailId).toBe("#draft");
    expect(create.sub.identityId).toBe("id1");
  });
});

describe("parseSubmitResponse", () => {
  test("returns the email + submission ids on success", () => {
    expect(parseSubmitResponse(sendOkBody("E9", "S9"))).toEqual({
      messageId: "S9",
      emailId: "E9",
    });
  });

  test("falls back to the Email id when the submission is created without an id", () => {
    const body = {
      methodResponses: [
        ["Email/set", { created: { draft: { id: "M1" } } }, "0"],
        ["EmailSubmission/set", { created: { sub: {} } }, "1"],
      ],
    };
    expect(parseSubmitResponse(body)).toEqual({ messageId: "M1", emailId: "M1" });
  });

  test("ignores a non-array entry and a same-name non-record invocation", () => {
    const body = {
      methodResponses: [
        42,
        ["Email/set", null, "0"],
        ["Email/set", { created: { draft: { id: "E1" } } }, "0b"],
        ["EmailSubmission/set", { created: { sub: { id: "S1" } } }, "1"],
      ],
    };
    expect(parseSubmitResponse(body)).toEqual({
      messageId: "S1",
      emailId: "E1",
    });
  });

  test("throws on a non-object response", () => {
    expect(() => parseSubmitResponse(null)).toThrow(/malformed/);
  });

  test("throws when methodResponses is missing", () => {
    expect(() => parseSubmitResponse({})).toThrow(/malformed/);
  });

  test("throws on a method-level error (with and without a type)", () => {
    expect(() =>
      parseSubmitResponse({
        methodResponses: [["error", { type: "unknownMethod" }, "0"]],
      }),
    ).toThrow(/unknownMethod/);
    expect(() =>
      parseSubmitResponse({ methodResponses: [["error", {}, "0"]] }),
    ).toThrow(/unknown/);
    expect(() =>
      parseSubmitResponse({ methodResponses: [["error", null, "0"]] }),
    ).toThrow(/unknown/);
  });

  test("throws when Email/set or EmailSubmission/set is missing", () => {
    expect(() =>
      parseSubmitResponse({
        methodResponses: [
          ["Email/set", { created: { draft: { id: "E1" } } }, "0"],
        ],
      }),
    ).toThrow(/missing Email\/set or EmailSubmission\/set/);
  });

  test("throws when the Email was notCreated (with and without a SetError type)", () => {
    expect(() =>
      parseSubmitResponse({
        methodResponses: [
          ["Email/set", { notCreated: { draft: { type: "tooLarge" } } }, "0"],
          ["EmailSubmission/set", { created: { sub: { id: "S1" } } }, "1"],
        ],
      }),
    ).toThrow(/Email not created \(tooLarge\)/);
    expect(() =>
      parseSubmitResponse({
        methodResponses: [
          ["Email/set", { notCreated: { draft: {} } }, "0"],
          ["EmailSubmission/set", { created: { sub: { id: "S1" } } }, "1"],
        ],
      }),
    ).toThrow(/Email not created \(unknown\)/);
  });

  test("throws when the EmailSubmission was notCreated", () => {
    expect(() =>
      parseSubmitResponse({
        methodResponses: [
          ["Email/set", { created: { draft: { id: "E1" } } }, "0"],
          [
            "EmailSubmission/set",
            { notCreated: { sub: { type: "forbidden" } } },
            "1",
          ],
        ],
      }),
    ).toThrow(/EmailSubmission not created \(forbidden\)/);
  });

  test("throws when a created entry has no id, is not an object, or created is absent", () => {
    expect(() =>
      parseSubmitResponse({
        methodResponses: [
          ["Email/set", { created: { draft: {} } }, "0"],
          ["EmailSubmission/set", { created: { sub: { id: "S1" } } }, "1"],
        ],
      }),
    ).toThrow(/Email not created \(no id/);
    expect(() =>
      parseSubmitResponse({
        methodResponses: [
          ["Email/set", { created: { draft: 5 } }, "0"],
          ["EmailSubmission/set", { created: { sub: { id: "S1" } } }, "1"],
        ],
      }),
    ).toThrow(/Email not created \(no id/);
    expect(() =>
      parseSubmitResponse({
        methodResponses: [
          ["Email/set", {}, "0"],
          ["EmailSubmission/set", { created: { sub: { id: "S1" } } }, "1"],
        ],
      }),
    ).toThrow(/Email not created \(no id/);
  });
});

describe("sendViaJmap (injected fetch)", () => {
  test("POSTs the batch with a bearer token and returns the ids", async () => {
    const { fetchFn, calls } = queueFetch([res(sendOkBody("E1", "S1"))]);
    const result = await sendViaJmap(
      fetchFn,
      { to: "to@example.com", from: "f@example.com", html: "<p>h</p>" },
      CONFIG,
    );
    expect(result).toEqual({ messageId: "S1", emailId: "E1" });
    expect(calls).toHaveLength(1);
    const [call] = calls;
    if (call === undefined) throw new Error("Expected one JMAP request");
    expect(call.url).toBe(CONFIG.endpoint);
    expect(call.init.method).toBe("POST");
    expect(call.init.headers.Authorization).toBe("Bearer tok");
  });

  test("throws on a non-2xx HTTP status", async () => {
    const { fetchFn } = queueFetch([res(null, { ok: false, status: 401 })]);
    await expect(
      sendViaJmap(
        fetchFn,
        { to: "t@example.com", from: "f@example.com", text: "x" },
        CONFIG,
      ),
    ).rejects.toThrow(/HTTP 401/);
  });

  test("rejects an invalid config before any fetch", async () => {
    const { fetchFn, calls } = queueFetch([res(sendOkBody())]);
    await expect(
      sendViaJmap(
        fetchFn,
        { to: "t@example.com", from: "f@example.com", text: "x" },
        {
          ...CONFIG,
          endpoint: "",
        },
      ),
    ).rejects.toThrow(/endpoint/);
    expect(calls).toHaveLength(0);
  });

  test("rejects an invalid message before any fetch", async () => {
    const { fetchFn, calls } = queueFetch([res(sendOkBody())]);
    await expect(
      sendViaJmap(fetchFn, { to: "", from: "f@example.com", text: "x" }, CONFIG),
    ).rejects.toThrow(/`to`/);
    expect(calls).toHaveLength(0);
  });

  test.each(["a@example.com,\r\nb@example.com", "a@example.com\r\n"])(
    "rejects CR/LF in `to` before any fetch (%j)",
    async (to) => {
      const { fetchFn, calls } = queueFetch([res(sendOkBody())]);
      await expect(
        sendViaJmap(fetchFn, { to, from: "f@example.com", text: "x" }, CONFIG),
      ).rejects.toThrow("jmap message: `to` must not contain CR or LF");
      expect(calls).toHaveLength(0);
    },
  );
});

describe("discoverJmapSession", () => {
  const sessionUrl = "https://mail.example.com/.well-known/jmap";
  const sessionOk = () =>
    res({
      apiUrl: "https://mail.example.com/jmap",
      primaryAccounts: { "urn:ietf:params:jmap:mail": "acc1" },
    });
  const identitiesOk = () =>
    res({
      methodResponses: [
        [
          "Identity/get",
          {
            list: [
              { id: "idA", email: "a@example.com" },
              { id: "idB", email: "b@example.com" },
            ],
          },
          "0",
        ],
      ],
    });
  const mailboxesBody = (list: unknown) =>
    res({ methodResponses: [["Mailbox/get", { list }, "0"]] });

  test("resolves endpoint, account, sent mailbox, and identity by `from`", async () => {
    const { fetchFn } = queueFetch([
      sessionOk(),
      identitiesOk(),
      mailboxesBody([
        { id: "mbInbox", role: "inbox" },
        { id: "mbSent", role: "sent" },
      ]),
    ]);
    const cfg = await discoverJmapSession(fetchFn, {
      sessionUrl,
      token: "tok",
      from: "b@example.com",
    });
    expect(cfg).toEqual({
      endpoint: "https://mail.example.com/jmap",
      token: "tok",
      accountId: "acc1",
      identityId: "idB",
      mailboxId: "mbSent",
      from: "b@example.com",
    });
  });

  test("falls back to the first identity and its email when no `from` is given", async () => {
    const { fetchFn } = queueFetch([
      sessionOk(),
      identitiesOk(),
      mailboxesBody([{ id: "mbDrafts", role: "drafts" }]),
    ]);
    const cfg = await discoverJmapSession(fetchFn, {
      sessionUrl,
      token: "tok",
    });
    expect(cfg.identityId).toBe("idA");
    expect(cfg.from).toBe("a@example.com");
    expect(cfg.mailboxId).toBe("mbDrafts");
  });

  test("matches a display-name `from` by its bare address and keeps it as config.from", async () => {
    const { fetchFn } = queueFetch([
      sessionOk(),
      identitiesOk(),
      mailboxesBody([{ id: "mbSent", role: "sent" }]),
    ]);
    const cfg = await discoverJmapSession(fetchFn, {
      sessionUrl,
      token: "tok",
      from: "Bee Team <B@example.com>",
    });
    expect(cfg.identityId).toBe("idB");
    expect(cfg.from).toBe("Bee Team <B@example.com>");
  });

  test("uses the first identity when `from` holds no address", async () => {
    const { fetchFn } = queueFetch([
      sessionOk(),
      identitiesOk(),
      mailboxesBody([{ id: "mbSent", role: "sent" }]),
    ]);
    const cfg = await discoverJmapSession(fetchFn, { sessionUrl, token: "tok", from: " , " });
    expect(cfg.identityId).toBe("idA");
  });

  test("uses the first identity when `from` matches none, and the first mailbox with no roles", async () => {
    const { fetchFn } = queueFetch([
      sessionOk(),
      identitiesOk(),
      mailboxesBody([{ id: "mbFirst" }, { id: "mbSecond", role: "archive" }]),
    ]);
    const cfg = await discoverJmapSession(fetchFn, {
      sessionUrl,
      token: "tok",
      from: "nomatch@example.com",
    });
    expect(cfg.identityId).toBe("idA");
    expect(cfg.mailboxId).toBe("mbFirst");
  });

  test("rejects an empty sessionUrl or token", async () => {
    const { fetchFn } = queueFetch([]);
    await expect(
      discoverJmapSession(fetchFn, { sessionUrl: "", token: "tok" }),
    ).rejects.toThrow(/sessionUrl/);
    await expect(
      discoverJmapSession(fetchFn, { sessionUrl, token: "  " }),
    ).rejects.toThrow(/token/);
  });

  test("throws on a failed session request", async () => {
    const { fetchFn } = queueFetch([res(null, { ok: false, status: 403 })]);
    await expect(
      discoverJmapSession(fetchFn, { sessionUrl, token: "tok" }),
    ).rejects.toThrow(/session request failed \(HTTP 403\)/);
  });

  test("throws when the session has no apiUrl", async () => {
    const { fetchFn: f1 } = queueFetch([res({})]);
    await expect(
      discoverJmapSession(f1, { sessionUrl, token: "tok" }),
    ).rejects.toThrow(/no apiUrl/);
    const { fetchFn: f2 } = queueFetch([res(null)]);
    await expect(
      discoverJmapSession(f2, { sessionUrl, token: "tok" }),
    ).rejects.toThrow(/no apiUrl/);
  });

  test("throws when there is no primary mail account (missing or empty)", async () => {
    const { fetchFn: f1 } = queueFetch([
      res({ apiUrl: "u", primaryAccounts: {} }),
    ]);
    await expect(
      discoverJmapSession(f1, { sessionUrl, token: "tok" }),
    ).rejects.toThrow(/no primary mail account/);
    const { fetchFn: f2 } = queueFetch([res({ apiUrl: "u" })]);
    await expect(
      discoverJmapSession(f2, { sessionUrl, token: "tok" }),
    ).rejects.toThrow(/no primary mail account/);
  });

  test("throws on a failed Identity/get HTTP request", async () => {
    const { fetchFn } = queueFetch([
      sessionOk(),
      res(null, { ok: false, status: 500 }),
    ]);
    await expect(
      discoverJmapSession(fetchFn, { sessionUrl, token: "tok" }),
    ).rejects.toThrow(/HTTP 500/);
  });

  test("throws when no identity is found (missing invocation or non-array list)", async () => {
    const { fetchFn: f1 } = queueFetch([
      sessionOk(),
      res({ methodResponses: [["Other/get", { list: [] }, "0"]] }),
    ]);
    await expect(
      discoverJmapSession(f1, { sessionUrl, token: "tok" }),
    ).rejects.toThrow(/no sending identity/);
    const { fetchFn: f2 } = queueFetch([
      sessionOk(),
      res({ methodResponses: [["Identity/get", { list: "nope" }, "0"]] }),
    ]);
    await expect(
      discoverJmapSession(f2, { sessionUrl, token: "tok" }),
    ).rejects.toThrow(/no sending identity/);
  });

  test("throws on a malformed Mailbox/get response and when no mailbox is found", async () => {
    const { fetchFn: f1 } = queueFetch([sessionOk(), identitiesOk(), res({})]);
    await expect(
      discoverJmapSession(f1, { sessionUrl, token: "tok" }),
    ).rejects.toThrow(/malformed/);
    const { fetchFn: f2 } = queueFetch([
      sessionOk(),
      identitiesOk(),
      mailboxesBody([]),
    ]);
    await expect(
      discoverJmapSession(f2, { sessionUrl, token: "tok" }),
    ).rejects.toThrow(/no sent or drafts mailbox/);
    const { fetchFn: f3 } = queueFetch([
      sessionOk(),
      identitiesOk(),
      res({ methodResponses: [["Mailbox/get", { list: "nope" }, "0"]] }),
    ]);
    await expect(
      discoverJmapSession(f3, { sessionUrl, token: "tok" }),
    ).rejects.toThrow(/no sent or drafts mailbox/);
  });

  test("skips malformed identity and mailbox list entries", async () => {
    const { fetchFn } = queueFetch([
      sessionOk(),
      res({
        methodResponses: [
          [
            "Identity/get",
            { list: [42, { id: "idA" }, { id: "idOk", email: "ok@example.com" }] },
            "0",
          ],
        ],
      }),
      mailboxesBody([99, { role: "sent" }, { id: "mbReal", role: "sent" }]),
    ]);
    const cfg = await discoverJmapSession(fetchFn, {
      sessionUrl,
      token: "tok",
    });
    expect(cfg.identityId).toBe("idOk");
    expect(cfg.mailboxId).toBe("mbReal");
  });
});

describe("createJmapSender", () => {
  test("binds the config + fetch and sends one message", async () => {
    const { fetchFn, calls } = queueFetch([res(sendOkBody("E1", "S1"))]);
    const send = createJmapSender(CONFIG, fetchFn);
    const result = await send({
      to: "to@example.com",
      from: "f@example.com",
      html: "<p>h</p>",
    });
    expect(result).toEqual({ messageId: "S1", emailId: "E1" });
    expect(calls).toHaveLength(1);
  });

  test("throws eagerly on an invalid config", () => {
    const { fetchFn } = queueFetch([]);
    expect(() => createJmapSender({ ...CONFIG, token: "" }, fetchFn)).toThrow(
      /token/,
    );
  });
});
