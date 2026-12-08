import console from "node:console";
import { existsSync, readFileSync } from "node:fs";

// Keep the legacy command as a read-only check of the maintained discovery index.
const index = readFileSync("llms.txt", "utf8");
if (!index.startsWith("# @vllnt/convex-email\n")) {
  throw new Error("llms.txt must start with the package heading");
}
[...index.matchAll(/\]\(([^)]+)\)/g)].forEach(([, target = ""]) => {
  if (
    !/^(?:https?:|#)/.test(target) &&
    !existsSync(target.replace(/#.*$/, ""))
  ) {
    throw new Error(`Missing llms.txt link target: ${target}`);
  }
});
console.info("Validated maintained llms.txt (no files generated)");
