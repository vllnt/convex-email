/**
 * Pure, injectable generic-JMAP send logic. Everything here is runtime-neutral
 * and network-free: it drives an injected {@link JmapFetch} (the host's runtime
 * `fetch`), so a fake gives full coverage with no socket. There is no Node-only
 * piece — JMAP is plain HTTP — so the whole adapter is covered at 100%.
 *
 * Sending is the JMAP two-call batch (RFC 8621): `Email/set` creates the message
 * in a mailbox, then `EmailSubmission/set` submits it. {@link discoverJmapSession}
 * resolves the account / identity / mailbox ids from a JMAP session so a host need
 * not hand-wire them.
 */
import type {
  JmapConfig,
  JmapDiscoverOptions,
  JmapFetch,
  JmapMessage,
  JmapSender,
  JmapSendResult,
} from "./types.js";

/** A control character (CR/LF) that must never reach a header value. */
const CRLF = /[\r\n]/;

/** The JMAP capability URNs the adapter uses. */
const CAP_CORE = "urn:ietf:params:jmap:core";
const CAP_MAIL = "urn:ietf:params:jmap:mail";
const CAP_SUBMISSION = "urn:ietf:params:jmap:submission";

/** Narrow an unknown value to a plain object without a type assertion. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Guard a single header-bound value against CR/LF injection. */
function assertNoCrlf(label: string, value: string): void {
  if (CRLF.test(value)) {
    throw new Error(`jmap message: \`${label}\` must not contain CR or LF`);
  }
}

/** A JMAP `EmailAddress` (RFC 8621): an optional display name and a bare address. */
type EmailAddress = {
  email: string;
  name?: string;
};

/** The state of `splitOnCommas` after each character. */
type Scan = {
  /** Inside `<...>`. */
  angled: boolean;
  /** The part read so far. */
  current: string;
  /** The previous character was a backslash inside quotes. */
  escaped: boolean;
  /** The parts already split off. */
  parts: string[];
  /** Inside double quotes. */
  quoted: boolean;
};

/** One step of `splitOnCommas`: a backslash inside quotes keeps the next character as is. */
function scanCharacter(state: Scan, character: string): Scan {
  if (state.escaped) {
    return { ...state, current: state.current + character, escaped: false };
  }
  if (state.quoted && character === "\\") {
    return { ...state, current: state.current + character, escaped: true };
  }
  if (character === "," && !state.quoted && !state.angled) {
    return { ...state, current: "", parts: [...state.parts, state.current] };
  }
  if (character === '"') {
    return {
      ...state,
      current: state.current + character,
      quoted: !state.quoted,
    };
  }
  if (!state.quoted && (character === "<" || character === ">")) {
    return {
      ...state,
      angled: character === "<",
      current: state.current + character,
    };
  }
  return { ...state, current: state.current + character };
}

