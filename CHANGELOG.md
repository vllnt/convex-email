# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- Internal: code meets @vllnt/eslint-config 2.4.0 and @vllnt/typescript with no
  loosening; no API change.

## [0.2.1] - 2026-12-02

### Changed

- Internal: privacy check gives the same result on macOS as on Linux (unsupported pattern forms are
  refused instead of silently missing); scripts run on macOS bash 3.2; CI fails red on an invalid
  private-pattern secret line. No effect on the published code.

### Fixed

- The JMAP sender now accepts `Name <address>` in `from`, `to` and `replyTo`, like the SMTP adapter.
  Before, it sent the whole string as the address (and split `Doe, Jane <jane@example.com>` into two
  bad recipients), so JMAP servers rejected the message. It now sends `{ name, email }` and puts only
  the bare address in the envelope. A `from` that has at least one comma and nothing else but spaces
  now throws ``jmap message: `from` must contain an address``. `discoverJmapSession` matches a
  `Name <address>` `from` to an identity by its bare address too; before, it fell back to the first identity.
- `parseSubmitResponse` (so `sendViaJmap`) now returns the `Email` id as `messageId` when the server
  lists the submission as created but gives no id, as `JmapSendResult` documents. Before, it threw,
  so the sent message was marked failed and could be sent again on retry.
- The JMAP sender no longer joins a stray name to a later display name across another entry:
  `Doe, a@example.com, Jane <jane@example.com>` now gives `a@example.com` and
  `Jane <jane@example.com>` (was `Doe, Jane`). Recipients are unchanged; every other input gives
  the same result as before.
- The built-in daily prune cron no longer fails when payloads are large. It read 200 whole rows per
  pass, so with payloads above about 80 KB one pass could pass the Convex per-mutation read limit
  (16 MiB), throw, delete nothing and fail again the next day. A cron pass now also stops once the
  rows it read reach 4 MiB and schedules the next pass. The `prune` method is unchanged; README
  Limits says to pass a smaller `batch` when payloads are large.
- `ROADMAP.md` said `0.2.0` was not released and `latest` was `0.1.0`; it now matches the tags.

## [0.2.0] - 2026-11-28

### Added

- The npm package ships `docs/API.md`, `CHANGELOG.md` and `llms.txt` next to `README.md`, so
  coding agents can read docs that match the installed version in
  `node_modules/@vllnt/convex-email/`. Test files under `src/` are no longer shipped.
- `docs/API.md` documents every export, including the `@vllnt/convex-email/test` helper,
  `JmapDiscoverOptions` and the SMTP and JMAP sender and transport types.

### Changed

- `enqueue` now rejects an empty `messageId`, `to`, `from`, `transport` or `idempotencyKey`
  with `ConvexError({ code: "INVALID_ARGUMENT" })`, and a `maxAttempts` (per call or the
  `Email` default) that is not a positive integer with
  `ConvexError({ code: "INVALID_MAX_ATTEMPTS" })`; 0.1.0 stored them. What to do: pass
  non-empty strings, omit `idempotencyKey` instead of passing `""`, and use an integer
  `maxAttempts` of 1 or more.
- **Breaking:** `enqueue` and `markSent` now reject oversized inputs with
  `ConvexError({ code: "INVALID_ARGUMENT" })` and the message
  `<field> must be at most <max> UTF-16 code units`: `messageId`, `transport`,
  `idempotencyKey`, `subjectRef` (`enqueue`) and `providerId` (`markSent`) over 512, and `to`
  or `from` over 4096. Length is counted in UTF-16 code units, as JavaScript `length` counts
  them (an emoji counts 2). 0.1.0 stored any length. What to do: validate or truncate these
  values before calling, and split a long `to` address list into several messages. Rows 0.1.0
  stored with longer values stay readable (`get`, `listByStatus`) and still transition
  (`markSending`, `markSent`, `markFailed`); their stored `to`, `from`, `transport`,
  `messageId`, `subjectRef` and `idempotencyKey` are kept unchanged on update, a later
  `markFailed` replaces their `error` with the new, truncated one and `markSent` clears it,
  and an `enqueue` that repeats such an over-limit `idempotencyKey` now throws instead of
  returning the old row. `markSent` on a message already `sent` stays a no-op whatever the
  `providerId`. `markFailed` does not reject a long `error`: it keeps the first 2048 code
  units (one fewer if the cut would split a surrogate pair), so a long provider error never
  leaves a message stuck in `sending`.
