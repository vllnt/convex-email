import { execFileSync, spawnSync } from "node:child_process";
import console from "node:console";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";

/**
 * Import every runtime entry point from the packed tarball in a throwaway
 * consumer project, first without the optional `nodemailer` peer and then with
 * it. Without `nodemailer`, every entry except `./smtp` must load, and `./smtp`
 * must fail because `nodemailer` is missing. With it, `./smtp` must load and
 * export `createSmtpSender` with the lowest `nodemailer` in the peer range and
 * with the tested one. Run `pnpm build` first.
 *
 * Usage: node scripts/check-package-imports.mjs [package-dir]
 */

const SMTP_ENTRY = "./smtp";

/**
 * @typedef {object} Manifest
 * @property {string} name - Package name.
 * @property {Record<string, unknown>} [exports] - The `exports` map.
 * @property {string} [packageManager] - The pinned package manager.
 * @property {Record<string, string>} [peerDependencies] - Peer ranges.
 */

/**
 * @typedef {object} ImportResult
 * @property {boolean} ok - Whether the import (and export check) passed.
 * @property {string} [code] - The error code of a failed import.
 * @property {string} [message] - The failure message.
 */

/**
 * Read the installed version of a dev dependency, so the consumer uses the
 * versions this repository is tested with.
 *
 * @param {string} directory - Package directory.
 * @param {string} name - Dependency name.
 * @returns {string} The installed version.
 */
function installedVersion(directory, name) {
  /** @type {{ version: string }} */
  const manifest = JSON.parse(
    readFileSync(join(directory, "node_modules", name, "package.json"), "utf8"),
  );
  return manifest.version;
}

/**
 * List the `exports` subpaths that have a runtime (`default`) target.
 *
 * @param {Manifest} manifest - Parsed `package.json`.
 * @returns {string[]} Subpaths such as `.` and `./jmap`.
 */
function runtimeEntries(manifest) {
  return Object.entries(manifest.exports ?? {})
    .filter(
      ([, target]) =>
        typeof target === "object" && target !== null && "default" in target,
    )
    .map(([subpath]) => subpath);
}

/**
 * Import one entry point from inside the consumer project.
 *
 * @param {string} consumer - Consumer project directory.
 * @param {string} specifier - Full import specifier.
 * @param {string} [mustExport] - An export the module must have.
 * @returns {ImportResult} The import outcome.
 */
function tryImport(consumer, specifier, mustExport) {
  const script = `
    try {
      const module = await import(${JSON.stringify(specifier)});
      const name = ${JSON.stringify(mustExport ?? "")};
      if (name !== "" && typeof module[name] !== "function") {
        console.log(JSON.stringify({ ok: false, message: "missing export " + name }));
      } else {
        console.log(JSON.stringify({ ok: true }));
      }
    } catch (error) {
      console.log(JSON.stringify({ ok: false, code: error.code, message: error.message }));
    }`;
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", script],
    { cwd: consumer, encoding: "utf8" },
  );
  const line = result.stdout.trim().split("\n").pop() ?? "";
  try {
    /** @type {ImportResult} */
    const parsed = JSON.parse(line);
    return parsed;
  } catch {
    return { message: `${result.stdout}${result.stderr}`.trim(), ok: false };
  }
}

/**
 * Install packages into the consumer project with pnpm, which applies the
 * release-age gate copied from this repository's `pnpm-workspace.yaml`.
 *
 * @param {string} consumer - Consumer project directory.
 * @param {string[]} packages - Package specs or tarball paths.
 */
function pnpmAdd(consumer, packages) {
  // pnpm prints errors (such as a release-age refusal) on stdout; show only those.
  execFileSync(
    "pnpm",
    ["add", "--ignore-scripts", "--loglevel", "error", ...packages],
    { cwd: consumer, stdio: ["ignore", "inherit", "inherit"] },
  );
}

const directory = resolve(process.argv[2] ?? ".");
/** @type {Manifest} */
const manifest = JSON.parse(
  readFileSync(join(directory, "package.json"), "utf8"),
);
if (!existsSync(join(directory, "dist"))) {
  throw new Error("dist/ is missing; run pnpm build first");
}

const entries = runtimeEntries(manifest);
const workspace = mkdtempSync(join(tmpdir(), "check-package-imports-"));
let failures = 0;

/**
 * Record one check result.
 *
 * @param {string} name - What was checked.
 * @param {boolean} passed - Whether the check passed.
 * @param {string} [detail] - Output to show on failure.
 */
function report(name, passed, detail) {
  if (passed) {
    console.info(`OK    ${name}`);
    return;
  }
  failures += 1;
  console.error(`FAIL  ${name}${detail ? `: ${detail}` : ""}`);
}

try {
  execFileSync(
    "npm",
    ["pack", "--ignore-scripts", "--pack-destination", workspace],
    { cwd: directory, stdio: ["ignore", "ignore", "pipe"] },
  );
  const tarball = readdirSync(workspace).find((file) => file.endsWith(".tgz"));
  if (tarball === undefined) throw new Error("npm pack produced no tarball");

  const consumer = join(workspace, "consumer");
  mkdirSync(consumer);
  writeFileSync(
    join(consumer, "package.json"),
    JSON.stringify({
      name: "consumer",
      // The same pnpm as this repository (it applies the release-age gate).
      packageManager: manifest.packageManager,
      private: true,
      type: "module",
    }),
  );
  // No lockfile here, so the repo's release-age gate keeps floating transitive
  // dependencies off releases younger than the repo allows.
  copyFileSync(
    join(directory, "pnpm-workspace.yaml"),
    join(consumer, "pnpm-workspace.yaml"),
  );
  pnpmAdd(consumer, [
    join(workspace, tarball),
    `convex@${installedVersion(directory, "convex")}`,
  ]);
  report(
    "nodemailer is not installed in the consumer",
    !existsSync(join(consumer, "node_modules", "nodemailer")),
  );

  entries.forEach((entry) => {
    const specifier = `${manifest.name}${entry.slice(1)}`;
    const result = tryImport(consumer, specifier);
    if (entry === SMTP_ENTRY) {
      report(
        `${specifier} fails without nodemailer`,
        !result.ok &&
          result.code === "ERR_MODULE_NOT_FOUND" &&
          (result.message ?? "").includes("'nodemailer'"),
        JSON.stringify(result),
      );
    } else {
      report(
        `${specifier} imports without nodemailer`,
        result.ok,
        result.message,
      );
    }
  });

  // The lowest nodemailer the optional peer range allows, then the tested one.
  const floor = /\d+\.\d+\.\d+/u.exec(
    manifest.peerDependencies?.nodemailer ?? "",
  )?.[0];
  if (floor === undefined)
    throw new Error("cannot read the nodemailer peer range");
  [floor, installedVersion(directory, "nodemailer")].forEach((version) => {
    pnpmAdd(consumer, [`nodemailer@${version}`]);
    const smtp = tryImport(
      consumer,
      `${manifest.name}${SMTP_ENTRY.slice(1)}`,
      "createSmtpSender",
    );
    report(
      `${manifest.name}/smtp imports with nodemailer ${version} and exports createSmtpSender`,
      smtp.ok,
      smtp.message,
    );
  });
} finally {
  rmSync(workspace, { force: true, recursive: true });
}

if (failures > 0) {
  console.error(`FAILED ${failures} package import check(s)`);
  process.exitCode = 1;
} else {
  console.info(
    `OK    package imports: ${entries.length} runtime entry points checked`,
  );
}