/** Split on commas that are outside double quotes and `<...>`. */
function splitOnCommas(raw: string): string[] {
  const start: Scan = {
    angled: false,
    current: "",
    escaped: false,
    parts: [],
    quoted: false,
  };
  const characters = Array.from({ length: raw.length }, (_, index) =>
    raw.charAt(index),
  );
  const end = characters.reduce(scanCharacter, start);
  return [...end.parts, end.current]
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/** Strip the surrounding quotes and backslash escapes from a display name. */
function unquoteName(name: string): string {
  const trimmed = name.trim();
  return trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
    ? trimmed.slice(1, -1).replaceAll(/\\(.)/g, "$1")
    : trimmed;
}

/** The state of `parseAddresses` after each comma-separated part. */
type AddressScan = {
  /** The addresses read so far. */
  addresses: EmailAddress[];
  /** Unquoted name parts waiting for an `<address>` part. */
  pendingName: string[];
  /** Unquoted names with another entry after them: dropped if an `<address>` part follows. */
  strayNames: string[];
};

/** One comma-separated part of `parseAddresses`. */
function scanAddressPart(state: AddressScan, part: string): AddressScan {
  const open = part.lastIndexOf("<");
  if (open !== -1 && part.endsWith(">")) {
    const name = unquoteName(
      [...state.pendingName, part.slice(0, open)].join(", "),
    );
    const email = part.slice(open + 1, -1).trim();
    // eslint-disable-next-line perfectionist/sort-objects -- this object goes into the JMAP request JSON, which keeps its key order from main
    const address = name === "" ? { email } : { name, email };
    return {
      addresses: [...state.addresses, address],
      pendingName: [],
      strayNames: [],
    };
  }
  if (!part.includes("@") && !part.startsWith('"')) {
    // An unquoted name segment cut off by a comma: it joins an `<address>` part right after it.
    return { ...state, pendingName: [...state.pendingName, part] };
  }
  return {
    addresses: [...state.addresses, { email: part }],
    pendingName: [],
    strayNames: [...state.strayNames, ...state.pendingName],
  };
}

/**
 * Parse an address list the way the SMTP adapter (nodemailer) reads it: bare
 * addresses and `Name <address>` entries, comma-separated. A comma inside a
 * quoted name, or in an unquoted name before `<address>` (`Doe, Jane <jane@x>`),
 * stays part of the name. An unquoted name that another entry separates from the
 * next `<address>` part (`Doe, a@x, Jane <jane@x>`) does not join that name: it
 * is dropped. Any other name with no address is passed through as the address.
 * JMAP needs the bare address in `email` and the display name in `name`.
 */
function parseAddresses(raw: string): EmailAddress[] {
  const start: AddressScan = { addresses: [], pendingName: [], strayNames: [] };
  const end = splitOnCommas(raw).reduce(scanAddressPart, start);
  return [
    ...end.addresses,
    ...[...end.strayNames, ...end.pendingName].map((leftover) => ({
      email: leftover,
    })),
  ];
}

// eslint-disable-next-line write-good-comments/write-good-comments -- this TSDoc ships in the published .d.ts, which this change keeps identical
/**
 * Validate a host-supplied {@link JmapConfig}: every id must be a non-empty
 * string. Throws a plain `Error` on an invalid config — the host surfaces it.
 * Pure: no I/O.
 *
 * @param config - The resolved JMAP connection config.
 * @returns The same config, unchanged.
 */
export function validateJmapConfig(config: JmapConfig): JmapConfig {
  const keys: (keyof JmapConfig)[] = [
    "endpoint",
    "token",
    "accountId",
    "identityId",
    "mailboxId",
  ];
  const invalid = keys.find((key) => {
    const value = config[key];
    return typeof value !== "string" || value.trim() === "";
  });
  if (invalid !== undefined) {
    throw new Error(`jmap config: \`${invalid}\` must be a non-empty string`);
  }
  return config;
}

/** The parsed addresses of a checked message. */
type CheckedMessage = {
  /** The envelope sender: the first `from` address. */
  mailFrom: EmailAddress;
  /** The `to` addresses. */
  recipients: EmailAddress[];
  /** The `from` addresses. */
  sender: EmailAddress[];
};

/**
 * Check a message for `buildEmailCreate`: resolve `from`, require `to` and one of
 * `text`/`html`, and reject CR/LF in `to`/`from`/`replyTo`/`subject`.
 */
function checkMessage(
  message: JmapMessage,
  config: Pick<JmapConfig, "from">,
): CheckedMessage {
  if (typeof message.to !== "string" || message.to.trim() === "") {
    throw new Error("jmap message: `to` must be a non-empty string");
  }
  const from = resolveFrom(message, config);
  if (message.text === undefined && message.html === undefined) {
    throw new Error("jmap message: one of `text` or `html` is required");
  }
  assertNoCrlf("to", message.to);
  const recipients = parseAddresses(message.to);
  if (recipients.length === 0) {
    throw new Error("jmap message: `to` must contain at least one address");
  }
  assertNoCrlf("from", from);
  const sender = parseAddresses(from);
  const mailFrom = sender[0];
  if (mailFrom === undefined) {
    throw new Error("jmap message: `from` must contain an address");
  }
  assertOptionalNoCrlf(message);
  return { mailFrom, recipients, sender };
}

/** Reject CR/LF in `replyTo` and `subject` when given. */
function assertOptionalNoCrlf(message: JmapMessage): void {
  if (message.replyTo !== undefined) {
    assertNoCrlf("replyTo", message.replyTo);
  }
  if (message.subject !== undefined) {
    assertNoCrlf("subject", message.subject);
  }
}

/** The sender: `message.from`, else `config.from`; one of them is required. */
function resolveFrom(
  message: JmapMessage,
  config: Pick<JmapConfig, "from">,
): string {
  const from = message.from ?? config.from;
  if (from === undefined || from.trim() === "") {
    throw new Error(
      "jmap message: `from` is required (pass `message.from` or `config.from`)",
    );
  }
  return from;
}

/** The `bodyStructure` and `bodyValues` of the `Email` create object. */
function emailBody(message: JmapMessage): {
  bodyStructure: object;
  bodyValues: object;
} {
  if (message.text !== undefined && message.html !== undefined) {
    return {
      bodyStructure: {
        type: "multipart/alternative",
        // eslint-disable-next-line perfectionist/sort-objects -- this object goes into the JMAP request JSON, which keeps its key order from main
        subParts: [
          // eslint-disable-next-line perfectionist/sort-objects -- this object goes into the JMAP request JSON, which keeps its key order from main
          { type: "text/plain", partId: "text" },
          // eslint-disable-next-line perfectionist/sort-objects -- this object goes into the JMAP request JSON, which keeps its key order from main
          { type: "text/html", partId: "html" },
        ],
      },
      bodyValues: {
        text: { value: message.text },
        // eslint-disable-next-line perfectionist/sort-objects -- this object goes into the JMAP request JSON, which keeps its key order from main
        html: { value: message.html },
      },
    };
  }
  if (message.html === undefined) {
    return {
      // eslint-disable-next-line perfectionist/sort-objects -- this object goes into the JMAP request JSON, which keeps its key order from main
      bodyStructure: { type: "text/plain", partId: "text" },
      bodyValues: { text: { value: message.text } },
    };
  }
  return {
    // eslint-disable-next-line perfectionist/sort-objects -- this object goes into the JMAP request JSON, which keeps its key order from main
    bodyStructure: { type: "text/html", partId: "html" },
    bodyValues: { html: { value: message.html } },
  };
}

/** `header:<name>:asText` fields for the custom headers, in their order; rejects CR/LF. */
function headerFields(
  headers: Record<string, string> | undefined,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers ?? {}).map(([key, value]) => {
      assertNoCrlf(`headers.${key}`, key);
      assertNoCrlf(`headers.${key}`, value);
      return [`header:${key}:asText`, value];
    }),
  );
}