- `buildEmailCreate`, `buildSubmitRequest`, `sendViaJmap` and `createJmapSender` senders now
  reject CR or LF anywhere in `to`, as the docs and the SMTP helpers already did. Before, a
  line break at the start or end of `to`, or next to a comma, was trimmed away and the message
  was sent. What to do: remove line breaks from `to`; a failed send throws
  ``jmap message: `to` must not contain CR or LF``.
- `engines.node` is now `>=20` (was `>=18`): convex 1.45 and nodemailer 10 already need
  Node.js 20. What to do: run on Node.js 20 or later (22 for convex 1.49 and later).
- The client's `get` and `listByStatus` views and `toMailOptions` leave an unset optional field
  out of the object instead of setting it to `undefined`, so a host with
  `exactOptionalPropertyTypes` can return them through a `returns` validator that uses
  `v.optional(...)`. Their types (`MessageView`, `SmtpMailOptions`) and the values on the wire
  are unchanged. Spreading a view or mail options over defaults now keeps the defaults.
- The optional `nodemailer` peer range is now `^8.0.4 || ^9.0.0 || ^10.0.0` (was `^8.0.4`), so
  hosts can move to nodemailer 10.1.4 or later, which fixes advisories still open in 8.x and
  9.x. The `convex` peer range is unchanged (`^1.45.0`).
- README, `llms.txt` and `docs/API.md` rewritten for coding agents (when to use, Quick start,
  common tasks, every error with its fix, limits, compatibility); `package.json`
  `description`, `keywords` and `homepage` (`https://oss.vllnt.com/packages/convex-email`)
  updated to match.
- Internal: CI, release, test, doc-contract and release-age tooling; development dependencies
  upgraded; example addresses use `example.com` and `example.org`; no update bot; pnpm via
  Corepack in CI; publish gates and package-test type-checks run in parallel; every push to
  `main` publishes a canary.

### Fixed

- `JmapMessage` and `SmtpMessage` optional fields accept `undefined` (`?: T | undefined`), so
  the README examples (`subject: message.payload?.subject`) compile with
  `exactOptionalPropertyTypes`. An explicit `undefined` still means the field is absent.
- `register(t)` from `@vllnt/convex-email/test` accepts a host app's
  `convexTest(hostSchema, modules)` instance; it was typed to the component's own schema, so a
  host schema failed with TS2345. Type-only change.
- `@vllnt/convex-email/test` now type-checks under `moduleResolution: nodenext` (explicit `.js`
  relative imports, Vite client types referenced).
- Docs and TSDoc: importing `@vllnt/convex-email/smtp` requires `nodemailer`, even for the pure
  helpers (`.`, `./jmap` and `./convex.config` never need it); the `Email` and `Parser` docs no
  longer suggest a `convex/values` validator's `.parse`; `prune` documents its real default
  cutoff (30 days before the server clock); `subjectRef` no longer suggests a listing method
  that does not exist; `buildEmailCreate` and `buildSubmitRequest` results carry a `$seen` key
  and cannot be returned or stored as a Convex value.

## [0.1.0] - 2026-09-01

### Added

- First release of `@vllnt/convex-email` — a durable, transport-agnostic outbound
  transactional email queue.
- Provider-neutral: the transport is a host-configured, host-driven adapter
  (`transport` is an opaque string tag). The component records send intent and
  per-message status and **never calls a mail provider**.
- `enqueue(messageId, to, from, transport, opts?)` records a message in `queued`
  and returns its id immediately; `messageId` is host-supplied and must be unique.
  An `idempotencyKey` dedups a re-enqueue (`deduplicated: true`) so a retry never
  double-sends.
- `markSending(messageId)` claims a `queued` message for a send attempt
  (increments `attempts`); `markSent(messageId, { providerId? })` records a
  terminal success; `markFailed(messageId, { error? })` re-queues while
  `attempts < maxAttempts` else lands in terminal `failed`.
