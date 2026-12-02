# Roadmap — convex-email

> A durable, transport-agnostic outbound transactional email queue as a Convex
> component — enqueue, retry, idempotent send, per-message delivery status; the
> transport is an optional, host-driven adapter.

**Now:** none active — `0.2.0` is released; `0.2.1` (fixes) is prepared on `main` (see `CHANGELOG.md`) and not released yet; next candidates in [Later](#later)
**Last updated:** 2026-12-02

> **Releases:** every merge to `main` publishes a canary under the `canary` dist-tag
> (`.github/workflows/publish.yml`). A stable version is published only from a
> `vX.Y.Z` tag the owner pushes on a `main` commit whose version matches
> `package.json` and a `CHANGELOG.md` entry (see `CONTRIBUTING.md`). `latest` is `0.2.0`.

## transactional-queue [DONE 2026-06]

**Goal:** Ship the durable, transport-agnostic transactional email queue
(enqueue / retry / idempotent / status) as a Convex component at green `0.1.0`,
with one optional generic SMTP adapter.

**Exit criteria:** `@vllnt/convex-email` `0.1.0` — a sandboxed `messages` queue
with the `queued → sending → sent | failed` lifecycle (terminal-final), idempotent
enqueue, a retry budget, a bounded prune cron, and mount-safe isolation; an
optional `./smtp` adapter (`nodemailer` optional peer); a 100% coverage gate
(`vitest.config.mts` thresholds) green; standard CI/docs.

- [x] transactional-queue.1 Build the `messages` queue + lifecycle state machine `queued → sending → sent | failed` (terminal-final, `TERMINAL_STATE`), server-sourced time
- [x] transactional-queue.2 Idempotent enqueue (`idempotencyKey` dedup; bare duplicate `messageId` → `DUPLICATE_MESSAGE`) + retry budget (`attempts`/`maxAttempts`, the retry-vs-terminal decision in `markFailed`)
- [x] transactional-queue.3 Add `get` / `listByStatus` queries + a bounded self-rescheduling prune cron (terminal-only, 30-day retention)
- [x] transactional-queue.4 Typed-generic opaque `payload` (`Email<TPayload>` + host `payloadValidator`), mount-safe across named `app.use` mounts
- [x] transactional-queue.5 Ship the optional `./smtp` adapter — pure `sendViaSmtp` (100% covered, CRLF-guarded) + a thin `nodemailer` wrapper (optional peer, host `"use node"` action)
- [x] transactional-queue.6 `example/convex` host app tests driving the client (default + a second named mount) under the 100% coverage gate + standard CI, docs, `llms.txt`

## jmap-transport [DONE 2026-06]

**Goal:** Ship an optional, **vendor-neutral generic JMAP** transport adapter
(`./jmap`) so a host can flush the queue over any JMAP server's HTTP API (for
example Stalwart, Fastmail or Cyrus) from a **plain Convex action** (injected
`fetch`, no `"use node"`, zero runtime deps), symmetric with the shipped `./smtp`
adapter. JMAP is a protocol like SMTP, so it is `./jmap`, never `convex-stalwart`;
the server is host config (`JmapConfig`, or `discoverJmapSession` from a session
URL + token).

**Exit criteria:** `@vllnt/convex-email/jmap` exports a generic JMAP sender
(RFC 8620/8621: `POST` to the session `apiUrl`, `Authorization: Bearer`,
`Email/set` → `EmailSubmission/set`); the pure adapter is at 100% coverage via a
fake `fetch` (CR/LF-guarded, mirroring `sendViaSmtp`); no test runs against a real
JMAP server; `example/convex` `flushQueuedRouted` routes per `msg.transport`
(`smtp` vs `jmap`); README / `docs/API.md` / llms / AGENTS updated; shipped in
`0.1.0` (`./jmap` is in the `v0.1.0` exports).

- [x] jmap-transport.1 Add pure `sendViaJmap(fetchFn, message, config)` — build the `Email/set` → `EmailSubmission/set` 2-call batch, parse `methodResponses` → `providerId` (the `EmailSubmission` id) or throw on a JMAP error; reject CRLF header injection; 100% covered via a fake `fetch` (mirror `src/smtp/send.ts`)
- [x] jmap-transport.2 Add JMAP session discovery (host-supplied session URL, e.g. `/.well-known/jmap` → `apiUrl` + primary mail `accountId`, `Identity/get` identity matching `from` or the first, `Mailbox/get` Sent mailbox, else Drafts, else the first) or accept them via `JmapConfig`; the host resolves once and binds the config to `createJmapSender`
- [x] jmap-transport.3 Ship the `./jmap` subpath export — zero runtime deps, injected `fetch`, runs in a plain action (no `"use node"`); add the `package.json` exports entry, dist build, and `vitest` `coverage.include`
- [x] jmap-transport.4 Route per-transport in the `example/convex` flush (`flushQueuedRouted`: `smtp` vs `jmap` by `msg.transport`) and exercise the JMAP path against the component runtime with a fake `fetch`
- [x] jmap-transport.5 Docs sync — README Transports (generic JMAP: any JMAP server, plain-action note), `docs/API.md` JMAP section, AGENTS.md Key design decision, `llms.txt`

## hardening-0.2.0 [DONE 2026-11, released 2026-11-28]

**Goal:** Tighten input validation and types before the next stable release; see
`CHANGELOG.md` `[0.2.0]`.

- [x] hardening-0.2.0.1 `enqueue` rejects empty or oversized inputs and `markSent` an oversized `providerId` (`INVALID_ARGUMENT`); `enqueue` rejects a bad `maxAttempts` (`INVALID_MAX_ATTEMPTS`) — **breaking**
- [x] hardening-0.2.0.2 JMAP senders reject CR or LF anywhere in `to`
- [x] hardening-0.2.0.3 `engines.node` `>=20`; `nodemailer` peer `^8.0.4 || ^9.0.0 || ^10.0.0`
- [x] hardening-0.2.0.4 `exactOptionalPropertyTypes`-safe views, mail options and message types
- [x] hardening-0.2.0.5 Docs rewritten for coding agents; `docs/API.md`, `CHANGELOG.md` and `llms.txt` ship in the package

## Later

- Renderer recipe (the "react-email ready to use" gap — no renderer example ships today): document body authoring with a react-email worked example (mjml / jsx-email / plain HTML identical, since the seam is an HTML string) and recommend a `{ subject, html, text? }` payload — both transports already take `text` and `html`, but the README examples use either `{ subject, html }` or `{ subject, text }`, never both
- Re-evaluate an optional `./react` entry if a delivery-status management-surface consumer appears (currently backend-only by explicit analysis — status display is a plain `useQuery` over the host's re-exported `get`/`listByStatus`)
- Transport retry/backoff helper — only if a 2nd consumer wants it; the host owns backoff timing today by design