/** The JMAP `Email` create object plus the submission envelope for one message. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- emitted into jmap/send.d.ts as what the published buildEmailCreate returns; it stays an interface as on main
interface EmailCreate {
  /** The JMAP `Email/set` create object. */
  email: Record<string, unknown>;
  /** The `EmailSubmission` envelope (`mailFrom` + `rcptTo`). */
  envelope: {
    mailFrom: { email: string };
    rcptTo: { email: string }[];
  };
}

/**
 * Build the JMAP `Email` create object and the submission envelope from a
 * {@link JmapMessage}: resolve `from` (message → `config.from`), require one of
 * `text`/`html`, and reject CR/LF in `to`/`from`/`replyTo`/`subject`/`headers`.
 * Pure. The `email` object carries `keywords: { $seen: true }`, which is not a
 * valid Convex field name: keep it inside the action, never return or store it.
 *
 * @param message - The outbound message.
 * @param config - The resolved config (for the `from` default + the mailbox).
 * @returns The `Email` create object and the submission envelope.
 */
export function buildEmailCreate(
  message: JmapMessage,
  config: Pick<JmapConfig, "from" | "mailboxId">,
): EmailCreate {
  const { mailFrom, recipients, sender } = checkMessage(message, config);
  const email = {
    mailboxIds: { [config.mailboxId]: true },
    // eslint-disable-next-line perfectionist/sort-objects -- this object goes into the JMAP request JSON, which keeps its key order from main
    keywords: { $seen: true },
    // eslint-disable-next-line perfectionist/sort-objects -- this object goes into the JMAP request JSON, which keeps its key order from main
    from: sender,
    to: recipients,
    ...(message.subject === undefined ? {} : { subject: message.subject }),
    ...(message.replyTo === undefined
      ? {}
      : { replyTo: parseAddresses(message.replyTo) }),
    ...emailBody(message),
    ...headerFields(message.headers),
  };
  return {
    email,
    envelope: {
      mailFrom: { email: mailFrom.email },
      rcptTo: recipients.map(({ email }) => ({ email })),
    },
  };
}