- `get(messageId)` returns the current envelope (or `null`); `listByStatus(status,
  paginationOpts)` pages messages in one status oldest-first via the standard
  Convex pagination envelope.
- Terminal states are final: any transition out of `sent`/`failed` is rejected
  with `ConvexError({ code: "TERMINAL_STATE" })`, so a late or duplicate delivery
  callback can never overwrite a recorded outcome; `markSent` is idempotent.
- Server-sourced time: every handler stamps `createdAt`/`updatedAt` from
  `Date.now()` inside the mutation — no caller-supplied clock.
- Typed generics: `Email<TPayload>` with an optional `payloadValidator` host
  parser narrowing the opaque stored `payload` at the client boundary on write and
  read — no `v.any()` dump, no unchecked cast.
- Bounded, self-rescheduling `prune` (`take(batch)` + scheduler) that removes only
  terminal messages past their `updatedAt` cutoff, plus a built-in daily prune
  cron (`crons.ts`); idempotent. Default retention 30 days.
- Mount-safe: correct under multiple `app.use(component, { name })` mounts — each
  instance is sandboxed, the cron is registered per instance.
- **Optional generic SMTP transport** (`@vllnt/convex-email/smtp`) — sends a queued
  message over **any** SMTP server (Stalwart, Postfix, any provider's relay). The
  server is host config.
  - `sendViaSmtp(transport, message, config?)` — the **pure, injectable** send core
    (driven by an injected `SmtpTransport`), plus `validateSmtpConfig` and
    `toMailOptions`. The validators reject CR/LF (SMTP header) injection in every
    address, subject, and header value.
  - `createSmtpTransport(config)` / `createSmtpSender(config)` — the **thin
    `nodemailer` wrapper**, called from the host's own `"use node"` action.
  - `example/convex/` includes `flushQueuedOverSmtp` — the queue→send wiring
    (`listByStatus("queued")` → `markSending` → send → `markSent`/`markFailed`)
    exercised end to end against the component runtime with a fake transport.
- `nodemailer` is an **optional peer dependency** (`^8.0.4` — the floor that fixes
  the `envelope.size` CRLF injection advisory GHSA-c7w3-x93f-qmm8 / CVE-2025-14874).
  The queue core still installs and runs with **zero third-party runtime deps**; only
  a host importing `@vllnt/convex-email/smtp` pulls `nodemailer`.
- **Optional generic JMAP transport** (`@vllnt/convex-email/jmap`) — sends a queued
  message over **any JMAP server's HTTP API** (Stalwart, Fastmail, Cyrus, Apache
  James). JMAP is the protocol (RFC 8620/8621); the server is host config, so no
  vendor is baked in — the adapter is `./jmap`, never `./stalwart`.
  - Runs in a **plain Convex action** — JMAP is HTTP, so `fetch` works in V8: **no
    `"use node"`, no `nodemailer`, zero extra dependencies** (unlike the SMTP
    adapter's raw socket).
  - Pure, injected-`fetch` core — `sendViaJmap(fetchFn, message, config)`,
    `discoverJmapSession(fetchFn, opts)` (resolves account / identity / Sent mailbox
    from the JMAP session), `createJmapSender(config, fetchFn)`, plus
    `validateJmapConfig` / `buildEmailCreate` / `buildSubmitRequest` /
    `parseSubmitResponse`. The whole adapter is **100% covered** with a fake `fetch`
    (no excluded wrapper); it rejects CR/LF header injection in every address,
    subject, and header value.
  - `example/convex/` adds `flushQueuedOverJmap` (the queue→JMAP wiring) and
    `flushQueuedRouted` (one queue routed per message by its `transport` tag —
    `smtp` vs `jmap`), exercised end to end against the component runtime with a
    fake `fetch`.

### Fixed

- Apply the documented 30-day terminal-message retention and reject invalid prune batches to
  prevent premature audit deletion and scheduler loops.

### Changed

- Treat Convex `_generated` output as CLI-owned, exclude it from formatting, and expose a
  dedicated codegen script.
- Refresh all direct dependencies to their latest compatible releases.
- Require `convex@^1.45.0` and update `convex-test` to `^0.0.56`.
