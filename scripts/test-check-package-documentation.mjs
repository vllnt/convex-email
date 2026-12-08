import { spawnSync } from "node:child_process";
import console from "node:console";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const CHECKER = join(
  dirname(fileURLToPath(import.meta.url)),
  "check-package-documentation.mjs",
);

/** The files of a package that passes the check. */
const COMPLETE = {
  "CHANGELOG.md": "# Changelog\n",
  "docs/API.md": "# API\n",
  // eslint-disable-next-line @typescript-eslint/naming-convention -- the keys are file paths, and LICENSE is the real file name
  LICENSE: "MIT\n",
  "llms.txt":
    "# fixture\n\n- [API](./docs/API.md)\n- [Changelog](./CHANGELOG.md)\n",
  "README.md": "# fixture\n",
};

const workspace = mkdtempSync(join(tmpdir(), "check-package-documentation-"));
let failures = 0;
let counter = 0;

/**
 * Write a fixture package and run the checker on it.
 *
 * @param {Record<string, string>} contents - Files to write, keyed by relative path.
 * @param {string[]} files - The `files` field of the fixture `package.json`.
 * @returns {{ status: number | null, output: string }} Exit status and combined output.
 */
function run(contents, files) {
  counter += 1;
  const directory = join(workspace, `case-${counter}`);
  mkdirSync(directory);
  writeFileSync(
    join(directory, "package.json"),
    JSON.stringify({
      files,
      name: "fixture-pack",
      repository: {
        type: "git",
        url: "git+https://github.com/example/fixture.git",
      },
      version: "1.0.0",
    }),
  );
  Object.entries(contents).forEach(([path, text]) => {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), text);
  });
  const result = spawnSync(process.execPath, [CHECKER, directory], {
    encoding: "utf8",
  });
  return { output: `${result.stdout}${result.stderr}`, status: result.status };
}

/**
 * Assert one case: expected exit status and, for failures, a message fragment.
 *
 * @param {string} name - Case name.
 * @param {{ status: number | null, output: string }} result - Checker result.
 * @param {{ status: number, fragment?: string }} expected - Expected exit status and, optionally, text the output must contain.
 */
function expect(name, result, { fragment, status }) {
  const matches = fragment === undefined || result.output.includes(fragment);
  if (result.status === status && matches) {
    console.info(`OK    ${name}`);
    return;
  }
  failures += 1;
  console.error(
    `FAIL  ${name}: expected exit ${status}${fragment ? ` with "${fragment}"` : ""}, got exit ${String(result.status)}\n${result.output}`,
  );
}

const allFiles = [
  "README.md",
  "LICENSE",
  "CHANGELOG.md",
  "docs/API.md",
  "llms.txt",
];