/** A JMAP request body: the capabilities and the method calls. */
type JmapRequest = { methodCalls: unknown[]; using: string[] };

/**
 * Build the full JMAP request body for sending one {@link JmapMessage}: an
 * `Email/set` create (creation id `draft`) followed by an `EmailSubmission/set`
 * that back-references it (`#draft`). Pure.
 *
 * @param message - The message to send.
 * @param config - The resolved JMAP config.
 * @returns The JMAP request body to POST to the endpoint.
 */
export function buildSubmitRequest(
  message: JmapMessage,
  config: JmapConfig,
): { methodCalls: unknown[]; using: string[] } {
  const { email, envelope } = buildEmailCreate(message, config);
  return {
    using: [CAP_CORE, CAP_MAIL, CAP_SUBMISSION],
    // eslint-disable-next-line perfectionist/sort-objects -- this object goes into the JMAP request JSON, which keeps its key order from main
    methodCalls: [
      [
        "Email/set",
        { accountId: config.accountId, create: { draft: email } },
        "0",
      ],
      [
        "EmailSubmission/set",
        {
          accountId: config.accountId,
          create: {
            sub: {
              emailId: "#draft",
              identityId: config.identityId,
              // eslint-disable-next-line perfectionist/sort-objects -- this object goes into the JMAP request JSON, which keeps its key order from main
              envelope,
            },
          },
        },
        "1",
      ],
    ],
  };
}

/** Find the arguments of the first method response with the given name. */
function findInvocation(
  responses: unknown[],
  name: string,
): Record<string, unknown> | undefined {
  const invocation = responses.find(
    (inv) => Array.isArray(inv) && inv[0] === name && isRecord(inv[1]),
  );
  return Array.isArray(invocation) && isRecord(invocation[1])
    ? invocation[1]
    : undefined;
}

/** Describe a JMAP `SetError` (its `type`, or `"unknown"`). */
function describeSetError(value: unknown): string {
  return isRecord(value) && typeof value.type === "string"
    ? value.type
    : "unknown";
}

/** Read a created object's id from a `Foo/set` response, throwing on `notCreated`.
 * With `fallbackId`, an entry listed under `created` without an id (the server
 * reports the object created but omits its id) yields `fallbackId`. */
function readCreatedId(
  arguments_: Record<string, unknown>,
  {
    createId,
    fallbackId,
    label,
  }: { createId: string; fallbackId?: string; label: string },
): string {
  const notCreated = arguments_.notCreated;
  if (isRecord(notCreated) && createId in notCreated) {
    throw new Error(
      `jmap: ${label} not created (${describeSetError(notCreated[createId])})`,
    );
  }
  const created = arguments_.created;
  if (isRecord(created)) {
    const entry = created[createId];
    if (isRecord(entry) && typeof entry.id === "string") {
      return entry.id;
    }
    if (isRecord(entry) && fallbackId !== undefined) {
      return fallbackId;
    }
  }
  throw new Error(`jmap: ${label} not created (no id in response)`);
}

/**
 * Parse a JMAP send response into a {@link JmapSendResult}: reject method-level
 * errors and `notCreated` entries, then read the created `Email` id and the
 * `EmailSubmission` id (the `Email` id when the server lists the submission as
 * created but gives no id). Throws on any failure (the host catches it and
 * calls `markFailed`). Pure.
 *
 * @param json - The parsed JMAP response body.
 * @returns The created email id and submission id (the latter as `messageId`).
 */
