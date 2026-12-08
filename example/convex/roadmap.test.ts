/// <reference types="vite/client" />
// ROADMAP release state must match the tags: 0.2.0 shipped (tag v0.2.0, npm `latest`).
import { describe, expect, test } from "vitest";

import changelog from "../../CHANGELOG.md?raw";
import roadmap from "../../ROADMAP.md?raw";

describe("ROADMAP release state", () => {
  test("does not call a released version unreleased", () => {
    expect(changelog).toMatch(/## \[0\.2\.0\] - \d{4}-\d{2}-\d{2}/);
    expect(roadmap).not.toMatch(
      /`0\.2\.0` is prepared on `main`.*not released yet/,
    );
    expect(roadmap).not.toMatch(/`latest` is `0\.1\.0`/);
    expect(roadmap).not.toMatch(
      /hardening-0\.2\.0 \[DONE 2026-11, unreleased\]/,
    );
  });
});
