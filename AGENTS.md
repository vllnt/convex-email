<!-- convex-ai-start -->
This project uses [Convex](https://convex.dev) as its backend.

When working on Convex code, **always read `example/convex/_generated/ai/guidelines.md` first** for
important guidelines on how to correctly use Convex APIs and patterns. The file contains rules that
override what you may have learned about Convex from training data.

Convex agent skills for common tasks can be installed by running `npx convex ai-files install`.
<!-- convex-ai-end -->

`example/convex/_generated/ai/guidelines.md` is generated and git-ignored, so a fresh clone lacks it.
To create it, run `pnpm exec convex ai-files install` from the repository root (it needs network
access). The command also rewrites the Convex block above and adds `CLAUDE.md` and `.claude/`, which
this repo bans: run `git restore AGENTS.md`, then delete `CLAUDE.md` and `.claude/`. It also writes
the git-ignored `.agents/skills/` and `skills-lock.json`, and fetches agent skills with `npx`
(an unpinned package outside this repo's release-age gate). If you cannot run it, follow the
[Convex docs](https://docs.convex.dev) instead.

# @vllnt/convex-email

A durable, transport-agnostic outbound transactional email queue, as a Convex component. A host
mutation enqueues a message and gets its id back; the host's own transport sender claims it and reports
the outcome, with retry until the attempt budget is spent; clients poll the per-message delivery status
(`queued → sending → sent | failed`). It follows the vllnt Component Standard (see the
`oss-packages` hub `AGENTS.md`).

## Agent instructions

`AGENTS.md` is the sole agent-instruction source for this repository. Do not add
`CLAUDE.md` or `.claude` content.

## Architecture

```
src/
├── shared.ts              # constants: component name, lifecycle states, retention, attempts, batch size
├── test.ts                # convex-test register() helper
├── client/
│   ├── index.ts           # Email<TPayload> class (consumer-facing API)
│   └── types.ts           # public TypeScript interfaces
├── smtp/                   # OPTIONAL generic-SMTP transport (host-side glue, `./smtp` export)
│   ├── send.ts            # PURE sendViaSmtp / validateSmtpConfig / toMailOptions (100% covered)
│   ├── transport.ts       # THIN nodemailer wrapper (createSmtpTransport/Sender) — coverage-EXCLUDED
│   ├── types.ts           # SmtpConfig/SmtpMessage/SmtpTransport/SmtpSendResult
│   └── index.ts           # barrel re-export
├── jmap/                   # OPTIONAL generic-JMAP transport (host-side glue, `./jmap` export)
│   ├── send.ts            # PURE sendViaJmap / discoverJmapSession / createJmapSender (100% covered, no excluded wrapper)
│   ├── types.ts           # JmapConfig/JmapMessage/JmapFetch/JmapSendResult
│   └── index.ts           # barrel re-export
└── component/
    ├── schema.ts           # sandboxed table: messages {messageId, to, from, transport, status, payload?, attempts, ...}
    ├── convex.config.ts    # defineComponent("email")
    ├── mutations.ts        # enqueue, markSending, markSent, markFailed, prune, pruneBounded (internal, cron)
    ├── queries.ts          # get, listByStatus
    ├── validators.ts       # shared validators (messageStatus, messageView, jsonValue)
    └── crons.ts            # daily prune cron (self-rescheduling)
```

Sandboxed table: `messages` — indexed `by_message_id` (lookup), `by_idempotency_key` (dedup),
`by_status` (poll a status queue), `by_subject` (subject-centric listing), and `by_status_updated`
(retention sweep). No host tables are touched. The stored `payload` is opaque to the component; the host
narrows it via `payloadValidator` at the client boundary.

## Ownership boundary

**Component owns:**

- The message queue (`messages` table) — record intent, transition status, count attempts, prune
- Server-sourced time — `Date.now()` inside every handler stamps `createdAt`/`updatedAt`; no caller clock
- The lifecycle state machine: `queued → sending → sent | failed`, with terminal states final and a
  retry edge (`sending → queued`) while the attempt budget remains
- Idempotency — an `idempotencyKey` dedups a re-enqueue; a `messageId` rejects a plain duplicate
- The retry budget bookkeeping (`attempts` / `maxAttempts`) and the retry-vs-terminal decision
- The daily prune cron and `prune` mutation (terminal messages past retention only)

**Host owns:**

- The transport — the host configures and DRIVES the adapter (JMAP, an HTTP API, an SMTP-relay shim).
  The component records intent + status and **never calls any provider**.
- The actual send and the outcome callbacks (`markSending`/`markSent`/`markFailed`) and the backoff
  schedule for re-claiming a re-queued message
- Auth and authorization — whether a caller may enqueue or transition a given message
- The opaque `to`/`from` addresses, the `transport` adapter name, and the rendered `payload`
- Generating and namespacing `messageId` (an opaque string) and the `idempotencyKey`
- The stored `payload` type (`TPayload`) — opaque to the component, narrowed by the host validator

**Auth:** the component is completely auth-agnostic. The host resolves identity, decides access, and
passes opaque refs. There is no built-in scope dimension — the host namespaces ids itself, or mounts a
second instance (`app.use(component, { name })`) for a static partition.

## Key design decisions

- **Provider-neutral by mandate (the core invariant):** the transport is a pluggable adapter the HOST
  configures and drives — the component records intent (`transport` is just a host-supplied string tag)
  and per-message status, and NEVER calls a mail provider. No vendor (Stalwart, Resend, SES, Postmark)
  is baked in anywhere; this is why the component is `convex-email`, never `convex-stalwart`. The
  Convex runtime has `fetch()` but no raw SMTP socket, so a real adapter reaches a server over HTTP — but
  that adapter lives in the host, not here. Swapping the backing vendor never forces a rename.

- **Optional generic-SMTP transport — provider-neutral, optional-peer, host-side `"use node"`:** the one
  shipped adapter (`@vllnt/convex-email/smtp`) sends over GENERIC SMTP — config `{ host, port, secure,
  auth, from? }`, host-supplied — and works with Stalwart, Postfix, ANY SMTP server. SMTP is the
  protocol; the server is host config, so NO vendor is baked in (still `convex-email`, never
  `convex-stalwart`; swapping the server is a config change). `nodemailer` is an OPTIONAL peer dependency
  (`peerDependenciesMeta.nodemailer.optional`, range `^8.0.4 || ^9.0.0 || ^10.0.0` — the floor is the
  release fixing the `envelope.size` CRLF injection advisory GHSA-c7w3-x93f-qmm8; hosts should prefer
  `^10.1.4`, the first release without a published advisory; the repo's own dev/test dependency is
  nodemailer 10, which ships its own types, so there is no `@types/nodemailer`); the queue core still has ZERO third-party runtime deps,
  and only a host importing `./smtp` pulls it (the tree-shake boundary is the export entry, exactly like
  an optional `./react`). **A Convex component CANNOT ship a `"use node"` action** — components run in V8
  only, the Node runtime is host-only (verified against Convex docs + the official `@convex-dev/resend`
  component, which sends over Resend's HTTP API with `fetch()`, no `"use node"`). SMTP is a raw-socket
  protocol `fetch()` cannot speak, so the real `nodemailer` send runs in the HOST's own `"use node"`
  action that imports `createSmtpSender(config)`; the sandboxed component stays a pure queue/retry/status
  core that never sends. The adapter is split for coverage: the PURE `sendViaSmtp(transport, message,
  config?)` + `validateSmtpConfig` + `toMailOptions` are injected (a fake transport, no network) and IN
  `coverage.include` at 100% (they also reject CRLF header injection); only the THIN real-`nodemailer`
  wrapper (`src/smtp/transport.ts`) is coverage-EXCLUDED — a trivial pass-through, consumer-E2E verified,
  exactly as a `./react` live-backend path is the consuming app's E2E. The host wires it to the queue:
  `listByStatus("queued")` → `markSending` → send → `markSent({ providerId })` / `markFailed`.

- **Optional generic-JMAP transport — provider-neutral, zero-dep, plain action:** a second shipped
  adapter (`@vllnt/convex-email/jmap`) sends over GENERIC JMAP (RFC 8620/8621) — config `{ endpoint,
  token, accountId, identityId, mailboxId, from? }`, host-supplied or resolved by `discoverJmapSession`
  from the JMAP session — and works with Stalwart, Fastmail, Cyrus, ANY JMAP server. JMAP is the
  protocol; the server is host config, so NO vendor is baked in (the adapter is `./jmap`, never
  `./stalwart`; swapping the server is a config change). Unlike SMTP it needs NO `"use node"` and NO
  dependency: JMAP is plain HTTP, so the host's runtime `fetch` (injected) runs in a normal Convex
  action. Because there is no Node-only piece, the WHOLE adapter (`sendViaJmap` / `discoverJmapSession` /
  `createJmapSender` / `validateJmapConfig` / `buildEmailCreate` / `buildSubmitRequest` /
  `parseSubmitResponse`) is pure and IN `coverage.include` at 100% (no excluded wrapper, vs SMTP's
  excluded `nodemailer` shim); it rejects CR/LF header injection. Send is the two-call JMAP batch
  (`Email/set` create → `EmailSubmission/set` submit); the host wires it to the queue exactly like SMTP,
  and can route BOTH transports off one queue by the per-message `transport` tag (see `example/convex`
  `flushQueuedRouted`).

- **Terminal states are final:** `markSent`/`markFailed`/`markSending` reject any transition out of a
  terminal `sent`/`failed` with `ConvexError({ code: "TERMINAL_STATE" })`. A late or duplicate delivery
  callback — common with at-least-once webhooks — can never overwrite a recorded outcome. `markSent` is
  additionally idempotent on an already-`sent` message (a replayed success is a no-op).

- **Idempotent enqueue dedups a double-submit:** an `idempotencyKey` makes a second `enqueue` return the
  existing message (`deduplicated: true`) instead of inserting a duplicate row, so a retried request or
  an at-least-once producer can never queue the same email twice. A bare duplicate `messageId` (no key)
  throws `DUPLICATE_MESSAGE`.

- **Retry budget lives in the component, transport lives in the host:** `markFailed` re-queues the
  message (`sending → queued`) while `attempts < maxAttempts`, then lands it in terminal `failed`. The
  component owns the count and the retry-vs-terminal decision; the host owns the backoff timing and the
  actual re-send. `markSending` increments `attempts` and is the claim that stops two senders
  double-sending the same row.

- **Server-sourced time:** every handler stamps `createdAt`/`updatedAt` from `Date.now()` internally;
  no API surface accepts a caller-supplied timestamp. Ordering and retention cannot be skewed by a
  client clock.

- **Typed-generic opaque payload, never `v.any()` dumped raw:** `payload` rides through the single
  documented `jsonValue` alias and is narrowed to `TPayload` by the host parser at the client boundary on
  both write and read — no unchecked cast. The component never inspects the message body.

- **Bounded prune + self-reschedule (terminal-only):** `prune` removes up to `batch` terminal messages
  (default 200) past their `updatedAt` cutoff per pass and self-reschedules via `ctx.scheduler` when a
  full batch was removed. Queued/sending messages are never swept. Idempotent. The built-in daily cron
  runs the internal `pruneBounded`, the same sweep that also stops a pass once the rows read reach
  `PRUNE_MAX_BYTES` (4 MiB), so large payloads cannot push it over the Convex read limit. Default
  retention 30 days.

- **Backend-only (no `./react` entry):** delivery-status display is an ordinary reactive `useQuery` over
  the host's own re-exported `get`/`listByStatus` refs — a dedicated hook would wrap the host's `api`
  with no added value, and the message body is host-rendered. Explicit analysis decision (see README);
  re-run when a real management-surface consumer appears.

## Conventions

- Mutations in `mutations.ts`, queries in `queries.ts` (enforced by `convexNode` from `@vllnt/eslint-config/convex-node`).
- Explicit `args` + `returns` on every Convex function.
- Host data via typed generics / host validators — never `v.any()` dumps; `jsonValue` is the documented
  last resort for the stored opaque `payload`.
- No hardcoded provider/vendor anywhere — the transport is a host-supplied string tag + host-driven send;
  the optional SMTP and JMAP adapters are generic over any SMTP / any JMAP server (host config), no vendor
  in the name or code.
- 100% test coverage is BLOCKING (`vitest.config.mts` thresholds: statements, branches, functions, lines).
  The thin real-`nodemailer` wrapper (`src/smtp/transport.ts`) is deliberately OUT of `coverage.include`
  (consumer-E2E verified); the pure `src/smtp/send.ts` IS in it at 100%. The JMAP adapter has no Node-only
  piece (`fetch`-based), so `src/jmap/send.ts` is fully IN `coverage.include` at 100%.
- Runtime deps: only official `@convex-dev/*` + `@vllnt/*` (zero in the queue core). `nodemailer` is an
  OPTIONAL peer dep for the SMTP transport only — never a hard runtime dependency.

## Docs sync

| Changed | Update in the same commit |
|---------|--------------------------|
| Public API (enqueue/markSending/markSent/markFailed/get/listByStatus/prune signatures) | README `## API` table and Quick start, `docs/API.md` (one `###` heading per export and method), `llms.txt` context |
| Config options / defaults (validator, maxAttempts, retention, batch) | README `## Limits and gotchas`, `docs/API.md` `Email` section |
| Schema / table / indexes | README `## Limits and gotchas`, `docs/API.md` |
| Error codes or thrown messages | README `## Errors and fixes` and `docs/API.md` `## Errors` (`pnpm test:package` fails on any missing code or message) |
| `peerDependencies.convex` version | `llms.txt` context line (`convex@^X.Y.Z`), `docs/API.md` Compatibility line, README Install and Compatibility, `convex@` floor installed by `scripts/test-package.mjs` (and its pinned `convex-test`) |
| `peerDependencies.nodemailer` range (optional SMTP peer) | `docs/API.md` Compatibility + SMTP section, `llms.txt` context, README Install and Compatibility, CHANGELOG |
| SMTP transport API (`sendViaSmtp` / `validateSmtpConfig` / `toMailOptions` / `createSmtpSender` / `SmtpConfig` / `SmtpMessage`) | README API table and Common tasks, `docs/API.md` SMTP section, `llms.txt` context |
| JMAP transport API (`sendViaJmap` / `discoverJmapSession` / `createJmapSender` / `JmapConfig` / `JmapMessage`) | README API table, Quick start and Common tasks, `docs/API.md` JMAP section, `vitest.config.mts` `coverage.include`, `llms.txt` context |
| `coverage.include` (a new covered source file) | `vitest.config.mts` include list; a new file without a test fails CI |
| Lifecycle / state machine | `docs/API.md` mutation sections, Key design decisions above |
| Shipped files (`package.json` `files`, a new bundled doc) | `REQUIRED_FILES` in `scripts/check-package-documentation.mjs` (run by `pnpm lint`), README "For coding agents" note |
| README sections, examples, Links block or footer | `scripts/check-documentation.mjs` contract (run by `pnpm test:package`; its own test runs in `pnpm lint`); README `ts` examples must compile and the README test must pass |
| Any change to `llms.txt` | `pnpm generate:llms` validates the index and its links (it generates nothing; `llms.txt` is the only LLM index) |

Grep old values before committing (e.g. after a `peerDependencies.convex` bump, `git grep "1.41.0"` → only the new range survives).

## Generated code

- Every `**/_generated/**` file is owned exclusively by Convex CLI codegen.
- Never create, edit, lint, or format generated files manually.
- Run `pnpm codegen` to regenerate them and commit the generated output unchanged.

## Foundation

This package follows @vllnt/typescript and @vllnt/eslint-config strictly. Never
turn off a tsconfig flag, add a local rule override or ignore, or use an inline
eslint config to get green. A disable comment is for one line, names the rule
and gives a reason (`// eslint-disable-next-line <rule> -- <why>`). If a rule is
wrong, fix it in @vllnt/eslint-config. `pnpm lint` and `pnpm typecheck` pass
with zero warnings.