export function parseSubmitResponse(json: unknown): JmapSendResult {
  if (!isRecord(json) || !Array.isArray(json.methodResponses)) {
    throw new Error("jmap: malformed response (no methodResponses)");
  }
  const responses: unknown[] = json.methodResponses;
  const methodError = responses.find(
    (inv): inv is unknown[] => Array.isArray(inv) && inv[0] === "error",
  );
  if (methodError !== undefined) {
    throw new Error(`jmap: method error (${describeSetError(methodError[1])})`);
  }
  const emailArguments = findInvocation(responses, "Email/set");
  const subArguments = findInvocation(responses, "EmailSubmission/set");
  if (emailArguments === undefined || subArguments === undefined) {
    throw new Error("jmap: response missing Email/set or EmailSubmission/set");
  }
  const emailId = readCreatedId(emailArguments, {
    createId: "draft",
    label: "Email",
  });
  // The submission is reported created even without an id, so the message went
  // out: fall back to the Email id (as `JmapSendResult.messageId` documents)
  // rather than throw, which would mark it failed and send it again on retry.
  const messageId = readCreatedId(subArguments, {
    createId: "sub",
    fallbackId: emailId,
    label: "EmailSubmission",
  });
  // eslint-disable-next-line perfectionist/sort-objects -- callers get this object with its key order from main
  return { messageId, emailId };
}

/**
 * Send one {@link JmapMessage} through an injected {@link JmapFetch} and return a
 * normalized {@link JmapSendResult}. Validates the config, builds the two-call
 * JMAP batch, POSTs it, and parses the result. Throws on an HTTP or JMAP error
 * (the host catches it and calls `markFailed`). Pure: pass the host's runtime
 * `fetch` in production, or a fake in a unit test.
 *
 * @param fetchFn - The injected `fetch` (the host's runtime `fetch`, or a fake).
 * @param message - The message to send.
 * @param config - The resolved JMAP config.
 * @returns The normalized send result — store `messageId` as the queue `providerId`.
 *
 * @example
 * ```ts
 * // host Convex action (no "use node" — fetch runs in V8):
 * const { messageId } = await sendViaJmap((u, i) => fetch(u, i), { to, html }, config);
 * await email.markSent(ctx, id, { providerId: messageId });
 * ```
 */
export async function sendViaJmap(
  fetchFn: JmapFetch,
  message: JmapMessage,
  config: JmapConfig,
): Promise<JmapSendResult> {
  validateJmapConfig(config);
  const body = buildSubmitRequest(message, config);
  const response = await fetchFn(config.endpoint, {
    method: "POST",
    // eslint-disable-next-line perfectionist/sort-objects -- the caller's fetch gets this init object with its key order from main
    headers: {
      // eslint-disable-next-line @typescript-eslint/naming-convention -- HTTP header name, sent as written
      Authorization: `Bearer ${config.token}`,
      "Content-Type": "application/json",
      // eslint-disable-next-line @typescript-eslint/naming-convention, perfectionist/sort-objects -- HTTP header name, sent as written in its order from main
      Accept: "application/json",
    },
    // eslint-disable-next-line perfectionist/sort-objects -- the caller's fetch gets this init object with its key order from main
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`jmap: request failed (HTTP ${response.status})`);
  }
  return parseSubmitResponse(await response.json());
}

/** Where a JMAP API call goes: the API endpoint and its bearer token. */
type JmapApi = { endpoint: string; token: string };

/** POST a JMAP request and return its `methodResponses`, throwing on HTTP/shape errors. */
async function jmapCall(
  fetchFn: JmapFetch,
  { endpoint, token }: JmapApi,
  request: JmapRequest,
): Promise<unknown[]> {
  const response = await fetchFn(endpoint, {
    method: "POST",
    // eslint-disable-next-line perfectionist/sort-objects -- the caller's fetch gets this init object with its key order from main
    headers: {
      // eslint-disable-next-line @typescript-eslint/naming-convention -- HTTP header name, sent as written
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      // eslint-disable-next-line @typescript-eslint/naming-convention, perfectionist/sort-objects -- HTTP header name, sent as written in its order from main
      Accept: "application/json",
    },
    // eslint-disable-next-line perfectionist/sort-objects -- the caller's fetch gets this init object with its key order from main
    body: JSON.stringify(request),
  });
  if (!response.ok) {
    throw new Error(`jmap: request failed (HTTP ${response.status})`);
  }
  const json = await response.json();
  if (!isRecord(json) || !Array.isArray(json.methodResponses)) {
    throw new Error("jmap: malformed response (no methodResponses)");
  }
  const responses: unknown[] = json.methodResponses;
  return responses;
}

