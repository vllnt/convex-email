import { describe, expect, test } from "vitest";

import { sendViaSmtp, toMailOptions, validateSmtpConfig } from "./send.js";
import type { SmtpMailOptions, SmtpSendInfo, SmtpTransport } from "./types.js";

/** A fake transport: records the options it received and returns a canned info. */
function fakeTransport(info: SmtpSendInfo): {
  calls: SmtpMailOptions[];
  transport: SmtpTransport;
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
      auth: { pass: "p", user: "u" },
      host: "h",
      port: 587,
    });
    expect(c.auth).toEqual({ pass: "p", user: "u" });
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
    expect(() => validateSmtpConfig({ host: "h", port: 70_000 })).toThrow(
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
        auth: { pass: "p", user: 1 as unknown as string },
        host: "h",
        port: 25,
      }),
    ).toThrow(/auth/);
    expect(() =>
      validateSmtpConfig({
        auth: { pass: 2 as unknown as string, user: "u" },
        host: "h",
        port: 25,
      }),
    ).toThrow(/auth/);
  });
});

describe("toMailOptions", () => {
  test("maps every field and uses message.from when present", () => {
    const options = toMailOptions(
      {
        from: "msg@example.com",
        headers: { "X-Tag": "welcome" },
        html: "<p>h</p>",
        replyTo: "r@example.com",
        subject: "Hi",
        text: "t",
        to: "to@example.com",
      },
      { from: "cfg@example.com" },
    );
    expect(options).toEqual({
      from: "msg@example.com",
      headers: { "X-Tag": "welcome" },
      html: "<p>h</p>",
      replyTo: "r@example.com",
      subject: "Hi",
      text: "t",
      to: "to@example.com",
    });
  });

  test("falls back to config.from when the message omits from", () => {
    const options = toMailOptions(
      { text: "t", to: "to@example.com" },
      { from: "cfg@example.com" },
    );
    expect(options.from).toBe("cfg@example.com");
    for (const key of ["subject", "html", "replyTo", "headers"]) {
      expect(key in options).toBe(false);
    }
  });

  test("rejects an empty or non-string `to`", () => {
    expect(() => toMailOptions({ text: "t", to: "" }, {})).toThrow(/`to`/);
    expect(() =>
      toMailOptions({ text: "t", to: 5 as unknown as string }, {}),
    ).toThrow(/`to`/);
  });

  test("rejects a missing from (neither message nor config supplies one)", () => {
    expect(() =>
      toMailOptions({ text: "t", to: "to@example.com" }, {}),
    ).toThrow(/`from`/);
    expect(() =>
      toMailOptions({ from: "  ", text: "t", to: "to@example.com" }, {}),
    ).toThrow(/`from`/);
  });

  test("rejects a body with neither text nor html", () => {
    expect(() =>
      toMailOptions({ from: "f@example.com", to: "to@example.com" }, {}),
    ).toThrow(/text.*html/);
  });

  test("accepts an html-only and a text-only body", () => {
    expect(
      toMailOptions(
        { from: "f@example.com", html: "<p>x</p>", to: "t@example.com" },
        {},
      ).html,
    ).toBe("<p>x</p>");
    expect(
      toMailOptions(
        { from: "f@example.com", text: "x", to: "t@example.com" },
        {},
      ).text,
    ).toBe("x");
  });

  test("rejects CRLF injection in to, from, replyTo, subject, and headers", () => {
    const base = { from: "f@example.com", text: "x", to: "t@example.com" };
    expect(() =>
      toMailOptions({ ...base, to: "t@example.com\r\nBCC: e" }, {}),
    ).toThrow(/`to`/);
    expect(() =>
      toMailOptions({ ...base, from: "f@example.com\nDATA" }, {}),
    ).toThrow(/`from`/);
    expect(() =>
      toMailOptions({ ...base, replyTo: "r@example.com\rX" }, {}),
    ).toThrow(/`replyTo`/);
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
    const options = toMailOptions(
      { from: "f@example.com", text: "x", to: "t@example.com" },
      {},
    );
    expect(options.subject).toBeUndefined();
    expect(options.replyTo).toBeUndefined();
    expect(options.headers).toBeUndefined();
  });

  test("treats explicitly undefined optional fields as absent", () => {
    const options = toMailOptions(
      {
        from: undefined,
        headers: undefined,
        html: undefined,
        replyTo: undefined,
        subject: undefined,
        text: "x",
        to: "t@example.com",
      },
      { from: "cfg@example.com" },
    );
    expect(options).toEqual({
      from: "cfg@example.com",
      text: "x",
      to: "t@example.com",
    });
    expect(Object.keys(options)).toEqual(["to", "from", "text"]);
  });
});

describe("sendViaSmtp (injected transport)", () => {
  test("sends through the transport and normalizes the result", async () => {
    const { calls, transport } = fakeTransport({
      accepted: ["to@example.com"],
      messageId: "<smtp-1@server>",
      rejected: [],
    });
    const result = await sendViaSmtp(
      transport,
      { html: "<p>x</p>", subject: "Hi", to: "to@example.com" },
      { from: "no-reply@example.org" },
    );
    expect(result).toEqual({
      accepted: ["to@example.com"],
      messageId: "<smtp-1@server>",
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
      accepted: [{ address: "ok@example.com" }, "two@example.com"],
      messageId: "<id>",
      rejected: [{ address: "no@example.com" }],
    });
    const result = await sendViaSmtp(transport, {
      from: "f@example.com",
      text: "x",
      to: "ok@example.com",
    });
    expect(result.accepted).toEqual(["ok@example.com", "two@example.com"]);
    expect(result.rejected).toEqual(["no@example.com"]);
  });

  test("defaults messageId to '' and accepted/rejected to [] when absent", async () => {
    const { transport } = fakeTransport({});
    const result = await sendViaSmtp(transport, {
      from: "f@example.com",
      text: "x",
      to: "t@example.com",
    });
    expect(result).toEqual({ accepted: [], messageId: "", rejected: [] });
  });

  test("uses the default empty config when none is passed", async () => {
    const { calls, transport } = fakeTransport({ messageId: "x" });
    await sendViaSmtp(transport, {
      from: "msg@example.com",
      text: "x",
      to: "t@example.com",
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
      sendViaSmtp(transport, {
        from: "f@example.com",
        text: "x",
        to: "t@example.com",
      }),
    ).rejects.toThrow(/connection refused/);
  });

  test("rejects an invalid message before touching the transport", async () => {
    const { calls, transport } = fakeTransport({ messageId: "x" });
    await expect(
      sendViaSmtp(transport, { from: "f@example.com", text: "x", to: "" }),
    ).rejects.toThrow(/`to`/);
    expect(calls).toHaveLength(0);
  });
});
