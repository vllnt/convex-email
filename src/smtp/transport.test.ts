/**
 * The thin real-`nodemailer` wrapper. Building a nodemailer SMTP transport opens
 * no socket (it connects on the first `sendMail`), so these tests never touch the
 * network. The file stays out of `coverage.include`, as documented.
 *
 * @vitest-environment node
 */
import { describe, expect, test } from "vitest";

import { createSmtpSender, createSmtpTransport } from "./transport.js";

const CONFIG = { host: "smtp.example.com", port: 587 };

describe("createSmtpTransport", () => {
  test("builds a nodemailer transport with a sendMail function", () => {
    const transport = createSmtpTransport(CONFIG);
    expect(typeof transport.sendMail).toBe("function");
  });

  test("rejects an invalid config with the validateSmtpConfig error", () => {
    expect(() => createSmtpTransport({ host: "", port: 587 })).toThrow(
      "smtp config: `host` must be a non-empty string",
    );
  });
});

describe("createSmtpSender", () => {
  test("returns a send function", () => {
    expect(typeof createSmtpSender(CONFIG)).toBe("function");
  });

  test("rejects an invalid config before building a transport", () => {
    expect(() =>
      createSmtpSender({ host: "smtp.example.com", port: 0 }),
    ).toThrow("smtp config: `port` must be an integer in 1..65535");
  });

  test("rejects an invalid message before any connection", async () => {
    const send = createSmtpSender(CONFIG);
    await expect(send({ text: "x", to: "" })).rejects.toThrow(
      "smtp message: `to` must be a non-empty string",
    );
  });
});