/** A sending identity from `Identity/get`. */
type Identity = { email: string; id: string };

/** Pick the sending identity (by `from`'s bare address, so `Name <address>`
 * matches too, else the first) from an `Identity/get` list. */
function pickIdentity(
  list: unknown[],
  from: string | undefined,
): Identity | undefined {
  const valid = list.flatMap((item) =>
    isRecord(item) &&
    typeof item.id === "string" &&
    typeof item.email === "string"
      ? [{ email: item.email, id: item.id }]
      : [],
  );
  const lower =
    from === undefined
      ? undefined
      : parseAddresses(from)[0]?.email.toLowerCase();
  const matched =
    lower === undefined
      ? undefined
      : valid.find((identity) => identity.email.toLowerCase() === lower);
  return matched ?? valid[0];
}

/** Pick the mailbox to file the sent copy in: role `sent`, else `drafts`, else first. */
function pickMailboxId(list: unknown[]): string | undefined {
  const valid = list.flatMap((item) =>
    isRecord(item) && typeof item.id === "string"
      ? [{ id: item.id, role: item.role }]
      : [],
  );
  const sent = valid.find((m) => m.role === "sent");
  if (sent !== undefined) {
    return sent.id;
  }
  const drafts = valid.find((m) => m.role === "drafts");
  if (drafts !== undefined) {
    return drafts.id;
  }
  return valid[0]?.id;
}

/** Fetch the JMAP session resource: its `apiUrl` and primary mail account. */
async function fetchSession(
  fetchFn: JmapFetch,
  { sessionUrl, token }: Pick<JmapDiscoverOptions, "sessionUrl" | "token">,
): Promise<{ accountId: string; endpoint: string }> {
  const sessionResponse = await fetchFn(sessionUrl, {
    method: "GET",
    // eslint-disable-next-line perfectionist/sort-objects -- the caller's fetch gets this init object with its key order from main
    headers: {
      // eslint-disable-next-line @typescript-eslint/naming-convention -- HTTP header name, sent as written
      Authorization: `Bearer ${token}`,
      // eslint-disable-next-line @typescript-eslint/naming-convention, perfectionist/sort-objects -- HTTP header name, sent as written in its order from main
      Accept: "application/json",
    },
  });
  if (!sessionResponse.ok) {
    throw new Error(
      `jmap discover: session request failed (HTTP ${sessionResponse.status})`,
    );
  }
  const session = await sessionResponse.json();
  if (!isRecord(session) || typeof session.apiUrl !== "string") {
    throw new Error("jmap discover: session has no apiUrl");
  }
  const accounts = session.primaryAccounts;
  const mailAccount = isRecord(accounts) ? accounts[CAP_MAIL] : undefined;
  const accountId = typeof mailAccount === "string" ? mailAccount : undefined;
  if (accountId === undefined) {
    throw new Error("jmap discover: no primary mail account");
  }
  return { accountId, endpoint: session.apiUrl };
}

/** `Identity/get`, then the identity matching `from` (else the first). */
async function discoverIdentity(
  fetchFn: JmapFetch,
  api: JmapApi,
  { accountId, from }: { accountId: string; from?: string },
): Promise<Identity> {
  const responses = await jmapCall(fetchFn, api, {
    using: [CAP_CORE, CAP_SUBMISSION],
    // eslint-disable-next-line unicorn/no-null, perfectionist/sort-objects -- JMAP `ids: null` asks for every identity (RFC 8620 /get); the JMAP request JSON keeps its key order from main
    methodCalls: [["Identity/get", { accountId, ids: null }, "0"]],
  });
  const result = findInvocation(responses, "Identity/get");
  const identity = pickIdentity(
    result !== undefined && Array.isArray(result.list) ? result.list : [],
    from,
  );
  if (identity === undefined) {
    throw new Error("jmap discover: no sending identity found");
  }
  return identity;
}

