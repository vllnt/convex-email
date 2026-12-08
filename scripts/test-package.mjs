import { execFile, execFileSync } from "node:child_process";
import console from "node:console";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";

import {
  checkDocumentation,
  checkRetiredDomain,
  convexHost,
  writeHost,
} from "./check-documentation.mjs";

/**
 * Pack the built package, install it in a throwaway consumer project with the
 * lowest supported convex, check the docs contract on what was installed, then
 * type-check every README `ts` example against the installed `dist` and run the
 * README's own test. Run `pnpm build` first.
 *
 * Usage: node scripts/test-package.mjs [package-dir]
 */

const root = resolve(process.argv[2] ?? ".");
/** @type {{ name: string, packageManager: string, peerDependencies: Record<string, string> }} */
const metadata = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
if (!existsSync(join(root, "dist"))) {
  throw new Error("dist/ is missing; run pnpm build first");
}

/** @param {string} name a dev dependency installed in this repository */
const installed = (name) => {
  /** @type {{ version: string }} */
  const manifest = JSON.parse(
    readFileSync(join(root, "node_modules", name, "package.json"), "utf8"),
  );
  return manifest.version;
};

/** The lowest convex the peer range allows, such as 1.45.0 for ^1.45.0. */
const convexFloor = /\d+\.\d+\.\d+/u.exec(
  metadata.peerDependencies.convex,
)?.[0];
if (convexFloor === undefined)
  throw new Error("cannot read the convex peer range");

// No other @vllnt docs domain is allowed anywhere in the repository.
const tracked = execFileSync("git", ["ls-files", "-z"], {
  cwd: root,
  encoding: "utf8",
})
  .split("\0")
  .filter((file) => file !== "" && existsSync(join(root, file)));
checkRetiredDomain(
  Object.fromEntries(
    tracked.map((file) => [file, readFileSync(join(root, file), "utf8")]),
  ),
);

const temporary = mkdtempSync(join(tmpdir(), "convex-email-consumer-"));
/** @param {string} command @param {string[]} arguments_ @param {string} [cwd] */
const run = (command, arguments_, cwd = temporary) =>
  execFileSync(command, arguments_, { cwd, stdio: "inherit" });
/**
 * The type-checks and the README test below are independent of each other, so
 * they are queued here and run up to 4 at a time once every file is written.
 * @type {{ label: string, arguments_: string[] }[]}
 */
const checks = [];
/**
 * @param {string} label @param {string[]} files
 * @param {{ module: string, types: string, flags?: string[] }} options compiler module, `--types`, and extra compiler flags
 */
const compile = (label, files, { flags = [], module, types }) =>
  checks.push({
    arguments_: [
      "--no-install",
      "tsc",
      "--noEmit",
      "--strict",
      ...flags,
      "--module",
      module,
      "--moduleResolution",
      module === "NodeNext" ? "NodeNext" : "Bundler",
      "--target",
      "ES2022",
      "--types",
      types,
      ...files,
    ],
    label,
  });

/**
 * Run every queued check with `npx`, at most 4 at once (2 vCPUs or fewer: one per
 * CPU). Each check's output is shown only when it fails; every failure is reported.
 */
const runChecks = async () => {
  const limit = Math.min(4, availableParallelism());
  /** @type {string[]} */
  const failed = [];
  let next = 0;
  /** Take the next queued check, run it, and repeat until none is left. */
  const worker = async () => {
    const check = checks[next];
    if (check === undefined) return;
    next += 1;
    const output = await runCheck(check.arguments_);
    if (output === undefined) console.info(`OK    ${check.label}`);
    else failed.push(`FAIL  ${check.label}\n${output}`);
    await worker();
  };
  await Promise.all(Array.from({ length: limit }, worker));
  failed.forEach((failure) => {
    console.error(failure);
  });
  if (failed.length > 0) {
    throw new Error(
      `${String(failed.length)} of ${String(checks.length)} package checks failed`,
    );
  }
};

/**
 * Run one check with `npx` in the consumer project.
 * @param {string[]} arguments_
 * @returns {Promise<string | undefined>} The output of a failed check, or undefined when it passes.
 */
const runCheck = (arguments_) =>
  new Promise((resolve) => {
    execFile(
      "npx",
      arguments_,
      { cwd: temporary, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        resolve(
          error === null ? undefined : `${stdout}${stderr}${error.message}`,
        );
      },
    );
  });

