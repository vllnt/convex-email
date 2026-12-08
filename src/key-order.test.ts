import { describe, expect, test } from "vitest";

import {
  buildEmailCreate,
  buildSubmitRequest,
  discoverJmapSession,
  sendViaJmap,
} from "./jmap/send";
import type { JmapFetch } from "./jmap/types";
import { sendViaSmtp, toMailOptions } from "./smtp/send";

/**
 * Key order is behavior wherever an object leaves the package as is: JMAP
 * request JSON, the `init` passed to the caller's `fetch`, and the objects
 * returned to callers or handed to the SMTP transport. These tests pin the exact
 * serialized output, so a reordered object literal fails here.
 */

const MESSAGE = {
  from: '"Acme" <no-reply@x.test>',
  headers: { "X-Tag": "t" },
  html: "<p>H</p>",
  replyTo: "r@x.test",
  subject: "S",
  text: "T",
  to: "Jane <j@x.test>, b@x.test",
};

const CONFIG = {
  accountId: "acc1",
  endpoint: "https://mail.example.com/jmap",
  identityId: "id1",
  mailboxId: "mb1",
  token: "tok",
};

/** A fake `fetch` that replies with `bodies` in order and records each call. */
function recordingFetch(bodies: unknown[]): {
  calls: unknown[];
  fetchFn: JmapFetch;
} {
  const calls: unknown[] = [];
  const fetchFn: JmapFetch = (url, init) => {
    calls.push({ init, url });
    return Promise.resolve({
      json: () => Promise.resolve(bodies[calls.length - 1]),
      ok: true,
      status: 200,
    });
  };
  return { calls, fetchFn };
}