/** `Mailbox/get`, then the Sent (else Drafts, else first) mailbox id. */
async function discoverMailboxId(
  fetchFn: JmapFetch,
  api: JmapApi,
  accountId: string,
): Promise<string> {
  const responses = await jmapCall(fetchFn, api, {
    using: [CAP_CORE, CAP_MAIL],
    // eslint-disable-next-line unicorn/no-null, perfectionist/sort-objects -- JMAP `ids: null` asks for every mailbox (RFC 8620 /get); the JMAP request JSON keeps its key order from main
    methodCalls: [["Mailbox/get", { accountId, ids: null }, "0"]],
  });
  const result = findInvocation(responses, "Mailbox/get");
  const mailboxId = pickMailboxId(
    result !== undefined && Array.isArray(result.list) ? result.list : [],
  );
  if (mailboxId === undefined) {
    throw new Error("jmap discover: no sent or drafts mailbox found");
  }
  return mailboxId;
}

/**
 * Resolve a {@link JmapConfig} from a JMAP session: fetch the session resource
 * for the `apiUrl` + primary mail account, then `Identity/get` for the sending
 * identity and `Mailbox/get` for the Sent (or Drafts) mailbox. Pure: drives the
 * injected {@link JmapFetch}. The host runs this once and passes the result to
 * {@link createJmapSender} / {@link sendViaJmap}.
 *
 * @param fetchFn - The injected `fetch`.
 * @param opts - The session URL, bearer token, and optional preferred `from`.
 * @returns A resolved {@link JmapConfig} ready to send with.
 */
export async function discoverJmapSession(
  fetchFn: JmapFetch,
  // eslint-disable-next-line unicorn/prevent-abbreviations -- parameter name is emitted into the published .d.ts and named in its docs
  opts: JmapDiscoverOptions,
): Promise<JmapConfig> {
  if (typeof opts.sessionUrl !== "string" || opts.sessionUrl.trim() === "") {
    throw new Error("jmap discover: `sessionUrl` must be a non-empty string");
  }
  if (typeof opts.token !== "string" || opts.token.trim() === "") {
    throw new Error("jmap discover: `token` must be a non-empty string");
  }
  const { accountId, endpoint } = await fetchSession(fetchFn, opts);
  const api = { endpoint, token: opts.token };
  const identity = await discoverIdentity(fetchFn, api, {
    accountId,
    ...(opts.from === undefined ? {} : { from: opts.from }),
  });
  const mailboxId = await discoverMailboxId(fetchFn, api, accountId);
  return {
    endpoint,
    token: opts.token,
    // eslint-disable-next-line perfectionist/sort-objects -- callers get this config with its key order from main
    accountId,
    identityId: identity.id,
    mailboxId,
    // eslint-disable-next-line perfectionist/sort-objects -- callers get this config with its key order from main
    from: opts.from ?? identity.email,
  };
}

// eslint-disable-next-line write-good-comments/write-good-comments -- this TSDoc ships in the published .d.ts, which this change keeps identical
/**
 * Build a bound {@link JmapSender} over a resolved config and an injected
 * `fetch`: a function that sends one message and returns the normalized result.
 * Validates the config eagerly. This is the one call a host wires into its flush
 * action (a plain Convex action — no `"use node"`).
 *
 * @param config - The resolved JMAP config (e.g. from {@link discoverJmapSession}).
 * @param fetchFn - The host's runtime `fetch`.
 * @returns A sender that dispatches one {@link JmapMessage} via the configured server.
 *
 * @example
 * ```ts
 * const config = await discoverJmapSession((u, i) => fetch(u, i), {
 *   sessionUrl: "https://mail.example.com/.well-known/jmap",
 *   token: process.env.JMAP_TOKEN!,
 *   from: "no-reply@example.org",
 * });
 * const send = createJmapSender(config, (u, i) => fetch(u, i));
 * const { messageId } = await send({ to, subject, html });
 * ```
 */
export function createJmapSender(
  config: JmapConfig,
  fetchFn: JmapFetch,
): JmapSender {
  validateJmapConfig(config);
  return (message) => sendViaJmap(fetchFn, message, config);
}
