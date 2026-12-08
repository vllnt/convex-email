import type { JmapConfig, JmapFetch, JmapResponse } from "../../src/jmap/types";
import type { SmtpSendInfo, SmtpTransport } from "../../src/smtp/types";

/**
 * A fake SMTP transport — stands in for `nodemailer` so the queue→send wiring is
 * exercised in edge-runtime with no socket. A real host instead calls
 * `createSmtpSender(config)` from `@vllnt/convex-email/smtp` inside a `"use node"`
 * action and sends over a real server (Stalwart, Postfix, any SMTP host).
 */
export function fakeSmtpTransport(): SmtpTransport {
  return {
    sendMail: (options): Promise<SmtpSendInfo> => {
      if (options.to === "bounce@example.com") {
        return Promise.reject(new Error("550 mailbox unavailable"));
      }
      return Promise.resolve({
        accepted: [options.to],
        messageId: `<smtp-${options.to}>`,
        rejected: [],
      });
    },
  };
}

/** A resolved JMAP config for the example — a real host produces this via `discoverJmapSession`. */
export const jmapConfig: JmapConfig = {
  accountId: "acc",
  endpoint: "https://mail.test/jmap",
  identityId: "ident",
  mailboxId: "sent",
  token: "test-token",
};

/**
 * A fake JMAP `fetch` — stands in for the host's runtime `fetch` so the queue→JMAP
 * wiring is exercised in edge-runtime with no network. It reads the recipient out
 * of the `Email/set` create and returns a JMAP success body, except for
 * `bounce@example.com`, which it fails with a non-2xx status (so `sendViaJmap` throws and
 * the host calls `markFailed`). A real host instead passes its own
 * `(url, init) => fetch(url, init)` to `sendViaJmap` / `createJmapSender` in a
 * plain Convex action — no `"use node"`.
 */
export function fakeJmapFetch(): JmapFetch {
  return fakeFetch;
}

/** The stateless fake behind {@link fakeJmapFetch}. */
const fakeFetch: JmapFetch = (_url, init) =>
  Promise.resolve(jmapReply(recipientOf(init.body)));

/** The first `to` address of the `Email/set` create in a JMAP request body. */
function recipientOf(requestBody: string | undefined): string | undefined {
  const body = JSON.parse(requestBody ?? "{}") as {
    methodCalls?: [
      string,
      { create?: { draft?: { to?: { email?: string }[] } } },
      string,
    ][];
  };
  const emailCall = (body.methodCalls ?? []).find((c) => c[0] === "Email/set");
  return emailCall?.[1]?.create?.draft?.to?.[0]?.email;
}

/** The fake server's reply for a message to `to`. */
function jmapReply(to: string | undefined): JmapResponse {
  if (to === "bounce@example.com") {
    return {
      json: () => Promise.resolve(null),
      ok: false,
      status: 550,
    };
  }
  return {
    json: () =>
      Promise.resolve({
        methodResponses: [
          [
            "Email/set",
            { created: { draft: { id: `email-${String(to)}` } } },
            "0",
          ],
          [
            "EmailSubmission/set",
            { created: { sub: { id: `jmap-${String(to)}` } } },
            "1",
          ],
        ],
      }),
    ok: true,
    status: 200,
  };
}
