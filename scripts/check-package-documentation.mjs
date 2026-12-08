import { execFileSync } from "node:child_process";
import console from "node:console";
import { readFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import process from "node:process";

/**
 * Files the npm tarball must contain so coding agents can read documentation that
 * matches the installed version from `node_modules/@vllnt/convex-email/`.
 */
const REQUIRED_FILES = [
  "package.json",
  "README.md",
  "LICENSE",
  "CHANGELOG.md",
  "llms.txt",
  "docs/API.md",
];

/**
 * A GitHub URL to one file on a branch or tag (`/blob/`, `/tree/`, `/raw/`, or
 * `raw.githubusercontent.com`). Group 1 or 2 is `owner/repo`, group 3 the file
 * path. Assumes a ref without `/` (such as `main` or `v1.2.3`); a link on a ref
 * like `refs/heads/main` or `feature/x` is not recognised as a shipped file.
 */
const GITHUB_FILE_URL =
  /^https:\/\/(?:github\.com\/([^/]+\/[^/]+)\/(?:blob|tree|raw)|raw\.githubusercontent\.com\/([^/]+\/[^/]+))\/[^/]+\/([^#?]+)/;

/** `owner/repo` in a GitHub repository URL. */
const GITHUB_REPOSITORY = /github\.com[/:]([^/]+\/[^/#?]+?)(?:\.git)?\/?$/;

/**
 * A CommonMark fence opener: up to 3 spaces of indent, then 3+ backticks or 3+
 * tildes. Group 1 is the fence run, group 2 the info string.
 */
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/** An inline code span on one line: a backtick run closed by a run of the same length. */
const INLINE_CODE = /(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)/g;

/**
 * Remove fenced code blocks and inline code spans, whose link syntax is only an
 * example. Per CommonMark, a fence opens only at the start of a line and closes
 * at a line holding only a fence of the same character that is at least as
 * long; an unclosed fence runs to the end of the file. Three backticks in the
 * middle of a line do not open a fence.
 *
 * @param {string} text - Markdown source.
 * @returns {string} The text with code removed.
 */
function stripCode(text) {
  /** @type {CodeState} */
  const start = { fence: undefined, kept: [] };
  return text
    .split(/\r?\n/)
    .reduce((state, line) => stripLine(state, line), start)
    .kept.join("\n");
}

/**
 * @typedef {object} CodeState
 * @property {string | undefined} fence - The run that opened the current fence, if inside one.
 * @property {string[]} kept - Lines kept so far, with inline code removed.
 */

/**
 * Advance {@link stripCode} by one line.
 *
 * @param {CodeState} state - State before the line.
 * @param {string} line - The next line.
 * @returns {CodeState} State after the line.
 */
function stripLine(state, line) {
  if (state.fence !== undefined) {
    return closesFence(state.fence, line)
      ? { fence: undefined, kept: state.kept }
      : state;
  }
  const open = FENCE_OPEN.exec(line);
  const run = open?.[1] ?? "";
  if (
    open !== null &&
    !(run.startsWith("`") && (open[2] ?? "").includes("`"))
  ) {
    return { fence: run, kept: state.kept };
  }
  state.kept.push(line.replaceAll(INLINE_CODE, ""));
  return state;
}

/**
 * Whether `line` closes a fence opened by `fence`: only a fence of the same
 * character that is at least as long, with no info string.
 *
 * @param {string} fence - The run that opened the fence.
 * @param {string} line - A line inside the fence.
 * @returns {boolean} True when the line closes the fence.
 */
function closesFence(fence, line) {
  const close = FENCE_OPEN.exec(line);
  const run = close?.[1] ?? "";
  return (
    close !== null &&
    run.startsWith(fence.charAt(0)) &&
    run.length >= fence.length &&
    (close[2] ?? "").trim() === ""
  );
}

/** Shipped Markdown files whose links must resolve inside the tarball. */
const LINKED_FILES = ["llms.txt", "README.md", "docs/API.md"];

/** A Markdown link target: `](target)`. */
const MARKDOWN_LINK = /\]\(([^)\s]+)\)/g;

/**
 * List the paths `npm pack` would put in the tarball for a package directory.
 *
 * @param {string} directory - Package directory containing `package.json`.
 * @returns {Set<string>} Packed paths relative to the package root, with `/` separators.
 */
function listPackedFiles(directory) {
  const output = execFileSync(
    "npm",
    ["pack", "--dry-run", "--json", "--ignore-scripts"],
    { cwd: directory, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  /** @type {unknown} */
  const report = JSON.parse(output);
  return new Set(
    packEntryFiles(report).flatMap((file) =>
      typeof file === "object" &&
      file !== null &&
      "path" in file &&
      typeof file.path === "string"
        ? [file.path]
        : [],
    ),
  );
}

/**
 * The `files` list of the first entry in an `npm pack --json` report.
 *
 * @param {unknown} report - Parsed `npm pack --dry-run --json` output.
 * @returns {unknown[]} The entry's files.
 */
function packEntryFiles(report) {
  /** @type {unknown[]} */
  const entries = Array.isArray(report) ? report : [];
  const [entry] = entries;
  if (
    typeof entry !== "object" ||
    entry === null ||
    !("files" in entry) ||
    !Array.isArray(entry.files)
  ) {
    throw new Error("npm pack --dry-run --json returned no file list");
  }
  /** @type {unknown[]} */
  const files = entry.files;
  return files;
}

/**
 * Check every inline link in one shipped Markdown file against the packed files,
 * ignoring code. A relative link, resolved from the file's folder, must reach a
 * packed file. A GitHub file URL into this package's own repository must not
 * point at a packed file, because that copy follows a branch instead of the
 * installed version.
 *
 * @param {string} file - Packed path of the Markdown file.
 * @param {string} text - Contents of the file.
 * @param {LinkContext} context - The packed paths and this package's repository.
 * @returns {string[]} One message per bad link.
 */
function checkLinks(file, text, context) {
  return [...stripCode(text).matchAll(MARKDOWN_LINK)].flatMap(
    ([, target = ""]) => checkLink(file, target, context),
  );
}

/**
 * @typedef {object} LinkContext
 * @property {Set<string>} packed - Paths in the tarball.
 * @property {string | undefined} repository - This package's `owner/repo`, if known.
 */

/**
 * Check one link target of a shipped Markdown file (see {@link checkLinks}).
 *
 * @param {string} file - Packed path of the Markdown file.
 * @param {string} target - The link target.
 * @param {LinkContext} context - The packed paths and this package's repository.
 * @returns {string[]} The problem with the link, if any.
 */
function checkLink(file, target, { packed, repository }) {
  if (target.startsWith("#")) return [];
  const github = GITHUB_FILE_URL.exec(target);
  if (github !== null) {
    const owner = (github[1] ?? github[2] ?? "").toLowerCase();
    const shipped = posix.normalize(github[3] ?? "");
    const ownRepository = repository === undefined || owner === repository;
    return ownRepository && packed.has(shipped)
      ? [
          `${file} link ${target} points at a shipped file; use a relative link to ${shipped}`,
        ]
      : [];
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return [];
  if (target.startsWith("/")) {
    return [`${file} link ${target} is an absolute path; use a relative link`];
  }
  const path = posix.join(posix.dirname(file), target.replace(/#.*$/, ""));
  return packed.has(path)
    ? []
    : [`${file} link ${target} does not resolve to a file in the tarball`];
}

/**
 * Read this package's `owner/repo` from `package.json` `repository`.
 *
 * @param {string} directory - Package directory containing `package.json`.
 * @returns {string | undefined} Lower-case `owner/repo`, or undefined when not on GitHub.
 */
function readRepository(directory) {
  /** @type {unknown} */
  const manifest = JSON.parse(
    readFileSync(join(directory, "package.json"), "utf8"),
  );
  if (typeof manifest !== "object" || manifest === null) return;
  const field = "repository" in manifest ? manifest.repository : undefined;
  const url =
    typeof field === "object" && field !== null && "url" in field
      ? field.url
      : field;
  if (typeof url !== "string") return;
  return GITHUB_REPOSITORY.exec(url)?.[1].toLowerCase();
}

/**
 * Check one package directory and return its problems.
 *
 * @param {string} directory - Package directory containing `package.json`.
 * @returns {{ problems: string[], packed: number }} Problems found and tarball size.
 */
function checkPackage(directory) {
  const packed = listPackedFiles(directory);
  const repository = readRepository(directory);
  const problems = [
    ...REQUIRED_FILES.filter((required) => !packed.has(required)).map(
      (required) => `required file missing from the tarball: ${required}`,
    ),
    ...LINKED_FILES.filter((file) => packed.has(file)).flatMap((file) =>
      checkLinks(file, readFileSync(join(directory, file), "utf8"), {
        packed,
        repository,
      }),
    ),
  ];
  return { packed: packed.size, problems };
}

const directory = resolve(process.argv[2] ?? ".");
const { packed, problems } = checkPackage(directory);
if (problems.length > 0) {
  problems.forEach((problem) => {
    console.error(`FAIL  ${problem}`);
  });
  process.exitCode = 1;
} else {
  console.info(
    `OK    package docs: ${REQUIRED_FILES.length} required files in a ${packed}-file tarball, doc links resolve`,
  );
}