try {
  expect("complete package passes", run(COMPLETE, allFiles), { status: 0 });

  expect(
    "llms.txt left out of files fails",
    run(
      COMPLETE,
      allFiles.filter((file) => file !== "llms.txt"),
    ),
    { fragment: "required file missing from the tarball: llms.txt", status: 1 },
  );
  expect(
    "docs/API.md left out of files fails",
    run(
      COMPLETE,
      allFiles.filter((file) => file !== "docs/API.md"),
    ),
    {
      fragment: "required file missing from the tarball: docs/API.md",
      status: 1,
    },
  );
  expect(
    "CHANGELOG.md left out of files fails",
    run(
      COMPLETE,
      allFiles.filter((file) => file !== "CHANGELOG.md"),
    ),
    {
      fragment: "required file missing from the tarball: CHANGELOG.md",
      status: 1,
    },
  );
  expect(
    "relative llms.txt link to a file outside the tarball fails",
    run(
      {
        ...COMPLETE,
        "CONTRIBUTING.md": "# c\n",
        "llms.txt": "# f\n\n- [Contributing](./CONTRIBUTING.md)\n",
      },
      allFiles,
    ),
    { fragment: "does not resolve to a file in the tarball", status: 1 },
  );
  expect(
    "GitHub URL to a shipped file fails",
    run(
      {
        ...COMPLETE,
        "llms.txt":
          "# f\n\n- [API](https://github.com/example/fixture/blob/main/docs/API.md)\n",
      },
      allFiles,
    ),
    { fragment: "use a relative link to docs/API.md", status: 1 },
  );
  expect(
    "raw.githubusercontent.com URL to a shipped file fails",
    run(
      {
        ...COMPLETE,
        "llms.txt":
          "# f\n\n- [Changelog](https://raw.githubusercontent.com/example/fixture/main/CHANGELOG.md)\n",
      },
      allFiles,
    ),
    { fragment: "use a relative link to CHANGELOG.md", status: 1 },
  );
  expect(
    "GitHub tree URL to a shipped file fails",
    run(
      {
        ...COMPLETE,
        "llms.txt":
          "# f\n\n- [API](https://github.com/example/fixture/tree/main/docs/API.md)\n",
      },
      allFiles,
    ),
    { fragment: "use a relative link to docs/API.md", status: 1 },
  );
  expect(
    "broken relative link in README.md fails",
    run({ ...COMPLETE, "README.md": "# f\n\n[x](./missing.md)\n" }, allFiles),
    { fragment: "README.md link ./missing.md does not resolve", status: 1 },
  );
  expect(
    "docs/API.md links resolve from docs/",
    run(
      {
        ...COMPLETE,
        "docs/API.md": "# API\n\n[Changelog](../CHANGELOG.md) [Top](#api)\n",
      },
      allFiles,
    ),
    { status: 0 },
  );
  expect(
    "GitHub URL to the same path in another repository passes",
    run(
      {
        ...COMPLETE,
        "README.md":
          "# f\n\n[sibling](https://github.com/example/other/blob/main/docs/API.md)\n",
      },
      allFiles,
    ),
    { status: 0 },
  );
  expect(
    "link syntax inside code passes",
    run(
      {
        ...COMPLETE,
        "README.md":
          "# f\n\n```md\n[example](./your-file.md)\n```\n\nInline `[x](./foo.md)` too.\n",
      },
      allFiles,
    ),
    { status: 0 },
  );
  expect(
    "broken link after a mid-line triple backtick fails",
    run(
      {
        ...COMPLETE,
        "README.md":
          "# f\n\nWrap it in ```ts fences.\n\n[x](./missing.md)\n\n```\nend\n```\n",
      },
      allFiles,
    ),
    { fragment: "README.md link ./missing.md does not resolve", status: 1 },
  );
  expect(
    "link syntax inside backtick, tilde, and longer fences passes",
    run(
      {
        ...COMPLETE,
        "README.md":
          "# f\n\n  ```md\n[a](./a.md)\n  ```\n\n~~~\n[b](./b.md)\n~~~\n\n````md\n```\n[c](./c.md)\n````\n",
      },
      allFiles,
    ),
    { status: 0 },
  );
  expect(
    "link syntax inside a CRLF fence passes",
    run(
      {
        ...COMPLETE,
        "README.md": "# f\r\n\r\n```md\r\n[a](./a.md)\r\n```\r\n",
      },
      allFiles,
    ),
    { status: 0 },
  );
  expect(
    "broken link after a closed tilde fence fails",
    run(
      {
        ...COMPLETE,
        "README.md": "# f\n\n~~~\n```\n~~~\n\n[x](./missing.md)\n",
      },
      allFiles,
    ),
    { fragment: "README.md link ./missing.md does not resolve", status: 1 },
  );
  expect(
    "absolute-path link fails",
    run(
      { ...COMPLETE, "llms.txt": "# f\n\n- [API](/docs/API.md)\n" },
      allFiles,
    ),
    { fragment: "llms.txt link /docs/API.md is an absolute path", status: 1 },
  );
  const { LICENSE: _license, ...withoutLicense } = COMPLETE;
  expect("missing LICENSE fails", run(withoutLicense, allFiles), {
    fragment: "required file missing from the tarball: LICENSE",
    status: 1,
  });
  expect(
    "GitHub URL to a file outside the tarball passes",
    run(
      {
        ...COMPLETE,
        "llms.txt":
          "# f\n\n- [Contributing](https://github.com/example/fixture/blob/main/CONTRIBUTING.md)\n- [Home](https://oss.vllnt.com/llms.txt)\n",
      },
      allFiles,
    ),
    { status: 0 },
  );
} finally {
  rmSync(workspace, { force: true, recursive: true });
}

if (failures > 0) {
  console.error(
    `FAILED ${String(failures)} test-check-package-documentation case(s)`,
  );
  process.exitCode = 1;
} else {
  console.info("OK    test-check-package-documentation.mjs");
}