try {
  run(
    "npm",
    ["pack", "--silent", "--ignore-scripts", "--pack-destination", temporary],
    root,
  );
  const tarball = readdirSync(temporary).find((file) => file.endsWith(".tgz"));
  if (tarball === undefined) throw new Error("npm pack produced no tarball");
  writeFileSync(
    join(temporary, "package.json"),
    JSON.stringify({
      name: "consumer",
      // The same pnpm as this repository (it applies the release-age gate).
      packageManager: metadata.packageManager,
      private: true,
      type: "module",
    }),
  );
  // No lockfile here, so the repo's release-age gate (its pnpm-workspace.yaml) keeps
  // floating transitive dependencies off releases younger than the repo allows.
  copyFileSync(
    join(root, "pnpm-workspace.yaml"),
    join(temporary, "pnpm-workspace.yaml"),
  );
  run("pnpm", [
    "add",
    "--ignore-scripts",
    join(temporary, tarball),
    `convex@${convexFloor}`,
    // The newest convex-test whose convex peer range still allows the convex floor.
    "convex-test@0.0.71",
    `vitest@${installed("vitest")}`,
    `vite@${installed("vite")}`,
    `@edge-runtime/vm@${installed("@edge-runtime/vm")}`,
    `nodemailer@${installed("nodemailer")}`,
    "typescript@5.9.3",
    "@types/node@22.20.2",
  ]);

  // Docs contract on the installed package, then the README examples in a stub host.
  const packageDirectory = join(temporary, "node_modules", metadata.name);
  const examples = checkDocumentation(packageDirectory, temporary);
  console.info(
    `OK    docs contract (${String(examples.length)} README ts examples)`,
  );
  const hostFiles = writeHost(
    temporary,
    convexHost(packageDirectory, examples),
    examples,
  );
  // The Quick start failure path: every send fails, so `deliver` marks the
  // message failed and reschedules itself until the default 5 attempts are spent.
  const failurePath = "convex/email-failure.test.ts";
  writeFileSync(
    join(temporary, failurePath),
    `/// <reference types="vite/client" />
import { register } from "${metadata.name}/test";
import { convexTest } from "convex-test";
import { afterEach, expect, test, vi } from "vitest";

import { api, internal } from "./_generated/api";
import schema from "./schema";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test("a failing send is retried and ends failed after maxAttempts", async () => {
  vi.useFakeTimers();
  for (const name of ["API_URL", "TOKEN", "ACCOUNT_ID", "IDENTITY_ID", "MAILBOX_ID"]) {
    vi.stubEnv(\`JMAP_\${name}\`, "test");
  }
  const fetch = vi.fn(async () => new Response(null, { status: 503 }));
  vi.stubGlobal("fetch", fetch);
  const t = convexTest(schema, import.meta.glob("./**/*.ts"));
  register(t);
  const messageId = await t.mutation(internal.email.sendWelcome, {
    userId: "user-2",
    to: "ada@example.com",
  });
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  expect(await t.query(api.email.status, { messageId })).toBe("failed");
  expect(fetch).toHaveBeenCalledTimes(5);
});
`,
  );
  const readmeFiles = [...hostFiles, failurePath];
  compile(
    "README examples type-check against the installed dist",
    readmeFiles,
    { module: "ESNext", types: "vite/client,node" },
  );
  // Hosts with exactOptionalPropertyTypes must be able to copy the examples too.
  compile(
    "README examples type-check under exactOptionalPropertyTypes",
    readmeFiles,
    {
      flags: ["--exactOptionalPropertyTypes"],
      module: "ESNext",
      types: "vite/client,node",
    },
  );
  // The README's own vitest.config.mts runs its test example and the failure path.
  checks.push({
    arguments_: ["--no-install", "vitest", "run"],
    label: "README test example and failure path pass",
  });

  // Every typed entry point resolves for a NodeNext consumer too.
  writeFileSync(
    join(temporary, "consumer.ts"),
    `
import { Email } from "${metadata.name}";
import type { ComponentApi } from "${metadata.name}/_generated/component.js";
import type { ComponentApi as BareComponentApi } from "${metadata.name}/_generated/component";
import config from "${metadata.name}/convex.config.js";
import bareConfig from "${metadata.name}/convex.config";
import { createJmapSender } from "${metadata.name}/jmap";
import { createSmtpSender } from "${metadata.name}/smtp";
import { defineApp } from "convex/server";
declare const component: ComponentApi;
const client = new Email(component);
const app = defineApp(); app.use(config); app.use(bareConfig, { name: "bare" });
const bare: BareComponentApi = component;
void client; void bare; void createJmapSender; void createSmtpSender;
`,
  );
  compile("typed entry points resolve for NodeNext", ["consumer.ts"], {
    module: "NodeNext",
    types: "node",
  });
  // The shipped test helper is TypeScript source: it must compile for both resolutions.
  writeFileSync(
    join(temporary, "registration.ts"),
    `
import { register } from "${metadata.name}/test";
import { convexTest } from "convex-test";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
const host = defineSchema({ unrelated: defineTable({ label: v.string() }) });
register(convexTest(host, {}), "custom");
`,
  );
  compile("test helper compiles for Bundler", ["registration.ts"], {
    module: "ESNext",
    types: "vite/client,node",
  });
  compile("test helper compiles for NodeNext", ["registration.ts"], {
    module: "NodeNext",
    types: "node",
  });
  // A strict host (exactOptionalPropertyTypes) returns client views straight from a
  // query whose `returns` validator declares the optional fields as v.optional(...).
  writeFileSync(
    join(temporary, "strict-host.ts"),
    `
import { Email } from "${metadata.name}";
import type { ComponentApi } from "${metadata.name}/_generated/component.js";
import { toMailOptions } from "${metadata.name}/smtp";
import {
  actionGeneric as action,
  paginationOptsValidator,
  queryGeneric as query,
} from "convex/server";
import { v } from "convex/values";
declare const component: ComponentApi;
const email = new Email(component);
const view = v.object({
  messageId: v.string(),
  to: v.string(),
  from: v.string(),
  transport: v.string(),
  status: v.union(v.literal("queued"), v.literal("sending"), v.literal("sent"), v.literal("failed")),
  payload: v.optional(v.any()),
  subjectRef: v.optional(v.string()),
  idempotencyKey: v.optional(v.string()),
  providerId: v.optional(v.string()),
  attempts: v.number(),
  maxAttempts: v.number(),
  error: v.optional(v.string()),
  createdAt: v.number(),
  updatedAt: v.number(),
});
export const getMessage = query({
  args: { messageId: v.string() },
  returns: v.union(v.null(), view),
  handler: (ctx, { messageId }) => email.get(ctx, messageId),
});
export const listMessages = query({
  args: {
    status: v.union(v.literal("queued"), v.literal("sending"), v.literal("sent"), v.literal("failed")),
    paginationOpts: paginationOptsValidator,
  },
  returns: v.object({
    page: v.array(view),
    isDone: v.boolean(),
    continueCursor: v.string(),
    splitCursor: v.optional(v.union(v.string(), v.null())),
    pageStatus: v.optional(
      v.union(v.literal("SplitRecommended"), v.literal("SplitRequired"), v.null()),
    ),
  }),
  handler: (ctx, { status, paginationOpts }) =>
    email.listByStatus(ctx, status, paginationOpts),
});
export const previewMail = action({
  args: { to: v.string(), text: v.string() },
  returns: v.object({
    to: v.string(),
    from: v.string(),
    subject: v.optional(v.string()),
    text: v.optional(v.string()),
    html: v.optional(v.string()),
    replyTo: v.optional(v.string()),
    headers: v.optional(v.record(v.string(), v.string())),
  }),
  handler: async (_ctx, message) =>
    toMailOptions(message, { from: "app@example.com" }),
});
`,
  );
  const exact = ["--exactOptionalPropertyTypes"];
  compile(
    "strict host under exactOptionalPropertyTypes (Bundler)",
    ["strict-host.ts"],
    { flags: exact, module: "ESNext", types: "node" },
  );
  compile(
    "strict host under exactOptionalPropertyTypes (NodeNext)",
    ["strict-host.ts"],
    { flags: exact, module: "NodeNext", types: "node" },
  );
  await runChecks();
  console.info(
    "OK    package test: docs contract, README examples, typed entry points",
  );
} finally {
  rmSync(temporary, { force: true, recursive: true });
}
