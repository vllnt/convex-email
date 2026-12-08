import { cronJobs } from "convex/server";

import { internal } from "./_generated/api.js";

/**
 * Default sweep cadence and page size for the built-in prune cron. The cron is
 * the component's own self-healing safety net — a host that wants a different
 * cadence drives `prune` from its own scheduler instead (the client exposes it).
 * Convex cron definitions are static per deployment, so cadence is a documented
 * module constant rather than a mount-time option; the page size bounds each
 * sweep and the pass self-reschedules until the terminal tail is clean.
 */
export const PRUNE_INTERVAL = { hours: 24 } as const;

/** Rows deleted per cron pass before the sweep self-reschedules. */
export const PRUNE_BATCH = 200;

/**
 * Bytes of rows read per cron pass before the sweep self-reschedules (4 MiB).
 * Payloads can be up to 1 MiB each, so 200 full rows could pass the Convex
 * per-mutation read limit; a pass stops at this budget (plus at most one row).
 */
export const PRUNE_MAX_BYTES = 4 * 1024 * 1024;

const crons = cronJobs();

crons.interval("email:prune", PRUNE_INTERVAL, internal.mutations.pruneBounded, {
  batch: PRUNE_BATCH,
  maxBytes: PRUNE_MAX_BYTES,
});

export default crons;