describe("key order — JMAP", () => {
  test("buildEmailCreate", () => {
    expect(
      JSON.stringify(buildEmailCreate(MESSAGE, { mailboxId: "mb1" })),
    ).toBe(
      '{"email":{"mailboxIds":{"mb1":true},"keywords":{"$seen":true},"from":[{"name":"Acme","email":"no-reply@x.test"}],"to":[{"name":"Jane","email":"j@x.test"},{"email":"b@x.test"}],"subject":"S","replyTo":[{"email":"r@x.test"}],"bodyStructure":{"type":"multipart/alternative","subParts":[{"type":"text/plain","partId":"text"},{"type":"text/html","partId":"html"}]},"bodyValues":{"text":{"value":"T"},"html":{"value":"<p>H</p>"}},"header:X-Tag:asText":"t"},"envelope":{"mailFrom":{"email":"no-reply@x.test"},"rcptTo":[{"email":"j@x.test"},{"email":"b@x.test"}]}}',
    );
  });

  test("buildSubmitRequest", () => {
    expect(JSON.stringify(buildSubmitRequest(MESSAGE, CONFIG))).toBe(
      '{"using":["urn:ietf:params:jmap:core","urn:ietf:params:jmap:mail","urn:ietf:params:jmap:submission"],"methodCalls":[["Email/set",{"accountId":"acc1","create":{"draft":{"mailboxIds":{"mb1":true},"keywords":{"$seen":true},"from":[{"name":"Acme","email":"no-reply@x.test"}],"to":[{"name":"Jane","email":"j@x.test"},{"email":"b@x.test"}],"subject":"S","replyTo":[{"email":"r@x.test"}],"bodyStructure":{"type":"multipart/alternative","subParts":[{"type":"text/plain","partId":"text"},{"type":"text/html","partId":"html"}]},"bodyValues":{"text":{"value":"T"},"html":{"value":"<p>H</p>"}},"header:X-Tag:asText":"t"}}},"0"],["EmailSubmission/set",{"accountId":"acc1","create":{"sub":{"emailId":"#draft","identityId":"id1","envelope":{"mailFrom":{"email":"no-reply@x.test"},"rcptTo":[{"email":"j@x.test"},{"email":"b@x.test"}]}}}},"1"]]}',
    );
  });

  test("sendViaJmap: the fetch call and the result", async () => {
    const { calls, fetchFn } = recordingFetch([
      {
        methodResponses: [
          ["Email/set", { created: { draft: { id: "E1" } } }, "0"],
          ["EmailSubmission/set", { created: { sub: { id: "S1" } } }, "1"],
        ],
      },
    ]);
    const result = await sendViaJmap(fetchFn, MESSAGE, CONFIG);
    expect(JSON.stringify(result)).toBe('{"messageId":"S1","emailId":"E1"}');
    expect(JSON.stringify(calls)).toBe(
      '[{"init":{"method":"POST","headers":{"Authorization":"Bearer tok","Content-Type":"application/json","Accept":"application/json"},"body":"{\\"using\\":[\\"urn:ietf:params:jmap:core\\",\\"urn:ietf:params:jmap:mail\\",\\"urn:ietf:params:jmap:submission\\"],\\"methodCalls\\":[[\\"Email/set\\",{\\"accountId\\":\\"acc1\\",\\"create\\":{\\"draft\\":{\\"mailboxIds\\":{\\"mb1\\":true},\\"keywords\\":{\\"$seen\\":true},\\"from\\":[{\\"name\\":\\"Acme\\",\\"email\\":\\"no-reply@x.test\\"}],\\"to\\":[{\\"name\\":\\"Jane\\",\\"email\\":\\"j@x.test\\"},{\\"email\\":\\"b@x.test\\"}],\\"subject\\":\\"S\\",\\"replyTo\\":[{\\"email\\":\\"r@x.test\\"}],\\"bodyStructure\\":{\\"type\\":\\"multipart/alternative\\",\\"subParts\\":[{\\"type\\":\\"text/plain\\",\\"partId\\":\\"text\\"},{\\"type\\":\\"text/html\\",\\"partId\\":\\"html\\"}]},\\"bodyValues\\":{\\"text\\":{\\"value\\":\\"T\\"},\\"html\\":{\\"value\\":\\"<p>H</p>\\"}},\\"header:X-Tag:asText\\":\\"t\\"}}},\\"0\\"],[\\"EmailSubmission/set\\",{\\"accountId\\":\\"acc1\\",\\"create\\":{\\"sub\\":{\\"emailId\\":\\"#draft\\",\\"identityId\\":\\"id1\\",\\"envelope\\":{\\"mailFrom\\":{\\"email\\":\\"no-reply@x.test\\"},\\"rcptTo\\":[{\\"email\\":\\"j@x.test\\"},{\\"email\\":\\"b@x.test\\"}]}}}},\\"1\\"]]}"},"url":"https://mail.example.com/jmap"}]',
    );
  });

  test("discoverJmapSession: the fetch calls and the config", async () => {
    const { calls, fetchFn } = recordingFetch([
      {
        apiUrl: "https://mail.example.com/jmap",
        primaryAccounts: { "urn:ietf:params:jmap:mail": "acc1" },
      },
      {
        methodResponses: [
          [
            "Identity/get",
            { list: [{ email: "no-reply@x.test", id: "idA" }] },
            "0",
          ],
        ],
      },
      {
        methodResponses: [
          ["Mailbox/get", { list: [{ id: "mbSent", role: "sent" }] }, "0"],
        ],
      },
    ]);
    const config = await discoverJmapSession(fetchFn, {
      from: "no-reply@x.test",
      sessionUrl: "https://mail.example.com/.well-known/jmap",
      token: "tok",
    });
    expect(JSON.stringify(config)).toBe(
      '{"endpoint":"https://mail.example.com/jmap","token":"tok","accountId":"acc1","identityId":"idA","mailboxId":"mbSent","from":"no-reply@x.test"}',
    );
    expect(JSON.stringify(calls)).toBe(
      '[{"init":{"method":"GET","headers":{"Authorization":"Bearer tok","Accept":"application/json"}},"url":"https://mail.example.com/.well-known/jmap"},{"init":{"method":"POST","headers":{"Authorization":"Bearer tok","Content-Type":"application/json","Accept":"application/json"},"body":"{\\"using\\":[\\"urn:ietf:params:jmap:core\\",\\"urn:ietf:params:jmap:submission\\"],\\"methodCalls\\":[[\\"Identity/get\\",{\\"accountId\\":\\"acc1\\",\\"ids\\":null},\\"0\\"]]}"},"url":"https://mail.example.com/jmap"},{"init":{"method":"POST","headers":{"Authorization":"Bearer tok","Content-Type":"application/json","Accept":"application/json"},"body":"{\\"using\\":[\\"urn:ietf:params:jmap:core\\",\\"urn:ietf:params:jmap:mail\\"],\\"methodCalls\\":[[\\"Mailbox/get\\",{\\"accountId\\":\\"acc1\\",\\"ids\\":null},\\"0\\"]]}"},"url":"https://mail.example.com/jmap"}]',
    );
  });
});

describe("key order — SMTP", () => {
  test("toMailOptions", () => {
    expect(JSON.stringify(toMailOptions(MESSAGE, {}))).toBe(
      '{"to":"Jane <j@x.test>, b@x.test","from":"\\"Acme\\" <no-reply@x.test>","subject":"S","text":"T","html":"<p>H</p>","replyTo":"r@x.test","headers":{"X-Tag":"t"}}',
    );
    expect(
      JSON.stringify(
        toMailOptions({ text: "t", to: "a@x.test" }, { from: "d@x.test" }),
      ),
    ).toBe('{"to":"a@x.test","from":"d@x.test","text":"t"}');
  });

  test("sendViaSmtp result", async () => {
    const result = await sendViaSmtp(
      {
        sendMail: (options) =>
          Promise.resolve({
            accepted: [options.to],
            messageId: "<m>",
            rejected: [],
          }),
      },
      MESSAGE,
    );
    expect(JSON.stringify(result)).toBe(
      '{"messageId":"<m>","accepted":["Jane <j@x.test>, b@x.test"],"rejected":[]}',
    );
  });
});
