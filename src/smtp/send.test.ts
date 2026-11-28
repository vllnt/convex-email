import { describe, expect, test } from "vitest";
import { sendViaSmtp, toMailOptions, validateSmtpConfig } from "./send.js";
import type { SmtpMailOptions, SmtpSendInfo, SmtpTransport } from "./types.js";

/** A fake transport: records the options it received and returns a canned info. */
function fakeTransport(info: SmtpSendInfo): {
  transport: SmtpTransport;
  calls: SmtpMailOptions[];
} {
  const calls: SmtpMailOptions[] = [];
  const transport: SmtpTransport = {
    sendMail: (options) => {
      calls.push(options);
      return Promise.resolve(info);
    },
  };
  return { calls, transport };
}

describe("validateSmtpConfig", () => {
  test("resolves secure=true for port 465 by default", () => {
    const c = validateSmtpConfig({ host: "smtp.example.com", port: 465 });
    expect(c.secure).toBe(true);
  });

  test("resolves secure=false for a non-465 port by default", () => {
    const c = validateSmtpConfig({ host: "smtp.example.com", port: 587 });
    expect(c.secure).toBe(false);
  });

  test("honors an explicit secure flag over the port default", () => {
    expect(
      validateSmtpConfig({ host: "h", port: 465, secure: false }).secure,
    ).toBe(false);
    expect(
      validateSmtpConfig({ host: "h", port: 587, secure: true }).secure,
    ).toBe(true);
  });

  test("accepts a valid auth block and passes it through", () => {
    const c = validateSmtpConfig({
      host: "h",
      port: 587,
      auth: { user: "u", pass: "p" },
    });
    expect(c.auth).toEqual({ user: "u", pass: "p" });
  });

  test("rejects an empty or non-string host", () => {
    expect(() => validateSmtpConfig({ host: "", port: 25 })).toThrow(/host/);
    expect(() => validateSmtpConfig({ host: "   ", port: 25 })).toThrow(/host/);
    expect(() =>
      validateSmtpConfig({ host: 123 as unknown as string, port: 25 }),
    ).toThrow(/host/);
  });

  test("rejects an out-of-range, non-integer, or non-number port", () => {
    expect(() => validateSmtpConfig({ host: "h", port: 0 })).toThrow(/port/);
    expect(() => validateSmtpConfig({ host: "h", port: 70000 })).toThrow(
      /port/,
    );
    expect(() => validateSmtpConfig({ host: "h", port: 5.5 })).toThrow(/port/);
    expect(() =>
      validateSmtpConfig({ host: "h", port: "25" as unknown as number }),
    ).toThrow(/port/);
  });

  test("rejects an auth block with non-string credentials", () => {
    expect(() =>
      validateSmtpConfig({
        host: "h",
        port: 25,
        auth: { user: 1 as unknown as string, pass: "p" },
      }),
    ).toThrow(/auth/);
    expect(() =>
      validateSmtpConfig({
        host: "h",
        port: 25,
        auth: { user: "u", pass: 2 as unknown as string },
      }),
    ).toThrow(/auth/);
  });
});

