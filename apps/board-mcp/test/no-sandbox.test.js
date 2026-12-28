// Sandbox spend guard (2026-12-19 emergency): board-mcp must never create Vercel Sandboxes.
// The unnamed 2048MB sessions attributed to this project came from external ephemeral
// sandbox-executor workflows using its project, not from this code (no @vercel/sandbox
// dependency, no cron). This test keeps it that way: any sandbox creator added here fails CI.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
const root = new URL("../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");
test("board-mcp creates no sandboxes and runs no cron", () => {
  const pkg = JSON.parse(read("package.json"));
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  assert.equal(deps["@vercel/sandbox"], undefined, "no @vercel/sandbox dependency");
  const vercel = JSON.parse(read("vercel.json"));
  assert.equal(vercel.crons, undefined, "no recurring cron creator");
  for (const dir of ["api", "lib"]) {
    for (const file of readdirSync(new URL(dir, root))) {
      if (!file.endsWith(".js")) continue;
      const src = read(`${dir}/${file}`);
      assert.doesNotMatch(src, /@vercel\/sandbox|Sandbox\.(create|fork)/, `${dir}/${file} creates no sandbox`);
    }
  }
});
