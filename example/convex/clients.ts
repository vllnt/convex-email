import { Email } from "../../src/client";

import { components } from "./_generated/api";

/**
 * Host-app wrappers. The host owns auth and the transport: resolve identity here,
 * then pass opaque `to`/`from` addresses, a host-configured `transport` adapter
 * name (never a vendor baked into the component), and an opaque `payload` into the
 * client. Time is server-sourced inside the component — there is no `now`
 * override to pass. The host's own sender drives `markSending`/`markSent`/`markFailed`.
 */
export const email = new Email<string | { html: string; subject: string }>(
  components.email,
);

/** A second client on the named `imports` mount — proves mount-safe isolation. */
export const importEmail = new Email(components.imports);

/**
 * A strict client that validates the payload against a host parser and caps
 * attempts low — proves the `payloadValidator` boundary and the retry budget.
 */
export const strictEmail = new Email<{ html: string; subject: string }>(
  components.email,
  {
    maxAttempts: 2,
    payloadValidator: (value) => {
      if (
        typeof value !== "object" ||
        value === null ||
        typeof (value as { subject?: unknown }).subject !== "string" ||
        typeof (value as { html?: unknown }).html !== "string"
      ) {
        throw new Error("invalid payload: expected { subject, html }");
      }
      return value as { html: string; subject: string };
    },
  },
);