describe("toMailOptions", () => {
  test("maps every field and uses message.from when present", () => {
    const opts = toMailOptions(
      {
        to: "to@example.com",
        from: "msg@example.com",
        subject: "Hi",
        text: "t",
        html: "<p>h</p>",
        replyTo: "r@example.com",
        headers: { "X-Tag": "welcome" },
      },
      { from: "cfg@example.com" },
    );
    expect(opts).toEqual({
      to: "to@example.com",
      from: "msg@example.com",
      subject: "Hi",
      text: "t",
      html: "<p>h</p>",
      replyTo: "r@example.com",
      headers: { "X-Tag": "welcome" },
    });
  });

  test("falls back to config.from when the message omits from", () => {
    const opts = toMailOptions(
      { to: "to@example.com", text: "t" },
      { from: "cfg@example.com" },
    );
    expect(opts.from).toBe("cfg@example.com");
    for (const key of ["subject", "html", "replyTo", "headers"]) {
      expect(key in opts).toBe(false);
    }
  });

  test("rejects an empty or non-string `to`", () => {
    expect(() => toMailOptions({ to: "", text: "t" }, {})).toThrow(/`to`/);
    expect(() =>
      toMailOptions({ to: 5 as unknown as string, text: "t" }, {}),
    ).toThrow(/`to`/);
  });

  test("rejects a missing from (neither message nor config supplies one)", () => {
    expect(() => toMailOptions({ to: "to@example.com", text: "t" }, {})).toThrow(
      /`from`/,
    );
    expect(() =>
      toMailOptions({ to: "to@example.com", from: "  ", text: "t" }, {}),
    ).toThrow(/`from`/);
  });

  test("rejects a body with neither text nor html", () => {
    expect(() =>
      toMailOptions({ to: "to@example.com", from: "f@example.com" }, {}),
    ).toThrow(/text.*html/);
  });

  test("accepts an html-only and a text-only body", () => {
    expect(
      toMailOptions({ to: "t@example.com", from: "f@example.com", html: "<p>x</p>" }, {})
        .html,
    ).toBe("<p>x</p>");
    expect(
      toMailOptions({ to: "t@example.com", from: "f@example.com", text: "x" }, {}).text,
    ).toBe("x");
  });

  test("rejects CRLF injection in to, from, replyTo, subject, and headers", () => {
    const base = { to: "t@example.com", from: "f@example.com", text: "x" };
    expect(() =>
      toMailOptions({ ...base, to: "t@example.com\r\nBCC: e" }, {}),
    ).toThrow(/`to`/);
    expect(() => toMailOptions({ ...base, from: "f@example.com\nDATA" }, {})).toThrow(
      /`from`/,
    );
    expect(() => toMailOptions({ ...base, replyTo: "r@example.com\rX" }, {})).toThrow(
      /`replyTo`/,
    );
    expect(() =>
      toMailOptions({ ...base, subject: "Hi\r\nInjected" }, {}),
    ).toThrow(/`subject`/);
    expect(() =>
      toMailOptions({ ...base, headers: { "X-A\nB": "v" } }, {}),
    ).toThrow(/headers/);
    expect(() =>
      toMailOptions({ ...base, headers: { "X-A": "v\r\nC" } }, {}),
    ).toThrow(/headers/);
  });

  test("accepts a clean message with optional fields omitted", () => {
    const opts = toMailOptions(
      { to: "t@example.com", from: "f@example.com", text: "x" },
      {},
    );
    expect(opts.subject).toBeUndefined();
    expect(opts.replyTo).toBeUndefined();
    expect(opts.headers).toBeUndefined();
  });

  test("treats explicitly undefined optional fields as absent", () => {
    const opts = toMailOptions(
      {
        to: "t@example.com",
        from: undefined,
        subject: undefined,
        text: "x",
        html: undefined,
        replyTo: undefined,
        headers: undefined,
      },
      { from: "cfg@example.com" },
    );
    expect(opts).toEqual({ to: "t@example.com", from: "cfg@example.com", text: "x" });
    expect(Object.keys(opts)).toEqual(["to", "from", "text"]);
  });
});

describe("sendViaSmtp (injected transport)", () => {
  test("sends through the transport and normalizes the result", async () => {
    const { transport, calls } = fakeTransport({
      messageId: "<smtp-1@server>",
      accepted: ["to@example.com"],
      rejected: [],
    });
    const result = await sendViaSmtp(
      transport,
      { to: "to@example.com", subject: "Hi", html: "<p>x</p>" },
      { from: "no-reply@example.org" },
    );
    expect(result).toEqual({
      messageId: "<smtp-1@server>",
      accepted: ["to@example.com"],
      rejected: [],
    });
    expect(calls).toHaveLength(1);
    const [call] = calls;
    if (call === undefined) throw new Error("Expected one SMTP request");
    expect(call.from).toBe("no-reply@example.org");
    expect(call.to).toBe("to@example.com");
  });

  test("flattens object-form accepted/rejected address entries", async () => {
    const { transport } = fakeTransport({
      messageId: "<id>",
      accepted: [{ address: "ok@example.com" }, "two@example.com"],
      rejected: [{ address: "no@example.com" }],
    });
    const result = await sendViaSmtp(transport, {
      to: "ok@example.com",
      from: "f@example.com",
      text: "x",
    });
    expect(result.accepted).toEqual(["ok@example.com", "two@example.com"]);
    expect(result.rejected).toEqual(["no@example.com"]);
  });

  test("defaults messageId to '' and accepted/rejected to [] when absent", async () => {
    const { transport } = fakeTransport({});
    const result = await sendViaSmtp(transport, {
      to: "t@example.com",
      from: "f@example.com",
      text: "x",
    });
    expect(result).toEqual({ messageId: "", accepted: [], rejected: [] });
  });

  test("uses the default empty config when none is passed", async () => {
    const { transport, calls } = fakeTransport({ messageId: "x" });
    await sendViaSmtp(transport, {
      to: "t@example.com",
      from: "msg@example.com",
      text: "x",
    });
    const [call] = calls;
    if (call === undefined) throw new Error("Expected one SMTP request");
    expect(call.from).toBe("msg@example.com");
  });

  test("propagates a transport send failure to the caller", async () => {
    const transport: SmtpTransport = {
      sendMail: () => Promise.reject(new Error("connection refused")),
    };
    await expect(
      sendViaSmtp(transport, { to: "t@example.com", from: "f@example.com", text: "x" }),
    ).rejects.toThrow(/connection refused/);
  });

  test("rejects an invalid message before touching the transport", async () => {
    const { transport, calls } = fakeTransport({ messageId: "x" });
    await expect(
      sendViaSmtp(transport, { to: "", from: "f@example.com", text: "x" }),
    ).rejects.toThrow(/`to`/);
    expect(calls).toHaveLength(0);
  });
});
